//! Deletes folders for good. Only for what can be made again, or was only ever
//! meant for a while: everything else goes to the Trash.

use std::ffi::CString;
use std::fs;
use std::io;
use std::os::fd::{AsFd, BorrowedFd};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::thread;

use rustix::fs::{AtFlags, Dir, FileType, Mode, OFlags, fchmod, fstat, openat, statat, unlinkat};
use rustix::io::Errno;

use crate::command::{Limit, has_ended, run};

/// Folders in folders beyond this are nobody's cache.
const DEEPEST: usize = 200;

/// Delete a folder and everything in it. What a link leads to stays, and so
/// does what is on another disk. What cannot be deleted is left, and reported.
pub fn delete(folder: &Path) -> io::Result<()> {
    let (Some(parent), Some(name)) = (folder.parent(), folder.file_name()) else {
        return Err(io::ErrorKind::InvalidInput.into());
    };
    let parent = fs::File::open(parent)?;
    let name = CString::new(name.as_encoded_bytes())?;
    let about = match statat(&parent, &name, AtFlags::SYMLINK_NOFOLLOW) {
        Err(Errno::NOENT) => return Ok(()),
        about => about?,
    };
    if FileType::from_raw_mode(about.st_mode) != FileType::Directory {
        return Ok(unlinkat(&parent, &name, AtFlags::empty())?);
    }
    remove(parent.as_fd(), &name, disk(&about), 0).map_err(io::Error::from)
}

#[allow(clippy::unnecessary_cast)] // The type differs between systems.
fn disk(about: &rustix::fs::Stat) -> u64 {
    about.st_dev as u64
}

fn remove(parent: BorrowedFd, name: &CString, on: u64, depth: usize) -> rustix::io::Result<()> {
    if depth > DEEPEST {
        return Err(Errno::NAMETOOLONG);
    }
    let open =
        || openat(parent, name, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty());
    let folder = match open() {
        // A folder can be closed to its own user. Its parent was opened by us.
        Err(Errno::ACCESS) => rustix::fs::chmodat(parent, name, Mode::RWXU, AtFlags::empty()).and_then(|()| open())?,
        Err(Errno::NOENT) => return Ok(()),
        folder => folder?,
    };
    if disk(&fstat(&folder)?) != on {
        return Err(Errno::XDEV);
    }
    let mut first = Ok(());
    // Deleting while reading a folder can make names go missing from the list.
    let entries: Vec<_> = Dir::read_from(&folder)?.collect();
    let mut opened = false;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name().to_owned();
        if name.as_bytes() == b"." || name.as_bytes() == b".." {
            continue;
        }
        let kind = match entry.file_type() {
            FileType::Unknown => statat(&folder, &name, AtFlags::SYMLINK_NOFOLLOW)
                .map_or(FileType::Unknown, |about| FileType::from_raw_mode(about.st_mode)),
            kind => kind,
        };
        let take = || {
            if kind == FileType::Directory {
                remove(folder.as_fd(), &name, on, depth + 1)
            } else {
                unlinkat(&folder, &name, AtFlags::empty())
            }
        };
        let mut done = take();
        // Go keeps its modules in folders that nobody may write to.
        if done == Err(Errno::ACCESS) && !opened {
            opened = fchmod(&folder, Mode::RWXU).is_ok();
            done = take();
        }
        if let Err(error) = done
            && error != Errno::NOENT
        {
            first = first.and(Err(error));
        }
    }
    first?;
    match unlinkat(parent, name, AtFlags::REMOVEDIR) {
        Err(Errno::NOENT) => Ok(()),
        done => done,
    }
}

/// A folder that was moved out of the way. What a stop interrupts is found there
/// the next time, so nobody ever finds half of it in its place.
#[derive(Debug)]
pub struct Aside {
    from: PathBuf,
    now: PathBuf,
}

impl Aside {
    /// Move a folder out of the way in one step. Fails when `aside` is on another disk.
    pub fn put(folder: &Path, aside: &Path) -> io::Result<Self> {
        fs::create_dir_all(aside)?;
        let now = aside.join(unused_name());
        unlocking(folder, || fs::rename(folder, &now))?;
        Ok(Self { from: folder.to_owned(), now })
    }

    pub fn delete(&self) -> io::Result<()> {
        unlocking(&self.now, || delete(&self.now))
    }

    pub fn put_back(&self) -> io::Result<()> {
        fs::rename(&self.now, &self.from)
    }

    /// Where it is now.
    pub fn place(self) -> PathBuf {
        self.now
    }
}

/// Deletes what is out of the way, one folder after the other, while nobody
/// waits for it. What it cannot finish is found at the next start.
#[derive(Debug)]
pub struct Sweeper {
    queue: Sender<PathBuf>,
    left: Arc<AtomicUsize>,
}

impl Sweeper {
    pub fn start() -> Self {
        let (queue, folders) = channel::<PathBuf>();
        let left = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&left);
        thread::spawn(move || {
            for folder in folders {
                let _ = unlocking(&folder, || delete(&folder));
                count.fetch_sub(1, Ordering::SeqCst);
            }
        });
        Self { queue, left }
    }

    pub fn add(&self, folder: PathBuf) {
        self.left.fetch_add(1, Ordering::SeqCst);
        // It listens for as long as this lives.
        let _ = self.queue.send(folder);
    }

    pub fn is_busy(&self) -> bool {
        self.left.load(Ordering::SeqCst) > 0
    }
}

/// Delete a folder. If that does not work, what is left of it is in its place again.
pub fn take_away(folder: &Path, aside: &Path) -> io::Result<()> {
    match Aside::put(folder, aside) {
        Ok(moved) => moved.delete().inspect_err(|_| {
            let _ = moved.put_back();
        }),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        // Then there is only one way.
        Err(error) if error.kind() == io::ErrorKind::CrossesDevices => unlocking(folder, || delete(folder)),
        Err(error) => Err(error),
    }
}

/// On a Mac a file can be locked, and then nobody can delete it or the folders around it.
fn unlocking(folder: &Path, act: impl Fn() -> io::Result<()>) -> io::Result<()> {
    match act() {
        Err(error) if cfg!(target_os = "macos") && error.kind() == io::ErrorKind::PermissionDenied => {
            let mut unlock = std::process::Command::new("/usr/bin/chflags");
            unlock.args(["-R", "nouchg,nouappnd"]).arg(folder);
            match run(&mut unlock, None, Limit::new(60, 4096)) {
                Ok(output) if output.success() => act(),
                _ => Err(error),
            }
        }
        done => done,
    }
}

/// What an earlier run put aside and could not delete to the end.
pub fn rest(aside: &Path) -> Vec<PathBuf> {
    let entries = fs::read_dir(aside).into_iter().flatten().flatten();
    entries
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(GONE) && is_left(entry))
        .map(|entry| entry.path())
        .collect()
}

/// Whether the program that made something for a moment has ended. The second
/// part of the name is its number. This one has made nothing before it asks.
pub fn is_left(entry: &fs::DirEntry) -> bool {
    let maker = entry.file_name().to_string_lossy().split('-').nth(1).and_then(|number| number.parse().ok());
    maker.is_some_and(|maker: i32| maker.unsigned_abs() == std::process::id() || has_ended(maker))
}

const GONE: &str = "gone-";

pub fn unused_name() -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let number = NEXT.fetch_add(1, Ordering::Relaxed);
    PathBuf::from(format!("{GONE}{}-{:x}-{number}", std::process::id(), crate::now()))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::os::unix::fs::{PermissionsExt, symlink};

    use super::*;

    #[test]
    fn it_deletes_a_folder_and_not_what_its_links_lead_to() {
        let top = tempfile::tempdir().unwrap();
        let (gone, stays) = (top.path().join("gone"), top.path().join("stays"));
        fs::create_dir_all(gone.join("a/b/c")).unwrap();
        fs::create_dir_all(&stays).unwrap();
        fs::write(stays.join("file"), "mine").unwrap();
        fs::write(gone.join("a/b/file\nodd"), "x").unwrap();
        symlink(&stays, gone.join("a/link")).unwrap();
        symlink("nowhere", gone.join("dead")).unwrap();
        // As Go does with its modules.
        fs::write(gone.join("a/b/c/module"), "x").unwrap();
        fs::set_permissions(gone.join("a/b/c"), fs::Permissions::from_mode(0o555)).unwrap();
        fs::set_permissions(gone.join("a/b"), fs::Permissions::from_mode(0o000)).unwrap();
        delete(&gone).unwrap();
        assert!(!gone.exists());
        assert_eq!(fs::read_to_string(stays.join("file")).unwrap(), "mine");
        delete(&gone).unwrap();
    }

    #[test]
    fn a_link_is_deleted_as_a_link() {
        let top = tempfile::tempdir().unwrap();
        let stays = top.path().join("stays");
        fs::create_dir(&stays).unwrap();
        symlink(&stays, top.path().join("link")).unwrap();
        delete(&top.path().join("link")).unwrap();
        assert!(stays.exists() && fs::symlink_metadata(top.path().join("link")).is_err());
    }

    #[test]
    fn a_folder_that_was_put_aside_can_come_back() {
        let top = tempfile::tempdir().unwrap();
        let (folder, aside) = (top.path().join("cache"), top.path().join("aside"));
        fs::create_dir_all(folder.join("deep")).unwrap();
        let moved = Aside::put(&folder, &aside).unwrap();
        assert!(!folder.exists());
        moved.put_back().unwrap();
        assert!(folder.join("deep").exists() && fs::read_dir(&aside).unwrap().next().is_none());
        assert_eq!(Aside::put(&top.path().join("missing"), &aside).unwrap_err().kind(), io::ErrorKind::NotFound);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_locked_file_goes_with_its_folder() {
        let top = tempfile::tempdir().unwrap();
        let (folder, aside) = (top.path().join("cache"), top.path().join("aside"));
        fs::create_dir_all(folder.join("deep")).unwrap();
        fs::write(folder.join("deep/program"), "x").unwrap();
        let lock = std::process::Command::new("chflags").arg("uchg").arg(folder.join("deep/program")).status();
        assert!(lock.unwrap().success());
        take_away(&folder, &aside).unwrap();
        assert!(!folder.exists() && fs::read_dir(&aside).unwrap().next().is_none());
    }

    #[test]
    fn what_was_interrupted_is_finished_later() {
        let top = tempfile::tempdir().unwrap();
        let (folder, aside) = (top.path().join("cache"), top.path().join("aside"));
        fs::create_dir_all(folder.join("deep")).unwrap();
        take_away(&folder, &aside).unwrap();
        assert!(!folder.exists() && fs::read_dir(&aside).unwrap().next().is_none());
        fs::create_dir_all(aside.join(unused_name()).join("rest")).unwrap();
        fs::create_dir_all(aside.join("else")).unwrap();
        // Another one that runs is still at it.
        let other = aside.join(format!("{GONE}1-0-0"));
        fs::create_dir_all(&other).unwrap();
        for path in rest(&aside) {
            delete(&path).unwrap();
        }
        let mut left: Vec<_> = fs::read_dir(&aside).unwrap().map(|entry| entry.unwrap().path()).collect();
        left.sort();
        assert_eq!(left, [aside.join("else"), other]);
    }
}
