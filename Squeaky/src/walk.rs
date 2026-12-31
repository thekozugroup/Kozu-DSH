//! Looks through a folder once: how large it is, which parts of it stand out,
//! and which other repositories are in it. It opens no file, follows no link
//! and leaves other disks alone.

use std::collections::{HashMap, HashSet};
use std::fs::{self, Metadata};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Instant;

use crate::caches;

/// A folder that counts as one thing.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Part {
    /// From the top folder.
    pub path: PathBuf,
    /// The project's own tools seem to make it again. Git has not been asked.
    pub rebuildable: bool,
    pub bytes: u64,
    /// There is a repository in it, so it may hold somebody's work.
    pub repository: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Found {
    /// What the disk gets back once the folder is gone, or less: files can
    /// share their space with a copy elsewhere, which nothing here can see.
    pub bytes: u64,
    pub files: u64,
    pub parts: Vec<Part>,
    /// Folders with a `.git` of their own, from the top folder.
    pub repositories: Vec<PathBuf>,
    /// Folders where another disk begins, from the top folder.
    pub disks: Vec<PathBuf>,
    pub unreadable: u64,
    /// Folders whose content is only in the cloud. Looking into one would bring it here.
    pub away: u64,
    /// The first files that belong neither to `.git` nor to a part nor to another repository.
    pub loose: Vec<PathBuf>,
    /// When a file outside `.git` and the parts last changed, in epoch milliseconds.
    pub changed_at: Option<i64>,
    /// It took too long, and there is more than this.
    pub cut: bool,
}

/// Where in the top folder something is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Place {
    Project,
    /// In one of the parts, by number.
    Part(usize),
    /// In the project's own `.git`, or in another repository.
    Aside,
}

struct Folder {
    path: PathBuf,
    place: Place,
    /// The part begins with this folder.
    first: bool,
}

#[derive(Default)]
struct Queue {
    folders: Vec<Folder>,
    /// How many are being looked at, and can lead to more.
    busy: usize,
    stopped: bool,
}

struct Linked {
    seen: u64,
    all: u64,
    bytes: u64,
    place: Place,
}

struct Walk<'a> {
    top: &'a Path,
    disk: u64,
    until: Instant,
    /// Folders that count as one thing whatever they are called.
    apart: &'a HashSet<PathBuf>,
    quick: bool,
    queue: Mutex<Queue>,
    more: Condvar,
    parts: Mutex<Vec<Part>>,
    linked: Mutex<HashMap<(u64, u64), Linked>>,
}

/// More would make the computer slow without making this fast.
const HELPERS: usize = 6;
/// How many loose files are named.
const LOOSE: usize = 50;

/// One walk at a time uses the disk best.
static TURN: Mutex<()> = Mutex::new(());

fn hold<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Look through `top`. The folders in `apart`, from the top folder, count as
/// one thing each, as do folders that a project's tools make.
pub fn look(top: &Path, apart: &HashSet<PathBuf>, until: Instant) -> std::io::Result<Found> {
    search(top, apart, until, false)
}

/// The same without going into what tools make again. That is where nearly all
/// files are, so this is fast, but it does not tell how large anything is.
pub fn glance(top: &Path, apart: &HashSet<PathBuf>, until: Instant) -> std::io::Result<Found> {
    search(top, apart, until, true)
}

fn search(top: &Path, apart: &HashSet<PathBuf>, until: Instant, quick: bool) -> std::io::Result<Found> {
    let _turn = hold(&TURN);
    let disk = fs::symlink_metadata(top)?.dev();
    let walk = Walk {
        top,
        disk,
        until,
        apart,
        quick,
        queue: Mutex::new(Queue {
            folders: vec![Folder { path: top.to_owned(), place: Place::Project, first: false }],
            ..Queue::default()
        }),
        more: Condvar::new(),
        parts: Mutex::default(),
        linked: Mutex::default(),
    };
    let helpers = thread::available_parallelism().map_or(2, |count| count.get().clamp(1, HELPERS));
    let mut found = Found::default();
    let mut sizes = HashMap::new();
    thread::scope(|scope| {
        let running: Vec<_> = (0..helpers).map(|_| scope.spawn(|| walk.help())).collect();
        for (part, own_sizes) in running.into_iter().filter_map(|helper| helper.join().ok()) {
            found.add(part);
            for (place, bytes) in own_sizes {
                *sizes.entry(place).or_default() += bytes;
            }
        }
    });
    found.cut = hold(&walk.queue).stopped;
    // Space is given back only when the last name of a file goes.
    for file in hold(&walk.linked).values().filter(|file| file.seen >= file.all) {
        found.bytes += file.bytes;
        if let Place::Part(part) = file.place {
            *sizes.entry(part).or_default() += file.bytes;
        }
    }
    found.parts = std::mem::take(&mut *hold(&walk.parts));
    for (part, bytes) in sizes {
        if let Some(part) = found.parts.get_mut(part) {
            part.bytes = bytes;
        }
    }
    found.parts.sort_by(|a, b| a.path.cmp(&b.path));
    found.repositories.sort();
    found.loose.sort();
    found.loose.truncate(LOOSE);
    Ok(found)
}

impl Found {
    fn add(&mut self, other: Self) {
        self.bytes += other.bytes;
        self.files += other.files;
        self.unreadable += other.unreadable;
        self.away += other.away;
        self.loose.extend(other.loose);
        self.repositories.extend(other.repositories);
        self.disks.extend(other.disks);
        self.changed_at = self.changed_at.max(other.changed_at);
    }
}

impl Walk<'_> {
    fn help(&self) -> (Found, HashMap<usize, u64>) {
        let mut found = Found::default();
        let mut sizes = HashMap::new();
        while let Some(folder) = self.next() {
            let more = self.enter(folder, &mut found, &mut sizes);
            let mut queue = hold(&self.queue);
            queue.folders.extend(more);
            queue.busy -= 1;
            drop(queue);
            self.more.notify_all();
        }
        (found, sizes)
    }

    fn next(&self) -> Option<Folder> {
        let mut queue = hold(&self.queue);
        loop {
            if Instant::now() >= self.until && (queue.busy > 0 || !queue.folders.is_empty()) {
                queue.stopped = true;
            }
            if queue.stopped {
                self.more.notify_all();
                return None;
            }
            if let Some(folder) = queue.folders.pop() {
                queue.busy += 1;
                return Some(folder);
            }
            if queue.busy == 0 {
                self.more.notify_all();
                return None;
            }
            queue = self.more.wait(queue).unwrap_or_else(PoisonError::into_inner);
        }
    }

    fn enter(&self, folder: Folder, found: &mut Found, sizes: &mut HashMap<usize, u64>) -> Vec<Folder> {
        let Folder { path, mut place, mut first } = folder;
        let Ok(entries) = fs::read_dir(&path) else {
            found.unreadable += 1;
            return Vec::new();
        };
        let mut here = Vec::new();
        for entry in entries {
            match entry.and_then(|entry| Ok((entry.file_name(), entry.metadata()?))) {
                Ok(entry) => here.push(entry),
                // It was there a moment ago.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => found.unreadable += 1,
            }
        }
        let top = path == self.top;
        let own = path.file_name().is_some_and(|name| name == ".git");
        if !top && !own && place != Place::Aside && is_repository(&here) && !caches::managed(&self.below_top(&path)) {
            found.repositories.push(self.below_top(&path));
            match place {
                Place::Part(part) => hold(&self.parts)[part].repository = true,
                _ => place = Place::Aside,
            }
        }
        if !top
            && place == Place::Project
            && here.iter().any(|(name, _)| name == "CACHEDIR.TAG")
            && caches::tagged(&path)
        {
            place = self.part(&path, true);
            first = true;
        }
        if first && let Place::Part(part) = place {
            let foreign = here.iter().any(|(name, about)| about.is_file() && caches::foreign(&name.to_string_lossy()));
            let part = &mut hold(&self.parts)[part];
            part.rebuildable &= !foreign;
            if self.quick && part.rebuildable {
                return Vec::new();
            }
        }
        let beside: HashSet<String> = if place == Place::Project
            && here.iter().any(|(name, about)| about.is_dir() && caches::named(&name.to_string_lossy()))
        {
            here.iter().map(|(name, _)| name.to_string_lossy().into_owned()).collect()
        } else {
            HashSet::new()
        };
        let mut folders = Vec::new();
        for (name, about) in here {
            if about.is_dir() {
                let path = path.join(&name);
                if about.dev() != self.disk {
                    found.disks.push(self.below_top(&path));
                    continue;
                }
                if is_away(&about) {
                    found.away += 1;
                    continue;
                }
                let was = place;
                let place = match place {
                    Place::Project if name == ".git" => Place::Aside,
                    Place::Project => {
                        let rebuildable =
                            !beside.is_empty() && caches::rebuildable(&name.to_string_lossy(), &path, &beside);
                        if rebuildable || self.apart.contains(&self.below_top(&path)) {
                            self.part(&path, rebuildable)
                        } else {
                            Place::Project
                        }
                    }
                    place => place,
                };
                count(sizes, found, place, space(&about));
                folders.push(Folder { path, place, first: place != was });
            } else {
                if place == Place::Project && found.loose.len() < LOOSE {
                    found.loose.push(self.below_top(&path.join(&name)));
                }
                self.file(&about, place, found, sizes);
            }
        }
        folders
    }

    fn file(&self, about: &Metadata, place: Place, found: &mut Found, sizes: &mut HashMap<usize, u64>) {
        found.files += 1;
        if place == Place::Project && about.is_file() {
            found.changed_at = found.changed_at.max(Some(about.mtime().saturating_mul(1000)));
        }
        if about.nlink() > 1 {
            let mut linked = hold(&self.linked);
            let file = linked.entry((about.dev(), about.ino())).or_insert(Linked {
                seen: 0,
                all: about.nlink(),
                bytes: space(about),
                place,
            });
            file.seen += 1;
        } else {
            count(sizes, found, place, space(about));
        }
    }

    fn part(&self, path: &Path, rebuildable: bool) -> Place {
        let mut parts = hold(&self.parts);
        parts.push(Part { path: self.below_top(path), rebuildable, ..Part::default() });
        Place::Part(parts.len() - 1)
    }

    fn below_top(&self, path: &Path) -> PathBuf {
        path.strip_prefix(self.top).unwrap_or(path).to_owned()
    }
}

fn count(sizes: &mut HashMap<usize, u64>, found: &mut Found, place: Place, bytes: u64) {
    found.bytes += bytes;
    if let Place::Part(part) = place {
        *sizes.entry(part).or_default() += bytes;
    }
}

/// Whether a folder is a repository: one with files next to its `.git`, or a
/// bare one, which is what else would be in there.
fn is_repository(here: &[(std::ffi::OsString, Metadata)]) -> bool {
    let has = |name: &str, folder: bool| here.iter().any(|(other, about)| other == name && about.is_dir() == folder);
    here.iter().any(|(name, _)| name == ".git") || has("HEAD", false) && has("objects", true) && has("refs", true)
}

#[cfg(target_os = "macos")]
fn is_away(about: &Metadata) -> bool {
    const DATALESS: u32 = 0x4000_0000;
    std::os::macos::fs::MetadataExt::st_flags(about) & DATALESS != 0
}

#[cfg(not(target_os = "macos"))]
fn is_away(_: &Metadata) -> bool {
    false
}

/// What something takes on the disk, not what it would take elsewhere: a file
/// that only exists in the cloud takes nothing.
pub fn space(about: &Metadata) -> u64 {
    about.blocks() * 512
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::os::unix::fs::symlink;
    use std::time::Duration;

    use super::*;

    fn write(top: &Path, name: &str, bytes: usize) {
        let path = top.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, vec![7; bytes]).unwrap();
    }

    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(20)
    }

    fn names(paths: &[PathBuf]) -> Vec<String> {
        paths.iter().map(|path| path.display().to_string()).collect()
    }

    #[test]
    fn it_finds_what_stands_out() {
        let folder = tempfile::tempdir().unwrap();
        let top = folder.path();
        for (name, bytes) in [
            ("package.json", 10),
            ("src/a.js", 10),
            ("node_modules/x/index.js", 300_000),
            ("data/big.bin", 200_000),
            ("web/target/keep.txt", 10),
            ("lib/.git/HEAD", 10),
            ("lib/node_modules/y.js", 10),
            (".git/objects/pack", 100_000),
            ("node_modules/own/.git", 10),
            ("mirror/HEAD", 10),
            ("mirror/objects/pack/x", 10),
            ("mirror/refs/heads/main", 10),
        ] {
            write(top, name, bytes);
        }
        let found = look(top, &HashSet::from([PathBuf::from("data")]), soon()).unwrap();
        assert_eq!(
            names(&found.parts.iter().map(|part| part.path.clone()).collect::<Vec<_>>()),
            ["data", "node_modules"]
        );
        let [data, packages] = &found.parts[..] else { panic!("two parts") };
        assert!(!data.rebuildable && data.bytes >= 200_000 && data.bytes < 250_000);
        assert!(packages.rebuildable && packages.repository && packages.bytes >= 300_000 && packages.bytes < 350_000);
        assert_eq!(names(&found.repositories), ["lib", "mirror", "node_modules/own"]);
        assert_eq!(names(&found.loose), ["package.json", "src/a.js", "web/target/keep.txt"]);
        assert!(found.bytes >= 600_000 && found.files == 12 && found.unreadable == 0 && !found.cut);
        assert!(found.changed_at.unwrap() > 1_600_000_000_000);
    }

    #[test]
    fn a_folder_with_something_of_a_person_in_it_is_no_cache() {
        let folder = tempfile::tempdir().unwrap();
        for name in [
            "package.json",
            "node_modules/x/tax.pdf",
            ".next/BUILD_ID",
            ".next/tax.pdf",
            "a/CACHEDIR.TAG",
            "a/AuthKey.p8",
        ] {
            write(folder.path(), name, 10);
        }
        fs::write(folder.path().join("a/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n").unwrap();
        let found = look(folder.path(), &HashSet::new(), soon()).unwrap();
        let caches: Vec<_> = found.parts.iter().map(|part| (part.path.to_str().unwrap(), part.rebuildable)).collect();
        assert_eq!(caches, [(".next", false), ("a", false), ("node_modules", true)]);
    }

    #[test]
    fn a_glance_leaves_out_only_what_tools_make_again() {
        let folder = tempfile::tempdir().unwrap();
        for name in ["package.json", "node_modules/a/b/c.js", "data/deep/x.bin", ".next/tax.pdf", ".next/deep/y"] {
            write(folder.path(), name, 5000);
        }
        let apart = HashSet::from([PathBuf::from("data")]);
        let whole = look(folder.path(), &apart, soon()).unwrap();
        let quick = glance(folder.path(), &apart, soon()).unwrap();
        let about = |found: &Found| -> Vec<_> {
            found.parts.iter().map(|part| (part.path.clone(), part.rebuildable)).collect()
        };
        assert_eq!(about(&whole), about(&quick));
        assert_eq!((whole.files, quick.files), (5, 4));
        assert_eq!(whole.parts[1].bytes, quick.parts[1].bytes);
    }

    #[test]
    fn what_a_package_manager_copied_is_no_work() {
        let folder = tempfile::tempdir().unwrap();
        for name in [
            "Package.swift",
            ".build/checkouts/nio/.git/HEAD",
            ".build/repositories/nio-1/HEAD",
            ".build/own/.git/HEAD",
        ] {
            write(folder.path(), name, 10);
        }
        for name in ["objects", "refs"] {
            fs::create_dir(folder.path().join(".build/repositories/nio-1").join(name)).unwrap();
        }
        assert_eq!(names(&look(folder.path(), &HashSet::new(), soon()).unwrap().repositories), [".build/own"]);
    }

    #[test]
    fn a_link_is_not_followed_and_a_file_with_two_names_counts_once() {
        let folder = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        write(elsewhere.path(), "huge", 5_000_000);
        write(folder.path(), "a", 400_000);
        fs::hard_link(folder.path().join("a"), folder.path().join("b")).unwrap();
        // Its other name is elsewhere, so removing this one gives nothing back.
        fs::hard_link(elsewhere.path().join("huge"), folder.path().join("shared")).unwrap();
        symlink(elsewhere.path(), folder.path().join("link")).unwrap();
        let found = look(folder.path(), &HashSet::new(), soon()).unwrap();
        assert!(found.bytes >= 400_000 && found.bytes < 500_000, "{}", found.bytes);
    }

    #[test]
    fn without_time_it_says_that_there_is_more() {
        let folder = tempfile::tempdir().unwrap();
        write(folder.path(), "a/b/c", 10);
        assert!(look(folder.path(), &HashSet::new(), Instant::now()).unwrap().cut);
        assert!(look(&folder.path().join("missing"), &HashSet::new(), soon()).is_err());
    }
}
