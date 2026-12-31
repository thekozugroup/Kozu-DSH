//! The engine of Squeaky.
#![forbid(unsafe_code)]

mod busy;
mod caches;
mod command;
mod core;
mod delete;
mod git;
mod guard;
mod names;
mod project;
mod removal;
mod report;
mod scratch;
mod server;
mod trash;
mod walk;

pub use command::stop_all;
pub use core::{Core, Places};

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

/// Why a request failed: a code for the page, and a sentence.
#[derive(Clone, Debug, Serialize)]
pub struct Failure {
    pub code: &'static str,
    pub message: String,
}

pub type Result<T> = std::result::Result<T, Failure>;

impl Failure {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

impl From<std::io::Error> for Failure {
    fn from(error: std::io::Error) -> Self {
        Self::new("internal", error.to_string())
    }
}

/// In epoch milliseconds.
fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| i64::try_from(time.as_millis()).unwrap_or(i64::MAX))
}

/// A path for the page, which can only show what is Unicode.
fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
