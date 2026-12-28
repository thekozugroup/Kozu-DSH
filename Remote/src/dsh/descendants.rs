//! The programs a DSH host started. DSH gives every command of a thread a
//! process group of its own, so after a crash nothing leads from the host to
//! them any more. This remembers them while the host is there.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use anyhow::{Context, Result};
use rustix::process::{Pid, Signal, kill_process_group};
use tokio::process::Command;

use crate::start::one_at_a_time;

/// How long a program may take to end after it was asked to.
const GRACE: Duration = Duration::from_secs(3);

/// One process, from `ps` or from Linux itself.
#[derive(Clone, Debug, PartialEq)]
struct Entry {
    parent: i32,
    group: i32,
    /// With the id, this names one program: ids are used again.
    started: String,
}

type Processes = HashMap<i32, Entry>;

/// What a host started and what may still run, by process id.
#[derive(Default)]
pub struct Descendants(Processes);

impl Descendants {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Bring the list up to date.
    pub async fn look(&mut self, host: i32) {
        match processes().await {
            Ok(now) => self.update(host, &now),
            Err(error) => tracing::debug!(error = format!("{error:#}"), "cannot list processes"),
        }
    }

    fn update(&mut self, host: i32, now: &Processes) {
        self.0 = self.left(now);
        // Also below those that already lost the host as their ancestor.
        let mut family: HashSet<i32> = self.0.keys().copied().chain([host]).collect();
        loop {
            let before = family.len();
            family.extend(now.iter().filter(|(_, entry)| family.contains(&entry.parent)).map(|(id, _)| *id).collect::<Vec<_>>());
            if family.len() == before {
                break;
            }
        }
        family.remove(&host);
        self.0.extend(family.into_iter().filter_map(|id| Some((id, now.get(&id)?.clone()))));
    }

    /// Those that still run, as they are now.
    fn left(&self, now: &Processes) -> Processes {
        let same = |id: &i32, entry: &Entry| now.get(id).filter(|current| current.started == entry.started).cloned();
        self.0.iter().filter_map(|(id, entry)| Some((*id, same(id, entry)?))).collect()
    }

    /// Stop what the host left behind.
    pub async fn end(self) {
        for signal in [Signal::TERM, Signal::KILL] {
            let deadline = tokio::time::Instant::now() + GRACE;
            let mut told = false;
            loop {
                let Ok(now) = processes().await else { return };
                let left = self.left(&now);
                if left.is_empty() {
                    return;
                }
                if !told {
                    tracing::warn!(count = left.len(), ?signal, "stopping commands that the DSH host left behind");
                    let groups: HashSet<i32> = left.values().map(|entry| entry.group).filter(|group| *group > 1).collect();
                    for group in groups.into_iter().filter_map(Pid::from_raw) {
                        let _ = kill_process_group(group, signal);
                    }
                    told = true;
                }
                if tokio::time::Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }
}

async fn processes() -> Result<Processes> {
    if cfg!(target_os = "linux") {
        // Small systems come without `ps`, and its start times move with the clock.
        let stat = |folder: std::io::Result<std::fs::DirEntry>| std::fs::read_to_string(folder.ok()?.path().join("stat")).ok();
        return Ok(std::fs::read_dir("/proc")?.filter_map(|folder| parse_stat(&stat(folder)?)).collect());
    }
    let mut ps = Command::new("/bin/ps");
    // The start time is compared as text.
    ps.args(["-axo", "pid=,ppid=,pgid=,lstart="]).env("LC_ALL", "C").kill_on_drop(true);
    let output = one_at_a_time(|| ps.output()).await.context("cannot run ps")?;
    Ok(String::from_utf8_lossy(&output.stdout).lines().filter_map(parse).collect())
}

fn parse(line: &str) -> Option<(i32, Entry)> {
    let mut words = line.split_whitespace();
    let mut number = || words.next()?.parse().ok();
    let (id, parent, group) = (number()?, number()?, number()?);
    Some((id, Entry { parent, group, started: words.collect::<Vec<_>>().join(" ") }))
}

/// `/proc/<id>/stat`. The name of the program is in brackets and can hold any
/// character, so the rest is counted from its end.
fn parse_stat(text: &str) -> Option<(i32, Entry)> {
    let id = text.split_once(' ')?.0.parse().ok()?;
    let fields: Vec<_> = text.rsplit_once(") ")?.1.split(' ').collect();
    let number = |at: usize| fields.get(at)?.parse().ok();
    Some((id, Entry { parent: number(1)?, group: number(2)?, started: (*fields.get(19)?).to_owned() }))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_program_can_have_any_name() {
        let line = "4242 (a) S 1 (b) S 17 4200 4200 0 -1 4194560 1 0 0 0 5 6 0 0 20 0 11 0 987654 1 2 3\n";
        assert_eq!(parse_stat(line), Some((4242, Entry { parent: 17, group: 4200, started: "987654".into() })));
    }

    fn listed(lines: &[&str]) -> Processes {
        lines.iter().filter_map(|line| parse(line)).collect()
    }

    #[test]
    fn a_command_stays_known_after_its_parent_is_gone() {
        let mut family = Descendants::default();
        family.update(10, &listed(&["10 1 10 Mon", "11 10 11 Tue", "12 11 11 Tue", "20 1 20 Mon"]));
        // The shell in between ended, and its child now belongs to nobody.
        let later = listed(&["10 1 10 Mon", "12 1 11 Tue", "13 12 13 Wed", "20 1 20 Mon"]);
        family.update(10, &later);
        let mut ids: Vec<_> = family.left(&later).into_keys().collect();
        ids.sort_unstable();
        assert_eq!(ids, [12, 13]);
        assert!(family.left(&listed(&["12 1 12 Thu", "20 1 20 Mon"])).is_empty(), "the ids belong to others now");
    }

    #[tokio::test]
    async fn what_a_crashed_host_left_is_stopped() {
        // A shell that starts a command in a group of its own, as DSH does.
        let mut host = Command::new("/bin/bash")
            .args(["-c", "set -m; /bin/sleep 60 & echo $!; wait"])
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut line = String::new();
        tokio::io::AsyncBufReadExt::read_line(&mut tokio::io::BufReader::new(host.stdout.take().unwrap()), &mut line).await.unwrap();
        let command: i32 = line.trim().parse().unwrap();
        let mut family = Descendants::default();
        family.update(i32::try_from(host.id().unwrap()).unwrap(), &processes().await.unwrap());
        host.kill().await.unwrap();
        assert!(processes().await.unwrap().contains_key(&command), "it outlives the host");
        family.end().await;
        assert!(!processes().await.unwrap().contains_key(&command));
    }
}
