//! The core of Quota: a ledger of every model request DSH sends, what it cost,
//! and the monthly limits on that.
//!
//! `plugin/client/types.ts` is the contract for everything it answers.

mod ledger;
mod price;
mod state;
mod usage;

use std::collections::BTreeMap;
use std::path::PathBuf;

use jiff::ZonedDateTime;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use ledger::{Kind, Ledger, Line, Tally};
use price::{Money, Nanos, Price, Tokens};
use state::StateDir;

const SETTINGS: &str = "settings.json";

/// Why a request failed: a contract error code, and a sentence for the page.
#[derive(Clone, Debug, Serialize)]
pub struct Failure {
    pub code: &'static str,
    pub message: String,
}

pub type Result<T> = std::result::Result<T, Failure>;

impl Failure {
    pub fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: "invalid",
            message: message.into(),
        }
    }

    fn internal(message: impl Into<String>) -> Self {
        Self {
            code: "internal",
            message: message.into(),
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    /// When Quota first ran, in epoch milliseconds.
    tracking_since: Option<i64>,
    /// Per source, for each month.
    limits: BTreeMap<String, Nanos>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageRecord {
    source: String,
    name: String,
    kind: Kind,
    model: String,
    account: Option<String>,
    tokens: Option<Tokens>,
    price: Option<Price>,
    #[serde(default)]
    cut_off: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Spend {
    source: String,
    spent_this_month: Option<Money>,
    monthly_limit_usd: Option<f64>,
    blocked: bool,
}

impl Spend {
    fn of(source: &str, spent: &Tally, settings: &Settings) -> Self {
        let limit = settings.limits.get(source).copied();
        Self {
            source: source.to_owned(),
            spent_this_month: spent.cost(),
            monthly_limit_usd: limit.map(Nanos::usd),
            blocked: limit.is_some_and(|limit| spent.nanos >= limit),
        }
    }
}

/// Any number of these, in one process or several, can share a data directory.
pub struct Core {
    state: StateDir,
    ledger: Ledger,
}

impl Core {
    pub fn open(data: PathBuf, now: &ZonedDateTime) -> Result<Self> {
        let state = StateDir::at(data)?;
        let core = Self {
            ledger: Ledger::new(state.clone()),
            state,
        };
        core.change(|settings| {
            settings.tracking_since.get_or_insert(millis(now));
        })?;
        Ok(core)
    }

    /// Answer one request of the host half.
    pub fn call(&mut self, method: &str, params: Value, now: &ZonedDateTime) -> Result<Value> {
        match method {
            "record" => self.record(parse(params)?, now),
            "spend" => self.spend(now),
            "limit.set" => {
                // A missing limit is a mistake; only an explicit null removes it.
                let limit = params
                    .get("monthlyUsd")
                    .ok_or_else(|| Failure::invalid("monthlyUsd is missing"))?;
                let limit = match limit {
                    Value::Null => None,
                    limit => Some(
                        limit
                            .as_f64()
                            .and_then(Nanos::from_usd)
                            .ok_or_else(|| Failure::invalid("A limit is an amount of 0 or more"))?,
                    ),
                };
                let source = params["source"]
                    .as_str()
                    .filter(|source| !source.is_empty())
                    .ok_or_else(|| Failure::invalid("source is missing"))?;
                self.change(|settings| {
                    match limit {
                        Some(limit) => settings.limits.insert(source.to_owned(), limit),
                        None => settings.limits.remove(source),
                    };
                })?;
                self.spend_of(source, now)
            }
            "usage" => {
                #[derive(Deserialize)]
                struct Params {
                    range: usage::Range,
                }
                let Params { range } = parse(params)?;
                let settings: Settings = self.state.read(SETTINGS)?;
                let since = settings
                    .tracking_since
                    .map_or(millis(now), |since| since.min(millis(now)));
                answer(&usage::read(&mut self.ledger, range, since, now)?)
            }
            _ => Err(Failure::invalid(format!("Unknown method {method}"))),
        }
    }

    /// An `internal` failure means the request was not stored and can be sent again.
    fn record(&mut self, record: UsageRecord, now: &ZonedDateTime) -> Result<Value> {
        if record.source.is_empty() {
            return Err(Failure::invalid("source is missing"));
        }
        // Everything that can fail comes before the request is stored.
        let settings: Settings = self.state.read(SETTINGS)?;
        let mut spent = self.spent(&record.source, now)?;
        let cost = record
            .tokens
            .as_ref()
            .zip(record.price.as_ref())
            .and_then(|(tokens, price)| price.cost(tokens));
        let line = Line {
            // Fixed when it happens: changing the clock or the time zone later
            // never moves a request to another month, or counts it in two.
            day: now.date().to_string(),
            source: record.source,
            name: record.name,
            kind: record.kind,
            model: record.model,
            account: record.account,
            tally: Tally::of(record.tokens.unwrap_or_default(), cost, record.cut_off),
        };
        self.ledger.append(&line)?;
        spent.add(&line.tally);
        // Read again for what other cores stored meanwhile.
        let spent = self.spent(&line.source, now).unwrap_or(spent);
        answer(&Spend::of(&line.source, &spent, &settings))
    }

    fn spend(&mut self, now: &ZonedDateTime) -> Result<Value> {
        let settings: Settings = self.state.read(SETTINGS)?;
        let mut spent: BTreeMap<&str, Tally> = settings
            .limits
            .keys()
            .map(|source| (source.as_str(), Tally::default()))
            .collect();
        for (key, tally) in &self.ledger.month(&month_of(now))?.tallies {
            spent.entry(&key.source).or_default().add(tally);
        }
        let sources: Vec<Spend> = spent
            .iter()
            .map(|(source, spent)| Spend::of(source, spent, &settings))
            .collect();
        Ok(json!({ "monthStartsAt": month_start(now), "sources": sources }))
    }

    fn spend_of(&mut self, source: &str, now: &ZonedDateTime) -> Result<Value> {
        let settings: Settings = self.state.read(SETTINGS)?;
        answer(&Spend::of(source, &self.spent(source, now)?, &settings))
    }

    fn spent(&mut self, source: &str, now: &ZonedDateTime) -> Result<Tally> {
        let mut spent = Tally::default();
        for (key, tally) in &self.ledger.month(&month_of(now))?.tallies {
            if key.source == source {
                spent.add(tally);
            }
        }
        Ok(spent)
    }

    /// Change the settings, also when another core does so at the same time.
    fn change(&self, change: impl FnOnce(&mut Settings)) -> Result<()> {
        let _lock = self.state.lock()?;
        let mut settings: Settings = self.state.read(SETTINGS)?;
        change(&mut settings);
        let json =
            serde_json::to_vec(&settings).map_err(|error| Failure::internal(error.to_string()))?;
        self.state.write(SETTINGS, &json)
    }
}

fn parse<T: DeserializeOwned>(params: Value) -> Result<T> {
    serde_json::from_value(params).map_err(|error| Failure::invalid(error.to_string()))
}

fn answer(value: &impl Serialize) -> Result<Value> {
    serde_json::to_value(value).map_err(|error| Failure::internal(error.to_string()))
}

fn millis(now: &ZonedDateTime) -> i64 {
    now.timestamp().as_millisecond()
}

/// The local month, as in "2026-12".
fn month_of(now: &ZonedDateTime) -> String {
    now.strftime("%Y-%m").to_string()
}

/// Local midnight of the first day of the month, in epoch milliseconds.
fn month_start(now: &ZonedDateTime) -> i64 {
    now.first_of_month()
        .and_then(|first| first.start_of_day())
        .map_or(0, |start| millis(&start))
}
