//! Web pages: text, links and form fields stay. Scripts, styles, pictures drawn
//! in the page and attributes for looks go.

use crate::page::{Page, Spelling, Step};

/// Elements that hold nothing to read.
const HIDDEN: [&str; 5] = ["script", "style", "svg", "noscript", "template"];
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

/// Only where there is no room for the whole page, as its markup may be the point.
pub fn shorten(page: &mut Page) {
    let (source, limited) = (page.source, page.room.is_limited());
    page.each(|lines| {
        let start = lines[0].text.trim_start().get(..14).unwrap_or(lines[0].text).to_ascii_lowercase();
        if !limited || !(start.starts_with("<!doctype html") || start.starts_with("<html")) {
            return Step::Skip(1);
        }
        let last = lines[lines.len() - 1];
        let text = &source[lines[0].start..last.start + last.text.len()];
        let end = text.rfind("</html>").map_or(text.len(), |at| at + "</html>".len());
        let count = lines.partition_point(|line| line.start < lines[0].start + end);
        let mut spelling = Spelling { text: read(&text[..end]), left_out: Vec::new() };
        spelling.leave_out("scripts, styles and looks of the page");
        Step::Spell(count, spelling)
    });
}

fn read(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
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
        } else if !name.is_empty() {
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

    #[test]
    fn keeps_what_a_reader_sees() {
        let text = "$ curl\n<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n  <title>A  page</title>\n  <style>a > b { color: red }</style>\n  <script src=\"x.js\">if (a < b) {}</script>\n</head>\n<body class='wide \"x\"'>\n  <!-- <b>no</b> -->\n  <p style=\"x\">Hello <a class=y href=\"/a?b>c\" data-z>there</a>, you.\n  <input type=text disabled value='1'/>\n  <svg><path d=\"M0 0\"/></svg></p>\n</body>\n</html>\ndone";
        let (short, left_out) = try_pass(text, Room::new(10, 20), shorten);
        assert_eq!(
            short,
            "$ curl\n<html lang=\"en\">\n<head>\n<title>A page</title>\n</head>\n<body>\n<p>Hello <a href=\"/a?b>c\">there</a>, you.\n<input type=text value='1'>\n</p>\n</body>\n</html>\ndone"
        );
        assert_eq!(left_out, ["scripts, styles and looks of the page"]);
        assert_eq!(try_pass(text, Room::ALL, shorten).0, text);
    }

    #[test]
    fn survives_broken_pages() {
        for text in ["<html <", "<html><script>x", "<html><a href=\"x", "<html><!-- x", "<html>é<é>", "<html><a =x ==>"] {
            read(text);
        }
    }
}
