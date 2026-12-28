//! Many programs that start at the same time. They have a process of their own,
//! because on a Mac they would also inherit what other tests just opened.

#![allow(clippy::unwrap_used)]

use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use dsh_remote::start::{one_at_a_time, output};

/// It takes luck to see it. Without `one_at_a_time`, this fails on about every
/// second run on a Mac.
#[test]
fn a_program_that_keeps_running_holds_up_no_other() {
    let lasting = Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        scope.spawn(|| {
            for _ in 0..400 {
                let program = one_at_a_time(|| Command::new("/bin/sleep").arg("6").spawn()).unwrap();
                lasting.lock().unwrap().push(program);
            }
        });
        for _ in 0..4 {
            scope.spawn(|| {
                for _ in 0..150 {
                    let start = Instant::now();
                    output(&mut Command::new("true")).unwrap();
                    assert!(start.elapsed() < Duration::from_secs(4), "it waited for another program");
                }
            });
        }
    });
    for mut program in lasting.into_inner().unwrap() {
        program.kill().unwrap();
        program.wait().unwrap();
    }
}
