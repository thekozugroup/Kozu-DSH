//! Every request, one JSON line each, in one file per local month.
//!
//! Lines are only ever added, so each core reads on from where it was and sees
//! what the others wrote. A month older than the previous one is summed up per
//! day and model, in the same format: a line is a tally, of one request at first.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;

use serde::{Deserialize, Serialize};

use crate::price::{Money, Nanos, Tokens};
use crate::state::{StateDir, failed};
use crate::{Failure, Result};

/// The newest months that keep every request on its own line.
const DETAILED: usize = 2;
/// Months kept at all. Counted in files, not by the clock, so that a clock set
/// wrong for a moment cannot clear the ledger.
const KEPT: usize = 12;

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Subscription,
    Api,
    Other,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    pub day: String,
    pub source: String,
    pub name: String,
    pub kind: Kind,
    pub model: String,
    pub account: Option<String>,
    pub tally: Tally,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tally {
    pub requests: u64,
    /// Requests of unknown cost: no price, or no token counts.
    pub unpriced: u64,
    /// Requests that used more than was counted.
    pub cut_off: u64,
    pub nanos: Nanos,
    pub input: u64,
    pub output: u64,
    pub cached: u64,
    pub cache_write: u64,
    pub total: u64,
}

impl Tally {
    /// One request. `cost`: `None` when it is unknown.
    pub fn of(tokens: Tokens, cost: Option<Nanos>, cut_off: bool) -> Self {
        Self {
            requests: 1,
            unpriced: u64::from(cost.is_none()),
            cut_off: u64::from(cut_off),
            nanos: cost.unwrap_or_default(),
            input: tokens.input,
            output: tokens.output,
            cached: tokens.cached,
            cache_write: tokens.cache_write,
            total: tokens.total,
        }
    }

    pub fn add(&mut self, other: &Self) {
        self.requests = self.requests.saturating_add(other.requests);
        self.unpriced = self.unpriced.saturating_add(other.unpriced);
        self.cut_off = self.cut_off.saturating_add(other.cut_off);
        self.nanos = self.nanos.saturating_add(other.nanos);
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.cached = self.cached.saturating_add(other.cached);
        self.cache_write = self.cache_write.saturating_add(other.cache_write);
        self.total = self.total.saturating_add(other.total);
    }

    /// `None` when there were requests and not one had a known cost.
    pub fn cost(&self) -> Option<Money> {
        (self.requests == 0 || self.unpriced < self.requests).then(|| self.known_cost())
    }

    /// What is known of the cost, which can be nothing.
    pub fn known_cost(&self) -> Money {
        Money {
            usd: self.nanos.usd(),
            partial: self.unpriced > 0 || self.cut_off > 0,
        }
    }
}

#[derive(Clone, Eq, Ord, PartialEq, PartialOrd)]
pub struct Key {
    pub day: String,
    pub source: String,
    pub model: String,
    account: Option<String>,
    /// As each request was recorded: a source can change from one to another.
    pub kind: Kind,
}

/// One month as read so far.
#[derive(Default)]
pub struct Month {
    pub tallies: BTreeMap<Key, Tally>,
    /// Each source's name and kind, as last recorded.
    pub sources: BTreeMap<String, (String, Kind)>,
    inode: u64,
    /// Everything before this was read.
    offset: u64,
    lines: usize,
}

pub struct Ledger {
    state: StateDir,
    months: HashMap<String, Month>,
}

impl Ledger {
    pub fn new(state: StateDir) -> Self {
        Self {
            state,
            months: HashMap::new(),
        }
    }

    pub fn append(&mut self, line: &Line) -> Result<()> {
        let json =
            serde_json::to_vec(line).map_err(|error| Failure::internal(error.to_string()))?;
        let _lock = self.state.lock()?;
        let new_month = self.state.append(&file(&line.day[..7]), &json)?;
        if new_month {
            // The request is safe already; tidying can wait for the next month.
            if let Err(failure) = self.tidy() {
                eprintln!("dsh-quota: {}", failure.message);
            }
        }
        Ok(())
    }

    /// A month ("2026-12") up to the last finished line, whoever wrote it.
    pub fn month(&mut self, name: &str) -> Result<&Month> {
        let month = self.months.entry(name.to_owned()).or_default();
        let mut file = match File::open(self.state.path(&file(name))) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                *month = Month::default();
                return Ok(month);
            }
            Err(error) => return Err(failed("read its ledger")(error)),
        };
        let mut read = || {
            let metadata = file.metadata()?;
            if metadata.ino() != month.inode || metadata.len() < month.offset {
                // Another file by now: the month was summed up.
                *month = Month {
                    inode: metadata.ino(),
                    ..Month::default()
                };
            }
            let mut bytes = Vec::new();
            file.seek(SeekFrom::Start(month.offset))?;
            file.read_to_end(&mut bytes)?;
            Ok(bytes)
        };
        let bytes = read().map_err(failed("read its ledger"))?;
        // The last line may still be on its way.
        let finished = bytes
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |end| end + 1);
        for line in bytes[..finished]
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
        {
            month.lines += 1;
            match serde_json::from_slice::<Line>(line) {
                Ok(line) => month.add(line),
                Err(_) => eprintln!(
                    "dsh-quota: skipped a damaged line in {}",
                    self.state.path(&self::file(name)).display()
                ),
            }
        }
        month.offset += finished as u64;
        Ok(month)
    }

    /// Sum up the months nobody needs in detail, and drop the oldest. Needs the lock.
    fn tidy(&mut self) -> Result<()> {
        let mut names: Vec<String> = fs::read_dir(self.state.path(""))
            .map_err(failed("list its ledger"))?
            .filter_map(|entry| {
                entry
                    .ok()?
                    .file_name()
                    .to_str()?
                    .strip_suffix(".jsonl")
                    .map(str::to_owned)
            })
            .collect();
        names.sort_unstable_by(|a, b| b.cmp(a));
        for name in names.iter().skip(KEPT) {
            fs::remove_file(self.state.path(&file(name))).map_err(failed("drop an old month"))?;
        }
        for name in names.iter().take(KEPT).skip(DETAILED) {
            let month = self.month(name)?;
            if month.lines > month.tallies.len() {
                let summed = month.summed()?;
                self.state.write(&file(name), &summed)?;
            }
        }
        Ok(())
    }
}

impl Month {
    fn add(&mut self, line: Line) {
        self.sources
            .insert(line.source.clone(), (line.name, line.kind));
        let key = Key {
            day: line.day,
            source: line.source,
            model: line.model,
            account: line.account,
            kind: line.kind,
        };
        self.tallies.entry(key).or_default().add(&line.tally);
    }

    fn summed(&self) -> Result<Vec<u8>> {
        let mut bytes = Vec::new();
        for (key, tally) in &self.tallies {
            let line = Line {
                day: key.day.clone(),
                source: key.source.clone(),
                // shortcut: a source that changed kind can be listed under the older one
                // once summed up, until its next request. Money keeps its own kind.
                name: self.sources[&key.source].0.clone(),
                kind: key.kind,
                model: key.model.clone(),
                account: key.account.clone(),
                tally: *tally,
            };
            serde_json::to_writer(&mut bytes, &line)
                .map_err(|error| Failure::internal(error.to_string()))?;
            bytes.push(b'\n');
        }
        Ok(bytes)
    }
}

fn file(month: &str) -> String {
    format!("{month}.jsonl")
}
