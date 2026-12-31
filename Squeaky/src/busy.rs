//! Which programs work in a folder.

use std::path::{Path, PathBuf};

use crate::{Failure, Result};

/// A shell that waits for a command does not mind. What it started is found by itself.
const WAITING: &[&str] = &[
    "sh",
    "bash",
    "zsh",
    "fish",
    "dash",
    "ksh",
    "tcsh",
    "csh",
    "nu",
    "elvish",
    "login",
    "tmux",
    "screen",
    "zellij",
    "less",
    "man",
    "ssh",
    "ssh-agent",
];

/// The names of the programs whose working folder is this one or in it.
pub fn programs_in(folder: &Path) -> Result<Vec<String>> {
    let mut names: Vec<_> = working()
        .ok_or_else(|| Failure::new("busy_unknown", "Squeaky could not see which programs are running"))?
        .into_iter()
        .filter(|(name, place)| place.starts_with(folder) && !WAITING.contains(&name.trim_start_matches('-')))
        .map(|(name, _)| name)
        .collect();
    names.sort();
    names.dedup();
    Ok(names)
}

/// Whether a program with this name is running.
pub fn is_running(name: &str) -> bool {
    // Not knowing is no reason to touch its files.
    working().is_none_or(|programs| programs.iter().any(|(program, _)| program == name))
}

/// Every program of this user, with its working folder.
#[cfg(target_os = "linux")]
fn working() -> Option<Vec<(String, PathBuf)>> {
    let mut programs = Vec::new();
    for entry in std::fs::read_dir("/proc").ok()?.flatten() {
        let path = entry.path();
        if !entry.file_name().to_string_lossy().bytes().all(|byte| byte.is_ascii_digit()) {
            continue;
        }
        // Those of other users cannot be asked, and cannot be ours.
        if let (Ok(place), Ok(name)) =
            (std::fs::read_link(path.join("cwd")), std::fs::read_to_string(path.join("comm")))
        {
            programs.push((name.trim_end().to_owned(), place));
        }
    }
    Some(programs)
}

#[cfg(not(target_os = "linux"))]
fn working() -> Option<Vec<(String, PathBuf)>> {
    use crate::command::{Limit, run};
    let user = rustix::process::geteuid().as_raw().to_string();
    let mut list = std::process::Command::new("/usr/sbin/lsof");
    list.args(["-n", "-P", "-w", "-a", "-d", "cwd", "-u", &user, "-F", "pcn"]);
    // An app that Finder started has no language, and then every other letter is written as a number.
    list.env("LC_ALL", "en_US.UTF-8");
    let output = run(&mut list, None, Limit::new(15, 16 << 20)).ok()?;
    // Its exit code says nothing: it is 1 as soon as one program could not be asked.
    if output.cut || output.late || output.stdout.is_empty() {
        return None;
    }
    parse(&output.text())
}

/// The answer of `lsof`: a line starting with `c` names a program, and the one
/// starting with `n` after it is its folder. Nothing when a folder cannot be read
/// from it: that could be the one that matters.
#[cfg_attr(target_os = "linux", allow(dead_code))]
fn parse(text: &str) -> Option<Vec<(String, PathBuf)>> {
    let mut name = "";
    let mut programs = Vec::new();
    for line in text.lines() {
        if let Some(command) = line.strip_prefix('c') {
            name = command;
        } else if let Some(place) = line.strip_prefix('n') {
            programs.push((name.to_owned(), PathBuf::from(plain(place)?)));
        }
    }
    Some(programs)
}

/// `lsof` writes a byte that it takes for no letter as `\x` and two digits.
#[cfg_attr(target_os = "linux", allow(dead_code))]
fn plain(place: &str) -> Option<String> {
    let mut parts = place.split("\\x");
    let mut bytes = parts.next()?.as_bytes().to_vec();
    for part in parts {
        bytes.push(u8::from_str_radix(part.get(..2)?, 16).ok()?);
        bytes.extend_from_slice(&part.as_bytes()[2..]);
    }
    String::from_utf8(bytes).ok()
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::process::{Command, Stdio};

    use super::*;

    #[test]
    fn a_program_at_work_is_noticed_and_a_waiting_shell_is_not() {
        let top = tempfile::tempdir().unwrap();
        let top = std::fs::canonicalize(top.path()).unwrap();
        let (used, beside) = (top.join("app/src"), top.join("app-old"));
        std::fs::create_dir_all(&used).unwrap();
        std::fs::create_dir_all(&beside).unwrap();
        let mut shell = Command::new("/bin/sh")
            .arg("-c")
            .arg("read line")
            .current_dir(&used)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        assert_eq!(programs_in(&top.join("app")).unwrap(), Vec::<String>::new());
        let mut program = Command::new("sleep").arg("20").current_dir(&used).spawn().unwrap();
        // It has the name of what started it for a moment.
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert_eq!(programs_in(&top.join("app")).unwrap(), ["sleep"]);
        assert!(programs_in(&beside).unwrap().is_empty());
        assert!(is_running("sleep") && !is_running("a program nobody has"));
        for child in [&mut program, &mut shell] {
            child.kill().unwrap();
            child.wait().unwrap();
        }
    }

    #[test]
    fn it_reads_what_lsof_says() {
        let programs = |text| parse(text).unwrap().into_iter().map(|(name, at)| format!("{name} {}", at.display()));
        let text = "p501\ncnode\nfcwd\nn/Users/alex/dev/solar\np502\ncXcode\nfcwd\nn/";
        assert_eq!(programs(text).collect::<Vec<_>>(), ["node /Users/alex/dev/solar", "Xcode /"]);
        let text = "p1\ncnode\nn/Users/alex/\\xc3\\xbcbung/\\xe9\\xa1\\xb9\\xe7\\x9b\\xae/shop";
        assert_eq!(programs(text).collect::<Vec<_>>(), ["node /Users/alex/übung/项目/shop"]);
        for odd in ["cnode\nn/dev/\\xc3", "cnode\nn/dev/\\xz1", "cnode\nn/dev/\\x"] {
            assert!(parse(odd).is_none(), "{odd}");
        }
    }
}
