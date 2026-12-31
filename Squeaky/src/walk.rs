//! Looks through a folder once: how large it is, which parts of it stand out,
//! and which other repositories are in it. It opens no file, follows no link
//! and leaves other disks alone.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs::{self, Metadata};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Instant;

use crate::caches;

/// What a file or folder is, however its name is written. A Mac has two ways to
/// write `Ü` and finds the same folder with both: Finder uses one, Git the other.
pub type Id = (u64, u64);

pub fn id(about: &Metadata) -> Id {
    (about.dev(), about.ino())
}

/// A folder that counts as one thing.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Part {
    /// From the top folder.
    pub path: PathBuf,
    pub id: Id,
    /// How many files and folders are right in it.
    pub entries: usize,
    /// The project's own tools seem to make it again. Git has not been asked.
    pub rebuildable: bool,
    pub bytes: u64,
    /// Stands for every file in it, as it is now.
    pub print: u64,
    /// There is a repository in it, so it may hold somebody's work.
    pub repository: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Found {
    /// What the disk gets back once the folder is gone, or less: files can
    /// share their space with a copy elsewhere, which nothing here can see.
    pub bytes: u64,
    pub files: u64,
    /// Stands for every file, as it is now.
    pub print: u64,
    pub parts: Vec<Part>,
    /// Folders with a `.git` of their own, from the top folder.
    pub repositories: Vec<PathBuf>,
    /// Folders where another disk begins, from the top folder.
    pub disks: Vec<PathBuf>,
    pub unreadable: u64,
    /// Files and folders whose content is only in the cloud. Looking into one would bring it here.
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
    /// How far down in its part this is. The part itself is at 0.
    depth: usize,
}

/// What adds up in a part.
#[derive(Default)]
struct Sum {
    bytes: u64,
    print: u64,
    /// Files and folders whose content is only in the cloud.
    away: u64,
}

type Sums = HashMap<usize, Sum>;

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
    apart: &'a HashSet<Id>,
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

/// One long walk at a time uses the disk best.
static TURN: Mutex<()> = Mutex::new(());

fn hold<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Look through `top`. The folders in `apart` count as one thing each, as do
/// folders that a project's tools make.
pub fn look(top: &Path, apart: &HashSet<Id>, until: Instant) -> std::io::Result<Found> {
    search(top, apart, until, false)
}

/// The same without going into what tools make again. That is where nearly all
/// files are, so this is fast, but it does not tell how large anything is.
pub fn glance(top: &Path, apart: &HashSet<Id>, until: Instant) -> std::io::Result<Found> {
    search(top, apart, until, true)
}

fn search(top: &Path, apart: &HashSet<Id>, until: Instant, quick: bool) -> std::io::Result<Found> {
    // Somebody waits for a quick one.
    let _turn = (!quick).then(|| hold(&TURN));
    let disk = fs::symlink_metadata(top)?.dev();
    let walk = Walk {
        top,
        disk,
        until,
        apart,
        quick,
        queue: Mutex::new(Queue {
            folders: vec![Folder { path: top.to_owned(), place: Place::Project, depth: 0 }],
            ..Queue::default()
        }),
        more: Condvar::new(),
        parts: Mutex::default(),
        linked: Mutex::default(),
    };
    let helpers = thread::available_parallelism().map_or(2, |count| count.get().clamp(1, HELPERS));
    let mut found = Found::default();
    let mut sums = Sums::new();
    thread::scope(|scope| {
        let running: Vec<_> = (0..helpers).map(|_| scope.spawn(|| walk.help())).collect();
        for (part, own) in running.into_iter().filter_map(|helper| helper.join().ok()) {
            found.add(part);
            for (place, more) in own {
                let sum = sums.entry(place).or_default();
                sum.bytes += more.bytes;
                sum.print = sum.print.wrapping_add(more.print);
                sum.away += more.away;
            }
        }
    });
    found.cut = hold(&walk.queue).stopped;
    // Space is given back only when the last name of a file goes.
    for file in hold(&walk.linked).values().filter(|file| file.seen >= file.all) {
        found.bytes += file.bytes;
        if let Place::Part(part) = file.place {
            sums.entry(part).or_default().bytes += file.bytes;
        }
    }
    found.parts = std::mem::take(&mut *hold(&walk.parts));
    for (part, sum) in sums {
        if let Some(part) = found.parts.get_mut(part) {
            (part.bytes, part.print) = (sum.bytes, sum.print);
            // Nobody would miss what a tool makes again.
            found.away += if part.rebuildable { 0 } else { sum.away };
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
        self.print = self.print.wrapping_add(other.print);
        self.unreadable += other.unreadable;
        self.away += other.away;
        self.loose.extend(other.loose);
        self.repositories.extend(other.repositories);
        self.disks.extend(other.disks);
        self.changed_at = self.changed_at.max(other.changed_at);
    }
}

impl Walk<'_> {
    fn help(&self) -> (Found, Sums) {
        let mut found = Found::default();
        let mut sums = Sums::new();
        while let Some(folder) = self.next() {
            let more = self.enter(folder, &mut found, &mut sums);
            let mut queue = hold(&self.queue);
            queue.folders.extend(more);
            queue.busy -= 1;
            drop(queue);
            self.more.notify_all();
        }
        (found, sums)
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

    fn enter(&self, folder: Folder, found: &mut Found, sums: &mut Sums) -> Vec<Folder> {
        let Folder { path, mut place, mut depth } = folder;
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
            let about = fs::symlink_metadata(&path);
            place = self.part(&path, about.map_or((0, 0), |about| id(&about)), true);
            depth = 0;
        }
        if let Place::Part(part) = place
            && depth < 2
        {
            if depth == 0 {
                hold(&self.parts)[part].entries = here.len();
            }
            if hold(&self.parts)[part].rebuildable {
                if is_used(&path, depth, &here) || self.quick && self.peek(&path, &here, part, found) {
                    hold(&self.parts)[part].rebuildable = false;
                } else if self.quick {
                    return Vec::new();
                }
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
            let away = is_away(&about);
            if away {
                match place {
                    Place::Part(part) => sums.entry(part).or_default().away += 1,
                    _ => found.away += 1,
                }
            }
            if about.is_dir() {
                let path = path.join(&name);
                if about.dev() != self.disk {
                    found.disks.push(self.below_top(&path));
                    continue;
                }
                if away {
                    continue;
                }
                let inner = match place {
                    Place::Project if name == ".git" => Place::Aside,
                    Place::Project => {
                        let rebuildable =
                            !beside.is_empty() && caches::rebuildable(&name.to_string_lossy(), &path, &beside);
                        if rebuildable || self.apart.contains(&id(&about)) {
                            self.part(&path, id(&about), rebuildable)
                        } else {
                            Place::Project
                        }
                    }
                    place => place,
                };
                count(sums, found, inner, space(&about));
                folders.push(Folder { path, place: inner, depth: if inner == place { depth + 1 } else { 0 } });
            } else {
                if place == Place::Project && found.loose.len() < LOOSE {
                    found.loose.push(self.below_top(&path.join(&name)));
                }
                self.file(&about, place, found, sums);
            }
        }
        folders
    }

    /// What a quick look sees of a folder that tools make: just enough to notice
    /// a repository or somebody's files right in one of the folders in it.
    fn peek(&self, path: &Path, here: &Entries, part: usize, found: &mut Found) -> bool {
        let packages = caches::has_packages(&last(path));
        let is_folder = |(_, about): &&(OsString, Metadata)| about.is_dir() && about.dev() == self.disk;
        let mut folders: Vec<_> = here.iter().filter(is_folder).map(|(name, _)| path.join(name)).collect();
        let collections: Vec<_> =
            folders.iter().filter(|folder| caches::is_collection(&last(path), &last(folder))).cloned().collect();
        for folder in collections {
            folders.extend(fs::read_dir(folder).into_iter().flatten().flatten().map(|entry| entry.path()));
        }
        let mut used = false;
        for folder in folders {
            if fs::symlink_metadata(folder.join(".git")).is_ok() {
                found.repositories.push(self.below_top(&folder));
                hold(&self.parts)[part].repository = true;
            } else if folder.parent() == Some(path)
                && !(packages && fs::symlink_metadata(folder.join("package.json")).is_ok())
            {
                let entries = fs::read_dir(&folder).into_iter().flatten().flatten();
                let names: Vec<_> = entries
                    .map(|entry| (entry.file_name().to_string_lossy().into_owned(), entry.file_type()))
                    .map(|(name, kind)| (name, kind.is_ok_and(|kind| kind.is_file())))
                    .collect();
                used |= caches::used(&last(path), Some(&last(&folder)), names.iter().map(|(name, is)| (&**name, *is)));
            }
        }
        used
    }

    fn file(&self, about: &Metadata, place: Place, found: &mut Found, sums: &mut Sums) {
        let print = print(about);
        found.files += 1;
        found.print = found.print.wrapping_add(print);
        if place == Place::Project && about.is_file() {
            found.changed_at = found.changed_at.max(Some(milliseconds(about)));
        }
        if let Place::Part(part) = place {
            let sum = sums.entry(part).or_default();
            sum.print = sum.print.wrapping_add(print);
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
            count(sums, found, place, space(about));
        }
    }

    fn part(&self, path: &Path, id: Id, rebuildable: bool) -> Place {
        let mut parts = hold(&self.parts);
        parts.push(Part { path: self.below_top(path), id, rebuildable, ..Part::default() });
        Place::Part(parts.len() - 1)
    }

    fn below_top(&self, path: &Path) -> PathBuf {
        path.strip_prefix(self.top).unwrap_or(path).to_owned()
    }
}

fn count(sums: &mut Sums, found: &mut Found, place: Place, bytes: u64) {
    found.bytes += bytes;
    if let Place::Part(part) = place {
        sums.entry(part).or_default().bytes += bytes;
    }
}

type Entries = Vec<(OsString, Metadata)>;

/// Whether a person uses this folder that tools make, or, one step down, the one it is in.
fn is_used(path: &Path, depth: usize, here: &Entries) -> bool {
    let names: Vec<_> = here.iter().map(|(name, about)| (name.to_string_lossy(), about.is_file())).collect();
    let names = names.iter().map(|(name, is_file)| (&**name, *is_file));
    if depth == 0 {
        return caches::used(&last(path), None, names);
    }
    caches::used(&path.parent().map(last).unwrap_or_default(), Some(&last(path)), names)
}

fn last(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

/// Stands for one file as it is now. Whoever writes to it changes this, and so
/// does another file in its place.
pub fn print(about: &Metadata) -> u64 {
    let mut print = DefaultHasher::new();
    (about.ino(), about.len(), about.mtime(), about.mtime_nsec()).hash(&mut print);
    print.finish()
}

/// When something last changed, in epoch milliseconds.
pub fn milliseconds(about: &Metadata) -> i64 {
    about.mtime().saturating_mul(1000).saturating_add(about.mtime_nsec() / 1_000_000)
}

/// Whether a folder is a repository: one with files next to its `.git`, or a
/// bare one, which is what else would be in there.
fn is_repository(here: &Entries) -> bool {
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

    fn apart(top: &Path, name: &str) -> HashSet<Id> {
        HashSet::from([id(&fs::symlink_metadata(top.join(name)).unwrap())])
    }

    #[test]
    fn a_glance_does_not_wait_for_a_long_look() {
        let folder = tempfile::tempdir().unwrap();
        let top = folder.path().to_owned();
        let _turn = hold(&TURN);
        let (done, end) = std::sync::mpsc::channel();
        thread::spawn(move || done.send(glance(&top, &HashSet::new(), soon()).is_ok()));
        assert!(end.recv_timeout(Duration::from_secs(20)).unwrap());
    }

    #[test]
    fn it_finds_what_stands_out() {
        let folder = tempfile::tempdir().unwrap();
        let top = folder.path();
        for (name, bytes) in [
            ("package.json", 10),
            ("src/a.js", 10),
            ("node_modules/x/index.js", 300_000),
            ("node_modules/x/package.json", 10),
            ("data/big.bin", 200_000),
            ("web/target/keep.txt", 10),
            ("lib/.git/HEAD", 10),
            ("lib/node_modules/y.js", 10),
            (".git/objects/pack", 100_000),
            ("node_modules/own/.git", 10),
            ("node_modules/own/package.json", 10),
            ("mirror/HEAD", 10),
            ("mirror/objects/pack/x", 10),
            ("mirror/refs/heads/main", 10),
        ] {
            write(top, name, bytes);
        }
        let found = look(top, &apart(top, "data"), soon()).unwrap();
        assert_eq!(
            names(&found.parts.iter().map(|part| part.path.clone()).collect::<Vec<_>>()),
            ["data", "node_modules"]
        );
        let [data, packages] = &found.parts[..] else { panic!("two parts") };
        assert!(!data.rebuildable && data.bytes >= 200_000 && data.bytes < 250_000);
        assert!(packages.rebuildable && packages.repository && packages.bytes >= 300_000 && packages.bytes < 350_000);
        assert_eq!((data.entries, packages.entries), (1, 2));
        assert_eq!(names(&found.repositories), ["lib", "mirror", "node_modules/own"]);
        assert_eq!(names(&found.loose), ["package.json", "src/a.js", "web/target/keep.txt"]);
        assert!(found.bytes >= 600_000 && found.files == 14 && found.unreadable == 0 && !found.cut);
        assert!(found.changed_at.unwrap() > 1_600_000_000_000);
    }

    #[test]
    fn a_folder_with_something_of_a_person_in_it_is_no_cache() {
        let folder = tempfile::tempdir().unwrap();
        for name in [
            "package.json",
            "node_modules/x/tax.pdf",
            "node_modules/x/package.json",
            "node_modules/@scope/y/package.json",
            ".next/BUILD_ID",
            ".next/tax.pdf",
            "a/CACHEDIR.TAG",
            "a/AuthKey.p8",
            "b/CACHEDIR.TAG",
            "b/results/run-1.csv",
            "web/package.json",
            "web/node_modules/mine/index.js",
        ] {
            write(folder.path(), name, 10);
        }
        for name in ["a", "b"] {
            let tag = folder.path().join(name).join("CACHEDIR.TAG");
            fs::write(tag, "Signature: 8a477f597d28d172789f06886806bc55\n").unwrap();
        }
        for search in [look, glance] {
            let found = search(folder.path(), &HashSet::new(), soon()).unwrap();
            let caches: Vec<_> =
                found.parts.iter().map(|part| (part.path.to_str().unwrap(), part.rebuildable)).collect();
            assert_eq!(
                caches,
                [(".next", false), ("a", false), ("b", false), ("node_modules", true), ("web/node_modules", false)]
            );
        }
    }

    #[test]
    fn the_print_of_a_folder_changes_with_every_file_in_it() {
        let folder = tempfile::tempdir().unwrap();
        for name in ["data/a", "data/deep/b", "data/deep/c"] {
            write(folder.path(), name, 10);
        }
        let apart = apart(folder.path(), "data");
        let print = || look(folder.path(), &apart, soon()).unwrap().parts[0].print;
        let mut prints = vec![print()];
        assert_eq!(print(), prints[0]);
        assert_eq!(look(&folder.path().join("data"), &HashSet::new(), soon()).unwrap().print, prints[0]);
        write(folder.path(), "data/deep/d", 10);
        prints.push(print());
        write(folder.path(), "data/a", 11);
        prints.push(print());
        fs::remove_file(folder.path().join("data/deep/b")).unwrap();
        prints.push(print());
        // Another file in the place of one, with the same size and date.
        let old = fs::metadata(folder.path().join("data/deep/c")).unwrap().modified().unwrap();
        write(folder.path(), "new", 10);
        fs::File::options().write(true).open(folder.path().join("new")).unwrap().set_modified(old).unwrap();
        fs::rename(folder.path().join("new"), folder.path().join("data/deep/c")).unwrap();
        prints.push(print());
        assert_eq!(prints.iter().collect::<HashSet<_>>().len(), 5);
    }

    #[test]
    fn a_quick_look_finds_a_repository_between_the_packages() {
        let folder = tempfile::tempdir().unwrap();
        for name in [
            "package.json",
            "node_modules/x/package.json",
            "node_modules/mine/.git/HEAD",
            "node_modules/@alex/lib/.git/HEAD",
            "api/pyproject.toml",
            "api/.venv/pyvenv.cfg",
            "api/.venv/src/kit/.git/HEAD",
        ] {
            write(folder.path(), name, 10);
        }
        for search in [look, glance] {
            let found = search(folder.path(), &HashSet::new(), soon()).unwrap();
            assert_eq!(
                names(&found.repositories),
                ["api/.venv/src/kit", "node_modules/@alex/lib", "node_modules/mine"]
            );
            assert!(found.parts.len() == 2 && found.parts.iter().all(|part| part.repository));
        }
    }

    #[test]
    fn a_glance_leaves_out_only_what_tools_make_again() {
        let folder = tempfile::tempdir().unwrap();
        for name in ["package.json", "node_modules/a/package.json", "data/deep/x.bin", ".next/tax.pdf", ".next/deep/y"]
        {
            write(folder.path(), name, 5000);
        }
        let apart = apart(folder.path(), "data");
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
    fn where_another_disk_begins_it_stops() {
        let top = Path::new(if cfg!(target_os = "macos") { "/System/Volumes" } else { "/dev" });
        let found = glance(top, &HashSet::new(), soon()).unwrap();
        assert!(!found.disks.is_empty());
        assert!(found.disks.iter().all(|disk| top.join(disk).is_dir()));
    }

    #[test]
    fn without_time_it_says_that_there_is_more() {
        let folder = tempfile::tempdir().unwrap();
        write(folder.path(), "a/b/c", 10);
        assert!(look(folder.path(), &HashSet::new(), Instant::now()).unwrap().cut);
        assert!(look(&folder.path().join("missing"), &HashSet::new(), soon()).is_err());
    }
}
