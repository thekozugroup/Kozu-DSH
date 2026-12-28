//! One folder per project, in one place, outside cloud sync.

use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use anyhow::{Context, Result, bail};

use crate::config::now;
use crate::paths::{StateDir, home, own_folders};
use crate::proto::{Failure, Project};

const REGISTRY_FILE: &str = "projects.json";
const MAX_NAME: usize = 80;

/// The project folders of this device.
pub struct Projects {
    root: PathBuf,
    state: StateDir,
}

/// The projects root as it really is on disk.
pub struct Inventory {
    pub projects: Vec<Project>,
    /// Registered projects whose folder is gone.
    pub missing: Vec<Project>,
    /// Anything else in the root, which should be empty of it.
    pub strays: Vec<PathBuf>,
}

impl Projects {
    pub fn new(root: PathBuf, state: StateDir) -> Self {
        Self { root, state }
    }

    /// Make the folder for a new project, or with `reopen` take one that
    /// exists. It gets none of the paths in `avoid`.
    pub fn create(&self, name: &str, reopen: bool, avoid: &[String]) -> Result<Project> {
        self.state.exclusively(|| self.make(name, reopen, avoid))
    }

    fn make(&self, name: &str, reopen: bool, avoid: &[String]) -> Result<Project> {
        let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
        let wanted = slug(&name)?;
        check_root(&self.root)?;
        fs::create_dir_all(&self.root).with_context(|| format!("cannot create {}", self.root.display()))?;
        let entries = self.entries()?;
        // Two names that differ only in case are one folder on a Mac.
        let existing =
            |slug: &str| entries.iter().find(|entry| entry.file_name().is_some_and(|name| name.to_string_lossy().to_lowercase() == slug.to_lowercase()));
        let slug = self.free_slug(wanted.clone(), avoid);
        if slug != wanted
            && let Some(folder) = existing(&wanted).filter(|entry| entry.is_dir())
        {
            // An empty folder with a number would look like the content was lost.
            bail!(Failure::new(
                "dshRemote/project-elsewhere",
                format!(
                    "{} exists already, and DeepSeek Harness cannot tell it from the workspace that another of your computers has at the same path. Choose another name, or rename the folder first",
                    folder.display()
                )
            ));
        }
        if let Some(taken) = existing(&slug) {
            let path = taken.to_string_lossy().into_owned();
            if reopen && taken.is_dir() {
                return Ok(match self.registered()?.into_iter().find(|known| known.path == path) {
                    Some(known) => known,
                    None => self.register(Project { name, slug, path, created_at: now() })?,
                });
            }
            let folder = taken.is_dir();
            let kind = if folder { "folder" } else { "file" };
            let details = serde_json::json!({ "path": path, "folder": folder });
            bail!(Failure::new("dshRemote/project-exists", format!("The {kind} {path} exists already")).with(details));
        }
        let path = self.root.join(&slug);
        fs::create_dir(&path).with_context(|| format!("cannot create {}", path.display()))?;
        let project = Project { name, slug, path: path.to_string_lossy().into_owned(), created_at: now() };
        self.register(project.clone()).inspect_err(|_| self.undo(&project))
    }

    /// The slug, or the first numbered one whose path is not in `avoid`.
    fn free_slug(&self, slug: String, avoid: &[String]) -> String {
        let avoid: HashSet<String> = avoid.iter().map(|path| path.to_lowercase()).collect();
        let is_free = |slug: &String| !avoid.contains(&self.root.join(slug).to_string_lossy().to_lowercase());
        std::iter::once(slug.clone()).chain((2_u64..).map(|number| format!("{slug}-{number}"))).find(is_free).unwrap_or(slug)
    }

    fn register(&self, project: Project) -> Result<Project> {
        let mut projects = self.registered()?;
        projects.retain(|known| known.path != project.path);
        projects.push(project.clone());
        self.state.write_json(REGISTRY_FILE, &projects)?;
        Ok(project)
    }

    /// Undo [`Self::create`]. A folder that already holds something stays.
    pub fn discard(&self, project: &Project) {
        let undone = self.state.exclusively(|| {
            self.undo(project);
            Ok(())
        });
        if let Err(error) = undone {
            tracing::warn!(error = format!("{error:#}"), "cannot undo a project");
        }
    }

    fn undo(&self, project: &Project) {
        if let Err(error) = fs::remove_dir(&project.path) {
            tracing::warn!(%error, path = project.path, "kept a project folder that is not empty");
            return;
        }
        let forgotten = self.registered().and_then(|mut projects| {
            projects.retain(|known| known.path != project.path);
            self.state.write_json(REGISTRY_FILE, &projects)
        });
        if let Err(error) = forgotten {
            tracing::warn!(error = format!("{error:#}"), "cannot update the project list");
        }
    }

    pub fn inventory(&self) -> Result<Inventory> {
        let (projects, missing): (Vec<_>, Vec<_>) = self.registered()?.into_iter().partition(|project| Path::new(&project.path).is_dir());
        let strays = self
            .entries()?
            .into_iter()
            .filter(|entry| entry.file_name() != Some(OsStr::new(".DS_Store")))
            .filter(|entry| !projects.iter().any(|project| Path::new(&project.path) == entry))
            .collect();
        Ok(Inventory { projects, missing, strays })
    }

    fn registered(&self) -> Result<Vec<Project>> {
        Ok(self.state.read_json(REGISTRY_FILE)?.unwrap_or_default())
    }

    fn entries(&self) -> Result<Vec<PathBuf>> {
        let entries = match fs::read_dir(&self.root) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            other => other.with_context(|| format!("cannot read {}", self.root.display()))?,
        };
        let mut paths = entries.map(|entry| Ok(entry?.path())).collect::<std::io::Result<Vec<_>>>()?;
        paths.sort();
        Ok(paths)
    }
}

/// A folder name that looks like the project's name and suits every tool.
fn slug(name: &str) -> Result<String> {
    if name.chars().count() > MAX_NAME {
        bail!(Failure::new("dshRemote/project-name", format!("A project name has at most {MAX_NAME} characters")));
    }
    let mut slug = String::new();
    for character in name.chars() {
        if character.is_alphanumeric() || character == '_' || character == '.' {
            slug.push(character);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.trim_matches(|character| matches!(character, '-' | '.')).to_owned();
    if slug.is_empty() {
        bail!(Failure::new("dshRemote/project-name", "A project name needs at least one letter or digit"));
    }
    Ok(slug)
}

/// The place for projects when nobody chose one.
pub fn default_root() -> Result<PathBuf> {
    Ok(home()?.join("Developer").join("DSH"))
}

/// Refuse a root that a cloud service would upload while threads build in it,
/// that this program deletes some day, or that is not a place for projects only.
pub fn check_root(root: &Path) -> Result<()> {
    if !root.is_absolute() || root.components().any(|part| part == Component::ParentDir) {
        bail!("the projects folder needs an absolute path, not {}", root.display());
    }
    if let Some(service) = synced_by(&real_path(root), &home()?) {
        bail!("{} is synced by {service}. Choose a folder outside it, for example {}", root.display(), default_root()?.display());
    }
    let real = real_path(root);
    if own_folders()?.iter().any(|own| real.starts_with(real_path(own))) {
        bail!("{} belongs to dsh-remote itself. Choose a folder outside it, for example {}", root.display(), default_root()?.display());
    }
    if real_path(&home()?).starts_with(&real) {
        bail!("{} holds more than projects. Choose a folder of their own, for example {}", root.display(), default_root()?.display());
    }
    Ok(())
}

/// Resolve links through the part of the path that already exists.
pub fn real_path(path: &Path) -> PathBuf {
    let mut missing = Vec::new();
    let mut existing = path;
    loop {
        if let Ok(real) = existing.canonicalize() {
            return missing.iter().rev().fold(real, |path, name| path.join(name));
        }
        let (Some(parent), Some(name)) = (existing.parent(), existing.file_name()) else {
            return path.to_owned();
        };
        missing.push(name.to_owned());
        existing = parent;
    }
}

/// Which sync service owns `path`, judging by where it is.
fn synced_by(path: &Path, home: &Path) -> Option<&'static str> {
    let home = home.canonicalize().unwrap_or_else(|_| home.to_owned());
    let inside = path.strip_prefix(&home).ok()?;
    for (folder, service) in [
        ("Desktop", "iCloud Drive (Desktop and Documents)"),
        ("Documents", "iCloud Drive (Desktop and Documents)"),
        ("Library/Mobile Documents", "iCloud Drive"),
        ("Library/CloudStorage", "a cloud storage app"),
    ] {
        if cfg!(target_os = "macos") && inside.starts_with(folder) {
            return Some(service);
        }
    }
    let first = inside.components().next()?.as_os_str().to_string_lossy().to_lowercase();
    ["dropbox", "onedrive", "google drive", "nextcloud", "pcloud", "syncthing"].into_iter().find(|service| first.starts_with(service))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::paths::home as real_home;

    fn projects() -> (tempfile::TempDir, Projects) {
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::at(dir.path().join("state")).unwrap();
        let projects = Projects::new(dir.path().join("DSH"), state);
        (dir, projects)
    }

    #[test]
    fn a_project_gets_a_readable_folder_of_its_own() {
        let (_dir, projects) = projects();
        let project = projects.create("  Solar   Tracker (v2)! ", false, &[]).unwrap();
        assert_eq!((project.name.as_str(), project.slug.as_str()), ("Solar Tracker (v2)!", "Solar-Tracker-v2"));
        assert!(Path::new(&project.path).is_dir());
        assert_eq!(projects.inventory().unwrap().projects, vec![project]);
    }

    #[test]
    fn names_cannot_leave_the_root_or_hide() {
        for (name, expected) in [("../../etc", "etc"), ("/tmp/x", "tmp-x"), (".ssh", "ssh"), ("a/../b", "a-..-b"), ("naïve café", "naïve-café")] {
            assert_eq!(slug(name).unwrap(), expected);
        }
        for name in ["", "  ", "..", "///", "!?"] {
            assert!(slug(name).is_err(), "{name:?}");
        }
        assert!(slug(&"x".repeat(81)).is_err());
    }

    #[test]
    fn a_second_project_never_shares_a_folder() {
        let (_dir, projects) = projects();
        projects.create("Notes", false, &[]).unwrap();
        assert!(projects.create("notes", false, &[]).is_err());
        assert_eq!(projects.inventory().unwrap().projects.len(), 1);
    }

    #[test]
    fn a_path_that_another_device_uses_is_left_alone() {
        let (dir, projects) = projects();
        let elsewhere = ["Solar", "solar-2"].map(|name| dir.path().join("DSH").join(name).to_string_lossy().into_owned());
        let project = projects.create("solar", false, &elsewhere).unwrap();
        assert_eq!((project.name.as_str(), project.slug.as_str()), ("solar", "solar-3"));
        assert_eq!(projects.create("solar", true, &elsewhere).unwrap(), project);
        // What is there already must not look empty.
        fs::create_dir(dir.path().join("DSH/Solar")).unwrap();
        for reopen in [false, true] {
            let refused = projects.create("solar", reopen, &elsewhere).unwrap_err();
            assert_eq!(refused.downcast_ref::<Failure>().unwrap().code, "dshRemote/project-elsewhere");
        }
        assert!(!dir.path().join("DSH/solar-4").exists());
    }

    #[test]
    fn an_existing_folder_is_reopened_only_on_request() {
        let (dir, projects) = projects();
        let first = projects.create("Notes", false, &[]).unwrap();
        assert_eq!(projects.create("notes", true, &[]).unwrap(), first);
        fs::create_dir(dir.path().join("DSH/by-hand")).unwrap();
        assert!(projects.create("by hand", false, &[]).is_err());
        assert_eq!(projects.create("by hand", true, &[]).unwrap().slug, "by-hand");
        fs::write(dir.path().join("DSH/file"), "x").unwrap();
        assert!(projects.create("file", true, &[]).is_err());
        assert_eq!(projects.inventory().unwrap().projects.len(), 2);
    }

    #[test]
    fn undoing_a_project_keeps_a_folder_with_content() {
        let (_dir, projects) = projects();
        let (empty, used) = (projects.create("Empty", false, &[]).unwrap(), projects.create("Used", false, &[]).unwrap());
        fs::write(Path::new(&used.path).join("a"), "x").unwrap();
        projects.discard(&empty);
        projects.discard(&used);
        assert_eq!(projects.inventory().unwrap().projects, vec![used]);
    }

    #[test]
    fn strays_and_missing_folders_are_reported() {
        let (dir, projects) = projects();
        let gone = projects.create("Gone", false, &[]).unwrap();
        fs::remove_dir(&gone.path).unwrap();
        projects.create("Here", false, &[]).unwrap();
        fs::write(dir.path().join("DSH/loose.txt"), "x").unwrap();
        fs::write(dir.path().join("DSH/.DS_Store"), "x").unwrap();
        let inventory = projects.inventory().unwrap();
        assert_eq!(inventory.missing, vec![gone]);
        assert_eq!(inventory.strays, vec![dir.path().join("DSH/loose.txt")]);
    }

    #[test]
    fn synced_folders_are_refused() {
        let home = Path::new("/Users/someone");
        for path in ["Documents/x", "Desktop", "Library/Mobile Documents/com~apple~CloudDocs/x", "Library/CloudStorage/Box/x"] {
            assert_eq!(synced_by(&home.join(path), home).is_some(), cfg!(target_os = "macos"), "{path}");
        }
        assert_eq!(synced_by(&home.join("Dropbox (Work)/x"), home), Some("dropbox"));
        for path in ["Developer/DSH", "Documentsx"] {
            assert_eq!(synced_by(&home.join(path), home), None, "{path}");
        }
        assert!(check_root(Path::new("relative")).is_err());
        assert!(check_root(&real_home().unwrap().join("Developer/DSH")).is_ok());
        for own in own_folders().unwrap() {
            let error = check_root(&own.join("work")).unwrap_err().to_string();
            assert!(error.contains("belongs to dsh-remote itself"), "{error}");
        }
        for wide in [real_home().unwrap(), "/".into(), real_home().unwrap().parent().unwrap().to_owned()] {
            let error = check_root(&wide).unwrap_err().to_string();
            assert!(error.contains("holds more than projects"), "{error}");
        }
    }

    #[test]
    fn a_link_into_a_synced_folder_is_seen_through() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        fs::create_dir(home.join("Dropbox")).unwrap();
        std::os::unix::fs::symlink(home.join("Dropbox"), home.join("Code")).unwrap();
        assert!(synced_by(&real_path(&home.join("Code/new/project")), &home).is_some());
    }
}
