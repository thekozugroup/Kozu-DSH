//! Messages of compilers and linters: one that comes up again and again is
//! shown in full once, and then only with each place it applies to.

use std::collections::HashMap;

use crate::page::{self, Line, Page, Spelling, Step, counted};
use crate::paths;
use crate::search::{self, Match};
use crate::tokens;

/// How often a message comes up before its places become a list.
const AGAIN: usize = 3;
/// Messages of one line each before they are gathered.
const LINES: usize = 5;
/// Second places, such as that of a definition, that are listed.
const NAMED: usize = 12;
/// Different messages that are still told one by one where there is little room.
const KINDS: usize = 60;

struct Message<'a> {
    title: &'a str,
    /// `src/a.rs:9:31`.
    place: &'a str,
    /// The line of code it is about.
    code: &'a str,
    /// What it says about just this place.
    hint: &'a str,
    /// Another place it names, such as where the function is defined.
    other: Option<&'a str>,
    lines: &'a [Line<'a>],
}

/// What rustc and clippy print: a title, a place and the code.
pub fn gather(page: &mut Page) {
    let (room, mut wrong) = (page.trouble, 0);
    page.each(|lines| {
        let (messages, count) = read(lines);
        if messages.is_empty() {
            return Step::Skip(1);
        }
        let kinds = kinds(&messages);
        if kinds.iter().all(|same| same.len() < AGAIN) {
            let whole = lines[..count].iter().map(Line::cost).sum();
            wrong += whole;
            let items = room.items(whole, |items| tokens::count(&spell(&kinds, items).text));
            return items.map_or(Step::Report(count), |items| Step::Spell(count, spell(&kinds, items)));
        }
        let whole = spell(&kinds, usize::MAX);
        wrong += tokens::count(&whole.text);
        Step::Spell(count, room.fit(whole, |items| spell(&kinds, items)))
    });
    page.wrong += wrong;
}

/// Messages that begin with their place, as `src/a.py:12: error: text`: each
/// text once with all its places, or each file once with all its messages.
pub fn gather_by_text(page: &mut Page) {
    let (room, mut wrong) = (page.trouble, 0);
    page.each(|lines| {
        let mut messages: Vec<Place> = Vec::new();
        let mut count = 0;
        for line in lines {
            if let Some(found) = search::parse(line.text).filter(is_message) {
                messages.push(Place { found, more: Vec::new(), number: line.number });
            } else if let Some(last) = messages.last_mut().filter(|_| line.text.starts_with("  ")) {
                // More about the message above.
                last.more.push(line.text);
            } else {
                break;
            }
            count += 1;
        }
        if messages.len() < LINES {
            return Step::Skip(count.max(1));
        }
        let texts = texts(&messages);
        let whole = {
            let by_text = name_places(&messages, &texts, usize::MAX);
            let by_file = search::whole(&search::read(&lines[..count], messages[0].found.file));
            if tokens::count(&by_text.text) < tokens::count(&by_file.text) { by_text } else { by_file }
        };
        wrong += tokens::count(&whole.text);
        Step::Arrange(count, room.fit(whole, |items| name_places(&messages, &texts, items)))
    });
    page.wrong += wrong;
}

/// A message in one line, and the lines below it that belong to it.
struct Place<'a> {
    found: Match<'a>,
    more: Vec<&'a str>,
    number: usize,
}

/// Whether what follows a place is a message and not a line of the file: a
/// single space, then how bad it is, a code such as `E501`, or any text where
/// the place has a column.
fn is_message(found: &Match) -> bool {
    let Some(text) = found.text.strip_prefix(' ').or(found.place.contains(',').then_some(found.text)).filter(|text| !text.starts_with(' ')) else {
        return false;
    };
    let word = text.trim_start_matches('[').split([':', ' ', ']', '[']).next().unwrap_or("");
    let level = matches!(word, "error" | "warning" | "note" | "info" | "hint" | "fatal" | "Error" | "Warning" | "style" | "convention" | "refactor");
    let letters = word.bytes().take_while(u8::is_ascii_uppercase).count();
    let code = (1..=6).contains(&letters) && word.len() > letters + 1 && word.bytes().skip(letters).all(|byte| byte.is_ascii_digit());
    level || code || found.place.contains(':')
}

/// The messages that say the same, in the order in which they first come up.
fn texts(messages: &[Place]) -> Vec<Vec<usize>> {
    let mut known: HashMap<(&str, &[&str]), usize> = HashMap::new();
    let mut texts: Vec<Vec<usize>> = Vec::new();
    for (index, message) in messages.iter().enumerate() {
        let place = *known.entry((message.found.text.trim(), &message.more)).or_insert(texts.len());
        if place == texts.len() {
            texts.push(Vec::new());
        }
        texts[place].push(index);
    }
    texts
}

/// Up to so many texts, and so many places in all.
fn name_places(messages: &[Place], texts: &[Vec<usize>], items: usize) -> Spelling {
    let mut out =
        vec![format!("[{} with {}; each text stands once, above its places]", counted(messages.len(), "message"), counted(texts.len(), "different text"))];
    let each = (items / texts.len()).max(4);
    let mut unnamed = 0;
    for same in texts.iter().take(items) {
        let first = &messages[same[0]];
        let text = first.found.text.trim();
        if let [_] = same[..] {
            out.push(format!("{}:{}: {text}", first.found.file, first.found.place));
            out.extend(first.more.iter().map(|line| (*line).to_owned()));
            continue;
        }
        out.push(format!("{text} ({} times)", same.len()));
        out.extend(first.more.iter().map(|line| (*line).to_owned()));
        // A place left out would cost as much as it spares.
        let shown = if same.len() <= each.saturating_add(2) { same.len() } else { each };
        for own in same[..shown].chunk_by(|one, other| messages[*one].found.file == messages[*other].found.file) {
            let places: Vec<&str> = own.iter().map(|index| messages[*index].found.place).collect();
            out.push(format!("  {}:{}", messages[own[0]].found.file, places.join(" ")));
        }
        if shown < same.len() {
            unnamed += same.len() - shown;
            let mut files: Vec<&str> = same[shown..].iter().map(|index| messages[*index].found.file).collect();
            files.dedup();
            out.push(format!("  … and {} in {}", counted(same.len() - shown, "more place"), counted(files.len(), "file")));
        }
    }
    let mut spelling = Spelling::default();
    if unnamed > 0 {
        spelling.leave_out(format!("{unnamed} of {} places of messages", messages.len()));
    }
    let hidden: Vec<usize> = texts.iter().skip(items).flatten().map(|index| messages[*index].number).collect();
    if let Some((first, last)) = hidden.iter().min().zip(hidden.iter().max()) {
        out.push(format!("[{}: in {}]", counted(hidden.len(), "more message"), page::lines(*first, *last)));
        spelling.leave_out(format!("{} of {} messages", hidden.len(), messages.len()));
    }
    spelling.text = out.join("\n");
    spelling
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
    let mut code = lines.iter().find_map(|line| source(line.text)).unwrap_or("").trim();
    // Code of more than one line has a frame at its left.
    if marks(lines).any(|row| row.trim_start_matches([' ', '|']).starts_with('_')) {
        code = code.trim_start_matches(['/', '|']).trim_start();
    }
    let hint = hint(lines);
    let other = lines[2..].iter().find_map(|line| line.text.trim_start().strip_prefix("--> "));
    Some(Message { title, place, code, hint, other, lines })
}

/// What stands behind the `|` in lines without a line of code.
fn marks<'a>(lines: &[Line<'a>]) -> impl Iterator<Item = &'a str> {
    lines.iter().filter_map(|line| line.text.trim_start().strip_prefix('|'))
}

/// What the message says at its own place, which has the marks `^`. If there are other marks to the right of them, it
/// hangs below.
fn hint<'a>(lines: &[Line<'a>]) -> &'a str {
    let mut rows = marks(lines);
    let Some((row, column)) = rows.find_map(|row| Some((row, row.find('^')?))) else {
        return "";
    };
    let after = row[column..].trim_start_matches(['^', ' ']);
    if !after.starts_with('-') {
        return after.trim_end();
    }
    let mut below = rows.map_while(|row| row.get(column..)).skip_while(|text| text.starts_with('|'));
    below.next().filter(|text| !text.starts_with(' ')).unwrap_or("").trim_end()
}

/// With at most so many places that show their line of code.
fn spell(kinds: &[Vec<&Message>], items: usize) -> Spelling {
    let all = items == usize::MAX;
    let each = (items / kinds.len()).max(1);
    // Errors come before warnings, both for those in full and for those that are told at all.
    let mut order: Vec<usize> = (0..kinds.len()).collect();
    order.sort_by_key(|index| kinds[*index][0].title.starts_with("warning"));
    let mut ranks = vec![0; kinds.len()];
    order.iter().enumerate().for_each(|(rank, index)| ranks[*index] = rank);
    let mut blocks: Vec<String> = Vec::new();
    let (mut hidden, mut briefly) = (0, 0);
    let mut others: Vec<(&str, usize)> = Vec::new();
    for (index, same) in kinds.iter().enumerate() {
        let in_full = ranks[index] < items / 4 + 1;
        if ranks[index] >= KINDS.max(items) {
            for message in same {
                let (folder, _) = paths::split(message.place);
                match others.iter_mut().find(|(known, _)| *known == folder) {
                    Some((_, times)) => *times += 1,
                    None => others.push((folder, 1)),
                }
            }
            continue;
        }
        let known = |text: &str| all || !(text.contains("for further information visit") || text.contains("implied by `"));
        let full = |message: &Message| message.lines.iter().map(|line| line.text).filter(|text| known(text)).collect::<Vec<_>>().join("\n");
        let first = same[0];
        let brief = |message: &Message| {
            let hint = match message.hint {
                hint if hint == first.hint => String::new(),
                "" => " (no note)".to_owned(),
                hint => format!(" ({hint})"),
            };
            let other = message.other.filter(|_| message.other != first.other).map_or(String::new(), |other| format!(" [see {other}]"));
            format!("  {} {}{hint}{other}", message.place, message.code)
        };
        let brief_first = || vec![first.title.to_owned(), format!("  {} {} ({})", first.place, first.code, first.hint).replace(" ()", "")];
        if same.len() < AGAIN {
            if in_full {
                blocks.extend(same.iter().map(|message| full(message)));
            } else {
                briefly += same.len();
                blocks.push(brief_first().into_iter().chain(same[1..].iter().map(|other| brief(other))).collect::<Vec<_>>().join("\n"));
            }
            continue;
        }
        let others = &same[1..];
        hidden += others.len();
        // With many kinds of messages, the later ones only by their title.
        let mut block = if in_full { vec![full(first)] } else { brief_first() };
        let own = others.iter().take(each).filter(|other| other.hint != first.hint).count();
        let note = match (own, first.hint) {
            (0, _) => String::new(),
            (own, _) if own == others.len().min(each) => ", each with its own note in brackets".to_owned(),
            (_, "") => ", with a note in brackets where there is one".to_owned(),
            (_, hint) => format!(", also with \"{hint}\" unless another note stands in brackets"),
        };
        block.push(format!("the same {}{note}:", counted(others.len(), "more time")));
        block.extend(others.iter().take(each).map(|other| brief(other)));
        if others.iter().skip(each).any(|other| other.hint != first.hint) {
            block.push("and here, some with another note:".to_owned());
        }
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
        let mut named: Vec<&str> = others.iter().skip(each).filter(|other| other.other != first.other).filter_map(|message| message.other).collect();
        named.sort_unstable();
        named.dedup();
        if !named.is_empty() {
            block.push(format!("  [these also name {}{}]", named[..named.len().min(NAMED)].join(", "), if named.len() > NAMED { " and others" } else { "" }));
        }
        blocks.push(block.join("\n"));
    }
    let mut spelling = Spelling { text: blocks.join("\n\n"), ..Spelling::default() };
    if hidden > 0 {
        spelling.leave_out(format!("the full text of {hidden} repeated compiler messages"));
    }
    if briefly > 0 {
        spelling.leave_out(format!("the full text of {briefly} compiler messages"));
    }
    if !others.is_empty() {
        let more: usize = others.iter().map(|(_, times)| times).sum();
        spelling.text += &format!("\n\n[{} by folder:]\n{}", counted(more, "more message"), paths::count_others(&others, KINDS / 2, "message").join("\n"));
        spelling.leave_out(format!("{more} of {} compiler messages", kinds.iter().map(Vec::len).sum::<usize>()));
    }
    spelling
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
                "{}the same 2 more times, each with its own note in brackets:\n  src/fnv.rs:10:31 const A: u64 = 22; (help: consider: `0x_22`)\n  src/fnv.rs:12:31 const A: u64 = 33; (help: consider: `0x_33`)\n\n{other}\ndone",
                one(9, "11")
            )
        );
    }

    #[test]
    fn a_repeated_message_keeps_what_it_says_at_its_place() {
        let one = |line: usize, marked: &str| format!("error[E0308]: mismatched types\n --> src/a.rs:{line}:9\n  |\n{marked}\n");
        let text = [
            one(3, "3 |         a == b\n  |         ^^^^^^ expected `usize`, found `bool`"),
            one(4, "4 |         c == d\n  |         ^^^^^^ expected `usize`, found `bool`"),
            // Another mark at the left, whose text hangs below.
            one(5, "5 |         x && is(y)\n  |         -    ^^^^^ expected `bool`, found `usize`\n  |         |\n  |         expected because this is `bool`"),
            // Another mark at the right.
            one(6, "6 |         f(1, z)\n  |         ^    - unexpected argument\n  |         |\n  |         expected `u8`"),
            // Code of two lines.
            one(7, "7 | /         p\n8 | |             && q\n  | |________________^ expected `usize`, found `bool`"),
            one(9, "9 |         r\n  |         ^"),
        ];
        let short = try_pass(&text.join("\n"), Room::ALL, gather).0;
        let expected = "the same 5 more times, also with \"expected `usize`, found `bool`\" unless another note stands in brackets:\n  \
                        src/a.rs:4:9 c == d\n  src/a.rs:5:9 x && is(y) (expected `bool`, found `usize`)\n  src/a.rs:6:9 f(1, z) (expected `u8`)\n  \
                        src/a.rs:7:9 p\n  src/a.rs:9:9 r (no note)\n";
        assert_eq!(short, format!("{}{expected}", text[0]));
        // Where only places are listed, nobody may take them for the same.
        let many: Vec<String> =
            (10..99).map(|line| one(line, &format!("{line} |         a{line}\n   |         ^^^ expected `u{}`", line / 50 * 8 + 8))).collect();
        let short = try_pass(&many.join("\n"), Room::new(300, 4000), gather).0;
        assert!(short.contains("\nthe same 88 more times:\n") && short.contains("\nand here, some with another note:\n  src/a.rs:"), "{short}");
    }

    #[test]
    fn of_many_different_messages_the_errors_are_told_first() {
        let one = |n: usize| {
            let kind = if n > 390 { "error[E0425]: cannot find value" } else { "warning: unused variable:" };
            format!(
                "{kind} `value{n}`\n --> src/part{}/a{n}.rs:{n}:9\n  |\n{n} |     let value{n} = {n};\n  |         ^^^^^^^ help: prefix it: `_value{n}`\n",
                n % 9
            )
        };
        let text = (1..=400).map(one).collect::<Vec<_>>().join("\n");
        assert_eq!(try_pass(&text, Room::ALL, gather).0, text);
        let (short, left_out) = try_pass(&text, Room::new(8000, 40_000), gather);
        // Errors stand complete, some warnings do, others say what, where and why in two lines.
        assert!((391..=400).all(|n| short.contains(one(n).trim_end())), "{short}");
        assert!(short.contains("\nwarning: unused variable: `value40`\n  src/part4/a40.rs:40:9 let value40 = 40; (help: prefix it: `_value40`)\n"), "{short}");
        let told = short.lines().filter(|line| line.starts_with("warning: ") || line.starts_with("error[")).count();
        assert!((60..=100).contains(&told) && short.contains(&format!("\n[{} more messages by folder:]\nsrc/part", 400 - told)), "{told} {short}");
        let sums =
            short.split("by folder:]").nth(1).expect("a list").lines().filter_map(|line| line.split(": ").nth(1)?.split(' ').next()?.parse::<usize>().ok());
        assert_eq!(sums.sum::<usize>(), 400 - told);
        assert_eq!(left_out[1], format!("{} of 400 compiler messages", 400 - told));
    }

    #[test]
    fn a_repeated_message_keeps_the_place_of_the_definition() {
        let one = |line: usize, defined: usize| {
            format!(
                "error[E0061]: this function takes 2 arguments but 1 argument was supplied\n --> src/cart.rs:{line}:5\n  |\n{line} |     total(items{line});\n  |     ^^^^^ argument #2 is missing\n  |\nnote: function defined here\n --> src/price.rs:{defined}:8\n"
            )
        };
        let text: Vec<String> = [(4, 90), (5, 90), (6, 120), (7, 90), (8, 130)].map(|(line, defined)| one(line, defined)).to_vec();
        let short = try_pass(&text.join("\n"), Room::ALL, gather).0;
        assert!(short.starts_with(&one(4, 90)), "{short}");
        assert!(short.contains("\n  src/cart.rs:5:5 total(items5);\n  src/cart.rs:6:5 total(items6); [see src/price.rs:120:8]\n  src/cart.rs:7:5"), "{short}");
        let text: Vec<String> = (1..100).map(|line| one(line, if line < 80 { 90 } else { 120 })).collect();
        let short = try_pass(&text.join("\n"), Room::new(300, 4000), gather).0;
        assert!(short.contains("\n  [these also name src/price.rs:120:8]"), "{short}");
    }

    #[test]
    fn a_text_that_comes_up_often_is_said_once() {
        let one = |n: usize| {
            let text = ["error: Missing return statement  [return]", "error: Item \"None\" has no attribute \"email\"  [union-attr]"][n % 2];
            format!("shop/part{}.py:{}: {text}", n / 4, n * 7)
        };
        let text = format!("{}\nshop/last.py:3: note: See the manual\nFound 13 errors", (0..12).map(one).collect::<Vec<_>>().join("\n"));
        let (short, left_out) = try_pass(&text, Room::ALL, gather_by_text);
        assert_eq!(
            short,
            "[13 messages with 3 different texts; each text stands once, above its places]\n\
             error: Missing return statement  [return] (6 times)\n  shop/part0.py:0 14\n  shop/part1.py:28 42\n  shop/part2.py:56 70\n\
             error: Item \"None\" has no attribute \"email\"  [union-attr] (6 times)\n  shop/part0.py:7 21\n  shop/part1.py:35 49\n  shop/part2.py:63 77\n\
             shop/last.py:3: note: See the manual\nFound 13 errors"
        );
        assert!(left_out.is_empty());
        // Every text stays, the places are counted.
        let text: Vec<String> = (0..200).map(one).collect();
        let (short, left_out) = try_pass(&text.join("\n"), Room::new(100, 1000), gather_by_text);
        assert!(short.contains("[return] (100 times)\n") && short.contains("[union-attr] (100 times)\n") && short.contains(" more places in "), "{short}");
        assert!(left_out[0].ends_with(" of 200 places of messages"), "{left_out:?}");
        // Different texts go by file, and matches of a search are none.
        let text: Vec<String> = (0..9).map(|n| format!("packages/client/src/a.ts({n},5): error TS2322: Type 'a{n}' is not known here.")).collect();
        let short = try_pass(&text.join("\n"), Room::ALL, gather_by_text).0;
        assert!(short.starts_with("packages/client/src/a.ts\n0,5:error TS2322: Type 'a0'"), "{short}");
        let text: Vec<String> = (0..9).map(|n| format!("src/a.ts:{n}:error: string = 'x'")).collect();
        assert_eq!(try_pass(&text.join("\n"), Room::ALL, gather_by_text).0, text.join("\n"));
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
