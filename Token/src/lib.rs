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
pub mod file;
pub mod form;
pub mod html;
pub mod json;
pub mod listing;
pub mod log;
pub mod messages;
pub mod noise;
pub mod page;
pub mod paths;
pub mod prefix;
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
    /// How the lines of the output look, where those of the text look different and something is missing.
    pub printed: String,
    /// Estimated tokens before and after.
    pub before: usize,
    pub after: usize,
}

/// What DeepSeek Harness itself would cut a result down to.
const MOST: usize = 12_000;
/// So many times the budget may stay as it is. Whoever misses something has to
/// ask again, and that costs more than a small cut saves.
const ENOUGH: usize = 2;
/// What leaving something out has to save. Whoever needs it after all sends one
/// more request, and that costs more than this.
const CUT: usize = 1000;

/// How far a page goes.
#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Usual,
    /// Nothing at all may be left out.
    Complete,
    /// Every line stays a line.
    Plain,
    /// More than anyone would read, so that lines no pass knows are cut as well.
    Long,
}

/// A shorter spelling of what a command printed, or `None` where there is
/// none. An output that costs more than twice the budget is cut down to about
/// the budget, as far as the passes know its form. Text they do not know is
/// only cut where it is longer than anyone would read. Without a budget
/// nothing at all is left out.
pub fn shorten(output: &str, command: &str, budget: Option<usize>) -> Option<Short> {
    let source = command::source(command);
    if source == Source::All {
        return None;
    }
    let before = tokens::count(output);
    if source == Source::Numbered {
        let text = file::shorten(output)?;
        let after = tokens::count(&text);
        return (after < before).then_some(Short { text, left_out: Vec::new(), printed: String::new(), before, after });
    }
    let plain = clean::clean(output);
    let ordered = command::is_sorted(command);
    let local = command::is_local(command);
    let spell = |[room, trouble]: [Room; 2], mode: Mode| {
        let mut page = Page::new(&plain, room);
        (page.trouble, page.ordered, page.local) = (trouble, ordered, local);
        (page.complete, page.long, page.forms) = (mode == Mode::Complete, mode == Mode::Long, !matches!(mode, Mode::Long | Mode::Plain));
        run(&mut page, source, command);
        page
    };
    let whole = [Room::ALL; 2];
    let (mut page, mut room) = (spell(whole, if budget.is_none() { Mode::Complete } else { Mode::Usual }), whole);
    if let Some(budget) = budget {
        let cost = tokens::count(&page.text());
        // Whoever asks for the last eighty lines has already chosen.
        if cost > (budget * ENOUGH).min(MOST) && !command::is_measured(command) {
            // Rows of values are nothing that a pass could choose from.
            let all = if page.formed { tokens::count(&spell(whole, Mode::Plain).text()) } else { cost };
            let probe = spell([Room::new(budget, all); 2], Mode::Usual);
            let known = all.saturating_sub(probe.open());
            let wrong = probe.wrong.min(known);
            // What went wrong gets its room first.
            let first = wrong.min((budget * 3 / 5).max(budget.saturating_sub(known - wrong)));
            // Reports are measured before lines that repeat are taken out.
            let rooms = [Room::new(budget - first, known - wrong), Room::new(first, probe.wrong)];
            let cut = spell(rooms, Mode::Usual);
            if tokens::count(&cut.text()) + CUT < cost {
                (page, room) = (cut, rooms);
            }
        }
        if tokens::count(&page.text()) > MOST {
            let mut long = spell(room, Mode::Long);
            let done = tokens::count(&long.text()).saturating_sub(long.open());
            excerpt::shorten(&mut long, MOST.saturating_sub(done).max(MOST / 4));
            if !page.formed || tokens::count(&long.text()) + CUT < tokens::count(&page.text()) {
                page = long;
            }
        }
    }
    let mut text = noise::shorten_rulers(&page.text());
    if !page.left_out.is_empty() {
        let complete = spell(whole, Mode::Complete);
        let all = noise::shorten_rulers(&complete.text());
        if tokens::count(&text) + CUT > tokens::count(&all) {
            (page, text) = (complete, all);
        }
    }
    let after = tokens::count(&text);
    (after < before).then_some(Short { text, left_out: page.left_out, printed: page.printed, before, after })
}

/// What a program announces in the first line of a block comes first, what is
/// only a likeness between lines comes last.
fn run(page: &mut Page, source: Source, command: &str) {
    if source == Source::Server {
        json::shorten(page);
        if form::is_mostly_log(page) {
            form::shorten(page);
        }
        return json::shorten_lines(page);
    }
    prefix::name_once(page);
    if source == Source::None {
        if !command::names_json(command) {
            json::shorten(page);
        }
        html::shorten(page);
    }
    diff::shorten(page);
    checks::count_passed(page);
    failures::shorten(page);
    failures::gather_summary(page);
    messages::gather(page);
    messages::gather_by_text(page);
    noise::count_steps(page);
    if source != Source::All {
        paths::group_changes(page);
    }
    // The rest could be the text of a file.
    if source != Source::None {
        return;
    }
    listing::name_columns_once(page);
    listing::shorten_history(page);
    listing::shorten_blame(page);
    columns::shorten(page);
    form::shorten(page);
    if !command::names_json(command) {
        json::shorten_lines(page);
    }
    columns::shorten_requests(page);
    tree::indent(page);
    search::renumber(page);
    search::group(page);
    paths::group(page);
    log::count_routine(page);
    noise::count_repeats(page);
    // What others refer to has to be there.
    if !page.long {
        noise::refer_back(page);
    }
    noise::cut_lines(page);
    noise::count_alike(page);
}
