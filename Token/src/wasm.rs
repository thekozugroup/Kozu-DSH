//! The engine as WebAssembly. The caller asks for room, writes UTF-8 into it,
//! starts a job and reads the answer.

use std::sync::{Mutex, MutexGuard, PoisonError};

static INPUT: Mutex<Vec<u8>> = Mutex::new(Vec::new());
static ANSWER: Mutex<String> = Mutex::new(String::new());

fn open<T>(place: &Mutex<T>) -> MutexGuard<'_, T> {
    place.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The place for an input of so many bytes.
#[unsafe(no_mangle)]
pub extern "C" fn room(bytes: usize) -> *mut u8 {
    let mut input = open(&INPUT);
    *input = vec![0; bytes];
    input.as_mut_ptr()
}

/// The place of the last answer.
#[unsafe(no_mangle)]
pub extern "C" fn answer() -> *const u8 {
    open(&ANSWER).as_ptr()
}

/// Spells an output shorter. The input is the command, so many bytes long, and
/// then the output. A budget of 0 means that nothing may be left out. Returns
/// the length of the answer, 0 where there is none. Its first line has the
/// tokens before and after, what is left out, and after a tab how the lines of
/// the output look, if those of the text look different.
#[unsafe(no_mangle)]
pub extern "C" fn shorten(command: usize, budget: usize) -> usize {
    let input = std::mem::take(&mut *open(&INPUT));
    let (command, output) = input.split_at(command.min(input.len()));
    let short = crate::shorten(&String::from_utf8_lossy(output), &String::from_utf8_lossy(command), (budget > 0).then_some(budget));
    set_answer(
        short.map_or(String::new(), |short| format!("{} {} {}\t{}\n{}", short.before, short.after, short.left_out.join("; "), short.printed, short.text)),
    )
}

/// The estimated tokens of the input.
#[unsafe(no_mangle)]
pub extern "C" fn count() -> usize {
    crate::tokens::count(&String::from_utf8_lossy(&open(&INPUT)))
}

fn set_answer(answer: String) -> usize {
    let length = answer.len();
    *open(&ANSWER) = answer;
    length
}
