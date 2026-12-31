//! Records of the same kind: columns are named once, and a value that nearly
//! every row has is said once, for all of them.

use crate::json::is_code;
use crate::log::is_telling;
use crate::page::{Spelling, clip, counted, lines};
use crate::tokens;

/// A column with more values than this is not worth counting them.
const VALUES: usize = 24;
/// Tokens of a cell in a column that stays when there is little room.
const CHEAP: usize = 14;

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
    /// The table within so many tokens. First cells get shorter, then columns
    /// go, then rows.
    pub fn spell(&self, room: usize) -> Spelling {
        let columns: Vec<Column> = (0..self.columns.len()).map(|column| self.column(column)).collect();
        let whole = self.view(&columns, usize::MAX, usize::MAX);
        let fits = |spelling: &Spelling| tokens::count(&spelling.text) <= room;
        if fits(&whole) {
            return whole;
        }
        // Codes such as checksums go first, then all columns with long cells.
        let without = |limit: fn(usize, bool) -> bool| -> Vec<Column> {
            let hide = |(index, column): (usize, Column)| {
                let (cost, code) = self.cost(index);
                let cost = cost.saturating_sub(if let Column::Own(start, end) = &column { tokens::count(start) + tokens::count(end) } else { 0 });
                if index > 0 && matches!(column, Column::Own(..) | Column::Usual(_)) && limit(cost, code) { Column::Hidden } else { column }
            };
            (0..self.columns.len()).map(|column| self.column(column)).enumerate().map(hide).collect()
        };
        let most = self.view(&without(|_, code| code), 160, usize::MAX);
        if fits(&most) {
            return most;
        }
        let cheap = without(|cost, code| code || cost > CHEAP);
        let mut view = self.view(&cheap, 80, usize::MAX);
        for rows in [1024, 768, 512, 384, 256, 192, 128, 96, 64, 48, 32, 24, 16, 12, 8] {
            if fits(&view) {
                break;
            }
            view = self.view(&cheap, 80, rows);
        }
        view
    }

    fn view(&self, columns: &[Column], cell: usize, rows: usize) -> Spelling {
        let total = self.rows.len();
        let mut spelling = Spelling::default();
        let named = |wanted: fn(&Column) -> Option<&String>| -> Vec<String> {
            let pairs = self.columns.iter().zip(columns);
            pairs.filter_map(|(name, column)| wanted(column).map(|value| format!("{name}={}", clip(value, cell)))).collect()
        };
        let names = |wanted: fn(&Column) -> bool| -> Vec<&str> {
            self.columns.iter().zip(columns).filter(|(_, column)| wanted(column)).map(|(name, _)| name.as_str()).collect()
        };
        let kind = if self.kind.is_empty() { String::new() } else { format!("{}, ", self.kind) };
        let mut head = format!("[{kind}{total} rows; columns {}", names(|column| matches!(column, Column::Own(..))).join(","));
        let quoted = |part: &str| if part.trim() == part { part.to_owned() } else { format!("\"{part}\"") };
        for (name, column) in self.columns.iter().zip(columns) {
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
            head += &format!("; the same in every row: {}", same.join(", "));
        }
        let usual = named(|column| if let Column::Usual(value) = column { Some(value) } else { None });
        if !usual.is_empty() {
            head += &format!("; unless a row says otherwise: {}", usual.join(", "));
        }
        let mut hidden = names(|column| matches!(column, Column::Hidden));
        hidden.extend(self.gone.iter().map(String::as_str));
        if !hidden.is_empty() {
            head += &format!("; not shown: {}", hidden.join(", "));
            spelling.leave_out(format!("the columns {}", hidden.join(", ")));
        }
        if self.rows.iter().any(|row| row.iter().zip(columns).any(|(cell, column)| matches!(column, Column::Own(..)) && cell.is_empty())) {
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
            let cells = self.rows[row].iter().zip(columns);
            let own = |(text, column): (&String, &Column)| {
                if let Column::Own(start, end) = column { Some(clip(&text[start.len()..text.len() - end.len()], cell)) } else { None }
            };
            if cells.clone().any(|(text, column)| text.len() > cell && !matches!(column, Column::Same(_) | Column::Hidden)) {
                spelling.leave_out("the rest of long cells");
            }
            let own: Vec<String> = cells.clone().filter_map(own).collect();
            let mut line = own.join(",");
            for ((text, column), name) in cells.zip(&self.columns) {
                if let Column::Usual(value) = column
                    && value != text
                {
                    line += &format!(" {name}={}", if text.is_empty() { "(none)".to_owned() } else { clip(text, cell) });
                }
            }
            lines.push(line);
        }
        if next < total {
            lines.push(self.gap(next, total));
        }
        spelling.text = lines.join("\n");
        spelling
    }

    /// The rows from one on, up to another, that are missing.
    fn gap(&self, from: usize, to: usize) -> String {
        let place = self.start.map_or(String::new(), |start| format!(": {}", lines(start + from, start + to - 1)));
        format!("[{}{place}]", counted(to - from, "more row"))
    }

    fn column(&self, column: usize) -> Column {
        let values = self.values(column);
        let Some(&(value, times)) = values.first() else { return Column::Own(String::new(), String::new()) };
        let total = self.rows.len();
        if value.is_empty() || value.contains('\n') {
            return self.own(column);
        }
        if times == total {
            return Column::Same(value.to_owned());
        }
        // Saying it once has to save more than naming the column in the other rows costs.
        let name = tokens::count(&self.columns[column]) + 2;
        let saved = times * (tokens::count(value) + 1);
        if values.len() <= VALUES && times * 10 >= total * 8 && saved > (total - times) * name + tokens::count(value) + name {
            return Column::Usual(value.to_owned());
        }
        self.own(column)
    }

    /// A column with what all its cells start and end with, such as the day of
    /// a time, where saying that once pays.
    fn own(&self, column: usize) -> Column {
        let cells = || self.rows.iter().map(|row| row[column].as_str());
        let first = cells().next().unwrap_or("");
        let (mut start, mut end, mut shortest) = (first.len(), first.len(), first.len());
        for cell in cells() {
            start = first.bytes().zip(cell.bytes()).take(start).take_while(|(one, other)| one == other).count();
            end = first.bytes().rev().zip(cell.bytes().rev()).take(end).take_while(|(one, other)| one == other).count();
            shortest = shortest.min(cell.len());
        }
        // Only of paths and times: what is left of a name or an id could not be
        // searched for. A time of day is never cut in two.
        let shared = &first[..start];
        let folder = shared.rfind('/').map_or("", |at| &shared[..=at]);
        let timed = is_date(first);
        let start = if timed { until_clock(shared) } else { folder };
        let shared = &first[first.len() - end.min(shortest - start.len())..];
        let end = if timed { zone(shared) } else { "" };
        let pays = |part: &str| {
            let cost = tokens::count(part);
            part.len() > 3 && !part.contains('\n') && self.rows.len() * cost > 2 * (cost + tokens::count(&self.columns[column]) + 12)
        };
        let shared = |part: &str| if pays(part) { part.to_owned() } else { String::new() };
        Column::Own(shared(start), shared(end))
    }

    /// The average tokens of a cell, and whether the cells are checksums or keys.
    fn cost(&self, column: usize) -> (usize, bool) {
        let sample: Vec<&str> =
            self.rows.iter().step_by(self.rows.len().div_ceil(50)).map(|row| row[column].as_str()).filter(|cell| !cell.is_empty()).collect();
        if sample.is_empty() {
            return (0, false);
        }
        let code = |cell: &&&str| is_code(cell);
        let tokens: usize = sample.iter().map(|cell| tokens::count(cell)).sum();
        (tokens / sample.len(), sample.iter().filter(code).count() * 2 > sample.len())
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

/// Whether a cell starts with a day: `2026-01-31` or `31/01/2026`.
fn is_date(cell: &str) -> bool {
    let sign = |at: usize| cell.as_bytes().get(at).is_some_and(|byte| b"-/.".contains(byte));
    let digits = |from: usize, to: usize| cell.as_bytes().get(from..to).is_some_and(|bytes| bytes.iter().all(u8::is_ascii_digit));
    digits(0, 4) && sign(4) && digits(5, 7) && sign(7) && digits(8, 10) || digits(0, 2) && sign(2) && sign(5) && digits(6, 10)
}

/// As much of the shared start of times as holds whole parts of the day.
fn until_clock(shared: &str) -> &str {
    let end = shared.char_indices().take(11).filter(|(at, letter)| "-/. T".contains(*letter) || *at == 10 && *letter == ':').last();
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
    fn says_what_all_cells_start_and_end_with_once() {
        let times =
            table(20, |n| [n.to_string(), format!("2026-01-{:02}T08:00:00+0000", n + 1), format!("/srv/app/part{n}.ts"), format!("user{n}@example.org")]);
        let short = times.spell(usize::MAX);
        assert_eq!(
            short.text.lines().take(3).collect::<Vec<_>>(),
            [
                "[20 rows; columns id,state,kind,note; every state starts with 2026-01- and ends with +0000; every kind starts with /srv/app/]",
                "0,01T08:00:00,part0.ts,user0@example.org",
                "1,02T08:00:00,part1.ts,user1@example.org",
            ]
        );
        assert!(short.left_out.is_empty());
        // What is left of a name could not be searched for.
        let names = table(20, |n| [n.to_string(), format!("cust-{n}"), format!("2026-{n}"), format!("9.{n}")]).spell(usize::MAX);
        assert!(names.text.starts_with("[20 rows; columns id,state,kind,note]\n0,cust-0,"), "{}", names.text);
        // The start and the end of a short cell do not overlap.
        let short = table(30, |n| [n.to_string(), if n == 3 { "a/b/a/b/" } else { "a/b/a/b/a/b/" }.into(), format!("k{n}"), "é/漢字/é".repeat(n % 2 + 1)]);
        assert!(short.spell(usize::MAX).text.lines().count() == 31);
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
