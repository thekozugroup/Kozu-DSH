//! What the two machines say to each other.
//!
//! Every operation is one stream: the opener sends a [`Request`] frame, the
//! other side answers with a [`Reply`] frame, and the rest of the stream
//! belongs to that operation. A frame is a big-endian `u32` length and that
//! many bytes. DSH payloads travel as the raw JSON text DSH produced, so a new
//! DSH version never needs a new link version.

use std::io;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::value::RawValue;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::identity::Fingerprint;

/// Raised only when an older peer could misread a newer one.
pub const PROTOCOL: u32 = 1;
/// The largest control frame: requests, replies and device facts.
pub const MAX_CONTROL: usize = 1024 * 1024;
/// The largest DSH frame. A history page with inline images can be large.
pub const MAX_PAYLOAD: usize = 256 * 1024 * 1024;
/// How often the Child proves it is alive.
pub const HEARTBEAT: std::time::Duration = std::time::Duration::from_secs(5);
/// Silence after which either side gives a link up.
pub const LINK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(16);
/// Port a Child listens on unless it is told otherwise.
pub const DEFAULT_PORT: u16 = 47800;

/// Who is calling, for display on the other machine.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParentInfo {
    pub name: String,
}

/// The icon a Parent chose for a device. The name is an icon of DSH's own set;
/// the Child only stores it, so it follows the device to every Parent.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Icon {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

/// State of the DSH host a Child runs.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum HostState {
    #[default]
    Starting,
    Ready,
    /// Not running, with the reason a person can act on.
    Failed {
        reason: String,
    },
}

/// Everything a Parent shows about a device.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<Icon>,
    pub platform: String,
    pub arch: String,
    /// dsh-remote version on the device.
    pub version: String,
    /// DSH version on the device, once it is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh_version: Option<String>,
    pub host: HostState,
    pub home: String,
    pub projects_root: String,
    /// Changes whenever the DSH host restarts.
    pub host_generation: u64,
    /// What a person has to do there so that it keeps working.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub advice: Vec<String>,
}

/// One project folder on a device.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub name: String,
    pub slug: String,
    pub path: String,
    pub created_at: u64,
}

/// How a Child reaches one AI provider.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Route {
    /// Through the Parent. While it is away, and only if the Child has the
    /// provider's address, from the Child to that address on its own side.
    #[default]
    Parent,
    /// Straight from the Child.
    Direct,
}

/// Which of DSH's adapters serves a provider.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Adapter {
    /// The one for gateways and most services.
    #[default]
    General,
    /// The one for DeepSeek's own API.
    Deepseek,
    /// None that could run here. The provider works only inside DSH on the
    /// Parent, so whole model calls go there, see `child/hosted.mjs`.
    Hosted,
}

/// One AI provider as a Parent hands it to a Child.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    #[serde(default)]
    pub adapter: Adapter,
    #[serde(default)]
    pub route: Route,
    /// Address and credentials. Present only if the person decided that this
    /// device should keep working without the Parent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<Upstream>,
    /// The same for a hosted provider, for as long as it lasts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loan: Option<Loan>,
    /// The provider's host name. DSH reads vendors out of a provider's address
    /// and asks each one a little differently, so the relay keeps the name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// DSH's description of the provider (models, protocol), without address or credentials.
    pub profile: serde_json::Map<String, serde_json::Value>,
}

/// What the plugin that serves a hosted provider lends to a Child, which then
/// calls the provider itself while no Parent can.
#[derive(Clone, Deserialize, PartialEq, Serialize)]
pub struct Loan {
    /// How long every thread can use it, in milliseconds since 1970. Another
    /// loan has another one.
    pub until: u64,
    /// For `child/hosted.mjs`. It includes credentials.
    #[serde(flatten)]
    pub rest: serde_json::Map<String, serde_json::Value>,
}

impl std::fmt::Debug for Loan {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("Loan").field("until", &self.until).finish_non_exhaustive()
    }
}

/// The providers a Parent offers its Children, and what is chosen there.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Models {
    pub providers: Vec<Provider>,
    /// The person's choice of models where no thread has its own, such as for
    /// titles and subagents: the configuration of DSH's rows, by their id.
    #[serde(default, skip_serializing_if = "serde_json::Map::is_empty")]
    pub choices: serde_json::Map<String, serde_json::Value>,
}

/// What a person wrote down on the main computer for every agent.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rules {
    /// The maintenance policy, for a device that has none of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<String>,
    /// Personal instructions for every thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
}

/// What a Child answers to a Parent it knows.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Welcome {
    pub device: DeviceInfo,
    /// Where the device can be reached now; networks change after pairing.
    pub addresses: Vec<String>,
}

/// A finished DSH call. One frame with raw bytes follows for each attachment.
#[derive(Debug, Deserialize, Serialize)]
pub struct CallAnswer {
    /// DSH's own result object, `{"ok":…}`.
    pub result: Box<RawValue>,
    /// Where each attachment belongs in the result.
    pub attachments: Vec<Box<RawValue>>,
}

/// Where a provider lives and what it needs to be let in.
#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Upstream {
    pub base_url: String,
    /// Where requests with a path at or below the first part go instead.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub others: Vec<(String, String)>,
    /// Sent the way the provider expects it, see [`KeyPlace`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
}

/// The header a provider takes its key from. DSH knows which one that is, so
/// the real key goes wherever DSH put the one it was given.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum KeyPlace {
    Authorization,
    XApiKey,
    XGoogApiKey,
}

impl KeyPlace {
    pub const ALL: [Self; 3] = [Self::Authorization, Self::XApiKey, Self::XGoogApiKey];

    pub fn header(self) -> &'static str {
        match self {
            Self::Authorization => "authorization",
            Self::XApiKey => "x-api-key",
            Self::XGoogApiKey => "x-goog-api-key",
        }
    }

    pub fn value(self, key: &str) -> String {
        match self {
            Self::Authorization => format!("Bearer {key}"),
            Self::XApiKey | Self::XGoogApiKey => key.to_owned(),
        }
    }
}

impl std::fmt::Debug for Upstream {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The key and the header values are credentials.
        let names: Vec<_> = self.headers.iter().map(|(name, _)| name).collect();
        formatter.debug_struct("Upstream").field("base_url", &self.base_url).field("headers", &names).finish_non_exhaustive()
    }
}

/// The first frame of every stream.
#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Request {
    /// Parent to Child, before anything else is allowed: spend a pairing code.
    Pair { secret: String, parent: ParentInfo },
    /// Child to Parent, answering an invitation. First without a code: I am
    /// the guest, and it may take me a while to get ready. Then with my own
    /// pairing code.
    Join {
        secret: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<String>,
    },
    /// Parent to Child: who are you?
    Hello { protocol: u32, parent: ParentInfo },
    /// Parent to Child: [`Event`] frames until the link ends. The Parent
    /// answers each one with an empty frame, so both sides notice silence.
    Events,
    /// Parent to Child: one DSH call. Followed by the payload frame.
    Call { endpoint: String },
    /// Parent to Child: one DSH stream. Followed by the payload frame.
    Open { endpoint: String },
    /// Parent to Child: one plain HTTP request to the DSH host. The body
    /// follows as tagged frames, and so does the body of the answer.
    Fetch {
        method: String,
        target: String,
        #[serde(default)]
        headers: Vec<(String, String)>,
    },
    /// Parent to Child: make a project folder, or reopen one that exists. The
    /// Parent tells folders apart by their path, so a new one must not get a
    /// path in `avoid`, which some other device uses already.
    CreateProject {
        name: String,
        #[serde(default)]
        reopen: bool,
        #[serde(default)]
        avoid: Vec<String>,
    },
    /// Parent to Child: rename the device or change its icon.
    SetDevice {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        icon: Option<Icon>,
    },
    /// Parent to Child: replace the providers.
    SetModels { models: Models },
    /// Parent to Child: replace what the person wants every thread to know.
    SetRules { rules: Rules },
    /// Parent to Child: restart the DSH host.
    RestartHost,
    /// Parent to Child: here is a newer dsh-remote. Followed by the program,
    /// which the Child reads once no thread works. Only a failure is answered,
    /// because the new program ends the link.
    Update,
    /// Parent to Child: forget this Parent.
    Unpair,
    /// Child to Parent: one HTTP request to an AI provider, bodies as in `Fetch`.
    Upstream { provider: String, method: String, target: String, headers: Vec<(String, String)>, key_place: KeyPlace },
}

/// The answer to a [`Request`].
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Box<RawValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<Failure>,
}

/// A failure in the shape DSH uses, so it can be shown without translation.
#[derive(Clone, Debug, Deserialize, Serialize, thiserror::Error)]
#[error("{message}")]
pub struct Failure {
    pub code: String,
    pub message: String,
    #[serde(default = "empty_object")]
    pub details: serde_json::Value,
}

fn empty_object() -> serde_json::Value {
    serde_json::Value::Object(serde_json::Map::new())
}

impl Failure {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_owned(), message: message.into(), details: empty_object() }
    }

    /// The same failure with facts for a program.
    #[must_use]
    pub fn with(mut self, details: serde_json::Value) -> Self {
        self.details = details;
        self
    }

    /// Keep a failure that already has a code, and give any other error one.
    pub fn from_error(error: &anyhow::Error) -> Self {
        match error.downcast_ref::<Self>() {
            Some(failure) => failure.clone(),
            None => Self::new("remote/failed", format!("{error:#}")),
        }
    }
}

/// One change on a Child, pushed to every connected Parent.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event {
    Device { device: Box<DeviceInfo> },
    Alive,
}

/// Status line and headers of a relayed HTTP response.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpHead {
    pub status: u16,
    pub headers: Vec<(String, String)>,
}

/// First byte of each frame of a sequence, in both directions.
pub mod tag {
    /// One item, as JSON text.
    pub const ITEM: u8 = b'i';
    /// The sender is done and the stream succeeded.
    pub const END: u8 = b'z';
    /// The stream failed; the rest is a [`super::Failure`].
    pub const ERROR: u8 = b'e';
}

/// Send one frame.
pub async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, bytes: &[u8]) -> io::Result<()> {
    write_tagged(writer, None, bytes).await
}

/// Send one frame whose first byte is `tag`.
pub async fn write_tagged<W: AsyncWrite + Unpin>(writer: &mut W, tag: Option<u8>, bytes: &[u8]) -> io::Result<()> {
    let length =
        u32::try_from(bytes.len() + usize::from(tag.is_some())).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "a frame is limited to 4 GiB"))?;
    let mut head = [0u8; 5];
    head[..4].copy_from_slice(&length.to_be_bytes());
    let head = match tag {
        Some(tag) => {
            head[4] = tag;
            &head[..5]
        }
        None => &head[..4],
    };
    writer.write_all(head).await?;
    writer.write_all(bytes).await?;
    writer.flush().await
}

/// Read one frame, or `None` at a clean end of the stream.
pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R, limit: usize) -> io::Result<Option<Vec<u8>>> {
    let mut head = [0u8; 4];
    let mut filled = 0;
    while filled < head.len() {
        match reader.read(&mut head[filled..]).await? {
            0 if filled == 0 => return Ok(None),
            0 => return Err(io::ErrorKind::UnexpectedEof.into()),
            read => filled += read,
        }
    }
    let length = u32::from_be_bytes(head) as usize;
    if length > limit {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!("a {length}-byte frame is over the {limit}-byte limit")));
    }
    // Grow with what arrives: a peer must not reserve memory by claiming a size.
    let mut bytes = Vec::with_capacity(length.min(64 * 1024));
    let read = reader.take(length as u64).read_to_end(&mut bytes).await?;
    if read != length {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(Some(bytes))
}

/// Send one value as a JSON frame.
pub async fn write_json<W: AsyncWrite + Unpin, T: Serialize>(writer: &mut W, value: &T) -> Result<()> {
    write_frame(writer, &serde_json::to_vec(value)?).await?;
    Ok(())
}

/// Read one JSON control frame.
pub async fn read_json<R: AsyncRead + Unpin, T: DeserializeOwned>(reader: &mut R) -> Result<T> {
    let bytes = read_frame(reader, MAX_CONTROL).await?.context("the peer closed the stream")?;
    serde_json::from_slice(&bytes).context("the peer sent something this version does not understand")
}

/// Answer a request with a value.
pub async fn reply<W: AsyncWrite + Unpin, T: Serialize>(writer: &mut W, value: &T) -> Result<()> {
    let value = Some(serde_json::value::to_raw_value(value)?);
    write_json(writer, &Reply { ok: true, value, error: None }).await
}

/// Answer a request with a failure.
pub async fn refuse<W: AsyncWrite + Unpin>(writer: &mut W, error: &anyhow::Error) -> Result<()> {
    write_json(writer, &Reply { ok: false, value: None, error: Some(Failure::from_error(error)) }).await
}

/// Read a reply and unwrap its value.
pub async fn read_reply<R: AsyncRead + Unpin, T: DeserializeOwned>(reader: &mut R) -> Result<T> {
    let reply: Reply = read_json(reader).await?;
    if !reply.ok {
        return Err(reply.error.unwrap_or_else(|| Failure::new("remote/failed", "the peer refused without a reason")).into());
    }
    let text = reply.value.as_deref().map_or("null", RawValue::get);
    serde_json::from_str(text).context("the peer sent something this version does not understand")
}

/// Text a Child prints and a Parent pastes: where the device is, which key it
/// has, and a secret that works once.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct PairingCode {
    /// Host names or addresses to try, in order, each with a port.
    #[serde(rename = "a")]
    pub addresses: Vec<String>,
    #[serde(rename = "f")]
    pub fingerprint: Fingerprint,
    #[serde(rename = "s")]
    pub secret: String,
}

impl PairingCode {
    /// Shown by a Child; pasted into the Parent.
    pub const DEVICE: &'static str = "dshr1-";
    /// Shown by a Parent; run on the Child.
    pub const INVITE: &'static str = "dshi1-";
    /// Shown by a Parent; scanned by a phone.
    pub const PHONE: &'static str = "dshp1-";

    pub fn encode(&self, prefix: &str) -> Result<String> {
        Ok(format!("{prefix}{}", data_encoding::BASE64URL_NOPAD.encode(&serde_json::to_vec(self)?)))
    }

    pub fn decode(prefix: &str, text: &str) -> Result<Self> {
        // Terminals wrap long lines, and copying keeps the breaks.
        let text: String = text.chars().filter(|character| !character.is_whitespace()).collect();
        let Some(body) = text.strip_prefix(prefix) else {
            bail!("a pairing code starts with {prefix}");
        };
        let bytes = data_encoding::BASE64URL_NOPAD.decode(body.as_bytes()).ok().context("this pairing code is incomplete; copy the whole line")?;
        let code: Self = serde_json::from_slice(&bytes).ok().context("this pairing code is incomplete; copy the whole line")?;
        if code.addresses.is_empty() {
            bail!("this pairing code names no address");
        }
        Ok(code)
    }

    /// The port of the first address. A device has the same on all of them.
    pub fn port(&self) -> Option<&str> {
        self.addresses.first()?.rsplit_once(':').map(|(_, port)| port)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::identity::Identity;

    #[tokio::test]
    async fn frames_round_trip_and_end_cleanly() {
        let (mut near, mut far) = tokio::io::duplex(8);
        let sending = tokio::spawn(async move {
            write_frame(&mut near, b"").await.unwrap();
            write_tagged(&mut near, Some(tag::ITEM), &[1u8; 100]).await.unwrap();
        });
        assert_eq!(read_frame(&mut far, 10).await.unwrap(), Some(vec![]));
        let frame = read_frame(&mut far, 101).await.unwrap().unwrap();
        assert_eq!((frame[0], frame.len()), (tag::ITEM, 101));
        assert_eq!(read_frame(&mut far, 10).await.unwrap(), None);
        sending.await.unwrap();
    }

    #[tokio::test]
    async fn oversized_and_cut_off_frames_are_errors() {
        let mut large: &[u8] = &[0, 0, 0, 11, 0];
        assert_eq!(read_frame(&mut large, 10).await.unwrap_err().kind(), io::ErrorKind::InvalidData);
        let mut cut: &[u8] = &[0, 0, 0, 4, 1, 2];
        assert_eq!(read_frame(&mut cut, 10).await.unwrap_err().kind(), io::ErrorKind::UnexpectedEof);
        let mut header: &[u8] = &[0, 0];
        assert_eq!(read_frame(&mut header, 10).await.unwrap_err().kind(), io::ErrorKind::UnexpectedEof);
    }

    #[test]
    fn a_pairing_code_survives_a_wrapped_terminal_line() {
        let code = PairingCode {
            addresses: vec!["studio:47800".into(), "100.64.0.9:47800".into()],
            fingerprint: Identity::ephemeral().unwrap().fingerprint(),
            secret: "s".repeat(32),
        };
        let text = code.encode(PairingCode::DEVICE).unwrap();
        let wrapped = format!("  {}\n{} ", &text[..40], &text[40..]);
        assert_eq!(PairingCode::decode(PairingCode::DEVICE, &wrapped).unwrap(), code);
        assert!(PairingCode::decode(PairingCode::INVITE, &text).is_err());
        assert!(PairingCode::decode(PairingCode::DEVICE, &text[..text.len() - 9]).is_err());
    }

    #[test]
    fn credentials_do_not_reach_a_debug_log() {
        let upstream = Upstream {
            base_url: "http://h/v1".into(),
            others: Vec::new(),
            key: Some("hunter2".into()),
            headers: vec![("authorization".into(), "Bearer hunter2".into())],
        };
        let text = format!("{upstream:?}");
        assert!(text.contains("authorization") && !text.contains("hunter2"));
    }
}
