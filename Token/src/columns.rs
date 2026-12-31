//! Tables that programs print: columns lined up with spaces, as from
//! `docker ps` or `ps`, drawn with bars, as from `psql`, or parted by commas.

use crate::form::is_log;
use crate::page::{Line, Page, Step, run};
use crate::table::{Place, Table};
use crate::tokens;

/// Rows without the head.
const MIN: usize = 5;
/// Requests of a web server. Fewer are a look at how the lines of its log are written.
const REQUESTS: usize = 8;
/// Rows of a CSV file before it is taken for one.
const RECORDS: usize = 30;

pub fn shorten(page: &mut Page) {
    let long = page.long || page.room.is_limited();
    // Values parted by commas are as short as they can be.
    let limited = page.room.is_limited();
    spell_all(page, |lines| bars(lines, long).or_else(|| aligned(lines)).or_else(|| if limited { commas(lines) } else { None }));
}

/// The requests that a web server has written down.
pub fn shorten_requests(page: &mut Page) {
    spell_all(page, requests);
}

fn spell_all(page: &mut Page, find: impl Fn(&[Line]) -> Option<(Table, usize)>) {
    let room = page.room;
    page.each(|lines| {
        let Some((table, count)) = find(lines) else { return Step::Skip(1) };
        let whole = table.spell(usize::MAX);
        let limit = room.of(tokens::count(&whole.text));
        let short = if limit == usize::MAX { whole } else { table.spell(limit) };
        Step::Arrange(count, short.printed_as(lines[count - 1].text))
    });
}

/// `a | b` with a line of dashes under the head. Markdown has bars at the ends
/// too. A document is cut by its lines, not table by table.
fn bars(lines: &[Line], long: bool) -> Option<(Table, usize)> {
    let rule = lines.get(1)?.text;
    if !lines[0].text.contains('|')
        || long && rule.starts_with('|')
        || rule.len() < 3
        || !rule.contains(['|', '+'])
        || !rule.contains("--")
        || !rule.bytes().all(|byte| b"|+-: ".contains(&byte))
    {
        return None;
    }
    let split = |line: &str| -> Vec<String> {
        let line = line.trim();
        let line = line.strip_prefix('|').unwrap_or(line);
        line.strip_suffix('|').unwrap_or(line).split('|').map(|cell| cell.trim().to_owned()).collect()
    };
    let columns = split(lines[0].text);
    let count = run(&lines[2..], |line| line.contains('|') && split(line).len() == columns.len());
    (count >= MIN && columns.len() > 1)
        .then(|| (named("", lines[2].number, columns, lines[2..2 + count].iter().map(|line| split(line.text)).collect()), count + 2))
}

/// Columns are where some line has a letter, and what parts them is blank in
/// every line. The last column may be of any length.
fn aligned(lines: &[Line]) -> Option<(Table, usize)> {
    let head = lines[0].text;
    // The head names the columns in words of their own, most often in capitals.
    if head.starts_with(' ') && !head.trim_start().starts_with(|first: char| first.is_ascii_uppercase()) || !is_head(head) || is_log(head) {
        return None;
    }
    let width = head.trim_end().len();
    let mut blank = vec![true; width];
    let mut count = 0;
    for line in lines {
        let bytes = line.text.as_bytes();
        // Positions are only right where each letter is one byte. A line much
        // shorter than the head is no row.
        if line.text.trim_end().len() * 2 < width || !line.text.is_ascii() || bytes.contains(&b'\t') {
            break;
        }
        let mut next = blank.clone();
        for (at, free) in next.iter_mut().enumerate() {
            *free &= bytes.get(at).is_none_or(|byte| *byte == b' ');
        }
        // A line that is no row fills the gaps between the columns.
        if starts(&next).len() < 3 || (count > 0 && starts(&next).len() * 3 < starts(&blank).len() * 2) {
            break;
        }
        blank = next;
        count += 1;
    }
    let part = |line: &str, start: usize, end: usize| line.get(start..end.min(line.len())).unwrap_or("").trim().to_owned();
    // A column begins where the head has a name for it and some row a value.
    // Other gaps are spaces within a name or a value.
    let mut starts = starts(&blank);
    for index in (1..starts.len()).rev() {
        let (start, end) = (starts[index], starts.get(index + 1).copied().unwrap_or(usize::MAX));
        if part(head, start, end).is_empty() || lines[1..count].iter().all(|line| part(line.text, start, end).is_empty()) {
            starts.remove(index);
        }
    }
    let split = |line: &str| -> Vec<String> {
        let ends = starts.iter().skip(1).copied().chain([usize::MAX]);
        starts.iter().zip(ends).map(|(start, end)| part(line, *start, end)).collect()
    };
    let columns = split(head);
    if count <= MIN || columns.len() < 3 || columns.iter().any(|name| name.is_empty() || name.contains("  ")) {
        return None;
    }
    let rows: Vec<Vec<String>> = lines[1..count].iter().map(|line| split(line.text)).collect();
    // Most cells of a table are filled.
    let filled = rows.iter().flatten().filter(|cell| !cell.is_empty()).count();
    (filled * 10 >= rows.len() * columns.len() * 7).then(|| (named("", lines[1].number, columns, rows), count))
}

/// Where the columns start, given the positions that are blank in every line.
fn starts(blank: &[bool]) -> Vec<usize> {
    (0..blank.len()).filter(|&at| !blank[at] && (at == 0 || blank[at - 1])).collect()
}

fn is_head(line: &str) -> bool {
    let words: Vec<&str> = line.split_whitespace().collect();
    let capital = |word: &&&str| word.starts_with(|first: char| first.is_ascii_uppercase() || first == '%');
    words.len() >= 3 && words.iter().filter(capital).count() * 3 >= words.len() * 2 && !line.trim_end().ends_with(['.', ':', ';', '{', ')', ','])
}

/// What web servers write for each request, in the format they share.
fn requests(lines: &[Line]) -> Option<(Table, usize)> {
    fn cells(line: &str) -> Option<Vec<String>> {
        let (from, rest) = line.split_once(" [")?;
        let (time, rest) = rest.split_once("] \"")?;
        let (request, rest) = rest.split_once("\" ")?;
        let mut words = request.split(' ');
        let (method, path) = (words.next()?, words.next().unwrap_or(""));
        let (status, rest) = rest.split_once(' ')?;
        let mut parts = rest.splitn(2, ' ');
        let bytes = parts.next()?;
        let mut quoted = parts.next().unwrap_or("").split('"').skip(1).step_by(2);
        let who = from.trim_end_matches(" -").trim_end_matches(" -");
        let known = status.len() == 3 && status.bytes().all(|byte| byte.is_ascii_digit()) && time.contains(':');
        let cells = [who, time, method, path, status, bytes, quoted.next().unwrap_or(""), quoted.next().unwrap_or("")];
        known.then(|| cells.map(str::to_owned).to_vec())
    }
    cells(lines[0].text)?;
    let rows: Vec<Vec<String>> = lines.iter().map_while(|line| cells(line.text)).collect();
    let columns = ["from", "time", "method", "path", "status", "bytes", "referrer", "agent"].map(str::to_owned).to_vec();
    let count = rows.len();
    (count >= REQUESTS).then(|| (named("access log", lines[0].number, columns, rows), count))
}

/// Comma separated values.
fn commas(lines: &[Line]) -> Option<(Table, usize)> {
    let head = lines[0].text;
    let cells = head.split(',').count();
    if cells < 3 || head.contains(['"', '(', '{', ';']) {
        return None;
    }
    let count = run(lines, |line| line.split(',').count() == cells && !line.contains('"'));
    // Data has columns of numbers under a head of words.
    let words = head.split(',').all(|name| !name.is_empty() && name.parse::<f64>().is_err() && name.len() < 40);
    let numbers = count > RECORDS && lines[1..count].iter().all(|line| line.text.split(',').any(|cell| cell.trim().parse::<f64>().is_ok()));
    let split = |line: &str| line.split(',').map(|cell| cell.trim().to_owned()).collect::<Vec<_>>();
    (words && numbers).then(|| (named("CSV", lines[1].number, split(head), lines[1..count].iter().map(|line| split(line.text)).collect()), count))
}

/// A table whose cells cannot be mistaken for two.
fn named(kind: &'static str, start: usize, columns: Vec<String>, mut rows: Vec<Vec<String>>) -> Table {
    for cell in rows.iter_mut().flatten() {
        if cell.contains(',') {
            *cell = format!("\"{cell}\"");
        }
    }
    Table { kind, columns, rows, gone: Vec::new(), place: Place::Lines(start) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    #[test]
    fn reads_columns_lined_up_with_spaces() {
        let row = |name: &str, state: &str, age: &str| format!("{name:<14}1/1     {state:<19}0             {age}");
        let mut text = vec![
            "NAME          READY   STATUS             RESTARTS      AGE".to_owned(),
            row("web-1", "Running", "9d"),
            row("web-2", "Running", "12d"),
            "api-1         0/1     CrashLoopBackOff   37 (2m ago)   3d".to_owned(),
        ];
        text.extend((2..12).map(|n| row(&format!("api-{n}"), "Running", "3d")));
        text.push("done".to_owned());
        assert_eq!(
            try_pass(&text.join("\n"), Room::ALL, shorten).0,
            "[13 rows; columns NAME; further columns, unless a row says otherwise: READY=1/1, STATUS=Running, RESTARTS=0, AGE=3d]\nweb-1 AGE=9d\nweb-2 AGE=12d\napi-1 READY=0/1 STATUS=CrashLoopBackOff RESTARTS=\"37 (2m ago)\"\napi-2\napi-3\napi-4\napi-5\napi-6\napi-7\napi-8\napi-9\napi-10\napi-11\ndone"
        );
    }

    #[test]
    fn reads_tables_drawn_with_bars() {
        let rows: Vec<String> = (1..9).map(|n| format!(" {n:>2} | user{n}@example.org        | free     | 2026-01-01 00:00:0{n} | t")).collect();
        let text = format!(
            " id | email                    | plan     | created_at          | active\n----+--------------------------+----------+---------------------+--------\n{}\n(8 rows)",
            rows.join("\n")
        );
        let out = try_pass(&text, Room::ALL, shorten).0;
        assert!(
            out.starts_with("[8 rows; columns id,email,created_at; every created_at starts with \"2026-01-01 \"; further columns, the same in every row: plan=free, active=t]\n1,user1@example.org,00:00:01\n"),
            "{out}"
        );
        assert!(out.ends_with("\n(8 rows)"), "{out}");
    }

    #[test]
    fn reads_what_web_servers_log() {
        let text: Vec<String> = (0..8)
            .map(|n| format!("10.0.0.{n} - - [01/01/2026:00:00:0{n} +0000] \"GET /items/{n} HTTP/1.1\" 200 5{n} \"-\" \"Mozilla/5.0 (X11; Linux)\""))
            .collect();
        let few = text[..7].join("\n");
        assert_eq!(try_pass(&few, Room::ALL, shorten_requests).0, few);
        let out = try_pass(&text.join("\n"), Room::ALL, shorten_requests).0;
        assert!(out.starts_with("[access log, 8 rows; columns from,time,path,bytes; every time starts with 01/01/2026:; further columns, the same in every row: method=GET, status=200, referrer=-, agent=Mozilla/5.0 (X11; Linux)]\n10.0.0.0,00:00:00 +0000,/items/0,50\n"), "{out}");
    }

    #[test]
    fn leaves_prose_and_code_alone() {
        for text in [
            "This Is A Title Of Something\nand here is some text that goes on\nfor a few lines and has no columns\nat all in it even if it is long\nand another line of the same text\nand one more to be sure of it\nthe end",
            "const A = 1\nconst B = 2\nconst C = 3\nconst D = 4\nconst E = 5\nconst F = 6\nconst G = 7",
            &"2026-03-04 04:40:53, Info                  CBS    Scavenge: Starts\n".repeat(20),
            "Usage: x [options]\n  -a, --all      everything\n  -b, --both     two of them\n  -c, --calm     no noise\n  -d, --dry      only say it\n  -e, --even     every second\n  -f, --fast     hurry",
        ] {
            assert_eq!(try_pass(text, Room::ALL, shorten).0, text);
        }
    }
}
