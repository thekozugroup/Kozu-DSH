//! The last resort for a long text that no pass knows: its start, its end, and
//! the lines between them that stand out.

use crate::log::is_telling;
use crate::noise::is_prose;
use crate::page::{Line, Page, Spelling, Step, clip_middle, not_shown};
use crate::tokens;

/// Characters of a line of code or data.
const LENGTH: usize = 400;

/// Leaves about so many tokens of the lines that no pass has taken.
pub fn shorten(page: &mut Page, room: usize) {
    let all = page.open();
    if all <= room {
        return;
    }
    let mut lines = page.open_lines();
    lines.retain(|line| !line.wrong);
    // Few lines may be longer. A token of text has a little more than three letters.
    let length = LENGTH.max(room * 3 / lines.len());
    let shown = |line: &Line| if is_prose(line.text) { line.text.to_owned() } else { clip_middle(line.text, length) };
    let cost = |line: &Line| tokens::count(&shown(line)) + 1;
    // Lines only stand out where there are few of them.
    let few = |are: &dyn Fn(&str) -> bool| lines.iter().filter(|line| are(line.text)).map(cost).sum::<usize>() * 4 <= room;
    let deepest = (0..=6).rev().find(|most| few(&|text| is_heading(text, *most))).unwrap_or(0);
    let telling = few(&is_telling);
    // Lines in the order in which they get room. The headings tell where to read on.
    let mut order: Vec<(usize, usize, &Line)> = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        let from_end = index.min(lines.len() - 1 - index);
        let rank = match line.text {
            text if is_heading(text, deepest) => 0,
            _ if from_end < 40 => 1,
            text if telling && is_telling(text) => 2,
            _ => 3,
        };
        order.push((rank, from_end, line));
    }
    order.sort_by_key(|(rank, from_end, line)| (*rank, *from_end, line.number));
    let (mut left, mut kept) = (room, std::collections::HashSet::new());
    for (_, _, line) in order {
        let cost = cost(line);
        if cost > left {
            break;
        }
        left -= cost;
        kept.insert(line.number);
    }
    page.cut(|lines| {
        let mut out = Vec::new();
        let mut gap: Option<usize> = None;
        for line in lines {
            if kept.contains(&line.number) {
                if let Some(first) = gap.take() {
                    out.push(not_shown(first, line.number - 1));
                }
                out.push(shown(line));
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

/// Whether a line is the title of a section, at most so deep: `## Setup` and
/// `<h2>Setup</h2>` are 2.
fn is_heading(line: &str, deepest: usize) -> bool {
    let signs = line.bytes().take_while(|byte| *byte == b'#').count();
    let depth = match line.strip_prefix("<h").map(str::as_bytes) {
        Some([depth @ b'1'..=b'6', b' ' | b'>', ..]) => usize::from(depth - b'0'),
        _ if line[signs..].starts_with(' ') => signs,
        _ => 0,
    };
    (1..=deepest).contains(&depth) && line.len() < 200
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

    #[test]
    fn reports_of_what_went_wrong_are_not_touched() {
        let text = format!("{0}\nthe reason\n{0}", "a line that nobody has asked for\n".repeat(900));
        let mut page = Page::new(&text, Room::ALL);
        page.each(|lines| if lines[0].text == "the reason" { Step::Report(1) } else { Step::Skip(1) });
        shorten(&mut page, 300);
        assert!(page.text().contains(" not shown]\nthe reason\n[lines "), "{}", page.text());
    }

    #[test]
    fn what_there_is_much_of_does_not_stand_out() {
        // The headings of the deepest level alone would take all the room.
        let part = |n: usize| {
            let title = if n.is_multiple_of(100) { "## Part" } else { "#### An error of kind" };
            format!("{title} {n}\n\nThis error comes up when the value of number {n} is not known.\n")
        };
        let text: Vec<String> = (0..2000).map(part).collect();
        let text = text.join("\n");
        let mut page = Page::new(&text, Room::ALL);
        shorten(&mut page, 4000);
        let out = page.text();
        assert!((0..20).all(|n| out.contains(&format!("## Part {}\n", n * 100))));
        assert!(out.lines().filter(|line| line.ends_with(" not shown]")).count() < 25);
    }

    #[test]
    fn a_long_document_keeps_its_headings_and_sentences() {
        let sentence = "`MAX_BODY_SIZE` in `config/server.yaml` ends the limit when it is `0`. Do not set it so in `production`: `0` does not mean that nothing is allowed. ";
        let text: Vec<String> = (0..600)
            .map(|n| match n % 10 {
                0 => format!("### `option_{n}` {n}"),
                5 => sentence.repeat(6),
                _ => format!("An error in `file_{n}.ts` fails the build, see https://example.org/errors/{n} for what to do"),
            })
            .collect();
        let text = text.join("\n");
        let mut page = Page::new(&text, Room::ALL);
        shorten(&mut page, 4000);
        let out = page.text();
        let missing: Vec<usize> = (0..600).step_by(10).filter(|n| !out.contains(&format!("### `option_{n}` {n}\n"))).collect();
        assert!(missing.is_empty() && !out.contains('…'), "{missing:?}");
    }
}
