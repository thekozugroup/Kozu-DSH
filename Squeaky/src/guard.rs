//! Folders that stay, whatever is in them.

use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::{Failure, Result};

/// Why a folder cannot be removed here.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Stays {
    /// It is the home folder, one of its usual folders, or holds them.
    Home,
    /// It belongs to the system, or is a whole disk.
    System,
    /// DeepSeek Harness keeps its own files there.
    Dsh,
    /// Another project is in it.
    HoldsProject,
    /// Another disk begins somewhere in it.
    HoldsDisk,
    /// It is a part of a larger project.
    Part,
    /// It is one more checkout of a project that is elsewhere.
    Checkout,
    /// It belongs to somebody else.
    NotYours,
    /// The way to it leads through a link.
    Link,
}

impl Stays {
    pub fn failure(self) -> Failure {
        let message = match self {
            Self::Home => "This is one of the main folders of your account",
            Self::System => "This folder belongs to the system or is a whole disk",
            Self::Dsh => "DeepSeek Harness keeps its own files here",
            Self::HoldsProject => "Another project is inside this folder",
            Self::HoldsDisk => "Another disk is inside this folder",
            Self::Part => "This folder is a part of a larger project",
            Self::Checkout => "Another folder holds the history of this project",
            Self::NotYours => "This folder belongs to another user",
            Self::Link => "The way to this folder leads through a link",
        };
        Failure::new("stays", message)
    }
}

/// What is around a project on this computer.
#[derive(Clone, Debug, Default)]
pub struct Around {
    /// Where DeepSeek Harness keeps its files.
    pub dsh: Option<PathBuf>,
    /// The folders of all projects, also this one.
    pub projects: Vec<PathBuf>,
}

/// Folders of the system. With a star, also everything in them.
const SYSTEM: &[&str] = &[
    "/",
    "/applications",
    "/library",
    "/network",
    "/private",
    "/private/tmp",
    "/private/var",
    "/users",
    "/users/shared",
    "/volumes",
    "/cores",
    "/home",
    "/root",
    "/tmp",
    "/var",
    "/opt",
    "/opt/homebrew",
    "/srv",
    "/mnt",
    "/media",
    "/system*",
    "/bin*",
    "/sbin*",
    "/usr*",
    "/etc*",
    "/private/etc*",
    "/dev*",
    "/proc*",
    "/sys*",
    "/boot*",
    "/lib*",
    "/run*",
    "/snap*",
];

/// Folders that every account has.
const USUAL: &[&str] = &[
    "applications",
    "desktop",
    "developer",
    "documents",
    "downloads",
    "library",
    "movies",
    "music",
    "pictures",
    "public",
    "sites",
    "templates",
    "videos",
    "bin",
    "snap",
];

/// Why a folder has to stay, as far as its place tells.
pub fn stays(folder: &Path, around: &Around) -> Option<Stays> {
    if has_link(folder) {
        return Some(Stays::Link);
    }
    let about = fs::symlink_metadata(folder).ok()?;
    if is_system(folder)
        || folder
            .parent()
            .and_then(|parent| fs::metadata(parent).ok())
            .is_some_and(|parent| parent.dev() != about.dev())
    {
        return Some(Stays::System);
    }
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from).filter(|home| home.is_absolute()) {
        if holds(folder, &home) {
            return Some(Stays::Home);
        }
        if let Some(inside) = path_in(&home, folder) {
            let mut names = inside.iter().map(|name| name.to_string_lossy().to_lowercase());
            let (first, second, deeper) = (names.next().unwrap_or_default(), names.next(), names.next().is_some());
            let own_library = first == "library"
                && !(deeper && matches!(second.as_deref(), Some("mobile documents" | "cloudstorage")));
            if first.starts_with('.') || own_library || second.is_none() && USUAL.contains(&first.as_str()) {
                return Some(Stays::Home);
            }
        }
    }
    if around.dsh.as_deref().is_some_and(|dsh| holds(folder, dsh) || holds(dsh, folder)) {
        return Some(Stays::Dsh);
    }
    if around.projects.iter().any(|project| holds(folder, project) && !same(folder, project)) {
        return Some(Stays::HoldsProject);
    }
    (about.uid() != rustix::process::geteuid().as_raw()).then_some(Stays::NotYours)
}

/// The same as a check that fails.
pub fn allow(folder: &Path, around: &Around) -> Result<()> {
    if !folder.is_absolute()
        || folder
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir | std::path::Component::CurDir))
    {
        return Err(Failure::new("invalid", "A folder needs its full path"));
    }
    match fs::symlink_metadata(folder) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(Failure::new("missing", "This folder does not exist any more"));
        }
        Err(error) => return Err(Failure::new("unreadable", error.to_string())),
        Ok(about) if !about.is_dir() => return Err(Failure::new("missing", "This is not a folder any more")),
        Ok(_) => {}
    }
    stays(folder, around).map_or(Ok(()), |why| Err(why.failure()))
}

fn has_link(path: &Path) -> bool {
    path.ancestors().any(|part| fs::symlink_metadata(part).is_ok_and(|about| about.is_symlink()))
}

fn is_system(folder: &Path) -> bool {
    let path = folder.to_string_lossy().to_lowercase();
    SYSTEM.iter().any(|known| match known.strip_suffix('*') {
        Some(start) => path.strip_prefix(start).is_some_and(|rest| rest.is_empty() || rest.starts_with('/')),
        None => path == *known,
    })
}

/// Whether `inner` is `outer` or somewhere in it. Names can be written in more
/// than one way, so the folders themselves are compared.
pub fn holds(outer: &Path, inner: &Path) -> bool {
    path_in(outer, inner).is_some()
}

/// The way from `outer` to `inner`, if there is one.
fn path_in(outer: &Path, inner: &Path) -> Option<PathBuf> {
    let real = fs::canonicalize(inner).unwrap_or_else(|_| inner.to_owned());
    let found = real.ancestors().find(|part| same(part, outer)).map(Path::to_owned);
    found.and_then(|start| real.strip_prefix(start).ok().map(Path::to_owned))
}

pub fn same(a: &Path, b: &Path) -> bool {
    match (fs::metadata(a), fs::metadata(b)) {
        (Ok(a), Ok(b)) => (a.dev(), a.ino()) == (b.dev(), b.ino()),
        _ => a == b,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::os::unix::fs::symlink;

    use super::*;

    fn folder() -> (tempfile::TempDir, PathBuf) {
        let folder = tempfile::tempdir().unwrap();
        let real = fs::canonicalize(folder.path()).unwrap();
        (folder, real)
    }

    #[test]
    fn the_system_and_the_home_folder_stay() {
        let around = Around::default();
        for path in ["/", "/usr", "/usr/lib", "/etc", "/dev"] {
            assert!(matches!(stays(Path::new(path), &around), Some(Stays::System | Stays::Link)), "{path}");
        }
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap();
        assert!(stays(&home, &around).is_some());
        assert!(!is_system(Path::new("/Users/alex/usr")) && !is_system(Path::new("/libs/project")));
        assert!(is_system(Path::new("/System/Library")) && is_system(Path::new("/Volumes")));
    }

    #[test]
    fn a_folder_with_another_project_stays() {
        let (_guard, top) = folder();
        let (outer, inner, beside) = (top.join("work"), top.join("work/app"), top.join("work-old"));
        for path in [&inner, &beside] {
            fs::create_dir_all(path).unwrap();
        }
        let around = Around { dsh: None, projects: vec![outer.clone(), inner.clone(), beside.clone()] };
        assert_eq!(stays(&outer, &around), Some(Stays::HoldsProject));
        assert_eq!(stays(&inner, &around), None);
        // Its name begins like the other, and it still is another folder.
        assert_eq!(stays(&beside, &around), None);
    }

    #[test]
    fn the_folder_of_dsh_stays_from_both_sides() {
        let (_guard, top) = folder();
        let dsh = top.join("state/dsh");
        fs::create_dir_all(dsh.join("data/inner")).unwrap();
        let around = Around { dsh: Some(dsh.clone()), projects: Vec::new() };
        assert_eq!(stays(&top.join("state"), &around), Some(Stays::Dsh));
        assert_eq!(stays(&dsh.join("data/inner"), &around), Some(Stays::Dsh));
    }

    #[test]
    fn a_link_on_the_way_is_noticed() {
        let (_guard, top) = folder();
        fs::create_dir_all(top.join("real/project")).unwrap();
        symlink(top.join("real"), top.join("link")).unwrap();
        assert_eq!(stays(&top.join("link/project"), &Around::default()), Some(Stays::Link));
        assert_eq!(allow(&top.join("real/project"), &Around::default()).map_err(|failure| failure.code), Ok(()));
        assert_eq!(allow(&top.join("real/../real"), &Around::default()).unwrap_err().code, "invalid");
        assert_eq!(allow(&top.join("gone"), &Around::default()).unwrap_err().code, "missing");
    }
}
