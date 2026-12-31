//! Web pages: text, links and form fields stay. Scripts, styles, pictures drawn
//! in the page, metadata and what is only there for looks go.

use crate::excerpt;
use crate::page::{Page, Room, Spelling, Step};

/// Elements that hold nothing to read.
const HIDDEN: [&str; 5] = ["script", "style", "svg", "noscript", "template"];
/// Elements without an end that only programs read.
const METADATA: [&str; 3] = ["meta", "link", "base"];
/// Elements that say nothing where nothing is said about them.
const WRAPPERS: [&str; 4] = ["span", "div", "font", "center"];
/// What says something about an element apart from its looks.
const ATTRIBUTES: [&str; 17] = [
    "id",
    "href",
    "src",
    "alt",
    "title",
    "name",
    "value",
    "type",
    "placeholder",
    "action",
    "method",
    "for",
    "role",
    "aria-label",
    "content",
    "lang",
    "colspan",
];

/// Tokens of the text of a long page.
const LONG: usize = 10_000;

/// Only where there is no room for the whole page, as its markup may be the point.
pub fn shorten(page: &mut Page) {
    // Of a page from the project's own server, the elements are what matters.
    let (source, limited, long) = (page.source, page.room.is_limited() && !page.local, page.long);
    page.each(|lines| {
        let start = lines[0].text.trim_start().get(..14).unwrap_or(lines[0].text).to_ascii_lowercase();
        if !limited || !(start.starts_with("<!doctype html") || start.starts_with("<html")) {
            return Step::Skip(1);
        }
        let last = lines[lines.len() - 1];
        let text = &source[lines[0].start..last.start + last.text.len()];
        let end = text.rfind("</html>").map_or(text.len(), |at| at + "</html>".len());
        let count = lines.partition_point(|line| line.start < lines[0].start + end);
        let (mut head, mut text) = ("[web page without scripts, styles, metadata and looks]", read(&text[..end]));
        let mut spelling = Spelling::default();
        spelling.leave_out("scripts, styles, metadata and looks of the page");
        if long {
            // Its own lines, and no longer those of the output.
            let mut page = Page::new(&text, Room::ALL);
            excerpt::shorten(&mut page, LONG);
            if !page.left_out.is_empty() {
                head = "[web page without scripts, styles, metadata and looks; the lines that are left have new numbers]";
                spelling.leave_out("the lines that a note in brackets names");
                text = page.text();
            }
        }
        spelling.text = format!("{head}\n{text}");
        Step::Spell(count, spelling)
    });
}

fn read(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    // Whether the start of each open wrapper was worth showing.
    let mut wrappers: Vec<(&str, bool)> = Vec::new();
    while let Some(at) = rest.find('<') {
        add(&mut out, &rest[..at]);
        rest = &rest[at..];
        if let Some(after) = rest.strip_prefix("<!--") {
            rest = after.find("-->").map_or("", |end| &after[end + 3..]);
            continue;
        }
        let end = tag_end(rest);
        let tag = &rest[..end];
        rest = &rest[end..];
        let name = tag.trim_start_matches(['<', '/']).split(|letter: char| !letter.is_ascii_alphanumeric()).next().unwrap_or("").to_ascii_lowercase();
        if !tag.starts_with("</") && HIDDEN.contains(&name.as_str()) {
            let close = format!("</{name}");
            let after = rest.to_ascii_lowercase().find(&close).unwrap_or(rest.len());
            rest = &rest[after..];
            rest = &rest[tag_end(rest)..];
        } else if let Some(wrapper) = WRAPPERS.iter().find(|wrapper| **wrapper == name) {
            let shown = if tag.starts_with("</") {
                wrappers.iter().rposition(|(open, _)| open == wrapper).is_none_or(|at| wrappers.remove(at).1)
            } else {
                let short = without_looks(tag);
                wrappers.push((wrapper, short.contains(' ')));
                short.contains(' ')
            };
            if shown {
                out += &without_looks(tag);
            } else if name == "div" {
                out.push('\n');
            }
        } else if !name.is_empty() && !METADATA.contains(&name.as_str()) {
            out += &without_looks(tag);
        }
    }
    add(&mut out, rest);
    // One element for each line would be mostly empty lines by now.
    let lines = out.lines().map(str::trim_end).filter(|line| !line.trim().is_empty());
    lines.collect::<Vec<_>>().join("\n")
}

/// Where a tag ends. A `>` within quotes does not end it.
fn tag_end(text: &str) -> usize {
    let mut quote = None;
    for (at, letter) in text.char_indices() {
        match (quote, letter) {
            (None, '>') => return at + 1,
            (None, '"' | '\'') => quote = Some(letter),
            (Some(open), _) if open == letter => quote = None,
            _ => {}
        }
    }
    text.len()
}

/// Text with one space wherever it has several.
fn add(out: &mut String, text: &str) {
    for (index, line) in text.split('\n').enumerate() {
        if index > 0 {
            out.push('\n');
        }
        let start = line.len() - line.trim_start().len();
        if start > 0 && !out.ends_with(['\n', ' ']) && !out.is_empty() {
            out.push(' ');
        }
        *out += &line.split_whitespace().collect::<Vec<_>>().join(" ");
        if line.trim() != "" && line.ends_with(' ') {
            out.push(' ');
        }
    }
}

fn without_looks(tag: &str) -> String {
    let inner = tag.trim_start_matches('<').trim_end_matches('>').trim_end_matches('/');
    let end = inner.find(char::is_whitespace).unwrap_or(inner.len());
    let mut out = format!("<{}", &inner[..end]);
    let mut rest = inner[end..].trim_start();
    while !rest.is_empty() {
        let name = rest.find(|letter: char| letter == '=' || letter.is_whitespace()).unwrap_or(rest.len());
        let mut length = name;
        if rest[name..].starts_with('=') {
            let value = &rest[name + 1..];
            length = name
                + 1
                + match value.chars().next() {
                    Some(quote @ ('"' | '\'')) => value[1..].find(quote).map_or(value.len(), |end| end + 2),
                    _ => value.find(char::is_whitespace).unwrap_or(value.len()),
                };
        }
        if ATTRIBUTES.contains(&rest[..name].to_ascii_lowercase().as_str()) {
            out.push(' ');
            out += &rest[..length];
        }
        rest = rest[length.max(1)..].trim_start();
    }
    out.push('>');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::{Room, try_pass};
    use crate::tokens;

    #[test]
    fn of_a_very_long_page_the_headings_stay() {
        let part = |n: usize| {
            format!("<h2 id=\"part-{n}\" class=\"x\">Part {n}</h2>\n<p>{}</p>\n", format!("Some words about number {n} that explain it. ").repeat(40))
        };
        let text = format!("<!doctype html>\n<html>\n<body>\n{}</body>\n</html>", (0..100).map(part).collect::<String>());
        let mut page = Page::new(&text, Room::new(4000, 60_000));
        page.long = true;
        shorten(&mut page);
        let short = page.text();
        assert!(short.starts_with("[web page without scripts, styles, metadata and looks; the lines that are left have new numbers]\n<html>\n<body>\n<h2 id=\"part-0\">Part 0</h2>\n<p>Some words"), "{short}");
        assert!((0..100).all(|n| short.contains(&format!("Part {n}</h2>"))), "{short}");
        assert!(tokens::count(&short) < LONG + 500 && short.contains(" not shown]\n<h2 id="), "{}", tokens::count(&short));
        assert_eq!(page.left_out.len(), 2);
    }

    #[test]
    fn keeps_what_a_reader_sees() {
        let text = "$ curl\n<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n  <title>A  page</title>\n  <style>a > b { color: red }</style>\n  <script src=\"x.js\">if (a < b) {}</script>\n</head>\n<body class='wide \"x\"'>\n  <!-- <b>no</b> -->\n  <p style=\"x\">Hello <a class=y href=\"/a?b>c\" data-z>there</a>, you.\n  <input type=text disabled value='1'/>\n  <svg><path d=\"M0 0\"/></svg></p>\n</body>\n</html>\ndone";
        let (short, left_out) = try_pass(text, Room::new(10, 20), shorten);
        assert_eq!(
            short,
            "$ curl\n[web page without scripts, styles, metadata and looks]\n<html lang=\"en\">\n<head>\n<title>A page</title>\n</head>\n<body>\n<p>Hello <a href=\"/a?b>c\">there</a>, you.\n<input type=text value='1'>\n</p>\n</body>\n</html>\ndone"
        );
        assert_eq!(left_out, ["scripts, styles, metadata and looks of the page"]);
        assert_eq!(try_pass(text, Room::ALL, shorten).0, text);
    }

    #[test]
    fn unwraps_what_is_only_there_for_looks() {
        let text = "<meta charset=utf-8><link href=a.css><div class=x><div id=top><span class=k>let</span> <span>a</span></div><div>b</div></div></span><p>c";
        assert_eq!(read(text), "<div id=top>let a</div>\nb\n</span><p>c");
    }

    #[test]
    fn survives_broken_pages() {
        for text in ["<html <", "<html><script>x", "<html><a href=\"x", "<html><!-- x", "<html>é<é>", "<html><a =x ==>"] {
            read(text);
        }
    }
}
