//! The service on a Child: keeps DSH running, lets paired Parents in, and
//! does what they ask.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use rustix::fs::{FlockOperation, flock};
use serde::{Deserialize, Serialize};
use serde_json::json;
use serde_json::value::RawValue;
use tokio::io::{AsyncRead, ReadHalf, WriteHalf};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::child::awake;
use crate::child::guard;
use crate::child::install;
use crate::child::layout::{Layout, PROFILE, Reach};
use crate::child::login;
use crate::child::projects::{Projects, check_root};
use crate::child::relay::{Links, Relay};
use crate::child::supplies::Supplies;
use crate::config::{self, Config};
use crate::dsh::client::StreamFrame;
use crate::dsh::host::{Host, Setup};
use crate::identity::{Fingerprint, Identity};
use crate::log::LogFile;
use crate::machine;
use crate::paths::{StateDir, home, write_atomic};
use crate::proto::{
    CallAnswer, DeviceInfo, Event, Failure, HEARTBEAT, HostState, LINK_TIMEOUT, MAX_PAYLOAD, PROTOCOL, Project, Request, Welcome, read_frame, read_json,
    refuse, reply, tag, write_frame, write_json, write_tagged,
};
use crate::transport::{Acceptor, Door, Link, Opener, Stream};
use crate::upstream::{full, head_of, receive_body, send_body};

const STATUS_FILE: &str = "status.json";
const LOCK_FILE: &str = "service.lock";
/// How long an unpaired peer may take to pair.
const PAIRING_TIME: Duration = Duration::from_secs(30);
/// How often this looks after its folders and files.
const ROUND: Duration = Duration::from_secs(3);
/// How long a Parent has to be away before threads settle down to wait for it.
/// It must be shorter than the relay's patience.
const ABSENCE: Duration = Duration::from_secs(30);

/// What the running service tells the command line.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub pid: u32,
    pub host: HostState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh_version: Option<String>,
    /// Names of the Parents that are connected now.
    pub connected: Vec<String>,
    /// Threads that are working now.
    pub running: usize,
}

/// Held for as long as the service runs: two would fight over one DSH home.
pub struct Lock(#[allow(dead_code)] File);

impl Lock {
    pub async fn take(state: &StateDir) -> Result<Self> {
        let file = File::options().create(true).truncate(false).write(true).open(state.path(LOCK_FILE))?;
        for _ in 0..20 {
            if flock(&file, FlockOperation::NonBlockingLockExclusive).is_ok() {
                return Ok(Self(file));
            }
            // The command line holds it for an instant to see whether we run.
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        bail!("dsh-remote is already running on this device")
    }

    /// Whether some service holds the lock now.
    pub fn is_held(state: &StateDir) -> bool {
        File::open(state.path(LOCK_FILE)).is_ok_and(|file| flock(&file, FlockOperation::NonBlockingLockShared).is_err())
    }
}

/// The last status the service wrote, if it is running.
pub fn status(state: &StateDir) -> Result<Option<Status>> {
    if !Lock::is_held(state) {
        return Ok(None);
    }
    Ok(Some(state.read_json(STATUS_FILE)?.unwrap_or_default()))
}

struct Service {
    state: StateDir,
    layout: Layout,
    fingerprint: Fingerprint,
    config: Mutex<Config>,
    projects: Projects,
    host: Host,
    relay: Relay,
    links: Links,
    supplies: Mutex<Supplies>,
    reach: Mutex<Reach>,
    /// The providers that threads wait for.
    paused: Mutex<HashSet<String>>,
    device: watch::Sender<DeviceInfo>,
    running: watch::Receiver<usize>,
    /// Two reports at once could end with the older one.
    publishing: Mutex<()>,
    /// Several Parents may bring a new version at the same time.
    updating: tokio::sync::Mutex<()>,
}

/// Run the service until `stop` is cancelled.
pub async fn run(state: StateDir, stop: CancellationToken) -> Result<()> {
    let _lock = Lock::take(&state).await?;
    // Until the first report, nobody may take an earlier run for this one.
    let _ = std::fs::remove_file(state.path(STATUS_FILE));
    let config = Config::load(&state)?.context("this device is not set up yet. Run: dsh-remote setup")?;
    check_root(&config.projects_root)?;
    let identity = Identity::load_or_create(&state)?;
    let acceptor = Acceptor::new(&identity)?;
    let layout = Layout::new(&state)?;
    layout.prepare(&config.projects_root)?;
    let _ = std::fs::remove_file(new_program(&layout));

    let address = SocketAddr::new(config.listen, config.port);
    let listener = TcpListener::bind(address).await.with_context(|| format!("cannot listen on {address}"))?;

    let links = Links::default();
    let relay = Relay::start(links.clone(), Vec::new(), stop.clone()).await?;
    let supplies = Mutex::new(Supplies::load(&state));
    let reach = Reach { listen: config.listen, hosts: machine::hosts(config.listen) };
    supply(&supplies, &state, &layout, &relay, &config, &reach, &HashSet::new(), |_| {})?;

    let adapt = {
        let (layout, key) = (layout.clone(), relay.key().to_owned());
        Box::new(move |environment| layout.environment(environment, &key))
    };
    let (count, running) = watch::channel(0);
    let (host, host_task) = Host::start(
        Setup {
            configured: config.dsh.clone(),
            private_runtime: layout.private_command(),
            adapt,
            dsh_home: layout.dsh_home.clone(),
            profile: PROFILE,
            overlay: layout.overlay.clone(),
            working_directory: layout.working_directory.clone(),
            port_file: layout.run.join("dsh.port"),
            cookie_file: layout.run.join("dsh.cookie"),
            pid_file: layout.run.join("dsh.pid"),
            working: running.clone(),
            log: LogFile::open(&layout.logs.join("dsh.log"))?,
        },
        stop.clone(),
    );
    let stay_awake = config.stay_awake;
    let service = Arc::new(Service {
        fingerprint: identity.fingerprint(),
        device: watch::Sender::new(device_info(&config, identity.fingerprint(), &host)?),
        projects: Projects::new(config.projects_root.clone(), state.clone()),
        config: Mutex::new(config),
        supplies,
        reach: Mutex::new(reach),
        paused: Mutex::default(),
        state,
        layout,
        host: host.clone(),
        relay,
        links,
        running,
        publishing: Mutex::default(),
        updating: tokio::sync::Mutex::default(),
    });
    tokio::spawn(awake::follow(host, count, stay_awake, stop.clone()));
    tokio::spawn(service.clone().follow_state(stop.clone()));
    tokio::spawn(service.clone().look_after(stop.clone()));
    tracing::info!(%address, "waiting for paired devices");
    service.listen(listener, acceptor, &stop).await;
    // The host saves running work before it ends.
    let _ = host_task.await;
    Ok(())
}

/// Where a newer dsh-remote is until it has installed itself.
fn new_program(layout: &Layout) -> PathBuf {
    layout.run.join("dsh-remote")
}

fn device_info(config: &Config, fingerprint: Fingerprint, host: &Host) -> Result<DeviceInfo> {
    let status = host.status();
    let status = status.borrow();
    Ok(DeviceInfo {
        id: fingerprint.id(),
        name: config.name.clone(),
        icon: config.icon.clone(),
        platform: machine::platform().to_owned(),
        arch: machine::arch().to_owned(),
        version: env!("CARGO_PKG_VERSION").to_owned(),
        dsh_version: status.version.clone(),
        host: status.state.clone(),
        home: home()?.to_string_lossy().into_owned(),
        projects_root: config.projects_root.to_string_lossy().into_owned(),
        host_generation: status.generation,
        advice: login::advice(),
    })
}

/// Change what Parents gave this device, and let everything that uses it know:
/// the relay, the file, and DSH. What came from a Parent that is not trusted
/// any more goes each time.
#[allow(clippy::too_many_arguments)]
fn supply(
    supplies: &Mutex<Supplies>,
    state: &StateDir,
    layout: &Layout,
    relay: &Relay,
    config: &Config,
    reach: &Reach,
    paused: &HashSet<String>,
    change: impl FnOnce(&mut Supplies),
) -> Result<()> {
    let mut supplies = lock(supplies);
    change(&mut supplies);
    supplies.keep_only(&config::parents(state)?);
    let offers = supplies.offers();
    relay.replace(offers.clone());
    supplies.save(state)?;
    layout.write_rules(&config.projects_root, reach, &supplies.rules())?;
    layout.write_overlay(&config.projects_root, &offers, &supplies.choices(), paused, relay)
}

impl Service {
    fn supply(&self, change: impl FnOnce(&mut Supplies)) -> Result<()> {
        let (reach, paused) = (lock(&self.reach).clone(), lock(&self.paused).clone());
        supply(&self.supplies, &self.state, &self.layout, &self.relay, &self.config(), &reach, &paused, change)
    }

    /// Put back what a cleaner removed, and do what the command line cannot:
    /// after `dsh-remote unpair`, nothing of that Parent may stay in use.
    async fn look_after(self: Arc<Self>, stop: CancellationToken) {
        let mut problem = None;
        let mut paused: HashMap<String, Instant> = HashMap::new();
        // DSH looks for a way to confine commands only once, so it has to start
        // again when there is one. The countdown lets the installation finish: it
        // may run in a terminal of this DSH.
        let mut rounds = if cfg!(target_os = "linux") && !login::can_confine() { 20 } else { 0 };
        while tokio::time::timeout(ROUND, stop.cancelled()).await.is_err() {
            self.layout.restore_cache(&self.config().projects_root);
            let now: HashSet<String> = self.relay.paused().await.into_iter().collect();
            paused.retain(|id, _| now.contains(id));
            for id in now {
                paused.entry(id).or_insert_with(Instant::now);
            }
            *lock(&self.paused) = paused.iter().filter(|(_, since)| since.elapsed() >= ABSENCE).map(|(id, _)| id.clone()).collect();
            let found = self.supply(|_| {}).err().map(|error| format!("{error:#}"));
            if let Some(error) = found.as_ref().filter(|_| found != problem) {
                tracing::error!(error, "cannot update the files DSH reads");
            }
            problem = found;
            // The person may just have done it.
            if !self.device.borrow().advice.is_empty() {
                self.publish();
            }
            if rounds > 0 && *self.running.borrow() == 0 && login::can_confine() {
                rounds -= 1;
                if rounds == 0 {
                    self.host.restart();
                }
            }
        }
    }

    /// Publish every change to Parents and to the command line.
    async fn follow_state(self: Arc<Self>, stop: CancellationToken) {
        let mut connected = Vec::new();
        let mut host = self.host.status();
        let mut links = self.links.subscribe();
        let mut running = self.running.clone();
        loop {
            let now = self.publish();
            for name in now.iter().filter(|name| !connected.contains(*name)) {
                tracing::info!(name, "connected");
            }
            for name in connected.iter().filter(|name| !now.contains(name)) {
                tracing::info!(name, "disconnected");
            }
            connected = now;
            tokio::select! {
                changed = host.changed() => if changed.is_err() { return },
                changed = links.changed() => if changed.is_err() { return },
                changed = running.changed() => if changed.is_err() { return },
                () = stop.cancelled() => return,
            }
        }
    }

    /// Returns the names of the connected Parents.
    fn publish(&self) -> Vec<String> {
        let _one = lock(&self.publishing);
        let info = match device_info(&self.config(), self.fingerprint, &self.host) {
            Ok(info) => info,
            Err(error) => {
                tracing::error!(error = format!("{error:#}"), "cannot describe this device");
                return Vec::new();
            }
        };
        let mut parents = config::parents(&self.state).unwrap_or_default();
        parents.retain(|parent| self.links.borrow().contains_key(&parent.fingerprint));
        let status = Status {
            pid: std::process::id(),
            host: info.host.clone(),
            dsh_version: info.dsh_version.clone(),
            connected: parents.into_iter().map(|parent| parent.name).collect(),
            running: *self.running.borrow(),
        };
        if let Err(error) = self.state.write_json(STATUS_FILE, &status) {
            tracing::warn!(error = format!("{error:#}"), "cannot write the status file");
        }
        self.device.send_if_modified(|current| {
            let changed = *current != info;
            *current = info;
            changed
        });
        status.connected
    }

    fn config(&self) -> Config {
        lock(&self.config).clone()
    }

    async fn listen(self: &Arc<Self>, listener: TcpListener, acceptor: Acceptor, stop: &CancellationToken) {
        // Whoever finds the port can come this far, so there is only so much
        // room, and nobody can take all of it.
        let (arrivals, strangers) = (Door::new(64, 8), Door::new(16, 4));
        loop {
            let (socket, peer) = tokio::select! {
                accepted = listener.accept() => match accepted {
                    Ok(accepted) => accepted,
                    Err(error) => {
                        tracing::warn!(%error, "cannot accept a connection");
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        continue;
                    }
                },
                () = stop.cancelled() => return,
            };
            let peer = peer.ip();
            let Some(arrival) = arrivals.enter(peer) else {
                tracing::debug!(%peer, "refused a connection: too many at once");
                continue;
            };
            let (service, acceptor, strangers, stop) = (self.clone(), acceptor.clone(), strangers.clone(), stop.child_token());
            tokio::spawn(async move {
                let greeting = async {
                    let (key, mut link) = acceptor.accept(socket).await?;
                    drop(arrival);
                    if !config::is_trusted(&service.state, key) {
                        let _place = strangers.enter(peer).context("too many devices want to pair at once")?;
                        tokio::time::timeout(PAIRING_TIME, service.pair(&mut link, key)).await.context("it did not pair in time")??;
                    }
                    anyhow::Ok((key, link))
                };
                match greeting.await {
                    Ok((key, link)) => service.serve(key, link, stop).await,
                    Err(error) => tracing::info!(%peer, reason = format!("{error:#}"), "turned a connection away"),
                }
            });
        }
    }

    /// Talk to an unpaired device until it has spent the pairing code.
    async fn pair(&self, link: &mut Link, key: Fingerprint) -> Result<()> {
        let mut stream = link.accept().await.context("it left without a word")?;
        let paired = async {
            let Request::Pair { secret, parent } = read_json(&mut stream).await? else { bail!(config::not_paired()) };
            config::pair(&self.state, &secret, key, &parent.name)?;
            tracing::info!(name = config::shown_name(&parent.name), "paired with a new device");
            Ok(())
        };
        match paired.await {
            Ok(()) => reply(&mut stream, &self.welcome()).await,
            Err(error) => {
                refuse(&mut stream, &error).await?;
                // Give the answer time to leave before the link closes.
                let _ = tokio::time::timeout(Duration::from_secs(2), read_frame(&mut stream, 0)).await;
                Err(error)
            }
        }
    }

    fn welcome(&self) -> Welcome {
        let config = self.config();
        let hosts = machine::hosts(config.listen);
        let addresses = hosts.iter().map(|host| format!("{host}:{}", config.port)).collect();
        // Threads name these addresses to the person.
        lock(&self.reach).hosts = hosts;
        Welcome { device: self.device.borrow().clone(), addresses }
    }

    /// Serve one paired Parent until the link ends.
    async fn serve(self: &Arc<Self>, key: Fingerprint, mut link: Link, stop: CancellationToken) {
        let opener = link.opener();
        let (heard, mut last) = watch::channel(Instant::now());
        let heard = Arc::new(heard);
        loop {
            let quiet_at = *last.borrow_and_update() + LINK_TIMEOUT;
            let stream = tokio::select! {
                stream = link.accept() => stream,
                _ = last.changed() => continue,
                () = tokio::time::sleep_until(quiet_at) => {
                    tracing::info!(parent = key.id(), "gave up a silent connection");
                    break;
                }
                () = stop.cancelled() => break,
            };
            let Some(stream) = stream else { break };
            if !config::is_trusted(&self.state, key) {
                break;
            }
            let (service, opener, heard, stop) = (self.clone(), opener.clone(), heard.clone(), stop.clone());
            tokio::spawn(async move {
                tokio::select! {
                    outcome = service.answer(key, &opener, stream, &heard, &stop) => if let Err(error) = outcome {
                        tracing::debug!(error = format!("{error:#}"), "a request ended early");
                    },
                    () = stop.cancelled() => {}
                }
            });
        }
        stop.cancel();
        self.links.send_if_modified(|links| {
            let Some(openers) = links.get_mut(&key) else { return false };
            let before = openers.len();
            openers.retain(|known| !known.same_link(&opener));
            let changed = openers.len() != before;
            if openers.is_empty() {
                links.remove(&key);
            }
            changed
        });
    }

    async fn answer(&self, key: Fingerprint, opener: &Opener, stream: Stream, heard: &watch::Sender<Instant>, link: &CancellationToken) -> Result<()> {
        let (mut read, mut write) = tokio::io::split(stream);
        let request = read_json(&mut read).await?;
        // A Parent may finish a request long after it was removed.
        if !config::is_trusted(&self.state, key) {
            link.cancel();
            return Ok(());
        }
        let outcome = match request {
            Request::Events => return self.events(key, read, write, heard, link).await,
            Request::Call { endpoint } => return self.call(&endpoint, read, write).await,
            Request::Open { endpoint } => return self.open(&endpoint, read, write).await,
            Request::Fetch { method, target, headers } => return self.fetch(&method, &target, &headers, read, write).await,
            Request::Hello { protocol, parent } => self.hello(key, opener, protocol, &parent.name).and_then(|welcome| to_raw(&welcome)),
            Request::Pair { secret, parent } => config::pair(&self.state, &secret, key, &parent.name).and_then(|()| to_raw(&self.welcome())),
            Request::CreateProject { name, reopen, avoid } => self.create_project(&name, reopen, &avoid).await.and_then(|created| to_raw(&created)),
            Request::SetDevice { name, icon } => self.set_device(name, icon).and_then(|device| to_raw(&device)),
            Request::SetModels { models } => self.supply(|supplies| supplies.set_models(key, models)).and_then(|()| to_raw(&())),
            Request::SetRules { rules } => self.supply(|supplies| supplies.set_rules(key, rules)).and_then(|()| to_raw(&())),
            Request::RestartHost => {
                self.host.restart();
                to_raw(&())
            }
            Request::Update => self.update(&mut read).await.and_then(|()| to_raw(&())),
            // Good news only once its keys are gone as well.
            Request::Unpair => config::distrust(&self.state, key).and_then(|_| self.supply(|_| {})).and_then(|()| to_raw(&())),
            Request::Join { .. } | Request::Upstream { .. } => Err(Failure::new("dshRemote/forbidden", "a Child does not offer this").into()),
        };
        match outcome {
            Ok(value) => reply(&mut write, &value).await,
            Err(error) => refuse(&mut write, &error).await,
        }
    }

    /// From here on the link counts: a Parent tries several addresses at once
    /// and says hello on only one of them.
    fn hello(&self, key: Fingerprint, opener: &Opener, protocol: u32, name: &str) -> Result<Welcome> {
        if protocol != PROTOCOL {
            // The Parent says it in a sentence of its own, with both names.
            let message = format!("This device speaks version {PROTOCOL} of the link, and the main computer version {protocol}");
            bail!(Failure::new("dshRemote/protocol", message).with(json!({ "protocol": PROTOCOL })));
        }
        config::rename(&self.state, key, name)?;
        self.links.send_modify(|links| links.entry(key).or_default().push(opener.clone()));
        Ok(self.welcome())
    }

    /// Make room for the newer version that a Parent brings. If that works, this
    /// service ends before this does.
    async fn update(&self, read: &mut ReadHalf<Stream>) -> Result<()> {
        let _one = self.updating.lock().await;
        // The Parent sends no more than fits in between until this reads.
        self.running.clone().wait_for(|running| *running == 0).await?;
        let program = read_frame(read, MAX_PAYLOAD).await?.context("the program is missing")?;
        let file = new_program(&self.layout);
        write_atomic(&file, &program, 0o700)?;
        tracing::info!("a main computer brings a newer dsh-remote");
        let outcome = install::hand_over_to(&file, &self.config().projects_root).await;
        let _ = std::fs::remove_file(&file);
        outcome.inspect_err(|error| tracing::error!(error = format!("{error:#}"), "cannot update dsh-remote"))
    }

    async fn events(
        &self,
        key: Fingerprint,
        mut read: ReadHalf<Stream>,
        mut write: WriteHalf<Stream>,
        heard: &watch::Sender<Instant>,
        link: &CancellationToken,
    ) -> Result<()> {
        let mut device = self.device.subscribe();
        device.mark_changed();
        let mut beat = tokio::time::interval(HEARTBEAT);
        loop {
            let event = tokio::select! {
                changed = device.changed() => {
                    changed?;
                    Event::Device { device: Box::new(device.borrow_and_update().clone()) }
                }
                _ = beat.tick() => Event::Alive,
            };
            // Someone may have run `dsh-remote unpair` here in the meantime.
            if !config::is_trusted(&self.state, key) {
                link.cancel();
                return Ok(());
            }
            write_json(&mut write, &event).await?;
            read_frame(&mut read, 0).await?.context("the Parent stopped listening")?;
            heard.send_replace(Instant::now());
        }
    }

    async fn call(&self, endpoint: &str, mut read: ReadHalf<Stream>, mut write: WriteHalf<Stream>) -> Result<()> {
        let payload = read_payload(&mut read).await?;
        let called = async {
            guard::check(endpoint, &payload)?;
            self.host.client().await?.call(endpoint, &payload).await
        };
        let answer = tokio::select! {
            answer = called => answer,
            () = left(&mut read) => return Ok(()),
        };
        let answer = match answer {
            Ok(answer) => answer,
            Err(error) => return refuse(&mut write, &error).await,
        };
        let (paths, bytes): (Vec<_>, Vec<_>) = answer.attachments.into_iter().map(|part| (part.path, part.bytes)).unzip();
        reply(&mut write, &CallAnswer { result: answer.result, attachments: paths }).await?;
        for bytes in bytes {
            write_frame(&mut write, &bytes).await?;
        }
        Ok(())
    }

    async fn open(&self, endpoint: &str, mut read: ReadHalf<Stream>, mut write: WriteHalf<Stream>) -> Result<()> {
        let payload = read_payload(&mut read).await?;
        let opened = async {
            guard::check(endpoint, &payload)?;
            self.host.client().await?.open(endpoint, &payload).await
        };
        let (mut sender, mut receiver) = match opened.await {
            Ok(opened) => opened,
            Err(error) => return refuse(&mut write, &error).await,
        };
        reply(&mut write, &()).await?;
        let down = async {
            loop {
                match receiver.next().await {
                    Ok(StreamFrame::Item(value)) => write_tagged(&mut write, Some(tag::ITEM), value.get().as_bytes()).await?,
                    Ok(StreamFrame::End) => return anyhow::Ok(write_tagged(&mut write, Some(tag::END), b"").await?),
                    Ok(StreamFrame::Error(error)) => {
                        return Ok(write_tagged(&mut write, Some(tag::ERROR), error.get().as_bytes()).await?);
                    }
                    Err(error) => {
                        // Not DSH's verdict on the stream: its process went away.
                        let failure = Failure::new("dshRemote/host-lost", format!("{error:#}"));
                        return Ok(write_tagged(&mut write, Some(tag::ERROR), &serde_json::to_vec(&failure)?).await?);
                    }
                }
            }
        };
        let up = async {
            while let Some(frame) = read_frame(&mut read, MAX_PAYLOAD).await? {
                match frame.split_first() {
                    Some((&tag::ITEM, value)) => sender.item(serde_json::from_slice(value)?).await?,
                    Some((&tag::END, _)) => sender.end().await?,
                    _ => bail!("the Parent sent an unknown frame"),
                }
            }
            Ok(())
        };
        let ended = tokio::select! { ended = down => ended, ended = up => ended };
        // Dropping the socket would do, but this lets DSH end the stream at once.
        let _ = tokio::time::timeout(Duration::from_secs(1), sender.close()).await;
        ended
    }

    async fn fetch(&self, method: &str, target: &str, headers: &[(String, String)], read: ReadHalf<Stream>, mut write: WriteHalf<Stream>) -> Result<()> {
        let body = if method == "POST" { receive_body(read) } else { full("") };
        let fetched = async { self.host.client().await?.fetch(method, target, headers, body).await };
        match fetched.await {
            Ok(response) => {
                reply(&mut write, &head_of(response.status(), response.headers())).await?;
                send_body(&mut write, response.into_body()).await
            }
            Err(error) => refuse(&mut write, &error).await,
        }
    }

    async fn create_project(&self, name: &str, reopen: bool, avoid: &[String]) -> Result<serde_json::Value> {
        #[derive(Deserialize)]
        struct Created {
            workspace: Workspace,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Workspace {
            workspace_id: String,
            title: String,
        }
        // First of all: without DSH there is nothing to put into a folder.
        let client = self.host.client().await?;
        let project = self.projects.create(name, reopen, avoid)?;
        let created: Result<Created> = client.ask("workspace/create", json!({ "request": { "path": project.path } })).await;
        let workspace = match created {
            Ok(created) => created.workspace,
            Err(error) => {
                if !reopen {
                    self.projects.discard(&project);
                }
                return Err(error);
            }
        };
        if workspace.title != project.name && workspace.title == folder_name(&project) {
            let renamed: Result<serde_json::Value> =
                client.ask("workspace/rename", json!({ "request": { "workspaceId": workspace.workspace_id, "title": project.name } })).await;
            if let Err(error) = renamed {
                // The project works under its folder's name, too.
                tracing::warn!(error = format!("{error:#}"), "cannot name the project");
            }
        }
        Ok(json!({ "project": project, "workspaceId": workspace.workspace_id }))
    }

    fn set_device(&self, name: Option<String>, icon: Option<crate::proto::Icon>) -> Result<DeviceInfo> {
        {
            let mut config = lock(&self.config);
            let mut changed = config.clone();
            if let Some(name) = name {
                changed.name = config::clean_name(&name)?;
            }
            if icon.is_some() {
                changed.icon = icon;
            }
            changed.save(&self.state)?;
            *config = changed;
        }
        self.publish();
        Ok(self.device.borrow().clone())
    }
}

fn lock<T>(shared: &Mutex<T>) -> MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

fn folder_name(project: &Project) -> &str {
    project.path.rsplit('/').next().unwrap_or_default()
}

fn to_raw<T: Serialize>(value: &T) -> Result<Box<RawValue>> {
    Ok(serde_json::value::to_raw_value(value)?)
}

async fn read_payload<R: AsyncRead + Unpin>(read: &mut R) -> Result<Box<RawValue>> {
    let bytes = read_frame(read, MAX_PAYLOAD).await?.context("the request has no payload")?;
    Ok(serde_json::from_slice(&bytes)?)
}

/// Resolve when the other side gives the request up.
async fn left<R: AsyncRead + Unpin>(read: &mut R) {
    while let Ok(Some(_)) = read_frame(read, 0).await {}
}
