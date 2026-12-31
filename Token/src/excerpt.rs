//! The last resort for a long text that no pass knows: its start, its end, and
//! the lines between them that stand out.

use crate::log::is_telling;
use crate::noise::is_prose;
use crate::page::{Page, Spelling, Step, clip_middle, not_shown};
use crate::tokens;

/// Characters of a line of code or data.
const LENGTH: usize = 400;

/// Leaves about so many tokens of the lines that no pass has taken.
pub fn shorten(page: &mut Page, room: usize) {
    let all = page.open();
    if all <= room {
        return;
    }
    // Lines in the order in which they get room.
    let mut order: Vec<(usize, usize, usize)> = Vec::new();
    let mut index = 0;
    let count = {
        let mut count = 0;
        page.each(|lines| {
            count += lines.len();
            Step::Skip(lines.len())
        });
        count
    };
    page.each(|lines| {
        for line in lines {
            let from_end = index.min(count - 1 - index);
            let rank = if from_end < 40 {
                0
            } else if is_telling(line.text) || is_heading(line.text) {
                1
            } else {
                2
            };
            order.push((rank, from_end, line.number));
            index += 1;
        }
        Step::Skip(lines.len())
    });
    order.sort_unstable();
    let mut costs = std::collections::HashMap::new();
    // Few lines may be longer. A token of text has a little more than three letters.
    let length = LENGTH.max(room * 3 / count);
    let clip_middle = |text: &str, length: usize| if is_prose(text) { text.to_owned() } else { clip_middle(text, length) };
    page.each(|lines| {
        costs.extend(lines.iter().map(|line| (line.number, tokens::count(&clip_middle(line.text, length)) + 1)));
        Step::Skip(lines.len())
    });
    let (mut left, mut kept) = (room, std::collections::HashSet::new());
    for (_, _, number) in order {
        let cost = costs[&number];
        if cost > left {
            break;
        }
        left -= cost;
        kept.insert(number);
    }
    page.each(|lines| {
        let mut out = Vec::new();
        let mut gap: Option<usize> = None;
        for line in lines {
            if kept.contains(&line.number) {
                if let Some(first) = gap.take() {
                    out.push(not_shown(first, line.number - 1));
                }
                out.push(clip_middle(line.text, length));
            } else {
                gap.get_or_insert(line.number);
            }
        }
        if let Some(first) = gap {
            out.push(not_shown(first, lines[lines.len() - 1].number));
        }
        let mut spelling = Spelling::whole(&out);
        spelling.leave_out("the lines that a note in brackets names");
        Step::Spell(lines.len(), spelling)
    });
}

/// Whether a line is the title of a section: `## Setup`.
fn is_heading(line: &str) -> bool {
    line.starts_with('#') && line.trim_start_matches('#').starts_with(' ') && line.len() < 200
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::Room;

    #[test]
    fn shows_the_ends_and_what_stands_out() {
        let text: Vec<String> = (1..=5000)
            .map(|n| match n {
                2500 => "fatal: the disk is full".to_owned(),
                3000 => "## The next section".to_owned(),
                _ => format!("{n} lines of prose that nobody has asked for"),
            })
            .collect();
        let text = text.join("\n");
        let mut page = Page::new(&text, Room::ALL);
        shorten(&mut page, 4000);
        let out = page.text();
        assert!(tokens::count(&out) < 4300, "{}", tokens::count(&out));
        assert!(out.starts_with("1 lines of prose") && out.ends_with("5000 lines of prose that nobody has asked for"), "{out}");
        assert!(out.contains("-2499 not shown]\nfatal: the disk is full\n[lines 2501-2999 not shown]\n## The next section\n[lines 3001-"), "{out}");
        assert_eq!(page.left_out, ["the lines that a note in brackets names"]);
    }
}
