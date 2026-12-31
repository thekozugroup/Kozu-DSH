#![allow(clippy::unwrap_used)]
//! The program itself: its lines, its order and its end.

mod common;

use std::fs;
use std::process::Command;
use std::time::Instant;

use common::{Lab, install, until, write};
use serde_json::{Value, json};

#[test]
fn a_line_that_is_no_request_is_answered_and_the_rest_goes_on() {
    let lab = Lab::new();
    lab.say("not json");
    let answer = lab.next();
    assert_eq!(
        (&answer["id"], &answer["ok"], &answer["error"]["code"]),
        (&Value::Null, &json!(false), &json!("invalid"))
    );
    assert_eq!(lab.call("nonsense", json!({})).unwrap_err()["code"], "invalid");
    assert_eq!(lab.call("check", json!({})).unwrap_err()["code"], "invalid");
    assert_eq!(lab.call("about", Value::Null).unwrap()["git"], true);
}

#[test]
fn a_quick_request_does_not_wait_for_a_slow_one() {
    let lab = Lab::new();
    let project = lab.project("solar");
    // A server that takes its time.
    fs::write(lab.root.join("bin/ssh"), "#!/bin/sh\nsleep 2\nexit 255\n").unwrap();
    let started = Instant::now();
    let slow = lab.send("check", json!({ "path": project }));
    let quick = lab.send("scratch.open", json!({ "names": ["0123456789ab"] }));
    assert_eq!(lab.next()["id"], quick);
    assert!(started.elapsed().as_millis() < 1000);
    assert_eq!(lab.next()["id"], slow);
}

#[test]
fn a_thread_has_its_folder() {
    let lab = Lab::new();
    let opened = lab.call("scratch.open", json!({ "names": ["0123456789ab", "0123456789ac"] })).unwrap();
    let folder = lab.root.join("tmp/squeaky-0a1b2c/0123456789ab");
    assert_eq!(opened[0], json!(folder));
    write(&folder, "try.py", "print(1)");
    assert_eq!(lab.call("scratch.list", Value::Null).unwrap()[0]["files"], 1);
    let gone = lab.call("scratch.close", json!({ "names": ["0123456789ab", "0123456789ac", "0123456789ad"] })).unwrap();
    assert_eq!(gone["count"], 1);
    assert!(!folder.exists());
}

#[test]
fn what_an_earlier_run_left_is_finished_at_the_start() {
    let mut lab = Lab::new();
    let mut ended = Command::new("true").spawn().unwrap();
    ended.wait().unwrap();
    for name in [
        format!("work/gone/gone-{}-1-0/deep/file", ended.id()),
        format!("work/servers/server-{}-0/HEAD", ended.id()),
        // Another DeepSeek Harness is at work with these.
        format!("work/gone/gone-{}-1-0/file", std::process::id()),
        format!("work/servers/server-{}-0/HEAD", std::process::id()),
        format!("tmp/squeaky-0a1b2c/gone-{}-1-0/file", ended.id()),
        "tmp/squeaky-0a1b2c/keep/file".into(),
    ] {
        write(&lab.root, &name, "x");
    }
    lab.crash();
    lab.start_again();
    let count = |name: &str| fs::read_dir(lab.root.join(name)).unwrap().count();
    until(|| (count("work/gone"), count("work/servers"), count("tmp/squeaky-0a1b2c")) == (1, 1, 1));
    assert!(lab.end());
}

#[test]
fn nobody_waits_for_what_an_earlier_run_left() {
    let mut lab = Lab::new();
    lab.crash();
    let left = lab.root.join("work/gone").join(format!("gone-{}-1-0", u32::MAX / 2));
    for number in 0..10_000 {
        write(&left, &format!("{}/{number}", number / 100), "");
    }
    lab.start_again();
    lab.call("scratch.open", json!({ "names": ["0123456789ab"] })).unwrap();
    assert!(left.exists());
    until(|| !left.exists());
}

#[test]
fn a_program_that_it_started_ends_with_it() {
    let mut lab = Lab::new();
    let project = lab.project("solar");
    // A server that takes the connection and says nothing.
    fs::write(lab.root.join("bin/ssh"), "#!/bin/sh\necho $$ > \"$SERVER/waiting\"\nexec sleep 300\n").unwrap();
    lab.send("check", json!({ "path": project }));
    let waiting = || fs::read_to_string(lab.server.join("waiting")).unwrap_or_default().trim().to_owned();
    until(|| !waiting().is_empty());
    let program = waiting();
    assert!(lab.end());
    // One that nobody has asked about yet is still listed, as `Z`.
    until(|| {
        let state = Command::new("ps").args(["-o", "stat=", "-p", &program]).output().unwrap().stdout;
        matches!(state.first(), None | Some(b'Z'))
    });
}

#[test]
fn without_its_folders_it_does_not_start() {
    let output = Command::new(env!("CARGO_BIN_EXE_dsh-squeaky")).env_remove("SQUEAKY_WORK_DIR").output().unwrap();
    assert!(!output.status.success());
    assert_eq!(String::from_utf8(output.stderr).unwrap(), "dsh-squeaky: SQUEAKY_WORK_DIR must be an absolute path\n");
}

#[test]
fn a_removal_is_finished_when_the_input_ends() {
    let mut lab = Lab::new();
    let (solar, wind) = (lab.project("solar"), lab.project("wind"));
    for number in 0..500 {
        install(&solar, &format!("node_modules/x{number}"), 1);
    }
    install(&wind, "node_modules/x", 1);
    let seen = lab.check(&wind)["seen"].clone();
    lab.send("clear", json!({ "path": solar }));
    lab.send("remove", json!({ "path": wind, "seen": seen, "projects": [solar, wind] }));
    let started = Instant::now();
    assert!(lab.end());
    let took = started.elapsed();
    let left = fs::read_dir(lab.root.join("work/gone")).unwrap().count();
    assert!(solar.exists());
    // It does not wait for ever. What a slow computer cannot do in that time is left to the next start.
    let done = !solar.join("node_modules").exists() && !wind.exists() && left == 0;
    assert!(done || took.as_millis() >= 2500, "{left} left after {took:?}");
}

#[test]
fn a_project_goes_before_its_packages_are_deleted() {
    let lab = Lab::new();
    let project = lab.project("solar");
    for number in 0..10_000 {
        write(&project, &format!("node_modules/x{}/{number}.js", number / 100), "");
    }
    for number in 0..100 {
        write(&project, &format!("node_modules/x{number}/package.json"), "{}");
    }
    lab.call("remove", json!({ "path": project, "seen": lab.check(&project)["seen"] })).unwrap();
    let left = || fs::read_dir(lab.root.join("work/gone")).unwrap().count();
    assert!(!project.exists() && left() == 1);
    until(|| left() == 0);
}

#[test]
fn what_became_of_a_removal_is_known_after_a_crash() {
    let mut lab = Lab::new();
    let project = lab.project("solar");
    for number in 0..2000 {
        install(&project, &format!("node_modules/x{number}"), 1);
    }
    let outcome = |lab: &Lab, name: &str| lab.call("outcome", json!({ "receipt": name }));
    assert_eq!(outcome(&lab, "0b5e-1").unwrap(), Value::Null);
    assert_eq!(outcome(&lab, "../../home").unwrap_err()["code"], "invalid");
    lab.send("remove", json!({ "path": project, "seen": lab.check(&project)["seen"], "receipt": "0b5e-1" }));
    // While it still deletes packages.
    until(|| lab.root.join("work/receipts/0b5e-1.json").exists());
    lab.crash();
    lab.start_again();
    let removed = outcome(&lab, "0b5e-1").unwrap();
    assert_eq!(removed["report"]["server"]["project"], "alex/solar");
    until(|| fs::read_dir(lab.root.join("work/gone")).unwrap().count() == 0);
    lab.call("restore", json!({ "from": removed["trash"], "to": project, "inode": removed["inode"] })).unwrap();
    assert!(project.join("README.md").exists());
}
