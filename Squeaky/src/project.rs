//! Tells what would be lost if a project folder were gone from this computer.
//!
//! Three answers are possible: everything is on a server, something is only
//! here, or it cannot be told. A question that nobody answered is never taken
//! for a yes.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::io::ErrorKind;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::caches;
use crate::command::Output;
use crate::git::{Git, QUICK, Remote, Settings, Spot, THOROUGH, complaint};
use crate::guard::{self, Around, Stays};
use crate::names::{self, Own};
use crate::report::{Answer, Commit, EXAMPLES, Item, Kind, Push, Reason, Report, State, There};
use crate::server::{AT_MOST, Answers, History, NOTES, Store, Tip, counts};
use crate::walk::{self, Found, Id, Part};
use crate::{Failure, Result, now, text};

/// How long looking through one folder may take.
const WALK: Duration = Duration::from_secs(120);
/// How many repositories inside a project are looked at.
const INSIDE: usize = 60;
/// Servers that take no commit whose large files they do not have.
const STRICT_ABOUT_LARGE_FILES: &[&str] = &["github.com", "gitlab.com"];
/// Other tools that keep a history, by the folder they keep it in.
const OTHER_HISTORIES: &[&str] = &[".jj", ".hg", ".svn", ".sl", ".pijul", ".bzr", "_darcs", ".fslckout", "CVS"];
/// DeepSeek Harness writes this once a thread works in a checkout of its own, and leaves it.
const LEFT_BY_DSH: &str = ".agents/worktrees/.gitignore";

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
    /// Servers that did not answer a moment ago.
    pub quiet: &'a [String],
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
    fn search(&self, folder: &Path, apart: &HashSet<Id>) -> std::io::Result<Found> {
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

/// What Git ignores, by what it is on the disk.
#[derive(Default)]
struct Ignored<'a> {
    list: Vec<(&'a str, Option<Id>)>,
    folders: HashSet<Id>,
    /// How many ignored things are right in a folder.
    within: HashMap<Id, usize>,
}

impl<'a> Ignored<'a> {
    fn new(top: &Path, paths: &'a [String]) -> Self {
        let id = |path: &str| fs::symlink_metadata(top.join(path)).ok().map(|about| walk::id(&about));
        let mut ignored = Self::default();
        let mut known: HashMap<&str, Option<Id>> = HashMap::new();
        for path in paths {
            let name = path.trim_end_matches('/');
            if name.len() < path.len() {
                ignored.folders.extend(id(name));
            }
            let outer = name.rsplit_once('/').map_or("", |(outer, _)| outer);
            let outer = *known.entry(outer).or_insert_with(|| id(outer));
            if let Some(outer) = outer {
                *ignored.within.entry(outer).or_default() += 1;
            }
            ignored.list.push((path, outer));
        }
        ignored
    }

    /// Whether Git ignores a whole folder: the folder itself, or all that is right in it.
    fn has(&self, part: &Part) -> bool {
        self.folders.contains(&part.id) || part.entries > 0 && self.within.get(&part.id) == Some(&part.entries)
    }
}

impl Check<'_> {
    fn folder(&self, folder: &Path, depth: usize) -> Result<Report> {
        let mut report = Report::new(folder, synced_by(folder));
        let about = match fs::symlink_metadata(folder) {
            Ok(about) if about.is_dir() => fs::read_dir(folder).map(|_| ()),
            Ok(_) => Err(ErrorKind::NotFound.into()),
            Err(error) => Err(error),
        };
        if let Err(error) = about {
            if error.kind() == ErrorKind::NotFound {
                report.state = State::Missing;
                return Ok(report);
            }
            let refused = error.kind() == ErrorKind::PermissionDenied;
            return Ok(report.unknown(if refused { Kind::Closed } else { Kind::Unreadable }, Some(error.to_string())));
        }
        // Git reads files whenever it is not sure about them, and that would bring them all here.
        if cfg!(target_os = "macos") && report.synced_by.is_some() {
            let found = self.options.search(folder, &HashSet::new())?;
            if found.away > 0 {
                report.measure(&found);
                report.overlooked(&found);
                report.judge();
                return Ok(report);
            }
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
        // It can be a whole home folder, and will never go anyway.
        if guard::stays(folder, self.options.around).is_some() {
            report.state = State::NoGit;
            return;
        }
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

        self.large_files(place, &remotes, report)?;

        let ignored = Ignored::new(top, &files.ignored);
        let (found, servers) = std::thread::scope(|scope| {
            let looking = scope.spawn(|| self.options.search(folder, &ignored.folders));
            let servers = self.servers(place, &tips, &refs, &remotes, report);
            (looking.join().unwrap_or_else(|_| Err(std::io::Error::other("the search stopped"))), servers)
        });
        servers?;
        match found {
            Ok(found) => {
                report.measure(&found);
                report.overlooked(&found);
                // A part of a project is never removed, so what else is in it does not matter.
                if place.bare && fs::symlink_metadata(top.join(".git")).is_ok() {
                    // Files next to the checkouts belong to none of them.
                    let loose = found.loose.iter().map(|path| text(path));
                    files.untracked.extend(loose.filter(|path| path != ".git"));
                }
                if !place.part {
                    self.sort_out(top, &ignored, &found, report);
                    self.inside(place, &found, report, depth)?;
                    if depth == 0 && !self.options.quick {
                        report.caches.extend(built_by_xcode(top));
                    }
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
        // Without this, Git reads every file of a copied project each time, because it cannot
        // write down that it did. Nothing is ever removed after a quick look alone.
        let compare: &[&str] =
            if self.options.quick { &["-c", "core.checkStat=minimal", "-c", "core.trustctime=false"] } else { &[] };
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
        let output = self.git.ask(&place.spot, compare.iter().chain(&question), THOROUGH)?;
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

    /// The branches, tags, notes, stashes and whatever else has a name here.
    fn refs(&self, place: &Place, report: &mut Report) -> Result<Vec<Ref>> {
        let format = "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(upstream:remotename)%00%(upstream:remoteref)";
        let output = place.ask(self.git, ["for-each-ref", format])?;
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
            } else if found.commit && ["refs/heads/", "refs/tags/", NOTES].iter().any(|at| found.name.starts_with(at)) {
                let name = found.name.strip_prefix("refs/heads/").unwrap_or(&found.name);
                tips.push(Tip { name: Some(name.to_owned()), id: found.id.clone() });
            }
        }
        self.snapshots(place, refs, report)?;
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

    /// What other tools keep under names of their own. They take most of it by
    /// themselves, over and over, so it is told and does not count as work.
    fn snapshots(&self, place: &Place, refs: &[Ref], report: &mut Report) -> Result<()> {
        // Those that Git itself makes, or that come from a server.
        const KNOWN: &[&str] = &[
            "heads",
            "tags",
            "notes",
            "stash",
            "remotes",
            "bisect",
            "rewritten",
            "prefetch",
            "pull",
            "merge-requests",
            "changes",
        ];
        let of = |found: &'_ Ref| Some(found.name.strip_prefix("refs/")?.split('/').next()?.to_owned());
        let others: Vec<_> = refs
            .iter()
            .filter(|found| found.commit)
            .filter_map(|found| Some((of(found)?, found)))
            .filter(|(tool, _)| !KNOWN.contains(&tool.as_str()))
            .collect();
        if others.is_empty() {
            return Ok(());
        }
        let list: String = others.iter().flat_map(|(_, found)| [found.id.as_str(), "\n"]).collect();
        let question = ["rev-list", "--count", "--stdin", AT_MOST, "--not", "--branches", "--tags", "--remotes"];
        let count = self.git.ask_about(&place.spot, question, Some(list.into_bytes()), QUICK)?;
        report.snapshots.count = count.text().parse().unwrap_or(1);
        if report.snapshots.count > 0 {
            let tools: BTreeSet<_> = others.into_iter().map(|(tool, _)| format!("refs/{tool}")).collect();
            report.snapshots.names.extend(tools);
        }
        Ok(())
    }

    /// Whether files that are kept outside of the history are on a server too.
    fn large_files(&self, place: &Place, remotes: &BTreeMap<String, Remote>, report: &mut Report) -> Result<()> {
        let has_some =
            |folder: &str| fs::read_dir(place.common.join(folder)).is_ok_and(|mut objects| objects.next().is_some());
        // Git annex keeps its own books about who has what.
        let mut in_doubt = has_some("annex/objects");
        let named = fs::read_to_string(place.top.join(".lfsconfig")).is_ok_and(|text| text.contains("url"));
        let strict = |host: &str| STRICT_ABOUT_LARGE_FILES.contains(&host);
        let unsure = named
            || place.settings.has_place_for_large_files()
            || remotes.values().filter_map(|remote| remote.host.as_deref()).any(|host| !strict(host));
        if !in_doubt && unsure {
            in_doubt = has_some("lfs/objects")
                || !place.bare && {
                    // They can also be kept elsewhere.
                    let output = place.ask(self.git, ["ls-files", "-z", "--", ":(attr:filter=lfs)"])?;
                    output.success() && !output.stdout.is_empty()
                };
        }
        if in_doubt {
            report.add(Kind::LargeFiles, 1, Vec::new(), None);
        }
        Ok(())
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

    /// What `git status` does not show: changes in files that somebody told Git
    /// not to look at, and files where another repository should be. And private
    /// files that are in Git.
    fn hidden(&self, place: &Place, report: &mut Report) -> Result<()> {
        let output = place.ask(self.git, ["ls-files", "-v", "-s", "-z"])?;
        report.doubt(&output);
        let (mut changed, mut loose, mut unwatched) = (Vec::new(), Vec::new(), Vec::new());
        for record in records(&output) {
            let Some((about, path)) = record.split_once('\t') else { continue };
            let mut about = about.split(' ');
            let (mark, mode, id) =
                (about.next().unwrap_or_default(), about.next().unwrap_or_default(), about.next().unwrap_or_default());
            if mode == "160000" {
                // Git leaves everything in there to the other repository, also when there is none.
                let folder = place.top.join(path);
                if fs::symlink_metadata(folder.join(".git")).is_err() && folder.is_dir() && !holds_nothing(&folder) {
                    loose.push(path.to_owned());
                }
                continue;
            }
            if names::exposed(path) {
                report.exposed.push(path.to_owned());
            }
            let watched = !mark.starts_with(|mark: char| mark == 'S' || mark.is_ascii_lowercase());
            if watched || fs::symlink_metadata(place.top.join(path)).is_err() {
                continue;
            }
            // The link itself is the content of a link, and `hash-object` would follow it.
            if mode == "120000" {
                changed.push(path.to_owned());
            } else {
                unwatched.push((path.to_owned(), id.to_owned()));
            }
        }
        changed.extend(self.differing(place, unwatched)?);
        report.exposed.truncate(EXAMPLES);
        if !changed.is_empty() {
            report.add(Kind::Hidden, changed.len() as u64, changed, None);
        }
        if !loose.is_empty() {
            report.add(Kind::Loose, loose.len() as u64, loose, None);
        }
        Ok(())
    }

    /// Which of these files have another content than the one with this number in Git.
    fn differing(&self, place: &Place, files: Vec<(String, String)>) -> Result<Vec<String>> {
        // Git takes a line that begins like this for something else.
        let odd = |(path, _): &(String, String)| path.starts_with('"') || path.contains('\n');
        let (mut alone, together): (Vec<_>, Vec<_>) = files.into_iter().partition(odd);
        let mut differing = Vec::new();
        if !together.is_empty() {
            let list = together.iter().map(|(path, _)| format!("{path}\n")).collect::<String>().into_bytes();
            let output = self.git.ask_about(&place.spot, ["hash-object", "--stdin-paths"], Some(list), THOROUGH)?;
            let text = output.text();
            let now: Vec<_> = text.lines().collect();
            if output.success() && now.len() == together.len() {
                let pairs = together.into_iter().zip(now);
                differing.extend(pairs.filter(|((_, id), now)| id != now).map(|((path, _), _)| path));
            } else {
                // It stops at the first one that it cannot read.
                alone.extend(together);
            }
        }
        for (path, id) in alone {
            let now = place.ask(self.git, ["hash-object", "--", &path])?;
            if !now.success() || now.text() != id {
                differing.push(path);
            }
        }
        Ok(differing)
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
        let known = match &self.options.ask {
            Ask::Always => None,
            Ask::Unless(known) => Some(known),
            Ask::Never => {
                report.add(Kind::Unanswered, 1, Vec::new(), None);
                return Ok(());
            }
        };
        let there = refs.iter().filter(|found| found.name.starts_with("refs/remotes/"));
        let mut answer = Answer::about(tips, there.map(|found| (&found.name, &found.id)), remotes);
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
        let mut there = There::at(at, host, branch);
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
        let answers = store.ask_servers(remotes, self.options.quiet)?;
        let compared = store.compare(tips, &answers, remotes)?;
        if let (Some(there), Some((remote, _))) = (&mut answer.server, ours) {
            if let Some(given) = answers.given.iter().find(|given| given.remote == *remote) {
                let id = given.refs.get(&format!("refs/heads/{}", there.branch)).cloned();
                there.is_at(id, head, |id, head| store.differ(head, id))?;
            } else {
                there.is_silent();
            }
        }
        let asked = !answers.given.is_empty();
        if compared.missing.is_empty() {
            answer.hosts = store.holders(tips, &answers)?;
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
        // It does not keep in mind which notes it has sent.
        let list: String = tips.iter().filter(|tip| !tip.is_note()).flat_map(|tip| [tip.id.as_str(), "\n"]).collect();
        if list.is_empty() {
            return Ok(HashSet::new());
        }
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
    fn sort_out(&self, top: &Path, ignored: &Ignored, found: &Found, report: &mut Report) {
        // Only what Git says it ignores. Whatever it does not mention can be in Git,
        // or is new and would go there with the next `git add`.
        let caches = found.parts.iter().filter(|part| {
            part.rebuildable && !part.repository && !part.path.as_os_str().is_empty() && ignored.has(part)
        });
        // A quick look does not go through what seemed to be a cache.
        let whole = |part: &&Part| !(self.options.quick && part.rebuildable);
        let known: HashMap<Id, _> =
            found.parts.iter().filter(whole).map(|part| (part.id, (part.bytes, part.print))).collect();
        let mut again = HashSet::new();
        for part in caches {
            again.insert(part.id);
            let item =
                Item { path: text(&part.path), folder: true, bytes: part.bytes, ignored: true, ..Item::default() };
            report.caches.push(item);
        }
        for (path, outer) in &ignored.list {
            let name = path.trim_end_matches('/');
            // What tools make again can also be listed piece by piece.
            if outer.is_some_and(|outer| again.contains(&outer)) || names::debris(name) || name == LEFT_BY_DSH {
                continue;
            }
            let folder = name.len() < path.len();
            let about = fs::symlink_metadata(top.join(name)).ok();
            let id = about.as_ref().map(walk::id);
            if folder && id.is_some_and(|id| again.contains(&id)) {
                continue;
            }
            let (bytes, print) = match id {
                Some(id) if folder => known.get(&id).copied().unwrap_or_else(|| measure(&top.join(name))),
                _ => about.map_or((0, 0), |about| (about.len(), walk::print(&about))),
            };
            let why = names::secret(name, (!folder).then_some(bytes), self.options.own);
            let item = Item { path: name.to_owned(), folder, bytes, print, why, ignored: true };
            if item.why.is_some() {
                report.private.push(item);
            } else if names::trace(name) {
                report.traces.add(item.path, bytes);
            } else {
                report.only_here.push(item);
            }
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
            let about = fs::symlink_metadata(top.join(path)).ok();
            let (bytes, print) = about.map_or((0, 0), |about| (about.len(), walk::print(&about)));
            let why = names::secret(path, Some(bytes), self.options.own);
            let item = Item { path: path.clone(), folder: false, bytes, print, why, ignored: false };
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
            let below = |name: String| format!("{}/{name}", text(path));
            report.tags.extend(inner.tags.into_iter().map(below));
            report.traces.extend(inner.traces, below);
            report.snapshots.extend(inner.snapshots, below);
            for (from, to) in [
                (inner.private, &mut report.private),
                (inner.only_here, &mut report.only_here),
                (inner.caches, &mut report.caches),
            ] {
                to.extend(from.into_iter().map(|item| Item { path: below(item.path), ..item }));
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

/// A branch, a tag, a collection of notes or the stash.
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

/// How large a folder is, and what stands for it as it is now.
fn measure(folder: &Path) -> (u64, u64) {
    let found = walk::look(folder, &HashSet::new(), Instant::now() + WALK);
    found.map_or((0, 0), |found| (found.bytes, found.print))
}

/// What Xcode built for this project, which it keeps in a folder of its own.
fn built_by_xcode(top: &Path) -> Vec<Item> {
    caches::xcode(top)
        .into_iter()
        .map(|folder| Item {
            path: text(&folder),
            folder: true,
            bytes: measure(&folder).0,
            ignored: true,
            ..Item::default()
        })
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

fn records(output: &Output) -> impl Iterator<Item = String> {
    output
        .stdout
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
        .map(|record| String::from_utf8_lossy(record).into_owned())
}
