//! This machine's long-lived key, and the fingerprint other machines pin.
//!
//! There is no certificate authority. Each machine makes one self-signed
//! certificate, and pairing exchanges the SHA-256 of that certificate. From
//! then on a connection is accepted only from the exact key that was paired.

use std::fmt;
use std::path::Path;
use std::str::FromStr;

use anyhow::{Context, Result, bail};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::paths::{StateDir, write_private};

const KEY_FILE: &str = "identity.key.pem";
const CERT_FILE: &str = "identity.cert.pem";

/// How many digits of a [`Fingerprint`] name it in a command.
const MARK: usize = 12;

/// SHA-256 of a peer's certificate: the only thing that identifies a machine.
#[derive(Clone, Copy, Eq, Hash, PartialEq)]
pub struct Fingerprint([u8; 32]);

impl Fingerprint {
    pub fn of(certificate: &CertificateDer<'_>) -> Self {
        Self(Sha256::digest(certificate.as_ref()).into())
    }

    /// Enough of it to tell a few machines apart, for a person to type.
    pub fn mark(self) -> String {
        self.to_string()[..MARK].to_owned()
    }

    /// Whether `text` is its [`mark`](Self::mark), or more of it.
    pub fn begins_with(self, text: &str) -> bool {
        text.len() >= MARK && self.to_string().starts_with(&text.to_ascii_lowercase())
    }

    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    /// Short name for one device among a person's own. Trust is never decided
    /// by it; that takes the whole fingerprint.
    pub fn id(&self) -> String {
        self.to_string()[..16].to_owned()
    }
}

impl fmt::Display for Fingerprint {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&data_encoding::HEXLOWER.encode(&self.0))
    }
}

impl fmt::Debug for Fingerprint {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "Fingerprint({self})")
    }
}

impl FromStr for Fingerprint {
    type Err = anyhow::Error;

    fn from_str(text: &str) -> Result<Self> {
        let bytes = data_encoding::HEXLOWER_PERMISSIVE.decode(text.as_bytes()).context("a fingerprint is 64 hexadecimal characters")?;
        match <[u8; 32]>::try_from(bytes) {
            Ok(bytes) => Ok(Self(bytes)),
            Err(_) => bail!("a fingerprint is 64 hexadecimal characters"),
        }
    }
}

impl Serialize for Fingerprint {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Fingerprint {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer)?.parse().map_err(serde::de::Error::custom)
    }
}

/// This machine's certificate and private key.
pub struct Identity {
    certificate: CertificateDer<'static>,
    key: PrivateKeyDer<'static>,
    fingerprint: Fingerprint,
}

/// Whether a fingerprint is that of this very machine, in the role that keeps
/// its state in `folder`.
pub fn is_own(folder: &Path, fingerprint: Fingerprint) -> bool {
    CertificateDer::from_pem_file(folder.join(CERT_FILE)).is_ok_and(|certificate| Fingerprint::of(&certificate) == fingerprint)
}

impl Identity {
    /// Load the identity in `state`, creating it on first use.
    pub fn load_or_create(state: &StateDir) -> Result<Self> {
        let (key_path, cert_path) = (state.path(KEY_FILE), state.path(CERT_FILE));
        if key_path.exists() != cert_path.exists() {
            bail!("{} holds only half of an identity; restore the missing file, or remove both to start over and pair again", state.root().display());
        }
        if !key_path.exists() {
            let (key, certificate) = generate()?;
            write_private(&key_path, key.as_bytes())?;
            write_private(&cert_path, certificate.as_bytes())?;
        }
        let certificate = CertificateDer::from_pem_file(&cert_path).with_context(|| format!("{} is not a certificate", cert_path.display()))?;
        let key = PrivateKeyDer::from_pem_file(&key_path).with_context(|| format!("{} is not a private key", key_path.display()))?;
        Ok(Self::new(certificate, key))
    }

    /// An identity that is never written to disk.
    pub fn ephemeral() -> Result<Self> {
        let (key, certificate) = generate()?;
        Ok(Self::new(CertificateDer::from_pem_slice(certificate.as_bytes())?, PrivateKeyDer::from_pem_slice(key.as_bytes())?))
    }

    fn new(certificate: CertificateDer<'static>, key: PrivateKeyDer<'static>) -> Self {
        let fingerprint = Fingerprint::of(&certificate);
        Self { certificate, key, fingerprint }
    }

    pub fn fingerprint(&self) -> Fingerprint {
        self.fingerprint
    }

    pub(crate) fn certificate(&self) -> CertificateDer<'static> {
        self.certificate.clone()
    }

    pub(crate) fn key(&self) -> PrivateKeyDer<'static> {
        self.key.clone_key()
    }
}

/// A new key and self-signed certificate, both as PEM. Expiry is far away on
/// purpose: trust ends by unpairing, not by a date nobody is watching.
fn generate() -> Result<(String, String)> {
    let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)?;
    let mut params = rcgen::CertificateParams::new(vec![SERVER_NAME.to_owned()])?;
    params.distinguished_name.push(rcgen::DnType::CommonName, SERVER_NAME);
    params.not_before = rcgen::date_time_ymd(2020, 1, 1);
    params.not_after = rcgen::date_time_ymd(2120, 1, 1);
    let certificate = params.self_signed(&key)?;
    Ok((key.serialize_pem(), certificate.pem()))
}

/// Fixed TLS server name; identity comes from the pinned fingerprint instead.
pub(crate) const SERVER_NAME: &str = "dsh-remote.invalid";

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn an_identity_survives_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::at(dir.path().join("child")).unwrap();
        let first = Identity::load_or_create(&state).unwrap().fingerprint();
        let second = Identity::load_or_create(&state).unwrap().fingerprint();
        assert_eq!(first, second);
        assert_ne!(first, Identity::ephemeral().unwrap().fingerprint());
    }

    #[test]
    fn half_an_identity_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::at(dir.path().join("child")).unwrap();
        Identity::load_or_create(&state).unwrap();
        std::fs::remove_file(state.path(CERT_FILE)).unwrap();
        assert!(Identity::load_or_create(&state).is_err());
    }

    #[test]
    fn fingerprints_round_trip() {
        let fingerprint = Identity::ephemeral().unwrap().fingerprint();
        assert_eq!(fingerprint.to_string().parse::<Fingerprint>().unwrap(), fingerprint);
        assert!("abcd".parse::<Fingerprint>().is_err());
        assert!("zz".repeat(32).parse::<Fingerprint>().is_err());
        assert!(fingerprint.begins_with(&fingerprint.mark()) && fingerprint.begins_with(&fingerprint.to_string().to_uppercase()));
        assert!(!fingerprint.begins_with("") && !fingerprint.begins_with(&fingerprint.mark()[1..]));
    }
}
