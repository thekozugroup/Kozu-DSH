//! Lists of files: one line for each folder instead of one for each file.

use std::borrow::Cow;
use std::collections::HashMap;

use crate::page::{Line, Page, Spelling, Step, counted, run};

const MIN: usize = 6;

pub fn group(page: &mut Page) {
    let (room, ordered) = (page.room, page.ordered);
    page.each(|lines| {
        let count = run(lines, |line| parse(line).is_some());
        let entries: Vec<Entry> = lines[..count].iter().filter_map(|line| parse(line.text)).collect();
        let is_list = count >= MIN && entries.iter().filter(|entry| entry.path.contains('/')).count() * 2 >= count;
        let Some((count, folders)) = (if is_list { Some((count, folders(entries, ordered))) } else { listing(lines) }) else {
            return Step::Skip(count);
        };
        Step::Arrange(count, room.fit(spell(&folders, is_list, usize::MAX), |items| spell(&folders, is_list, items)))
    });
}

/// The files of a commit with the size of their changes. The sum below the list
/// tells it from the text of a file that is printed beside it.
pub fn group_changes(page: &mut Page) {
    let room = page.room;
    page.each(|lines| {
        let count = run(lines, |line| change(line).is_some());
        let sum = lines.get(count).map_or("", |line| line.text.trim_start());
        let is_sum = sum.split_once(" file").is_some_and(|(files, rest)| files.parse::<usize>().is_ok() && rest.contains(" changed, "));
        if count < MIN || !is_sum {
            return Step::Skip(count);
        }
        let folders = folders(lines[..count].iter().filter_map(|line| change(line.text)).collect(), false);
        Step::Arrange(count, room.fit(spell(&folders, true, usize::MAX), |items| spell(&folders, true, items)))
    });
}

/// `src/a.ts | 12 ++--` or `src/{old => new}/b.png | Bin 0 -> 512 bytes`.
fn change(line: &str) -> Option<Entry<'_>> {
    let (path, after) = line.strip_prefix(' ')?.rsplit_once(" | ")?;
    let (path, after) = (path.trim(), after.trim_start());
    let fits = after.starts_with("Bin") || after.split(' ').next().is_some_and(|number| number.parse::<usize>().is_ok());
    (fits && !path.is_empty()).then_some(Entry { before: "", path, after })
}

/// A path with what a program says about it, such as its size.
struct Entry<'a> {
    before: &'a str,
    path: &'a str,
    after: &'a str,
}

impl Entry<'_> {
    fn name(&self) -> &str {
        split(self.path).1
    }

    fn words(&self, name: &str) -> String {
        [self.before, name, self.after].into_iter().filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" ")
    }
}

/// A folder, with a slash at its end, and what is in it.
type Folder<'a> = (Cow<'a, str>, Vec<Entry<'a>>);

fn parse(line: &str) -> Option<Entry<'_>> {
    let text = line.trim();
    if is_path(text) || is_spaced_path(text) {
        return Some(Entry { before: "", path: text, after: "" });
    }
    if text.contains(" | ") {
        return change(line).filter(|entry| is_path(entry.path));
    }
    // git status, in its long form: `modified:   src/a.ts`.
    if let Some((before, path)) = text.split_once(":  ").map(|(before, path)| (before, path.trim_start()))
        && matches!(before, "modified" | "new file" | "deleted")
    {
        return is_path(path).then_some(Entry { before, path, after: "" });
    }
    // wc, du, git status: `12 src/a.ts`, `4.0K<tab>src`, `?? src/b.ts`.
    let (before, path) = text.split_once('\t').or_else(|| text.rsplit_once(' '))?;
    let before = before.trim_end();
    let fits = (is_path(path) || is_spaced_path(path)) && before.len() <= 12 && !before.contains([' ', '\t', '/', '"', '\'', '(', ':']);
    fits.then_some(Entry { before, path, after: "" })
}

/// Letters that are part of code or messages rather than of a path.
const OTHERS: &str = ":;{}<>|\"`*?\\";

/// Some frameworks have folders in parentheses, as in `app/(shop)/page.tsx`,
/// and some data has folders with an equals sign, as in `sales/day=12/a.csv`.
fn is_path(text: &str) -> bool {
    text.contains(['/', '.'])
        && text.len() < 400
        && text.contains(|letter: char| letter.is_alphanumeric())
        && text.split('/').enumerate().all(|(index, part)| {
            !part.contains(|letter: char| match letter {
                '(' | ')' => !part.starts_with('('),
                '=' => index == 0,
                _ => letter.is_whitespace() || ",'".contains(letter) || OTHERS.contains(letter),
            })
        })
}

/// A path with spaces in it, as in `./Application Support/a.json`. It starts
/// like a path, because a sentence can hold a slash as well.
fn is_spaced_path(text: &str) -> bool {
    let (folder, name) = split(text);
    ["/", "./", "../", "~/"].iter().any(|start| text.starts_with(start))
        && text.len() < 400
        && !text.contains(|letter: char| letter == '\t' || OTHERS.contains(letter))
        && !folder.contains("  ")
        && (!name.contains(' ') || is_spaced_name(name))
}

/// `Annual report.pdf`: words before the only dot, and an ending after it.
fn is_spaced_name(name: &str) -> bool {
    let ending = |end: &str| {
        (1..=8).contains(&end.len()) && end.starts_with(|first: char| first.is_ascii_alphabetic()) && end.chars().all(|letter| letter.is_ascii_alphanumeric())
    };
    !name.starts_with(' ') && !name.contains("  ") && name.split_once('.').is_some_and(|(words, end)| !words.is_empty() && ending(end))
}

/// A path as its folder and the name in it. A folder's own name keeps its slash.
/// In `src/{old => new}/a.ts` everything after `src/` is the name.
pub fn split(path: &str) -> (&str, &str) {
    let end = match path.strip_suffix('/').unwrap_or(path) {
        path if path.contains(" => ") => &path[..path.find('{').unwrap_or(0)],
        path => path,
    };
    path.split_at(end.rfind('/').map_or(0, |at| at + 1))
}

/// The entries of each folder. A list that is sorted by time or size has to
/// keep its order, so there a folder can come more than once.
fn folders(entries: Vec<Entry<'_>>, ordered: bool) -> Vec<Folder<'_>> {
    let mut folders: Vec<Folder> = Vec::new();
    let mut places: HashMap<&str, usize> = HashMap::new();
    for entry in entries {
        let (folder, _) = split(entry.path);
        let known = if ordered { folders.len().checked_sub(1).filter(|last| folders[*last].0 == folder) } else { places.get(folder).copied() };
        match known {
            Some(index) => folders[index].1.push(entry),
            None => {
                places.insert(folder, folders.len());
                folders.push((folder.into(), vec![entry]));
            }
        }
    }
    folders
}

/// `ls -R`: the name of each folder, then a line for each name in it.
fn listing<'a>(lines: &[Line<'a>]) -> Option<(usize, Vec<Folder<'a>>)> {
    let is_name = |line: &str| {
        !line.is_empty() && !line.ends_with(':') && (is_spaced_name(line) || !line.contains(|letter: char| letter.is_whitespace() || "\"'".contains(letter)))
    };
    let block = |lines: &[Line<'a>]| -> Option<(Folder<'a>, usize)> {
        let folder = lines.first()?.text.strip_suffix(':')?;
        let count = run(&lines[1..], is_name);
        let ends = lines.get(count + 1).is_none_or(|line| line.text.is_empty());
        if !ends || count == 0 || folder.is_empty() || folder.contains(|letter: char| letter.is_whitespace() || "\"'(){}".contains(letter)) {
            return None;
        }
        let entries = lines[1..=count].iter().map(|line| Entry { before: "", path: line.text, after: "" });
        Some(((format!("{}/", folder.trim_end_matches('/')).into(), entries.collect()), count + 1))
    };
    let mut folders = Vec::new();
    let mut at = 0;
    while let Some((folder, count)) = block(&lines[at..]) {
        folders.push(folder);
        at += count;
        // One empty line parts the folders.
        if block(&lines[(at + 1).min(lines.len())..]).is_none() {
            break;
        }
        at += 1;
    }
    (at.saturating_sub(folders.len() * 2) >= MIN).then_some((at, folders))
}

/// Each folder with the names in it, up to so many names. The others are
/// counted, by folder. What `ls -R` prints looks much the same and explains
/// itself, a list of paths does not.
fn spell(folders: &[Folder], is_list: bool, items: usize) -> Spelling {
    let all: usize = folders.iter().map(|(_, entries)| entries.len()).sum();
    let plain = folders.iter().flat_map(|(_, entries)| entries).all(|entry| entry.before.is_empty() && entry.after.is_empty());
    let mut out = Vec::new();
    let (mut shown, mut hidden) = (0, 0);
    let mut others: Vec<(&str, usize)> = Vec::new();
    for (folder, entries) in folders {
        let label = if folder.is_empty() { "./" } else { folder };
        // One name left out would cost as much as it spares.
        let room = items.saturating_sub(shown);
        let most = room.saturating_add(usize::from(room > 0));
        if entries.len() > most {
            hidden += entries.len();
            if room < 6 {
                others.push((label, entries.len()));
                continue;
            }
            hidden -= room;
        }
        let (first, rest) = entries.split_at(if entries.len() > most { room } else { entries.len() });
        shown += first.len();
        if let [entry] = first {
            out.push(entry.words(&format!("{folder}{}", entry.name())));
        } else {
            let more = if rest.is_empty() { String::new() } else { format!(" … and {} more ({})", rest.len(), kinds(rest)) };
            let words = first.iter().map(|entry| match entry.name() {
                name if name.contains(' ') => entry.words(&format!("\"{name}\"")),
                name => entry.words(name),
            });
            out.push(format!("{label}: {}{more}", words.collect::<Vec<_>>().join(if plain { " " } else { ", " })));
        }
    }
    if !others.is_empty() {
        out.push("[further names by folder:]".to_owned());
        out.extend(count_others(&others, (items / 4).clamp(8, 60), "name"));
    }
    if is_list || hidden > 0 {
        out.insert(0, format!("[{}; each line is a folder and the names in it]", counted(all, "path")));
    }
    let mut spelling = Spelling::whole(&out);
    if hidden > 0 {
        spelling.leave_out(format!("{hidden} of {all} file names"));
    }
    spelling
}

/// `src/app/: 12 names in 3 folders`, in up to so many lines.
pub fn count_others(others: &[(&str, usize)], most: usize, one: &str) -> Vec<String> {
    let line = |(folder, sum, count): &(&str, usize, usize)| {
        format!("{folder}: {}{}", counted(*sum, one), if *count > 1 { format!(" in {count} folders") } else { String::new() })
    };
    gather(others, most).iter().map(line).collect()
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
fn kinds(entries: &[Entry]) -> String {
    let mut kinds: Vec<(&str, usize)> = Vec::new();
    for name in entries.iter().map(Entry::name) {
        let kind = name.rfind('.').filter(|at| *at > 0).map_or("other", |at| &name[at..]);
        match kinds.iter_mut().find(|(known, _)| *known == kind) {
            Some((_, times)) => *times += 1,
            None => kinds.push((kind, 1)),
        }
    }
    kinds.sort_by_key(|(_, times)| std::cmp::Reverse(*times));
    kinds.iter().take(4).map(|(kind, times)| format!("{times} {kind}")).collect::<Vec<_>>().join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};
    use crate::tokens;

    #[test]
    fn a_long_status_names_a_folder_once() {
        let text: Vec<String> =
            (0..12).map(|n| format!("\t{}   packages/client-app/source-files/part-{n}.ts", if n == 7 { "new file:" } else { "modified:" })).collect();
        let short = try_pass(&format!("Changes not staged for commit:\n{}\n\nno changes", text.join("\n")), Room::ALL, group).0;
        assert!(short.starts_with("Changes not staged for commit:\n[12 paths; each line is a folder and the names in it]\npackages/client-app/source-files/: modified part-0.ts, modified part-1.ts, "), "{short}");
        assert!(short.contains(", new file part-7.ts, ") && short.ends_with(", modified part-11.ts\n\nno changes"), "{short}");
    }

    #[test]
    fn names_a_folder_once() {
        let app = ["main.ts", "page.ts", "menu.ts", "list.ts", "deep/one.ts", "other.ts", "more.ts", "last.ts"];
        let app: Vec<String> = app.iter().map(|name| format!("packages/client-app/source-files/user-interface/{name}")).collect();
        let text = format!("$ find\n{}\nREADME.md\npackages/lib/\ndone at last", app.join("\n"));
        assert_eq!(
            try_pass(&text, Room::ALL, group).0,
            "$ find\n[10 paths; each line is a folder and the names in it]\npackages/client-app/source-files/user-interface/: main.ts page.ts menu.ts list.ts other.ts more.ts last.ts\n\
             packages/client-app/source-files/user-interface/deep/one.ts\nREADME.md\npackages/lib/\ndone at last"
        );
        let mut page = Page::new(&text, Room::ALL);
        page.ordered = true;
        group(&mut page);
        assert!(
            page.text().contains("list.ts\npackages/client-app/source-files/user-interface/deep/one.ts\npackages/client-app/source-files/user-interface/: other.ts more.ts last.ts\n"),
            "{}",
            page.text()
        );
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
    fn a_folder_is_never_cut_in_two() {
        let text: Vec<String> = (0..16).map(|n| format!("/home/someone/project/src/part{}/file{n}.rs", n / 8)).collect();
        assert_eq!(
            try_pass(&text.join("\n"), Room::ALL, group).0,
            "[16 paths; each line is a folder and the names in it]\n\
             /home/someone/project/src/part0/: file0.rs file1.rs file2.rs file3.rs file4.rs file5.rs file6.rs file7.rs\n\
             /home/someone/project/src/part1/: file8.rs file9.rs file10.rs file11.rs file12.rs file13.rs file14.rs file15.rs"
        );
    }

    #[test]
    fn keeps_what_stands_beside_a_path() {
        let text: Vec<String> = (1..8).map(|n| format!("  {} packages/client-app/source-files/user-interface/page{n}.ts", n * 11)).collect();
        assert_eq!(
            try_pass(&format!("{}\n  308 total", text.join("\n")), Room::ALL, group).0,
            "[7 paths; each line is a folder and the names in it]\npackages/client-app/source-files/user-interface/: 11 page1.ts, 22 page2.ts, 33 page3.ts, 44 page4.ts, 55 page5.ts, 66 page6.ts, 77 page7.ts\n  308 total"
        );
        let text: Vec<String> = (1..8).map(|n| format!(" packages/client-app/source-files/user-interface/page{n}.ts     |   {n} +-")).collect();
        let out = try_pass(&format!("{}\n 7 files changed", text.join("\n")), Room::ALL, group).0;
        assert!(
            out.ends_with(
                "\npackages/client-app/source-files/user-interface/: page1.ts 1 +-, page2.ts 2 +-, page3.ts 3 +-, page4.ts 4 +-, page5.ts 5 +-, page6.ts 6 +-, page7.ts 7 +-\n 7 files changed"
            ),
            "{out}"
        );
    }

    #[test]
    fn groups_the_files_of_a_commit() {
        let changes = [
            " packages/client-app/source-files/user-interface/a.ts               |  12 ++--",
            " packages/client-app/source-files/user-interface/{old => new}/b.png | Bin 0 -> 512 bytes",
            " packages/client-app/source-files/user-interface/{one.ts => two.ts} |   0",
            " packages/client-app/source-files/user-interface/c.ts               | 100 +++++++",
            " packages/client-app/source-files/user-interface/d.ts               |   2 +-",
            " \"docs/\\303\\274.md\"                         |   2 +-",
            " docs/a.md => notes/b.md                    |   4 ++--",
        ];
        let text = format!("{}\n 7 files changed, 62 insertions(+), 58 deletions(-)\n", changes.join("\n"));
        assert_eq!(
            try_pass(&text, Room::ALL, group_changes).0,
            "[7 paths; each line is a folder and the names in it]\n\
             packages/client-app/source-files/user-interface/: a.ts 12 ++--, \"{old => new}/b.png\" Bin 0 -> 512 bytes, \"{one.ts => two.ts}\" 0, c.ts 100 +++++++, d.ts 2 +-\n\
             \"docs/\\303\\274.md\" 2 +-\ndocs/a.md => notes/b.md 4 ++--\n 7 files changed, 62 insertions(+), 58 deletions(-)\n"
        );
        let table = text.replace(" 7 files changed, 62 insertions(+), 58 deletions(-)", " total | 118");
        assert_eq!(try_pass(&table, Room::ALL, group_changes).0, table);
    }

    #[test]
    fn listings_of_folders_get_a_line_each() {
        let folder = |name: &str| format!("{name}:\n{}\n", (0..30).map(|n| format!("{n}.js")).collect::<Vec<_>>().join("\n"));
        let names = (0..30).map(|n| format!("{n}.js")).collect::<Vec<_>>().join(" ");
        assert_eq!(try_pass(&format!("{}\n{}", folder("lib"), folder("test/support")), Room::ALL, group).0, format!("lib/: {names}\ntest/support/: {names}\n"));
        // Few names are read as fast one below the other.
        let few = "lib:\napplication.js\nexpress.js\nrequest.js\nresponse.js\nutils.js\nview.js\n";
        assert_eq!(try_pass(few, Room::ALL, group).0, few);
    }

    #[test]
    fn a_list_goes_on_after_unusual_names() {
        let text = "./app/(shop)/[id]/page.tsx\n./app/(shop)/layout.tsx\n./data/day=12/a.csv\n./data/day=12/b.csv\n./Documents and Pictures/Reports of 2026/My Files/Annual report.pdf\n./Documents and Pictures/Reports of 2026/My Files/notes.txt\n./Documents and Pictures/Reports of 2026/My Files/plan.txt\n./Documents and Pictures/Reports of 2026/My Files/sums.txt\n./Documents and Pictures/Reports of 2026/My Files/names.txt";
        assert_eq!(
            try_pass(text, Room::ALL, group).0,
            "[9 paths; each line is a folder and the names in it]\n./app/(shop)/[id]/page.tsx\n./app/(shop)/layout.tsx\n./data/day=12/: a.csv b.csv\n./Documents and Pictures/Reports of 2026/My Files/: \"Annual report.pdf\" notes.txt plan.txt sums.txt names.txt"
        );
        for line in [
            "/api/items 200 5ms",
            "/api/items 200 1.5s",
            "./run.sh: not found",
            "./run.sh failed to load a.yaml",
            "f(a/b, c)",
            "PATH=/usr/bin",
            "a sentence/with words.txt",
        ] {
            assert!(!is_path(line) && !is_spaced_path(line), "{line}");
        }
    }

    #[test]
    fn a_very_long_list_becomes_sums() {
        // Each file is alone in its folder, as in a store of packages.
        let paths: Vec<String> = (0..9000).map(|n| format!("./store/part{}/{n:05}/index.js", n / 500)).collect();
        let room = Room::new(1000, 100_000);
        let (text, left_out) = try_pass(&paths.join("\n"), room, group);
        assert!(tokens::count(&text) < 1200, "{text}");
        assert!(text.contains("./store/part9/: 500 names in 500 folders") && text.contains("(other folders): "), "{text}");
        assert!(left_out[0].ends_with(" of 9000 file names"), "{left_out:?}");

        let folders: Vec<String> = (0..300).map(|n| format!("./src/part{n}:\nindex.js\nindex.test.js\ntypes.d.ts\n")).collect();
        let (text, left_out) = try_pass(&folders.join("\n"), Room::new(300, 6000), group);
        assert!(tokens::count(&text) < 500 && text.starts_with("[900 paths;"), "{text}");
        assert!(!left_out.is_empty());
    }

    #[test]
    fn leaves_other_lines_alone() {
        for text in ["e.g. this\na.b\nc.d\ne.f\ng.h\ni.j\nk.l\nhttps://a.b/c d", "Steps:\nfirst do this\nthen that\nand so on\nand on\nand on\nand on\nand on"]
        {
            assert_eq!(try_pass(text, Room::ALL, group).0, text);
        }
    }
}
