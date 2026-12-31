//! A file as DeepSeek Harness reads it for a model, with `12: ` before every
//! line. A tab costs less than a colon and a space, and a blank line needs no
//! number. The text of the file stays as it is, to the last letter. Only the
//! lines of a log are written as their values.

use crate::{command, form, tokens};

/// In a log so many lines share one number.
const STEP: usize = 20;

/// The same in fewer tokens, or `None` for anything of another form.
pub fn shorten(output: &str) -> Option<String> {
    const HEAD: &str = "</path>\n<type>file</type>\n<content>\n";
    let path = output.strip_prefix("<path>")?;
    let path = &path[..path.find(HEAD)?];
    let start = "<path>".len() + path.len() + HEAD.len();
    // The last line says which part of the file this is, below a blank one.
    let end = output.strip_suffix(")\n</content>")?.rfind('\n')?;
    let body = output.get(start..end)?.strip_suffix('\n')?;
    let first: usize = body.split_once(": ")?.0.parse().ok()?;
    let lines: Vec<&str> = (first..).zip(body.split('\n')).map(|(number, line)| text(number, line)).collect::<Option<_>>()?;
    let numbered = number(first, &lines);
    let log = if command::is_log(path) { spell_log(first, &lines) } else { None };
    let shortest = log.filter(|log| tokens::count(log) < tokens::count(&numbered)).unwrap_or(numbered);
    Some(format!("{}{shortest}{}", &output[..start], &output[end..]))
}

/// A line without the number that it has to have.
fn text(number: usize, line: &str) -> Option<&str> {
    line.strip_prefix(&number.to_string())?.strip_prefix(": ")
}

fn number(first: usize, lines: &[&str]) -> String {
    let mut out = String::new();
    for (number, line) in (first..).zip(lines) {
        if number == first || !line.is_empty() {
            out += &format!("{number}\t{line}");
        }
        out.push('\n');
    }
    out
}

fn spell_log(first: usize, lines: &[&str]) -> Option<String> {
    let rows = form::rows(lines)?;
    let mut out = String::new();
    for (index, line) in lines.iter().enumerate() {
        let number = first + index;
        if index == 0 || number.is_multiple_of(STEP) {
            out += &format!("[line {number}:]\n");
        }
        out += rows.get(&index).map_or(*line, String::as_str);
        out.push('\n');
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(first: usize, lines: &[&str], end: &str) -> String {
        let lines: Vec<String> = lines.iter().enumerate().map(|(index, line)| format!("{}: {line}\n", first + index)).collect();
        format!("<path>/a/b.rs</path>\n<type>file</type>\n<content>\n{}\n({end})\n</content>", lines.concat())
    }

    #[test]
    fn the_text_of_every_line_stays() {
        let lines = ["", "fn a() {", "", "\tb(); ", "    // 7: c", "12\t13", "   ", "", "}", ""];
        let end = "Showing lines 8-17 of 40. Use offset=18 to continue.";
        assert_eq!(
            shorten(&read(8, &lines, end)).as_deref(),
            Some(
                "<path>/a/b.rs</path>\n<type>file</type>\n<content>\n8\t\n9\tfn a() {\n\n11\t\tb(); \n12\t    // 7: c\n13\t12\t13\n14\t   \n\n16\t}\n\n\n(Showing lines 8-17 of 40. Use offset=18 to continue.)\n</content>"
            )
        );
    }

    #[test]
    fn anything_else_stays_as_it_is() {
        let whole = read(1, &["a", "b"], "End of file - total 2 lines");
        assert!(shorten(&whole).is_some());
        for other in [
            whole.replace("2: b", "3: b"),
            whole.replace("2: b", "b"),
            whole.replace("file</type>", "directory</type>"),
            whole.replace("\n\n(", "\n("),
            format!("{whole}\n[a note of another plugin]"),
            format!("a\n{whole}"),
            read(1, &[], "End of file - total 0 lines"),
            String::new(),
            "<path></path>\n<type>file</type>\n<content>\n)\n</content>".to_owned(),
        ] {
            assert_eq!(shorten(&other), None, "{other}");
        }
    }
}
