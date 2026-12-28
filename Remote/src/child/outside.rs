//! Commands that restart or remove the service while they run inside it, in a
//! terminal or a thread of this device. The service first ends all it started,
//! so such a command would stop halfway and leave the device without a
//! service, out of reach for the person who typed it from afar.

use std::io::{Read, Write};
use std::os::fd::{AsFd, BorrowedFd};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Context, Result};
use rustix::event::{PollFd, PollFlags, poll};
use rustix::process::{Signal, kill_current_process_group, setsid};

/// Set for every program that the service starts, and for its descendants. DSH
/// keeps names that begin with DSH_ to itself.
pub const VARIABLE: &str = "INSIDE_DSH_REMOTE";
pub const INSIDE: &str = "yes";
const LEAVING: &str = "leaving";
const OUTSIDE: &str = "no";

/// Whether nothing stops this process any more.
static ALONE: AtomicBool = AtomicBool::new(false);

/// Go on in a process that the service knows nothing of, if it knows this one.
/// This one then only shows what the other says, and does not return.
pub fn leave() -> Result<()> {
    match std::env::var(VARIABLE).as_deref() {
        Ok(INSIDE) => {}
        Ok(LEAVING) => {
            // Ends at once, so the next one has no parent that the service knows.
            again(OUTSIDE)?.spawn()?;
            std::process::exit(0);
        }
        Ok(OUTSIDE) => {
            // Away from the terminal as well, which closes.
            setsid()?;
            std::thread::spawn(|| {
                wait_for_the_reader_to_leave(std::io::stdout().as_fd());
                if !is_alone() {
                    let _ = kill_current_process_group(Signal::TERM);
                }
            });
            return Ok(());
        }
        _ => return Ok(()),
    }
    let (mut heard, voice) = std::io::pipe()?;
    let mut leaving = again(LEAVING)?.stdout(voice.try_clone()?).stderr(voice).spawn()?;
    let mut out = std::io::stdout();
    let mut some = [0u8; 4096];
    loop {
        let length = heard.read(&mut some)?;
        if length == 0 {
            break;
        }
        let _ = out.write_all(&some[..length]).and_then(|()| out.flush());
    }
    let _ = leaving.wait();
    // The service would have ended this one if the other had come that far.
    std::process::exit(1);
}

/// This command once more.
fn again(stage: &str) -> Result<Command> {
    let program = std::env::current_exe()?;
    let mut command = Command::new(&program);
    if stage == OUTSIDE && cfg!(target_os = "linux") {
        // systemd ends all that the service or a terminal of DSH ever started,
        // unless it knows it as something of its own.
        command = Command::new("systemd-run");
        command.args(["--user", "--scope", "--quiet", "--collect", "--"]).arg(program);
    }
    command.args(std::env::args_os().skip(1)).env(VARIABLE, stage);
    Ok(command)
}

/// Whether this process went on outside for a terminal or a thread of this device.
pub fn is_outside() -> bool {
    std::env::var(VARIABLE).as_deref() == Ok(OUTSIDE)
}

/// Whether the goodbye is said. Nobody sees what this process says after it.
pub fn is_alone() -> bool {
    ALONE.load(Ordering::SeqCst)
}

/// Returns once nobody reads from the pipe any more that `voice` writes to.
fn wait_for_the_reader_to_leave(voice: BorrowedFd) {
    // Other systems tell it in any case, but macOS only if it is asked for.
    let mut end = [PollFd::from_borrowed_fd(voice, PollFlags::HUP)];
    while !matches!(poll(&mut end, None), Ok(1..)) {}
}

/// The last words before anything changes and the service ends. From here on
/// this goes through to its end, unless nobody is there any more.
pub fn say_goodbye() -> Result<()> {
    if !is_outside() || ALONE.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let mut out = std::io::stdout();
    writeln!(out, "This terminal belongs to dsh-remote, which stops now. The rest happens without it.")
        .and_then(|()| out.flush())
        .context("stopped before anything changed")
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn it_notices_that_nobody_reads_any_more() {
        let (mut heard, mut voice) = std::io::pipe().unwrap();
        let (left, has_left) = std::sync::mpsc::channel();
        let watched = voice.try_clone().unwrap();
        std::thread::spawn(move || {
            wait_for_the_reader_to_leave(watched.as_fd());
            left.send(()).unwrap();
        });
        voice.write_all(b"a word").unwrap();
        assert!(has_left.recv_timeout(Duration::from_millis(200)).is_err(), "somebody still reads");
        heard.read_exact(&mut [0; 6]).unwrap();
        assert!(has_left.recv_timeout(Duration::from_millis(200)).is_err(), "even if there is nothing to read");
        drop(heard);
        has_left.recv_timeout(Duration::from_secs(5)).unwrap();
    }
}
