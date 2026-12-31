//! What the servers of a project have, and whether that covers what is here.
//!
//! What Git remembers of a server is as old as the last fetch, so the server
//! itself is asked. When it has newer commits than this computer, their history
//! goes to a store of its own: looking must not change the project.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::command::Output;
use crate::git::{Git, QUICK, REMOTE, Remote, TRANSFER, complaint};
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

#[derive(Debug, Default)]
pub struct Answers {
    pub given: Vec<Answer>,
    /// Servers that did not answer, and why.
    pub missing: Vec<(String, String)>,
}

/// Ask every server of a project which branches and tags it has now.
pub fn ask(git: &Git, folder: &Path, remotes: &BTreeMap<String, Remote>, ssh: &str) -> Result<Answers> {
    let mut answers = Answers::default();
    for (name, remote) in remotes {
        let Some(host) = &remote.host else { continue };
        let output = list(git, folder, name, &["--heads", "--tags"], ssh)?;
        if output.success() {
            answers.given.push(Answer { remote: name.clone(), refs: refs(&output) });
        } else {
            let why = if output.late { "it did not answer in time".to_owned() } else { complaint(&output) };
            answers.missing.push((host.clone(), why));
        }
    }
    Ok(answers)
}

fn list(git: &Git, folder: &Path, remote: &str, which: &[&str], ssh: &str) -> Result<Output> {
    let mut question = vec!["ls-remote", "--quiet"];
    question.extend(which);
    question.extend(["--", remote]);
    git.ask_server(folder, question, ssh, REMOTE)
}

fn refs(output: &Output) -> BTreeMap<String, String> {
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines().filter_map(|line| line.split_once('\t')).map(|(id, name)| (name.to_owned(), id.to_owned())).collect()
}

/// Commits here that no server has, by the tip that leads to them.
#[derive(Debug, Default)]
pub struct Compared {
    pub missing: Vec<(Tip, u64)>,
    /// How many commits that is in total.
    pub count: u64,
    /// The history of some server is not known, so `missing` can say too much.
    pub unsure: bool,
    /// The history of the servers, when it had to be fetched.
    pub store: Option<Store>,
}

pub fn compare(
    git: &Git,
    folder: &Path,
    tips: &[Tip],
    answers: &Answers,
    remotes: &BTreeMap<String, Remote>,
    ssh: &str,
    workshop: &Path,
) -> Result<Compared> {
    let mut known: BTreeSet<String> = answers.given.iter().flat_map(|answer| answer.refs.values().cloned()).collect();
    let mut place = Place { git, folder, store: None };
    let count = place.count_missing(tips.iter(), &mut known)?;
    if count == 0 || answers.given.is_empty() {
        let missing = if count == 0 { Vec::new() } else { tips.iter().map(|tip| (tip.clone(), 0)).collect() };
        return Ok(Compared { missing, count, ..Compared::default() });
    }
    // Perhaps a server has gone on from here. Its history tells.
    let store = Store::new(git, folder, workshop)?;
    let mut unsure = false;
    for (number, answer) in answers.given.iter().enumerate() {
        let Some(remote) = remotes.get(&answer.remote) else { continue };
        let behind = place.known(answer.refs.values())?;
        if answer.refs.values().all(|id| behind.contains(id)) {
            continue;
        }
        unsure |= !store.fetch(git, &remote.address, number, ssh)?;
    }
    place.store = Some(&store);
    let mut count = place.count_missing(tips.iter(), &mut known)?;
    if count > 0 {
        // A branch that became a pull request stays there, even after the branch is gone.
        for answer in &answers.given {
            let all = list(git, folder, &answer.remote, &["--refs"], ssh)?;
            if all.success() {
                known.extend(refs(&all).into_values());
            }
        }
        count = place.count_missing(tips.iter(), &mut known)?;
    }
    let mut missing = Vec::new();
    if count > 0 {
        for tip in tips {
            match place.count_missing(std::iter::once(tip), &mut known)? {
                0 => {}
                count => missing.push((tip.clone(), count)),
            }
        }
    }
    Ok(Compared { missing, count, unsure, store: Some(store) })
}

/// How a branch here and its branch on the server differ, as the number of
/// commits only here and only there. Nothing when that cannot be told.
pub fn differ(git: &Git, folder: &Path, store: Option<&Store>, here: &str, there: &str) -> Result<Option<(u64, u64)>> {
    let place = Place { git, folder, store };
    let output = place.ask(&["rev-list", "--left-right", "--count", &format!("{here}...{there}"), "--"], None)?;
    let text = output.text();
    let mut counts = text.split_whitespace().map(str::parse);
    Ok(match (output.success(), counts.next(), counts.next()) {
        (true, Some(Ok(ahead)), Some(Ok(behind))) => Some((ahead, behind)),
        _ => None,
    })
}

/// Where to look for commits: the project, or the store with its history added.
struct Place<'a> {
    git: &'a Git,
    folder: &'a Path,
    store: Option<&'a Store>,
}

impl Place<'_> {
    fn ask(&self, question: &[&str], input: Option<Vec<u8>>) -> Result<Output> {
        match self.store {
            Some(store) => self.git.ask_about(&store.folder, [&["--git-dir=."], question].concat(), input, QUICK),
            None => self.git.ask_about(self.folder, question, input, QUICK),
        }
    }

    /// The ones of these that are here, as commits or as tags.
    fn known<'b>(&self, ids: impl Iterator<Item = &'b String>) -> Result<HashSet<String>> {
        let list: String = ids.flat_map(|id| [id, "\n"]).collect();
        let output = self.ask(&["cat-file", "--batch-check=%(objectname) %(objecttype)"], Some(list.into_bytes()))?;
        if !output.success() {
            return Err(Failure::new("git", complaint(&output)));
        }
        let text = output.text();
        let kept = text.lines().filter_map(|line| line.strip_suffix(" commit").or_else(|| line.strip_suffix(" tag")));
        Ok(kept.map(str::to_owned).collect())
    }

    /// How many commits these lead to that the known ones do not.
    fn count_missing<'b>(&self, tips: impl Iterator<Item = &'b Tip>, known: &mut BTreeSet<String>) -> Result<u64> {
        // An id that is not here cannot rule anything out, and Git refuses it.
        let here = self.known(known.iter())?;
        let mut list: String = tips.flat_map(|tip| [tip.id.as_str(), "\n"]).collect();
        for id in &here {
            list.extend(["^", id, "\n"]);
        }
        let output = self.ask(&["rev-list", "--count", "--stdin"], Some(list.into_bytes()))?;
        if !output.success() {
            return Err(Failure::new("git", complaint(&output)));
        }
        output.text().parse().map_err(|_| Failure::new("git", "Git counted something else"))
    }
}

/// An empty repository that borrows everything a project has. Whatever is
/// fetched goes in here, and it is removed when dropped.
#[derive(Debug)]
pub struct Store {
    folder: PathBuf,
}

impl Store {
    fn new(git: &Git, project: &Path, workshop: &Path) -> Result<Self> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let failed = |error: std::io::Error| {
            Failure::new("internal", format!("Squeaky cannot use {}: {error}", workshop.display()))
        };
        let objects = git.ask(project, ["rev-parse", "--path-format=absolute", "--git-path", "objects"], QUICK)?;
        let format = git.ask(project, ["rev-parse", "--show-object-format"], QUICK)?;
        // One path a line, and a line cannot hold a path with another line in it.
        if !objects.success() || objects.stdout.iter().filter(|byte| **byte == b'\n').count() != 1 {
            return Err(Failure::new("git", complaint(&objects)));
        }
        let number = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let folder = workshop.join(format!("server-{}-{number}", std::process::id()));
        fs::create_dir_all(workshop).and_then(|()| fs::create_dir(&folder)).map_err(failed)?;
        let store = Self { folder };
        let format = if format.success() { format.text() } else { "sha1".to_owned() };
        let made = git.ask(
            &store.folder,
            ["init", "--quiet", "--bare", "--template=", &format!("--object-format={format}")],
            QUICK,
        )?;
        if !made.success() {
            return Err(Failure::new("git", complaint(&made)));
        }
        let info = store.folder.join("objects/info");
        fs::create_dir_all(&info).and_then(|()| fs::write(info.join("alternates"), &objects.stdout)).map_err(failed)?;
        Ok(store)
    }

    /// Get the commits of a server, without the files in them where it can leave
    /// those out. Tells whether that worked.
    fn fetch(&self, git: &Git, address: &str, number: usize, ssh: &str) -> Result<bool> {
        let branches = format!("+refs/heads/*:refs/server/{number}/*");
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
        ];
        Ok(git.ask_server(&self.folder, question, ssh, TRANSFER)?.success())
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.folder);
    }
}
