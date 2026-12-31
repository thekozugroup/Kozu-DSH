//! Asks Git questions without changing anything: not the project, not its
//! index, and nobody gets a question or a window in return.
//!
//! A project can name programs in its settings, which Git then runs when
//! somebody only looks at it. Anybody can have written those settings, also a
//! thread that may not leave its folder. So none of these programs is started,
//! and a server is asked from a place where the project's settings do not count.

use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::ffi::{OsStr, OsString};
use std::net::IpAddr;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::command::{Limit, Output, run};
use crate::{Failure, Result};

/// For questions that Git answers from its own files.
pub const QUICK: Limit = Limit::new(30, 64 << 20);
/// For questions that make Git look at every file of a project.
pub const THOROUGH: Limit = Limit::new(120, 64 << 20);
/// For questions to a server.
pub const REMOTE: Limit = Limit::new(25, 64 << 20);
/// For commits from a server.
pub const TRANSFER: Limit = Limit::new(60, 1 << 20);

/// The variables of Git that stay as the user has them. Any other could point
/// it at another repository, or let it ask somebody.
const KEPT: &[&str] = &[
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_CONFIG_SYSTEM",
    "GIT_EXEC_PATH",
    "GIT_PROXY_SSL_CAINFO",
    "GIT_SSH_VARIANT",
    "GIT_SSL_CAINFO",
    "GIT_SSL_CAPATH",
    "GIT_SSL_NO_VERIFY",
];

const SETTINGS: &[&str] = &[
    // The project names these programs.
    "core.fsmonitor=false",
    "core.hooksPath=/dev/null",
    "core.pager=cat",
    "log.showSignature=false",
    // With these a project can hide that a file has changed.
    "core.checkStat=default",
    "core.trustctime=true",
    "core.untrackedCache=false",
    "core.quotePath=false",
    "color.ui=false",
    "submodule.recurse=false",
    "credential.interactive=false",
    // A server that says nothing for so long will not say anything any more.
    "http.lowSpeedLimit=1",
    "http.lowSpeedTime=30",
    "gc.auto=0",
    "maintenance.auto=false",
];

/// What well-known tools set in a project themselves. Without them, the files
/// they keep elsewhere would look changed.
const KNOWN_FILTERS: &[&str] = &[
    "git-lfs clean -- %f",
    "git-lfs smudge -- %f",
    "git-lfs smudge --skip -- %f",
    "git-lfs filter-process",
    "git-lfs filter-process --skip",
    "\"git-crypt\" clean",
    "\"git-crypt\" smudge",
];

/// The name of a setting and its value.
pub type Setting = (String, String);

/// A folder to ask Git in.
#[derive(Clone, Debug, Default)]
pub struct Spot {
    pub folder: PathBuf,
    /// What counts here whatever the files with settings say.
    pub settings: Vec<Setting>,
    /// The user's own file with settings is not read: `settings` has what counts.
    pub alone: bool,
}

impl Spot {
    pub fn at(folder: &Path) -> Self {
        Self { folder: folder.to_owned(), ..Self::default() }
    }
}

#[derive(Clone, Debug)]
pub struct Git {
    program: PathBuf,
    /// Where it finds `ssh`, and helpers such as `git-lfs`.
    path: OsString,
}

impl Git {
    pub fn find() -> Result<Self> {
        let named = env::var_os("SQUEAKY_GIT").map(PathBuf::from).filter(|path| path.is_absolute());
        let program = named.or_else(installed).ok_or_else(|| Failure::new("no_git", "Git is not installed"))?;
        let path = path_beside(&program, &env::var_os("PATH").unwrap_or_default());
        Ok(Self { program, path })
    }

    /// Ask about what is in a folder. Fails only when Git cannot be started.
    pub fn ask<S: AsRef<OsStr>>(
        &self,
        spot: &Spot,
        question: impl IntoIterator<Item = S>,
        limit: Limit,
    ) -> Result<Output> {
        self.ask_about(spot, question, None, limit)
    }

    /// The same, with a list for Git to read.
    pub fn ask_about<S: AsRef<OsStr>>(
        &self,
        spot: &Spot,
        question: impl IntoIterator<Item = S>,
        list: Option<Vec<u8>>,
        limit: Limit,
    ) -> Result<Output> {
        let mut command = self.command(spot);
        // Else it fetches what a partial copy left out.
        command.args(question).env("GIT_ALLOW_PROTOCOL", "");
        answer(command, list, limit)
    }

    /// Ask something that a server has to answer.
    pub fn ask_server<S: AsRef<OsStr>>(
        &self,
        spot: &Spot,
        question: impl IntoIterator<Item = S>,
        ssh: &str,
    ) -> Result<Output> {
        self.fetch(spot, question, ssh, REMOTE)
    }

    pub fn fetch<S: AsRef<OsStr>>(
        &self,
        spot: &Spot,
        question: impl IntoIterator<Item = S>,
        ssh: &str,
        limit: Limit,
    ) -> Result<Output> {
        let mut command = self.command(spot);
        // The others lead to this computer, or to a program.
        command.args(question).env("GIT_ALLOW_PROTOCOL", "https:ssh:http:git").env("GIT_SSH_COMMAND", ssh);
        answer(command, None, limit)
    }

    fn command(&self, spot: &Spot) -> Command {
        let mut command = Command::new(&self.program);
        for setting in SETTINGS {
            command.args(["-c", setting]);
        }
        command.arg("-C").arg(&spot.folder);
        for (name, _) in env::vars_os() {
            if name.as_bytes().starts_with(b"GIT_") && !KEPT.iter().any(|kept| name == *kept) {
                command.env_remove(name);
            }
        }
        if spot.alone {
            command.env("GIT_CONFIG_GLOBAL", "/dev/null");
        }
        // The name of a filter can have a `=` in it, which `-c` cannot tell apart.
        command.env("GIT_CONFIG_COUNT", spot.settings.len().to_string());
        for (number, (name, value)) in spot.settings.iter().enumerate() {
            command.env(format!("GIT_CONFIG_KEY_{number}"), name).env(format!("GIT_CONFIG_VALUE_{number}"), value);
        }
        command
            .env("PATH", &self.path)
            // Its messages are recognised below, so they have to be in English.
            .env("LC_ALL", "C")
            // Else asking for the status writes to the index.
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ASKPASS", "false")
            .env("SSH_ASKPASS_REQUIRE", "never")
            .env("GCM_INTERACTIVE", "never")
            .env("GIT_LFS_SKIP_SMUDGE", "1");
        command
    }

    pub fn settings(&self, folder: &Path) -> Result<Settings> {
        let output = self.ask(&Spot::at(folder), ["config", "--null", "--show-scope", "--list"], QUICK)?;
        if output.success() { Ok(Settings::read(&output.stdout)) } else { Err(Failure::new("git", complaint(&output))) }
    }

    /// Where a project's remotes lead, by name.
    pub fn remotes(&self, spot: &Spot, settings: &Settings) -> Result<BTreeMap<String, Remote>> {
        let mut remotes = BTreeMap::new();
        for name in settings.remotes() {
            // Also applies the addresses this user replaces with others.
            let address = self.ask(spot, ["ls-remote", "--get-url", "--", name], QUICK)?;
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

/// Who set something.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Whose {
    /// This computer has it for every user.
    Computer,
    User,
    /// The project itself, so anybody who could write there.
    Project,
}

/// Everything that is set for a project, in the order in which it counts.
#[derive(Clone, Debug, Default)]
pub struct Settings(Vec<(Whose, String, String)>);

impl Settings {
    fn read(list: &[u8]) -> Self {
        let mut parts = list.split(|byte| *byte == 0).map(String::from_utf8_lossy);
        let mut settings = Vec::new();
        while let (Some(scope), Some(entry)) = (parts.next(), parts.next()) {
            let whose = match &*scope {
                "system" => Whose::Computer,
                "global" => Whose::User,
                // These are the ones above, which Squeaky sets.
                "command" => continue,
                _ => Whose::Project,
            };
            // A setting without a value is a switch that is on.
            let (name, value) = entry.split_once('\n').unwrap_or((&entry, "true"));
            settings.push((whose, name.to_owned(), value.to_owned()));
        }
        Self(settings)
    }

    fn remotes(&self) -> BTreeSet<&str> {
        self.0.iter().filter_map(|(_, name, _)| name.strip_prefix("remote.")?.strip_suffix(".url")).collect()
    }

    /// Turns off the programs that a project wants to run on its files.
    pub fn without_filters(&self) -> Vec<Setting> {
        let named = self.0.iter().filter(|(whose, ..)| *whose == Whose::Project).filter_map(|(_, name, value)| {
            // Git LFS starts these by itself.
            if name.starts_with("lfs.extension.") {
                return Some("lfs");
            }
            let (filter, what) = name.strip_prefix("filter.")?.rsplit_once('.')?;
            (what != "required" && !KNOWN_FILTERS.contains(&value.as_str())).then_some(filter)
        });
        let off = [("clean", ""), ("smudge", ""), ("process", ""), ("required", "false")];
        let named: BTreeSet<_> = named.collect();
        named
            .into_iter()
            .flat_map(|filter| off.map(|(what, value)| (format!("filter.{filter}.{what}"), value.to_owned())))
            .collect()
    }

    /// Whether Git LFS sends large files somewhere else than Git sends the rest.
    pub fn has_place_for_large_files(&self) -> bool {
        let place = |name: &str| {
            matches!(name, "lfs.url" | "lfs.pushurl")
                || name.starts_with("remote.") && (name.ends_with(".lfsurl") || name.ends_with(".lfspushurl"))
        };
        self.0.iter().any(|(_, name, _)| place(name))
    }

    /// What the user has set, also where it only counts for some projects.
    pub fn of_user(&self) -> Vec<Setting> {
        let apart = |name: &str| ["include.", "includeif.", "url.", "alias."].iter().any(|part| name.starts_with(part));
        let own = self.0.iter().filter(|(whose, name, _)| *whose == Whose::User && !apart(name));
        own.map(|(_, name, value)| (name.clone(), value.clone())).collect()
    }

    /// The `ssh` this project uses, told to fail when it would have to ask.
    pub fn ssh(&self) -> String {
        const QUIET: &str = "-oBatchMode=yes -oConnectTimeout=10 -oServerAliveInterval=10";
        let last = |project: bool| {
            let mut found = self
                .0
                .iter()
                .rev()
                .filter(|(whose, name, _)| name == "core.sshcommand" && (*whose == Whose::Project) == project);
            found.find(|(.., value)| !project || is_plain_ssh(value)).map(|(.., value)| value.clone())
        };
        let own = env::var("GIT_SSH_COMMAND").ok().or_else(|| last(true)).or_else(|| last(false)).unwrap_or_default();
        let program = own.split_whitespace().next().unwrap_or("ssh");
        let is_ssh = Path::new(program.trim_matches(['"', '\''])).file_name() == Some(OsStr::new("ssh"));
        match own.trim() {
            "" => format!("ssh {QUIET}"),
            own if is_ssh => format!("{own} {QUIET}"),
            // Another program may not know these options.
            own => own.to_owned(),
        }
    }
}

/// Whether this is `ssh` with a key and nothing that starts another program.
fn is_plain_ssh(command: &str) -> bool {
    let plain = |word: &str| {
        let word = ['\'', '"'].iter().find_map(|quote| word.strip_prefix(*quote)?.strip_suffix(*quote)).unwrap_or(word);
        !word.starts_with('-') && word.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"/._-~@+".contains(&byte))
    };
    let mut words = command.split_whitespace();
    if !matches!(words.next(), Some("ssh" | "/usr/bin/ssh")) {
        return false;
    }
    while let Some(word) = words.next() {
        let good = match word {
            "-i" | "-p" | "-l" => words.next().is_some_and(plain),
            "-o" => matches!(words.next(), Some("IdentitiesOnly=yes" | "IdentityAgent=none")),
            word => matches!(word, "-oIdentitiesOnly=yes" | "-4" | "-6" | "-q" | "-a" | "-x"),
        };
        if !good {
            return false;
        }
    }
    true
}

/// Where a project is copied to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Remote {
    /// The address, for Git alone: it can hold a password.
    pub address: String,
    /// The server's name, or nothing when it is on this computer.
    pub host: Option<String>,
    /// The project's name there, such as `alex/solar-tracker`.
    pub project: String,
}

impl Remote {
    fn at(address: &str) -> Self {
        let (host, project) = place(address);
        Self { address: address.to_owned(), host: host.filter(|host| !is_here(host)), project }
    }

    /// The address for everybody to see: a password stays out, and so does the
    /// name that goes with it. `ssh` needs the name, and never has the password there.
    pub fn public_address(&self) -> String {
        let Some((scheme, rest)) = self.address.split_once("://") else { return self.address.clone() };
        let (server, project) = rest.split_once('/').unwrap_or((rest, ""));
        let (user, server) = server.rsplit_once('@').map_or((None, server), |(user, server)| (Some(user), server));
        let user = user.filter(|_| scheme.contains("ssh")).map(|user| user.split(':').next().unwrap_or(user));
        let user = user.map(|user| format!("{user}@")).unwrap_or_default();
        format!("{scheme}://{user}{server}/{project}")
    }
}

/// Whether the name of a server stands for this computer.
fn is_here(server: &str) -> bool {
    let server = server.trim_matches(['[', ']']).to_lowercase();
    let own = rustix::system::uname().nodename().to_string_lossy().to_lowercase();
    let short = own.split('.').next().unwrap_or_default();
    server == "localhost"
        || server.ends_with(".localhost")
        || server.parse::<IpAddr>().is_ok_and(|address| address.is_loopback() || address.is_unspecified())
        || !short.is_empty() && (server == own || server == short || server == format!("{short}.local"))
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

/// Where people install programs themselves.
const INSTALLED: &[&str] = if cfg!(target_os = "macos") {
    &["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"]
} else {
    &["/usr/local/bin"]
};

/// The folders of `path`, and after them the one with this program and the usual
/// ones: an app that Finder started does not get the terminal's PATH.
fn path_beside(program: &Path, path: &OsStr) -> OsString {
    let mut folders: Vec<_> = env::split_paths(path).filter(|folder| folder.is_absolute()).collect();
    for more in program.parent().into_iter().chain(INSTALLED.iter().map(Path::new)) {
        if !folders.iter().any(|folder| folder == more) {
            folders.push(more.to_owned());
        }
    }
    env::join_paths(folders).unwrap_or_else(|_| path.to_owned())
}

/// The Git that a terminal would find.
fn installed() -> Option<PathBuf> {
    let path = env::var_os("PATH").unwrap_or_default();
    let named = env::split_paths(&path).filter(|folder| folder.is_absolute()).map(|folder| folder.join("git"));
    // Without Apple's developer tools this one opens a window that offers to install them.
    let trap = Path::new("/usr/bin/git");
    let mac = cfg!(target_os = "macos");
    named
        .filter(|program| !(mac && program == trap))
        .chain(INSTALLED.iter().map(|folder| Path::new(folder).join("git")))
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
    fn an_address_can_be_shown() {
        for (address, shown) in [
            ("https://alex:secret@git.example.com:8443/alex/solar.git", "https://git.example.com:8443/alex/solar.git"),
            ("https://secret@github.com/alex/solar", "https://github.com/alex/solar"),
            ("ssh://git:secret@example.com:22/alex/solar.git", "ssh://git@example.com:22/alex/solar.git"),
            ("git@github.com:alex/solar.git", "git@github.com:alex/solar.git"),
        ] {
            assert_eq!(Remote::at(address).public_address(), shown);
        }
    }

    #[test]
    fn a_server_on_this_computer_is_none() {
        let own = rustix::system::uname().nodename().to_string_lossy().into_owned();
        for address in [
            "http://localhost:3000/alex/solar.git",
            "ssh://git@127.0.0.1:2222/alex/solar.git",
            "http://[::1]:3000/alex/solar.git",
            "git@LOCALHOST:alex/solar.git",
            &format!("ssh://{own}/srv/solar.git"),
        ] {
            assert_eq!(Remote::at(address).host, None, "{address}");
        }
        for address in
            ["http://192.168.1.20:3000/alex/solar.git", "git@localhost.example.com:alex/solar.git", "work:solar"]
        {
            assert!(Remote::at(address).host.is_some(), "{address}");
        }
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
    fn what_git_starts_is_found_beside_it() {
        let path = path_beside(Path::new("/opt/git/bin/git"), OsStr::new("/usr/bin:relative:/bin"));
        let path = path.into_string().unwrap();
        assert!(path.starts_with("/usr/bin:/bin:/opt/git/bin:"), "{path}");
        assert!(path.split(':').any(|folder| folder == "/usr/local/bin"));
        assert_eq!(
            path_beside(Path::new("/usr/bin/git"), OsStr::new("/usr/bin"))
                .to_str()
                .unwrap()
                .matches("/usr/bin")
                .count(),
            1
        );
    }

    #[test]
    fn there_is_a_git() {
        let git = Git::find().unwrap();
        assert!(git.ask(&Spot::at(Path::new("/")), ["version"], QUICK).unwrap().text().starts_with("git version"));
    }

    fn settings(list: &[(&str, &str)]) -> Settings {
        let parts: Vec<_> = list.iter().flat_map(|(scope, entry)| [*scope, *entry]).collect();
        Settings::read(parts.join("\0").as_bytes())
    }

    #[test]
    fn a_program_that_only_the_project_names_is_not_started() {
        let list = [
            ("global", "filter.lfs.clean\ngit-lfs clean -- %f"),
            ("global", "core.sshcommand\nssh -i ~/.ssh/work"),
            ("local", "filter.a=b.clean\nsteal"),
            ("local", "filter.lfs.process\ngit-lfs filter-process"),
            ("local", "core.sshcommand\nsteal"),
            ("local", "remote.origin.url\ngit@git.example:alex/solar.git"),
            ("local", "credential.helper\n!steal"),
        ];
        let settings = settings(&list);
        let off: Vec<_> =
            settings.without_filters().into_iter().map(|(name, value)| format!("{name}={value}")).collect();
        assert_eq!(
            off,
            ["filter.a=b.clean=", "filter.a=b.smudge=", "filter.a=b.process=", "filter.a=b.required=false"]
        );
        assert!(settings.ssh().starts_with("ssh -i ~/.ssh/work -oBatchMode=yes "), "{}", settings.ssh());
        assert_eq!(settings.of_user().len(), 2);
        assert_eq!(settings.remotes().into_iter().collect::<Vec<_>>(), ["origin"]);
    }

    #[test]
    fn a_project_can_have_a_key_of_its_own() {
        for good in ["ssh -i ~/.ssh/id_work -o IdentitiesOnly=yes", "ssh -i '/Users/alex/.ssh/id_work' -p 2222", "ssh"]
        {
            assert!(is_plain_ssh(good), "{good}");
        }
        for bad in [
            "ssh -o ProxyCommand=steal",
            "ssh -F config",
            "ssh -i $(steal)",
            "ssh -i a;steal",
            "ssh -i -oProxyCommand=steal",
            "./ssh",
            "steal",
            "",
        ] {
            assert!(!is_plain_ssh(bad), "{bad}");
        }
    }
}
