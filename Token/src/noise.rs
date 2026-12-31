//! Lines that say the same thing again, steps of a program at work, and data
//! that nobody reads.

use std::borrow::Cow;
use std::collections::HashMap;

use crate::log::{is_telling, pick};
use crate::page::{self, Page, Spelling, Step, clip_middle, counted, run};
use crate::tokens;

const STEPS: usize = 5;
/// The longest group of lines looked for when it repeats.
const PERIOD: usize = 12;
/// Characters of a line of code or data in an output without room for
/// everything.
const LENGTH: usize = 240;
/// Lines of a block that is worth looking for above.
const BLOCK: usize = 3;
/// Letters without a break that no person wrote.
const BLOB: usize = 160;
/// Characters that a sentence rarely has more of.
const SENTENCE: usize = 400;

/// What installers, compilers and downloads say while they work.
const VERBS: [&str; 26] = [
    "Compiling",
    "Checking",
    "checking",
    "Downloading",
    "Downloaded",
    "Fetching",
    "Installing",
    "Collecting",
    "Resolving",
    "Unpacking",
    "Preparing",
    "Setting up",
    "Selecting",
    "Building",
    "Linking",
    "Using",
    "Extracting",
    "Requirement already satisfied:",
    "Obtaining",
    "Pulling",
    "Copying",
    "Processing",
    "Get:",
    "Hit:",
    "npm http",
    "go: downloading",
];

/// Words that stand between the names in such lines.
const LITTLE: [&str; 34] = [
    "for",
    "from",
    "to",
    "in",
    "into",
    "over",
    "of",
    "and",
    "cached",
    "package",
    "packages",
    "previously",
    "unselected",
    "unpack",
    "triggers",
    "metadata",
    "wheel",
    "crates",
    "index",
    "dependencies",
    "CXX",
    "C",
    "object",
    "executable",
    "static",
    "shared",
    "library",
    "B",
    "kB",
    "KB",
    "MB",
    "KiB",
    "MiB",
    "GB",
];

/// Steps in a row that all went well: how many there were of each kind, and
/// the last of them.
pub fn count_steps(page: &mut Page) {
    page.cut(|lines| {
        let mut verbs: Vec<(&str, usize)> = Vec::new();
        for verb in lines.iter().map_while(|line| step(line.text)) {
            match verbs.iter_mut().find(|(known, _)| *known == verb) {
                Some((_, times)) => *times += 1,
                None => verbs.push((verb, 1)),
            }
        }
        let count = verbs.iter().map(|(_, times)| times).sum();
        if count < STEPS {
            return Step::Skip(count);
        }
        let last = lines[count - 1];
        let counts: Vec<String> = verbs.iter().map(|(verb, times)| format!("{times} \"{} …\"", verb.trim_end_matches(':'))).collect();
        Step::Spell(
            count,
            Spelling {
                text: format!("[{}: {}; the last one:]\n{}", page::lines(lines[0].number, last.number), counts.join(", "), last.text),
                left_out: vec!["steps of installing or compiling".to_owned()],
                ..Spelling::default()
            },
        )
    });
}

/// The verb of a line that says nothing but which step was done: names,
/// versions, sizes and places, and perhaps that it went well.
fn step(line: &str) -> Option<&'static str> {
    let mut text = line.trim();
    // Docker writes the number of the stage and the time before each line,
    // CMake how much is done.
    if let Some(rest) = text.strip_prefix('#') {
        text = rest.trim_start_matches(|letter: char| letter.is_ascii_digit() || matches!(letter, '.' | ' '));
    } else if let Some((_, rest)) = text.strip_prefix('[').and_then(|rest| rest.split_once("] ")).filter(|(done, _)| is_number(done.trim())) {
        text = rest;
    }
    text = text.trim_start_matches(['-', '•', ' ']);
    let verb = VERBS.into_iter().find(|verb| text.strip_prefix(verb).is_some_and(|rest| verb.ends_with(':') || rest.starts_with(' ')))?;
    let rest = text[verb.len()..].trim();
    if is_telling(rest) || TROUBLE.iter().any(|word| words(rest).any(|other| other.eq_ignore_ascii_case(word))) {
        return None;
    }
    let plain = match verb {
        "Get:" | "Hit:" => true,
        "npm http" => [" 200 ", " 304 ", "cache"].iter().any(|word| rest.contains(word)),
        _ => match rest.split_once("...") {
            Some((_, end)) if !end.trim().is_empty() => {
                matches!(end.trim(), "yes" | "ok" | "OK" | "done" | "Done" | "found" | "none required" | "none needed" | "(cached) yes")
            }
            Some((rest, _)) => is_named(rest),
            None => is_named(rest),
        },
    };
    plain.then_some(verb)
}

/// Whether there are only names, versions, sizes and places in brackets.
fn is_named(rest: &str) -> bool {
    let mut rest = rest;
    for end in [": started", ": finished with status 'done'", ": Extracting archive"] {
        rest = rest.strip_suffix(end).unwrap_or(rest);
    }
    let mut names = 0;
    let mut depth = 0_usize;
    for word in rest.split_whitespace() {
        let inner = depth > 0 || word.starts_with(['(', '[']);
        let opened = word.bytes().filter(|byte| b"([".contains(byte)).count();
        depth = (depth + opened).saturating_sub(word.bytes().filter(|byte| b")]".contains(byte)).count());
        let version = word.trim_start_matches('v').starts_with(|first: char| first.is_ascii_digit());
        if word.ends_with(':') && !inner || word.contains('=') && !word.contains("==") && !word.contains(">=") && !word.contains("<=") {
            return false;
        }
        names += usize::from(!inner && !version && !LITTLE.contains(&word.trim_end_matches(['.', ','])));
    }
    names <= 2
}

/// Words in such a line that say something did not go as it should.
const TROUBLE: [&str; 32] = [
    "rejected",
    "missing",
    "not",
    "no",
    "cannot",
    "can't",
    "unable",
    "skipped",
    "skipping",
    "conflict",
    "conflicts",
    "invalid",
    "unsupported",
    "incompatible",
    "broken",
    "unresolved",
    "retry",
    "retrying",
    "violation",
    "deprecated",
    "yanked",
    "outdated",
    "without",
    "unknown",
    "mismatch",
    "corrupt",
    "corrupted",
    "expired",
    "untrusted",
    "vulnerable",
    "unavailable",
    "stopped",
];

fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|letter: char| !letter.is_alphanumeric() && letter != '\'').filter(|word| !word.is_empty())
}

/// `50%` and `12/345`.
fn is_number(text: &str) -> bool {
    text.starts_with(|first: char| first.is_ascii_digit()) && text.bytes().all(|byte| byte.is_ascii_digit() || matches!(byte, b'%' | b'/'))
}

/// Groups of lines that follow themselves without any change.
pub fn count_repeats(page: &mut Page) {
    page.each(|lines| {
        for period in 1..=PERIOD.min(lines.len() / 2) {
            let same = (period..lines.len()).take_while(|&index| lines[index].text == lines[index - period].text).count();
            let times = same / period;
            // A longer block that comes only once more gets a name below.
            if times < 2 || times * period < 3 {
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

/// Data that nobody reads, and code without line breaks. What people wrote
/// stays, however long the line is.
pub fn cut_lines(page: &mut Page) {
    let room = page.room;
    page.each(|lines| {
        let line = lines[0];
        if line.text.len() < BLOB {
            return Step::Skip(1);
        }
        let mut shown = without_blobs(line.text);
        if room.is_limited() && !line.wrong && shown.len() > LENGTH && !is_prose(&shown) {
            // A token of text has a little more than three letters.
            shown = clip_middle(&shown, LENGTH.max(room.of(tokens::count(&shown)) * 3));
        }
        if shown.len() == line.text.len() {
            return Step::Skip(1);
        }
        Step::Spell(1, Spelling { text: shown, left_out: vec!["the middle of long lines of data or code".to_owned()], ..Spelling::default() })
    });
}

/// Whether a line is text for people: half of it or more is words, or it has
/// sentences, with names of code between them.
pub fn is_prose(line: &str) -> bool {
    if [". ", "。", "，"].iter().map(|mark| line.matches(mark).count()).sum::<usize>() * SENTENCE >= line.len() {
        return true;
    }
    let is_word = |word: &&str| {
        let word = word.trim_matches(|letter: char| !letter.is_alphanumeric());
        (2..24).contains(&word.len()) && word.chars().all(|letter| letter.is_alphabetic() || matches!(letter, '-' | '\'' | '’'))
    };
    // Some languages write no spaces.
    let others = line.chars().filter(|letter| letter.is_alphabetic() && !letter.is_ascii()).count();
    line.split_whitespace().filter(is_word).count() * 12 + others * 2 >= line.chars().count()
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

/// Without room for everything, lines that differ only in their numbers: some
/// of them, with the smallest and the largest of each number.
pub fn count_alike(page: &mut Page) {
    let room = page.room;
    if !room.is_limited() {
        return;
    }
    page.cut(|lines| {
        let shape = shape(lines[0].text);
        if shape.trim().is_empty() || !shape.contains('#') {
            return Step::Skip(1);
        }
        let count = run(lines, |line| self::shape(line) == shape);
        if count < 8 {
            return Step::Skip(count);
        }
        let own = &lines[..count];
        let whole = Spelling::whole(&own.iter().map(|line| line.text.to_owned()).collect::<Vec<_>>());
        let numbers: Vec<Vec<f64>> = own.iter().map(|line| numbers(line.text)).collect();
        let short = |items: usize| {
            let shown = pick(&numbers, items);
            let head = format!(
                "[{} differ only in their numbers; {} of them, each after L and its line number, with the smallest and largest of each number:]",
                page::lines(own[0].number, own[count - 1].number),
                shown.len()
            );
            let lines = shown.iter().map(|index| format!("L{} {}", own[*index].number, own[*index].text));
            let mut spelling = Spelling::whole(&std::iter::once(head).chain(lines).collect::<Vec<_>>());
            spelling.leave_out("most of the lines that differ only in numbers");
            spelling
        };
        Step::Spell(count, room.fit(whole, short))
    });
}

/// All numbers in a line, in their order.
fn numbers(line: &str) -> Vec<f64> {
    let parts = line.split(|letter: char| !letter.is_ascii_digit() && letter != '.').map(|part| part.trim_matches('.'));
    parts.filter(|part| !part.is_empty()).map(|part| part.parse().unwrap_or(f64::NAN)).collect()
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

/// A block of lines that comes up again.
struct Block {
    /// Where it starts among the lines that are shown.
    from: usize,
    count: usize,
    /// The line of the output it starts at.
    number: usize,
}

/// Lines that stood in the output before: how many, in which block, and from
/// which line of it on.
struct Again {
    count: usize,
    block: usize,
    from: usize,
    /// What these lines cost.
    cost: usize,
}

/// Blocks that stood in the output before, such as the same trace under many
/// failures: the first gets a name, the others are only named.
pub fn refer_back(page: &mut Page) {
    let all = tokens::count(&page.text());
    let (blocks, again) = repeated(page);
    let saved: usize = again.values().map(|again| again.cost.saturating_sub(NOTES)).sum();
    if saved.saturating_sub(blocks.len() * NOTES) * SHARE < all {
        return;
    }
    let mut order: Vec<usize> = (0..blocks.len()).collect();
    order.sort_by_key(|block| blocks[*block].number);
    let mut names = vec![String::new(); blocks.len()];
    for (index, block) in order.into_iter().enumerate() {
        names[block] = name(index);
    }
    page.each(|lines| {
        let Some(Again { count, block, from, .. }) = again.get(&lines[0].number) else { return Step::Skip(1) };
        let name = &names[*block];
        let text = match (from, count) {
            (0, count) if *count == blocks[*block].count => format!("[the same {count} lines as block {name}]"),
            (0, count) => format!("[the same as the first {count} lines of block {name}]"),
            (from, count) => format!("[the same as lines {}-{} of block {name}]", from + 1, from + count),
        };
        Step::Spell(*count, Spelling { text, ..Spelling::default() })
    });
    let notes = blocks.iter().zip(&names).map(|(block, name)| (block.number, format!("[the next {} lines are block {name}]", block.count)));
    page.note_above(&notes.collect());
}

/// What a note about a block costs, and the one above it.
const NOTES: usize = 16;
/// All notes have to save one part in so many. A reader has to look up at each.
const SHARE: usize = 5;

/// The blocks, and by the number of its first line each place where one of
/// them comes again.
fn repeated(page: &mut Page) -> (Vec<Block>, HashMap<usize, Again>) {
    // The text and number of each line shown so far. Where something else
    // stands between two lines there is one that is like no other.
    let mut shown: Vec<(&str, usize)> = Vec::new();
    let mut places: HashMap<[&str; 2], Vec<usize>> = HashMap::new();
    let mut blocks: Vec<Block> = Vec::new();
    let mut again = HashMap::new();
    let mut left = 0;
    page.each(|lines| {
        if lines.len() != left {
            shown.push(("\0", 0));
        }
        left = lines.len() - 1;
        let text = |index: usize| lines.get(index).map_or("", |line| line.text);
        let known = places.get(&[text(0), text(1)]).filter(|_| lines.len() >= BLOCK && !text(0).trim().is_empty());
        let count = |place: usize| {
            // A block with a name is not entered from the lines above it.
            let ends = blocks.iter().map(|block| if block.from > place { block.from } else { block.from + block.count });
            let end = ends.filter(|end| *end > place).min().unwrap_or(shown.len());
            let same = shown[place..end].iter().zip(lines).take_while(|((one, _), other)| *one == other.text && !names_error(one)).count();
            (0..same).rev().find(|&index| !text(index).trim().is_empty()).map_or(0, |index| index + 1)
        };
        // The nearest one, unless another shares more.
        let found = known.into_iter().flatten().rev().take(20).map(|&place| (count(place), place)).reduce(|best, one| if one.0 > best.0 { one } else { best });
        if let Some((count, place)) = found.filter(|(count, _)| *count >= BLOCK) {
            let block = blocks.iter().position(|block| (block.from..block.from + block.count).contains(&place));
            let cost: usize = lines[..count].iter().map(page::Line::cost).sum();
            if cost > if block.is_some() { NOTES } else { NOTES * 2 } {
                let block = block.unwrap_or_else(|| {
                    blocks.push(Block { from: place, count, number: shown[place].1 });
                    blocks.len() - 1
                });
                again.insert(lines[0].number, Again { count, block, from: place - blocks[block].from, cost });
                shown.push(("\0", 0));
                left = lines.len() - count;
                return Step::Skip(count);
            }
        }
        if let [first, second, ..] = lines {
            places.entry([first.text, second.text]).or_default().push(shown.len());
        }
        shown.push((text(0), lines[0].number));
        Step::Skip(1)
    });
    (blocks, again)
}

/// `A` to `Z`, then `A1`, `B1` and so on.
fn name(index: usize) -> String {
    let letter = char::from(b'A' + (index % 26) as u8);
    if index < 26 { letter.to_string() } else { format!("{letter}{}", index / 26) }
}

/// Whether a line says what went wrong, as `KeyError: 'x'` and
/// `src/a.py:7: KeyError` do. Such a line is always said in full.
fn names_error(line: &str) -> bool {
    let text = line.trim_start();
    if ["E  ", "error", "Error"].iter().any(|start| text.starts_with(start)) {
        return true;
    }
    ["Error", "Exception"].iter().any(|end| {
        text.match_indices(end).any(|(at, _)| {
            let after = text[at + end.len()..].chars().next();
            let start = text[..at].rfind(|letter: char| !letter.is_alphanumeric()).map_or(0, |at| at + 1);
            matches!(after, None | Some(':')) && text[start..].starts_with(|first: char| first.is_ascii_uppercase())
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_text_for_people_from_data() {
        for text in [
            "",
            "The total is rounded twice",
            "调用 `foo_bar_baz()` 之前，先运行 `npm install --legacy-peer-deps`",
            "`a_b.c` ends `d_e.f`. Do not set `g_h.i` in `j/k.l`",
        ] {
            assert!(is_prose(text), "{text}");
        }
        for text in ["\"a\":1,\"b\":[2,3,4],\"c\":{\"d\":5}", "function(a,b){return a+b}var c=1,d=2;c.e=d.f", &format!("x. {}", "a1=b2;".repeat(90))] {
            assert!(!is_prose(text), "{text}");
        }
    }
    use crate::page::{Room, try_pass};

    fn pass(text: &str, pass: fn(&mut Page)) -> String {
        try_pass(text, Room::ALL, pass).0
    }

    #[test]
    fn counts_the_steps_of_a_build() {
        let text: Vec<String> = (0..9).map(|n| format!("   Compiling part{n} v1.0.{n}")).collect();
        assert_eq!(
            pass(&format!("start\n{}\nerror: no", text.join("\n")), count_steps),
            "start\n[lines 2-10: 9 \"Compiling …\"; the last one:]\n   Compiling part8 v1.0.8\nerror: no"
        );
        assert_eq!(pass("Compilingness a b c\nDownloads: 5", count_steps), "Compilingness a b c\nDownloads: 5");
        let docker: Vec<String> = (0..9).map(|n| format!("#7 1.{n} Unpacking lib{n} (1.{n}-1) ...")).collect();
        assert_eq!(pass(&docker.join("\n"), count_steps), "[lines 1-9: 9 \"Unpacking …\"; the last one:]\n#7 1.8 Unpacking lib8 (1.8-1) ...");
    }

    #[test]
    fn a_step_that_says_more_stays() {
        for line in [
            "Get:7 http://deb.debian.org/debian bookworm/main amd64 libssl3 amd64 3.0.15-1 [2,033 kB]",
            "Collecting typing-extensions>=4.0 (from black==24.1->-r requirements.txt (line 3))",
            "Requirement already satisfied: six in /usr/lib/python3/dist-packages (from a) (1.16.0)",
            "  Preparing metadata (pyproject.toml): finished with status 'done'",
            "Selecting previously unselected package libssl3:amd64.",
            "Processing triggers for libc-bin (2.36-9) ...",
            "  - Installing symfony/console (v7.1.2): Extracting archive",
            "[ 45%] Building CXX object src/CMakeFiles/app.dir/main.cpp.o",
            "checking whether we are using the GNU C compiler... yes",
            "npm http fetch GET 200 https://registry.npmjs.org/a 12ms (cache hit)",
            "Using rake 13.0.6",
        ] {
            assert!(step(line).is_some(), "{line}");
        }
        for line in [
            "Installing pack33 (1.33.0): Failed to build: Python.h not found",
            "Installing pack33 (1.33.0): The following exception is caused by a lock",
            "Checking for openssl/ssl.h... no",
            "checking for gcc... /usr/bin/gcc",
            "Checking formatting of 3 files against the style guide",
            "Processing order 17 total=12.50",
            "Processing order 17: 12.50",
            "  Building wheel for a (setup.py): finished with status 'error'",
            "npm http fetch GET 404 https://registry.npmjs.org/a 12ms",
            "Updating serde v1.0.1 -> v1.0.2",
            "Collecting six (1.16.0, yanked)",
        ] {
            assert!(step(line).is_none(), "{line}");
        }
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
        // Without room, code on one line is cut. What people wrote is not.
        let code = "function(a,b){return(a||b).map(c=>c.d)};".repeat(40);
        assert!(try_pass(&code, Room::new(10, 1000), cut_lines).0.contains(" characters)…"));
        for text in ["The order is rounded twice, once per line and once at the end. ".repeat(40), "注文は二回丸められます。".repeat(40)] {
            assert_eq!(try_pass(&text, Room::new(10, 1000), cut_lines).0, text);
        }
    }

    #[test]
    fn counts_lines_that_differ_in_numbers() {
        let loss = |n: usize| if n == 37 { 0.05 } else { 1.0 - n as f64 / 200.0 };
        let text: Vec<String> = (0..100).map(|n| format!("epoch {n}/100 loss {:.3}", loss(n))).collect();
        let text = text.join("\n");
        let short = try_pass(&text, Room::new(130, 1200), count_alike).0;
        assert!(
            short.starts_with(
                "[lines 1-100 differ only in their numbers; 6 of them, each after L and its line number, with the smallest and largest of each number:]\nL1 epoch 0/100 loss 1.000\n"
            ),
            "{short}"
        );
        assert!(short.contains("\nL38 epoch 37/100 loss 0.050\n") && short.ends_with("\nL100 epoch 99/100 loss 0.505"), "{short}");
        assert_eq!(pass(&text, count_alike), text);
    }

    #[test]
    fn a_trace_is_shown_once() {
        let trace = "    at Object.run (node:internal/runner:12:3)\n    at Runner.next (lib/runner.js:88:9)\n    at Runner.run (lib/runner.js:61:12)\n    at Suite.each (lib/suite.js:142:20)\n\n    at process.tick (node:internal/task:105:5)";
        let short = trace.lines().take(4).collect::<Vec<_>>().join("\n");
        let one = |name: &str, line: usize, trace: &str| format!("{name}\nTypeError: a is null\n    at Context.{name} (test/a.js:{line}:1)\n{trace}\n\n");
        let text = format!("{}{}{}{}end", one("one", 4, trace), one("two", 9, trace), one("three", 11, &short), one("four", 13, trace));
        assert_eq!(
            pass(&text, refer_back),
            format!(
                "{}{}{}{}end",
                one("one", 4, &format!("[the next 6 lines are block A]\n{trace}")),
                one("two", 9, "[the same 6 lines as block A]"),
                one("three", 11, "[the same as the first 4 lines of block A]"),
                one("four", 13, "[the same 6 lines as block A]")
            )
        );
        assert_eq!(pass("a\nb\nc\na\nb\nc", refer_back), "a\nb\nc\na\nb\nc");
        // Looking up costs more than one block in a long text saves.
        let other: Vec<String> = (0..60).map(|n| format!("step {n} of the work has come to its end")).collect();
        let long = format!("{}{}\n{}", one("one", 4, trace), other.join("\n"), one("two", 9, trace));
        assert_eq!(pass(&long, refer_back), long);
    }

    #[test]
    fn an_error_is_never_only_a_reference() {
        let code = "    def get(self, name):\n        \"\"\"The value of a setting, as the type that its field was made with.\"\"\"\n        value = self.values[name]  # a dictionary of all settings";
        let one = |name: &str| format!("{name}\n{code}\nE       KeyError: 'x'\n\nsrc/a.py:7: KeyError\n{code}\n");
        let short = pass(&format!("{}{}", one("one"), one("two")), refer_back);
        assert_eq!(
            short,
            format!(
                "one\n[the next 3 lines are block A]\n{code}\nE       KeyError: 'x'\n\nsrc/a.py:7: KeyError\n[the same 3 lines as block A]\ntwo\n[the same 3 lines as block A]\nE       KeyError: 'x'\n\nsrc/a.py:7: KeyError\n[the same 3 lines as block A]\n"
            )
        );
    }

    #[test]
    fn a_block_ends_where_something_else_begins() {
        // The same line twice becomes a count, which is no part of a block.
        let lines = ["first", "second", "third"].map(|name| format!("the {name} line of a block with a lot more text than its name has in it"));
        let again = "nothing has changed since the last time this was printed\n".repeat(9);
        let text = format!("{}\n{again}{}\n{again}{}", lines.join("\n"), lines.join("\n"), lines.join("\n"));
        let (short, _) = try_pass(&text, Room::ALL, |page| {
            count_repeats(page);
            refer_back(page);
        });
        let counted = "nothing has changed since the last time this was printed\n[the line above 8 more times]";
        assert_eq!(
            short,
            format!("[the next 3 lines are block A]\n{}\n{counted}\n[the same 3 lines as block A]\n{counted}\n[the same 3 lines as block A]", lines.join("\n"))
        );
    }
}
