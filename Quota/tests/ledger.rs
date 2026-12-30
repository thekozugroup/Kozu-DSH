//! The ledger as the host half sees it, with a clock the test sets.

#![allow(clippy::unwrap_used)]

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use dsh_quota::Core;
use jiff::ZonedDateTime;
use serde_json::{Value, json};
use tempfile::TempDir;

fn at(time: &str) -> ZonedDateTime {
    format!("{time}[America/Los_Angeles]").parse().unwrap()
}

/// Noon on a day in local time.
fn noon(day: &str) -> ZonedDateTime {
    at(&format!("{day}T12:00:00"))
}

fn open(folder: &TempDir, now: &ZonedDateTime) -> Core {
    Core::open(folder.path().join("data"), now).unwrap()
}

/// A request of 1M input tokens at `price` dollars per million, so it costs `price`.
fn request(source: &str, price: Option<f64>) -> Value {
    json!({
        "source": source, "name": source.to_uppercase(), "kind": if source.starts_with("api:") { "api" } else { "subscription" },
        "model": "m", "account": null,
        "tokens": { "input": 1_000_000, "output": 0, "cached": 0, "cacheWrite": 0, "total": 1_000_000 },
        "price": price.map(|price| json!({ "input": price, "output": 0, "cachedInput": null, "cacheWrite": null })),
    })
}

fn with(mut record: Value, field: &str, value: Value) -> Value {
    record[field] = value;
    record
}

/// The source's spend this month, as (dollars, partial); `None` when unknown.
fn spent(spend: &Value) -> Option<(f64, bool)> {
    let money = &spend["spentThisMonth"];
    (!money.is_null()).then(|| {
        (
            money["usd"].as_f64().unwrap(),
            money["partial"].as_bool().unwrap(),
        )
    })
}

fn append(path: &Path, bytes: &[u8]) {
    OpenOptions::new()
        .append(true)
        .open(path)
        .unwrap()
        .write_all(bytes)
        .unwrap();
}

#[test]
fn cached_and_cache_write_tokens_are_not_billed_twice() {
    let folder = TempDir::new().unwrap();
    let now = noon("2026-12-26");
    let mut core = open(&folder, &now);
    let tokens = json!({ "input": 1_000_000, "output": 100_000, "cached": 600_000, "cacheWrite": 300_000, "total": 1_100_000 });
    for (source, cached, cache_write, expected) in [
        // 0.1M fresh at 10, 0.6M cached, 0.3M written, 0.1M output at 20.
        ("api:own", json!(1.0), json!(12.5), 1.0 + 0.6 + 3.75 + 2.0),
        ("api:fallback", Value::Null, Value::Null, 10.0 + 2.0),
    ] {
        let price = json!({ "input": 10.0, "output": 20.0, "cachedInput": cached, "cacheWrite": cache_write });
        let record = with(
            with(request(source, None), "tokens", tokens.clone()),
            "price",
            price,
        );
        assert_eq!(
            spent(&core.call("record", record, &now).unwrap()),
            Some((expected, false)),
            "{source}"
        );
    }
}

#[test]
fn unknown_cost_is_never_zero_and_no_traffic_is() {
    let folder = TempDir::new().unwrap();
    let now = noon("2026-12-26");
    let mut core = open(&folder, &now);

    let idle = core
        .call(
            "limit.set",
            json!({ "source": "api:idle", "monthlyUsd": 5 }),
            &now,
        )
        .unwrap();
    assert_eq!(spent(&idle), Some((0.0, false)));
    assert_eq!(idle["blocked"], false);

    // No price, no token counts, and a price that is not one.
    for (source, record) in [
        ("api:no-price", request("api:no-price", None)),
        (
            "api:media",
            with(request("api:media", Some(3.0)), "tokens", Value::Null),
        ),
        ("api:varies", request("api:varies", Some(-1.0))),
    ] {
        assert_eq!(
            spent(&core.call("record", record, &now).unwrap()),
            None,
            "{source}"
        );
        let mixed = core
            .call("record", request(source, Some(3.0)), &now)
            .unwrap();
        assert_eq!(spent(&mixed), Some((3.0, true)), "{source}");
    }
    // Free is a known price.
    assert_eq!(
        spent(
            &core
                .call("record", request("api:free", Some(0.0)), &now)
                .unwrap()
        ),
        Some((0.0, false))
    );

    let usage = core
        .call("usage", json!({ "range": "today" }), &now)
        .unwrap();
    assert_eq!(usage["sources"].as_array().unwrap().len(), 4);
    assert_eq!(usage["billed"], json!({ "usd": 9.0, "partial": true }));
}

#[test]
fn sums_do_not_drift() {
    let folder = TempDir::new().unwrap();
    let now = noon("2026-12-26");
    let mut core = open(&folder, &now);
    core.call(
        "limit.set",
        json!({ "source": "api:a", "monthlyUsd": 0.3 }),
        &now,
    )
    .unwrap();
    core.call("record", request("api:a", Some(0.1)), &now)
        .unwrap();
    let two = core
        .call("record", request("api:a", Some(0.1)), &now)
        .unwrap();
    assert_eq!(
        (spent(&two), &two["blocked"]),
        (Some((0.2, false)), &json!(false))
    );
    // In floating point this sum is 0.30000000000000004.
    let three = core
        .call("record", request("api:a", Some(0.1)), &now)
        .unwrap();
    assert_eq!(
        (spent(&three), &three["blocked"]),
        (Some((0.3, false)), &json!(true))
    );
    assert_eq!(three["monthlyLimitUsd"], 0.3);
}

#[test]
fn a_limit_blocks_until_it_is_raised_or_the_month_ends() {
    let folder = TempDir::new().unwrap();
    // The last minute of the month here is already January in UTC.
    let december = at("2026-12-31T23:59:30");
    let january = at("2027-01-01T00:00:00");
    let mut core = open(&folder, &december);
    let set = |core: &mut Core, usd: Value, now: &ZonedDateTime| {
        core.call(
            "limit.set",
            json!({ "source": "api:a", "monthlyUsd": usd }),
            now,
        )
        .unwrap()
    };

    core.call("record", request("api:a", Some(10.0)), &december)
        .unwrap();
    assert_eq!(set(&mut core, json!(10), &december)["blocked"], true);
    assert_eq!(set(&mut core, json!(10.01), &december)["blocked"], false);
    assert_eq!(set(&mut core, json!(2), &december)["blocked"], true);

    let spend = core.call("spend", json!({}), &january).unwrap();
    assert_eq!(spend["monthStartsAt"], january.timestamp().as_millisecond());
    let expected = json!([{ "source": "api:a", "spentThisMonth": { "usd": 0.0, "partial": false }, "monthlyLimitUsd": 2.0, "blocked": false }]);
    assert_eq!(spend["sources"], expected);

    // A limit of nothing blocks before anything was spent.
    assert_eq!(set(&mut core, json!(0), &january)["blocked"], true);
    let removed = set(&mut core, Value::Null, &january);
    assert_eq!(
        (&removed["blocked"], &removed["monthlyLimitUsd"]),
        (&json!(false), &Value::Null)
    );
    assert_eq!(
        core.call("spend", json!({}), &january).unwrap()["sources"],
        json!([])
    );
}

#[test]
fn a_clock_or_time_zone_change_moves_no_request() {
    let folder = TempDir::new().unwrap();
    let west = at("2026-12-31T20:00:00");
    let mut core = open(&folder, &west);
    core.call("record", request("api:a", Some(4.0)), &west)
        .unwrap();
    let total = |core: &mut Core, now: &ZonedDateTime| -> f64 {
        core.call("spend", json!({}), now).unwrap()["sources"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(spent)
            .map(|(usd, _)| usd)
            .sum()
    };
    // The same moment is January 1st in Tokyo: a new month there, and still the old one back home.
    let east: ZonedDateTime = "2027-01-01T13:00:00[Asia/Tokyo]".parse().unwrap();
    assert_eq!(east.timestamp(), west.timestamp());
    assert_eq!(total(&mut core, &east), 0.0);
    core.call("record", request("api:a", Some(1.0)), &east)
        .unwrap();
    assert_eq!(
        (total(&mut core, &east), total(&mut core, &west)),
        (1.0, 4.0)
    );
    // A clock set back before the first start: nothing seen before that day.
    let early = noon("2026-12-01");
    assert_eq!(
        core.call("usage", json!({ "range": "7d" }), &early)
            .unwrap()["trackingSince"],
        early.timestamp().as_millisecond()
    );
}

#[test]
fn usage_covers_every_day_and_keeps_plans_apart_from_spend() {
    let folder = TempDir::new().unwrap();
    let now = noon("2027-03-01");
    let mut core = open(&folder, &now);
    // 30 days back from March 1st reaches into January.
    for (source, price, day) in [
        ("codex", Some(7.0), "2027-01-30"),
        ("codex", Some(7.0), "2027-01-31"),
        ("codex", None, "2027-02-28"),
        ("api:a", Some(2.0), "2027-02-28"),
        ("api:a", Some(2.0), "2027-03-01"),
        ("api:a", Some(2.0), "2027-03-01"),
        ("api:b", None, "2027-03-01"),
    ] {
        core.call("record", request(source, price), &noon(day))
            .unwrap();
    }
    core.call(
        "record",
        with(request("lan", None), "kind", json!("other")),
        &now,
    )
    .unwrap();

    let usage = core.call("usage", json!({ "range": "30d" }), &now).unwrap();
    assert_eq!(usage["range"], "30d");
    assert_eq!(usage["billed"], json!({ "usd": 6.0, "partial": true }));
    assert_eq!(usage["planValue"], json!({ "usd": 7.0, "partial": true }));
    assert_eq!(
        usage["sources"],
        json!([
            { "id": "api:a", "name": "API:A", "kind": "api", "requests": 3, "totalTokens": 3_000_000, "cost": { "usd": 6.0, "partial": false } },
            { "id": "codex", "name": "CODEX", "kind": "subscription", "requests": 2, "totalTokens": 2_000_000, "cost": { "usd": 7.0, "partial": true } },
            { "id": "api:b", "name": "API:B", "kind": "api", "requests": 1, "totalTokens": 1_000_000, "cost": null },
            { "id": "lan", "name": "LAN", "kind": "other", "requests": 1, "totalTokens": 1_000_000, "cost": null },
        ])
    );
    assert_eq!(
        usage["models"][0],
        json!({ "source": "api:a", "model": "m", "requests": 3, "totalTokens": 3_000_000, "cost": { "usd": 6.0, "partial": false } })
    );
    let days = usage["days"].as_array().unwrap();
    assert_eq!(days.len(), 30);
    assert_eq!(
        days[0],
        json!({
            "date": "2027-01-31",
            "sources": [{ "id": "codex", "totalTokens": 1_000_000 }],
            "models": [{ "source": "codex", "model": "m", "totalTokens": 1_000_000 }],
        })
    );
    assert_eq!(
        days[1],
        json!({ "date": "2027-02-01", "sources": [], "models": [] })
    );
    assert_eq!(days[29]["date"], "2027-03-01");
    assert_eq!(
        days[29]["sources"][0],
        json!({ "id": "api:a", "totalTokens": 2_000_000 })
    );

    for (range, length) in [("today", 1), ("7d", 7)] {
        assert_eq!(
            core.call("usage", json!({ "range": range }), &now).unwrap()["days"]
                .as_array()
                .unwrap()
                .len(),
            length
        );
    }
}

#[test]
fn past_spend_stays_spend_when_a_source_changes_kind() {
    let folder = TempDir::new().unwrap();
    let first = noon("2027-01-31");
    let mut core = open(&folder, &first);
    let mut record = |kind: &str, price, day: &ZonedDateTime| {
        let record = with(request("api:a", price), "kind", json!(kind));
        core.call("record", record, day).unwrap()
    };
    record("api", Some(4.0), &first);
    record("subscription", Some(7.0), &first);
    // The provider now points at a server on this Mac.
    record("other", None, &first);
    let spend = record("other", None, &first);
    assert_eq!(spent(&spend), Some((11.0, true)));
    let expected = |usage: &Value, requests: u64| {
        assert_eq!(usage["billed"], json!({ "usd": 4.0, "partial": false }));
        assert_eq!(usage["planValue"], json!({ "usd": 7.0, "partial": false }));
        let sources = usage["sources"].as_array().unwrap();
        assert_eq!(sources.len(), 1);
        assert_eq!(
            (&sources[0]["kind"], &sources[0]["requests"]),
            (&json!("other"), &json!(requests))
        );
        assert_eq!(sources[0]["cost"], json!({ "usd": 11.0, "partial": true }));
    };
    let usage = |now| {
        open(&folder, now)
            .call("usage", json!({ "range": "30d" }), now)
            .unwrap()
    };
    expected(&usage(&first), 4);
    // Also once January is summed up, which March starts.
    let last = noon("2027-03-01");
    record("other", None, &noon("2027-02-01"));
    record("other", None, &last);
    let january = fs::read_to_string(folder.path().join("data/2027-01.jsonl")).unwrap();
    assert_eq!(january.lines().count(), 3, "one for each kind");
    expected(&usage(&last), 6);
}

#[test]
fn an_answer_cut_off_is_counted_and_makes_its_figures_partial() {
    let folder = TempDir::new().unwrap();
    let now = noon("2026-12-26");
    let mut core = open(&folder, &now);
    let cut = |source, price| with(request(source, price), "cutOff", json!(true));
    let whole = with(request("api:a", Some(1.0)), "cutOff", json!(false));
    assert_eq!(
        spent(&core.call("record", whole, &now).unwrap()),
        Some((1.0, false))
    );
    let spend = core.call("record", cut("api:a", Some(2.0)), &now).unwrap();
    assert_eq!(spent(&spend), Some((3.0, true)));
    core.call("record", cut("codex", Some(5.0)), &now).unwrap();
    // Without a price it stays unknown.
    let unknown = core.call("record", cut("api:b", None), &now).unwrap();
    assert_eq!(spent(&unknown), None);

    let usage = core
        .call("usage", json!({ "range": "today" }), &now)
        .unwrap();
    let three = json!({ "usd": 3.0, "partial": true });
    assert_eq!(usage["billed"], three);
    assert_eq!(usage["planValue"], json!({ "usd": 5.0, "partial": true }));
    assert_eq!(usage["sources"][0]["totalTokens"], 2_000_000);
    assert_eq!(
        (&usage["sources"][0]["cost"], &usage["models"][0]["cost"]),
        (&three, &three)
    );
}

#[test]
fn a_record_that_failed_was_not_stored() {
    let folder = TempDir::new().unwrap();
    let now = noon("2026-12-26");
    let mut core = open(&folder, &now);
    core.call("record", request("api:a", Some(1.0)), &now)
        .unwrap();
    let month = folder.path().join("data/2026-12.jsonl");
    let before = fs::read(&month).unwrap();
    let mode = |path: &Path, mode| {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    };

    // Each part it needs, unreadable or not writable, one at a time.
    for (name, broken) in [
        ("settings.json", 0o000),
        ("2026-12.jsonl", 0o200),
        ("2026-12.jsonl", 0o400),
        ("lock", 0o400),
    ] {
        let path = folder.path().join("data").join(name);
        mode(&path, broken);
        let failure = core
            .call("record", request("api:a", Some(1.0)), &now)
            .unwrap_err();
        mode(&path, 0o600);
        assert_eq!(failure.code, "internal", "{name}");
        assert_eq!(fs::read(&month).unwrap(), before, "{name}");
    }
    // Sent again, it counts once.
    let spend = core
        .call("record", request("api:a", Some(1.0)), &now)
        .unwrap();
    assert_eq!(spent(&spend), Some((2.0, false)));
}

#[test]
fn a_write_cut_short_costs_only_that_record() {
    let folder = TempDir::new().unwrap();
    let now = noon("2026-12-26");
    let path = folder.path().join("data/2026-12.jsonl");
    let mut core = open(&folder, &now);
    core.call("record", request("api:a", Some(1.0)), &now)
        .unwrap();
    let line = fs::read(&path).unwrap();
    // At every length the next record starts on a line of its own.
    for cut in [1, 20, line.len() / 2, line.len() - 2] {
        fs::write(&path, &line).unwrap();
        append(&path, &line[..cut]);
        let mut fresh = open(&folder, &now);
        assert_eq!(
            spent(&fresh.call("spend", json!({}), &now).unwrap()["sources"][0]),
            Some((1.0, false)),
            "cut at {cut}"
        );
        assert_eq!(
            spent(
                &fresh
                    .call("record", request("api:a", Some(1.0)), &now)
                    .unwrap()
            ),
            Some((2.0, false)),
            "cut at {cut}"
        );
    }
}

#[test]
fn a_damaged_line_is_skipped_and_the_rest_counts() {
    let folder = TempDir::new().unwrap();
    let now = noon("2026-12-26");
    let path = folder.path().join("data/2026-12.jsonl");
    let mut core = open(&folder, &now);
    core.call("record", request("api:a", Some(1.0)), &now)
        .unwrap();
    append(&path, b"\0\0\0\0\xff\xfe\n{\"day\":\"2026-12-26\"}\n");
    core.call("record", request("api:a", Some(2.0)), &now)
        .unwrap();
    for core in [&mut core, &mut open(&folder, &now)] {
        assert_eq!(
            spent(&core.call("spend", json!({}), &now).unwrap()["sources"][0]),
            Some((3.0, false))
        );
    }
}

#[test]
fn damaged_settings_are_an_error_and_not_an_absent_limit() {
    let folder = TempDir::new().unwrap();
    let now = noon("2026-12-26");
    let mut core = open(&folder, &now);
    core.call(
        "limit.set",
        json!({ "source": "api:a", "monthlyUsd": 0 }),
        &now,
    )
    .unwrap();
    fs::write(folder.path().join("data/settings.json"), "{").unwrap();
    assert_eq!(
        core.call("spend", json!({}), &now).unwrap_err().code,
        "internal"
    );
    assert_eq!(
        core.call(
            "limit.set",
            json!({ "source": "api:a", "monthlyUsd": 1 }),
            &now
        )
        .unwrap_err()
        .code,
        "internal"
    );
    assert!(Core::open(folder.path().join("data"), &now).is_err());
}

#[test]
fn old_months_are_summed_up_and_the_oldest_dropped() {
    let folder = TempDir::new().unwrap();
    let start = noon("2026-01-15");
    let mut core = open(&folder, &start);
    let mut other = open(&folder, &start);
    // Reads only the first line of each month, so the file that replaces it is
    // longer than what this one has read.
    let mut early = open(&folder, &start);
    let lines = |month: &str| {
        fs::read_to_string(folder.path().join(format!("data/{month}.jsonl")))
            .unwrap()
            .lines()
            .count()
    };
    for month in 1..=12 {
        for day in [10, 11] {
            let now = noon(&format!("2026-{month:02}-{day}"));
            for turn in 0..3 {
                core.call("record", request("api:a", Some(1.0)), &now)
                    .unwrap();
                if (day, turn) == (10, 0) {
                    early.call("spend", json!({}), &now).unwrap();
                }
            }
            // Read by another core before and after the file is replaced.
            let spend = other.call("spend", json!({}), &now).unwrap();
            assert_eq!(
                spent(&spend["sources"][0]).unwrap().0,
                if day == 10 { 3.0 } else { 6.0 }
            );
        }
    }
    assert_eq!(
        (
            lines("2026-12"),
            lines("2026-11"),
            lines("2026-10"),
            lines("2026-01")
        ),
        (6, 6, 2, 2)
    );
    for core in [
        &mut core,
        &mut other,
        &mut early,
        &mut open(&folder, &start),
    ] {
        let spend = core.call("spend", json!({}), &noon("2026-10-20")).unwrap();
        assert_eq!(spent(&spend["sources"][0]), Some((6.0, false)));
        let usage = core
            .call("usage", json!({ "range": "30d" }), &noon("2026-10-20"))
            .unwrap();
        assert_eq!(
            (
                &usage["sources"][0]["requests"],
                &usage["sources"][0]["name"]
            ),
            (&json!(6), &json!("API:A"))
        );
    }
    // One more month: the thirteenth goes.
    core.call("record", request("api:a", Some(1.0)), &noon("2027-01-01"))
        .unwrap();
    assert!(!folder.path().join("data/2026-01.jsonl").exists());
    assert_eq!(lines("2026-02"), 2);
}

#[test]
fn bad_requests_are_refused_and_change_nothing() {
    let folder = TempDir::new().unwrap();
    let now = noon("2026-12-26");
    let mut core = open(&folder, &now);
    let negative = json!({ "input": -1, "output": 0, "cached": 0, "cacheWrite": 0, "total": 0 });
    for (method, params) in [
        (
            "limit.set",
            json!({ "source": "api:a", "monthlyUsd": -0.01 }),
        ),
        // What JSON.parse makes of 1e999 cannot be written, but a string can.
        (
            "limit.set",
            json!({ "source": "api:a", "monthlyUsd": "Infinity" }),
        ),
        ("limit.set", json!({ "source": "api:a" })),
        ("limit.set", json!({ "source": "", "monthlyUsd": 1 })),
        ("limit.set", Value::Null),
        ("record", json!({ "source": "api:a" })),
        (
            "record",
            with(request("api:a", Some(1.0)), "source", json!("")),
        ),
        (
            "record",
            with(request("api:a", Some(1.0)), "kind", json!("apiKey")),
        ),
        (
            "record",
            with(request("api:a", Some(1.0)), "tokens", negative),
        ),
        ("usage", json!({ "range": "1y" })),
        ("keys", json!({})),
    ] {
        assert_eq!(
            core.call(method, params.clone(), &now).unwrap_err().code,
            "invalid",
            "{method} {params}"
        );
    }
    assert_eq!(
        core.call("spend", json!({}), &now).unwrap()["sources"],
        json!([])
    );
}

#[test]
fn enormous_figures_neither_panic_nor_wrap() {
    let folder = TempDir::new().unwrap();
    let now = noon("2026-12-26");
    let mut core = open(&folder, &now);
    core.call(
        "limit.set",
        json!({ "source": "api:a", "monthlyUsd": 1e300 }),
        &now,
    )
    .unwrap();
    let tokens = json!({ "input": u64::MAX, "output": u64::MAX, "cached": 0, "cacheWrite": 0, "total": u64::MAX });
    let price = json!({ "input": 1e300, "output": 1e300, "cachedInput": null, "cacheWrite": null });
    for _ in 0..2 {
        let record = with(
            with(request("api:a", None), "tokens", tokens.clone()),
            "price",
            price.clone(),
        );
        assert_eq!(spent(&core.call("record", record, &now).unwrap()), None);
    }
    assert_eq!(
        core.call("usage", json!({ "range": "today" }), &now)
            .unwrap()["sources"][0]["requests"],
        2
    );
}

#[test]
fn files_are_private_to_the_user() {
    let folder = TempDir::new().unwrap();
    let data = folder.path().join("data");
    fs::create_dir(&data).unwrap();
    fs::set_permissions(&data, fs::Permissions::from_mode(0o755)).unwrap();
    let now = noon("2026-12-26");
    let mut core = open(&folder, &now);
    core.call("record", request("api:a", Some(1.0)), &now)
        .unwrap();
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&data), 0o700);
    let files: Vec<_> = fs::read_dir(&data)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(files.len(), 3, "{files:?}");
    for file in files {
        assert_eq!(mode(&file), 0o600, "{}", file.display());
    }
}
