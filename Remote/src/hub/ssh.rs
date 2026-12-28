//! Sets a device up over SSH, so nobody has to type a command there.
//!
//! This runs the `ssh` of this computer: its keys, its agent and
//! `~/.ssh/config` count as they do in a terminal. What ssh asks, the person at
//! this computer answers in the app, see [`ask`]. No answer is kept.

use std::ffi::OsStr;
use std::io::{Read, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{ExitCode, Stdio};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tokio::process::{ChildStdin, Command};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::config::shown_name;
use crate::hub::{Hub, program_for};
use crate::paths::{private_dir, random_hex, remove_tree};
use crate::proto::{Failure, PairingCode};

/// Tells a program that ssh starts where to take its question.
pub const SOCKET: &str = "DSH_REMOTE_ASK";
/// The device may have to download a DeepSeek Harness first.
const PATIENCE: Duration = Duration::from_secs(60 * 60);
/// Far more than `setup` prints.
const MAX_OUTPUT: u64 = 1024 * 1024;

const OPTIONS: [&str; 8] = [
    "ConnectTimeout=20",
    // Notices when the device goes away in the middle of a download.
    "ServerAliveInterval=15",
    // What a person set for their own sessions would get in the way.
    "RemoteCommand=none",
    "ControlMaster=no",
    "ClearAllForwardings=yes",
    "ForwardAgent=no",
    "PermitLocalCommand=no",
    // Some servers say at this level what a person has to do to get in.
    "LogLevel=INFO",
];

/// The word before what `uname` says. A login shell may print things of its own.
const HERE: &str = "dsh-remote-meets ";
/// Runs in whatever shell the person has there, so it has no quote inside. The
/// home folder, because programs in `/tmp` may not be allowed to run. The size
/// comes first: the rest of the input is the program.
const VISIT: &str = r#"sh -c 'echo "dsh-remote-meets $(uname -sm)"; read -r size main && d=$(mktemp -d "$HOME/.dsh-remote.XXXXXX") && trap "rm -rf \"$d\"" EXIT && head -c "$size" >"$d/dsh-remote" && chmod 755 "$d/dsh-remote" && "$d/dsh-remote" setup --yes --main "$main"'"#;

/// One device on its way. The page follows it like a guest with an invitation,
/// so both count their numbers together.
pub struct Visit {
    destination: String,
    shown: Mutex<Shown>,
    /// Where the answer to the open question goes.
    asked: Mutex<Option<(u64, oneshot::Sender<String>)>>,
    stop: CancellationToken,
}

/// The same for the page.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Shown {
    invitation: u64,
    name: String,
    /// As the person typed it.
    address: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    step: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    question: Option<Question>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device: Option<String>,
}

/// What ssh wants to know, for the page.
#[derive(Clone, Serialize)]
struct Question {
    id: u64,
    text: String,
    /// It wants a yes, and no secret.
    confirm: bool,
}

/// The same as it comes from [`ask`].
#[derive(Deserialize, Serialize)]
struct Asked {
    text: String,
    /// `none`: it only wants to say something and does not wait for an answer.
    kind: String,
}

/// Start to set up the device at `address`, and return the number to follow.
pub async fn set_up(hub: &Arc<Hub>, address: &str) -> Result<Value> {
    let invitation = hub.next_question.fetch_add(1, Ordering::Relaxed);
    let address = address.trim().to_owned();
    let destination = destination(&address)?;
    let visit = Arc::new(Visit {
        shown: Mutex::new(Shown { invitation, name: host_of(&destination), address, ..Shown::default() }),
        destination,
        asked: Mutex::default(),
        stop: CancellationToken::new(),
    });
    hub.visits().insert(invitation, visit.clone());
    visit.show(hub, |_| {}).await;
    let hub = hub.clone();
    tokio::spawn(async move {
        let outcome = tokio::select! {
            outcome = tokio::time::timeout(PATIENCE, visit.go(&hub)) => outcome.context("it took too long").and_then(|outcome| outcome),
            () = visit.stop.cancelled() => return,
        };
        hub.visits().remove(&invitation);
        visit
            .show(&hub, |shown| {
                shown.question = None;
                match outcome {
                    Ok(device) => shown.device = Some(device),
                    Err(error) => shown.error = Some(format!("{error:#}")),
                }
            })
            .await;
    });
    Ok(json!({ "invitation": invitation }))
}

/// Answer a question of ssh. Whoever answers twice must not answer the next one.
pub fn answer(hub: &Hub, invitation: u64, question: u64, text: String) {
    let Some(visit) = hub.visits().get(&invitation).cloned() else { return };
    let asked = visit.asked.lock().unwrap_or_else(PoisonError::into_inner).take_if(|(id, _)| *id == question);
    if let Some((_, asked)) = asked {
        let _ = asked.send(text);
    }
}

/// Give up a device on its way, or forget one that did not make it.
pub async fn give_up(hub: &Hub, invitation: u64) -> Result<Value> {
    if let Some(visit) = hub.visits().remove(&invitation) {
        visit.stop.cancel();
    }
    hub.output.control(&json!({ "event": "invitationEnded", "invitation": invitation })).await?;
    Ok(Value::Null)
}

impl Visit {
    /// Change what the page shows.
    async fn show(&self, hub: &Hub, change: impl FnOnce(&mut Shown)) {
        let guest = {
            let mut shown = self.shown.lock().unwrap_or_else(PoisonError::into_inner);
            change(&mut shown);
            shown.clone()
        };
        if let Err(error) = hub.output.control(&json!({ "event": "invited", "guest": guest })).await {
            tracing::error!(error = format!("{error:#}"), "cannot describe a device on its way");
        }
    }

    async fn step(&self, hub: &Hub, text: &str) {
        self.show(hub, |shown| shown.step = Some(text.to_owned())).await;
    }

    /// Returns the id of the device, which is connected then.
    async fn go(&self, hub: &Arc<Hub>) -> Result<String> {
        let folder = Folder::new()?;
        let socket = folder.0.join("ask");
        let questions = UnixListener::bind(&socket).context("cannot listen for what ssh asks")?;
        let mut ssh = Command::new("ssh")
            .args(OPTIONS.iter().flat_map(|option| ["-o", *option]))
            .args(["-T", "--", &self.destination, VISIT])
            .env("SSH_ASKPASS", std::env::current_exe()?)
            .env("SSH_ASKPASS_REQUIRE", "force")
            .env(SOCKET, &socket)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .context("cannot run ssh")?;
        let input = ssh.stdin.take().context("ssh takes no input")?;
        let output = ssh.stdout.take().context("ssh has no output")?;
        let errors = ssh.stderr.take().context("ssh has no error output")?;
        let work = async {
            let (code, said) = tokio::try_join!(self.follow(hub, output, input), self.listen(hub, errors))?;
            let status = ssh.wait().await?;
            let Some(code) = code else {
                let said = said.unwrap_or_else(|| format!("ssh ended without a word ({status})"));
                bail!("{}", said.strip_prefix("dsh-remote: ").unwrap_or(&said));
            };
            self.step(hub, "Connecting…").await;
            let mut code = PairingCode::decode(PairingCode::DEVICE, &code)?;
            // Behind a router, the device does not know this address itself.
            if let (Some(host), Some(port)) = (self.host().await, code.port()) {
                code.addresses.push(format!("{host}:{port}"));
            }
            let paired = hub.pair(code).await?;
            Ok(paired["id"].as_str().context("the device has no id")?.to_owned())
        };
        tokio::select! {
            done = work => done,
            failed = self.pass_on(hub, questions) => failed,
        }
    }

    /// Follow what happens there, and hand over the program when it is wanted.
    /// Returns the code that the device showed at the end.
    async fn follow(&self, hub: &Arc<Hub>, output: impl AsyncRead + Unpin, input: ChildStdin) -> Result<Option<String>> {
        let (mut input, mut code) = (Some(input), None);
        let mut lines = BufReader::new(output.take(MAX_OUTPUT)).split(b'\n');
        while let Some(line) = lines.next_segment().await? {
            let line = String::from_utf8_lossy(&line);
            let line = line.trim();
            if let Some(kind) = line.strip_prefix(HERE)
                && let Some(mut input) = input.take()
            {
                let (system, arch) = kind.split_once(' ').unwrap_or((kind, ""));
                let program = tokio::fs::read(program_for(system, arch)?).await?;
                self.step(hub, "Sending dsh-remote…").await;
                let head = format!("{} {}\n", program.len(), hub.identity.fingerprint());
                // If this fails, the device says why.
                let _ = async {
                    input.write_all(head.as_bytes()).await?;
                    input.write_all(&program).await
                }
                .await;
            } else if let Some(word) = line.split_whitespace().find(|word| word.starts_with(PairingCode::DEVICE)) {
                code = Some(word.to_owned());
            } else if line.ends_with('…') {
                self.step(hub, &clean(line)).await;
            }
        }
        Ok(code)
    }

    /// Show what ssh itself says. Returns the last of it, which is the reason
    /// if this fails.
    async fn listen(&self, hub: &Hub, errors: impl AsyncRead + Unpin) -> Result<Option<String>> {
        let mut last = None;
        let mut lines = BufReader::new(errors.take(MAX_OUTPUT)).split(b'\n');
        while let Some(line) = lines.next_segment().await? {
            let line = clean(&String::from_utf8_lossy(&line));
            if line.contains("REMOTE HOST IDENTIFICATION HAS CHANGED") {
                bail!(
                    "the SSH key of {} is another one than before. If the device was installed again, remove the old key with \"ssh-keygen -R\" in a terminal. If not, something else may answer in its place",
                    self.destination
                );
            }
            // Good news, and advice for whoever runs the server.
            if !line.is_empty() && !line.starts_with("Warning: Permanently added") && !line.starts_with("**") {
                self.step(hub, &line).await;
                last = Some(line);
            }
        }
        Ok(last)
    }

    /// Pass on what ssh asks, one question after the other. Never returns
    /// unless something is broken.
    async fn pass_on(&self, hub: &Hub, questions: UnixListener) -> Result<String> {
        loop {
            let (mut asking, _) = questions.accept().await?;
            let mut asked = Vec::new();
            asking.read_to_end(&mut asked).await?;
            let Asked { text, kind } = serde_json::from_slice(&asked)?;
            let text = text.trim().to_owned();
            if kind == "none" {
                self.step(hub, &text).await;
                // ssh ends the one that asks once it is no longer needed.
                tokio::spawn(async move { asking.read_u8().await });
                continue;
            }
            let id = hub.next_question.fetch_add(1, Ordering::Relaxed);
            let (sender, answer) = oneshot::channel();
            *self.asked.lock().unwrap_or_else(PoisonError::into_inner) = Some((id, sender));
            let confirm = text.contains("(yes/no");
            self.show(hub, |shown| shown.question = Some(Question { id, text, confirm })).await;
            let text = answer.await?;
            self.show(hub, |shown| shown.question = None).await;
            // ssh may have given up in the meantime.
            let _ = asking.write_all(&serde_json::to_vec(&text)?).await;
        }
    }

    /// The host that ssh connects to, whatever name the person has for it.
    async fn host(&self) -> Option<String> {
        let output = Command::new("ssh").args(["-G", "--", &self.destination]).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output();
        let output = tokio::time::timeout(Duration::from_secs(5), output).await.ok()?.ok()?;
        let host = String::from_utf8_lossy(&output.stdout).lines().find_map(|line| line.strip_prefix("hostname "))?.trim().to_owned();
        Some(if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host })
    }
}

/// Only this user can open it, and it goes when this does.
struct Folder(PathBuf);

impl Folder {
    /// Not in the usual place for temporary files, whose path can be too long
    /// for a socket.
    fn new() -> Result<Self> {
        let folder = PathBuf::from("/tmp").join(format!("dsh-remote-{}", random_hex(8)?));
        private_dir(&folder)?;
        Ok(Self(folder))
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = remove_tree(&self.0);
    }
}

/// What ssh runs to ask something: this very program. It takes the question to
/// the hub that started ssh, and prints the answer.
pub fn ask(socket: &OsStr) -> ExitCode {
    let asked = || -> Result<String> {
        let text = std::env::args_os().nth(1).unwrap_or_default().to_string_lossy().into_owned();
        let kind = std::env::var("SSH_ASKPASS_PROMPT").unwrap_or_default();
        let mut hub = UnixStream::connect(socket)?;
        hub.write_all(&serde_json::to_vec(&Asked { text, kind })?)?;
        hub.shutdown(Shutdown::Write)?;
        let mut answer = Vec::new();
        hub.read_to_end(&mut answer)?;
        // Nothing means that the person gave up.
        Ok(serde_json::from_slice(&answer)?)
    };
    let printed = asked().and_then(|answer| Ok(writeln!(std::io::stdout(), "{answer}")?));
    if printed.is_ok() { ExitCode::SUCCESS } else { ExitCode::FAILURE }
}

/// What a person typed, as ssh takes it: `name@host`, a name from
/// `~/.ssh/config`, or either with a port.
fn destination(typed: &str) -> Result<String> {
    // Copied from a terminal.
    let typed = typed.strip_prefix("ssh ").unwrap_or(typed).trim();
    // ssh would take it for an option.
    if typed.is_empty() || typed.starts_with('-') || typed.contains(|character: char| character.is_whitespace() || character.is_control()) {
        bail!(Failure::new("dshRemote/ssh-address", "Enter it as you would after ssh in a terminal, for example name@192.168.1.20 or name@host:2222"));
    }
    let host = typed.rsplit_once('@').map_or(typed, |(_, host)| host);
    let has_port = host.rsplit_once(':').is_some_and(|(host, port)| (!host.contains(':') || host.ends_with(']')) && port.parse::<u16>().is_ok());
    Ok(if has_port && !typed.starts_with("ssh://") { format!("ssh://{typed}") } else { typed.to_owned() })
}

/// What to call the device until it says its name.
fn host_of(destination: &str) -> String {
    let host = destination.strip_prefix("ssh://").unwrap_or(destination);
    let host = host.rsplit_once('@').map_or(host, |(_, host)| host);
    let host = host.rsplit_once(':').filter(|(host, _)| !host.contains(':') || host.ends_with(']')).map_or(host, |(host, _)| host);
    shown_name(host)
}

/// A line from elsewhere, made fit to be shown.
fn clean(line: &str) -> String {
    line.trim().chars().filter(|character| !character.is_control()).take(500).collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn an_address_reaches_ssh_as_it_was_meant() {
        for (typed, wanted, name) in [
            ("attic", "attic", "attic"),
            (" me@10.0.0.7 ", "me@10.0.0.7", "10.0.0.7"),
            ("ssh me@studio.local", "me@studio.local", "studio.local"),
            ("me@host:2222", "ssh://me@host:2222", "host"),
            ("ssh://me@host:2222", "ssh://me@host:2222", "host"),
            ("me@fe80::1", "me@fe80::1", "fe80::1"),
            ("[fe80::1]:22", "ssh://[fe80::1]:22", "[fe80::1]"),
        ] {
            let reached = destination(typed.trim()).unwrap();
            assert_eq!((reached.as_str(), host_of(&reached).as_str()), (wanted, name), "{typed}");
        }
        for bad in ["", "ssh ", "-oProxyCommand=evil", "ssh -oProxyCommand=evil", "host -p 22", "a\nb"] {
            assert!(destination(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn every_shell_understands_the_visit() {
        let line = VISIT.strip_prefix("sh -c '").unwrap().strip_suffix('\'').unwrap();
        assert!(!line.contains('\''), "a quote would end it early");
        assert!(line.contains(HERE.trim_end()));
        for shell in ["/bin/sh", "/bin/zsh", "/bin/bash", "/bin/tcsh"].into_iter().filter(|shell| std::path::Path::new(shell).exists()) {
            let checked = std::process::Command::new(shell).args(["-c", &VISIT.replace("; read", "; exit 7; read")]).output().unwrap();
            assert!(String::from_utf8_lossy(&checked.stdout).starts_with(HERE), "{shell}");
            assert_eq!(checked.status.code(), Some(7), "{shell}: {}", String::from_utf8_lossy(&checked.stderr));
        }
    }
}
