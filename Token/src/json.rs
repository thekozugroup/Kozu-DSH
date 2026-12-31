//! JSON: the same values in fewer tokens. Spaces go, and a list of records
//! becomes a table. A document that is too long for the room there is shows
//! some of every part.

use std::collections::HashMap;

use crate::page::{Line, Page, Spelling, Step, add_missing, clip, counted, share};
use crate::table::{Place, Table};
use crate::tokens;

/// Deeper documents are left as they are.
const DEPTH: usize = 100;
/// A value longer than this gets a line for each part.
const WIDTH: usize = 160;
/// Fewer records than this stay as they are.
const RECORDS: usize = 4;
/// Documents with a line each. Fewer are a look at how the lines of a file are written.
const LINES: usize = 8;
/// The least room an entry gets before others are left out for it.
const LEAST: usize = 12;
/// Keys of an object that every record has, such as its author.
const KEYS: usize = 40;
/// Columns of a table before it holds different things.
const COLUMNS: usize = 150;
/// Records under one key before they get a table of their own.
const LIST: usize = 12;
static EMPTY: Value = Value::Map(Vec::new());

/// Every document in the output, whatever stands before and after it. JSON in
/// a block of code of a text is an example to copy, and stays.
pub fn shorten(page: &mut Page) {
    spell_all(page, false);
}

/// Documents with a line each. As one table they cost the least, but nobody
/// sees how the lines look any more.
pub fn shorten_lines(page: &mut Page) {
    spell_all(page, true);
}

fn spell_all(page: &mut Page, wants_lines: bool) {
    let (source, room) = (page.source, page.room);
    let mut is_code = false;
    page.each(|lines| {
        is_code ^= lines[0].text.trim_start().starts_with("```");
        if is_code || !lines[0].text.starts_with(['{', '[']) {
            return Step::Skip(1);
        }
        let Some((value, count)) = document(source, lines) else { return Step::Skip(1) };
        let has_lines = matches!(value, Value::List(_)) && read(lines[0].text).is_some_and(|(first, _)| first != value);
        if has_lines != wants_lines || has_lines && count < LINES {
            return Step::Skip(count);
        }
        let kind = match value {
            Value::List(_) if has_lines => Kind { name: "JSON lines", start: Some(lines[0].number) },
            Value::List(_) => Kind { name: "JSON array", start: None },
            _ => Kind { name: "JSON object", start: None },
        };
        let whole = spell(&value, usize::MAX, kind);
        let limit = room.of(tokens::count(&whole.text));
        let short = if limit == usize::MAX { whole } else { spell(&value, limit, kind) };
        // A document has one line, or one for each value.
        let own = &lines[..count];
        Step::Spell(
            count,
            if count == 1 {
                in_one_line(short, own[0].text)
            } else {
                // The first line often is only a bracket.
                short.printed_as(own.iter().find(|line| line.text.contains("\":")).unwrap_or(&own[1]).text)
            },
        )
    });
}

fn in_one_line(mut spelling: Spelling, line: &str) -> Spelling {
    if !spelling.left_out.is_empty() {
        spelling.printed = format!("with the JSON in one line of {} characters", line.chars().count());
    }
    spelling
}

/// The document the lines start with, and how many lines it takes. Lines that
/// are a document each make one list.
fn document<'a>(source: &'a str, lines: &[Line<'a>]) -> Option<(Value<'a>, usize)> {
    let whole = |line: &Line<'a>| {
        let (value, length) = read(line.text)?;
        line.text[length..].trim().is_empty().then_some(value)
    };
    if let Some(first) = whole(&lines[0]) {
        let mut values = vec![first];
        values.extend(lines[1..].iter().map_while(whole));
        let count = values.len();
        return Some((if count == 1 { values.remove(0) } else { Value::List(values) }, count));
    }
    let start = lines[0].start;
    let (value, length) = read(&source[start..])?;
    let count = lines.partition_point(|line| line.start < start + length);
    let last = &lines[count - 1];
    let end = start + length - last.start;
    (last.text.get(end..)?.trim().is_empty()).then_some((value, count))
}

#[derive(Clone, Debug, PartialEq)]
pub enum Value<'a> {
    /// A number, `true`, `false` or `null`, as written.
    Atom(&'a str),
    /// A string as written, between its quotes.
    Text(&'a str),
    List(Vec<Value<'a>>),
    Map(Vec<(&'a str, Value<'a>)>),
}

/// The value `text` starts with, and the length of its spelling.
pub fn read(text: &str) -> Option<(Value<'_>, usize)> {
    let mut reader = Reader { text, at: 0 };
    let value = reader.value(DEPTH)?;
    Some((value, reader.at))
}

struct Reader<'a> {
    text: &'a str,
    at: usize,
}

impl<'a> Reader<'a> {
    fn peek(&mut self) -> Option<u8> {
        let rest = &self.text.as_bytes()[self.at..];
        self.at += rest.iter().take_while(|byte| matches!(byte, b' ' | b'\n' | b'\t' | b'\r')).count();
        self.text.as_bytes().get(self.at).copied()
    }

    fn eat(&mut self, byte: u8) -> bool {
        let found = self.peek() == Some(byte);
        self.at += usize::from(found);
        found
    }

    fn value(&mut self, depth: usize) -> Option<Value<'a>> {
        let depth = depth.checked_sub(1)?;
        match self.peek()? {
            b'{' => {
                self.at += 1;
                let mut entries = Vec::new();
                if self.eat(b'}') {
                    return Some(Value::Map(entries));
                }
                loop {
                    self.peek()?;
                    let key = self.string()?;
                    if !self.eat(b':') {
                        return None;
                    }
                    entries.push((key, self.value(depth)?));
                    if self.eat(b'}') {
                        return Some(Value::Map(entries));
                    }
                    if !self.eat(b',') {
                        return None;
                    }
                }
            }
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                if self.eat(b']') {
                    return Some(Value::List(items));
                }
                loop {
                    items.push(self.value(depth)?);
                    if self.eat(b']') {
                        return Some(Value::List(items));
                    }
                    if !self.eat(b',') {
                        return None;
                    }
                }
            }
            b'"' => self.string().map(Value::Text),
            _ => self.atom(),
        }
    }

    /// A string without its quotes. Escapes stay as they are.
    fn string(&mut self) -> Option<&'a str> {
        let bytes = self.text.as_bytes();
        if bytes.get(self.at) != Some(&b'"') {
            return None;
        }
        let start = self.at + 1;
        let mut at = start;
        loop {
            match bytes.get(at)? {
                b'"' => break,
                b'\\' => at += 2,
                0..0x20 => return None,
                _ => at += 1,
            }
        }
        self.at = at + 1;
        self.text.get(start..at)
    }

    fn atom(&mut self) -> Option<Value<'a>> {
        let rest = &self.text[self.at..];
        let length = rest.bytes().take_while(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'+' | b'.')).count();
        let word = &rest[..length];
        self.at += length;
        is_atom(word).then_some(Value::Atom(word))
    }
}

/// Whether JSON reads `word` as something other than a string.
fn is_atom(word: &str) -> bool {
    matches!(word, "true" | "false" | "null") || {
        let digits = word.strip_prefix('-').unwrap_or(word);
        digits.starts_with(|first: char| first.is_ascii_digit()) && word.parse::<f64>().is_ok()
    }
}

/// What a whole document is.
#[derive(Clone, Copy, Default)]
struct Kind {
    name: &'static str,
    /// The first line, where every record has one of its own.
    start: Option<usize>,
}

/// A value within so many tokens, as far as that is possible.
fn spell(value: &Value, room: usize, kind: Kind) -> Spelling {
    let mut aim = room;
    loop {
        let mut writer = Writer { kind, ..Writer::default() };
        writer.write(value, aim);
        // Names, signs and notes take room as well. Then aim lower.
        let cost = tokens::count(&writer.out);
        if cost <= room || aim < room / 16 || aim < 32 {
            return Spelling { text: writer.out, left_out: writer.left_out, ..Spelling::default() };
        }
        aim = (aim * room / cost).min(aim * 9 / 10);
    }
}

#[derive(Default)]
struct Writer {
    /// Until something of the document is written.
    kind: Kind,
    out: String,
    left_out: Vec<String>,
}

impl Writer {
    fn write(&mut self, value: &Value, room: usize) {
        let short = compact(value);
        let cost = tokens::count(&short);
        let kind = std::mem::take(&mut self.kind);
        if let Some(table) = table(value, cost > room).filter(|table| cost <= room || !table.is_deep(room)) {
            let table = Table { kind: kind.name, place: kind.start.map_or(table.place, Place::Lines), ..table };
            let spelling = table.spell(room);
            if tokens::count(&spelling.text) < cost {
                self.out += &spelling.text;
                spelling.left_out.iter().for_each(|what| self.leave_out(what));
                return;
            }
        }
        match value {
            Value::Text(text) if cost > room => {
                // A token of text has a little more than three letters. The
                // first letters of a checksum say nothing.
                let shown = clip(text, if is_code(text) { 0 } else { (room * 3).max(24) });
                self.out += &format!("\"{shown}\"");
                self.leave_out("the rest of long texts");
            }
            Value::List(items) if short.len() > WIDTH || cost > room => {
                self.entries(['[', ']'], &items.iter().map(|item| (None, item)).collect::<Vec<_>>(), room);
            }
            Value::Map(entries) if short.len() > WIDTH || cost > room => {
                self.entries(['{', '}'], &entries.iter().map(|(key, item)| (Some(*key), item)).collect::<Vec<_>>(), room);
            }
            _ => self.out += &short,
        }
    }

    /// Entries one after the other, with a new line wherever one gets long.
    /// Where there is no room for all, short ones stay whole and the others
    /// get the same share each. Where that would be too little, some are only
    /// named: the longest values of a record, or the middle of a long list.
    fn entries(&mut self, ends: [char; 2], entries: &[(Option<&str>, &Value)], room: usize) {
        let name = |key: Option<&str>| key.map_or(0, |key| tokens::count(key) + 2);
        let costs: Vec<usize> = entries.iter().map(|(key, value)| name(*key) + tokens::count(&compact(value)) + 1).collect();
        let shown = (room / LEAST).max(4);
        let mut hidden = vec![false; entries.len()];
        if costs.iter().sum::<usize>() > room && entries.len() > shown {
            if is_record(entries) {
                let mut order: Vec<usize> = (0..entries.len()).collect();
                order.sort_by_key(|index| costs[*index]);
                let mut left = room * 3 / 4;
                let fits = |index: &&usize| left.checked_sub(costs[**index].min(LEAST)).inspect(|rest| left = *rest).is_some();
                let kept = order.iter().take_while(fits).count().max(1);
                order[kept..].iter().for_each(|index| hidden[*index] = true);
            } else {
                hidden[shown - shown / 4..entries.len() - shown / 4].fill(true);
            }
        }
        let missing: Vec<usize> = (0..entries.len()).filter(|index| hidden[*index]).collect();
        let most = share(costs.iter().zip(&hidden).filter(|(_, hidden)| !**hidden).map(|(cost, _)| *cost).collect(), room);
        self.out.push(ends[0]);
        let mut line = self.out.len();
        for (index, (key, value)) in entries.iter().enumerate() {
            if hidden[index] {
                if index == missing[0] {
                    // A list is counted from 0, as jq does.
                    let what = if key.is_some() {
                        let names: Vec<&str> = missing.iter().filter_map(|index| entries[*index].0).collect();
                        format!("{}: {}", counted(missing.len(), "more key"), clip(&names.join(", "), (room * 2).max(WIDTH)))
                    } else {
                        format!("{}: .[{}:{}]", counted(missing.len(), "more item"), index, index + missing.len())
                    };
                    self.out += &format!(" … {what} … ,");
                    self.leave_out(if key.is_some() { "keys of long objects" } else { "items of long lists" });
                }
                continue;
            }
            let before = self.out.len();
            if let Some(key) = key {
                self.out += &format!("\"{key}\":");
            }
            self.write(value, most.saturating_sub(name(*key)));
            let grown = self.out.len() - line > WIDTH || self.out[before..].contains('\n');
            if grown && before > line {
                self.out.insert(before, '\n');
                line = before + 1;
            }
            if index + 1 < entries.len() {
                self.out.push(',');
            }
        }
        self.out.push(ends[1]);
    }

    fn leave_out(&mut self, what: &str) {
        add_missing(&mut self.left_out, what.to_owned());
    }
}

/// Whether each key stands for something else, as in a record. In a long
/// object with one kind of value, such as the date of each version, the first
/// and the last keys say the most.
fn is_record(entries: &[(Option<&str>, &Value)]) -> bool {
    let same = |pair: (&Value, &Value)| {
        matches!(pair, (Value::Atom(_), Value::Atom(_)) | (Value::Text(_), Value::Text(_)) | (Value::List(_), Value::List(_)) | (Value::Map(_), Value::Map(_)))
    };
    entries[0].0.is_some() && (entries.len() <= KEYS || !entries.iter().all(|entry| same((entry.1, entries[0].1))))
}

/// Whether a text is a checksum or a key, as no word is so long.
pub fn is_code(text: &str) -> bool {
    let text = text.rsplit(['-', ':']).next().unwrap_or(text);
    text.len() >= 32 && !text.contains([' ', '.']) && !text.starts_with('{') && text.bytes().any(|byte| byte.is_ascii_digit())
}

/// A value without any spaces between its parts.
fn compact(value: &Value) -> String {
    fn add(value: &Value, out: &mut String) {
        match value {
            Value::Atom(word) => out.push_str(word),
            Value::Text(text) => {
                out.push('"');
                out.push_str(text);
                out.push('"');
            }
            Value::List(items) => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    add(item, out);
                }
                out.push(']');
            }
            Value::Map(entries) => {
                out.push('{');
                for (index, (key, item)) in entries.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    out.push('"');
                    out.push_str(key);
                    out.push_str("\":");
                    add(item, out);
                }
                out.push('}');
            }
        }
    }
    let mut out = String::new();
    add(value, &mut out);
    out
}

/// Records with much the same keys, as a table.
fn table(value: &Value, limited: bool) -> Option<Table> {
    let mut place = Place::Keys;
    let entries: Vec<(Option<&str>, &Value)> = match value {
        Value::List(items) => {
            place = Place::Items;
            items.iter().map(|item| (None, item)).collect()
        }
        // An object of short lists of records, such as the messages for each
        // file. An empty list gets a row with nothing but its key.
        Value::Map(entries) if entries.iter().all(|(_, item)| matches!(item, Value::List(items) if items.len() < LIST)) => {
            place = Place::Lists;
            let mut rows = Vec::new();
            for (key, list) in entries {
                match list {
                    Value::List(items) if !items.is_empty() => rows.extend(items.iter().map(|item| (Some(*key), item))),
                    _ => rows.push((Some(*key), &EMPTY)),
                }
            }
            rows
        }
        // An object of objects, such as the packages of a lock file.
        Value::Map(entries) => entries.iter().map(|(key, item)| (Some(*key), item)).collect(),
        _ => return None,
    };
    if entries.len() < RECORDS || !entries.iter().all(|(_, item)| matches!(item, Value::Map(_))) {
        return None;
    }
    let same = same_keys(entries.iter().map(|(_, item)| *item));
    let mut records = Vec::with_capacity(entries.len());
    for (key, item) in entries {
        let mut cells: Vec<(String, String)> = key.map(|key| ("(key)".to_owned(), cell_text(key))).into_iter().collect();
        flatten("", item, &same, &mut cells)?;
        records.push(cells);
    }
    let mut columns: Vec<String> = Vec::new();
    let mut order: HashMap<String, usize> = HashMap::new();
    for (name, _) in records.iter().flatten() {
        if !order.contains_key(name) {
            order.insert(name.clone(), columns.len());
            columns.push(name.clone());
        }
    }
    let filled: usize = records.iter().map(Vec::len).sum();
    // Different things in one list make a table with more holes than cells.
    let mut gone = Vec::new();
    if columns.len() > COLUMNS || filled * 2 < columns.len() * records.len() {
        if !limited || matches!(place, Place::Lists) {
            return None;
        }
        // Then only what most of them have.
        let common = |name: &String| records.iter().filter(|record| record.iter().any(|(own, _)| own == name)).count() * 2 >= records.len();
        (columns, gone) = columns.into_iter().partition(common);
        order = columns.iter().enumerate().map(|(index, name)| (name.clone(), index)).collect();
    }
    if columns.len() < 2 {
        return None;
    }
    let rows = records.into_iter().map(|record| {
        let mut row = vec![String::new(); columns.len()];
        for (name, cell) in record {
            if let Some(&column) = order.get(&name) {
                row[column] = cell;
            }
        }
        row
    });
    let rows = rows.collect();
    Some(Table { kind: "", columns, rows, gone, place })
}

/// The names of keys that hold an object with much the same keys in every
/// record. They get a column for each of those.
fn same_keys<'a>(records: impl Iterator<Item = &'a Value<'a>>) -> Vec<&'a str> {
    let mut objects: Vec<(&str, usize, HashMap<&str, usize>)> = Vec::new();
    for record in records {
        let Value::Map(entries) = record else { continue };
        for (key, item) in entries {
            let Value::Map(inner) = item else { continue };
            let index = objects.iter().position(|(known, _, _)| known == key).unwrap_or_else(|| {
                objects.push((key, 0, HashMap::new()));
                objects.len() - 1
            });
            let (_, count, keys) = &mut objects[index];
            *count += 1;
            for (key, _) in inner {
                *keys.entry(key).or_default() += 1;
            }
        }
    }
    let alike = objects.into_iter().filter(|(_, count, keys)| keys.len() <= KEYS && keys.values().all(|times| times * 2 >= *count));
    alike.map(|(key, _, _)| key).collect()
}

/// The cells of one record.
fn flatten(prefix: &str, value: &Value, same: &[&str], cells: &mut Vec<(String, String)>) -> Option<()> {
    let Value::Map(entries) = value else { return None };
    for (key, item) in entries {
        // These would make the head of the table ambiguous.
        if key.is_empty() || key.contains([',', ';', '=', ']', '\\']) {
            return None;
        }
        let name = format!("{prefix}{key}");
        if cells.iter().any(|(known, _)| *known == name) {
            return None;
        }
        match item {
            Value::Map(inner) if !inner.is_empty() && prefix.is_empty() && same.contains(key) => flatten(&format!("{name}."), item, same, cells)?,
            Value::Text(text) => cells.push((name, cell_text(text))),
            _ => cells.push((name, compact(item))),
        }
    }
    Some(())
}

/// A string as a cell. It keeps its quotes where it could be mistaken.
fn cell_text(text: &str) -> String {
    let plain = !text.is_empty() && !text.contains([',', '\\', '\n']) && !text.starts_with([' ', '[', '{', '…']) && !text.ends_with(' ') && !is_atom(text);
    if plain { text.to_owned() } else { format!("\"{text}\"") }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    fn spelled(text: &str, room: usize) -> Spelling {
        let (value, length) = read(text).expect("JSON");
        assert_eq!(length, text.trim_end().len());
        spell(&value, room, Kind::default())
    }

    #[test]
    fn keeps_every_value_as_written() {
        let text = r#"{ "a": 1.0, "b": [ 1e10, -0, 12345678901234567890 ], "c": "x\"y\u00e9", "d": {}, "e": [], "f": null }"#;
        assert_eq!(spelled(text, usize::MAX).text, r#"{"a":1.0,"b":[1e10,-0,12345678901234567890],"c":"x\"y\u00e9","d":{},"e":[],"f":null}"#);
    }

    #[test]
    fn refuses_what_is_not_json() {
        for text in ["{a: 1}", "[1, 2", "{\"a\" 1}", "[01x]", "[1,]", "nul", "", "{\"a\":\"\n\"}", "[+1]"] {
            assert!(read(text).is_none(), "{text}");
        }
        assert!(read(&"[".repeat(5000)).is_none());
    }

    #[test]
    fn records_become_a_table() {
        let rows: Vec<String> = (0..5)
            .map(|n| format!(r#"{{"id": {n}, "name": "item {n}", "kind": "tool", "by": {{"who": "ann"}}, "uses": {{"part{n}": 1, "other{n}": 2}}}}"#))
            .collect();
        assert_eq!(
            spelled(&format!("[{}]", rows.join(", ")), usize::MAX).text,
            "[5 rows; columns id,name,uses; further columns, the same in every row: kind=tool, by.who=ann]\n0,item 0,{\"part0\":1,\"other0\":2}\n1,item 1,{\"part1\":1,\"other1\":2}\n2,item 2,{\"part2\":1,\"other2\":2}\n3,item 3,{\"part3\":1,\"other3\":2}\n4,item 4,{\"part4\":1,\"other4\":2}"
        );
    }

    #[test]
    fn a_few_lines_of_a_file_show_how_it_is_written() {
        let line = |n: usize| format!(r#"{{"id": {n}, "name": "item {n}", "kind": "tool", "state": "ready", "note": "nothing"}}"#);
        let lines = |count: usize| (0..count).map(line).collect::<Vec<_>>().join("\n");
        assert_eq!(try_pass(&lines(7), Room::ALL, shorten_lines).0, lines(7));
        assert_eq!(try_pass(&lines(8), Room::ALL, shorten).0, lines(8));
        assert!(try_pass(&lines(8), Room::ALL, shorten_lines).0.starts_with("[JSON lines, 8 rows; columns id,name; "));
    }

    #[test]
    fn lists_of_records_under_keys_share_a_table() {
        // As a package index lists the files of every version.
        let file = |name: &str, size: usize| format!(r#"{{"filename": "{name}", "size": {size}, "uploaded": "day {}"}}"#, size % 9);
        let version = |n: usize| match n {
            4 => r#""1.4": []"#.to_owned(),
            n => format!(r#""1.{n}": [{}, {}]"#, file(&format!("a-1.{n}.whl"), 100 + n), file(&format!("a-1.{n}.tar"), 200 + n)),
        };
        let text = format!("{{{}}}", (0..9).map(version).collect::<Vec<_>>().join(", "));
        let short = spelled(&text, usize::MAX).text;
        let head = "[17 rows; columns (key),filename,size,uploaded; each row is an item of the list of its key, a key alone has an empty list; an empty cell means no value]";
        assert_eq!(short.lines().next(), Some(head));
        assert!(short.contains("\n\"1.3\",a-1.3.whl,103,day 4\n\"1.3\",a-1.3.tar,203,day 5\n\"1.4\",,,\n\"1.5\",a-1.5.whl,105,day 6\n"), "{short}");
        assert_eq!(short.lines().count(), 18);
        // Different things are not mixed, and a long list gets a table of its own.
        let other = text.replace("[]", r#"[{"a": 1, "b": 2, "c": 3, "d": 4, "e": 5, "f": 6, "g": 7, "h": 8, "i": 9, "j": 10}]"#);
        assert!(!spelled(&other, usize::MAX).text.contains("(key)"), "{other}");
        let long = |start: usize| (start..start + LIST).map(|n| file(&format!("a-1.{n}.whl"), n)).collect::<Vec<_>>().join(",");
        let short = spelled(&format!(r#"{{"open": [{}], "done": [{}]}}"#, long(10), long(50)), usize::MAX).text;
        assert_eq!(short.matches("[12 rows; columns filename,size,uploaded]").count(), 2, "{short}");
    }

    #[test]
    fn a_record_keeps_its_short_values() {
        let long = |n: usize| format!(r#""file-{n}": {{"text": "{}"}}"#, "a line of it. ".repeat(60));
        let short = |n: usize| format!(r#""part-{n}": {n}"#);
        let parts: Vec<String> = (0..60).map(|n| if n % 3 == 1 { long(n) } else { short(n) }).collect();
        let found = spelled(&format!("{{{}}}", parts.join(", ")), 600);
        assert!((0..60).filter(|n| n % 3 != 1).all(|n| found.text.contains(&format!("\"part-{n}\":{n}"))), "{}", found.text);
        assert!(found.text.contains(" more keys: ") && found.text.contains("file-58"), "{}", found.text);
        assert_eq!(found.left_out, ["the rest of long texts", "keys of long objects"]);
        // Where each key has the same kind of value, the first and the last ones.
        let dates: Vec<String> = (0..300).map(|n| format!(r#""1.{n}": "2026-01-01T00:00:{:02}Z""#, n % 60)).collect();
        let found = spelled(&format!("{{{}}}", dates.join(", ")), 600).text;
        assert!(found.starts_with("{\"1.0\":\"2026-") && found.contains("\"1.299\":\"2026-"), "{found}");
    }

    #[test]
    fn cells_cannot_be_mistaken_for_other_values() {
        for (text, cell) in [("a", "a"), ("1", "\"1\""), ("true", "\"true\""), ("", "\"\""), ("a, b", "\"a, b\""), (" a", "\" a\""), ("v1", "v1")] {
            assert_eq!(cell_text(text), cell);
        }
    }

    #[test]
    fn a_long_document_shows_some_of_every_part() {
        let versions: Vec<String> = (0..300).map(|n| format!("\"1.0.{n}\"")).collect();
        let scripts: Vec<String> = (0..20).map(|n| format!("\"step{n}\":\"{}\"", "run the tool and then the next ".repeat(n + 1))).collect();
        let text = format!(r#"{{"name":"shop","versions":[{}],"scripts":{{{}}},"license":"MIT"}}"#, versions.join(","), scripts.join(","));
        let short = spelled(&text, 700);
        assert!(tokens::count(&short.text) < 800, "{}", short.text);
        assert!(short.text.starts_with("{\"name\":\"shop\",") && short.text.ends_with("\"license\":\"MIT\"}"), "{}", short.text);
        assert!(short.text.contains(" more items: .[") && short.text.contains("\"1.0.299\"]"), "{}", short.text);
        assert!((0..20).all(|n| short.text.contains(&format!("\"step{n}\":"))), "{}", short.text);
        assert_eq!(short.left_out, ["items of long lists", "the rest of long texts"]);
    }

    #[test]
    fn records_with_records_in_them_all_get_a_share() {
        // As `npm ls --json --all` prints what is installed.
        let part = |name: &str, more: &str| {
            let number = name.rsplit('-').next().unwrap_or_default();
            format!(r#""{name}":{{"version":"1.0.{number}","resolved":"https://registry.example.org/{name}/-/{name}-1.0.{number}.tgz"{more}}}"#)
        };
        let list = |parts: Vec<String>| format!(",\"dependencies\":{{{}}}", parts.join(","));
        let tool = |tool: usize| {
            let parts = (0..30).map(|n| part(&format!("part-{tool}-{n}"), &list((0..5).map(|k| part(&format!("deep-{tool}-{n}-{k}"), "")).collect())));
            part(&format!("tool-{tool}"), &list(parts.collect()))
        };
        let text = format!(r#"{{"name":"shop"{}}}"#, list((0..5).map(tool).collect()));
        let short = spelled(&text, 4000);
        let cost = tokens::count(&short.text);
        assert!((1000..=4000).contains(&cost), "{cost}");
        for tool in 0..5 {
            assert!((0..30).all(|n| short.text.contains(&format!("part-{tool}-{n},1.0.{n}"))), "{}", short.text);
        }
        assert!(short.text.contains("; not shown: resolved, dependencies]"), "{}", short.text);
        // What is missing has a name.
        let keys: Vec<String> = (0..900).map(|n| format!(r#""key-{n}":{{"size":{n},"name":"n{n}"}}"#)).collect();
        let short = spelled(&format!(r#"{{"sizes":{{{}}}}}"#, keys.join(",")), 700).text;
        let gap = short.lines().find(|line| line.contains(" more rows")).expect("a gap");
        assert!(gap.contains(" more rows: key-") && gap.contains(" to key-") && gap.ends_with(']'), "{gap}");
    }
}
