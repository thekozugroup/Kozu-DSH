//! Logs: what went wrong stays word for word, routine lines are counted.

use std::collections::HashMap;

use crate::page::{Line, Page, Spelling, Step, clip, not_shown};

const MIN: usize = 20;
/// How often a line comes up, apart from its values, before it is routine.
const ROUTINE: usize = 6;
/// Characters of a line where not all lines are shown.
const LENGTH: usize = 400;
/// The last lines are what a reader looks at first.
const TAIL: usize = 10;
/// Words that say how much a line matters.
const LEVELS: [&str; 16] =
    ["trace", "debug", "verbose", "info", "notice", "log", "warn", "warning", "error", "err", "severe", "fatal", "critical", "crit", "alert", "panic"];

/// Only where there is no room for every line, and only where the lines say how
/// much they matter. Rows of a query, commits and files have times as well.
pub fn count_routine(page: &mut Page) {
    let room = page.room;
    if !room.is_limited() {
        return;
    }
    page.each(|lines| {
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
        Step::Spell(count, room.fit(whole, |items| log.spell(items)))
    });
}

fn has_level(line: &str) -> bool {
    let words = line.split(|letter: char| !letter.is_alphanumeric()).filter(|word| !word.is_empty());
    words.take(16).any(|word| LEVELS.contains(&word.to_ascii_lowercase().as_str()))
}

/// The word near the start of a line that holds the time, such as `08:03:13`
/// or `2026-12-31T08:03:13.123Z`.
fn time(line: &str) -> Option<&str> {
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

/// Whether a line speaks of something that went wrong.
pub fn is_telling(line: &str) -> bool {
    line.split(|letter: char| !letter.is_alphanumeric()).any(|word| {
        matches!(
            word.to_ascii_lowercase().as_str(),
            "error"
                | "err"
                | "fatal"
                | "critical"
                | "crit"
                | "panic"
                | "exception"
                | "traceback"
                | "fail"
                | "failed"
                | "failure"
                | "warn"
                | "warning"
                | "denied"
                | "refused"
                | "timeout"
                | "killed"
                | "abort"
                | "aborted"
        )
    })
}

/// A line without its time and its values: `handled GET /items/* in * ms`.
fn shape(line: &str, time: &str) -> String {
    let words = line.split(' ').filter(|word| !word.is_empty() && !word.contains(time)).map(|word| {
        let Some(digit) = word.find(|letter: char| letter.is_ascii_digit()) else { return word.to_owned() };
        // Keep the name before a value, the path before an id, and the
        // bracket that ends both.
        let end = word[..digit].rfind(['=', '/', ':', '[', '(', '-', '_', '#']).map_or(0, |at| at + 1);
        let after = word.trim_end_matches([']', ')', ':', ',', '"']).len();
        format!("{}*{}", &word[..end], &word[after..])
    });
    words.collect::<Vec<_>>().join(" ")
}

/// Lines that are the same apart from their values.
struct Group<'a> {
    count: usize,
    telling: bool,
    last: &'a str,
    /// The smallest and largest value of each `name=number`, and how its
    /// first value was written.
    ranges: Vec<(&'a str, f64, f64, &'a str)>,
}

struct Log<'a, 'b> {
    lines: &'b [Line<'a>],
    /// Of each line that has a time.
    shapes: Vec<Option<String>>,
    groups: HashMap<String, Group<'a>>,
}

impl<'a, 'b> Log<'a, 'b> {
    fn read(lines: &'b [Line<'a>]) -> Self {
        let shapes: Vec<Option<String>> = lines.iter().map(|line| time(line.text).map(|time| shape(line.text, time))).collect();
        let mut groups: HashMap<String, Group> = HashMap::new();
        for (line, shape) in lines.iter().zip(&shapes) {
            let Some((shape, time)) = shape.as_ref().zip(time(line.text)) else { continue };
            let group = groups.entry(shape.clone()).or_insert_with(|| Group { count: 0, telling: is_telling(shape), last: time, ranges: Vec::new() });
            group.count += 1;
            group.last = time;
            for (name, written) in line.text.split(' ').filter_map(|word| word.split_once('=')) {
                let Ok(value) = written.trim_end_matches(|letter: char| letter.is_alphabetic() || letter == '%').parse::<f64>() else { continue };
                match group.ranges.iter_mut().find(|(known, ..)| *known == name) {
                    Some((_, low, high, _)) => (*low, *high) = (low.min(value), high.max(value)),
                    None => group.ranges.push((name, value, value, written)),
                }
            }
        }
        Self { lines, shapes, groups }
    }

    /// Routine lines once each, and up to so many of the others.
    fn spell(&self, items: usize) -> Spelling {
        let kinds = self.groups.values().filter(|group| group.telling).count().max(1);
        // Of each kind of trouble, so that a common one does not hide a rare one.
        let each = (items / kinds).max(2);
        let mut out: Vec<String> = Vec::new();
        let mut seen: HashMap<&str, usize> = HashMap::new();
        let (mut shown, mut hidden) = (0, 0);
        // The first line that is missing since the last one shown.
        let mut gap: Option<usize> = None;
        let mut keep = true;
        for (index, (line, shape)) in self.lines.iter().zip(&self.shapes).enumerate() {
            // What has no time goes where the line before it goes.
            if let Some(shape) = shape {
                let group = &self.groups[shape];
                let times = seen.entry(shape).or_default();
                *times += 1;
                keep = if index + TAIL >= self.lines.len() {
                    true
                } else if group.telling {
                    group.count <= each.saturating_add(1) || *times < each || *times == group.count
                } else {
                    *times == 1 && shown < items || group.count < ROUTINE && shown < items
                };
            }
            if keep {
                if let Some(first) = gap.take() {
                    out.push(not_shown(first, line.number - 1));
                }
                shown += 1;
                out.push(clip(line.text, LENGTH));
            } else {
                gap.get_or_insert(line.number);
                hidden += 1;
            }
        }
        if let Some((first, last)) = gap.zip(self.lines.last()) {
            out.push(not_shown(first, last.number));
        }
        if hidden == 0 {
            return Spelling::whole(&out);
        }
        let mut routine: Vec<(&String, &Group)> = self.groups.iter().filter(|(_, group)| group.count >= ROUTINE).collect();
        routine.sort_by(|one, other| other.1.count.cmp(&one.1.count).then(one.0.cmp(other.0)));
        out.push("[all lines that came up often:]".to_owned());
        out.extend(routine.iter().take(items.max(12)).map(|(shape, group)| group.sum(shape)));
        let mut spelling = Spelling::whole(&out);
        spelling.leave_out(format!("{hidden} of {} log lines", self.lines.len()));
        spelling
    }
}

impl Group<'_> {
    /// `59 times INFO handled GET /items/* status=200 ms=*; ms 10 to 16; last at …`.
    fn sum(&self, shape: &str) -> String {
        let mut shape = shape.to_owned();
        let mut ranges = String::new();
        for (name, low, high, written) in &self.ranges {
            if low < high {
                ranges += &format!("; {name} {low} to {high}");
            } else {
                shape = shape.replacen(&format!("{name}=*"), &format!("{name}={written}"), 1);
            }
        }
        format!("{} times {shape}{ranges}; last at {}", self.count, self.last)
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
            _ => format!("2026-01-01T00:00:{:02}Z INFO handled GET /items/{n} status=200 ms={}", n % 60, 10 + n % 7),
        };
        (0..count).map(line).collect::<Vec<_>>().join("\n")
    }

    #[test]
    fn keeps_what_went_wrong_and_counts_the_rest() {
        assert_eq!(try_pass(&log(60), Room::ALL, count_routine).0, log(60));
        let (short, left_out) = try_pass(&log(60), Room::new(500, 2000), count_routine);
        let tail: Vec<String> = log(60).lines().skip(52).map(str::to_owned).collect();
        assert_eq!(
            short,
            format!(
                "2026-01-01T00:00:00Z INFO handled GET /items/0 status=200 ms=10\n[lines 2-17 not shown]\n2026-01-01T00:00:17Z ERROR lost the connection id=17\n  at main.rs:4\n  at pool.rs:9\n[lines 21-52 not shown]\n{}\n[all lines that came up often:]\n59 times INFO handled GET /items/* status=200 ms=*; ms 10 to 16; last at 2026-01-01T00:00:59Z",
                tail.join("\n")
            )
        );
        assert_eq!(left_out, ["48 of 62 log lines"]);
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
        assert!(short.contains("\n299 times WARN slow answer id=*; id 101 to 399; last at 2026-01-01T00:02:39Z\n"), "{short}");
        assert!(short.matches("WARN slow").count() < 30, "{short}");
    }
}
