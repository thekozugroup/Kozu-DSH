//! The encrypted link: TLS 1.3 with both ends pinned, and many streams on top.

use std::collections::HashMap;
use std::io;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::task::{self, Poll, Wake, Waker};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use futures_util::future::poll_fn;
use futures_util::task::AtomicWaker;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, WebPkiSupportedAlgorithms, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::{DigitallySignedStruct, DistinguishedName, SignatureScheme};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_rustls::server::TlsStream;
use tokio_util::compat::{Compat, FuturesAsyncReadCompatExt, TokioAsyncReadCompatExt};

use crate::identity::{Fingerprint, Identity, SERVER_NAME};

const ALPN: &[u8] = b"dsh-remote/1";
/// Phones speak plain HTTP inside.
const PHONE_ALPN: &[u8] = b"http/1.1";
/// A peer that has not finished the handshake by now is not going to.
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Streams one peer may hold open at once.
const MAX_STREAMS: usize = 1024;
/// How long the last words of an ending link may take to leave.
const FLUSH: Duration = Duration::from_millis(200);
/// Bytes one connection may have in flight towards us across all streams.
const MAX_WINDOW: usize = 512 * 1024 * 1024;

/// One logical stream on a link. Its halves may belong to different tasks.
///
/// While its queue is full, a yamux stream remembers one waker for both
/// directions: a task that looks for the answer would take the place of the one
/// that still writes the question, which then sleeps for good. So news about
/// either direction wakes both here.
pub struct Stream {
    inner: Compat<yamux::Stream>,
    waiting: Arc<Waiting>,
}

#[derive(Default)]
struct Waiting {
    reader: AtomicWaker,
    writer: AtomicWaker,
}

impl Wake for Waiting {
    fn wake(self: Arc<Self>) {
        self.wake_by_ref();
    }

    fn wake_by_ref(self: &Arc<Self>) {
        self.reader.wake();
        self.writer.wake();
    }
}

impl Stream {
    fn new(stream: yamux::Stream) -> Self {
        Self { inner: stream.compat(), waiting: Arc::default() }
    }

    fn write<T>(
        mut self: Pin<&mut Self>,
        cx: &task::Context<'_>,
        poll: impl FnOnce(Pin<&mut Compat<yamux::Stream>>, &mut task::Context<'_>) -> Poll<T>,
    ) -> Poll<T> {
        self.waiting.writer.register(cx.waker());
        let both = Waker::from(self.waiting.clone());
        poll(Pin::new(&mut self.inner), &mut task::Context::from_waker(&both))
    }
}

impl AsyncRead for Stream {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut task::Context<'_>, buffer: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        self.waiting.reader.register(cx.waker());
        let both = Waker::from(self.waiting.clone());
        Pin::new(&mut self.inner).poll_read(&mut task::Context::from_waker(&both), buffer)
    }
}

impl AsyncWrite for Stream {
    fn poll_write(self: Pin<&mut Self>, cx: &mut task::Context<'_>, bytes: &[u8]) -> Poll<io::Result<usize>> {
        self.write(cx, |stream, cx| stream.poll_write(cx, bytes))
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut task::Context<'_>) -> Poll<io::Result<()>> {
        self.write(cx, |stream, cx| stream.poll_flush(cx))
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut task::Context<'_>) -> Poll<io::Result<()>> {
        self.write(cx, |stream, cx| stream.poll_shutdown(cx))
    }
}

/// Bounds how many connections may be on their way in: one that stays silent
/// must not keep the next one out.
#[derive(Clone)]
pub struct Door {
    inside: Arc<Mutex<HashMap<IpAddr, usize>>>,
    total: usize,
    per_address: usize,
}

impl Door {
    pub fn new(total: usize, per_address: usize) -> Self {
        Self { inside: Arc::default(), total, per_address }
    }

    /// A place for one connection, for as long as the result lives.
    pub fn enter(&self, address: IpAddr) -> Option<Place> {
        let mut inside = self.inside.lock().unwrap_or_else(PoisonError::into_inner);
        if inside.values().sum::<usize>() >= self.total {
            return None;
        }
        let count = inside.entry(address).or_default();
        if *count >= self.per_address {
            return None;
        }
        *count += 1;
        Some(Place { door: self.clone(), address })
    }
}

/// One place behind a [`Door`], free again once this is dropped.
pub struct Place {
    door: Door,
    address: IpAddr,
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut inside = self.door.inside.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(count) = inside.get_mut(&self.address) {
            *count -= 1;
            if *count == 0 {
                inside.remove(&self.address);
            }
        }
    }
}

fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::aws_lc_rs::default_provider())
}

/// Accept the one server certificate that was exchanged while pairing.
#[derive(Debug)]
struct PinnedServer {
    expected: Fingerprint,
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for PinnedServer {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let actual = Fingerprint::of(end_entity);
        if bool::from(actual.as_bytes().ct_eq(self.expected.as_bytes())) {
            return Ok(ServerCertVerified::assertion());
        }
        Err(rustls::Error::General("this is not the device that was paired".into()))
    }

    fn verify_tls12_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

/// Require a client certificate and proof of its key, and leave the decision
/// about *which* clients are allowed to the caller: a new Parent has to reach
/// the pairing step before its fingerprint can be known.
#[derive(Debug)]
struct AnyKeyHolder {
    algorithms: WebPkiSupportedAlgorithms,
}

impl ClientCertVerifier for AnyKeyHolder {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }

    fn verify_client_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        Ok(ClientCertVerified::assertion())
    }

    fn verify_tls12_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

/// Accepts links on a listening machine.
#[derive(Clone)]
pub struct Acceptor {
    tls: tokio_rustls::TlsAcceptor,
    alpn: &'static [u8],
}

impl Acceptor {
    pub fn new(identity: &Identity) -> Result<Self> {
        Self::speaking(ALPN, identity)
    }

    /// For [`greet`](Self::greet).
    pub fn phones(identity: &Identity) -> Result<Self> {
        Self::speaking(PHONE_ALPN, identity)
    }

    fn speaking(alpn: &'static [u8], identity: &Identity) -> Result<Self> {
        let provider = provider();
        let verifier = AnyKeyHolder { algorithms: provider.signature_verification_algorithms };
        let mut config = rustls::ServerConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])?
            .with_client_cert_verifier(Arc::new(verifier))
            .with_single_cert(vec![identity.certificate()], identity.key())?;
        config.alpn_protocols = vec![alpn.to_vec()];
        // Resumption would let a session outlive the unpairing of its key.
        config.session_storage = Arc::new(rustls::server::NoServerSessionStorage {});
        config.send_tls13_tickets = 0;
        Ok(Self { tls: tokio_rustls::TlsAcceptor::from(Arc::new(config)), alpn })
    }

    /// Finish the handshake and report which key the peer proved it holds.
    pub async fn accept(&self, socket: TcpStream) -> Result<(Fingerprint, Link)> {
        let (fingerprint, tls) = self.greet(socket).await?;
        Ok((fingerprint, Link::start(tls, yamux::Mode::Server)))
    }

    /// The same without a link on top.
    pub async fn greet(&self, socket: TcpStream) -> Result<(Fingerprint, TlsStream<TcpStream>)> {
        tune(&socket);
        let tls = tokio::time::timeout(HANDSHAKE_TIMEOUT, self.tls.accept(socket)).await.context("the handshake timed out")??;
        let connection = tls.get_ref().1;
        if connection.alpn_protocol() != Some(self.alpn) {
            bail!("the peer speaks another protocol");
        }
        let fingerprint = connection.peer_certificates().and_then(|chain| chain.first()).map(Fingerprint::of).context("the peer sent no certificate")?;
        Ok((fingerprint, tls))
    }
}

/// Open a link to a listening machine, refusing any key but `expected`.
pub async fn connect(identity: &Identity, expected: Fingerprint, socket: TcpStream) -> Result<Link> {
    Ok(Link::start(knock(identity, expected, ALPN, socket).await?, yamux::Mode::Client))
}

async fn knock(identity: &Identity, expected: Fingerprint, alpn: &[u8], socket: TcpStream) -> Result<tokio_rustls::client::TlsStream<TcpStream>> {
    tune(&socket);
    let provider = provider();
    let verifier = PinnedServer { expected, algorithms: provider.signature_verification_algorithms };
    let mut config = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_client_auth_cert(vec![identity.certificate()], identity.key())?;
    config.alpn_protocols = vec![alpn.to_vec()];
    config.resumption = rustls::client::Resumption::disabled();
    let name = ServerName::try_from(SERVER_NAME)?;
    let connector = tokio_rustls::TlsConnector::from(Arc::new(config));
    let tls = tokio::time::timeout(HANDSHAKE_TIMEOUT, connector.connect(name, socket)).await.context("the handshake timed out")??;
    if tls.get_ref().1.alpn_protocol() != Some(alpn) {
        bail!("the peer speaks another protocol");
    }
    Ok(tls)
}

/// What a phone does.
#[cfg(test)]
pub async fn call(identity: &Identity, expected: Fingerprint, address: &str) -> Result<tokio_rustls::client::TlsStream<TcpStream>> {
    knock(identity, expected, PHONE_ALPN, TcpStream::connect(address).await?).await
}

fn tune(socket: &TcpStream) {
    // Token streams are many tiny writes; waiting to batch them is visible.
    if let Err(error) = socket.set_nodelay(true) {
        tracing::debug!(%error, "cannot disable Nagle's algorithm");
    }
}

type OpenRequest = oneshot::Sender<Result<Stream>>;

/// A live connection. Either side opens streams. Dropping it ends every one of
/// them at once, on this side even if the peer has gone silent.
pub struct Link {
    open: mpsc::Sender<OpenRequest>,
    inbound: mpsc::Receiver<Stream>,
    closed: watch::Receiver<bool>,
}

/// Opens streams on a [`Link`] from any task.
#[derive(Clone)]
pub struct Opener {
    open: mpsc::Sender<OpenRequest>,
    closed: watch::Receiver<bool>,
}

impl Link {
    fn start<T>(io: T, mode: yamux::Mode) -> Self
    where
        T: AsyncRead + AsyncWrite + Send + Unpin + 'static,
    {
        let mut config = yamux::Config::default();
        config.set_max_num_streams(MAX_STREAMS);
        config.set_max_connection_receive_window(Some(MAX_WINDOW));
        let connection = yamux::Connection::new(io.compat(), config, mode);
        let (open, requests) = mpsc::channel(64);
        let (accepted, inbound) = mpsc::channel(64);
        let (done, closed) = watch::channel(false);
        tokio::spawn(async move {
            drive(connection, requests, accepted).await;
            let _ = done.send(true);
        });
        Self { open, inbound, closed }
    }

    /// The next stream the peer opened, or `None` once the link is gone.
    pub async fn accept(&mut self) -> Option<Stream> {
        self.inbound.recv().await
    }

    pub fn opener(&self) -> Opener {
        Opener { open: self.open.clone(), closed: self.closed.clone() }
    }
}

impl Opener {
    pub async fn open(&self) -> Result<Stream> {
        let (reply, stream) = oneshot::channel();
        self.open.send(reply).await.ok().context("the link is closed")?;
        stream.await.ok().context("the link is closed")?
    }

    /// Resolve once the link is gone.
    pub async fn closed(&self) {
        let mut closed = self.closed.clone();
        let _ = closed.wait_for(|closed| *closed).await;
    }

    pub fn is_closed(&self) -> bool {
        *self.closed.borrow()
    }

    pub fn same_link(&self, other: &Self) -> bool {
        self.open.same_channel(&other.open)
    }
}

/// yamux moves bytes only while the connection is polled, so one task owns it.
async fn drive<T>(mut connection: yamux::Connection<T>, mut requests: mpsc::Receiver<OpenRequest>, accepted: mpsc::Sender<Stream>)
where
    T: futures_util::io::AsyncRead + futures_util::io::AsyncWrite + Unpin,
{
    enum Next {
        Inbound(yamux::Stream),
        Closed,
    }
    let mut opening: Option<OpenRequest> = None;
    loop {
        let moving = poll_fn(|cx| {
            loop {
                if opening.is_none()
                    && let Poll::Ready(request) = requests.poll_recv(cx)
                {
                    opening = request;
                }
                let Some(request) = opening.take() else { break };
                match connection.poll_new_outbound(cx) {
                    Poll::Ready(stream) => {
                        let _ = request.send(stream.map(Stream::new).map_err(Into::into));
                    }
                    Poll::Pending => {
                        opening = Some(request);
                        break;
                    }
                }
            }
            match connection.poll_next_inbound(cx) {
                Poll::Ready(Some(Ok(stream))) => Poll::Ready(Next::Inbound(stream)),
                Poll::Ready(Some(Err(error))) => {
                    tracing::debug!(%error, "link ended");
                    Poll::Ready(Next::Closed)
                }
                Poll::Ready(None) => Poll::Ready(Next::Closed),
                Poll::Pending => Poll::Pending,
            }
        });
        let next = tokio::select! {
            next = moving => next,
            // The link was dropped, whoever still holds an opener.
            () = accepted.closed() => Next::Closed,
        };
        match next {
            // A full queue means nobody is serving this peer; refuse the stream
            // rather than stop polling, which would freeze every other stream.
            Next::Inbound(stream) => {
                if accepted.try_send(Stream::new(stream)).is_err() {
                    tracing::warn!("dropped an inbound stream: the peer opened too many at once");
                }
            }
            Next::Closed => break,
        }
    }
    // What was written just before the end still goes out. Then the connection is
    // dropped, not closed: closing waits for the peer, and with a peer that fell
    // silent, every reader and writer of every stream would wait as well.
    let flushing = poll_fn(|cx| {
        while let Poll::Ready(next) = connection.poll_next_inbound(cx) {
            if !matches!(next, Some(Ok(_))) {
                return Poll::Ready(());
            }
        }
        Poll::Pending
    });
    let _ = tokio::time::timeout(FLUSH, flushing).await;
    drop(connection);
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
pub mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    pub async fn pair(client: &Identity, server: &Identity, expected: Fingerprint) -> (Result<Link>, Result<(Fingerprint, Link)>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let acceptor = Acceptor::new(server).unwrap();
        let accepting = async { acceptor.accept(listener.accept().await.unwrap().0).await };
        let connecting = async { connect(client, expected, TcpStream::connect(address).await.unwrap()).await };
        tokio::join!(connecting, accepting)
    }

    #[tokio::test]
    async fn both_ends_learn_who_they_talk_to_and_can_open_streams() {
        let (client, server) = (Identity::ephemeral().unwrap(), Identity::ephemeral().unwrap());
        let (near, far) = pair(&client, &server, server.fingerprint()).await;
        let (mut near, (seen, mut far)) = (near.unwrap(), far.unwrap());
        assert_eq!(seen, client.fingerprint());

        let mut out = near.opener().open().await.unwrap();
        out.write_all(b"down").await.unwrap();
        out.shutdown().await.unwrap();
        let mut text = String::new();
        far.accept().await.unwrap().read_to_string(&mut text).await.unwrap();
        assert_eq!(text, "down");

        let mut back = far.opener().open().await.unwrap();
        back.write_all(b"up").await.unwrap();
        back.shutdown().await.unwrap();
        text.clear();
        near.accept().await.unwrap().read_to_string(&mut text).await.unwrap();
        assert_eq!(text, "up");
    }

    #[tokio::test]
    async fn a_device_with_another_key_is_refused() {
        let (client, server) = (Identity::ephemeral().unwrap(), Identity::ephemeral().unwrap());
        let other = Identity::ephemeral().unwrap().fingerprint();
        let (near, _far) = pair(&client, &server, other).await;
        let error = format!("{:#}", near.err().unwrap());
        assert!(error.contains("not the device that was paired"), "{error}");
    }

    #[tokio::test]
    async fn dropping_one_end_closes_the_other() {
        let (client, server) = (Identity::ephemeral().unwrap(), Identity::ephemeral().unwrap());
        let (near, far) = pair(&client, &server, server.fingerprint()).await;
        let (near, (_, mut far)) = (near.unwrap(), far.unwrap());
        let opener = far.opener();
        drop(near);
        assert!(tokio::time::timeout(Duration::from_secs(5), far.accept()).await.unwrap().is_none());
        tokio::time::timeout(Duration::from_secs(5), opener.closed()).await.unwrap();
        assert!(opener.open().await.is_err());
    }

    #[tokio::test]
    async fn giving_up_a_silent_peer_ends_every_stream() {
        let (client, server) = (Identity::ephemeral().unwrap(), Identity::ephemeral().unwrap());
        // The far side stands behind a cable that is cut while both ends live on.
        let ((near, cable), (_, mut far)) = through_a_cable(&client, &server).await;
        let opener = near.opener();
        let mut stream = opener.open().await.unwrap();
        stream.write_all(b"question").await.unwrap();
        let mut heard = [0u8; 8];
        far.accept().await.unwrap().read_exact(&mut heard).await.unwrap();
        cable.cancel();

        let waiting = tokio::spawn(async move { stream.read_u8().await });
        let mut filling = opener.open().await.unwrap();
        let writing = tokio::spawn(async move { filling.write_all(&vec![7u8; 8 * 1024 * 1024]).await });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!waiting.is_finished() && !writing.is_finished(), "nothing tells them yet");
        drop(near);
        let ended = async { (waiting.await.unwrap(), writing.await.unwrap(), opener.closed().await) };
        let (read, written, ()) = tokio::time::timeout(Duration::from_secs(1), ended).await.expect("a stream still waits");
        assert!(read.is_err() && written.is_err());
        assert!(opener.open().await.is_err(), "an opener does not keep the link");
    }

    #[tokio::test]
    async fn a_task_that_waits_for_the_answer_does_not_stop_the_one_that_asks() {
        const SIZE: usize = 8 * 1024 * 1024;
        let (client, server) = (Identity::ephemeral().unwrap(), Identity::ephemeral().unwrap());
        let (near, far) = pair(&client, &server, server.fingerprint()).await;
        let (near, (_, mut far)) = (near.unwrap(), far.unwrap());
        let (mut read, mut write) = tokio::io::split(near.opener().open().await.unwrap());
        let asking = tokio::spawn(async move {
            write.write_all(&vec![7u8; SIZE]).await.unwrap();
            write
        });
        // This one has more to do than to wait, so it looks again and again.
        let waiting = tokio::spawn(async move {
            loop {
                tokio::select! {
                    answer = read.read_u8() => return answer.unwrap(),
                    () = tokio::task::yield_now() => {}
                }
            }
        });
        let mut stream = far.accept().await.unwrap();
        let mut asked = vec![0u8; SIZE];
        tokio::time::timeout(Duration::from_secs(10), stream.read_exact(&mut asked)).await.expect("the asking stopped").unwrap();
        stream.write_u8(1).await.unwrap();
        assert_eq!(waiting.await.unwrap(), 1);
        drop(asking.await.unwrap());
    }

    #[tokio::test]
    async fn the_last_words_of_a_link_arrive() {
        let (client, server) = (Identity::ephemeral().unwrap(), Identity::ephemeral().unwrap());
        for _ in 0..20 {
            let (near, far) = pair(&client, &server, server.fingerprint()).await;
            let (near, (_, mut far)) = (near.unwrap(), far.unwrap());
            let mut stream = near.opener().open().await.unwrap();
            stream.write_all(b"goodbye").await.unwrap();
            drop(near);
            let mut heard = [0u8; 7];
            far.accept().await.unwrap().read_exact(&mut heard).await.unwrap();
            assert_eq!(&heard, b"goodbye");
        }
    }

    /// Two linked ends whose bytes stop, without any sign, once the token is cancelled.
    async fn through_a_cable(client: &Identity, server: &Identity) -> ((Link, tokio_util::sync::CancellationToken), (Fingerprint, Link)) {
        let (outside, inside) = (TcpListener::bind("127.0.0.1:0").await.unwrap(), TcpListener::bind("127.0.0.1:0").await.unwrap());
        let (front, back) = (outside.local_addr().unwrap(), inside.local_addr().unwrap());
        let cut = tokio_util::sync::CancellationToken::new();
        let cable = cut.clone();
        tokio::spawn(async move {
            let mut near = outside.accept().await.unwrap().0;
            let mut far = TcpStream::connect(back).await.unwrap();
            tokio::select! {
                _ = tokio::io::copy_bidirectional(&mut near, &mut far) => {}
                () = cable.cancelled() => {}
            }
            // Both sockets stay open, and nobody reads them any more.
            std::future::pending::<()>().await;
        });
        let acceptor = Acceptor::new(server).unwrap();
        let accepting = async { acceptor.accept(inside.accept().await.unwrap().0).await.unwrap() };
        let connecting = async { connect(client, server.fingerprint(), TcpStream::connect(front).await.unwrap()).await.unwrap() };
        let (near, far) = tokio::join!(connecting, accepting);
        ((near, cut), far)
    }

    #[test]
    fn one_address_cannot_take_every_place() {
        let door = Door::new(3, 2);
        let (one, two) = (IpAddr::from([10, 0, 0, 1]), IpAddr::from([10, 0, 0, 2]));
        let (first, second) = (door.enter(one).unwrap(), door.enter(one).unwrap());
        assert!(door.enter(one).is_none());
        let third = door.enter(two).unwrap();
        assert!(door.enter(two).is_none(), "every place is taken");
        drop(first);
        assert!(door.enter(two).is_some());
        drop((second, third));
        assert!(door.inside.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_slow_stream_does_not_block_the_others() {
        let (client, server) = (Identity::ephemeral().unwrap(), Identity::ephemeral().unwrap());
        let (near, far) = pair(&client, &server, server.fingerprint()).await;
        let (near, (_, mut far)) = (near.unwrap(), far.unwrap());
        let mut stuck = near.opener().open().await.unwrap();
        let flood = tokio::spawn(async move { stuck.write_all(&vec![7u8; 8 * 1024 * 1024]).await });
        let _unread = far.accept().await.unwrap();
        let mut quick = near.opener().open().await.unwrap();
        quick.write_all(b"ping").await.unwrap();
        let mut served = far.accept().await.unwrap();
        let mut bytes = [0u8; 4];
        tokio::time::timeout(Duration::from_secs(5), served.read_exact(&mut bytes)).await.unwrap().unwrap();
        assert_eq!(&bytes, b"ping");
        assert!(!flood.is_finished(), "the unread stream is still waiting");
        flood.abort();
    }
}
