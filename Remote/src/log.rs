//! Log files that cannot grow without bound.

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

/// One file is moved aside at this size, and one older file is kept.
const LIMIT: u64 = 5 * 1024 * 1024;

/// A private log file, shared by every clone.
#[derive(Clone)]
pub struct LogFile(Arc<Mutex<Inner>>);

struct Inner {
    path: PathBuf,
    file: File,
    size: u64,
    limit: u64,
}

impl LogFile {
    pub fn open(path: &Path) -> io::Result<Self> {
        Self::with_limit(path, LIMIT)
    }

    fn with_limit(path: &Path, limit: u64) -> io::Result<Self> {
        let file = append(path)?;
        let size = file.metadata()?.len();
        Ok(Self(Arc::new(Mutex::new(Inner { path: path.to_owned(), file, size, limit }))))
    }

    pub fn line(&self, text: &str) {
        let _ = self.clone().write_all(format!("{text}\n").as_bytes());
    }
}

impl Inner {
    fn append(&mut self, bytes: &[u8]) -> io::Result<()> {
        if self.size > 0 && self.size + bytes.len() as u64 > self.limit {
            let mut older = self.path.clone().into_os_string();
            older.push(".1");
            // Someone may have removed the file; then there is only a new one.
            let is_moved = std::fs::rename(&self.path, older).is_ok();
            self.file = append(&self.path)?;
            if !is_moved {
                self.file.set_len(0)?;
            }
            self.size = 0;
        }
        self.file.write_all(bytes)?;
        self.size += bytes.len() as u64;
        Ok(())
    }
}

fn append(path: &Path) -> io::Result<File> {
    OpenOptions::new().create(true).append(true).mode(0o600).open(path)
}

impl Write for LogFile {
    /// Never fails. On a full disk a line is lost, and the service goes on:
    /// whoever logs would otherwise report the error on standard error, which
    /// is on the same disk, and end over that.
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let _ = self.0.lock().unwrap_or_else(PoisonError::into_inner).append(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for LogFile {
    type Writer = Self;

    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_log_keeps_two_bounded_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.log");
        let log = LogFile::with_limit(&path, 100).unwrap();
        for index in 0..100 {
            log.line(&format!("line {index}"));
        }
        let total: u64 = std::fs::read_dir(dir.path()).unwrap().map(|entry| entry.unwrap().metadata().unwrap().len()).sum();
        assert!(total <= 200, "{total} bytes");
        assert!(std::fs::read_to_string(&path).unwrap().contains("line 99"));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn a_log_that_cannot_be_moved_aside_starts_over() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.log");
        std::fs::create_dir_all(dir.path().join("a.log.1/in the way")).unwrap();
        let log = LogFile::with_limit(&path, 100).unwrap();
        for index in 0..100 {
            log.line(&format!("line {index}"));
        }
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.len() <= 100 && text.contains("line 99"), "{} bytes", text.len());
    }

    #[test]
    fn a_line_that_cannot_be_written_is_no_error() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.log");
        std::fs::write(&path, "").unwrap();
        let unwritable = File::open(&path).unwrap();
        let mut log = LogFile(Arc::new(Mutex::new(Inner { path, file: unwritable, size: 0, limit: 100 })));
        log.write_all(b"lost").unwrap();
    }
}
