//! Facts that a model needs from an output. Each sample stands for a loss that
//! an earlier version had, so none of them may go again.

use std::collections::BTreeSet;
use std::fmt::Write;

use dsh_token::{shorten, tokens};

const BUDGET: usize = 4000;

/// What a model reads of an output.
fn read(command: &str, output: &str) -> String {
    shorten(output, command, Some(BUDGET)).map_or_else(|| output.to_owned(), |short| short.text)
}

/// Reads an output and looks for facts in it.
#[track_caller]
fn keeps<'a>(command: &str, output: &str, facts: impl IntoIterator<Item = &'a str>) -> String {
    let text = read(command, output);
    for fact in facts {
        assert!(text.contains(fact), "{command}: {fact:?} is missing in\n{text}");
    }
    text
}

/// So many lines of the same form.
fn lines(count: usize, line: impl Fn(usize) -> String) -> String {
    (0..count).map(|n| line(n) + "\n").collect()
}

/// A diff of a file with so many new lines.
fn diff(file: &str, count: usize) -> String {
    let body = lines(count, |n| format!("+  const value{n} = prepare(input, {n}) // step {n} of the work"));
    format!("diff --git a/{file} b/{file}\nindex 1234567..89abcde 100644\n--- a/{file}\n+++ b/{file}\n@@ -1,0 +1,{count} @@\n{body}")
}

/// A report of pytest for a test that fails in the code of the project.
fn failed_test(name: &str, line: usize, place: &str, error: &str) -> String {
    let source = lines(18, |n| format!("        step{n} = prepare(app, {n})"));
    let kind = error.split(':').next().unwrap_or("");
    format!(
        "_________________ {name} _________________\n\napp = <App 'shop'>\n\n    def {name}(app):\n{source}>       app.run({line})\n\ntests/test_shop.py:{line}: \n_ _ _ _ _ _ _ _ _ _ _ _ _\n\n    def call(self):\n>       return self.next()\nE       {error}\n\n{place}: {kind}\n"
    )
}

/// How the lines of an output look, for whoever searches it for what is missing.
#[test]
fn what_is_missing_can_be_searched_for() {
    let printed = |command: &str, output: &str| {
        let short = shorten(output, command, Some(BUDGET)).unwrap_or_else(|| panic!("{command} stays as it is"));
        assert!(!short.left_out.is_empty(), "{command}: nothing is missing");
        short.printed
    };
    let request =
        |n: usize| format!("10.0.{}.{} - - [01/01/2026:00:{:02}:{:02} +0000] \"GET /?page={n} HTTP/1.1\" 200 {}", n % 3, n % 250, n / 60, n % 60, n * 7);
    assert_eq!(printed("cat access.log", &lines(900, request)), format!("with lines such as `{}`", request(899)));
    let user =
        |n: usize| format!("  \"user{n}\": {{\n    \"mail\": \"user{n}@example.org\",\n    \"plan\": \"plan {}\",\n    \"seats\": {}\n  }}", n % 7, n * 3);
    let users = (0..900).map(user).collect::<Vec<_>>().join(",\n");
    assert_eq!(printed("curl https://example.org/users", &format!("{{\n{users}\n}}")), "with lines such as `\"user0\": {`");
    let parts = |sign| (0..900).map(|n| format!("{{\"id\":{n},\"name\":\"part {n} of the shop\",\"price\":{}}}", n * 13)).collect::<Vec<_>>().join(sign);
    let line = format!("[{}]", parts(","));
    assert_eq!(printed("curl https://example.org/parts", &line), format!("with the JSON in one line of {} characters", line.len()));
    for output in [parts("\n"), format!("[\n{}\n]", parts(",\n"))] {
        assert!(printed("node parts.js", &output).starts_with("with lines such as `{\"id\":0,\"name\":\"part 0 of the shop\",\"price\":0}"));
    }
    let words = lines(3000, |n| format!("  \"the word with the number {n}\",")).trim_end_matches(",\n").to_owned();
    assert_eq!(printed("node words.js", &format!("[\n{words}\n]")), "with lines such as `\"the word with the number 0\",`");
    // Where the text has the same lines, there is nothing to say.
    let log = lines(900, |n| format!("2026-01-01T00:{:02}:{:02}Z INFO handled GET /items/{n} status=200 ms={}", n / 60, n % 60, 10 + n % 7));
    assert_eq!(printed("docker logs web", &log), "");
}

#[test]
fn rows_and_names_that_were_asked_for() {
    let rows = lines(9, |n| format!("{}|customer{n}|paid|2026-01-0{} 08:00:00", 100 + n, n + 1));
    let names: Vec<String> = (0..9).map(|n| format!("customer{n}")).collect();
    keeps("sqlite3 shop.db 'select * from orders'", &rows, names.iter().map(String::as_str));

    let rows = lines(40, |n| format!("2026-01-{:02} 03:00:0{}   52428{n:02} backup-{n}.tar.gz", n % 28 + 1, n % 10));
    let names: Vec<String> = (0..40).map(|n| format!("backup-{n}.tar.gz")).collect();
    keeps("aws s3 ls s3://bucket/backups/", &rows, names.iter().map(String::as_str));

    let id = |n: usize| format!("{:07x}", 0x00a1_b2c3 + n * 0x1_0f0f);
    let ids: Vec<String> = (0..48).map(id).collect();
    let rows = lines(48, |n| format!("{} 2026-02-{:02} 10:00:00 +0000 Fix part {n}", id(n), n % 28 + 1));
    keeps("git log --format='%h %ad %s' --date=iso", &rows, ids.iter().map(String::as_str));
}

#[test]
fn what_failed_among_steps() {
    let push = "remote: Resolving deltas: 100% (3/3), completed with 2 local objects.\nremote: error: GH013: Repository rule violations found for refs/heads/main.\nremote: \nremote: - GITHUB PUSH PROTECTION\nremote:   Push cannot contain secrets\nremote:     locations:\nremote:       - commit: 9ab1\nremote:         path: config/payments.yml:14\nremote: \nTo example.org:shop.git\n ! [remote rejected] main -> main (push declined due to repository rule violations)\nerror: failed to push some refs";
    keeps("git push", push, ["GH013", "config/payments.yml:14", "push declined", "failed to push some refs"]);

    let install = lines(170, |n| {
        if n == 40 { "  - Installing uvloop (0.21.0): Failed to build: Python.h not found".into() } else { format!("  - Installing package{n} (1.{n}.0)") }
    });
    let text = keeps("poetry install", &install, ["Installing uvloop (0.21.0): Failed to build: Python.h not found"]);
    assert!(tokens::count(&text) * 4 < tokens::count(&install));

    let check = lines(50, |n| format!("Checking for header{n}.h... {}", if n == 30 { "no" } else { "yes" }));
    keeps("meson setup build", &check, ["header30.h... no"]);
}

#[test]
fn why_and_where_tests_fail() {
    let places = ["src/shop/cart.py:712", "src/shop/cart.py:771", "src/shop/page.py:159", "src/shop/app.py:1665"];
    let error =
        |n: usize| ["KeyError: 'total'", "AttributeError: 'NoneType' object has no attribute 'tests'", "TypeError: 'NoneType' object is not callable"][n % 3];
    let reports: String = (0..80).map(|n| failed_test(&format!("test_order_{n}"), n + 10, places[n % 4], error(n))).collect();
    let output = format!(
        "============= test session starts =============\ncollected 90 items\n\n============= FAILURES =============\n{reports}============= 80 failed, 10 passed in 4.32s ============="
    );
    assert!(tokens::count(&output) > 3 * BUDGET);
    let names: Vec<String> = (0..80).map(|n| format!("test_order_{n}")).collect();
    let facts = names.iter().map(String::as_str).chain(places).chain((0..3).map(error)).chain(["80 failed, 10 passed"]);
    let text = keeps("python -m pytest", &output, facts);
    assert!(tokens::count(&text) < 2 * BUDGET, "{}", tokens::count(&text));

    // A large diff before them takes nothing from them.
    let reports: String = (0..6).map(|n| failed_test(&format!("test_order_{n}"), n + 10, places[n % 4], error(n))).collect();
    let output = format!("{}============= FAILURES =============\n{reports}============= 6 failed in 0.2s =============", diff("src/lib/work.ts", 4000));
    keeps("git diff main; pytest -q", &output, places.into_iter().chain((0..3).map(error)).chain(["test_order_5", "6 failed", "src/lib/work.ts"]));

    // The reason is not the source around it.
    let report = |n: usize| {
        format!(
            " FAIL  test/part{n}.test.js [ test/part{n}.test.js ]\nReferenceError: describe is not defined\n ❯ test/part{n}.test.js:3:1\n      1| import {{ total }} from '../src/cart.js'\n      2|\n      3| describe('total', () => {{\n       | ^\n\n⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[{}/10]⎯\n\n",
            n + 1
        )
    };
    let output =
        format!("{}⎯⎯⎯⎯⎯⎯ Failed Suites 10 ⎯⎯⎯⎯⎯⎯\n\n{} Test Files  10 failed (10)", diff("src/lib/work.ts", 4000), (0..10).map(report).collect::<String>());
    keeps("git diff main; npx vitest run", &output, ["ReferenceError: describe is not defined", "test/part0.test.js", "test/part9.test.js", "10 failed (10)"]);

    // `unittest` ends a report with the exception.
    let report = |n: usize| {
        let calls = lines(30, |call| {
            format!(
                "  File \"/srv/shop/part{call}.py\", line {call}, in step{call}\n    return step(value, {call}, options={{'depth': {call}, 'strict': True}})"
            )
        });
        format!(
            "======================================================================\nERROR: test_total_{n} (tests.test_cart.TotalTest.test_total_{n})\n----------------------------------------------------------------------\nTraceback (most recent call last):\n{calls}  File \"/srv/shop/cart.py\", line 6, in total\n    return prices[name]\n           ~~~~~~^^^^^^\nKeyError: 'item{n}'\n\n"
        )
    };
    let output = format!(
        "{}----------------------------------------------------------------------\nRan 20 tests in 0.010s\n\nFAILED (errors=20)",
        (0..20).map(report).collect::<String>()
    );
    let names: Vec<String> = (0..20).flat_map(|n| [format!("test_total_{n}"), format!("KeyError: 'item{n}'")]).collect();
    keeps("python -m unittest", &output, names.iter().map(String::as_str).chain(["shop/cart.py\", line 6", "FAILED (errors=20)"]));

    // The output of a subtest belongs to its name.
    let test = "=== RUN   TestParse\n=== RUN   TestParse/empty\n=== RUN   TestParse/negative\n    parse_test.go:41: got 0, want 1\n=== RUN   TestParse/large\n--- FAIL: TestParse (0.00s)\n    --- PASS: TestParse/empty (0.00s)\n    --- FAIL: TestParse/negative (0.00s)\n    --- PASS: TestParse/large (0.00s)\nFAIL\nFAIL\texample.org/shop\t0.002s";
    let text = keeps("go test -v ./...", test, ["parse_test.go:41: got 0, want 1", "--- FAIL: TestParse/negative"]);
    let (run, message) = (text.find("=== RUN   TestParse/negative"), text.find("parse_test.go:41"));
    assert!(run.is_some() && run < message, "{text}");
}

#[test]
fn a_ci_log_of_failed_tests() {
    let place = |n: usize| if n.is_multiple_of(2) { "src/shop/cart.py:712" } else { "src/shop/cart.py:771" };
    let reports: String = (0..24).map(|n| failed_test(&format!("test_order_{n}"), n + 10, place(n), "KeyError: 'total'")).collect();
    let output = format!("============= FAILURES =============\n{reports}============= 24 failed in 0.2s =============");
    let log = output.lines().enumerate().fold(String::new(), |mut log, (n, line)| {
        let _ = writeln!(log, "test (3.13)\tRun tests\t2026-01-01T10:01:{:02}.1234567Z {line}", n / 20 % 60);
        log
    });
    let names: Vec<String> = (0..24).map(|n| format!("test_order_{n}")).collect();
    let text = keeps(
        "gh run view 1 --log-failed",
        &log,
        names.iter().map(String::as_str).chain([
            "src/shop/cart.py:712",
            "src/shop/cart.py:771",
            "KeyError: 'total'",
            "24 failed in 0.2s",
            "test (3.13)",
            "Run tests",
        ]),
    );
    assert!(tokens::count(&text) * 5 < tokens::count(&log));
}

#[test]
fn every_message_of_a_type_checker_with_all_its_places() {
    let text = |n: usize| {
        [
            "Missing return statement  [return]",
            "Item \"None\" of \"User | None\" has no attribute \"email\"  [union-attr]",
            "Incompatible types in assignment (expression has type \"str\", variable has type \"int\")  [assignment]",
        ][n % 3]
    };
    let output = lines(300, |n| format!("shop/part{}.py:{}: error: {}", n / 10, n * 7 + 1, text(n))) + "Found 300 errors in 30 files (checked 60 source files)";
    let short = keeps("mypy shop", &output, (0..3).map(text).chain(["Found 300 errors in 30 files"]));
    // Below each text: `file:line line`, or `file` and then `line: text`.
    let mut found = BTreeSet::new();
    let (mut said, mut file) = (String::new(), String::new());
    for line in short.lines() {
        if let Some(places) = line.strip_prefix("  ").and_then(|line| line.split_once(".py:")) {
            found.extend(places.1.split(' ').map(|line| (format!("{}.py", places.0), line.to_owned(), said.clone())));
        } else if let Some((number, text)) = line.split_once(": error: ") {
            found.insert((file.clone(), number.to_owned(), text.to_owned()));
        } else if line.ends_with(".py") {
            file = line.to_owned();
        } else {
            said = line.trim_start_matches("error: ").split(" (").next().unwrap_or("").to_owned();
        }
    }
    let wanted: BTreeSet<_> =
        (0..300).map(|n| (format!("shop/part{}.py", n / 10), (n * 7 + 1).to_string(), text(n).split(" (").next().unwrap_or("").to_owned())).collect();
    let found: BTreeSet<_> = found.into_iter().map(|(file, line, text)| (file, line, text.split(" (").next().unwrap_or("").to_owned())).collect();
    assert_eq!(found, wanted, "{short}");
}

#[test]
fn what_people_wrote_in_lists_of_data() {
    let bodies = ["Please round once at the end, not for every line.", "This test must then expect 90.72.", "On a failure answer with `ORDER_FAILED`."];
    let comments: Vec<String> = (0..80)
        .map(|n| {
            format!(
                "{{\"id\":{},\"node_id\":\"PRRC_kwDOABCDEF5a{n:022}\",\"url\":\"https://api.example.org/repos/acme/shop/pulls/comments/{n}\",\"path\":\"src/cart/total.ts\",\"line\":{},\"user\":{{\"login\":\"reviewer{}\",\"id\":{n},\"avatar_url\":\"https://avatars.example.org/u/{n}?v=4\",\"html_url\":\"https://example.org/reviewer{n}\",\"followers_url\":\"https://api.example.org/users/reviewer{n}/followers\"}},\"body\":\"{} ({n})\",\"created_at\":\"2026-01-{:02}T10:00:00Z\",\"_links\":{{\"self\":{{\"href\":\"https://api.example.org/repos/acme/shop/pulls/comments/{n}\"}},\"html\":{{\"href\":\"https://example.org/acme/shop/pull/5#discussion_r{n}\"}}}},\"reactions\":{{\"url\":\"https://api.example.org/repos/acme/shop/pulls/comments/{n}/reactions\",\"total_count\":0,\"+1\":0,\"-1\":0}}}}",
                2_000_000_000 + n,
                40 + n,
                n % 3,
                bodies[n % 3],
                n + 1
            )
        })
        .collect();
    let output = format!("[{}]", comments.join(","));
    assert!(tokens::count(&output) > 4 * BUDGET);
    let facts: Vec<String> = (0..80).map(|n| format!("{} ({n})", bodies[n % 3])).collect();
    let text = keeps("gh api repos/acme/shop/pulls/5/comments", &output, facts.iter().map(String::as_str).chain(["reviewer1", "src/cart/total.ts"]));
    assert!(tokens::count(&text) < 2 * BUDGET, "{}", tokens::count(&text));
}

#[test]
fn what_matters_in_a_long_log() {
    // Failed requests are written like the others.
    let failed = [31, 200, 377, 512, 803, 900];
    let output = lines(1000, |n| {
        let status = if failed.contains(&n) { 500 } else { 200 };
        format!(
            "2026-01-01T08:{:02}:{:02}.000Z INFO handled POST /orders/{} status={status} ms={} trace={:08x}",
            n / 60,
            n % 60,
            7000 + n,
            10 + n * 7 % 90,
            n * 977
        )
    });
    assert!(tokens::count(&output) > 2 * BUDGET);
    let facts: Vec<String> = failed.iter().flat_map(|n| [format!("/orders/{} status=500", 7000 + n), format!("08:{:02}:{:02}", n / 60, n % 60)]).collect();
    keeps("docker logs web", &output, facts.iter().map(String::as_str));

    // The best epoch is in the middle.
    let output = lines(1200, |n| {
        let distance = n.abs_diff(90);
        format!(
            "2026-01-01T{:02}:{:02}:00Z INFO epoch={n} train_loss={:.4} val_loss={:.4} lr=0.0003 seconds=61",
            n / 60,
            n % 60,
            2.0 / (n + 1) as f64,
            0.1234 + distance as f64 / 1000.0
        )
    });
    let text = keeps("docker logs trainer", &output, ["0.1234", "epoch=1199"]);
    assert!(text.contains("epoch=90 ") || text.contains("(L91)"), "{text}");

    // When requests to a web server failed.
    let output = lines(600, |n| {
        let status = if (300..305).contains(&n) { 502 } else { 200 };
        format!(
            "10.0.0.{} - - [01/Jan/2026:09:{:02}:{:02} +0000] \"GET /items/{n} HTTP/1.1\" {status} {} \"-\" \"Mozilla/5.0 (X11; Linux x86_64)\"",
            n % 250,
            n / 60,
            n % 60,
            n * 13
        )
    });
    let text = read("docker logs proxy", &output);
    for n in 300..305 {
        let row = text.lines().find(|line| line.contains(&format!("/items/{n},")));
        assert!(row.is_some_and(|row| row.contains(&format!("09:05:{:02}", n - 300)) && row.contains("502")), "{row:?} in\n{text}");
    }
}

#[test]
fn changed_values_in_a_diff() {
    let output = format!(
        "{}{}",
        diff("src/cart/total.ts", 600),
        "diff --git a/src/__snapshots__/cart.snap b/src/__snapshots__/cart.snap\nindex 1234567..89abcde 100644\n--- a/src/__snapshots__/cart.snap\n+++ b/src/__snapshots__/cart.snap\n@@ -4,3 +4,3 @@ exports[`cart`] = `\n   \"count\": 2,\n-  \"price\": 1.50,\n+  \"price\": NaN,\n   \"tax\": 0.19,\n"
    );
    keeps("git diff", &output, ["cart.snap", "-  \"price\": 1.50,", "+  \"price\": NaN,"]);
}

#[test]
fn paragraphs_of_a_document() {
    let output = lines(120, |n| {
        format!(
            "Setting {n} limits how long a request may take before the server answers with an error of its own. Do not set it to zero in production: zero turns the limit off and does not mean that nothing is allowed. The value is a number of milliseconds, and the default is {n}00.\n"
        )
    });
    assert!(tokens::count(&output) > BUDGET && tokens::count(&output) < 12_000);
    assert_eq!(read("curl -s https://example.org/README.md", &output), output);
}

/// The paths of a list in which each line is a folder and the names in it.
fn paths(text: &str) -> BTreeSet<String> {
    let mut paths = BTreeSet::new();
    for line in text.lines().filter(|line| !line.starts_with('[') && !line.is_empty()) {
        match line.split_once("/: ") {
            Some((folder, names)) => paths.extend(names.split(' ').map(|name| format!("{folder}/{name}").trim_start_matches("./").to_owned())),
            None => drop(paths.insert(line.to_owned())),
        }
    }
    paths
}

#[test]
fn every_path_and_every_matching_line() {
    let names = ["index.ts", "types.ts", "store/state.ts", "store/actions.ts", "view.tsx"];
    let all: Vec<String> = (0..400).map(|n| format!("packages/part{}/src/{}{}", n / 10, if n % 10 > 4 { "test/" } else { "" }, names[n % 5])).collect();
    let text = read("find packages -name '*.ts*'", &all.join("\n"));
    assert_eq!(paths(&text), all.iter().cloned().collect(), "{text}");
    assert!(tokens::count(&text) * 3 < tokens::count(&all.join("\n")) * 2);

    // With too many matches to show, each file and each line is still named.
    let output = lines(900, |n| {
        format!("packages/part{}/src/index.ts:{}:  const {{ value{n} }} = usePart(context, 'part{n}', {{ strict: true, depth: {n} }})", n / 30, n % 30 * 11 + 3)
    });
    assert!(tokens::count(&output) > 2 * BUDGET);
    let text = read("rg -n usePart", &output);
    let mut found = BTreeSet::new();
    let mut file = "";
    for line in text.lines() {
        let numbers = |text: &str| text.split([' ', ']']).filter_map(|word| word.parse::<usize>().ok()).collect::<Vec<_>>();
        if line.starts_with("packages/") {
            let (name, more) = line.split_once(' ').unwrap_or((line, ""));
            file = name;
            found.extend(numbers(more).into_iter().map(|number| (file.to_owned(), number)));
        } else if line.starts_with("[and line") {
            found.extend(numbers(line).into_iter().map(|number| (file.to_owned(), number)));
        } else if let Some(number) = line.split(':').next().and_then(|word| word.parse().ok()) {
            found.insert((file.to_owned(), number));
        }
    }
    let wanted: BTreeSet<_> = (0..900).map(|n| (format!("packages/part{}/src/index.ts", n / 30), n % 30 * 11 + 3)).collect();
    assert_eq!(found, wanted, "{text}");
}

#[test]
fn files_stay_exactly_as_they_are() {
    let source = lines(900, |n| if n.is_multiple_of(9) { String::new() } else { format!("    console.log('step {n}', prepare(input, {n}))   // note {n}") });
    let settings = format!(
        "{{\n  \"name\": \"shop\",\n  \"scripts\": {{\n{}  }}\n}}\n",
        lines(300, |n| format!("    \"part{n}\": \"node scripts/part{n}.js --strict\","))
    );
    for (command, output) in [
        ("cat src/steps.ts", &source),
        ("sed -n '1,900p' src/steps.ts", &source),
        ("git show HEAD:src/steps.ts", &source),
        ("cat scripts/build/index.ts", &source),
        ("cat package.json", &settings),
        ("jq . package.json", &settings),
        ("docker exec web cat package.json", &settings),
    ] {
        assert_eq!(read(command, output), **output, "{command}");
    }
}

#[test]
fn pages_of_an_mcp_server_stay_and_data_gets_shorter() {
    let steps = "```sh\nexport STAGE=next\nnpm ci\nnpm run build\nnpm run migrate -- --stage $STAGE\n```\n\n```json\n{\n  \"stage\": \"next\",\n  \"region\": \"eu\",\n  \"parts\": [1, 2, 3]\n}\n```\n";
    let rows = lines(60, |n| format!("| Task {n} | Fix the login | Open |"));
    let page = format!("# Release\n\n{}\n| Name | What | State |\n|---|---|---|\n{rows}", lines(6, |n| format!("## Stage {n}\n\n{steps}")));
    assert_eq!(read("mcp__wiki__fetch", &page), page);

    let records: Vec<String> =
        (0..60).map(|n| format!("{{\"id\": {n}, \"title\": \"Task {n}\", \"state\": \"open\", \"by\": {{\"login\": \"ann\"}}}}")).collect();
    let data = format!("Rows of the table:\n\n[{}]\n\nUse them with care.", records.join(", "));
    let titles: Vec<String> = (0..60).map(|n| format!("Task {n}")).collect();
    let text =
        keeps("mcp__data__query", &data, titles.iter().map(String::as_str).chain(["Rows of the table:", "state=open", "by.login=ann", "Use them with care."]));
    assert!(tokens::count(&text) * 2 < tokens::count(&data), "{text}");
}

#[test]
fn nothing_is_left_out_for_a_small_gain() {
    // Whoever added the last test looks for its name. Listing the others with it costs less than asking again.
    let run = |count: usize| {
        let names = lines(count, |n| format!("test cart::tests::order_{n}_is_added_up ... ok"));
        let changes = lines(60, |n| format!("src/part{n}/index.ts | {} +-", n + 1));
        format!(
            "running {count} tests\n{names}\ntest result: ok. {count} passed; 0 failed; 0 ignored\n{}\n{changes}",
            "warning: unused variable: `total`\n".repeat(400)
        )
    };
    let short = shorten(&run(20), "cargo test; git diff --stat", Some(BUDGET)).expect("a shorter text");
    assert!(short.left_out.is_empty() && short.text.contains("order_19_is_added_up") && short.after * 3 < short.before, "{}", short.text);
    let short = shorten(&run(400), "cargo test; git diff --stat", Some(BUDGET)).expect("a shorter text");
    assert_eq!(short.left_out, ["the names of 400 passed tests"]);
}
