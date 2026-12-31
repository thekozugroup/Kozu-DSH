//! Runs another program with a limit on its time and on what it may say.

use std::collections::BTreeSet;
use std::io::{self, Read, Write};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use rustix::io::Errno;
use rustix::process::{Pid, Signal, kill_process_group, test_kill_process};

/// How much of what it says about a problem is kept.
const COMPLAINT: usize = 8 * 1024;
/// How long a program that has said everything gets to end.
const FAREWELL: Duration = Duration::from_secs(2);
/// How long the end of its complaint is waited for.
const COMPLAINING: Duration = Duration::from_millis(250);

#[derive(Clone, Copy, Debug)]
pub struct Limit {
    pub time: Duration,
    pub bytes: usize,
}

impl Limit {
    pub const fn new(seconds: u64, bytes: usize) -> Self {
        Self { time: Duration::from_secs(seconds), bytes }
    }
}

#[derive(Debug)]
pub struct Output {
    /// Missing when it was stopped.
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: String,
    /// It said more than it may, and the rest is missing.
    pub cut: bool,
    /// It took longer than it may.
    pub late: bool,
}

impl Output {
    pub fn success(&self) -> bool {
        self.code == Some(0) && !self.cut && !self.late
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).trim_end_matches(['\n', '\r']).to_owned()
    }
}

/// Run a program to its end. It gets a process group of its own, so that
/// stopping it also stops what it started, such as `ssh`.
pub fn run(command: &mut Command, input: Option<Vec<u8>>, limit: Limit) -> io::Result<Output> {
    let deadline = Instant::now() + limit.time;
    command
        .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let mut child = start(command)?;
    if let (Some(input), Some(mut pipe)) = (input, child.stdin.take()) {
        // A program that ends early closes this pipe, which is not a failure.
        thread::spawn(move || pipe.write_all(&input));
    }
    let said = child.stdout.take().map(|pipe| answer(pipe, limit.bytes));
    let complaint = child.stderr.take().map(complaint);

    let waited = said.map(|said| said.recv_timeout(limit.time));
    let late = matches!(waited, Some(Err(RecvTimeoutError::Timeout)));
    let (stdout, cut) = waited.and_then(Result::ok).unwrap_or_default();
    let code = if late || cut { None } else { ended(&mut child, deadline.max(Instant::now() + FAREWELL)) };
    if code.is_none() {
        stop(&mut child);
    }
    if let Some(running) = RUNNING.lock().unwrap_or_else(PoisonError::into_inner).as_mut() {
        running.remove(&child.id());
    }
    let stderr = complaint.map(|(text, end)| {
        // Not for ever: a shared `ssh` connection stays, and keeps this pipe open.
        if code != Some(0) {
            let _ = end.recv_timeout(COMPLAINING);
        }
        String::from_utf8_lossy(&text.lock().unwrap_or_else(PoisonError::into_inner)).trim().to_owned()
    });
    Ok(Output { code, stdout, stderr: stderr.unwrap_or_default(), cut, late })
}

/// The programs that run right now. Nothing once this one ends, because then no other may start.
static RUNNING: Mutex<Option<BTreeSet<u32>>> = Mutex::new(Some(BTreeSet::new()));

/// Only one at a time. macOS cannot make a pipe that is private from the first
/// moment on: a program that starts in this moment gets it too, and whoever
/// reads from the pipe then waits for an end that does not come.
fn start(command: &mut Command) -> io::Result<Child> {
    let mut running = RUNNING.lock().unwrap_or_else(PoisonError::into_inner);
    let running = running.as_mut().ok_or(io::ErrorKind::Interrupted)?;
    let child = command.spawn()?;
    running.insert(child.id());
    Ok(child)
}

/// Stop every program that still runs. Nobody would wait for its answer any more.
pub fn stop_all() {
    let running = RUNNING.lock().unwrap_or_else(PoisonError::into_inner).take();
    running.into_iter().flatten().for_each(stop_group);
}

/// Whether the program with this number has ended.
pub fn has_ended(program: i32) -> bool {
    Pid::from_raw(program).is_some_and(|program| test_kill_process(program) == Err(Errno::SRCH))
}

fn answer(pipe: impl Read + Send + 'static, most: usize) -> Receiver<(Vec<u8>, bool)> {
    let (done, answer) = channel();
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let read = pipe.take(most as u64 + 1).read_to_end(&mut bytes);
        let cut = read.is_err() || bytes.len() > most;
        bytes.truncate(most);
        let _ = done.send((bytes, cut));
    });
    answer
}

/// What it says about a problem so far, and a message once that is all.
fn complaint(mut pipe: impl Read + Send + 'static) -> (Arc<Mutex<Vec<u8>>>, Receiver<()>) {
    let text = Arc::new(Mutex::new(Vec::new()));
    let kept = Arc::clone(&text);
    let (done, end) = channel();
    thread::spawn(move || {
        let mut chunk = [0; 1024];
        while let Ok(length @ 1..) = pipe.read(&mut chunk) {
            let mut kept = kept.lock().unwrap_or_else(PoisonError::into_inner);
            let room = COMPLAINT.saturating_sub(kept.len());
            kept.extend_from_slice(&chunk[..length.min(room)]);
        }
        let _ = done.send(());
    });
    (text, end)
}

fn ended(child: &mut Child, deadline: Instant) -> Option<i32> {
    let mut pause = Duration::from_micros(200);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.code(),
            Ok(None) if Instant::now() < deadline => thread::sleep(pause),
            _ => return None,
        }
        pause = (pause * 2).min(Duration::from_millis(20));
    }
}

fn stop_group(program: u32) {
    if let Some(group) = i32::try_from(program).ok().and_then(Pid::from_raw) {
        let _ = kill_process_group(group, Signal::KILL);
    }
}

fn stop(child: &mut Child) {
    stop_group(child.id());
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn shell(script: &str, limit: Limit) -> Output {
        run(Command::new("/bin/sh").args(["-c", script]), None, limit).unwrap()
    }

    #[test]
    fn it_answers_and_complains() {
        let output = shell("echo yes; echo no >&2; exit 3", Limit::new(5, 100));
        assert_eq!((output.text().as_str(), output.stderr.as_str(), output.code), ("yes", "no", Some(3)));
        assert!(!output.success());
    }

    #[test]
    fn a_complaint_is_heard_to_its_end_also_when_the_computer_is_busy() {
        thread::scope(|scope| {
            for _ in 0..40 {
                scope.spawn(|| {
                    let output =
                        shell("printf 'fatal: ' >&2; printf 'no such thing' >&2; exit 128", Limit::new(20, 100));
                    assert_eq!(output.stderr, "fatal: no such thing");
                });
            }
        });
    }

    #[test]
    fn it_reads_its_input() {
        let output = run(&mut Command::new("cat"), Some(b"a\0b".to_vec()), Limit::new(5, 100)).unwrap();
        assert!(output.success());
        assert_eq!(output.stdout, b"a\0b");
    }

    #[test]
    fn a_slow_program_is_stopped_with_everything_it_started() {
        let folder = tempfile::tempdir().unwrap();
        let mark = folder.path().join("mark");
        let started = Instant::now();
        let limit = Limit { time: Duration::from_millis(150), bytes: 100 };
        let output = shell(&format!("(sleep 1; touch {}) & sleep 30", mark.display()), limit);
        assert!(output.late && !output.success());
        assert!(started.elapsed() < Duration::from_secs(5));
        thread::sleep(Duration::from_millis(1200));
        assert!(!mark.exists(), "the program it started is still running");
    }

    #[test]
    fn a_talkative_program_is_cut_off() {
        let output = shell("while :; do echo again; done", Limit::new(20, 1000));
        assert!(output.cut && !output.success());
        assert_eq!(output.stdout.len(), 1000);
    }

    #[test]
    fn a_program_left_behind_does_not_hold_up_the_answer() {
        let started = Instant::now();
        // As a shared `ssh` connection does: it keeps the pipe for problems open.
        let output = shell("(sleep 3 >/dev/null) & echo done", Limit::new(20, 100));
        assert_eq!(output.text(), "done");
        let output = shell("(sleep 3 >/dev/null) & echo no >&2; exit 1", Limit::new(20, 100));
        assert_eq!(output.stderr, "no");
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
