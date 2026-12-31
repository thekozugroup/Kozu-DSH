//! How many tokens a text costs, without a tokenizer.
//!
//! The usual rule of four characters a token counts tool output far too low:
//! digits, paths and punctuation cost two to three times as much as prose. The
//! weights below were fitted to the tokenizer of DeepSeek V4 on source code,
//! documents and command output. On text they had not seen, half of the
//! estimates were within 4% of the real count, and nine of ten within 13%.

/// In hundredths of a token.
const WORD: usize = 117;
const DIGITS: usize = 157;
const SIGN: usize = 54;
const BREAK: usize = 116;
const GAP: usize = 73;
const WIDE: usize = 71;

/// The estimated number of tokens in `text`.
pub fn count(text: &str) -> usize {
    hundredths(text).div_ceil(100)
}

/// The same for lines of a text, with their ends.
pub fn count_lines<'a>(lines: impl Iterator<Item = &'a str>) -> usize {
    lines.map(|line| hundredths(line) + BREAK).sum::<usize>().div_ceil(100)
}

fn hundredths(text: &str) -> usize {
    let bytes = text.as_bytes();
    let run = |from: usize, same: fn(&u8) -> bool| bytes[from..].iter().take_while(|byte| same(byte)).count();
    let mut sum = 0;
    let mut at = 0;
    while let Some(&byte) = bytes.get(at) {
        at += match byte {
            // A word ends where a capital follows a small letter.
            b'a'..=b'z' | b'A'..=b'Z' => {
                sum += WORD;
                let capitals = run(at, u8::is_ascii_uppercase);
                capitals + run(at + capitals, u8::is_ascii_lowercase)
            }
            b'0'..=b'9' => {
                let length = run(at, u8::is_ascii_digit);
                sum += DIGITS * length.div_ceil(3);
                length
            }
            b'\n' => {
                sum += BREAK;
                run(at, |byte| *byte == b'\n')
            }
            // One space belongs to the word after it.
            b' ' | b'\t' => {
                let length = run(at, |byte| matches!(byte, b' ' | b'\t'));
                sum += if length > 1 { GAP } else { 0 };
                length
            }
            0..=127 => {
                sum += SIGN;
                bytes[at..].iter().take_while(|next| **next == byte).count()
            }
            _ => {
                // Counted once for each character, at its first byte.
                sum += if byte >= 0xC0 { WIDE } else { 0 };
                1
            }
        };
    }
    sum
}

#[cfg(test)]
mod tests {
    use super::{count, count_lines};

    #[test]
    fn counts_kinds_of_text_apart() {
        assert_eq!(count(""), 0);
        assert_eq!(count("hello world"), 3);
        // Four characters a token would say 5 for both.
        assert!(count("2026-12-31T08:03:13Z") > count("a quiet little house"));
        assert_eq!(count("漢字"), 2);
        assert_eq!(count("\n\n\n"), count("\n"));
        assert_eq!(count_lines(["a", "b", "c"].into_iter()), count("a\nb\nc\n"));
    }
}
