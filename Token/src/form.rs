//! Lines that differ only in their values, as those of a log do. Their form is
//! shown once, as the program printed it, with `$1`, `$2` where the values
//! stood. Below it a line is only its values. Nothing is lost, and whoever
//! writes a search or a script for the log still sees how its lines look.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

use crate::page::Page;
use crate::{json, log, search, tokens};

/// Lines of one form. With fewer the form is no help.
const LINES: usize = 8;
/// What all forms together have to save, in tokens and in percent, and how many
/// tokens each of them.
const TOKENS: usize = 100;
const PERCENT: usize = 20;
const EACH: usize = 40;
/// Each form has a letter. With more of them a reader looks back too often.
const FORMS: usize = 12;
/// So many different words at one place make as many forms. More are values.
const WORDS: usize = 8;
/// Tokens of a value that is a text rather than a number or a name.
const LONG: usize = 12;
/// Words before the text of a line, such as its time, a host and a program.
const HEAD: usize = 10;
/// More lines than this are too long as rows of values, too.
const MOST: usize = 4000;
/// Characters of a longer line are data, not a line of a log.
const LENGTH: usize = 2000;
/// Characters before a record in a line, and of a line that is an example.
const BEFORE: usize = 56;
const EXAMPLE: usize = 120;
/// Characters of a value where the example is explained.
const BRIEF: usize = 40;
/// What parts the words of a line.
const SIGNS: &[u8] = b" \t\"'()[]{}<>,;=|";

/// The lines of logs in a page. Where there is no room for all of them, other
/// passes choose which ones to show.
pub fn shorten(page: &mut Page) {
    if page.room.is_limited() || !page.forms {
        return;
    }
    let lines = page.open_lines();
    let Some(rows) = rows(&lines.iter().map(|line| line.text).collect::<Vec<_>>()) else { return };
    // What is said about the other lines of the log has to stay true.
    let text = |index: usize, line: &str| rows.get(&index).cloned().or_else(|| is_log(line).then(|| line.to_owned()));
    let texts = lines.iter().enumerate().filter_map(|(index, line)| Some((line.number, text(index, line.text)?)));
    page.replace(&texts.collect());
    page.formed = true;
}

/// The new text of each line that has a form, by its place among all lines.
/// The first of them has the forms above it.
pub fn rows(lines: &[&str]) -> Option<HashMap<usize, String>> {
    // A commit may change lines of a log. It is read as it is.
    if lines.iter().any(|line| line.starts_with("@@ ")) {
        return None;
    }
    let own: Vec<usize> = (0..lines.len()).filter(|&index| lines[index].len() <= LENGTH && is_log(lines[index]) && !has_place(lines[index])).collect();
    (LINES..=MOST).contains(&own.len()).then(|| spell(lines, &own))?
}

/// Whether nearly all lines are those of a log. A document only quotes a few.
pub fn is_mostly_log(page: &Page) -> bool {
    let lines = page.open_lines();
    let lines: Vec<&str> = lines.iter().map(|line| line.text).filter(|line| !line.trim().is_empty()).collect();
    lines.iter().filter(|line| is_log(line)).count() * 5 >= lines.len() * 4
}

/// Whether a line is one of a log: it has a time near its start, or a record in
/// JSON.
pub fn is_log(line: &str) -> bool {
    log::time(&line[searched(line).last().map_or(0, |end| end + 1)..]).is_some()
        || line.ends_with('}') && start_of_record(line).is_some()
        || line.split(|letter: char| !letter.is_ascii_alphanumeric()).take(HEAD).any(is_time)
}

fn start_of_record(line: &str) -> Option<usize> {
    line.find("{\"").filter(|at| *at <= BEFORE)
}

/// Lines that differ only in their values.
struct Form {
    /// Its lines, by their places among all.
    own: Vec<usize>,
    /// How they are written, with `$1` where a value stood.
    text: String,
    /// The values of each line, and how many there are.
    rows: Vec<String>,
    count: usize,
    /// Whether the last value is all that is left of the line.
    is_open: bool,
    saved: usize,
}

fn spell(lines: &[&str], own: &[usize]) -> Option<HashMap<usize, String>> {
    let log = Log {
        parts: own.iter().map(|&index| (index, Parts::read(lines[index]))).collect(),
        costs: own.iter().map(|&index| (index, tokens::count(lines[index]) + 1)).collect(),
        lines,
    };
    let mut forms = log.forms(own);
    let mut is_row = vec![false; lines.len()];
    forms.iter().flat_map(|form| &form.own).for_each(|index| is_row[*index] = true);
    forms.extend(log.heads(own.iter().copied().filter(|index| !is_row[*index]).collect()));
    forms.sort_by_key(|form| (Reverse(form.own.len()), form.own[0]));
    forms.truncate(FORMS);
    is_row.fill(false);
    forms.iter().flat_map(|form| &form.own).for_each(|index| is_row[*index] = true);
    let others: Vec<&str> = lines.iter().zip(&is_row).filter(|(_, is_row)| !**is_row).map(|(line, _)| *line).collect();
    // Letters that no other line starts with.
    let starts = |line: &str, letter: char| line.strip_prefix(letter).is_some_and(|rest| rest.is_empty() || rest.starts_with([' ', ':']));
    let letters: Vec<char> = ('A'..='Z').filter(|letter| !others.iter().any(|line| starts(line, *letter))).take(forms.len()).collect();
    let first = forms.first().filter(|_| letters.len() == forms.len())?;
    let is_bare = first.is_unlike(&others) && !first.rows.iter().any(|row| letters.iter().any(|letter| starts(row, *letter)));
    let row = |form: usize, text: &str| if form == 0 && is_bare { text.to_owned() } else { format!("{} {text}", letters[form]) };
    let more = match letters.as_slice() {
        [_] => String::new(),
        _ if !is_bare => ", and so on".to_owned(),
        [_, second] => format!("; a row that begins with {second} stands for line {second}"),
        [_, second, last] => format!("; a row that begins with {second} or {last} stands for that line"),
        [_, second, .., last] => format!("; a row that begins with {second} to {last} stands for that line"),
        [] => return None,
    };
    let count: usize = forms.iter().map(|form| form.own.len()).sum();
    let (example, values) = first.example()?;
    let mut head = format!("[{count} lines, short: `{}` stands for line {} below with {values}{more}.", row(0, example), letters[0]);
    if let Some(form) = forms[1..].iter().find(|form| form.is_open).filter(|_| !first.is_open) {
        head += &format!(" `{}` is the rest of a line.", rest(form.count));
    }
    head += if others.iter().any(|line| !line.trim().is_empty()) { " Other log lines are unchanged.]" } else { "]" };
    for (letter, form) in letters.iter().zip(&forms) {
        head += &format!("\n{letter}: {}", form.text);
    }
    let before: usize = forms.iter().flat_map(|form| &form.own).map(|index| log.costs[index]).sum();
    let saved = forms.iter().map(|form| form.saved).sum::<usize>().saturating_sub(tokens::count(&head));
    if saved < TOKENS || saved * 100 < before * PERCENT {
        return None;
    }
    let mut out = HashMap::new();
    for (index, form) in forms.iter().enumerate() {
        out.extend(form.own.iter().zip(&form.rows).map(|(line, text)| (*line, row(index, text))));
    }
    let start = is_row.iter().position(|is_row| *is_row)?;
    out.entry(start).and_modify(|row| *row = format!("{head}\n{row}"));
    Some(out)
}

impl Form {
    /// Whether its rows need no letter: all of them look like the example, and
    /// no other line does.
    fn is_unlike(&self, others: &[&str]) -> bool {
        let look = self.look(&self.rows[0]);
        self.rows.iter().all(|row| self.look(row) == look) && !others.iter().any(|line| self.look(line) == look)
    }

    /// The first word of a line with `0` for every number and `a` for all other
    /// letters in a row, and how many values the line would have.
    fn look(&self, line: &str) -> (String, usize) {
        let mut look = String::new();
        for letter in line.split(' ').next().unwrap_or("").chars() {
            let kind = if letter.is_ascii_digit() {
                '0'
            } else if letter.is_alphanumeric() {
                'a'
            } else {
                letter
            };
            if !(look.ends_with(kind) && letter.is_alphanumeric()) {
                look.push(kind);
            }
        }
        (look, if self.is_open { 0 } else { values(line).len() })
    }

    /// One of its rows, and what each value of it is.
    fn example(&self) -> Option<(&str, String)> {
        let row = self.rows.iter().find(|row| row.len() <= EXAMPLE).or_else(|| self.rows.iter().min_by_key(|row| row.len()))?;
        let mut names: Vec<String> = values(row).iter().enumerate().map(|(place, value)| format!("${}={}", place + 1, brief(value))).collect();
        if self.is_open {
            names.truncate(self.count - 1);
            names.push(format!("{}=the rest", rest(self.count)));
        }
        Some((row, names.join(", ")))
    }
}

/// How a long value starts. The row has all of it.
fn brief(value: &str) -> String {
    value.char_indices().nth(BRIEF).map_or_else(|| value.to_owned(), |(end, _)| format!("{}…", &value[..end]))
}

/// What stands in an open form for all that is left of a line.
fn rest(place: usize) -> String {
    format!("${place}…")
}

/// The values of a row. One that has a space in it stands in quotes.
fn values(row: &str) -> Vec<&str> {
    let mut values = Vec::new();
    let mut rest = row;
    while !rest.is_empty() {
        let bytes = rest.as_bytes();
        let quoted = bytes[0] == b'"';
        let mut end = usize::from(quoted);
        while end < bytes.len() && bytes[end] != if quoted { b'"' } else { b' ' } {
            end += if bytes[end] == b'\\' && quoted { 2 } else { 1 };
        }
        end = (end + usize::from(quoted)).min(bytes.len());
        values.push(&rest[..end]);
        rest = rest[end..].strip_prefix(' ').unwrap_or("");
    }
    values
}

struct Log<'a, 'b> {
    lines: &'b [&'a str],
    parts: HashMap<usize, Parts<'a>>,
    /// Tokens of each line, with its end.
    costs: HashMap<usize, usize>,
}

impl<'a> Log<'a, '_> {
    fn word(&self, line: usize, place: usize) -> &'a str {
        self.parts[&line].words[place]
    }

    /// The first places of some lines where their words differ.
    fn holes(&self, own: &[usize], places: usize) -> Vec<usize> {
        (0..places).filter(|&place| own.iter().any(|&line| self.word(line, place) != self.word(own[0], place))).collect()
    }

    /// Lines that are the same apart from their values.
    fn forms(&self, own: &[usize]) -> Vec<Form> {
        let groups = gather(own, |line| self.parts[&line].signs.as_slice());
        groups.into_iter().filter(|group| group.len() >= LINES).flat_map(|group| self.part(&group)).collect()
    }

    /// Lines with the same signs, in as many forms as it takes to make them short.
    fn part(&self, own: &[usize]) -> Vec<Form> {
        let places = self.parts[&own[0]].words.len();
        let differ = self.holes(own, places);
        let of = |line: usize| (line, differ.iter().map(|&place| tokens::count(self.word(line, place)) + 1).collect());
        let costs: HashMap<usize, Vec<usize>> = own.iter().map(|&line| of(line)).collect();
        let split = |by: &[usize]| gather(own, |line| by.iter().map(|&place| self.word(line, place)).collect::<Vec<_>>());
        let price = |by: &[usize]| -> usize {
            let forms = split(by);
            let most = forms.iter().map(Vec::len).max().unwrap_or(0);
            let one = |form: &Vec<usize>| {
                let holes: Vec<usize> = self.holes(form, places).iter().filter_map(|place| differ.binary_search(place).ok()).collect();
                let mark = if form.len() == most { 1 } else { 3 };
                let rows: usize = form.iter().map(|line| mark + holes.iter().map(|&hole| costs[line][hole]).sum::<usize>()).sum();
                let (before, after) = (form.iter().map(|line| self.costs[line]).sum(), rows + self.costs[&form[0]] + 8);
                if is_worth(form.len(), before, after) { after } else { before }
            };
            forms.iter().map(one).sum()
        };
        // Words that change are values, or they part the lines into several forms. So
        // does a long text that comes again, such as where an error was raised.
        let count = |place: usize| own.iter().map(|&line| self.word(line, place)).collect::<HashSet<_>>().len();
        let is_long = |hole: usize| own.iter().map(|line| costs[line][hole]).sum::<usize>() >= own.len() * LONG;
        let is_name = |place: usize| {
            own.iter().any(|&line| !is_value(self.word(line, place)) || is_day(self.word(line, place))) || place == 0 && self.parts[&own[0]].has_file
        };
        let most = |hole: usize, place: usize| match () {
            () if is_long(hole) => FORMS,
            () if is_name(place) => WORDS,
            () => 0,
        };
        let mut by: Vec<usize> = (0..differ.len()).filter(|&hole| count(differ[hole]) <= most(hole, differ[hole])).map(|hole| differ[hole]).collect();
        by.sort_by_key(|&place| Reverse((count(place), place)));
        let mut best = price(&by);
        let mut at = 0;
        while at < by.len() {
            let place = by.remove(at);
            let sum = price(&by);
            if sum <= best {
                best = sum;
            } else {
                by.insert(at, place);
                at += 1;
            }
        }
        split(&by).into_iter().filter_map(|form| self.write(form, places, false)).collect()
    }

    /// Lines that only start alike, with a time and the name of a program for
    /// instance. Then each says something of its own.
    fn heads(&self, mut own: Vec<usize>) -> Vec<Form> {
        let mut forms = Vec::new();
        while own.len() >= LINES && forms.len() < FORMS {
            // The shortest start of those that save the most.
            let starts = (1..=HEAD).rev().filter_map(|count| self.start(&own, count));
            let Some((_, count, lines)) = starts.max_by_key(|(saved, ..)| *saved) else { break };
            let Some(form) = self.write(lines, count, true) else { break };
            own.retain(|line| form.own.binary_search(line).is_err());
            forms.push(form);
        }
        forms
    }

    /// The most frequent start with so many words, and about what it saves.
    fn start(&self, own: &[usize], count: usize) -> Option<(usize, usize, Vec<usize>)> {
        let has_time = |line: &usize| self.parts[line].words.len() > count && self.parts[line].words[..count].iter().any(|word| is_time(word));
        let own: Vec<usize> = own.iter().copied().filter(has_time).collect();
        let lines = gather(&own, |line| &self.parts[&line].signs[..=count]).into_iter().max_by_key(|lines| (lines.len(), Reverse(lines[0])))?;
        let holes = self.holes(&lines, count);
        let start = |line: usize| &self.lines[line][..self.parts[&line].starts[count]];
        let row = |line: usize| 2 + holes.iter().map(|&place| tokens::count(self.word(line, place))).sum::<usize>();
        let saved = lines.iter().map(|&line| tokens::count(start(line)).saturating_sub(row(line))).sum::<usize>();
        Some((saved, count, lines))
    }

    /// The form of some lines up to a place and their values, if that is much
    /// shorter. What stands after that place is one more value of an open form.
    fn write(&self, own: Vec<usize>, places: usize, is_open: bool) -> Option<Form> {
        let words = |place: usize| own.iter().map(|&line| self.word(line, place)).collect::<Vec<_>>();
        // What each line has at each of the places. The same twice is one value.
        let mut values: Vec<Vec<String>> = Vec::new();
        let mut holes: HashMap<usize, (Hole, usize)> = HashMap::new();
        for place in self.holes(&own, places) {
            let words = words(place);
            let hole = Hole::read(&words);
            let all: Vec<String> = words.iter().map(|word| hole.value(word)).collect();
            let known = values.iter().position(|known| *known == all);
            if known.is_none() {
                values.push(all);
            }
            holes.insert(place, (hole, known.unwrap_or(values.len() - 1) + 1));
        }
        let first = &self.parts[&own[0]];
        let mut text = String::new();
        for place in 0..=places {
            let is_quoted = |place: &usize| holes.get(place).is_some_and(|(hole, _)| hole.is_quoted);
            // Quotes go with a value that would look like two without them.
            let mut sign = first.signs[place];
            if place.checked_sub(1).as_ref().is_some_and(is_quoted) {
                sign = sign.strip_prefix('"')?;
            }
            text += if is_quoted(&place) { sign.strip_suffix('"')? } else { sign };
            match holes.get(&place) {
                Some((hole, number)) => text += &format!("{}${number}{}", hole.start, hole.end),
                None if place < places => text += first.words[place],
                None => {}
            }
        }
        if is_open {
            values.push(own.iter().map(|&line| self.lines[line][self.parts[&line].starts[places]..].to_owned()).collect());
            text += &rest(values.len());
        }
        let row = |line: usize| values.iter().map(|all| all[line].as_str()).collect::<Vec<_>>().join(" ");
        let rows: Vec<String> = (0..own.len()).map(row).collect();
        let before: usize = own.iter().map(|line| self.costs[line]).sum();
        let after = rows.iter().map(|row| tokens::count(row) + 3).sum::<usize>() + tokens::count(&text) + 6;
        let is_good = !values.is_empty() && is_worth(own.len(), before, after);
        is_good.then(|| Form { own, text, rows, count: values.len(), is_open, saved: before - after })
    }
}

/// Whether some lines get a form, from how many they are and what they cost.
fn is_worth(lines: usize, before: usize, after: usize) -> bool {
    lines >= LINES && after + EACH < before && after * 100 < before * (100 - PERCENT)
}

/// Lines with the same key, in the order of their first ones.
fn gather<K: std::hash::Hash + Eq>(own: &[usize], key: impl Fn(usize) -> K) -> Vec<Vec<usize>> {
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut known: HashMap<K, usize> = HashMap::new();
    for &line in own {
        let group = *known.entry(key(line)).or_insert(groups.len());
        if group == groups.len() {
            groups.push(Vec::new());
        }
        groups[group].push(line);
    }
    groups
}

/// A place where the lines of a form have different values.
struct Hole<'a> {
    /// What all values start and end with. It stays in the form.
    start: &'a str,
    end: &'a str,
    is_quoted: bool,
}

impl<'a> Hole<'a> {
    fn read(words: &[&'a str]) -> Self {
        let is_quoted = words.iter().any(|word| word.is_empty() || word.contains(' '));
        if is_quoted { Self { start: "", end: "", is_quoted } } else { Self { start: folder(words), end: unit(words), is_quoted } }
    }

    fn value(&self, word: &str) -> String {
        if self.is_quoted { format!("\"{word}\"") } else { word[self.start.len()..word.len() - self.end.len()].to_owned() }
    }
}

/// The start that names have in common, such as `/api/items/`, if it is long.
fn folder<'a>(words: &[&'a str]) -> &'a str {
    let first = words[0];
    let same = |word: &&str| word.bytes().zip(first.bytes()).take_while(|(one, other)| one == other).count();
    let length = words.iter().map(same).min().unwrap_or(0);
    // Not within a number, an address or a time.
    let is_digit = |at: usize| words.iter().any(|word| word.as_bytes().get(at).is_some_and(u8::is_ascii_digit));
    let ends = |at: &usize| b"/-_.:@#".contains(&first.as_bytes()[*at]) && !(*at > 0 && is_digit(at - 1) && is_digit(at + 1));
    let start = (0..length).rev().find(ends).map_or("", |at| &first[..=at]);
    if tokens::count(start) > 2 && !start.starts_with(|letter: char| letter.is_ascii_digit()) && words.iter().all(|word| word.len() > start.len()) {
        start
    } else {
        ""
    }
}

/// Letters after a number that every value has, as in `12ms`.
fn unit<'a>(words: &[&'a str]) -> &'a str {
    let split = |word: &'a str| {
        let digits = word.bytes().take_while(|byte| byte.is_ascii_digit() || matches!(byte, b'.' | b':')).count();
        let (number, unit) = word.split_at(digits);
        let is_unit = unit.len() <= 3 && unit.bytes().all(|byte| byte.is_ascii_alphabetic() || byte == b'%');
        (is_unit && number.starts_with(|first: char| first.is_ascii_digit())).then_some(unit)
    };
    split(words[0]).filter(|unit| words.iter().all(|word| split(word) == Some(unit))).unwrap_or("")
}

/// Whether a line has something that would look like the place of a value.
fn has_place(line: &str) -> bool {
    line.as_bytes().windows(2).any(|pair| pair[0] == b'$' && pair[1].is_ascii_digit())
}

fn is_value(word: &str) -> bool {
    word.contains(|letter: char| letter.is_ascii_digit() || letter == '/')
}

/// Whether a text starts in the form of `2026-03-04`, given as `0000-00-00`.
fn starts_as(text: &str, form: &str) -> bool {
    let fits = |(known, byte): (u8, u8)| match known {
        b'0' => byte.is_ascii_digit(),
        b'a' => byte.is_ascii_alphabetic(),
        _ => known == byte,
    };
    text.len() >= form.len() && form.bytes().zip(text.bytes()).all(fits)
}

const CLOCK: &str = "00:00:00";
const DAYS: [&str; 5] = ["0000-00-00", "0000/00/00", "00/aaa/0000", "00/00/0000", "00000000"];

/// A clock, or seconds or milliseconds since 1970.
fn is_time(word: &str) -> bool {
    starts_as(word, CLOCK) || matches!(word.len(), 10 | 13) && word.starts_with('1') && word.bytes().all(|byte| byte.is_ascii_digit())
}

fn is_day(word: &str) -> bool {
    DAYS.iter().any(|form| word.len() == form.len() && starts_as(word, form))
}

/// Where the day ends in a word that is a day and a clock.
fn day(word: &str) -> Option<usize> {
    let length = DAYS.iter().find(|form| starts_as(word, form))?.len();
    (word[length..].starts_with(['T', ':', '-']) && starts_as(&word[length + 1..], "00:00") && !word.contains(' ')).then_some(length)
}

/// Where the parts end that a search puts before a line: `a.log:12:`, `a.log:`
/// or `12:`. What follows is a line of a log.
fn searched(line: &str) -> Vec<usize> {
    let is_start = |text: &str| ["{\"", "[", CLOCK].iter().chain(&DAYS).any(|form| starts_as(text, form));
    if let Some(found) = search::parse(line).filter(|found| is_start(found.text)) {
        return vec![found.file.len(), found.file.len() + 1 + found.place.len()];
    }
    let Some((before, text)) = line.split_once(':') else { return Vec::new() };
    let is_number = !before.is_empty() && before.bytes().all(|byte| byte.is_ascii_digit());
    let is_file = before.contains(['.', '/']) && !before.contains(|letter: char| letter.is_whitespace() || "\"'[]{}()=,".contains(letter));
    if (is_number || is_file) && is_start(text) { vec![before.len()] } else { Vec::new() }
}

/// A line as its words and what stands before each of them and after the last.
struct Parts<'a> {
    signs: Vec<&'a str>,
    words: Vec<&'a str>,
    /// Where each word starts.
    starts: Vec<usize>,
    /// Whether the first word is the file that a search has found the line in.
    has_file: bool,
}

impl<'a> Parts<'a> {
    fn read(line: &'a str) -> Self {
        let mut parts = Self { signs: Vec::new(), words: Vec::new(), starts: Vec::new(), has_file: false };
        let (mut done, mut at) = (0, 0);
        for end in searched(line) {
            parts.has_file |= at == 0 && line[..end].contains(['.', '/']);
            parts.add(line, &mut done, at, end);
            at = end + 1;
        }
        let is_whole = |start: &usize| json::read(&line[*start..]).is_some_and(|(_, length)| start + length == line.len());
        let record = start_of_record(line).filter(|start| *start >= at && is_whole(start));
        let end = record.unwrap_or(line.len());
        while at < end {
            let start = at;
            while at < end && !is_sign(line, start, at) {
                at += 1;
            }
            if at > start {
                parts.add(line, &mut done, start, at);
            }
            at += 1;
        }
        if let Some(start) = record {
            parts.read_record(line, &mut done, start);
        }
        parts.signs.push(&line[done..]);
        parts
    }

    /// Every value of a record in JSON is one word. Its keys are signs.
    fn read_record(&mut self, line: &'a str, done: &mut usize, mut at: usize) {
        let bytes = line.as_bytes();
        while at < bytes.len() {
            let start = at;
            match bytes[at] {
                b'"' => {
                    at += 1;
                    while bytes[at] != b'"' {
                        at += if bytes[at] == b'\\' { 2 } else { 1 };
                    }
                    let is_key = bytes[at + 1..].iter().find(|byte| !byte.is_ascii_whitespace()) == Some(&b':');
                    if !is_key {
                        self.add(line, done, start + 1, at);
                    }
                    at += 1;
                }
                b'{' | b'}' | b'[' | b']' | b',' | b':' | b' ' | b'\t' => at += 1,
                _ => {
                    at += bytes[at..].iter().take_while(|byte| !b"{}[],: \t".contains(byte)).count();
                    self.add(line, done, start, at);
                }
            }
        }
    }

    /// The next word. A day before a clock is one of its own.
    fn add(&mut self, line: &'a str, done: &mut usize, start: usize, end: usize) {
        let day = day(&line[start..end]).map(|length| start + length);
        for (start, end) in std::iter::once((start, day.unwrap_or(end))).chain(day.map(|day| (day + 1, end))) {
            self.signs.push(&line[*done..start]);
            self.words.push(&line[start..end]);
            self.starts.push(start);
            *done = end;
        }
    }
}

/// Whether a letter parts two words. A colon in a clock or an address does not,
/// and no comma before parts of a second.
fn is_sign(line: &str, start: usize, at: usize) -> bool {
    let bytes = line.as_bytes();
    let is_digit = |at: Option<usize>| at.and_then(|at| bytes.get(at)).is_some_and(u8::is_ascii_digit);
    match bytes[at] {
        b':' => !(is_digit(at.checked_sub(1)) && is_digit(Some(at + 1)) || bytes[start..at].contains(&b'/')),
        b',' => !(is_digit(Some(at + 1)) && at >= start + CLOCK.len() && line.get(at - CLOCK.len()..).is_some_and(|text| starts_as(text, CLOCK))),
        byte => SIGNS.contains(&byte),
    }
}
