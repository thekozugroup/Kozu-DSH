//! Records of the same kind: columns are named once, and a value that nearly
//! every row has is said once, for all of them.

use crate::json::is_code;
use crate::log::is_telling;
use crate::noise::is_prose;
use crate::page::{Spelling, clip, counted, lines};
use crate::tokens;

/// A column with more values than this is not worth counting them.
const VALUES: usize = 24;
/// Tokens of a cell in a column that stays when there is little room.
const CHEAP: usize = 14;
/// Characters of a cell where there is no room for all of it.
const LENGTH: usize = 400;
/// Cells that a reader can still tell apart by their place. Others get the name
/// of their column.
const PLACES: usize = 12;
/// Names of columns that people read, however long their cells are.
const CONTENT: [&str; 32] = [
    "body",
    "message",
    "msg",
    "error",
    "errors",
    "stack",
    "note",
    "notes",
    "title",
    "description",
    "text",
    "comment",
    "comments",
    "user",
    "login",
    "name",
    "reason",
    "summary",
    "detail",
    "details",
    "subject",
    "path",
    "file",
    "line",
    "status",
    "state",
    "content",
    "query",
    "command",
    "output",
    "stderr",
    "cause",
];

/// How much is lost with a column.
#[derive(Clone, Copy, PartialEq, PartialOrd)]
enum Worth {
    /// Checksums, keys and links, which only programs read.
    Code,
    /// Long cells with other data.
    Data,
    Content,
}

pub struct Table {
    /// What the program printed, such as "JSON array". Empty where it is clear.
    pub kind: &'static str,
    pub columns: Vec<String>,
    /// As many cells in each row as there are columns. A row without a value
    /// has an empty cell.
    pub rows: Vec<Vec<String>>,
    /// Columns that are already gone.
    pub gone: Vec<String>,
    /// The line of the first row, where every row is one line of the output.
    pub start: Option<usize>,
}

/// How to say what is in a column.
enum Column {
    /// The same value in every row.
    Same(String),
    /// This value, unless a row says something else.
    Usual(String),
    /// Each row says what stands between the start and the end that all share.
    Own(String, String),
    /// Only the name of the column.
    Hidden,
}

impl Table {
    /// The table within so many tokens. Codes and links go first, then the ends
    /// of long cells, then long data, then rows.
    pub fn spell(&self, room: usize) -> Spelling {
        let fits = |spelling: &Spelling| tokens::count(&spelling.text) <= room;
        let whole = self.view(Worth::Code, usize::MAX, usize::MAX);
        if fits(&whole) {
            return whole;
        }
        for (least, cell) in [(Worth::Data, usize::MAX), (Worth::Data, LENGTH)] {
            let view = self.view(least, cell, usize::MAX);
            if fits(&view) {
                return view;
            }
        }
        let mut view = self.view(Worth::Content, LENGTH, usize::MAX);
        for rows in [1024, 768, 512, 384, 256, 192, 128, 96, 64, 48, 32, 24, 16, 12, 8] {
            if fits(&view) {
                break;
            }
            view = self.view(Worth::Content, LENGTH, rows);
        }
        view
    }

    /// The table with the columns that are worth at least so much, so many
    /// letters of each cell and so many rows.
    fn view(&self, least: Worth, cell: usize, rows: usize) -> Spelling {
        let columns: Vec<Column> = (0..self.columns.len())
            .map(|index| {
                let column = self.column(index);
                let hidden = matches!(column, Column::Own(..) | Column::Usual(_)) && self.worth(index) < least;
                if hidden { Column::Hidden } else { column }
            })
            .collect();
        let total = self.rows.len();
        let mut spelling = Spelling::default();
        let places: Vec<usize> = (0..columns.len()).filter(|index| matches!(columns[*index], Column::Own(..))).take(PLACES).collect();
        let named = |wanted: fn(&Column) -> Option<&String>| -> String {
            // Columns with the same value share it: `a=b=null`.
            let mut values: Vec<(&str, Vec<&str>)> = Vec::new();
            for (name, value) in self.columns.iter().zip(&columns).filter_map(|(name, column)| Some((name, wanted(column)?))) {
                match values.iter_mut().find(|(known, _)| known == value) {
                    Some((_, names)) => names.push(name),
                    None => values.push((value, vec![name])),
                }
            }
            values
                .iter()
                .map(|(value, names)| format!("{}={}", names.join("="), if value.is_empty() { "(none)".to_owned() } else { clip(value, cell) }))
                .collect::<Vec<_>>()
                .join(", ")
        };
        let kind = if self.kind.is_empty() { String::new() } else { format!("{}, ", self.kind) };
        let mut head = format!("[{kind}{total} rows; columns {}", places.iter().map(|index| self.columns[*index].as_str()).collect::<Vec<_>>().join(","));
        if columns.iter().filter(|column| matches!(column, Column::Own(..))).count() > places.len() {
            head += ", then others as name=value";
        }
        let quoted = |part: &str| if part.trim() == part { part.to_owned() } else { format!("\"{part}\"") };
        for (name, column) in self.columns.iter().zip(&columns) {
            match column {
                Column::Own(start, end) if !start.is_empty() && !end.is_empty() => {
                    head += &format!("; every {name} starts with {} and ends with {}", quoted(start), quoted(end))
                }
                Column::Own(start, _) if !start.is_empty() => head += &format!("; every {name} starts with {}", quoted(start)),
                Column::Own(_, end) if !end.is_empty() => head += &format!("; every {name} ends with {}", quoted(end)),
                _ => {}
            }
        }
        let same = named(|column| if let Column::Same(value) = column { Some(value) } else { None });
        if !same.is_empty() {
            head += &format!("; the same in every row: {same}");
        }
        let usual = named(|column| if let Column::Usual(value) = column { Some(value) } else { None });
        if !usual.is_empty() {
            head += &format!("; unless a row says otherwise: {usual}");
        }
        let hidden = self.columns.iter().zip(&columns).filter(|(_, column)| matches!(column, Column::Hidden)).map(|(name, _)| name);
        let hidden = by_prefix(hidden.chain(&self.gone).map(String::as_str));
        if !hidden.is_empty() {
            head += &format!("; not shown: {hidden}");
            spelling.leave_out(format!("the columns {hidden}"));
        }
        if self.rows.iter().any(|row| places.iter().any(|index| row[*index].is_empty())) {
            head += "; an empty cell means no value";
        }
        head.push(']');
        let mut lines = vec![head];
        let kept = self.telling_rows(rows);
        if kept.len() < total {
            lines.extend(self.summary());
            spelling.leave_out(format!("{} of {total} rows", total - kept.len()));
        }
        let mut next = 0;
        for &row in &kept {
            if row > next {
                lines.push(self.gap(next, row));
            }
            next = row + 1;
            let row = &self.rows[row];
            let own = |index: usize| {
                let text = &row[index];
                if let Column::Own(start, end) = &columns[index] { clip(&text[start.len()..text.len() - end.len()], cell) } else { clip(text, cell) }
            };
            if row.iter().zip(&columns).any(|(text, column)| text.len() > cell && !matches!(column, Column::Same(_) | Column::Hidden)) {
                spelling.leave_out("the rest of long cells");
            }
            let mut line = places.iter().map(|index| own(*index)).collect::<Vec<_>>().join(",");
            for (index, column) in columns.iter().enumerate() {
                let text = match column {
                    Column::Own(..) if !places.contains(&index) && !row[index].is_empty() => own(index),
                    Column::Usual(value) if *value != row[index] => own(index),
                    _ => continue,
                };
                // The value ends at the next space.
                let text = if text.is_empty() {
                    "(none)".to_owned()
                } else if text.contains(' ') && !text.starts_with(['"', '{', '[']) {
                    format!("\"{text}\"")
                } else {
                    text
                };
                line += &format!(" {}={text}", self.columns[index]);
            }
            lines.push(line);
        }
        if next < total {
            lines.push(self.gap(next, total));
        }
        spelling.text = lines.join("\n");
        spelling
    }

    /// The rows from one on, up to another, that are missing. A list is counted
    /// from 0, as jq does.
    fn gap(&self, from: usize, to: usize) -> String {
        let place = match self.start {
            Some(start) => format!(": {}", lines(start + from, start + to - 1)),
            None if self.kind == "JSON array" => format!(": .[{from}:{to}]"),
            None => String::new(),
        };
        format!("[{}{place}]", counted(to - from, "more row"))
    }

    fn column(&self, column: usize) -> Column {
        let values = self.values(column);
        let Some(&(value, times)) = values.first() else { return Column::Own(String::new(), String::new()) };
        let total = self.rows.len();
        if times == total && !value.contains('\n') {
            return Column::Same(value.to_owned());
        }
        if value.is_empty() || value.contains('\n') {
            return self.own(column);
        }
        // Saying it once has to save more than naming the column in the other rows costs.
        let name = tokens::count(&self.columns[column]) + 2;
        let saved = times * (tokens::count(value) + 1);
        if values.len() <= VALUES && times * 10 >= total * 8 && saved > (total - times) * name + tokens::count(value) + name {
            return Column::Usual(value.to_owned());
        }
        self.own(column)
    }

    /// A column of times with the day and the zone that all of them share,
    /// where saying them once pays. Any other cell is complete: whoever copies
    /// a path or a name out of a row needs all of it.
    fn own(&self, column: usize) -> Column {
        let cells = || self.rows.iter().map(|row| row[column].as_str());
        let first = cells().next().unwrap_or("");
        let Some(day) = day(first) else { return Column::Own(String::new(), String::new()) };
        let (mut start, mut end, mut shortest) = (first.len(), first.len(), first.len());
        for cell in cells() {
            start = first.bytes().zip(cell.bytes()).take(start).take_while(|(one, other)| one == other).count();
            end = first.bytes().rev().zip(cell.bytes().rev()).take(end).take_while(|(one, other)| one == other).count();
            shortest = shortest.min(cell.len());
        }
        let start = until_clock(&first[..start], day);
        let end = zone(&first[first.len() - end.min(shortest - start.len())..]);
        let pays = |part: &str| {
            let cost = tokens::count(part);
            part.len() > 3 && !part.contains('\n') && self.rows.len() * cost > 2 * (cost + tokens::count(&self.columns[column]) + 12)
        };
        let shared = |part: &str| if pays(part) { part.to_owned() } else { String::new() };
        Column::Own(shared(start), shared(end))
    }

    /// What would be lost without a column.
    fn worth(&self, column: usize) -> Worth {
        let cells = self.rows.iter().step_by(self.rows.len().div_ceil(50)).map(|row| row[column].as_str());
        let cells: Vec<&str> = cells.filter(|cell| !cell.is_empty() && *cell != "null").collect();
        let most = |is: &dyn Fn(&str) -> bool| cells.iter().filter(|cell| is(cell)).count() * 2 > cells.len();
        let full = self.columns[column].as_str();
        let (owner, name) = full.rsplit_once('.').unwrap_or(("", full));
        // The first column says which row it is.
        if column == 0 || cells.is_empty() {
            return Worth::Content;
        }
        let is_link = |cell: &str| ["http://", "https://", "{\"href\":", "git://", "git@"].iter().any(|start| cell.starts_with(start));
        // `user.id` beside `user.login`.
        let named =
            name == "id" && ["login", "name", "title", "key"].iter().any(|other| self.columns.iter().any(|column| *column == format!("{owner}.{other}")));
        if most(&is_code) || most(&is_link) || matches!(name, "node_id" | "gravatar_id" | "etag") || !owner.is_empty() && named {
            return Worth::Code;
        }
        let known = CONTENT.contains(&name.to_ascii_lowercase().as_str()) && !most(&|cell| cell.starts_with(['{', '[']));
        let tokens: usize = cells.iter().map(|cell| tokens::count(cell)).sum();
        // When something happened is short once the day is said for all.
        if known || most(&|cell| day(cell).is_some()) || tokens <= cells.len() * CHEAP || most(&is_prose) { Worth::Content } else { Worth::Data }
    }

    /// The rows to show when there is room for `count`: the first, the last,
    /// and between them those that stand out.
    fn telling_rows(&self, count: usize) -> Vec<usize> {
        let total = self.rows.len();
        if total <= count {
            return (0..total).collect();
        }
        let (last, odd) = (count / 6, count / 3);
        let first = count - last - odd;
        let mut kept: Vec<usize> = (0..first).chain(total - last..total).collect();
        let mut found: Vec<usize> = Vec::new();
        for column in 0..self.columns.len() {
            let values = self.values(column);
            if values.len() > VALUES / 2 {
                continue;
            }
            // The rarest first: it says most.
            for (value, times) in values.into_iter().rev().filter(|(value, times)| times * 20 <= total || is_telling(value)) {
                let rows = (first..total - last).filter(|&row| self.rows[row][column] == value);
                // Some of each, where one alone would take all the room.
                found.extend(rows.take(times.min(odd.div_ceil(3).max(2))));
            }
        }
        for (index, row) in self.rows.iter().enumerate().take(total - last).skip(first) {
            if row.iter().any(|cell| is_telling(cell)) {
                found.push(index);
            }
        }
        let mut seen = std::collections::HashSet::new();
        found.retain(|row| seen.insert(*row));
        found.truncate(odd);
        // Room that nothing stands out for goes to the first rows.
        let more = odd - found.len();
        kept.extend((first..total - last).filter(|row| !seen.contains(row)).take(more));
        kept.extend(found);
        kept.sort_unstable();
        kept
    }

    /// How often each value occurs in a column, most frequent first. It stops
    /// where there are more than a reader could use.
    fn values(&self, column: usize) -> Vec<(&str, usize)> {
        let mut values: Vec<(&str, usize)> = Vec::new();
        for row in &self.rows {
            if values.len() > VALUES * 2 {
                break;
            }
            match values.iter_mut().find(|(value, _)| *value == row[column]) {
                Some((_, times)) => *times += 1,
                None => values.push((&row[column], 1)),
            }
        }
        values.sort_by_key(|(_, times)| std::cmp::Reverse(*times));
        values
    }

    /// What all rows together say about the columns with few values, and the
    /// smallest and largest number in the others.
    fn summary(&self) -> Vec<String> {
        let mut lines = Vec::new();
        for (column, name) in self.columns.iter().enumerate() {
            let values = self.values(column);
            if values.len() < 2 {
                continue;
            }
            let numbers: Option<Vec<f64>> = self.rows.iter().map(|row| row[column].trim_end_matches("ms").parse().ok()).collect();
            if values.len() <= VALUES / 2 && values.len() * 3 <= self.rows.len() {
                let shown = |value: &str| if value.is_empty() { "(none)".to_owned() } else { clip(value, 60) };
                let counts: Vec<String> = values.iter().map(|(value, times)| format!("{} {times}", shown(value))).collect();
                lines.push(format!("rows by {name}: {}", counts.join(", ")));
            } else if let Some(numbers) = numbers {
                let (low, high) = numbers.iter().fold((f64::MAX, f64::MIN), |(low, high), number| (low.min(*number), high.max(*number)));
                lines.push(format!("{name}: {low} to {high}"));
            }
        }
        lines
    }
}

/// Names with those of the same object together: `a,user.{id,url}`.
fn by_prefix<'a>(names: impl Iterator<Item = &'a str>) -> String {
    let mut owners: Vec<(&str, Vec<&str>)> = Vec::new();
    for name in names {
        let (owner, own) = name.rsplit_once('.').unwrap_or(("", name));
        match owners.iter_mut().find(|(known, _)| *known == owner) {
            Some((_, names)) => names.push(own),
            None => owners.push((owner, vec![own])),
        }
    }
    let named = |(owner, names): &(&str, Vec<&str>)| match names[..] {
        _ if owner.is_empty() => names.join(", "),
        [name] => format!("{owner}.{name}"),
        _ => format!("{owner}.{{{}}}", names.join(",")),
    };
    owners.iter().map(named).collect::<Vec<_>>().join(", ")
}

/// How long the day is that a cell starts with: `2026-01-31`, `31/01/2026` or
/// `31/Jan/2026`.
fn day(cell: &str) -> Option<usize> {
    let sign = |at: usize| cell.as_bytes().get(at).is_some_and(|byte| b"-/.".contains(byte));
    let digits = |from: usize, to: usize| cell.as_bytes().get(from..to).is_some_and(|bytes| bytes.iter().all(u8::is_ascii_digit));
    let letters = |from: usize, to: usize| cell.as_bytes().get(from..to).is_some_and(|bytes| bytes.iter().all(u8::is_ascii_alphabetic));
    if digits(0, 4) && sign(4) && digits(5, 7) && sign(7) && digits(8, 10) || digits(0, 2) && sign(2) && digits(3, 5) && sign(5) && digits(6, 10) {
        return Some(10);
    }
    (digits(0, 2) && sign(2) && letters(3, 6) && sign(6) && digits(7, 11)).then_some(11)
}

/// As much of the shared start of times as holds whole parts of the day.
fn until_clock(shared: &str, day: usize) -> &str {
    let end = shared.char_indices().take(day + 1).filter(|(at, letter)| "-/. T".contains(*letter) || *at == day && *letter == ':').last();
    end.map_or("", |(at, letter)| &shared[..at + letter.len_utf8()])
}

/// The time zone in the shared end of times.
fn zone(shared: &str) -> &str {
    let at = shared.find([' ', '+', 'Z']).unwrap_or(shared.len());
    let end = &shared[at..];
    if end.chars().all(|letter| letter.is_ascii_digit() || " +-:ZUTC".contains(letter)) { end } else { "" }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(total: usize, row: impl Fn(usize) -> [String; 4]) -> Table {
        Table {
            kind: "",
            columns: ["id", "state", "kind", "note"].map(str::to_owned).to_vec(),
            rows: (0..total).map(|index| row(index).to_vec()).collect(),
            gone: Vec::new(),
            start: None,
        }
    }

    #[test]
    fn says_shared_and_usual_values_once() {
        let table = table(10, |n| [n.to_string(), if n == 7 { "failed" } else { "ok" }.into(), "tool".into(), format!("line {n}")]);
        assert_eq!(
            table.spell(usize::MAX).text,
            "[10 rows; columns id,note; the same in every row: kind=tool; unless a row says otherwise: state=ok]\n0,line 0\n1,line 1\n2,line 2\n3,line 3\n4,line 4\n5,line 5\n6,line 6\n7,line 7 state=failed\n8,line 8\n9,line 9"
        );
    }

    #[test]
    fn counts_the_rows_it_leaves_out() {
        let table = table(400, |n| [n.to_string(), if n == 217 { "failed" } else { "ok" }.into(), "tool".into(), format!("line {n}")]);
        let short = table.spell(400);
        assert!(tokens::count(&short.text) <= 400, "{}", short.text);
        assert!(short.text.contains("\nid: 0 to 399\nrows by state: ok 399, failed 1\n"), "{}", short.text);
        assert!(short.text.contains(" more rows]\n217,line 217 state=failed\n[1"), "{}", short.text);
        assert!(short.text.ends_with("\n399,line 399"), "{}", short.text);
        let shown = short.text.lines().filter(|line| line.starts_with(|first: char| first.is_ascii_digit())).count();
        assert_eq!(short.left_out, [format!("{} of 400 rows", 400 - shown)]);
        let gaps = |text: &str| text.lines().filter_map(|line| line.strip_prefix('[')?.split_once(" more rows")?.0.parse::<usize>().ok()).sum::<usize>();
        assert_eq!(gaps(&short.text), 400 - shown);
        // Rows that are lines can be read again by their numbers.
        let short = Table { start: Some(3), ..table }.spell(400).text;
        let before = short.lines().position(|line| line.starts_with("217,")).expect("the one that failed") - 1;
        let gap = short.lines().nth(before).expect("a gap");
        assert!(gap.starts_with('[') && gap.ends_with("-219]") && gap.contains(" more rows: lines "), "{gap}");
    }

    #[test]
    fn says_the_day_of_all_times_once() {
        let times =
            table(20, |n| [n.to_string(), format!("2026-01-{:02}T08:00:00+0000", n + 1), format!("/srv/app/part{n}.ts"), format!("user{n}@example.org")]);
        let short = times.spell(usize::MAX);
        assert_eq!(
            short.text.lines().take(3).collect::<Vec<_>>(),
            [
                "[20 rows; columns id,state,kind,note; every state starts with 2026-01- and ends with +0000]",
                // A path that is copied out of a row is complete.
                "0,01T08:00:00,/srv/app/part0.ts,user0@example.org",
                "1,02T08:00:00,/srv/app/part1.ts,user1@example.org",
            ]
        );
        assert!(short.left_out.is_empty());
        let names = table(20, |n| [n.to_string(), format!("cust-{n}"), format!("2026-{n}"), format!("9.{n}")]).spell(usize::MAX);
        assert!(names.text.starts_with("[20 rows; columns id,state,kind,note]\n0,cust-0,"), "{}", names.text);
        // A web server writes the month in letters. The time stays when there is little room.
        let day = |n: usize| [n.to_string(), format!("31/Jan/2026:08:{:02}:{:02} +0000", n / 60, n % 60), format!("/page/{n}"), "200".to_owned()];
        let short = table(200, day).spell(3000).text;
        assert!(short.contains("; every state starts with 31/Jan/2026: and ends with \" +0000\"") && short.contains("\n1,08:00:01,/page/1"), "{short}");
        // The start and the end of a short cell do not overlap.
        let short = table(30, |n| [n.to_string(), if n == 3 { "a/b/a/b/" } else { "a/b/a/b/a/b/" }.into(), format!("k{n}"), "é/漢字/é".repeat(n % 2 + 1)]);
        assert!(short.spell(usize::MAX).text.lines().count() == 31);
    }

    #[test]
    fn what_people_wrote_goes_last() {
        let words = "The total is rounded twice, once per line and once at the end of the order.";
        let columns = ["id", "node_id", "body", "user.id", "user.login", "user.url", "data"];
        let row = |n: usize| {
            let data = format!("{{\"a\":[{n},{n},{n}],\"b\":[{n},{n},{n}],\"c\":[{n},{n},{n}]}}");
            [
                n.to_string(),
                format!("PRRC_kw{n}"),
                format!("{words} ({n})"),
                (n * 7).to_string(),
                format!("dev-{}", n % 3),
                format!("https://example.org/{n}"),
                data,
            ]
        };
        let table = Table {
            kind: "JSON array",
            columns: columns.map(str::to_owned).to_vec(),
            rows: (0..20).map(|index| row(index).to_vec()).collect(),
            gone: Vec::new(),
            start: None,
        };
        let whole = tokens::count(&table.spell(usize::MAX).text);
        let short = table.spell(whole * 9 / 10);
        assert!(short.text.starts_with("[JSON array, 20 rows; columns id,body,user.login,data; not shown: node_id, user.{id,url}]\n0,"), "{}", short.text);
        let short = table.spell(whole / 2);
        assert!(short.text.starts_with("[JSON array, 20 rows; columns id,body,user.login; not shown: node_id, data, user.{id,url}]\n0,"), "{}", short.text);
        assert_eq!(short.text.matches(words).count(), 20);
        let short = table.spell(whole / 4);
        assert!(short.text.contains(words) && short.text.contains(" more rows: .["), "{}", short.text);
    }

    #[test]
    fn many_columns_say_their_names() {
        let columns: Vec<String> = (0..16).map(|n| format!("c{n}")).collect();
        let row = |n: usize| (0..16).map(|column| if column == 15 && n.is_multiple_of(2) { String::new() } else { format!("v{n} {column}") }).collect();
        let table = Table { kind: "", columns, rows: (0..5).map(row).collect(), gone: Vec::new(), start: None };
        let short = table.spell(usize::MAX).text;
        assert!(short.starts_with("[5 rows; columns c0,c1,c2,c3,c4,c5,c6,c7,c8,c9,c10,c11, then others as name=value]\nv0 0,v0 1,"), "{short}");
        assert!(short.contains(",v0 11 c12=\"v0 12\" c13=\"v0 13\" c14=\"v0 14\"\nv1 0,"), "{short}");
        // What is the same everywhere is said once, also that nothing is there.
        let row = |n: usize| [n.to_string(), "null".to_owned(), "null".to_owned(), String::new()].to_vec();
        let table =
            Table { kind: "", columns: ["a", "b", "c", "d"].map(str::to_owned).to_vec(), rows: (0..5).map(row).collect(), gone: Vec::new(), start: None };
        assert_eq!(table.spell(usize::MAX).text, "[5 rows; columns a; the same in every row: b=c=null, d=(none)]\n0\n1\n2\n3\n4");
    }

    #[test]
    fn checksums_go_before_rows() {
        let table = table(60, |n| [format!("part{n}"), format!("sha512-{}{n:02}", "aB3xYz9QkLmN0pRs".repeat(5)), "tool".into(), format!("1.0.{n}")]);
        let short = table.spell(700);
        assert!(short.text.starts_with("[60 rows; columns id,note; the same in every row: kind=tool; not shown: state]\npart0,1.0.0\n"), "{}", short.text);
        assert!(short.text.ends_with("\npart59,1.0.59"), "{}", short.text);
        assert_eq!(short.left_out, ["the columns state"]);
    }
}
