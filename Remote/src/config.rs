//! What this machine remembers as a Child: its settings, the Parents it
//! trusts, and the pairing code it is waiting for.
//!
//! The files are the interface between the running service and the command
//! line: `dsh-remote pair` writes a code, the service reads it when a Parent
//! knocks. Nothing else has to listen for that.

use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::identity::Fingerprint;
use crate::paths::{StateDir, random_hex};
use crate::proto::{DEFAULT_PORT, Failure, Icon};

const CONFIG_FILE: &str = "config.json";
const PARENTS_FILE: &str = "parents.json";
const PAIRING_FILE: &str = "pairing.json";

/// How long a pairing code stays usable.
pub const PAIRING_LIFETIME: Duration = Duration::from_secs(15 * 60);

/// Settings of this device.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    /// Name shown on the Parent.
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<Icon>,
    /// The address Parents connect to: every network, unless one is named.
    #[serde(default = "default_listen")]
    pub listen: IpAddr,
    #[serde(default = "default_port")]
    pub port: u16,
    /// Every project gets its own folder in here.
    pub projects_root: PathBuf,
    /// Stay awake while plugged in, so the Parent always finds this device.
    /// Working threads keep it awake either way.
    #[serde(default = "yes")]
    pub stay_awake: bool,
    /// The DSH app or command to use, when the automatic choice is wrong.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh: Option<PathBuf>,
}

pub fn default_listen() -> IpAddr {
    Ipv4Addr::UNSPECIFIED.into()
}

fn default_port() -> u16 {
    DEFAULT_PORT
}

fn yes() -> bool {
    true
}

/// Longest name of a computer; it has to fit a sidebar row.
const MAX_NAME: usize = 40;

/// A device name a person typed.
pub fn clean_name(name: &str) -> Result<String> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() || name.chars().count() > MAX_NAME || name.chars().any(is_invisible) {
        bail!(Failure::new("dshRemote/device-name", format!("A device name has 1 to {MAX_NAME} characters")));
    }
    Ok(name)
}

/// A name another machine or the system gave, made fit to be shown.
pub fn shown_name(name: &str) -> String {
    let visible: String = name.chars().filter(|character| !is_invisible(*character)).collect();
    let name = visible.split_whitespace().collect::<Vec<_>>().join(" ");
    let name = name.chars().take(MAX_NAME).collect::<String>();
    if name.trim().is_empty() { "Unnamed computer".to_owned() } else { name.trim().to_owned() }
}

/// Characters that move the cursor or turn the text around it.
fn is_invisible(character: char) -> bool {
    (character.is_control() && !character.is_whitespace())
        || matches!(character, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

impl Config {
    pub fn load(state: &StateDir) -> Result<Option<Self>> {
        state.read_json(CONFIG_FILE)
    }

    pub fn save(&self, state: &StateDir) -> Result<()> {
        state.write_json(CONFIG_FILE, self)
    }
}

/// A Parent this device obeys.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedParent {
    pub fingerprint: Fingerprint,
    pub name: String,
    pub paired_at: u64,
}

/// The trusted Parents, always read from disk so that `dsh-remote unpair`
/// needs no way to talk to the running service.
pub fn parents(state: &StateDir) -> Result<Vec<TrustedParent>> {
    Ok(state.read_json(PARENTS_FILE)?.unwrap_or_default())
}

pub fn is_trusted(state: &StateDir, fingerprint: Fingerprint) -> bool {
    match parents(state) {
        Ok(parents) => parents.iter().any(|parent| parent.fingerprint == fingerprint),
        Err(error) => {
            // An unreadable list must not turn into an open door.
            tracing::error!(error = format!("{error:#}"), "cannot read the trusted devices");
            false
        }
    }
}

fn trust(state: &StateDir, fingerprint: Fingerprint, name: &str) -> Result<()> {
    let mut parents = parents(state)?;
    parents.retain(|parent| parent.fingerprint != fingerprint);
    parents.push(TrustedParent { fingerprint, name: shown_name(name), paired_at: now() });
    state.write_json(PARENTS_FILE, &parents)
}

/// Spend the pairing code, and trust whoever knew it from now on.
pub fn pair(state: &StateDir, secret: &str, fingerprint: Fingerprint, name: &str) -> Result<()> {
    state.exclusively(|| {
        redeem_pairing(state, secret)?;
        trust(state, fingerprint, name)
    })
}

/// Note what a trusted Parent calls itself now. Only [`pair`] adds one: a
/// Parent that was removed a moment ago must not write itself back.
pub fn rename(state: &StateDir, fingerprint: Fingerprint, name: &str) -> Result<()> {
    state.exclusively(|| {
        let mut parents = parents(state)?;
        let Some(known) = parents.iter_mut().find(|parent| parent.fingerprint == fingerprint) else { bail!(not_paired()) };
        let name = shown_name(name);
        if known.name == name {
            return Ok(());
        }
        known.name = name;
        state.write_json(PARENTS_FILE, &parents)
    })
}

/// What a Parent hears that this device does not trust.
pub fn not_paired() -> Failure {
    Failure::new("dshRemote/not-paired", "The device does not know this computer any more. Pair it again")
}

/// Forget one Parent. Returns whether it was known.
pub fn distrust(state: &StateDir, fingerprint: Fingerprint) -> Result<bool> {
    state.exclusively(|| {
        let mut parents = parents(state)?;
        let before = parents.len();
        parents.retain(|parent| parent.fingerprint != fingerprint);
        if parents.len() == before {
            return Ok(false);
        }
        state.write_json(PARENTS_FILE, &parents)?;
        Ok(true)
    })
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Pending {
    /// SHA-256 of the secret: reading this file does not reveal the code.
    digest: String,
    expires_at: u64,
}

/// Replace any earlier pairing code with a new one, and return its secret.
pub fn offer_pairing(state: &StateDir) -> Result<String> {
    let secret = random_hex(16)?;
    let pending = Pending { digest: digest(&secret), expires_at: now() + PAIRING_LIFETIME.as_secs() };
    state.exclusively(|| state.write_json(PAIRING_FILE, &pending))?;
    Ok(secret)
}

/// Spend the pairing code. It works once, and only until it expires. Wrong
/// guesses are not counted: 128 random bits cannot be guessed, and a limit
/// would let any stranger on the network use up a person's code.
fn redeem_pairing(state: &StateDir, secret: &str) -> Result<()> {
    let refused = || Failure::new("dshRemote/pairing-refused", "This code was already used or has expired. Get a new one with: dsh-remote pair");
    let Some(pending) = state.read_json::<Pending>(PAIRING_FILE)? else { bail!(refused()) };
    if now() >= pending.expires_at {
        forget_pairing(state)?;
        bail!(refused());
    }
    if !bool::from(digest(secret).as_bytes().ct_eq(pending.digest.as_bytes())) {
        bail!(refused());
    }
    forget_pairing(state)
}

fn forget_pairing(state: &StateDir) -> Result<()> {
    let path = state.path(PAIRING_FILE);
    match std::fs::remove_file(&path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error).with_context(|| format!("cannot remove {}", path.display())),
        _ => Ok(()),
    }
}

fn digest(secret: &str) -> String {
    data_encoding::HEXLOWER.encode(&Sha256::digest(secret.as_bytes()))
}

/// Seconds since 1970.
pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::identity::Identity;

    fn state() -> (tempfile::TempDir, StateDir) {
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::at(dir.path().join("child")).unwrap();
        (dir, state)
    }

    #[test]
    fn a_pairing_code_works_once() {
        let (_dir, state) = state();
        assert!(redeem_pairing(&state, "anything").is_err());
        let secret = offer_pairing(&state).unwrap();
        let stored = std::fs::read_to_string(state.path(PAIRING_FILE)).unwrap();
        assert!(!stored.contains(&secret), "the file must not hold the secret itself");
        redeem_pairing(&state, &secret).unwrap();
        assert!(redeem_pairing(&state, &secret).is_err());
    }

    #[test]
    fn a_stranger_cannot_use_up_the_code() {
        let (_dir, state) = state();
        let secret = offer_pairing(&state).unwrap();
        for _ in 0..50 {
            assert!(redeem_pairing(&state, "wrong").is_err());
        }
        redeem_pairing(&state, &secret).unwrap();
    }

    #[test]
    fn an_expired_code_is_refused() {
        let (_dir, state) = state();
        let secret = offer_pairing(&state).unwrap();
        let expired = Pending { digest: digest(&secret), expires_at: now() };
        state.write_json(PAIRING_FILE, &expired).unwrap();
        assert!(redeem_pairing(&state, &secret).is_err());
    }

    #[test]
    fn a_removed_parent_cannot_write_itself_back() {
        let (_dir, state) = state();
        let key = Identity::ephemeral().unwrap().fingerprint();
        let secret = offer_pairing(&state).unwrap();
        pair(&state, &secret, key, "Laptop").unwrap();
        rename(&state, key, "Laptop 2").unwrap();
        assert_eq!(parents(&state).unwrap()[0].name, "Laptop 2");
        distrust(&state, key).unwrap();
        assert!(rename(&state, key, "Laptop 3").is_err());
        assert!(pair(&state, &secret, key, "Laptop").is_err(), "the code was spent");
        assert!(parents(&state).unwrap().is_empty());
    }

    #[test]
    fn a_code_pairs_one_of_two_that_use_it_at_once() {
        let (_dir, state) = state();
        let secret = offer_pairing(&state).unwrap();
        let keys: Vec<_> = (0..8).map(|_| Identity::ephemeral().unwrap().fingerprint()).collect();
        let paired = std::thread::scope(|scope| {
            let tries: Vec<_> = keys.iter().map(|key| scope.spawn(|| pair(&state, &secret, *key, "x").is_ok())).collect();
            tries.into_iter().map(|attempt| attempt.join().unwrap()).filter(|paired| *paired).count()
        });
        assert_eq!((paired, parents(&state).unwrap().len()), (1, 1));
    }

    #[test]
    fn a_name_from_another_machine_is_made_harmless() {
        assert_eq!(shown_name("  Laptop \u{1b}[31m\u{202e}\n Mac "), "Laptop [31m Mac");
        assert_eq!(shown_name("\u{7}"), "Unnamed computer");
        assert_eq!(shown_name(&"ü".repeat(60)).chars().count(), 40);
        assert!(clean_name("Studio\u{202e}").is_err() && clean_name("").is_err());
        assert_eq!(clean_name(" Studio  2 ").unwrap(), "Studio 2");
    }

    #[test]
    fn trust_is_kept_per_key_and_can_be_withdrawn() {
        let (_dir, state) = state();
        let (one, two) = (Identity::ephemeral().unwrap().fingerprint(), Identity::ephemeral().unwrap().fingerprint());
        trust(&state, one, "Laptop").unwrap();
        trust(&state, one, "Laptop again").unwrap();
        assert_eq!(parents(&state).unwrap().len(), 1);
        assert!(is_trusted(&state, one) && !is_trusted(&state, two));
        assert!(distrust(&state, one).unwrap());
        assert!(!distrust(&state, one).unwrap());
        assert!(!is_trusted(&state, one));
    }

    #[test]
    fn a_damaged_trust_list_trusts_nobody() {
        let (_dir, state) = state();
        let key = Identity::ephemeral().unwrap().fingerprint();
        trust(&state, key, "Laptop").unwrap();
        std::fs::write(state.path(PARENTS_FILE), b"[{").unwrap();
        assert!(!is_trusted(&state, key));
    }
}
