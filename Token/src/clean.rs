//! What a terminal shows of an output: no colours, and of a line that was
//! drawn over, the last state. Line numbers stay the same.

use std::borrow::Cow;

pub fn clean(text: &str) -> Cow<'_, str> {
    if !text.contains(['\u{1b}', '\r', '\u{8}']) {
        return Cow::Borrowed(text);
    }
    let plain = without_escapes(text);
    let mut out = String::with_capacity(plain.len());
    for (index, line) in plain.split('\n').enumerate() {
        if index > 0 {
            out.push('\n');
        }
        // A progress display returns to the start of the line and writes it anew.
        let shown = line.split('\r').rfind(|state| !state.trim().is_empty()).unwrap_or("");
        for letter in shown.chars() {
            if letter == '\u{8}' {
                out.pop();
            } else {
                out.push(letter);
            }
        }
    }
    Cow::Owned(out)
}

/// The text without the control sequences of a terminal (ECMA-48).
fn without_escapes(text: &str) -> Cow<'_, str> {
    if !text.contains('\u{1b}') {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('\u{1b}') {
        out.push_str(&rest[..at]);
        let after = &rest[at + 1..];
        let bytes = after.as_bytes();
        let length = match bytes.first() {
            // Colours, cursor moves: parameters, then one final letter.
            Some(b'[') => bytes[1..].iter().position(|byte| matches!(byte, 0x40..=0x7E)).map(|end| end + 2),
            // Titles and links, up to a bell or a string terminator.
            Some(b']') => {
                let end = after.find(['\u{7}', '\u{1b}', '\n']);
                end.map(|end| match bytes[end] {
                    7 => end + 1,
                    0x1b => end + 2,
                    _ => end,
                })
            }
            Some(b'(' | b')') => Some(2),
            Some(_) => Some(after.chars().next().map_or(0, char::len_utf8)),
            None => Some(0),
        };
        rest = after.get(length.unwrap_or(after.len())..).unwrap_or("");
    }
    out.push_str(rest);
    Cow::Owned(out)
}

#[cfg(test)]
mod tests {
    use super::clean;

    #[test]
    fn shows_what_a_terminal_shows() {
        assert_eq!(clean("plain\n  text  \n"), "plain\n  text  \n");
        assert_eq!(clean("\u{1b}[1;31merror\u{1b}[0m: no\n"), "error: no\n");
        assert_eq!(clean("10%\r\u{1b}[K50%\r100%\ndone"), "100%\ndone");
        assert_eq!(clean("one\r\ntwo\r\n"), "one\ntwo\n");
        assert_eq!(clean("\u{1b}]8;;https://a.b\u{1b}\\link\u{1b}]8;;\u{7} x"), "link x");
        assert_eq!(clean("a|\u{8}/\u{8}-"), "a-");
        assert_eq!(clean("cut \u{1b}[3"), "cut ");
        assert_eq!(clean("\u{1b}é\u{1b}"), "");
    }
}
