//! Search matches and compiler messages: the file is named once, above its
//! lines, as `rg --heading` does it.

use std::collections::HashMap;

use crate::noise::is_prose;
use crate::page::{Line, Page, Room, Spelling, Step, clip, counted};
use crate::paths;
use crate::tokens;

const MIN: usize = 5;
/// Characters of a line where not all are shown.
const LENGTH: usize = 240;
/// The most that a short spelling costs, whatever room there is for a long one.
const MOST: usize = 12_000;

/// One line of a result, without the name of its file.
pub struct Match<'a> {
    pub file: &'a str,
    /// The number of the line, with its column if there is one.
    pub place: &'a str,
    /// `:` before a match, `-` before a line around it, a space before more
    /// about the message above.
    pub sign: char,
    pub text: &'a str,
}

pub fn group(page: &mut Page) {
    let room = page.room;
    // In a report, a file and a line are where a call comes from.
    page.cut(|lines| {
        let Some(first) = lines.iter().take(4).find_map(|line| parse(line.text)) else {
            return Step::Skip(1);
        };
        let matches = read(lines, first.file);
        let count = matches.len();
        let real = matches.iter().flatten().filter(|found| found.sign == ':').count();
        if real < MIN {
            return Step::Skip(count);
        }
        Step::Arrange(count, spell(&matches, room))
    });
}

fn spell(matches: &[Option<Match>], room: Room) -> Spelling {
    let whole = whole(matches);
    let cost = tokens::count(&whole.text);
    let limit = room.of(cost);
    if cost <= limit { whole } else { short(matches, limit.min(MOST)) }
}

/// The result of DSH's own `grep`: each file, and `Line 12: text` for each match.
pub fn renumber(page: &mut Page) {
    let room = page.room;
    page.each(|lines| {
        let is_head = |text: &str| text.starts_with("Found ") && text.trim_end_matches("es").ends_with(" match");
        if !is_head(lines[0].text) || lines.len() < 4 {
            return Step::Skip(1);
        }
        let place = |line: &Line<'_>| {
            line.text.strip_prefix("Line ").and_then(|rest| rest.split_once(':')).is_some_and(|(number, _)| number.bytes().all(|byte| byte.is_ascii_digit()))
        };
        let mut matches = Vec::new();
        let mut at = 1;
        // An empty line, a file, its matches.
        while lines.get(at).is_some_and(|line| line.text.is_empty()) && lines.get(at + 2).is_some_and(place) {
            let file = lines[at + 1].text;
            at += 2;
            while let Some(line) = lines.get(at).filter(|line| place(line)) {
                let (number, text) = line.text["Line ".len()..].split_once(':').unwrap_or(("", ""));
                matches.push(Some(Match { file, place: number, sign: ':', text: text.strip_prefix(' ').unwrap_or(text) }));
                at += 1;
            }
        }
        if matches.is_empty() {
            return Step::Skip(1);
        }
        let mut spelling = spell(&matches, room);
        spelling.text = format!("{}\n{}", lines[0].text, spelling.text);
        Step::Spell(at, spelling)
    });
}

/// `src/a.ts:12:text`, `src/a.ts:12:5: text` or `src/a.ts(12,5): text`.
pub fn parse(line: &str) -> Option<Match<'_>> {
    let end = line.find([':', '(']).filter(|end| *end > 0)?;
    let file = &line[..end];
    // `10.0.0.1:443` is no file.
    let is_number = file.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.');
    if is_number || !file.contains(['/', '.']) || file.contains(|letter: char| letter.is_whitespace() || "\"'`<>={}[],;".contains(letter)) {
        return None;
    }
    let (rest, after) = if line.as_bytes()[end] == b'(' { (&line[end + 1..], "): ") } else { (&line[end + 1..], ":") };
    let digits = |text: &str| text.bytes().take_while(u8::is_ascii_digit).count();
    let mut length = digits(rest);
    if length == 0 {
        return None;
    }
    if rest.as_bytes().get(length).is_some_and(|byte| matches!(byte, b':' | b',')) {
        let column = digits(&rest[length + 1..]);
        if column > 0 && rest[length + 1 + column..].starts_with(after) {
            length += 1 + column;
        }
    }
    let text = rest[length..].strip_prefix(after)?;
    Some(Match { file, place: &rest[..length], sign: ':', text })
}

/// The lines of one search from the first on. `None` stands for `--`, which
/// parts the matches of a search that shows the lines around them.
pub fn read<'a>(lines: &[Line<'a>], first: &'a str) -> Vec<Option<Match<'a>>> {
    let around = |line: &'a str, file: &'a str| {
        let rest = line.strip_prefix(file)?.strip_prefix('-')?;
        let length = rest.bytes().take_while(u8::is_ascii_digit).count();
        let text = rest[length..].strip_prefix('-')?;
        (length > 0).then_some(Match { file, place: &rest[..length], sign: '-', text })
    };
    let mut matches = Vec::new();
    let mut file = first;
    for (index, line) in lines.iter().enumerate() {
        if let Some(found) = parse(line.text) {
            file = found.file;
            matches.push(Some(found));
        } else if let Some(found) = around(line.text, file) {
            matches.push(Some(found));
        } else if line.text == "--" {
            matches.push(None);
        } else if line.text.starts_with("  ") && matches.last().is_some_and(|last| last.as_ref().is_some_and(|last| last.sign != '-')) {
            // More about the message above.
            matches.push(Some(Match { file, place: "", sign: ' ', text: line.text }));
        } else {
            // A line before the first match of the next file.
            let next = lines[index..].iter().take(12).find_map(|line| parse(line.text));
            let Some(found) = next.and_then(|next| around(line.text, next.file)) else { break };
            file = found.file;
            matches.push(Some(found));
        }
    }
    while matches.last().is_some_and(Option::is_none) {
        matches.pop();
    }
    matches
}

/// Every line, below the name of its file.
pub fn whole(matches: &[Option<Match>]) -> Spelling {
    let mut out = Vec::new();
    let mut file = "";
    for found in matches {
        match found {
            None => out.push("--".to_owned()),
            Some(Match { file: own, place, sign, text }) => {
                if *own != file {
                    // The gap between two files needs no other sign.
                    if out.last().is_some_and(|last| last == "--") {
                        out.pop();
                    }
                    file = own;
                    out.push((*own).to_owned());
                }
                out.push(if *sign == ' ' { (*text).to_owned() } else { format!("{place}{sign}{text}") });
            }
        }
    }
    Spelling::whole(&out)
}

/// The matching lines within so many tokens. First every file is named with
/// its lines, then as many lines as possible are shown: some of every file, and
/// those that define something before those that use it.
fn short(matches: &[Option<Match>], limit: usize) -> Spelling {
    let found: Vec<&Match> = matches.iter().flatten().filter(|found| found.sign == ':').collect();
    let mut places: HashMap<&str, usize> = HashMap::new();
    let mut files: Vec<(&str, Vec<&Match>)> = Vec::new();
    for one in &found {
        let index = *places.entry(one.file).or_insert(files.len());
        if index == files.len() {
            files.push((one.file, Vec::new()));
        }
        files[index].1.push(one);
    }
    let names: Vec<usize> = files.iter().map(|(file, own)| tokens::count(file) + 2 + own.len()).collect();
    // Where not even the names fit, the last files are counted by folder.
    let all: usize = names.iter().sum();
    let most = if all <= limit * 4 / 5 { all } else { limit * 3 / 5 };
    let mut cost = 0;
    let named = names.iter().take_while(|name| (cost + *name <= most).then(|| cost += *name).is_some()).count();
    // Of each file its best line, then the next one of each.
    let mut order: Vec<(usize, usize, usize)> = Vec::new();
    for (file, (_, own)) in files.iter().enumerate().take(named) {
        let mut ranked: Vec<usize> = (0..own.len()).collect();
        ranked.sort_by_key(|index| !defines(own[*index].text));
        order.extend(ranked.iter().enumerate().map(|(rank, index)| (rank / 2, file, *index)));
    }
    order.sort_unstable();
    let clip = |text: &str| if is_prose(text) { clip(text, LENGTH * 3) } else { clip(text, LENGTH) };
    let mut shown: Vec<Vec<usize>> = vec![Vec::new(); named];
    let mut texts = 0;
    for (_, file, index) in order {
        let more = tokens::count(&clip(files[file].1[index].text)) + 2;
        if cost + more <= limit.saturating_sub(24) {
            cost += more;
            texts += 1;
            shown[file].push(index);
        }
    }
    let mut out = vec![format!("[{} in {}]", counted(found.len(), "matching line"), counted(files.len(), "file"))];
    for ((file, own), shown) in files.iter().zip(&mut shown) {
        shown.sort_unstable();
        let rest: Vec<&str> = own.iter().enumerate().filter(|(index, _)| !shown.contains(index)).map(|(_, found)| line_of(found)).collect();
        if shown.is_empty() {
            out.push(format!("{file} {} {}", if rest.len() == 1 { "line" } else { "lines" }, rest.join(" ")));
            continue;
        }
        out.push((*file).to_owned());
        out.extend(shown.iter().map(|index| format!("{}:{}", own[*index].place, clip(own[*index].text))));
        if !rest.is_empty() {
            out.push(format!("[and {} {}]", if rest.len() == 1 { "line" } else { "lines" }, rest.join(" ")));
        }
    }
    let mut spelling = Spelling::default();
    if texts < found.len() {
        spelling.leave_out(format!("the text of {} of {} matching lines", found.len() - texts, found.len()));
    }
    if named < files.len() {
        out.push(format!("[matching lines in {} by folder:]", counted(files.len() - named, "more file")));
        let others: Vec<(&str, usize)> = files[named..].iter().map(|(file, own)| (paths::split(file).0, own.len())).collect();
        let gathered = paths::gather(&others, (limit / 80).clamp(8, 60));
        out.extend(
            gathered.iter().map(|(folder, lines, files)| format!("{}: {lines} in {}", if folder.is_empty() { "./" } else { folder }, counted(*files, "file"))),
        );
    }
    spelling.text = out.join("\n");
    spelling
}

/// Whether a line defines something. That says more than one that uses it.
fn defines(text: &str) -> bool {
    text.split_whitespace().take(4).any(|word| {
        matches!(word, "function" | "class" | "interface" | "type" | "def" | "fn" | "func" | "struct" | "enum" | "trait" | "impl" | "protocol" | "extension")
    })
}

/// The number of a line without its column.
fn line_of<'a>(found: &Match<'a>) -> &'a str {
    found.place.split([':', ',']).next().unwrap_or(found.place)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    #[test]
    fn names_a_file_once() {
        let text = "$ rg\npackages/client-app/source-files/user-interface/one.ts:3:  call()\npackages/client-app/source-files/user-interface/one.ts:9:  call(1)\npackages/client-app/source-files/user-interface/one.ts:12:call(2)\npackages/client-app/source-files/user-interface/two.ts:4:call(3)\npackages/client-app/source-files/user-interface/two.ts:40:call: 4\nend";
        assert_eq!(
            try_pass(text, Room::ALL, group).0,
            "$ rg\npackages/client-app/source-files/user-interface/one.ts\n3:  call()\n9:  call(1)\n12:call(2)\npackages/client-app/source-files/user-interface/two.ts\n4:call(3)\n40:call: 4\nend"
        );
    }

    #[test]
    fn reads_the_result_of_dsh() {
        let file = |name: &str, from: usize| {
            format!("\nsrc/client/{name}\n{}", (from..from + 6).map(|n| format!("Line {n}:   use({n})")).collect::<Vec<_>>().join("\n"))
        };
        let text = format!("Found 12 of 40 matches\n{}\n{}\n\n(Full grep result stored at: /tmp/x.)", file("one.ts", 8), file("two.ts", 1));
        assert_eq!(
            try_pass(&text, Room::ALL, renumber).0,
            "Found 12 of 40 matches\nsrc/client/one.ts\n8:  use(8)\n9:  use(9)\n10:  use(10)\n11:  use(11)\n12:  use(12)\n13:  use(13)\nsrc/client/two.ts\n1:  use(1)\n2:  use(2)\n3:  use(3)\n4:  use(4)\n5:  use(5)\n6:  use(6)\n\n(Full grep result stored at: /tmp/x.)"
        );
    }

    #[test]
    fn keeps_the_lines_around_a_match() {
        let block = |file: &str, at: usize| format!("{file}-{}-before\n{file}:{at}:here\n{file}-{}-after", at - 1, at + 1);
        let text = [
            block("src/first/one.py", 5),
            block("src/first/one.py", 20),
            block("src/first/two.py", 7),
            block("src/first/two.py", 30),
            block("src/first/two.py", 60),
        ]
        .join("\n--\n");
        assert_eq!(
            try_pass(&text, Room::ALL, group).0,
            "src/first/one.py\n4-before\n5:here\n6-after\n--\n19-before\n20:here\n21-after\nsrc/first/two.py\n6-before\n7:here\n8-after\n--\n29-before\n30:here\n31-after\n--\n59-before\n60:here\n61-after"
        );
    }

    #[test]
    fn reads_compiler_messages() {
        let found = parse("src/a.ts(12,5): error TS2322: No.").expect("a message");
        assert_eq!((found.file, found.place, found.text), ("src/a.ts", "12,5", "error TS2322: No."));
        let found = parse("./args.go:47:9: undefined: lenn").expect("a message");
        assert_eq!((found.file, found.place, found.text), ("./args.go", "47:9", " undefined: lenn"));
        for text in ["10:20:30 started", "https://a.b:80/c", "key: 12", "a.ts:12", "note(1): x", "a b.ts:1:x"] {
            assert!(parse(text).is_none(), "{text}");
        }
    }

    #[test]
    fn lines_without_room_are_named_or_counted() {
        let text: Vec<String> = (0..300).map(|n| format!("packages/part{}/src/file.ts:{}:const value{n} = use(value)", n / 10, n % 10 + 1)).collect();
        // Every file is named before any gets more than its first lines.
        let (short, left_out) = try_pass(&text.join("\n"), Room::new(1600, 4000), group);
        assert!(short.starts_with("[300 matching lines in 30 files]\npackages/part0/src/file.ts\n1:const value0 = use(value)\n2:const value1"), "{short}");
        assert!((0..30).all(|part| short.contains(&format!("\npackages/part{part}/src/file.ts"))), "{short}");
        assert!(short.contains("\n[and lines 3 4 5 6 7 8 9 10]\n"), "{short}");
        assert!(left_out[0].starts_with("the text of ") && left_out[0].ends_with(" of 300 matching lines"), "{left_out:?}");
        let (short, _) = try_pass(&text.join("\n"), Room::new(300, 4000), group);
        assert!(short.contains("\n[matching lines in ") && short.contains(" more files by folder:]\npackages/part"), "{short}");
        // What defines something comes first.
        let text: Vec<String> =
            (1..=60).map(|n| format!("src/a.ts:{n}:{} total(order.items, {n})", if n == 50 { "export function" } else { "  return" })).collect();
        let (short, _) = try_pass(&text.join("\n"), Room::new(300, 1200), group);
        assert!(short.contains("\n50:export function total(order.items, 50)\n[and lines "), "{short}");
    }
}
