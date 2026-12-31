//! What is said about a project: whether it is backed up, why not, and what
//! else would be gone with its folder.

use std::collections::{BTreeMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::command::Output;
use crate::git::{Remote, complaint};
use crate::guard::Stays;
use crate::names::Secret;
use crate::server::Tip;
use crate::walk::Found;
use crate::{Result, now, text};

/// How many examples come with a reason.
pub const EXAMPLES: usize = 12;
/// How many files a list has at most.
const LISTED: usize = 200;
/// Of these every one can go, so that there can be more of them.
const SCRATCH: usize = 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    BackedUp,
    NotBackedUp,
    /// Somebody or something did not answer.
    Unknown,
    /// Nobody keeps its history, so everything in it is only here.
    NoGit,
    /// There is nothing in it.
    Empty,
    /// The folder is gone.
    Missing,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    // Only here:
    Changed,
    Untracked,
    /// Changed files that Git was told not to look at.
    Hidden,
    Stash,
    Commits,
    /// A merge or something like it that nobody finished.
    Unfinished,
    NoCommits,
    NoServer,
    /// Every remote is on this computer.
    LocalServer,
    /// Another repository in this one.
    Inside,
    /// Files where another repository should be, of which there is nothing else here. Git leaves them alone.
    Loose,
    /// Checkouts elsewhere that need this folder.
    Checkouts,
    // Not known:
    Offline,
    /// The server wants a sign-in, or does not know the project.
    Refused,
    /// A part of it is only in the cloud, and looking would bring it here.
    Away,
    /// The system does not let us look into the project's folder at all.
    Closed,
    /// The same with something further down.
    Unreadable,
    Unanswered,
    TooLarge,
    LargeFiles,
    OtherHistory,
    InsideUnknown,
}

impl Kind {
    /// Whether this is known to be only here.
    fn lost(self) -> bool {
        use Kind::*;
        matches!(
            self,
            Changed
                | Untracked
                | Hidden
                | Stash
                | Commits
                | Unfinished
                | NoCommits
                | NoServer
                | LocalServer
                | Inside
                | Loose
                | Checkouts
        )
    }
}

/// Why a project is not backed up, or why that cannot be told.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reason {
    pub kind: Kind,
    pub count: u64,
    /// Some of them.
    pub names: Vec<String>,
    /// What Git or the system said about it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub id: String,
    /// In epoch milliseconds.
    pub at: i64,
    pub subject: String,
}

/// The last push that Git remembers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Push {
    pub id: String,
    /// In epoch milliseconds.
    pub at: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Match {
    /// The same commit is here and there.
    Same,
    /// There are commits here that the server's branch does not have.
    Ahead,
    /// The server's branch has gone on.
    Behind,
    Diverged,
    /// The branch is not on the server.
    Missing,
    /// The server did not answer.
    Unknown,
}

/// The branch on the server that belongs to the one checked out here.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct There {
    pub host: String,
    /// Such as `alex/solar-tracker`.
    pub project: String,
    /// Where to get it from again, without a password.
    pub address: String,
    pub branch: String,
    pub id: Option<String>,
    #[serde(rename = "match")]
    pub matches: Match,
    pub ahead: u64,
    pub behind: u64,
}

impl There {
    pub fn at(remote: &Remote, host: String, branch: &str) -> Self {
        Self {
            host,
            project: remote.project.clone(),
            address: remote.public_address(),
            branch: branch.to_owned(),
            id: None,
            matches: Match::Unknown,
            ahead: 0,
            behind: 0,
        }
    }

    /// Note which commit the server's branch is on, and how far that is from here.
    pub fn is_at(
        &mut self,
        id: Option<String>,
        head: Option<&str>,
        differ: impl FnOnce(&str, &str) -> Result<Option<(u64, u64)>>,
    ) -> Result<()> {
        (self.matches, self.ahead, self.behind) = match (&id, head) {
            (None, _) => (Match::Missing, 0, 0),
            (_, None) => (Match::Unknown, 0, 0),
            (Some(id), Some(head)) if id == head => (Match::Same, 0, 0),
            (Some(id), Some(head)) => match differ(id, head)? {
                Some((0, behind)) => (Match::Behind, 0, behind),
                Some((ahead, 0)) => (Match::Ahead, ahead, 0),
                Some((ahead, behind)) => (Match::Diverged, ahead, behind),
                None => (Match::Unknown, 0, 0),
            },
        };
        self.id = id;
        Ok(())
    }

    pub fn is_silent(&mut self) {
        (self.id, self.matches, self.ahead, self.behind) = (None, Match::Unknown, 0, 0);
    }
}

/// What came of comparing one repository with its servers.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    /// Stands for every commit here and every address.
    here: String,
    /// Stands for what Git remembers of the servers. A push changes it.
    there: String,
    /// What is missing there, or who did not answer. Nothing: every commit is there.
    reasons: Vec<Reason>,
    /// The servers that have every commit: each of them, or else all together.
    pub hosts: Vec<String>,
    pub server: Option<There>,
    pub tags: Vec<String>,
    /// When a server was asked, in epoch milliseconds. Nothing: that was not needed.
    pub at: Option<i64>,
}

impl Answer {
    /// About a repository as it is now. Nobody has said anything yet. `there`
    /// is what Git remembers of the servers, as names and commits.
    pub fn about<'a>(
        tips: &[Tip],
        there: impl Iterator<Item = (&'a String, &'a String)>,
        remotes: &BTreeMap<String, Remote>,
    ) -> Self {
        let tips: Vec<_> = tips.iter().map(|tip| (&tip.name, &tip.id)).collect();
        let addresses: Vec<_> = remotes.iter().map(|(name, remote)| (name, &remote.address)).collect();
        Self {
            here: digest((tips, addresses)),
            there: digest(there.collect::<Vec<_>>()),
            reasons: Vec::new(),
            hosts: Vec::new(),
            server: None,
            tags: Vec::new(),
            at: None,
        }
    }

    /// Whether this can stand for the answer that a repository would get now.
    /// Commits that a server has stay there. Missing ones can have been sent.
    pub fn holds_for(&self, now: &Self) -> bool {
        self.here == now.here && (self.reasons.is_empty() || self.there == now.there)
    }

    pub fn miss(&mut self, tips: &[Tip], commits: &HashSet<String>) {
        if commits.is_empty() {
            return;
        }
        let names = tips.iter().filter(|tip| commits.contains(&tip.id)).filter_map(|tip| tip.name.as_deref());
        // The same commit can have several names. The branch says most to a person.
        let (tags, mut names): (Vec<_>, Vec<_>) = names.partition(|name| name.starts_with("refs/tags/"));
        if names.is_empty() {
            names = tags.iter().filter_map(|name| name.strip_prefix("refs/tags/")).collect();
        }
        names.dedup();
        let names = names.into_iter().take(EXAMPLES).map(|name| name.trim_start_matches("refs/").to_owned()).collect();
        self.reasons.push(Reason { kind: Kind::Commits, count: commits.len() as u64, names, detail: None });
    }

    pub fn doubt(&mut self, kind: Kind, names: Vec<String>, detail: Option<String>) {
        self.reasons.push(Reason { kind, count: 1, names, detail });
    }
}

/// A file or folder that Git leaves out, so that it is only here.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub path: String,
    pub folder: bool,
    pub bytes: u64,
    /// Stands for what is in it now.
    #[serde(skip)]
    pub print: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<Secret>,
    /// Git was told to ignore it. Else the next `git add` takes it along.
    pub ignored: bool,
}

/// Things that are only counted, with some of their names.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub count: u64,
    pub bytes: u64,
    pub names: Vec<String>,
}

impl Group {
    pub fn add(&mut self, name: String, bytes: u64) {
        self.count += 1;
        self.bytes += bytes;
        self.names.push(name);
    }

    pub fn extend(&mut self, other: Self, name: impl Fn(String) -> String) {
        self.count += other.count;
        self.bytes += other.bytes;
        self.names.extend(other.names.into_iter().map(name));
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub path: String,
    pub state: State,
    pub reasons: Vec<Reason>,
    /// The whole project's folder, when this one is a part of it.
    pub part_of: Option<String>,
    /// The project's main folder, when this is one more checkout of it.
    pub checkout_of: Option<String>,
    pub branch: Option<String>,
    pub commit: Option<Commit>,
    pub push: Option<Push>,
    pub server: Option<There>,
    /// The servers that have every commit: each of them, or else all together.
    pub hosts: Vec<String>,
    /// Files that must not go into Git.
    pub private: Vec<Item>,
    /// Private names that are in Git all the same.
    pub exposed: Vec<String>,
    /// Everything else that Git leaves out and no tool makes again. The largest first.
    pub only_here: Vec<Item>,
    /// How many of those there are, also the ones that are not listed.
    pub only_here_count: u64,
    /// Tags that no server has. Their commits are counted elsewhere.
    pub tags: Vec<String>,
    /// What programs wrote about their own work, such as logs. Git leaves it out.
    pub traces: Group,
    /// Commits that other tools keep under names of their own, and nobody else has.
    /// Most are snapshots that such a tool takes by itself all the time.
    pub snapshots: Group,
    /// Files that look like somebody tried something out.
    pub scratch: Vec<Item>,
    /// Folders that the project's tools make again.
    pub caches: Vec<Item>,
    pub bytes: u64,
    /// There is more than `bytes`.
    pub partial: bool,
    /// When a file of the project last changed, in epoch milliseconds.
    pub changed_at: Option<i64>,
    /// What copies this folder to other devices, such as iCloud Drive.
    pub synced_by: Option<&'static str>,
    /// Another disk begins somewhere in this folder.
    pub disks: Vec<String>,
    /// Why this folder cannot be removed, whatever is in it.
    pub stays: Option<Stays>,
    /// Stands for everything that would be gone with the folder, as it is now.
    pub seen: String,
    /// About this project and the ones in it. They hold until something is new here.
    pub answers: Vec<Answer>,
    /// The servers were asked this time.
    pub asked: bool,
    /// When they were asked about this project, in epoch milliseconds.
    pub asked_at: Option<i64>,
    /// What tools make again was left out of `bytes` and is not measured.
    pub quick: bool,
    /// In epoch milliseconds.
    pub checked_at: i64,
}

impl Report {
    pub fn new(folder: &Path, synced_by: Option<&'static str>) -> Self {
        Self {
            path: text(folder),
            state: State::Unknown,
            reasons: Vec::new(),
            part_of: None,
            checkout_of: None,
            branch: None,
            commit: None,
            push: None,
            server: None,
            hosts: Vec::new(),
            private: Vec::new(),
            exposed: Vec::new(),
            only_here: Vec::new(),
            only_here_count: 0,
            tags: Vec::new(),
            traces: Group::default(),
            snapshots: Group::default(),
            scratch: Vec::new(),
            caches: Vec::new(),
            bytes: 0,
            partial: false,
            changed_at: None,
            synced_by,
            disks: Vec::new(),
            stays: None,
            seen: String::new(),
            answers: Vec::new(),
            asked: false,
            asked_at: None,
            quick: false,
            checked_at: now(),
        }
    }

    pub fn add(&mut self, kind: Kind, count: u64, names: Vec<String>, detail: Option<String>) {
        let detail = detail.filter(|detail| !detail.is_empty());
        match self.reasons.iter_mut().find(|reason| reason.kind == kind) {
            Some(reason) => {
                reason.count += count;
                reason.names.extend(names);
                reason.names.truncate(EXAMPLES);
                reason.detail = reason.detail.take().or(detail);
            }
            None => {
                self.reasons.push(Reason { kind, count, names: names.into_iter().take(EXAMPLES).collect(), detail })
            }
        }
    }

    pub fn heard(&mut self, answer: Answer) {
        for Reason { kind, count, names, detail } in answer.reasons.iter().cloned() {
            self.add(kind, count, names, detail);
        }
        self.server.clone_from(&answer.server);
        self.hosts.clone_from(&answer.hosts);
        self.tags.clone_from(&answer.tags);
        self.asked_at = answer.at;
        self.answers.push(answer);
    }

    /// Note a question that Git did not answer.
    pub fn doubt(&mut self, output: &Output) {
        if output.cut || output.late {
            self.add(Kind::TooLarge, 1, Vec::new(), None);
        } else if !output.success() {
            self.add(Kind::Unanswered, 1, Vec::new(), Some(complaint(output)));
        }
    }

    pub fn measure(&mut self, found: &Found) {
        self.bytes = found.bytes;
        self.partial = found.cut || found.unreadable > 0;
        self.changed_at = found.changed_at;
        self.disks = found.disks.iter().map(|path| text(path)).collect();
    }

    /// Note what could not be looked at.
    pub fn overlooked(&mut self, found: &Found) {
        for (kind, count) in
            [(Kind::Unreadable, found.unreadable), (Kind::Away, found.away), (Kind::TooLarge, u64::from(found.cut))]
        {
            if count > 0 {
                self.add(kind, count, Vec::new(), None);
            }
        }
    }

    pub fn unknown(mut self, kind: Kind, detail: Option<String>) -> Self {
        self.add(kind, 1, Vec::new(), detail);
        self.judge();
        self
    }

    pub fn judge(&mut self) {
        let lost = self.reasons.iter().any(|reason| reason.kind.lost());
        self.state = if lost {
            State::NotBackedUp
        } else if self.reasons.is_empty() {
            State::BackedUp
        } else {
            State::Unknown
        };
        self.reasons.sort_by_key(|reason| !reason.kind.lost());
    }

    /// Put the lists in order, and keep them short enough to send and to read.
    pub fn finish(&mut self) {
        let largest = |a: &Item, b: &Item| b.bytes.cmp(&a.bytes).then_with(|| a.path.cmp(&b.path));
        self.private.sort_by(|a, b| a.path.cmp(&b.path));
        self.caches.sort_by(largest);
        self.scratch.sort_by(|a, b| a.path.cmp(&b.path));
        self.only_here.sort_by(largest);
        self.only_here_count = self.only_here.len() as u64;
        // Of what programs wrote, and what other tools keep, only what it is matters: both change all the time.
        let named = [&self.tags, &self.traces.names, &self.snapshots.names].into_iter().flatten();
        let items = self.private.iter().chain(&self.only_here).map(|item| (item.path.as_str(), item.print));
        let mut all: Vec<_> = items.chain(named.map(|name| (name.as_str(), 0))).collect();
        all.sort_unstable();
        self.seen = digest(all);
        self.traces.names.truncate(EXAMPLES);
        self.snapshots.names.truncate(EXAMPLES);
        self.only_here.truncate(LISTED);
        self.private.truncate(LISTED);
        self.tags.truncate(LISTED);
        self.scratch.truncate(SCRATCH);
    }
}

fn digest(of: impl Hash) -> String {
    let mut digest = DefaultHasher::new();
    of.hash(&mut digest);
    format!("{:016x}", digest.finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report() -> Report {
        Report::new(Path::new("/dev/solar"), None)
    }

    #[test]
    fn what_could_not_be_looked_at_is_never_taken_for_backed_up() {
        let judged = |found: Found| {
            let mut report = report();
            report.overlooked(&found);
            report.judge();
            (report.state, report.reasons.first().map(|reason| (reason.kind, reason.count)))
        };
        assert_eq!(judged(Found::default()), (State::BackedUp, None));
        let unreadable = Found { unreadable: 3, ..Found::default() };
        assert_eq!(judged(unreadable), (State::Unknown, Some((Kind::Unreadable, 3))));
        assert_eq!(judged(Found { away: 2, ..Found::default() }), (State::Unknown, Some((Kind::Away, 2))));
        assert_eq!(judged(Found { cut: true, ..Found::default() }), (State::Unknown, Some((Kind::TooLarge, 1))));
    }

    #[test]
    fn an_answer_that_git_did_not_finish_leaves_a_doubt() {
        let output = |code, cut, late| Output { code, stdout: Vec::new(), stderr: "fatal: odd".into(), cut, late };
        let doubt = |output| {
            let mut report = report();
            report.doubt(&output);
            report.reasons.first().map(|reason| (reason.kind, reason.detail.clone()))
        };
        assert_eq!(doubt(output(Some(0), false, false)), None);
        assert_eq!(doubt(output(Some(128), false, false)), Some((Kind::Unanswered, Some("odd".into()))));
        assert_eq!(doubt(output(None, true, false)), Some((Kind::TooLarge, None)));
        assert_eq!(doubt(output(None, false, true)), Some((Kind::TooLarge, None)));
    }

    #[test]
    fn a_known_loss_comes_first() {
        let mut report = report();
        report.add(Kind::Offline, 1, vec!["git.example".into()], None);
        report.judge();
        assert_eq!(report.state, State::Unknown);
        report.add(Kind::Stash, 2, Vec::new(), None);
        report.judge();
        assert_eq!((report.state, report.reasons[0].kind), (State::NotBackedUp, Kind::Stash));
    }
}
