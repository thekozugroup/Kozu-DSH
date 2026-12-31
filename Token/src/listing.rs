//! `ls -l` and `git log`: columns that say the same in every line are named
//! once, and commit ids are as long as git needs them.

use crate::page::{self, Line, Page, Spelling, Step, counted, not_shown, run};

const MIN: usize = 5;
/// Characters of a commit id. git accepts any unique beginning of one.
const ID: usize = 12;

/// One line of `ls -l`.
struct Entry<'a> {
    mode: &'a str,
    owner: String,
    size: &'a str,
    date: String,
    name: &'a str,
}

pub fn name_columns_once(page: &mut Page) {
    let room = page.room;
    page.each(|lines| {
        let count = run(lines, |line| entry(line).is_some());
        if count < MIN {
            return Step::Skip(count);
        }
        let entries: Vec<Entry> = lines[..count].iter().filter_map(|line| entry(line.text)).collect();
        Step::Spell(count, room.fit(spell(&entries, usize::MAX), |items| spell(&entries, items)))
    });
}

fn entry(line: &str) -> Option<Entry<'_>> {
    let bytes = line.as_bytes();
    let mode = bytes.len() > 10 && b"-dlbcps".contains(&bytes[0]) && bytes[1..10].iter().all(|byte| b"rwxsStT-".contains(byte));
    if !mode {
        return None;
    }
    let mut rest = line;
    let mut words = [""; 8];
    for word in &mut words {
        rest = rest.trim_start_matches(' ');
        let end = rest.find(' ')?;
        (*word, rest) = rest.split_at(end);
    }
    let [mode, _, owner, group, size, month, day, time] = words;
    // Devices have two numbers instead of a size.
    if !size.bytes().all(|byte| byte.is_ascii_digit() || byte.is_ascii_uppercase() || byte == b'.') || size.is_empty() {
        return None;
    }
    // With --time-style=long-iso, a date has two parts instead of three.
    let (date, name) = if month.len() == 10 && month.contains('-') {
        (format!("{month} {day}"), line[line.find(time)?..].trim_start())
    } else {
        (format!("{month} {day} {time}"), &rest[1..])
    };
    Some(Entry { mode, owner: format!("{owner} {group}"), size, date, name })
}

/// Up to so many of the lines, more from the start than from the end.
fn spell(entries: &[Entry], items: usize) -> Spelling {
    fn same<'a>(entries: &'a [Entry], part: impl Fn(&'a Entry<'a>) -> &'a str) -> Option<&'a str> {
        let first = part(&entries[0]);
        entries.iter().all(|entry| part(entry) == first).then_some(first)
    }
    let owner = same(entries, |entry| &entry.owner);
    let date = same(entries, |entry| &entry.date);
    let mut columns = vec!["mode"];
    let mut shared = Vec::new();
    for (name, value) in [("owner", owner), ("size", None), ("date", date)] {
        match value {
            Some(value) => shared.push(format!("{name} {value}")),
            None => columns.push(name),
        }
    }
    let shared = if shared.is_empty() { String::new() } else { format!("; all: {}", shared.join(", ")) };
    let mut out = vec![format!("[{} of ls -l: {} name{shared}; without link counts]", counted(entries.len(), "line"), columns.join(" "))];
    let hidden = if entries.len() > items { items - items / 3..entries.len() - items / 3 } else { 0..0 };
    for (index, entry) in entries.iter().enumerate() {
        if hidden.contains(&index) {
            if index == hidden.start {
                out.push(format!("[{} not shown]", counted(hidden.len(), "more line")));
            }
            continue;
        }
        let mut words = vec![octal(entry.mode)];
        if owner.is_none() {
            words.push(entry.owner.clone());
        }
        words.push(entry.size.to_owned());
        if date.is_none() {
            words.push(entry.date.clone());
        }
        words.push(entry.name.to_owned());
        out.push(words.join(" "));
    }
    let mut spelling = Spelling::whole(&out);
    if !hidden.is_empty() {
        spelling.leave_out(format!("{} of {} lines of ls -l", hidden.len(), entries.len()));
    }
    spelling
}

/// `drwxr-xr-x` as `d755`. What octal digits cannot say stays as it is.
fn octal(mode: &str) -> String {
    let bits = &mode[1..];
    if mode.len() != 10 || !bits.bytes().all(|byte| b"rwx-".contains(&byte)) {
        return mode.to_owned();
    }
    let digit = |part: &str| part.bytes().zip([4, 2, 1]).filter(|(byte, _)| *byte != b'-').map(|(_, value)| value).sum::<u8>();
    let kind = mode[..1].trim_start_matches('-');
    format!("{kind}{}{}{}", digit(&bits[..3]), digit(&bits[3..6]), digit(&bits[6..]))
}

/// `git log`: the head of a commit in one line instead of three or four. Where
/// there is little room, messages end after their first lines, and the list
/// ends after the first commits.
pub fn shorten_history(page: &mut Page) {
    let room = page.room;
    page.each(|lines| {
        let mut commits = Vec::new();
        let mut count = 0;
        while let Some(((head, message), length)) = commit(&lines[count..]) {
            commits.push((lines[count].number, head, message));
            count += length;
        }
        if commits.is_empty() {
            return Step::Skip(1);
        }
        let spell = |items: usize| {
            let listed = commits.len().min(items);
            let most = (items / listed).max(1);
            let mut cut = false;
            let mut out = Vec::new();
            for (_, head, message) in &commits[..listed] {
                out.push(head.clone());
                // A single line left out would cost as much as it spares.
                let shown = if message.len() <= most.saturating_add(1) { message.len() } else { most };
                out.extend(message[..shown].iter().map(|line| line.text.to_owned()));
                if let (Some(first), Some(last)) = (message.get(shown), message.last()) {
                    cut = true;
                    out.push(not_shown(first.number, last.number));
                }
            }
            let mut spelling = Spelling::whole(&out);
            if cut {
                spelling.leave_out("the rest of long commit messages");
            }
            if let Some((first, ..)) = commits.get(listed) {
                let more = commits.len() - listed;
                spelling.text += &format!("\n[{}, {} of the full output]", counted(more, "more commit"), page::lines(*first, lines[count - 1].number));
                spelling.leave_out(format!("{more} of {} commits", commits.len()));
            }
            spelling
        };
        Step::Spell(count, room.fit(spell(usize::MAX), spell))
    });
}

/// One commit: its head in a line, its message, and how many lines it takes.
fn commit<'a>(lines: &[Line<'a>]) -> Option<((String, Vec<Line<'a>>), usize)> {
    let first = lines.first()?.text;
    let id = first.strip_prefix("commit ")?.split(' ').next().filter(|id| id.len() == 40 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))?;
    let field = |name: &str| lines.iter().skip(1).take(4).find_map(|line| line.text.strip_prefix(name)).map(str::trim);
    let merge = field("Merge:").map_or(String::new(), |ids| format!(" (merge of {ids})"));
    let head = format!("commit {}{}{merge} {} {}", &id[..ID], &first["commit ".len() + id.len()..], field("Author:")?, field("Date:")?);
    let mut at = lines.iter().take(6).position(|line| line.text.starts_with("Date:"))? + 1;
    let mut message = Vec::new();
    while let Some(line) = lines.get(at) {
        let next = lines.get(at + 1).is_some_and(|next| next.text.starts_with("    "));
        match line.text.strip_prefix("    ") {
            Some(text) => message.push(Line { text, ..*line }),
            None if line.text.is_empty() && next => {
                if !message.is_empty() {
                    message.push(*line);
                }
            }
            None => break,
        }
        at += 1;
    }
    // The empty line before the next commit.
    if lines.get(at).is_some_and(|line| line.text.is_empty()) && lines.get(at + 1).is_some_and(|line| line.text.starts_with("commit ")) {
        at += 1;
    }
    Some(((head, message), at))
}

/// `git blame`: a commit is named once for the lines that follow each other.
pub fn shorten_blame(page: &mut Page) {
    // `eaf3318d (Ann Lee 2015-02-18 00:12:28 -0500  12) text`
    fn parse(line: &str) -> Option<(&str, &str, &str)> {
        let (id, rest) = line.split_once(" (")?;
        let bare = id.trim_start_matches('^').split(' ').next()?;
        let (about, text) = rest.split_once(')')?;
        let (about, number) = about.rsplit_once(' ')?;
        let known = bare.len() >= 7
            && bare.bytes().all(|byte| byte.is_ascii_hexdigit())
            && !number.is_empty()
            && number.bytes().all(|byte| byte.is_ascii_digit())
            && about.contains(':');
        known.then(|| (&line[..id.len() + 2 + about.trim_end().len()], number, text.strip_prefix(' ').unwrap_or(text)))
    }
    page.each(|lines| {
        let count = run(lines, |line| parse(line).is_some());
        if count < MIN {
            return Step::Skip(count);
        }
        let mut out = Vec::new();
        let mut last = "";
        for (commit, number, text) in lines[..count].iter().filter_map(|line| parse(line.text)) {
            if commit != last {
                last = commit;
                out.push(format!("{commit})"));
            }
            out.push(format!("{number}:{text}"));
        }
        Step::Spell(count, Spelling::whole(&out))
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    fn pass(text: &str, pass: fn(&mut Page)) -> String {
        try_pass(text, Room::ALL, pass).0
    }

    #[test]
    fn a_listing_names_shared_columns_once() {
        let text = "total 48\ndrwxr-xr-x  4 ann staff  4096 Dec 31 07:58 .agents\n-rw-r--r--  1 ann staff   286 Dec 31 07:58 .editor config\n-rwxr-xr-x  1 ann staff 15259 Dec 31 07:58 run.sh\nlrwxrwxrwx  1 ann staff     7 Dec 31 07:58 bin -> usr/bin\ndrwxrwxrwt 12 ann staff  4096 Dec 31 07:58 tmp\n-rw-r--r--@ 1 ann staff     0 Dec 31 07:58 empty";
        assert_eq!(
            pass(text, name_columns_once),
            "total 48\n[6 lines of ls -l: mode size name; all: owner ann staff, date Dec 31 07:58; without link counts]\nd755 4096 .agents\n644 286 .editor config\n755 15259 run.sh\nl777 7 bin -> usr/bin\ndrwxrwxrwt 4096 tmp\n-rw-r--r--@ 0 empty"
        );
    }

    #[test]
    fn blame_names_a_commit_once() {
        let text = "eaf3318d (Ann Lee  2015-02-18 00:12:28 -0500   8) \neaf3318d (Ann Lee  2015-02-18 00:12:28 -0500   9) a\n^1c74e7e (Bob     2016-02-18 00:12:28 -0500  10)   b (c)\n^1c74e7e (Bob     2016-02-18 00:12:28 -0500  11) d\neaf3318d (Ann Lee  2015-02-18 00:12:28 -0500  12) e";
        assert_eq!(
            pass(text, shorten_blame),
            "eaf3318d (Ann Lee  2015-02-18 00:12:28 -0500)\n8:\n9:a\n^1c74e7e (Bob     2016-02-18 00:12:28 -0500)\n10:  b (c)\n11:d\neaf3318d (Ann Lee  2015-02-18 00:12:28 -0500)\n12:e"
        );
    }

    #[test]
    fn the_head_of_a_commit_gets_one_line() {
        let head = "commit 2b40687138943154feb41dbf378b3c795db54c72 (HEAD -> main)\nMerge: d04a0c1 bfc8f98\nAuthor: Ann <ann@example.org>\nDate:   Tue Dec 29 03:25:14 2026 +0000\n";
        let short = "commit 2b4068713894 (HEAD -> main) (merge of d04a0c1 bfc8f98) Ann <ann@example.org> Tue Dec 29 03:25:14 2026 +0000";
        let line = short;
        let text = format!("{head}\n    fix: it\n\n    And why.\n\n src/a.ts | 2 +-");
        assert_eq!(pass(&text, shorten_history), format!("{short}\nfix: it\n\nAnd why.\n\n src/a.ts | 2 +-"));
        let long = format!("{head}\n    fix: it\n\n{}", "    One more reason for this change.\n".repeat(30));
        let (text, left_out) = try_pass(&[long.clone(), long].join("\n"), Room::new(200, 2000), shorten_history);
        assert_eq!(
            text,
            format!(
                "{short}\nfix: it\n\nOne more reason for this change.\n[lines 9-37 not shown]\n{short}\nfix: it\n\nOne more reason for this change.\n[lines 47-75 not shown]\n"
            )
        );
        assert_eq!(left_out, ["the rest of long commit messages"]);
        // With hundreds of commits, the first ones.
        let text: Vec<String> = (0..400).map(|n| format!("{head}\n    fix: part {n}\n\n    And why.\n    In two lines.\n    Or three.\n")).collect();
        let (short, left_out) = try_pass(&text.join("\n"), Room::new(2000, 40_000), shorten_history);
        assert!(short.starts_with(&format!("{line}\nfix: part 0\n[lines 7-10 not shown]\n{line}\nfix: part 1\n")), "{short}");
        let shown = short.matches("\nfix: part ").count();
        let end = format!("fix: part {}\n[lines {}-{} not shown]\n[{} more commits, lines ", shown - 1, shown * 11 - 4, shown * 11 - 1, 400 - shown);
        assert!(
            shown > 10 && short.contains(&end) && short.trim_end().ends_with(&format!("lines {}-4399 of the full output]", shown * 11 + 1)),
            "{end} {short}"
        );
        assert_eq!(left_out, ["the rest of long commit messages".to_owned(), format!("{} of 400 commits", 400 - shown)]);
    }

    #[test]
    fn of_a_very_long_listing_the_ends_stay() {
        let text: Vec<String> = (0..900).map(|n| format!("-rw-r--r-- 1 ann staff {n} Mar {} 10:{:02} part-{n}.ts", n % 28 + 1, n % 60)).collect();
        let (short, left_out) = try_pass(&text.join("\n"), Room::new(1400, 30_000), name_columns_once);
        assert!(
            short.starts_with("[900 lines of ls -l: mode size date name; all: owner ann staff; without link counts]\n644 0 Mar 1 10:00 part-0.ts\n"),
            "{short}"
        );
        let shown = short.matches(" part-").count();
        let (first, last) = (shown - shown / 3 - 1, 900 - shown / 3);
        let gap = format!(" part-{first}.ts\n[{} more lines not shown]\n644 {last} Mar ", 900 - shown);
        assert!(shown > 20 && short.contains(&gap) && short.ends_with(" part-899.ts"), "{gap} {short}");
        assert_eq!(left_out, [format!("{} of 900 lines of ls -l", 900 - shown)]);
    }
}
