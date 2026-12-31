//! Speaks one JSON object per line on stdin and stdout, and ends when stdin does.
//! Requests are answered side by side, so an answer can overtake another.

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use dsh_squeaky::{Core, Failure, Places, stop_all};
use serde::Deserialize;
use serde_json::{Value, json};

/// How long something that is being removed gets once the input has ended.
const FAREWELL: Duration = Duration::from_millis(2500);

#[derive(Deserialize)]
struct Request {
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("dsh-squeaky: {message}");
            ExitCode::FAILURE
        }
    }
}

fn place(name: &str) -> Result<PathBuf, String> {
    let path = std::env::var_os(name).map(PathBuf::from).filter(|path| path.is_absolute());
    path.ok_or_else(|| format!("{name} must be an absolute path"))
}

fn run() -> Result<(), String> {
    let places = Places { work: place("SQUEAKY_WORK_DIR")?, scratch: place("SQUEAKY_SCRATCH_DIR")? };
    // Somebody works on this computer, and nearly everything in here can wait for that.
    let _ = rustix::process::nice(10);
    let core = Arc::new(Core::open(places).map_err(|failure| failure.message)?);
    let removing = Arc::new(AtomicUsize::new(0));
    for line in std::io::stdin().lock().split(b'\n') {
        let line = line.map_err(|error| error.to_string())?;
        let request = match serde_json::from_slice::<Request>(&line) {
            Ok(request) => request,
            Err(error) => {
                say(&Value::Null, Err(Failure::new("invalid", error.to_string())));
                continue;
            }
        };
        let (core, removing) = (Arc::clone(&core), Arc::clone(&removing));
        let changes = Core::changes(&request.method);
        removing.fetch_add(usize::from(changes), Ordering::SeqCst);
        thread::spawn(move || {
            say(&request.id, core.call(&request.method, request.params));
            removing.fetch_sub(usize::from(changes), Ordering::SeqCst);
        });
    }
    let until = Instant::now() + FAREWELL;
    while (removing.load(Ordering::SeqCst) > 0 || core.is_sweeping()) && Instant::now() < until {
        thread::sleep(Duration::from_millis(10));
    }
    // What asks a server right now has a process group of its own, and would go on.
    stop_all();
    Ok(())
}

fn say(id: &Value, answer: Result<Value, Failure>) {
    let answer = match answer {
        Ok(value) => json!({ "id": id, "ok": true, "value": value }),
        Err(failure) => json!({ "id": id, "ok": false, "error": failure }),
    };
    // Nobody listens any more once this fails, and the input ends as well.
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{answer}").and_then(|()| stdout.flush());
}
