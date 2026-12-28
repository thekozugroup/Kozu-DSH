//! Sets a device up over SSH, so nobody has to type a command there.
//!
//! This runs the `ssh` of this computer: its keys, its agent and
//! `~/.ssh/config` count as they do in a terminal. What ssh asks, the person at
//! this computer answers in the app, see [`ask`]. No answer is kept.

use std::collections::HashSet;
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
use crate::start::one_at_a_time;

/// Tells a program that ssh starts where to take its question.
pub const SOCKET: &str = "DSH_REMOTE_ASK";
/// The device may have to download a DeepSeek Harness first.
const PATIENCE: Duration = Duration::from_secs(60 * 60);
/// Far more than `setup` prints.
const MAX_OUTPUT: u64 = 1024 * 1024;

const OPTIONS: [&str; 11] = [
    // Behind a jump host, this also runs while the person answers for that one.
    // The system gives up on an address without an answer long before.
    "ConnectTimeout=300",
    // Notices when the device goes away. Together ten minutes, because this also
    // ends the wait for a person who has to allow the login somewhere else.
    "ServerAliveInterval=30",
    "ServerAliveCountMax=20",
    // What a person set for their own sessions would get in the way.
    "RemoteCommand=none",
    "ControlMaster=no",
    "ControlPersist=no",
    "BatchMode=no",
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
/// comes first: the rest of the input is the program. If the line is cut, half a
/// program must not run.
const VISIT: &str = r#"sh -c 'echo "dsh-remote-meets $(uname -sm)"; read -r size main && d=$(mktemp -d "$HOME/.dsh-remote.XXXXXX") && leave() { rm -rf "$d"; } && trap leave EXIT && head -c "$size" >"$d/dsh-remote" && [ "$(wc -c <"$d/dsh-remote")" -eq "$size" ] && chmod 755 "$d/dsh-remote" && "$d/dsh-remote" setup --yes --main "$main"'"#;

/// One device on its way. The page follows it like a guest with an invitation,
/// so both count their numbers together.
pub struct Visit {
    destination: Destination,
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
    /// `confirm`: may it do something?
    kind: String,
}

/// Start to set up the device at `address`, and return the number to follow.
pub async fn set_up(hub: &Arc<Hub>, address: &str) -> Result<Value> {
    let invitation = hub.next_question.fetch_add(1, Ordering::Relaxed);
    let address = address.trim().to_owned();
    let destination = Destination::parse(&address)?;
    let visit = Arc::new(Visit {
        shown: Mutex::new(Shown { invitation, name: shown_name(&destination.host), address, ..Shown::default() }),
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
        let mut ssh = Command::new("ssh");
        ssh.args(OPTIONS.iter().flat_map(|option| ["-o", *option]))
            .arg("-T")
            .args(self.destination.arguments())
            .arg(VISIT)
            .env("SSH_ASKPASS", std::env::current_exe()?)
            .env("SSH_ASKPASS_REQUIRE", "force")
            .env(SOCKET, &socket)
            // ssh sets it only for some questions.
            .env_remove("SSH_ASKPASS_PROMPT")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut ssh = one_at_a_time(|| ssh.spawn()).context("cannot run ssh")?;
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
        // The setup there ends when its input does, so that stays open until then.
        let (mut input, mut open, mut code) = (Some(input), None, None);
        let mut lines = BufReader::new(output.take(MAX_OUTPUT)).split(b'\n');
        while let Some(line) = lines.next_segment().await? {
            let line = String::from_utf8_lossy(&line);
            let line = line.trim();
            if let Some((_, kind)) = line.split_once(HERE)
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
                open = Some(input);
            } else if let Some(word) = line.split_whitespace().find(|word| word.starts_with(PairingCode::DEVICE)) {
                code = Some(word.to_owned());
            } else if line.ends_with('…') {
                self.step(hub, &clean(line)).await;
            }
        }
        drop(open);
        Ok(code)
    }

    /// Show what ssh itself says. Returns the end of it, which is the reason if
    /// this fails.
    async fn listen(&self, hub: &Hub, errors: impl AsyncRead + Unpin) -> Result<Option<String>> {
        let mut said = Vec::new();
        let mut lines = BufReader::new(errors.take(MAX_OUTPUT)).split(b'\n');
        while let Some(line) = lines.next_segment().await? {
            let line = clean(&String::from_utf8_lossy(&line));
            // The end of a long warning. Some settings let ssh go on after it.
            if let Some((_, place)) = line.strip_prefix("Offending ").and_then(|line| line.split_once(" key in "))
                && let Some((file, number)) = place.rsplit_once(':')
            {
                bail!(
                    "the SSH key of {}, or of a computer on the way there, is another one than before. If that computer was installed again, delete line {number} of {file} and every other line there that begins with the same name. If not, something else may answer in its place",
                    self.destination.target
                );
            }
            // Good news, and advice for whoever runs the server.
            if !line.is_empty() && !line.starts_with("Warning: Permanently added") && !line.starts_with("**") {
                self.step(hub, &line).await;
                if !line.ends_with("please try again.") {
                    said.push(line);
                }
            }
        }
        // ssh often takes more than one line for a reason. That of the setup
        // there begins with its name.
        let start = said.iter().rposition(|line| line.starts_with("dsh-remote: ")).unwrap_or(said.len().saturating_sub(3));
        Ok((!said.is_empty()).then(|| said.split_off(start).join(" ")))
    }

    /// Pass on what ssh asks, one question after the other. Never returns
    /// unless something is broken.
    async fn pass_on(&self, hub: &Hub, questions: UnixListener) -> Result<String> {
        let mut seen = HashSet::new();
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
            let confirm = kind == "confirm" || text.contains("(yes/no");
            // Not every kind of login says that an answer was wrong. There may be
            // two questions in turn, for a password and for a code.
            let is_again = !seen.insert(text.clone());
            self.show(hub, |shown| {
                if is_again && shown.step.is_none() {
                    shown.step = Some("This is asked again, so an answer was probably wrong.".to_owned());
                }
                shown.question = Some(Question { id, text, confirm });
            })
            .await;
            let text = answer.await?;
            self.show(hub, |shown| (shown.step, shown.question) = (None, None)).await;
            // ssh may have given up in the meantime.
            let _ = asking.write_all(&serde_json::to_vec(&text)?).await;
        }
    }

    /// The host that ssh connects to, whatever name the person has for it.
    async fn host(&self) -> Option<String> {
        let mut ssh = Command::new("ssh");
        ssh.arg("-G").args(self.destination.arguments()).stdin(Stdio::null()).kill_on_drop(true);
        let output = tokio::time::timeout(Duration::from_secs(5), one_at_a_time(|| ssh.output())).await.ok()?.ok()?;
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
        // ssh may give up while a person thinks. The hub learns that from the end
        // of the error output, which this program must not keep open.
        rustix::stdio::dup2_stderr(std::fs::File::options().write(true).open("/dev/null")?)?;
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

/// Where a person wants to go, as ssh takes it.
#[derive(Debug, PartialEq)]
struct Destination {
    options: Vec<String>,
    /// `name@host`, or a name from `~/.ssh/config`.
    target: String,
    host: String,
}

impl Destination {
    /// Takes `name@host`, a name from `~/.ssh/config`, either with a port, and
    /// the whole command as people copy it from a terminal or a web page.
    fn parse(typed: &str) -> Result<Self> {
        let refused =
            || Failure::new("dshRemote/ssh-address", "Enter it as you would after ssh in a terminal, for example name@192.168.1.20 or name@host:2222");
        let words = shlex::split(typed).ok_or_else(refused)?;
        let mut words = words.iter().map(String::as_str).peekable();
        words.next_if_eq(&"ssh");
        let (mut options, mut target) = (Vec::new(), None);
        while let Some(word) = words.next() {
            match word {
                "-p" | "-i" | "-l" => options.extend([word.to_owned(), words.next().ok_or_else(refused)?.to_owned()]),
                _ if word.strip_prefix("-p").is_some_and(|port| port.parse::<u16>().is_ok()) => options.push(word.to_owned()),
                // Any other option could make ssh run something here.
                _ if word.starts_with('-') => bail!(Failure::new(
                    "dshRemote/ssh-option",
                    "Only the options -p, -i and -l work here. Put others into ~/.ssh/config on this Mac, and enter the name that you gave the device there"
                )),
                _ if word.contains(char::is_control) || target.is_some() => bail!(refused()),
                _ => target = Some(word),
            }
        }
        let target = target.ok_or_else(refused)?;
        let target = target.strip_prefix("ssh://").map_or(target, |target| target.trim_end_matches('/'));
        let (name, host) = target.rsplit_once('@').map_or((None, target), |(name, host)| (Some(name), host));
        let (host, port) = match host.rsplit_once(':') {
            Some((host, port)) if (!host.contains(':') || host.ends_with(']')) && port.parse::<u16>().is_ok() => (host, Some(port)),
            _ => (host, None),
        };
        let host = host.strip_prefix('[').and_then(|host| host.strip_suffix(']')).unwrap_or(host);
        if host.is_empty() || name == Some("") {
            bail!(refused());
        }
        options.extend(port.into_iter().flat_map(|port| ["-p".to_owned(), port.to_owned()]));
        Ok(Self { options, target: name.map_or_else(|| host.to_owned(), |name| format!("{name}@{host}")), host: host.to_owned() })
    }

    fn arguments(&self) -> impl Iterator<Item = &str> {
        self.options.iter().map(String::as_str).chain(["--", &self.target])
    }
}

/// A line from elsewhere, made fit to be shown.
fn clean(line: &str) -> String {
    line.trim().chars().filter(|character| !character.is_control()).take(500).collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::path::Path;

    use super::*;

    #[test]
    fn an_address_reaches_ssh_as_it_was_meant() {
        for (typed, wanted, host) in [
            ("attic", "-- attic", "attic"),
            (" me@10.0.0.7 ", "-- me@10.0.0.7", "10.0.0.7"),
            ("ssh me@studio.local", "-- me@studio.local", "studio.local"),
            ("me@host:2222", "-p 2222 -- me@host", "host"),
            ("ssh://me@host:2222/", "-p 2222 -- me@host", "host"),
            ("ssh -i ~/keys/cloud.pem -p 2222 me@host", "-i ~/keys/cloud.pem -p 2222 -- me@host", "host"),
            ("ssh me@host -p 2222", "-p 2222 -- me@host", "host"),
            ("ssh -p2222 -l me host", "-p2222 -l me -- host", "host"),
            ("ssh -i \"~/my keys/cloud.pem\" 'me@host'", "-i ~/my keys/cloud.pem -- me@host", "host"),
            ("me@fe80::1", "-- me@fe80::1", "fe80::1"),
            ("me@[fe80::1]:22", "-p 22 -- me@fe80::1", "fe80::1"),
        ] {
            let reached = Destination::parse(typed).unwrap();
            assert_eq!((reached.arguments().collect::<Vec<_>>().join(" ").as_str(), reached.host.as_str()), (wanted, host), "{typed}");
        }
        for bad in ["", "ssh ", "@host", "me@", "-oProxyCommand=evil", "ssh -o ProxyCommand=evil host", "host -p", "host command", "a\u{7}b", "ssh \"me@host"] {
            assert!(Destination::parse(bad).is_err(), "{bad:?}");
        }
    }

    /// What every account's shell makes of the visit, if that much of the
    /// program arrives.
    fn visit(shell: &str, home: &Path, program: &str, size: usize) -> (String, Option<i32>) {
        let mut visit = std::process::Command::new(shell).args(["-c", VISIT]).env("HOME", home).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        visit.stdin.take().unwrap().write_all(format!("{size} main\n{program}").as_bytes()).unwrap();
        let done = visit.wait_with_output().unwrap();
        (String::from_utf8_lossy(&done.stdout).into_owned(), done.status.code())
    }

    #[test]
    fn every_shell_runs_the_whole_program_or_nothing() {
        const PROGRAM: &str = "#!/bin/sh\necho \"ran $*\"\nexit 7\n";
        for shell in ["/bin/sh", "/bin/zsh", "/bin/bash", "/bin/dash", "/bin/tcsh"].into_iter().filter(|shell| Path::new(shell).exists()) {
            let home = tempfile::Builder::new().prefix("a home").tempdir().unwrap();
            let (said, code) = visit(shell, home.path(), PROGRAM, PROGRAM.len());
            assert!(said.starts_with(HERE) && said.ends_with("\nran setup --yes --main main\n"), "{shell}: {said}");
            assert_eq!(code, Some(7), "{shell}");
            let (said, code) = visit(shell, home.path(), PROGRAM, PROGRAM.len() + 1);
            assert_eq!((said.lines().count(), code), (1, Some(1)), "{shell}: {said}");
            assert_eq!(std::fs::read_dir(home.path()).unwrap().count(), 0, "{shell} left something behind");
        }
    }
}
