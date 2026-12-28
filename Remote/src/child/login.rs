//! The service of this device, which starts at login: launchd's on a Mac, and
//! on Linux one of the user's own systemd.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, bail};

use crate::child::install::command_name;
use crate::child::outside;
use crate::paths::{HOME_ENV, home, private_dir, write_private};

const LABEL: &str = "kozu.dsh-remote";
const UNIT: &str = "dsh-remote.service";

pub struct Service {
    /// The property list or the unit.
    file: PathBuf,
    manager: Manager,
}

enum Manager {
    Launchd { domain: String },
    Systemd,
}

impl Service {
    /// Nothing on systems where this program cannot set one up.
    pub fn new() -> Result<Option<Self>> {
        if cfg!(target_os = "macos") {
            return Ok(Some(Self {
                file: home()?.join("Library/LaunchAgents").join(format!("{LABEL}.plist")),
                manager: Manager::Launchd { domain: format!("gui/{}", user()) },
            }));
        }
        // This is how systemd itself says that it runs a computer.
        let is_there = Path::new("/run/systemd/system").is_dir();
        Ok(is_there.then_some(Self { file: home()?.join(".config/systemd/user").join(UNIT), manager: Manager::Systemd }))
    }

    pub fn is_installed(&self) -> bool {
        self.file.is_file()
    }

    pub fn is_loaded(&self) -> bool {
        match &self.manager {
            Manager::Launchd { domain } => launchctl(&["print", &format!("{domain}/{LABEL}")]).is_ok(),
            Manager::Systemd => {
                systemctl(&["show", "--property=ActiveState", "--value", UNIT]).is_ok_and(|state| !matches!(state.trim(), "" | "inactive" | "failed"))
            }
        }
    }

    /// Start `program` now and at every login, replacing an earlier version.
    pub fn install(&self, program: &Path, logs: &Path) -> Result<()> {
        let folder = self.file.parent().context("the service has no folder")?;
        std::fs::create_dir_all(folder)?;
        private_dir(logs)?;
        self.stop()?;
        let state = std::env::var(HOME_ENV).ok();
        match &self.manager {
            Manager::Launchd { domain } => {
                write_private(&self.file, plist(program, logs, state.as_deref()).as_bytes())?;
                // launchd may still be putting the earlier one away.
                let mut last = None;
                for _ in 0..20 {
                    match launchctl(&["bootstrap", domain, &self.file.to_string_lossy()]) {
                        Ok(_) => return Ok(()),
                        Err(error) => last = Some(error),
                    }
                    std::thread::sleep(Duration::from_millis(500));
                }
                Err(last.unwrap_or_else(|| anyhow::anyhow!("launchd did not answer")))
                    .context("cannot start the service. Is someone logged in on the screen of that Mac?")
            }
            Manager::Systemd => {
                write_private(&self.file, unit(program, state.as_deref()).as_bytes())?;
                if !self.outlives_logins() {
                    let _ = run("loginctl", &["enable-linger", &user()]).or_else(|_| run("sudo", &["-n", "loginctl", "enable-linger", &user()]));
                }
                wait_for_systemd()?;
                systemctl(&["daemon-reload"])?;
                systemctl(&["enable", UNIT])?;
                systemctl(&["restart", UNIT]).context("cannot start the service").map(drop)
            }
        }
    }

    /// Whether it goes on when nobody is logged in any more. systemd ends the
    /// services of a user with the last login, also one over SSH, unless that
    /// user may linger. A Mac needs somebody who is logged in on its screen.
    pub fn outlives_logins(&self) -> bool {
        match self.manager {
            Manager::Launchd { .. } => true,
            Manager::Systemd => run("loginctl", &["show-user", &user(), "--property=Linger", "--value"]).is_ok_and(|answer| answer.trim() == "yes"),
        }
    }

    /// Stop the service until the next login. Running threads are saved first.
    pub fn stop(&self) -> Result<()> {
        if !self.is_loaded() {
            return Ok(());
        }
        outside::say_goodbye()?;
        // Fails while launchd waits for the service to end, which is fine.
        let _ = match &self.manager {
            Manager::Launchd { domain } => launchctl(&["bootout", &format!("{domain}/{LABEL}")]),
            Manager::Systemd => systemctl(&["stop", UNIT]),
        };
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
        match &self.manager {
            Manager::Launchd { domain } if self.is_loaded() => launchctl(&["kickstart", &format!("{domain}/{LABEL}")]),
            Manager::Launchd { domain } => launchctl(&["bootstrap", domain, &self.file.to_string_lossy()]),
            Manager::Systemd => systemctl(&["start", UNIT]),
        }
        .map(drop)
    }

    pub fn remove(&self) -> Result<()> {
        self.stop()?;
        if let Manager::Systemd = self.manager
            && self.is_installed()
        {
            systemctl(&["disable", UNIT])?;
        }
        match std::fs::remove_file(&self.file) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error).context("cannot remove the service"),
            _ => {}
        }
        if let Manager::Systemd = self.manager {
            systemctl(&["daemon-reload"])?;
        }
        Ok(())
    }
}

/// The systemd of a user who may linger since a moment ago is still on its way.
/// Some systems start none at a login over SSH.
fn wait_for_systemd() -> Result<()> {
    let socket = PathBuf::from(format!("/run/user/{}/systemd/private", user()));
    for _ in 0..40 {
        if socket.exists() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    bail!("systemd does not run for this account. Enter this on the device, and try again: sudo loginctl enable-linger {}", user())
}

/// What a person has to do on this device so that it works, or keeps working.
/// Always empty on a Mac.
pub fn advice() -> Vec<String> {
    let mut advice = Vec::new();
    if Service::new().ok().flatten().is_some_and(|service| !service.outlives_logins()) {
        advice.push(format!(
            "dsh-remote stops as soon as nobody is logged in on this device. To keep it running, enter this there: sudo loginctl enable-linger {}",
            user()
        ));
    }
    if cfg!(target_os = "linux") && !can_confine() {
        let install = ["apt", "dnf", "zypper"].into_iter().find(|tool| Path::new("/usr/bin").join(tool).exists());
        advice.push(format!(
            "Threads cannot run commands on this device, because Linux gives DeepSeek Harness no way to confine them here. Enter this there: {}. They can run a minute later",
            install.map_or_else(|| "install bubblewrap".to_owned(), |tool| format!("sudo {tool} install bubblewrap"))
        ));
    }
    advice
}

/// Whether DSH can keep commands inside their project. It uses either of these,
/// and without them it runs none.
pub fn can_confine() -> bool {
    std::fs::read_to_string("/sys/kernel/security/lsm").is_ok_and(|names| names.split(',').any(|name| name.trim() == "landlock"))
        || run("bwrap", &["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent", "--", "true"]).is_ok()
}

fn user() -> String {
    rustix::process::getuid().as_raw().to_string()
}

fn launchctl(arguments: &[&str]) -> Result<String> {
    run("/bin/launchctl", arguments)
}

fn systemctl(arguments: &[&str]) -> Result<String> {
    run("systemctl", &[&["--user"], arguments].concat())
}

fn run(program: &str, arguments: &[&str]) -> Result<String> {
    let mut command = Command::new(program);
    if std::env::var_os("XDG_RUNTIME_DIR").is_none() {
        // systemd's tools find the user's own systemd there. `su` leaves it out.
        command.env("XDG_RUNTIME_DIR", format!("/run/user/{}", user()));
    }
    let output = command.args(arguments).stdin(Stdio::null()).output().with_context(|| format!("cannot run {program}"))?;
    if !output.status.success() {
        // launchctl adds a line that recommends to run it as root, which is wrong here.
        bail!("{program} {}: {}", arguments.join(" "), String::from_utf8_lossy(&output.stderr).trim().lines().next().unwrap_or_default());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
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

/// The same for systemd, which keeps what the service prints in its journal.
fn unit(program: &Path, state: Option<&str>) -> String {
    // `%` stands for other things in a unit.
    let text = |value: &str| format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%"));
    let environment = state.map_or_else(String::new, |state| format!("Environment={}\n", text(&format!("{HOME_ENV}={state}"))));
    // mixed: threads are saved while the commands they run are still there.
    // continue, avoid: a build that takes too much memory must not end all the
    // others.
    format!(
        "[Unit]\n\
         Description=dsh-remote: DeepSeek Harness for another computer\n\
         StartLimitIntervalSec=0\n\
         \n\
         [Service]\n\
         ExecStart={} serve\n\
         {environment}\
         Restart=always\n\
         RestartSec=2\n\
         KillMode=mixed\n\
         TimeoutStopSec=25\n\
         OOMPolicy=continue\n\
         ManagedOOMPreference=avoid\n\
         LimitNOFILE=65536:524288\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n",
        text(&program.to_string_lossy()),
    )
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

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

    #[test]
    fn a_unit_keeps_odd_paths_whole() {
        let text = unit(Path::new("/home/a \"b\"/100%/$x"), Some("/state 5%"));
        assert!(text.contains("\nExecStart=\"/home/a \\\"b\\\"/100%%/$x\" serve\n"), "{text}");
        assert!(text.contains("\nEnvironment=\"DSH_REMOTE_HOME=/state 5%%\"\n"), "{text}");
        assert!(unit(Path::new("/p"), None).contains("serve\nRestart=always\n"));
    }
}
