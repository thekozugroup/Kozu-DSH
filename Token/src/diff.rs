//! Diffs: every changed line stays. The four lines that name a file become
//! one, and lock files are only counted.

use crate::page::{self, Line, Page, Spelling, Step, counted};
use crate::paths;

/// Changed lines of a lock file that are still shown.
const WRITTEN: usize = 12;
/// Lines of a file that are worth showing without the rest of it.
const EACH: usize = 12;
/// Files whose changes are not shown that are still named one by one.
const NAMES: usize = 120;

struct File<'a> {
    name: String,
    /// "new", "deleted", "renamed from …", "mode …": what is not in its lines.
    about: Vec<String>,
    lines: Vec<Line<'a>>,
    added: usize,
    removed: usize,
}

pub fn shorten(page: &mut Page) {
    let (room, complete) = (page.room, page.complete);
    page.each(|lines| {
        if !starts(lines) {
            return Step::Skip(1);
        }
        let (files, count) = read(lines);
        Step::Spell(count, room.fit(whole(&files, complete), |items| short(&files, items)))
    });
}

fn starts(lines: &[Line]) -> bool {
    lines[0].text.starts_with("diff --git ")
        || (lines[0].text.starts_with("--- ") && lines.len() > 2 && lines[1].text.starts_with("+++ ") && lines[2].text.starts_with("@@ -"))
}

fn read<'a>(lines: &[Line<'a>]) -> (Vec<File<'a>>, usize) {
    let mut files: Vec<File> = Vec::new();
    let mut at = 0;
    while at < lines.len() && starts(&lines[at..]) {
        let mut file = File { name: String::new(), about: Vec::new(), lines: Vec::new(), added: 0, removed: 0 };
        let mut old = "";
        // The head of a file, up to its first change.
        while let Some(line) = lines.get(at) {
            let text = line.text;
            if let Some(names) = text.strip_prefix("diff --git ") {
                if !file.name.is_empty() {
                    break;
                }
                file.name = names.split_once(" b/").map_or(names, |(_, name)| name).to_owned();
            } else if let Some(name) = text.strip_prefix("--- ") {
                old = bare(name);
            } else if let Some(name) = text.strip_prefix("+++ ") {
                let name = bare(name);
                name.clone_into(&mut file.name);
                if name == "/dev/null" {
                    old.clone_into(&mut file.name);
                } else if old != name && old != "/dev/null" && file.about.is_empty() {
                    file.about.push(format!("was {old}"));
                }
            } else if text.starts_with("new file mode") {
                file.about.push("new".to_owned());
            } else if text.starts_with("deleted file mode") {
                file.about.push("deleted".to_owned());
            } else if let Some(name) = text.strip_prefix("rename from ") {
                file.about.push(format!("renamed from {name}"));
            } else if let Some(name) = text.strip_prefix("copy from ") {
                file.about.push(format!("copied from {name}"));
            } else if text.starts_with("old mode") || text.starts_with("new mode") || text.starts_with("Binary files") || text == "GIT binary patch" {
                file.about.push(text.split(" files ").next().unwrap_or(text).to_owned());
            } else if !["index ", "rename to ", "copy to ", "similarity index ", "dissimilarity index "].iter().any(|start| text.starts_with(start)) {
                break;
            }
            at += 1;
        }
        // Its changes. The head of each says how many lines it has.
        while let Some((mut old, mut new)) = lines.get(at).and_then(|line| sizes(line.text)) {
            file.lines.push(lines[at]);
            at += 1;
            while old + new > 0 {
                let Some(line) = lines.get(at) else { break };
                match line.text.as_bytes().first() {
                    Some(b'+') if new > 0 => {
                        new -= 1;
                        file.added += 1;
                    }
                    Some(b'-') if old > 0 => {
                        old -= 1;
                        file.removed += 1;
                    }
                    // Some programs trim an empty line around a change.
                    Some(b' ') | None if old > 0 && new > 0 => {
                        old -= 1;
                        new -= 1;
                    }
                    Some(b'\\') => {}
                    _ => break,
                }
                file.lines.push(*line);
                at += 1;
            }
            if lines.get(at).is_some_and(|line| line.text.starts_with("\\ No newline")) {
                file.lines.push(lines[at]);
                at += 1;
            }
        }
        files.push(file);
        // git parts the files of some lists with an empty line.
        if lines.get(at).is_some_and(|line| line.text.is_empty()) && lines.get(at + 1).is_some() && starts(&lines[at + 1..]) {
            at += 1;
        }
    }
    (files, at)
}

fn bare(name: &str) -> &str {
    let name = name.split('\t').next().unwrap_or(name);
    name.strip_prefix("a/").or_else(|| name.strip_prefix("b/")).unwrap_or(name)
}

/// The lines before and after that `@@ -1,5 +1,6 @@` announces.
fn sizes(line: &str) -> Option<(usize, usize)> {
    let (old, rest) = line.strip_prefix("@@ -")?.split_once(" +")?;
    let (new, _) = rest.split_once(" @@")?;
    let size = |range: &str| range.split_once(',').map_or(Some(1), |(_, size)| size.parse().ok());
    Some((size(old)?, size(new)?))
}

/// Whether a tool wrote the file, so that reading its changes says little.
fn is_written(name: &str) -> bool {
    let (_, name) = paths::split(name);
    matches!(name, "package-lock.json" | "npm-shrinkwrap.json" | "go.sum" | "bun.lock" | "Package.resolved" | "flake.lock")
        || name.ends_with(".lock")
        || name.ends_with("-lock.yaml")
        || [".min.js", ".min.css", ".map"].iter().any(|end| name.ends_with(end))
}

/// Whether other files say more where there is no room for all: a picture, and
/// what a test found before.
fn is_result(name: &str) -> bool {
    [".snap", ".svg", ".ambr", ".golden"].iter().any(|end| name.ends_with(end)) || name.contains("__snapshots__/")
}

impl File<'_> {
    /// `diff src/a.ts (new)`.
    fn head(&self) -> String {
        let about = if self.about.is_empty() { String::new() } else { format!(" ({})", self.about.join(", ")) };
        format!("diff {}{about}", self.name)
    }

    /// `+3 -1, lines 40-52`, for a file whose changes are not shown.
    fn sum(&self) -> String {
        let place = self.lines.first().zip(self.lines.last()).map_or(String::new(), |(first, last)| format!(", lines {}-{}", first.number, last.number));
        format!("+{} -{}{place}", self.added, self.removed)
    }

    fn is_written(&self) -> bool {
        is_written(&self.name) && self.added + self.removed > WRITTEN
    }

    /// Whether the lines read the same before and after. The signs that end a
    /// line are gone from the output, so this is all that is left of them.
    fn is_same(&self) -> bool {
        let side = |sign: char| self.lines.iter().filter_map(move |line| line.text.strip_prefix(sign));
        self.added > 2 && self.added == self.removed && side('-').eq(side('+'))
    }

    /// Why the changes are not worth showing.
    fn why(&self) -> &'static str {
        if self.is_written() {
            "; written by a tool"
        } else if self.is_same() {
            "; only the line ends changed"
        } else {
            ""
        }
    }
}

/// All changes. Only where something may be left out, those that say nothing
/// are counted.
fn whole(files: &[File], complete: bool) -> Spelling {
    let mut out = Vec::new();
    let mut spelling = Spelling::default();
    for file in files {
        let why = if complete { "" } else { file.why() };
        if why.is_empty() {
            out.push(file.head());
            out.extend(file.lines.iter().map(|line| line.text.to_owned()));
        } else {
            out.push(format!("{}: {} of the full output{why}", file.head(), file.sum()));
            spelling.leave_out(if file.is_written() { "changes to files that a tool wrote" } else { "lines of which only the end changed" });
        }
    }
    spelling.text = out.join("\n");
    spelling
}

/// Up to so many lines of the changes, and where the others are.
fn short(files: &[File], items: usize) -> Spelling {
    let (added, removed) = files.iter().fold((0, 0), |sum, file| (sum.0 + file.added, sum.1 + file.removed));
    let mut out = vec![format!("[{} changed, +{added} -{removed}]", counted(files.len(), "file"))];
    let mut spelling = Spelling::default();
    let sizes: Vec<usize> = files.iter().map(|file| if file.why().is_empty() { near(&file.lines).len() } else { 0 }).collect();
    // Small changes are shown complete, and the large ones share what is left.
    let share = |files: &[usize], room: usize| {
        let each = page::share(files.iter().map(|index| sizes[*index]).collect(), room);
        // With many files, much of the first says more than a little of each.
        if each < EACH { (room / 3).max(EACH) } else { each }
    };
    // Long snapshots come after everything else.
    let (last, first): (Vec<usize>, Vec<usize>) =
        (0..files.len()).filter(|index| sizes[*index] > 0).partition(|index| sizes[*index] > EACH && is_result(&files[*index].name));
    let used: usize = first.iter().map(|index| sizes[*index]).sum();
    let (each, each_last) = (share(&first, items), if used + EACH < items { share(&last, items - used) } else { 0 });
    let (mut shown, mut hidden) = (0, 0);
    let mut listed: Vec<(&str, Vec<String>)> = Vec::new();
    for (index, file) in files.iter().enumerate() {
        let each = if last.contains(&index) { each_last } else { each };
        if !file.lines.is_empty() && (shown >= items || sizes[index] == 0 || each == 0) {
            let (folder, name) = paths::split(&file.name);
            let about = if file.about.is_empty() { String::new() } else { format!(" ({})", file.about.join(", ")) };
            let entry = format!("{name}{about} {}{}", file.sum(), file.why().replace("; ", ", "));
            match listed.last_mut() {
                Some((last, names)) if *last == folder => names.push(entry),
                _ => listed.push((folder, vec![entry])),
            }
            hidden += file.added + file.removed;
            continue;
        }
        out.push(file.head());
        let own = near(&file.lines);
        // A cut has to spare more than it takes to say so.
        let room = if own.len() <= each.saturating_add(4) { usize::MAX } else { each };
        let note = |what: &str, own: &[Line]| {
            let changed = own.iter().filter(|line| line.text.starts_with(['+', '-'])).count();
            let note = format!("[{}, {} of the full output]", counted(changed, what), page::lines(own[0].number, own[own.len() - 1].number));
            (changed, note)
        };
        let (mut at, mut taken) = (0, 0);
        while at < own.len() && taken < room {
            // What a line became says more than what it was.
            let old = own[at..].iter().take_while(|line| line.text.starts_with('-')).count();
            let most = (room / 3).max(8);
            let part = if old > most.saturating_add(4) { most } else { old.max(1) }.min(room - taken);
            out.extend(own[at..at + part].iter().map(|line| line.text.to_owned()));
            taken += part;
            at += part;
            if old > part && taken < room {
                let (changed, note) = note("more removed line", &own[at..at + old - part]);
                hidden += changed;
                out.push(note);
                at += old - part;
            }
        }
        shown += taken;
        if at < own.len() {
            let (changed, note) = note("more changed line", &own[at..]);
            hidden += changed;
            out.push(note);
        }
    }
    if !listed.is_empty() {
        out.push("[changed files that are not shown, with their lines in the full output:]".to_owned());
        let mut left = NAMES.max(items);
        let mut others: Vec<(&str, usize)> = Vec::new();
        for (folder, names) in &listed {
            let folder = if folder.is_empty() { "./" } else { folder };
            let (named, rest) = names.split_at(names.len().min(left));
            left -= named.len();
            if !named.is_empty() {
                out.push(format!("{folder}: {}", named.join("; ")));
            }
            if !rest.is_empty() {
                others.push((folder, rest.len()));
            }
        }
        if !others.is_empty() {
            out.push("[further changed files by folder:]".to_owned());
            out.extend(paths::count_others(&others, NAMES / 4, "file"));
        }
    }
    if hidden > 0 {
        spelling.leave_out(format!("{hidden} of {} changed lines", added + removed));
    }
    spelling.text = out.join("\n");
    spelling
}

/// Changes with only the line next to them instead of three.
fn near<'a>(lines: &[Line<'a>]) -> Vec<Line<'a>> {
    let changed = |index: Option<usize>| index.and_then(|index| lines.get(index)).is_some_and(|line| line.text.starts_with(['+', '-']));
    lines
        .iter()
        .enumerate()
        .filter(|(index, line)| line.text.starts_with(['+', '-', '@', '\\']) || changed(index.checked_sub(1)) || changed(Some(index + 1)))
        .map(|(_, line)| *line)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    const CHANGE: &str = "diff --git a/src/app/one.ts b/src/app/one.ts\nindex 1234567..89abcde 100644\n--- a/src/app/one.ts\n+++ b/src/app/one.ts\n@@ -1,4 +1,4 @@ function one()\n a\n-b \n+b\n c\n d\ndiff --git a/two.md b/two.md\nnew file mode 100644\nindex 0000000..89abcde\n--- /dev/null\n+++ b/two.md\n@@ -0,0 +1,2 @@\n+--- a\n+++ b\n\\ No newline at end of file\n";

    #[test]
    fn hundreds_of_files_are_counted_by_folder() {
        let one = |n: usize| {
            format!(
                "diff --git a/src/p{}/a{n}.ts b/src/p{0}/a{n}.ts\nindex 1..2 100644\n--- a/src/p{0}/a{n}.ts\n+++ b/src/p{0}/a{n}.ts\n@@ -1,2 +1,2 @@\n a\n-old {n}\n+new {n}\n",
                n / 50
            )
        };
        let text: String = (0..500).map(one).collect();
        let (short, left_out) = try_pass(&text, Room::new(4000, 15_000), shorten);
        assert!(short.starts_with("[500 files changed, +500 -500]\ndiff src/p0/a0.ts\n@@ -1,2 +1,2 @@\n a\n-old 0\n+new 0\ndiff src/p0/a1.ts\n"), "{short}");
        assert!(short.contains("; a49.ts +1 -1, lines 397-400\nsrc/p1/: a50.ts +1 -1, lines 405-408; "), "{short}");
        assert!(short.ends_with("\nsrc/p7/: 50 files\nsrc/p8/: 50 files\nsrc/p9/: 50 files\n"), "{short}");
        let (shown, named) = (short.matches("\n+new ").count(), short.matches(" +1 -1, lines ").count());
        let counted: usize = short
            .split("by folder:]")
            .nth(1)
            .expect("a list")
            .lines()
            .filter_map(|line| line.split(": ").nth(1)?.split(' ').next()?.parse::<usize>().ok())
            .sum();
        assert_eq!((counted, left_out), (500 - shown - named, vec![format!("{} of 1000 changed lines", 1000 - shown * 2)]));
    }

    #[test]
    fn keeps_every_changed_line() {
        let (text, left_out) = try_pass(&format!("$ git diff\n{CHANGE}$ done"), Room::ALL, shorten);
        assert_eq!(
            text,
            "$ git diff\ndiff src/app/one.ts\n@@ -1,4 +1,4 @@ function one()\n a\n-b \n+b\n c\n d\ndiff two.md (new)\n@@ -0,0 +1,2 @@\n+--- a\n+++ b\n\\ No newline at end of file\n$ done"
        );
        assert!(left_out.is_empty());
    }

    #[test]
    fn counts_the_changes_of_a_lock_file() {
        let body: Vec<String> = (0..40).map(|n| format!("+    \"part{n}\": \"1.0.{n}\"")).collect();
        let text = format!(
            "diff --git a/package-lock.json b/package-lock.json\nindex 1..2 100644\n--- a/package-lock.json\n+++ b/package-lock.json\n@@ -1,0 +1,40 @@\n{}",
            body.join("\n")
        );
        let (text, left_out) = try_pass(&text, Room::ALL, shorten);
        assert_eq!(text, "diff package-lock.json: +40 -0, lines 5-45 of the full output; written by a tool");
        assert_eq!(left_out.len(), 1);
    }

    fn change(name: &str, lines: usize, old: impl Fn(usize) -> String, new: impl Fn(usize) -> String) -> String {
        let body: Vec<String> = (0..lines).map(|n| format!("-{}", old(n))).chain((0..lines).map(|n| format!("+{}", new(n)))).collect();
        format!("diff --git a/{name} b/{name}\nindex 1..2 100644\n--- a/{name}\n+++ b/{name}\n@@ -1,{lines} +1,{lines} @@\n{}", body.join("\n"))
    }

    #[test]
    fn a_snapshot_shows_its_values() {
        let snap = change("src/__snapshots__/cart.snap", 30, |n| format!("total {n}"), |n| if n == 7 { "NaN 1.50".to_owned() } else { format!("total  {n}") });
        let (short, left_out) = try_pass(&snap, Room::ALL, shorten);
        assert!(short.contains("\n+NaN 1.50\n") && left_out.is_empty(), "{short}");
        // Without room for all, code comes first.
        let code = change("src/cart.ts", 60, |n| format!("old({n})"), |n| format!("new({n})"));
        let (short, _) = try_pass(&format!("{snap}\n{code}"), Room::new(700, 1600), shorten);
        assert!(
            short.contains(" more removed lines, lines ") && short.contains(" of the full output]\n+new(0)\n+new(1)\n") && !short.contains("NaN 1.50"),
            "{short}"
        );
        assert!(short.ends_with("in the full output:]\nsrc/__snapshots__/: cart.snap +30 -30, lines 5-65"), "{short}");
    }

    #[test]
    fn a_small_change_is_complete_beside_a_large_one() {
        let snap = change("src/__snapshots__/cart.snap", 1, |_| "price: 1.50".to_owned(), |_| "price: NaN".to_owned());
        let code = change("src/cart.ts", 300, |n| format!("old({n})"), |n| format!("new({n})"));
        let (short, _) = try_pass(&format!("{code}\n{snap}"), Room::new(700, 5000), shorten);
        assert!(short.contains("\ndiff src/cart.ts\n") && short.contains(" more removed lines, lines "), "{short}");
        assert!(short.ends_with("\ndiff src/__snapshots__/cart.snap\n@@ -1,1 +1,1 @@\n-price: 1.50\n+price: NaN"), "{short}");
    }

    #[test]
    fn lines_that_read_the_same_are_counted() {
        let text = change("src/util.ts", 40, |n| format!("const v{n} = {n}"), |n| format!("const v{n} = {n}"));
        let (short, left_out) = try_pass(&text, Room::ALL, shorten);
        assert_eq!(short, "diff src/util.ts: +40 -40, lines 5-85 of the full output; only the line ends changed");
        assert_eq!(left_out, ["lines of which only the end changed"]);
        let complete = |page: &mut Page| {
            page.complete = true;
            shorten(page);
        };
        assert_eq!(try_pass(&text, Room::ALL, complete).0.lines().count(), 82);
    }

    #[test]
    fn a_copy_is_not_a_new_name() {
        let text = "diff --git a/src/keep.ts b/src/kept.ts\nsimilarity index 100%\nrename from src/keep.ts\nrename to src/kept.ts\ndiff --git a/src/keep.ts b/src/copy.ts\nsimilarity index 97%\ncopy from src/keep.ts\ncopy to src/copy.ts\nindex 1..2 100644\n--- a/src/keep.ts\n+++ b/src/copy.ts\n@@ -1,1 +1,2 @@\n a\n+b";
        let (short, _) = try_pass(text, Room::ALL, shorten);
        assert_eq!(short, "diff src/kept.ts (renamed from src/keep.ts)\ndiff src/copy.ts (copied from src/keep.ts)\n@@ -1,1 +1,2 @@\n a\n+b");
    }

    #[test]
    fn a_long_diff_names_every_file() {
        let one = |n: usize| {
            let body: Vec<String> = (0..60).map(|line| format!("-old {n} {line}\n+new {n} {line}")).collect();
            format!("diff --git a/src/f{n}.rs b/src/f{n}.rs\nindex 1..2 100644\n--- a/src/f{n}.rs\n+++ b/src/f{n}.rs\n@@ -1,60 +1,60 @@\n{}", body.join("\n"))
        };
        let text = (0..9).map(one).collect::<Vec<_>>().join("\n");
        let (short, left_out) = try_pass(&text, Room::new(1000, 8000), shorten);
        assert!(short.starts_with("[9 files changed, +540 -540]\ndiff src/f0.rs\n@@ -1,60 +1,60 @@\n-old 0 0\n"), "{short}");
        assert!(short.contains(" more changed lines, lines "), "{short}");
        assert!(short.contains("f8.rs +60 -60, lines 1005-1125"), "{short}");
        assert!(left_out[0].ends_with(" of 1080 changed lines"), "{left_out:?}");
        // With more room, some of every file.
        let (short, _) = try_pass(&text, Room::new(4000, 8000), shorten);
        assert_eq!(short.matches("\ndiff src/f").count(), 9, "{short}");
    }
}
