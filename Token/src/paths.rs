//! Lists of files: one line for each folder instead of one for each file.

use std::collections::HashMap;

use crate::page::{Line, Page, Spelling, Step, counted, run};

const MIN: usize = 6;

pub fn group(page: &mut Page) {
    let (room, ordered) = (page.room, page.ordered);
    page.each(|lines| {
        let count = run(lines, |line| parse(line).is_some());
        let entries: Vec<Entry> = lines[..count].iter().filter_map(|line| parse(line.text)).collect();
        if count < MIN || entries.iter().filter(|entry| entry.path.contains('/')).count() * 2 < count {
            return folders(lines).unwrap_or(Step::Skip(count));
        }
        Step::Spell(count, room.fit(spell(&entries, ordered, usize::MAX), |items| spell(&entries, ordered, items)))
    });
}

/// A path with what a program says about it, such as its size.
struct Entry<'a> {
    before: &'a str,
    path: &'a str,
    after: &'a str,
}

fn parse(line: &str) -> Option<Entry<'_>> {
    let text = line.trim();
    if is_path(text) {
        return Some(Entry { before: "", path: text, after: "" });
    }
    // git diff --stat: `src/a.ts | 12 ++--`.
    if let Some((path, after)) = text.split_once(" | ") {
        let (path, after) = (path.trim_end(), after.trim_start());
        return (is_path(path) && after.starts_with(|first: char| first.is_ascii_digit() || first == 'B')).then_some(Entry { before: "", path, after });
    }
    // wc, du, git status: `12 src/a.ts`, `4.0K<tab>src`, `?? src/b.ts`.
    let (before, path) = text.rsplit_once([' ', '\t'])?;
    let before = before.trim_end();
    (is_path(path) && before.len() <= 12 && !before.contains([' ', '\t', '/', '"', '\'', '(', ':'])).then_some(Entry { before, path, after: "" })
}

fn is_path(text: &str) -> bool {
    text.contains(['/', '.'])
        && text.len() < 400
        && text.contains(|letter: char| letter.is_alphanumeric())
        && !text.contains(|letter: char| letter.is_whitespace() || ":;,=(){}<>|\"'`*?\\".contains(letter))
}

/// A path as its folder and the name in it. A folder's own name keeps its slash.
pub fn split(path: &str) -> (&str, &str) {
    let end = path.strip_suffix('/').unwrap_or(path);
    path.split_at(end.rfind('/').map_or(0, |at| at + 1))
}

/// The folder all of them are in, or nothing where naming it once saves little.
pub fn common<'a>(paths: impl Iterator<Item = &'a str>) -> &'a str {
    let mut shared: Option<&str> = None;
    for path in paths {
        let (folder, _) = split(path);
        shared = Some(match shared {
            None => folder,
            Some(known) => {
                let same = known.bytes().zip(folder.bytes()).take_while(|(one, other)| one == other).count();
                let end = known.as_bytes()[..same].iter().rposition(|byte| *byte == b'/').map_or(0, |at| at + 1);
                &known[..end]
            }
        });
    }
    shared.filter(|folder| folder.len() >= 12).unwrap_or("")
}

/// Each folder with the names in it, up to so many names. The others are
/// counted, by folder.
fn spell(entries: &[Entry], ordered: bool, items: usize) -> Spelling {
    let root = common(entries.iter().map(|entry| entry.path));
    let plain = entries.iter().all(|entry| entry.before.is_empty() && entry.after.is_empty());
    let mut folders: Vec<(&str, Vec<(&str, &Entry)>)> = Vec::new();
    let mut places: HashMap<&str, usize> = HashMap::new();
    for entry in entries {
        // The list may name the root itself.
        let (folder, name) = split(entry.path.get(root.len()..).filter(|rest| !rest.is_empty()).unwrap_or("./"));
        // A list sorted by time or size has to keep its order.
        let known = if ordered { folders.len().checked_sub(1).filter(|last| folders[*last].0 == folder) } else { places.get(folder).copied() };
        match known {
            Some(index) => folders[index].1.push((name, entry)),
            None => {
                places.insert(folder, folders.len());
                folders.push((folder, vec![(name, entry)]));
            }
        }
    }
    let place = if root.is_empty() { String::new() } else { format!(" in {root}") };
    let mut out = vec![format!("[{}{place}; each line is a folder and the names in it]", counted(entries.len(), "path"))];
    let (mut shown, mut hidden) = (0, 0);
    let mut others: Vec<(&str, usize)> = Vec::new();
    let words = |name: &str, entry: &Entry| [entry.before, name, entry.after].into_iter().filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" ");
    let parting = if plain { " " } else { ", " };
    for (folder, names) in &folders {
        let label = if folder.is_empty() { "./" } else { folder };
        let room = items.saturating_sub(shown);
        if names.len() > room.saturating_add(1) {
            hidden += names.len();
            if room < 6 {
                others.push((label, names.len()));
                continue;
            }
            hidden -= room;
        }
        // One name left out would cost as much as it spares.
        let first = if names.len() > room.saturating_add(1) { &names[..room] } else { &names[..] };
        shown += first.len();
        if let [(name, entry)] = first {
            out.push(words(&format!("{folder}{name}"), entry));
        } else {
            let more = if first.len() < names.len() {
                format!(" … and {} more ({})", names.len() - first.len(), kinds(&names[first.len()..]))
            } else {
                String::new()
            };
            let names: Vec<String> = first.iter().map(|(name, entry)| words(name, entry)).collect();
            out.push(format!("{label}: {}{more}", names.join(parting)));
        }
    }
    if !others.is_empty() {
        out.push("[further names by folder:]".to_owned());
        let gathered = gather(&others, (items / 4).clamp(8, 60));
        out.extend(gathered.iter().map(|(folder, names, count)| {
            format!("{folder}: {}{}", counted(*names, "name"), if *count > 1 { format!(" in {count} folders") } else { String::new() })
        }));
    }
    let mut spelling = Spelling::whole(&out);
    if hidden > 0 {
        spelling.leave_out(format!("{hidden} of {} file names", entries.len()));
    }
    spelling
}

/// Sums up numbers for folders, under higher folders where there would be too
/// many: the folder, the sum, and how many folders it stands for.
pub fn gather<'a>(folders: &[(&'a str, usize)], most: usize) -> Vec<(&'a str, usize, usize)> {
    let sums = |depth: usize| {
        let mut sums: Vec<(&str, usize, usize)> = Vec::new();
        let mut places: HashMap<&str, usize> = HashMap::new();
        for (folder, number) in folders {
            let end = folder.match_indices('/').nth(depth - 1).map_or(folder.len(), |(at, _)| at + 1);
            let index = *places.entry(&folder[..end]).or_insert(sums.len());
            if index == sums.len() {
                sums.push((&folder[..end], 0, 0));
            }
            sums[index].1 += number;
            sums[index].2 += 1;
        }
        sums
    };
    let mut depth = (1..=8).rev().find(|depth| sums(*depth).len() <= most).unwrap_or(1);
    let mut found = sums(depth);
    // Two or three sums say little. Then the largest of the level below.
    if found.len() < 4 && depth < 8 {
        depth += 1;
        found = sums(depth);
        if found.len() > most {
            found.sort_by_key(|(_, number, _)| std::cmp::Reverse(*number));
            let rest = found.split_off(most.max(2) - 1);
            found.push(("(other folders)", rest.iter().map(|(_, number, _)| number).sum(), rest.iter().map(|(_, _, count)| count).sum()));
        }
    }
    found
}

/// How many names end in what, such as "12 .ts, 3 .md".
fn kinds(names: &[(&str, &Entry)]) -> String {
    let mut kinds: Vec<(&str, usize)> = Vec::new();
    for (name, _) in names {
        let kind = name.rfind('.').filter(|at| *at > 0).map_or("other", |at| &name[at..]);
        match kinds.iter_mut().find(|(known, _)| *known == kind) {
            Some((_, times)) => *times += 1,
            None => kinds.push((kind, 1)),
        }
    }
    kinds.sort_by_key(|(_, times)| std::cmp::Reverse(*times));
    kinds.iter().take(4).map(|(kind, times)| format!("{times} {kind}")).collect::<Vec<_>>().join(", ")
}

/// `ls` of several folders: the name of each, then a line for each name in it.
fn folders(lines: &[Line]) -> Option<Step> {
    let block = |lines: &[Line]| -> Option<(String, usize)> {
        let folder = lines.first()?.text.strip_suffix(':')?;
        let count = run(&lines[1..], |line| {
            !line.is_empty() && !line.ends_with(':') && !line.contains(|letter: char| letter.is_whitespace() || "\"'".contains(letter))
        });
        let ends = lines.get(count + 1).is_none_or(|line| line.text.is_empty());
        if !ends || count == 0 || folder.is_empty() || folder.contains(|letter: char| letter.is_whitespace() || "\"'(){}".contains(letter)) {
            return None;
        }
        let names: Vec<&str> = lines[1..=count].iter().map(|line| line.text).collect();
        Some((format!("{folder}: {}", names.join(" ")), count + 1))
    };
    let mut out = Vec::new();
    let mut at = 0;
    while let Some((line, count)) = block(&lines[at..]) {
        out.push(line);
        at += count;
        // One empty line parts the folders.
        if block(&lines[(at + 1).min(lines.len())..]).is_none() {
            break;
        }
        at += 1;
    }
    let names = at.saturating_sub(out.len() * 2);
    (names >= MIN).then(|| Step::Spell(at, Spelling::whole(&out)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    #[test]
    fn names_a_folder_once() {
        let app = ["main.ts", "page.ts", "menu.ts", "list.ts", "deep/one.ts", "other.ts", "more.ts", "last.ts"];
        let app: Vec<String> = app.iter().map(|name| format!("packages/client/app/{name}")).collect();
        let text = format!("$ find\n{}\nREADME.md\npackages/lib/\ndone at last", app.join("\n"));
        assert_eq!(
            try_pass(&text, Room::ALL, group).0,
            "$ find\n[10 paths; each line is a folder and the names in it]\npackages/client/app/: main.ts page.ts menu.ts list.ts other.ts more.ts last.ts\n\
             packages/client/app/deep/one.ts\nREADME.md\npackages/lib/\ndone at last"
        );
        let mut page = Page::new(&text, Room::ALL);
        page.ordered = true;
        group(&mut page);
        assert!(page.text().contains("list.ts\npackages/client/app/deep/one.ts\npackages/client/app/: other.ts more.ts last.ts\n"), "{}", page.text());
    }

    #[test]
    fn sums_up_folders() {
        let names: Vec<String> = (0..40).map(|n| format!("app/part{}/deep{}/", n / 2, n % 2)).collect();
        let folders: Vec<(&str, usize)> = names.iter().map(|name| (name.as_str(), 2)).collect();
        assert_eq!(gather(&folders, 40).len(), 40);
        assert_eq!(gather(&folders, 20)[0], ("app/part0/", 4, 2));
        assert_eq!(gather(&folders, 5)[3..], [("app/part3/", 4, 2), ("(other folders)", 64, 32)]);
    }

    #[test]
    fn a_long_shared_folder_is_named_in_the_first_line() {
        let text: Vec<String> = (0..8).map(|n| format!("/home/someone/project/src/file{n}.rs")).collect();
        let out = try_pass(&text.join("\n"), Room::ALL, group).0;
        assert!(out.starts_with("[8 paths in /home/someone/project/src/; each line"), "{out}");
        assert!(out.ends_with("\n./: file0.rs file1.rs file2.rs file3.rs file4.rs file5.rs file6.rs file7.rs"), "{out}");
    }

    #[test]
    fn keeps_what_stands_beside_a_path() {
        let text: Vec<String> = (1..8).map(|n| format!("  {} src/client/pages/page{n}.ts", n * 11)).collect();
        assert_eq!(
            try_pass(&format!("{}\n  308 total", text.join("\n")), Room::ALL, group).0,
            "[7 paths in src/client/pages/; each line is a folder and the names in it]\n./: 11 page1.ts, 22 page2.ts, 33 page3.ts, 44 page4.ts, 55 page5.ts, 66 page6.ts, 77 page7.ts\n  308 total"
        );
        let text: Vec<String> = (1..8).map(|n| format!(" src/client/pages/page{n}.ts     |   {n} +-")).collect();
        let out = try_pass(&format!("{}\n 7 files changed", text.join("\n")), Room::ALL, group).0;
        assert!(
            out.ends_with("\n./: page1.ts 1 +-, page2.ts 2 +-, page3.ts 3 +-, page4.ts 4 +-, page5.ts 5 +-, page6.ts 6 +-, page7.ts 7 +-\n 7 files changed"),
            "{out}"
        );
    }

    #[test]
    fn listings_of_folders_get_a_line_each() {
        let text = "lib:\napplication.js\nexpress.js\nrequest.js\nresponse.js\nutils.js\nview.js\n\ntest/support:\nenv.js\ntmpl.js\n";
        assert_eq!(
            try_pass(text, Room::ALL, group).0,
            "lib: application.js express.js request.js response.js utils.js view.js\ntest/support: env.js tmpl.js\n"
        );
    }

    #[test]
    fn leaves_other_lines_alone() {
        for text in ["e.g. this\na.b\nc.d\ne.f\ng.h\ni.j\nk.l\nhttps://a.b/c d", "Steps:\nfirst do this\nthen that\nand so on\nand on\nand on\nand on\nand on"]
        {
            assert_eq!(try_pass(text, Room::ALL, group).0, text);
        }
    }
}
