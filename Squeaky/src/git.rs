//! Asks Git questions without changing anything: not the project, not its
//! index, and nobody gets a question or a window in return.

use std::collections::BTreeMap;
use std::env;
use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::command::{Limit, Output, run};
use crate::{Failure, Result};

/// For questions that Git answers from its own files.
pub const QUICK: Limit = Limit::new(30, 64 << 20);
/// For questions that make Git look at every file of a project.
pub const THOROUGH: Limit = Limit::new(120, 32 << 20);
/// For questions to a server.
pub const REMOTE: Limit = Limit::new(25, 32 << 20);
/// For commits from a server.
pub const TRANSFER: Limit = Limit::new(60, 1 << 20);

/// These would point Git at another repository, or let it ask somebody.
const DROPPED: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_PREFIX",
    "GIT_CEILING_DIRECTORIES",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_EXTERNAL_DIFF",
    "GIT_TRACE",
];

const SETTINGS: &[&str] = &[
    // The project names these programs, and looking at it must not start them.
    "core.fsmonitor=false",
    "core.hooksPath=/dev/null",
    "protocol.ext.allow=never",
    "core.pager=cat",
    "core.quotePath=false",
    "color.ui=false",
    "log.showSignature=false",
    "submodule.recurse=false",
    "credential.interactive=false",
    "gc.auto=0",
    "maintenance.auto=false",
];

#[derive(Clone, Debug)]
pub struct Git {
    program: PathBuf,
}

impl Git {
    pub fn find() -> Result<Self> {
        let named = env::var_os("SQUEAKY_GIT").map(PathBuf::from).filter(|path| path.is_absolute());
        let program = named.or_else(installed).ok_or_else(|| Failure::new("no_git", "Git is not installed"))?;
        Ok(Self { program })
    }

    /// Ask about what is in a folder. Fails only when Git cannot be started.
    pub fn ask<S: AsRef<OsStr>>(
        &self,
        folder: &Path,
        question: impl IntoIterator<Item = S>,
        limit: Limit,
    ) -> Result<Output> {
        self.ask_about(folder, question, None, limit)
    }

    /// The same, with a list for Git to read.
    pub fn ask_about<S: AsRef<OsStr>>(
        &self,
        folder: &Path,
        question: impl IntoIterator<Item = S>,
        list: Option<Vec<u8>>,
        limit: Limit,
    ) -> Result<Output> {
        let mut command = self.command(folder);
        // Else it fetches what a partial copy left out.
        command.args(["-c", "protocol.allow=never"]).args(question);
        answer(command, list, limit)
    }

    /// Ask something that a server has to answer.
    pub fn ask_server<S: AsRef<OsStr>>(
        &self,
        folder: &Path,
        question: impl IntoIterator<Item = S>,
        ssh: &str,
        limit: Limit,
    ) -> Result<Output> {
        let mut command = self.command(folder);
        command.args(question).env("GIT_SSH_COMMAND", ssh);
        answer(command, None, limit)
    }

    fn command(&self, folder: &Path) -> Command {
        let mut command = Command::new(&self.program);
        for setting in SETTINGS {
            command.args(["-c", setting]);
        }
        command.arg("-C").arg(folder);
        for name in DROPPED {
            command.env_remove(name);
        }
        command
            // Its messages are recognised below, so they have to be in English.
            .env("LC_ALL", "C")
            // Else asking for the status writes to the index.
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ASKPASS", "false")
            .env("SSH_ASKPASS_REQUIRE", "never")
            .env("GCM_INTERACTIVE", "never")
            .env("GIT_LFS_SKIP_SMUDGE", "1");
        command
    }

    /// The `ssh` this project uses, told to fail when it would have to ask.
    pub fn quiet_ssh(&self, folder: &Path) -> Result<String> {
        const QUIET: &str = "-oBatchMode=yes -oConnectTimeout=10";
        let own = match env::var("GIT_SSH_COMMAND") {
            Ok(command) if !command.trim().is_empty() => command,
            _ => self.ask(folder, ["config", "--get", "core.sshCommand"], QUICK)?.text(),
        };
        let program = own.split_whitespace().next().unwrap_or("ssh");
        let is_ssh = Path::new(program.trim_matches(['"', '\''])).file_name() == Some(OsStr::new("ssh"));
        Ok(match own.trim() {
            "" => format!("ssh {QUIET}"),
            own if is_ssh => format!("{own} {QUIET}"),
            // Another program may not know these options.
            own => own.to_owned(),
        })
    }

    /// Where a project's remotes lead, by name.
    pub fn remotes(&self, folder: &Path) -> Result<BTreeMap<String, Remote>> {
        let listed =
            self.ask(folder, ["config", "--null", "--name-only", "--get-regexp", r"^remote\..*\.url$"], QUICK)?;
        let mut remotes = BTreeMap::new();
        for key in listed.stdout.split(|byte| *byte == 0) {
            let key = String::from_utf8_lossy(key);
            let Some(name) = key.strip_prefix("remote.").and_then(|rest| rest.strip_suffix(".url")) else { continue };
            if remotes.contains_key(name) {
                continue;
            }
            // Also applies the addresses this user replaces with others.
            let address = self.ask(folder, ["ls-remote", "--get-url", name], QUICK)?;
            if address.success() {
                remotes.insert(name.to_owned(), Remote::at(&address.text()));
            }
        }
        Ok(remotes)
    }
}

fn answer(mut command: Command, list: Option<Vec<u8>>, limit: Limit) -> Result<Output> {
    run(&mut command, list, limit).map_err(|error| Failure::new("no_git", format!("Git cannot be started: {error}")))
}

/// Where a project is copied to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Remote {
    /// The address, for Git alone: it can hold a password.
    pub address: String,
    /// The server's name, or nothing when it is a folder on this computer.
    pub host: Option<String>,
    /// The project's name there, such as `alex/solar-tracker`.
    pub project: String,
}

impl Remote {
    fn at(address: &str) -> Self {
        let (host, project) = place(address);
        Self { address: address.to_owned(), host, project }
    }
}

/// The server and the project in a Git address, without the name and password
/// that it can hold.
fn place(address: &str) -> (Option<String>, String) {
    let clean = |project: &str| project.trim_matches('/').trim_end_matches(".git").to_owned();
    if let Some((scheme, rest)) = address.split_once("://") {
        if scheme.eq_ignore_ascii_case("file") {
            return (None, rest.to_owned());
        }
        let (server, project) = rest.split_once('/').unwrap_or((rest, ""));
        let server = server.rsplit('@').next().unwrap_or(server);
        return (Some(without_port(server).to_owned()), clean(project));
    }
    // The short form `alex@example.com:project.git` has a colon before any slash.
    match address.find(':') {
        Some(colon) if !address[..colon].contains('/') => {
            let server = address[..colon].rsplit('@').next().unwrap_or_default();
            (Some(server.to_owned()), clean(&address[colon + 1..]))
        }
        _ => (None, address.to_owned()),
    }
}

fn without_port(server: &str) -> &str {
    match server.rsplit_once(':') {
        Some((name, port)) if !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit()) => name,
        _ => server,
    }
}

/// The Git that a terminal would find. An app started from the Finder does not
/// get the terminal's PATH, so the usual places come after it.
fn installed() -> Option<PathBuf> {
    let path = env::var_os("PATH").unwrap_or_default();
    let named = env::split_paths(&path).filter(|folder| folder.is_absolute()).map(|folder| folder.join("git"));
    // Without Apple's developer tools this one opens a window that offers to install them.
    let trap = Path::new("/usr/bin/git");
    let mac = cfg!(target_os = "macos");
    let usual: &[&str] = if mac {
        &["/opt/homebrew/bin/git", "/usr/local/bin/git", "/opt/local/bin/git"]
    } else {
        &["/usr/local/bin/git"]
    };
    named
        .filter(|program| !(mac && program == trap))
        .chain(usual.iter().map(PathBuf::from))
        .find(|program| runs(program))
        .or_else(|| {
            if mac {
                developer_tools().map(|folder| folder.join("usr/bin/git")).filter(|program| runs(program))
            } else {
                None
            }
        })
}

fn developer_tools() -> Option<PathBuf> {
    let output = run(Command::new("/usr/bin/xcode-select").arg("-p"), None, Limit::new(5, 4096)).ok()?;
    let folder = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
    (output.success() && !folder.is_empty()).then(|| PathBuf::from(OsStr::from_bytes(folder)))
}

fn runs(program: &Path) -> bool {
    program.metadata().is_ok_and(|file| file.is_file() && file.permissions().mode() & 0o111 != 0)
}

/// What Git said about a problem, in one line and without addresses, which can
/// hold a password.
pub fn complaint(output: &Output) -> String {
    let line = output
        .stderr
        .lines()
        .map(|line| {
            ["fatal: ", "error: ", "remote: "]
                .iter()
                .fold(line.trim(), |line, start| line.strip_prefix(start).unwrap_or(line))
        })
        .find(|line| !line.is_empty() && !line.starts_with("warning: "))
        .unwrap_or_default();
    let words: Vec<_> = line
        .split_whitespace()
        .map(|word| {
            if word.contains("://") {
                place(word.trim_matches(['\'', '"', ',', '.', ':'])).0.unwrap_or_default()
            } else {
                word.to_owned()
            }
        })
        .collect();
    words.join(" ").chars().take(200).collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn an_address_gives_away_its_server_but_no_password() {
        let at = |address: &str| {
            let (host, project) = place(address);
            (host.unwrap_or_else(|| "here".into()), project)
        };
        let project = "alex/solar".to_owned();
        assert_eq!(at("https://github.com/alex/solar.git"), ("github.com".into(), project.clone()));
        assert_eq!(
            at("https://alex:secret@git.example.com:8443/alex/solar/"),
            ("git.example.com".into(), project.clone())
        );
        assert_eq!(at("git@github.com:alex/solar.git"), ("github.com".into(), project.clone()));
        assert_eq!(at("ssh://git@example.com:22/alex/solar.git"), ("example.com".into(), project));
        assert_eq!(at("work:solar"), ("work".into(), "solar".into()));
        assert_eq!(at("/Volumes/Backup/solar.git").0, "here");
        assert_eq!(at("../solar").0, "here");
        assert_eq!(at("./odd:name").0, "here");
        assert_eq!(at("file:///Volumes/Backup/solar.git").0, "here");
    }

    #[test]
    fn a_complaint_is_one_line_without_an_address() {
        let output = Output {
            code: Some(128),
            stdout: Vec::new(),
            stderr: "warning: odd\nfatal: unable to access 'https://alex:secret@example.com/alex/solar/': Could not resolve host\nmore".into(),
            cut: false,
            late: false,
        };
        assert_eq!(complaint(&output), "unable to access example.com Could not resolve host");
    }

    #[test]
    fn there_is_a_git() {
        let git = Git::find().unwrap();
        assert!(git.ask(Path::new("/"), ["version"], QUICK).unwrap().text().starts_with("git version"));
    }
}
