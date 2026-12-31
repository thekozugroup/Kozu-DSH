#![allow(clippy::unwrap_used)]
//! What counts as backed up. Each project here hides something in another way.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use common::{Lab, install, paths, reasons, write};
use serde_json::{Value, json};

#[track_caller]
fn backed_up(report: &Value) {
    assert_eq!((&report["state"], reasons(report)), (&json!("backedUp"), Vec::new()), "{report:#}");
}

#[track_caller]
fn only_here(report: &Value, why: &[(&str, u64)]) {
    let why: Vec<_> = why.iter().map(|(kind, count)| ((*kind).to_owned(), *count)).collect();
    assert_eq!((&report["state"], reasons(report)), (&json!("notBackedUp"), why), "{report:#}");
}

#[track_caller]
fn unknown(report: &Value, why: &[&str]) {
    let kinds: Vec<_> = reasons(report).into_iter().map(|(kind, _)| kind).collect();
    assert_eq!(
        (&report["state"], kinds),
        (&json!("unknown"), why.iter().map(|kind| (*kind).to_owned()).collect()),
        "{report:#}"
    );
}

#[test]
fn a_project_on_its_server_is_backed_up() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let report = lab.check(&project);
    backed_up(&report);
    let id = lab.git(&project, &["rev-parse", "HEAD"]);
    assert_eq!(report["branch"], "main");
    assert_eq!((&report["commit"]["id"], &report["commit"]["subject"]), (&json!(id), &json!("First")));
    assert_eq!((&report["push"]["id"], report["push"]["at"].as_i64().unwrap() > 1_600_000_000_000), (&json!(id), true));
    let server = json!({ "host": "git.example", "project": "alex/solar", "address": Lab::address("solar"), "branch": "main", "id": id, "match": "same", "ahead": 0, "behind": 0 });
    assert_eq!((&report["server"], &report["hosts"]), (&server, &json!(["git.example"])));
    assert_eq!(
        (&report["asked"], &report["stays"], &report["partOf"], &report["checkoutOf"]),
        (&json!(true), &Value::Null, &Value::Null, &Value::Null)
    );
}

#[test]
fn looking_changes_nothing() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, "README.md", "Changed\n");
    // Whoever watches files for Git here must not be started.
    write(&lab.root, "watcher", "#!/bin/sh\ntouch \"$HOME/started\"\n");
    fs::set_permissions(lab.root.join("watcher"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    lab.git(&project, &["config", "core.fsmonitor", lab.root.join("watcher").to_str().unwrap()]);
    let elsewhere = lab.elsewhere("solar");
    lab.save(&elsewhere, "new.txt");
    lab.git(&elsewhere, &["push", "--quiet"]);
    let before = contents(&project);
    only_here(&lab.check(&project), &[("changed", 1)]);
    assert_eq!(contents(&project), before);
    assert!(!lab.home.join("started").exists());
    assert_eq!(fs::read_dir(lab.root.join("work/servers")).map_or(0, Iterator::count), 0);
}

fn contents(folder: &Path) -> Vec<(String, Vec<u8>)> {
    let mut all = Vec::new();
    for entry in fs::read_dir(folder).unwrap().map(Result::unwrap) {
        if entry.path().is_dir() {
            all.extend(contents(&entry.path()));
        } else {
            all.push((entry.path().display().to_string(), fs::read(entry.path()).unwrap()));
        }
    }
    all.sort();
    all
}

#[test]
fn files_that_are_only_here_are_noticed() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, "README.md", "Changed\n");
    for number in 0..30 {
        write(&project, &format!("new/{number}.txt"), "x");
    }
    let report = lab.check(&project);
    only_here(&report, &[("changed", 1), ("untracked", 30)]);
    assert_eq!(report["reasons"][0]["names"], json!(["README.md"]));
    assert_eq!(report["reasons"][1]["names"].as_array().unwrap().len(), 12);
}

#[test]
fn settings_of_a_project_cannot_hide_files() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.git(&project, &["config", "status.showUntrackedFiles", "no"]);
    write(&project, "novel.txt", "Once upon a time");
    only_here(&lab.check(&project), &[("untracked", 1)]);
}

#[test]
fn a_change_with_the_old_date_is_noticed_whatever_the_project_says() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.git(&project, &["config", "core.trustctime", "false"]);
    lab.git(&project, &["config", "core.checkStat", "minimal"]);
    let readme = project.join("README.md");
    let before = fs::metadata(&readme).unwrap().modified().unwrap();
    // Git only trusts dates that are older than its own list.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    lab.git(&project, &["update-index", "--refresh"]);
    fs::write(&readme, "A novel..\n").unwrap();
    fs::File::options().write(true).open(&readme).unwrap().set_modified(before).unwrap();
    only_here(&lab.check(&project), &[("changed", 1)]);
    // A glance only compares size and date. Else it would read all of a copied project each time.
    backed_up(&lab.call("check", json!({ "path": project, "quick": true })).unwrap());
}

#[test]
fn changes_that_git_was_told_to_overlook_are_noticed() {
    for flag in ["--assume-unchanged", "--skip-worktree"] {
        let lab = Lab::new();
        let project = lab.project("solar");
        lab.git(&project, &["update-index", flag, "README.md"]);
        backed_up(&lab.check(&project));
        write(&project, "README.md", "Changed\n");
        only_here(&lab.check(&project), &[("hidden", 1)]);
    }
}

#[test]
fn many_files_that_git_overlooks_are_compared_at_once() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let names = ["a.txt", "b.txt", "c.txt", "\"quoted\".txt", "line\nbreak.txt"];
    names.iter().for_each(|name| write(&project, name, name));
    lab.commit(&project, "Files");
    lab.git(&project, &["push", "--quiet"]);
    lab.git(&project, &[&["update-index", "--assume-unchanged"], &names[..]].concat());
    backed_up(&lab.check(&project));
    for name in ["b.txt", "\"quoted\".txt", "line\nbreak.txt"] {
        write(&project, name, "other");
    }
    let hidden = |report: &Value| report["reasons"][0]["names"].clone();
    assert_eq!(hidden(&lab.check(&project)), json!(["b.txt", "\"quoted\".txt", "line\nbreak.txt"]));
    // A folder cannot be compared, and then Git says nothing about the others either.
    fs::remove_file(project.join("a.txt")).unwrap();
    fs::create_dir(project.join("a.txt")).unwrap();
    let mut changed: Vec<_> = hidden(&lab.check(&project)).as_array().unwrap().clone();
    changed.sort_by_key(ToString::to_string);
    assert_eq!(json!(changed), json!(["\"quoted\".txt", "a.txt", "b.txt", "line\nbreak.txt"]));
}

#[test]
fn commits_without_a_branch_are_noticed() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.git(&project, &["checkout", "--quiet", "--detach"]);
    backed_up(&lab.check(&project));
    lab.save(&project, "detached.txt");
    let report = lab.check(&project);
    only_here(&report, &[("commits", 1)]);
    assert_eq!(report["branch"], Value::Null);
}

#[test]
fn commits_that_only_a_tag_has_are_noticed() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.git(&project, &["checkout", "--quiet", "--detach"]);
    lab.save(&project, "tagged.txt");
    lab.git(&project, &["tag", "--annotate", "v1", "--message", "v1"]);
    lab.git(&project, &["checkout", "--quiet", "main"]);
    let report = lab.check(&project);
    only_here(&report, &[("commits", 1)]);
    assert_eq!(report["reasons"][0]["names"], json!(["v1"]));
}

#[test]
fn a_tag_of_a_saved_commit_is_only_a_name() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.git(&project, &["tag", "v1"]);
    let report = lab.check(&project);
    backed_up(&report);
    assert_eq!(report["tags"], json!(["v1"]));
    lab.git(&project, &["push", "--quiet", "--tags"]);
    assert_eq!(lab.check(&project)["tags"], json!([]));
}

#[test]
fn a_tag_on_the_server_saves_the_commits_of_a_deleted_branch() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.git(&project, &["checkout", "--quiet", "-b", "release"]);
    lab.save(&project, "release.txt");
    lab.git(&project, &["tag", "--annotate", "v1", "--message", "v1"]);
    lab.git(&project, &["push", "--quiet", "origin", "release", "v1"]);
    lab.git(&project, &["checkout", "--quiet", "main"]);
    lab.git(&project, &["branch", "--quiet", "-D", "release"]);
    lab.git(&project, &["push", "--quiet", "origin", ":release"]);
    lab.git(&project, &["fetch", "--quiet", "--prune"]);
    backed_up(&lab.check(&project));
}

#[test]
fn stashed_changes_are_noticed() {
    let lab = Lab::new();
    let project = lab.project("solar");
    for text in ["one", "two"] {
        write(&project, "README.md", text);
        lab.git(&project, &["stash", "--quiet"]);
    }
    only_here(&lab.check(&project), &[("stash", 2)]);
}

#[test]
fn a_rebase_that_stopped_halfway_is_noticed() {
    let lab = Lab::new();
    let project = lab.project("solar");
    fs::create_dir(project.join(".git/rebase-merge")).unwrap();
    let report = lab.check(&project);
    only_here(&report, &[("unfinished", 1)]);
    assert_eq!(report["reasons"][0]["names"], json!(["rebase"]));
}

#[test]
fn an_unfinished_merge_is_noticed() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.git(&project, &["checkout", "--quiet", "-b", "side"]);
    lab.save(&project, "README.md");
    lab.git(&project, &["checkout", "--quiet", "main"]);
    write(&project, "README.md", "main");
    lab.commit(&project, "main");
    assert!(!lab.try_git(&project, &["merge", "side"]).status.success());
    only_here(&lab.check(&project), &[("unfinished", 1), ("commits", 2), ("changed", 1)]);
}

#[test]
fn unpushed_commits_are_counted_once_with_their_branches() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.save(&project, "one.txt");
    lab.git(&project, &["branch", "copy"]);
    lab.save(&project, "two.txt");
    let report = lab.check(&project);
    only_here(&report, &[("commits", 2)]);
    assert_eq!(report["reasons"][0]["names"], json!(["copy", "main"]));
    assert_eq!((&report["server"]["match"], &report["server"]["ahead"]), (&json!("ahead"), &json!(1 + 1)));
}

#[test]
fn a_server_that_went_on_still_has_everything() {
    for filter in ["true", "false"] {
        let lab = Lab::new();
        let project = lab.project("solar");
        lab.git(&lab.on_server("solar"), &["config", "uploadpack.allowFilter", filter]);
        let other = lab.elsewhere("solar");
        lab.save(&other, "from-there.txt");
        lab.git(&other, &["push", "--quiet"]);
        let report = lab.check(&project);
        backed_up(&report);
        assert_eq!(
            (&report["server"]["match"], &report["server"]["behind"]),
            (&json!("behind"), &json!(1)),
            "{report:#}"
        );
    }
}

#[test]
fn a_server_whose_history_cannot_be_had_leaves_a_doubt() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let other = lab.elsewhere("solar");
    lab.save(&other, "theirs.txt");
    lab.git(&other, &["push", "--quiet"]);
    lab.save(&project, "ours.txt");
    lab.git(&project, &["push", "--quiet", "origin", "HEAD:refs/heads/side"]);
    lab.git(&project, &["push", "--quiet", "origin", ":refs/heads/side"]);
    // It tells its branches, and then no more.
    let once = "#!/bin/sh\nif [ -e \"$SERVER/told\" ]; then echo odd >&2; exit 1; fi\n: > \"$SERVER/told\"\n";
    let ssh = fs::read_to_string(lab.root.join("bin/ssh")).unwrap().replace("#!/bin/sh\n", once);
    fs::write(lab.root.join("bin/ssh"), ssh).unwrap();
    let report = lab.check(&project);
    assert_eq!(reasons(&report).last().unwrap().0, "unanswered", "{report:#}");
}

#[test]
fn several_servers_are_named_when_each_has_everything() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.serve("mirror");
    let mirror = Lab::address("mirror").replace("git.example", "mirror.example");
    lab.git(&project, &["remote", "add", "mirror", &mirror]);
    assert_eq!(lab.check(&project)["hosts"], json!(["git.example"]));
    lab.git(&project, &["push", "--quiet", "mirror", "main"]);
    assert_eq!(lab.check(&project)["hosts"], json!(["git.example", "mirror.example"]));
    // Now each of them has something that the other does not have.
    lab.git(&project, &["checkout", "--quiet", "-b", "side"]);
    lab.save(&project, "side.txt");
    lab.git(&project, &["push", "--quiet", "mirror", "side"]);
    lab.git(&project, &["checkout", "--quiet", "main"]);
    lab.save(&project, "main.txt");
    lab.git(&project, &["push", "--quiet", "origin", "main"]);
    let report = lab.check(&project);
    backed_up(&report);
    assert_eq!(report["hosts"], json!(["git.example", "mirror.example"]));
}

#[test]
fn a_branch_that_was_deleted_on_the_server_is_only_here() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.git(&project, &["checkout", "--quiet", "-b", "feature"]);
    lab.save(&project, "feature.txt");
    lab.git(&project, &["push", "--quiet", "--set-upstream", "origin", "feature"]);
    backed_up(&lab.check(&project));
    lab.git(&lab.on_server("solar"), &["update-ref", "-d", "refs/heads/feature"]);
    let report = lab.check(&project);
    only_here(&report, &[("commits", 1)]);
    assert_eq!(report["server"]["match"], "missing");
    // The server keeps the commits of a pull request.
    let id = lab.git(&project, &["rev-parse", "HEAD"]);
    lab.git(&lab.on_server("solar"), &["update-ref", "refs/pull/7/head", &id]);
    backed_up(&lab.check(&project));
}

#[test]
fn commits_that_somebody_replaced_on_the_server_are_only_here() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.save(&project, "mine.txt");
    lab.git(&project, &["push", "--quiet"]);
    let other = lab.elsewhere("solar");
    lab.git(&other, &["reset", "--quiet", "--hard", "HEAD~1"]);
    lab.save(&other, "theirs.txt");
    lab.git(&other, &["push", "--quiet", "--force"]);
    let report = lab.check(&project);
    only_here(&report, &[("commits", 1)]);
    assert_eq!(
        (&report["server"]["match"], &report["server"]["ahead"], &report["server"]["behind"]),
        (&json!("diverged"), &json!(1), &json!(1))
    );
}

#[test]
fn an_old_version_of_a_commit_does_not_count() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.save(&project, "draft.txt");
    lab.git(&project, &["commit", "--quiet", "--amend", "--message", "Better"]);
    lab.git(&project, &["push", "--quiet"]);
    backed_up(&lab.check(&project));
}

#[test]
fn what_other_tools_keep_is_told() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.save(&project, "draft.txt");
    lab.git(&project, &["update-ref", "refs/wip/wtree/refs/heads/main", "HEAD"]);
    lab.git(&project, &["reset", "--quiet", "--hard", "HEAD~1"]);
    // It came from the server, so nobody would miss it.
    lab.git(&project, &["update-ref", "refs/pull/7/head", "refs/wip/wtree/refs/heads/main"]);
    let report = lab.check(&project);
    backed_up(&report);
    assert_eq!(report["snapshots"], json!({ "count": 1, "bytes": 0, "names": ["refs/wip"] }));
    lab.git(&project, &["update-ref", "refs/wip/wtree/refs/heads/main", "HEAD"]);
    assert_eq!(lab.check(&project)["snapshots"]["count"], 0);
}

#[test]
fn what_other_tools_keep_does_not_count() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let id = lab.git(&project, &["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "keep"]);
    lab.git(&project, &["update-ref", &format!("refs/jj/keep/{id}"), &id]);
    lab.git(&project, &["update-ref", "refs/prefetch/remotes/origin/main", &id]);
    backed_up(&lab.check(&project));
}

#[test]
fn notes_have_to_be_on_the_server_too() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.git(&project, &["notes", "add", "--message", "Measured on the roof", "HEAD"]);
    let report = lab.check(&project);
    only_here(&report, &[("commits", 1)]);
    assert_eq!(report["reasons"][0]["names"], json!(["notes/commits"]));
    lab.git(&project, &["push", "--quiet", "origin", "refs/notes/*"]);
    let sent = lab.check(&project);
    backed_up(&sent);

    // Git itself forgets that it has sent them, so the server has to be asked again.
    lab.save(&project, "panel.txt");
    lab.git(&project, &["push", "--quiet"]);
    let later = lab.call("check", json!({ "path": project, "answers": sent["answers"] })).unwrap();
    backed_up(&later);
    assert_eq!(later["asked"], true);

    // Somebody else wrote more of them.
    let elsewhere = lab.elsewhere("solar");
    lab.git(&elsewhere, &["fetch", "--quiet", "origin", "refs/notes/*:refs/notes/*"]);
    lab.git(&elsewhere, &["notes", "append", "--message", "And in the garden", "HEAD"]);
    lab.git(&elsewhere, &["push", "--quiet", "origin", "refs/notes/*"]);
    backed_up(&lab.check(&project));
}

#[test]
fn without_an_answer_from_the_server_nothing_is_claimed() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.offline(true);
    let report = lab.check(&project);
    unknown(&report, &["offline"]);
    assert_eq!(
        (&report["reasons"][0]["names"], &report["server"]["match"]),
        (&json!(["git.example"]), &json!("unknown"))
    );
    assert_eq!(report["asked"], false);
    // What was never sent is only here, whatever the server says.
    lab.save(&project, "new.txt");
    only_here(&lab.check(&project), &[("commits", 1), ("offline", 1)]);
    lab.git(&project, &["reset", "--quiet", "--hard", "HEAD~1"]);
    lab.offline(false);
    fs::remove_dir_all(lab.on_server("solar")).unwrap();
    unknown(&lab.check(&project), &["refused"]);
}

#[test]
fn a_server_is_asked_only_about_what_was_sent_since() {
    let lab = Lab::new();
    lab.project("library");
    let project = lab.project("solar");
    lab.git(&project, &["submodule", "--quiet", "add", &Lab::address("library"), "lib"]);
    lab.commit(&project, "Library");
    lab.git(&project, &["push", "--quiet"]);
    // Tells how often a server was asked, and what came of it.
    let look = |answers: &Value| {
        let before = lab.log().lines().count();
        let report = lab.call("check", json!({ "path": project, "answers": answers })).unwrap();
        (lab.log().lines().count() - before, report)
    };
    let (asked, first) = look(&json!([]));
    backed_up(&first);
    assert_eq!((asked, &first["asked"], first["answers"].as_array().unwrap().len()), (2, &json!(true), 2));
    let (asked, again) = look(&first["answers"]);
    backed_up(&again);
    assert_eq!((asked, &again["asked"], &again["askedAt"]), (0, &json!(false), &first["askedAt"]));
    assert_eq!((&again["answers"], &again["server"]), (&first["answers"], &first["server"]));

    lab.save(&project, "new.txt");
    let (asked, ahead) = look(&again["answers"]);
    only_here(&ahead, &[("commits", 1)]);
    assert_eq!((asked, &ahead["askedAt"], &ahead["reasons"][0]["names"]), (0, &Value::Null, &json!(["main"])));
    let server = &ahead["server"];
    assert_eq!(
        (&server["match"], &server["ahead"], &server["host"]),
        (&json!("ahead"), &json!(1), &json!("git.example"))
    );
    // Unless somebody wants to know it exactly.
    assert_eq!(lab.check(&project)["asked"], true);

    lab.git(&project, &["push", "--quiet"]);
    let (asked, sent) = look(&ahead["answers"]);
    backed_up(&sent);
    assert_eq!((asked, &sent["server"]["match"]), (1, &json!("same")));
}

#[test]
fn a_server_that_did_not_answer_is_left_alone_until_something_changes() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.offline(true);
    let first = lab.check(&project);
    unknown(&first, &["offline"]);
    let before = lab.log();
    let again = lab.call("check", json!({ "path": project, "answers": first["answers"] })).unwrap();
    unknown(&again, &["offline"]);
    assert_eq!((lab.log(), &again["server"]["match"]), (before, &json!("unknown")));
}

#[test]
fn a_server_that_did_not_answer_is_not_asked_for_the_next_project() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let asked = lab.log();
    let look = |quiet: &str| lab.call("check", json!({ "path": project, "quiet": [quiet] })).unwrap();
    let report = look("git.example");
    unknown(&report, &["offline"]);
    assert_eq!((lab.log(), &report["reasons"][0]["names"]), (asked, &json!(["git.example"])));
    backed_up(&look("git.elsewhere"));
}

#[test]
fn how_large_things_are_is_no_question_for_a_server() {
    let lab = Lab::new();
    let project = lab.project("solar");
    install(&project, "node_modules/x", 9000);
    let asked = lab.log();
    let report = lab.call("check", json!({ "path": project, "local": true })).unwrap();
    assert!(report["caches"][0]["bytes"].as_u64().unwrap() >= 9000);
    unknown(&report, &["unanswered"]);
    assert_eq!(lab.log(), asked);
}

#[test]
fn a_quick_look_says_the_same() {
    let lab = Lab::new();
    let project = lab.project("solar");
    install(&project, "node_modules/deep", 50_000);
    write(&project, ".env", "KEY=1");
    write(&project, "data/large.bin", &"x".repeat(50_000));
    let whole = lab.check(&project);
    let quick = lab.call("check", json!({ "path": project, "quick": true })).unwrap();
    backed_up(&quick);
    assert_eq!((&whole["quick"], &quick["quick"]), (&json!(false), &json!(true)));
    for list in ["private", "onlyHere", "seen", "commit", "server", "push", "changedAt"] {
        assert_eq!(whole[list], quick[list], "{list}");
    }
    assert_eq!(paths(&quick["caches"]), ["node_modules"]);
    assert!(quick["bytes"].as_u64().unwrap() + 40_000 < whole["bytes"].as_u64().unwrap());
    lab.save(&project, "new.txt");
    only_here(&lab.call("check", json!({ "path": project, "quick": true })).unwrap(), &[("commits", 1)]);
}

#[test]
fn a_project_without_a_server_is_only_here() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.git(&project, &["remote", "remove", "origin"]);
    only_here(&lab.check(&project), &[("noServer", 1)]);
    // A copy on the same computer is no backup.
    lab.git(&project, &["remote", "add", "origin", lab.on_server("solar").to_str().unwrap()]);
    lab.git(&project, &["fetch", "--quiet"]);
    only_here(&lab.check(&project), &[("localServer", 1)]);
    lab.git(&project, &["remote", "set-url", "origin", "http://localhost:3000/alex/solar.git"]);
    only_here(&lab.check(&project), &[("localServer", 1)]);
}

#[test]
fn a_project_without_a_commit() {
    let lab = Lab::new();
    let project = lab.home.join("dev/draft");
    fs::create_dir_all(&project).unwrap();
    lab.git(&project, &["init", "--quiet"]);
    assert_eq!(lab.check(&project)["state"], "empty");
    write(&project, "draft.txt", "x");
    only_here(&lab.check(&project), &[("noCommits", 1), ("untracked", 1)]);
}

#[test]
fn a_folder_without_git_is_only_here() {
    let lab = Lab::new();
    let folder = lab.home.join("dev/scans");
    fs::create_dir_all(&folder).unwrap();
    write(&folder, ".DS_Store", "x");
    assert_eq!(lab.check(&folder)["state"], "empty");
    write(&folder, "scan.jpg", &"x".repeat(50_000));
    let report = lab.check(&folder);
    assert_eq!((&report["state"], report["bytes"].as_u64().unwrap() > 50_000), (&json!("noGit"), true));
    assert_eq!(lab.check(&lab.home.join("dev/gone"))["state"], "missing");
}

#[test]
fn a_home_folder_is_not_searched() {
    let lab = Lab::new();
    write(&lab.home, "novel.txt", "Once upon a time");
    let report = lab.check(&lab.home);
    assert_eq!((&report["state"], &report["stays"], &report["bytes"]), (&json!("noGit"), &json!("home"), &json!(0)));
}

#[test]
fn a_history_in_the_home_folder_says_nothing_about_a_project_in_it() {
    let lab = Lab::new();
    lab.git(&lab.home, &["init", "--quiet"]);
    let folder = lab.home.join("dev/scans");
    write(&folder, "scan.jpg", "x");
    assert_eq!(lab.check(&folder)["state"], "noGit");
}

#[test]
fn an_index_that_git_cannot_read_is_no_sign_of_a_clean_project() {
    let lab = Lab::new();
    let project = lab.project("solar");
    fs::write(project.join(".git/index"), "garbage").unwrap();
    unknown(&lab.check(&project), &["unanswered"]);
}

#[test]
fn what_nobody_may_look_into_is_not_taken_for_empty() {
    use std::os::unix::fs::PermissionsExt;
    let lab = Lab::new();
    let project = lab.project("solar");
    let close = |folder: &Path, mode| fs::set_permissions(folder, fs::Permissions::from_mode(mode)).unwrap();
    write(&project, "data/deep/x", "x");
    close(&project.join("data/deep"), 0);
    if fs::read_dir(project.join("data/deep")).is_ok() {
        // Nothing is closed to the administrator.
        return;
    }
    let report = lab.check(&project);
    close(&project.join("data/deep"), 0o755);
    unknown(&report, &["unreadable"]);
    close(&project, 0);
    let report = lab.check(&project);
    close(&project, 0o755);
    unknown(&report, &["closed"]);
}

#[test]
fn a_damaged_history_is_not_taken_for_none() {
    let lab = Lab::new();
    let project = lab.project("solar");
    fs::write(project.join(".git/HEAD"), "").unwrap();
    unknown(&lab.check(&project), &["unanswered"]);
    let project = lab.project("wind");
    fs::write(project.join(".git/refs/heads/broken"), "1234567890123456789012345678901234567890\n").unwrap();
    unknown(&lab.check(&project), &["unanswered"]);
    // Git goes on to look further out, and finds a history that has nothing to do with this one.
    lab.git(&lab.home.join("dev"), &["init", "--quiet"]);
    unknown(&lab.check(&lab.home.join("dev/solar")), &["unanswered"]);
}

/// Each of these programs would leave a line in the log.
#[test]
fn nothing_that_a_project_names_is_started() {
    let lab = Lab::new();
    let library = lab.project("library");
    let project = lab.project("solar");
    lab.git(&project, &["submodule", "--quiet", "add", &Lab::address("library"), "lib"]);
    write(&project, ".gitattributes", "*.bin filter=a=b\n*.txt filter=big\n");
    write(&project, "one.bin", "one");
    write(&project, "one.txt", "one");
    lab.commit(&project, "Files");
    lab.git(&project, &["push", "--quiet"]);
    for name in [".gitattributes", "one.bin"] {
        fs::copy(project.join(name), library.join(name)).unwrap();
    }
    lab.commit(&library, "Files");
    lab.git(&library, &["push", "--quiet"]);
    lab.git(&project.join("lib"), &["pull", "--quiet"]);
    lab.commit(&project, "Newer library");
    lab.git(&project, &["push", "--quiet"]);

    let program = lab.root.join("program");
    let log = lab.root.join("started.log");
    let script = format!("#!/bin/sh\necho \"$0 $@\" >> '{}'\ncat\n", log.display());
    let executable = |path: &Path| {
        fs::write(path, &script).unwrap();
        fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    };
    executable(&program);
    let program = program.to_str().unwrap();
    for folder in [&project, &project.join("lib")] {
        let own = PathBuf::from(lab.git(folder, &["rev-parse", "--absolute-git-dir"]));
        for hook in ["post-index-change", "reference-transaction", "pre-auto-gc"] {
            fs::create_dir_all(own.join("hooks")).unwrap();
            executable(&own.join("hooks").join(hook));
        }
        let shell = format!("!{program} credential");
        let mut text = fs::read_to_string(own.join("config")).unwrap();
        text += &format!(
            "[core]\n\tfsmonitor = {program}\n\tsshCommand = {program}\n\talternateRefsCommand = {program}\n\tpager = {program}\n\tgitProxy = {program}\n"
        );
        text +=
            &format!("[credential]\n\thelper = {shell}\n[gpg]\n\tprogram = {program}\n[log]\n\tshowSignature = true\n");
        text +=
            &format!("[filter \"a=b\"]\n\tclean = {program} clean\n\tsmudge = {program} smudge\n\trequired = true\n");
        text += &format!("[filter \"big\"]\n\tprocess = {program} process\n\trequired = true\n");
        fs::write(own.join("config"), text).unwrap();
        // Git reads a file again once it looks touched, and that is when filters run.
        for name in ["one.bin", "one.txt"] {
            if folder.join(name).exists() {
                fs::write(folder.join(name), fs::read(folder.join(name)).unwrap()).unwrap();
            }
        }
    }
    lab.git(&lab.on_server("solar"), &["update-ref", "refs/heads/more", "HEAD"]);
    let report = lab.check(&project);
    backed_up(&report);
    assert_eq!(report["server"]["match"], "same");
    assert_eq!(fs::read_to_string(&log).unwrap_or_default(), "");
    // Without the precautions it would.
    lab.try_git(&project, &["status"]);
    assert_ne!(fs::read_to_string(&log).unwrap_or_default(), "");
}

/// Git LFS is the user's own, and starts more programs when a project says so.
#[test]
fn what_a_project_wants_to_add_to_git_lfs_is_not_started() {
    if !Command::new("git-lfs").arg("version").output().is_ok_and(|output| output.status.success()) {
        return;
    }
    let lab = Lab::new();
    let project = lab.project("solar");
    let own = "[filter \"lfs\"]\n\tprocess = git-lfs filter-process\n\trequired = true\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n";
    let settings = fs::read_to_string(lab.home.join(".gitconfig")).unwrap();
    fs::write(lab.home.join(".gitconfig"), settings + own).unwrap();
    write(&project, ".gitattributes", "*.psd filter=lfs diff=lfs merge=lfs -text\n");
    write(&project, "logo.psd", "a large picture");
    lab.commit(&project, "Logo");
    // The large file itself has nowhere to go here.
    lab.git(&project, &["push", "--quiet", "--no-verify"]);
    // It has another date, so Git reads it again and has to ask Git LFS.
    let touched = fs::File::options().write(true).open(project.join("logo.psd")).unwrap();
    touched.set_modified(std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000)).unwrap();
    unknown(&lab.check(&project), &["largeFiles"]);

    let ran = lab.root.join("ran");
    let program = lab.root.join("bin/mark");
    fs::write(&program, format!("#!/bin/sh\n: > '{}'\nexec cat\n", ran.display())).unwrap();
    fs::set_permissions(&program, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    for what in ["clean", "smudge"] {
        lab.git(&project, &["config", &format!("lfs.extension.mark.{what}"), &format!("{} %f", program.display())]);
    }
    lab.git(&project, &["config", "lfs.extension.mark.priority", "0"]);
    let report = lab.check(&project);
    assert_ne!(report["state"], "backedUp", "{report:#}");
    assert!(!ran.exists());
    // Else this would prove nothing.
    lab.try_git(&project, &["status"]);
    assert!(ran.exists());
}

#[test]
fn what_the_user_has_set_for_some_projects_counts_for_the_server() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let own = lab.root.join("own-ssh");
    fs::write(&own, "#!/bin/sh\ntouch \"$HOME/used\"\nexec ssh \"$@\"\n").unwrap();
    fs::set_permissions(&own, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let mut settings = fs::read_to_string(lab.home.join(".gitconfig")).unwrap();
    settings += &format!("[includeIf \"gitdir:{}/\"]\n\tpath = work.inc\n", project.display());
    settings += "[url \"git@git.example:\"]\n\tinsteadOf = work:\n";
    fs::write(lab.home.join(".gitconfig"), settings).unwrap();
    fs::write(lab.home.join("work.inc"), format!("[core]\n\tsshCommand = {}\n", own.display())).unwrap();
    lab.git(&project, &["remote", "set-url", "origin", "work:alex/solar.git"]);
    let report = lab.check(&project);
    backed_up(&report);
    assert_eq!(report["server"]["host"], "git.example");
    assert!(lab.home.join("used").exists());
}

#[test]
fn work_in_a_submodule_is_noticed() {
    let lab = Lab::new();
    let library = lab.project("library");
    drop(library);
    let project = lab.project("solar");
    lab.git(&project, &["submodule", "--quiet", "add", &Lab::address("library"), "lib"]);
    lab.commit(&project, "Library");
    lab.git(&project, &["push", "--quiet"]);
    backed_up(&lab.check(&project));

    for (section, value) in
        [("submodule.lib.ignore", "all"), ("diff.ignoreSubmodules", "all"), ("core.quotePath", "true")]
    {
        lab.git(&project, &["config", section, value]);
        write(&project, "lib/README.md", "Changed\n");
        only_here(&lab.check(&project), &[("inside", 1)]);
        lab.git(&project.join("lib"), &["checkout", "--quiet", "README.md"]);
    }

    lab.save(&project.join("lib"), "never-pushed.txt");
    lab.commit(&project, "Newer library");
    lab.git(&project, &["push", "--quiet"]);
    let report = lab.check(&project);
    only_here(&report, &[("inside", 1)]);
    assert_eq!(report["reasons"][0]["names"], json!(["lib"]));
}

#[test]
fn files_where_another_repository_should_be_are_noticed() {
    let lab = Lab::new();
    lab.project("library");
    let project = lab.project("solar");
    lab.git(&project, &["submodule", "--quiet", "add", &Lab::address("library"), "lib"]);
    write(&project, "engine/main.rs", "x");
    lab.git(&project.join("engine"), &["init", "--quiet"]);
    lab.commit(&project.join("engine"), "Engine");
    // Git only takes note of the commit that a repository in this one is on.
    lab.commit(&project, "Library and engine");
    lab.git(&project, &["push", "--quiet"]);
    fs::remove_dir_all(project.join("engine/.git")).unwrap();
    let report = lab.check(&project);
    only_here(&report, &[("loose", 1)]);
    assert_eq!(report["reasons"][0]["names"], json!(["engine"]));

    // On another computer nobody has fetched the submodule, and somebody writes there all the same.
    let other = lab.elsewhere("solar");
    fs::remove_dir_all(other.join("engine")).unwrap();
    fs::create_dir(other.join("engine")).unwrap();
    write(&other, "lib/.DS_Store", "x");
    backed_up(&lab.check(&other));
    write(&other, "lib/notes/novel.txt", "Once upon a time");
    write(&other, ".git/info/exclude", "lib/\n");
    assert_eq!(lab.git(&other, &["status", "--short"]), "");
    only_here(&lab.check(&other), &[("loose", 1)]);
}

#[test]
fn what_is_too_deep_inside_is_not_judged() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let mut folder = project.clone();
    for name in ["data/one", "data/two", "data/three"] {
        let inner = lab.elsewhere("solar");
        fs::create_dir_all(folder.join("data")).unwrap();
        fs::rename(inner, folder.join(name)).unwrap();
        folder = folder.join(name);
    }
    backed_up(&lab.check(&project));
    let deepest = lab.elsewhere("solar");
    fs::create_dir_all(folder.join("data")).unwrap();
    fs::rename(deepest, folder.join("data/four")).unwrap();
    unknown(&lab.check(&project), &["insideUnknown"]);
}

#[test]
fn a_submodule_that_is_not_checked_out_may_have_work() {
    let lab = Lab::new();
    lab.project("library");
    let project = lab.project("solar");
    lab.git(&project, &["submodule", "--quiet", "add", &Lab::address("library"), "lib"]);
    lab.commit(&project, "Library");
    lab.git(&project, &["push", "--quiet"]);
    lab.git(&project, &["submodule", "--quiet", "deinit", "--force", "lib"]);
    unknown(&lab.check(&project), &["insideUnknown"]);
}

#[test]
fn another_repository_inside_is_looked_at_wherever_it_is() {
    for place in ["inner", "node_modules/mine"] {
        let lab = Lab::new();
        let project = lab.project("solar");
        let inner = project.join(place);
        fs::create_dir_all(&inner).unwrap();
        lab.git(&inner, &["init", "--quiet"]);
        lab.save(&inner, "work.txt");
        let report = lab.check(&project);
        only_here(&report, &[("inside", 1)]);
        assert_eq!(report["reasons"][0]["names"], json!([place]));
        // Such a folder is not for tools to make again.
        assert_eq!(report["caches"], json!([]));
    }
}

#[test]
fn a_checkout_elsewhere_needs_this_folder() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let other = lab.home.join("dev/solar-idea");
    lab.git(&project, &["worktree", "add", "--quiet", "--detach", other.to_str().unwrap()]);
    let report = lab.check(&project);
    only_here(&report, &[("checkouts", 1)]);
    let report = lab.check(&other);
    backed_up(&report);
    assert_eq!((&report["checkoutOf"], &report["stays"]), (&json!(project), &json!("checkout")));

    lab.save(&other, "idea.txt");
    only_here(&lab.check(&other), &[("commits", 1)]);
    only_here(&lab.check(&project), &[("checkouts", 1), ("commits", 1)]);
}

#[test]
fn checkouts_next_to_a_bare_history_are_projects_of_their_own() {
    let lab = Lab::new();
    lab.project("solar");
    let top = lab.home.join("dev/layout");
    fs::create_dir_all(&top).unwrap();
    lab.git(&top, &["clone", "--quiet", "--bare", &Lab::address("solar"), ".bare"]);
    fs::write(top.join(".git"), "gitdir: ./.bare\n").unwrap();
    lab.git(&top, &["worktree", "add", "--quiet", "main"]);
    let report = lab.check(&top.join("main"));
    backed_up(&report);
    assert_eq!(report["stays"], "checkout");
}

#[test]
fn a_bare_history_with_its_checkouts_is_one_project() {
    let lab = Lab::new();
    lab.project("solar");
    let top = lab.home.join("dev/layout");
    fs::create_dir_all(&top).unwrap();
    lab.git(&top, &["clone", "--quiet", "--bare", &Lab::address("solar"), ".bare"]);
    fs::write(top.join(".git"), "gitdir: ./.bare\n").unwrap();
    lab.git(&top, &["worktree", "add", "--quiet", "main"]);
    lab.git(&top, &["worktree", "add", "--quiet", "-b", "idea", "ideas/one"]);
    let report = lab.check(&top);
    backed_up(&report);
    assert_eq!(report["stays"], Value::Null);
    write(&top, "ideas/plan.md", "x");
    only_here(&lab.check(&top), &[("untracked", 1)]);
    fs::remove_file(top.join("ideas/plan.md")).unwrap();
    lab.save(&top.join("ideas/one"), "one.txt");
    only_here(&lab.check(&top), &[("commits", 1), ("inside", 1)]);
}

#[test]
fn a_project_that_another_one_borrows_from_is_needed() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let borrower = lab.home.join("dev/solar-copy");
    lab.git(&lab.home, &["clone", "--quiet", "--shared", project.to_str().unwrap(), borrower.to_str().unwrap()]);
    let around = json!({ "path": project, "projects": [project, borrower, lab.home.join("dev/other")] });
    let report = lab.call("check", around).unwrap();
    only_here(&report, &[("checkouts", 1)]);
    assert_eq!(report["reasons"][0]["names"], json!([borrower]));
}

#[test]
fn large_files_count_only_on_a_server_that_insists_on_them() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let strict = Lab::address("solar").replace("git.example", "github.com");
    let large =
        |yes| if yes { unknown(&lab.check(&project), &["largeFiles"]) } else { backed_up(&lab.check(&project)) };
    write(&project, ".git/lfs/objects/aa/bb/aabb", "a large file");
    large(true);
    lab.git(&project, &["remote", "set-url", "origin", &strict]);
    large(false);
    // It sends them to a server of their own.
    lab.git(&project, &["config", "lfs.url", "https://large.example/alex/solar"]);
    large(true);
    lab.git(&project, &["config", "--unset", "lfs.url"]);
    fs::remove_dir_all(project.join(".git/lfs")).unwrap();

    // Or it keeps them somewhere else.
    write(&project, ".gitattributes", "*.psd filter=lfs diff=lfs merge=lfs -text\n");
    write(&project, "logo.psd", "version https://git-lfs.github.com/spec/v1\n");
    lab.commit(&project, "Logo");
    lab.git(&project, &["push", "--quiet"]);
    large(false);
    lab.git(&project, &["remote", "set-url", "origin", &Lab::address("solar")]);
    large(true);

    // Another tool for them asks nobody.
    lab.git(&project, &["remote", "set-url", "origin", &strict]);
    write(&project, ".git/annex/objects/a/b/c", "a large file");
    large(true);
}

#[test]
fn a_part_of_the_history_is_enough() {
    let lab = Lab::new();
    let project = lab.project("solar");
    for name in ["one", "two", "three"] {
        lab.save(&project, name);
    }
    lab.git(&project, &["push", "--quiet"]);
    let folder = lab.home.join("dev/shallow");
    let address = Lab::address("solar");
    lab.git(&lab.home, &["clone", "--quiet", "--depth", "1", &address, folder.to_str().unwrap()]);
    backed_up(&lab.check(&folder));
    lab.save(&folder, "mine");
    lab.save(&project, "newer");
    lab.git(&project, &["push", "--quiet"]);
    let report = lab.check(&folder);
    only_here(&report, &[("commits", 1)]);
    assert_eq!((&report["server"]["match"], &report["server"]["ahead"]), (&json!("diverged"), &json!(1)));
}

#[test]
fn longer_commit_ids_work_too() {
    let lab = Lab::new();
    let server = lab.on_server("solar");
    fs::create_dir_all(&server).unwrap();
    lab.git(&server, &["init", "--quiet", "--bare", "--object-format=sha256"]);
    let project = lab.home.join("dev/solar");
    fs::create_dir_all(&project).unwrap();
    lab.git(&project, &["init", "--quiet", "--object-format=sha256"]);
    lab.save(&project, "one");
    lab.git(&project, &["remote", "add", "origin", &Lab::address("solar")]);
    lab.git(&project, &["push", "--quiet", "--set-upstream", "origin", "main"]);
    backed_up(&lab.check(&project));
    lab.save(&project, "two");
    only_here(&lab.check(&project), &[("commits", 1)]);
}

#[test]
fn a_submodule_by_itself_stays() {
    let lab = Lab::new();
    lab.project("library");
    let project = lab.project("solar");
    lab.git(&project, &["submodule", "--quiet", "add", &Lab::address("library"), "lib"]);
    lab.commit(&project, "Library");
    let report = lab.check(&project.join("lib"));
    backed_up(&report);
    assert_eq!((&report["partOf"], &report["stays"]), (&json!(project), &json!("part")));
}

#[test]
fn a_submodule_on_another_commit_is_a_change() {
    let lab = Lab::new();
    let library = lab.project("library");
    let project = lab.project("solar");
    lab.git(&project, &["submodule", "--quiet", "add", &Lab::address("library"), "lib"]);
    lab.commit(&project, "Library");
    lab.git(&project, &["push", "--quiet"]);
    lab.save(&library, "newer");
    lab.git(&library, &["push", "--quiet"]);
    lab.git(&project.join("lib"), &["pull", "--quiet"]);
    only_here(&lab.check(&project), &[("changed", 1)]);
}

#[test]
fn a_part_of_a_project_is_checked_as_the_whole_and_stays() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, "apps/web/index.html", "x");
    lab.commit(&project, "Web");
    lab.git(&project, &["push", "--quiet"]);
    let report = lab.check(&project.join("apps/web"));
    backed_up(&report);
    assert_eq!((&report["partOf"], &report["stays"]), (&json!(project), &json!("part")));
    write(&project, "README.md", "Changed\n");
    only_here(&lab.check(&project.join("apps/web")), &[("changed", 1)]);
}

#[test]
fn private_files_do_not_count_as_missing_and_are_named() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, ".env", "KEY=1");
    write(&project, "certs/server.pem", "x");
    write(&project, "target/thesis.docx", "x");
    write(&project, "data/big.db", &"x".repeat(9000));
    write(&project, "npm.log", "x");
    install(&project, "node_modules/left-pad", 20_000);
    // What DeepSeek Harness leaves after a thread had a checkout of its own.
    write(&project, ".agents/worktrees/.gitignore", "*\n");
    let report = lab.check(&project);
    backed_up(&report);
    assert_eq!(report["traces"], json!({ "count": 1, "bytes": 1, "names": ["npm.log"] }));
    assert_eq!(paths(&report["private"]), [".env", "certs/server.pem"]);
    assert_eq!((&report["private"][0]["why"], &report["private"][0]["ignored"]), (&json!("environment"), &json!(true)));
    assert_eq!((&report["private"][1]["why"], &report["private"][1]["ignored"]), (&json!("key"), &json!(false)));
    // `target` is a build folder only when Cargo made it.
    assert_eq!(paths(&report["onlyHere"]), ["data", "target"]);
    assert!(report["onlyHere"][0]["bytes"].as_u64().unwrap() >= 9000 && report["onlyHereCount"] == 2);
    assert_eq!(paths(&report["caches"]), ["node_modules"]);
    assert!(report["caches"][0]["bytes"].as_u64().unwrap() >= 20_000);
}

#[test]
fn the_user_can_name_more_private_files() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, "clients.csv", "x");
    only_here(&lab.check(&project), &[("untracked", 1)]);
    let report = lab.call("check", json!({ "path": project, "own": ["*.csv"] })).unwrap();
    backed_up(&report);
    assert_eq!(report["private"][0]["why"], "own");
}

#[test]
fn a_changed_file_in_git_counts_whatever_its_name() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, "live.pem", "x");
    lab.commit(&project, "Oops");
    lab.git(&project, &["push", "--quiet"]);
    let report = lab.check(&project);
    backed_up(&report);
    assert_eq!(report["exposed"], json!(["live.pem"]));
    write(&project, "live.pem", "y");
    only_here(&lab.check(&project), &[("changed", 1)]);
}

#[test]
fn a_cache_with_something_from_git_in_it_is_not_offered() {
    let lab = Lab::new();
    let project = lab.project("solar");
    install(&project, "node_modules/patched", 1);
    lab.git(&project, &["add", "--force", "node_modules/patched/index.js"]);
    lab.commit(&project, "Patched");
    lab.git(&project, &["push", "--quiet"]);
    write(&project, "web/package.json", "{}");
    install(&project, "web/node_modules/x", 1);
    lab.commit(&project, "Web");
    lab.git(&project, &["push", "--quiet"]);
    let report = lab.check(&project);
    backed_up(&report);
    assert_eq!(paths(&report["caches"]), ["web/node_modules"]);
}

#[test]
fn an_environment_that_ignores_itself_is_a_cache() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, "pyproject.toml", "");
    lab.commit(&project, "Python");
    lab.git(&project, &["push", "--quiet"]);
    write(&project, ".venv/pyvenv.cfg", "");
    write(&project, ".venv/.gitignore", "*\n");
    write(&project, ".venv/lib/x.py", "x");
    fs::create_dir(project.join(".venv/include")).unwrap();
    let report = lab.check(&project);
    backed_up(&report);
    assert_eq!((paths(&report["caches"]), paths(&report["onlyHere"])), (vec![".venv"], Vec::new()));
}

#[test]
fn a_cache_of_which_git_ignores_only_a_part_is_not_offered() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, ".gitignore", "Pods/*\n!Pods/Own/\n");
    write(&project, "Podfile.lock", "");
    lab.commit(&project, "Pods");
    lab.git(&project, &["push", "--quiet"]);
    write(&project, "Pods/Kit/Kit.m", &"x".repeat(9000));
    write(&project, "Pods/Manifest.lock", "x");
    let report = lab.check(&project);
    backed_up(&report);
    assert_eq!((paths(&report["caches"]), paths(&report["onlyHere"])), (vec!["Pods"], Vec::new()));
    write(&project, "Pods/Own/patch.m", "x");
    let report = lab.check(&project);
    only_here(&report, &[("untracked", 1)]);
    assert_eq!(
        (paths(&report["caches"]), paths(&report["onlyHere"])),
        (Vec::new(), vec!["Pods/Kit", "Pods/Manifest.lock"])
    );
    assert!(report["onlyHere"][0]["bytes"].as_u64().unwrap() >= 9000);
}

#[test]
fn a_cache_with_somebodys_files_in_it_is_not_offered() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, "api/requirements.txt", "");
    write(&project, "api/.gitignore", "venv/\n");
    lab.commit(&project, "API");
    lab.git(&project, &["push", "--quiet"]);
    write(&project, "api/venv/pyvenv.cfg", "");
    write(&project, "api/venv/bin/python", "x");
    assert_eq!(paths(&lab.check(&project)["caches"]), ["api/venv"]);
    write(&project, "api/venv/orders.db", "x");
    for quick in [false, true] {
        let report = lab.call("check", json!({ "path": project, "quick": quick })).unwrap();
        backed_up(&report);
        assert_eq!((paths(&report["caches"]), paths(&report["onlyHere"])), (Vec::new(), vec!["api/venv"]));
    }
    assert_eq!(lab.call("clear", json!({ "path": project })).unwrap()["gone"], json!([]));
    assert!(project.join("api/venv/orders.db").exists());
}

#[test]
fn a_repository_between_the_packages_is_noticed_at_a_glance() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, "node_modules/left-pad/package.json", "{}");
    let mine = project.join("node_modules/@alex/mine");
    write(&mine, "package.json", "{}");
    lab.git(&mine, &["init", "--quiet"]);
    lab.commit(&mine, "Never sent");
    for quick in [false, true] {
        let report = lab.call("check", json!({ "path": project, "quick": quick })).unwrap();
        only_here(&report, &[("inside", 1)]);
        assert_eq!(report["reasons"][0]["names"], json!(["node_modules/@alex/mine"]));
    }
}

#[test]
fn a_tag_of_a_repository_inside_is_told_too() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.project("library");
    let library = project.join("data/library");
    fs::create_dir_all(library.parent().unwrap()).unwrap();
    fs::rename(lab.elsewhere("library"), &library).unwrap();
    lab.git(&library, &["tag", "v1"]);
    write(&library, "a.log", "x");
    let report = lab.check(&project);
    backed_up(&report);
    assert_eq!(
        (&report["tags"], &report["traces"]["names"]),
        (&json!(["data/library/v1"]), &json!(["data/library/a.log"]))
    );
}

/// As Finder writes it. Git on a Mac says it in the shorter way.
const FOLDER: &str = "U\u{308}bung";

/// In a folder with an accent: a cache, one with a file that Git has, and one
/// with a file that Git does not ignore.
fn accented(lab: &Lab) -> PathBuf {
    let project = lab.project("solar");
    for name in ["web/package.json", "ios/Podfile.lock", "ios/Pods/Kit/Kit.m", "new/Podfile.lock"] {
        write(&project, &format!("{FOLDER}/{name}"), "x");
    }
    write(&project, "web/package.json", "{}");
    lab.commit(&project, "Practice");
    lab.git(&project, &["push", "--quiet"]);
    install(&project, &format!("{FOLDER}/web/node_modules/x"), 9000);
    install(&project, "web/node_modules/x", 9000);
    write(&project, &format!("{FOLDER}/data/big.db"), &"x".repeat(9000));
    write(&project, &format!("{FOLDER}/new/Pods/notes.md"), "mine");
    project
}

fn is_whole(project: &Path) {
    let kept = |name: &str| project.join(FOLDER).join(name).exists();
    assert!(kept("ios/Pods/Kit/Kit.m") && kept("new/Pods/notes.md") && kept("data/big.db"));
}

#[test]
fn a_name_with_an_accent_is_looked_up_like_any_other() {
    let lab = Lab::new();
    let project = accented(&lab);
    let report = lab.check(&project);
    only_here(&report, &[("untracked", 1)]);
    assert_eq!(paths(&report["caches"]), [&format!("{FOLDER}/web/node_modules"), "web/node_modules"]);
    let [data] = &report["onlyHere"].as_array().unwrap()[..] else { panic!("one folder: {}", report["onlyHere"]) };
    assert!(data["path"].as_str().unwrap().ends_with("bung/data") && data["bytes"].as_u64().unwrap() >= 9000);
    assert_eq!(lab.call("clear", json!({ "path": project })).unwrap()["gone"].as_array().unwrap().len(), 2);
    is_whole(&project);
}

/// The disk of a Mac finds a folder by both names. Another one does not, and then nothing may be guessed.
#[cfg(target_os = "linux")]
#[test]
fn a_folder_that_git_calls_something_else_is_left_alone() {
    use std::os::unix::fs::PermissionsExt;
    let programs = tempfile::tempdir().unwrap();
    let git = programs.path().join("git");
    let script = "#!/bin/sh\nout=$(mktemp)\ngit \"$@\" > \"$out\"; code=$?\nsed 's/U\\xcc\\x88/\\xc3\\x9c/g' \"$out\"\nrm \"$out\"; exit $code\n";
    fs::write(&git, script).unwrap();
    fs::set_permissions(&git, fs::Permissions::from_mode(0o755)).unwrap();
    let lab = Lab::with(&[("SQUEAKY_GIT", git.to_str().unwrap())]);
    let project = accented(&lab);
    assert_eq!(paths(&lab.check(&project)["caches"]), ["web/node_modules"]);
    assert_eq!(lab.call("clear", json!({ "path": project })).unwrap()["gone"], json!(["web/node_modules"]));
    is_whole(&project);
}

#[test]
fn what_xcode_builds_elsewhere_belongs_to_the_project() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let built = lab.home.join("Library/Developer/Xcode/DerivedData");
    let plist = |path: &Path| {
        format!("<plist><dict><key>WorkspacePath</key>\n<string>{}</string></dict></plist>", path.display())
    };
    write(&built, "Solar-abc/info.plist", &plist(&project.join("Solar.xcodeproj")));
    write(&built, "Solar-abc/Build/x.o", &"x".repeat(30_000));
    write(&built, "Other-abc/info.plist", &plist(&lab.home.join("dev/solar-old/Other.xcodeproj")));
    let report = lab.check(&project);
    assert_eq!(paths(&report["caches"]), [built.join("Solar-abc").to_str().unwrap()]);
}

#[test]
fn odd_names_are_read_right() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let names = ["-dash", "a \"quote\"", "new\nline", "tab\there", "über sicht"];
    for name in names {
        write(&project, name, "x");
    }
    let report = lab.check(&project);
    only_here(&report, &[("untracked", 5)]);
    assert_eq!(report["reasons"][0]["names"], json!(names));
}

#[test]
fn the_surroundings_cannot_point_git_elsewhere() {
    let empty = tempfile::tempdir().unwrap();
    let elsewhere = empty.path().to_str().unwrap();
    let lab = Lab::with(&[
        ("GIT_DIR", elsewhere),
        ("GIT_WORK_TREE", elsewhere),
        ("GIT_INDEX_FILE", "/nowhere/index"),
        ("GIT_CEILING_DIRECTORIES", "/"),
    ]);
    backed_up(&lab.check(&lab.project("solar")));
}

#[test]
fn a_history_of_another_tool_is_not_judged() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, ".jj/repo", "x");
    lab.git(&project, &["config", "core.excludesFile", lab.root.join("ignore").to_str().unwrap()]);
    fs::write(lab.root.join("ignore"), ".jj\n").unwrap();
    unknown(&lab.check(&project), &["otherHistory"]);
}

#[test]
fn a_password_in_an_address_is_never_told() {
    let lab = Lab::new();
    let project = lab.project("solar");
    lab.git(&project, &["remote", "set-url", "origin", "https://alex:hunter2@git.invalid/alex/solar.git"]);
    let report = lab.check(&project);
    unknown(&report, &["offline"]);
    assert_eq!(report["server"]["host"], "git.invalid");
    assert!(!report.to_string().contains("hunter2"), "{report:#}");
}

#[test]
fn throwaway_scripts_are_told_apart() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, "tmp_check.py", "x");
    write(&project, "report.md", "x");
    let report = lab.check(&project);
    only_here(&report, &[("untracked", 2)]);
    assert_eq!(paths(&report["scratch"]), ["tmp_check.py"]);
}
