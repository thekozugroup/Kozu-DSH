//! Run DeepSeek Harness projects on other machines and drive them from one app.

pub mod child;
pub mod cli;
pub mod config;
pub mod dsh;
pub mod hub;
pub mod identity;
pub mod log;
pub mod machine;
pub mod paths;
pub mod proto;
mod say;
pub mod start;
pub mod transport;
pub mod upstream;
