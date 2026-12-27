//! Speaks one JSON object per line on stdin and stdout, and ends when stdin does.

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use dsh_quota::{Core, Failure};
use jiff::ZonedDateTime;
use serde::Deserialize;
use serde_json::{Value, json};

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
            eprintln!("dsh-quota: {message}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let data = std::env::var_os("QUOTA_DATA_DIR")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute());
    let data = data.ok_or("QUOTA_DATA_DIR must be an absolute path")?;
    let mut core = Core::open(data, &ZonedDateTime::now()).map_err(|failure| failure.message)?;
    let mut stdout = std::io::stdout().lock();
    for line in std::io::stdin().lock().split(b'\n') {
        let line = line.map_err(|error| error.to_string())?;
        let (id, answer) = match serde_json::from_slice::<Request>(&line) {
            Ok(request) => (
                request.id,
                core.call(&request.method, request.params, &ZonedDateTime::now()),
            ),
            Err(error) => (Value::Null, Err(Failure::invalid(error.to_string()))),
        };
        let answer = match answer {
            Ok(value) => json!({ "id": id, "ok": true, "value": value }),
            Err(failure) => json!({ "id": id, "ok": false, "error": failure }),
        };
        writeln!(stdout, "{answer}")
            .and_then(|()| stdout.flush())
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}
