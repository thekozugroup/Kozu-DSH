//! Test reports: tests that passed are counted instead of listed. Everything
//! else stays: failures with their reasons, totals, and what tests print.

use crate::page::{Line, Page, Spelling, Step, clip};

const MIN: usize = 5;
/// Characters of the name of a test.
const LENGTH: usize = 160;

enum Kind {
    Passed,
    /// The start of a test that another line reports on.
    Started,
    Other,
}

pub fn count_passed(page: &mut Page) {
    page.each(|lines| {
        // Check marks also stand before other things that went well.
        let report = lines.iter().any(|line| is_total(line.text));
        let mut last = 0;
        let mut passed = 0;
        for (index, line) in lines.iter().enumerate() {
            if matches!(kind(line.text, report), Kind::Passed) {
                passed += 1;
                last = index;
            }
        }
        if passed < MIN {
            return Step::Skip(lines.len());
        }
        let first = lines.iter().position(|line| !matches!(kind(line.text, report), Kind::Other)).unwrap_or(0);
        if first > 0 {
            // Headings above the first test belong to the report.
            let headings = lines[..first].iter().rev().take_while(|line| line.text.starts_with(' ') || line.text.is_empty()).count();
            if first > headings {
                return Step::Skip(first - headings);
            }
        }
        Step::Spell(last + 1, spell(&lines[..=last], &lines[last + 1..], report, passed))
    });
}

fn kind(line: &str, report: bool) -> Kind {
    let text = line.trim();
    let after = |start: &str| text.strip_prefix(start).is_some_and(|rest| !rest.is_empty());
    let passed = (report && ["✓ ", "✔ ", "√ ", "✅ "].iter().any(|sign| after(sign)))
        || after("--- PASS: ")
        || (after("test ") && text.ends_with(" ... ok"))
        || (text.contains("::") && (text.ends_with(" PASSED") || text.contains(" PASSED ")) && !text.contains(" - "))
        || (report && (after("PASS ") || (text.contains(" > ") && text.ends_with(" PASSED"))))
        || (text.starts_with("ok ") && text[3..].starts_with(|first: char| first.is_ascii_digit()) && !text.contains("# SKIP") && !text.contains("# TODO"))
        || after("[       OK ] ")
        || (after("Test Case ") && text.contains("' passed ("))
        || (text.contains(" Test ") && text.contains("...   Passed "))
        || (after("Passed ") && text.ends_with("ms]"));
    if passed {
        Kind::Passed
    } else if ["=== RUN ", "=== PAUSE ", "=== CONT ", "=== NAME ", "[ RUN      ] ", "# Subtest: "].iter().any(|start| after(start))
        || (after("Test Case ") && text.ends_with("started."))
        || (text.contains("Start ") && text.contains(": ") && text.trim_start_matches("Start ").trim_start().starts_with(|first: char| first.is_ascii_digit()))
    {
        Kind::Started
    } else {
        Kind::Other
    }
}

/// How long a test took, in seconds, where its line ends with that: `(12 ms)`, `[0.5s]` or `0.01 sec`. Then its name, and
/// the time as written.
fn timed(line: &str) -> Option<(f64, &str, &str)> {
    let text = line.trim().trim_end_matches('.');
    let inner = text.trim_end_matches([')', ']']);
    let number = inner.trim_end_matches(|letter: char| letter.is_ascii_alphabetic() || letter == ' ');
    let factor = match inner[number.len()..].trim() {
        "ms" => 0.001,
        "s" | "sec" | "seconds" => 1.0,
        "m" | "min" => 60.0,
        _ => return None,
    };
    let before = number.trim_end_matches(|letter: char| letter.is_ascii_digit() || letter == '.');
    let seconds: f64 = number[before.len()..].parse().ok()?;
    let name = before.trim_end_matches(['(', '[', ' ']).trim_end_matches("# time=").trim_end_matches("Passed").trim_end_matches([' ', '.']);
    let signs = ["✓ ", "✔ ", "√ ", "✅ ", "--- PASS: ", "PASS ", "[       OK ] ", "Test Case ", "Passed "];
    let name = signs.iter().find_map(|sign| name.strip_prefix(sign)).unwrap_or(name).trim_end_matches(" passed").trim();
    // A name can end with a time as well. Only a bracket or the word of the runner says that it is one.
    let sure = inner.len() < text.len() || line.contains(" Passed ");
    (sure && !name.is_empty()).then_some((seconds * factor, name, &inner[before.len()..]))
}

/// The slowest tests that passed, where the runner says how long they took: up to three that stand out.
fn slowest(lines: &[Line], report: bool) -> String {
    let mut times: Vec<(f64, &str, &str)> =
        lines.iter().filter(|line| matches!(kind(line.text, report), Kind::Passed)).filter_map(|line| timed(line.text)).collect();
    times.sort_by(|one, other| other.0.total_cmp(&one.0));
    let least = times.first().map_or(0.0, |(most, ..)| (most / 2.0).max(0.1));
    let named: Vec<String> =
        times.iter().take(3).take_while(|(seconds, ..)| *seconds >= least).map(|(_, name, time)| format!("{} ({time})", clip(name, LENGTH))).collect();
    if named.is_empty() { String::new() } else { format!("[slowest of the passed: {}]", named.join(", ")) }
}

/// Whether a line sums up a test run.
fn is_total(line: &str) -> bool {
    let words: Vec<&str> = line.split([' ', ',', '(', '\t', '=']).filter(|word| !word.is_empty()).take(12).collect();
    words.windows(2).any(|pair| {
        let number = |word: &str| word.bytes().all(|byte| byte.is_ascii_digit());
        (number(pair[0]) && matches!(pair[1], "passing" | "passed" | "pass"))
            || (matches!(pair[0], "pass" | "passed" | "Passed:" | "passed:") && number(pair[1]))
    }) || line.starts_with("test result: ")
        || line.starts_with("ok  \t")
}

/// The name of the test a line starts or reports on.
fn subject(line: &str) -> &str {
    let text = line.trim();
    let name = text.split_once(": ").map_or(text, |(_, name)| name);
    let name = text.strip_prefix("=== ").map_or(name, |rest| rest.split_whitespace().nth(1).unwrap_or(""));
    name.split([' ', '(']).next().unwrap_or(name)
}

fn spell(lines: &[Line], after: &[Line], report: bool, passed: usize) -> Spelling {
    // A test that started and has no result may be the one that hung or crashed.
    let finished: std::collections::HashSet<&str> = lines
        .iter()
        .chain(after)
        .filter(|line| !matches!(kind(line.text, report), Kind::Started) && line.text.contains(['-', ']', '\'']))
        .map(|line| subject(line.text))
        .collect();
    let mut out: Vec<String> = Vec::new();
    let mut hidden = 0;
    // Headings of a report, shown only when something below them is.
    let mut headings: Vec<&str> = Vec::new();
    // The test that runs, for what it prints before it is over.
    let mut runs: Option<&str> = None;
    let depth = |line: &str| line.len() - line.trim_start().len();
    for (index, line) in lines.iter().enumerate() {
        let text = line.text;
        match kind(text, report) {
            Kind::Passed => {
                hidden += 1;
                runs = None;
            }
            Kind::Started if finished.contains(subject(text)) || finished.is_empty() => runs = Some(text),
            _ if text.trim().is_empty() => {}
            _ => {
                headings.retain(|heading| depth(heading) < depth(text));
                let below = lines[index + 1..].iter().chain(after).find(|line| !line.text.trim().is_empty());
                let heading =
                    below.is_some_and(|below| depth(below.text) > depth(text)) && !text.trim_start().starts_with(|first: char| first.is_ascii_digit());
                if heading && report {
                    headings.push(text);
                    continue;
                }
                if hidden > 0 {
                    out.push(format!("[{hidden} passed]"));
                    hidden = 0;
                }
                out.extend(headings.drain(..).map(str::to_owned));
                // A result has the name of its test in it, a total needs none.
                let result = text.trim_start().starts_with("--- ") || matches!(text, "FAIL" | "PASS") || is_total(text);
                out.extend(runs.take().filter(|started| !result && !text.contains(subject(started))).map(str::to_owned));
                out.push(text.to_owned());
            }
        }
    }
    if hidden > 0 {
        out.push(format!("[{hidden} passed]"));
    }
    out.extend(Some(slowest(lines, report)).filter(|slowest| !slowest.is_empty()));
    Spelling { text: out.join("\n"), left_out: vec![format!("the names of {passed} passed tests")], ..Spelling::default() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    fn count_text(text: &str) -> String {
        try_pass(text, Room::ALL, count_passed).0
    }

    #[test]
    fn a_failure_keeps_its_place_and_reason() {
        let text = "\n  Parser\n    numbers\n      ✔ reads whole numbers\n      ✔ reads fractions\n      1) reads exponents\n      ✔ refuses words\n    texts\n      ✔ reads quotes\n      ✔ reads escapes\n      ✔ reads emoji\n\n\n  6 passing (12ms)\n  1 failing\n\n  1) Parser\n       numbers\n         reads exponents:\n     Error: expected 100";
        assert_eq!(
            count_text(text),
            "[2 passed]\n  Parser\n    numbers\n      1) reads exponents\n[4 passed]\n\n\n  6 passing (12ms)\n  1 failing\n\n  1) Parser\n       numbers\n         reads exponents:\n     Error: expected 100"
        );
    }

    #[test]
    fn the_slowest_tests_are_named() {
        let mut text: Vec<String> = (0..9).map(|n| format!("--- PASS: TestPart{n} (0.0{n}s)")).collect();
        text.insert(4, "--- PASS: TestAll/large_file (1.08s)".to_owned());
        text.push("PASS".to_owned());
        assert_eq!(count_text(&text.join("\n")), "[10 passed]\n[slowest of the passed: TestAll/large_file (1.08s)]\nPASS");
        // Mocha gives a time only where it is long. A name can end with one as well.
        let names = ["waits 5 s", "waits (146ms)", "reads", "writes (104ms)", "stops (80ms)", "ends in 300 ms"];
        let text: Vec<String> = names.iter().map(|name| format!("    ✔ {name}")).chain(["\n  6 passing (1s)".to_owned()]).collect();
        assert_eq!(count_text(&text.join("\n")), "[6 passed]\n[slowest of the passed: waits (146ms), writes (104ms)]\n\n  6 passing (1s)");
        for (line, name, time) in [
            ("[       OK ] Cart.Total (12 ms)", "Cart.Total", "12 ms"),
            ("  Passed Shop.Tests.Cart.Total [1 s]", "Shop.Tests.Cart.Total", "1 s"),
            ("Test Case '-[ShopTests.Cart total]' passed (0.512 seconds).", "'-[ShopTests.Cart total]'", "0.512 seconds"),
            ("  3/12 Test  #3: total ............   Passed    0.51 sec", "3/12 Test  #3: total", "0.51 sec"),
        ] {
            assert_eq!(timed(line).map(|(_, name, time)| (name, time)), Some((name, time)));
        }
    }

    #[test]
    fn a_test_that_never_ended_is_named() {
        let mut text: Vec<String> = (0..8).flat_map(|n| [format!("=== RUN   TestPart{n}"), format!("--- PASS: TestPart{n} (0.00s)")]).collect();
        text.push("=== RUN   TestCrash".to_owned());
        text.push("panic: boom".to_owned());
        text.push("FAIL\texample.org/x\t0.01s".to_owned());
        assert_eq!(count_text(&text.join("\n")), "[8 passed]\n=== RUN   TestCrash\npanic: boom\nFAIL\texample.org/x\t0.01s");
    }

    #[test]
    fn a_message_keeps_the_test_it_belongs_to() {
        let mut text = vec!["=== RUN   TestParse".to_owned()];
        text.extend((0..9).map(|n| format!("=== RUN   TestParse/part{n}{}", if n % 4 == 2 { "\n    parse_test.go:41: got 0, want 1" } else { "" })));
        text.push("--- FAIL: TestParse (0.00s)".to_owned());
        text.extend((0..9).map(|n| format!("    --- {}: TestParse/part{n} (0.00s)", if n == 2 { "FAIL" } else { "PASS" })));
        assert_eq!(
            count_text(&text.join("\n")),
            "=== RUN   TestParse/part2\n    parse_test.go:41: got 0, want 1\n=== RUN   TestParse/part6\n    parse_test.go:41: got 0, want 1\n--- FAIL: TestParse (0.00s)\n[2 passed]\n    --- FAIL: TestParse/part2 (0.00s)\n[6 passed]"
        );
    }

    #[test]
    fn what_a_passing_test_prints_stays() {
        let text = "running 6 tests\ntest a::one ... ok\ntest a::two ... ok\nnote from a test\ntest a::three ... ok\ntest a::four ... ok\ntest a::five ... ok\ntest a::six ... ignored\n\ntest result: ok. 5 passed; 0 failed; 1 ignored";
        assert_eq!(
            count_text(text),
            "running 6 tests\n[2 passed]\nnote from a test\n[3 passed]\ntest a::six ... ignored\n\ntest result: ok. 5 passed; 0 failed; 1 ignored"
        );
    }

    #[test]
    fn check_marks_without_a_test_run_stay() {
        let text: Vec<String> = (0..9).map(|n| format!("✔ Created src/file{n}.ts")).collect();
        assert_eq!(count_text(&text.join("\n")), text.join("\n"));
    }
}
