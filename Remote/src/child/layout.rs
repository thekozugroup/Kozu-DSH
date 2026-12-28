//! The files DSH reads on this device: its profile, the rows this program
//! owns, and the house rules every thread gets.

use std::collections::HashSet;
use std::ffi::OsString;
use std::io::ErrorKind;
use std::net::IpAddr;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde_json::{Map, Value, json};

use crate::child::outside;
use crate::child::projects::real_path;
use crate::child::relay::{KEY_VARIABLE, Relay};
use crate::child::supplies::Offer;
use crate::dsh::runtime::Environment;
use crate::paths::{StateDir, cache_dir, home, private_dir, remove_tree, tree_size, write_private};
use crate::proto::{Adapter, Rules};

/// DSH tells model providers this name, so it says nothing about the device.
pub const PROFILE: &str = "child";
/// The DSH plugin for providers that work only inside DSH on a Parent, and where
/// it is, seen from the overlay. Only from the profile's folder a plugin finds
/// DSH's own packages.
const HOSTED: (&str, &str) = ("dsh/profiles/child/dsh-remote-hosted.mjs", include_str!("hosted.mjs"));
/// The rows of DSH's configuration in which a Parent may choose models.
const CHOICES: [&str; 5] = ["agent-default-model", "agent-team", "auxiliary-model", "auxiliary-model-session-title", "subagent-model-selection-settings"];

/// Where everything of the DSH on this device lives.
#[derive(Clone, Debug)]
pub struct Layout {
    pub dsh_home: PathBuf,
    /// Rows that outrank what DSH stores itself; owned by this program.
    pub overlay: PathBuf,
    /// Where the host starts. Empty on purpose: a `.env` here would count.
    pub working_directory: PathBuf,
    pub logs: PathBuf,
    pub run: PathBuf,
    /// A DSH that `dsh-remote setup` installed because there was none.
    pub runtime: PathBuf,
    /// Package downloads of all threads. DSH's sandbox lets them write here,
    /// so nobody has to be there to approve an install.
    pub cache: PathBuf,
    /// Sourced by every shell command a thread runs.
    shell_start: PathBuf,
    /// The main computer's maintenance policy, for a device without its own.
    policy: PathBuf,
}

/// Tools that take their cache folder from a variable, and its name in there.
const CACHES: [(&str, &str); 17] = [
    ("npm_config_cache", "npm"),
    ("pnpm_config_store_dir", "pnpm"),
    ("YARN_CACHE_FOLDER", "yarn"),
    // From version 2 on, Yarn keeps its cache in here instead.
    ("YARN_GLOBAL_FOLDER", "yarn-global"),
    ("BUN_INSTALL_CACHE_DIR", "bun"),
    ("CARGO_HOME", "cargo"),
    ("GOMODCACHE", "go-mod"),
    ("GOCACHE", "go-build"),
    ("PIP_CACHE_DIR", "pip"),
    ("UV_CACHE_DIR", "uv"),
    ("GRADLE_USER_HOME", "gradle"),
    ("CP_HOME_DIR", "cocoapods"),
    ("DENO_DIR", "deno"),
    ("PLAYWRIGHT_BROWSERS_PATH", "playwright"),
    ("CYPRESS_CACHE_FOLDER", "cypress"),
    ("electron_config_cache", "electron"),
    ("XDG_CACHE_HOME", "other"),
];

/// What a person keeps in the home folder's `.cargo` and `.gradle` besides downloads.
const SETTINGS: [(&str, &[&str]); 2] =
    [("cargo", &["config.toml", "credentials.toml"]), ("gradle", &["gradle.properties", "init.gradle", "init.gradle.kts", "init.d"])];

impl Layout {
    pub fn new(state: &StateDir) -> Result<Self> {
        let cache = cache_dir()?;
        Ok(Self {
            dsh_home: state.path("dsh"),
            overlay: state.path("overlay.yml"),
            working_directory: state.path("empty"),
            logs: state.path("logs"),
            run: state.path("run"),
            runtime: state.path("runtime"),
            cache,
            shell_start: state.path("shell-start.sh"),
            policy: state.path("maintenance-policy.md"),
        })
    }

    /// The `dsh` command of the private runtime, whether or not it exists.
    pub fn private_command(&self) -> PathBuf {
        self.runtime.join("dsh")
    }

    /// The person's environment, plus what threads on this device need.
    pub fn environment(&self, mut environment: Environment, relay_key: &str) -> Result<Environment> {
        let mut own: Vec<(OsString, OsString)> = CACHES.iter().map(|(name, folder)| ((*name).into(), self.cache.join(folder).into())).collect();
        own.push((KEY_VARIABLE.into(), relay_key.into()));
        own.push((outside::VARIABLE.into(), outside::INSIDE.into()));
        let earlier = environment.iter().find(|(name, _)| name == "BASH_ENV").map(|(_, value)| value.clone());
        environment.retain(|(name, _)| name != "BASH_ENV" && !own.iter().any(|(ours, _)| ours == name));
        environment.extend(own);

        // The DSH app runs its command line with this variable, and an Electron
        // project started from a thread would then not open its window.
        let mut script = String::from("unset ELECTRON_RUN_AS_NODE\n");
        if let Some(earlier) = earlier.filter(|path| Path::new(path) != self.shell_start) {
            script.push_str(&format!(". '{}'\n", earlier.to_string_lossy().replace('\'', "'\\''")));
        }
        replace(&self.shell_start, script.as_bytes())?;
        environment.push(("BASH_ENV".into(), self.shell_start.clone().into()));
        Ok(environment)
    }

    /// Create what DSH needs before its first start, and refresh the rest.
    pub fn prepare(&self, projects_root: &Path) -> Result<()> {
        let profile = self.dsh_home.join("profiles").join(PROFILE);
        for folder in [&self.dsh_home, &profile, &self.working_directory, &self.logs, &self.run] {
            private_dir(folder)?;
        }
        self.prepare_cache(projects_root)?;
        let manifest = json!({
            "name": format!("dsh-profile-{PROFILE}"),
            "private": true,
            "dependencies": {},
            "dsh": { "profile": { "bundles": [
                "@deepseek-ai/dsh-base",
                "@deepseek-ai/dsh-web-app",
                // Threads that a reboot interrupted go on by themselves.
                "@deepseek-ai/dsh-session-auto-resume",
            ] } },
        });
        replace(&self.overlay.with_file_name(HOSTED.0), HOSTED.1.as_bytes())?;
        replace(&profile.join("package.json"), &pretty(&manifest)?)
    }

    fn prepare_cache(&self, projects_root: &Path) -> Result<()> {
        private_dir(&self.cache)?;
        if let Some(tasks) = cleanos_tasks()? {
            private_dir(&tasks)?;
        }
        link_settings(&home()?, &self.cache, projects_root)
    }

    /// Write what every thread on this device is told.
    pub fn write_rules(&self, projects_root: &Path, reach: &Reach, rules: &Rules) -> Result<()> {
        match &rules.policy {
            Some(policy) => replace(&self.policy, policy.as_bytes())?,
            None => {
                let _ = std::fs::remove_file(&self.policy);
            }
        }
        let cargo = home()?.join(".cargo/config.toml");
        // What `link_settings` leaves to Cargo is out of sight of scratch work.
        let cargo = (cfg!(target_os = "macos") && is_below_home(&home()?, projects_root) && cargo.is_file()).then_some(cargo);
        let place = Place { projects_root, reach, scratch: self.scratch(), tools: Tools::find(&self.policy)?, cargo };
        replace(&self.dsh_home.join("AGENTS.md"), house_rules(&place, rules.instructions.as_deref()).as_bytes())
    }

    /// Where scratch work goes without CleanOS. Linux gives every command of a
    /// thread an empty `/tmp` of its own.
    fn scratch(&self) -> PathBuf {
        if cfg!(target_os = "macos") { "/tmp/ai-development".into() } else { self.cache.join("scratch") }
    }

    /// Write the rows this program owns. DSH applies a change while it runs.
    /// `paused` names the providers that only a Parent reaches which is away.
    pub fn write_overlay(&self, projects_root: &Path, offers: &[Offer], choices: &Map<String, Value>, paused: &HashSet<String>, relay: &Relay) -> Result<()> {
        // DSH refuses every command when one of these paths has a link in it.
        let writable = std::iter::once(self.cache.clone()).chain(cleanos_tasks()?).map(|path| Ok(path.canonicalize()?)).collect::<Result<Vec<_>>>()?;
        let sandbox = json!({
            "mode": "workspace-write",
            "workspaceRoot": self.working_directory,
            "additionalWritableRoots": writable,
        });
        replace(&self.overlay, &pretty(&overlay(projects_root, &sandbox, offers, choices, paused, relay))?)
    }

    /// Bring the cache folder back if a cleaner removed or emptied it: DSH
    /// refuses every command while a folder it may write to is missing.
    pub fn restore_cache(&self, projects_root: &Path) {
        if let Err(error) = self.prepare_cache(projects_root) {
            tracing::debug!(error = format!("{error:#}"), "cannot restore the cache folder");
        }
    }

    /// What threads downloaded. Their scratch work can lie next to it.
    fn downloads(&self) -> Result<Vec<PathBuf>> {
        let mut paths = std::fs::read_dir(&self.cache)?.map(|entry| Ok(entry?.path())).collect::<Result<Vec<_>>>()?;
        paths.retain(|path| *path != self.scratch());
        Ok(paths)
    }

    pub fn downloads_size(&self) -> u64 {
        self.downloads().iter().flatten().map(|path| tree_size(path)).sum()
    }

    /// Delete the downloads of all threads. The folder itself stays.
    pub fn empty_cache(&self, projects_root: &Path) -> Result<()> {
        for path in self.downloads()? {
            if path.is_dir() { remove_tree(&path)? } else { std::fs::remove_file(&path)? }
        }
        self.prepare_cache(projects_root)
    }

    /// Delete what a main computer told this device: its instructions, its
    /// policy and its list of models.
    pub fn forget(&self) -> Result<()> {
        for file in [&self.dsh_home.join("AGENTS.md"), &self.policy, &self.overlay] {
            match std::fs::remove_file(file) {
                Err(error) if error.kind() != ErrorKind::NotFound => return Err(error).with_context(|| format!("cannot delete {}", file.display())),
                _ => {}
            }
        }
        Ok(())
    }
}

fn is_below_home(home: &Path, folder: &Path) -> bool {
    real_path(folder).starts_with(real_path(home))
}

/// Two of the folders we move are more than caches. Without this, threads would
/// miss the person's registries, sign-ins, proxies and linkers.
fn link_settings(home: &Path, cache: &Path, projects_root: &Path) -> Result<()> {
    for (folder, files) in SETTINGS {
        let (own, moved) = (home.join(format!(".{folder}")), cache.join(folder));
        private_dir(&moved)?;
        for name in files {
            let (from, to) = (own.join(name), moved.join(name));
            // Cargo itself finds this one above every project below the home
            // folder. With a link it would apply it twice.
            let is_found = *name == "config.toml" && is_below_home(home, projects_root);
            let is_linked = std::fs::read_link(&to).is_ok_and(|target| target == from);
            let done = if is_linked && (is_found || !from.exists()) {
                std::fs::remove_file(&to)
            } else if !is_found && from.exists() && to.symlink_metadata().is_err() {
                std::os::unix::fs::symlink(&from, &to)
            } else {
                Ok(())
            };
            match done {
                // The service and `dsh-remote clean` may do this at the same time.
                Err(error) if !matches!(error.kind(), ErrorKind::AlreadyExists | ErrorKind::NotFound) => return Err(error.into()),
                _ => {}
            }
        }
    }
    Ok(())
}

/// Leave an unchanged file alone, so DSH does not reload for nothing.
fn replace(path: &Path, bytes: &[u8]) -> Result<()> {
    if std::fs::read(path).is_ok_and(|current| current == bytes) {
        return Ok(());
    }
    write_private(path, bytes)
}

fn pretty(value: &Value) -> Result<Vec<u8>> {
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    Ok(bytes)
}

/// DSH reads YAML, and JSON is YAML.
fn overlay(projects_root: &Path, sandbox: &Value, offers: &[Offer], choices: &Map<String, Value>, paused: &HashSet<String>, relay: &Relay) -> Value {
    let mut rows = vec![
        // DSH would otherwise start its first project in Documents, which is often synced.
        json!({ "id": "workspace-controller", "config": { "documentsDirectory": projects_root } }),
        // DSH's own default, plus the shared downloads.
        json!({ "id": "sandbox-policy", "config": sandbox }),
        // After a host that ran for less than this, DSH asks whether interrupted
        // threads should go on, in a page that nobody opens here. Its default
        // is a minute, and two restarts within one happen without any fault.
        json!({ "id": "session-auto-resume", "config": { "settleMs": 10_000 } }),
        // DSH would send searches to the address of its DeepSeek models, which is
        // the relay here. The relay only knows models.
        json!({ "id": "web-deepseek-api", "config": { "searchApiKeyEnv": "DEEPSEEK_API_KEY" } }),
    ];
    for id in [
        // These act on this device's own screen, where nobody is looking.
        "directory-picker",
        "open-in-app",
        "ui-open-in-app",
        "ui-cua",
        "cua-runtime",
        "shared-texture",
        // This describes a DSH source checkout that does not exist here.
        "harness-dev-context",
    ] {
        rows.push(json!({ "id": id, "disabled": true }));
    }
    for id in ["session-log-deepseek", "plugin-package-inventory-deepseek"] {
        // Both add data about this device to model requests.
        rows.push(json!({ "id": id, "config": { "enabled": false } }));
    }
    rows.extend(choices.iter().filter(|(id, _)| CHOICES.contains(&id.as_str())).map(|(id, config)| json!({ "id": id, "config": config })));
    let served_by = |adapter| offers.iter().filter(move |offer| offer.provider.adapter == adapter);
    // DSH has two rows for its own service already. They must not work with
    // what they find on this device: which providers there are is for the Parent to say.
    rows.push(match served_by(Adapter::Deepseek).next() {
        Some(offer) => json!({ "id": "llm-deepseek", "config": provider_config(offer, paused, relay) }),
        None => json!({ "id": "llm-deepseek", "disabled": true }),
    });
    rows.push(json!({ "id": "llm-deepseek-account", "disabled": true }));
    let mut inserted: Vec<Value> = served_by(Adapter::General)
        .map(|offer| {
            let mut config = provider_config(offer, paused, relay);
            config.insert("provider".into(), json!(offer.provider.id));
            let id = format!("remote-{}", data_encoding::HEXLOWER.encode(offer.provider.id.as_bytes()));
            json!({ "id": id, "name": "@deepseek-ai/dsh-llm-pi-ai/provider", "config": config })
        })
        .collect();
    let hosted: Vec<Value> = served_by(Adapter::Hosted)
        .map(|offer| {
            let mut config = offer.provider.profile.clone();
            config.insert("id".into(), json!(offer.provider.id));
            config.insert("address".into(), json!(relay.base_url(&offer.provider)));
            wait_if_paused(&mut config, offer, paused);
            Value::Object(config)
        })
        .collect();
    if !hosted.is_empty() {
        let config = json!({ "keyVariable": KEY_VARIABLE, "providers": hosted });
        inserted.push(json!({ "id": "remote-hosted", "name": format!("./{}", HOSTED.0), "config": config }));
    }
    if !inserted.is_empty() {
        rows.push(json!({ "insert": inserted }));
    }
    Value::Array(rows)
}

/// One provider as this device's DSH sees it: same name and models as on the
/// Parent, but reached through the relay.
fn provider_config(offer: &Offer, paused: &HashSet<String>, relay: &Relay) -> Map<String, Value> {
    let mut config = offer.provider.profile.clone();
    config.remove("headers");
    config.insert("baseURL".into(), json!(relay.base_url(&offer.provider)));
    config.insert("apiKeyEnv".into(), json!(KEY_VARIABLE));
    wait_if_paused(&mut config, offer, paused);
    config
}

/// A Parent that sleeps for a night must not end the thread. DSH shows the
/// wait, and stopping the thread still works. Only while it is away: whatever
/// goes wrong while a provider answers may cost money each time.
fn wait_if_paused(config: &mut Map<String, Value>, offer: &Offer, paused: &HashSet<String>) {
    if paused.contains(&offer.provider.id) {
        config.insert(
            "retryPolicy".into(),
            json!({
                "mode": "normal",
                "maxRetries": 100_000,
                "retryableCodes": ["SERVER", "TIMEOUT", "TRANSPORT"],
                "backoff": { "initialDelayMs": 500, "maxDelayMs": 30_000, "jitterRatio": 0.1 },
            }),
        );
    }
}

/// What helps to keep this device in order.
pub struct Tools {
    pub cleanos: bool,
    /// The device's own policy, or else the one of the main computer.
    pub policy: Option<PathBuf>,
}

fn has_cleanos() -> Result<bool> {
    Ok([home()?.join(".local/bin/cleanos"), "/opt/homebrew/bin/cleanos".into(), "/usr/local/bin/cleanos".into()].iter().any(|path| path.is_file()))
}

/// Where CleanOS puts scratch work on Linux. On a Mac that is in `/tmp`, where
/// threads may write anyway.
fn cleanos_tasks() -> Result<Option<PathBuf>> {
    Ok(if cfg!(target_os = "linux") && has_cleanos()? { Some(home()?.join(".cache/ai-development-tasks")) } else { None })
}

impl Tools {
    fn find(supplied: &Path) -> Result<Self> {
        let own = home()?.join(".config/ai-development/maintenance-policy.md");
        Ok(Self { cleanos: has_cleanos()?, policy: [&own, supplied].into_iter().find(|path| path.is_file()).map(ToOwned::to_owned) })
    }

    /// The same, for whoever wants to know what threads are told.
    pub fn of(layout: &Layout) -> Result<Self> {
        Self::find(&layout.policy)
    }
}

/// How the person's computer reaches a server on this device.
#[derive(Clone)]
pub struct Reach {
    /// The interface that is open to others.
    pub listen: IpAddr,
    /// Names and addresses of this device, best first.
    pub hosts: Vec<String>,
}

/// Where the threads of this device work.
struct Place<'a> {
    projects_root: &'a Path,
    reach: &'a Reach,
    scratch: PathBuf,
    tools: Tools,
    /// The person's settings for Cargo, if it does not find them in `scratch`.
    cargo: Option<PathBuf>,
}

/// Instructions DSH gives every thread on this device.
fn house_rules(place: &Place<'_>, personal: Option<&str>) -> String {
    let root = place.projects_root.display();
    let scratch = if place.tools.cleanos {
        "- Put scratch work, downloads, logs and large build output outside the project, in a tracked folder: run `cleanos task new <label> --project \"<project folder>\"` and use the `scratch` path it prints. When the work is done, run `cleanos task finish <id> --apply` and then `cleanos task clean <id> --apply`.".to_owned()
    } else {
        format!(
            "- Put scratch work, downloads, logs and large build output outside the project, in one folder of its own: `{}/<project>-<purpose>`. Delete that folder when the work is done.",
            place.scratch.display()
        )
    };
    let cargo = place.cargo.as_ref().map_or_else(String::new, |path| {
        format!("- Cargo does not find the person's settings outside the home folder. For scratch work, run it with `--config \"{}\"`.\n", path.display())
    });
    let policy = place.tools.policy.as_ref().map_or_else(String::new, |path| {
        format!("- Read `{}` once at the start of development work and follow it. It has the full rules for keeping a computer in order.\n", path.display())
    });
    // A tailnet address and a `.local` name, if there are both: which one works
    // depends on where the person is.
    let hosts: Vec<_> = place.reach.hosts.iter().take(2).map(|host| format!("`http://{host}:<port>`")).collect();
    let address = if hosts.is_empty() { "this device's network address".to_owned() } else { hosts.join(" or ") };
    let listen = place.reach.listen;
    let personal = personal.map(str::trim).filter(|text| !text.is_empty()).map_or_else(String::new, |text| {
        format!(
            "\n# From the person's main computer\n\
             \n\
             The person wrote the following for agents on their main computer. Tools, skills and paths it names may not exist on this device. Then do without them.\n\
             \n\
             {text}\n"
        )
    });
    format!(
        "# This device\n\
         \n\
         You run on a device that works for another computer. The person reads your answers there. They may be away, and nobody tidies up after you.\n\
         \n\
         - Your working directory is the project. Everything that belongs to the project goes there, and nothing else does.\n\
         - Every project has its own folder in `{root}`. Never put files next to the project folders, and never start a second project inside one. Never use the home folder, Desktop or Documents.\n\
         - Keep the project folder in order: a clear structure, generated files in `.gitignore` from the start, one current version of each file. No `backup`, `old`, `final2` or dated copies, and no leftover logs, screenshots or test scripts.\n\
         {scratch}\n\
         {cargo}\
         {policy}\
         - A picture in your answer has to be a file inside the project, and has to stay there, or the person does not see it. Put it into one folder for that purpose.\n\
         - `localhost` in your answer means the person's own computer, not this one. A server that they should look at has to listen on `{listen}`. Give them the address {address}, and leave that server running until they have seen it.\n\
         - Before you finish: stop every other server, watcher, container and simulator you started, remove your scratch work, and say what you kept and why.\n\
         {personal}"
    )
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::child::supplies::Supplies;
    use crate::identity::Identity;
    use tokio::sync::watch;
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn a_provider_keeps_its_name_but_loses_its_address() {
        let relay = Relay::start(watch::Sender::default(), Vec::new(), CancellationToken::new()).await.unwrap();
        let mut supplies = Supplies::default();
        let models = json!({ "providers": [
            {
                "id": "gateway",
                "profile": { "api": "openai-responses", "baseURL": "http://10.0.0.1/v1", "headers": { "Authorization": "Bearer real" }, "models": [{ "id": "m" }] },
            },
            {
                "id": "other",
                "upstream": { "baseUrl": "https://api.example.com/v1", "key": "hunter2" },
                "profile": { "retryPolicy": { "mode": "always" } },
            },
            { "id": "signed-in", "adapter": "hosted", "profile": { "name": "Signed In", "models": [{ "id": "s" }] } },
        ], "choices": { "agent-default-model": { "provider": "gateway", "model": "m" }, "sandbox-policy": { "mode": "none" } } });
        supplies.set_models(Identity::ephemeral().unwrap().fingerprint(), serde_json::from_value(models).unwrap());
        let offers = supplies.offers();
        let rows = overlay(Path::new("/p"), &json!({}), &offers, &supplies.choices(), &HashSet::from(["gateway".to_owned()]), &relay);
        let text = rows.to_string();
        assert!(!text.contains("10.0.0.1") && !text.contains("real") && !text.contains("hunter2"), "{text}");
        let rows = rows.as_array().unwrap();
        let config = |id: &str| rows.iter().find(|row| row["id"] == id).map(|row| &row["config"]);
        assert_eq!(config("web-deepseek-api"), Some(&json!({ "searchApiKeyEnv": "DEEPSEEK_API_KEY" })), "a search never goes to the relay");
        assert_eq!(config("agent-default-model"), Some(&json!({ "provider": "gateway", "model": "m" })));
        assert_eq!(config("sandbox-policy"), Some(&json!({})), "a Parent chooses models, and nothing else");
        for id in ["llm-deepseek", "llm-deepseek-account"] {
            assert_eq!(rows.iter().find(|row| row["id"] == id).unwrap()["disabled"], true, "{id} is not from the Parent");
        }
        let inserted = &rows.last().unwrap()["insert"];
        assert_eq!(inserted[0]["config"]["provider"], "gateway");
        assert_eq!(inserted[0]["config"]["models"][0]["id"], "m");
        assert_eq!(inserted[0]["config"]["baseURL"], relay.base_url(&offers[0].provider));
        assert_eq!(inserted[0]["config"]["retryPolicy"]["maxRetries"], 100_000);
        assert_eq!(inserted[1]["config"]["retryPolicy"], json!({ "mode": "always" }), "this one is not paused");
        let hosted = &inserted[2]["config"];
        assert_eq!(
            hosted["providers"],
            json!([{ "id": "signed-in", "address": relay.base_url(&offers[2].provider), "name": "Signed In", "models": [{ "id": "s" }] }])
        );
    }

    fn reach(hosts: &[&str]) -> Reach {
        Reach { listen: IpAddr::from([0, 0, 0, 0]), hosts: hosts.iter().map(ToString::to_string).collect() }
    }

    fn layout_in(dir: &Path) -> Layout {
        let mut layout = Layout::new(&StateDir::at(dir.join("child")).unwrap()).unwrap();
        layout.cache = dir.join("cache");
        layout
    }

    #[test]
    fn preparing_twice_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let layout = layout_in(dir.path());
        let rules = Rules { policy: Some("# Policy".into()), instructions: None };
        let prepare = || {
            layout.prepare(Path::new("/projects")).unwrap();
            layout.write_rules(Path::new("/projects"), &reach(&["mac.local"]), &rules).unwrap();
        };
        prepare();
        let written = layout.dsh_home.join("AGENTS.md");
        let first = std::fs::metadata(&written).unwrap().modified().unwrap();
        prepare();
        assert_eq!(std::fs::metadata(&written).unwrap().modified().unwrap(), first);
        assert!(std::fs::read_to_string(&written).unwrap().contains("`/projects`"));
        assert_eq!(std::fs::read_to_string(&layout.policy).unwrap(), "# Policy");
        layout.write_rules(Path::new("/projects"), &reach(&[]), &Rules::default()).unwrap();
        assert!(!layout.policy.exists(), "it goes when the Parent goes");
        layout.forget().unwrap();
        layout.forget().unwrap();
        assert!(!written.exists());
    }

    #[test]
    fn an_emptied_cache_comes_back_complete() {
        let dir = tempfile::tempdir().unwrap();
        let (layout, root) = (layout_in(dir.path()), Path::new("/projects"));
        layout.prepare(root).unwrap();
        let complete = || layout.cache.join("cargo").is_dir();
        std::fs::remove_dir_all(&layout.cache).unwrap();
        layout.restore_cache(root);
        assert!(complete());
        std::fs::remove_dir(layout.cache.join("cargo")).or_else(|_| std::fs::remove_dir_all(layout.cache.join("cargo"))).unwrap();
        layout.restore_cache(root);
        assert!(complete());
        std::fs::create_dir(layout.cache.join("npm")).unwrap();
        std::fs::write(layout.cache.join("file"), "x").unwrap();
        layout.empty_cache(root).unwrap();
        assert!(complete() && std::fs::read_dir(&layout.cache).unwrap().count() == SETTINGS.len());
    }

    #[test]
    fn a_person_s_settings_come_along_once() {
        let dir = tempfile::tempdir().unwrap();
        let (person, cache) = (dir.path().join("home"), dir.path().join("cache"));
        for (file, text) in
            [(".cargo/config.toml", "a"), (".cargo/credentials.toml", "b"), (".gradle/gradle.properties", "c"), (".gradle/init.d/mirror.gradle", "d")]
        {
            std::fs::create_dir_all(person.join(file).parent().unwrap()).unwrap();
            std::fs::write(person.join(file), text).unwrap();
        }
        let read = |file: &str| std::fs::read_to_string(cache.join(file)).ok();
        link_settings(&person, &cache, Path::new("/Volumes/Work")).unwrap();
        assert_eq!(read("cargo/config.toml").as_deref(), Some("a"));
        // Cargo looks through all folders above a project by itself.
        link_settings(&person, &cache, &person.join("Developer/DSH")).unwrap();
        assert_eq!(read("cargo/config.toml"), None);
        assert_eq!(read("cargo/credentials.toml").as_deref(), Some("b"));
        assert_eq!(read("gradle/gradle.properties").as_deref(), Some("c"));
        assert_eq!(read("gradle/init.d/mirror.gradle").as_deref(), Some("d"));
        std::fs::remove_file(person.join(".gradle/gradle.properties")).unwrap();
        std::fs::remove_file(cache.join("cargo/credentials.toml")).unwrap();
        std::fs::write(cache.join("cargo/credentials.toml"), "its own").unwrap();
        link_settings(&person, &cache, &person).unwrap();
        assert!(cache.join("gradle/gradle.properties").symlink_metadata().is_err(), "a link to nothing goes");
        assert_eq!(read("cargo/credentials.toml").as_deref(), Some("its own"));
    }

    #[test]
    fn threads_get_their_own_caches_and_keep_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let mut layout = Layout::new(&StateDir::at(dir.path().join("it's here")).unwrap()).unwrap();
        layout.cache = "/caches".into();
        let own = dir.path().join("own.sh");
        std::fs::write(&own, "export FROM_PERSON=yes\n").unwrap();
        let person: Environment = vec![("PATH".into(), "/bin".into()), ("CARGO_HOME".into(), "/x".into()), ("BASH_ENV".into(), own.into())];
        let environment = layout.environment(person, "k").unwrap();
        // A second start sees our own file in the environment and must not loop.
        let environment = layout.environment(environment, "k").unwrap();
        let get = |name: &str| environment.iter().filter(|(key, _)| key == name).map(|(_, value)| value.to_string_lossy()).collect::<Vec<_>>();
        assert_eq!(get("PATH"), ["/bin"]);
        assert_eq!(get("CARGO_HOME"), ["/caches/cargo"]);
        assert_eq!(get(KEY_VARIABLE), ["k"]);
        assert_eq!(get("BASH_ENV").len(), 1);
    }

    #[test]
    fn a_command_does_not_inherit_the_app_s_mode() {
        let dir = tempfile::tempdir().unwrap();
        let layout = Layout::new(&StateDir::at(dir.path().join("it's here")).unwrap()).unwrap();
        let own = dir.path().join("own.sh");
        std::fs::write(&own, "export FROM_PERSON=yes\n").unwrap();
        let environment = layout.environment(vec![("BASH_ENV".into(), own.into())], "k").unwrap();
        let output = std::process::Command::new("/bin/bash")
            .args(["-c", "echo \"${ELECTRON_RUN_AS_NODE-unset} $FROM_PERSON\""])
            .envs(environment)
            .env("ELECTRON_RUN_AS_NODE", "1")
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "unset yes", "{}", String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn house_rules_only_name_what_exists() {
        let (nowhere, reach) = (reach(&[]), reach(&["100.64.0.1", "mac.local", "10.0.0.2"]));
        let place = |tools, reach, cargo| Place { projects_root: Path::new("/p"), reach, scratch: "/tmp/ai-development".into(), tools, cargo };
        let bare = house_rules(&place(Tools { cleanos: false, policy: None }, &nowhere, None), Some(" \n"));
        assert!(!bare.contains("cleanos") && bare.contains("`/tmp/ai-development/<project>") && !bare.contains("main computer\n") && !bare.contains("Cargo"));
        let tools = Tools { cleanos: true, policy: Some("/policy.md".into()) };
        let full = house_rules(&place(tools, &reach, Some("/me/.cargo/config.toml".into())), Some("Be brief.\n"));
        assert!(full.contains("cleanos task new") && full.contains("`/policy.md`") && !full.contains("/tmp/ai-development/"));
        assert!(full.contains("run it with `--config \"/me/.cargo/config.toml\"`.\n- Read"), "{full}");
        assert!(full.contains("`http://100.64.0.1:<port>` or `http://mac.local:<port>`, and leave") && full.contains("listen on `0.0.0.0`"), "{full}");
        assert!(full.ends_with("\n\nBe brief.\n"), "{full}");
    }
}
