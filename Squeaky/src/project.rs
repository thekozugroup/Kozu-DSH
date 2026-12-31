//! Tells what would be lost if a project folder were gone from this computer.
//!
//! Three answers are possible: everything is on a server, something is only
//! here, or it cannot be told. A question that nobody answered is never taken
//! for a yes.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::ErrorKind;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::caches;
use crate::command::Output;
use crate::git::{Git, QUICK, Remote, Settings, Spot, THOROUGH, complaint};
use crate::guard::{self, Around, Stays};
use crate::names::{self, Own, Secret};
use crate::server::{AT_MOST, Answers, History, Store, Tip, counts};
use crate::walk::{self, Found};
use crate::{Failure, Result};

/// How long looking through one folder may take.
const WALK: Duration = Duration::from_secs(120);
/// How many examples come with a reason.
const EXAMPLES: usize = 12;
/// How many files a list has at most.
const LISTED: usize = 200;
/// How many repositories inside a project are looked at.
const INSIDE: usize = 60;
/// Servers that take no commit whose large files they do not have.
const STRICT_ABOUT_LARGE_FILES: &[&str] = &["github.com", "gitlab.com"];
/// Other tools that keep a history, by the folder they keep it in.
const OTHER_HISTORIES: &[&str] = &[".jj", ".hg", ".svn", ".sl", ".pijul", ".bzr", "_darcs", ".fslckout", "CVS"];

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
    /// Every remote is a folder on this computer.
    LocalServer,
    /// Another repository in this one.
    Inside,
    /// Checkouts elsewhere that need this folder.
    Checkouts,
    // Not known:
    Offline,
    /// The server wants a sign-in, or does not know the project.
    Refused,
    /// A part of it is only in the cloud, and looking would bring it here.
    Away,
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
    /// What Git said about it.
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
    pub branch: String,
    pub id: Option<String>,
    #[serde(rename = "match")]
    pub matches: Match,
    pub ahead: u64,
    pub behind: u64,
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
    server: Option<There>,
    tags: Vec<String>,
    /// When a server was asked, in epoch milliseconds. Nothing: that was not needed.
    at: Option<i64>,
}

/// A file or folder that Git leaves out, so that it is only here.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub path: String,
    pub folder: bool,
    pub bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<Secret>,
    /// Git was told to ignore it. Else the next `git add` takes it along.
    pub ignored: bool,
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
    /// Stands for the names of everything that would be gone with the folder.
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

/// Whether to ask the servers.
#[derive(Clone, Debug, Default)]
pub enum Ask {
    #[default]
    Always,
    /// Only about commits that Git seems to have sent, and that none of these
    /// answers is about. Signing in to a server can take a fingerprint, which
    /// nobody wants to give over and over again.
    Unless(Vec<Answer>),
    /// Only what is on this computer matters.
    Never,
}

pub struct Options<'a> {
    pub own: &'a Own,
    pub ask: Ask,
    pub around: &'a Around,
    /// Leave out what tools make again, and with it nearly all of the time this takes.
    pub quick: bool,
    /// A folder for what is needed for a moment.
    pub workshop: &'a Path,
}

/// Look at a project folder.
pub fn check(git: &Git, folder: &Path, options: &Options) -> Result<Report> {
    let whole = fs::canonicalize(folder).unwrap_or_else(|_| folder.to_owned());
    let mut report = Check { git, options, whole }.folder(folder, 0)?;
    report.quick = options.quick;
    report.stays = guard::stays(folder, options.around)
        .or(report.part_of.is_some().then_some(Stays::Part))
        .or(report.checkout_of.is_some().then_some(Stays::Checkout))
        .or((!report.disks.is_empty()).then_some(Stays::HoldsDisk));
    report.finish();
    Ok(report)
}

impl Options<'_> {
    fn search(&self, folder: &Path, apart: &HashSet<PathBuf>) -> std::io::Result<Found> {
        let until = Instant::now() + WALK;
        if self.quick { walk::glance(folder, apart, until) } else { walk::look(folder, apart, until) }
    }
}

struct Check<'a> {
    git: &'a Git,
    options: &'a Options<'a>,
    /// The folder that is looked at, whatever else is looked at in it.
    whole: PathBuf,
}

/// What Git says about the files of a project.
#[derive(Default)]
struct Files {
    branch: Option<String>,
    /// The commit that is checked out, unless nothing was ever committed.
    head: Option<String>,
    changed: Vec<String>,
    untracked: Vec<String>,
    /// Folders end with a slash.
    ignored: Vec<String>,
}

impl Check<'_> {
    fn folder(&self, folder: &Path, depth: usize) -> Result<Report> {
        let mut report = Report::new(folder);
        match fs::symlink_metadata(folder) {
            Err(error) if error.kind() == ErrorKind::NotFound => {
                report.state = State::Missing;
                return Ok(report);
            }
            Err(_) => return Ok(report.unknown(Kind::Unreadable, None)),
            Ok(about) if !about.is_dir() => {
                report.state = State::Missing;
                return Ok(report);
            }
            Ok(_) => {}
        }
        if let Err(error) = fs::read_dir(folder) {
            return Ok(report.unknown(Kind::Unreadable, Some(error.to_string())));
        }
        let Some(place) = self.place(folder, &mut report)? else { return Ok(report) };
        self.repository(folder, &place, &mut report, depth)?;
        Ok(report)
    }

    /// Where the history of a folder is. Without one the report is complete.
    fn place(&self, folder: &Path, report: &mut Report) -> Result<Option<Place>> {
        let own = fs::symlink_metadata(folder.join(".git"));
        let mut question = vec![
            "rev-parse",
            "--path-format=absolute",
            "--show-object-format",
            "--absolute-git-dir",
            "--git-common-dir",
            "--git-path",
            "objects",
            "--git-path",
            "shallow",
            "--show-toplevel",
        ];
        if own.as_ref().is_ok_and(fs::Metadata::is_file) {
            // Says nothing at all unless this is a submodule, so it comes last.
            question.push("--show-superproject-working-tree");
        }
        let asked = self.git.ask(&Spot::at(folder), question, QUICK)?;
        let bare = asked.stderr.contains("must be run in a work tree")
            && (own.is_ok() || fs::symlink_metadata(folder.join("objects")).is_ok());
        if !asked.success() && !bare {
            if asked.stderr.contains("not a git repository") && own.is_err() {
                self.without_git(folder, report);
            } else {
                report.add(Kind::Unanswered, 1, Vec::new(), Some(complaint(&asked)));
                report.judge();
            }
            return Ok(None);
        }
        let mut lines: Vec<_> =
            asked.stdout.split(|byte| *byte == b'\n').map(|line| PathBuf::from(OsStr::from_bytes(line))).collect();
        if bare {
            // It stopped before this one: there are no files that belong to it.
            lines.insert(5.min(lines.len()), folder.to_owned());
        }
        // The last line ends with a line break too.
        let ([format, own_part, common, objects, shallow, top, outer @ ..], true) = (&lines[..], lines.len() <= 8)
        else {
            report.add(Kind::Unanswered, 1, Vec::new(), None);
            report.judge();
            return Ok(None);
        };
        let same =
            |a: &Path, b: &Path| fs::canonicalize(a).ok().is_some_and(|a| fs::canonicalize(b).is_ok_and(|b| a == b));
        let part = !same(top, folder);
        if part {
            // A home folder can have a history of its own, which says nothing about a project in it.
            let home = std::env::var_os("HOME").map(PathBuf::from);
            if own.is_ok() {
                // Its own history is damaged, and Git found the next one further out.
                report.add(Kind::Unanswered, 1, Vec::new(), None);
                report.judge();
                return Ok(None);
            }
            if home.is_some_and(|home| fs::canonicalize(&home).unwrap_or(home).starts_with(top)) {
                self.without_git(folder, report);
                return Ok(None);
            }
            report.part_of = Some(text(top));
        }
        let linked = !same(own_part, common);
        if linked && !part {
            report.checkout_of = Some(text(common.parent().unwrap_or(common)));
        } else if let Some(outer) = outer.first().filter(|outer| !outer.as_os_str().is_empty()) {
            report.part_of = Some(text(outer));
        }
        let settings = self.git.settings(top)?;
        Ok(Some(Place {
            top: top.clone(),
            own: own_part.clone(),
            common: common.clone(),
            history: History { objects: objects.clone(), format: text(format), shallow: shallow.clone() },
            linked,
            part,
            bare,
            spot: Spot { folder: top.clone(), settings: settings.without_filters(), alone: false },
            settings,
        }))
    }

    fn without_git(&self, folder: &Path, report: &mut Report) {
        match self.options.search(folder, &HashSet::new()) {
            Ok(found) => {
                // What the system leaves in a folder does not count.
                let nothing = !found.cut && found.unreadable == 0 && found.files <= 3 && holds_nothing(folder);
                report.state = if nothing { State::Empty } else { State::NoGit };
                report.measure(&found);
            }
            Err(_) => {
                report.add(Kind::Unreadable, 1, Vec::new(), None);
                report.judge();
            }
        }
    }

    fn repository(&self, folder: &Path, place: &Place, report: &mut Report, depth: usize) -> Result<()> {
        let top = place.top.as_path();
        let mut files = if place.bare { Files::default() } else { self.files(place, report)? };
        report.branch.clone_from(&files.branch);

        let refs = self.refs(place, report)?;
        let tips = self.tips(place, &files, &refs, report)?;
        let remotes = self.git.remotes(&place.spot, &place.settings)?;
        report.commit = self.commit(place, &files)?;
        self.unfinished(place, report);
        if !place.bare {
            self.hidden(place, report)?;
        }
        let borrowers = self.borrowers(place);
        if !borrowers.is_empty() {
            report.add(Kind::Checkouts, borrowers.len() as u64, borrowers, None);
        }
        for name in OTHER_HISTORIES {
            if fs::symlink_metadata(top.join(name)).is_ok() {
                report.add(Kind::OtherHistory, 1, vec![(*name).to_owned()], None);
            }
        }

        let apart: HashSet<PathBuf> =
            files.ignored.iter().filter_map(|path| path.strip_suffix('/')).map(PathBuf::from).collect();
        let (found, servers) = std::thread::scope(|scope| {
            let looking = scope.spawn(|| self.options.search(folder, &apart));
            let servers = self.servers(place, &tips, &refs, &remotes, report);
            (looking.join().unwrap_or_else(|_| Err(std::io::Error::other("the search stopped"))), servers)
        });
        servers?;
        match found {
            Ok(found) => {
                report.measure(&found);
                // A part of a project is never removed, so what else is in it does not matter.
                if place.bare && fs::symlink_metadata(top.join(".git")).is_ok() {
                    // Files next to the checkouts belong to none of them.
                    let loose = found.loose.iter().map(|path| text(path));
                    files.untracked.extend(loose.filter(|path| path != ".git"));
                }
                if !place.part {
                    self.sort_out(place, &files, &found, report)?;
                    self.inside(place, &found, report, depth)?;
                    if depth == 0 && !self.options.quick {
                        report.caches.extend(built_by_xcode(top));
                    }
                }
                if found.unreadable > 0 {
                    report.add(Kind::Unreadable, found.unreadable, Vec::new(), None);
                }
                if found.away > 0 {
                    report.add(Kind::Away, found.away, Vec::new(), None);
                }
                if found.cut {
                    report.add(Kind::TooLarge, 1, Vec::new(), None);
                }
            }
            Err(error) => report.add(Kind::Unreadable, 1, Vec::new(), Some(error.to_string())),
        }
        self.changes(top, &files, report);
        report.judge();
        if matches!(&report.reasons[..], [Reason { kind: Kind::NoCommits, .. }])
            && files.untracked.iter().all(|path| names::debris(path))
        {
            report.state = State::Empty;
            report.reasons.clear();
        }
        Ok(())
    }

    fn files(&self, place: &Place, report: &mut Report) -> Result<Files> {
        // Each of these overrides a setting with which a project can hide something.
        let question = [
            "status",
            "--porcelain=v2",
            "-z",
            "--branch",
            "--no-ahead-behind",
            "--untracked-files=all",
            "--ignored=matching",
            // Whether they are on another commit. What else is in them is looked at by itself.
            "--ignore-submodules=dirty",
            "--no-renames",
        ];
        let output = self.git.ask(&place.spot, question, THOROUGH)?;
        report.doubt(&output);
        let mut files = Files::default();
        for record in records(&output) {
            let path = |fields: usize| record.splitn(fields + 1, ' ').nth(fields).unwrap_or_default().to_owned();
            match record.split(' ').next() {
                Some("#") => {
                    if let Some(branch) = record.strip_prefix("# branch.head ") {
                        files.branch = (branch != "(detached)").then(|| branch.to_owned());
                    }
                    if let Some(id) = record.strip_prefix("# branch.oid ") {
                        files.head = (id != "(initial)").then(|| id.to_owned());
                    }
                }
                Some("1") => files.changed.push(path(8)),
                Some("u") => files.changed.push(path(10)),
                Some("?") => files.untracked.push(path(1)),
                Some("!") => files.ignored.push(path(1)),
                _ => {}
            }
        }
        Ok(files)
    }

    /// The branches, tags and stashes that are here.
    fn refs(&self, place: &Place, report: &mut Report) -> Result<Vec<Ref>> {
        let format = "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(upstream:remotename)%00%(upstream:remoteref)";
        let which = ["refs/heads", "refs/tags", "refs/stash", "refs/remotes"];
        let output = place.ask(self.git, ["for-each-ref", format].into_iter().chain(which))?;
        report.doubt(&output);
        let text = output.text();
        let refs = text.lines().filter_map(|line| {
            let fields: Vec<_> = line.split('\0').map(str::to_owned).collect();
            let [name, id, kind, target, target_kind, remote, there] = <[String; 7]>::try_from(fields).ok()?;
            // A tag with a message is something of its own, which leads to the commit.
            let (id, kind) = if kind == "tag" { (target, target_kind) } else { (id, kind) };
            Some(Ref { name, id, commit: kind == "commit", remote, there })
        });
        Ok(refs.collect())
    }

    /// Everything that leads to a commit here.
    fn tips(&self, place: &Place, files: &Files, refs: &[Ref], report: &mut Report) -> Result<Vec<Tip>> {
        let head = files.head.iter().map(|id| Tip { name: files.branch.clone(), id: id.clone() });
        let mut tips: Vec<_> = head.collect();
        // One more checkout has only what is checked out: the rest stays with the main one.
        if place.linked || place.part {
            return Ok(tips);
        }
        for found in refs {
            if found.name == "refs/stash" {
                let count = place.ask(self.git, ["rev-list", "--walk-reflogs", "--count", "refs/stash"])?;
                report.add(Kind::Stash, count.text().parse().unwrap_or(1).max(1), Vec::new(), None);
            } else if found.commit && !found.name.starts_with("refs/remotes/") {
                let name = found.name.strip_prefix("refs/heads/").unwrap_or(&found.name);
                tips.push(Tip { name: Some(name.to_owned()), id: found.id.clone() });
            }
        }
        // Other checkouts can be on a commit that no branch has.
        let output = place.ask(self.git, ["worktree", "list", "--porcelain"])?;
        report.doubt(&output);
        for block in output.text().split("\n\n").skip(1) {
            let line = |start: &str| block.lines().find_map(|line| line.strip_prefix(start));
            if let Some(id) = line("HEAD ").filter(|id| id.bytes().any(|byte| byte != b'0')) {
                tips.push(Tip { name: line("branch refs/heads/").map(str::to_owned), id: id.to_owned() });
            }
            let elsewhere = line("worktree ").map(PathBuf::from).filter(|path| {
                !path.starts_with(&place.top) && !path.starts_with(&self.whole) && fs::symlink_metadata(path).is_ok()
            });
            if let Some(path) = elsewhere {
                report.add(Kind::Checkouts, 1, vec![text(&path)], None);
            }
        }
        tips.sort();
        tips.dedup();
        Ok(tips)
    }

    /// Other projects that use the history in here instead of a copy of it.
    fn borrowers(&self, place: &Place) -> Vec<String> {
        let borrows = |project: &&PathBuf| {
            let objects = project.join(".git/objects");
            let lent = fs::read(objects.join("info/alternates")).unwrap_or_default();
            let mut lent = lent.split(|byte| *byte == b'\n').filter(|line| !line.is_empty());
            !guard::same(project, &place.top)
                && lent.any(|line| guard::holds(&place.common, &objects.join(OsStr::from_bytes(line))))
        };
        self.options.around.projects.iter().filter(borrows).map(|project| text(project)).collect()
    }

    fn commit(&self, place: &Place, files: &Files) -> Result<Option<Commit>> {
        if files.head.is_none() {
            return Ok(None);
        }
        let output = place.ask(self.git, ["log", "-1", "--no-show-signature", "--format=%H%x00%ct%x00%s"])?;
        let text = output.text();
        let fields: Vec<_> = text.splitn(3, '\0').collect();
        Ok(match fields[..] {
            [id, at, subject] if output.success() => Some(Commit {
                id: id.to_owned(),
                at: at.parse::<i64>().unwrap_or_default() * 1000,
                subject: subject.chars().take(200).collect(),
            }),
            _ => None,
        })
    }

    fn unfinished(&self, place: &Place, report: &mut Report) {
        let signs = [
            ("merge", "MERGE_HEAD"),
            ("rebase", "rebase-merge"),
            ("rebase", "rebase-apply"),
            ("cherry-pick", "CHERRY_PICK_HEAD"),
            ("revert", "REVERT_HEAD"),
            ("bisect", "BISECT_LOG"),
        ];
        for (name, sign) in signs {
            if fs::symlink_metadata(place.own.join(sign)).is_ok() {
                report.add(Kind::Unfinished, 1, vec![name.to_owned()], None);
            }
        }
    }

    /// Changes that `git status` does not show, because somebody told Git not
    /// to look; and private files that are in Git.
    fn hidden(&self, place: &Place, report: &mut Report) -> Result<()> {
        let output = place.ask(self.git, ["ls-files", "-v", "-s", "-z"])?;
        report.doubt(&output);
        let mut changed = Vec::new();
        for record in records(&output) {
            let Some((about, path)) = record.split_once('\t') else { continue };
            let mut about = about.split(' ');
            let (mark, mode, id) =
                (about.next().unwrap_or_default(), about.next().unwrap_or_default(), about.next().unwrap_or_default());
            if mode != "160000" && names::exposed(path) {
                report.exposed.push(path.to_owned());
            }
            let unwatched = mark.starts_with(|mark: char| mark == 'S' || mark.is_ascii_lowercase());
            if !unwatched || mode == "160000" || fs::symlink_metadata(place.top.join(path)).is_err() {
                continue;
            }
            // The link itself is the content of a link, and `hash-object` would follow it.
            let now = if mode == "120000" { None } else { Some(place.ask(self.git, ["hash-object", "--", path])?) };
            if now.is_none_or(|now| !now.success() || now.text() != id) {
                changed.push(path.to_owned());
            }
        }
        report.exposed.truncate(EXAMPLES);
        if !changed.is_empty() {
            report.add(Kind::Hidden, changed.len() as u64, changed, None);
        }
        Ok(())
    }

    /// Compare what is here with what the servers have.
    fn servers(
        &self,
        place: &Place,
        tips: &[Tip],
        refs: &[Ref],
        remotes: &BTreeMap<String, Remote>,
        report: &mut Report,
    ) -> Result<()> {
        if tips.is_empty() {
            report.add(Kind::NoCommits, 1, Vec::new(), None);
            return Ok(());
        }
        if remotes.values().all(|remote| remote.host.is_none()) {
            report.add(if remotes.is_empty() { Kind::NoServer } else { Kind::LocalServer }, 1, Vec::new(), None);
            return Ok(());
        }
        let ours = counterpart(report.branch.as_deref(), refs, remotes);
        report.push = self.push(place, ours.as_ref())?;
        if fs::read_dir(place.common.join("lfs/objects")).is_ok_and(|mut objects| objects.next().is_some())
            && remotes
                .values()
                .filter_map(|remote| remote.host.as_deref())
                .any(|host| !STRICT_ABOUT_LARGE_FILES.contains(&host))
        {
            report.add(Kind::LargeFiles, 1, Vec::new(), None);
        }
        let known = match &self.options.ask {
            Ask::Always => None,
            Ask::Unless(known) => Some(known),
            Ask::Never => {
                report.add(Kind::Unanswered, 1, Vec::new(), None);
                return Ok(());
            }
        };
        let mut answer = Answer::about(tips, refs, remotes);
        if let Some(earlier) = known.and_then(|known| known.iter().find(|earlier| earlier.holds_for(&answer))) {
            report.heard(earlier.clone());
            return Ok(());
        }
        let head = report.commit.as_ref().map(|commit| commit.id.clone());
        answer.server = self.remembered(place, head.as_deref(), ours.as_ref(), refs, remotes)?;
        // What was never sent is surely not there, and nobody has to be asked about it.
        let unsent = if known.is_some() { self.never_sent(place, tips) } else { Ok(HashSet::new()) };
        let told = unsent.and_then(|unsent| {
            if unsent.is_empty() {
                report.asked |= self.ask_servers(place, tips, head.as_deref(), ours.as_ref(), remotes, &mut answer)?;
            } else {
                answer.miss(tips, &unsent);
            }
            Ok(())
        });
        match told {
            Err(failure) if failure.code == "git" => answer.doubt(Kind::Unanswered, Vec::new(), Some(failure.message)),
            told => told?,
        }
        report.heard(answer);
        Ok(())
    }

    /// The branch on the server as Git remembers it from the last push or fetch.
    fn remembered(
        &self,
        place: &Place,
        head: Option<&str>,
        ours: Option<&(String, String)>,
        refs: &[Ref],
        remotes: &BTreeMap<String, Remote>,
    ) -> Result<Option<There>> {
        let Some((remote, branch)) = ours else { return Ok(None) };
        let Some(at) = remotes.get(remote) else { return Ok(None) };
        let Some(host) = at.host.clone() else { return Ok(None) };
        let mut there = There {
            host,
            project: at.project.clone(),
            branch: branch.clone(),
            id: None,
            matches: Match::Unknown,
            ahead: 0,
            behind: 0,
        };
        let name = format!("refs/remotes/{remote}/{branch}");
        let id = refs.iter().find(|found| found.name == name).map(|found| found.id.clone());
        there.is_at(id, head, |id, head| {
            let between = format!("{head}...{id}");
            Ok(counts(&place.ask(self.git, ["rev-list", "--left-right", "--count", &between, "--"])?))
        })?;
        Ok(Some(there))
    }

    /// Ask the servers for all of these commits. Tells whether one of them answered.
    fn ask_servers(
        &self,
        place: &Place,
        tips: &[Tip],
        head: Option<&str>,
        ours: Option<&(String, String)>,
        remotes: &BTreeMap<String, Remote>,
        answer: &mut Answer,
    ) -> Result<bool> {
        answer.at = Some(now());
        let (settings, ssh) = (place.settings.of_user(), place.settings.ssh());
        let store = Store::new(self.git, &place.history, settings, ssh, self.options.workshop)?;
        let answers = store.ask_servers(remotes)?;
        let compared = store.compare(tips, &answers, remotes)?;
        if let (Some(there), Some((remote, _))) = (&mut answer.server, ours) {
            if let Some(given) = answers.given.iter().find(|given| given.remote == *remote) {
                let id = given.refs.get(&format!("refs/heads/{}", there.branch)).cloned();
                there.is_at(id, head, |id, head| store.differ(head, id))?;
            } else {
                (there.id, there.matches, there.ahead, there.behind) = (None, Match::Unknown, 0, 0);
            }
        }
        let asked = !answers.given.is_empty();
        if compared.missing.is_empty() {
            let tags = tips.iter().filter_map(|tip| tip.name.as_deref()?.strip_prefix("refs/tags/"));
            answer.tags = tags.filter(|tag| !has_tag(&answers, tag)).map(str::to_owned).collect();
            return Ok(asked);
        }
        if answers.missing.is_empty() && !compared.unsure {
            answer.miss(tips, &compared.missing);
            return Ok(asked);
        }
        // Commits that Git remembers sending may still be there. Only the rest is surely missing.
        answer.miss(tips, &self.never_sent(place, tips)?);
        if answers.missing.is_empty() {
            answer.doubt(Kind::Unanswered, Vec::new(), None);
        }
        for silent in answers.missing {
            let kind = if silent.refused { Kind::Refused } else { Kind::Offline };
            answer.doubt(kind, vec![silent.host], Some(silent.why));
        }
        Ok(asked)
    }

    /// The commits these lead to that Git does not remember from a server.
    fn never_sent(&self, place: &Place, tips: &[Tip]) -> Result<HashSet<String>> {
        let list: String = tips.iter().flat_map(|tip| [tip.id.as_str(), "\n"]).collect();
        let question = ["rev-list", "--stdin", AT_MOST, "--not", "--remotes"];
        let output = self.git.ask_about(&place.spot, question, Some(list.into_bytes()), QUICK)?;
        if !output.success() {
            return Err(Failure::new("git", complaint(&output)));
        }
        Ok(output.text().lines().map(str::to_owned).collect())
    }

    /// Git keeps a diary of the branches it knows on servers.
    fn push(&self, place: &Place, ours: Option<&(String, String)>) -> Result<Option<Push>> {
        let Some((remote, branch)) = ours else { return Ok(None) };
        let name = format!("refs/remotes/{remote}/{branch}");
        let question = ["log", "--walk-reflogs", "--date=unix", "--format=%gd%x00%gs%x00%H", "-n", "200", &name, "--"];
        let text = place.ask(self.git, question)?.text();
        Ok(text.lines().find_map(|line| {
            let fields: Vec<_> = line.split('\0').collect();
            let [when, "update by push", id] = fields[..] else { return None };
            let at: i64 = when.rsplit_once("@{")?.1.strip_suffix('}')?.parse().ok()?;
            Some(Push { id: id.to_owned(), at: at * 1000 })
        }))
    }

    /// Sort what Git leaves out into what is private, what tools make again and
    /// what is neither.
    fn sort_out(&self, place: &Place, files: &Files, found: &Found, report: &mut Report) -> Result<()> {
        let candidates: Vec<_> = found
            .parts
            .iter()
            .filter(|part| part.rebuildable && !part.repository && !part.path.as_os_str().is_empty())
            .collect();
        let mut kept = BTreeSet::new();
        if !candidates.is_empty() {
            // Anything it lists is in Git, or would be with the next `git add`.
            let mut question: Vec<&OsStr> =
                ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--"].iter().map(OsStr::new).collect();
            question.extend(candidates.iter().map(|part| part.path.as_os_str()));
            let output = place.ask(self.git, question)?;
            if !output.success() {
                report.doubt(&output);
                return Ok(());
            }
            kept.extend(records(&output));
        }
        let mut again = HashSet::new();
        for part in candidates {
            let inside = format!("{}/", text(&part.path));
            if kept.range(inside.clone()..).next().is_some_and(|path| path.starts_with(&inside)) {
                continue;
            }
            again.insert(inside.clone());
            report.caches.push(Item {
                path: inside.trim_end_matches('/').to_owned(),
                folder: true,
                bytes: part.bytes,
                why: None,
                ignored: true,
            });
        }
        for path in &files.ignored {
            // What tools make again can also be listed piece by piece.
            if again.iter().any(|folder| path.starts_with(folder)) || names::debris(path.trim_end_matches('/')) {
                continue;
            }
            let item = self.item(&place.top, path, found, true);
            if item.why.is_some() {
                report.private.push(item);
            } else if !names::trace(&item.path) {
                report.only_here.push(item);
            }
        }
        Ok(())
    }

    fn item(&self, top: &Path, path: &str, found: &Found, ignored: bool) -> Item {
        let folder = path.ends_with('/');
        let path = path.trim_end_matches('/');
        let bytes = if folder {
            found.parts.iter().find(|part| part.path == Path::new(path)).map_or(0, |part| part.bytes)
        } else {
            fs::symlink_metadata(top.join(path)).map_or(0, |about| about.len())
        };
        Item {
            path: path.to_owned(),
            folder,
            bytes,
            why: names::secret(path, (!folder).then_some(bytes), self.options.own),
            ignored,
        }
    }

    /// Files that were changed or never added.
    fn changes(&self, top: &Path, files: &Files, report: &mut Report) {
        if !files.changed.is_empty() {
            report.add(Kind::Changed, files.changed.len() as u64, files.changed.clone(), None);
        }
        let mut untracked = Vec::new();
        for path in &files.untracked {
            // A folder is another repository, which is looked at by itself.
            if path.ends_with('/') || names::debris(path) {
                continue;
            }
            let item = self.item(top, path, &Found::default(), false);
            if item.why.is_some() {
                report.private.push(item);
                continue;
            }
            if names::scratch(path) {
                report.scratch.push(item);
            }
            untracked.push(path.clone());
        }
        if !untracked.is_empty() {
            report.add(Kind::Untracked, untracked.len() as u64, untracked, None);
        }
    }

    /// Look at every other repository in this one, also in folders that Git
    /// ignores, and at those of submodules that are not checked out.
    fn inside(&self, place: &Place, found: &Found, report: &mut Report, depth: usize) -> Result<()> {
        let mut lost = Vec::new();
        let mut unknown = Vec::new();
        let mut seen = HashSet::new();
        for (number, path) in found.repositories.iter().enumerate() {
            if depth >= 3 || number >= INSIDE {
                unknown.push(text(path));
                continue;
            }
            let folder = place.top.join(path);
            if let Ok(own) = self.git.ask(&Spot::at(&folder), ["rev-parse", "--absolute-git-dir"], QUICK) {
                let own = PathBuf::from(OsStr::from_bytes(own.stdout.strip_suffix(b"\n").unwrap_or(&own.stdout)));
                if own == place.common {
                    // The history that this project is about.
                    continue;
                }
                seen.insert(own);
            }
            let inner = self.folder(&folder, depth + 1)?;
            match inner.state {
                State::BackedUp | State::Empty => {}
                State::NotBackedUp | State::NoGit => lost.push(text(path)),
                State::Unknown | State::Missing => unknown.push(text(path)),
            }
            report.asked |= inner.asked;
            report.answers.extend(inner.answers);
            for (from, to) in [
                (inner.private, &mut report.private),
                (inner.only_here, &mut report.only_here),
                (inner.caches, &mut report.caches),
            ] {
                to.extend(from.into_iter().map(|item| Item { path: format!("{}/{}", text(path), item.path), ..item }));
            }
        }
        if !place.linked {
            let mut histories = Vec::new();
            find_histories(&place.common.join("modules"), 0, &mut histories);
            unknown.extend(
                histories
                    .into_iter()
                    .filter(|path| !seen.contains(path))
                    .map(|path| text(path.strip_prefix(&place.common).unwrap_or(&path))),
            );
        }
        if !lost.is_empty() {
            report.add(Kind::Inside, lost.len() as u64, lost, None);
        }
        if !unknown.is_empty() {
            report.add(Kind::InsideUnknown, unknown.len() as u64, unknown, None);
        }
        Ok(())
    }
}

struct Place {
    top: PathBuf,
    /// What belongs to this checkout alone.
    own: PathBuf,
    /// The history. Others can use it too.
    common: PathBuf,
    history: History,
    /// It is one more checkout of a project that is elsewhere.
    linked: bool,
    /// The folder that was asked about is only a part of `top`.
    part: bool,
    /// It is a history without files. Checkouts of it can be next to it.
    bare: bool,
    spot: Spot,
    settings: Settings,
}

impl Place {
    fn ask<S: AsRef<OsStr>>(&self, git: &Git, question: impl IntoIterator<Item = S>) -> Result<Output> {
        git.ask(&self.spot, question, QUICK)
    }
}

/// A branch, a tag or the stash.
struct Ref {
    name: String,
    id: String,
    /// It leads to a commit, and not to a file.
    commit: bool,
    /// The remote and the branch there that belong to a branch here.
    remote: String,
    there: String,
}

/// The remote and the branch there that belong to the branch checked out here.
fn counterpart(branch: Option<&str>, refs: &[Ref], remotes: &BTreeMap<String, Remote>) -> Option<(String, String)> {
    let branch = branch?;
    let own = refs.iter().find(|own| own.name.strip_prefix("refs/heads/") == Some(branch));
    if let Some(own) = own
        && remotes.contains_key(&own.remote)
        && let Some(there) = own.there.strip_prefix("refs/heads/")
    {
        return Some((own.remote.clone(), there.to_owned()));
    }
    let usual = if remotes.contains_key("origin") { "origin" } else { remotes.keys().next()? };
    Some((usual.to_owned(), branch.to_owned()))
}

impl There {
    /// Note which commit the server's branch is on, and how far that is from here.
    fn is_at(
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
}

impl Answer {
    /// About a repository as it is now. Nobody has said anything yet.
    fn about(tips: &[Tip], refs: &[Ref], remotes: &BTreeMap<String, Remote>) -> Self {
        let tips: Vec<_> = tips.iter().map(|tip| (&tip.name, &tip.id)).collect();
        let addresses: Vec<_> = remotes.iter().map(|(name, remote)| (name, &remote.address)).collect();
        let there: Vec<_> = refs
            .iter()
            .filter(|found| found.name.starts_with("refs/remotes/"))
            .map(|found| (&found.name, &found.id))
            .collect();
        Self {
            here: digest((tips, addresses)),
            there: digest(there),
            reasons: Vec::new(),
            server: None,
            tags: Vec::new(),
            at: None,
        }
    }

    /// Whether this can stand for the answer that a repository would get now.
    /// Commits that a server has stay there. Missing ones can have been sent.
    fn holds_for(&self, now: &Self) -> bool {
        self.here == now.here && (self.reasons.is_empty() || self.there == now.there)
    }

    fn miss(&mut self, tips: &[Tip], commits: &HashSet<String>) {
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
        let names = names.into_iter().take(EXAMPLES).map(str::to_owned).collect();
        self.reasons.push(Reason { kind: Kind::Commits, count: commits.len() as u64, names, detail: None });
    }

    fn doubt(&mut self, kind: Kind, names: Vec<String>, detail: Option<String>) {
        self.reasons.push(Reason { kind, count: 1, names, detail });
    }
}

impl Report {
    fn new(folder: &Path) -> Self {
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
            private: Vec::new(),
            exposed: Vec::new(),
            only_here: Vec::new(),
            only_here_count: 0,
            tags: Vec::new(),
            scratch: Vec::new(),
            caches: Vec::new(),
            bytes: 0,
            partial: false,
            changed_at: None,
            synced_by: synced_by(folder),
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

    fn add(&mut self, kind: Kind, count: u64, names: Vec<String>, detail: Option<String>) {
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

    fn heard(&mut self, answer: Answer) {
        for Reason { kind, count, names, detail } in answer.reasons.iter().cloned() {
            self.add(kind, count, names, detail);
        }
        self.server.clone_from(&answer.server);
        self.tags.clone_from(&answer.tags);
        self.asked_at = answer.at;
        self.answers.push(answer);
    }

    /// Note a question that Git did not answer.
    fn doubt(&mut self, output: &Output) {
        if output.cut || output.late {
            self.add(Kind::TooLarge, 1, Vec::new(), None);
        } else if !output.success() {
            self.add(Kind::Unanswered, 1, Vec::new(), Some(complaint(output)));
        }
    }

    fn unknown(mut self, kind: Kind, detail: Option<String>) -> Self {
        self.add(kind, 1, Vec::new(), detail);
        self.judge();
        self
    }

    fn judge(&mut self) {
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
    fn finish(&mut self) {
        let largest = |a: &Item, b: &Item| b.bytes.cmp(&a.bytes).then_with(|| a.path.cmp(&b.path));
        self.private.sort_by(|a, b| a.path.cmp(&b.path));
        self.caches.sort_by(largest);
        self.scratch.sort_by(|a, b| a.path.cmp(&b.path));
        self.only_here.sort_by(largest);
        self.only_here_count = self.only_here.len() as u64;
        let mut names: Vec<_> = self
            .private
            .iter()
            .chain(&self.only_here)
            .map(|item| item.path.as_str())
            .chain(self.tags.iter().map(String::as_str))
            .collect();
        names.sort_unstable();
        self.seen = digest(names);
        self.only_here.truncate(LISTED);
        self.private.truncate(LISTED);
        self.tags.truncate(LISTED);
        self.scratch.truncate(LISTED);
    }

    fn measure(&mut self, found: &Found) {
        self.bytes = found.bytes;
        self.partial = found.cut || found.unreadable > 0;
        self.changed_at = found.changed_at;
        self.disks = found.disks.iter().map(|path| text(path)).collect();
    }
}

/// What Xcode built for this project, which it keeps in a folder of its own.
fn built_by_xcode(top: &Path) -> Vec<Item> {
    let size =
        |folder: &PathBuf| walk::look(folder, &HashSet::new(), Instant::now() + WALK).map_or(0, |found| found.bytes);
    caches::xcode(top)
        .into_iter()
        .map(|folder| Item { path: text(&folder), folder: true, bytes: size(&folder), why: None, ignored: true })
        .collect()
}

fn has_tag(answers: &Answers, tag: &str) -> bool {
    answers.given.iter().any(|answer| answer.refs.contains_key(&format!("refs/tags/{tag}")))
}

/// The histories of submodules, checked out or not.
fn find_histories(folder: &Path, depth: usize, found: &mut Vec<PathBuf>) {
    if folder.join("HEAD").is_file() && folder.join("objects").is_dir() {
        found.push(folder.to_owned());
        return find_histories(&folder.join("modules"), depth + 1, found);
    }
    if depth > 6 {
        return;
    }
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            find_histories(&entry.path(), depth + 1, found);
        }
    }
}

fn holds_nothing(folder: &Path) -> bool {
    fs::read_dir(folder).is_ok_and(|mut entries| {
        entries.all(|entry| entry.is_ok_and(|entry| entry.file_name().to_str().is_some_and(names::debris)))
    })
}

/// Which service copies a folder to other devices. Decided from the path alone.
fn synced_by(folder: &Path) -> Option<&'static str> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let path = folder.strip_prefix(&home).ok()?.to_string_lossy().to_lowercase();
    let mut names = path.split('/');
    let (first, second, third) =
        (names.next().unwrap_or_default(), names.next().unwrap_or_default(), names.next().unwrap_or_default());
    let service = match (first, second) {
        ("library", "mobile documents") => return Some("iCloud Drive"),
        ("library", "cloudstorage") => third,
        // With this switched on in iCloud, these two are only links' targets there.
        ("desktop" | "documents", _) if home.join("Library/Mobile Documents/com~apple~CloudDocs/Desktop").exists() => {
            return Some("iCloud Drive");
        }
        _ => first,
    };
    [
        ("dropbox", "Dropbox"),
        ("onedrive", "OneDrive"),
        ("googledrive", "Google Drive"),
        ("google drive", "Google Drive"),
        ("box", "Box"),
        ("nextcloud", "Nextcloud"),
        ("proton drive", "Proton Drive"),
    ]
    .into_iter()
    .find(|(start, _)| {
        service == *start || service.strip_prefix(start).is_some_and(|rest| rest.starts_with(['-', ' ', '(']))
    })
    .map(|(_, name)| name)
}

fn digest(of: impl Hash) -> String {
    let mut digest = DefaultHasher::new();
    of.hash(&mut digest);
    format!("{:016x}", digest.finish())
}

fn records(output: &Output) -> impl Iterator<Item = String> {
    output
        .stdout
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
        .map(|record| String::from_utf8_lossy(record).into_owned())
}

pub fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// In epoch milliseconds.
pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| i64::try_from(time.as_millis()).unwrap_or(i64::MAX))
}

impl From<std::io::Error> for Failure {
    fn from(error: std::io::Error) -> Self {
        Self::new("internal", error.to_string())
    }
}
