//! The program itself: its protocol, and several of them on one directory.

#![allow(clippy::unwrap_used)]

use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use serde_json::{Value, json};
use tempfile::TempDir;

struct Core {
    process: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
}

impl Core {
    fn start(data: &Path) -> Self {
        Self::spawn(&mut Command::new(env!("CARGO_BIN_EXE_dsh-quota")), data)
    }

    fn spawn(command: &mut Command, data: &Path) -> Self {
        let mut process = command
            .env("QUOTA_DATA_DIR", data)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let input = process.stdin.take();
        let output = BufReader::new(process.stdout.take().unwrap());
        Self {
            process,
            input,
            output,
        }
    }

    fn send(&mut self, line: &str) {
        writeln!(self.input.as_mut().unwrap(), "{line}").unwrap();
    }

    fn answer(&mut self) -> Value {
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        self.send(&json!({ "id": 1, "method": method, "params": params }).to_string());
        self.answer()["value"].take()
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

/// One cent at a time.
fn record() -> Value {
    json!({
        "source": "api:a", "name": "A", "kind": "api", "model": "m", "account": null,
        "tokens": { "input": 1000, "output": 0, "cached": 0, "cacheWrite": 0, "total": 1000 },
        "price": { "input": 10, "output": 0, "cachedInput": null, "cacheWrite": null },
    })
}

fn cents(core: &mut Core) -> u64 {
    let spend = core.call("spend", json!({}));
    (spend["sources"][0]["spentThisMonth"]["usd"]
        .as_f64()
        .unwrap()
        * 100.0)
        .round() as u64
}

#[test]
fn every_line_gets_one_answer_and_the_end_of_input_ends_it() {
    let folder = TempDir::new().unwrap();
    let mut core = Core::start(&folder.path().join("data"));
    core.send(r#"{"id":"a","method":"spend"}"#);
    core.send("not json");
    core.send(r#"{"id":2,"method":"nope","params":{}}"#);
    core.send(&json!({ "id": 3, "method": "record", "params": record() }).to_string());
    drop(core.input.take());

    let first = core.answer();
    assert_eq!(
        (&first["id"], &first["ok"], &first["value"]["sources"]),
        (&json!("a"), &json!(true), &json!([]))
    );
    let second = core.answer();
    assert_eq!(
        (&second["id"], &second["ok"], &second["error"]["code"]),
        (&Value::Null, &json!(false), &json!("invalid"))
    );
    let third = core.answer();
    assert_eq!(
        (&third["id"], &third["error"]["code"]),
        (&json!(2), &json!("invalid"))
    );
    let fourth = core.answer();
    let expected = json!({ "source": "api:a", "spentThisMonth": { "usd": 0.01, "partial": false }, "monthlyLimitUsd": null, "blocked": false });
    assert_eq!((&fourth["id"], &fourth["value"]), (&json!(3), &expected));
    assert!(core.process.wait().unwrap().success());
}

#[test]
fn it_does_not_start_without_an_absolute_data_directory() {
    for data in ["", "relative/path"] {
        let output = Command::new(env!("CARGO_BIN_EXE_dsh-quota"))
            .env("QUOTA_DATA_DIR", data)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(!output.status.success() && output.stdout.is_empty());
    }
}

#[test]
fn two_cores_writing_at_once_lose_nothing_and_see_each_other() {
    const EACH: u64 = 100;
    let folder = TempDir::new().unwrap();
    let data = folder.path().join("data");
    let mut cores = [Core::start(&data), Core::start(&data)];
    std::thread::scope(|scope| {
        for (index, core) in cores.iter_mut().enumerate() {
            scope.spawn(move || {
                for turn in 0..EACH {
                    assert_eq!(core.call("record", record())["source"], "api:a");
                    // Settings are shared the same way.
                    if turn % 10 == 0 {
                        core.call(
                            "limit.set",
                            json!({ "source": format!("api:{index}-{turn}"), "monthlyUsd": 1 }),
                        );
                    }
                }
            });
        }
    });
    for core in &mut cores {
        let spend = core.call("spend", json!({}));
        let sources = spend["sources"].as_array().unwrap();
        assert_eq!(sources.len(), 21, "one with traffic, ten limits from each");
        let traffic = sources
            .iter()
            .find(|source| source["source"] == "api:a")
            .unwrap();
        assert_eq!(
            traffic["spentThisMonth"],
            json!({ "usd": 2.0, "partial": false })
        );
    }
    // A limit set in one DSH window blocks in the other.
    cores[0].call("limit.set", json!({ "source": "api:a", "monthlyUsd": 2 }));
    assert_eq!(cores[1].call("record", record())["blocked"], true);
}

#[test]
fn a_core_killed_while_writing_loses_nothing_it_answered_for() {
    let folder = TempDir::new().unwrap();
    let data = folder.path().join("data");
    let mut survivor = Core::start(&data);
    let mut answered = 0;
    let mut sent = 0;
    for round in 0..8 {
        let mut core = Core::start(&data);
        for id in 0..40 {
            core.send(&json!({ "id": id, "method": "record", "params": record() }).to_string());
        }
        sent += 40;
        for _ in 0..=round {
            assert_eq!(core.answer()["ok"], true);
            answered += 1;
        }
        // SIGKILL, with requests still being written.
        core.process.kill().unwrap();
        core.process.wait().unwrap();
        // It answered for more than was read above, so ask the pipe how many.
        answered += (&mut core.output)
            .lines()
            .map_while(Result::ok)
            .filter(|line| line.ends_with('}'))
            .count() as u64;

        let counted = cents(&mut survivor);
        assert!(
            (answered..=sent).contains(&counted),
            "{answered} answered, {counted} counted, {sent} sent"
        );
        // The lock did not outlive the process, and the ledger still takes records.
        survivor.call("record", record());
        answered += 1;
        sent += 1;
        let after = cents(&mut survivor);
        assert!(
            after > counted && after <= counted + 2,
            "{counted} then {after}"
        );
        assert_eq!(cents(&mut Core::start(&data)), after);
    }
}

#[test]
fn a_damaged_line_is_reported_on_stderr() {
    let folder = TempDir::new().unwrap();
    let data = folder.path().join("data");
    Core::start(&data).call("record", record());
    let month = std::fs::read_dir(&data)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.extension().is_some_and(|kind| kind == "jsonl"));
    std::fs::OpenOptions::new()
        .append(true)
        .open(month.unwrap())
        .unwrap()
        .write_all(b"{\"day\":\n")
        .unwrap();

    let mut process = Command::new(env!("CARGO_BIN_EXE_dsh-quota"))
        .env("QUOTA_DATA_DIR", &data)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    process
        .stdin
        .take()
        .unwrap()
        .write_all(b"{\"id\":1,\"method\":\"spend\"}\n")
        .unwrap();
    let output = process.wait_with_output().unwrap();
    assert!(
        String::from_utf8(output.stderr)
            .unwrap()
            .contains("damaged line")
    );
    assert!(
        String::from_utf8(output.stdout)
            .unwrap()
            .contains(r#""usd":0.01"#)
    );
}

#[test]
fn a_disk_that_fills_up_during_a_write_leaves_nothing_behind() {
    let folder = TempDir::new().unwrap();
    let data = folder.path().join("data");
    // A largest file size stops a write halfway, as a full disk does.
    let mut limited = Command::new("/bin/sh");
    limited.args(["-c", r#"trap "" XFSZ; ulimit -f 4; exec "$0""#]);
    limited.arg(env!("CARGO_BIN_EXE_dsh-quota"));
    let mut full = Core::spawn(&mut limited, &data);
    let mut stored = 0;
    let refused = loop {
        full.send(&json!({ "id": 1, "method": "record", "params": record() }).to_string());
        let answer = full.answer();
        if answer["ok"] == false {
            break answer;
        }
        stored += 1;
        assert!(stored < 100, "the limit was never reached");
    };
    assert_eq!(refused["error"]["code"], "internal");
    assert!(stored > 0);
    assert_eq!(cents(&mut full), stored);

    let month = std::fs::read_dir(&data)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.extension().is_some_and(|kind| kind == "jsonl"))
        .unwrap();
    let text = std::fs::read_to_string(month).unwrap();
    assert!(text.ends_with('\n') && text.lines().count() as u64 == stored);
    // Sent again once there is room, it counts once.
    let mut roomy = Core::start(&data);
    roomy.call("record", record());
    assert_eq!(cents(&mut roomy), stored + 1);
}
