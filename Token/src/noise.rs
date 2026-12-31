//! Lines that say the same thing again, steps of a program at work, and data
//! that nobody reads.

use std::borrow::Cow;
use std::collections::HashMap;

use crate::page::{self, Page, Spelling, Step, clip, clip_middle, counted, run};
use crate::tokens;

const STEPS: usize = 5;
/// The longest group of lines looked for when it repeats.
const PERIOD: usize = 12;
/// Characters of a line in an output without room for everything.
const LENGTH: usize = 240;
/// Lines of a block that is worth looking for above.
const BLOCK: usize = 3;
/// Letters without a break that no person wrote.
const BLOB: usize = 160;

/// What installers, compilers and downloads say while they work.
const VERBS: [&str; 32] = [
    "Compiling",
    "Checking",
    "Downloading",
    "Downloaded",
    "Fetching",
    "Fetched",
    "Installing",
    "Collecting",
    "Resolving",
    "Unpacking",
    "Preparing",
    "Setting up",
    "Selecting",
    "Building",
    "Linking",
    "Updating",
    "Adding",
    "Removing",
    "Extracting",
    "Requirement already satisfied:",
    "Using cached",
    "Obtaining",
    "Pulling",
    "Copying",
    "Processing",
    "Get:",
    "Hit:",
    "npm http",
    "npm verb",
    "npm sill",
    "go: downloading",
    "remote:",
];

/// Steps in a row: how many there were of each kind, and the last of them.
pub fn count_steps(page: &mut Page) {
    page.each(|lines| {
        let mut verbs: Vec<(&str, usize)> = Vec::new();
        for verb in lines.iter().map_while(|line| verb(line.text)) {
            match verbs.iter_mut().find(|(known, _)| *known == verb) {
                Some((_, times)) => *times += 1,
                None => verbs.push((verb, 1)),
            }
        }
        let count = verbs.iter().map(|(_, times)| times).sum();
        if count < STEPS {
            return Step::Skip(count);
        }
        let last = lines[count - 1].text;
        let counts: Vec<String> = verbs.iter().map(|(verb, times)| format!("{times} \"{} …\"", verb.trim_end_matches(':'))).collect();
        Step::Spell(
            count,
            Spelling {
                text: format!("[{count} steps: {}; the last one:]\n{last}", counts.join(", ")),
                left_out: vec!["steps of installing or compiling".to_owned()],
            },
        )
    });
}

fn verb(line: &str) -> Option<&'static str> {
    let mut text = line.trim_start();
    // Docker writes the number of the stage and the time before each line.
    if let Some(rest) = text.strip_prefix('#') {
        text = rest.trim_start_matches(|letter: char| letter.is_ascii_digit() || matches!(letter, '.' | ' '));
    }
    VERBS.into_iter().find(|verb| text.strip_prefix(verb).is_some_and(|rest| verb.ends_with(':') || rest.starts_with(' ')))
}

/// Groups of lines that follow themselves without any change.
pub fn count_repeats(page: &mut Page) {
    page.each(|lines| {
        for period in 1..=PERIOD.min(lines.len() / 2) {
            let same = (period..lines.len()).take_while(|&index| lines[index].text == lines[index - period].text).count();
            let times = same / period;
            if times * period < 3 {
                continue;
            }
            let mut out: Vec<String> = lines[..period].iter().map(|line| line.text.to_owned()).collect();
            // Empty lines need no count.
            if out.iter().all(String::is_empty) {
                return Step::Skip(period + same);
            }
            let what = if period == 1 { "the line above".to_owned() } else { format!("the {period} lines above") };
            out.push(format!("[{what} {}]", counted(times, "more time")));
            return Step::Spell(period * (times + 1), Spelling::whole(&out));
        }
        Step::Skip(1)
    });
}

/// Lines that go on and on, and data in them.
pub fn cut_lines(page: &mut Page) {
    let room = page.room;
    page.each(|lines| {
        let text = lines[0].text;
        if text.len() < BLOB {
            return Step::Skip(1);
        }
        let mut shown = without_blobs(text);
        if room.is_limited() && shown.len() > LENGTH {
            // A token of text has a little more than three letters.
            shown = clip_middle(&shown, LENGTH.max(room.of(tokens::count(&shown)) * 3));
        }
        if shown.len() == text.len() {
            return Step::Skip(1);
        }
        Step::Spell(1, Spelling { text: shown, left_out: vec!["the rest of very long lines".to_owned()] })
    });
}

/// Lines drawn across the page need only their beginning: `=== 3 failed ===`.
pub fn shorten_rulers(text: &str) -> String {
    // In a diff, dashes may be a line that was taken out.
    let signs = if text.contains("\n@@ ") { "=_*~─━⎯═" } else { "=-_*#~─━⎯═" };
    let shorter = |line: &str| -> Option<String> {
        let line = line.trim_end();
        let sign = line.chars().next().filter(|sign| signs.contains(*sign))?;
        // Python draws some with a space after each sign.
        let is_ruler = |letter: &char| *letter == sign || (sign == '_' && *letter == ' ');
        let (first, last) = (line.chars().take_while(is_ruler).count(), line.chars().rev().take_while(is_ruler).count());
        let length = line.chars().count();
        if first < 8 || length > 200 {
            return None;
        }
        let three = sign.to_string().repeat(3);
        if first >= length {
            return Some(three);
        }
        let middle: String = line.chars().skip(first).take(length - first - last).collect();
        let end = if last == 0 { "" } else { &three };
        Some([&three, middle.trim(), end].join(" ").trim_end().to_owned())
    };
    text.split('\n').map(|line| shorter(line).map_or(Cow::Borrowed(line), Cow::Owned)).collect::<Vec<_>>().join("\n")
}

/// Encoded data, such as pictures and hashes in base64, only by its length.
fn without_blobs(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while !rest.is_empty() {
        let blob = |letter: char| letter.is_ascii_alphanumeric() || matches!(letter, '+' | '/' | '=');
        let length = rest.bytes().take_while(|byte| blob(char::from(*byte))).count();
        if length >= BLOB && is_encoded(&rest[..length]) {
            out += &format!("{}…(+{} characters of data)", &rest[..16], length - 16);
            rest = &rest[length..];
        } else {
            let end = length + rest[length..].find(blob).unwrap_or(rest.len() - length);
            out += &rest[..end];
            rest = &rest[end..];
        }
    }
    out
}

/// Words have few capitals and digits, a long path has many slashes.
fn is_encoded(text: &str) -> bool {
    let share = |kind: fn(&u8) -> bool| text.bytes().filter(kind).count() * 100 / text.len();
    share(u8::is_ascii_digit) + share(u8::is_ascii_uppercase) > 20 && share(|byte| *byte == b'/') < 8
}

/// Without room for everything, lines that differ only in their numbers.
pub fn count_alike(page: &mut Page) {
    let room = page.room;
    if !room.is_limited() {
        return;
    }
    page.each(|lines| {
        let shape = shape(lines[0].text);
        if shape.trim().is_empty() || !shape.contains('#') {
            return Step::Skip(1);
        }
        let count = run(lines, |line| self::shape(line) == shape);
        if count < 8 {
            return Step::Skip(count);
        }
        let all: Vec<String> = lines[..count].iter().map(|line| line.text.to_owned()).collect();
        let short = |items: usize| {
            let first = (items - 1).min(count - 1);
            let place = page::lines(lines[first].number, lines[count - 2].number);
            let gap = format!("[{} like these: {place}]", counted(count - 1 - first, "line"));
            let mut spelling = Spelling::whole(&[&all[..first], &[gap], &all[count - 1..]].concat());
            spelling.leave_out("most of the lines that differ only in numbers");
            spelling
        };
        Step::Spell(count, room.fit(Spelling::whole(&all), short))
    });
}

/// A line with `#` for every number.
fn shape(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut number = false;
    for letter in line.chars() {
        let digit = letter.is_ascii_digit();
        if !digit {
            out.push(letter);
        } else if !number {
            out.push('#');
        }
        number = digit;
    }
    out
}

/// Blocks that stood in the output before, such as the same trace under many
/// failures: where they are instead of a copy.
pub fn refer_back(page: &mut Page) {
    let mut shown: Vec<&str> = Vec::new();
    let mut places: HashMap<[&str; 2], Vec<usize>> = HashMap::new();
    page.each(|lines| {
        let text = |index: usize| lines.get(index).map_or("", |line| line.text);
        let known = places.get(&[text(0), text(1)]).filter(|_| lines.len() >= BLOCK && !text(0).trim().is_empty());
        // The nearest one above, unless another shares more.
        let length = |place: usize| shown[place..].iter().zip(lines).take_while(|(one, other)| **one == other.text).count();
        let found = known.into_iter().flatten().rev().take(20).map(|&place| length(place)).max().unwrap_or(0);
        let count = (0..found).rev().find(|&index| !text(index).trim().is_empty()).map_or(0, |index| index + 1);
        if count >= BLOCK {
            let note = format!("[the same {count} lines as above, from \"{}\" on]", clip(text(0).trim(), 100));
            let block: usize = lines[..count].iter().map(|line| tokens::count(line.text) + 1).sum();
            if block > tokens::count(&note) * 2 {
                return Step::Spell(count, Spelling { text: note, left_out: Vec::new() });
            }
        }
        if let [first, second, ..] = lines {
            places.entry([first.text, second.text]).or_default().push(shown.len());
        }
        shown.push(text(0));
        Step::Skip(1)
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    fn pass(text: &str, pass: fn(&mut Page)) -> String {
        try_pass(text, Room::ALL, pass).0
    }

    #[test]
    fn counts_the_steps_of_a_build() {
        let text: Vec<String> = (0..9).map(|n| format!("   Compiling part{n} v1.0.{n}")).collect();
        assert_eq!(
            pass(&format!("{}\nerror: no", text.join("\n")), count_steps),
            "[9 steps: 9 \"Compiling …\"; the last one:]\n   Compiling part8 v1.0.8\nerror: no"
        );
        assert_eq!(pass("Compilingness a b c\nDownloads: 5", count_steps), "Compilingness a b c\nDownloads: 5");
        let docker: Vec<String> = (0..9).map(|n| format!("#7 1.{n} Unpacking lib{n} (1.{n}-1) ...")).collect();
        assert_eq!(pass(&docker.join("\n"), count_steps), "[9 steps: 9 \"Unpacking …\"; the last one:]\n#7 1.8 Unpacking lib8 (1.8-1) ...");
    }

    #[test]
    fn draws_shorter_rulers() {
        assert_eq!(
            shorten_rulers("===== 2 failed in 3s =====\n============\n_ _ _ _ _ _ _ _ \n⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/12]⎯\n________ test_a[x-y] _________\n--------\n----"),
            "===== 2 failed in 3s =====\n===\n___\n⎯⎯⎯ [1/12] ⎯⎯⎯\n___ test_a[x-y] ___\n---\n----"
        );
        for text in ["a = 1", "# title", "--------- a", "########\n", "* point\n* point"] {
            assert_eq!(shorten_rulers(text).lines().count(), text.lines().count());
        }
    }

    #[test]
    fn counts_what_repeats() {
        let text = format!("start\n{}end", "waiting for the server to answer\nstill nothing there\n".repeat(20));
        assert_eq!(pass(&text, count_repeats), "start\nwaiting for the server to answer\nstill nothing there\n[the 2 lines above 19 more times]\nend");
        assert_eq!(pass("a\n\n\n\n\n\n\n\nb", count_repeats), "a\n\n\n\n\n\n\n\nb");
    }

    #[test]
    fn data_is_only_measured() {
        let data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ".repeat(9);
        assert_eq!(
            pass(&format!("src=\"data:image/png;base64,{data}\" alt"), cut_lines),
            "src=\"data:image/png;base64,iVBORw0KGgoAAAAN…(+380 characters of data)\" alt"
        );
        let words = "word/".repeat(80);
        assert_eq!(pass(&words, cut_lines), words);
    }

    #[test]
    fn counts_lines_that_differ_in_numbers() {
        let text: Vec<String> = (0..100).map(|n| format!("epoch {n}/100 loss 0.{n}")).collect();
        let text = text.join("\n");
        assert_eq!(
            try_pass(&text, Room::new(100, 1200), count_alike).0,
            "epoch 0/100 loss 0.0\nepoch 1/100 loss 0.1\nepoch 2/100 loss 0.2\nepoch 3/100 loss 0.3\nepoch 4/100 loss 0.4\n[94 lines like these: lines 6-99]\nepoch 99/100 loss 0.99"
        );
        assert_eq!(pass(&text, count_alike), text);
    }

    #[test]
    fn a_trace_is_shown_once() {
        let trace = "    at Object.run (node:internal/runner:12:3)\n    at Runner.next (lib/runner.js:88:9)\n    at Runner.run (lib/runner.js:61:12)\n    at Suite.each (lib/suite.js:142:20)\n\n    at process.tick (node:internal/task:105:5)";
        let text =
            format!("1) one\nError: a\n    at Context.one (test/a.js:4:1)\n{trace}\n\n2) two\nError: b\n    at Context.two (test/a.js:9:1)\n{trace}\n\nend");
        assert_eq!(
            pass(&text, refer_back),
            format!(
                "1) one\nError: a\n    at Context.one (test/a.js:4:1)\n{trace}\n\n2) two\nError: b\n    at Context.two (test/a.js:9:1)\n[the same 6 lines as above, from \"at Object.run (node:internal/runner:12:3)\" on]\n\nend"
            )
        );
        assert_eq!(pass("a\nb\nc\na\nb\nc", refer_back), "a\nb\nc\na\nb\nc");
    }
}
