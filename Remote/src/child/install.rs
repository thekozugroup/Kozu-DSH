//! Puts dsh-remote on this device for good: the program, a service that starts
//! at login, and a DSH of its own when there is none.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use sha2::{Digest, Sha256};

use crate::child::layout::Layout;
use crate::child::outside;
use crate::paths::{HOME_ENV, home, private_dir, remove_tree, write_atomic, write_private};
use crate::say::say;

/// The DSH this version was made for.
pub const DSH_VERSION: &str = "0.3.0-rc.5";
const NODE_VERSION: &str = "24.22.3";
/// SHA-256 of nodejs.org's archives of that version.
const NODE_ARCHIVES: [(&str, &str, &str, &str); 4] = [
    ("macos", "aarch64", "darwin-arm64", "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd"),
    ("macos", "x86_64", "darwin-x64", "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7"),
    ("linux", "aarch64", "linux-arm64", "261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8"),
    ("linux", "x86_64", "linux-x64", "061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2"),
];

const LABEL: &str = "kozu.dsh-remote";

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
    let output = Command::new(&installed).arg("--version").stdin(Stdio::null()).output();
    let theirs = output.ok().and_then(|output| version(String::from_utf8_lossy(&output.stdout).split_whitespace().last()?));
    Ok((theirs > version(env!("CARGO_PKG_VERSION"))).then_some(installed))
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

/// The login service of this device.
pub struct Service {
    plist: PathBuf,
    domain: String,
}

impl Service {
    /// Nothing on systems where this program cannot set one up.
    pub fn new() -> Result<Option<Self>> {
        if !cfg!(target_os = "macos") {
            return Ok(None);
        }
        Ok(Some(Self {
            plist: home()?.join("Library/LaunchAgents").join(format!("{LABEL}.plist")),
            domain: format!("gui/{}", rustix::process::getuid().as_raw()),
        }))
    }

    pub fn is_installed(&self) -> bool {
        self.plist.is_file()
    }

    pub fn is_loaded(&self) -> bool {
        self.launchctl(&["print", &self.target()]).is_ok()
    }

    fn target(&self) -> String {
        format!("{}/{LABEL}", self.domain)
    }

    /// Start `program` now and at every login, replacing an earlier version.
    pub fn install(&self, program: &Path, logs: &Path) -> Result<()> {
        let folder = self.plist.parent().context("the service has no folder")?;
        std::fs::create_dir_all(folder)?;
        private_dir(logs)?;
        self.stop()?;
        write_private(&self.plist, plist(program, logs, std::env::var(HOME_ENV).ok().as_deref()).as_bytes())?;
        // launchd may still be putting the earlier one away.
        let mut last = None;
        for _ in 0..20 {
            match self.launchctl(&["bootstrap", &self.domain, &self.plist.to_string_lossy()]) {
                Ok(()) => return Ok(()),
                Err(error) => last = Some(error),
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        Err(last.unwrap_or_else(|| anyhow::anyhow!("launchd did not answer"))).context("cannot start the service. Is someone logged in on this Mac's screen?")
    }

    /// Stop the service until the next login. Running threads are saved first.
    pub fn stop(&self) -> Result<()> {
        if !self.is_loaded() {
            return Ok(());
        }
        outside::say_goodbye()?;
        // Fails while launchd waits for the service to end, which is fine.
        let _ = self.launchctl(&["bootout", &self.target()]);
        for _ in 0..120 {
            if !self.is_loaded() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        bail!("the service did not stop")
    }

    pub fn start(&self) -> Result<()> {
        if !self.is_installed() {
            bail!("the service is not installed. Run: {} setup", command_name());
        }
        if self.is_loaded() {
            return self.launchctl(&["kickstart", &self.target()]);
        }
        self.launchctl(&["bootstrap", &self.domain, &self.plist.to_string_lossy()])
    }

    pub fn remove(&self) -> Result<()> {
        self.stop()?;
        match std::fs::remove_file(&self.plist) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error).context("cannot remove the service"),
            _ => Ok(()),
        }
    }

    fn launchctl(&self, arguments: &[&str]) -> Result<()> {
        let output = Command::new("/bin/launchctl").args(arguments).stdin(Stdio::null()).output()?;
        if !output.status.success() {
            bail!("launchctl {}: {}", arguments[0], String::from_utf8_lossy(&output.stderr).trim());
        }
        Ok(())
    }
}

fn plist(program: &Path, logs: &Path, state: Option<&str>) -> String {
    let text = |value: &str| value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let path = |value: &Path| text(&value.to_string_lossy());
    let environment = state.map_or_else(String::new, |state| {
        format!("  <key>EnvironmentVariables</key>\n  <dict>\n    <key>{HOME_ENV}</key>\n    <string>{}</string>\n  </dict>\n", text(state))
    });
    // Interactive: macOS slows background services down, and with them every
    // build a thread starts. The file limit is for the same builds; launchd's
    // own is 256.
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{program}</string>
    <string>serve</string>
  </array>
{environment}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>ExitTimeOut</key>
  <integer>25</integer>
  <key>SoftResourceLimits</key>
  <dict>
    <key>NumberOfFiles</key>
    <integer>65536</integer>
  </dict>
  <key>HardResourceLimits</key>
  <dict>
    <key>NumberOfFiles</key>
    <integer>65536</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>{errors}</string>
</dict>
</plist>
"#,
        program = path(program),
        errors = path(&logs.join("launchd.log")),
    )
}

/// Install a DSH that only this program uses, or replace it. Needs about
/// 700 MB. `ready` runs right before an earlier one goes: a service may still
/// use it.
pub fn install_dsh(layout: &Layout, ready: impl FnOnce() -> Result<()>) -> Result<()> {
    let (_, _, platform, digest) = NODE_ARCHIVES
        .iter()
        .find(|(system, arch, ..)| *system == std::env::consts::OS && *arch == std::env::consts::ARCH)
        .context("there is no DSH for this kind of machine")?;
    clear_leftovers(layout)?;
    // Built next to the final place, so a broken download never replaces a working one.
    let (fresh, old) = beside(layout);
    let built = build_dsh(layout, &fresh, platform, digest).and_then(|()| ready());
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

fn build_dsh(layout: &Layout, fresh: &Path, platform: &str, digest: &str) -> Result<()> {
    private_dir(fresh)?;
    let archive = fresh.join("node.tar.gz");
    let name = format!("node-v{NODE_VERSION}-{platform}");
    say!("Downloading Node.js {NODE_VERSION}…");
    execute(Command::new("curl").args(["-fsSL", "--retry", "3", "-o"]).arg(&archive).arg(format!("https://nodejs.org/dist/v{NODE_VERSION}/{name}.tar.gz")))?;
    let actual = data_encoding::HEXLOWER.encode(&Sha256::digest(std::fs::read(&archive)?));
    if actual != digest {
        bail!("the Node.js download is not what nodejs.org published; nothing was installed");
    }
    execute(Command::new("tar").arg("-xzf").arg(&archive).arg("-C").arg(fresh))?;
    std::fs::rename(fresh.join(&name), fresh.join("node"))?;
    std::fs::remove_file(&archive)?;

    say!("Installing DeepSeek Harness {DSH_VERSION}…");
    let node = fresh.join("node/bin/node");
    execute(
        Command::new(&node)
            .arg(fresh.join("node/lib/node_modules/npm/bin/npm-cli.js"))
            .args(["install", "--no-audit", "--no-fund", "--loglevel=error", "--prefix"])
            .arg(fresh)
            .arg(format!("@deepseek-ai/dsh@{DSH_VERSION}"))
            // Its install scripts look for `node` on the path.
            .env("PATH", format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", fresh.join("node/bin").display()))
            .env("npm_config_cache", layout.cache.join("npm")),
    )?;
    write_atomic(
        &fresh.join("dsh"),
        b"#!/bin/sh\nhere=$(cd \"$(dirname \"$0\")\" && pwd)\nexec \"$here/node/bin/node\" \"$here/node_modules/@deepseek-ai/dsh/lib/bin.js\" \"$@\"\n",
        0o755,
    )
}

fn execute(command: &mut Command) -> Result<()> {
    let name = command.get_program().to_string_lossy().into_owned();
    let status = command.stdin(Stdio::null()).status().with_context(|| format!("cannot run {name}"))?;
    if !status.success() {
        bail!("{name} failed ({status})");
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

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_accepts_the_service_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("service.plist");
        std::fs::write(&file, plist(Path::new("/a & b/<c>"), Path::new("/logs"), Some("/state & more"))).unwrap();
        let checked = Command::new("/usr/bin/plutil").arg("-lint").arg(&file).output().unwrap();
        assert!(checked.status.success(), "{}", String::from_utf8_lossy(&checked.stdout));
        let read = Command::new("/usr/bin/plutil").args(["-extract", "ProgramArguments.0", "raw"]).arg(&file).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&read.stdout).trim(), "/a & b/<c>");
    }
}
