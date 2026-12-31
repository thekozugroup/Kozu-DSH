#![allow(clippy::unwrap_used, dead_code)]
//! A computer of its own for each test: a home folder with projects, a server
//! that Git reaches through a stand-in for `ssh`, and the engine.

use std::cell::{Cell, RefCell};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, channel};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::TempDir;

/// Runs what Git wants from a server here, in the folder with its projects.
const SSH: &str = r#"#!/bin/sh
echo "$@" >> "$SERVER/../ssh.log"
if [ -e "$SERVER/offline" ]; then echo "ssh: Could not resolve hostname git.example" >&2; exit 255; fi
for last; do :; done
cd "$SERVER" && exec sh -c "$last"
"#;

pub struct Lab {
    _top: TempDir,
    pub root: PathBuf,
    pub home: PathBuf,
    pub server: PathBuf,
    engine: Child,
    input: ChildStdin,
    answers: Receiver<Value>,
    last: Cell<u64>,
    /// On a Mac that is the Trash of whoever runs the tests. Each with its number,
    /// because something else can have the name there by the end of a test.
    trashed: RefCell<Vec<(PathBuf, u64)>>,
}

impl Lab {
    pub fn new() -> Self {
        Self::with(&[])
    }

    pub fn with(environment: &[(&str, &str)]) -> Self {
        let top = tempfile::Builder::new().prefix("squeaky-lab-").tempdir().unwrap();
        let root = fs::canonicalize(top.path()).unwrap();
        let (home, server, programs) = (root.join("home"), root.join("server"), root.join("bin"));
        for folder in [&home.join("dev"), &server, &programs, &root.join("tmp")] {
            fs::create_dir_all(folder).unwrap();
        }
        fs::write(programs.join("ssh"), SSH).unwrap();
        fs::set_permissions(programs.join("ssh"), fs::Permissions::from_mode(0o755)).unwrap();
        let settings = "[user]\n\tname = Alex\n\temail = alex@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgSign = false\n[advice]\n\tdetachedHead = false\n[protocol \"file\"]\n\tallow = always\n";
        fs::write(home.join(".gitconfig"), settings).unwrap();
        let (engine, input, answers) = start(&root, environment);
        Self { _top: top, root, home, server, engine, input, answers, last: Cell::new(0), trashed: RefCell::default() }
    }

    /// Start the engine again once it has ended.
    pub fn start_again(&mut self) {
        (self.engine, self.input, self.answers) = start(&self.root, &[]);
    }

    /// Run Git, which has to work.
    pub fn git(&self, folder: &Path, question: &[&str]) -> String {
        let output = self.try_git(folder, question);
        assert!(output.status.success(), "git {question:?}: {}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    }

    pub fn try_git(&self, folder: &Path, question: &[&str]) -> std::process::Output {
        let mut command = Command::new("git");
        surroundings(&mut command, &self.root);
        command.arg("-C").arg(folder).args(question).output().unwrap()
    }

    /// The address of a project on the server.
    pub fn address(name: &str) -> String {
        format!("git@git.example:alex/{name}.git")
    }

    pub fn on_server(&self, name: &str) -> PathBuf {
        self.server.join(format!("alex/{name}.git"))
    }

    /// An empty project on the server.
    pub fn serve(&self, name: &str) {
        let folder = self.on_server(name);
        fs::create_dir_all(&folder).unwrap();
        self.git(&folder, &["init", "--quiet", "--bare"]);
        // As the large servers have it.
        self.git(&folder, &["config", "uploadpack.allowFilter", "true"]);
    }

    /// A project with one commit, which is also on the server.
    pub fn project(&self, name: &str) -> PathBuf {
        self.serve(name);
        let folder = self.home.join("dev").join(name);
        fs::create_dir_all(&folder).unwrap();
        self.git(&folder, &["init", "--quiet"]);
        write(&folder, "README.md", "A project\n");
        write(&folder, "package.json", "{}\n");
        write(&folder, ".gitignore", "node_modules/\ntarget/\n.env\ndata/\n*.log\n");
        self.commit(&folder, "First");
        self.git(&folder, &["remote", "add", "origin", &Self::address(name)]);
        self.git(&folder, &["push", "--quiet", "--set-upstream", "origin", "main"]);
        folder
    }

    /// The same project on another computer.
    pub fn elsewhere(&self, name: &str) -> PathBuf {
        let folder = self.root.join("elsewhere").join(name);
        fs::create_dir_all(folder.parent().unwrap()).unwrap();
        self.git(&self.root, &["clone", "--quiet", &Self::address(name), folder.to_str().unwrap()]);
        folder
    }

    pub fn commit(&self, folder: &Path, message: &str) {
        self.git(folder, &["add", "--all"]);
        self.git(folder, &["commit", "--quiet", "--message", message]);
    }

    pub fn save(&self, folder: &Path, name: &str) {
        write(folder, name, name);
        self.commit(folder, name);
    }

    /// Make the server take its time, so that something can happen meanwhile.
    pub fn slow_server(&self) {
        fs::write(self.root.join("bin/ssh"), SSH.replace("cd ", "sleep 1; cd ")).unwrap();
    }

    /// Wait until the server is asked again.
    pub fn is_asked(&self, earlier: &str) {
        until(|| self.log() != earlier);
    }

    pub fn offline(&self, offline: bool) {
        let mark = self.server.join("offline");
        if offline { fs::write(mark, "").unwrap() } else { fs::remove_file(mark).unwrap() }
    }

    /// Ask the engine. Tells its refusal as an error.
    pub fn call(&self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.send(method, params);
        let answer = self.answers.recv_timeout(Duration::from_secs(60)).unwrap();
        assert_eq!(answer["id"], id);
        if let Some(place) = answer["value"]["trash"].as_str().map(PathBuf::from) {
            self.trashed.borrow_mut().extend(number(&place).map(|number| (place, number)));
        }
        if answer["ok"] == true { Ok(answer["value"].clone()) } else { Err(answer["error"].clone()) }
    }

    pub fn send(&self, method: &str, params: Value) -> u64 {
        let id = self.last.get() + 1;
        self.last.set(id);
        self.say(&json!({ "id": id, "method": method, "params": params }).to_string());
        id
    }

    pub fn say(&self, line: &str) {
        writeln!(&self.input, "{line}").unwrap();
    }

    pub fn next(&self) -> Value {
        self.answers.recv_timeout(Duration::from_secs(60)).unwrap()
    }

    pub fn check(&self, folder: &Path) -> Value {
        self.call("check", json!({ "path": folder })).unwrap()
    }

    /// End the engine as DeepSeek Harness does, by closing its input.
    pub fn end(&mut self) -> bool {
        drop(std::mem::replace(&mut self.input, idle_input()));
        self.engine.wait().unwrap().success()
    }

    /// End it as a crash would.
    pub fn crash(&mut self) {
        self.engine.kill().unwrap();
        self.engine.wait().unwrap();
    }

    pub fn log(&self) -> String {
        fs::read_to_string(self.root.join("ssh.log")).unwrap_or_default()
    }
}

impl Drop for Lab {
    fn drop(&mut self) {
        let _ = self.engine.kill();
        let _ = self.engine.wait();
        for (folder, own) in self.trashed.get_mut() {
            if number(folder) == Some(*own) {
                let _ = fs::remove_dir_all(folder);
            }
        }
    }
}

fn start(root: &Path, environment: &[(&str, &str)]) -> (Child, ChildStdin, Receiver<Value>) {
    let mut command = Command::new(env!("CARGO_BIN_EXE_dsh-squeaky"));
    surroundings(&mut command, root);
    command.env("SQUEAKY_WORK_DIR", root.join("work")).env("SQUEAKY_SCRATCH_DIR", root.join("tmp/squeaky-0a1b2c"));
    command.envs(environment.iter().copied()).stdin(Stdio::piped()).stdout(Stdio::piped());
    let mut engine = command.current_dir(root.join("home")).spawn().unwrap();
    let input = engine.stdin.take().unwrap();
    let output = BufReader::new(engine.stdout.take().unwrap());
    let (send, answers) = channel();
    std::thread::spawn(move || {
        for line in output.lines().map_while(Result::ok) {
            let _ = send.send(serde_json::from_str(&line).unwrap());
        }
    });
    (engine, input, answers)
}

/// A folder keeps it wherever it is moved to.
fn number(folder: &Path) -> Option<u64> {
    fs::symlink_metadata(folder).ok().map(|about| about.ino())
}

fn idle_input() -> ChildStdin {
    let mut child = Command::new("true").stdin(Stdio::piped()).spawn().unwrap();
    let input = child.stdin.take().unwrap();
    child.wait().unwrap();
    input
}

fn surroundings(command: &mut Command, root: &Path) {
    let path = format!("{}:{}", root.join("bin").display(), std::env::var("PATH").unwrap());
    command
        .env_clear()
        .env("HOME", root.join("home"))
        .env("PATH", path)
        .env("SERVER", root.join("server"))
        .env("TMPDIR", root.join("tmp"));
    command.env("GIT_CONFIG_NOSYSTEM", "1");
}

pub fn write(folder: &Path, name: &str, text: &str) {
    let path = folder.join(name);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

/// A package as npm leaves it, such as `node_modules/left-pad`.
pub fn install(folder: &Path, package: &str, bytes: usize) {
    write(folder, &format!("{package}/package.json"), "{}");
    write(folder, &format!("{package}/index.js"), &"x".repeat(bytes));
}

/// Wait until something is so.
pub fn until(is_so: impl Fn() -> bool) {
    let late = Instant::now() + Duration::from_secs(20);
    while !is_so() {
        assert!(Instant::now() < late, "it took too long");
        std::thread::sleep(Duration::from_millis(1));
    }
}

/// The kinds of reasons in a report, with how many there are.
pub fn reasons(report: &Value) -> Vec<(String, u64)> {
    report["reasons"]
        .as_array()
        .unwrap()
        .iter()
        .map(|reason| (reason["kind"].as_str().unwrap().to_owned(), reason["count"].as_u64().unwrap()))
        .collect()
}

pub fn paths(list: &Value) -> Vec<&str> {
    list.as_array().unwrap().iter().map(|item| item["path"].as_str().unwrap()).collect()
}
