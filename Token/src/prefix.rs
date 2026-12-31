//! What a program puts before every line it passes on. It is said once, and
//! the other passes read the lines as the tools wrote them.

use crate::page::{Line, Page, counted};

const MIN: usize = 10;
/// Letters of `2026-12-30T10:01:05.0074567Z`, as GitHub Actions writes a time.
const TIME: usize = 28;

pub fn name_once(page: &mut Page) {
    let lines = page.open_lines();
    if let Some(groups) = steps(&lines).filter(|_| !page.complete) {
        page.regroup(groups);
        page.leave_out("the time of each line".to_owned());
    } else if let Some(groups) = service(&lines) {
        page.regroup(groups);
    }
}

/// Logs of GitHub Actions: `job<tab>step<tab>time text` from `gh run view`, or
/// only the time from its API.
fn steps<'a>(lines: &[Line<'a>]) -> Option<Vec<(String, Vec<Line<'a>>)>> {
    fn timed(text: &str) -> Option<(&str, &str)> {
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let time = text.get(..TIME)?;
        let known = time.bytes().enumerate().all(|(at, byte)| match at {
            4 | 7 => byte == b'-',
            10 => byte == b'T',
            13 | 16 => byte == b':',
            19 => byte == b'.',
            27 => byte == b'Z',
            _ => byte.is_ascii_digit(),
        });
        let rest = &text[TIME..];
        known.then_some((time, rest.strip_prefix(' ').unwrap_or(rest)))
    }
    let parse = |line: &Line<'a>| {
        if let Some((time, text)) = timed(line.text) {
            return Some(("", time, text));
        }
        let (end, _) = line.text.match_indices('\t').nth(1)?;
        timed(&line.text[end + 1..]).map(|(time, text)| (&line.text[..end], time, text))
    };
    let found = lines.iter().filter(|line| parse(line).is_some()).count();
    let filled = lines.iter().filter(|line| !line.text.trim().is_empty()).count();
    if found < MIN || found * 10 < filled * 9 {
        return None;
    }
    // Each step with its first and last time.
    let mut groups: Vec<(&str, [&str; 2], Vec<Line<'a>>)> = Vec::new();
    for line in lines {
        let (step, time, text) = parse(line).unwrap_or((groups.last().map_or("", |(step, ..)| step), "", line.text));
        if groups.last().is_none_or(|(known, ..)| *known != step) {
            groups.push((step, [time, time], Vec::new()));
        }
        let Some((_, times, own)) = groups.last_mut() else { break };
        if !time.is_empty() {
            times[1] = time;
        }
        own.push(Line { text, start: line.start + line.text.len() - text.len(), ..*line });
    }
    let say = |(step, times, own): (&str, [&str; 2], Vec<Line<'a>>)| {
        let step = step.split_once('\t').map_or(String::new(), |(job, step)| format!("job {job}, step {step}: "));
        let [first, last] = times.map(|time| time.get(..19).unwrap_or(""));
        (format!("[{step}{}, {first} to {}; each without its time]", counted(own.len(), "line"), last.get(11..).unwrap_or("")), own)
    };
    Some(groups.into_iter().map(say).collect())
}

/// The log of one service from `docker compose logs`: `web-1  | text`.
fn service<'a>(lines: &[Line<'a>]) -> Option<Vec<(String, Vec<Line<'a>>)>> {
    let bar = lines.first()?.text.find('|')?;
    let shared = &lines[0].text[..=bar];
    let name = shared.trim_end_matches('|').trim_end();
    let is_name = !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte));
    let own = |line: &Line<'a>| line.text.strip_prefix(shared).filter(|rest| rest.is_empty() || rest.starts_with(' '));
    let last = lines.last().is_some_and(|line| line.text.is_empty());
    let all = &lines[..lines.len() - usize::from(last)];
    if !is_name || all.len() < MIN || !all.iter().all(|line| own(line).is_some()) {
        return None;
    }
    let strip = |line: &Line<'a>| {
        let text = own(line).map_or(line.text, |rest| rest.strip_prefix(' ').unwrap_or(rest));
        Line { text, start: line.start + line.text.len() - text.len(), ..*line }
    };
    Some(vec![(format!("[{}, each starts with \"{shared} \"]", counted(all.len(), "line")), lines.iter().map(strip).collect())])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};

    #[test]
    fn says_the_step_of_a_run_once() {
        let line = |step: &str, second: usize, text: &str| format!("test (3.13)\t{step}\t2026-12-30T10:01:{second:02}.0074567Z {text}");
        let mut text: Vec<String> = (0..4).map(|n| line("Set up", n, &format!("setting up {n}"))).collect();
        text.extend((4..14).map(|n| line("Run tests", n, &format!("  test {n}"))));
        text.push(line("Run tests", 14, "").trim_end().to_owned());
        let text = text.join("\n");
        let (short, left_out) = try_pass(&text, Room::ALL, name_once);
        assert_eq!(
            short.lines().take(7).collect::<Vec<_>>(),
            [
                "[job test (3.13), step Set up: 4 lines, 2026-12-30T10:01:00 to 10:01:03; each without its time]",
                "setting up 0",
                "setting up 1",
                "setting up 2",
                "setting up 3",
                "[job test (3.13), step Run tests: 11 lines, 2026-12-30T10:01:04 to 10:01:14; each without its time]",
                "  test 4",
            ]
        );
        assert_eq!(left_out, ["the time of each line"]);
        // What the API gives has no job and no step.
        let bare: String = (0..12).map(|n| format!("2026-12-30T10:01:{n:02}.0074567Z a\tb\tc {n}\n")).collect();
        assert!(try_pass(&bare, Room::ALL, name_once).0.starts_with("[13 lines, 2026-12-30T10:01:00 to 10:01:11; each without its time]\na\tb\tc 0\n"));
    }

    #[test]
    fn says_the_name_of_a_service_once() {
        let text: String = (0..12).map(|n| format!("web-1  | line {n}\n")).collect();
        let (short, left_out) = try_pass(&text, Room::ALL, name_once);
        assert!(short.starts_with("[12 lines, each starts with \"web-1  | \"]\nline 0\nline 1\n") && short.ends_with("\nline 11\n"), "{short}");
        assert!(left_out.is_empty());
        for other in [format!("api-1  | x\n{text}"), "a | b\n".repeat(3), "| a | b |\n".repeat(20)] {
            assert_eq!(try_pass(&other, Room::ALL, name_once).0, other);
        }
    }
}
