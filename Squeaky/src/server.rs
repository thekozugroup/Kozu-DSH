//! What the servers of a project have, and whether that covers what is here.
//!
//! What Git remembers of a server is as old as the last fetch, so the server
//! itself is asked. That happens from a store of our own, which borrows the
//! history of the project: looking must not change the project, and what it
//! has set for itself must not count.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::command::Output;
use crate::git::{Git, QUICK, Remote, Setting, Spot, TRANSFER, complaint};
use crate::{Failure, Result};

/// A commit that has to be on a server, and what leads to it here.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Tip {
    /// The branch or tag, or nothing for a commit without either.
    pub name: Option<String>,
    pub id: String,
}

/// What one server said.
#[derive(Debug)]
pub struct Answer {
    pub remote: String,
    /// Commit ids by full name, such as `refs/heads/main`.
    pub refs: BTreeMap<String, String>,
}

/// Why a server said nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Silent {
    pub host: String,
    /// It was there, and did not let us look.
    pub refused: bool,
    pub why: String,
}

#[derive(Debug, Default)]
pub struct Answers {
    pub given: Vec<Answer>,
    pub missing: Vec<Silent>,
}

/// Commits here that no server has, by the tip that leads to them.
#[derive(Debug, Default)]
pub struct Compared {
    pub missing: Vec<(Tip, u64)>,
    /// How many commits that is in total.
    pub count: u64,
    /// The history of some server is not known, so `missing` can say too much.
    pub unsure: bool,
}

/// Where the history of a project is.
#[derive(Clone, Debug, Default)]
pub struct History {
    pub objects: PathBuf,
    /// How ids are made, such as `sha1`.
    pub format: String,
    /// Says where the history ends when somebody only copied the newest part.
    pub shallow: PathBuf,
}

/// An empty repository that borrows everything a project has. Whatever is
/// fetched goes in here, and it is removed when dropped.
#[derive(Debug)]
pub struct Store<'a> {
    git: &'a Git,
    spot: Spot,
    ssh: String,
}

impl<'a> Store<'a> {
    pub fn new(git: &'a Git, history: &History, settings: Vec<Setting>, ssh: String, workshop: &Path) -> Result<Self> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let failed = |error: std::io::Error| {
            Failure::new("internal", format!("Squeaky cannot use {}: {error}", workshop.display()))
        };
        if history.objects.as_os_str().as_bytes().contains(&b'\n') {
            return Err(Failure::new("git", "Git cannot borrow from a folder with a line break in its name"));
        }
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        let folder = workshop.join(format!("server-{}-{number}", std::process::id()));
        fs::create_dir_all(workshop).and_then(|()| fs::create_dir(&folder)).map_err(failed)?;
        let store = Self { git, spot: Spot { folder, settings, alone: true }, ssh };
        let format = format!("--object-format={}", history.format);
        let made = git.ask(&store.spot, ["init", "--quiet", "--bare", "--template=", &format], QUICK)?;
        if !made.success() {
            return Err(Failure::new("git", complaint(&made)));
        }
        let folder = &store.spot.folder;
        let info = folder.join("objects/info");
        let lent = [history.objects.as_os_str(), OsStr::new("\n")].map(OsStr::as_bytes).concat();
        fs::create_dir_all(&info).and_then(|()| fs::write(info.join("alternates"), lent)).map_err(failed)?;
        if history.shallow.exists() {
            fs::copy(&history.shallow, folder.join("shallow")).map_err(failed)?;
        }
        Ok(store)
    }

    /// Ask every server of a project which branches and tags it has now.
    pub fn ask_servers(&self, remotes: &BTreeMap<String, Remote>) -> Result<Answers> {
        let asked: Vec<_> =
            remotes.iter().filter_map(|(name, remote)| Some((name, remote, remote.host.as_ref()?))).collect();
        let outputs: Vec<_> = std::thread::scope(|scope| {
            let running: Vec<_> = asked
                .iter()
                .map(|(_, remote, _)| scope.spawn(|| self.list(&remote.address, &["--heads", "--tags"])))
                .collect();
            running.into_iter().map(std::thread::ScopedJoinHandle::join).collect()
        });
        let mut answers = Answers::default();
        for ((name, _, host), output) in asked.into_iter().zip(outputs) {
            let output = output.map_err(|_| Failure::new("internal", "Asking a server stopped"))??;
            if output.success() {
                answers.given.push(Answer { remote: name.clone(), refs: refs(&output) });
            } else {
                answers.missing.push(silent(host, &output));
            }
        }
        Ok(answers)
    }

    fn list(&self, address: &str, which: &[&str]) -> Result<Output> {
        let mut question = vec!["--git-dir=.", "ls-remote", "--quiet"];
        question.extend(which);
        question.extend(["--", address]);
        self.git.ask_server(&self.spot, question, &self.ssh)
    }

    pub fn compare(&self, tips: &[Tip], answers: &Answers, remotes: &BTreeMap<String, Remote>) -> Result<Compared> {
        let mut known: BTreeSet<String> =
            answers.given.iter().flat_map(|answer| answer.refs.values().cloned()).collect();
        let mut count = self.count_missing(tips, &known)?;
        let mut unsure = false;
        if count > 0 {
            // Perhaps a server has gone on from here. Its history tells.
            for (number, answer) in answers.given.iter().enumerate() {
                let Some(remote) = remotes.get(&answer.remote) else { continue };
                let here = self.known(answer.refs.values())?;
                if !answer.refs.values().all(|id| here.contains(id)) {
                    unsure |= !self.fetch(&remote.address, number)?;
                }
            }
            count = self.count_missing(tips, &known)?;
        }
        if count > 0 {
            // A branch that became a pull request stays there, even after the branch is gone.
            for remote in answers.given.iter().filter_map(|answer| remotes.get(&answer.remote)) {
                let all = self.list(&remote.address, &["--refs"])?;
                if all.success() {
                    known.extend(refs(&all).into_values());
                }
            }
            count = self.count_missing(tips, &known)?;
        }
        let mut missing = Vec::new();
        if count > 0 {
            for tip in tips {
                match self.count_missing(std::slice::from_ref(tip), &known)? {
                    0 => {}
                    count => missing.push((tip.clone(), count)),
                }
            }
        }
        Ok(Compared { missing, count, unsure })
    }

    /// How a branch here and its branch on the server differ, as the number of
    /// commits only here and only there. Nothing when that cannot be told.
    pub fn differ(&self, here: &str, there: &str) -> Result<Option<(u64, u64)>> {
        let output = self.look(&["rev-list", "--left-right", "--count", &format!("{here}...{there}"), "--"], None)?;
        let text = output.text();
        let mut counts = text.split_whitespace().map(str::parse);
        Ok(match (output.success(), counts.next(), counts.next()) {
            (true, Some(Ok(ahead)), Some(Ok(behind))) => Some((ahead, behind)),
            _ => None,
        })
    }

    fn look(&self, question: &[&str], list: Option<Vec<u8>>) -> Result<Output> {
        self.git.ask_about(&self.spot, [&["--git-dir=."], question].concat(), list, QUICK)
    }

    /// The ones of these that are here, as commits or as tags.
    fn known<'b>(&self, ids: impl IntoIterator<Item = &'b String>) -> Result<HashSet<String>> {
        let list: String = ids.into_iter().flat_map(|id| [id, "\n"]).collect();
        let output = self.look(&["cat-file", "--batch-check=%(objectname) %(objecttype)"], Some(list.into_bytes()))?;
        if !output.success() {
            return Err(Failure::new("git", complaint(&output)));
        }
        let text = output.text();
        let kept = text.lines().filter_map(|line| line.strip_suffix(" commit").or_else(|| line.strip_suffix(" tag")));
        Ok(kept.map(str::to_owned).collect())
    }

    /// How many commits these lead to that the known ones do not.
    fn count_missing(&self, tips: &[Tip], known: &BTreeSet<String>) -> Result<u64> {
        // An id that is not here cannot rule anything out, and Git refuses it.
        let here = self.known(known)?;
        let mut list: String = tips.iter().flat_map(|tip| [tip.id.as_str(), "\n"]).collect();
        for id in &here {
            list.extend(["^", id, "\n"]);
        }
        let output = self.look(&["rev-list", "--count", "--stdin"], Some(list.into_bytes()))?;
        if !output.success() {
            return Err(Failure::new("git", complaint(&output)));
        }
        output.text().parse().map_err(|_| Failure::new("git", "Git counted something else"))
    }

    /// Get the commits of a server, without the files in them where it can leave
    /// those out. Tells whether that worked.
    fn fetch(&self, address: &str, number: usize) -> Result<bool> {
        let (branches, tags) = (
            format!("+refs/heads/*:refs/server/{number}/heads/*"),
            format!("+refs/tags/*:refs/server/{number}/tags/*"),
        );
        let question = [
            "--git-dir=.",
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            "--no-recurse-submodules",
            "--filter=tree:0",
            "--",
            address,
            &branches,
            &tags,
        ];
        Ok(self.git.fetch(&self.spot, question, &self.ssh, TRANSFER)?.success())
    }
}

impl Drop for Store<'_> {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.spot.folder);
    }
}

fn refs(output: &Output) -> BTreeMap<String, String> {
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines().filter_map(|line| line.split_once('\t')).map(|(id, name)| (name.to_owned(), id.to_owned())).collect()
}

/// Tells a server that cannot be reached from one that wants something else.
fn silent(host: &str, output: &Output) -> Silent {
    const UNREACHABLE: &[&str] = &[
        "could not resolve",
        "couldn't resolve",
        "timed out",
        "connection refused",
        "connection reset",
        "connection closed",
        "failed to connect",
        "couldn't connect",
        "no route to host",
        "unreachable",
        "network is down",
        "not known",
        "temporary failure",
    ];
    if output.late {
        return Silent { host: host.to_owned(), refused: false, why: "It did not answer in time".to_owned() };
    }
    let said = output.stderr.to_lowercase();
    let refused = !UNREACHABLE.iter().any(|words| said.contains(words));
    Silent { host: host.to_owned(), refused, why: complaint(output) }
}
