//! One paired device as the Parent sees it: finds it, stays connected, and
//! notices when it is gone.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio::sync::{Notify, watch};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

use crate::child::install::is_older;
use crate::config::shown_name;
use crate::hub::{Hub, program_for};
use crate::identity::{Fingerprint, Identity};
use crate::proto::{DeviceInfo, Event, Failure, LINK_TIMEOUT, PROTOCOL, ParentInfo, Request, Welcome, read_json, read_reply, write_frame, write_json};
use crate::transport::{Link, Opener, Stream, connect};

/// How many addresses of a device are worth knowing.
const MAX_ADDRESSES: usize = 8;
const DIAL_TIMEOUT: Duration = Duration::from_secs(6);
const HEAD_START: Duration = Duration::from_millis(400);
/// Waits between attempts. The last one repeats: a machine that wakes up
/// should show up quickly, and an attempt costs almost nothing.
const RETRY_DELAYS: [u64; 4] = [1, 2, 5, 10];

/// What the Parent remembers about a device.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub fingerprint: Fingerprint,
    pub addresses: Vec<String>,
    /// As the device last described itself.
    pub info: DeviceInfo,
    pub paired_at: u64,
}

/// A device as the plugin is told about it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub id: String,
    pub online: bool,
    pub info: DeviceInfo,
    pub addresses: Vec<String>,
    /// Why it is offline, when there is more to say than that.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<Failure>,
    /// Why it cannot get this version of dsh-remote.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_problem: Option<Failure>,
}

pub struct Device {
    pub fingerprint: Fingerprint,
    record: Mutex<Record>,
    problem: Mutex<Option<Failure>>,
    update_problem: Mutex<Option<Failure>>,
    link: watch::Sender<Option<Opener>>,
    retry: Notify,
    pub stop: CancellationToken,
}

impl Device {
    pub fn new(mut record: Record) -> Self {
        record.info = believable(record.info, record.fingerprint);
        Self {
            fingerprint: record.fingerprint,
            record: Mutex::new(record),
            problem: Mutex::default(),
            update_problem: Mutex::default(),
            link: watch::Sender::default(),
            retry: Notify::new(),
            stop: CancellationToken::new(),
        }
    }

    pub fn record(&self) -> Record {
        self.record.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    pub fn snapshot(&self) -> Snapshot {
        let record = self.record();
        Snapshot {
            id: self.fingerprint.id(),
            online: self.link.borrow().is_some(),
            info: record.info,
            addresses: record.addresses,
            problem: self.problem.lock().unwrap_or_else(PoisonError::into_inner).clone(),
            update_problem: self.update_problem.lock().unwrap_or_else(PoisonError::into_inner).clone(),
        }
    }

    /// Open a stream to the device, or say what a person sees instead.
    pub async fn open(&self) -> Result<Stream> {
        let offline = || Failure::new("dshRemote/offline", format!("{} is offline", self.record().info.name));
        let opener = self.link.borrow().clone().ok_or_else(offline)?;
        // The link may have ended a moment ago.
        opener.open().await.map_err(|_| offline().into())
    }

    /// Try again now instead of at the next interval.
    pub fn retry(&self) {
        self.retry.notify_one();
    }

    /// Stay connected until the device is forgotten.
    pub async fn maintain(self: Arc<Self>, hub: Arc<Hub>) {
        let mut failures = 0;
        while !self.stop.is_cancelled() {
            let attempt = tokio::select! {
                attempt = self.greet(&hub) => attempt,
                () = self.stop.cancelled() => return,
            };
            match attempt {
                Ok((link, reached, welcome)) => {
                    failures = 0;
                    self.update(&hub, welcome.addresses, &reached, welcome.device).await;
                    self.set_problem(None);
                    self.link.send_replace(Some(link.opener()));
                    hub.report(&self).await;
                    let reason = self.attend(&hub, link).await;
                    self.link.send_replace(None);
                    tracing::info!(device = self.fingerprint.id(), reason = format!("{reason:#}"), "disconnected");
                    hub.report(&self).await;
                }
                Err(error) => {
                    failures += 1;
                    // Being unreachable is what offline means; anything else needs a person.
                    let problem = error.downcast_ref::<Failure>().map(|failure| self.explain(failure));
                    tracing::debug!(device = self.fingerprint.id(), error = format!("{error:#}"), "cannot connect");
                    if self.set_problem(problem) {
                        hub.report(&self).await;
                    }
                }
            }
            let delay = RETRY_DELAYS[failures.min(RETRY_DELAYS.len()).saturating_sub(1)];
            tokio::select! {
                () = tokio::time::sleep(Duration::from_secs(delay)) => {}
                () = self.retry.notified() => {}
                () = self.stop.cancelled() => return,
            }
        }
    }

    async fn greet(&self, hub: &Hub) -> Result<(Link, String, Welcome)> {
        let (link, reached) = dial(&hub.identity, self.fingerprint, &self.record().addresses).await?;
        let welcome = ask(&link, &Request::Hello { protocol: PROTOCOL, parent: ParentInfo { name: hub.name.clone() } }).await?;
        Ok((link, reached, welcome))
    }

    /// Serve a live link. Returns why it ended.
    async fn attend(&self, hub: &Arc<Hub>, mut link: Link) -> anyhow::Error {
        let opener = link.opener();
        let watching = async {
            let mut events = opener.open().await?;
            write_json(&mut events, &Request::Events).await?;
            loop {
                let event = tokio::time::timeout(LINK_TIMEOUT, read_json::<_, Event>(&mut events)).await.context("it went silent")??;
                write_frame(&mut events, b"").await?;
                if let Event::Device { device } = event {
                    self.update(hub, Vec::new(), "", *device).await;
                    hub.report(self).await;
                }
            }
        };
        let serving = async {
            while let Some(stream) = link.accept().await {
                tokio::spawn(hub.clone().serve_child(self.fingerprint, stream));
            }
        };
        let updating = async {
            // That of an earlier try says nothing about this one.
            self.set_update_problem(None);
            if let Err(error) = self.bring_up_to_date(&opener).await {
                tracing::warn!(device = self.fingerprint.id(), error = format!("{error:#}"), "cannot update dsh-remote there");
                let failure = match error.downcast::<Failure>() {
                    Ok(failure) => failure,
                    // Anything else is the end of the link, maybe because it
                    // worked. A link that goes on is one to a version before 0.3.
                    Err(_) => {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        Failure::new("dshRemote/too-old", "that version cannot update itself yet")
                    }
                };
                self.set_update_problem(Some(failure));
            }
            hub.report(self).await;
            std::future::pending::<()>().await;
        };
        let ended: Result<()> = tokio::select! {
            ended = watching => ended,
            () = updating => Ok(()),
            () = serving => Err(anyhow!("the connection closed")),
            () = self.stop.cancelled() => Err(anyhow!("it was removed")),
        };
        ended.err().unwrap_or_else(|| anyhow!("the connection closed"))
    }

    /// Give the device this version of dsh-remote if its own is older. If that
    /// works, the link ends before this does.
    async fn bring_up_to_date(&self, opener: &Opener) -> Result<()> {
        let info = self.record().info;
        if !is_older(&info.version) {
            return Ok(());
        }
        let program = tokio::fs::read(program_for(&info.platform, &info.arch)?).await?;
        let mut stream = opener.open().await?;
        write_json(&mut stream, &Request::Update).await?;
        write_frame(&mut stream, &program).await?;
        read_reply(&mut stream).await
    }

    /// The same failure, worded for a person at this computer.
    fn explain(&self, failure: &Failure) -> Failure {
        let mut failure = failure.clone();
        if failure.code == "dshRemote/protocol" {
            let name = self.record().info.name;
            let is_older = failure.details.get("protocol").and_then(serde_json::Value::as_u64).is_some_and(|theirs| theirs < PROTOCOL.into());
            failure.message = if is_older {
                format!("dsh-remote on {name} is too old for this Mac. Set it up again with \"Add device\"")
            } else {
                format!("dsh-remote on {name} is newer than on this Mac. Update the plugin on this Mac")
            };
        }
        failure
    }

    async fn update(&self, hub: &Hub, addresses: Vec<String>, reached: &str, info: DeviceInfo) {
        let info = believable(info, self.fingerprint);
        let changed = {
            let mut record = self.record.lock().unwrap_or_else(PoisonError::into_inner);
            let addresses = known_addresses(addresses, &record.addresses, reached);
            let changed = record.info != info || record.addresses != addresses;
            record.info = info;
            record.addresses = addresses;
            changed
        };
        if changed {
            hub.save().await;
        }
    }

    fn set_update_problem(&self, problem: Option<Failure>) {
        *self.update_problem.lock().unwrap_or_else(PoisonError::into_inner) = problem;
    }

    /// Returns whether that is news.
    fn set_problem(&self, problem: Option<Failure>) -> bool {
        let mut current = self.problem.lock().unwrap_or_else(PoisonError::into_inner);
        let news = current.as_ref().map(|failure| &failure.message) != problem.as_ref().map(|failure| &failure.message);
        *current = problem;
        news
    }
}

/// Where a device is now, then where it was before. It may have greeted before
/// its tailnet was up, and need just that address once it leaves the house.
/// `reached` just worked, so it is never the one too many: behind a router, the
/// device does not know it.
pub fn known_addresses(mut now: Vec<String>, before: &[String], reached: &str) -> Vec<String> {
    for address in before {
        if !now.contains(address) {
            now.push(address.clone());
        }
    }
    while now.len() > MAX_ADDRESSES {
        // The last one goes, and a name only after all numbers: it stays right for longer.
        let spare = (0..now.len()).max_by_key(|&at| (now[at] != reached, now[at].parse::<SocketAddr>().is_ok(), at));
        now.remove(spare.unwrap_or_default());
    }
    now
}

/// What a device says about itself, except what only its key can say.
fn believable(mut info: DeviceInfo, fingerprint: Fingerprint) -> DeviceInfo {
    info.id = fingerprint.id();
    info.name = shown_name(&info.name);
    info
}

/// Connect to whichever address answers first with the right key, and return it
/// too. They are ordered best first, so each one gets a head start over the next.
pub async fn dial(identity: &Arc<Identity>, expected: Fingerprint, addresses: &[String]) -> Result<(Link, String)> {
    let mut attempts = JoinSet::new();
    for (address, place) in addresses.iter().zip(0..) {
        let (identity, address) = (identity.clone(), address.clone());
        attempts.spawn(async move {
            tokio::time::sleep(HEAD_START * place).await;
            let attempt = async {
                let socket = TcpStream::connect(&address).await?;
                connect(&identity, expected, socket).await
            };
            let link = tokio::time::timeout(DIAL_TIMEOUT, attempt).await.context("no answer").flatten_with(&address)?;
            anyhow::Ok((link, address))
        });
    }
    let mut last = anyhow!("the device has no address");
    while let Some(attempt) = attempts.join_next().await {
        match attempt? {
            Ok(reached) => return Ok(reached),
            Err(error) => last = error,
        }
    }
    Err(last)
}

trait FlattenWith<T> {
    fn flatten_with(self, address: &str) -> Result<T>;
}

impl<T> FlattenWith<T> for Result<Result<T>> {
    fn flatten_with(self, address: &str) -> Result<T> {
        self.and_then(|inner| inner).with_context(|| format!("cannot reach {address}"))
    }
}

/// Send one request that has one reply.
pub async fn ask<T: serde::de::DeserializeOwned>(link: &Link, request: &Request) -> Result<T> {
    let exchange = async {
        let mut stream = link.opener().open().await?;
        write_json(&mut stream, request).await?;
        read_reply(&mut stream).await
    };
    tokio::time::timeout(LINK_TIMEOUT, exchange).await.context("the device does not answer")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_is_kept_for_when_the_device_travels() {
        let list = |text: &str| text.split_whitespace().map(ToOwned::to_owned).collect::<Vec<_>>();
        assert_eq!(known_addresses(list("mini.local 10.0.0.7"), &list("100.64.0.9 10.0.0.7 10.0.0.3"), ""), list("mini.local 10.0.0.7 100.64.0.9 10.0.0.3"));
        assert_eq!(known_addresses(Vec::new(), &list("a b"), "a"), list("a b"));
        assert_eq!(known_addresses(list("1 2 3 4 5 6 7"), &list("8 9"), "2"), list("1 2 3 4 5 6 7 8"));
        assert_eq!(known_addresses(list("1 2 3 4 5 6 7 8 9"), &list("router"), "router"), list("1 2 3 4 5 6 7 router"));
        let leases = list("10.0.0.1:5 10.0.0.2:5 10.0.0.3:5 10.0.0.4:5 10.0.0.5:5 10.0.0.6:5 10.0.0.7:5 10.0.0.8:5");
        assert_eq!(known_addresses(leases.clone(), &list("nas:5"), &leases[7]), [&leases[..6], &leases[7..], &list("nas:5")].concat());
    }
}
