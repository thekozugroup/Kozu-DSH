//! Keeps one DSH host running, and hands out a signed-in client to it.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use futures_util::FutureExt;
use rustix::process::{Pid, Signal, kill_process_group};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{Notify, oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::dsh::client::DshClient;
use crate::dsh::descendants::Descendants;
use crate::dsh::runtime::{Environment, Launch, Runtime, login_environment, own_environment};
use crate::log::LogFile;
use crate::paths::write_private;
use crate::proto::{Failure, HostState};
use crate::start::one_at_a_time;

/// First start on a slow disk includes preparing DSH's own files.
const START_TIMEOUT: Duration = Duration::from_secs(120);
/// DSH saves running work when asked to stop.
const STOP_TIMEOUT: Duration = Duration::from_secs(15);
/// How long a request waits for a host that is only just starting.
const PATIENCE: Duration = Duration::from_secs(45);
/// A host that ran this long starts over with a short restart delay.
const HEALTHY: Duration = Duration::from_secs(60);
const RESTART_DELAYS: [u64; 5] = [1, 2, 5, 15, 30];
/// How often this looks at the programs of the host and at its own files.
const ROUND: Duration = Duration::from_secs(20);
/// How often the sign-in is looked at. A machine that sleeps stops this clock.
const SIGN_IN_ROUND: Duration = Duration::from_secs(15 * 60);

/// What it takes to start the host.
pub struct Setup {
    /// The app or command a person chose, if any.
    pub configured: Option<PathBuf>,
    /// The DSH that `dsh-remote setup` may have installed.
    pub private_runtime: PathBuf,
    /// Adds this service's own variables to the person's environment.
    pub adapt: Box<dyn Fn(Environment) -> Result<Environment> + Send + Sync>,
    pub dsh_home: PathBuf,
    pub profile: &'static str,
    pub overlay: PathBuf,
    pub working_directory: PathBuf,
    /// Remembers the port: DSH ties each sign-in to one address.
    pub port_file: PathBuf,
    /// Remembers our sign-in.
    pub cookie_file: PathBuf,
    /// Remembers the process, so a crashed service can find it again.
    pub pid_file: PathBuf,
    /// How many threads are working.
    pub working: watch::Receiver<usize>,
    pub log: LogFile,
}

/// Where the host is in its life. `generation` counts its starts.
#[derive(Clone)]
pub struct Status {
    pub generation: u64,
    pub state: HostState,
    /// DSH version, once one was found.
    pub version: Option<String>,
    client: Option<DshClient>,
}

/// Handle to the supervised host.
#[derive(Clone)]
pub struct Host {
    status: watch::Receiver<Status>,
    restart: Arc<Notify>,
}

impl Host {
    /// Run a host until `stop` is cancelled. The returned task ends once the
    /// process is gone.
    pub fn start(setup: Setup, stop: CancellationToken) -> (Self, tokio::task::JoinHandle<()>) {
        let (publish, status) = watch::channel(Status { generation: 0, state: HostState::Starting, version: None, client: None });
        let restart = Arc::new(Notify::new());
        let task = tokio::spawn(supervise(setup, publish, restart.clone(), stop));
        (Self { status, restart }, task)
    }

    pub fn status(&self) -> watch::Receiver<Status> {
        self.status.clone()
    }

    /// The running host, waiting a moment for one that is starting.
    pub async fn client(&self) -> Result<DshClient> {
        let mut status = self.status.clone();
        let settled = tokio::time::timeout(PATIENCE, status.wait_for(|status| status.state != HostState::Starting)).await;
        match settled {
            Ok(Ok(status)) => match (&status.client, &status.state) {
                (Some(client), _) => Ok(client.clone()),
                (None, HostState::Failed { reason }) => {
                    bail!(Failure::new("dshRemote/host-failed", format!("DeepSeek Harness does not run on the device: {reason}")))
                }
                (None, _) => bail!(Failure::new("dshRemote/host-starting", "DeepSeek Harness is still starting on the device")),
            },
            _ => bail!(Failure::new("dshRemote/host-starting", "DeepSeek Harness is still starting on the device")),
        }
    }

    /// The running host, or nothing.
    pub fn ready(&self) -> Option<DshClient> {
        self.status.borrow().client.clone()
    }

    pub fn restart(&self) {
        self.restart.notify_one();
    }
}

async fn supervise(setup: Setup, publish: watch::Sender<Status>, restart: Arc<Notify>, stop: CancellationToken) {
    stop_leftover(&setup.pid_file, &setup.overlay, STOP_TIMEOUT).await;
    let mut failures = 0;
    let mut shell = own_environment();
    for generation in 1.. {
        publish.send_modify(|status| {
            status.generation = generation;
            // A retry in the background keeps showing why the last one failed.
            if !matches!(status.state, HostState::Failed { .. }) {
                status.state = HostState::Starting;
            }
            status.client = None;
        });
        let started = Instant::now();
        let outcome = run(&setup, &mut shell, &publish, &restart, &stop).await;
        if stop.is_cancelled() {
            return;
        }
        match outcome {
            Ok(()) => {
                failures = 0;
                publish.send_modify(|status| status.state = HostState::Starting);
            }
            Err(error) => {
                let reason = format!("{error:#}");
                tracing::error!(reason, "the DSH host stopped");
                publish.send_modify(|status| {
                    status.state = HostState::Failed { reason };
                    status.client = None;
                });
                if started.elapsed() > HEALTHY {
                    failures = 0;
                }
                let delay = RESTART_DELAYS[failures.min(RESTART_DELAYS.len() - 1)];
                failures += 1;
                tokio::select! {
                    () = tokio::time::sleep(Duration::from_secs(delay)) => {}
                    () = restart.notified() => {}
                    () = stop.cancelled() => return,
                }
            }
        }
    }
}

/// Run the host once. Returns `Ok` when it was asked to stop or restart.
/// `shell` is the person's environment, as it was found last.
async fn run(setup: &Setup, shell: &mut Environment, publish: &watch::Sender<Status>, restart: &Notify, stop: &CancellationToken) -> Result<()> {
    // Looked up at each start: the app and a thread's tools may have been
    // installed or updated since.
    let prepared = async {
        match login_environment().await {
            Ok(found) => *shell = found,
            Err(error) => tracing::warn!(error = format!("{error:#}"), "cannot read the login shell's environment"),
        }
        let environment = (setup.adapt)(shell.clone())?;
        let runtime = Runtime::find(setup.configured.as_deref(), &setup.private_runtime, &environment).await?;
        anyhow::Ok((environment, runtime))
    };
    let (environment, runtime) = tokio::select! {
        prepared = prepared => prepared?,
        () = stop.cancelled() => return Ok(()),
    };
    let version = runtime.version.clone();
    publish.send_modify(|status| status.version = Some(version));
    let port = port(&setup.port_file)?;
    let launch = Launch { dsh_home: &setup.dsh_home, profile: setup.profile, overlay: &setup.overlay, port };
    let installed = runtime.stamp();
    let mut command = runtime.host(&launch, &environment);
    command
        .current_dir(&setup.working_directory)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // Its own group, so nothing meant for this service reaches it.
        .process_group(0)
        .kill_on_drop(true);
    let mut child = one_at_a_time(|| command.spawn()).with_context(|| format!("cannot start {}", runtime.command.display()))?;
    let process = Process::new(&child, &setup.pid_file)?;

    let (address, found) = oneshot::channel();
    let last_words = Arc::new(std::sync::Mutex::new(String::new()));
    let stdout = child.stdout.take().context("the host has no output")?;
    let stderr = child.stderr.take().context("the host has no error output")?;
    tokio::spawn(read_output(stdout, setup.log.clone(), Some(address), None));
    let errors = tokio::spawn(read_output(stderr, setup.log.clone(), None, Some(last_words.clone())));

    let ended = |status: std::io::Result<std::process::ExitStatus>| async {
        // The reason is usually printed right before the end.
        let _ = tokio::time::timeout(Duration::from_secs(1), errors).await;
        let words = last_words.lock().map(|words| words.clone()).unwrap_or_default();
        let status = status.map_or_else(|error| error.to_string(), |status| status.to_string());
        if words.is_empty() { anyhow::anyhow!("it ended ({status})") } else { anyhow::anyhow!("{words} ({status})") }
    };

    let signed_in = async {
        let Ok(url) = found.await else {
            // It closed its output, so it is about to end.
            return std::future::pending().await;
        };
        DshClient::sign_in(&url, &setup.cookie_file).await
    };
    let client = tokio::select! {
        client = signed_in => client,
        status = child.wait() => return Err(ended(status).await),
        () = tokio::time::sleep(START_TIMEOUT) => Err(anyhow::anyhow!("it did not start within {} seconds", START_TIMEOUT.as_secs())),
        () = stop.cancelled() => { process.stop(&mut child).await; return Ok(()) }
    };
    let client = match client {
        Ok(client) => client,
        Err(error) => {
            process.stop(&mut child).await;
            return Err(error);
        }
    };
    tracing::info!(version = runtime.version, "the DSH host is ready");
    publish.send_modify(|status| {
        status.state = HostState::Ready;
        status.client = Some(client.clone());
    });

    // Whoever asked for a restart during the start has got one.
    let _ = restart.notified().now_or_never();
    let host = process.group.as_raw_nonzero().get();
    let mut descendants = Descendants::default();
    let crashed = tokio::select! {
        status = child.wait() => Some(status),
        () = stop.cancelled() => None,
        () = restart.notified() => None,
        () = keep_signed_in(&client) => None,
        () = attend(host, &mut descendants, ROUND, &setup.working, || runtime.stamp() != installed) => None,
    };
    if let Some(status) = crashed {
        let error = ended(status).await;
        descendants.end().await;
        return Err(error);
    }
    if !process.stop(&mut child).await {
        descendants.look(host).await;
        process.kill(&mut child).await;
        descendants.end().await;
    }
    Ok(())
}

/// Keep the list of the host's programs up to date. Returns when the host
/// should start over because DSH was updated: files it has not loaded yet are
/// gone. Nothing may be working then, not even a server that a thread started.
async fn attend(host: i32, descendants: &mut Descendants, round: Duration, working: &watch::Receiver<usize>, was_replaced: impl Fn() -> bool) {
    let mut rounds = 0;
    loop {
        descendants.look(host).await;
        // An update takes a moment to finish.
        rounds = if was_replaced() { rounds + 1 } else { 0 };
        if rounds > 2 && *working.borrow() == 0 && descendants.is_empty() {
            tracing::info!("DeepSeek Harness was updated here, so its new version starts");
            return;
        }
        tokio::time::sleep(round).await;
    }
}

/// Never returns.
async fn keep_signed_in(client: &DshClient) {
    loop {
        tokio::time::sleep(SIGN_IN_ROUND).await;
        if let Err(error) = client.renew_in_time().await {
            tracing::warn!(error = format!("{error:#}"), "cannot renew the DSH sign-in");
        }
    }
}

/// The host's own port: the one it had before, or a new one if that is taken.
fn port(file: &Path) -> Result<u16> {
    let free = |port: u16| std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).and_then(|socket| socket.local_addr());
    let known = std::fs::read_to_string(file).ok().and_then(|text| text.trim().parse().ok()).filter(|port| *port != 0);
    if let Some(address) = known.and_then(|port| free(port).ok()) {
        return Ok(address.port());
    }
    let port = free(0).context("this machine has no free port")?.port();
    write_private(file, port.to_string().as_bytes())?;
    Ok(port)
}

/// The host's process group, forgotten on disk once it has ended.
struct Process {
    group: Pid,
    pid_file: PathBuf,
}

impl Process {
    fn new(child: &Child, pid_file: &Path) -> Result<Self> {
        let id = child.id().context("the host ended at once")?;
        let group = i32::try_from(id).ok().and_then(Pid::from_raw).context("the host has no process id")?;
        write_private(pid_file, id.to_string().as_bytes())?;
        Ok(Self { group, pid_file: pid_file.to_owned() })
    }

    /// Returns whether it saved its work and ended by itself.
    async fn stop(&self, child: &mut Child) -> bool {
        let _ = kill_process_group(self.group, Signal::TERM);
        if tokio::time::timeout(STOP_TIMEOUT, child.wait()).await.is_ok() {
            return true;
        }
        tracing::warn!("the DSH host did not stop in time");
        false
    }

    async fn kill(&self, child: &mut Child) {
        let _ = kill_process_group(self.group, Signal::KILL);
        let _ = child.wait().await;
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // Whatever the host left running in its group ends with it.
        let _ = kill_process_group(self.group, Signal::KILL);
        let _ = std::fs::remove_file(&self.pid_file);
    }
}

/// Stop a host an earlier, killed service left behind: two hosts must never
/// share one data folder. The overlay path on its command line is the proof
/// that the process is ours and not a stranger with a recycled id.
async fn stop_leftover(pid_file: &Path, overlay: &Path, patience: Duration) {
    let Ok(text) = std::fs::read_to_string(pid_file) else { return };
    let Some(pid) = text.trim().parse().ok().and_then(Pid::from_raw) else { return };
    let is_ours = || async {
        let command = if cfg!(target_os = "linux") {
            tokio::fs::read(format!("/proc/{}/cmdline", text.trim())).await
        } else {
            one_at_a_time(|| Command::new("/bin/ps").args(["-ww", "-o", "command=", "-p", text.trim()]).output()).await.map(|output| output.stdout)
        };
        command.is_ok_and(|command| String::from_utf8_lossy(&command).contains(&*overlay.to_string_lossy()))
    };
    if is_ours().await {
        tracing::warn!("stopping a DSH host that an earlier run left behind");
        let mut descendants = Descendants::default();
        descendants.look(pid.as_raw_nonzero().get()).await;
        let _ = kill_process_group(pid, Signal::TERM);
        let deadline = Instant::now() + patience;
        let mut runs = is_ours().await;
        while runs && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(250)).await;
            runs = is_ours().await;
        }
        let _ = kill_process_group(pid, Signal::KILL);
        if runs {
            // It did not get to stop its commands.
            descendants.end().await;
        }
    }
    let _ = std::fs::remove_file(pid_file);
}

/// Copy output to the log, watching for the sign-in address on the way.
async fn read_output<R: AsyncRead + Unpin>(
    output: R,
    log: LogFile,
    mut address: Option<oneshot::Sender<String>>,
    last_words: Option<Arc<std::sync::Mutex<String>>>,
) {
    let mut lines = BufReader::new(output).split(b'\n');
    while let Ok(Some(line)) = lines.next_segment().await {
        let line = String::from_utf8_lossy(&line);
        let (shown, url) = without_token(line.trim_end());
        if let Some(url) = url
            && let Some(sender) = address.take()
        {
            let _ = sender.send(url);
        }
        log.line(&shown);
        if !shown.trim().is_empty()
            && let Some(Ok(mut words)) = last_words.as_deref().map(std::sync::Mutex::lock)
        {
            *words = shown.chars().take(300).collect();
        }
    }
}

/// Split a line into what may be logged and the sign-in address it contained.
fn without_token(line: &str) -> (String, Option<String>) {
    let Some(start) = line.find("http://127.0.0.1:") else { return (line.to_owned(), None) };
    let end = line[start..].find(char::is_whitespace).map_or(line.len(), |length| start + length);
    let url = &line[start..end];
    let Some(token) = url.find("token=") else { return (line.to_owned(), None) };
    let shown = format!("{}{}token=…{}", &line[..start], &url[..token], &line[end..]);
    (shown, Some(url.to_owned()))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_sign_in_address_is_used_but_never_logged() {
        let (shown, url) = without_token("dsh web: http://127.0.0.1:5000/?token=s3cret (ready)");
        assert_eq!(url.as_deref(), Some("http://127.0.0.1:5000/?token=s3cret"));
        assert_eq!(shown, "dsh web: http://127.0.0.1:5000/?token=… (ready)");
        assert_eq!(without_token("listening on http://127.0.0.1:1/").1, None);
    }

    #[test]
    fn the_host_keeps_its_port_unless_it_is_taken() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("port");
        // Below the range the system picks from, so no other test can get it.
        let free = |port: &u16| std::net::TcpListener::bind(("127.0.0.1", *port)).is_ok();
        let first = (20_000..40_000).find(free).unwrap();
        std::fs::write(&file, first.to_string()).unwrap();
        assert_eq!(port(&file).unwrap(), first);
        let _taken = std::net::TcpListener::bind(("127.0.0.1", first)).unwrap();
        let second = port(&file).unwrap();
        assert_ne!(second, first);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), second.to_string());
    }

    #[tokio::test]
    async fn an_update_waits_until_nothing_works() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = Runtime { command: dir.path().join("dsh"), version: String::new() };
        std::fs::write(&runtime.command, "old").unwrap();
        let installed = runtime.stamp();
        let mut host = Command::new("/bin/bash").args(["-c", "/bin/sleep 2 & wait; exec /bin/sleep 30"]).kill_on_drop(true).spawn().unwrap();
        let id = i32::try_from(host.id().unwrap()).unwrap();
        let (threads, working) = watch::channel(1);
        let mut descendants = Descendants::default();
        let mut attending = std::pin::pin!(attend(id, &mut descendants, Duration::from_millis(50), &working, || runtime.stamp() != installed));
        let mut returns_within = async |time: u64| tokio::time::timeout(Duration::from_millis(time), attending.as_mut()).await.is_ok();
        assert!(!returns_within(300).await, "nothing was updated");
        std::fs::write(dir.path().join("new"), "new").unwrap();
        std::fs::rename(dir.path().join("new"), &runtime.command).unwrap();
        assert!(!returns_within(500).await, "a thread works");
        threads.send_replace(0);
        assert!(!returns_within(300).await, "a program of a thread runs");
        assert!(returns_within(5000).await);
        host.kill().await.unwrap();
    }

    #[tokio::test]
    async fn a_stranger_with_a_recycled_id_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let mut stranger = Command::new("/bin/sleep").arg("30").process_group(0).kill_on_drop(true).spawn().unwrap();
        let pid_file = dir.path().join("dsh.pid");
        std::fs::write(&pid_file, stranger.id().unwrap().to_string()).unwrap();
        stop_leftover(&pid_file, Path::new("/some/overlay.yml"), STOP_TIMEOUT).await;
        assert!(stranger.try_wait().unwrap().is_none(), "the process still runs");
        assert!(!pid_file.exists());
    }

    #[tokio::test]
    async fn a_leftover_host_that_hangs_takes_its_commands_along() {
        let dir = tempfile::tempdir().unwrap();
        let mut host = Command::new("/bin/bash")
            .args(["-c", "trap '' TERM; set -m; /bin/sleep 60 & echo $!; while :; do /bin/sleep 1; done", "host", "/our/overlay.yml"])
            .stdout(Stdio::piped())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(host.stdout.take().unwrap()).read_line(&mut line).await.unwrap();
        let command = Pid::from_raw(line.trim().parse().unwrap()).unwrap();
        let pid_file = dir.path().join("dsh.pid");
        std::fs::write(&pid_file, host.id().unwrap().to_string()).unwrap();
        stop_leftover(&pid_file, Path::new("/our/overlay.yml"), Duration::from_millis(500)).await;
        host.wait().await.unwrap();
        assert!(rustix::process::test_kill_process(command).is_err(), "its command is gone too");
    }
}
