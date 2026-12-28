//! The `dsh-remote` command.

use std::io::{ErrorKind, IsTerminal, Write};
use std::net::{IpAddr, SocketAddr};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use clap::{Args, Parser, Subcommand};
use tokio::net::TcpSocket;
use tokio_util::sync::CancellationToken;
use tracing_subscriber::EnvFilter;

use crate::child::install::{self, command_name};
use crate::child::layout::{Layout, Tools};
use crate::child::login::{self, Service};
use crate::child::projects::{Projects, check_root, default_root};
use crate::child::{outside, service, supplies};
use crate::config::{self, Config, PAIRING_LIFETIME, TrustedParent};
use crate::dsh::runtime::{DSH_VERSION, NotInstalled, Runtime, login_environment, own_environment};
use crate::hub::device::{ask, dial};
use crate::hub::{self, ssh};
use crate::identity::{Fingerprint, Identity, is_own};
use crate::log::LogFile;
use crate::machine;
use crate::paths::{StateDir, home, remove_tree, tree_size};
use crate::proto::{DEFAULT_PORT, HostState, PairingCode, Request};
use crate::say::{say, show};

/// Runs DeepSeek Harness projects on this device for the app on another one.
#[derive(Parser)]
#[command(name = "dsh-remote", version, max_term_width = 100)]
struct Cli {
    #[command(subcommand)]
    command: Action,
}

#[derive(Subcommand)]
enum Action {
    /// Set this device up, start it now and at every login, and print a pairing code
    Setup(SetupOptions),
    /// Set this device up and connect it to the app that showed you this code
    Join {
        #[arg(required_unless_present = "code_file")]
        code: Option<String>,
        /// Read the code from a file, where nobody else can see it
        #[arg(long, hide = true, value_name = "FILE")]
        code_file: Option<PathBuf>,
        #[command(flatten)]
        options: SetupOptions,
    },
    /// Print a new pairing code, which works once
    Pair,
    /// Show what this device is doing
    Status,
    /// List the project folders, and anything that does not belong among them
    Projects,
    /// Show how much the downloads of threads take up, and delete them with --apply
    Clean {
        #[arg(long)]
        apply: bool,
    },
    /// Show the logs
    Logs {
        /// Keep showing new lines
        #[arg(short, long)]
        follow: bool,
        #[arg(short = 'n', long, default_value_t = 60)]
        lines: u32,
    },
    /// Look for problems
    Doctor,
    /// Forget a main computer, and delete what it sent here, keys included
    Unpair {
        /// Its name, as `dsh-remote status` shows it [default: the only one]
        name: Option<String>,
        #[arg(long, conflicts_with = "name")]
        all: bool,
    },
    /// Start the service
    Start,
    /// Stop the service until the next login
    Stop,
    /// Remove dsh-remote from this device. Project folders always stay
    Uninstall {
        /// Also delete the threads, settings and downloads
        #[arg(long)]
        purge: bool,
    },
    /// Run the service in this terminal
    Serve,
    /// The other end, started by the DSH plugin
    #[command(hide = true)]
    Hub,
}

#[derive(Args, Default)]
struct SetupOptions {
    /// Name shown in the app [default: this computer's name]
    #[arg(long)]
    name: Option<String>,
    /// Folder that gets one folder per project [default: ~/Developer/DSH]
    #[arg(long, value_name = "FOLDER")]
    projects: Option<PathBuf>,
    /// Port the app connects to [default: 47800, or the next free one]
    #[arg(long)]
    port: Option<u16>,
    /// Accept connections on this address only [default: every network]
    #[arg(long, value_name = "ADDRESS")]
    listen: Option<IpAddr>,
    /// DeepSeek Harness app or `dsh` command to use [default: found automatically]
    #[arg(long, value_name = "PATH")]
    dsh: Option<PathBuf>,
    /// Let this device sleep between threads even while it is plugged in
    #[arg(long)]
    allow_sleep: bool,
    /// Keep this device awake while it is plugged in [the default]
    #[arg(long, conflicts_with = "allow_sleep")]
    stay_awake: bool,
    /// Do not ask before downloading DeepSeek Harness
    #[arg(short, long)]
    yes: bool,
    /// The main computer that runs this from afar
    #[arg(long, hide = true, value_name = "FINGERPRINT")]
    main: Option<Fingerprint>,
    /// Interrupt nothing that runs here
    #[arg(long, hide = true)]
    when_idle: bool,
}

pub fn main() -> ExitCode {
    // ssh starts this program to ask something, with nothing but the text.
    if let Some(socket) = std::env::var_os(ssh::SOCKET) {
        return ssh::ask(&socket);
    }
    let cli = Cli::parse();
    match run(cli.command) {
        Ok(code) => code,
        Err(error) => {
            let _ = writeln!(std::io::stderr(), "dsh-remote: {error:#}");
            ExitCode::FAILURE
        }
    }
}

fn run(action: Action) -> Result<ExitCode> {
    match action {
        Action::Setup(options) => {
            prefer_newer()?;
            leave_service()?;
            let state = setup(options)?;
            if !outside::is_alone() {
                print_code(&state, &configured(&state)?)?;
            }
        }
        Action::Join { code, code_file, options } => {
            prefer_newer()?;
            leave_service()?;
            let code = match code_file {
                Some(file) => std::fs::read_to_string(&file).with_context(|| format!("cannot read {}", file.display()))?,
                None => code.unwrap_or_default(),
            };
            join(&code, options)?;
        }
        Action::Pair => {
            let state = StateDir::child()?;
            let config = configured(&state)?;
            if !service::Lock::is_held(&state) {
                bail!("the service is not running. {}", how_to_start()?);
            }
            print_code(&state, &config)?;
        }
        Action::Status => status()?,
        Action::Projects => projects()?,
        Action::Clean { apply } => clean(apply)?,
        Action::Logs { follow, lines } => logs(follow, lines)?,
        Action::Doctor => return doctor(),
        Action::Unpair { name, all } => unpair(name.as_deref(), all)?,
        Action::Start => login_service()?.start()?,
        Action::Stop => login_service()?.stop()?,
        Action::Uninstall { purge } => {
            leave_service()?;
            uninstall(purge)?;
        }
        Action::Serve => serve()?,
        Action::Hub => run_hub()?,
    }
    Ok(ExitCode::SUCCESS)
}

fn runtime() -> Result<tokio::runtime::Runtime> {
    Ok(tokio::runtime::Builder::new_multi_thread().enable_all().build()?)
}

/// `DSH_REMOTE_LOG=debug` shows more.
fn filter() -> EnvFilter {
    EnvFilter::try_from_env("DSH_REMOTE_LOG").unwrap_or_else(|_| EnvFilter::new("info"))
}

fn configured(state: &StateDir) -> Result<Config> {
    Config::load(state)?.with_context(|| format!("this device is not set up yet. Run: {} setup", command_name()))
}

fn login_service() -> Result<Service> {
    Service::new()?.with_context(|| format!("dsh-remote has no login service on this system. Keep this running instead: {} serve", command_name()))
}

fn how_to_start() -> Result<String> {
    let name = command_name();
    Ok(if Service::new()?.is_some() { format!("Start it with: {name} start") } else { format!("Keep this running: {name} serve") })
}

/// Hand over to the installed program if it is newer than this one.
fn prefer_newer() -> Result<()> {
    let Some(newer) = install::newer_program()? else { return Ok(()) };
    say!("A newer dsh-remote is installed here already, so that one goes on.");
    let error = Command::new(&newer).args(std::env::args_os().skip(1)).exec();
    Err(error).with_context(|| format!("cannot run {}", newer.display()))
}

/// For commands that end the service: they must not end with it.
fn leave_service() -> Result<()> {
    if Service::new()?.is_some() { outside::leave() } else { Ok(()) }
}

/// A folder or file that a person named. Shells leave `~` alone in `--projects=~/Work`.
fn typed(path: &Path) -> Result<PathBuf> {
    match path.strip_prefix("~") {
        Ok(rest) => Ok(home()?.join(rest)),
        Err(_) => Ok(std::path::absolute(path)?),
    }
}

async fn person_environment() -> crate::dsh::runtime::Environment {
    login_environment().await.unwrap_or_else(|_| own_environment())
}

/// Set this device up, or bring it up to date.
fn setup(options: SetupOptions) -> Result<StateDir> {
    let service = Service::new()?;
    let was_loaded = service.as_ref().is_some_and(Service::is_loaded);
    let done = bring_up(options, service.as_ref());
    // Without it nobody could reach this device to try again.
    if let Some(service) = service
        && done.is_err()
        && was_loaded
        && !service.is_loaded()
    {
        let _ = service.start();
    }
    done
}

fn bring_up(options: SetupOptions, service: Option<&Service>) -> Result<StateDir> {
    let state = StateDir::child()?;
    let is_cancelled = Arc::new(AtomicBool::new(false));
    if let Some(main) = options.main {
        not_the_main_computer(&state, main)?;
        if service.is_none() {
            bail!("this Linux does not use systemd, so nothing here could start dsh-remote. The README of dsh-remote tells how to set it up by hand");
        }
        // The main computer keeps this input open for as long as it waits.
        let is_cancelled = is_cancelled.clone();
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
            is_cancelled.store(true, Ordering::Relaxed);
        });
    }
    let before = Config::load(&state)?;
    let mut config = match before.clone() {
        Some(config) => config,
        None => Config {
            name: config::shown_name(&machine::name()),
            icon: None,
            listen: config::default_listen(),
            port: usual_port(),
            projects_root: default_root()?,
            stay_awake: true,
            dsh: None,
        },
    };
    let is_named = options.name.is_some();
    if let Some(name) = options.name {
        config.name = config::clean_name(&name)?;
    }
    if let Some(projects) = options.projects {
        config.projects_root = typed(&projects)?;
    }
    if let Some(dsh) = options.dsh {
        config.dsh = Some(typed(&dsh)?);
    }
    config.port = options.port.unwrap_or(config.port);
    config.listen = options.listen.unwrap_or(config.listen);
    config.stay_awake = options.stay_awake || (config.stay_awake && !options.allow_sleep);
    check_root(&config.projects_root)?;
    // The service could not start where it cannot listen, and from afar nobody
    // could change that again. The port it holds now needs no look.
    let is_held = before.as_ref().is_some_and(|before| before.port == config.port) && service::Lock::is_held(&state);
    try_address(config.listen, if is_held { 0 } else { config.port })
        .with_context(|| format!("cannot listen on {}", SocketAddr::new(config.listen, config.port)))?;
    std::fs::create_dir_all(&config.projects_root).with_context(|| format!("cannot create {}", config.projects_root.display()))?;

    let layout = Layout::new(&state)?;
    layout.prepare(&config.projects_root)?;
    let program = install::Program::running()?;
    // A terminal of this device closes with the service, so all that its person
    // has to know comes before that.
    let has_moved = before.is_some_and(|before| (before.listen, before.port) != (config.listen, config.port));
    let part = || -> Result<()> {
        if is_cancelled.load(Ordering::Relaxed) {
            bail!("the setup was cancelled");
        }
        if !service.is_some_and(Service::is_loaded) {
            return Ok(());
        }
        // A harness that is just back needs a moment to take up its threads
        // again. Stopped before that, it would leave them waiting for a person.
        let mut quiet = 0;
        while options.when_idle && quiet < 8 {
            let is_busy = service::status(&state)?.is_some_and(|status| status.running > 0 || status.host == HostState::Starting);
            quiet = if is_busy { 0 } else { quiet + 1 };
            std::thread::sleep(Duration::from_secs(2));
        }
        if has_moved && outside::is_outside() {
            print_code(&state, &config)?;
            show!("Copy it now, because this terminal closes. Then press Enter: ");
            if std::io::stdin().read_line(&mut String::new())? == 0 {
                bail!("nothing was changed");
            }
        }
        outside::say_goodbye()
    };
    find_or_install_dsh(&config, &layout, options.yes, || part().and_then(|()| service.map_or(Ok(()), Service::stop)))?;
    part()?;
    // The page of a main computer may have changed these in the meantime.
    if let Some(now) = Config::load(&state)? {
        config.icon = now.icon;
        if !is_named {
            config.name = now.name;
        }
    }
    config.save(&state)?;

    let program = program.install()?;
    match service {
        Some(service) => {
            service.install(&program, &layout.logs)?;
            wait_until_ready(&state)?;
        }
        None => say!("This system does not start dsh-remote by itself, because it does not use systemd. Keep this running:\n\n  {} serve\n", program.display()),
    }
    say!("  Name       {}", config.name);
    say!("  Projects   {}", config.projects_root.display());
    say!("  Rules      {}", describe_rules(&layout)?);
    say!("  Command    {}\n", program.display());
    if cfg!(target_os = "macos") {
        if config.stay_awake {
            say!("- This Mac now stays awake while it is plugged in. To change that: {} setup --allow-sleep", command_name());
        } else {
            say!("- This Mac may sleep, and threads then wait. To keep it awake while it is plugged in: {} setup --stay-awake", command_name());
        }
        say!("- Closing the lid of a laptop still puts it to sleep, and its threads wait.");
        say!("- After a restart, threads go on once somebody has logged in on this Mac.\n");
    }
    for advice in login::advice() {
        say!("- {advice}\n");
    }
    let path = runtime()?.block_on(person_environment()).into_iter().find(|(name, _)| name == "PATH");
    if !install::is_on_path(path.as_ref().map(|(_, value)| value.as_os_str())) {
        say!("To run it as just `dsh-remote`, enter this once and open a new terminal:\n");
        let uses_zsh = std::env::var("SHELL").is_ok_and(|shell| shell.ends_with("zsh"));
        let file = if cfg!(target_os = "macos") {
            ".zprofile"
        } else if uses_zsh {
            ".zshrc"
        } else {
            ".bashrc"
        };
        say!("  echo 'export PATH=\"$HOME/.local/bin:$PATH\"' >> ~/{file}\n");
    }
    Ok(state)
}

/// The port of a new device. Main computers learn it from the pairing code, so
/// the next one does as well if another program has it.
fn usual_port() -> u16 {
    (DEFAULT_PORT..DEFAULT_PORT + 20).find(|port| try_address(config::default_listen(), *port).is_ok()).unwrap_or(DEFAULT_PORT)
}

/// Whether the service could listen there. This does not listen itself: the
/// firewall would ask about a program that may only be a download.
fn try_address(listen: IpAddr, port: u16) -> std::io::Result<()> {
    let socket = if listen.is_ipv4() { TcpSocket::new_v4()? } else { TcpSocket::new_v6()? };
    socket.set_reuseaddr(true)?;
    socket.bind(SocketAddr::new(listen, port))
}

/// `ready` runs right before the DSH that the service uses goes.
fn find_or_install_dsh(config: &Config, layout: &Layout, yes: bool, ready: impl FnOnce() -> Result<()>) -> Result<()> {
    let private = layout.private_command();
    let found = runtime()?.block_on(async { Runtime::find(config.dsh.as_deref(), &private, &person_environment().await).await });
    match found {
        Ok(found) if found.command == private && found.version != DSH_VERSION => {
            say!("The DeepSeek Harness that dsh-remote installed here is version {}, and this dsh-remote was made for {DSH_VERSION}.", found.version);
        }
        Ok(found) => {
            say!("Using DeepSeek Harness {} ({})", found.version, found.command.display());
            return install::clear_leftovers(layout);
        }
        Err(error) if config.dsh.is_some() => return Err(error),
        Err(error) if error.is::<NotInstalled>() => say!("DeepSeek Harness is not on this device."),
        Err(error) => {
            say!("The DeepSeek Harness on this device cannot be used: {error:#}.");
            say!("Update or repair it and run this command again, or let dsh-remote get one of its own.");
        }
    }
    confirm_download(yes)?;
    // Threads go on with the earlier one until the new one is complete.
    install::install_dsh(layout, ready)
}

fn wait_until_ready(state: &StateDir) -> Result<()> {
    say!("Starting DeepSeek Harness…");
    let waiting = Instant::now();
    loop {
        std::thread::sleep(Duration::from_secs(1));
        match service::status(state)?.map(|status| status.host) {
            Some(HostState::Ready) => break,
            Some(HostState::Failed { reason }) => bail!("DeepSeek Harness does not start: {reason}. More in: {} logs", command_name()),
            _ if waiting.elapsed() > Duration::from_secs(150) => bail!("the service did not start. More in: {} logs", command_name()),
            _ => {}
        }
    }
    say!("Ready.\n");
    Ok(())
}

/// Each computer is one or the other.
fn not_the_main_computer(state: &StateDir, main: Fingerprint) -> Result<()> {
    if is_own(&state.root().with_file_name("parent"), main) {
        bail!("this is your main computer. Choose the one that should become its device");
    }
    Ok(())
}

/// What the threads here are told about keeping this device in order.
fn describe_rules(layout: &Layout) -> Result<String> {
    let tools = Tools::of(layout)?;
    let policy = tools
        .policy
        .map_or_else(|| "built-in rules, or the maintenance policy of your main computer if it has one".to_owned(), |path| path.display().to_string());
    Ok(format!("{policy}{}", if tools.cleanos { ", with cleanos" } else { ", without cleanos (not installed)" }))
}

fn confirm_download(yes: bool) -> Result<()> {
    say!("Its command-line version needs up to 1 GB, in a folder that only dsh-remote uses. It comes from nodejs.org and npmjs.com.");
    if yes {
        return Ok(());
    }
    if !std::io::stdin().is_terminal() {
        bail!("add --yes to download it, or install the DeepSeek Harness app first");
    }
    show!("Download it now? [Y/n] ");
    let mut answer = String::new();
    let length = std::io::stdin().read_line(&mut answer)?;
    // Not even an empty line comes from a terminal that was closed.
    if length == 0 || !matches!(answer.trim().to_ascii_lowercase().as_str(), "" | "y" | "yes") {
        bail!("nothing was installed");
    }
    Ok(())
}

/// A fresh pairing code for this device.
fn device_code(state: &StateDir, config: &Config) -> Result<String> {
    let addresses = machine::addresses(config.listen, config.port);
    if addresses.is_empty() {
        bail!("this device is not connected to a network");
    }
    let fingerprint = Identity::load_or_create(state)?.fingerprint();
    PairingCode { addresses, fingerprint, secret: config::offer_pairing(state)? }.encode(PairingCode::DEVICE)
}

fn print_code(state: &StateDir, config: &Config) -> Result<()> {
    say!("In DeepSeek Harness on your main computer, open Remote in the sidebar, choose Add device, then \"Use a command instead\", and paste this code.");
    say!("It works once, for {} minutes:\n", PAIRING_LIFETIME.as_secs() / 60);
    say!("{}\n", device_code(state, config)?);
    Ok(())
}

fn join(code: &str, options: SetupOptions) -> Result<()> {
    #[derive(serde::Deserialize)]
    struct Joined {
        name: String,
    }
    let invitation = PairingCode::decode(PairingCode::INVITE, code)?;
    let state = StateDir::child()?;
    not_the_main_computer(&state, invitation.fingerprint)?;
    let identity = Arc::new(Identity::load_or_create(&state)?);
    let name = options.name.clone().or(Config::load(&state)?.map(|config| config.name)).unwrap_or_else(machine::name);
    let knock = |code: Option<String>| -> Result<String> {
        let request = Request::Join { secret: invitation.secret.clone(), name: Some(name.clone()), code };
        let joined: Joined = runtime()?.block_on(async {
            let (link, _) = dial(&identity, invitation.fingerprint, &invitation.addresses).await.context("cannot reach your main computer")?;
            ask(&link, &request).await
        })?;
        Ok(config::shown_name(&joined.name))
    };
    // First of all: it keeps the invitation open while this device gets ready,
    // and an invitation that is over should not cost a download.
    say!("Found {}.", knock(None)?);
    setup(options)?;
    let config = configured(&state)?;
    let connected =
        if service::Lock::is_held(&state) { knock(Some(device_code(&state, &config)?)) } else { Err(anyhow::anyhow!("dsh-remote does not run yet")) };
    match connected {
        Ok(name) => say!("Connected to {name}. Choose this device there under \"Add workspace\"."),
        Err(error) => {
            say!("This device is ready, but not connected: {error:#}.\n");
            print_code(&state, &config)?;
        }
    }
    Ok(())
}

fn status() -> Result<()> {
    let state = StateDir::child()?;
    let config = configured(&state)?;
    let running = service::status(&state)?;
    say!("{}  dsh-remote {}", config.name, env!("CARGO_PKG_VERSION"));
    match &running {
        None => say!("  Service    not running. {}", how_to_start()?),
        Some(status) => {
            let host = match &status.host {
                HostState::Ready => "ready".to_owned(),
                HostState::Starting => "starting".to_owned(),
                HostState::Failed { reason } => format!("failed: {reason}"),
            };
            let version = status.dsh_version.as_ref().map(|version| format!("{version} ")).unwrap_or_default();
            say!("  Harness    {version}{host}");
            say!("  Threads    {} working", status.running);
        }
    }
    let connected = running.map(|status| status.connected).unwrap_or_default();
    let parents = config::parents(&state)?;
    if parents.is_empty() {
        say!("  Paired     with nothing yet. Get a code with: {} pair", command_name());
    }
    for parent in parents {
        say!("  Paired     {} ({})", parent.name, if connected.contains(&parent.name) { "connected" } else { "away" });
    }
    say!("  Projects   {}", config.projects_root.display());
    say!("  Addresses  {}", machine::addresses(config.listen, config.port).join(", "));
    Ok(())
}

fn projects() -> Result<()> {
    let state = StateDir::child()?;
    let config = configured(&state)?;
    let inventory = Projects::new(config.projects_root.clone(), state).inventory()?;
    say!("{}", config.projects_root.display());
    for project in &inventory.projects {
        let title = if project.slug == project.name { String::new() } else { format!("  ({})", project.name) };
        say!("  {:>8}  {}{title}", size(tree_size(Path::new(&project.path))), project.slug);
    }
    if inventory.projects.is_empty() {
        say!("  No projects yet.");
    }
    if !inventory.missing.is_empty() {
        say!("\nTheir folder is gone:");
        for project in &inventory.missing {
            say!("  {}", project.path);
        }
    }
    if !inventory.strays.is_empty() {
        say!("\nNot made by dsh-remote:");
        for path in &inventory.strays {
            say!("  {}", path.display());
        }
    }
    Ok(())
}

/// Bytes for a person.
fn size(bytes: u64) -> String {
    match bytes {
        0..1_000_000 => format!("{} KB", bytes.div_ceil(1000)),
        1_000_000..1_000_000_000 => format!("{} MB", bytes / 1_000_000),
        _ => format!("{}.{} GB", bytes / 1_000_000_000, bytes % 1_000_000_000 / 100_000_000),
    }
}

fn clean(apply: bool) -> Result<()> {
    let state = StateDir::child()?;
    let config = configured(&state)?;
    let layout = Layout::new(&state)?;
    let before = layout.downloads_size();
    if !apply {
        say!("What threads downloaded takes {} in {}.", size(before), layout.cache.display());
        say!("It comes back when it is needed. To delete it: {} clean --apply", command_name());
        return Ok(());
    }
    if let Some(status) = service::status(&state)?.filter(|status| status.running > 0) {
        bail!("{} threads are working and may need it. Try again when they are done", status.running);
    }
    layout.empty_cache(&config.projects_root)?;
    say!("Deleted {} of downloads.", size(before.saturating_sub(layout.downloads_size())));
    Ok(())
}

fn logs(follow: bool, lines: u32) -> Result<()> {
    let logs = Layout::new(&StateDir::child()?)?.logs;
    let files: Vec<_> = ["service.log", "dsh.log", "launchd.log"].iter().map(|name| logs.join(name)).filter(|file| file.is_file()).collect();
    if files.is_empty() {
        bail!("there are no logs yet");
    }
    let mut tail = Command::new("tail");
    tail.args(["-n", &lines.to_string()]);
    if follow {
        tail.arg("-F");
    }
    tail.args(files).status()?;
    Ok(())
}

fn doctor() -> Result<ExitCode> {
    let mut healthy = true;
    let mut check = |name: &str, outcome: Result<String>| match outcome {
        Ok(detail) => say!("ok       {name}: {detail}"),
        Err(error) => {
            healthy = false;
            say!("PROBLEM  {name}: {error:#}");
        }
    };
    let state = StateDir::child()?;
    let config = configured(&state)?;
    let layout = Layout::new(&state)?;
    let found = runtime()?.block_on(async { Runtime::find(config.dsh.as_deref(), &layout.private_command(), &person_environment().await).await });
    check("harness", found.map(|found| format!("{} at {}", found.version, found.command.display())));
    check("projects folder", check_root(&config.projects_root).map(|()| config.projects_root.display().to_string()));
    check(
        "service",
        service::status(&state).and_then(|status| match status {
            None => bail!("not running. {}", how_to_start()?),
            Some(status) => match status.host {
                HostState::Failed { reason } => bail!("the harness failed: {reason}"),
                _ => Ok(format!("running, {} working threads", status.running)),
            },
        }),
    );
    if let Some(service) = Service::new()? {
        check("starts at login", if service.is_installed() { Ok("yes".to_owned()) } else { Err(anyhow::anyhow!("no. Run: {} setup", command_name())) });
    }
    let address = if config.listen.is_unspecified() { IpAddr::from([127, 0, 0, 1]) } else { config.listen };
    check(
        "port",
        std::net::TcpStream::connect_timeout(&(address, config.port).into(), Duration::from_secs(3))
            .map(|_| config.port.to_string())
            .with_context(|| format!("nothing answers on {address}:{}", config.port)),
    );
    check("firewall", firewall());
    check(
        "addresses",
        Some(machine::addresses(config.listen, config.port)).filter(|list| !list.is_empty()).map(|list| list.join(", ")).context("this device has no network"),
    );
    check("rules for threads", describe_rules(&layout));
    for advice in login::advice() {
        check("this system", Err(anyhow::anyhow!("{advice}")));
    }
    check(
        "downloads of threads",
        Ok(format!("{} in {}. Delete them with: {} clean --apply", size(layout.downloads_size()), layout.cache.display(), command_name())),
    );
    if cfg!(target_os = "macos") {
        say!("note     Closing the lid can put a laptop to sleep, and threads then wait. Leave it open, or connect a display and power.");
    }
    Ok(if healthy { ExitCode::SUCCESS } else { ExitCode::FAILURE })
}

/// macOS asks on this device's own screen before it lets a program accept
/// connections, where a person connecting from afar never sees the question.
fn firewall() -> Result<String> {
    const TOOL: &str = "/usr/libexec/ApplicationFirewall/socketfilterfw";
    if !Path::new(TOOL).exists() {
        return Ok("not checked on this system".to_owned());
    }
    let ask = |arguments: &[&str]| -> Result<String> {
        let output = Command::new(TOOL).args(arguments).stdin(Stdio::null()).output()?;
        Ok(String::from_utf8_lossy(&output.stdout).to_lowercase())
    };
    let program = install::program()?.to_string_lossy().to_lowercase();
    judge_firewall(&ask(&["--getglobalstate"])?, &ask(&["--getblockall"])?, &ask(&["--listapps"])?, &program)
}

/// What the answers of the firewall's tool mean for `program`, all in lower case.
fn judge_firewall(state: &str, block_all: &str, programs: &str, program: &str) -> Result<String> {
    if state.contains("disabled") {
        return Ok("off".to_owned());
    }
    if block_all.contains("block") && !block_all.contains("disabled") {
        bail!("it blocks every incoming connection. Change that in System Settings, Network, Firewall");
    }
    // The rule stands in the line after the program.
    let mut lines = programs.lines().skip_while(|line| line.split_once(" : ").is_none_or(|(_, path)| path.trim() != program));
    match lines.nth(1) {
        Some(rule) if rule.contains("block") => bail!("it blocks dsh-remote. Allow it in System Settings, Network, Firewall, Options"),
        Some(_) => Ok("on, and it lets dsh-remote through".to_owned()),
        // Its own check calls such a program permitted, but macOS asks first.
        None => Ok("on. If your main computer cannot connect, macOS may be asking about dsh-remote on this device's own screen".to_owned()),
    }
}

fn unpair(name: Option<&str>, all: bool) -> Result<()> {
    let state = StateDir::child()?;
    let parents = config::parents(&state)?;
    let is_only = name.is_none() && parents.len() == 1;
    // DSH shows a command with the fingerprint, which stays when the computer gets another name.
    let is_meant = |parent: &TrustedParent, name: &str| config::shown_name(name).eq_ignore_ascii_case(&parent.name) || parent.fingerprint.begins_with(name);
    let chosen: Vec<_> = parents.iter().filter(|parent| all || is_only || name.is_some_and(|name| is_meant(parent, name))).collect();
    if chosen.is_empty() {
        let names = parents.iter().map(|parent| parent.name.as_str()).collect::<Vec<_>>().join(", ");
        bail!("name one of the paired computers: {}", if names.is_empty() { "there are none" } else { &names });
    }
    for parent in chosen {
        config::distrust(&state, parent.fingerprint)?;
        say!("Forgot {}. Its connection ends within seconds.", parent.name);
    }
    // A running service does the same for what it holds in memory.
    supplies::clean_up(&state)?;
    // At its next start the service writes again what still counts.
    if !service::Lock::is_held(&state) {
        Layout::new(&state)?.forget()?;
    }
    say!("What it sent here is deleted, keys included.");
    Ok(())
}

fn uninstall(purge: bool) -> Result<()> {
    let state = StateDir::child()?;
    let layout = Layout::new(&state)?;
    let projects = Config::load(&state).ok().flatten().map(|config| config.projects_root);
    if let Some(service) = Service::new()? {
        service.remove()?;
    }
    if service::Lock::is_held(&state) {
        bail!("`dsh-remote serve` still runs in some terminal. Stop it, then run this again");
    }
    // One thing that cannot be removed must not keep the rest here. Downloads
    // and the runtime come back by themselves if they are needed again.
    let mut removals =
        vec![supplies::delete(&state), layout.forget(), remove_tree(&layout.cache), remove_tree(&layout.runtime), install::clear_leftovers(&layout)];
    if purge {
        removals.push(remove_tree(state.root()));
        // Only if nothing else is in it: a main computer keeps its state there too.
        let _ = state.root().parent().map(std::fs::remove_dir);
    }
    // Last, so this command can be repeated until then.
    removals.push(match std::fs::remove_file(install::program()?) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error).context("cannot remove the program"),
        _ => Ok(()),
    });
    let problems: Vec<_> = removals.into_iter().filter_map(Result::err).map(|error| format!("{error:#}")).collect();
    if !problems.is_empty() {
        bail!("not everything is gone: {}", problems.join("; "));
    }
    say!("Removed the service, the program, the downloads, and what your main computer sent here, keys included.");
    if purge {
        say!("Removed the threads and settings.");
    } else {
        say!("Threads and settings stay in {}. Delete that folder if you do not need them.", state.root().display());
    }
    if let Some(projects) = projects {
        say!("Project folders stay in {}.", projects.display());
    }
    // Something else may need it, so a person has to decide.
    if cfg!(target_os = "linux") && Service::new()?.is_some_and(|service| service.outlives_logins()) {
        say!("Services of your account still run while you are logged out. If nothing else needs that: loginctl disable-linger");
    }
    Ok(())
}

fn serve() -> Result<()> {
    let state = StateDir::child()?;
    let layout = Layout::new(&state)?;
    crate::paths::private_dir(&layout.logs)?;
    if std::io::stderr().is_terminal() {
        tracing_subscriber::fmt().with_env_filter(filter()).with_writer(std::io::stderr).init();
    } else {
        tracing_subscriber::fmt()
            .with_env_filter(filter())
            .with_ansi(false)
            .log_internal_errors(false)
            .with_writer(LogFile::open(&layout.logs.join("service.log"))?)
            .init();
    }
    let ended = runtime()?.block_on(async {
        let stop = CancellationToken::new();
        tokio::spawn(stop_on_signal(stop.clone()));
        service::run(state, stop).await
    });
    if let Err(error) = &ended {
        tracing::error!(error = format!("{error:#}"), "the service ended");
    }
    ended
}

async fn stop_on_signal(stop: CancellationToken) {
    use tokio::signal::unix::{SignalKind, signal};
    let (Ok(mut terminate), Ok(mut interrupt), Ok(mut hang_up)) =
        (signal(SignalKind::terminate()), signal(SignalKind::interrupt()), signal(SignalKind::hangup()))
    else {
        return tracing::error!("cannot listen for signals");
    };
    tokio::select! {
        _ = terminate.recv() => {}
        _ = interrupt.recv() => {}
        _ = hang_up.recv() => {}
    }
    tracing::info!("stopping");
    stop.cancel();
}

fn run_hub() -> Result<()> {
    let state = StateDir::parent()?;
    let log = LogFile::open(&state.path("hub.log"))?;
    tracing_subscriber::fmt().with_env_filter(filter()).with_ansi(false).log_internal_errors(false).with_writer(log).init();
    let runtime = runtime()?;
    let ended = runtime.block_on(hub::run(state, tokio::io::stdin(), tokio::io::stdout()));
    // A read of standard input cannot be cancelled, so do not wait for it.
    runtime.shutdown_background();
    ended
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn the_home_folder_is_understood_in_every_spelling() {
        assert_eq!(typed(Path::new("~/My Work")).unwrap(), home().unwrap().join("My Work"));
        assert_eq!(typed(Path::new("/a/~/b")).unwrap(), Path::new("/a/~/b"));
        assert!(typed(Path::new("work")).unwrap().is_absolute());
    }

    #[test]
    fn an_address_is_tried_before_the_service_gets_it() {
        let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        try_address(taken.ip(), taken.port()).unwrap();
        let _listener = std::net::TcpListener::bind(taken).unwrap();
        assert_eq!(try_address(taken.ip(), taken.port()).unwrap_err().kind(), ErrorKind::AddrInUse);
        assert!(try_address("192.0.2.1".parse().unwrap(), 0).is_err(), "an address of another computer");
        try_address("::1".parse().unwrap(), 0).unwrap();
    }

    #[test]
    fn the_firewall_s_answers_are_understood() {
        // As macOS 27 words them.
        let (on, off) = ("firewall is enabled. (state = 1)", "firewall is disabled. (state = 0)");
        let (all, some) = ("firewall is set to block all non-essential incoming connections", "firewall has block all state set to disabled.");
        let listed = |rule: &str| {
            format!(
                "total number of apps = 2 \n1 : /usr/bin/ruby \n             (block incoming connections)\n2 : /me/dsh-remote \n             ({rule} incoming connections)\n"
            )
        };
        let judge = |state, block_all, programs: &str| judge_firewall(state, block_all, programs, "/me/dsh-remote").map_err(|error| error.to_string());
        assert_eq!(judge(off, some, "").unwrap(), "off");
        assert!(
            judge("firewall is blocking all non-essential incoming connections. (state = 2)", all, &listed("allow"))
                .unwrap_err()
                .contains("every incoming connection")
        );
        assert!(judge(on, some, &listed("block")).unwrap_err().contains("blocks dsh-remote"));
        assert!(judge(on, some, &listed("allow")).unwrap().contains("lets dsh-remote through"));
        assert!(judge(on, some, "total number of apps = 0 \n").unwrap().contains("may be asking"));
    }
}
