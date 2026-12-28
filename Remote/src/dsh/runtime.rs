//! Finds a DeepSeek Harness on this machine and starts it without a window.

use std::ffi::{OsStr, OsString};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result, bail};
use tokio::process::Command;

use crate::paths::home;
use crate::start::one_at_a_time;

/// The version this program was made for. Before it, DSH described projects in
/// a way that main computers no longer understand.
pub const DSH_VERSION: &str = "0.4.0-rc.1";
const APP_NAME: &str = "DeepSeek Harness.app";
/// The command line DSH ships inside its desktop app.
const APP_COMMAND: &str = "Contents/Resources/runtime/cli/bin/dsh";

/// A DSH command that can run without a window.
#[derive(Clone, Debug)]
pub struct Runtime {
    pub command: PathBuf,
    pub version: String,
}

/// Tells one installation of a command from the next.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Stamp {
    device: u64,
    file: u64,
    changed: SystemTime,
}

/// There is no DeepSeek Harness here, not even a broken one.
#[derive(Debug, thiserror::Error)]
#[error("DeepSeek Harness is not installed")]
pub struct NotInstalled;

/// The variables a person's shell would give a program.
pub type Environment = Vec<(OsString, OsString)>;

/// What one start of the headless host needs.
pub struct Launch<'a> {
    pub dsh_home: &'a Path,
    pub profile: &'a str,
    /// Composition rows that outrank everything stored in the profile.
    pub overlay: &'a Path,
    pub port: u16,
}

impl Runtime {
    /// Use `configured` (an app or a `dsh` command), or the installed app, or
    /// the copy in `private`, or a `dsh` command on `PATH`.
    pub async fn find(configured: Option<&Path>, private: &Path, environment: &Environment) -> Result<Self> {
        if let Some(path) = configured {
            let command = if path.extension() == Some(OsStr::new("app")) { path.join(APP_COMMAND) } else { path.to_owned() };
            return Self::check(command, environment).await;
        }
        let mut candidates = vec![PathBuf::from("/Applications").join(APP_NAME).join(APP_COMMAND)];
        candidates.push(home()?.join("Applications").join(APP_NAME).join(APP_COMMAND));
        candidates.push(private.to_owned());
        if let Some((_, path)) = environment.iter().find(|(name, _)| name == "PATH") {
            candidates.extend(std::env::split_paths(path).map(|folder| folder.join("dsh")));
        }
        Self::first_that_works(candidates, environment).await
    }

    /// An app that is being updated, or that is broken, must not hide a copy
    /// that works.
    async fn first_that_works(candidates: Vec<PathBuf>, environment: &Environment) -> Result<Self> {
        let mut problem = None;
        for command in candidates {
            if !command.is_file() {
                continue;
            }
            match Self::check(command, environment).await {
                Ok(runtime) => return Ok(runtime),
                Err(error) => problem = problem.or(Some(error)),
            }
        }
        Err(problem.unwrap_or_else(|| NotInstalled.into()))
    }

    async fn check(command: PathBuf, environment: &Environment) -> Result<Self> {
        let mut asked = Command::new(&command);
        asked.arg("--version").env_clear().envs(environment.iter().cloned()).stdin(Stdio::null()).kill_on_drop(true);
        let output = tokio::time::timeout(Duration::from_secs(30), one_at_a_time(|| asked.output()))
            .await
            .with_context(|| format!("{} does not answer", command.display()))?
            .with_context(|| format!("cannot run {}", command.display()))?;
        let text = String::from_utf8_lossy(&output.stdout);
        let version = text.split_whitespace().find(|word| word.starts_with(|first: char| first.is_ascii_digit()));
        let Some(version) = version.filter(|_| output.status.success()) else {
            bail!("{} did not report a version: {}", command.display(), String::from_utf8_lossy(&output.stderr).trim());
        };
        if numbers(version) < numbers(DSH_VERSION) {
            bail!("{} is version {version}, and dsh-remote needs {DSH_VERSION} or a later one", command.display());
        }
        Ok(Self { version: version.to_owned(), command })
    }

    pub fn stamp(&self) -> Option<Stamp> {
        let found = std::fs::metadata(&self.command).ok()?;
        Some(Stamp { device: found.dev(), file: found.ino(), changed: found.modified().ok()? })
    }

    /// A headless host that only this machine can reach.
    pub fn host(&self, launch: &Launch<'_>, environment: &Environment) -> Command {
        let mut command = Command::new(&self.command);
        command
            .args(["--profile", launch.profile, "--patch"])
            .arg(launch.overlay)
            .args(["--no-open", "--host", "127.0.0.1", "--port", &launch.port.to_string()])
            .env_clear()
            .envs(environment.iter().cloned())
            .env("DSH_HOME", launch.dsh_home)
            // Nobody at this device was asked, so nothing is reported from it.
            .env("DSH_TELEMETRY_DISABLED", "1");
        command
    }
}

/// Settings of another harness on this machine must not leak into ours.
fn is_harness_variable(name: &OsStr) -> bool {
    let name = name.to_string_lossy();
    name.starts_with("DSH_") || name.starts_with("ELECTRON_") || matches!(&*name, "NODE_OPTIONS" | "NODE_CHANNEL_FD" | "NODE_PATH")
}

/// The environment of a login shell, so threads find the same tools a person
/// does. A service starts with almost nothing on its `PATH`.
pub async fn login_environment() -> Result<Environment> {
    // Started from a terminal: this already is the person's environment.
    if std::env::var_os("TERM").is_some() {
        return Ok(own_environment());
    }
    ask_shell().await.map(without_harness)
}

/// What this process was given.
pub fn own_environment() -> Environment {
    without_harness(std::env::vars_os().collect())
}

fn without_harness(mut environment: Environment) -> Environment {
    environment.retain(|(name, _)| !is_harness_variable(name));
    environment
}

async fn ask_shell() -> Result<Environment> {
    const MARK: &str = "--dsh-remote-environment--";
    let shell =
        std::env::var_os("SHELL").filter(|shell| !shell.is_empty()).unwrap_or_else(|| if cfg!(target_os = "macos") { "/bin/zsh" } else { "/bin/sh" }.into());
    let mut asked = Command::new(&shell);
    asked
        .args(["-l", "-i", "-c"])
        // Profiles may print things; everything before the mark is theirs.
        .arg(format!("printf '%s\\0' '{MARK}'; exec /usr/bin/env -0"))
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        // An interactive shell would otherwise reach for our terminal.
        .process_group(0)
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(20), one_at_a_time(|| asked.output())).await.context("the login shell did not finish")??;
    let environment = parse_environment(&output.stdout, MARK.as_bytes());
    if !environment.iter().any(|(name, _)| name == "PATH") {
        bail!("{} printed no environment", Path::new(&shell).display());
    }
    Ok(environment)
}

/// The part of a version before any words like `rc`.
fn numbers(version: &str) -> Vec<u64> {
    version.split(['.', '-', '+']).take(3).map_while(|part| part.parse().ok()).collect()
}

fn parse_environment(output: &[u8], mark: &[u8]) -> Environment {
    use std::os::unix::ffi::OsStrExt;
    output
        .split(|byte| *byte == 0)
        .skip_while(|entry| !entry.ends_with(mark))
        .skip(1)
        .filter_map(|entry| {
            let at = entry.iter().position(|byte| *byte == b'=')?;
            Some((OsStr::from_bytes(&entry[..at]).to_owned(), OsStr::from_bytes(&entry[at + 1..]).to_owned()))
        })
        .collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn chatter_from_a_profile_is_not_a_variable() {
        let output = b"Welcome back! X=1\nMARK\0PATH=/bin:/opt/x\0MULTI=a\nb=c\0EMPTY=\0broken\0";
        let environment = parse_environment(output, b"MARK");
        let find = |name: &str| environment.iter().find(|(known, _)| known == name).map(|(_, value)| value.to_str().unwrap());
        assert_eq!(find("PATH"), Some("/bin:/opt/x"));
        assert_eq!(find("MULTI"), Some("a\nb=c"));
        assert_eq!(find("EMPTY"), Some(""));
        assert_eq!(environment.len(), 3);
    }

    #[tokio::test]
    async fn a_login_shell_reports_a_path() {
        let environment = ask_shell().await.unwrap();
        assert!(environment.iter().any(|(name, value)| name == "PATH" && !value.is_empty()));
    }

    #[tokio::test]
    async fn a_broken_copy_does_not_hide_one_that_works() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let program = |name: &str, script: &str| {
            let path = dir.path().join(name);
            std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        };
        let (broken, works, missing) = (program("broken", "echo damaged >&2; exit 1"), program("works", "echo dsh 1.2.3"), dir.path().join("missing"));
        let found = Runtime::first_that_works(vec![missing.clone(), broken.clone(), works], &Vec::new()).await.unwrap();
        assert_eq!(found.version, "1.2.3");
        let old = program("old", "echo dsh 0.3.9");
        let error = Runtime::first_that_works(vec![old], &Vec::new()).await.unwrap_err();
        assert!(error.to_string().ends_with("is version 0.3.9, and dsh-remote needs 0.4.0-rc.1 or a later one"), "{error:#}");
        let quiet = program("quiet", "true");
        let error = Runtime::find(Some(&quiet), &missing, &Vec::new()).await.unwrap_err();
        assert!(format!("{error:#}").contains("did not report a version"), "{error:#}");
        let error = Runtime::first_that_works(vec![broken], &Vec::new()).await.unwrap_err();
        assert!(error.to_string().contains("damaged"), "{error:#}");
        let error = Runtime::first_that_works(vec![missing], &Vec::new()).await.unwrap_err();
        assert!(error.is::<NotInstalled>());
    }

    #[tokio::test]
    async fn a_broken_command_is_named_in_the_error() {
        let missing = Path::new("/nonexistent/dsh");
        let error = Runtime::find(Some(missing), missing, &Vec::new()).await.unwrap_err();
        assert!(format!("{error:#}").contains("/nonexistent/dsh"));
    }
}
