//! What a shell command prints, as far as its words say so.

/// Whether an output holds files that people write. The model may edit what it
/// sees of them, and then it needs every letter as it is in the file.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Source {
    None,
    /// Among the output of other programs.
    Some,
    All,
}

/// Ends of names of files that programs write, and folders they write to.
const WRITTEN: [&str; 10] = [".log", ".out", ".csv", ".tsv", ".jsonl", ".ndjson", ".lock", "-lock.json", "-lock.yaml", ".min.js"];
const FOLDERS: [&str; 6] = ["node_modules/", "dist/", "build/", "coverage/", "target/", ".cache/"];
/// Programs that print nothing to speak of.
const QUIET: [&str; 14] = ["cd", "echo", "export", "set", "for", "done", "do", "mkdir", "touch", "sleep", "wait", "true", "printf", "source"];

pub fn source(command: &str) -> Source {
    let (mut files, mut others) = (0, 0);
    for step in without_quoted_signs(command).split(['\n', ';', '&']) {
        let mut parts = step.split('|').map(|part| part.split_whitespace().collect::<Vec<_>>());
        let first = parts.next().unwrap_or_default();
        // What comes after may cut a file, but not change it.
        if shows_file(&first)
            && parts.all(|part| part.first().is_none_or(|program| matches!(*program, "head" | "tail" | "sed" | "cat" | "nl" | "grep" | "less")))
        {
            files += 1;
        } else if first.first().is_some_and(|program| !QUIET.contains(program)) {
            others += 1;
        }
    }
    match (files, others) {
        (0, _) => Source::None,
        (_, 0) => Source::All,
        _ => Source::Some,
    }
}

fn shows_file(words: &[&str]) -> bool {
    let before = words.iter().take_while(|word| word.contains('=') || matches!(**word, "do" | "then" | "sudo" | "command" | "time")).count();
    let Some((program, rest)) = words[before..].split_first() else { return false };
    let shows = match *program {
        "cat" | "head" | "tail" | "nl" | "bat" | "less" | "more" => true,
        // `sed -n 1,80p`, and `sed s/a/b/`, but not `sed -i`.
        "sed" => !rest.iter().any(|word| word.starts_with("-i") || word.starts_with("--in-place")),
        "awk" => rest.iter().any(|word| word.contains("NR")),
        // `git show main:src/a.ts`.
        "git" => rest.first() == Some(&"show") && rest.iter().any(|word| word.contains(':') && !word.starts_with('-')),
        _ => false,
    };
    // `cat > file` prints nothing.
    if !shows || rest.iter().any(|word| word.starts_with('>') || word.starts_with("1>") || word.contains("<<")) {
        return false;
    }
    let written = |word: &&str| {
        let path = word.trim_matches(['"', '\'']);
        WRITTEN.iter().any(|end| path.ends_with(end)) || FOLDERS.iter().any(|folder| path.contains(folder))
    };
    let files: Vec<&str> = rest.iter().copied().filter(|word| !word.starts_with('-') && word.contains(['.', '/', '$', '*'])).collect();
    files.is_empty() || !files.iter().all(written)
}

/// The command without the signs within quotes that would part it.
fn without_quoted_signs(command: &str) -> String {
    let mut quote = None;
    let plain = |letter: char| {
        match quote {
            None if matches!(letter, '"' | '\'') => quote = Some(letter),
            Some(open) if open == letter => quote = None,
            Some(_) if matches!(letter, '\n' | ';' | '&' | '|') => return '_',
            _ => {}
        }
        letter
    };
    command.chars().map(plain).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_which_commands_show_files_that_people_write() {
        for command in [
            "cat package.json",
            "cd app && cat src/*.ts",
            "sed -n '1,80p' src/a.rs",
            "sed 's/a/b/' a.txt",
            "head -50 README.md",
            "cat a.ts | head -20",
            "git show HEAD~2:src/a.ts",
            "for f in src/*; do cat $f; done",
            "tail -n 20 'a b.py'",
            "awk 'NR>=10 && NR<=20' a.c",
            "echo one; cat one.md",
            "cat index.html",
        ] {
            assert_eq!(source(command), Source::All, "{command}");
        }
        for command in [
            "",
            "npm test",
            "cat server.log",
            "cat package-lock.json | head -300",
            "tail -f \"app.log\"",
            "cat a.json | jq .",
            "git show HEAD~2",
            "rg 'a; cat b' src",
            "cat dist/index.html",
            "sed -i 's/a/b/' src/a.ts; cargo test",
            "cat > a.ts <<'EOF'",
            "curl -s https://a.b/c.json",
            "awk '{print $1}' a.txt",
            "npm test 2>&1 | tail -40",
        ] {
            assert_eq!(source(command), Source::None, "{command}");
        }
        for command in ["cat package.json; npm test", "ls -la && cat README.md"] {
            assert_eq!(source(command), Source::Some, "{command}");
        }
    }
}
