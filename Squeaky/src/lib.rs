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
mod scratch;
mod server;
mod trash;
mod walk;

pub use core::{Core, Places};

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
