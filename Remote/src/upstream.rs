//! Talks to AI providers, and carries HTTP bodies across a link.

use std::io;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use futures_util::stream::try_unfold;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Limited, StreamBody};
use hyper::body::{Body, Bytes, Frame, Incoming};
use hyper::header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use hyper::{Request, Response, StatusCode, Uri};
use hyper_rustls::HttpsConnector;
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioExecutor;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::oneshot;

use crate::proto::{Failure, HttpHead, KeyPlace, MAX_PAYLOAD, Upstream, read_frame, tag, write_tagged};

/// The code of a failure before anything reached the provider.
pub const UNREACHED: &str = "dshRemote/unreached";

/// More than any provider's list of models.
const MAX_LIST: usize = 16 * 1024 * 1024;

/// Any body this program passes along.
pub type AnyBody = UnsyncBoxBody<Bytes, io::Error>;

/// One request to a provider, without credentials.
pub struct ProviderRequest<'a> {
    pub method: &'a str,
    pub target: &'a str,
    pub headers: &'a [(String, String)],
    pub key_place: KeyPlace,
}

/// Sends requests to providers over HTTP or HTTPS.
#[derive(Clone)]
pub struct Providers {
    http: Client<HttpsConnector<HttpConnector>, AnyBody>,
}

impl Providers {
    pub fn new() -> Result<Self> {
        let mut connector = HttpConnector::new();
        connector.set_connect_timeout(Some(Duration::from_secs(15)));
        connector.set_nodelay(true);
        connector.enforce_http(false);
        let connector = hyper_rustls::HttpsConnectorBuilder::new()
            .with_provider_and_native_roots(rustls::crypto::aws_lc_rs::default_provider())
            .context("cannot read this machine's trusted certificates")?
            .https_or_http()
            .enable_http1()
            .wrap_connector(connector);
        Ok(Self { http: Client::builder(TokioExecutor::new()).build(connector) })
    }

    /// Send one request below the provider's address, with its credentials.
    pub async fn send(&self, upstream: &Upstream, asked: ProviderRequest<'_>, body: AnyBody) -> Result<Response<Incoming>> {
        let uri = below(base_for(upstream, asked.target), asked.target)?;
        let mut request = Request::builder().method(asked.method).uri(uri);
        let outgoing = request.headers_mut().context("the request is not valid")?;
        for (name, value) in asked.headers {
            let name: HeaderName = name.parse()?;
            if is_forwarded(&name) {
                outgoing.append(name, HeaderValue::from_str(value)?);
            }
        }
        let key = upstream.key.as_ref().map(|key| (asked.key_place.header().to_owned(), asked.key_place.value(key)));
        // After the caller's headers, so nothing the caller sent can replace them.
        for (name, value) in key.iter().chain(&upstream.headers) {
            let mut value = HeaderValue::from_str(value).map_err(|_| anyhow::anyhow!("the provider's {name} header is not valid"))?;
            value.set_sensitive(true);
            outgoing.insert(name.parse::<HeaderName>()?, value);
        }
        self.http.request(request.body(body)?).await.map_err(|error| {
            let never_left = error.is_connect();
            // It may quote the address but never the headers.
            let error = anyhow::Error::new(error).context("the AI provider cannot be reached");
            if never_left { Failure::new(UNREACHED, format!("{error:#}")).into() } else { error }
        })
    }

    /// Whether something at the provider's address has a list of models, as
    /// providers do. It is told neither a key nor anything about a thread: the
    /// same address may belong to another program on this device, or in this
    /// network.
    pub async fn is_there(&self, upstream: &Upstream) -> bool {
        // The address of a provider that speaks like Anthropic ends before the version.
        for list in ["/models", "/v1/models"] {
            let Ok(uri) = below(&upstream.base_url, list) else { return false };
            // A program may have to ask its own providers for this list first.
            match tokio::time::timeout(Duration::from_secs(5), self.has_models(uri)).await {
                Ok(Ok(false)) => {}
                answer => return matches!(answer, Ok(Ok(true))),
            }
        }
        false
    }

    /// Whether a list of models is at this address, or a key is missing for it.
    async fn has_models(&self, list: Uri) -> Result<bool> {
        let answer = self.http.request(Request::get(list).header(ACCEPT, "application/json").body(full(""))?).await?;
        let is_json = answer.headers().get(CONTENT_TYPE).is_some_and(|kind| kind.as_bytes().to_ascii_lowercase().starts_with(b"application/json"));
        match answer.status() {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Ok(is_json),
            StatusCode::OK if is_json => {
                let Ok(body) = Limited::new(answer.into_body(), MAX_LIST).collect().await else { return Ok(false) };
                // DSH reads a list from the same places.
                Ok(serde_json::from_slice(&body.to_bytes())
                    .is_ok_and(|body: serde_json::Value| body.is_array() || body["data"].is_array() || body["models"].is_array() || body["models"].is_object()))
            }
            _ => Ok(false),
        }
    }
}

/// The address that serves this request path.
fn base_for<'a>(upstream: &'a Upstream, target: &str) -> &'a str {
    let path = target.split('?').next().unwrap_or_default();
    let is_below = |part: &str| path.strip_prefix(part).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
    upstream.others.iter().find(|(part, _)| is_below(part)).map_or(&upstream.base_url, |(_, base)| base)
}

/// Join a provider address and a request path that must stay below it: the
/// caller is another machine, and the request carries our credentials.
fn below(base: &str, target: &str) -> Result<Uri> {
    let path = target.split('?').next().unwrap_or_default();
    let lowered = path.to_ascii_lowercase().replace("%2e", ".");
    let escapes = lowered.split(['/', '\\']).any(|segment| segment == "..");
    if !path.starts_with('/') || escapes || lowered.contains("%2f") || lowered.contains("%5c") {
        bail!(Failure::new("dshRemote/forbidden", "this path is outside the provider"));
    }
    format!("{}{target}", base.trim_end_matches('/')).parse().context("the provider's address is not valid")
}

/// Headers that belong to one connection, or to the relay itself, stop here.
fn is_forwarded(name: &HeaderName) -> bool {
    !matches!(
        name.as_str(),
        "host"
            | "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "authorization"
            | "x-api-key"
            | "x-goog-api-key"
            | "cookie"
            | "content-length"
            | "expect"
    )
}

/// The parts of a response that may cross to another machine.
pub fn head_of(status: StatusCode, headers: &HeaderMap) -> HttpHead {
    HttpHead {
        status: status.as_u16(),
        headers: headers
            .iter()
            .filter(|(name, _)| is_forwarded(name) && !matches!(name.as_str(), "set-cookie"))
            .filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned())))
            .collect(),
    }
}

/// Header pairs of a request, as they cross to another machine.
pub fn headers_of(headers: &HeaderMap) -> Vec<(String, String)> {
    head_of(StatusCode::OK, headers).headers
}

/// Rebuild a response that arrived over a link.
pub fn response_from(head: &HttpHead, body: AnyBody) -> Result<Response<AnyBody>> {
    let mut response = Response::builder().status(head.status);
    for (name, value) in &head.headers {
        response = response.header(name, value);
    }
    Ok(response.body(body)?)
}

/// Send a body as tagged frames, ending with success or the reason it broke off.
pub async fn send_body<W, B>(writer: &mut W, mut body: B) -> Result<()>
where
    W: AsyncWrite + Unpin,
    B: Body<Data = Bytes> + Unpin,
    B::Error: std::fmt::Display,
{
    while let Some(frame) = body.frame().await {
        match frame {
            Ok(frame) => {
                if let Ok(data) = frame.into_data() {
                    write_tagged(writer, Some(tag::ITEM), &data).await?;
                }
            }
            Err(error) => {
                write_tagged(writer, Some(tag::ERROR), error.to_string().as_bytes()).await?;
                bail!("the body broke off: {error}");
            }
        }
    }
    write_tagged(writer, Some(tag::END), b"").await?;
    Ok(())
}

/// Read a body that [`send_body`] sent.
pub fn receive_body<R: AsyncRead + Unpin + Send + 'static>(reader: R) -> AnyBody {
    receive_body_and(reader).0
}

/// The same, and get the reader back after the end of the body. It is gone with
/// a body that broke off, or that nobody read to its end.
pub fn receive_body_and<R: AsyncRead + Unpin + Send + 'static>(reader: R) -> (AnyBody, oneshot::Receiver<R>) {
    let (back, rest) = oneshot::channel();
    let chunks = try_unfold((reader, back), |(mut reader, back)| async move {
        let Some(frame) = read_frame(&mut reader, MAX_PAYLOAD).await? else {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
        };
        let mut frame = Bytes::from(frame);
        match frame.first().copied() {
            Some(tag::ITEM) => Ok(Some((Frame::data(frame.split_off(1)), (reader, back)))),
            Some(tag::END) => {
                let _ = back.send(reader);
                Ok(None)
            }
            Some(tag::ERROR) => Err(io::Error::other(String::from_utf8_lossy(&frame[1..]).into_owned())),
            _ => Err(io::Error::from(io::ErrorKind::InvalidData)),
        }
    });
    (BodyExt::boxed_unsync(StreamBody::new(chunks)), rest)
}

/// A body that is already complete.
pub fn full(bytes: impl Into<Bytes>) -> AnyBody {
    BodyExt::boxed_unsync(http_body_util::Full::new(bytes.into()).map_err(|never| match never {}))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_request_stays_below_the_provider() {
        let base = "http://127.0.0.1:10100/v1/";
        assert_eq!(below(base, "/responses?x=../y").unwrap().to_string(), "http://127.0.0.1:10100/v1/responses?x=../y");
        for target in ["/../admin", "/a/%2E%2e/b", "/..%2fadmin", "responses", "", "/a\\..\\b", "/a%5c..", "@evil.example/"] {
            assert!(below(base, target).is_err(), "{target}");
        }
    }

    #[test]
    fn some_paths_live_at_another_address() {
        let upstream: Upstream = serde_json::from_value(serde_json::json!({
            "baseUrl": "https://a.example/api/v1", "others": [["/v1/messages", "https://a.example/api"]],
        }))
        .unwrap();
        for (target, base) in [
            ("/v1/messages", "https://a.example/api"),
            ("/v1/messages?beta=true", "https://a.example/api"),
            ("/v1/messages/count_tokens", "https://a.example/api"),
            ("/v1/messages-more", "https://a.example/api/v1"),
            ("/chat/completions?x=/v1/messages", "https://a.example/api/v1"),
        ] {
            assert_eq!(base_for(&upstream, target), base, "{target}");
        }
    }

    #[test]
    fn credentials_and_connection_headers_do_not_cross() {
        let mut headers = HeaderMap::new();
        for name in ["authorization", "x-api-key", "x-goog-api-key", "cookie", "set-cookie", "connection", "content-length", "x-request-id"] {
            headers.insert(name, HeaderValue::from_static("1"));
        }
        assert_eq!(headers_of(&headers), vec![("x-request-id".to_owned(), "1".to_owned())]);
    }

    #[tokio::test]
    async fn a_provider_out_of_reach_is_told_from_one_that_breaks_off() {
        let asked = || ProviderRequest { method: "GET", target: "/a", headers: &[], key_place: KeyPlace::Authorization };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream: Upstream = serde_json::from_value(serde_json::json!({ "baseUrl": format!("http://{}", listener.local_addr().unwrap()) })).unwrap();
        let providers = Providers::new().unwrap();
        let (sent, ()) = tokio::join!(providers.send(&upstream, asked(), full("")), async { drop(listener.accept().await.unwrap()) });
        assert_ne!(Failure::from_error(&sent.unwrap_err()).code, UNREACHED);
        drop(listener);
        assert_eq!(Failure::from_error(&providers.send(&upstream, asked(), full("")).await.unwrap_err()).code, UNREACHED);
    }

    #[tokio::test]
    async fn bodies_cross_whole_or_fail() {
        let (mut near, far) = tokio::io::duplex(64);
        let sending = tokio::spawn(async move { send_body(&mut near, full(vec![7u8; 500])).await });
        assert_eq!(receive_body(far).collect().await.unwrap().to_bytes(), vec![7u8; 500]);
        sending.await.unwrap().unwrap();

        let (mut near, far) = tokio::io::duplex(64);
        send_body(&mut near, full("all")).await.unwrap();
        let (body, rest) = receive_body_and(far);
        assert_eq!(body.collect().await.unwrap().to_bytes(), "all");
        drop(near);
        assert!(read_frame(&mut rest.await.unwrap(), 0).await.unwrap().is_none(), "whoever sent it is gone");

        let (mut near, far) = tokio::io::duplex(64);
        write_tagged(&mut near, Some(tag::ITEM), b"half").await.unwrap();
        drop(near);
        assert!(receive_body(far).collect().await.is_err(), "a cut-off body is not a complete one");
    }
}
