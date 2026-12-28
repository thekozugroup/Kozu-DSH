//! Counts the threads that are working, and keeps the machine awake for them.

use std::collections::HashSet;
use std::process::Stdio;
use std::time::Duration;

use anyhow::Result;
use serde::Deserialize;
use serde_json::value::RawValue;
use tokio::process::{Child, Command};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::dsh::client::{DshClient, StreamFrame};
use crate::dsh::host::Host;
use crate::start::one_at_a_time;

/// Report the number of working threads until `stop` is cancelled.
/// `always` also holds off sleep between threads while the device is plugged in.
pub async fn follow(host: Host, count: watch::Sender<usize>, always: bool, stop: CancellationToken) {
    let mut plugged_in = Awake::new("-s");
    let mut awake = Awake::new("-i");
    let mut status = host.status();
    loop {
        plugged_in.set(always);
        if let Some(client) = host.ready() {
            tokio::select! {
                ended = watch_threads(&client, &count, &mut awake) => if let Err(error) = ended {
                    tracing::debug!(error = format!("{error:#}"), "lost sight of the running threads");
                },
                () = stop.cancelled() => return,
            }
        }
        // Without a host nothing runs.
        count.send_if_modified(|count| std::mem::take(count) != 0);
        awake.set(false);
        tokio::select! {
            changed = status.changed() => if changed.is_err() { return },
            () = tokio::time::sleep(Duration::from_secs(5)) => {}
            () = stop.cancelled() => return,
        }
    }
}

/// One event of DSH's event stream, as far as it matters here.
#[derive(Deserialize)]
struct Event {
    r#type: String,
    #[serde(default)]
    event: String,
    #[serde(default)]
    args: Vec<Box<RawValue>>,
}

async fn watch_threads(client: &DshClient, count: &watch::Sender<usize>, awake: &mut Awake) -> Result<()> {
    #[derive(Deserialize)]
    struct List {
        items: Vec<Thread>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Thread {
        session_id: String,
        running: bool,
    }
    let payload = serde_json::value::to_raw_value(&serde_json::json!({ "args": {} }))?;
    // Listening starts before the list is read, so no change falls in between.
    // This reader never answers a question it sees: those are for a person.
    let (_sender, mut events) = client.open("$events", &payload).await?;
    let list: List = client.ask("session/list", serde_json::json!({ "_request": {} })).await?;
    let mut running: HashSet<String> = list.items.into_iter().filter(|thread| thread.running).map(|thread| thread.session_id).collect();
    loop {
        count.send_if_modified(|count| std::mem::replace(count, running.len()) != running.len());
        awake.set(!running.is_empty());
        let StreamFrame::Item(item) = events.next().await? else { return Ok(()) };
        let Ok(event) = serde_json::from_str::<Event>(item.get()) else { continue };
        if event.r#type != "emit" {
            continue;
        }
        let Some(id) = event.args.first().and_then(|id| serde_json::from_str::<String>(id.get()).ok()) else { continue };
        match event.event.as_str() {
            "api-session/status" if event.args.get(1).is_some_and(|running| running.get() == "true") => {
                running.insert(id);
            }
            "api-session/status" | "api-session/removed" => {
                running.remove(&id);
            }
            _ => {}
        }
    }
}

/// Holds off sleep for as long as it is set.
struct Awake {
    /// `-i`: no idle sleep. `-s`: no sleep at all, but only while plugged in.
    /// A closed lid can still put a laptop to sleep.
    kind: &'static str,
    helper: Option<Child>,
}

impl Awake {
    fn new(kind: &'static str) -> Self {
        Self { kind, helper: None }
    }

    fn set(&mut self, wanted: bool) {
        // Gone on its own means it no longer helps.
        if let Some(helper) = &mut self.helper
            && !matches!(helper.try_wait(), Ok(None))
        {
            self.helper = None;
        }
        if !wanted {
            // Dropping it ends it.
            self.helper = None;
        } else if self.helper.is_none() && cfg!(target_os = "macos") {
            let own = std::process::id().to_string();
            // `-w` ends it with this program, however that happens.
            let started = one_at_a_time(|| Command::new("/usr/bin/caffeinate").args([self.kind, "-w", &own]).stdin(Stdio::null()).kill_on_drop(true).spawn());
            self.helper = started.inspect_err(|error| tracing::warn!(%error, "cannot keep this device awake")).ok();
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_machine_is_kept_awake_only_on_request() {
        let mut awake = Awake::new("-i");
        awake.set(true);
        let first = awake.helper.as_ref().unwrap().id();
        awake.set(true);
        assert_eq!(awake.helper.as_ref().unwrap().id(), first, "one helper is enough");
        awake.set(false);
        assert!(awake.helper.is_none());
    }
}
