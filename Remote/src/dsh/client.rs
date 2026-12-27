//! Talks to a DSH host on this machine over its own loopback API.
//!
//! Payloads stay as the raw JSON text DSH wrote. Each live stream gets its own
//! WebSocket: a slow reader then slows only its own stream, through TCP, and
//! nothing here has to buffer on its behalf.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, PoisonError, RwLock};
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use hyper::body::{Bytes, Incoming};
use hyper::header::{CONTENT_TYPE, COOKIE, HeaderValue, LOCATION, ORIGIN, SET_COOKIE};
use hyper::{Request, Response, StatusCode, Uri};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use serde::Deserialize;
use serde_json::value::RawValue;
use tokio::net::TcpStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

use crate::paths::{random_hex, write_private};
use crate::proto::{Failure, MAX_PAYLOAD};
use crate::upstream::{AnyBody, full};

const STREAM_PATH: &str = "/api/remote.mux";
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(30);
/// A sign-in lasts 30 days, and a device may run for longer.
const SIGN_IN_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// A signed-in connection to one running DSH host.
#[derive(Clone)]
pub struct DshClient {
    address: SocketAddr,
    origin: String,
    http: Client<HttpConnector, AnyBody>,
    session: Arc<Session>,
}

/// Our sign-in, shared by everyone who talks to the host.
struct Session {
    /// The address the host printed at its start. It holds a token.
    url: Uri,
    /// Remembers the cookie, so DSH renews it instead of listing a new one.
    file: PathBuf,
    cookie: RwLock<Cookie>,
    renewing: tokio::sync::Mutex<()>,
}

#[derive(Clone)]
struct Cookie {
    value: HeaderValue,
    /// By the clock on the wall, which is what DSH goes by.
    since: SystemTime,
}

/// Bytes DSH moved out of a JSON result, and where they belong in it.
#[derive(Debug)]
pub struct Attachment {
    pub path: Box<RawValue>,
    pub bytes: Bytes,
}

/// The outcome of one call, as DSH worded it: `{"ok":…}`.
#[derive(Debug)]
pub struct CallResult {
    pub result: Box<RawValue>,
    pub attachments: Vec<Attachment>,
}

impl CallResult {
    /// Parse the value, turning a DSH failure into an error.
    pub fn value<T: serde::de::DeserializeOwned>(&self) -> Result<T> {
        #[derive(Deserialize)]
        struct Outcome {
            ok: bool,
            value: Option<Box<RawValue>>,
            error: Option<Failure>,
        }
        let outcome: Outcome = serde_json::from_str(self.result.get())?;
        if !outcome.ok {
            return Err(outcome.error.unwrap_or_else(|| Failure::new("gateway/internal", "DSH gave no reason")).into());
        }
        Ok(serde_json::from_str(outcome.value.as_deref().map_or("null", RawValue::get))?)
    }
}

/// One frame from a live stream.
#[derive(Debug)]
pub enum StreamFrame {
    Item(Box<RawValue>),
    End,
    Error(Box<RawValue>),
}

impl DshClient {
    /// Trade the URL a host prints at startup for a session of our own. `file`
    /// may hold the cookie of an earlier one, which DSH then renews.
    pub async fn sign_in(url: &str, file: &Path) -> Result<Self> {
        let url: Uri = url.parse().context("the DSH host printed an unusable address")?;
        let authority = url.authority().context("the DSH host printed no address")?;
        let address: SocketAddr = authority.as_str().parse().context("the DSH host is not on a numeric address")?;
        if !address.ip().is_loopback() {
            bail!("the DSH host listens on {address}; dsh-remote only uses a host that is private to this machine");
        }
        let http = Client::builder(TokioExecutor::new()).build_http();
        let earlier = std::fs::read_to_string(file).ok().and_then(|cookie| HeaderValue::from_str(&cookie).ok());
        let cookie = Cookie { value: ask_for_cookie(&http, &url, earlier, file).await?, since: SystemTime::now() };
        let session = Session { url, file: file.to_owned(), cookie: RwLock::new(cookie), renewing: tokio::sync::Mutex::default() };
        Ok(Self { address, origin: format!("http://{address}"), http, session: Arc::new(session) })
    }

    fn cookie(&self) -> Cookie {
        self.session.cookie.read().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// Sign in again, unless someone else did since `old` was in use.
    async fn renew(&self, old: &Cookie) -> Result<()> {
        let _one = self.session.renewing.lock().await;
        if self.cookie().value != old.value {
            return Ok(());
        }
        let value = ask_for_cookie(&self.http, &self.session.url, Some(old.value.clone()), &self.session.file).await?;
        *self.session.cookie.write().unwrap_or_else(PoisonError::into_inner) = Cookie { value, since: SystemTime::now() };
        tracing::info!("renewed the DSH sign-in");
        Ok(())
    }

    /// Sign in again if that was long ago, or if the clock was set back: DSH
    /// refuses a sign-in from the future.
    pub async fn renew_in_time(&self) -> Result<()> {
        let cookie = self.cookie();
        if cookie.since.elapsed().is_ok_and(|age| age < SIGN_IN_AGE) {
            return Ok(());
        }
        self.renew(&cookie).await
    }

    /// Call one DSH method. `payload` is its JSON payload, `{"args":{…}}`.
    pub async fn call(&self, endpoint: &str, payload: &RawValue) -> Result<CallResult> {
        check_endpoint(endpoint)?;
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Envelope<'a> {
            r#type: &'a str,
            rpc_id: &'a str,
            method: &'a str,
            payload: &'a RawValue,
        }
        let rpc_id = random_hex(16)?;
        let body = Bytes::from(serde_json::to_vec(&Envelope { r#type: "client-request", rpc_id: &rpc_id, method: endpoint, payload })?);
        let send = |cookie: &Cookie| {
            let request = Request::post(format!("{}/api/{endpoint}", self.origin))
                .header(CONTENT_TYPE, "application/json")
                .header(COOKIE, cookie.value.clone())
                .header(ORIGIN, &self.origin)
                .body(full(body.clone()));
            async { self.http.request(request?).await.context("the DSH host did not answer") }
        };
        let cookie = self.cookie();
        let mut response = send(&cookie).await?;
        if response.status() == StatusCode::UNAUTHORIZED {
            self.renew(&cookie).await?;
            response = send(&self.cookie()).await?;
        }
        read_call(endpoint, response).await
    }

    /// Call one DSH method with plain arguments and read its value.
    pub async fn ask<T: serde::de::DeserializeOwned>(&self, endpoint: &str, args: serde_json::Value) -> Result<T> {
        let payload = serde_json::value::to_raw_value(&serde_json::json!({ "args": args }))?;
        self.call(endpoint, &payload).await?.value()
    }

    /// Open one DSH stream.
    pub async fn open(&self, endpoint: &str, payload: &RawValue) -> Result<(StreamSender, StreamReceiver)> {
        let cookie = self.cookie();
        let socket = match self.connect(&cookie).await {
            Err(error) if is_unauthorized(&error) => {
                self.renew(&cookie).await?;
                self.connect(&self.cookie()).await
            }
            other => other,
        };
        let (sink, source) = socket.context("the DSH host refused a stream")?.split();
        let mut sender = StreamSender { sink };
        sender.send(&serde_json::json!({ "type": "open", "streamId": STREAM_ID, "endpoint": endpoint, "payload": payload })).await?;
        Ok((sender, StreamReceiver { source }))
    }

    async fn connect(&self, cookie: &Cookie) -> Result<Socket> {
        let mut request = format!("ws://{}{STREAM_PATH}", self.address).into_client_request()?;
        request.headers_mut().insert(COOKIE, cookie.value.clone());
        request.headers_mut().insert(ORIGIN, HeaderValue::from_str(&self.origin)?);
        let socket = TcpStream::connect(self.address).await?;
        socket.set_nodelay(true)?;
        let config = WebSocketConfig::default().max_message_size(Some(MAX_PAYLOAD)).max_frame_size(Some(MAX_PAYLOAD));
        Ok(tokio_tungstenite::client_async_with_config(request, socket, Some(config)).await?.0)
    }

    /// Send one plain request to the host, for the things DSH does outside its
    /// call format: files, uploads and exports.
    pub async fn fetch(&self, method: &str, target: &str, headers: &[(String, String)], body: AnyBody) -> Result<Response<Incoming>> {
        if !matches!(method, "GET" | "HEAD" | "POST") || !target.starts_with("/api/") {
            bail!(Failure::new("dshRemote/forbidden", format!("{method} {target} is not a request for DSH")));
        }
        let send = |cookie: &Cookie, body: AnyBody| {
            let mut request =
                Request::builder().method(method).uri(format!("{}{target}", self.origin)).header(COOKIE, cookie.value.clone()).header(ORIGIN, &self.origin);
            for (name, value) in headers {
                // The rest describes the browser's connection to another host.
                let kept = matches!(name.as_str(), "range" | "if-range" | "if-none-match" | "if-modified-since" | "accept" | "content-type");
                if kept || name.starts_with("x-dsh-") {
                    request = request.header(name, value);
                }
            }
            let request = request.body(body);
            async { self.http.request(request?).await.context("the DSH host did not answer") }
        };
        let cookie = self.cookie();
        let response = send(&cookie, body).await?;
        if response.status() != StatusCode::UNAUTHORIZED {
            return Ok(response);
        }
        self.renew(&cookie).await?;
        // An upload is gone by now. The next one will pass.
        if method == "POST" { Ok(response) } else { send(&self.cookie(), full("")).await }
    }
}

async fn ask_for_cookie(http: &Client<HttpConnector, AnyBody>, url: &Uri, earlier: Option<HeaderValue>, file: &Path) -> Result<HeaderValue> {
    let mut request = Request::get(url);
    if let Some(earlier) = earlier {
        request = request.header(COOKIE, earlier);
    }
    let response = tokio::time::timeout(SIGN_IN_TIMEOUT, http.request(request.body(full(""))?))
        .await
        .context("the DSH host did not answer in time")?
        .context("the DSH host did not answer")?;
    let cookies: Vec<&str> = response.headers().get_all(SET_COOKIE).iter().filter_map(|value| value.to_str().ok()?.split(';').next()).collect();
    if cookies.is_empty() || !response.headers().contains_key(LOCATION) {
        bail!("the DSH host refused its own sign-in address (HTTP {})", response.status());
    }
    let mut cookie = HeaderValue::from_str(&cookies.join("; "))?;
    cookie.set_sensitive(true);
    write_private(file, cookie.as_bytes())?;
    Ok(cookie)
}

fn is_unauthorized(error: &anyhow::Error) -> bool {
    use tokio_tungstenite::tungstenite::Error;
    matches!(error.downcast_ref(), Some(Error::Http(response)) if response.status() == StatusCode::UNAUTHORIZED)
}

/// Every socket carries exactly one stream, so its id never has to differ.
const STREAM_ID: &str = "1";

type Socket = WebSocketStream<TcpStream>;

/// The sending half of one DSH stream. Dropping both halves cancels it.
pub struct StreamSender {
    sink: futures_util::stream::SplitSink<Socket, Message>,
}

impl StreamSender {
    async fn send<T: serde::Serialize>(&mut self, value: &T) -> Result<()> {
        self.sink.send(Message::text(serde_json::to_string(value)?)).await?;
        Ok(())
    }

    /// Send one item towards the host.
    pub async fn item(&mut self, value: &RawValue) -> Result<()> {
        self.send(&serde_json::json!({ "type": "item", "streamId": STREAM_ID, "value": value })).await
    }

    /// Say that no more items follow; the host may still answer.
    pub async fn end(&mut self) -> Result<()> {
        self.send(&serde_json::json!({ "type": "end", "streamId": STREAM_ID })).await
    }

    /// Close the socket, which cancels the stream if it is still running.
    pub async fn close(&mut self) {
        let _ = self.sink.close().await;
    }
}

/// The receiving half of one DSH stream.
pub struct StreamReceiver {
    source: futures_util::stream::SplitStream<Socket>,
}

impl StreamReceiver {
    /// The next frame, or an error when the host went away mid-stream.
    pub async fn next(&mut self) -> Result<StreamFrame> {
        #[derive(Deserialize)]
        struct Frame<'a> {
            r#type: &'a str,
            #[serde(borrow, default)]
            value: Option<&'a RawValue>,
            #[serde(borrow, default)]
            error: Option<&'a RawValue>,
        }
        loop {
            let message = self.source.next().await.context("the DSH host closed the stream")??;
            let Message::Text(text) = message else {
                if message.is_close() {
                    bail!("the DSH host closed the stream");
                }
                continue;
            };
            let frame: Frame<'_> = serde_json::from_str(text.as_str()).context("the DSH host sent an unreadable frame")?;
            return Ok(match frame.r#type {
                "item" => StreamFrame::Item(frame.value.map_or_else(null, RawValue::to_owned)),
                "end" => StreamFrame::End,
                "error" => StreamFrame::Error(frame.error.context("the DSH host sent a failure without a reason")?.to_owned()),
                other => bail!("the DSH host sent an unknown {other:?} frame"),
            });
        }
    }
}

fn null() -> Box<RawValue> {
    RawValue::NULL.to_owned()
}

/// Endpoints become part of a URL path, so only DSH's own shape may pass.
fn check_endpoint(endpoint: &str) -> Result<()> {
    let segment = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'$' | b'_' | b'-' | b'.'));
    match endpoint.split_once('/') {
        Some((namespace, method)) if segment(namespace) && segment(method) && namespace != ".." && method != ".." => Ok(()),
        _ => bail!(Failure::new("gateway/bad-request", format!("{endpoint:?} is not a DSH method"))),
    }
}

async fn read_call(endpoint: &str, response: Response<Incoming>) -> Result<CallResult> {
    #[derive(Deserialize)]
    struct Envelope {
        result: Box<RawValue>,
        #[serde(default)]
        attachments: Vec<Part>,
    }
    #[derive(Deserialize)]
    struct Part {
        path: Box<RawValue>,
        part: String,
    }
    let (head, body) = response.into_parts();
    let body = body.collect().await.context("the DSH host cut its answer short")?.to_bytes();
    let content_type = head.headers.get(CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or_default();
    if head.status == StatusCode::NOT_FOUND {
        bail!(Failure::new("gateway/method-unavailable", format!("the DeepSeek Harness of the device has no {endpoint}")));
    }
    let mut parts = Vec::new();
    let envelope: Envelope = if let Some(boundary) = boundary(content_type) {
        parts = multipart(&body, &boundary).context("the DSH host sent an unreadable binary answer")?;
        let index = parts.iter().position(|(name, _)| name == "metadata").context("a binary answer has no metadata")?;
        serde_json::from_slice(&parts.swap_remove(index).1)?
    } else {
        serde_json::from_slice(&body).with_context(|| format!("the DSH host answered {endpoint} with HTTP {}", head.status))?
    };
    let attachments = envelope
        .attachments
        .into_iter()
        .map(|part| {
            let index = parts.iter().position(|(name, _)| *name == part.part).context("a binary answer lacks a part")?;
            Ok(Attachment { path: part.path, bytes: parts.swap_remove(index).1 })
        })
        .collect::<Result<_>>()?;
    Ok(CallResult { result: envelope.result, attachments })
}

fn boundary(content_type: &str) -> Option<String> {
    let mut fields = content_type.split(';').map(str::trim);
    if !fields.next()?.eq_ignore_ascii_case("multipart/form-data") {
        return None;
    }
    let value = fields.find_map(|field| field.strip_prefix("boundary="))?;
    Some(value.trim_matches('"').to_owned())
}

/// Split a `multipart/form-data` body into its named parts.
fn multipart(body: &Bytes, boundary: &str) -> Result<Vec<(String, Bytes)>> {
    let delimiter = format!("\r\n--{boundary}");
    let find = |from: usize, needle: &[u8]| -> Option<usize> { body[from..].windows(needle.len()).position(|window| window == needle).map(|at| from + at) };
    let first = &delimiter.as_bytes()[2..];
    if !body.starts_with(first) {
        bail!("the first part is missing");
    }
    let mut at = first.len();
    let mut parts = Vec::new();
    loop {
        if body[at..].starts_with(b"--") {
            return Ok(parts);
        }
        let head_end = find(at, b"\r\n\r\n").context("a part has no header")?;
        let head = std::str::from_utf8(&body[at..head_end])?;
        let name = head
            .split("\r\n")
            .find(|line| line.to_ascii_lowercase().starts_with("content-disposition:"))
            .and_then(|line| line.split(';').map(str::trim).find_map(|field| field.strip_prefix("name=\"")?.strip_suffix('"')))
            .context("a part has no name")?;
        let start = head_end + 4;
        let end = find(start, delimiter.as_bytes()).context("a part is cut short")?;
        parts.push((name.to_owned(), body.slice(start..end)));
        at = end + delimiter.len();
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn binary_answers_split_into_parts() {
        let body = Bytes::from_static(
            b"--X\r\nContent-Disposition: form-data; name=\"bytes-0\"; filename=\"blob\"\r\nContent-Type: application/octet-stream\r\n\r\n\x00\r\n--Y\xff\r\n--X\r\nContent-Disposition: form-data; name=\"metadata\"\r\n\r\n{\"a\":1}\r\n--X--\r\n",
        );
        let parts = multipart(&body, "X").unwrap();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].0, "bytes-0");
        assert_eq!(&parts[0].1[..], b"\x00\r\n--Y\xff");
        assert_eq!(&parts[1].1[..], b"{\"a\":1}");
        assert!(multipart(&body.slice(..body.len() - 20), "X").is_err());
        assert_eq!(boundary("multipart/form-data; boundary=\"X\"").as_deref(), Some("X"));
        assert_eq!(boundary("application/json"), None);
    }

    #[test]
    fn only_method_names_become_paths() {
        for good in ["session/list", "$events/result"] {
            check_endpoint(good).unwrap();
        }
        for bad in ["session", "../x", "a/../b", "a/b?c", "a/b/c", "/a", "a/"] {
            assert!(check_endpoint(bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn a_host_open_to_the_network_is_refused() {
        let error = DshClient::sign_in("http://192.0.2.1:80/?token=x", Path::new("/nonexistent/cookie")).await.err().unwrap();
        assert!(error.to_string().contains("private to this machine"), "{error}");
    }
}
