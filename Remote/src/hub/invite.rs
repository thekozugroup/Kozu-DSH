//! Invites a new device with one command to paste into its terminal.
//!
//! The command fetches this very program from here over plain HTTP, or its
//! build for another system. That is safe because the command itself carries
//! the program's SHA-256. The program then joins over the usual encrypted link,
//! pinned to our key.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use hyper::body::{Bytes, Incoming};
use hyper::service::service_fn;
use hyper::{Request as HttpRequest, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::config::{PAIRING_LIFETIME, now, shown_name};
use crate::hub::{Hub, program_for};
use crate::identity::Fingerprint;
use crate::machine;
use crate::paths::random_hex;
use crate::proto::{Failure, PairingCode, Request, read_json, refuse, reply};
use crate::transport::{Acceptor, Door, Link, Place, Stream};
use crate::upstream::full;

/// The kinds of computers that can join: the name of the program here, what
/// `uname -sm` says there, and what checks a digest there.
const KINDS: [((&str, &str), &str, &str); 3] = [
    (("Darwin", "arm64"), "Darwin*", "shasum -a 256"),
    (("Linux", "x86_64"), "\"Linux x86_64\"", "sha256sum"),
    (("Linux", "aarch64"), "\"Linux aarch64\"", "sha256sum"),
];
/// A TLS connection starts with this byte, and no HTTP request does.
const TLS_HANDSHAKE: u8 = 0x16;
/// How long a device that came may take to get ready. It may have to download
/// a DeepSeek Harness first.
const PREPARATION: Duration = Duration::from_secs(60 * 60);
/// An invitation that ends sooner than this is not worth showing again.
const WORTH_SHOWING: Duration = Duration::from_secs(5 * 60);
const DOWNLOAD_TIME: Duration = Duration::from_secs(10 * 60);
const JOINING_TIME: Duration = Duration::from_secs(30);

/// One command for one device.
pub struct Invitation {
    id: u64,
    acceptor: Acceptor,
    secret: String,
    /// By their digests, under which the command asks for them.
    programs: Arc<HashMap<String, PathBuf>>,
    here: SocketAddr,
    addresses: Vec<String>,
    command: String,
    /// By the clock on the wall, which is what the person is shown.
    expires_at: AtomicU64,
    /// The first device that used the command. Others may read it somewhere,
    /// for example in the list of processes, and get nothing for it.
    guest: Mutex<Option<Fingerprint>>,
    over: CancellationToken,
}

/// Show the open invitation, or make a new one.
pub async fn offer(hub: &Arc<Hub>, again: bool) -> Result<Value> {
    let mut current = hub.invitation.lock().await;
    if let Some(open) = current.as_ref().filter(|open| !again && open.is_worth_showing()) {
        return Ok(open.shown());
    }
    let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).await?;
    let new = Arc::new(Invitation::new(hub, listener.local_addr()?).await?);
    tokio::spawn(new.clone().run(hub.clone(), listener));
    let shown = new.shown();
    // An earlier one that a device already follows goes on by itself.
    if let Some(earlier) = current.replace(new).filter(|earlier| earlier.guest().is_none()) {
        earlier.over.cancel();
    }
    Ok(shown)
}

impl Invitation {
    async fn new(hub: &Hub, here: SocketAddr) -> Result<Self> {
        let (mut programs, mut kinds) = (HashMap::new(), Vec::new());
        for ((system, arch), pattern, check) in KINDS {
            // A copy that somebody built may have only its own.
            let Ok(file) = program_for(system, arch) else { continue };
            let program = tokio::fs::read(&file).await.context("cannot read dsh-remote")?;
            let digest = data_encoding::HEXLOWER.encode(&Sha256::digest(&program));
            kinds.push((pattern, digest.clone(), check));
            programs.insert(format!("/{digest}"), file);
        }
        let secret = random_hex(16)?;
        let addresses = machine::addresses(here.ip(), here.port());
        if addresses.is_empty() {
            bail!(Failure::new("dshRemote/no-network", "This Mac is not connected to a network"));
        }
        let code = PairingCode { addresses: addresses.clone(), fingerprint: hub.identity.fingerprint(), secret: secret.clone() };
        Ok(Self {
            id: hub.next_question.fetch_add(1, Ordering::Relaxed),
            acceptor: Acceptor::new(&hub.identity)?,
            secret,
            programs: programs.into(),
            here,
            command: command(&addresses, &kinds, &code.encode(PairingCode::INVITE)?),
            addresses,
            expires_at: AtomicU64::new(now() + PAIRING_LIFETIME.as_secs()),
            guest: Mutex::default(),
            over: CancellationToken::new(),
        })
    }

    fn guest(&self) -> Option<Fingerprint> {
        *self.guest.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn shown(&self) -> Value {
        json!({ "invitation": self.id, "command": self.command, "expiresAt": self.expires_at.load(Ordering::Relaxed) })
    }

    fn is_worth_showing(&self) -> bool {
        self.guest().is_none()
            && !self.over.is_cancelled()
            && self.expires_at.load(Ordering::Relaxed) > now() + WORTH_SHOWING.as_secs()
            // This computer may be in another network by now.
            && self.addresses == machine::addresses(self.here.ip(), self.here.port())
    }

    async fn run(self: Arc<Self>, hub: Arc<Hub>, listener: TcpListener) {
        tokio::select! {
            () = self.listen(&hub, listener) => {}
            () = self.expired() => {}
            () = self.over.cancelled() => {}
        }
        self.over.cancel();
        let _ = hub.output.control(&json!({ "event": "invitationEnded", "invitation": self.id })).await;
    }

    async fn expired(&self) {
        while now() < self.expires_at.load(Ordering::Relaxed) {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }

    /// Never returns. Everyone who is served leaves when this is dropped.
    async fn listen(self: &Arc<Self>, hub: &Arc<Hub>, listener: TcpListener) {
        let (arrivals, joining) = (Door::new(64, 8), Door::new(16, 4));
        let mut visits = JoinSet::new();
        loop {
            while visits.try_join_next().is_some() {}
            let Ok((socket, peer)) = listener.accept().await else {
                tokio::time::sleep(Duration::from_millis(200)).await;
                continue;
            };
            let peer = peer.ip();
            let Some(arrival) = arrivals.enter(peer) else { continue };
            let (invitation, hub, joining) = (self.clone(), hub.clone(), joining.clone());
            visits.spawn(async move {
                if let Err(error) = invitation.serve(&hub, socket, arrival, &joining, peer).await {
                    tracing::info!(%peer, error = format!("{error:#}"), "an invited device failed to join");
                }
            });
        }
    }

    async fn serve(&self, hub: &Arc<Hub>, socket: TcpStream, arrival: Place, joining: &Door, peer: IpAddr) -> Result<()> {
        let mut first = [0u8; 1];
        if tokio::time::timeout(Duration::from_secs(10), socket.peek(&mut first)).await?? == 0 {
            return Ok(());
        }
        if first[0] != TLS_HANDSHAKE {
            return tokio::time::timeout(DOWNLOAD_TIME, self.hand_out(socket)).await?;
        }
        let (key, link) = self.acceptor.accept(socket).await?;
        drop(arrival);
        let _place = joining.enter(peer).context("too many devices want to join at once")?;
        self.receive(hub, key, link).await
    }

    /// Give a device the program for its system.
    async fn hand_out(&self, socket: TcpStream) -> Result<()> {
        let service = service_fn(|request: HttpRequest<Incoming>| {
            let programs = self.programs.clone();
            async move {
                let file = programs.get(request.uri().path()).filter(|_| request.method() == hyper::Method::GET);
                let Some(file) = file else {
                    let mut response = Response::new(full(Bytes::new()));
                    *response.status_mut() = StatusCode::NOT_FOUND;
                    return Ok(response);
                };
                std::io::Result::Ok(Response::new(full(tokio::fs::read(file).await?)))
            }
        });
        hyper::server::conn::http1::Builder::new().keep_alive(false).serve_connection(TokioIo::new(socket), service).await?;
        Ok(())
    }

    async fn receive(&self, hub: &Arc<Hub>, key: Fingerprint, mut link: Link) -> Result<()> {
        let mut stream = tokio::time::timeout(JOINING_TIME, link.accept()).await?.context("the device left without a word")?;
        let joined = self.join(hub, key, &mut stream).await;
        match &joined {
            Ok(_) => reply(&mut stream, &json!({ "name": hub.name })).await?,
            Err(error) => refuse(&mut stream, error).await?,
        }
        // The device closes the link once it has read that.
        let _ = tokio::time::timeout(Duration::from_secs(5), link.accept()).await;
        if joined? {
            self.over.cancel();
        }
        Ok(())
    }

    /// Returns whether the device is paired now. At first it only says that it
    /// is there.
    async fn join(&self, hub: &Arc<Hub>, key: Fingerprint, stream: &mut Stream) -> Result<bool> {
        let Request::Join { secret, name, code } = tokio::time::timeout(JOINING_TIME, read_json(stream)).await?? else {
            bail!(Failure::new("dshRemote/forbidden", "an invitation is only for joining"));
        };
        if !bool::from(secret.as_bytes().ct_eq(self.secret.as_bytes())) {
            bail!(Failure::new("dshRemote/pairing-refused", "This invitation is not valid"));
        }
        self.claim(key)?;
        let mut guest = json!({ "invitation": self.id, "name": shown_name(name.as_deref().unwrap_or_default()) });
        let is_ready = code.is_some();
        if let Some(code) = code {
            let code = PairingCode::decode(PairingCode::DEVICE, &code)?;
            if code.fingerprint != key {
                bail!(Failure::new("dshRemote/pairing-refused", "The device answered for another one"));
            }
            guest["device"] = hub.pair(code).await?["id"].take();
        }
        hub.output.control(&json!({ "event": "invited", "guest": guest })).await?;
        Ok(is_ready)
    }

    fn claim(&self, key: Fingerprint) -> Result<()> {
        let mut guest = self.guest.lock().unwrap_or_else(PoisonError::into_inner);
        if guest.is_some_and(|guest| guest != key) {
            bail!(Failure::new("dshRemote/pairing-refused", "Another device has used this command. Make a new one on your main computer"));
        }
        if guest.is_none() {
            *guest = Some(key);
            self.expires_at.store(now() + PREPARATION.as_secs(), Ordering::Relaxed);
        }
        Ok(())
    }
}

/// One line for any POSIX shell. Nothing in it needs escaping: addresses,
/// digests and codes are made of letters, digits and `.:-_`. The code goes
/// through a private file: everyone on a computer can read the arguments of its
/// programs.
fn command(addresses: &[String], kinds: &[(&str, String, &str)], code: &str) -> String {
    let kinds: String = kinds.iter().map(|(pattern, digest, check)| format!("{pattern}) set -- {digest} {check};; ")).collect();
    // In the home folder: programs in /tmp may not be allowed to run.
    format!(
        "(case \"$(uname -sm)\" in {kinds}*) echo \"There is no dsh-remote for this computer.\" >&2; exit 1;; esac; s=$1; shift; \
         echo \"Fetching dsh-remote...\"; d=$(mktemp -d \"$HOME/.dsh-remote.XXXXXX\") && trap 'rm -rf \"$d\"' EXIT && f=\"$d/dsh-remote\" && \
         for a in {}; do {{ curl -fs --connect-timeout 4 -o \"$f\" \"http://$a/$s\" || wget -q -t 1 -T 4 -O \"$f\" \"http://$a/$s\"; }} 2>/dev/null && break; done; \
         echo \"$s  $f\" | \"$@\" -c - >/dev/null 2>&1 || {{ echo \"This command is no longer valid, or the other computer cannot be reached from here.\" >&2; exit 1; }}; \
         chmod 755 \"$f\" && printf %s {code} >\"$d/code\" && \"$f\" join --code-file \"$d/code\")",
        addresses.join(" ")
    )
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    /// Those that this computer has. Few Linux computers have zsh.
    fn shells() -> impl Iterator<Item = &'static str> {
        ["/bin/sh", "/bin/zsh", "/bin/bash"].into_iter().filter(|shell| std::path::Path::new(shell).exists())
    }

    fn kinds(digest: &str) -> Vec<(&'static str, String, &'static str)> {
        KINDS.map(|(_, pattern, check)| (pattern, digest.to_owned(), check)).into()
    }

    #[test]
    fn the_command_is_one_line_a_shell_accepts() {
        let line = command(&["100.64.0.1:5000".into(), "laptop.local:5000".into()], &kinds(&"ab".repeat(32)), "dshi1-abc_DEF");
        assert_eq!(line.lines().count(), 1);
        for shell in shells() {
            let checked = std::process::Command::new(shell).args(["-n", "-c", &line]).output().unwrap();
            assert!(checked.status.success(), "{shell}: {}", String::from_utf8_lossy(&checked.stderr));
        }
    }

    #[test]
    fn the_right_program_runs_and_decides_how_the_command_ends() {
        let dir = tempfile::tempdir().unwrap();
        let program = "#!/bin/sh\necho \"$1 $2 $(cat \"$3\")\"\nexit 7\n";
        let digest = data_encoding::HEXLOWER.encode(&Sha256::digest(program));
        let source = dir.path().join("source");
        std::fs::write(&source, program).unwrap();
        let line = command(&["127.0.0.1:9".into()], &kinds(&digest), "dshi1-x").replace("curl -fs", &format!("cp {} \"$f\"; true", source.display()));
        for shell in shells() {
            let folder = tempfile::tempdir().unwrap();
            let ran = std::process::Command::new(shell).args(["-c", &line]).env("HOME", folder.path()).output().unwrap();
            let printed = String::from_utf8_lossy(&ran.stdout).into_owned();
            assert_eq!((printed.lines().last(), ran.status.code()), (Some("join --code-file dshi1-x"), Some(7)), "{shell}");
            assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 0, "{shell} left something behind");
        }
    }

    #[test]
    fn a_program_with_another_digest_never_runs() {
        let dir = tempfile::tempdir().unwrap();
        let line = command(&["127.0.0.1:9".into()], &kinds(&"00".repeat(32)), "dshi1-x").replace("curl -fs", "echo '#!/bin/sh' >\"$f\" ; true");
        for shell in shells() {
            let ran = std::process::Command::new(shell).args(["-c", &line]).env("HOME", dir.path()).output().unwrap();
            assert_eq!(ran.status.code(), Some(1), "{shell}");
            assert!(String::from_utf8_lossy(&ran.stderr).contains("no longer valid"), "{shell}");
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0, "{shell} left something behind");
        }
    }
}
