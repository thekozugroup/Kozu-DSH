//! Puts dsh-remote on this device for good: the program, and a DSH of its own
//! when there is none.

use std::ffi::OsStr;
use std::io::ErrorKind;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};
use sha2::{Digest, Sha256};

use crate::child::layout::Layout;
use crate::child::login::Service;
use crate::child::outside;
use crate::dsh::runtime::DSH_VERSION;
use crate::paths::{home, private_dir, remove_tree, write_atomic};
use crate::say::say;
use crate::start::{one_at_a_time, output};

/// What the DSH of this version runs on.
const NODE_VERSION: &str = "24.22.3";
/// SHA-256 of nodejs.org's archives of that version.
const NODE_ARCHIVES: [(&str, &str, &str, &str); 4] = [
    ("macos", "aarch64", "darwin-arm64", "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd"),
    ("macos", "x86_64", "darwin-x64", "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7"),
    ("linux", "aarch64", "linux-arm64", "261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8"),
    ("linux", "x86_64", "linux-x64", "061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2"),
];

/// What an install needs: the downloads, npm's copy of them, and an earlier DSH
/// that stays until the new one is complete.
const ROOM: u64 = 2_000_000_000;

/// The running program, on its way to where it stays. It is read at the start:
/// what fetched it may delete it as soon as the service stops.
pub struct Program {
    target: PathBuf,
    /// Nothing if it runs from there already.
    bytes: Option<Vec<u8>>,
}

impl Program {
    pub fn running() -> Result<Self> {
        Self::read(&std::env::current_exe()?.canonicalize()?, program()?)
    }

    fn read(current: &Path, target: PathBuf) -> Result<Self> {
        let is_there = is_same(&target, current);
        let bytes = (!is_there).then(|| std::fs::read(current).with_context(|| format!("cannot read {}", current.display()))).transpose()?;
        Ok(Self { target, bytes })
    }

    /// Put it where it stays, and return that place.
    pub fn install(self) -> Result<PathBuf> {
        if let Some(bytes) = self.bytes {
            let folder = self.target.parent().context("the program has no folder")?;
            std::fs::create_dir_all(folder).with_context(|| format!("cannot create {}", folder.display()))?;
            // A new file each time: macOS kills a program whose file changes under it.
            write_atomic(&self.target, &bytes, 0o755)?;
        }
        Ok(self.target)
    }
}

/// Where the program is installed.
pub fn program() -> Result<PathBuf> {
    Ok(home()?.join(".local/bin/dsh-remote"))
}

fn is_same(program: &Path, other: &Path) -> bool {
    program.canonicalize().is_ok_and(|program| program == other)
}

/// The installed program, if it is newer than the running one. A main computer
/// with an older plugin must not set this device back.
pub fn newer_program() -> Result<Option<PathBuf>> {
    let installed = program()?;
    if !installed.is_file() || is_same(&installed, &std::env::current_exe()?.canonicalize()?) {
        return Ok(None);
    }
    Ok((version_of(&installed) > version(env!("CARGO_PKG_VERSION"))).then_some(installed))
}

fn version_of(program: &Path) -> Option<[u64; 3]> {
    let output = output(Command::new(program).arg("--version")).ok()?;
    version(String::from_utf8_lossy(&output.stdout).split_whitespace().last()?)
}

/// Whether a dsh-remote of this version is older than the running one.
pub fn is_older(other: &str) -> bool {
    version(other) < version(env!("CARGO_PKG_VERSION"))
}

/// Let the program in `file`, which a main computer sent, set this device up
/// again. It waits until no thread works, and then ends the service that called
/// this. So this returns only if something is wrong.
pub async fn hand_over_to(file: &Path, projects_root: &Path) -> Result<()> {
    if !Service::new()?.is_some_and(|service| service.is_loaded()) {
        bail!("this device does not start dsh-remote by itself, so nobody can replace it from afar");
    }
    if firewall_is_on() {
        bail!("the firewall there is on, and macOS asks on the screen of that Mac before a new program may take connections");
    }
    if is_on_another_disk(projects_root) {
        bail!("the projects folder there is on another disk, and macOS asks on the screen of that Mac before a new program may use it");
    }
    if version_of(file).context("the new program does not run on this device")? <= version(env!("CARGO_PKG_VERSION")).context("no version")? {
        bail!("the new program is not newer");
    }
    let mut setup = tokio::process::Command::new(file);
    setup.args(["setup", "--yes", "--when-idle"]).env(outside::VARIABLE, outside::INSIDE);
    setup.stdin(Stdio::null()).kill_on_drop(true);
    let output = one_at_a_time(|| setup.output()).await?;
    let said = String::from_utf8_lossy(&output.stdout);
    let reason = said.lines().rfind(|line| !line.trim().is_empty()).unwrap_or("it ended without a word");
    bail!("{}", reason.strip_prefix("dsh-remote: ").unwrap_or(reason))
}

/// It knows a program by its content, unless a company signed it.
fn firewall_is_on() -> bool {
    let asked = output(Command::new("/usr/libexec/ApplicationFirewall/socketfilterfw").arg("--getglobalstate"));
    asked.is_ok_and(|output| !String::from_utf8_lossy(&output.stdout).contains("disabled"))
}

/// macOS guards external and network disks, and knows a program the same way.
fn is_on_another_disk(path: &Path) -> bool {
    let disk = |path: &Path| path.metadata().map(|metadata| metadata.dev()).ok();
    cfg!(target_os = "macos") && disk(path) != home().ok().and_then(|home| disk(&home))
}

fn version(text: &str) -> Option<[u64; 3]> {
    let mut parts = text.split('-').next()?.split('.').map(str::parse);
    Some([parts.next()?.ok()?, parts.next()?.ok()?, parts.next()?.ok()?])
}

/// Whether a person at this device can run `dsh-remote` by its name.
pub fn is_on_path(path: Option<&OsStr>) -> bool {
    let Ok(program) = program() else { return false };
    path.is_some_and(|path| std::env::split_paths(path).any(|folder| Some(folder.as_path()) == program.parent()))
}

/// What a person types to run this program.
pub fn command_name() -> &'static str {
    if is_on_path(std::env::var_os("PATH").as_deref()) { "dsh-remote" } else { "~/.local/bin/dsh-remote" }
}

/// Install a DSH that only this program uses, or replace it. `ready` runs right before an earlier one goes: a service may still
/// use it.
pub fn install_dsh(layout: &Layout, ready: impl FnOnce() -> Result<()>) -> Result<()> {
    let (_, _, platform, digest) = NODE_ARCHIVES
        .iter()
        .find(|(system, arch, ..)| *system == std::env::consts::OS && *arch == std::env::consts::ARCH)
        .context("there is no DSH for this kind of machine")?;
    clear_leftovers(layout)?;
    let free = rustix::fs::statvfs(&layout.cache).map_or(u64::MAX, |disk| disk.f_bavail * disk.f_frsize);
    if free < ROOM {
        bail!("there is too little room on this device: DeepSeek Harness needs {} GB while it is installed", ROOM / 1_000_000_000);
    }
    // Built next to the final place, so a broken download never replaces a working one.
    let (fresh, old) = beside(layout);
    let built = build_dsh(&fresh, platform, digest).and_then(|()| ready());
    if built.is_err() {
        let _ = remove_tree(&fresh);
        return built;
    }
    if layout.runtime.exists() {
        std::fs::rename(&layout.runtime, &old)?;
    }
    std::fs::rename(&fresh, &layout.runtime)?;
    remove_tree(&old)
}

/// Where a new runtime is built, and where an earlier one waits for its end.
fn beside(layout: &Layout) -> (PathBuf, PathBuf) {
    (layout.runtime.with_extension("new"), layout.runtime.with_extension("old"))
}

/// Delete what an install that was cut off left behind.
pub fn clear_leftovers(layout: &Layout) -> Result<()> {
    let (fresh, old) = beside(layout);
    remove_tree(&fresh)?;
    remove_tree(&old)
}

fn build_dsh(fresh: &Path, platform: &str, digest: &str) -> Result<()> {
    private_dir(fresh)?;
    let archive = fresh.join("node.tar.gz");
    let name = format!("node-v{NODE_VERSION}-{platform}");
    say!("Downloading Node.js {NODE_VERSION}…");
    download(&format!("https://nodejs.org/dist/v{NODE_VERSION}/{name}.tar.gz"), &archive)?;
    let actual = data_encoding::HEXLOWER.encode(&Sha256::digest(std::fs::read(&archive)?));
    if actual != digest {
        bail!("the Node.js download is not what nodejs.org published; nothing was installed");
    }
    execute(Command::new("tar").arg("-xzf").arg(&archive).arg("-C").arg(fresh))?;
    std::fs::rename(fresh.join(&name), fresh.join("node"))?;
    std::fs::remove_file(&archive)?;

    let node = fresh.join("node/bin/node");
    execute(Command::new(&node).arg("--version").stdout(Stdio::null()))
        .context("Node.js does not run here. On Linux, DeepSeek Harness needs a 64-bit system with glibc 2.28 or later")?;
    say!("Installing DeepSeek Harness {DSH_VERSION}…");
    let downloads = fresh.join("downloads");
    execute(
        Command::new(&node)
            .arg(fresh.join("node/lib/node_modules/npm/bin/npm-cli.js"))
            .args(["install", "--no-audit", "--no-fund", "--loglevel=error", "--prefix"])
            .arg(fresh)
            .arg(format!("@deepseek-ai/dsh@{DSH_VERSION}"))
            // Its install scripts look for `node` on the path.
            .env("PATH", format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", fresh.join("node/bin").display()))
            .env("npm_config_cache", &downloads),
    )?;
    remove_tree(&downloads)?;
    write_atomic(
        &fresh.join("dsh"),
        b"#!/bin/sh\nhere=$(cd \"$(dirname \"$0\")\" && pwd)\nexec \"$here/node/bin/node\" \"$here/node_modules/@deepseek-ai/dsh/lib/bin.js\" \"$@\"\n",
        0o755,
    )
}

/// Some Linux systems come with only one of the two programs, and a `curl` from
/// Ubuntu's snap store may not write into a hidden folder.
fn download(address: &str, file: &Path) -> Result<()> {
    let with = |program: &str, options: &[&str]| execute(Command::new(program).args(options).arg(file).arg(address));
    let is_missing = |error: &anyhow::Error| error.downcast_ref::<std::io::Error>().is_some_and(|error| error.kind() == ErrorKind::NotFound);
    with("curl", &["-fsSL", "--retry", "3", "-o"])
        .or_else(|error| with("wget", &["-q", "--no-hsts", "-t", "3", "-T", "30", "-O"]).map_err(|other| if is_missing(&error) { other } else { error }))
}

fn execute(command: &mut Command) -> Result<()> {
    let name = command.get_program().to_string_lossy().into_owned();
    let output = command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).output().with_context(|| format!("cannot run {name}"))?;
    if !output.status.success() {
        let said = String::from_utf8_lossy(&output.stderr);
        bail!("{name} failed ({}): {}", output.status, said.split_whitespace().collect::<Vec<_>>().join(" "));
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_program_is_installed_after_its_download_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let (fetched, target) = (dir.path().join("fetched"), dir.path().join("bin/dsh-remote"));
        std::fs::write(&fetched, "new").unwrap();
        let program = Program::read(&fetched, target.clone()).unwrap();
        std::fs::remove_file(&fetched).unwrap();
        assert_eq!(program.install().unwrap(), target);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "new");
        // Nothing to do for the one that is there.
        assert!(Program::read(&target.canonicalize().unwrap(), target).unwrap().bytes.is_none());
    }

    #[test]
    fn versions_are_compared_as_numbers() {
        assert!(version("0.10.0") > version("0.9.1"));
        assert_eq!(version("1.2.3-rc.1"), Some([1, 2, 3]));
        assert!(version("nonsense") < version("0.0.1"), "whatever that is, it is not newer");
    }

    #[test]
    fn the_program_is_found_on_a_path() {
        let folder = program().unwrap().parent().unwrap().to_owned();
        let path = std::env::join_paths(["/bin".into(), folder]).unwrap();
        assert!(is_on_path(Some(&path)));
        assert!(!is_on_path(Some(OsStr::new("/bin:/usr/bin"))) && !is_on_path(None));
    }
}
