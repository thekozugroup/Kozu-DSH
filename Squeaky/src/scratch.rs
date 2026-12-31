//! What threads need only for a while: a folder for each of them, and what they
//! or DeepSeek Harness left elsewhere in the folder for temporary files.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::delete::{self, take_away};
use crate::walk;
use crate::{Failure, Result};

/// One folder in the system's folder for temporary files, which no other user
/// can see into. In it, each thread has one of its own.
#[derive(Clone, Debug)]
pub struct Scratch {
    base: PathBuf,
}

/// What a thread keeps for a while.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Held {
    pub name: String,
    pub bytes: u64,
    pub files: u64,
    /// When something in it last changed, in epoch milliseconds.
    pub changed_at: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gone {
    pub count: u64,
    pub bytes: u64,
}

/// A file that a thread wrote, as it was then.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stray {
    pub path: PathBuf,
    pub bytes: u64,
    /// In epoch milliseconds.
    pub changed_at: i64,
}

fn failed(what: &str, path: &Path) -> impl FnOnce(std::io::Error) -> Failure {
    let what = format!("Squeaky cannot {what} {}", path.display());
    move |error| Failure::new("internal", format!("{what}: {error}"))
}

impl Scratch {
    pub fn at(base: PathBuf) -> Self {
        Self { base }
    }

    /// The folder of a thread, made when it is missing.
    pub fn open(&self, name: &str) -> Result<PathBuf> {
        let folder = self.folder(name)?;
        for path in [&self.base, &folder] {
            match fs::DirBuilder::new().mode(0o700).create(path) {
                Err(error) if error.kind() != ErrorKind::AlreadyExists => return Err(failed("make", path)(error)),
                _ => {}
            }
            if !private(path) {
                return Err(Failure::new("internal", format!("{} is not a folder of this user alone", path.display())));
            }
        }
        Ok(folder)
    }

    pub fn list(&self) -> Vec<Held> {
        let names = fs::read_dir(&self.base)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| entry.file_name().into_string().ok());
        let mut held: Vec<_> = names
            .filter_map(|name| {
                let folder = self.folder(&name).ok().filter(|folder| private(folder))?;
                let found = walk::look(&folder, &HashSet::new(), Instant::now() + Duration::from_secs(20)).ok()?;
                let changed_at = found.changed_at.max(modified(&folder)).unwrap_or_default();
                // An empty folder takes space too, but nobody would call it that.
                let bytes = if found.files == 0 { 0 } else { found.bytes };
                Some(Held { name, bytes, files: found.files, changed_at })
            })
            .collect();
        held.sort_by(|a, b| a.name.cmp(&b.name));
        held
    }

    /// Delete the folder of a thread with everything in it.
    pub fn close(&self, name: &str) -> Result<Gone> {
        let folder = self.folder(name)?;
        if !private(&folder) {
            return Ok(Gone::default());
        }
        let found = walk::look(&folder, &HashSet::new(), Instant::now() + Duration::from_secs(20)).unwrap_or_default();
        take_away(&folder, &self.base).map_err(failed("delete", &folder))?;
        // Only works when it was the last one.
        let _ = fs::remove_dir(&self.base);
        Ok(if found.files == 0 { Gone::default() } else { Gone { count: 1, bytes: found.bytes } })
    }

    /// Delete what a stop interrupted.
    pub fn finish(&self) {
        if private(&self.base) {
            delete::finish(&self.base);
        }
    }

    fn folder(&self, name: &str) -> Result<PathBuf> {
        let good = name.len() == 12 && name.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
        if good {
            Ok(self.base.join(name))
        } else {
            Err(Failure::new("invalid", "This is not the name of a thread's folder"))
        }
    }
}

/// Whether this is a real folder of this user that nobody else can write to.
fn private(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|about| {
        about.is_dir() && about.uid() == rustix::process::geteuid().as_raw() && about.permissions().mode() & 0o022 == 0
    })
}

fn modified(path: &Path) -> Option<i64> {
    fs::symlink_metadata(path).ok().map(|about| milliseconds(&about))
}

fn milliseconds(about: &fs::Metadata) -> i64 {
    about.mtime().saturating_mul(1000).saturating_add(about.mtime_nsec() / 1_000_000)
}

/// Delete files that threads wrote straight into the folders for temporary
/// files, unless somebody has changed them since.
pub fn remove_strays(files: &[Stray], roots: &[PathBuf]) -> Gone {
    let mut gone = Gone::default();
    for file in files {
        let ours = fs::symlink_metadata(&file.path).is_ok_and(|about| {
            about.is_file()
                && about.uid() == rustix::process::geteuid().as_raw()
                && about.len() == file.bytes
                && milliseconds(&about) == file.changed_at
        });
        // The folder it is in must really be there: a link could lead out.
        let place = file.path.parent().and_then(|parent| fs::canonicalize(parent).ok());
        let temporary = place.is_some_and(|place| {
            roots.iter().any(|root| fs::canonicalize(root).is_ok_and(|root| place.starts_with(root)))
        });
        if ours && temporary && fs::remove_file(&file.path).is_ok() {
            gone.count += 1;
            gone.bytes += file.bytes;
        }
    }
    gone
}

/// The logs that DeepSeek Harness writes for long commands and never deletes.
/// Each name has the number of the program that wrote it, so those of programs
/// that ended can be told apart.
pub fn leftovers(root: &Path, clear: bool) -> Gone {
    let mut gone = Gone::default();
    for entry in fs::read_dir(root).into_iter().flatten().flatten() {
        let (path, name) = (entry.path(), entry.file_name());
        if !name.to_str().and_then(|name| name.strip_prefix("dsh-subprocess-")).is_some_and(is_random)
            || !private(&path)
        {
            continue;
        }
        let logs: Vec<_> = fs::read_dir(&path).into_iter().flatten().flatten().collect();
        let writers: Option<Vec<i32>> = logs.iter().map(|log| writer(log.file_name().to_str()?)).collect();
        if logs.is_empty() || !writers.is_some_and(|writers| writers.into_iter().all(ended)) {
            continue;
        }
        let bytes: u64 = logs.iter().filter_map(|log| log.metadata().ok()).map(|about| walk::space(&about)).sum();
        if !clear || delete::delete(&path).is_ok() {
            gone.count += 1;
            gone.bytes += bytes;
        }
    }
    gone
}

/// The end of a name that Node made up.
fn is_random(end: &str) -> bool {
    end.len() == 6 && end.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn writer(log: &str) -> Option<i32> {
    log.strip_prefix("dsh-subprocess-")?.split_once('-')?.0.parse().ok()
}

pub fn ended(program: i32) -> bool {
    let Some(program) = rustix::process::Pid::from_raw(program) else { return false };
    rustix::process::test_kill_process(program) == Err(rustix::io::Errno::SRCH)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::os::unix::fs::symlink;

    use super::*;

    const THREAD: &str = "0123456789ab";

    fn scratch() -> (tempfile::TempDir, Scratch) {
        let top = tempfile::tempdir().unwrap();
        let scratch = Scratch::at(fs::canonicalize(top.path()).unwrap().join("squeaky-abc123"));
        (top, scratch)
    }

    #[test]
    fn a_thread_has_its_folder_until_it_ends() {
        let (_top, scratch) = scratch();
        let folder = scratch.open(THREAD).unwrap();
        assert_eq!(scratch.open(THREAD).unwrap(), folder);
        assert_eq!(fs::metadata(&folder).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(scratch.list()[0].bytes, 0);
        fs::create_dir(folder.join("deep")).unwrap();
        fs::write(folder.join("deep/try.py"), vec![1; 9000]).unwrap();
        let [held] = &scratch.list()[..] else { panic!("one thread") };
        assert!(held.name == THREAD && held.files == 1 && held.bytes >= 9000 && held.changed_at > 1_600_000_000_000);
        let gone = scratch.close(THREAD).unwrap();
        assert!(gone.count == 1 && gone.bytes >= 9000);
        assert!(!scratch.base.exists());
        assert_eq!(scratch.close(THREAD).unwrap(), Gone::default());
    }

    #[test]
    fn a_name_cannot_lead_elsewhere_and_a_link_is_not_a_folder() {
        let (top, scratch) = scratch();
        for name in ["", "../../etc", "0123456789AB", "0123456789abc"] {
            assert_eq!(scratch.open(name).unwrap_err().code, "invalid", "{name}");
        }
        let elsewhere = top.path().join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        fs::write(elsewhere.join("mine"), "x").unwrap();
        symlink(&elsewhere, &scratch.base).unwrap();
        assert!(scratch.open(THREAD).is_err() && elsewhere.join("mine").exists());
        fs::remove_file(&scratch.base).unwrap();
        fs::DirBuilder::new().mode(0o700).create(&scratch.base).unwrap();
        symlink(&elsewhere, scratch.base.join(THREAD)).unwrap();
        assert!(scratch.open(THREAD).is_err());
        assert_eq!(scratch.close(THREAD).unwrap(), Gone::default());
        assert!(elsewhere.join("mine").exists());
    }

    #[test]
    fn a_stray_file_goes_only_when_it_is_still_the_same() {
        let top = tempfile::tempdir().unwrap();
        let root = top.path().join("tmp");
        fs::create_dir(&root).unwrap();
        let stray = |path: PathBuf| {
            let about = fs::metadata(&path).unwrap();
            Stray { path, bytes: about.len(), changed_at: milliseconds(&about) }
        };
        for name in ["same.py", "changed.py"] {
            fs::write(root.join(name), "print(1)").unwrap();
        }
        fs::write(top.path().join("outside.py"), "print(1)").unwrap();
        symlink(top.path(), root.join("way-out")).unwrap();
        let files = [
            stray(root.join("same.py")),
            stray(root.join("changed.py")),
            stray(top.path().join("outside.py")),
            stray(root.join("way-out/outside.py")),
        ];
        fs::write(root.join("changed.py"), "print(12)").unwrap();
        assert_eq!(remove_strays(&files, std::slice::from_ref(&root)).count, 1);
        assert!(
            !root.join("same.py").exists()
                && root.join("changed.py").exists()
                && top.path().join("outside.py").exists()
        );
    }

    #[test]
    fn only_the_logs_of_programs_that_ended_are_left_over() {
        let top = tempfile::tempdir().unwrap();
        let mut ended = std::process::Command::new("true").spawn().unwrap();
        ended.wait().unwrap();
        let log = |folder: &str, program: u32| {
            let folder = top.path().join(folder);
            fs::DirBuilder::new().mode(0o700).recursive(true).create(&folder).unwrap();
            fs::write(folder.join(format!("dsh-subprocess-{program}-1-0123456789ab-bash.log")), vec![1; 5000]).unwrap();
        };
        log("dsh-subprocess-aB3xY9", ended.id());
        log("dsh-subprocess-aB3xY8", std::process::id());
        log("dsh-subprocess-notes", ended.id());
        log("mine", ended.id());
        assert_eq!(leftovers(top.path(), false).count, 1);
        let gone = leftovers(top.path(), true);
        assert!(gone.count == 1 && gone.bytes >= 5000);
        let mut left: Vec<_> =
            fs::read_dir(top.path()).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, ["dsh-subprocess-aB3xY8", "dsh-subprocess-notes", "mine"]);
    }
}
