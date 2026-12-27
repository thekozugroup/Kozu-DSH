//! The real program on both ends, without DSH: pairing, trust, and what a
//! Parent sees of a device whose harness does not start.
#![allow(clippy::unwrap_used)]

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

const PROGRAM: &str = env!("CARGO_BIN_EXE_dsh-remote");

struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

struct Device {
    home: PathBuf,
    port: u16,
    service: Option<Running>,
}

impl Device {
    fn start(folder: &Path, name: &str) -> Self {
        // A space, because the real state folder has one, too.
        let home = folder.join(format!("{name} home"));
        let state = home.join("child");
        std::fs::create_dir_all(&state).unwrap();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let projects = folder.join(format!("{name}-projects"));
        let config = json!({ "name": name, "port": port, "projectsRoot": projects, "stayAwake": false, "dsh": "/nonexistent/dsh" });
        std::fs::write(state.join("config.json"), config.to_string()).unwrap();
        let mut device = Self { home, port, service: None };
        device.serve();
        device
    }

    fn serve(&mut self) {
        let service = Command::new(PROGRAM).arg("serve").env("DSH_REMOTE_HOME", &self.home).stdin(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        self.service = Some(Running(service));
        wait(|| std::net::TcpStream::connect(("127.0.0.1", self.port)).is_ok());
    }

    fn run(&self, arguments: &[&str]) -> (bool, String) {
        let output = Command::new(PROGRAM).args(arguments).env("DSH_REMOTE_HOME", &self.home).stdin(Stdio::null()).output().unwrap();
        (output.status.success(), String::from_utf8_lossy(&output.stdout).into_owned() + &String::from_utf8_lossy(&output.stderr))
    }

    /// Names of the files of the service that contain this text.
    fn files_with(&self, text: &str) -> Vec<String> {
        fn search(folder: &Path, text: &[u8], found: &mut Vec<String>) {
            for entry in std::fs::read_dir(folder).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    search(&path, text, found);
                } else if std::fs::read(&path).is_ok_and(|bytes| bytes.windows(text.len()).any(|part| part == text)) {
                    found.push(path.file_name().unwrap().to_string_lossy().into_owned());
                }
            }
        }
        let mut found = Vec::new();
        search(&self.home, text.as_bytes(), &mut found);
        found.sort();
        found
    }

    fn code(&self) -> String {
        let (_, text) = self.run(&["pair"]);
        text.lines().find(|line| line.starts_with("dshr1-")).unwrap_or_else(|| panic!("no code in {text}")).to_owned()
    }
}

struct Hub {
    input: Option<ChildStdin>,
    frames: Receiver<(u32, u8, Vec<u8>)>,
    process: Running,
}

impl Hub {
    /// Another main computer, paired with the device, and how both call each other.
    fn paired(folder: &Path, name: &str, device: &Device) -> (Self, Value, String) {
        let home = folder.join(name);
        std::fs::create_dir_all(&home).unwrap();
        let mut hub = Self::start(&home);
        let mark = hub.control(|message| message["event"] == "ready")["mark"].as_str().unwrap().to_owned();
        let paired = hub.command(json!({ "op": "pair", "id": 1, "code": device.code() }));
        assert_eq!(paired["ok"], true, "{paired}");
        hub.control(|message| message["event"] == "device" && message["device"]["online"] == true);
        (hub, paired["value"]["id"].clone(), mark)
    }

    fn start(folder: &Path) -> Self {
        let mut process =
            Command::new(PROGRAM).arg("hub").env("DSH_REMOTE_HOME", folder.join("parent home")).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let mut output = process.stdout.take().unwrap();
        let (sender, frames) = channel();
        std::thread::spawn(move || {
            let mut head = [0u8; 9];
            while output.read_exact(&mut head).is_ok() {
                let length = u32::from_be_bytes(head[..4].try_into().unwrap()) as usize;
                let mut payload = vec![0; length - 5];
                output.read_exact(&mut payload).unwrap();
                if sender.send((u32::from_be_bytes(head[4..8].try_into().unwrap()), head[8], payload)).is_err() {
                    return;
                }
            }
        });
        Self { input: process.stdin.take(), frames, process: Running(process) }
    }

    fn send(&mut self, channel: u32, kind: u8, payload: &[u8]) {
        let mut frame = u32::try_from(payload.len() + 5).unwrap().to_be_bytes().to_vec();
        frame.extend_from_slice(&channel.to_be_bytes());
        frame.push(kind);
        frame.extend_from_slice(payload);
        self.input.as_mut().unwrap().write_all(&frame).unwrap();
    }

    fn command(&mut self, command: Value) -> Value {
        self.send(0, b'c', command.to_string().as_bytes());
        self.control(|message| message["reply"] == command["id"])
    }

    /// The next control message that fits.
    fn control(&mut self, wanted: impl Fn(&Value) -> bool) -> Value {
        self.frame(|channel, _, payload| {
            let message: Value = (channel == 0).then(|| serde_json::from_slice(payload).unwrap())?;
            wanted(&message).then_some(message)
        })
    }

    fn frame<T>(&mut self, wanted: impl Fn(u32, u8, &[u8]) -> Option<T>) -> T {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let (channel, kind, payload) = self.frames.recv_timeout(deadline.saturating_duration_since(Instant::now())).expect("the hub went silent");
            if let Some(found) = wanted(channel, kind, &payload) {
                return found;
            }
        }
    }

    /// Send a request that has one reply, or learn why it never left.
    fn ask(&mut self, channel: u32, device: &Value, request: Value) -> Value {
        self.send(channel, b'o', json!({ "device": device, "request": request }).to_string().as_bytes());
        self.frame(|from, kind, payload| (from == channel && matches!(kind, b'd' | b'x')).then(|| serde_json::from_slice(payload).unwrap()))
    }
}

fn wait(mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < deadline, "timed out");
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn a_device_is_paired_used_and_forgotten() {
    let folder = tempfile::tempdir().unwrap();
    let device = Device::start(folder.path(), "Studio");
    let mut hub = Hub::start(folder.path());
    let ready = hub.control(|message| message["event"] == "ready");
    assert_eq!(ready["devices"], json!([]));

    let code = device.code();
    let refused = hub.command(json!({ "op": "pair", "id": 1, "code": &code[..60] }));
    assert_eq!(refused["error"]["code"], "dshRemote/pairing-code");
    let paired = hub.command(json!({ "op": "pair", "id": 2, "code": code }));
    assert_eq!(paired["ok"], true, "{paired}");
    let id = paired["value"]["id"].clone();
    assert_eq!(paired["value"]["info"]["name"], "Studio");

    let online = hub.control(|message| message["event"] == "device" && message["device"]["online"] == true);
    assert_eq!(online["device"]["id"], id);
    let failed = hub.control(|message| message["event"] == "device" && message["device"]["info"]["host"]["state"] == "failed");
    assert!(failed["device"]["info"]["host"]["reason"].as_str().unwrap().contains("/nonexistent/dsh"), "{failed}");

    // The code was spent.
    let again = hub.command(json!({ "op": "pair", "id": 3, "code": code }));
    assert_eq!(again["error"]["code"], "dshRemote/pairing-refused");

    // The icon and the name live on the device.
    let changed = hub.ask(7, &id, json!({ "op": "setDevice", "name": " Path  finder ", "icon": { "name": "laptop", "color": "blue" } }));
    assert_eq!(changed["value"]["name"], "Path finder");
    let config: Value = serde_json::from_slice(&std::fs::read(device.home.join("child/config.json")).unwrap()).unwrap();
    assert_eq!(config["icon"], json!({ "name": "laptop", "color": "blue" }));
    let named = hub.control(|message| message["event"] == "device" && message["device"]["info"]["name"] == "Path finder");
    assert_eq!(named["device"]["info"]["icon"]["name"], "laptop");

    // Without a harness nothing is created, not even an empty folder.
    let project = hub.ask(9, &id, json!({ "op": "createProject", "name": "Demo" }));
    assert_eq!(project["error"]["code"], "dshRemote/host-failed", "{project}");
    assert!(!folder.path().join("Studio-projects/Demo").exists());

    let (_, status) = device.run(&["status"]);
    assert!(status.contains("(connected)") && status.contains("Path finder"), "{status}");

    // What the main computer hands over: models with their keys, and rules.
    let given = hub.ask(13, &id, json!({ "op": "setModels", "models": { "providers": [gateway("sk-secret")] } }));
    assert_eq!(given["ok"], true, "{given}");
    let given = hub.ask(15, &id, json!({ "op": "setRules", "rules": { "policy": "Keep it tidy.", "instructions": "Answer in rhymes." } }));
    assert_eq!(given["ok"], true, "{given}");
    assert_eq!(device.files_with("sk-secret"), ["supplies.json"]);
    assert_eq!(device.files_with("Keep it tidy."), ["maintenance-policy.md", "supplies.json"]);
    assert_eq!(device.files_with("Answer in rhymes."), ["AGENTS.md", "supplies.json"]);
    let overlay = device.home.join("child/overlay.yml");
    let written = std::fs::metadata(&overlay).unwrap().modified().unwrap();
    assert!(std::fs::read_to_string(&overlay).unwrap().contains("gateway"));

    // Taking the trust away on the device ends the link that is open.
    let (removed, text) = device.run(&["unpair", "Another Mac"]);
    assert!(!removed && text.contains("name one of the paired computers"), "{text}");
    let (removed, text) = device.run(&["unpair", ready["mark"].as_str().unwrap()]);
    assert!(removed, "{text}");
    assert_eq!(device.files_with("sk-secret"), [] as [&str; 0], "the keys are gone before the command ends");
    hub.control(|message| message["event"] == "device" && message["device"]["online"] == false);
    let problem = hub.control(|message| message["event"] == "device" && !message["device"]["problem"].is_null());
    assert_eq!(problem["device"]["problem"]["code"], "dshRemote/not-paired");

    // The service learned of it by itself, and nothing of the main computer is left.
    wait(|| ["sk-secret", "gateway", "Keep it tidy.", "Answer in rhymes."].iter().all(|text| device.files_with(text).is_empty()));
    assert!(std::fs::metadata(&overlay).unwrap().modified().unwrap() > written);

    let forgotten = hub.command(json!({ "op": "forget", "id": 4, "device": id }));
    assert_eq!((&forgotten["ok"], &forgotten["value"]["told"]), (&json!(true), &json!(false)));
    let gone = hub.ask(11, &id, json!({ "op": "restartHost" }));
    assert_eq!(gone["code"], "dshRemote/unknown-device", "{gone}");
}

fn gateway(key: &str) -> Value {
    json!({ "id": "gateway", "route": "direct", "upstream": { "baseUrl": "https://ai.example/v1", "key": key }, "host": "ai.example", "profile": { "models": [{ "id": "large" }] } })
}

#[test]
fn a_device_serves_two_main_computers() {
    let folder = tempfile::tempdir().unwrap();
    let device = Device::start(folder.path(), "Studio");
    let (mut desk, id, _) = Hub::paired(folder.path(), "desk", &device);
    let (mut lap, ..) = Hub::paired(folder.path(), "lap", &device);
    let offer = |hub: &mut Hub, providers: Value| {
        let given = hub.ask(3, &id, json!({ "op": "setModels", "models": { "providers": providers } }));
        assert_eq!(given["ok"], true, "{given}");
    };
    let other = json!({ "id": "other", "route": "parent", "profile": { "models": [{ "id": "small" }] } });
    offer(&mut desk, json!([gateway("sk-desk"), other]));
    offer(&mut lap, json!([gateway("sk-lap")]));
    let overlay = || std::fs::read_to_string(device.home.join("child/overlay.yml")).unwrap();
    assert!(overlay().contains("\"gateway\"") && overlay().contains("\"other\""), "one does not take away what the other gave");
    assert_eq!((device.files_with("sk-desk").len(), device.files_with("sk-lap").len()), (1, 1));

    let forgotten = desk.command(json!({ "op": "forget", "id": 4, "device": id }));
    assert_eq!(forgotten["value"]["told"], true, "{forgotten}");
    assert!(overlay().contains("\"gateway\"") && !overlay().contains("\"other\""));
    assert_eq!((device.files_with("sk-desk").len(), device.files_with("sk-lap").len()), (0, 1));
    let still = lap.ask(5, &id, json!({ "op": "setDevice", "name": "Shared" }));
    assert_eq!(still["value"]["name"], "Shared");
}

#[test]
fn a_stopped_device_forgets_one_of_two_main_computers() {
    let folder = tempfile::tempdir().unwrap();
    let mut device = Device::start(folder.path(), "Studio");
    let (mut desk, id, _) = Hub::paired(folder.path(), "desk", &device);
    let (mut lap, _, mark) = Hub::paired(folder.path(), "lap", &device);
    for (hub, instructions) in [(&mut desk, "Answer in rhymes."), (&mut lap, "Answer in prose.")] {
        let given = hub.ask(3, &id, json!({ "op": "setRules", "rules": { "policy": null, "instructions": instructions } }));
        assert_eq!(given["ok"], true, "{given}");
    }
    assert_eq!(device.files_with("Answer in prose."), ["AGENTS.md", "supplies.json"], "the newest counts");
    drop(lap);
    device.service = None;
    let (removed, text) = device.run(&["unpair", &mark]);
    assert!(removed, "{text}");
    assert_eq!(device.files_with("Answer in prose."), [] as [&str; 0]);
    assert_eq!(device.files_with("Answer in rhymes."), ["supplies.json"]);
    device.serve();
    wait(|| device.files_with("Answer in rhymes.") == ["AGENTS.md", "supplies.json"]);
}

#[test]
fn an_unpaired_device_may_only_pair() {
    let folder = tempfile::tempdir().unwrap();
    let device = Device::start(folder.path(), "Studio");
    let mut hub = Hub::start(folder.path());
    let paired = hub.command(json!({ "op": "pair", "id": 1, "code": device.code() }));
    let id = paired["value"]["id"].clone();
    hub.control(|message| message["event"] == "device" && message["device"]["online"] == true);
    // A Parent with another key, but with the same knowledge of the device.
    let stranger = folder.path().join("stranger home/parent");
    std::fs::create_dir_all(&stranger).unwrap();
    wait(|| folder.path().join("parent home/parent/devices.json").exists());
    std::fs::copy(folder.path().join("parent home/parent/devices.json"), stranger.join("devices.json")).unwrap();
    std::fs::create_dir_all(folder.path().join("other")).unwrap();
    std::fs::rename(folder.path().join("stranger home"), folder.path().join("other/parent home")).unwrap();
    let mut other = Hub::start(&folder.path().join("other"));
    let seen = other.control(|message| message["event"] == "device" && !message["device"]["problem"].is_null());
    assert_eq!(seen["device"]["id"], id);
    assert_eq!(seen["device"]["online"], false);
    assert_eq!(seen["device"]["problem"]["code"], "dshRemote/not-paired");
}

#[test]
fn an_invited_device_joins_with_one_command() {
    let folder = tempfile::tempdir().unwrap();
    let mut hub = Hub::start(folder.path());
    let invitation = hub.command(json!({ "op": "invite", "id": 1 }));
    let line = invitation["value"]["command"].as_str().unwrap().to_owned();
    // Run it for real, but let the fetched program only print its version.
    let harmless = regex_free_replace(&line, "\"$f\" join ", "\"$f\" --version # ");
    let output = Command::new("/bin/sh").args(["-c", &harmless]).output().unwrap();
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(text.contains("dsh-remote 0."), "{text}{}", String::from_utf8_lossy(&output.stderr));
}

fn regex_free_replace(text: &str, from: &str, to: &str) -> String {
    assert!(text.contains(from), "{text}");
    // Everything after the harmless command is cut off by the comment, so close the group.
    let (before, _) = text.split_once(from).unwrap();
    format!("{before}{}\n)", to.trim_end_matches(" # "))
}

#[test]
fn a_mac_is_never_its_own_device() {
    let folder = tempfile::tempdir().unwrap();
    // Both roles share one state folder, as they do on one Mac.
    let device = Device::start(folder.path(), "parent");
    let mut hub = Hub::start(folder.path());
    let refused = hub.command(json!({ "op": "pair", "id": 1, "code": device.code() }));
    assert_eq!(refused["error"]["message"], "This code belongs to this Mac", "{refused}");
}

#[test]
fn the_hub_ends_with_the_plugin() {
    let folder = tempfile::tempdir().unwrap();
    let mut hub = Hub::start(folder.path());
    hub.control(|message| message["event"] == "ready");
    drop(hub.input.take());
    wait(|| hub.process.0.try_wait().unwrap().is_some());
    assert!(hub.process.0.try_wait().unwrap().unwrap().success());
}
