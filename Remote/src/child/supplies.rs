//! What the Parents gave this device: their AI providers, and the rules their
//! person wrote for every agent. It can include keys, so none of it outlives
//! the trust in the Parent it came from.

use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config;
use crate::identity::Fingerprint;
use crate::paths::StateDir;
use crate::proto::{Loan, Models, Provider, Route, Rules, Upstream};

const FILE: &str = "supplies.json";

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Supply {
    parent: Fingerprint,
    #[serde(default)]
    models: Models,
    #[serde(default)]
    rules: Rules,
}

/// One provider as the DSH here sees it, and everyone who can supply it.
#[derive(Clone, Debug, PartialEq)]
pub struct Offer {
    /// Without address or credentials: those differ from source to source.
    pub provider: Provider,
    /// Best first.
    pub sources: Vec<Source>,
}

/// One Parent's way to a provider.
#[derive(Clone, Debug, PartialEq)]
pub struct Source {
    pub parent: Fingerprint,
    pub route: Route,
    pub upstream: Option<Upstream>,
    pub loan: Option<Loan>,
}

impl Offer {
    /// The provider this device can always reach by itself, if there is one.
    pub fn direct(&self) -> Option<&Upstream> {
        self.sources.iter().find(|source| source.route == Route::Direct).and_then(|source| source.upstream.as_ref())
    }
}

/// Everything supplied, with the newest change last.
#[derive(Default)]
pub struct Supplies {
    list: Vec<Supply>,
    /// Whether the file still says something else.
    unsaved: bool,
}

impl Supplies {
    /// What was saved. Every Parent sends its part again when it connects, so
    /// a damaged file costs little.
    pub fn load(state: &StateDir) -> Self {
        let list = state.read_json(FILE).unwrap_or_else(|error| {
            tracing::warn!(error = format!("{error:#}"), "starting without the providers of an earlier run");
            None
        });
        Self { list: list.unwrap_or_default(), unsaved: false }
    }

    /// Write the file, unless it is current.
    pub fn save(&mut self, state: &StateDir) -> Result<()> {
        if self.unsaved {
            state.write_json(FILE, &self.list)?;
            self.unsaved = false;
        }
        Ok(())
    }

    pub fn set_models(&mut self, parent: Fingerprint, models: Models) {
        self.set(parent, |supply| supply.models = models);
    }

    pub fn set_rules(&mut self, parent: Fingerprint, rules: Rules) {
        self.set(parent, |supply| supply.rules = rules);
    }

    /// Only news moves a Parent to the end. Otherwise two that connect in turn
    /// would make DSH load the providers again each time. A loan is no news: it
    /// is renewed all the time, and says nothing about what the person wants.
    fn set(&mut self, parent: Fingerprint, change: impl FnOnce(&mut Supply)) {
        let place = self.list.iter().position(|supply| supply.parent == parent);
        let known = place.map(|place| self.list[place].clone());
        let mut supply = known.clone().unwrap_or(Supply { parent, models: Models::default(), rules: Rules::default() });
        change(&mut supply);
        self.unsaved |= known.as_ref() != Some(&supply);
        match place {
            Some(place) if known.map(without_loans) == Some(without_loans(supply.clone())) => self.list[place] = supply,
            _ => {
                self.list.retain(|known| known.parent != parent);
                self.list.push(supply);
            }
        }
    }

    /// Forget every Parent that is not in `trusted`.
    pub fn keep_only(&mut self, trusted: &[config::TrustedParent]) {
        let before = self.list.len();
        self.list.retain(|supply| trusted.iter().any(|parent| parent.fingerprint == supply.parent));
        self.unsaved |= self.list.len() != before;
    }

    /// What the Parent with the newest change chose.
    pub fn choices(&self) -> serde_json::Map<String, Value> {
        self.list.last().map(|supply| supply.models.choices.clone()).unwrap_or_default()
    }

    /// The providers of all Parents. The newest description of each one counts.
    /// Another Parent joins in if it means the same service, and may add models.
    pub fn offers(&self) -> Vec<Offer> {
        let mut offers: Vec<Offer> = Vec::new();
        for supply in self.list.iter().rev() {
            for provider in &supply.models.providers {
                let source = Source { parent: supply.parent, route: provider.route, upstream: provider.upstream.clone(), loan: provider.loan.clone() };
                match offers.iter_mut().find(|offer| offer.provider.id == provider.id) {
                    None => offers.push(Offer { provider: Provider { upstream: None, loan: None, ..provider.clone() }, sources: vec![source] }),
                    Some(offer) if is_same_service(&offer.provider, provider) => {
                        add_models(&mut offer.provider, provider);
                        offer.sources.push(source);
                    }
                    Some(_) => {}
                }
            }
        }
        offers
    }

    /// The newest rules there are.
    pub fn rules(&self) -> Rules {
        let newest = |part: fn(&Rules) -> &Option<String>| self.list.iter().rev().find_map(|supply| part(&supply.rules).clone());
        Rules { policy: newest(|rules| &rules.policy), instructions: newest(|rules| &rules.instructions) }
    }
}

/// Forget what untrusted Parents supplied while no service is there to do it.
pub fn clean_up(state: &StateDir) -> Result<()> {
    let mut supplies = Supplies::load(state);
    supplies.keep_only(&config::parents(state)?);
    supplies.save(state)
}

/// Delete everything supplied.
pub fn delete(state: &StateDir) -> Result<()> {
    match std::fs::remove_file(state.path(FILE)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

fn without_loans(mut supply: Supply) -> Supply {
    for provider in &mut supply.models.providers {
        provider.loan = None;
    }
    supply
}

/// Whether a request made for one of them makes sense to the other.
fn is_same_service(one: &Provider, other: &Provider) -> bool {
    one.adapter == other.adapter && one.host == other.host && one.profile.get("api") == other.profile.get("api")
}

fn add_models(offered: &mut Provider, other: &Provider) {
    let (Some(Value::Array(models)), Some(Value::Array(more))) = (offered.profile.get_mut("models"), other.profile.get("models")) else { return };
    for model in more {
        if !models.iter().any(|known| known.get("id") == model.get("id")) {
            models.push(model.clone());
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::identity::Identity;
    use serde_json::json;

    fn key() -> Fingerprint {
        Identity::ephemeral().unwrap().fingerprint()
    }

    fn models(providers: Value) -> Models {
        serde_json::from_value(json!({ "providers": providers })).unwrap()
    }

    fn provider(id: &str, host: &str, names: &[&str]) -> Value {
        let list: Vec<_> = names.iter().map(|name| json!({ "id": name })).collect();
        json!({ "id": id, "host": host, "profile": { "api": "openai-responses", "models": list } })
    }

    fn names(offer: &Offer) -> Vec<&str> {
        offer.provider.profile["models"].as_array().unwrap().iter().map(|model| model["id"].as_str().unwrap()).collect()
    }

    #[test]
    fn two_parents_supply_the_same_provider_together() {
        let (desktop, laptop) = (key(), key());
        let mut supplies = Supplies::default();
        supplies.set_models(desktop, models(json!([provider("gateway", "h", &["a", "b"]), provider("own", "h2", &["x"])])));
        supplies.set_models(laptop, models(json!([provider("gateway", "h", &["b", "c"])])));
        let offers = supplies.offers();
        assert_eq!(offers.iter().map(|offer| offer.provider.id.as_str()).collect::<Vec<_>>(), ["gateway", "own"]);
        assert_eq!(names(&offers[0]), ["b", "c", "a"]);
        assert_eq!(offers[0].sources.iter().map(|source| source.parent).collect::<Vec<_>>(), [laptop, desktop]);
        assert_eq!(offers[1].sources.len(), 1);
    }

    #[test]
    fn the_newest_choice_counts() {
        let (desktop, laptop) = (key(), key());
        let mut supplies = Supplies::default();
        assert!(supplies.choices().is_empty());
        let choose = |model: &str| serde_json::from_value(json!({ "providers": [], "choices": { "agent-default-model": { "model": model } } })).unwrap();
        supplies.set_models(desktop, choose("a"));
        supplies.set_models(laptop, choose("b"));
        supplies.set_models(desktop, choose("a"));
        assert_eq!(supplies.choices()["agent-default-model"]["model"], "b");
        supplies.set_models(desktop, choose("c"));
        assert_eq!(supplies.choices()["agent-default-model"]["model"], "c");
    }

    #[test]
    fn a_name_that_means_another_service_is_not_mixed_in() {
        let (desktop, laptop) = (key(), key());
        let mut supplies = Supplies::default();
        supplies.set_models(desktop, models(json!([provider("gateway", "one", &["a"])])));
        supplies.set_models(laptop, models(json!([provider("gateway", "two", &["b"])])));
        let offers = supplies.offers();
        assert_eq!((offers.len(), offers[0].sources.len(), names(&offers[0])), (1, 1, vec!["b"]));
        assert_eq!(offers[0].sources[0].parent, laptop);
    }

    #[test]
    fn repeating_the_same_changes_nothing() {
        let (desktop, laptop) = (key(), key());
        let mut supplies = Supplies::default();
        let list = models(json!([provider("gateway", "h", &["a"])]));
        supplies.set_models(desktop, list.clone());
        supplies.set_models(laptop, list.clone());
        let before = supplies.offers();
        supplies.set_models(desktop, list);
        assert_eq!(supplies.offers(), before);
        assert_eq!(before[0].sources[0].parent, laptop);
        let rules = |text: &str| Rules { policy: None, instructions: Some(text.into()) };
        supplies.set_rules(desktop, rules("Be brief."));
        supplies.set_rules(laptop, rules("Be kind."));
        supplies.set_rules(desktop, rules("Be brief."));
        assert_eq!(supplies.rules(), rules("Be kind."));
    }

    #[test]
    fn a_new_loan_changes_nothing_else_and_stays_with_its_source() {
        let (desktop, laptop) = (key(), key());
        let lent = |until: u64| models(json!([{ "id": "inside", "adapter": "hosted", "profile": {}, "loan": { "until": until, "data": "hunter2" } }]));
        let mut supplies = Supplies::default();
        supplies.set_models(desktop, lent(1));
        supplies.set_models(laptop, lent(2));
        supplies.set_models(desktop, lent(3));
        let [offer] = &supplies.offers()[..] else { panic!("one service") };
        assert_eq!(offer.provider.loan, None);
        let loans: Vec<_> = offer.sources.iter().map(|source| (source.parent, source.loan.as_ref().unwrap().until)).collect();
        assert_eq!(loans, [(laptop, 2), (desktop, 3)]);
        assert!(supplies.unsaved && !format!("{offer:?}").contains("hunter2"));
    }

    #[test]
    fn nothing_outlives_the_trust_in_its_parent() {
        let dir = tempfile::tempdir().unwrap();
        let state = StateDir::at(dir.path().join("child")).unwrap();
        let (kept, removed) = (key(), key());
        for parent in [kept, removed] {
            let secret = config::offer_pairing(&state).unwrap();
            config::pair(&state, &secret, parent, "x").unwrap();
        }
        let mut supplies = Supplies::default();
        let mut with_key = models(json!([provider("gateway", "h", &["a"])]));
        with_key.providers[0].upstream =
            Some(Upstream { base_url: "https://h/v1".into(), others: Vec::new(), key: Some("hunter2".into()), headers: Vec::new() });
        supplies.set_models(removed, with_key);
        supplies.set_models(kept, models(json!([provider("other", "h", &["b"])])));
        supplies.save(&state).unwrap();
        assert!(std::fs::read_to_string(state.path(FILE)).unwrap().contains("hunter2"));
        config::distrust(&state, removed).unwrap();
        clean_up(&state).unwrap();
        assert!(!std::fs::read_to_string(state.path(FILE)).unwrap().contains("hunter2"));
        assert_eq!(Supplies::load(&state).offers().len(), 1);
        std::fs::write(state.path(FILE), "[{").unwrap();
        assert!(Supplies::load(&state).offers().is_empty(), "a damaged file is an empty one");
        delete(&state).unwrap();
        delete(&state).unwrap();
        assert!(!state.path(FILE).exists());
    }
}
