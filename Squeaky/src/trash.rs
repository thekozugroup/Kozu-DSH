//! Moves things to the Trash of this computer, from where they can come back.

use std::fs;
use std::path::{Path, PathBuf};

use crate::{Failure, Result};

/// This disk has no Trash.
fn none(message: impl Into<String>) -> Failure {
    Failure::new("no_trash", message)
}

/// There is one, and it did not take this.
fn refused(message: impl Into<String>) -> Failure {
    Failure::new("trash_refused", message)
}

/// Move something to the Trash, and tell where it is now if that is known.
/// When it does not work it stays where it is: it is never deleted instead.
pub fn discard(path: &Path) -> Result<Option<PathBuf>> {
    discard_all(&[path.to_owned()]).pop().unwrap_or_else(|| Err(refused("Nothing was moved")))
}

/// The same for several things at once, with an answer for each.
pub fn discard_all(paths: &[PathBuf]) -> Vec<Result<Option<PathBuf>>> {
    let is_there = |path: &PathBuf| fs::symlink_metadata(path).is_ok();
    let there: Vec<_> = paths.iter().filter(|path| is_there(path)).cloned().collect();
    let mut places = there.chunks(100).flat_map(places);
    let answer = |path: &PathBuf| {
        if !there.contains(path) {
            return Err(Failure::new("missing", "It does not exist any more"));
        }
        match (places.next().unwrap_or_else(|| Err(refused("Nobody said why"))), is_there(path)) {
            (Ok(place), false) => Ok(Some(place)),
            // Whoever moved it ended before saying where to.
            (Err(_), false) => Ok(None),
            (Ok(_), true) => Err(refused("It is still in its place")),
            (Err(failure), true) => Err(failure),
        }
    };
    paths.iter().map(answer).collect()
}

/// Asks the system itself. Every macOS can run this, and it needs no permission
/// to control another app.
#[cfg(target_os = "macos")]
fn places(paths: &[PathBuf]) -> Vec<Result<PathBuf>> {
    use crate::command::{Limit, run};
    // Written out plainly: `Ref()` instead of `$()` makes `osascript` crash here.
    const SCRIPT: &str = "
        ObjC.import('Foundation')
        function run(paths) {
            return JSON.stringify(paths.map(function (path) {
                var place = $(), problem = $()
                var from = $.NSURL.fileURLWithPath(path)
                var moved = $.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(from, place, problem)
                if (moved) return { place: place.path.js }
                return { code: Number(problem.code), why: problem.localizedDescription.js }
            }))
        }";
    /// What Foundation says when a disk has no Trash.
    const UNSUPPORTED: i64 = 3328;

    #[derive(serde::Deserialize)]
    struct Moved {
        place: Option<PathBuf>,
        code: Option<i64>,
        #[serde(default)]
        why: String,
    }

    let mut script = std::process::Command::new("/usr/bin/osascript");
    script.args(["-l", "JavaScript", "-e", SCRIPT]).args(paths);
    let said = match run(&mut script, None, Limit::new(120, 1 << 20)) {
        Err(error) => Err(error.to_string()),
        Ok(output) if output.late => Err("It took too long".to_owned()),
        Ok(output) => serde_json::from_slice::<Vec<Moved>>(&output.stdout).map_err(|_| output.stderr),
    };
    match said {
        Ok(all) => all
            .into_iter()
            .map(|one| match one {
                Moved { place: Some(place), .. } => Ok(place),
                Moved { code: Some(UNSUPPORTED), why, .. } => Err(none(why)),
                Moved { why, .. } => Err(refused(why)),
            })
            .collect(),
        Err(why) => paths.iter().map(|_| Err(refused(why.clone()))).collect(),
    }
}

#[cfg(not(target_os = "macos"))]
fn places(paths: &[PathBuf]) -> Vec<Result<PathBuf>> {
    paths.iter().map(|path| place(path)).collect()
}

/// The Trash that the desktops of Linux share.
/// See <https://specifications.freedesktop.org/trash-spec/latest/>.
#[cfg(not(target_os = "macos"))]
fn place(path: &Path) -> Result<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    let disk = |path: &Path| fs::symlink_metadata(path).map(|about| about.dev());
    let of = disk(path).map_err(|error| refused(error.to_string()))?;
    let home = std::env::var_os("HOME").map(PathBuf::from).filter(|home| home.is_absolute());
    let data = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|data| data.is_absolute())
        .or_else(|| Some(home?.join(".local/share")));
    let own = |folder: &Path| fs::DirBuilder::new().recursive(true).mode(0o700).create(folder);

    let near = data.filter(|data| data.ancestors().find_map(|part| disk(part).ok()) == Some(of));
    let (trash, relative) = match near {
        Some(data) => (data.join("Trash"), None),
        None => {
            // A disk has a Trash of its own at its top.
            let top =
                path.ancestors().take_while(|part| disk(part).is_ok_and(|disk| disk == of)).last().unwrap_or(path);
            (top.join(format!(".Trash-{}", rustix::process::getuid().as_raw())), Some(top.to_owned()))
        }
    };
    for part in ["files", "info"] {
        own(&trash.join(part)).map_err(|error| none(error.to_string()))?;
    }
    let name = path.file_name().ok_or_else(|| refused("It has no name"))?.to_string_lossy().into_owned();
    let written = relative.as_deref().and_then(|top| path.strip_prefix(top).ok()).unwrap_or(path);
    let info = format!("[Trash Info]\nPath={}\nDeletionDate={}\n", escaped(written), local_time());
    for number in 1..10_000 {
        let name = if number == 1 { name.clone() } else { format!("{name}.{number}") };
        let note = trash.join("info").join(format!("{name}.trashinfo"));
        // Whoever makes this file owns the name.
        match fs::File::create_new(&note).and_then(|mut file| std::io::Write::write_all(&mut file, info.as_bytes())) {
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(none(error.to_string())),
            Ok(()) => {}
        }
        let to = trash.join("files").join(&name);
        if fs::symlink_metadata(&to).is_ok() {
            let _ = fs::remove_file(&note);
            continue;
        }
        return match fs::rename(path, &to) {
            Ok(()) => Ok(to),
            Err(error) => {
                let _ = fs::remove_file(&note);
                Err(refused(error.to_string()))
            }
        };
    }
    Err(refused("The Trash is full of things with this name"))
}

#[cfg(not(target_os = "macos"))]
fn escaped(path: &Path) -> String {
    use std::fmt::Write;
    let mut text = String::new();
    for byte in path.as_os_str().as_encoded_bytes() {
        match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' => text.push(char::from(*byte)),
            byte => {
                let _ = write!(text, "%{byte:02X}");
            }
        }
    }
    text
}

/// The local time, as the shared Trash wants it.
#[cfg(not(target_os = "macos"))]
fn local_time() -> String {
    use crate::command::{Limit, run};
    let asked = run(std::process::Command::new("date").arg("+%Y-%m-%dT%H:%M:%S"), None, Limit::new(5, 100));
    asked
        .ok()
        .filter(|output| output.success())
        .map_or_else(|| "1970-01-01T00:00:00".to_owned(), |output| output.text())
}

#[cfg(all(test, not(target_os = "macos")))]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_written_as_the_other_programs_read_it() {
        assert_eq!(escaped(Path::new("/home/alex/dev/über sicht")), "/home/alex/dev/%C3%BCber%20sicht");
        assert_eq!(local_time().len(), 19);
    }
}
