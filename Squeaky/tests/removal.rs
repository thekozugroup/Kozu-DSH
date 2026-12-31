#![allow(clippy::unwrap_used)]
//! What is removed, and above all what is not.

mod common;

use std::fs;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use common::{Lab, paths, write};
use serde_json::{Value, json};

/// The project, looked at just before, as the page does it.
fn seen(lab: &Lab, project: &Path) -> String {
    lab.check(project)["seen"].as_str().unwrap().to_owned()
}

fn remove(lab: &Lab, project: &Path, seen: &str) -> Result<Value, String> {
    lab.call("remove", json!({ "path": project, "seen": seen, "projects": [project] }))
        .map_err(|error| error["code"].as_str().unwrap().to_owned())
}

#[test]
fn a_project_goes_to_the_trash_and_comes_back() {
    let lab = Lab::new();
    let project = lab.project("solar");
    write(&project, ".env", "KEY=1");
    write(&project, "node_modules/x/index.js", &"x".repeat(50_000));
    let removed = remove(&lab, &project, &seen(&lab, &project)).unwrap();
    assert!(!project.exists());
    let trash = PathBuf::from(removed["trash"].as_str().unwrap());
    // Private files can still be taken from there. Packages would only take space.
    assert_eq!(fs::read_to_string(trash.join(".env")).unwrap(), "KEY=1");
    assert!(trash.join(".git/HEAD").exists() && !trash.join("node_modules").exists());
    assert!(removed["freed"].as_u64().unwrap() >= 50_000 && removed["trashed"].as_u64().unwrap() > 0);
    assert_eq!(
        (&removed["report"]["server"]["project"], &removed["report"]["server"]["match"]),
        (&json!("alex/solar"), &json!("same"))
    );
    assert_eq!(fs::read_dir(lab.root.join("work/gone")).unwrap().count(), 0);

    let restore = |inode: &str| lab.call("restore", json!({ "from": trash, "to": project, "inode": inode }));
    assert_eq!(restore("1").unwrap_err()["code"], "missing", "another folder has its name in the Trash by now");
    restore(removed["inode"].as_str().unwrap()).unwrap();
    assert_eq!(fs::read_to_string(project.join(".env")).unwrap(), "KEY=1");
    assert_eq!(lab.call("restore", json!({ "from": trash, "to": project })).unwrap_err()["code"], "exists");
    fs::rename(&project, lab.root.join("moved")).unwrap();
    assert_eq!(lab.call("restore", json!({ "from": trash, "to": project })).unwrap_err()["code"], "missing");
}

/// Nothing in here can make a Mac protect its Trash, but a locked folder is refused the same way.
#[cfg(target_os = "macos")]
#[test]
fn a_refusal_to_give_something_back_is_told_apart() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let removed = remove(&lab, &project, &seen(&lab, &project)).unwrap();
    let trash = removed["trash"].as_str().unwrap();
    let lock = |flag: &str| assert!(Command::new("chflags").args([flag, trash]).status().unwrap().success());
    lock("uchg");
    assert_eq!(lab.call("restore", json!({ "from": trash, "to": project })).unwrap_err()["code"], "refused");
    lock("nouchg");
    lab.call("restore", json!({ "from": trash, "to": project })).unwrap();
    assert!(project.join("README.md").exists());
}

#[cfg(not(target_os = "macos"))]
#[test]
fn the_trash_is_the_one_that_file_managers_show() {
    let lab = Lab::new();
    for _ in 0..2 {
        let project = lab.project("solar");
        remove(&lab, &project, &seen(&lab, &project)).unwrap();
        fs::remove_dir_all(lab.on_server("solar")).unwrap();
    }
    let trash = lab.home.join(".local/share/Trash");
    assert!(trash.join("files/solar/README.md").exists() && trash.join("files/solar.2/README.md").exists());
    let info = fs::read_to_string(trash.join("info/solar.2.trashinfo")).unwrap();
    assert!(
        info.starts_with(&format!("[Trash Info]\nPath={}\nDeletionDate=20", lab.home.join("dev/solar").display())),
        "{info}"
    );
}

#[test]
fn work_that_is_only_here_stays() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let seen = seen(&lab, &project);
    write(&project, "novel.txt", "Once upon a time");
    assert_eq!(remove(&lab, &project, &seen).unwrap_err(), "not_backed_up");
    fs::remove_file(project.join("novel.txt")).unwrap();
    lab.offline(true);
    assert_eq!(remove(&lab, &project, &seen).unwrap_err(), "not_backed_up");
    assert!(project.join("README.md").exists());
}

#[test]
fn a_file_that_nobody_agreed_to_lose_stays() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let seen = seen(&lab, &project);
    write(&project, ".env", "KEY=1");
    assert_eq!(remove(&lab, &project, &seen).unwrap_err(), "changed");
    assert!(project.join(".env").exists());
}

#[test]
fn a_folder_in_use_stays() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let seen = seen(&lab, &project);
    let mut program = Command::new("sleep").arg("30").current_dir(&project).stdin(Stdio::null()).spawn().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(200));
    let refused = lab.call("remove", json!({ "path": project, "seen": seen })).unwrap_err();
    assert_eq!((&refused["code"], &refused["message"]), (&json!("busy"), &json!("sleep")));
    assert_eq!(lab.call("clear", json!({ "path": project })).unwrap_err()["code"], "busy");
    program.kill().unwrap();
    program.wait().unwrap();
    remove(&lab, &project, &seen).unwrap();
}

#[test]
fn some_folders_always_stay() {
    let lab = Lab::new();
    let project = lab.project("solar");
    let inner = project.join("packages/inner");
    fs::create_dir_all(&inner).unwrap();
    let refused = |path: &Path, projects: &[&Path], dsh: &Path| {
        let refused =
            lab.call("remove", json!({ "path": path, "seen": "", "projects": projects, "dsh": dsh })).unwrap_err();
        refused["code"].as_str().unwrap().to_owned()
    };
    let nowhere = Path::new("/nowhere");
    for path in [&lab.home, Path::new("/"), &lab.home.join("dev/.."), Path::new("dev/solar"), &lab.home.join(".local")]
    {
        fs::create_dir_all(lab.home.join(".local")).unwrap();
        assert!(["stays", "invalid"].contains(&refused(path, &[], nowhere).as_str()), "{}", path.display());
    }
    assert_eq!(refused(&project, &[&project, &inner], nowhere), "stays");
    assert_eq!(refused(&project, &[&project], &project.join("packages")), "stays");
    assert_eq!(refused(&inner, &[], nowhere), "stays");
    symlink(&project, lab.home.join("dev/link")).unwrap();
    assert_eq!(refused(&lab.home.join("dev/link"), &[], nowhere), "missing");
    symlink(lab.home.join("dev"), lab.home.join("work")).unwrap();
    assert_eq!(refused(&lab.home.join("work/solar"), &[], nowhere), "stays");
    assert_eq!(refused(&lab.home.join("dev/gone"), &[], nowhere), "missing");
    assert_eq!(lab.check(&lab.home)["stays"], "home");
    assert!(project.join("README.md").exists() && inner.exists());
}

#[test]
fn caches_are_cleared_and_nothing_else() {
    let lab = Lab::new();
    let project = lab.project("solar");
    for (name, bytes) in [
        ("node_modules/x/index.js", 40_000),
        ("web/node_modules/y/index.js", 10_000),
        ("data/big.db", 10_000),
        ("web/package.json", 2),
    ] {
        write(&project, name, &"x".repeat(bytes));
    }
    // What a link in a cache leads to is not part of it.
    symlink(project.join("data"), project.join("node_modules/link")).unwrap();
    let cleared =
        lab.call("clear", json!({ "path": project, "names": ["node_modules", "data", "../elsewhere"] })).unwrap();
    assert_eq!(
        (&cleared["gone"], &cleared["kept"], cleared["bytes"].as_u64().unwrap() >= 40_000),
        (&json!(["node_modules"]), &json!([]), true)
    );
    assert!(!project.join("node_modules").exists() && project.join("web/node_modules").exists());
    assert_eq!(lab.call("clear", json!({ "path": project })).unwrap()["gone"], json!(["web/node_modules"]));
    assert!(project.join("data/big.db").exists() && project.join("web/package.json").exists());
    assert_eq!(fs::read_dir(lab.root.join("work/gone")).unwrap().count(), 0);
}

#[test]
fn a_cache_of_a_submodule_belongs_to_the_submodule() {
    let lab = Lab::new();
    lab.project("library");
    let project = lab.project("solar");
    lab.git(&project, &["submodule", "--quiet", "add", &Lab::address("library"), "lib"]);
    lab.commit(&project, "Library");
    write(&project, "lib/node_modules/x/index.js", "x");
    assert_eq!(paths(&lab.check(&project)["caches"]), ["lib/node_modules"]);
    lab.git(&project.join("lib"), &["add", "--force", "node_modules"]);
    assert_eq!(lab.call("clear", json!({ "path": project })).unwrap()["gone"], json!([]));
    assert!(project.join("lib/node_modules/x/index.js").exists());
}

#[test]
fn throwaway_scripts_go_to_the_trash_when_they_still_are_some() {
    let lab = Lab::new();
    let project = lab.project("solar");
    for name in ["tmp_check.py", "tmp_used.py", "report.md"] {
        write(&project, name, "x");
    }
    lab.git(&project, &["add", "tmp_used.py"]);
    let result = lab
        .call(
            "discard",
            json!({ "path": project, "names": ["tmp_check.py", "tmp_used.py", "report.md", "../other/tmp_x.py"] }),
        )
        .unwrap();
    assert_eq!(result["gone"], json!(["tmp_check.py"]));
    assert_eq!(result["kept"].as_array().unwrap().len(), 3);
    assert!(
        !project.join("tmp_check.py").exists()
            && project.join("tmp_used.py").exists()
            && project.join("report.md").exists()
    );
}
