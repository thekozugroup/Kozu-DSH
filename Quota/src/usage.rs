//! The usage page's figures, from the ledger.

use std::collections::BTreeMap;

use jiff::{ToSpan, ZonedDateTime};
use serde::{Deserialize, Serialize};

use crate::Result;
use crate::ledger::{Kind, Ledger, Tally};
use crate::price::Money;

#[derive(Clone, Copy, Deserialize, Serialize)]
pub enum Range {
    #[serde(rename = "today")]
    Today,
    #[serde(rename = "7d")]
    Week,
    #[serde(rename = "30d")]
    Month,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    range: Range,
    tracking_since: i64,
    billed: Money,
    plan_value: Money,
    sources: Vec<Source>,
    models: Vec<Model>,
    days: Vec<Day>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Source {
    id: String,
    name: String,
    kind: Kind,
    requests: u64,
    total_tokens: u64,
    cost: Option<Money>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Model {
    source: String,
    model: String,
    requests: u64,
    total_tokens: u64,
    cost: Option<Money>,
}

#[derive(Serialize)]
struct Day {
    date: String,
    sources: Vec<DaySource>,
    models: Vec<DayModel>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DaySource {
    id: String,
    total_tokens: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DayModel {
    source: String,
    model: String,
    total_tokens: u64,
}

pub fn read(
    ledger: &mut Ledger,
    range: Range,
    tracking_since: i64,
    now: &ZonedDateTime,
) -> Result<Usage> {
    let length: i32 = match range {
        Range::Today => 1,
        Range::Week => 7,
        Range::Month => 30,
    };
    let mut days: BTreeMap<String, BTreeMap<(String, String), u64>> = (0..length)
        .map(|back| {
            (
                now.date().saturating_sub(back.days()).to_string(),
                BTreeMap::new(),
            )
        })
        .collect();
    let mut months: Vec<String> = days.keys().map(|day| day[..7].to_owned()).collect();
    months.dedup();

    let mut names = BTreeMap::new();
    let mut sources: BTreeMap<String, Tally> = BTreeMap::new();
    let mut kinds: BTreeMap<Kind, Tally> = BTreeMap::new();
    let mut models: BTreeMap<(String, String), Tally> = BTreeMap::new();
    for month in &months {
        let month = ledger.month(month)?;
        names.extend(month.sources.clone());
        for (key, tally) in &month.tallies {
            let Some(day) = days.get_mut(&key.day) else {
                continue;
            };
            let total = day
                .entry((key.source.clone(), key.model.clone()))
                .or_default();
            *total = total.saturating_add(tally.total);
            kinds.entry(key.kind).or_default().add(tally);
            sources.entry(key.source.clone()).or_default().add(tally);
            models
                .entry((key.source.clone(), key.model.clone()))
                .or_default()
                .add(tally);
        }
    }

    let mut usage = Usage {
        range,
        tracking_since,
        billed: kinds.entry(Kind::Api).or_default().known_cost(),
        plan_value: kinds.entry(Kind::Subscription).or_default().known_cost(),
        sources: sources
            .iter()
            .map(|(id, tally)| Source {
                id: id.clone(),
                name: names[id].0.clone(),
                kind: names[id].1,
                requests: tally.requests,
                total_tokens: tally.total,
                cost: tally.cost(),
            })
            .collect(),
        models: models
            .into_iter()
            .map(|((source, model), tally)| Model {
                source,
                model,
                requests: tally.requests,
                total_tokens: tally.total,
                cost: tally.cost(),
            })
            .collect(),
        days: days
            .into_iter()
            .map(|(date, tokens)| {
                let mut sources: BTreeMap<&String, u64> = BTreeMap::new();
                for ((source, _), tokens) in &tokens {
                    let total = sources.entry(source).or_default();
                    *total = total.saturating_add(*tokens);
                }
                Day {
                    date,
                    sources: sources
                        .into_iter()
                        .map(|(id, total_tokens)| DaySource {
                            id: id.clone(),
                            total_tokens,
                        })
                        .collect(),
                    models: tokens
                        .into_iter()
                        .map(|((source, model), total_tokens)| DayModel {
                            source,
                            model,
                            total_tokens,
                        })
                        .collect(),
                }
            })
            .collect(),
    };
    usage
        .sources
        .sort_by_key(|source| std::cmp::Reverse(source.total_tokens));
    usage
        .models
        .sort_by_key(|model| std::cmp::Reverse(model.total_tokens));
    Ok(usage)
}
