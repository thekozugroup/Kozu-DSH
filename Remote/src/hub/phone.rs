//! Lets phones use the DSH of this computer, over the tailnet only.
//!
//! A phone proves a key that was paired here. Its requests then go on to the
//! DSH Host, signed in as that phone. Which methods a phone may call is the
//! plugin's decision; from here it can reach nothing but DSH's API.

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use hyper::header::{CONNECTION, CONTENT_TYPE, COOKIE, HOST, HeaderName, HeaderValue, ORIGIN, UPGRADE};
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::config::{PAIRING_LIFETIME, now, shown_name};
use crate::hub::Hub;
use crate::identity::{Fingerprint, Identity};
use crate::machine;
use crate::paths::random_hex;
use crate::proto::{DEFAULT_PORT, Failure, PairingCode};
use crate::transport::{Acceptor, Door};
use crate::upstream::{AnyBody, full};

const PHONES_FILE: &str = "phones.json";
/// Next to the port of a device, which this computer may be, too.
const PORT: u16 = DEFAULT_PORT + 1;
/// How soon we notice that this computer joined or left the tailnet.
const LOOK: Duration = Duration::from_secs(5);
/// How long the port stays open after a phone was removed, for the phone to be told. A closed port would look like a sleeping Mac.
const FAREWELL: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 10 });
const PAIR_PATH: &str = "/pair";
const PAIR_LIMIT: usize = 4096;
/// Tells which devices there are and what is on them.
const STATE_PATH: &str = "/dsh-remote/state";
/// The plugin looks for this cookie, see phones.js.
const SIGN_IN: &str = "dsh-remote-phone";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    fingerprint: Fingerprint,
    name: String,
    paired_at: u64,
}

#[derive(Default, Deserialize, Serialize)]
struct Saved {
    port: Option<u16>,
    phones: Vec<Record>,
}

/// Where the DSH Host listens, and what tells it that a request is ours.
#[derive(Clone, Deserialize)]
pub struct Host {
    address: SocketAddr,
    secret: String,
}

struct Offer {
    secret: String,
    expires_at: u64,
}

#[derive(Default)]
struct Inside {
    saved: Saved,
    host: Option<Host>,
    offer: Option<Offer>,
    /// Open connections by the key they proved. Unpairing cancels them.
    links: HashMap<Fingerprint, (CancellationToken, usize)>,
    removed: Option<Instant>,
    /// Where phones reach us now.
    address: Option<SocketAddr>,
    problem: Option<String>,
}

pub struct Phones {
    acceptor: Acceptor,
    fingerprint: Fingerprint,
    inside: Mutex<Inside>,
    changed: Notify,
}

impl Phones {
    pub fn new(identity: &Identity, state: &crate::paths::StateDir) -> Result<Self> {
        let inside = Inside { saved: state.read_json(PHONES_FILE)?.unwrap_or_default(), ..Inside::default() };
        Ok(Self { acceptor: Acceptor::phones(identity)?, fingerprint: identity.fingerprint(), inside: Mutex::new(inside), changed: Notify::new() })
    }

    fn inside(&self) -> MutexGuard<'_, Inside> {
        self.inside.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The plugin says where DSH is.
    pub fn serve_from(&self, host: Host) -> Result<()> {
        if !host.address.ip().is_loopback() {
            bail!("DSH listens on {}; phones only use one that is private to this computer", host.address);
        }
        self.inside().host = Some(host);
        self.changed.notify_one();
        Ok(())
    }

    /// What the plugin shows.
    pub fn snapshot(&self) -> Value {
        let inside = self.inside();
        let phones: Vec<_> = inside
            .saved
            .phones
            .iter()
            .map(|phone| {
                json!({
                    "id": phone.fingerprint.id(), "name": phone.name, "pairedAt": phone.paired_at,
                    "online": inside.links.contains_key(&phone.fingerprint),
                })
            })
            .collect();
        json!({ "phones": phones, "problem": inside.problem })
    }

    /// Make the code that the next phone scans. It replaces an earlier one.
    pub async fn invite(&self) -> Result<Value> {
        let secret = random_hex(16)?;
        let expires_at = now() + PAIRING_LIFETIME.as_secs();
        self.inside().offer = Some(Offer { secret: secret.clone(), expires_at });
        self.changed.notify_one();
        // The port opens only now, if this is the first phone.
        for _ in 0..50 {
            if let Some(address) = self.inside().address {
                let code = PairingCode { addresses: vec![address.to_string()], fingerprint: self.fingerprint, secret };
                return Ok(json!({ "code": code.encode(PairingCode::PHONE)?, "expiresAt": expires_at }));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let problem = self.inside().problem.clone();
        // A newer code stays.
        self.inside().offer.take_if(|offer| offer.secret == secret);
        bail!(Failure::new("dshRemote/no-tailnet", problem.unwrap_or_else(|| "Tailscale is not connected on this Mac".into())))
    }

    /// The person closed the code.
    pub fn uninvite(&self) {
        self.inside().offer = None;
        self.changed.notify_one();
    }

    fn is_paired(&self, key: Fingerprint) -> bool {
        self.inside().saved.phones.iter().any(|phone| phone.fingerprint == key)
    }

    fn is_wanted(&self) -> bool {
        let mut inside = self.inside();
        if inside.offer.as_ref().is_some_and(|offer| offer.expires_at <= now()) {
            inside.offer = None;
        }
        inside.host.is_some() && (inside.offer.is_some() || !inside.saved.phones.is_empty() || inside.removed.is_some_and(|at| at.elapsed() < FAREWELL))
    }

    /// Spend the code. It works once.
    fn admit(&self, key: Fingerprint, secret: &str, name: &str) -> Result<()> {
        let mut inside = self.inside();
        let is_right = inside.offer.as_ref().is_some_and(|offer| offer.expires_at > now() && bool::from(secret.as_bytes().ct_eq(offer.secret.as_bytes())));
        if !is_right {
            bail!(Failure::new("dshRemote/pairing-refused", "This code is not valid any more. Make a new one on your Mac"));
        }
        inside.offer = None;
        inside.saved.phones.retain(|phone| phone.fingerprint != key);
        inside.saved.phones.push(Record { fingerprint: key, name: shown_name(name), paired_at: now() });
        Ok(())
    }

    /// Remember a connection for as long as the result lives.
    fn enter(self: &Arc<Self>, hub: &Arc<Hub>, key: Fingerprint) -> (CancellationToken, Arc<Visit>) {
        let stop = {
            let mut inside = self.inside();
            let link = inside.links.entry(key).or_default();
            link.1 += 1;
            link.0.clone()
        };
        (stop, Arc::new(Visit { hub: hub.clone(), key }))
    }
}

/// One open connection of a phone.
struct Visit {
    hub: Arc<Hub>,
    key: Fingerprint,
}

impl Drop for Visit {
    fn drop(&mut self) {
        let mut inside = self.hub.phones.inside();
        let Some(link) = inside.links.get_mut(&self.key) else { return };
        link.1 -= 1;
        if link.1 == 0 {
            inside.links.remove(&self.key);
            drop(inside);
            let hub = self.hub.clone();
            tokio::spawn(async move { hub.report_phones().await });
        }
    }
}

impl Hub {
    pub async fn report_phones(&self) {
        let mut message = self.phones.snapshot();
        message["event"] = "phones".into();
        if let Err(error) = self.output.control(&message).await {
            tracing::error!(error = format!("{error:#}"), "cannot describe the phones");
        }
    }

    async fn save_phones(&self) -> Result<()> {
        let _one = self.saving.lock().await;
        let saved = serde_json::to_value(&self.phones.inside().saved)?;
        self.state.write_json(PHONES_FILE, &saved).inspect_err(|error| tracing::error!(error = format!("{error:#}"), "cannot save the list of phones"))
    }

    /// Unpair a phone and close what it has open.
    pub async fn forget_phone(&self, id: &str) -> Result<Value> {
        {
            let mut inside = self.phones.inside();
            let Some(place) = inside.saved.phones.iter().position(|phone| phone.fingerprint.id() == id) else {
                bail!(Failure::new("dshRemote/unknown-device", "This phone is not paired"));
            };
            let phone = inside.saved.phones.remove(place);
            inside.removed = Some(Instant::now());
            // A new token: the phone may be paired again while the old connections still end.
            if let Some((stop, _)) = inside.links.get_mut(&phone.fingerprint) {
                std::mem::take(stop).cancel();
            }
        }
        self.phones.changed.notify_one();
        let saved = self.save_phones().await;
        self.report_phones().await;
        saved.context("The phone is locked out now, but this could not be saved. It can connect again after DSH restarts")?;
        Ok(Value::Null)
    }

    /// Listen on the tailnet while there is a phone to listen for. Never returns.
    pub async fn receive_phones(self: Arc<Self>) {
        let phones = self.phones.clone();
        let door = Door::new(64, 32);
        loop {
            let address = if phones.is_wanted() { machine::tailnet() } else { None };
            let Some(listener) = self.listen_for_phones(address).await else {
                tokio::select! {
                    () = phones.changed.notified() => {}
                    () = tokio::time::sleep(LOOK) => {}
                }
                continue;
            };
            loop {
                tokio::select! {
                    arrival = listener.accept() => {
                        let Ok((socket, peer)) = arrival else {
                            tokio::time::sleep(Duration::from_millis(200)).await;
                            continue;
                        };
                        let Some(place) = door.enter(peer.ip()) else { continue };
                        let hub = self.clone();
                        tokio::spawn(async move {
                            if let Err(error) = hub.serve_phone(socket).await {
                                tracing::info!(error = format!("{error:#}"), "a phone's connection failed");
                            }
                            drop(place);
                        });
                    }
                    () = phones.changed.notified() => {}
                    () = tokio::time::sleep(LOOK) => {}
                }
                if !phones.is_wanted() || machine::tailnet() != address {
                    break;
                }
            }
            drop(listener);
            phones.inside().address = None;
        }
    }

    async fn listen_for_phones(&self, address: Option<Ipv4Addr>) -> Option<TcpListener> {
        let (port, is_new) = {
            let saved = &self.phones.inside().saved;
            (saved.port.unwrap_or(PORT), saved.phones.is_empty())
        };
        let (listener, problem) = match address {
            None => (None, None),
            Some(address) => match TcpListener::bind((address, port)).await {
                Ok(listener) => (Some(listener), None),
                // Phones that know the port would not find us at another one.
                Err(_) if is_new => (TcpListener::bind((address, 0)).await.ok(), None),
                Err(error) => (None, Some(format!("Phones cannot connect: port {port} is not free ({error})"))),
            },
        };
        let found = listener.as_ref().and_then(|listener| listener.local_addr().ok());
        let (is_news, is_moved) = {
            let mut inside = self.phones.inside();
            let is_moved = found.is_some_and(|found| inside.saved.port != Some(found.port()));
            if let Some(found) = found {
                inside.saved.port = Some(found.port());
            }
            inside.address = found;
            (std::mem::replace(&mut inside.problem, problem.clone()) != problem, is_moved)
        };
        if is_moved {
            // Logged there. The port is saved again with the next phone.
            let _ = self.save_phones().await;
        }
        if is_news {
            self.report_phones().await;
        }
        listener
    }

    async fn serve_phone(self: &Arc<Self>, socket: TcpStream) -> Result<()> {
        let (key, tls) = self.phones.acceptor.greet(socket).await?;
        let (stop, visit) = self.phones.enter(self, key);
        if self.phones.is_paired(key) {
            self.report_phones().await;
        }
        let service = service_fn(|request| {
            let (hub, stop, visit) = (self.clone(), stop.clone(), visit.clone());
            async move {
                let answer = match hub.answer_phone(key, request, stop, visit).await {
                    Ok(answer) => answer,
                    Err(error) => {
                        let failure = Failure::from_error(&error);
                        let status = match failure.code.as_str() {
                            "dshRemote/unpaired" => StatusCode::UNAUTHORIZED,
                            "dshRemote/pairing-refused" => StatusCode::FORBIDDEN,
                            _ => StatusCode::BAD_GATEWAY,
                        };
                        said(status, &json!({ "code": failure.code, "message": failure.message }))
                    }
                };
                std::io::Result::Ok(answer)
            }
        });
        // With a timer, hyper ends connections that are idle for 30 seconds. A phone that lost its network cannot say goodbye.
        let connection = hyper::server::conn::http1::Builder::new().timer(TokioTimer::new()).serve_connection(TokioIo::new(tls), service).with_upgrades();
        tokio::select! {
            ended = connection => ended?,
            () = stop.cancelled() => {}
        }
        Ok(())
    }

    async fn answer_phone(
        self: &Arc<Self>,
        key: Fingerprint,
        mut request: Request<Incoming>,
        stop: CancellationToken,
        visit: Arc<Visit>,
    ) -> Result<Response<AnyBody>> {
        if request.method() == Method::POST && request.uri().path() == PAIR_PATH {
            #[derive(Deserialize)]
            struct Pair {
                secret: String,
                name: String,
            }
            let body = Limited::new(request.into_body(), PAIR_LIMIT).collect().await.map_err(|_| anyhow::anyhow!("the phone's request is not valid"))?;
            let pair: Pair = serde_json::from_slice(&body.to_bytes()).context("the phone's request is not valid")?;
            self.phones.admit(key, &pair.secret, &pair.name)?;
            if let Err(error) = self.save_phones().await {
                self.phones.inside().saved.phones.retain(|phone| phone.fingerprint != key);
                return Err(error);
            }
            self.report_phones().await;
            return Ok(said(StatusCode::OK, &json!({ "name": self.name })));
        }
        if !self.phones.is_paired(key) {
            bail!(Failure::new("dshRemote/unpaired", "This phone is not paired with this Mac any more"));
        }
        if request.method() == Method::DELETE && request.uri().path() == PAIR_PATH {
            // A task of its own: forgetting the phone ends this connection, and what is still to be saved with it.
            let hub = self.clone();
            tokio::spawn(async move { hub.forget_phone(&key.id()).await });
            return Ok(said(StatusCode::OK, &Value::Null));
        }
        // The plugin's other actions pair and remove devices. They are for the window on this computer.
        if !is_api(request.uri().path()) && request.uri().path() != STATE_PATH {
            return Ok(said(StatusCode::NOT_FOUND, &Value::Null));
        }
        let host = self.phones.inside().host.clone().context("DSH is not ready yet")?;
        let from_phone = request.headers().contains_key(UPGRADE).then(|| hyper::upgrade::on(&mut request));
        let mut response = forward(&host, key, request).await?;
        if response.status() == StatusCode::SWITCHING_PROTOCOLS
            && let Some(from_phone) = from_phone
        {
            let from_dsh = hyper::upgrade::on(&mut response);
            tokio::spawn(async move {
                let _visit = visit;
                let joined = async {
                    let (phone, dsh) = tokio::try_join!(from_phone, from_dsh)?;
                    tokio::io::copy_bidirectional(&mut TokioIo::new(phone), &mut TokioIo::new(dsh)).await?;
                    anyhow::Ok(())
                };
                tokio::select! {
                    ended = joined => if let Err(error) = ended {
                        tracing::debug!(error = format!("{error:#}"), "a phone's stream broke off");
                    },
                    () = stop.cancelled() => {}
                }
            });
        }
        Ok(response.map(|body| BodyExt::boxed_unsync(body.map_err(std::io::Error::other))))
    }
}

/// Send a request on to DSH as if a window on this computer had made it.
async fn forward(host: &Host, key: Fingerprint, request: Request<Incoming>) -> Result<Response<Incoming>> {
    let (head, body) = request.into_parts();
    let target = head.uri.path_and_query().context("the phone's request has no path")?.as_str();
    let mut onward = Request::builder().method(head.method).uri(target);
    let headers = onward.headers_mut().context("the phone's request is not valid")?;
    for (name, value) in &head.headers {
        if is_kept(name) {
            headers.append(name, value.clone());
        }
    }
    headers.insert(HOST, HeaderValue::from_str(&host.address.to_string())?);
    headers.insert(ORIGIN, HeaderValue::from_str(&format!("http://{}", host.address))?);
    let mut sign_in = HeaderValue::from_str(&format!("{SIGN_IN}={}.{}", host.secret, key.id()))?;
    sign_in.set_sensitive(true);
    headers.insert(COOKIE, sign_in);
    let socket = TcpStream::connect(host.address).await.context("DSH does not answer")?;
    socket.set_nodelay(true)?;
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(socket)).await?;
    tokio::spawn(connection.with_upgrades());
    sender.send_request(onward.body(body)?).await.context("DSH does not answer")
}

/// Only paths that mean the same to DSH as they do here.
fn is_api(path: &str) -> bool {
    let is_plain =
        |segment: &str| !segment.is_empty() && !segment.starts_with('.') && segment.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"$_-.".contains(&byte));
    path.strip_prefix("/api/").is_some_and(|rest| rest.split('/').all(is_plain))
}

/// Everything else, a cookie above all, is ours to say.
fn is_kept(name: &HeaderName) -> bool {
    [CONNECTION, UPGRADE, CONTENT_TYPE].contains(name)
        || matches!(name.as_str(), "accept" | "content-length" | "transfer-encoding" | "range" | "if-range" | "if-none-match" | "if-modified-since")
        || name.as_str().starts_with("sec-websocket-")
}

fn said(status: StatusCode, value: &Value) -> Response<AnyBody> {
    let mut response = Response::new(full(value.to_string()));
    *response.status_mut() = status;
    response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_phone_reaches_only_the_api() {
        for path in ["/api/session/list", "/api/remote.mux", "/api/$events/result"] {
            assert!(is_api(path), "{path}");
        }
        for path in ["/", "/api", "/api/", "/apis/x", "/api/../plugins/x", "/api/a/../b", "/api/%2e%2e/x", "/api//x", "/open-in-app/open"] {
            assert!(!is_api(path), "{path}");
        }
    }

    #[test]
    fn a_phone_cannot_say_who_it_is() {
        for name in ["cookie", "host", "origin", "authorization", "sec-fetch-site", "x-forwarded-for"] {
            assert!(!is_kept(&name.parse().unwrap()), "{name}");
        }
    }
}
