//! Deletes folders for good. Only for what can be made again, or was only ever
//! meant for a while: everything else goes to the Trash.

use std::ffi::CString;
use std::fs;
use std::io;
use std::os::fd::{AsFd, BorrowedFd};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use rustix::fs::{AtFlags, Dir, FileType, Mode, OFlags, fchmod, fstat, openat, statat, unlinkat};
use rustix::io::Errno;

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

/// Move a folder out of the way in one step, then delete it. Nobody ever finds
/// half of it: what a stop interrupts is found in `aside` the next time.
pub fn take_away(folder: &Path, aside: &Path) -> io::Result<()> {
    fs::create_dir_all(aside)?;
    let gone = aside.join(unused_name());
    match fs::rename(folder, &gone) {
        Ok(()) => delete(&gone),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        // `aside` can be on another disk. Then there is only one way.
        Err(error) if error.kind() == io::ErrorKind::CrossesDevices => delete(folder),
        Err(error) => Err(error),
    }
}

/// Finish what was interrupted.
pub fn finish(aside: &Path) {
    for entry in fs::read_dir(aside).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with(GONE) {
            let _ = delete(&entry.path());
        }
    }
}

const GONE: &str = "gone-";

pub fn unused_name() -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let number = NEXT.fetch_add(1, Ordering::Relaxed);
    PathBuf::from(format!("{GONE}{}-{:x}-{number}", std::process::id(), crate::project::now()))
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
    fn what_was_interrupted_is_finished_later() {
        let top = tempfile::tempdir().unwrap();
        let (folder, aside) = (top.path().join("cache"), top.path().join("aside"));
        fs::create_dir_all(folder.join("deep")).unwrap();
        take_away(&folder, &aside).unwrap();
        assert!(!folder.exists() && fs::read_dir(&aside).unwrap().next().is_none());
        fs::create_dir_all(aside.join(unused_name()).join("rest")).unwrap();
        fs::create_dir_all(aside.join("else")).unwrap();
        finish(&aside);
        let left: Vec<_> = fs::read_dir(&aside).unwrap().map(|entry| entry.unwrap().file_name()).collect();
        assert_eq!(left, ["else"]);
    }
}
