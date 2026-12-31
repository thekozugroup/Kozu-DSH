//! One output on its way to a shorter spelling. Each pass takes the lines it
//! knows and leaves the others alone, so output of several commands in one
//! result gets the right treatment line by line.

use crate::tokens;

#[derive(Clone, Copy, Debug)]
pub struct Line<'a> {
    pub text: &'a str,
    /// In the whole output, from 1.
    pub number: usize,
    /// Where it starts in the whole output.
    pub start: usize,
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
}

#[derive(Clone, Default)]
pub struct Spelling {
    pub text: String,
    /// What is missing from it, in words the model reads.
    pub left_out: Vec<String>,
}

impl Spelling {
    /// One that holds everything.
    pub fn whole(lines: &[String]) -> Self {
        Self { text: lines.join("\n"), left_out: Vec::new() }
    }

    pub fn leave_out(&mut self, what: impl Into<String>) {
        let what = what.into();
        if !self.left_out.contains(&what) {
            self.left_out.push(what);
        }
    }

    fn tokens(&self) -> usize {
        tokens::count(&self.text)
    }
}

/// How much of a long output may stay. Every block gets the same share of it,
/// so that a long one cannot push out the others.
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
        let room = self.of(whole.tokens());
        if whole.tokens() <= room {
            return whole;
        }
        let mut best = None;
        let (mut from, mut to) = (0, ITEMS.len());
        while from < to {
            let middle = from.midpoint(to);
            let spelling = short(ITEMS[middle]);
            if spelling.tokens() <= room {
                best = Some(spelling);
                from = middle + 1;
            } else {
                to = middle;
            }
        }
        let best = best.unwrap_or_else(|| short(ITEMS[0]));
        if best.tokens() < whole.tokens() { best } else { whole }
    }
}

pub struct Page<'a> {
    pub source: &'a str,
    parts: Vec<Part<'a>>,
    pub room: Room,
    /// Whether the order of the lines says something, such as which is newest.
    pub ordered: bool,
    /// Whether nothing at all may be left out.
    pub complete: bool,
    pub left_out: Vec<String>,
}

impl<'a> Page<'a> {
    pub fn new(text: &'a str, room: Room) -> Self {
        let mut start = 0;
        let lines = text.split('\n').enumerate().map(|(index, text)| {
            let line = Line { text, number: index + 1, start };
            start += text.len() + 1;
            line
        });
        Self { source: text, parts: vec![Part::Open(lines.collect())], room, ordered: false, complete: false, left_out: Vec::new() }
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
                match step(&lines[at..]) {
                    Step::Skip(count) => at += count.max(1),
                    Step::Spell(count, spelling) => {
                        let count = count.clamp(1, lines.len() - at);
                        if is_shorter(&lines[at..at + count], &spelling) && !(self.complete && !spelling.left_out.is_empty()) {
                            if at > from {
                                self.parts.push(Part::Open(lines[from..at].to_vec()));
                            }
                            self.parts.push(Part::Done(spelling.text));
                            for what in spelling.left_out {
                                if !self.left_out.contains(&what) {
                                    self.left_out.push(what);
                                }
                            }
                            from = at + count;
                        }
                        at += count;
                    }
                }
            }
            if from < lines.len() {
                self.parts.push(Part::Open(lines[from..].to_vec()));
            }
        }
    }

    /// What the lines cost that no pass has taken.
    pub fn open(&self) -> usize {
        let cost = |line: &Line| tokens::count(line.text) + 1;
        self.parts.iter().map(|part| if let Part::Open(lines) = part { lines.iter().map(cost).sum() } else { 0 }).sum()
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

/// Whether a spelling saves enough to be worth reading something unusual, and
/// twice as much where something is missing from it.
fn is_shorter(lines: &[Line], spelling: &Spelling) -> bool {
    let before: usize = lines.iter().map(|line| tokens::count(line.text) + 1).sum();
    let after = spelling.tokens() + 1;
    let percent = if spelling.left_out.is_empty() { 5 } else { 10 };
    after + 8 < before && after * 100 < before * (100 - percent)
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

/// The start of a long text, and how much is missing.
pub fn clip(text: &str, length: usize) -> String {
    if text.len() <= length {
        return text.to_owned();
    }
    let mut end = length;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    // Do not end within an escape.
    let end = text[..end].trim_end_matches('\\').len();
    format!("{}…(+{} characters)", &text[..end], text[end..].chars().count())
}

/// The start and the end of a long line, and how much is missing between them.
pub fn clip_middle(text: &str, length: usize) -> String {
    if text.len() <= length {
        return text.to_owned();
    }
    let mut from = text.len() - length / 4;
    while !text.is_char_boundary(from) {
        from += 1;
    }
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
}
