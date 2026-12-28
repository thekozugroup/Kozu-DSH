//! Starts other programs so that none of them holds up another.

use std::io::Result;
use std::process::{Command, Output, Stdio};
use std::sync::{Mutex, PoisonError};

/// Let no other program start while `start` does. macOS cannot make a pipe that
/// is private from the first moment on: a program that starts in this moment
/// inherits it. If that program keeps running, as DSH does, whoever reads from
/// the pipe waits for an end that does not come.
///
/// Tokio's `Command::output` starts the program right when it is called.
pub fn one_at_a_time<T>(start: impl FnOnce() -> T) -> T {
    static STARTING: Mutex<()> = Mutex::new(());
    let _one = STARTING.lock().unwrap_or_else(PoisonError::into_inner);
    start()
}

/// Everything a program says until it ends.
pub fn output(command: &mut Command) -> Result<Output> {
    one_at_a_time(|| command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn())?.wait_with_output()
}
