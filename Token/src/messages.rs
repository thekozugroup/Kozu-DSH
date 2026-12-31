//! Messages of rustc and clippy: one that comes up again and again is shown in
//! full once, and then only with each place it applies to.

use std::collections::HashMap;

use crate::page::{Line, Page, Spelling, Step, counted};

/// How often a message comes up before its places become a list.
const AGAIN: usize = 3;

struct Message<'a> {
    title: &'a str,
    /// `src/a.rs:9:31`.
    place: &'a str,
    /// The line of code it is about.
    code: &'a str,
    /// What it says about just this place.
    hint: &'a str,
    lines: &'a [Line<'a>],
}

pub fn gather(page: &mut Page) {
    let room = page.room;
    page.each(|lines| {
        let (messages, count) = read(lines);
        let kinds = kinds(&messages);
        if kinds.iter().all(|same| same.len() < AGAIN) {
            return Step::Skip(count.max(1));
        }
        Step::Spell(count, room.fit(spell(&kinds, usize::MAX), |items| spell(&kinds, items)))
    });
}

/// Messages by title, in the order they first come up.
fn kinds<'m, 'a>(messages: &'m [Message<'a>]) -> Vec<Vec<&'m Message<'a>>> {
    let mut places: HashMap<&str, usize> = HashMap::new();
    let mut kinds: Vec<Vec<&Message>> = Vec::new();
    for message in messages {
        let index = *places.entry(message.title).or_insert(kinds.len());
        if index == kinds.len() {
            kinds.push(Vec::new());
        }
        kinds[index].push(message);
    }
    kinds
}

/// The messages that follow each other from the first line on.
fn read<'a>(lines: &'a [Line<'a>]) -> (Vec<Message<'a>>, usize) {
    let mut messages = Vec::new();
    let mut at = 0;
    while let Some(message) = one(&lines[at..]) {
        at += message.lines.len();
        messages.push(message);
        while lines.get(at).is_some_and(|line| line.text.is_empty()) && one(&lines[(at + 1).min(lines.len())..]).is_some() {
            at += 1;
        }
    }
    (messages, at)
}

fn one<'a>(lines: &'a [Line<'a>]) -> Option<Message<'a>> {
    let title = lines.first()?.text;
    if !(title.starts_with("warning: ") || title.starts_with("error: ") || title.starts_with("error[") || title.starts_with("warning[")) {
        return None;
    }
    let place = lines.get(1)?.text.trim_start().strip_prefix("--> ")?;
    let count = lines.iter().take_while(|line| !line.text.is_empty()).count();
    let lines = &lines[..count];
    let number = place.split(':').nth(1)?;
    let source = |line: &'a str| line.trim_start().strip_prefix(number)?.trim_start().strip_prefix('|');
    let code = lines.iter().find_map(|line| source(line.text)).unwrap_or("").trim();
    let hint = lines
        .iter()
        .find_map(|line| line.text.trim_start().strip_prefix('|')?.trim_start_matches([' ', '|', '_', '/']).strip_prefix(['^', '-']))
        .unwrap_or("")
        .trim_start_matches(['^', '-'])
        .trim();
    Some(Message { title, place, code, hint, lines })
}

/// With at most so many places that show their line of code.
fn spell(kinds: &[Vec<&Message>], items: usize) -> Spelling {
    let all = items == usize::MAX;
    let each = (items / kinds.len()).max(1);
    let mut blocks: Vec<String> = Vec::new();
    let mut hidden = 0;
    for (index, same) in kinds.iter().enumerate() {
        let known = |text: &str| all || !(text.contains("for further information visit") || text.contains("implied by `"));
        let full = |message: &Message| message.lines.iter().map(|line| line.text).filter(|text| known(text)).collect::<Vec<_>>().join("\n");
        let brief = |message: &Message, known: &str| {
            let hint = if message.hint.is_empty() || message.hint == known { String::new() } else { format!(" ({})", message.hint) };
            format!("  {} {}{hint}", message.place, message.code)
        };
        if same.len() < AGAIN {
            blocks.extend(same.iter().map(|message| full(message)));
            continue;
        }
        let (first, others) = (same[0], &same[1..]);
        hidden += others.len();
        // With many kinds of messages, the later ones only by their title.
        let mut block = if index < items / 4 + 1 { vec![full(first)] } else { vec![first.title.to_owned(), brief(first, "")] };
        block.push(format!("the same {}:", counted(others.len(), "more time")));
        block.extend(others.iter().take(each).map(|other| brief(other, first.hint)));
        // The rest only by place, with each file named once.
        let mut files: Vec<(&str, Vec<&str>)> = Vec::new();
        for other in others.iter().skip(each) {
            let (file, line) = other.place.split_once(':').unwrap_or((other.place, ""));
            match files.iter_mut().find(|(known, _)| *known == file) {
                Some((_, lines)) => lines.push(line),
                None => files.push((file, vec![line])),
            }
        }
        block.extend(files.iter().map(|(file, lines)| format!("  {file}:{}", lines.join(" "))));
        blocks.push(block.join("\n"));
    }
    Spelling { text: blocks.join("\n\n"), left_out: vec![format!("the full text of {hidden} repeated compiler messages")] }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    #[test]
    fn a_repeated_message_keeps_every_place() {
        let one = |line: usize, value: &str| {
            format!(
                "warning: long literal lacking separators\n --> src/fnv.rs:{line}:31\n  |\n{line} |     const A: u64 = {value};\n  |                    ^^^^ help: consider: `0x_{value}`\n  |\n  = help: for further information visit https://example.org/lint\n"
            )
        };
        let other = "error[E0308]: mismatched types\n --> src/a.rs:4:5\n  |\n4 |     b\n  |     ^ expected `u8`\n";
        let text = [one(9, "11"), one(10, "22"), other.to_owned(), one(12, "33"), "done".to_owned()].join("\n");
        assert_eq!(
            try_pass(&text, Room::ALL, gather).0,
            format!(
                "{}the same 2 more times:\n  src/fnv.rs:10:31 const A: u64 = 22; (help: consider: `0x_22`)\n  src/fnv.rs:12:31 const A: u64 = 33; (help: consider: `0x_33`)\n\n{other}\ndone",
                one(9, "11")
            )
        );
    }

    #[test]
    fn places_without_room_are_named_by_file() {
        let one = |line: usize| {
            format!(
                "warning: item could be `const`\n --> src/part{}.rs:{line}:1\n  |\n{line} | fn item{line}() {{}}\n  | ^^^^\n  = help: for further information visit https://example.org/lint\n",
                line % 3
            )
        };
        let text: Vec<String> = (1..100).map(one).collect();
        let (short, left_out) = try_pass(&text.join("\n"), Room::new(500, 4000), gather);
        assert!(short.contains("\nthe same 98 more times:\n  src/part2.rs:2:1 fn item2() {}\n"), "{short}");
        assert!(short.contains("\n  src/part2.rs:8:1 11:1 14:1") && short.contains(" 97:1") && !short.contains("further information"), "{short}");
        assert_eq!(left_out, ["the full text of 98 repeated compiler messages"]);
    }
}
