//! Removes what the user chose: a project that is on its server, the caches of
//! a project, or scripts that nobody needs any more. Each time everything is
//! looked at once more, right before.

use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::delete::{Aside, take_away};
use crate::git::Git;
use crate::project::{Ask, Options, check};
use crate::report::{Item, Report, State};
use crate::{Failure, Result, busy, guard, now, trash};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Removed {
    /// Where the folder is in the Trash, if that is known.
    pub trash: Option<String>,
    /// Tells it from another folder that has this name in the Trash later.
    pub inode: Option<String>,
    /// What the disk got back at once, from caches.
    pub freed: u64,
    /// What it gets back once the Trash is emptied.
    pub trashed: u64,
    /// Caches outside of the folder that are still there, and why.
    pub kept: Vec<Kept>,
    pub at: i64,
    /// What was found right before.
    pub report: Report,
}

/// Move a project to the Trash. `seen` stands for the list of files that the
/// user agreed to lose, as [`Report::seen`] had it. `moved` is told as soon as it
/// is in there, because deleting the caches takes longer.
pub fn remove(
    git: &Git,
    folder: &Path,
    seen: &str,
    options: &Options,
    aside: &Path,
    moved: impl FnOnce(&Removed),
) -> Result<Removed> {
    let allowed = || {
        guard::allow(folder, options.around)?;
        idle(folder)
    };
    allowed()?;
    let report = check(git, folder, options)?;
    ready(&report, seen)?;
    // Caches would only fill the Trash. They are deleted as soon as the rest is in there.
    let (mut caches, mut kept) = (Vec::new(), Vec::new());
    for cache in &report.caches {
        match put_aside(folder, cache, aside) {
            Ok(moved) => caches.push((moved, cache.bytes)),
            Err(failure) if is_elsewhere(cache) => kept.push(Kept { path: cache.path.clone(), failure }),
            // It goes to the Trash with the rest.
            Err(_) => {}
        }
    }
    let discard = || {
        // Looking took a while, and somebody may have gone on working meanwhile.
        allowed()?;
        let again = check(git, folder, &Options { ask: Ask::Unless(report.answers.clone()), ..*options })?;
        ready(&again, seen)?;
        // Moving a folder does not change it, and in the Trash it may be nobody's business.
        let inode = inode(folder);
        Ok((trash::discard(folder)?, inode, again.bytes))
    };
    let (place, inode, trashed) = discard().inspect_err(|_: &Failure| {
        for (cache, _) in caches.iter().rev() {
            // One that a tool has made again meanwhile is as good.
            let _ = cache.put_back().or_else(|_| cache.delete());
        }
    })?;
    let trash = place.map(|place| place.to_string_lossy().into_owned());
    let freed = caches.iter().map(|(_, bytes)| bytes).sum();
    let mut removed = Removed { trash, inode, freed, trashed, kept, at: now(), report };
    moved(&removed);
    removed.freed = caches.iter().filter(|(cache, _)| cache.delete().is_ok()).map(|(_, bytes)| bytes).sum();
    Ok(removed)
}

/// A folder keeps this number when it is moved. As text, because JavaScript
/// cannot keep all of it as a number.
fn inode(folder: &Path) -> Option<String> {
    std::fs::symlink_metadata(folder).ok().map(|about| about.ino().to_string())
}

fn ready(report: &Report, seen: &str) -> Result<()> {
    if let Some(why) = report.stays {
        return Err(why.failure());
    }
    if report.state != State::BackedUp {
        return Err(Failure::new("not_backed_up", "Not everything in this project is on its server"));
    }
    if report.seen != seen {
        return Err(Failure::new("changed", "The files in this project have changed meanwhile"));
    }
    Ok(())
}

fn idle(folder: &Path) -> Result<()> {
    let programs = busy::programs_in(folder)?;
    if programs.is_empty() { Ok(()) } else { Err(Failure::new("busy", programs.join(", "))) }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cleared {
    pub bytes: u64,
    pub gone: Vec<String>,
    pub kept: Vec<Kept>,
}

/// Something that could not be removed, and why.
#[derive(Clone, Debug, Serialize)]
pub struct Kept {
    pub path: String,
    #[serde(flatten)]
    pub failure: Failure,
}

/// Delete caches of a project: all of them, or the ones that were named. They
/// come back when a tool of the project needs them.
pub fn clear(git: &Git, folder: &Path, named: Option<&[String]>, options: &Options, aside: &Path) -> Result<Cleared> {
    idle(folder)?;
    let report = check(git, folder, &Options { ask: Ask::Never, ..*options })?;
    let mut cleared = Cleared::default();
    for cache in report.caches.iter().filter(|cache| named.is_none_or(|named| named.contains(&cache.path))) {
        match clear_one(folder, cache, aside) {
            Ok(()) => {
                cleared.bytes += cache.bytes;
                cleared.gone.push(cache.path.clone());
            }
            Err(failure) => cleared.kept.push(Kept { path: cache.path.clone(), failure }),
        }
    }
    Ok(cleared)
}

fn clear_one(folder: &Path, cache: &Item, aside: &Path) -> Result<()> {
    unused(cache)?;
    take_away(&folder.join(&cache.path), aside).map_err(stayed(cache))
}

fn put_aside(folder: &Path, cache: &Item, aside: &Path) -> Result<Aside> {
    unused(cache)?;
    Aside::put(&folder.join(&cache.path), aside).map_err(stayed(cache))
}

fn stayed(cache: &Item) -> impl FnOnce(std::io::Error) -> Failure {
    move |error| Failure::new("internal", format!("{} stayed: {error}", cache.path))
}

/// Whether it is outside of the project, where only Xcode keeps some.
fn is_elsewhere(cache: &Item) -> bool {
    Path::new(&cache.path).is_absolute()
}

fn unused(cache: &Item) -> Result<()> {
    if is_elsewhere(cache) && busy::is_running("Xcode") { Err(Failure::new("busy", "Xcode")) } else { Ok(()) }
}

/// Move throwaway files of a project to the Trash. Only those that Git still
/// does not know, and that still look like it.
pub fn discard(git: &Git, folder: &Path, named: &[String], options: &Options) -> Result<Cleared> {
    let report = check(git, folder, &Options { ask: Ask::Never, quick: true, ..*options })?;
    let mut cleared = Cleared::default();
    let (known, changed): (Vec<_>, Vec<_>) =
        named.iter().partition(|name| report.scratch.iter().any(|item| item.path == **name));
    for name in changed {
        let failure = Failure::new("changed", "This file has changed meanwhile");
        cleared.kept.push(Kept { path: name.clone(), failure });
    }
    let places: Vec<_> = known.iter().map(|name| folder.join(name)).collect();
    for (name, moved) in known.into_iter().zip(trash::discard_all(&places)) {
        match moved {
            Ok(_) => {
                cleared.bytes += report.scratch.iter().find(|item| item.path == *name).map_or(0, |item| item.bytes);
                cleared.gone.push(name.clone());
            }
            Err(failure) => cleared.kept.push(Kept { path: name.clone(), failure }),
        }
    }
    Ok(cleared)
}

/// Bring a folder back from the Trash. Another one can be there under its name
/// by now, which `known` rules out.
pub fn restore(from: &Path, to: &Path, known: Option<&str>) -> Result<()> {
    if std::fs::symlink_metadata(to).is_ok() {
        return Err(Failure::new("exists", "There is something else in its place now"));
    }
    let gone = std::fs::symlink_metadata(from).is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound);
    if gone || known.zip(inode(from)).is_some_and(|(known, there)| known != there) {
        return Err(Failure::new("missing", "It is not in the Trash any more"));
    }
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent).map_err(|error| Failure::new("internal", error.to_string()))?;
    }
    std::fs::rename(from, to).map_err(|error| {
        // macOS may let only Finder take something out of the Trash.
        let refused = error.kind() == std::io::ErrorKind::PermissionDenied;
        Failure::new(if refused { "refused" } else { "internal" }, error.to_string())
    })?;
    if let Some(note) = note_of(from) {
        let _ = std::fs::remove_file(note);
    }
    Ok(())
}

/// The note that belongs to something in the Trash of Linux.
fn note_of(from: &Path) -> Option<PathBuf> {
    let files = from.parent().filter(|files| files.file_name().is_some_and(|name| name == "files"))?;
    Some(files.parent()?.join("info").join(format!("{}.trashinfo", from.file_name()?.to_string_lossy())))
}
