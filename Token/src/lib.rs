//! Shorter spellings of what tools print, so that a model reads the same in
//! fewer tokens.
//!
//! Every pass takes only lines it knows. What it leaves out is counted and
//! named, and the caller keeps the whole output for whoever needs it.

pub mod checks;
pub mod clean;
pub mod columns;
pub mod command;
pub mod diff;
pub mod excerpt;
pub mod failures;
pub mod html;
pub mod json;
pub mod listing;
pub mod log;
pub mod messages;
pub mod noise;
pub mod page;
pub mod paths;
pub mod search;
pub mod table;
pub mod tokens;
pub mod tree;
#[cfg(target_arch = "wasm32")]
pub mod wasm;

use command::Source;
use page::{Page, Room};

/// A text that costs fewer tokens than the one it stands for.
pub struct Short {
    pub text: String,
    /// What is missing from it. Empty: it says everything the output says.
    pub left_out: Vec<String>,
    /// Estimated tokens before and after.
    pub before: usize,
    pub after: usize,
}

/// What DeepSeek Harness itself would cut a result down to.
const MOST: usize = 12_000;
/// What leaving something out has to save. Naming it and the place of the
/// complete output costs about a third of this.
const WORTH: usize = 200;
/// As much more than the budget may stay. Whoever misses something has to ask
/// again, and that costs more than a small cut saves.
const OVER: usize = 1500;
/// What a cut has to save that may take what was asked for.
const CUT: usize = 1000;

/// A shorter spelling of what a command printed, or `None` where there is
/// none. What the passes know costs at most about `budget` tokens in it. Text
/// they do not know is only cut where it is longer than anyone would read.
/// Without a budget nothing at all is left out.
pub fn shorten(output: &str, command: &str, budget: Option<usize>) -> Option<Short> {
    let source = command::source(command);
    if source == Source::All {
        return None;
    }
    let before = tokens::count(output);
    let plain = clean::clean(output);
    let ordered = [" -t", "sort", "%T"].iter().any(|word| command.contains(word)) || command.is_empty();
    let spell = |room: Room, complete: bool| {
        let mut page = Page::new(&plain, room);
        (page.ordered, page.complete) = (ordered, complete);
        run(&mut page, source);
        page
    };
    let mut page = spell(Room::ALL, budget.is_none());
    if let Some(budget) = budget {
        let cost = tokens::count(&page.text());
        if cost > budget + OVER {
            let known = cost - spell(Room::new(budget, cost), false).open().min(cost);
            let room = Room::new(budget, known);
            let cut = spell(room, false);
            if room.is_limited() && tokens::count(&cut.text()) + CUT < cost {
                page = cut;
            }
        }
        let open = page.open();
        let done = tokens::count(&page.text()).saturating_sub(open);
        if done + open > MOST {
            excerpt::shorten(&mut page, MOST.saturating_sub(done).max(MOST / 4));
        }
    }
    let mut text = noise::shorten_rulers(&page.text());
    if !page.left_out.is_empty() && tokens::count(&text) + WORTH > before {
        page = spell(Room::ALL, true);
        text = noise::shorten_rulers(&page.text());
    }
    let after = tokens::count(&text);
    (after < before).then_some(Short { text, left_out: page.left_out, before, after })
}

/// What a program announces in the first line of a block comes first, what is
/// only a likeness between lines comes last.
fn run(page: &mut Page, source: Source) {
    if source == Source::None {
        json::shorten(page);
        html::shorten(page);
    }
    diff::shorten(page);
    checks::count_passed(page);
    failures::shorten(page);
    failures::gather_summary(page);
    messages::gather(page);
    noise::count_steps(page);
    // The rest could be the text of a file.
    if source != Source::None {
        return;
    }
    listing::name_columns_once(page);
    listing::shorten_history(page);
    listing::shorten_blame(page);
    columns::shorten(page);
    tree::indent(page);
    search::renumber(page);
    search::group(page);
    paths::group(page);
    log::count_routine(page);
    noise::count_repeats(page);
    noise::refer_back(page);
    noise::cut_lines(page);
    noise::count_alike(page);
}
