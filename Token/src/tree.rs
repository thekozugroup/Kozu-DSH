//! Trees drawn with lines, such as those of `npm ls`, `cargo tree` and `tree`:
//! indentation alone says the same.

use crate::page::{Page, Spelling, Step, run};

const MIN: usize = 6;

pub fn indent(page: &mut Page) {
    let room = page.room;
    page.each(|lines| {
        let count = run(lines, |line| branch(line).is_some());
        if count < MIN {
            return Step::Skip(count);
        }
        let branches: Vec<(usize, &str)> = lines[..count].iter().filter_map(|line| branch(line.text)).collect();
        // The width of a level, which each program draws differently.
        let unit = branches.iter().map(|(column, _)| *column).filter(|column| *column > 0).min().unwrap_or(1);
        let levels: Vec<(usize, &str)> = branches.iter().map(|(column, name)| (column.div_ceil(unit), *name)).collect();
        Step::Spell(count, room.fit(spell(&levels, usize::MAX), |items| spell(&levels, items)))
    });
}

/// Up to so many lines. The deepest levels go first, and the line above says
/// how many there were.
fn spell(levels: &[(usize, &str)], items: usize) -> Spelling {
    let within = |depth: usize| levels.iter().filter(|(level, _)| *level <= depth).count();
    let deepest = levels.iter().map(|(level, _)| *level).max().unwrap_or(0);
    let depth = (0..=deepest).rev().find(|depth| within(*depth) <= items).unwrap_or(0);
    let mut out: Vec<String> = Vec::new();
    for (index, (level, name)) in levels.iter().enumerate().filter(|(_, (level, _))| *level <= depth).take(items) {
        let below = if *level == depth { levels[index + 1..].iter().take_while(|(next, _)| *next > depth).count() } else { 0 };
        let more = if below > 0 { format!(" (+{below} below)") } else { String::new() };
        out.push(format!("{}{name}{more}", " ".repeat(level + 1)));
    }
    let hidden = levels.len() - out.len();
    let mut spelling = Spelling::whole(&out);
    if hidden > 0 {
        spelling.leave_out(format!("{hidden} of {} lines of the tree", levels.len()));
    }
    spelling
}

/// The column where the branch of a line starts, and what is on it.
fn branch(line: &str) -> Option<(usize, &str)> {
    let mut column = 0;
    let mut rest = line;
    loop {
        for sign in ["├── ", "└── ", "├─ ", "└─ ", "├─┬ ", "└─┬ ", "+-- ", "`-- ", "|-- ", "\\-- ", "+--- ", "\\--- ", "+- ", "\\- "]
        {
            if let Some(name) = rest.strip_prefix(sign) {
                return Some((column, name));
            }
        }
        let letter = rest.chars().next().filter(|letter| matches!(letter, '│' | '|' | ' ' | '\u{a0}'))?;
        rest = &rest[letter.len_utf8()..];
        column += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::Room;

    #[test]
    fn keeps_the_levels() {
        for (text, unit) in [
            ("\n+-- one\n| +-- two\n| | `-- three\n| `-- four\n+-- five\n`-- six\n  `-- seven", 2),
            ("\n├── one\n│   ├── two\n│   │   └── three\n│   └── four\n├── five\n└── six\n    └── seven", 4),
        ] {
            // Twice, because a few letters less are not worth a change.
            let twice = |lines: &str| format!("app{lines}{lines}");
            let (text, short) = (twice(text), twice("\n one\n  two\n   three\n  four\n five\n six\n  seven"));
            let mut page = Page::new(&text, Room::ALL);
            indent(&mut page);
            assert_eq!(page.text(), short, "{unit}");
            let levels = [(0, "one"), (1, "two"), (2, "three"), (1, "four"), (0, "five"), (0, "six"), (1, "seven")];
            assert_eq!(spell(&levels, 6).text, " one\n  two (+1 below)\n  four\n five\n six\n  seven");
            assert_eq!(spell(&levels, 3).text, " one (+3 below)\n five\n six (+1 below)");
        }
    }

    #[test]
    fn leaves_tables_alone() {
        let text = "| a | b |\n| - | - |\n| 1 | 2 |\n| 1 | 2 |\n| 1 | 2 |\n| 1 | 2 |\n| 1 | 2 |";
        let mut page = Page::new(text, Room::ALL);
        indent(&mut page);
        assert_eq!(page.text(), text);
    }
}
