//! Reports of failed tests. Where there is no room for all of them: the first
//! ones in full, and of the others what failed, why and where.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::ops::Range;

use crate::page::{self, Kept, Line, Page, Spelling, Step, clip, counted};
use crate::tokens;

/// Reports before any of them is shortened.
const MIN: usize = 3;
/// Characters of a name or a reason.
const LENGTH: usize = 240;
/// Tests with the same reason that are still named one by one.
const NAMES: usize = 40;
/// Reasons that are still told, and lines of the list at the end of a run.
const REASONS: usize = 100;
/// Lines of source above the one that failed, where not all are shown.
const SOURCE: usize = 8;

/// How a program heads the report of one failed test.
#[derive(Clone, Copy, PartialEq)]
enum Head {
    /// `____ test_a ____`
    Pytest,
    /// `  1) a suite`, with the names of inner suites below. Also RSpec.
    Mocha,
    /// `  ● a suite › a test`
    Jest,
    /// ` FAIL  a.test.ts > a suite > a test`
    Vitest,
    /// `test at a.test.js:4:1`
    Node,
    /// `---- a::test stdout ----`
    Cargo,
    /// `FAIL: test_a (tests.A.test_a)`, below a ruler.
    Unittest,
}

struct Failure {
    name: String,
    /// The error itself, never a line of code.
    reason: String,
    /// The line of the test: a file, then a number.
    test: (String, String),
    /// Where the error came up, if that is somewhere else, and the code there.
    raised: String,
    code: String,
    /// Where its report starts in the whole output.
    line: usize,
}

pub fn shorten(page: &mut Page) {
    let room = page.trouble;
    let mut wrong = 0;
    page.each(|lines| {
        let Some(head) = head(lines, 0) else { return Step::Skip(1) };
        let mut starts: Vec<usize> = Vec::new();
        let mut end = 0;
        while end < lines.len() && !(end > 0 && ends(head, lines[end].text)) {
            // The file or the ruler above a head belongs to it. Vitest heads a
            // report with every test that failed the same way.
            let above = end > 0 && starts.last() == Some(&(end - 1)) && before(lines[end - 1].text);
            let more = head == Head::Vitest && end > 0 && lines[end - 1].text.starts_with(" FAIL  ");
            if self::head(lines, end) == Some(head) && !above && !more {
                starts.push(end);
            }
            end += 1;
        }
        // A list of names is no report.
        if end < starts.len() * 4 {
            return Step::Skip(starts.iter().enumerate().take_while(|(index, start)| index == *start).count());
        }
        let ends = starts.iter().skip(1).copied().chain([end]);
        let reports: Vec<Report> = starts.iter().zip(ends).map(|(start, end)| Report::read(head, &lines[*start..end], *start)).collect();
        let whole = reports.iter().map(|report| report.cost).sum();
        wrong += whole;
        if reports.len() < MIN {
            // Each of them stays. What is not about the project may go.
            let kept: Vec<Kept> = reports.iter().flat_map(|report| trim(head, lines, report.from..report.from + report.length)).collect();
            if whole <= room.of(whole) || kept.len() == reports.len() {
                return Step::Report(end);
            }
            let mut note = Spelling::default();
            note.leave_out("calls inside of dependencies, and source far above the line that failed");
            return Step::Keep(end, kept, note);
        }
        let cost = |items: usize| {
            let full = full(&reports, items);
            let kept: usize = reports.iter().zip(&full).filter(|(_, full)| **full).map(|(report, _)| report.kept).sum();
            kept + tokens::count(&list(head, &reports, &full).text)
        };
        let Some(items) = room.items(whole, cost) else { return Step::Report(end) };
        let full = full(&reports, items);
        let kept = reports.iter().zip(&full).filter(|(_, full)| **full).flat_map(|(report, _)| trim(head, lines, report.from..report.from + report.length));
        Step::Keep(end, kept.collect(), list(head, &reports, &full))
    });
    page.wrong += wrong;
}

/// The report of one failed test.
struct Report {
    from: usize,
    length: usize,
    cost: usize,
    /// What it costs without what the project does not say.
    kept: usize,
    /// `None` where no line says what went wrong. Then the report stays.
    failure: Option<Failure>,
}

impl Report {
    fn read(head: Head, lines: &[Line], from: usize) -> Self {
        let cost = |lines: &[Line]| lines.iter().map(Line::cost).sum();
        let kept = trim(head, lines, 0..lines.len()).iter().map(|kept| cost(&lines[kept.lines.clone()]) + tokens::count(&kept.note)).sum();
        Self { from, length: lines.len(), cost: cost(lines), kept, failure: Failure::read(head, lines) }
    }

    fn reason(&self) -> Option<(&str, &str)> {
        self.failure.as_ref().map(|failure| (failure.reason.as_str(), failure.raised.as_str()))
    }
}

/// Which reports are shown, with about so many lines: one for each reason. A
/// second one with the same reason would say nothing new.
fn full(reports: &[Report], items: usize) -> Vec<bool> {
    let mut seen = HashSet::new();
    let mut left = items;
    let mut full = Vec::with_capacity(reports.len());
    for report in reports {
        let fits = report.length <= left && !seen.contains(&report.reason());
        if fits && report.failure.is_some() {
            left -= report.length;
            seen.insert(report.reason());
        }
        full.push(fits || report.failure.is_none());
    }
    full
}

/// The parts of a report that say something about the project: without the
/// calls inside of dependencies, and without the source far above the line
/// that failed. Both can be read where they are.
fn trim(head: Head, lines: &[Line], report: Range<usize>) -> Vec<Kept> {
    let text = |index: usize| lines[index].text;
    // Lines to leave out, with what to say instead.
    let mut gaps: Vec<(Range<usize>, String)> = Vec::new();
    let mut at = report.start;
    while at < report.end {
        // Calls inside of dependencies, one after the other.
        let (mut end, mut calls, mut last) = (at, 0, "");
        while end < report.end
            && let Some(file) = call(head, text(end)).filter(|file| is_foreign(file))
        {
            (end, calls, last) = (end + 1, calls + 1, file);
            if head == Head::Pytest || head == Head::Unittest {
                // The code of the call, and the marks below it.
                end += lines[end..report.end].iter().take_while(|line| line.text.starts_with("    ")).count();
            }
        }
        if calls > 1 {
            let name = last.rsplit(['/', '\\']).next().unwrap_or(last);
            gaps.push((
                at..end,
                format!("[{} inside of dependencies, the last in {name}: {}]", counted(calls, "call"), page::lines(lines[at].number, lines[end - 1].number)),
            ));
            at = end;
            continue;
        }
        if head == Head::Pytest && text(at).trim_start().starts_with("def ") {
            // The source of a function down to the line that failed.
            let own = lines[at..report.end].iter().take_while(|line| line.text.is_empty() || line.text.starts_with([' ', '>'])).count();
            if let Some(failed) = lines[at..at + own].iter().position(|line| line.text.starts_with('>')).map(|index| at + index) {
                let signature = lines[at..failed].iter().position(|line| line.text.trim_end().ends_with(':')).map_or(at + 1, |index| at + index + 1);
                if failed > signature + SOURCE + 4 {
                    let gap = signature..failed - SOURCE;
                    gaps.push((gap.clone(), format!("[source, {} not shown]", page::lines(lines[gap.start].number, lines[gap.end - 1].number))));
                }
                at = failed;
            }
        }
        at += 1;
    }
    let mut kept = Vec::new();
    let mut from = report.start;
    let mut note = String::new();
    for (gap, instead) in gaps {
        kept.push(Kept { note: std::mem::replace(&mut note, instead), lines: from..gap.start });
        from = gap.end;
    }
    kept.push(Kept { note, lines: from..report.end });
    kept
}

/// The file of a call in a trace.
fn call(head: Head, line: &str) -> Option<&str> {
    let text = line.trim_start();
    match head {
        // `src/a.py:12: in get`.
        Head::Pytest if text.len() == line.len() => text.split_once(": in ").and_then(|(place, _)| split_place(place)).map(|(file, _)| file),
        Head::Unittest => text.strip_prefix("File \"").and_then(|rest| rest.split_once("\", line ")).map(|(file, _)| file),
        Head::Pytest => None,
        _ => {
            let rest = ["at ", "❯ ", "# "].iter().find_map(|start| text.strip_prefix(start))?;
            rest.split([' ', '(', ')']).find_map(split_place).map(|(file, _)| file).or(Some(rest).filter(|rest| rest.contains("node:")))
        }
    }
}

/// Whether a file belongs to a dependency or to the language itself.
fn is_foreign(file: &str) -> bool {
    let others =
        ["node_modules/", "site-packages/", "dist-packages/", "/lib/python", "/usr/", "/rustc/", ".cargo/registry", ".rustup/", "/gems/", "node:", "<"];
    others.iter().any(|other| file.contains(other)) || file.starts_with("internal/")
}

fn head(lines: &[Line], at: usize) -> Option<Head> {
    let text = lines.get(at)?.text;
    let is_head = |head: Head| match head {
        Head::Pytest => text.starts_with("___") && text.ends_with("__") && text.contains(' ') && !text.starts_with("_ _"),
        // In the list of all tests, names stand further to the right.
        Head::Mocha => {
            let number = text.strip_prefix("  ").and_then(|text| text.split_once(") ")).map_or("", |(number, _)| number);
            !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
        }
        Head::Jest => text.starts_with("  ● ") && text != "  ● Console",
        Head::Vitest => text.starts_with(" FAIL  "),
        Head::Node => text.starts_with("test at ") && text.ends_with(|last: char| last.is_ascii_digit()),
        Head::Cargo => text.starts_with("---- ") && text.ends_with(" ----"),
        Head::Unittest => (text.starts_with("FAIL: ") || text.starts_with("ERROR: ")) && lines.get(at + 1).is_some_and(|line| line.text.starts_with("-----")),
    };
    if before(text) && !text.starts_with(" FAIL") {
        return head(lines, at + 1).filter(|head| matches!(head, Head::Jest | Head::Unittest));
    }
    [Head::Pytest, Head::Mocha, Head::Jest, Head::Vitest, Head::Node, Head::Cargo, Head::Unittest].into_iter().find(|head| is_head(*head))
}

/// The file above a head of Jest, the ruler above one of Python's unittest.
fn before(text: &str) -> bool {
    text.starts_with("FAIL ") || (text.len() > 20 && text.bytes().all(|byte| byte == b'='))
}

/// Whether the reports are over at a line.
fn ends(head: Head, text: &str) -> bool {
    match head {
        Head::Pytest => text.starts_with("====="),
        Head::Mocha => !text.is_empty() && !text.starts_with([' ', '\t', '-', '+']),
        Head::Jest => text.starts_with("Test Suites:") || text.starts_with("Summary of all failing tests"),
        Head::Vitest => text.trim_start().starts_with("Test Files "),
        Head::Node => false,
        Head::Cargo => text == "failures:" || text.starts_with("test result:"),
        Head::Unittest => text.starts_with("Ran "),
    }
}

/// What failed, why and where, for the reports that do not stay. Tests with
/// the same reason share a line for it.
fn list(head: Head, reports: &[Report], full: &[bool]) -> Spelling {
    let mut reasons: Vec<((&str, &str), Vec<&Failure>)> = Vec::new();
    for failure in reports.iter().zip(full).filter(|(_, full)| !**full).filter_map(|(report, _)| report.failure.as_ref()) {
        let reason = (failure.reason.as_str(), failure.raised.as_str());
        match reasons.iter_mut().find(|(known, _)| *known == reason) {
            Some((_, failures)) => failures.push(failure),
            None => reasons.push((reason, vec![failure])),
        }
    }
    let rest: usize = reasons.iter().map(|(_, failures)| failures.len()).sum();
    if rest == 0 {
        return Spelling::default();
    }
    if reasons.len() > REASONS {
        reasons.sort_by_key(|(_, failures)| Reverse(failures.len()));
    }
    let others: Vec<&Failure> = reasons.split_off(reasons.len().min(REASONS)).into_iter().flat_map(|(_, failures)| failures).collect();
    let what = counted(rest, if rest < reports.len() { "more failure" } else { "failure" });
    let mut out = vec![format!("[{what} by reason; in brackets the line of the test, then L and the line of the full output where its report starts]")];
    for ((reason, raised), failures) in &reasons {
        let shown = reports.iter().zip(full).any(|(report, full)| *full && report.reason() == Some((reason, raised)));
        let code = Some(failures[0].code.as_str()).filter(|code| !code.is_empty()).map_or(String::new(), |code| format!(" by `{code}`"));
        let raised = if raised.is_empty() { String::new() } else { format!(" (raised at {raised}{code})") };
        out.push(format!("{}: {reason}{raised}", counted(failures.len(), if shown { "more time" } else { "time" })));
        // Each file with its tests.
        let mut files: Vec<(&str, Vec<String>)> = Vec::new();
        for failure in failures.iter().take(NAMES) {
            let (file, line) = &failure.test;
            let line = if line.is_empty() { String::new() } else { format!("{line}, ") };
            let test = format!("{} ({line}L{})", failure.name, failure.line);
            match files.iter_mut().find(|(known, _)| known == file) {
                Some((_, tests)) => tests.push(test),
                None => files.push((file, vec![test])),
            }
        }
        out.extend(files.iter().map(|(file, tests)| format!("  {}{}", if file.is_empty() { String::new() } else { format!("{file}: ") }, tests.join("; "))));
        if failures.len() > NAMES {
            out.push(format!("  … and {} more in {}", failures.len() - NAMES, sums(&failures[NAMES..])));
        }
    }
    if !others.is_empty() {
        out.push(format!("[{}, for other reasons, in {}]", counted(others.len(), "more failure"), sums(&others)));
    }
    let mut spelling = Spelling::whole(&out);
    spelling.leave_out(format!("code and traces of {rest} of {} failed tests", reports.len()));
    // Pytest names them again in the list at the end.
    if !others.is_empty() && head != Head::Pytest {
        spelling.leave_out(format!("names and reasons of {} of {} failed tests", others.len(), reports.len()));
    }
    spelling
}

/// The files of failures, with the number of them in each.
fn sums(failures: &[&Failure]) -> String {
    let mut files: Vec<(&str, usize)> = Vec::new();
    for failure in failures {
        match files.iter_mut().find(|(known, _)| *known == failure.test.0) {
            Some((_, times)) => *times += 1,
            None => files.push((&failure.test.0, 1)),
        }
    }
    files.sort_by_key(|(_, times)| Reverse(*times));
    let rest: usize = files.split_off(files.len().min(NAMES)).iter().map(|(_, times)| times).sum();
    let named = files.iter().map(|(file, times)| format!("{} ({times})", if file.is_empty() { "unknown files" } else { file }));
    named.chain((rest > 0).then(|| format!("other files ({rest})"))).collect::<Vec<_>>().join(", ")
}

/// The list at the end of a run of pytest: a file is named once. Where there
/// is no room, tests that are named above are only counted.
pub fn gather_summary(page: &mut Page) {
    let limited = page.trouble.is_limited();
    let above = if limited { page.text() } else { String::new() };
    // The heads of the reports, and the lines with the names of the others.
    let above = above.split("\nFAILED ").next().unwrap_or("").lines();
    let above: Vec<&str> = above.filter(|line| line.starts_with("__") || line.starts_with("  ") && !line.starts_with("   ")).collect();
    page.each(|lines| {
        let parse = |line: &'_ str| -> Option<(String, String)> {
            let (head, test) = line.split_once("::").filter(|(head, _)| head.starts_with("FAILED ") || head.starts_with("ERROR "))?;
            Some((head.to_owned(), test.to_owned()))
        };
        let found: Vec<(String, String)> = lines.iter().map_while(|line| parse(line.text)).collect();
        if found.len() < 5 {
            return Step::Skip(found.len());
        }
        let name = |test: &str| format!(" {} ", test.split_once(" - ").map_or(test, |(name, _)| name).replace("::", "."));
        let mut times: HashMap<String, usize> = HashMap::new();
        found.iter().for_each(|(_, test)| *times.entry(name(test)).or_default() += 1);
        let is_known = |(head, test): &&(String, String)| {
            let name = name(test);
            // Two files can have tests of the same name.
            let file = head.split_once(' ').filter(|_| times[&name] > 1).map_or("", |(_, file)| file);
            above.iter().any(|line| line.contains(&name) && line.trim_start().starts_with(file))
        };
        let (known, others): (Vec<_>, Vec<_>) = found.iter().partition(|test| limited && is_known(test));
        let shown = if limited { others.len().min(REASONS) } else { others.len() };
        let mut out: Vec<String> = Vec::new();
        for same in others[..shown].chunk_by(|one, other| one.0 == other.0) {
            out.push(format!("{}::", same[0].0));
            out.extend(same.iter().map(|(_, test)| format!("  {test}")));
        }
        let rest = others.len() - shown;
        match (known.len(), rest) {
            (0, 0) => {}
            (known, 0) => out.push(format!("[{}, {}named above]", counted(known, "test"), if shown == 0 { "all " } else { "" })),
            (0, rest) => out.push(format!("[{} not shown]", counted(rest, "more test"))),
            (known, rest) => out.push(format!("[{} named above, {rest} more not shown]", counted(known, "test"))),
        }
        let mut spelling = Spelling::whole(&out);
        if !known.is_empty() {
            spelling.leave_out("the lines of the list of failed tests that are named above it");
        }
        if rest > 0 {
            spelling.leave_out(format!("{rest} of {} lines of the list of failed tests", found.len()));
        }
        Step::Spell(found.len(), spelling)
    });
}

impl Failure {
    fn read(head: Head, report: &[Line]) -> Option<Self> {
        let mut lines: Vec<&str> = report.iter().map(|line| line.text).filter(|line| !before(line) || line.starts_with(" FAIL")).collect();
        let first = lines.remove(0);
        let mut name = match head {
            Head::Pytest => first.trim_matches(['_', ' ']),
            Head::Mocha => first.split_once(") ").map_or(first, |(_, name)| name),
            Head::Jest => first.trim_start_matches([' ', '●']),
            Head::Vitest => first.trim_start_matches(" FAIL  "),
            Head::Node => lines.first().map_or(first, |line| line.trim_start_matches(['✖', ' ']).rsplit_once(" (").map_or(*line, |(name, _)| name)),
            Head::Cargo => first.trim_matches(['-', ' ']).trim_end_matches(" stdout"),
            // `FAIL: test_a (tests.A.test_a)`: what is in brackets names it alone.
            Head::Unittest => {
                let name = first.split_once(": ").map_or(first, |(_, name)| name);
                name.split_once(" (").filter(|(short, long)| long.trim_end_matches(')').ends_with(short)).map_or(name, |(_, long)| long.trim_end_matches(')'))
            }
        }
        .to_owned();
        match head {
            Head::Mocha => {
                // The names of the inner suites, down to the test with a colon.
                let inner = lines.iter().position(|line| line.ends_with(':')).filter(|end| *end < 12);
                for line in lines.drain(..inner.map_or(0, |end| end + 1)) {
                    name = format!("{name} › {}", line.trim().trim_end_matches(':'));
                }
            }
            Head::Vitest => {
                // The other tests of the same file that failed the same way.
                let file = first.trim_start_matches(" FAIL  ").split(" > ").next().unwrap_or("");
                let more = lines.iter().take_while(|line| line.starts_with(" FAIL  ")).count();
                for line in lines.drain(..more) {
                    let other = line.trim_start_matches(" FAIL  ");
                    name = format!("{name}, {}", other.strip_prefix(file).map_or(other, |rest| rest.trim_start_matches([' ', '>'])));
                }
            }
            Head::Node if !lines.is_empty() => {
                lines.remove(0);
            }
            _ => {}
        }
        let reason = reason(head, &lines).filter(|reason| !reason.is_empty())?;
        // Python names the place of the error last, the others name it first.
        let mut places: Vec<(&str, &str)> = lines.iter().filter_map(|line| place(head, line)).collect();
        if !matches!(head, Head::Pytest | Head::Unittest) {
            places.reverse();
        }
        if let Some(test) = first.strip_prefix("test at ").and_then(split_place) {
            places.insert(0, test);
        }
        let raised = places.last().copied();
        // The line of a Rust test is not in its report.
        let test = places.first().copied().filter(|_| head != Head::Cargo);
        let elsewhere = raised.filter(|raised| Some(*raised) != test);
        let (file, line) = test.unwrap_or(("", ""));
        let name = name.strip_prefix(file).map_or(name.as_str(), |rest| rest.trim_start_matches([' ', '>']));
        Some(Self {
            name: clip(name, LENGTH),
            reason: clip(&reason, LENGTH),
            test: (file.to_owned(), line.to_owned()),
            raised: elsewhere.map_or(String::new(), |(file, line)| format!("{file}:{line}")),
            code: raising(head, &lines).map_or(String::new(), |code| clip(code, LENGTH / 2)),
            line: report[0].number,
        })
    }
}

/// What went wrong, in one line. `None` where no line of the report says it.
fn reason(head: Head, lines: &[&str]) -> Option<String> {
    let words = |line: &str| line.split_whitespace().collect::<Vec<_>>().join(" ");
    let found: Vec<String> = match head {
        Head::Pytest => {
            // The last error is the one that ended the test.
            let marked = |line: &&str| line.starts_with("E  ");
            let last = lines.iter().rposition(marked)?;
            let first = lines[..last].iter().rposition(|line| !marked(line)).map_or(0, |index| index + 1);
            let own = lines[first..=last].iter().map(|line| words(line.trim_start_matches('E')));
            own.filter(|line| !line.is_empty() && !["Use -v", "Full diff", "...Full", "Omitting"].iter().any(|start| line.starts_with(start))).take(3).collect()
        }
        Head::Unittest => {
            // Below the last place, the code is indented and the error is not.
            let last = lines.iter().rposition(|line| line.trim_start().starts_with("File \""))?;
            lines[last + 1..].iter().filter(|line| !line.is_empty() && !line.starts_with(' ')).take(1).map(|line| words(line)).collect()
        }
        Head::Cargo => match lines.iter().position(|line| line.contains("panicked at")) {
            // Before Rust 1.73, the reason stood in the same line.
            Some(at) if lines[at].contains("panicked at '") => vec![words(lines[at].split_once("panicked at ")?.1)],
            Some(at) => {
                let own = lines[at + 1..].iter().take_while(|line| !line.starts_with("note:") && !line.starts_with("stack backtrace:"));
                own.filter(|line| !line.trim().is_empty()).take(4).map(|line| words(line)).collect()
            }
            None => lines.iter().filter(|line| line.starts_with("Error: ")).take(1).map(|line| words(line)).collect(),
        },
        _ => message(lines).iter().map(|line| words(line)).collect(),
    };
    Some(found.join("; "))
}

/// The code that raised the last error of a Python test.
fn raising<'a>(head: Head, lines: &[&'a str]) -> Option<&'a str> {
    let marks = |line: &str| line.bytes().all(|byte| matches!(byte, b' ' | b'^' | b'~'));
    match head {
        Head::Pytest => {
            let last = lines.iter().rposition(|line| line.starts_with("E  "))?;
            let error = lines[..last].iter().rposition(|line| !line.starts_with("E  "))?;
            // Below `>`, a statement can go on. In short traces there is no `>`.
            let place = lines[..=error].iter().rposition(|line| line.starts_with(|first: char| !matches!(first, ' ' | '>'))).unwrap_or(0);
            let marked = lines[place..=error].iter().rfind(|line| line.starts_with('>'));
            let code = marked.or_else(|| lines[place..=error].iter().skip(1).rfind(|line| line.starts_with("    ") && !marks(line)))?;
            Some(code.trim_start_matches('>').trim())
        }
        Head::Unittest => {
            let place = lines.iter().rposition(|line| line.trim_start().starts_with("File \""))?;
            lines.get(place + 1).filter(|line| line.starts_with("    ") && !marks(line)).map(|line| line.trim())
        }
        _ => None,
    }
}

/// The error at the start of a report of JavaScript or Ruby.
fn message<'a>(lines: &[&'a str]) -> Vec<&'a str> {
    // `  12 | code`, `> 12 | code` and `| ^` below it.
    let is_code = |text: &str| text.trim_start_matches(|letter: char| letter.is_ascii_digit() || matches!(letter, '>' | ' ')).starts_with('|');
    let is_trace = |text: &str| ["at ", "❯ ", "# ./", "# /"].iter().any(|start| text.starts_with(start));
    // `- Expected`, `+ Received` and `+ expected - actual`.
    let is_legend = |text: &str| {
        let word = text.strip_prefix(['-', '+']).map_or(String::new(), |rest| rest.trim_start().to_ascii_lowercase());
        ["expected", "received", "actual", "snapshot"].iter().any(|start| word.starts_with(start))
    };
    let body: Vec<&str> =
        lines.iter().map(|line| line.trim()).filter(|text| !text.is_empty() && !is_code(text) && !is_trace(text) && !is_legend(text)).collect();
    let Some(first) = body.first() else { return Vec::new() };
    let mut found = vec![*first];
    // `Failure/Error: the code`, and `Expected values to be equal:`.
    let more = usize::from(first.ends_with(':') || first.starts_with("Failure/Error:")) * 2;
    found.extend(body.iter().skip(1).take(more));
    let starts = ["Expected", "Received", "expected", "got:", "actual", "left:", "right:"];
    let values = |text: &&&str| starts.iter().any(|start| text.starts_with(start)) && text.contains([':', ' ']);
    let compared: Vec<&&str> = body.iter().skip(1 + more).take(12).filter(values).take(2).collect();
    if compared.is_empty() && more == 0 {
        // The first lines that differ.
        let differs = |sign: char| body.iter().skip(1).find(|text| text.starts_with(sign) && text.len() > 1);
        found.extend(['-', '+'].into_iter().filter_map(differs));
    }
    found.extend(compared);
    found.dedup();
    found
}

/// The place in a line of a trace, if it belongs to the project.
fn place(head: Head, line: &str) -> Option<(&str, &str)> {
    let text = line.trim_start();
    let found = if let Some(rest) = text.strip_prefix("File \"") {
        let (file, rest) = rest.split_once("\", line ")?;
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        (file, &rest[..digits])
    } else if head == Head::Pytest && text.len() == line.len() || ["at ", "❯ ", "# ", "thread '"].iter().any(|start| text.starts_with(start)) {
        let mut words = text.split([' ', '(', ')', '\t', '"', '\'', '[', ']']);
        // pytest starts a line with it.
        if head == Head::Pytest { words.next().and_then(split_place) } else { words.find_map(split_place) }?
    } else {
        return None;
    };
    (!is_foreign(found.0)).then_some(found)
}

/// `src/a.ts:12:5` as its file and what follows it.
fn split_place(word: &str) -> Option<(&str, &str)> {
    let word = word.trim_end_matches([',', ':']).trim_end_matches(":in").trim_start_matches("file://");
    let mut file = word;
    for _ in 0..2 {
        match file.rsplit_once(':') {
            Some((rest, number)) if !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()) => file = rest,
            _ => break,
        }
    }
    let known = file.len() < word.len() && file.contains(['.', '/']) && file.contains(|letter: char| letter.is_alphabetic());
    known.then(|| (file, &word[file.len() + 1..]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    /// What becomes of twenty reports where there is only room for one or two.
    fn short(reports: impl Fn(usize) -> String, end: &str) -> String {
        let all: Vec<String> = (1..=20).map(reports).collect();
        let text = format!("{}\n{end}", all.join("\n"));
        let (short, left_out) = try_pass(&text, Room::new(300, 1000), shorten);
        assert!(left_out.len() == 1 && left_out[0].ends_with("of 20 failed tests"), "{short}\n{left_out:?}");
        assert!(short.ends_with(end), "{short}");
        // The number behind the L leads to the report.
        for (at, _) in short.match_indices("L").filter(|(at, _)| short[at + 1..].starts_with(|next: char| next.is_ascii_digit())) {
            let number: String = short[at + 1..].chars().take_while(char::is_ascii_digit).collect();
            let head = text.lines().nth(number.parse::<usize>().expect("a number") - 1).expect("a line");
            assert!(["___", "  ", "FAIL", " FAIL", "test at", "----", "===="].iter().any(|start| head.starts_with(start)), "{number}: {head}");
        }
        assert!(short.contains("the report starts]") || short.contains("its report starts]"), "{short}");
        let from = short.find(" by reason; in brackets").expect("the list");
        without_numbers(short[from..].split_once('\n').expect("a list below").1)
    }

    /// The text with `L#` for every line of the full output.
    fn without_numbers(text: &str) -> String {
        let mut parts = text.split('L');
        let first = parts.next().unwrap_or("").to_owned();
        parts.fold(first, |out, part| {
            let rest = part.trim_start_matches(|letter: char| letter.is_ascii_digit());
            format!("{out}L{}{rest}", if rest.len() < part.len() { "#" } else { "" })
        })
    }

    #[test]
    fn python_names_the_error_and_both_places() {
        let code = "\n    def helper(self):\n        return self.value\n        # more of the source around it\n";
        let list = short(
            |n| {
                format!(
                    "______ TestA.test_{n} ______\n{code}\ntests/test_a.py:{n}: \n_ _ _ _ _ _ _\n>       raise KeyError('x')\nE       KeyError: 'x'\n\nsrc/a.py:7: KeyError"
                )
            },
            "===== 20 failed in 1.2s =====",
        );
        assert!(list.contains(" times: KeyError: 'x' (raised at src/a.py:7 by `raise KeyError('x')`)\n  tests/test_a.py: TestA.test_"), "{list}");
        assert!(list.ends_with("; TestA.test_19 (19, L#); TestA.test_20 (20, L#)\n===== 20 failed in 1.2s ====="), "{list}");
        // Short traces have the code below its place, and marks below the code.
        let list = short(
            |n| {
                format!(
                    "______ test_{n} ______\ntests/test_a.py:{n}: in test_{n}\n    assert load(\n    ^^^^^\nsrc/a.py:7: in load\n    return self.items[name]\n           ~~~~~~~~~~^^^^^^\nE   KeyError: 'x'\n{code}"
                )
            },
            "===== 20 failed in 1.2s =====",
        );
        assert!(list.contains(" times: KeyError: 'x' (raised at src/a.py:7 by `return self.items[name]`)\n  tests/test_a.py: test_"), "{list}");
        let list = short(
            |n| {
                format!(
                    "======================================================================\nERROR: test_{n} (tests.test_b.TestB.test_{n})\n----------------------------------------------------------------------\nTraceback (most recent call last):\n  File \"/srv/tests/test_b.py\", line {n}, in test_{n}\n    self.assertEqual(name(item), 'x')\n                     ~~~~^^^^^^\n  File \"/srv/shop/cart.py\", line 6, in name\n    return item[\"name\"]\n           ~~~~^^^^^^^^\nKeyError: 'name'\n"
                )
            },
            "Ran 20 tests in 0.1s",
        );
        assert!(
            list.contains(
                " times: KeyError: 'name' (raised at /srv/shop/cart.py:6 by `return item[\"name\"]`)\n  /srv/tests/test_b.py: tests.test_b.TestB.test_"
            ),
            "{list}"
        );
    }

    #[test]
    fn javascript_names_the_error_and_never_a_line_of_code() {
        let trace = "      at Test.assert (node_modules/supertest/lib/test.js:432:23)\n      at process.run (node:internal/task_queues:89:21)\n".repeat(4);
        let list = short(
            |n| {
                format!(
                    "  {n}) shop\n       when empty\n         adds {n}:\n     Error: expected 1, got {n}\n      at check (test/help.js:5:1)\n      at Context.<anonymous> (test/shop.js:{n}:12)\n{trace}"
                )
            },
            "npm error code 20",
        );
        assert!(
            list.contains("1 time: Error: expected 1, got 20 (raised at test/help.js:5:1)\n  test/shop.js: shop › when empty › adds 20 (20:12, L#)\n"),
            "{list}"
        );
        let list = short(
            |n| {
                format!(
                    "FAIL src/a{n}.test.js\n  ● list › sorts {n}\n\n    expect(received).toBe(expected) // Object.is equality\n\n    Expected: 1\n    Received: {n}\n\n      3 |   throw new Error('x')\n    > 4 |   expect(a).toBe(1)\n        |             ^\n\n      at Object.<anonymous> (src/a{n}.test.js:4:5)\n"
                )
            },
            "Test Suites: 20 failed, 20 total",
        );
        assert!(
            list.contains(
                "1 time: expect(received).toBe(expected) // Object.is equality; Expected: 1; Received: 20\n  src/a20.test.js: list › sorts 20 (4:5, L#)\n"
            ),
            "{list}"
        );
        // The line of code has a word that looks like a reason.
        let list = short(
            |n| {
                format!(
                    " FAIL  test/b{n}.test.ts > sum > adds\n FAIL  test/b{n}.test.ts > sum > adds again\nReferenceError: describe is not defined\n ❯ test/b{n}.test.ts:2:1\n      1| const sum = 1\n      2| for (const [name, expected] of [['nothing', 0]]) {{\n       | ^\n\n⎯⎯⎯⎯⎯⎯[{n}/20]⎯\n"
                )
            },
            " Test Files  20 failed (20)",
        );
        assert!(list.contains(" times: ReferenceError: describe is not defined\n  test/b"), "{list}");
        assert!(list.contains("\n  test/b20.test.ts: sum > adds, sum > adds again (2:1, L#)\n"), "{list}");
        let list = short(
            |n| {
                format!(
                    "test at test/c.test.js:{n}:1\n✖ part {n} (1.2ms)\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n  + actual - expected\n\n  + 1\n  - 2\n\n      at TestContext.<anonymous> (file:///srv/test/c.test.js:{n}:9)\n      at Test.run (node:internal/test_runner/test:1:2)\n"
                )
            },
            "",
        );
        assert!(list.contains("AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:; + 1; - 2"), "{list}");
    }

    #[test]
    fn rust_names_what_the_panic_says() {
        let list = short(
            |n| {
                format!(
                    "---- shop::adds_{n} stdout ----\n\nthread 'shop::adds_{n}' panicked at src/shop.rs:{n}:9:\nassertion `left == right` failed\n  left: 1\n right: {n}\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n"
                )
            },
            "failures:\n    shop::adds_20",
        );
        assert!(
            list.contains("1 time: assertion `left == right` failed; left: 1; right: 20 (raised at src/shop.rs:20:9)\n  shop::adds_20 (L#)\nfailures:"),
            "{list}"
        );
    }

    #[test]
    fn one_report_of_each_reason_stays() {
        let one = |n: usize| {
            let error = if n == 15 { "ValueError: no" } else { "KeyError: 'x'" };
            format!("______ test_{n} ______\n\n    def test_{n}():\n>       call({n})\nE       {error}\n\ntests/test_a.py:{n}: Error")
        };
        let text = format!("{}\n===== 20 failed =====", (1..=20).map(one).collect::<Vec<_>>().join("\n"));
        let (short, left_out) = try_pass(&text, Room::new(400, 1000), shorten);
        assert!(short.contains(&one(1)) && short.contains(&one(15)), "{short}");
        assert!(short.contains("more times: KeyError: 'x'\n"), "{short}");
        assert_eq!(left_out.len(), 1);
        // Without a reason in it, a report is not shortened.
        let silent = |n: usize| format!("______ test_{n} ______\n\n    def test_{n}():\n        call({n})\n        call({n})");
        let text = format!("{}\n===== 20 failed =====", (1..=20).map(silent).collect::<Vec<_>>().join("\n"));
        assert_eq!(try_pass(&text, Room::new(400, 1000), shorten).0, text);
    }

    #[test]
    fn a_report_is_shown_without_what_is_not_about_the_project() {
        let source: String = (0..30).map(|n| format!("        value{n} = prepare(item, {n})\n")).collect();
        let calls: String = (0..4)
            .map(|n| format!("venv/lib/python3.13/site-packages/web/part{n}.py:{n}: in call\n    return self.next(request)\n           ^^^^^^^^^^^^^^^^^^\n"))
            .collect();
        let one = |n: usize| {
            format!(
                "______ test_{n} ______\n\n    def test_{n}(\n        self,\n    ):\n{source}>       run({n})\n\ntests/test_a.py:{n}: \n_ _ _ _ _ _ _\n{calls}src/shop.py:9: in run\n    raise KeyError('x{n}')\nE   KeyError: 'x{n}'"
            )
        };
        let wanted =
            |n: usize| format!("______ test_{n} ______\n\n    def test_{n}(\n        self,\n    ):\n[source, lines 6-27 not shown]\n        value22 = ");
        // One or two reports always stay.
        let text = format!("{}\n===== 1 failed =====", one(1));
        let (short, left_out) = try_pass(&text, Room::new(100, 1000), shorten);
        assert!(short.starts_with(&wanted(1)), "{short}");
        assert!(short.contains("\n_ _ _ _ _ _ _\n[4 calls inside of dependencies, the last in part3.py: lines 40-51]\nsrc/shop.py:9: in run\n    raise KeyError('x1')\nE   KeyError: 'x1'\n===== 1 failed ====="), "{short}");
        assert_eq!(left_out, ["calls inside of dependencies, and source far above the line that failed"]);
        assert_eq!(try_pass(&text, Room::ALL, shorten).0, text);
        // JavaScript names its calls in one line each.
        let calls: String = (0..5).map(|n| format!("      at Layer.next (node_modules/express/lib/part{n}.js:{n}:1)\n")).collect();
        let text = format!("  1) adds:\n     Error: no\n      at sum (src/sum.js:3:1)\n{calls}      at process.run (node:internal/task:1:1)\n\nend");
        let (short, _) = try_pass(&text, Room::new(10, 1000), shorten);
        assert_eq!(short, "  1) adds:\n     Error: no\n      at sum (src/sum.js:3:1)\n[6 calls inside of dependencies, the last in task: lines 4-9]\n\nend");
    }

    #[test]
    fn names_the_file_of_many_tests_once() {
        let list: Vec<String> =
            (0..6).map(|n| format!("FAILED tests/test_a.py::test_{n} - KeyError: 'x...")).chain(["ERROR tests/test_b.py::test_c".to_owned()]).collect();
        let list = list.join("\n");
        let (short, _) = try_pass(&list, Room::ALL, gather_summary);
        assert!(
            short.starts_with("FAILED tests/test_a.py::\n  test_0 - KeyError: 'x...\n  test_1") && short.ends_with("\nERROR tests/test_b.py::\n  test_c"),
            "{short}"
        );
        // Without room for all, the list says nothing new below the reports.
        let reports = (0..6).map(|n| format!("___ test_{n} ___\nE  KeyError\n")).collect::<String>() + "___ ERROR at setup of test_c ___";
        let (short, _) = try_pass(&format!("{reports}\n{list}"), Room::new(10, 1000), gather_summary);
        assert_eq!(short, format!("{reports}\n[7 tests, all named above]"));
        let (short, _) = try_pass(&format!("___ test_0 ___\n{list}"), Room::new(10, 1000), gather_summary);
        assert!(short.starts_with("___ test_0 ___\nFAILED tests/test_a.py::\n  test_1 - ") && short.ends_with("\n  test_c\n[1 test, named above]"), "{short}");
        // A test of the same name in another file is another test.
        let list: Vec<String> =
            ["a", "b"].iter().flat_map(|file| (0..9).map(move |n| format!("FAILED tests/test_{file}.py::test_{n} - KeyError: 'name'"))).collect();
        let (short, _) = try_pass(&format!("  tests/test_a.py: test_4 (3, L1)\n{}", list.join("\n")), Room::new(10, 1000), gather_summary);
        assert!(
            short.contains("  test_3 - KeyError: 'name'\n  test_5 - ")
                && short.ends_with("  test_8 - KeyError: 'name'\n[1 test, named above]")
                && short.matches("\n  test_4 - ").count() == 1,
            "{short}"
        );
    }

    #[test]
    fn hundreds_of_reasons_are_not_all_told() {
        let one = |n: usize| {
            format!(
                "______ test_{n} ______\n\n    def test_{n}():\n>       call({n})\nE       KeyError: {}\n\ntests/test_{}.py:{n}: KeyError",
                n.min(300),
                n % 7
            )
        };
        let reports: Vec<String> = (1..=310).map(one).collect();
        let list: Vec<String> = (1..=310).map(|n| format!("FAILED tests/test_{}.py::test_{n} - KeyError: {}", n % 7, n.min(300))).collect();
        let text = format!("{}\n===== short test summary info =====\n{}\n===== 310 failed =====", reports.join("\n"), list.join("\n"));
        let mut page = Page::new(&text, Room::new(100, 1000));
        shorten(&mut page);
        gather_summary(&mut page);
        let short = page.text();
        // The reason that comes up most is told first.
        assert!(short.contains("starts]\n11 times: KeyError: 300\n  tests/test_6.py: test_300 (300, L"), "{short}");
        assert_eq!(short.matches(" time: KeyError: ").count(), REASONS - 1);
        assert!(short.contains("\n[200 more failures, for other reasons, in tests/test_"), "{short}");
        let sums: usize = short
            .split(" for other reasons, in ")
            .nth(1)
            .and_then(|rest| rest.lines().next())
            .into_iter()
            .flat_map(|line| line.split(['(', ')']))
            .filter_map(|part| part.parse::<usize>().ok())
            .sum();
        assert_eq!(sums, 200, "{short}");
        // The list at the end names tests that are not named above.
        assert!(short.ends_with("  test_199 - KeyError: 199\n[110 tests named above, 100 more not shown]\n===== 310 failed ====="), "{short}");
        for n in 1..=199 {
            assert_eq!(short.matches(&format!(" test_{n} ")).count(), 1, "{n}: {short}");
        }
    }

    #[test]
    fn a_list_of_names_is_no_report() {
        let text: Vec<String> = (1..40).map(|n| format!("  {n}) should add {n}")).collect();
        assert_eq!(try_pass(&text.join("\n"), Room::new(10, 1000), shorten).0, text.join("\n"));
    }
}
