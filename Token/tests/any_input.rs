//! Whatever a program prints, the engine must not fail, must not grow it, and
//! must give the same text for the same output.

use dsh_token::{shorten, tokens};

/// Numbers that look random and are the same in every run (xorshift).
struct Numbers(u64);

impl Numbers {
    fn below(&mut self, end: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        usize::try_from(self.0 % end as u64).unwrap_or(0)
    }
}

/// Lines that the passes look for, whole and broken.
const LINES: [&str; 64] = [
    "",
    " ",
    "  ",
    "a",
    "é漢字🙂",
    "{",
    "}",
    "[",
    "]",
    "[{\"a\":1,\"b\":\"x\"},{\"a\":2}]",
    "{\"a\":{\"b\":[1,2,3]},\"c\":null}",
    "{\"time\":\"2026-01-01T00:00:00Z\",\"level\":\"info\"}",
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1234567..89abcde 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,3 +1,4 @@ fn x",
    "+added",
    "-removed",
    " same",
    "\\ No newline at end of file",
    "commit 2b40687138943154feb41dbf378b3c795db54c72",
    "Author: Ann <a@b.c>",
    "Date:   Tue Dec 29 03:25:14 2026 +0000",
    "    message",
    "eaf3318d (Ann 2015-02-18 00:12:28 -0500 8) x",
    "drwxr-xr-x  4 ann staff  4096 Dec 31 07:58 .agents",
    "total 48",
    "NAME   READY   STATUS   AGE",
    "web-1  1/1     Running  3d",
    " id | name ",
    "----+------",
    "  1 | x",
    "a,b,c",
    "1,2,3",
    "src/a.ts:12:text",
    "src/a.ts:12:5: error: no",
    "src/a.ts(12,5): error TS1: no",
    "src/a.ts-13-around",
    "--",
    "Found 3 matches",
    "Line 12: text",
    "src/lib/a.ts",
    "src/lib/b.ts",
    "12 src/lib/c.ts",
    "├── one",
    "│   └── two",
    "+-- three",
    "`-- four",
    "✓ works (3ms)",
    "  1) fails:",
    "  ● a › b",
    " FAIL  a.test.ts > b",
    "test a ... ok",
    "--- PASS: TestA (0.00s)",
    "=== RUN   TestA",
    "PASSED tests/a.py::b",
    "______ test_a ______",
    "E   KeyError: 'x'",
    "tests/a.py:4: KeyError",
    "===== 1 failed in 0.1s =====",
    "warning: unused",
    "  --> src/a.rs:1:2",
    "2026-01-01T00:00:00Z INFO x=1 y=2",
];

fn output(numbers: &mut Numbers) -> String {
    let mut out = String::new();
    for _ in 0..numbers.below(60) {
        let line = LINES[numbers.below(LINES.len())];
        for _ in 0..=[0, 0, 1, 7, 40][numbers.below(5)] {
            // Some lines end early, and some have other values.
            let cut = (numbers.below(line.len() + 1)..=line.len()).find(|at| line.is_char_boundary(*at)).unwrap_or(line.len());
            let line = if numbers.below(6) == 0 { &line[..cut] } else { line };
            let digit = char::from(b'0' + u8::try_from(numbers.below(10)).unwrap_or(0));
            out.push_str(&if numbers.below(2) == 0 { line.replace(['1', '2'], &digit.to_string()) } else { line.to_owned() });
            out.push_str(["\n", "\n", "\n", "\r\n", "\r", "", "\n\n", "\t"][numbers.below(8)]);
        }
    }
    out
}

/// As many parts as run at the same time.
const PARTS: u64 = 4;

#[test]
fn survives_whatever_is_printed() {
    std::thread::scope(|scope| {
        for part in 1..=PARTS {
            scope.spawn(move || {
                let mut numbers = Numbers(part.wrapping_mul(0x9E37_79B9_7F4A_7C15));
                for round in 0..1000 {
                    let text = output(&mut numbers);
                    for budget in [None, Some(50), Some(4000)] {
                        let command = ["", "npm test", "cat a.ts; make", "mcp__shop__list", "read"][numbers.below(5)];
                        let Some(short) = shorten(&text, command, budget) else { continue };
                        assert!(tokens::count(&short.text) < tokens::count(&text), "part {part}, round {round}: {text:?}");
                        assert_eq!(short.after, tokens::count(&short.text));
                        assert!(budget.is_some() || short.left_out.is_empty(), "part {part}, round {round}: {:?}", short.left_out);
                        assert_eq!(short.text, shorten(&text, command, budget).map(|short| short.text).unwrap_or_default(), "part {part}, round {round}");
                    }
                }
            });
        }
    });
}

/// Whoever edits a file copies from what was read of it.
#[test]
fn every_letter_of_a_file_stays() {
    const HEAD: &str = "<path>/shop/a.ts</path>\n<type>file</type>\n<content>\n";
    const END: &str = "\n\n(End of file - total 9000 lines)\n</content>";
    let mut numbers = Numbers(0x9E37_79B9_7F4A_7C15);
    let mut shorter = 0;
    for round in 0..2000 {
        let text = output(&mut numbers);
        let first = 1 + numbers.below(3000);
        let read: Vec<String> = text.split('\n').enumerate().map(|(index, line)| format!("{}: {line}", first + index)).collect();
        let Some(short) = shorten(&format!("{HEAD}{}{END}", read.join("\n")), "read", Some(4000)) else { continue };
        let body = short.text.strip_prefix(HEAD).and_then(|text| text.strip_suffix(END)).expect("the same around it");
        let lines: Vec<&str> = body
            .split('\n')
            .enumerate()
            .map(|(index, line)| if line.is_empty() { line } else { line.strip_prefix(&format!("{}\t", first + index)).expect("a number") })
            .collect();
        assert_eq!(lines.join("\n"), text, "round {round}");
        assert!(short.left_out.is_empty());
        shorter += 1;
    }
    assert!(shorter > 1000, "{shorter}");
}

#[test]
fn is_fast_on_hostile_outputs() {
    let long = 300_000;
    let texts = [
        "[".repeat(long),
        "{\"a\":".repeat(long / 5),
        "\"".repeat(long),
        "a".repeat(long),
        "a\n".repeat(long / 2),
        "\u{1b}[".repeat(long / 2),
        "a/".repeat(long / 2),
        "a:1:\n".repeat(long / 5),
        "├── a\n".repeat(long / 8),
        "x | y\n".repeat(long / 6),
        "1) \n".repeat(long / 4),
        "diff --git a/a b/a\n".repeat(long / 19),
        "\r".repeat(long),
        " ".repeat(long),
        "<html>".repeat(long / 6),
        "E   x\n".repeat(long / 6),
        (0..long / 10).map(|n| format!("src/{n}.ts\n")).collect(),
        (0..long / 20).map(|n| format!("a{n}: b{n} c/{n}.d\n")).collect(),
        (0..long / 40).map(|n| format!("2026-01-01T00:00:00Z a{n} b=1\n")).collect(),
    ];
    std::thread::scope(|scope| {
        for part in texts.chunks(texts.len().div_ceil(4)) {
            scope.spawn(move || {
                for text in part {
                    let start = std::time::Instant::now();
                    shorten(text, "", Some(4000));
                    let start_of_text: String = text.chars().take(40).collect();
                    assert!(start.elapsed().as_secs() < 20, "{:?} for {start_of_text:?}", start.elapsed());
                    if std::env::var_os("SHOW_TIMES").is_some() {
                        eprintln!("{:>8.2?} {start_of_text:?}", start.elapsed());
                    }
                }
            });
        }
    });
}
