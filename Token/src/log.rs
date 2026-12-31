//! Logs: what went wrong stays word for word, routine lines are counted.

use std::collections::{BTreeSet, HashMap, HashSet};

use crate::noise::is_prose;
use crate::page::{Line, Page, Spelling, Step, clip, counted, not_shown};

const MIN: usize = 20;
/// How often a line comes up, apart from its values, before it is routine.
const ROUTINE: usize = 6;
/// Characters of a line of data where not all lines are shown.
const LENGTH: usize = 400;
/// The last lines are what a reader looks at first.
const TAIL: usize = 10;
/// Lines spread over the whole log that show how its values went.
const SPREAD: usize = 24;
/// Words that say how much a line matters.
const LEVELS: [&str; 16] =
    ["trace", "debug", "verbose", "info", "notice", "log", "warn", "warning", "error", "err", "severe", "fatal", "critical", "crit", "alert", "panic"];
/// Names whose value makes a line another kind of line.
const KINDS: [&str; 14] =
    ["status", "code", "exit", "exit_code", "exitcode", "state", "result", "outcome", "success", "ok", "level", "lvl", "severity", "status_code"];
/// Names whose values are neither small nor large.
const IDS: [&str; 14] = ["id", "user", "pid", "tid", "port", "line", "seq", "request", "req", "trace", "span", "session", "thread", "order"];

/// Only where there is no room for every line, and only where the lines say how
/// much they matter. Rows of a query, commits and files have times as well.
pub fn count_routine(page: &mut Page) {
    let room = page.room;
    if !room.is_limited() {
        return;
    }
    page.cut(|lines| {
        if time(lines[0].text).is_none() {
            return Step::Skip(1);
        }
        // A line without a time belongs to the one before it, such as a trace.
        let mut count = 0;
        let mut loose = 0;
        for (index, line) in lines.iter().enumerate() {
            if time(line.text).is_some() {
                count = index + 1;
                loose = 0;
            } else {
                loose += 1;
                if loose > 60 {
                    break;
                }
            }
        }
        let timed = lines[..count].iter().filter(|line| time(line.text).is_some());
        let graded = timed.clone().filter(|line| has_level(line.text)).count();
        let timed = timed.count();
        if timed < MIN || timed * 2 < count || graded * 2 < timed {
            return Step::Skip(count);
        }
        let whole = Spelling::whole(&lines[..count].iter().map(|line| line.text.to_owned()).collect::<Vec<_>>());
        let log = Log::read(&lines[..count]);
        let order = log.order();
        Step::Spell(count, room.fit(whole, |items| log.spell(&order[..order.len().min(items)])))
    });
}

fn has_level(line: &str) -> bool {
    let words = line.split(|letter: char| !letter.is_alphanumeric()).filter(|word| !word.is_empty());
    words.take(16).any(|word| LEVELS.contains(&word.to_ascii_lowercase().as_str()))
}

/// The word near the start of a line that holds the time, such as `08:03:13`
/// or `2026-12-31T08:03:13.123Z`.
pub fn time(line: &str) -> Option<&str> {
    let bytes = line.as_bytes();
    let clock = |at: usize| (0..8).all(|step| bytes.get(at + step).is_some_and(|byte| if step % 3 == 2 { *byte == b':' } else { byte.is_ascii_digit() }));
    let at = (0..bytes.len().min(56)).find(|&at| clock(at) && !(at > 0 && bytes[at - 1].is_ascii_digit()))?;
    let part = |byte: &u8| byte.is_ascii_alphanumeric() || b"-:.,/+".contains(byte);
    let start = at - bytes[..at].iter().rev().take_while(|byte| part(byte)).count();
    let end = at + bytes[at..].iter().take_while(|byte| part(byte)).count();
    // In a table parted by commas it is one value of many.
    let is_cell = bytes[..=at].windows(2).any(|pair| pair[0] == b',' && pair[1] != b' ');
    if is_cell { None } else { line.get(start..end) }
}

/// Whether a line speaks of something that went wrong. `0 errors` does not.
pub fn is_telling(line: &str) -> bool {
    let words: Vec<&str> = line.split(|letter: char| !letter.is_alphanumeric()).filter(|word| !word.is_empty()).collect();
    let none = |index: Option<usize>| {
        index.and_then(|index| words.get(index)).is_some_and(|word| matches!(word.to_ascii_lowercase().as_str(), "0" | "no" | "without"))
    };
    words.iter().enumerate().any(|(index, word)| {
        let error = (word.ends_with("Error") || word.ends_with("Exception")) && word.starts_with(|first: char| first.is_ascii_uppercase());
        let known = error
            || matches!(
                word.to_ascii_lowercase().as_str(),
                "error"
                    | "errors"
                    | "err"
                    | "fatal"
                    | "critical"
                    | "crit"
                    | "panic"
                    | "panicked"
                    | "exception"
                    | "traceback"
                    | "fail"
                    | "failed"
                    | "failure"
                    | "failures"
                    | "warn"
                    | "warning"
                    | "warnings"
                    | "denied"
                    | "refused"
                    | "rejected"
                    | "timeout"
                    | "killed"
                    | "abort"
                    | "aborted"
                    | "unhealthy"
            );
        known && !none(index.checked_sub(1)) && !(none(Some(index + 1)) && words.len() == index + 2)
    })
}

/// Stands for a value in the shape of a line.
const VALUE: char = '\u{1}';

/// A line without its time and its values: `handled GET /items/* in * ms`, and
/// the values with the names before them.
fn shape<'a>(line: &'a str, time: &str) -> (String, Vec<(&'a str, &'a str)>) {
    let mut shape = String::new();
    let mut values = Vec::new();
    let mut before = "";
    let start = line.find(time).unwrap_or(0);
    let mut at = 0;
    for word in line.split(' ') {
        let place = at;
        at += word.len() + 1;
        // The date before the time goes with it. The name of a service stays.
        let date = place < start && word.bytes().all(|byte| byte.is_ascii_digit() || b"-/.,:[".contains(&byte));
        let month = place < start && ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].contains(&word);
        if word.is_empty() || word.contains(time) || date || month {
            continue;
        }
        if !shape.is_empty() {
            shape.push(' ');
        }
        let name = word.split_once(['=', ':']).map_or("", |(name, _)| name.trim_matches(['"', '\'', '{', ',', '[']));
        let digits = word.bytes().filter(u8::is_ascii_digit).count();
        // `status=500`, and the number after a path in `GET /items 500`.
        let kind = KINDS.contains(&name.to_ascii_lowercase().as_str())
            || (word.len() == 3 && digits == 3 && (before.starts_with('/') || before.starts_with("HTTP/") || before.contains("://")));
        // `s3` and `utf8` are names.
        let known = digits <= 2 && word.starts_with(|first: char| first.is_ascii_alphabetic()) && word.bytes().all(|byte| byte.is_ascii_alphanumeric());
        match word.find(|letter: char| letter.is_ascii_digit()).filter(|_| !kind && !known && place >= start) {
            None => shape += word,
            Some(digit) => {
                // Keep the name before a value, the path before an id, and the
                // bracket that ends both.
                let from = word[..digit].rfind(['=', '/', ':', '[', '(', '-', '_', '#', '"']).map_or(0, |at| at + 1);
                let to = word.trim_end_matches([']', ')', ':', ',', '"', '}', ';']).len();
                shape += &word[..from];
                shape.push(VALUE);
                shape += &word[to..];
                let name = word[..from].strip_suffix(['=', ':']).unwrap_or(if from == 0 { before } else { "/" });
                values.push((name.trim_matches(['"', '{', ',', '(', '[', ':']), &word[from..to]));
            }
        }
        before = word;
    }
    (shape, values)
}

/// `12.5ms` as 12.5.
fn number(written: &str) -> f64 {
    let digits = written.trim_end_matches(|letter: char| letter.is_alphabetic() || letter == '%');
    if written.len() - digits.len() > 3 { f64::NAN } else { digits.parse().unwrap_or(f64::NAN) }
}

/// Values at the same place of lines that are otherwise the same.
struct Values<'a> {
    name: &'a str,
    /// As the first line has it, and whether all others do.
    written: &'a str,
    same: bool,
    all: Vec<f64>,
}

impl Values<'_> {
    /// The places of the smallest and the largest value, if that says anything.
    fn ends(&self) -> Option<[usize; 2]> {
        let id = self.name == "/" || self.name.is_empty() || IDS.contains(&self.name) || self.name.ends_with("_id") || self.name.ends_with("Id");
        if self.same || id { None } else { ends(&self.all) }
    }
}

/// Where the smallest and the largest of some numbers are.
fn ends(all: &[f64]) -> Option<[usize; 2]> {
    if all.iter().any(|value| value.is_nan()) {
        return None;
    }
    let by = |better: fn(f64, f64) -> bool| (0..all.len()).reduce(|best, one| if better(all[one], all[best]) { one } else { best });
    Some([by(|one, best| one < best)?, by(|one, best| one > best)?]).filter(|[low, high]| low != high)
}

/// Of lines that differ only in numbers, up to so many that show the most: the
/// first and the last, those with the smallest and largest of each number, and
/// others spread evenly between them.
pub fn pick(numbers: &[Vec<f64>], items: usize) -> BTreeSet<usize> {
    let last = numbers.len().saturating_sub(1);
    let mut shown = BTreeSet::from([0, last]);
    for column in 0..numbers.first().map_or(0, Vec::len) {
        let all: Vec<f64> = numbers.iter().map(|line| line.get(column).copied().unwrap_or(f64::NAN)).collect();
        if shown.len() < items {
            shown.extend(ends(&all).into_iter().flatten());
        }
    }
    let more = items.saturating_sub(shown.len());
    shown.extend((1..=more).map(|step| step * last / (more + 1)));
    shown
}

/// Lines that are the same apart from their values.
struct Group<'a> {
    /// The first line of each entry, with a mark in place of each value.
    shape: String,
    /// So many lines without a time stand below these entries.
    below: usize,
    telling: bool,
    /// Of the entries of the log.
    entries: Vec<usize>,
    last: &'a str,
    values: Vec<Values<'a>>,
}

/// A line with a time, and the lines below it that have none.
struct Entry<'a> {
    from: usize,
    to: usize,
    time: &'a str,
}

struct Log<'a, 'b> {
    lines: &'b [Line<'a>],
    entries: Vec<Entry<'a>>,
    /// By the shape of the first line, and by what stands below it.
    groups: HashMap<(String, String), Group<'a>>,
}

impl<'a, 'b> Log<'a, 'b> {
    fn read(lines: &'b [Line<'a>]) -> Self {
        let mut entries: Vec<Entry> = Vec::new();
        for (index, line) in lines.iter().enumerate() {
            match (time(line.text), entries.last_mut()) {
                (Some(time), _) => entries.push(Entry { from: index, to: index + 1, time }),
                (None, Some(entry)) => entry.to = index + 1,
                (None, None) => {}
            }
        }
        let mut groups: HashMap<(String, String), Group> = HashMap::new();
        for (index, entry) in entries.iter().enumerate() {
            let (shape, values) = shape(lines[entry.from].text, entry.time);
            // A trace has no time. It may stand below a line of another program
            // that has nothing to do with it.
            let below = &lines[entry.from + 1..entry.to];
            let trouble = below.iter().find(|line| is_telling(line.text));
            let kind = trouble.or(below.first()).map_or(String::new(), |line| line.text.replace(|letter: char| letter.is_ascii_digit(), ""));
            let group = groups.entry((shape.clone(), kind)).or_insert_with(|| {
                let failed = shape.split([' ', ',']).any(|word| {
                    let (name, value) = word.split_once(['=', ':']).unwrap_or(("status", word));
                    let (name, value) = (name.trim_matches(['"', '{']).to_ascii_lowercase(), value.trim_matches(|letter: char| !letter.is_alphanumeric()));
                    match name.as_str() {
                        "exit" | "exit_code" | "exitcode" => value.parse().is_ok_and(|code: i64| code != 0),
                        "success" | "ok" => value == "false",
                        _ => KINDS.contains(&name.as_str()) && value.len() == 3 && value.starts_with(['4', '5']) && value.parse::<u16>().is_ok(),
                    }
                });
                let values = values.iter().map(|(name, written)| Values { name, written, same: true, all: Vec::new() }).collect();
                Group { telling: failed || trouble.is_some() || is_telling(&shape), shape, below: 0, entries: Vec::new(), last: entry.time, values }
            });
            group.entries.push(index);
            group.last = entry.time;
            group.below += below.len();
            for (known, (_, written)) in group.values.iter_mut().zip(&values) {
                known.same &= known.written == *written;
                known.all.push(number(written));
            }
        }
        Self { lines, entries, groups }
    }

    /// The entries, those first that say the most. The last ones of the log
    /// are not among them: they are always shown.
    fn order(&self) -> Vec<usize> {
        let mut groups: Vec<&Group> = self.groups.values().collect();
        groups.sort_by_key(|group| group.entries[0]);
        let tail = self.entries.len().saturating_sub(TAIL);
        let telling: Vec<usize> = groups.iter().filter(|group| group.telling).map(|group| group.entries.len()).collect();
        // Of each kind of trouble a few, so that a common one does not hide a
        // rare one: the first, the last, then the others.
        let ranked = |group: &Group, rank: usize| match rank {
            0 => group.entries.first().copied(),
            1 => group.entries.last().copied(),
            _ => group.entries.get(rank - 1).copied().filter(|_| rank < group.entries.len()),
        };
        let trouble = |ranks: std::ops::Range<usize>| -> Vec<usize> {
            ranks.flat_map(|rank| groups.iter().filter(|group| group.telling).filter_map(move |group| ranked(group, rank))).collect()
        };
        let mut order = trouble(0..4);
        // What happened right after something rare went wrong, and then right before it.
        let rare = groups.iter().filter(|group| group.telling && group.entries.len() < ROUTINE).flat_map(|group| &group.entries);
        let rare: HashSet<usize> = rare.copied().filter(|entry| order.contains(entry)).collect();
        let near: Vec<usize> =
            [1, usize::MAX].iter().flat_map(|step| order.iter().filter(|entry| rare.contains(entry)).map(|entry| entry.wrapping_add(*step))).collect();
        order.extend(groups.iter().filter(|group| !group.telling).map(|group| group.entries[0]));
        order.extend(near);
        order.extend(groups.iter().flat_map(|group| group.values.iter().filter_map(Values::ends).flatten().map(|place| group.entries[place])));
        order.extend(groups.iter().filter(|group| !group.telling && group.entries.len() < ROUTINE).flat_map(|group| &group.entries));
        order.extend(trouble(4..telling.into_iter().max().unwrap_or(0)));
        let measured = groups.iter().filter(|group| group.values.iter().any(|values| values.ends().is_some()));
        if let Some(group) = measured.max_by_key(|group| group.entries.len()).filter(|group| group.entries.len() > SPREAD * 4) {
            order.extend((1..SPREAD).map(|step| group.entries[step * group.entries.len() / SPREAD]));
        }
        let mut seen = vec![false; self.entries.len()];
        order.retain(|&index| index < tail && !std::mem::replace(&mut seen[index], true));
        order
    }

    /// These entries and the last ones, with what lies between them named.
    fn spell(&self, entries: &[usize]) -> Spelling {
        let shown: BTreeSet<usize> = entries.iter().copied().chain(self.entries.len().saturating_sub(TAIL)..self.entries.len()).collect();
        let mut out: Vec<String> = Vec::new();
        // Traces that were shown, with the line above them.
        let mut traces: HashMap<Vec<&str>, usize> = HashMap::new();
        let (mut next, mut visible) = (0, 0);
        for entry in shown.iter().map(|index| &self.entries[*index]) {
            if entry.from > next {
                out.push(not_shown(self.lines[next].number, self.lines[entry.from - 1].number));
            }
            (next, visible) = (entry.to, visible + entry.to - entry.from);
            let own = &self.lines[entry.from..entry.to];
            let clip = |line: &Line| if is_prose(line.text) { line.text.to_owned() } else { clip(line.text, LENGTH) };
            out.push(clip(&own[0]));
            let trace: Vec<&str> = own[1..].iter().map(|line| line.text).collect();
            match traces.get(&trace).filter(|_| trace.len() > 2) {
                Some(line) => out.push(format!("[then the same {} lines as below line {line}]", trace.len())),
                None => {
                    out.extend(own[1..].iter().map(clip));
                    traces.insert(trace, own[0].number);
                }
            }
        }
        if next < self.lines.len() {
            out.push(not_shown(self.lines[next].number, self.lines[self.lines.len() - 1].number));
        }
        let hidden = self.lines.len() - visible;
        if hidden == 0 {
            return Spelling::whole(&out);
        }
        // Of what is missing somewhere, how much there was of it.
        let missing = |group: &&Group| group.entries.iter().any(|entry| !shown.contains(entry));
        let mut routine: Vec<&Group> = self.groups.values().filter(missing).collect();
        routine.sort_by_key(|group| (std::cmp::Reverse(group.entries.len()), group.entries[0]));
        let rest = routine.split_off(routine.len().min(entries.len().max(12)));
        out.push("[the lines not shown are all of these kinds; * is what changes, L the line of a value:]".to_owned());
        out.extend(routine.iter().map(|group| self.sum(group)));
        if !rest.is_empty() {
            let lines: usize = rest.iter().map(|group| group.entries.len() + group.below).sum();
            out.push(format!("[and of {} more kinds with {lines} lines in all]", rest.len()));
        }
        let mut spelling = Spelling::whole(&out);
        spelling.leave_out(format!("{hidden} of {} log lines", self.lines.len()));
        spelling
    }

    /// `59 times INFO handled GET /items/* status=200 ms=*; ms 10 (L1) to 16 (L7); last at …`.
    fn sum(&self, group: &Group) -> String {
        let mut parts = group.shape.split(VALUE);
        let mut text = parts.next().unwrap_or("").to_owned();
        for (values, part) in group.values.iter().zip(parts) {
            text += if values.same { values.written } else { "*" };
            text += part;
        }
        let line = |place: usize| self.lines[self.entries[group.entries[place]].from].number;
        for values in &group.values {
            if let Some([low, high]) = values.ends() {
                text += &format!("; {} {} (L{}) to {} (L{})", values.name, values.all[low], line(low), values.all[high], line(high));
            }
        }
        if group.below > 0 {
            text += &format!("; {} below", counted(group.below, "further line"));
        }
        match group.entries.len() {
            1 => format!("once {text}; at {}", group.last),
            count => format!("{count} times {text}; {} to {}", self.entries[group.entries[0]].time, group.last),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    #[test]
    fn reads_the_usual_times() {
        for (line, word) in [
            ("2026-01-01T00:00:01.370Z INFO x", "2026-01-01T00:00:01.370Z"),
            ("2026-01-01 00:00:01,370 INFO x", "00:00:01,370"),
            ("[08:03:13] x", "08:03:13"),
            ("Dec 31 08:03:13 host x", "08:03:13"),
            ("web-1  | 2026-01-01T00:00:01Z x", "2026-01-01T00:00:01Z"),
        ] {
            assert_eq!(time(line), Some(word));
        }
        for line in ["2026 was a year", "12:30 lunch", "", "é", "108:03:13", "08:03:1"] {
            assert_eq!(time(line), None, "{line}");
        }
    }

    fn log(count: usize) -> String {
        let line = |n: usize| match n {
            17 => "2026-01-01T00:00:17Z ERROR lost the connection id=17\n  at main.rs:4\n  at pool.rs:9".to_owned(),
            _ if n > 100 => format!("2026-01-01T00:02:{:02}Z WARN slow answer id={n}", n % 60),
            _ => format!("2026-01-01T00:00:{:02}Z INFO handled GET /items/{n} status={} ms={}", n % 60, if n == 30 { 503 } else { 200 }, 10 + n % 7),
        };
        (0..count).map(line).collect::<Vec<_>>().join("\n")
    }

    #[test]
    fn keeps_what_went_wrong_and_counts_the_rest() {
        assert_eq!(try_pass(&log(60), Room::ALL, count_routine).0, log(60));
        let (short, left_out) = try_pass(&log(60), Room::new(560, 2000), count_routine);
        let tail: Vec<String> = log(60).lines().skip(52).map(str::to_owned).collect();
        assert_eq!(
            short,
            format!(
                "2026-01-01T00:00:00Z INFO handled GET /items/0 status=200 ms=10\n[lines 2-16 not shown]\n2026-01-01T00:00:16Z INFO handled GET /items/16 status=200 ms=12\n2026-01-01T00:00:17Z ERROR lost the connection id=17\n  at main.rs:4\n  at pool.rs:9\n2026-01-01T00:00:18Z INFO handled GET /items/18 status=200 ms=14\n[lines 22-32 not shown]\n2026-01-01T00:00:30Z INFO handled GET /items/30 status=503 ms=12\n2026-01-01T00:00:31Z INFO handled GET /items/31 status=200 ms=13\n[lines 35-52 not shown]\n{}\n[the lines not shown are all of these kinds; * is what changes, L the line of a value:]\n58 times INFO handled GET /items/* status=200 ms=*; ms 10 (L1) to 16 (L7); 2026-01-01T00:00:00Z to 2026-01-01T00:00:59Z",
                tail.join("\n")
            )
        );
        assert_eq!(left_out, ["44 of 62 log lines"]);
    }

    #[test]
    fn a_failed_request_is_no_routine() {
        let line = |n: usize| {
            let status = if n % 40 == 7 { "500" } else { "200" };
            format!("2026-01-01 10:{:02}:{:02},123 INFO web GET /api/orders/{n} {status} {}ms", n / 60, n % 60, n % 9)
        };
        let text: Vec<String> = (0..400).map(line).collect();
        let (short, _) = try_pass(&text.join("\n"), Room::new(1500, 12_000), count_routine);
        for n in (0..10).map(|part| part * 40 + 7) {
            assert!(short.contains(&line(n)), "{n}: {short}");
        }
        assert!(
            short.contains("\n390 times INFO web GET /api/orders/* 200 *;") || short.contains("\n390 times INFO web GET /api/orders/* 200 *ms;"),
            "{short}"
        );
    }

    #[test]
    fn the_best_and_the_worst_value_are_shown() {
        let line = |n: usize| {
            let loss = 1.0 + (n as f64 - 90.0).abs() / 100.0;
            format!("2026-01-01 10:{:02}:{:02} INFO epoch={n} val_loss={loss:.3} lr=0.1", n / 60, n % 60)
        };
        let text: Vec<String> = (1..=240).map(line).collect();
        let (short, _) = try_pass(&text.join("\n"), Room::new(1200, 8000), count_routine);
        assert!(short.contains(&line(90)) && short.contains(&line(240)), "{short}");
        assert!(short.contains("; val_loss 1 (L90) to 2.5 (L240); "), "{short}");
        assert!(short.contains(" lr=0.1; "), "{short}");
    }

    #[test]
    fn a_trace_below_many_errors_is_shown_once() {
        let trace = "  at pool.rs:9\n  at main.rs:4\n  at start.rs:1";
        let line =
            |n: usize| if n % 10 == 3 { format!("10:00:{:02} ERROR lost id={n}\n{trace}", n % 60) } else { format!("10:00:{:02} INFO handled id={n}", n % 60) };
        let text: Vec<String> = (0..200).map(line).collect();
        let (short, _) = try_pass(&text.join("\n"), Room::new(1000, 4000), count_routine);
        assert_eq!(short.matches(trace).count(), 1, "{short}");
        assert!(short.contains("ERROR lost id=13\n[then the same 3 lines as below line 4]"), "{short}");
    }

    #[test]
    fn nothing_wrong_is_not_telling() {
        for line in ["found 0 errors", "0 failed, 12 passed", "no warnings", "errors: 0", "a terrorist movie", "the best"] {
            assert!(!is_telling(line), "{line}");
        }
        for line in ["1 error", "failed", "KeyError: 'x'", "java.io.IOException", "10 errors, 0 warnings", "error 0 of 3 found"] {
            assert!(is_telling(line), "{line}");
        }
    }

    #[test]
    fn rows_with_times_are_no_log() {
        let commits: Vec<String> = (0..100).map(|n| format!("{n:07x} 2026-01-01 00:00:{:02} +0000 Ann: change number {n}", n % 60)).collect();
        assert_eq!(try_pass(&commits.join("\n"), Room::new(100, 4000), count_routine).0, commits.join("\n"));
    }

    #[test]
    fn finds_the_time_of_a_line() {
        for (line, found) in [
            ("2026-09-02 14:30:00 [FATAL] x", "14:30:00"),
            ("web-1  | 2026-09-02T14:30:00.123Z started", "2026-09-02T14:30:00.123Z"),
            ("Nov 24, 2026 10:46:15 AM org.a.B c", "10:46:15"),
            ("[14:10:10] worker", "14:10:10"),
        ] {
            assert_eq!(time(line), Some(found));
        }
        for line in [
            "49943b5,Ann Lee,2026-10-30 08:05:20 -0700,fix it",
            "a line",
            "at 1:2:3",
            "0123456789 0123456789 0123456789 0123456789 0123456789 0123456789 10:00:00",
        ] {
            assert_eq!(time(line), None, "{line}");
        }
    }

    #[test]
    fn a_common_warning_does_not_hide_a_rare_error() {
        let (short, _) = try_pass(&log(400), Room::new(400, 8000), count_routine);
        assert!(short.contains("\n2026-01-01T00:00:17Z ERROR lost the connection id=17\n  at main.rs:4\n  at pool.rs:9\n"), "{short}");
        assert!(short.contains("\n299 times WARN slow answer id=*; 2026-01-01T00:02:41Z to 2026-01-01T00:02:39Z\n"), "{short}");
        assert!(short.matches("WARN slow").count() < 30, "{short}");
    }

    #[test]
    fn a_trace_below_a_line_of_another_program_is_shown() {
        let line = |n: usize| format!("{:10} | 2026-01-01T00:{:02}:{:02}Z LOG: checkpoint {n}", ["web-1", "api-1"][n % 2], n / 60, n % 60);
        let trace = "api-1      | Traceback (most recent call last):\napi-1      |   File \"/app/worker.py\", line 71, in run\napi-1      | _queue.Empty";
        let sql = "web-1      |   SELECT 1\nweb-1      |   FROM a";
        let text: Vec<String> = (0..200)
            .map(|n| {
                if n == 90 {
                    format!("{}\n{trace}", line(n))
                } else if n % 40 == 7 {
                    format!("{}\n{sql}", line(n))
                } else {
                    line(n)
                }
            })
            .collect();
        let (short, left_out) = try_pass(&text.join("\n"), Room::new(400, 8000), count_routine);
        assert!(short.contains(&format!("{}\n{trace}\n", line(90))), "{short}");
        assert!(short.contains("\n99 times web-1 | LOG: checkpoint *; checkpoint 0 (L1) to 198 (L212); 2026-"), "{short}");
        assert!(short.contains("\n5 times api-1 | LOG: checkpoint *; checkpoint 7 (L8) to 167 (L179); 10 further lines below; "), "{short}");
        assert_eq!(left_out.len(), 1);
    }
}
