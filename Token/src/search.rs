//! Search matches and compiler messages: the file is named once, above its
//! lines, as `rg --heading` does it.

use std::collections::HashMap;

use crate::page::{Line, Page, Spelling, Step, clip, counted};
use crate::paths;

const MIN: usize = 5;
/// Characters of a line where not all are shown.
const LENGTH: usize = 200;

/// One line of a result, without the name of its file.
struct Match<'a> {
    file: &'a str,
    /// The number of the line, with its column if there is one.
    place: &'a str,
    /// `:` before a match, `-` before a line around it, a space before more
    /// about the message above.
    sign: char,
    text: &'a str,
}

pub fn group(page: &mut Page) {
    let room = page.room;
    page.each(|lines| {
        let Some(first) = lines.iter().take(4).find_map(|line| parse(line.text)) else {
            return Step::Skip(1);
        };
        let matches = read(lines, first.file);
        let count = matches.len();
        let real = matches.iter().flatten().filter(|found| found.sign == ':').count();
        if real < MIN {
            return Step::Skip(count);
        }
        Step::Spell(count, room.fit(whole(&matches), |items| short(&matches, items)))
    });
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
        let mut spelling = room.fit(whole(&matches), |items| short(&matches, items));
        spelling.text = format!("{}\n{}", lines[0].text, spelling.text);
        Step::Spell(at, spelling)
    });
}

/// `src/a.ts:12:text`, `src/a.ts:12:5: text` or `src/a.ts(12,5): text`.
fn parse(line: &str) -> Option<Match<'_>> {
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
fn read<'a>(lines: &[Line<'a>], first: &'a str) -> Vec<Option<Match<'a>>> {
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

fn whole(matches: &[Option<Match>]) -> Spelling {
    let root = paths::common(matches.iter().flatten().map(|found| found.file));
    let mut out = Vec::new();
    if !root.is_empty() {
        out.push(format!("[files in {root}]"));
    }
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
                    out.push(own[root.len()..].to_owned());
                }
                out.push(if *sign == ' ' { (*text).to_owned() } else { format!("{place}{sign}{text}") });
            }
        }
    }
    Spelling::whole(&out)
}

/// Up to so many matching lines. The others are named by file and line, and
/// where that is too much as well, counted by folder.
fn short(matches: &[Option<Match>], items: usize) -> Spelling {
    let found: Vec<&Match> = matches.iter().flatten().filter(|found| found.sign == ':').collect();
    let root = paths::common(found.iter().map(|found| found.file));
    let mut places: HashMap<&str, usize> = HashMap::new();
    let mut files: Vec<(&str, Vec<&Match>)> = Vec::new();
    for one in &found {
        let index = *places.entry(one.file).or_insert(files.len());
        if index == files.len() {
            files.push((one.file, Vec::new()));
        }
        files[index].1.push(one);
    }
    let place = if root.is_empty() { String::new() } else { format!(" in {root}") };
    let mut out = vec![format!("[{} in {}{place}]", counted(found.len(), "line"), counted(files.len(), "file"))];
    let each = (items / files.len()).max(3);
    let (mut shown, mut named) = (0, 0);
    let mut others: Vec<(&str, usize)> = Vec::new();
    for (file, own) in &files {
        let file = &file[root.len()..];
        // A single line left out would cost as much as it spares.
        let texts = if own.len() <= each + 1 { own.len() } else { each }.min(items - shown.min(items));
        if texts > 0 {
            shown += texts;
            out.push(file.to_owned());
            out.extend(telling(own, texts).iter().map(|one| format!("{}:{}", one.place, clip(one.text, LENGTH))));
            if own.len() > texts {
                out.push(format!("[{} lines here: {}]", own.len(), numbers(own)));
            }
        } else if named < items * 2 {
            named += own.len();
            out.push(format!("{file}: {}", numbers(own)));
        } else {
            others.push((paths::split(file).0, own.len()));
        }
    }
    let mut spelling = Spelling::default();
    if shown < found.len() {
        spelling.leave_out(format!("the text of {} of {} matching lines", found.len() - shown, found.len()));
    }
    if !others.is_empty() {
        out.push("[further matching lines by folder:]".to_owned());
        let gathered = paths::gather(&others, items.min(60));
        out.extend(
            gathered.iter().map(|(folder, lines, files)| format!("{}: {lines} in {}", if folder.is_empty() { "./" } else { folder }, counted(*files, "file"))),
        );
    }
    spelling.text = out.join("\n");
    spelling
}

/// Lines that define something say more than lines that use it.
fn telling<'a, 'b>(own: &'b [&'a Match<'a>], count: usize) -> Vec<&'b &'a Match<'a>> {
    let defines = |found: &&&Match| {
        found.text.split_whitespace().take(4).any(|word| {
            matches!(
                word,
                "function" | "class" | "interface" | "type" | "def" | "fn" | "func" | "struct" | "enum" | "trait" | "impl" | "protocol" | "extension"
            )
        })
    };
    let mut picked: Vec<_> = own.iter().filter(defines).take(count).collect();
    let rest = count - picked.len();
    picked.extend(own.iter().filter(|found| !defines(found)).take(rest));
    picked.sort_by_key(|found| found.place.split([':', ',']).next().and_then(|line| line.parse::<usize>().ok()));
    picked
}

fn numbers(own: &[&Match]) -> String {
    own.iter().map(|found| found.place.split([':', ',']).next().unwrap_or(found.place)).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    #[test]
    fn names_a_file_once() {
        let text = "$ rg\nlib/one.ts:3:  call()\nlib/one.ts:9:  call(1)\nlib/one.ts:12:call(2)\nlib/two.ts:4:call(3)\nlib/two.ts:40:call: 4\nend";
        assert_eq!(try_pass(text, Room::ALL, group).0, "$ rg\nlib/one.ts\n3:  call()\n9:  call(1)\n12:call(2)\nlib/two.ts\n4:call(3)\n40:call: 4\nend");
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
        let (short, left_out) = try_pass(&text.join("\n"), Room::new(1000, 4000), group);
        assert!(short.starts_with("[300 lines in 30 files]\npackages/part0/src/file.ts\n1:const value0"), "{short}");
        assert!(short.contains("\n[10 lines here: 1 2 3 4 5 6 7 8 9 10]\n"), "{short}");
        assert!(short.contains("\npackages/part6/src/file.ts: 1 2 3 4 5 6 7 8 9 10\n"), "{short}");
        assert!(short.contains("\n[further matching lines by folder:]\npackages/part10/: 10 in 1 file\n"), "{short}");
        assert!(short.contains("\n(other folders): "), "{short}");
        assert_eq!(left_out, ["the text of 282 of 300 matching lines"]);
    }
}
