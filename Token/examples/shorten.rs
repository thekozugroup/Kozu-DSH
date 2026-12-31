//! Shortens an output from standard input, for a look at what a model reads:
//! `npm test | cargo run --example shorten -- "npm test" 4000`. With a budget
//! of 0 nothing is left out.

use std::io::Read;

fn main() -> std::io::Result<()> {
    let mut words = std::env::args().skip(1);
    let command = words.next().unwrap_or_default();
    let budget: usize = words.next().and_then(|word| word.parse().ok()).unwrap_or(4000);
    let mut output = String::new();
    std::io::stdin().read_to_string(&mut output)?;
    match dsh_token::shorten(&output, &command, (budget > 0).then_some(budget)) {
        None => print!("{output}"),
        Some(short) => {
            print!("{}", short.text);
            eprintln!("{} -> {} tokens; left out: {}; {}", short.before, short.after, short.left_out.join("; "), short.printed);
        }
    }
    Ok(())
}
