//! One output on its way to a shorter spelling. Each pass takes the lines it
//! knows and leaves the others alone, so output of several commands in one
//! result gets the right treatment line by line.

use std::collections::HashMap;
use std::ops::Range;

use crate::tokens;

/// Characters of a line that shows how the whole output looks.
const SAMPLE: usize = 120;

#[derive(Clone, Copy, Debug)]
pub struct Line<'a> {
    pub text: &'a str,
    /// In the whole output, from 1.
    pub number: usize,
    /// Where it starts in the whole output.
    pub start: usize,
    /// Whether it is part of a report of what went wrong.
    pub wrong: bool,
}

enum Part<'a> {
    /// Lines as they came.
    Open(Vec<Line<'a>>),
    /// Lines in their final spelling.
    Done(String),
}

/// What a pass makes of the lines at one place.
pub enum Step {
    /// Go on after this many lines.
    Skip(usize),
    /// Put a shorter spelling in the place of this many lines.
    Spell(usize, Spelling),
    /// The same with one that puts the lines in another order or under other
    /// names. That takes some thought to read, so it has to save more.
    Arrange(usize, Spelling),
    /// This many lines report what went wrong.
    Report(usize),
    /// Of a report of this many lines only these stay, each part below a note
    /// that says what is missing before it, and all above a note for the rest.
    Keep(usize, Vec<Kept>, Spelling),
}

/// Lines of a report that stay, and what to say above them.
#[derive(Clone, Debug, PartialEq)]
pub struct Kept {
    pub note: String,
    pub lines: Range<usize>,
}

#[derive(Clone, Default)]
pub struct Spelling {
    pub text: String,
    /// What is missing from it, in words the model reads.
    pub left_out: Vec<String>,
    /// How the lines looked, where they look different here. Whoever searches the whole output for something has to know.
    pub printed: String,
}

impl Spelling {
    /// One that holds everything.
    pub fn whole(lines: &[String]) -> Self {
        Self { text: lines.join("\n"), ..Self::default() }
    }

    pub fn leave_out(&mut self, what: impl Into<String>) {
        add_missing(&mut self.left_out, what.into());
    }

    /// Remembers one of the lines it stands for, if something is missing from it.
    pub fn printed_as(mut self, line: &str) -> Self {
        if !self.left_out.is_empty() {
            self.printed = format!("with lines such as `{}`", clip(line.trim(), SAMPLE));
        }
        self
    }

    fn tokens(&self) -> usize {
        tokens::count(&self.text)
    }
}

/// Puts one more thing on a list of what is missing. Numbers of the same things
/// are added up.
pub fn add_missing(list: &mut Vec<String>, what: String) {
    let sum = |known: &String| -> Option<String> {
        let (known, new): (Vec<&str>, Vec<&str>) = (known.split(' ').collect(), what.split(' ').collect());
        let word = |(known, new): (&&str, &&str)| match (known.parse::<usize>(), new.parse::<usize>()) {
            (Ok(known), Ok(new)) => Some((known + new).to_string()),
            _ => (known == new).then(|| (*new).to_owned()),
        };
        let words: Option<Vec<String>> = known.iter().zip(&new).map(word).collect();
        words.filter(|_| known.len() == new.len()).map(|words| words.join(" "))
    };
    match list.iter_mut().find_map(|known| sum(known).map(|sum| (known, sum))) {
        Some((known, sum)) => *known = sum,
        None => list.push(what),
    }
}

/// How much of a long output may stay. Every block of a kind gets the same
/// share, so that a long one cannot push out the others.
#[derive(Clone, Copy)]
pub struct Room(Option<f64>);

/// How many items a shorter spelling shows: the largest number that fits.
const ITEMS: [usize; 17] = [6, 9, 12, 18, 24, 36, 48, 72, 96, 144, 192, 288, 384, 576, 768, 1152, 1536];

impl Room {
    pub const ALL: Self = Self(None);

    /// Room for `budget` of all `tokens`.
    pub fn new(budget: usize, tokens: usize) -> Self {
        if tokens <= budget { Self::ALL } else { Self(Some(budget as f64 / tokens as f64)) }
    }

    pub fn is_limited(self) -> bool {
        self.0.is_some()
    }

    /// What a block may cost that costs `tokens` in full.
    pub fn of(self, tokens: usize) -> usize {
        self.0.map_or(usize::MAX, |share| (tokens as f64 * share) as usize)
    }

    /// The whole spelling where there is room for it. Otherwise the longest of
    /// the shorter ones that fits, each made for a number of items to show.
    pub fn fit(self, whole: Spelling, short: impl Fn(usize) -> Spelling) -> Spelling {
        let best = self.items(whole.tokens(), |items| short(items).tokens()).map(short);
        best.filter(|best| best.tokens() < whole.tokens()).unwrap_or(whole)
    }

    /// How many items to show of a block that costs `whole`, given what it
    /// costs with so many of them. `None` where there is room for all.
    pub fn items(self, whole: usize, cost: impl Fn(usize) -> usize) -> Option<usize> {
        let room = self.of(whole);
        if whole <= room {
            return None;
        }
        let (mut from, mut to) = (0, ITEMS.len());
        while from < to {
            let middle = from.midpoint(to);
            if cost(ITEMS[middle]) <= room { from = middle + 1 } else { to = middle }
        }
        Some(ITEMS[from.saturating_sub(1)])
    }
}

pub struct Page<'a> {
    pub source: &'a str,
    parts: Vec<Part<'a>>,
    pub room: Room,
    /// For reports of what went wrong. They come before everything else.
    pub trouble: Room,
    /// What those reports cost in full.
    pub wrong: usize,
    /// Whether the order of the lines says something, such as which is newest.
    pub ordered: bool,
    /// Whether nothing at all may be left out.
    pub complete: bool,
    /// Whether it is more than anyone would read, so that lines no pass knows
    /// are cut as well.
    pub long: bool,
    /// Whether it comes from a server on this machine, such as the project's own.
    pub local: bool,
    /// Whether lines of one form may become rows of values, and whether some did.
    pub forms: bool,
    pub formed: bool,
    pub left_out: Vec<String>,
    /// How the lines looked, of the first block that looks different and is not complete.
    pub printed: String,
}

impl<'a> Page<'a> {
    pub fn new(text: &'a str, room: Room) -> Self {
        let mut start = 0;
        let lines = text.split('\n').enumerate().map(|(index, text)| {
            let line = Line { text, number: index + 1, start, wrong: false };
            start += text.len() + 1;
            line
        });
        Self::of(text, lines.collect(), room)
    }

    /// Only these lines of a text.
    pub fn of(source: &'a str, lines: Vec<Line<'a>>, room: Room) -> Self {
        Self {
            source,
            parts: vec![Part::Open(lines)],
            room,
            trouble: room,
            wrong: 0,
            ordered: false,
            complete: false,
            long: false,
            local: false,
            forms: true,
            formed: false,
            left_out: Vec::new(),
            printed: String::new(),
        }
    }

    /// Runs `step` over all lines that have no final spelling yet. It sees the
    /// lines from one place on, and decides about the first of them. A
    /// spelling that is not clearly shorter is not used.
    pub fn each(&mut self, mut step: impl FnMut(&[Line<'a>]) -> Step) {
        for part in std::mem::take(&mut self.parts) {
            let Part::Open(lines) = part else {
                self.parts.push(part);
                continue;
            };
            let (mut from, mut at) = (0, 0);
            while at < lines.len() {
                let step = step(&lines[at..]);
                let least = if matches!(step, Step::Arrange(..)) { SAVING } else { 0 };
                let (count, kept, spelling) = match step {
                    Step::Skip(count) => (count, None, None),
                    Step::Report(count) => (count, Some(vec![Kept { note: String::new(), lines: 0..count }]), None),
                    Step::Keep(count, kept, note) => (count, Some(kept), Some(note)),
                    Step::Spell(count, spelling) | Step::Arrange(count, spelling) => (count, None, Some(spelling)),
                };
                let end = at + count.clamp(1, lines.len() - at);
                let block = &lines[at..end];
                let report = kept.is_some();
                let mut parts = Vec::new();
                for Kept { note, lines } in kept.into_iter().flatten() {
                    if !note.is_empty() {
                        parts.push(Part::Done(note));
                    }
                    let own = &block[lines.start.min(block.len())..lines.end.min(block.len())];
                    parts.push(Part::Open(own.iter().map(|line| Line { wrong: true, ..*line }).collect()));
                }
                let used = match &spelling {
                    Some(spelling) => is_shorter(block, &parts, spelling, least) && !(self.complete && !spelling.left_out.is_empty()),
                    None => report,
                };
                if used {
                    if at > from {
                        self.parts.push(Part::Open(lines[from..at].to_vec()));
                    }
                    self.parts.extend(parts);
                    if let Some(spelling) = spelling {
                        self.parts.push(Part::Done(spelling.text));
                        spelling.left_out.into_iter().for_each(|what| self.leave_out(what));
                        if self.printed.is_empty() {
                            self.printed = spelling.printed;
                        }
                    }
                    from = end;
                }
                at = end;
            }
            if from < lines.len() {
                self.parts.push(Part::Open(lines[from..].to_vec()));
            }
        }
    }

    /// The same for a pass that leaves something out. Reports of what went
    /// wrong are not for it.
    pub fn cut(&mut self, mut step: impl FnMut(&[Line<'a>]) -> Step) {
        self.each(|lines| if lines[0].wrong { Step::Skip(lines.len()) } else { step(lines) });
    }

    pub fn leave_out(&mut self, what: String) {
        add_missing(&mut self.left_out, what);
    }

    /// All lines that have no final spelling.
    pub fn open_lines(&self) -> Vec<Line<'a>> {
        self.parts.iter().flat_map(|part| if let Part::Open(lines) = part { lines.as_slice() } else { &[] }).copied().collect()
    }

    /// Groups of lines instead of the lines there are, each below a note.
    pub fn regroup(&mut self, groups: Vec<(String, Vec<Line<'a>>)>) {
        self.parts = groups.into_iter().flat_map(|(note, lines)| [Part::Done(note), Part::Open(lines)]).collect();
    }

    /// Puts other texts in the place of the lines with these numbers. They are final.
    pub fn replace(&mut self, texts: &HashMap<usize, String>) {
        for part in std::mem::take(&mut self.parts) {
            let Part::Open(lines) = part else {
                self.parts.push(part);
                continue;
            };
            for own in lines.chunk_by(|one, next| texts.contains_key(&one.number) == texts.contains_key(&next.number)) {
                let texts: Vec<&str> = own.iter().filter_map(|line| texts.get(&line.number)).map(String::as_str).collect();
                self.parts.push(if texts.is_empty() { Part::Open(own.to_vec()) } else { Part::Done(texts.join("\n")) });
            }
        }
    }

    /// Puts notes above the lines with these numbers.
    pub fn note_above(&mut self, notes: &HashMap<usize, String>) {
        for part in std::mem::take(&mut self.parts) {
            let Part::Open(lines) = part else {
                self.parts.push(part);
                continue;
            };
            let mut from = 0;
            for (at, line) in lines.iter().enumerate() {
                if let Some(note) = notes.get(&line.number) {
                    self.parts.push(Part::Open(lines[from..at].to_vec()));
                    self.parts.push(Part::Done(note.clone()));
                    from = at;
                }
            }
            self.parts.push(Part::Open(lines[from..].to_vec()));
        }
    }

    /// What the lines cost that no pass has taken.
    pub fn open(&self) -> usize {
        self.open_lines().iter().filter(|line| !line.wrong).map(Line::cost).sum()
    }

    pub fn text(&self) -> String {
        let mut lines = Vec::new();
        for part in &self.parts {
            match part {
                Part::Open(open) => lines.extend(open.iter().map(|line| line.text)),
                // Nothing at all was worth keeping of these lines.
                Part::Done(text) if text.is_empty() => {}
                Part::Done(text) => lines.push(text),
            }
        }
        lines.join("\n")
    }
}

impl Line<'_> {
    pub fn cost(&self) -> usize {
        tokens::count(self.text) + 1
    }
}

/// What an unusual arrangement has to save: so many tokens, and either a fifth
/// of all or as many as `MUCH`.
const SAVING: usize = 40;
const MUCH: usize = 1000;

/// Whether a spelling saves at least so many tokens and enough to be worth
/// reading something unusual.
fn is_shorter(lines: &[Line], kept: &[Part], spelling: &Spelling, least: usize) -> bool {
    let cost = |lines: &[Line]| tokens::count_lines(lines.iter().map(|line| line.text));
    let before = cost(lines);
    let kept = kept.iter().map(|part| match part {
        Part::Open(lines) => cost(lines),
        Part::Done(text) => tokens::count(text) + 1,
    });
    let after = kept.sum::<usize>() + spelling.tokens() + 1;
    let percent = match least {
        0 if spelling.left_out.is_empty() => 3,
        0 => 10,
        _ if after + MUCH < before => 3,
        _ => 20,
    };
    after + least.max(8) < before && after * 100 < before * (100 - percent)
}

/// The most that one may take, so that all together fit into the room.
pub fn share(mut costs: Vec<usize>, room: usize) -> usize {
    costs.sort_unstable();
    let mut left = room;
    for (index, cost) in costs.iter().enumerate() {
        let each = left / (costs.len() - index);
        if *cost > each {
            return each;
        }
        left -= cost;
    }
    usize::MAX
}

/// How many of the first lines fit, one after the other.
pub fn run(lines: &[Line], fits: impl Fn(&str) -> bool) -> usize {
    lines.iter().take_while(|line| fits(line.text)).count()
}

/// Lines of the whole output that are missing here: `[lines 40-52 not shown]`.
pub fn not_shown(first: usize, last: usize) -> String {
    format!("[{} not shown]", lines(first, last))
}

pub fn lines(first: usize, last: usize) -> String {
    if first == last { format!("line {first}") } else { format!("lines {first}-{last}") }
}

/// "1 row", "2 rows", "3 matches", "4 entries".
pub fn counted(count: usize, one: &str) -> String {
    let more = match one {
        _ if count == 1 => one.to_owned(),
        _ if one.ends_with("ch") => format!("{one}es"),
        _ if one.ends_with("ry") => format!("{}ies", &one[..one.len() - 1]),
        _ => format!("{one}s"),
    };
    format!("{count} {more}")
}

/// What a cut has to hide, or half of what it shows if that is less. The note
/// in its place costs as much as a few words.
const HIDDEN: usize = 100;

/// Whether a text is so long that it is cut when so much of it may be shown.
pub fn is_long(text: &str, length: usize) -> bool {
    text.len() > length.saturating_add(HIDDEN.min(length / 2))
}

/// The last place up to `at` that is not within a letter.
pub fn letter_before(text: &str, mut at: usize) -> usize {
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    at
}

/// The first place from `at` on that is not within a letter.
pub fn letter_after(text: &str, mut at: usize) -> usize {
    while !text.is_char_boundary(at) {
        at += 1;
    }
    at
}

/// The start of a long text, and how much is missing.
pub fn clip(text: &str, length: usize) -> String {
    if !is_long(text, length) {
        return text.to_owned();
    }
    // Do not end within an escape.
    let end = text[..letter_before(text, length)].trim_end_matches('\\').len();
    format!("{}…(+{} characters)", &text[..end], text[end..].chars().count())
}

/// The start and the end of a long line, and how much is missing between them.
pub fn clip_middle(text: &str, length: usize) -> String {
    if !is_long(text, length) {
        return text.to_owned();
    }
    let from = letter_after(text, text.len() - length / 4);
    format!("{}…{}", clip(&text[..from], length - length / 4), &text[from..])
}

/// Runs one pass over a text, for tests.
#[cfg(test)]
pub fn try_pass(text: &str, room: Room, pass: fn(&mut Page)) -> (String, Vec<String>) {
    let mut page = Page::new(text, room);
    pass(&mut page);
    (page.text(), page.left_out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shows_as_many_items_as_there_is_room_for() {
        let show = |items: usize| Spelling::whole(&(0..items.min(1000)).map(|item| format!("item {item}")).collect::<Vec<_>>());
        let lines = |room: Room| room.fit(show(1000), show).text.lines().count();
        assert_eq!(lines(Room::ALL), 1000);
        assert_eq!(lines(Room::new(4000, 8000)), 384);
        assert_eq!(lines(Room::new(4000, 5000)), 768);
        assert_eq!(lines(Room::new(4000, 40_000)), 96);
        // Never nothing at all.
        assert_eq!(lines(Room::new(1, 1_000_000)), 6);
    }

    #[test]
    fn another_order_has_to_save_more() {
        let lines = |count: usize| vec!["one two three four"; count].join("\n");
        // Whether so many lines get so many others in their place.
        let is_used = |before: usize, after: usize, step: fn(usize, Spelling) -> Step| {
            let (text, spelling) = (lines(before), lines(after));
            let mut page = Page::new(&text, Room::ALL);
            page.each(|lines| step(lines.len(), Spelling { text: spelling.clone(), ..Spelling::default() }));
            page.text() == spelling
        };
        // Little of much, a fifth of little, a tenth of very much, and next to nothing.
        for (before, after, spell, arrange) in
            [(100, 90, true, false), (100, 75, true, true), (20, 15, true, false), (4000, 3600, true, true), (100, 99, false, false)]
        {
            assert_eq!((is_used(before, after, Step::Spell), is_used(before, after, Step::Arrange)), (spell, arrange), "{before} lines, {after} instead");
        }
    }

    #[test]
    fn adds_up_what_is_missing() {
        let mut list = Vec::new();
        for what in [
            "156 of 162 changed lines",
            "some columns",
            "93 of 95 changed lines",
            "some columns",
            "93 of 95 rows",
            "the names of 3 passed tests",
            "the names of 4 passed tests",
        ] {
            add_missing(&mut list, what.to_owned());
        }
        assert_eq!(list, ["249 of 257 changed lines", "some columns", "93 of 95 rows", "the names of 7 passed tests"]);
    }

    #[test]
    fn counts_in_words() {
        assert_eq!([counted(1, "row"), counted(2, "row"), counted(3, "match"), counted(4, "entry")], ["1 row", "2 rows", "3 matches", "4 entries"]);
    }

    #[test]
    fn clips_between_letters() {
        assert_eq!(clip("abc", 3), "abc");
        assert_eq!(clip("aé漢字", 4), "aé…(+2 characters)");
        assert_eq!(clip("ab\\\"cd", 3), "ab…(+4 characters)");
        assert_eq!(clip_middle("0123456789漢字", 8), "012345…(+6 characters)…");
        assert_eq!(clip_middle(&"0123456789".repeat(9), 40), "012345678901234567890123456789…(+50 characters)…0123456789");
    }

    #[test]
    fn small_ones_get_all_they_need() {
        assert_eq!(share(vec![5, 100, 200], 105), 50);
        assert_eq!(share(vec![5, 100, 200], 305), usize::MAX);
    }
}
