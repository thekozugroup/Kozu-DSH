//! Lines of a log are shown as their values below the form that they share.
//! Whoever knows only that text must be able to write every line again.

use dsh_token::{form, shorten, tokens};

/// Numbers that look random and are the same in every run (xorshift).
struct Numbers(u64);

impl Numbers {
    fn below(&mut self, end: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        usize::try_from(self.0 % end as u64).unwrap_or(0)
    }

    fn pick<'a>(&mut self, all: &[&'a str]) -> &'a str {
        all[self.below(all.len())]
    }
}

/// The values of a row: words, or anything between quotes.
fn values(row: &str) -> Vec<String> {
    let mut values = vec![String::new()];
    let mut letters = row.chars();
    let mut is_quoted = false;
    while let Some(letter) = letters.next() {
        let value = values.last_mut().expect("there is always one");
        match letter {
            ' ' if !is_quoted => {
                values.push(String::new());
                continue;
            }
            '"' if value.is_empty() || is_quoted => is_quoted = !is_quoted,
            _ => {}
        }
        value.push(letter);
        if letter == '\\' && is_quoted {
            value.extend(letters.next());
        }
    }
    values
}

/// Of the first word only what kind of letters it has.
fn look(line: &str) -> String {
    let mut look = String::new();
    for letter in line.split(' ').next().unwrap_or("").chars() {
        let kind = match letter {
            '0'..='9' => '0',
            letter if letter.is_alphanumeric() => 'a',
            letter => letter,
        };
        if !(matches!(kind, '0' | 'a') && look.ends_with(kind)) {
            look.push(kind);
        }
    }
    look
}

/// A line from its form and its row.
fn fill(form: &str, row: &str) -> String {
    let places = |form: &str| (1..).take_while(|place| form.contains(&format!("${place}"))).count();
    let count = places(form);
    let is_open = form.contains(&format!("${count}…"));
    let mut values = values(row);
    if is_open {
        let rest = values.split_off(count - 1).join(" ");
        values.push(rest);
    }
    assert_eq!(values.len(), count, "{form:?} and {row:?}");
    let mut out = String::new();
    let mut rest = form;
    while let Some(at) = rest.find('$') {
        out += &rest[..at];
        rest = &rest[at + 1..];
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        match rest[..digits].parse::<usize>() {
            Ok(place) => out += &values[place - 1],
            // A sign of the line itself.
            Err(_) => out.push('$'),
        }
        rest = &rest[digits..];
        if is_open && out.ends_with(&values[count - 1]) {
            rest = rest.strip_prefix('…').unwrap_or(rest);
        }
    }
    out + rest
}

/// Writes every line again as it was, from what the text itself says.
fn rebuild(short: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut forms: Vec<(char, &str)> = Vec::new();
    // How the rows of the first form look, if they have no letter.
    let mut bare: Option<&str> = None;
    let mut lines = short.split('\n').peekable();
    while let Some(line) = lines.next() {
        if let Some((_, head)) = line.split_once(" lines, short: `").filter(|(count, _)| forms.is_empty() && count.starts_with('[')) {
            let (example, rest) = head.split_once("` stands for line ").expect("an example");
            let first = rest.chars().next().expect("a letter");
            bare = (!example.starts_with(&format!("{first} "))).then_some(example);
            while let Some(line) = lines.peek() {
                let letter = line.chars().next().unwrap_or(' ');
                let Some(form) = line.strip_prefix(&format!("{letter}: ")).filter(|_| forms.last().map_or(letter == first, |(last, _)| *last < letter)) else {
                    break;
                };
                forms.push((letter, form));
                lines.next();
            }
            continue;
        }
        let named = forms.iter().find_map(|(letter, form)| Some((*form, line.strip_prefix(*letter)?.strip_prefix(' ')?)));
        let alike = |example: &&str| {
            let is_open = forms[0].1.contains('…');
            look(example) == look(line) && (is_open || values(example).len() == values(line).len())
        };
        out.push(match (named, bare.filter(alike)) {
            (Some((form, row)), _) => fill(form, row),
            (None, Some(_)) => fill(forms[0].1, line),
            (None, None) => line.to_owned(),
        });
    }
    out
}

/// The lines as a model reads them, or `None` where they stay as they are.
fn write(lines: &[String]) -> Option<String> {
    let texts: Vec<&str> = lines.iter().map(String::as_str).collect();
    let rows = form::rows(&texts)?;
    Some(texts.iter().enumerate().map(|(index, line)| rows.get(&index).map_or(*line, String::as_str)).collect::<Vec<_>>().join("\n"))
}

const DAYS: [&str; 4] = ["2026-03-04T", "2026-03-05T", "2026-03-04 ", "04/Mar/2026:"];
const NAMES: [&str; 6] = ["api", "worker", "postgres", "web-1", "api-2", "Fahrräder"];
const LEVELS: [&str; 5] = ["INFO", "WARN", "ERROR", "debug", "[notice]"];
const TEXTS: [&str; 10] = [
    "GET /api/items/# 200 #ms",
    "GET /api/cart/# 404 #ms",
    "started",
    "user=u# plan=\"plan #\" seats=#",
    "connection from 10.0.#.# port # closed; reason: idle",
    "wrote # buffers (#.#%), sync=#.# s",
    "job #: cache miss, key=item:#",
    "error: 'x#' is not a number (see https://example.org/e/#?a=#)",
    "price $# is too high",
    "Ärger mit Zeile #…",
];
const FREE: [&str; 6] = [
    "watching for file changes",
    "the certificate of the proxy expires soon",
    "A new release is there",
    "retrying in a moment, then giving up",
    "ready",
    "\"quoted\" words and a tab\there",
];
const OTHERS: [&str; 12] = [
    "",
    "    at Object.run (node:internal/runner:12:3)",
    "A line that begins with a letter",
    "B: one more",
    "C 12 13",
    "[left out]",
    "12",
    "12 13 14",
    "Error: no",
    "00:00:01 7",
    "api-1 00:00:01 5",
    "$1 and $2",
];

/// Where an error was raised, as records in JSON have it.
fn trace(file: &str, line: usize) -> String {
    format!(
        "Error: no answer after 3000 ms\\n    at Pool.connect (/srv/node_modules/pg-pool/index.js:45:11)\\n    at async {file} (/srv/src/{file}.js:{line}:18)"
    )
}

/// Lines as a program could have written them.
fn log(numbers: &mut Numbers) -> Vec<String> {
    let kind = numbers.below(6);
    let count = 1 + numbers.below(TEXTS.len());
    let texts: Vec<&str> = (0..count).map(|_| numbers.pick(&TEXTS)).collect();
    let (names, days) = (1 + numbers.below(NAMES.len()), 1 + numbers.below(2));
    let day = numbers.below(DAYS.len());
    let mut lines = Vec::new();
    for step in 0..4 + numbers.below(90) {
        if numbers.below(9) == 0 {
            lines.push(numbers.pick(&OTHERS).to_owned());
            continue;
        }
        let day = DAYS[if day + 1 < days { day + numbers.below(days) } else { day }];
        let clock = format!("{:02}:{:02}:{:02}{}", step / 60, step % 60, numbers.below(60), [".123Z", "", ",456", " +0000"][kind % 4]);
        let (name, level) = (NAMES[numbers.below(names)], LEVELS[numbers.below(kind.max(1))]);
        let text = if kind == 4 && numbers.below(2) == 0 { numbers.pick(&FREE) } else { texts[numbers.below(texts.len())] };
        let text = text.split('#').map(|part| format!("{part}{}", numbers.below([10, 400, 90_000][step % 3]))).collect::<String>();
        let text = text.trim_end_matches(|letter: char| letter.is_ascii_digit());
        lines.push(match kind {
            0 => format!("{day}{clock} {level} [{name}] {text}"),
            1 => format!("{name}  | {day}{clock} {level}: {text} "),
            2 => format!("logs/{name}.log:{}:{day}{clock} {text}", step * 7),
            3 => format!("{}: [{day}{clock}] {name} {text}", step * 7),
            4 => format!("Mar 04 {clock} {name}[{}]: {text}", numbers.below(3)),
            _ => format!(
                "{{\"time\":\"{day}{clock}\",\"level\":{},\"name\":\"{name}\",\"took\":{}.5,\"tags\":[\"a\",\"b {}\"],\"msg\":{}{}}}",
                level.len() * 10,
                numbers.below(99),
                numbers.below(2),
                if numbers.below(20) == 0 { "\"\"".to_owned() } else { format!("\"{}\"", text.replace('"', "\\\"").replace('\t', "\\t")) },
                if count.is_multiple_of(2) { format!(",\"stack\":\"{}\"", trace(name, numbers.below(3))) } else { String::new() }
            ),
        });
    }
    lines
}

#[test]
fn every_line_of_a_log_can_be_written_again() {
    let mut numbers = Numbers(0x9E37_79B9_7F4A_7C15);
    let (mut shorter, mut bare, mut open) = (0, 0, 0);
    for round in 0..6000 {
        let lines = log(&mut numbers);
        let Some(short) = write(&lines) else { continue };
        assert_eq!(rebuild(&short), lines, "round {round}:\n{}\n\nis written as\n{short}", lines.join("\n"));
        assert!(tokens::count(&short) + 20 < tokens::count(&lines.join("\n")), "round {round}:\n{short}");
        shorter += 1;
        bare += usize::from(!short.contains(", and so on"));
        open += usize::from(short.contains('…') && short.contains("the rest"));
    }
    assert!(shorter > 2000 && bare > 500 && shorter - bare > 100 && open > 50, "{shorter} logs, {bare} without letters, {open} with free text");
}

#[test]
fn the_text_says_how_to_read_it() {
    let request = |n: usize| format!("2026-03-04T20:{:02}:{:02}.120Z INFO [api] GET /api/items/{} 200 {}ms", n / 60, n % 60, n * 37 % 100, n * 13 % 90 + 3);
    let slow = |n: usize| format!("2026-03-04T20:{:02}:{:02}.120Z WARN [api] slow query: {}ms", n / 60, n % 60, n * 31);
    let lines: Vec<String> = (0..120).map(|n| if n % 10 == 7 { slow(n) } else { request(n) }).chain(["done".to_owned()]).collect();
    let short = shorten(&lines.join("\n"), "docker logs api", None).expect("it gets shorter");
    let start = "[120 lines, short: `20:00:00.120 0 3` stands for line A below with $1=20:00:00.120, $2=0, $3=3; a row that begins with B stands for line B. Other log lines are unchanged.]\n\
                 A: 2026-03-04T$1Z INFO [api] GET /api/items/$2 200 $3ms\n\
                 B: 2026-03-04T$1Z WARN [api] slow query: $2ms\n\
                 20:00:00.120 0 3\n20:00:01.120 37 16\n";
    assert!(short.text.starts_with(start) && short.text.contains("\nB 20:00:07.120 217\n") && short.text.ends_with("\ndone"), "{}", short.text);
    assert!(short.left_out.is_empty() && short.after * 5 < short.before * 3);
    assert_eq!(rebuild(&short.text), lines);
}

#[test]
fn lines_that_only_start_alike_keep_their_text() {
    let texts = ["Reloading nginx", "Started the daily clean up of old files", "session opened for user root by (uid=0)", "Out of memory: killed process 71"];
    let lines: Vec<String> = (0..40).map(|n| format!("Mar 04 20:00:{n:02} web-1 systemd[812]: {} {}", texts[n % 4], ["", "again", "(retry)"][n % 3])).collect();
    let short = write(&lines).expect("it gets shorter");
    assert!(
        short.starts_with(
            "[40 lines, short: `20:00:00 Reloading nginx ` stands for line A below with $1=20:00:00, $2…=the rest.]\nA: Mar 04 $1 web-1 systemd[812]: $2…\n20:00:00 Reloading nginx \n"
        ),
        "{short}"
    );
    assert_eq!(rebuild(&short), lines);
}

#[test]
fn a_long_text_that_comes_again_stands_in_the_forms() {
    let line = |n: usize, stack: &str| format!("{{\"level\":50,\"time\":17726635{:05},\"reqId\":\"req-{n}x\",\"stack\":\"{stack}\"}}", n * 977);
    let lines: Vec<String> = (0..24).map(|n| line(n, &if n % 3 == 1 { trace("orders", 22) } else { trace("checkout", 57) })).collect();
    let short = write(&lines).expect("it gets shorter");
    let start = "[24 lines, short: `1772663500000 req-0x` stands for line A below with $1=1772663500000, $2=req-0x; a row that begins with B stands for line B.]\n\
                 A: {\"level\":50,\"time\":$1,\"reqId\":\"$2\",\"stack\":\"Error: no answer";
    assert!(short.starts_with(start) && short.ends_with("\n1772663520517 req-21x\nB 1772663521494 req-22x\n1772663522471 req-23x"), "{short}");
    assert_eq!(short.matches("at async").count(), 2, "{short}");
    assert_eq!(rebuild(&short), lines);
    // Where each is another one, it stands in its row. Of the example it is enough to see how it starts.
    let text = |n: usize| format!("no answer from the store of customer {n} after {} attempts", n + 3);
    let line = |n: usize| {
        format!("{{\"level\":50,\"time\":17726635{:05},\"hostname\":\"web-server-12.example.org\",\"service\":\"checkout\",\"msg\":\"{}\"}}", n * 977, text(n))
    };
    let lines: Vec<String> = (0..24).map(line).collect();
    let short = write(&lines).expect("it gets shorter");
    let start = "[24 lines, short: `1772663500000 \"no answer from the store of customer 0 after 3 attempts\"` stands for line A below with \
                 $1=1772663500000, $2=\"no answer from the store of customer 0 ….]\nA: {";
    assert!(short.starts_with(start), "{short}");
    assert_eq!(rebuild(&short), lines);
}

/// The file as DeepSeek Harness reads it for a model.
fn read(path: &str, first: usize, lines: &[String]) -> String {
    let body: Vec<String> = lines.iter().enumerate().map(|(index, line)| format!("{}: {line}\n", first + index)).collect();
    format!(
        "<path>{path}</path>\n<type>file</type>\n<content>\n{}\n(Output capped. Showing lines {first}-{}.)\n</content>",
        body.concat(),
        first + lines.len() - 1
    )
}

#[test]
fn a_log_that_the_model_opens_is_written_the_same_way() {
    let lines: Vec<String> = (0..90)
        .map(|n| {
            if n % 30 == 29 {
                String::new()
            } else {
                format!("2026-03-04T20:{:02}:{:02}.120Z INFO [api] GET /api/items/{} 200 {}ms", n / 60, n % 60, n * 37, n % 7)
            }
        })
        .collect();
    let text = |path: &str| shorten(&read(path, 811, &lines), "read", Some(4000)).expect("it gets shorter").text;
    for path in ["/srv/logs/api.log", "/srv/logs/api.log.1", "C:\\logs\\api.log", "/var/log/syslog"] {
        let short = text(path);
        let start = format!("<path>{path}</path>\n<type>file</type>\n<content>\n[line 811:]\n[87 lines, short: `20:00:00.120 0 0` stands for line A");
        assert!(short.starts_with(&start) && short.ends_with("\n\n(Output capped. Showing lines 811-900.)\n</content>"), "{short}");
        let body = short.split_once("<content>\n").and_then(|(_, rest)| rest.split_once("\n\n(Output")).expect("a body").0;
        // Every mark stands above its line.
        let mut found = Vec::new();
        for line in body.split('\n') {
            match line.strip_prefix("[line ").and_then(|rest| rest.strip_suffix(":]")) {
                Some(number) => assert_eq!(number.parse(), Ok(811 + found.len() - if found.is_empty() { 0 } else { 2 }), "{short}"),
                None => found.push(line),
            }
        }
        assert!(body.matches("\n[line ").count() >= 4, "{short}");
        assert_eq!(rebuild(&found.join("\n")), lines);
    }
    // Code is read with its line numbers, and what was saved for the model as it is.
    for path in ["/srv/src/api.ts", "/srv/api.txt", "/tmp/dsh-subprocess-1/dsh-subprocess-1-stdout.log", "/tmp/dsh-spill-1/session-1/a.log"] {
        assert!(text(path).contains("\n811\t2026-03-04T20:00:00.120Z INFO"), "{path}");
    }
}

#[test]
fn other_texts_stay_as_they_are() {
    let line = |n: usize| format!("2026-03-04T20:00:{n:02}Z INFO [api] GET /api/items/{n} 200 {n}ms");
    // A look at how the lines of a log are written.
    let few: Vec<String> = (0..7).map(line).collect();
    assert!(write(&few).is_none());
    assert!(shorten(&few.join("\n"), "head -7 api.log", Some(4000)).is_none());
    // A commit that changes a log.
    let diff: Vec<String> = std::iter::once("@@ -1,40 +1,40 @@".to_owned()).chain((0..40).map(|n| format!("+{}", line(n)))).collect();
    assert!(write(&diff).is_none());
    // Lines of no log.
    assert!(write(&(0..40).map(|n| format!("total of the items in part number {n}: {}", n * 7)).collect::<Vec<_>>()).is_none());
    // A document of a server that quotes a log.
    let quoted: Vec<String> = (0..60).map(|n| if n % 3 == 0 { line(n) } else { format!("What line {n} means is told in words of its own.") }).collect();
    assert!(write(&quoted).is_some());
    assert!(shorten(&quoted.join("\n"), "mcp__docs__page", None).is_none());
    assert!(shorten(&(0..60).map(line).collect::<Vec<_>>().join("\n"), "mcp__docker__logs", None).is_some());
}
