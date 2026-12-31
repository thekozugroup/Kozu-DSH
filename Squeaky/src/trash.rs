//! Moves things to the Trash of this computer, from where they can come back.

use std::fs;
use std::path::{Path, PathBuf};

use crate::{Failure, Result};

fn failed(message: impl Into<String>) -> Failure {
    Failure::new("no_trash", message)
}

/// Move something to the Trash, and tell where it is now if that is known.
/// When it does not work it stays where it is: it is never deleted instead.
pub fn discard(path: &Path) -> Result<Option<PathBuf>> {
    let there = || fs::symlink_metadata(path).is_ok();
    if !there() {
        return Err(Failure::new("missing", "It does not exist any more"));
    }
    match (place(path), there()) {
        (Ok(place), false) => Ok(Some(place)),
        // Whoever moved it ended before saying where to.
        (Err(_), false) => Ok(None),
        (Ok(_), true) => Err(failed("It is still in its place")),
        (Err(failure), true) => Err(failure),
    }
}

/// Asks the system itself. Every macOS can run this, and it needs no permission
/// to control another app.
#[cfg(target_os = "macos")]
fn place(path: &Path) -> Result<PathBuf> {
    use crate::command::{Limit, run};
    // Written out plainly: `Ref()` instead of `$()` makes `osascript` crash here.
    const SCRIPT: &str = "
        ObjC.import('Foundation')
        function run(argv) {
            var place = $(), problem = $()
            var from = $.NSURL.fileURLWithPath(argv[0])
            var moved = $.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError(from, place, problem)
            return moved ? 'moved ' + place.path.js : 'failed ' + problem.localizedDescription.js
        }";
    let mut script = std::process::Command::new("/usr/bin/osascript");
    script.args(["-l", "JavaScript", "-e", SCRIPT]).arg(path);
    let output = run(&mut script, None, Limit::new(120, 64 * 1024)).map_err(|error| failed(error.to_string()))?;
    let said = output.text();
    match said.strip_prefix("moved ") {
        Some(place) if output.success() => Ok(PathBuf::from(place)),
        _ if output.late => Err(failed("It took too long")),
        _ => Err(failed(said.strip_prefix("failed ").unwrap_or("macOS did not say why"))),
    }
}

/// The Trash that the desktops of Linux share.
/// See <https://specifications.freedesktop.org/trash-spec/latest/>.
#[cfg(not(target_os = "macos"))]
fn place(path: &Path) -> Result<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    let disk = |path: &Path| fs::symlink_metadata(path).map(|about| about.dev());
    let of = disk(path).map_err(|error| failed(error.to_string()))?;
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
        own(&trash.join(part)).map_err(|error| failed(error.to_string()))?;
    }
    let name = path.file_name().ok_or_else(|| failed("It has no name"))?.to_string_lossy().into_owned();
    let written = relative.as_deref().and_then(|top| path.strip_prefix(top).ok()).unwrap_or(path);
    let info = format!("[Trash Info]\nPath={}\nDeletionDate={}\n", escaped(written), local_time());
    for number in 1..10_000 {
        let name = if number == 1 { name.clone() } else { format!("{name}.{number}") };
        let note = trash.join("info").join(format!("{name}.trashinfo"));
        // Whoever makes this file owns the name.
        match fs::File::create_new(&note).and_then(|mut file| std::io::Write::write_all(&mut file, info.as_bytes())) {
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(failed(error.to_string())),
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
                Err(failed(error.to_string()))
            }
        };
    }
    Err(failed("The Trash is full of things with this name"))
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
