//! Diffs: every changed line stays. The four lines that name a file become
//! one, and files that a tool wrote are only counted.

use crate::page::{Line, Page, Spelling, Step, counted};
use crate::paths;

/// Changed lines of a lock file that are still shown.
const WRITTEN: usize = 12;
/// Lines of a file that are worth showing without the rest of it.
const EACH: usize = 12;

struct File<'a> {
    name: String,
    /// "new", "deleted", "renamed from …", "mode …": what is not in its lines.
    about: Vec<String>,
    lines: Vec<Line<'a>>,
    added: usize,
    removed: usize,
}

pub fn shorten(page: &mut Page) {
    let room = page.room;
    page.each(|lines| {
        if !starts(lines) {
            return Step::Skip(1);
        }
        let (files, count) = read(lines);
        Step::Spell(count, room.fit(whole(&files), |items| short(&files, items)))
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
            } else if let Some(name) = text.strip_prefix("rename from ").or_else(|| text.strip_prefix("copy from ")) {
                file.about.push(format!("was {name}"));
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
        || [".min.js", ".min.css", ".map", ".snap", ".svg"].iter().any(|end| name.ends_with(end))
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
}

fn whole(files: &[File]) -> Spelling {
    let mut out = Vec::new();
    let mut written = false;
    for file in files {
        if file.is_written() {
            written = true;
            out.push(format!("{}: {} of the full output; written by a tool", file.head(), file.sum()));
        } else {
            out.push(file.head());
            out.extend(file.lines.iter().map(|line| line.text.to_owned()));
        }
    }
    let mut spelling = Spelling::whole(&out);
    if written {
        spelling.leave_out("changes to files that a tool wrote");
    }
    spelling
}

/// Up to so many lines of the changes, and where the others are.
fn short(files: &[File], items: usize) -> Spelling {
    let (added, removed) = files.iter().fold((0, 0), |sum, file| (sum.0 + file.added, sum.1 + file.removed));
    let mut out = vec![format!("[{} changed, +{added} -{removed}]", counted(files.len(), "file"))];
    let mut spelling = Spelling::default();
    let open = files.iter().filter(|file| !file.is_written() && !file.lines.is_empty()).count();
    // A few lines of every file say more than all lines of the first. With
    // many files it is the other way around.
    let each = if open * EACH <= items { items / open.max(1) } else { (items / 3).max(EACH) };
    let (mut shown, mut hidden) = (0, 0);
    let mut listed: Vec<(&str, Vec<String>)> = Vec::new();
    for file in files {
        if file.is_written() || (shown >= items && !file.lines.is_empty()) {
            let (folder, name) = paths::split(&file.name);
            let about = if file.about.is_empty() { String::new() } else { format!(" ({})", file.about.join(", ")) };
            let entry = format!("{name}{about} {}", file.sum());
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
        let room = if own.len() <= each + 4 { own.len() } else { each };
        out.extend(own[..room].iter().map(|line| line.text.to_owned()));
        shown += room;
        if own.len() > room {
            let missing = own[room..].iter().filter(|line| line.text.starts_with(['+', '-'])).count();
            hidden += missing;
            out.push(format!("[{}, lines {}-{} of the full output]", counted(missing, "more changed line"), own[room].number, own[own.len() - 1].number));
        }
    }
    if !listed.is_empty() {
        out.push("[changed files that are not shown, with their lines in the full output:]".to_owned());
        out.extend(listed.iter().map(|(folder, names)| format!("{}: {}", if folder.is_empty() { "./" } else { folder }, names.join("; "))));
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
