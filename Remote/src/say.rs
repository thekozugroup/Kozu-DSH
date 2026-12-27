//! Output for people. A reader may leave early, as in `dsh-remote status | head -3`.
//! `println!` would panic then, and a setup that is watched that way still has to finish.

/// Print one line.
macro_rules! say {
    ($($text:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stdout(), $($text)*);
    }};
}

/// Print part of a line, at once.
macro_rules! show {
    ($($text:tt)*) => {{
        use std::io::Write as _;
        let mut out = std::io::stdout();
        let _ = write!(out, $($text)*).and_then(|()| out.flush());
    }};
}

pub(crate) use {say, show};
