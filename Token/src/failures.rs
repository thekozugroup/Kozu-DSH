//! Reports of failed tests. Where there is no room for all of them: the first
//! ones in full, and of the others what failed, why and where.

use crate::log::is_telling;
use crate::page::{Line, Page, Spelling, Step, clip, counted};

/// Reports before any of them is shortened.
const MIN: usize = 3;
/// Characters of a name or a reason.
const LENGTH: usize = 240;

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
    reason: String,
    place: String,
    /// Where its report starts in the whole output.
    line: usize,
}

pub fn shorten(page: &mut Page) {
    let room = page.room;
    if !room.is_limited() {
        return;
    }
    page.each(|lines| {
        let Some(head) = head(lines, 0) else { return Step::Skip(1) };
        let mut starts = Vec::new();
        let mut end = 0;
        while end < lines.len() && !(end > 0 && ends(head, lines[end].text)) {
            // The file or the ruler above a head belongs to it.
            let is_head = self::head(lines, end) == Some(head) && !(end > 0 && starts.last() == Some(&(end - 1)) && before(lines[end - 1].text));
            if is_head {
                starts.push(end);
            }
            end += 1;
        }
        // A list of names is no report.
        if starts.len() < MIN || end < starts.len() * 4 {
            return Step::Skip(1);
        }
        let ends = starts.iter().skip(1).copied().chain([end]);
        let reports: Vec<&[Line]> = starts.iter().zip(ends).map(|(start, end)| &lines[*start..end]).collect();
        let all: Vec<String> = lines[..end].iter().map(|line| line.text.to_owned()).collect();
        Step::Spell(end, room.fit(Spelling::whole(&all), |items| spell(head, &reports, items)))
    });
}

fn head(lines: &[Line], at: usize) -> Option<Head> {
    let text = lines.get(at)?.text;
    let is_head = |head: Head| match head {
        Head::Pytest => text.starts_with("___") && text.ends_with("__") && text.contains(' ') && !text.starts_with("_ _"),
        Head::Mocha => {
            text.trim_start().split_once(") ").is_some_and(|(number, _)| !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit()))
                && text.starts_with("  ")
                && !text.starts_with("     ")
        }
        Head::Jest => text.starts_with("  ● "),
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

/// So many lines of the first reports. The others share a line for the reason
/// when it is the same.
fn spell(head: Head, reports: &[&[Line]], items: usize) -> Spelling {
    let mut out: Vec<String> = Vec::new();
    let mut full = 0;
    while full < reports.len() && out.len() + reports[full].len() <= items {
        out.extend(reports[full].iter().map(|line| line.text.to_owned()));
        full += 1;
    }
    let mut reasons: Vec<(String, Vec<Failure>)> = Vec::new();
    for report in &reports[full..] {
        let failure = Failure::read(head, report);
        match reasons.iter_mut().find(|(reason, _)| *reason == failure.reason) {
            Some((_, failures)) => failures.push(failure),
            None => reasons.push((failure.reason.clone(), vec![failure])),
        }
    }
    let rest = reports.len() - full;
    if rest > 0 {
        let line = reports[full][0].number;
        let what = counted(rest, if full > 0 { "more failure" } else { "failure" });
        out.push(format!("[{what} only by name, place and reason; L{line}: the report starts at line {line} of the full output]"));
    }
    for (reason, failures) in &reasons {
        let named = |failure: &Failure| match (failure.place.as_str(), failure.line) {
            ("", line) => format!("{} (L{line})", failure.name),
            (place, line) => format!("{} ({place}, L{line})", failure.name),
        };
        if let [failure] = &failures[..] {
            out.push(format!("{}: {reason}", named(failure)));
        } else {
            out.push(format!("{}: {reason}", counted(failures.len(), "time")));
            // One name left out would cost as much as it spares.
            let most = if failures.len() <= items.max(12) + 1 { failures.len() } else { items.max(12) };
            out.extend(failures[..most].iter().map(|failure| format!("  {}", named(failure))));
            if most < failures.len() {
                out.push(format!("  … and {} more in {}", failures.len() - most, files(&failures[most..]).join(", ")));
            }
        }
    }
    let mut spelling = Spelling::whole(&out);
    if rest > 0 {
        spelling.leave_out(format!("code and traces of {rest} of {} failed tests", reports.len()));
    }
    spelling
}

/// The files of failures, with the number of them in each.
fn files(failures: &[Failure]) -> Vec<String> {
    let mut files: Vec<(&str, usize)> = Vec::new();
    for failure in failures {
        let file = failure.place.split(':').next().unwrap_or("");
        match files.iter_mut().find(|(known, _)| *known == file) {
            Some((_, times)) => *times += 1,
            None => files.push((file, 1)),
        }
    }
    files.iter().map(|(file, times)| format!("{} ({times})", if file.is_empty() { "unknown files" } else { file })).collect()
}

/// The list at the end of a run of pytest: a file is named once, and a reason
/// only where no report above gives it in full.
pub fn gather_summary(page: &mut Page) {
    let reported = page.room.is_limited() && page.source.contains("= FAILURES =");
    page.each(|lines| {
        let parse = |line: &'_ str| -> Option<(String, String)> {
            let (head, test) = line.split_once("::").filter(|(head, _)| head.starts_with("FAILED ") || head.starts_with("ERROR "))?;
            let name = if reported { test.split_once(" - ").map_or(test, |(name, _)| name) } else { test };
            Some((head.to_owned(), name.to_owned()))
        };
        let found: Vec<(String, String)> = lines.iter().map_while(|line| parse(line.text)).collect();
        if found.len() < 5 {
            return Step::Skip(found.len());
        }
        let mut out: Vec<String> = Vec::new();
        for same in found.chunk_by(|one, other| one.0 == other.0) {
            let names: Vec<&str> = same.iter().map(|(_, name)| name.as_str()).collect();
            if reported {
                out.push(format!("{}:: {}", same[0].0, names.join(", ")));
            } else {
                out.push(format!("{}::", same[0].0));
                out.extend(names.iter().map(|name| format!("  {name}")));
            }
        }
        Step::Spell(found.len(), Spelling::whole(&out))
    });
}

impl Failure {
    fn read(head: Head, report: &[Line]) -> Self {
        let mut lines: Vec<&str> = report.iter().map(|line| line.text).filter(|line| !before(line) || line.starts_with(" FAIL")).collect();
        let first = lines.remove(0);
        let mut name = match head {
            Head::Pytest => first.trim_matches(['_', ' ']),
            Head::Mocha => first.split_once(") ").map_or(first, |(_, name)| name),
            Head::Jest => first.trim_start_matches([' ', '●']),
            Head::Vitest => first.trim_start_matches(" FAIL  "),
            Head::Node => lines.first().map_or(first, |line| line.trim_start_matches(['✖', ' ']).rsplit_once(" (").map_or(*line, |(name, _)| name)),
            Head::Cargo => first.trim_matches(['-', ' ']).trim_end_matches(" stdout"),
            Head::Unittest => first,
        }
        .to_owned();
        if head == Head::Mocha {
            // The names of the inner suites, down to the test with a colon.
            let inner = lines.iter().position(|line| line.ends_with(':')).filter(|end| *end < 12);
            for line in lines.drain(..inner.map_or(0, |end| end + 1)) {
                name = format!("{name} › {}", line.trim().trim_end_matches(':'));
            }
        } else if head == Head::Node && !lines.is_empty() {
            lines.remove(0);
        }
        let mut place = lines.iter().filter_map(|line| self::place(line)).next().unwrap_or("").to_owned();
        if head == Head::Node {
            place = first.trim_start_matches("test at ").to_owned();
        }
        Self { name: clip(&name, LENGTH), reason: clip(&reason(head, &lines), LENGTH), place, line: report[0].number }
    }
}

/// What went wrong, in one line.
fn reason(head: Head, lines: &[&str]) -> String {
    let words = |line: &&str| line.split_whitespace().collect::<Vec<_>>().join(" ");
    if head == Head::Pytest {
        // The last error is the one that ended the test.
        let marked = |line: &&str| line.starts_with("E  ");
        let last = lines.iter().rposition(marked).unwrap_or(0);
        let first = lines[..last].iter().rposition(|line| !marked(line)).map_or(0, |index| index + 1);
        let all: Vec<String> = lines[first..].iter().take_while(|line| marked(line)).map(|line| words(&line.trim_start_matches('E'))).collect();
        return all.iter().take(2).cloned().collect::<Vec<_>>().join("; ");
    }
    let Some(first) =
        lines.iter().position(|line| is_telling(line) || line.contains("xpected")).or_else(|| lines.iter().position(|line| !line.trim().is_empty()))
    else {
        return String::new();
    };
    let more =
        |line: &&&str| ["Expected:", "Received:", "left:", "right:", "actual:", "expected:", "got:"].iter().any(|start| line.trim_start().starts_with(start));
    let mut all = vec![words(&lines[first])];
    // `panicked at src/a.rs:4:5:` has the reason in the next line.
    if all[0].ends_with(':') {
        all.extend(lines.get(first + 1).map(words));
    }
    all.extend(lines[first + 1..].iter().take(12).filter(more).take(2).map(words));
    all.dedup();
    all.join("; ")
}

/// The first place in a line that belongs to the project: `src/a.ts:12:5`.
fn place(line: &str) -> Option<&str> {
    line.split([' ', '(', ')', '\t', '"', '\'']).find_map(|word| {
        let word = word.trim_end_matches([':', ',']);
        let start = word.find(':').filter(|start| *start > 0)?;
        let rest = &word[start + 1..];
        let numbers =
            !rest.is_empty() && rest.starts_with(|first: char| first.is_ascii_digit()) && rest.bytes().all(|byte| byte.is_ascii_digit() || byte == b':');
        let others = ["node_modules/", "site-packages/", "/lib/python", "/usr/", "/rustc/", "internal/"];
        (numbers && word[..start].contains(['.', '/']) && !others.iter().any(|other| word.contains(other))).then_some(word)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    /// What becomes of twenty reports where there is only room for a few.
    fn short(reports: impl Fn(usize) -> String, end: &str) -> String {
        let all: Vec<String> = (1..=20).map(reports).collect();
        let text = format!("{}\n{end}", all.join("\n"));
        let (short, left_out) = try_pass(&text, Room::new(200, 1000), shorten);
        assert!(left_out.len() == 1 && left_out[0].ends_with("of 20 failed tests"), "{short}\n{left_out:?}");
        assert!(short.ends_with(end), "{short}");
        let shown = |line: &str| {
            // The number of a line leads to the report.
            let Some((before, after)) = line.split_once(", L") else { return line.to_owned() };
            let (number, after) = after.split_once(')').expect("the end of the place");
            let head = text.lines().nth(number.parse::<usize>().expect("a number") - 1).expect("a line");
            assert!(head.contains("20") && !head.contains("rror"), "{line}\n{head}");
            format!("{before}){after}")
        };
        short.lines().filter(|line| (line.contains("20") || line.contains(" more in ")) && !line.starts_with('[')).map(shown).collect::<Vec<_>>().join("\n")
    }

    #[test]
    fn names_reason_and_place_of_every_failure() {
        let code = "\n    def helper(self):\n        return self.value\n        # more of the source around it\n";
        assert_eq!(
            short(
                |n| format!(
                    "______ TestA.test_{n} ______\n{code}\ntests/test_a.py:{n}: \n_ _ _ _ _ _ _\n>       raise KeyError('x')\nE       KeyError: 'x'\n\nsrc/a.py:7: KeyError"
                ),
                "===== 20 failed in 1.2s ====="
            ),
            "20 times: KeyError: 'x'\n  … and 8 more in tests/test_a.py (8)\n===== 20 failed in 1.2s ====="
        );
        let trace = "      at Test.assert (node_modules/supertest/lib/test.js:432:23)\n      at process.run (node:internal/task_queues:89:21)\n".repeat(4);
        assert_eq!(
            short(
                |n| format!(
                    "  {n}) shop\n       when empty\n         adds {n}:\n     Error: expected 1, got {n}\n      at Context.<anonymous> (test/shop.js:{n}:12)\n{trace}"
                ),
                "npm error code 20"
            ),
            "shop › when empty › adds 20 (test/shop.js:20:12): Error: expected 1, got 20\nnpm error code 20"
        );
        assert_eq!(
            short(
                |n| format!(
                    "FAIL src/a{n}.test.js\n  ● list › sorts {n}\n\n    expect(received).toBe(expected) // Object.is equality\n\n    Expected: 1\n    Received: {n}\n{code}\n      at Object.<anonymous> (src/a{n}.test.js:4:5)\n"
                ),
                "Test Suites: 20 failed, 20 total"
            ),
            "list › sorts 20 (src/a20.test.js:4:5): expect(received).toBe(expected) // Object.is equality; Expected: 1; Received: 20\nTest Suites: 20 failed, 20 total"
        );
        assert_eq!(
            short(
                |n| format!(
                    "---- shop::adds_{n} stdout ----\n\nthread 'shop::adds_{n}' panicked at src/shop.rs:{n}:9:\nassertion `left == right` failed\n  left: 1\n right: {n}\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n"
                ),
                "failures:\n    shop::adds_20"
            ),
            "shop::adds_20 (src/shop.rs:20:9): assertion `left == right` failed; left: 1; right: 20\n    shop::adds_20"
        );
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
        let (short, _) = try_pass(&format!("=== FAILURES ===\n{list}"), Room::new(10, 1000), gather_summary);
        assert_eq!(short, "=== FAILURES ===\nFAILED tests/test_a.py:: test_0, test_1, test_2, test_3, test_4, test_5\nERROR tests/test_b.py:: test_c");
    }

    #[test]
    fn a_list_of_names_is_no_report() {
        let text: Vec<String> = (1..40).map(|n| format!("  {n}) should add {n}")).collect();
        assert_eq!(try_pass(&text.join("\n"), Room::new(10, 1000), shorten).0, text.join("\n"));
    }
}
