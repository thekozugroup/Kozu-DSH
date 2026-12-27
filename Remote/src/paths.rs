//! Where dsh-remote keeps its files, and how it writes them.
//!
//! State is private to the user: directories are created `0700`, files `0600`,
//! and every file is replaced atomically so a crash never leaves half a config.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use rustix::fs::{FlockOperation, flock};
use serde::{Serialize, de::DeserializeOwned};

/// Overrides the state directory; tests and side-by-side installs use it.
pub const HOME_ENV: &str = "DSH_REMOTE_HOME";

/// The state directory of one role on this machine.
#[derive(Clone, Debug)]
pub struct StateDir {
    root: PathBuf,
}

impl StateDir {
    /// State of this machine acting as a Child.
    pub fn child() -> Result<Self> {
        Self::at(base()?.join("child"))
    }

    /// State of this machine acting as the Parent.
    pub fn parent() -> Result<Self> {
        Self::at(base()?.join("parent"))
    }

    /// Use one explicit directory, creating it if needed.
    pub fn at(root: PathBuf) -> Result<Self> {
        private_dir(&root)?;
        Ok(Self { root })
    }

    pub fn path(&self, name: &str) -> PathBuf {
        self.root.join(name)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Read a JSON file, or `None` when it does not exist.
    pub fn read_json<T: DeserializeOwned>(&self, name: &str) -> Result<Option<T>> {
        let path = self.path(name);
        match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).with_context(|| format!("{} is not valid", path.display())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error).with_context(|| format!("cannot read {}", path.display())),
        }
    }

    /// Replace a JSON file atomically.
    pub fn write_json<T: Serialize>(&self, name: &str, value: &T) -> Result<()> {
        let mut bytes = serde_json::to_vec_pretty(value)?;
        bytes.push(b'\n');
        write_private(&self.path(name), &bytes)
    }

    /// Run `change` while nobody else runs one: not another thread, and not
    /// the command line next to the service. For files that are read, changed
    /// and written back.
    pub fn exclusively<T>(&self, change: impl FnOnce() -> Result<T>) -> Result<T> {
        let path = self.path("files.lock");
        let lock =
            OpenOptions::new().create(true).truncate(false).write(true).mode(0o600).open(&path).with_context(|| format!("cannot open {}", path.display()))?;
        rustix::io::retry_on_intr(|| flock(&lock, FlockOperation::LockExclusive))?;
        change()
    }
}

/// The user's home directory.
pub fn home() -> Result<PathBuf> {
    match std::env::var_os("HOME") {
        Some(home) if !home.is_empty() => Ok(PathBuf::from(home)),
        _ => bail!("HOME is not set"),
    }
}

/// The folder `DSH_REMOTE_HOME` names, if it is set.
fn overridden() -> Result<Option<PathBuf>> {
    let path = std::env::var_os(HOME_ENV).filter(|path| !path.is_empty()).map(PathBuf::from);
    if path.as_ref().is_some_and(|path| !path.is_absolute()) {
        bail!("{HOME_ENV} must be an absolute path");
    }
    Ok(path)
}

/// Where threads keep downloads that can be fetched again. Its path has no
/// spaces, because many build tools cannot cope with them.
pub fn cache_dir() -> Result<PathBuf> {
    if let Some(path) = overridden()? {
        return Ok(path.join("cache"));
    }
    let home = home()?;
    if cfg!(target_os = "macos") {
        return Ok(home.join("Library/Caches/dsh-remote"));
    }
    Ok(std::env::var_os("XDG_CACHE_HOME").filter(|path| !path.is_empty()).map_or_else(|| home.join(".cache"), PathBuf::from).join("dsh-remote"))
}

/// Everything that this program may delete one day.
pub fn own_folders() -> Result<[PathBuf; 2]> {
    Ok([base()?, cache_dir()?])
}

fn base() -> Result<PathBuf> {
    if let Some(path) = overridden()? {
        return Ok(path);
    }
    let home = home()?;
    if cfg!(target_os = "macos") {
        return Ok(home.join("Library/Application Support/dsh-remote"));
    }
    Ok(std::env::var_os("XDG_STATE_HOME").filter(|path| !path.is_empty()).map_or_else(|| home.join(".local/state"), PathBuf::from).join("dsh-remote"))
}

/// Create a directory (and its parents) that only this user can open.
pub fn private_dir(path: &Path) -> Result<()> {
    fs::DirBuilder::new().recursive(true).mode(0o700).create(path).with_context(|| format!("cannot create {}", path.display()))?;
    let metadata = fs::metadata(path)?;
    if metadata.permissions().mode() & 0o077 != 0 {
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).with_context(|| format!("cannot restrict {}", path.display()))?;
    }
    Ok(())
}

/// Replace a file atomically with content only this user can read.
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    write_atomic(path, bytes, 0o600)
}

/// Replace a file atomically with the given mode.
pub fn write_atomic(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    let parent = path.parent().context("a file path needs a parent directory")?;
    let name = path.file_name().context("a file path needs a name")?.to_string_lossy();
    let temporary = parent.join(format!(".{name}.{}.tmp", random_hex(6)?));
    let written = (|| -> Result<()> {
        let mut file = OpenOptions::new().write(true).create_new(true).mode(mode).open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&temporary, path)?;
        Ok(())
    })();
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written.with_context(|| format!("cannot write {}", path.display()))
}

/// Remove a folder and everything in it. Some tools make their folders
/// read-only, Go for one, and nothing in such a folder can be deleted.
pub fn remove_tree(path: &Path) -> Result<()> {
    let mut chances = 3;
    let removed = loop {
        chances -= 1;
        match fs::remove_dir_all(path) {
            Err(error) if chances > 0 && error.kind() == ErrorKind::PermissionDenied => make_writable(path),
            // Somebody put a file there meanwhile.
            Err(error) if chances > 0 && error.kind() == ErrorKind::DirectoryNotEmpty => {}
            other => break other,
        }
    };
    match removed {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error).with_context(|| format!("cannot remove {}", path.display())),
        _ => Ok(()),
    }
}

fn make_writable(folder: &Path) {
    // Never through a link: what it leads to is not ours to change.
    let Ok(metadata) = folder.symlink_metadata() else { return };
    if !metadata.is_dir() {
        return;
    }
    let _ = fs::set_permissions(folder, fs::Permissions::from_mode(metadata.permissions().mode() | 0o700));
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            make_writable(&entry.path());
        }
    }
}

/// Bytes on disk of everything in a folder, not following links.
pub fn tree_size(path: &Path) -> u64 {
    let Ok(metadata) = path.symlink_metadata() else { return 0 };
    let own = metadata.blocks() * 512;
    if !metadata.is_dir() {
        return own;
    }
    own + fs::read_dir(path).into_iter().flatten().flatten().map(|entry| tree_size(&entry.path())).sum::<u64>()
}

/// `bytes` random bytes from the operating system, as lowercase hex.
pub fn random_hex(bytes: usize) -> Result<String> {
    Ok(data_encoding::HEXLOWER.encode(&random_bytes(bytes)?))
}

/// Random bytes from the operating system.
pub fn random_bytes(count: usize) -> Result<Vec<u8>> {
    let mut buffer = vec![0u8; count];
    getrandom::fill(&mut buffer).map_err(|error| anyhow::anyhow!("no system randomness: {error}"))?;
    Ok(buffer)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn files_are_private_and_replaced_whole() {
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::at(dir.path().join("state")).unwrap();
        state.write_json("a.json", &vec![1, 2, 3]).unwrap();
        state.write_json("a.json", &vec![4]).unwrap();
        assert_eq!(state.read_json::<Vec<u8>>("a.json").unwrap(), Some(vec![4]));
        assert_eq!(state.read_json::<Vec<u8>>("missing.json").unwrap(), None);
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&state.path("a.json")), 0o600);
        assert_eq!(mode(state.root()), 0o700);
        let leftovers = fs::read_dir(state.root()).unwrap().count();
        assert_eq!(leftovers, 1, "temporary files are removed");
    }

    #[test]
    fn a_change_waits_for_the_one_before() {
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::at(dir.path().join("state")).unwrap();
        state.write_json("count.json", &0).unwrap();
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    for _ in 0..10 {
                        state
                            .exclusively(|| {
                                let count: u32 = state.read_json("count.json")?.unwrap();
                                state.write_json("count.json", &(count + 1))
                            })
                            .unwrap();
                    }
                });
            }
        });
        assert_eq!(state.read_json::<u32>("count.json").unwrap(), Some(80));
    }

    #[test]
    fn a_read_only_tree_is_removed_but_not_what_it_links_to() {
        let dir = tempfile::tempdir().unwrap();
        let (tree, kept) = (dir.path().join("mod"), dir.path().join("kept"));
        fs::create_dir_all(tree.join("a/b")).unwrap();
        fs::create_dir(&kept).unwrap();
        fs::write(kept.join("file"), "x").unwrap();
        fs::write(tree.join("a/b/file"), vec![1; 10_000]).unwrap();
        std::os::unix::fs::symlink(&kept, tree.join("a/link")).unwrap();
        assert!((10_000..100_000).contains(&tree_size(&tree)));
        fs::set_permissions(&kept, fs::Permissions::from_mode(0o555)).unwrap();
        for folder in ["a/b", "a"] {
            fs::set_permissions(tree.join(folder), fs::Permissions::from_mode(0o555)).unwrap();
        }
        remove_tree(&tree).unwrap();
        assert!(!tree.exists());
        assert_eq!(fs::metadata(&kept).unwrap().permissions().mode() & 0o777, 0o555);
        remove_tree(&tree).unwrap();
        fs::set_permissions(&kept, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn an_open_directory_is_closed_to_others() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("loose");
        fs::create_dir(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        private_dir(&path).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o700);
    }
}
