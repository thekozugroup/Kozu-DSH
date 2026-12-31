//! What a shell command prints, as far as its words say so.

/// Whether an output holds files that people write. The model may edit what it
/// sees of them, and then it needs every letter as it is in the file.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Source {
    None,
    /// Among the output of other programs.
    Some,
    All,
    /// Of a tool of an MCP server. It may be a page that the model edits next,
    /// so only data gets another spelling.
    Server,
    /// Of the tool that reads files, with a number before every line.
    Numbered,
}

/// Ends of names of files that programs write.
const WRITTEN: [&str; 10] = [".log", ".out", ".csv", ".tsv", ".jsonl", ".ndjson", ".lock", "-lock.json", "-lock.yaml", ".min.js"];
/// Folders of a project that programs write to, and the ends of what they
/// write there. Code from there still gets read as code.
const FOLDERS: [&str; 6] = ["node_modules/", "dist/", "build/", "coverage/", "target/", ".cache/"];
const DATA: [&str; 4] = [".json", ".html", ".xml", ".txt"];
/// Programs that print nothing to speak of.
const QUIET: [&str; 14] = ["cd", "echo", "export", "set", "for", "done", "do", "mkdir", "touch", "sleep", "wait", "true", "printf", "source"];
/// Programs that run another one, such as `docker exec web cat a.json`.
const RUNNERS: [&str; 14] = ["docker", "docker-compose", "podman", "kubectl", "ssh", "sudo", "timeout", "env", "xargs", "nice", "find", "sh", "bash", "zsh"];
/// So many lines are read as they are by whoever asked for that number.
const LINES: usize = 400;

pub fn source(command: &str) -> Source {
    if command.starts_with("mcp__") {
        return Source::Server;
    }
    if command == "read" {
        return Source::Numbered;
    }
    let (mut files, mut others) = (0, 0);
    for step in without_quoted_signs(command).split(['\n', ';', '&']) {
        let mut parts = step.split('|').map(|part| part.split_whitespace().collect::<Vec<_>>());
        let first = parts.next().unwrap_or_default();
        let mut parts: Vec<Vec<&str>> = parts.collect();
        // `git ls-files | xargs cat`: the names come from before.
        let last = parts.iter().rposition(|part| part.first() == Some(&"xargs") && shows_file(part));
        let shows = last.is_some() || shows_file(&first);
        parts.drain(..last.map_or(0, |at| at + 1));
        // What comes after may cut a file, but not change it.
        if shows && parts.iter().all(|part| part.first().is_none_or(|program| matches!(*program, "head" | "tail" | "sed" | "cat" | "nl" | "grep" | "less"))) {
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
    let before = words.iter().take_while(|word| word.contains('=') || matches!(**word, "do" | "then" | "command" | "time")).count();
    let mut words: Vec<&str> = words[before..].iter().map(|word| word.trim_matches(['"', '\''])).collect();
    if words.first().is_some_and(|program| RUNNERS.contains(program)) {
        let inner = words.iter().position(|word| ["cat", "head", "tail", "nl", "sed"].contains(word));
        words.drain(..inner.unwrap_or(0));
    }
    let Some((program, rest)) = words.split_first() else { return false };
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
    let files: Vec<&str> = rest.iter().copied().filter(|word| !word.starts_with('-') && word.contains(['.', '/', '$', '*'])).collect();
    files.is_empty() || !files.iter().all(|path| is_written(path))
}

fn is_written(path: &str) -> bool {
    let path = path.trim_start_matches("./");
    let ends = |all: &[&str]| all.iter().any(|end| path.ends_with(end));
    ends(&WRITTEN) || (ends(&DATA) && FOLDERS.iter().any(|folder| path.starts_with(folder)))
}

/// Whether a file is a log, by its name. What DSH has saved for the model is not.
pub fn is_log(path: &str) -> bool {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    let is_saved = ["dsh-spill-", "dsh-subprocess-"].iter().any(|start| path.contains(start));
    !is_saved && ([".log", ".out", ".jsonl", ".ndjson"].iter().any(|end| name.ends_with(end)) || name.contains(".log.") || path.starts_with("/var/log/"))
}

/// Whether a command shows a JSON file that people write, as in `jq .scripts
/// package.json`. Who edits that file needs its spaces.
pub fn names_json(command: &str) -> bool {
    let words = || command.split(|letter: char| letter.is_whitespace() || "\"'|;&()".contains(letter));
    words().any(|word| matches!(word, "jq" | "json.tool" | "prettier" | "yq" | "fx" | "--showConfig"))
        && words().any(|word| [".json", ".jsonc", ".json5"].iter().any(|end| word.ends_with(end)) && !word.contains("://") && !is_written(word))
}

/// Whether the output comes from a server on this machine.
pub fn is_local(command: &str) -> bool {
    ["localhost", "127.0.0.1", "0.0.0.0", "[::1]"].iter().any(|host| command.contains(host))
}

/// Whether a command says itself how much it prints, as `| tail -80` does.
pub fn is_measured(command: &str) -> bool {
    let number = |word: &str| word.trim_start_matches(|letter: char| !letter.is_ascii_digit()).parse::<usize>().ok();
    let plain = without_quoted_signs(command);
    let words: Vec<&str> = plain.rsplit(['|', ';', '&', '\n']).find(|part| !part.trim().is_empty()).unwrap_or("").split_whitespace().collect();
    if let Some((_, rest)) = words.split_first().filter(|(program, _)| matches!(**program, "head" | "tail")) {
        // Without a number it is ten lines.
        let count = rest.iter().find_map(|word| number(word)).unwrap_or(10);
        let bytes = rest.iter().any(|word| word.starts_with("-c") || word.starts_with("--bytes"));
        return count <= if bytes { LINES * 80 } else { LINES };
    }
    let lower = command.to_ascii_lowercase();
    lower.split(" limit ").skip(1).any(|rest| rest.split(|letter: char| !letter.is_ascii_digit()).next().and_then(number).is_some_and(|count| count <= LINES))
}

/// Whether the order of the lines says something, such as which file is newest.
/// Without a command it may.
pub fn is_sorted(command: &str) -> bool {
    let sorts = |step: &str| {
        let mut words = step.split_whitespace();
        let program = words.next().unwrap_or("");
        let flags = |word: &str| word.starts_with('-') && !word.starts_with("--") && word.contains(['t', 'S', 'X', 'v']);
        program == "sort" || words.any(|word| word.starts_with("--sort") || (program == "ls" && flags(word)))
    };
    command.is_empty() || command.contains("%T") || without_quoted_signs(command).split(['|', ';', '&', '\n', '(']).any(sorts)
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
            "cat scripts/build/index.ts",
            "cat dist/main.js",
            "cat /srv/app/src/build/plan.json",
            "docker exec web cat package.json",
            "kubectl exec web -- cat /etc/app/settings.yaml",
            "ssh box 'cat settings.toml'",
            "git ls-files '*.ts' | xargs cat",
            "find src -name '*.ts' -exec cat {} \\;",
            "sudo cat /etc/hosts",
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
            "docker logs web",
            "find . -name '*.ts'",
            "jq . package.json",
            "git ls-files | xargs wc -l",
        ] {
            assert_eq!(source(command), Source::None, "{command}");
        }
        for command in ["cat package.json; npm test", "ls -la && cat README.md"] {
            assert_eq!(source(command), Source::Some, "{command}");
        }
    }

    #[test]
    fn knows_logs_by_their_names() {
        for path in ["/srv/api.log", "api.out", "data/events.jsonl", "a.ndjson", "/srv/api.log.1", "C:\\logs\\api.log.2026-03-04", "/var/log/syslog"] {
            assert!(is_log(path), "{path}");
        }
        for path in ["/srv/log/index.ts", "src/log.rs", "a.txt", "/srv/api.log/readme.md", "/tmp/dsh-subprocess-7/dsh-subprocess-7-stdout.log", ""] {
            assert!(!is_log(path), "{path}");
        }
    }

    #[test]
    fn knows_who_chose_the_length() {
        for command in ["npm test 2>&1 | tail -80", "git log | head", "ls -t | head -n 20", "head -c 3000 a.log", "psql -c 'select * from a limit 50'"] {
            assert!(is_measured(command), "{command}");
        }
        for command in ["npm test", "cat a.log | tail -5000", "npm test | tail -50; git diff", "git log --head", "psql -c 'select * from a limit 5000'"] {
            assert!(!is_measured(command), "{command}");
        }
    }

    #[test]
    fn knows_who_sorts() {
        for command in ["", "ls -t", "cd app && ls -lat | head", "du -a | sort -n", "find . -printf '%T@ %p\\n'", "rg -l x --sort modified", "echo $(ls -t)"] {
            assert!(is_sorted(command), "{command}");
        }
        for command in ["find . -type f", "ls -la", "git ls-files -t", "rg --files", "grep -rn 'a|sort b' src"] {
            assert!(!is_sorted(command), "{command}");
        }
    }

    #[test]
    fn knows_files_that_are_edited_with_their_spaces() {
        for command in ["jq .scripts package.json", "python -m json.tool 'conf/app.json'", "npx tsc --showConfig -p tsconfig.json"] {
            assert!(names_json(command), "{command}");
        }
        for command in
            ["curl https://a.b/c.json", "gh api repos/a/b", "jq . package-lock.json", "jq . build/report.json", "node -e 'read(\"package.json\")'", ""]
        {
            assert!(!names_json(command), "{command}");
        }
        assert!(is_local("curl -s http://localhost:8080/") && !is_local("curl https://example.org"));
    }
}
