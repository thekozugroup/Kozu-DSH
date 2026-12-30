//! The Parent's end of every link. The DSH plugin starts it, talks to it over
//! standard input and output, and takes it along when it ends.

pub mod device;
pub mod invite;
pub mod phone;
pub mod pipe;
pub mod ssh;

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{Semaphore, mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use crate::config::{now, shown_name};
use crate::hub::device::{Device, Record, ask, dial, known_addresses};
use crate::hub::invite::Invitation;
use crate::hub::phone::Phones;
use crate::hub::pipe::{Output, kind};
use crate::hub::ssh::Visit;
use crate::identity::{Fingerprint, Identity, is_own};
use crate::machine;
use crate::paths::StateDir;
use crate::proto::{Failure, MAX_PAYLOAD, PairingCode, ParentInfo, Request, Upstream, Welcome, read_frame, read_json, refuse, reply, write_frame, write_json};
use crate::transport::Stream;
use crate::upstream::{ProviderRequest, Providers, head_of, receive_body_and, send_body};

const DEVICES_FILE: &str = "devices.json";
/// Bytes of one stream that may wait in the plugin before its device has to wait, too.
const WINDOW: u32 = 1024 * 1024;

/// This program for another kind of computer, as `uname` or the device itself
/// calls it. The package has one file for every Mac, and one for each Linux.
pub fn program_for(system: &str, arch: &str) -> Result<PathBuf> {
    let own = std::env::current_exe()?;
    // Another computer says what it is, so nothing of that gets into a path.
    let (system, arch, file) = match (system, arch) {
        ("macos" | "Darwin", _) => ("macos", std::env::consts::ARCH, "dsh-remote"),
        ("linux" | "Linux", "x86_64" | "amd64") => ("linux", "x86_64", "dsh-remote-linux-x86_64"),
        ("linux" | "Linux", "aarch64" | "arm64") => ("linux", "aarch64", "dsh-remote-linux-aarch64"),
        _ => bail!(Failure::new("dshRemote/no-program", format!("There is no dsh-remote for {} computers", shown_name(&format!("{system} {arch}"))))),
    };
    let program = if (system, arch) == (std::env::consts::OS, std::env::consts::ARCH) { own } else { own.with_file_name(file) };
    if !program.is_file() {
        bail!(Failure::new("dshRemote/no-program", format!("The program for {system} {arch} computers is missing in this copy of dsh-remote")));
    }
    Ok(program)
}

/// A message from the plugin on channel 0.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Command {
    Pair {
        id: u64,
        code: String,
    },
    Forget {
        id: u64,
        device: String,
    },
    /// Show the open invitation, or with `again` a new one.
    Invite {
        id: u64,
        #[serde(default)]
        again: bool,
    },
    /// Set the device at this SSH address up.
    SetUp {
        id: u64,
        address: String,
    },
    /// The person's answer to a question of ssh.
    Reply {
        invitation: u64,
        question: u64,
        text: String,
    },
    /// Give up a device that is being set up.
    GiveUp {
        id: u64,
        invitation: u64,
    },
    Retry {
        device: String,
    },
    /// Where DSH listens, for the phones.
    Host(phone::Host),
    InvitePhone {
        id: u64,
    },
    UninvitePhone,
    ForgetPhone {
        id: u64,
        phone: String,
    },
    /// Something for our log: DSH keeps none for its plugins.
    Log {
        text: String,
    },
    /// The plugin's answer to a question of ours.
    Answer {
        id: u64,
        #[serde(default)]
        value: Option<Upstream>,
        #[serde(default)]
        error: Option<Failure>,
    },
}

struct Channel {
    input: mpsc::UnboundedSender<Vec<u8>>,
    window: Arc<Window>,
    stop: CancellationToken,
}

/// Holds a stream back while the plugin still has enough of it to work through.
struct Window {
    free: Semaphore,
    /// Sizes of the frames the plugin has not used yet, oldest first.
    waiting: Mutex<VecDeque<u32>>,
}

impl Window {
    fn new() -> Self {
        Self { free: Semaphore::new(WINDOW as usize), waiting: Mutex::default() }
    }

    async fn take(&self, bytes: usize) {
        // A frame larger than the window passes once the window is empty.
        let size = u32::try_from(bytes).unwrap_or(WINDOW).min(WINDOW);
        if let Ok(taken) = self.free.acquire_many(size).await {
            taken.forget();
        }
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner).push_back(size);
    }

    fn give_back(&self) {
        if let Some(size) = self.waiting.lock().unwrap_or_else(PoisonError::into_inner).pop_front() {
            self.free.add_permits(size as usize);
        }
    }
}

pub struct Hub {
    state: StateDir,
    pub identity: Arc<Identity>,
    /// This machine's name, shown on the devices.
    pub name: String,
    output: Output,
    devices: Mutex<HashMap<String, Arc<Device>>>,
    channels: Mutex<HashMap<u32, Channel>>,
    questions: Mutex<HashMap<u64, oneshot::Sender<Result<Upstream>>>>,
    next_question: AtomicU64,
    providers: Providers,
    invitation: tokio::sync::Mutex<Option<Arc<Invitation>>>,
    phones: Arc<Phones>,
    /// Devices that are being set up over SSH.
    visits: Mutex<HashMap<u64, Arc<Visit>>>,
    /// Writes to the device list happen one after the other.
    saving: tokio::sync::Mutex<()>,
}

/// Run until `input` ends.
pub async fn run<R, W>(state: StateDir, mut input: R, output: W) -> Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Send + Unpin + 'static,
{
    let records: Vec<Record> = state.read_json(DEVICES_FILE)?.unwrap_or_default();
    let identity = Arc::new(Identity::load_or_create(&state)?);
    let phones = Arc::new(Phones::new(&identity, &state)?);
    let (output, writer) = Output::start(output);
    let hub = Arc::new(Hub {
        identity,
        name: machine::name(),
        state,
        output,
        devices: Mutex::default(),
        channels: Mutex::default(),
        questions: Mutex::default(),
        next_question: AtomicU64::new(1),
        providers: Providers::new()?,
        invitation: tokio::sync::Mutex::default(),
        phones,
        visits: Mutex::default(),
        saving: tokio::sync::Mutex::default(),
    });
    let devices: Vec<_> = records.into_iter().map(|record| Arc::new(Device::new(record))).collect();
    let known: Vec<_> = devices.iter().map(|device| device.snapshot()).collect();
    hub.output.control(&json!({ "event": "ready", "version": env!("CARGO_PKG_VERSION"), "name": hub.name, "mark": hub.identity.fingerprint().mark(), "state": hub.state.root(), "devices": known })).await?;
    for device in devices {
        hub.start(device);
    }
    hub.report_phones().await;
    let receiving = tokio::spawn(hub.clone().receive_phones());
    let ended = hub.read(&mut input).await;
    receiving.abort();
    for device in hub.devices().values() {
        device.stop.cancel();
    }
    writer.abort();
    ended
}

impl Hub {
    async fn read<R: AsyncRead + Unpin>(self: &Arc<Self>, input: &mut R) -> Result<()> {
        while let Some(frame) = pipe::read(input).await? {
            match frame.kind {
                kind::CONTROL => {
                    let command: Command = serde_json::from_slice(&frame.payload).context("the plugin sent an unknown command")?;
                    self.clone().obey(command);
                }
                kind::OPEN => self.open(frame.channel, frame.payload),
                kind::DATA => {
                    if let Some(channel) = self.channels().get(&frame.channel) {
                        let _ = channel.input.send(frame.payload);
                    }
                }
                kind::SENT => {
                    if let Some(channel) = self.channels().get(&frame.channel) {
                        channel.window.give_back();
                    }
                }
                kind::CLOSE => {
                    if let Some(channel) = self.channels().remove(&frame.channel) {
                        channel.stop.cancel();
                    }
                }
                other => bail!("the plugin sent an unknown frame {other}"),
            }
        }
        Ok(())
    }

    fn devices(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Device>>> {
        self.devices.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn channels(&self) -> std::sync::MutexGuard<'_, HashMap<u32, Channel>> {
        self.channels.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn visits(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Arc<Visit>>> {
        self.visits.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn device(&self, id: &str) -> Result<Arc<Device>> {
        match self.devices().get(id) {
            Some(device) => Ok(device.clone()),
            None => bail!(Failure::new("dshRemote/unknown-device", "This device is not paired")),
        }
    }

    fn start(self: &Arc<Self>, device: Arc<Device>) {
        if let Some(earlier) = self.devices().insert(device.fingerprint.id(), device.clone()) {
            earlier.stop.cancel();
        }
        tokio::spawn(device.maintain(self.clone()));
    }

    /// Tell the plugin how a device is now.
    pub async fn report(&self, device: &Device) {
        let is_known = self.devices().get(&device.fingerprint.id()).is_some_and(|known| std::ptr::eq(&**known, device));
        if is_known && let Err(error) = self.output.control(&json!({ "event": "device", "device": device.snapshot() })).await {
            tracing::error!(error = format!("{error:#}"), "cannot describe a device");
        }
    }

    pub async fn save(&self) {
        let _one = self.saving.lock().await;
        let mut records: Vec<Record> = self.devices().values().map(|device| device.record()).collect();
        records.sort_by_key(|record| record.paired_at);
        if let Err(error) = self.state.write_json(DEVICES_FILE, &records) {
            tracing::error!(error = format!("{error:#}"), "cannot save the device list");
        }
    }

    fn obey(self: Arc<Self>, command: Command) {
        tokio::spawn(async move {
            let (id, outcome): (u64, Result<Value>) = match command {
                Command::Pair { id, code } => (id, self.spend(&code).await),
                Command::Forget { id, device } => (id, self.forget(&device).await),
                Command::Invite { id, again } => (id, invite::offer(&self, again).await),
                Command::SetUp { id, address } => (id, ssh::set_up(&self, &address).await),
                Command::GiveUp { id, invitation } => (id, ssh::give_up(&self, invitation).await),
                Command::Reply { invitation, question, text } => return ssh::answer(&self, invitation, question, text),
                Command::Host(host) => {
                    if let Err(error) = self.phones.serve_from(host) {
                        tracing::warn!(error = format!("{error:#}"), "phones cannot use this DSH");
                    }
                    return;
                }
                Command::InvitePhone { id } => (id, self.phones.invite().await),
                Command::UninvitePhone => return self.phones.uninvite(),
                Command::ForgetPhone { id, phone } => (id, self.forget_phone(&phone).await),
                Command::Log { text } => return tracing::warn!(target: "plugin", "{text}"),
                Command::Retry { device } => {
                    if let Ok(device) = self.device(&device) {
                        device.retry();
                    }
                    return;
                }
                Command::Answer { id, value, error } => {
                    let question = self.questions.lock().unwrap_or_else(PoisonError::into_inner).remove(&id);
                    if let Some(question) = question {
                        let answer = value.ok_or_else(|| {
                            error.unwrap_or_else(|| Failure::new("dshRemote/provider", "The main computer does not offer this provider")).into()
                        });
                        let _ = question.send(answer);
                    }
                    return;
                }
            };
            let message = match outcome {
                Ok(value) => json!({ "reply": id, "ok": true, "value": value }),
                Err(error) => json!({ "reply": id, "ok": false, "error": Failure::from_error(&error) }),
            };
            if let Err(error) = self.output.control(&message).await {
                tracing::error!(error = format!("{error:#}"), "cannot answer the plugin");
            }
        });
    }

    /// A person typed this pairing code.
    async fn spend(self: &Arc<Self>, code: &str) -> Result<Value> {
        self.pair(PairingCode::decode(PairingCode::DEVICE, code).map_err(|error| Failure::new("dshRemote/pairing-code", format!("{error:#}")))?).await
    }

    /// Spend a device's pairing code and stay connected from then on.
    pub async fn pair(self: &Arc<Self>, code: PairingCode) -> Result<Value> {
        if is_own(&self.state.root().with_file_name("child"), code.fingerprint) {
            bail!(Failure::new("dshRemote/pairing-code", "This code belongs to this Mac"));
        }
        let (link, reached) = dial(&self.identity, code.fingerprint, &code.addresses).await.map_err(|error| {
            Failure::new(
                "dshRemote/unreachable",
                format!(
                    "Cannot reach the device ({error:#}). Both have to be in the same network or tailnet, and no firewall on the device may block port {}",
                    code.port().unwrap_or("of dsh-remote")
                ),
            )
        })?;
        let request = Request::Pair { secret: code.secret, parent: ParentInfo { name: self.name.clone() } };
        let welcome: Welcome = ask(&link, &request).await?;
        let addresses = known_addresses(welcome.addresses, &code.addresses, &reached);
        let device = Arc::new(Device::new(Record { fingerprint: code.fingerprint, addresses, info: welcome.device, paired_at: now() }));
        let snapshot = serde_json::to_value(device.snapshot())?;
        self.start(device);
        self.save().await;
        Ok(snapshot)
    }

    async fn forget(self: &Arc<Self>, id: &str) -> Result<Value> {
        let device = self.device(id)?;
        // A device that is away keeps a key that opens nothing here any more.
        let told = async {
            let mut stream = device.open().await?;
            write_json(&mut stream, &Request::Unpair).await?;
            crate::proto::read_reply::<_, ()>(&mut stream).await
        };
        let told = tokio::time::timeout(std::time::Duration::from_secs(5), told).await.is_ok_and(|told| told.is_ok());
        device.stop.cancel();
        self.devices().remove(id);
        self.save().await;
        self.output.control(&json!({ "event": "forgotten", "device": id })).await?;
        Ok(json!({ "told": told }))
    }

    /// Connect one channel of the plugin to one stream of a device.
    fn open(self: &Arc<Self>, id: u32, payload: Vec<u8>) {
        #[derive(Deserialize)]
        struct Open {
            device: String,
            request: Box<RawValue>,
        }
        let (input, mut frames) = mpsc::unbounded_channel::<Vec<u8>>();
        let (window, stop) = (Arc::new(Window::new()), CancellationToken::new());
        self.channels().insert(id, Channel { input, window: window.clone(), stop: stop.clone() });
        let hub = self.clone();
        tokio::spawn(async move {
            let connected = async {
                let open: Open = serde_json::from_slice(&payload)?;
                let device = hub.device(&open.device)?;
                let (mut read, mut write) = tokio::io::split(device.open().await?);
                if write_frame(&mut write, open.request.get().as_bytes()).await.is_err() {
                    return Ok(());
                }
                let down = async {
                    loop {
                        match read_frame(&mut read, MAX_PAYLOAD).await {
                            Ok(Some(frame)) => {
                                window.take(frame.len()).await;
                                hub.output.send(id, kind::DATA, frame).await;
                            }
                            Err(error) if error.kind() == std::io::ErrorKind::InvalidData => return Err(error.into()),
                            // The link can also end in the middle of a frame.
                            Ok(None) | Err(_) => return anyhow::Ok(()),
                        }
                    }
                };
                let up = async {
                    while let Some(frame) = frames.recv().await {
                        if write_frame(&mut write, &frame).await.is_err() {
                            break;
                        }
                        hub.output.send(id, kind::SENT, Vec::new()).await;
                    }
                    // A device that stops reading may still be explaining why.
                    std::future::pending::<()>().await;
                };
                tokio::select! { ended = down => ended, () = up => Ok(()) }
            };
            let outcome = tokio::select! {
                outcome = connected => outcome,
                () = stop.cancelled() => return,
            };
            hub.channels().remove(&id);
            let reason = match outcome {
                Ok(()) => Vec::new(),
                Err(error) => serde_json::to_vec(&Failure::from_error(&error)).unwrap_or_default(),
            };
            hub.output.send(id, kind::CLOSE, reason).await;
        });
    }

    /// Do what a device asks of us: only ever a request to an AI provider.
    async fn serve_child(self: Arc<Self>, device: Fingerprint, stream: Stream) {
        let (mut read, mut write) = tokio::io::split(stream);
        let served = async {
            let Request::Upstream { provider, method, target, headers, key_place } = read_json(&mut read).await? else {
                return refuse(&mut write, &Failure::new("dshRemote/forbidden", "a Parent does not offer this").into()).await;
            };
            let (body, rest) = receive_body_and(read);
            let passing = async {
                let sent = async {
                    let upstream = self.credentials(&device.id(), &provider).await?;
                    let asked = ProviderRequest { method: &method, target: &target, headers: &headers, key_place };
                    self.providers.send(&upstream, asked, body).await
                };
                match sent.await {
                    Ok(response) => {
                        reply(&mut write, &head_of(response.status(), response.headers())).await?;
                        send_body(&mut write, response.into_body()).await
                    }
                    Err(error) => {
                        tracing::warn!(provider, error = format!("{error:#}"), "cannot reach a provider for a device");
                        refuse(&mut write, &error).await
                    }
                }
            };
            // A stopped thread closes the stream, also while the provider still
            // thinks, which may cost money for as long as we wait.
            let given_up = async {
                match rest.await {
                    Ok(mut read) => {
                        let _ = read_frame(&mut read, 0).await;
                    }
                    Err(_) => std::future::pending().await,
                }
            };
            tokio::select! { passed = passing => passed, () = given_up => Ok(()) }
        };
        if let Err(error) = served.await {
            tracing::debug!(error = format!("{error:#}"), "a provider request ended early");
        }
    }

    /// Ask the plugin where a provider is and how to sign in. Nothing is kept:
    /// sign-ins expire, and the next request may need another one.
    async fn credentials(&self, device: &str, provider: &str) -> Result<Upstream> {
        let id = self.next_question.fetch_add(1, Ordering::Relaxed);
        let (question, answer) = oneshot::channel();
        self.questions.lock().unwrap_or_else(PoisonError::into_inner).insert(id, question);
        self.output.control(&json!({ "ask": id, "device": device, "provider": provider })).await?;
        let answer = tokio::time::timeout(std::time::Duration::from_secs(30), answer).await;
        self.questions.lock().unwrap_or_else(PoisonError::into_inner).remove(&id);
        match answer {
            Ok(Ok(answer)) => answer,
            // Not "dshRemote/provider", which would end the thread for good.
            _ => bail!(Failure::new("dshRemote/hub", "The main computer did not say how to reach the provider")),
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::proto::{DeviceInfo, HostState, KeyPlace};
    use crate::transport::{Acceptor, Link};
    use crate::upstream::full;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, DuplexStream, ReadHalf};
    use tokio::net::TcpListener;

    /// The other end of the hub's standard input and output.
    struct Plugin {
        heard: ReadHalf<DuplexStream>,
        output: Output,
        folder: tempfile::TempDir,
    }

    impl Plugin {
        async fn start() -> Self {
            let folder = tempfile::tempdir().unwrap();
            let (near, far) = tokio::io::duplex(1 << 16);
            let (input, output) = tokio::io::split(far);
            tokio::spawn(run(StateDir::at(folder.path().join("parent")).unwrap(), input, output));
            let (heard, say) = tokio::io::split(near);
            let mut plugin = Self { heard, output: Output::start(say).0, folder };
            plugin.hears(|message| message["event"] == "ready").await;
            plugin
        }

        async fn frame(&mut self, wanted: impl Fn(&pipe::Frame) -> bool) -> pipe::Frame {
            let search = async {
                loop {
                    let frame = pipe::read(&mut self.heard).await.unwrap().unwrap();
                    if wanted(&frame) {
                        return frame;
                    }
                }
            };
            tokio::time::timeout(Duration::from_secs(10), search).await.expect("the hub is silent")
        }

        async fn hears(&mut self, wanted: impl Fn(&Value) -> bool) -> Value {
            let read = |frame: &pipe::Frame| serde_json::from_slice::<Value>(&frame.payload).unwrap();
            read(&self.frame(|frame| frame.channel == 0 && wanted(&read(frame))).await)
        }

        async fn ask(&mut self, command: Value) -> Value {
            self.output.control(&command).await.unwrap();
            self.hears(|message| message["reply"] == command["id"]).await
        }
    }

    /// A device that does only what a test makes it do.
    struct Fake {
        key: Arc<Identity>,
        listener: TcpListener,
        info: DeviceInfo,
    }

    impl Fake {
        async fn start() -> Self {
            let key = Arc::new(Identity::ephemeral().unwrap());
            let info = DeviceInfo {
                id: key.fingerprint().id(),
                name: "Fake".into(),
                icon: None,
                platform: "macos".into(),
                arch: "aarch64".into(),
                version: "0".into(),
                dsh_version: None,
                host: HostState::Ready,
                home: "/home".into(),
                projects_root: "/projects".into(),
                host_generation: 1,
                advice: Vec::new(),
            };
            Self { key, listener: TcpListener::bind("127.0.0.1:0").await.unwrap(), info }
        }

        fn code(&self) -> String {
            let addresses = vec![self.listener.local_addr().unwrap().to_string()];
            PairingCode { addresses, fingerprint: self.key.fingerprint(), secret: "secret".into() }.encode(PairingCode::DEVICE).unwrap()
        }

        /// Let the hub in, and say yes to whatever it asks first.
        async fn greet(&self) -> Link {
            let (_, mut link) = Acceptor::new(&self.key).unwrap().accept(self.listener.accept().await.unwrap().0).await.unwrap();
            let mut stream = link.accept().await.unwrap();
            read_json::<_, Request>(&mut stream).await.unwrap();
            reply(&mut stream, &Welcome { device: self.info.clone(), addresses: Vec::new() }).await.unwrap();
            // Until the hub has read it.
            let _ = tokio::time::timeout(Duration::from_secs(1), read_frame(&mut stream, 0)).await;
            link
        }

        /// Pair with the hub, and return the link that stays.
        async fn pair(&self, plugin: &mut Plugin) -> (Link, Value) {
            let greeting = async {
                drop(self.greet().await);
                self.greet().await
            };
            let (link, paired) = tokio::join!(greeting, plugin.ask(json!({ "op": "pair", "id": 1, "code": self.code() })));
            assert_eq!(paired["ok"], true, "{paired}");
            (link, paired["value"].clone())
        }
    }

    #[tokio::test]
    async fn a_request_that_a_device_gives_up_ends_at_the_provider() {
        let mut plugin = Plugin::start().await;
        let (link, _) = Fake::start().await.pair(&mut plugin).await;
        let provider = TcpListener::bind("127.0.0.1:0").await.unwrap();

        let mut stream = link.opener().open().await.unwrap();
        let headers = vec![("content-type".to_owned(), "text/plain".to_owned())];
        write_json(
            &mut stream,
            &Request::Upstream { provider: "gateway".into(), method: "POST".into(), target: "/think".into(), headers, key_place: KeyPlace::Authorization },
        )
        .await
        .unwrap();
        send_body(&mut stream, full("hello")).await.unwrap();
        let question = plugin.hears(|message| !message["ask"].is_null()).await;
        assert_eq!(question["provider"], "gateway");
        let upstream = json!({ "baseUrl": format!("http://{}/v1", provider.local_addr().unwrap()), "headers": [] });
        plugin.output.control(&json!({ "op": "answer", "id": question["ask"], "value": upstream })).await.unwrap();

        let mut asked = provider.accept().await.unwrap().0;
        let mut heard = Vec::new();
        while !heard.windows(5).any(|window| window == b"hello") {
            assert_ne!(asked.read_buf(&mut heard).await.unwrap(), 0);
        }
        // It thinks, and the person presses Stop.
        assert!(tokio::time::timeout(Duration::from_millis(200), asked.read_u8()).await.is_err());
        drop(stream);
        let ended = tokio::time::timeout(Duration::from_secs(3), asked.read_u8()).await.expect("the provider goes on, and is paid for it");
        assert!(ended.is_err());
    }

    #[tokio::test]
    async fn a_lost_link_ends_a_request_without_a_verdict() {
        let mut plugin = Plugin::start().await;
        let (link, device) = Fake::start().await.pair(&mut plugin).await;
        plugin.hears(|message| message["device"]["online"] == true).await;
        let request = json!({ "device": device["id"], "request": { "op": "call", "endpoint": "session/list" } });
        plugin.output.send(7, kind::OPEN, request.to_string().into_bytes()).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        drop(link);
        let closed = plugin.frame(|frame| frame.channel == 7).await;
        assert_eq!((closed.kind, closed.payload.len()), (kind::CLOSE, 0), "{}", String::from_utf8_lossy(&closed.payload));
    }

    #[tokio::test]
    async fn a_device_cannot_pass_for_another_one() {
        let mut plugin = Plugin::start().await;
        let mut fake = Fake::start().await;
        fake.info.id = "somebody-else".into();
        fake.info.name = format!("Studio\u{1b}[2J\n{}", "x".repeat(500));
        let (_link, device) = fake.pair(&mut plugin).await;
        assert_eq!((&device["id"], &device["info"]["id"]), (&json!(fake.key.fingerprint().id()), &json!(fake.key.fingerprint().id())));
        let name = device["info"]["name"].as_str().unwrap();
        assert!(name.starts_with("Studio") && name.chars().count() < 80 && !name.chars().any(char::is_control), "{name:?}");
    }

    async fn join(guest: &Arc<Identity>, invitation: &PairingCode, name: &str, code: Option<String>) -> Result<Value> {
        let (link, _) = dial(guest, invitation.fingerprint, &invitation.addresses).await?;
        ask(&link, &Request::Join { secret: invitation.secret.clone(), name: Some(name.into()), code }).await
    }

    #[tokio::test]
    async fn an_invitation_belongs_to_the_first_device_that_uses_it() {
        let mut plugin = Plugin::start().await;
        let shown = plugin.ask(json!({ "op": "invite", "id": 1 })).await["value"].clone();
        let again = plugin.ask(json!({ "op": "invite", "id": 2 })).await["value"].clone();
        assert_eq!(shown, again, "closing the dialog changes nothing");
        let code_in = |shown: &Value| {
            let command = shown["command"].as_str().unwrap();
            command.split_whitespace().find(|word| word.starts_with("dshi1-")).unwrap().to_owned()
        };
        let invitation = PairingCode::decode(PairingCode::INVITE, &code_in(&shown)).unwrap();
        assert!(!shown["command"].as_str().unwrap().contains("join dshi1-"), "others could read it in the list of processes");

        let fake = Fake::start().await;
        let guest = Arc::new(Identity::ephemeral().unwrap());
        join(&guest, &invitation, "First", None).await.unwrap();
        let guest_event = plugin.hears(|message| message["event"] == "invited").await["guest"].clone();
        assert_eq!(guest_event, json!({ "invitation": shown["invitation"], "name": "First" }));
        let stranger = Arc::new(Identity::ephemeral().unwrap());
        let refused = join(&stranger, &invitation, "Second", Some(fake.code())).await.unwrap_err();
        assert_eq!(refused.downcast_ref::<Failure>().unwrap().code, "dshRemote/pairing-refused");
        let refused = join(&guest, &invitation, "First", Some(fake.code())).await.unwrap_err();
        assert!(refused.to_string().contains("another one"), "{refused}");
        let wrong = PairingCode { secret: "guessed".into(), ..PairingCode::decode(PairingCode::INVITE, &code_in(&shown)).unwrap() };
        assert!(join(&guest, &wrong, "First", None).await.is_err());

        // The next device gets a command of its own, and the first one goes on.
        let next = plugin.ask(json!({ "op": "invite", "id": 3 })).await["value"].clone();
        assert_ne!(next["invitation"], shown["invitation"]);
        join(&guest, &invitation, "First", None).await.unwrap();

        // An unused one ends as soon as the person wants another.
        let unused = PairingCode::decode(PairingCode::INVITE, &code_in(&next)).unwrap();
        let newest = plugin.ask(json!({ "op": "invite", "id": 4, "again": true })).await["value"].clone();
        assert_ne!(newest["invitation"], next["invitation"]);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(join(&stranger, &unused, "Second", None).await.is_err());
    }

    #[tokio::test]
    async fn an_invited_device_is_paired_and_its_invitation_ends() {
        let mut plugin = Plugin::start().await;
        let shown = plugin.ask(json!({ "op": "invite", "id": 1 })).await["value"].clone();
        let code = shown["command"].as_str().unwrap().split_whitespace().find(|word| word.starts_with("dshi1-")).unwrap().to_owned();
        let invitation = PairingCode::decode(PairingCode::INVITE, &code).unwrap();
        let fake = Fake::start().await;
        let greeting = async {
            drop(fake.greet().await);
            fake.greet().await
        };
        let (_link, joined) = tokio::join!(greeting, join(&fake.key, &invitation, "Guest", Some(fake.code())));
        joined.unwrap();
        let event = plugin.hears(|message| message["event"] == "invited").await;
        assert_eq!((&event["guest"]["invitation"], &event["guest"]["device"]), (&shown["invitation"], &json!(fake.key.fingerprint().id())));
        plugin.hears(|message| message["event"] == "invitationEnded" && message["invitation"] == shown["invitation"]).await;
    }

    /// A DSH that tells who it thinks is asking, and echoes on a stream.
    async fn fake_dsh(listener: TcpListener) {
        loop {
            let (socket, _) = listener.accept().await.unwrap();
            let service = hyper::service::service_fn(|mut request: hyper::Request<hyper::body::Incoming>| async move {
                let said = |name: &str| request.headers().get_all(name).iter().map(|value| value.to_str().unwrap().to_owned()).collect::<Vec<_>>();
                let answer = json!({ "path": request.uri().path(), "cookie": said("cookie"), "host": said("host"), "origin": said("origin") });
                let mut response = hyper::Response::new(full(answer.to_string()));
                if request.headers().contains_key("upgrade") {
                    *response.status_mut() = hyper::StatusCode::SWITCHING_PROTOCOLS;
                    response.headers_mut().insert("connection", "upgrade".parse().unwrap());
                    response.headers_mut().insert("upgrade", "websocket".parse().unwrap());
                    let upgraded = hyper::upgrade::on(&mut request);
                    tokio::spawn(async move {
                        let (mut read, mut write) = tokio::io::split(hyper_util::rt::TokioIo::new(upgraded.await.unwrap()));
                        let _ = tokio::io::copy(&mut read, &mut write).await;
                    });
                }
                std::io::Result::Ok(response)
            });
            let connection = hyper::server::conn::http1::Builder::new().serve_connection(hyper_util::rt::TokioIo::new(socket), service);
            tokio::spawn(connection.with_upgrades());
        }
    }

    /// One request of a phone on a connection of its own.
    async fn phone_asks(phone: &Identity, code: &PairingCode, request: hyper::Request<crate::upstream::AnyBody>) -> hyper::Response<hyper::body::Incoming> {
        let tls = crate::transport::call(phone, code.fingerprint, &code.addresses[0]).await.unwrap();
        let (mut sender, connection) = hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(tls)).await.unwrap();
        tokio::spawn(connection.with_upgrades());
        sender.send_request(request).await.unwrap()
    }

    async fn read(response: hyper::Response<hyper::body::Incoming>) -> Value {
        serde_json::from_slice(&http_body_util::BodyExt::collect(response.into_body()).await.unwrap().to_bytes()).unwrap()
    }

    #[tokio::test]
    async fn a_phone_is_let_in_once_it_is_paired_and_until_it_is_forgotten() {
        let mut plugin = Plugin::start().await;
        let dsh = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = dsh.local_addr().unwrap().to_string();
        tokio::spawn(fake_dsh(dsh));
        plugin.output.control(&json!({ "op": "host", "address": address, "secret": "s3cret" })).await.unwrap();
        let invited = plugin.ask(json!({ "op": "invitePhone", "id": 1 })).await;
        let code = PairingCode::decode(PairingCode::PHONE, invited["value"]["code"].as_str().unwrap()).unwrap();
        let (phone, other) = (Identity::ephemeral().unwrap(), Identity::ephemeral().unwrap());

        let list = || hyper::Request::get("/api/session/list").header("cookie", "dsh-remote-phone=mine").header("host", "evil").body(full("")).unwrap();
        let pair = |secret: &str| hyper::Request::post("/pair").body(full(json!({ "secret": secret, "name": "Pocket" }).to_string())).unwrap();
        assert_eq!(phone_asks(&phone, &code, list()).await.status(), 401);
        assert_eq!(phone_asks(&phone, &code, pair("wrong")).await.status(), 403);
        assert_eq!(phone_asks(&phone, &code, pair(&code.secret)).await.status(), 200);
        assert_eq!(phone_asks(&other, &code, pair(&code.secret)).await.status(), 403, "a code works once");
        assert_eq!(phone_asks(&other, &code, list()).await.status(), 401);

        let id = phone.fingerprint().id();
        let seen = read(phone_asks(&phone, &code, list()).await).await;
        assert_eq!(
            seen,
            json!({ "path": "/api/session/list", "cookie": [format!("dsh-remote-phone=s3cret.{id}")], "host": [address], "origin": [format!("http://{address}")] })
        );
        assert_eq!(phone_asks(&phone, &code, hyper::Request::get("/").body(full("")).unwrap()).await.status(), 404);

        let stream = hyper::Request::get("/api/remote.mux").header("connection", "upgrade").header("upgrade", "websocket").body(full("")).unwrap();
        let mut response = phone_asks(&phone, &code, stream).await;
        assert_eq!(response.status(), 101);
        let mut stream = hyper_util::rt::TokioIo::new(hyper::upgrade::on(&mut response).await.unwrap());
        tokio::io::AsyncWriteExt::write_all(&mut stream, b"ping").await.unwrap();
        let mut echo = [0u8; 4];
        stream.read_exact(&mut echo).await.unwrap();
        assert_eq!(&echo, b"ping");
        plugin.hears(|message| message["event"] == "phones" && message["phones"][0]["online"] == true).await;

        // A phone can leave by itself. Whether it hears an answer depends on who is faster.
        let invited = plugin.ask(json!({ "op": "invitePhone", "id": 3 })).await;
        let second = PairingCode::decode(PairingCode::PHONE, invited["value"]["code"].as_str().unwrap()).unwrap();
        assert_eq!(phone_asks(&other, &second, pair(&second.secret)).await.status(), 200);
        let tls = crate::transport::call(&other, second.fingerprint, &second.addresses[0]).await.unwrap();
        let (mut sender, connection) = hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(tls)).await.unwrap();
        tokio::spawn(connection);
        let _ = sender.send_request(hyper::Request::delete("/pair").body(full("")).unwrap()).await;
        plugin.hears(|message| message["event"] == "phones" && message["phones"].as_array().unwrap().len() == 1).await;
        assert_eq!(phone_asks(&other, &second, list()).await.status(), 401);

        // A full disk, say. The phone is out all the same, and the person hears that it may come back.
        let saved = plugin.folder.path().join("parent/phones.json");
        std::fs::remove_file(&saved).unwrap();
        std::fs::create_dir(&saved).unwrap();
        let forgotten = plugin.ask(json!({ "op": "forgetPhone", "id": 2, "phone": id })).await;
        assert!(forgotten["ok"] == false && forgotten.to_string().contains("could not be saved"), "{forgotten}");
        let ended = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut echo)).await.expect("the stream stays open");
        assert!(!matches!(ended, Ok(1..)));
        assert_eq!(phone_asks(&phone, &code, list()).await.status(), 401, "it is told");
        // With no phone left, nobody listens any more.
        for _ in 0..50 {
            if tokio::net::TcpStream::connect(&code.addresses[0]).await.is_err() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the port is still open");
    }
}
