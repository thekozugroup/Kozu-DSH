//! A file as DeepSeek Harness reads it for a model, with `12: ` before every
//! line. A tab costs less than a colon and a space, and a blank line needs no
//! number. The text of the file stays as it is, to the last letter.

/// The same with shorter numbers, or `None` for anything of another form.
pub fn renumber(output: &str) -> Option<String> {
    const HEAD: &str = "</path>\n<type>file</type>\n<content>\n";
    let start = output.strip_prefix("<path>")?.find(HEAD)? + "<path>".len() + HEAD.len();
    // The last line says which part of the file this is, below a blank one.
    let end = output.strip_suffix(")\n</content>")?.rfind('\n')?;
    let body = output.get(start..end)?.strip_suffix('\n')?;
    let first: usize = body.split_once(": ")?.0.parse().ok()?;
    let mut out = String::with_capacity(output.len());
    out += &output[..start];
    for (number, line) in (first..).zip(body.split('\n')) {
        let text = line.strip_prefix(&number.to_string())?.strip_prefix(": ")?;
        if number == first || !text.is_empty() {
            out += &format!("{number}\t{text}");
        }
        out.push('\n');
    }
    out += &output[end..];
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
            renumber(&read(8, &lines, end)).as_deref(),
            Some(
                "<path>/a/b.rs</path>\n<type>file</type>\n<content>\n8\t\n9\tfn a() {\n\n11\t\tb(); \n12\t    // 7: c\n13\t12\t13\n14\t   \n\n16\t}\n\n\n(Showing lines 8-17 of 40. Use offset=18 to continue.)\n</content>"
            )
        );
    }

    #[test]
    fn anything_else_stays_as_it_is() {
        let whole = read(1, &["a", "b"], "End of file - total 2 lines");
        assert!(renumber(&whole).is_some());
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
            assert_eq!(renumber(&other), None, "{other}");
        }
    }
}
