//! Where the core keeps its files, and how it writes them.
//!
//! State is private to the user: the directory is `0700`, files are `0600`.
//! Every write happens under one lock that all cores on this directory share.

use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::PathBuf;

use serde::de::DeserializeOwned;

use crate::{Failure, Result};

/// Held until dropped, and released by the system if this process dies.
pub struct Lock(#[allow(dead_code)] File);

#[derive(Clone, Debug)]
pub struct StateDir(PathBuf);

impl StateDir {
    /// Use a directory, creating it if needed, and close it to other users.
    pub fn at(root: PathBuf) -> Result<Self> {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&root)
            .and_then(|()| fs::set_permissions(&root, fs::Permissions::from_mode(0o700)))
            .map_err(|error| {
                Failure::internal(format!("Quota cannot use {}: {error}", root.display()))
            })?;
        Ok(Self(root))
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }

    pub fn lock(&self) -> Result<Lock> {
        let lock = private()
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.path("lock"))
            .and_then(|file| file.lock().map(|()| Lock(file)));
        lock.map_err(failed("lock its data"))
    }

    /// Read a JSON file, or its default when it does not exist yet. A damaged
    /// one is an error: read as empty, it would drop every limit.
    pub fn read<T: DeserializeOwned + Default>(&self, name: &str) -> Result<T> {
        match fs::read(self.path(name)) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| {
                Failure::internal(format!("{} is damaged", self.path(name).display()))
            }),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(T::default()),
            Err(error) => Err(failed("read its data")(error)),
        }
    }

    /// Replace a file whole, or not at all. Needs the lock.
    pub fn write(&self, name: &str, bytes: &[u8]) -> Result<()> {
        let temporary = self.path(&format!(".{name}.tmp"));
        let written = private()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&temporary)
            .and_then(|mut file| {
                file.write_all(bytes)?;
                file.sync_all()?;
                fs::rename(&temporary, self.path(name))?;
                self.sync()
            });
        written.map_err(failed("save its data"))
    }

    /// Add one line to a file, and tell whether the file is new. Needs the lock.
    /// A failure means that nothing was added.
    pub fn append(&self, name: &str, line: &[u8]) -> Result<bool> {
        let appended = private()
            .read(true)
            .append(true)
            .create(true)
            .open(self.path(name))
            .and_then(|mut file| {
                let length = file.metadata()?.len();
                let new = length == 0;
                let mut bytes = Vec::with_capacity(line.len() + 2);
                if !new {
                    // Whoever wrote last may have died halfway: end that line first.
                    let mut last = [0];
                    file.seek(SeekFrom::End(-1))?;
                    file.read_exact(&mut last)?;
                    if last != *b"\n" {
                        bytes.push(b'\n');
                    }
                }
                bytes.extend_from_slice(line);
                bytes.push(b'\n');
                file.write_all(&bytes).inspect_err(|_| {
                    // A full disk can take part of it. Leave nothing that looks stored.
                    let _ = file.set_len(length);
                })?;
                // Stored and counted, even if a power cut could still lose it. As a
                // failure it would be sent again and count twice, each time it is tried.
                let synced = file
                    .sync_data()
                    .and_then(|()| if new { self.sync() } else { Ok(()) });
                if let Err(error) = synced {
                    eprintln!("dsh-quota: a request may not survive a power cut: {error}");
                }
                Ok(new)
            });
        appended.map_err(failed("save this request"))
    }

    /// Make new and renamed files survive a power cut.
    fn sync(&self) -> std::io::Result<()> {
        File::open(&self.0)?.sync_all()
    }
}

fn private() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.mode(0o600);
    options
}

pub fn failed(what: &str) -> impl FnOnce(std::io::Error) -> Failure {
    move |error| Failure::internal(format!("Quota cannot {what}: {error}"))
}
