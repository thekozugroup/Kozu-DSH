//! The one provider address the DSH host on this device knows.
//!
//! DSH here is configured with loopback addresses only. For each request this
//! decides whether it goes through a Parent, which keeps the credentials, or
//! straight to the provider. While no Parent is there, DSH here may get what
//! one of them lent for the provider, and calls it itself. If only a Parent can
//! help and all are away, a request waits a while and then fails in a way DSH
//! retries, so a thread pauses instead of ending. It ends when nobody offers
//! the provider any more.

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use hyper::body::Incoming;
use hyper::header::{CONTENT_TYPE, HeaderMap};
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::child::supplies::Offer;
use crate::identity::Fingerprint;
use crate::paths::random_hex;
use crate::proto::{Failure, HttpHead, KeyPlace, Loan, Provider, Request as LinkRequest, Upstream, read_reply, write_json};
use crate::transport::Opener;
use crate::upstream::{AnyBody, ProviderRequest, Providers, UNREACHED, full, headers_of, receive_body, response_from, send_body};

/// The variable DSH reads its key for this relay from. DSH removes every
/// variable with KEY in its name before it runs a command for a thread.
pub const KEY_VARIABLE: &str = "DSH_REMOTE_RELAY_KEY";

/// How long a request waits for a Parent before DSH is told to try again. DSH
/// itself gives an answer that stays silent up after five minutes.
const PATIENCE: Duration = Duration::from_secs(240);
/// How long a provider may be missing before a thread ends over it. A main
/// computer that has only just started may not know all of its own yet.
const DOUBT: Duration = if cfg!(test) { Duration::from_millis(400) } else { Duration::from_secs(20) };
/// How long it counts whether a program like a Parent's answered here.
const LOOK_AGAIN: Duration = if cfg!(test) { Duration::from_millis(200) } else { Duration::from_secs(15) };
/// How long a way on which a provider could not be reached is avoided. Finding
/// out again may cost a request many seconds.
const DETOUR: Duration = Duration::from_secs(300);
/// With this header, a request names a loan that did not work for it, by its `until`.
const REFUSED_LOAN: &str = "x-dsh-remote-refused-loan";
/// The code of a request that will never succeed.
const GONE: &str = "dshRemote/provider";

/// The live links of each Parent, newest last. A Parent that lost its network
/// may come back before its old link is noticed to be dead.
pub type Links = watch::Sender<HashMap<Fingerprint, Vec<Opener>>>;

/// The best live link to one Parent.
fn live(links: &HashMap<Fingerprint, Vec<Opener>>, parent: Fingerprint) -> Option<&Opener> {
    links.get(&parent)?.iter().rev().find(|opener| !opener.is_closed())
}

/// The running relay.
pub struct Relay {
    address: SocketAddr,
    shared: Arc<Shared>,
}

struct Shared {
    key: String,
    offers: watch::Sender<Vec<Offer>>,
    links: Links,
    providers: Providers,
    /// Whether a provider could be reached when that was last tried.
    tried: Mutex<HashMap<Tried, (Instant, bool)>>,
}

/// How one request leaves this device.
enum Way {
    /// Straight to the provider, or to the same program on this device.
    Own(Upstream),
    /// Through a Parent.
    Through(Fingerprint, Opener),
    /// Not at all: DSH here calls the provider itself, with this.
    Lent(Loan),
}

/// A way to a provider that may be open or shut.
#[derive(Eq, Hash, PartialEq)]
enum Tried {
    /// To this address, from here.
    Own(String),
    /// To this provider, through a Parent.
    Through(Fingerprint, String),
    /// To this provider, with the loan of this `until`.
    Lent(String, u64),
}

impl Way {
    fn tried(&self, provider: &str) -> Tried {
        match self {
            Self::Own(upstream) => Tried::Own(upstream.base_url.clone()),
            Self::Through(parent, _) => Tried::Through(*parent, provider.to_owned()),
            Self::Lent(loan) => Tried::Lent(provider.to_owned(), loan.until),
        }
    }
}

impl Relay {
    pub async fn start(links: Links, offers: Vec<Offer>, stop: CancellationToken) -> Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.context("cannot listen on this machine")?;
        let address = listener.local_addr()?;
        let shared = Arc::new(Shared {
            // Other programs on this machine must not spend the provider's quota.
            key: random_hex(24)?,
            offers: watch::Sender::new(offers),
            links,
            providers: Providers::new()?,
            tried: Mutex::default(),
        });
        tokio::spawn(listen(listener, shared.clone(), stop));
        Ok(Self { address, shared })
    }

    /// Use these from now on, also for requests that wait.
    pub fn replace(&self, offers: Vec<Offer>) {
        self.shared.offers.send_if_modified(|current| {
            let changed = *current != offers;
            *current = offers;
            changed
        });
    }

    /// The providers that only a Parent reaches which is away now.
    pub async fn paused(&self) -> Vec<String> {
        let offers = self.shared.offers.borrow().clone();
        let mut paused = Vec::new();
        for offer in offers {
            if self.shared.way_now(&offer, false).await.is_none() {
                paused.push(offer.provider.id);
            }
        }
        paused
    }

    /// Where DSH finds one provider. The provider's own host name is part of
    /// it: DSH looks for well-known ones in there to shape its requests.
    pub fn base_url(&self, provider: &Provider) -> String {
        let id = data_encoding::HEXLOWER.encode(provider.id.as_bytes());
        let is_plain = |host: &&String| !host.is_empty() && host.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b':'));
        let host = provider.host.as_ref().filter(is_plain).map_or("provider", String::as_str);
        format!("http://{}/{id}/{host}", self.address)
    }

    /// What DSH has to say to be let in.
    pub fn key(&self) -> &str {
        &self.shared.key
    }
}

async fn listen(listener: TcpListener, shared: Arc<Shared>, stop: CancellationToken) {
    loop {
        let socket = tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((socket, _)) => socket,
                Err(error) => {
                    tracing::warn!(%error, "cannot accept a provider request");
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                }
            },
            () = stop.cancelled() => return,
        };
        let _ = socket.set_nodelay(true);
        let shared = shared.clone();
        let stop = stop.clone();
        tokio::spawn(async move {
            let service = service_fn(move |request| {
                let shared = shared.clone();
                async move { Ok::<_, Infallible>(shared.answer(request).await) }
            });
            let connection = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(socket), service);
            tokio::select! {
                ended = connection => if let Err(error) = ended { tracing::debug!(%error, "a provider connection ended") },
                () = stop.cancelled() => {}
            }
        });
    }
}

impl Shared {
    async fn answer(&self, request: Request<Incoming>) -> Response<AnyBody> {
        let Some(key_place) = self.key_place(request.headers()) else {
            return refusal(StatusCode::UNAUTHORIZED, "authentication_error", "this address belongs to dsh-remote");
        };
        match self.pass(request, key_place).await {
            Ok(response) => response,
            Err(error) => {
                let failure = Failure::from_error(&error);
                tracing::warn!(reason = failure.message, "a provider request failed");
                if failure.code == GONE {
                    // Final for DSH, so the turn ends and says why.
                    return refusal(StatusCode::NOT_FOUND, "not_found_error", &failure.message);
                }
                // 503 is a failure DSH retries by itself.
                refusal(StatusCode::SERVICE_UNAVAILABLE, "server_error", &failure.message)
            }
        }
    }

    /// Where the request carries our key, if it does.
    fn key_place(&self, headers: &HeaderMap) -> Option<KeyPlace> {
        KeyPlace::ALL
            .into_iter()
            .find(|place| headers.get(place.header()).is_some_and(|given| given.as_bytes().ct_eq(place.value(&self.key).as_bytes()).into()))
    }

    async fn pass(&self, request: Request<Incoming>, key_place: KeyPlace) -> Result<Response<AnyBody>> {
        let target = request.uri().path_and_query().map(ToString::to_string).unwrap_or_default();
        let (id, target) = split(&target).ok_or_else(|| Failure::new(GONE, "No provider is named in this address"))?;
        let refused = request.headers().get(REFUSED_LOAN).and_then(|value| value.to_str().ok()?.parse().ok());
        if let Some(until) = refused {
            self.tried().insert(Tried::Lent(id.clone(), until), (Instant::now(), false));
        }
        let way = self.way(&id, refused.is_some()).await?;
        let tried = way.tried(&id);
        self.take(way, id, target, request, key_place).await.inspect_err(|error| {
            if Failure::from_error(error).code == UNREACHED {
                self.tried().insert(tried, (Instant::now(), false));
            }
        })
    }

    async fn take(&self, way: Way, id: String, target: &str, request: Request<Incoming>, key_place: KeyPlace) -> Result<Response<AnyBody>> {
        let method = request.method().as_str().to_owned();
        let headers = headers_of(request.headers());
        match way {
            Way::Own(upstream) => {
                let body = http_body_util::BodyExt::boxed_unsync(http_body_util::BodyExt::map_err(request.into_body(), std::io::Error::other));
                let asked = ProviderRequest { method: &method, target, headers: &headers, key_place };
                let response = self.providers.send(&upstream, asked, body).await?;
                Ok(response.map(|body| http_body_util::BodyExt::boxed_unsync(http_body_util::BodyExt::map_err(body, std::io::Error::other))))
            }
            Way::Through(_, opener) => {
                let (read, mut write) = tokio::io::split(opener.open().await?);
                write_json(&mut write, &LinkRequest::Upstream { provider: id, method, target: target.to_owned(), headers, key_place }).await?;
                // The provider may answer before it has read everything.
                let sending = tokio::spawn(async move {
                    let sent = send_body(&mut write, request.into_body()).await;
                    (sent, write)
                });
                let mut answer = Joined { read, sending };
                let head: HttpHead = read_reply(&mut answer.read).await?;
                response_from(&head, receive_body(answer))
            }
            Way::Lent(loan) => {
                // DSH reads no answer before it has sent the whole conversation.
                let mut body = request.into_body();
                while let Some(part) = http_body_util::BodyExt::frame(&mut body).await {
                    part?;
                }
                Ok(json_response(StatusCode::CONFLICT, serde_json::to_string(&loan)?))
            }
        }
    }

    /// The best way to a provider that is open now. A loan may work for one
    /// thread and not for another, so only who was refused goes without.
    async fn way_now(&self, offer: &Offer, was_refused: bool) -> Option<Way> {
        let parents: Vec<Way> = {
            let links = self.links.borrow();
            offer.sources.iter().filter_map(|source| Some(Way::Through(source.parent, live(&links, source.parent)?.clone()))).collect()
        };
        let shut_since = |way: &Way| self.known(&way.tried(&offer.provider.id), DETOUR).filter(|(_, is_open)| !is_open).map(|(since, _)| since);
        // The first that is not shut, or the one that was shut first.
        let own = offer.direct().map(|upstream| Way::Own(upstream.clone()));
        let is_direct = own.is_some();
        let best = own.into_iter().chain(parents).min_by_key(shut_since);
        if is_direct || best.as_ref().is_some_and(|way| shut_since(way).is_none()) {
            return best;
        }
        // It runs on a Parent's own machine, or near it. The same may be here.
        for upstream in offer.sources.iter().filter_map(|source| source.upstream.as_ref()) {
            if self.is_here(upstream).await {
                return Some(Way::Own(upstream.clone()));
            }
        }
        let is_open = |loan: &&Loan| !was_refused || self.known(&Tried::Lent(offer.provider.id.clone(), loan.until), DETOUR).is_none();
        offer.sources.iter().filter_map(|source| source.loan.as_ref()).find(is_open).map(|loan| Way::Lent(loan.clone())).or(best)
    }

    async fn is_here(&self, upstream: &Upstream) -> bool {
        let here = Tried::Own(upstream.base_url.clone());
        if let Some((_, answer)) = self.known(&here, LOOK_AGAIN) {
            return answer;
        }
        let answer = self.providers.is_there(upstream).await;
        self.tried().insert(here, (Instant::now(), answer));
        answer
    }

    /// Whether a way was open, and when that was tried, if it was lately.
    fn known(&self, way: &Tried, lately: Duration) -> Option<(Instant, bool)> {
        self.tried().get(way).filter(|(when, _)| when.elapsed() < lately).copied()
    }

    fn tried(&self) -> MutexGuard<'_, HashMap<Tried, (Instant, bool)>> {
        self.tried.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The best way to a provider, waiting while there is none.
    async fn way(&self, id: &str, was_refused: bool) -> Result<Way> {
        let deadline = Instant::now() + PATIENCE;
        let mut missing_since = None;
        let (mut offers, mut links) = (self.offers.subscribe(), self.links.subscribe());
        loop {
            // Marked as seen before they are read, so no change falls in between.
            let offer = offers.borrow_and_update().iter().find(|offer| offer.provider.id == id).cloned();
            links.borrow_and_update();
            let (until, failure) = match offer {
                Some(offer) => {
                    if let Some(way) = self.way_now(&offer, was_refused).await {
                        return Ok(way);
                    }
                    missing_since = None;
                    (
                        deadline,
                        Failure::new(
                            "dshRemote/parent-offline",
                            "Waiting for the main computer, which provides this model. The thread continues when it is back",
                        ),
                    )
                }
                None => {
                    let until = *missing_since.get_or_insert_with(Instant::now) + DOUBT;
                    (until, Failure::new(GONE, format!("No main computer offers the AI provider {id} to this device any more. Choose another model")))
                }
            };
            tokio::select! {
                changed = offers.changed() => changed?,
                changed = links.changed() => changed?,
                // Nothing tells when a program like the Parent's starts here.
                () = tokio::time::sleep_until(until.min(Instant::now() + LOOK_AGAIN / 5)) => {
                    if Instant::now() >= until {
                        bail!(failure);
                    }
                }
            }
        }
    }
}

/// Split `/<hex provider id>/<host>/rest` into the id and `/rest`. The host is
/// only there for DSH; where a request goes is decided by the id alone.
fn split(target: &str) -> Option<(String, &str)> {
    let rest = target.strip_prefix('/')?;
    let (id, rest) = rest.split_once('/')?;
    let id = data_encoding::HEXLOWER.decode(id.as_bytes()).ok()?;
    Some((String::from_utf8(id).ok()?, &rest[rest.find('/')?..]))
}

/// The reading half of a stream, which also keeps the sending half alive: DSH
/// giving up on the answer drops both, and the Parent then stops the provider.
struct Joined<R, T> {
    read: R,
    sending: tokio::task::JoinHandle<T>,
}

impl<R, T> Drop for Joined<R, T> {
    fn drop(&mut self) {
        self.sending.abort();
    }
}

impl<R: tokio::io::AsyncRead + Unpin, T> tokio::io::AsyncRead for Joined<R, T> {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
        buffer: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.read).poll_read(context, buffer)
    }
}

/// An error in the shape OpenAI- and Anthropic-style clients both read.
fn refusal(status: StatusCode, kind: &str, message: &str) -> Response<AnyBody> {
    json_response(status, serde_json::json!({ "type": "error", "error": { "type": kind, "code": kind, "message": message } }).to_string())
}

fn json_response(status: StatusCode, body: String) -> Response<AnyBody> {
    let mut response = Response::new(full(body));
    *response.status_mut() = status;
    response.headers_mut().insert(CONTENT_TYPE, hyper::header::HeaderValue::from_static("application/json"));
    response
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::child::supplies::Supplies;
    use crate::identity::Identity;
    use crate::proto::{read_json, refuse, reply};
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// What a program says at the address of a list of models: status, kind and body.
    type Said = (&'static str, &'static str, &'static str);
    const MODELS: Said = ("200 OK", "application/json; charset=utf-8", r#"{"object":"list","data":[]}"#);

    /// A program on this machine that says something at one path, knows no other
    /// list, and answers "hi" to anything else. And what it heard besides the
    /// questions for lists.
    async fn program(list: &'static str, said: Said) -> (SocketAddr, tokio::task::JoinHandle<String>) {
        program_at((Ipv4Addr::LOCALHOST, 0).into(), list, said).await
    }

    async fn program_at(address: SocketAddr, list: &'static str, (status, kind, body): Said) -> (SocketAddr, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind(address).await.unwrap();
        let address = listener.local_addr().unwrap();
        let asked = tokio::spawn(async move {
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut heard = vec![0; 4096];
                let length = socket.read(&mut heard).await.unwrap();
                let heard = String::from_utf8_lossy(&heard[..length]).to_lowercase();
                let path = heard.split(' ').nth(1).unwrap();
                if path.ends_with("/models") {
                    assert!(!heard.contains("authorization"), "{heard}");
                    let (status, body) = if path == list { (status, body) } else { ("404 Not Found", "{}") };
                    let answer = format!("HTTP/1.1 {status}\r\ncontent-type: {kind}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
                    socket.write_all(answer.as_bytes()).await.unwrap();
                    continue;
                }
                socket.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nhi").await.unwrap();
                return heard;
            }
        });
        (address, asked)
    }

    fn offered(provider: &serde_json::Value) -> Vec<Offer> {
        let mut supplies = Supplies::default();
        let parent = Identity::ephemeral().unwrap().fingerprint();
        supplies.set_models(parent, serde_json::from_value(json!({ "providers": [provider] })).unwrap());
        supplies.offers()
    }

    async fn relay_for(offers: Vec<Offer>) -> Relay {
        Relay::start(watch::Sender::default(), offers, CancellationToken::new()).await.unwrap()
    }

    async fn ask(relay: &Relay, provider: &Provider) -> String {
        ask_with(relay, provider, "", "").await
    }

    async fn ask_with(relay: &Relay, provider: &Provider, headers: &str, body: &str) -> String {
        let mut socket = tokio::net::TcpStream::connect(relay.address).await.unwrap();
        let path = relay.base_url(provider).split_once(&relay.address.to_string()).unwrap().1.to_owned();
        let headers = format!("{headers}authorization: Bearer {}\r\ncontent-length: {}\r\nconnection: close\r\n", relay.key(), body.len());
        socket.write_all(format!("GET {path}/answers HTTP/1.1\r\nhost: x\r\n{headers}\r\n{body}").as_bytes()).await.unwrap();
        let mut answer = String::new();
        tokio::time::timeout(Duration::from_secs(5), socket.read_to_string(&mut answer)).await.unwrap().unwrap();
        answer
    }

    #[tokio::test]
    async fn while_the_parent_is_away_its_program_is_looked_for_here() {
        // With and without the version in the address of the provider.
        let no_key = ("401 Unauthorized", "application/json", r#"{"error":"no key"}"#);
        let lists = [r#"{"models":[]}"#, r#"{"models":{}}"#, "[]"].map(|list| ("/v1", ("200 OK", "application/json", list)));
        for (base, said) in [("/v1", MODELS), ("", MODELS), ("/v1", no_key)].into_iter().chain(lists) {
            let (address, asked) = program("/v1/models", said).await;
            let upstream = json!({ "baseUrl": format!("http://{address}{base}"), "headers": [["Authorization", "Bearer real"]] });
            let offers = offered(&json!({ "id": "gateway", "route": "parent", "upstream": upstream, "host": address.to_string(), "profile": {} }));
            let relay = relay_for(offers.clone()).await;
            assert!(ask(&relay, &offers[0].provider).await.starts_with("HTTP/1.1 200"));
            let asked = asked.await.unwrap();
            assert!(asked.starts_with(&format!("get {base}/answers ")), "{asked}");
            assert!(asked.contains("authorization: bearer real") && !asked.contains(relay.key()), "{asked}");
        }
    }

    #[tokio::test]
    async fn another_program_at_the_same_address_is_told_nothing() {
        for (list, said) in [
            ("", MODELS),
            // Some say the same to every question.
            ("/v1/models", ("200 OK", "text/html", "<p>Hi")),
            ("/v1/models", ("200 OK", "application/json", r#"{"ok":true,"data":{}}"#)),
            ("/v1/models", ("200 OK", "application/json", "")),
            ("/v1/models", ("400 Bad Request", "application/json", r#"{"data":[]}"#)),
            ("/v1/models", ("401 Unauthorized", "text/html", "<p>Sign in")),
        ] {
            let (address, asked) = program(list, said).await;
            let upstream = json!({ "baseUrl": format!("http://{address}/v1"), "headers": [["Authorization", "Bearer real"]] });
            let offers = offered(&json!({ "id": "gateway", "route": "parent", "upstream": upstream, "profile": {} }));
            let relay = relay_for(offers.clone()).await;
            assert_eq!(relay.paused().await, ["gateway"]);
            assert!(tokio::time::timeout(LOOK_AGAIN * 2, ask(&relay, &offers[0].provider)).await.is_err(), "the request waits");
            assert!(!asked.is_finished());
        }
    }

    #[tokio::test]
    async fn a_waiting_request_finds_a_program_that_starts_late() {
        let free = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap().local_addr().unwrap();
        let offers = offered(&json!({ "id": "gateway", "route": "parent", "upstream": { "baseUrl": format!("http://{free}/v1") }, "profile": {} }));
        let relay = relay_for(offers.clone()).await;
        assert_eq!(relay.paused().await, ["gateway"]);
        let started = async {
            tokio::time::sleep(LOOK_AGAIN / 2).await;
            program_at(free, "/v1/models", MODELS).await
        };
        let (answer, (_, asked)) = tokio::join!(ask(&relay, &offers[0].provider), started);
        assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
        assert!(asked.await.unwrap().starts_with("get /v1/answers "));
    }

    /// A relay whose Parent is connected and offers one provider. The Parent
    /// answers one request after the other: it reaches the provider, or not.
    async fn relay_with_parent(provider: &serde_json::Value, reaches: &'static [bool]) -> (Relay, Provider) {
        let (device, parent) = (Identity::ephemeral().unwrap(), Identity::ephemeral().unwrap());
        let (theirs, ours) = crate::transport::tests::pair(&parent, &device, device.fingerprint()).await;
        let (mut theirs, (_, ours)) = (theirs.unwrap(), ours.unwrap());
        let mut supplies = Supplies::default();
        supplies.set_models(parent.fingerprint(), serde_json::from_value(json!({ "providers": [provider] })).unwrap());
        let links = watch::Sender::new(HashMap::from([(parent.fingerprint(), vec![ours.opener()])]));
        let relay = Relay::start(links, supplies.offers(), CancellationToken::new()).await.unwrap();
        tokio::spawn(async move {
            // The link lives as long as this.
            let _ours = ours;
            for reaches in reaches {
                let mut stream = theirs.accept().await.unwrap();
                assert!(matches!(read_json(&mut stream).await.unwrap(), LinkRequest::Upstream { provider, .. } if provider == "gateway"));
                if *reaches {
                    reply(&mut stream, &HttpHead { status: 200, headers: Vec::new() }).await.unwrap();
                    send_body(&mut stream, full("through the parent")).await.unwrap();
                } else {
                    refuse(&mut stream, &Failure::new(UNREACHED, "nobody there").into()).await.unwrap();
                }
            }
            std::future::pending::<()>().await;
        });
        (relay, supplies.offers().remove(0).provider)
    }

    #[tokio::test]
    async fn a_provider_out_of_reach_is_asked_through_the_parent_and_the_other_way_round() {
        // Nothing listens on this port any more.
        let closed = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap().local_addr().unwrap();
        let provider = json!({ "id": "gateway", "route": "direct", "upstream": { "baseUrl": format!("http://{closed}/v1") }, "profile": {} });
        let (relay, provider) = relay_with_parent(&provider, &[true, false]).await;
        // DSH repeats what gets a 503 by itself.
        assert!(ask(&relay, &provider).await.starts_with("HTTP/1.1 503"));
        assert!(ask(&relay, &provider).await.contains("through the parent"));
        // Once the Parent cannot reach it either, the way from here gets another try.
        let (_, asked) = program_at(closed, "", MODELS).await;
        assert!(ask(&relay, &provider).await.starts_with("HTTP/1.1 503"));
        assert!(!asked.is_finished());
        assert!(ask(&relay, &provider).await.ends_with("\r\n\r\nhi"));
    }

    #[tokio::test]
    async fn a_provider_near_this_device_is_asked_from_here_if_the_parent_is_elsewhere() {
        let (address, asked) = program("/v1/models", MODELS).await;
        let upstream = json!({ "baseUrl": format!("http://{address}/v1"), "headers": [["Authorization", "Bearer real"]] });
        let (relay, provider) = relay_with_parent(&json!({ "id": "gateway", "route": "parent", "upstream": upstream, "profile": {} }), &[true, false]).await;
        assert!(ask(&relay, &provider).await.contains("through the parent"));
        assert!(ask(&relay, &provider).await.starts_with("HTTP/1.1 503"));
        assert!(ask(&relay, &provider).await.ends_with("\r\n\r\nhi"));
        assert!(asked.await.unwrap().contains("authorization: bearer real"));
    }

    #[tokio::test]
    async fn a_device_without_the_address_goes_on_asking_the_parent() {
        let (relay, provider) = relay_with_parent(&json!({ "id": "gateway", "route": "parent", "profile": {} }), &[false, true]).await;
        assert!(ask(&relay, &provider).await.starts_with("HTTP/1.1 503"));
        assert!(ask(&relay, &provider).await.contains("through the parent"));
        assert!(relay.paused().await.is_empty());
    }

    /// A provider that only DSH on the Parent can call, and what that lent.
    fn lent(until: u64) -> serde_json::Value {
        json!({ "id": "gateway", "adapter": "hosted", "profile": {}, "loan": { "until": until, "data": "borrowed" } })
    }

    #[tokio::test]
    async fn without_a_parent_dsh_here_gets_the_loan_unless_it_was_refused() {
        let offers = offered(&lent(1));
        let relay = relay_for(offers.clone()).await;
        let provider = &offers[0].provider;
        assert!(relay.paused().await.is_empty());
        // Whoever sends a long conversation must get to the answer.
        let answer = ask_with(&relay, provider, "", &"x".repeat(8 << 20)).await;
        assert!(answer.starts_with("HTTP/1.1 409") && answer.contains("borrowed"), "{answer}");

        // Waiting is better than one that does not work, until there is a new one.
        let refused = format!("{REFUSED_LOAN}: 1\r\n");
        let renewed = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert!(ask(&relay, provider).await.contains(r#""until":1,"#), "it still works for others");
            relay.replace(offered(&lent(2)));
        };
        let (answer, ()) = tokio::join!(ask_with(&relay, provider, &refused, ""), renewed);
        assert!(answer.contains(r#""until":2,"#), "{answer}");
    }

    #[tokio::test]
    async fn a_parent_that_works_comes_before_its_loan() {
        let (relay, provider) = relay_with_parent(&lent(1), &[true, false]).await;
        for expected in ["HTTP/1.1 200", "HTTP/1.1 503", "HTTP/1.1 409"] {
            let answer = ask(&relay, &provider).await;
            assert!(answer.starts_with(expected), "{answer}");
        }
    }

    #[tokio::test]
    async fn a_request_ends_for_good_when_nobody_offers_its_provider() {
        let offers = offered(&json!({ "id": "gateway", "profile": {} }));
        let relay = relay_for(offers.clone()).await;
        let waiting = ask(&relay, &offers[0].provider);
        let removed = async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            relay.replace(Vec::new());
        };
        let (answer, ()) = tokio::join!(waiting, removed);
        // Not a status that DSH tries again.
        assert!(answer.starts_with("HTTP/1.1 404") && answer.contains("offers the AI provider gateway"), "{answer}");
    }

    #[tokio::test]
    async fn a_provider_that_is_missing_for_a_moment_ends_nothing() {
        let (address, asked) = program("", MODELS).await;
        let upstream = json!({ "baseUrl": format!("http://{address}/v1"), "headers": [] });
        let offers = offered(&json!({ "id": "gateway", "route": "direct", "upstream": upstream, "profile": {} }));
        let relay = relay_for(Vec::new()).await;
        let asking = ask(&relay, &offers[0].provider);
        let started = async {
            tokio::time::sleep(DOUBT / 2).await;
            relay.replace(offers.clone());
        };
        let (answer, ()) = tokio::join!(asking, started);
        assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
        assert!(asked.await.unwrap().starts_with("get /v1/answers "));
    }

    #[tokio::test]
    async fn the_address_names_the_provider_s_host_and_nothing_strange() {
        let relay = relay_for(Vec::new()).await;
        let address = |host: serde_json::Value| relay.base_url(&serde_json::from_value(json!({ "id": "a", "host": host, "profile": {} })).unwrap());
        assert!(address(json!("api.deepseek.com")).ends_with("/61/api.deepseek.com"));
        assert!(address(json!("127.0.0.1:10100")).ends_with("/61/127.0.0.1:10100"));
        for odd in [json!(null), json!(""), json!("a/../b"), json!("a?b"), json!("[::1]")] {
            assert!(address(odd.clone()).ends_with("/61/provider"), "{odd}");
        }
    }

    #[test]
    fn a_provider_id_survives_the_address() {
        let id = "team gateway/ü";
        let target = format!("/{}/api.example.com/v1/responses?a=1", data_encoding::HEXLOWER.encode(id.as_bytes()));
        assert_eq!(split(&target), Some((id.to_owned(), "/v1/responses?a=1")));
        for bad in ["/zz/host/v1", "/", "/61", "/61/host", "61/host/v1"] {
            assert_eq!(split(bad), None, "{bad}");
        }
    }
}
