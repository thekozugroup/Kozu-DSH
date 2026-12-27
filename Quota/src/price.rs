//! Money, in whole nano-dollars so that sums never drift.

use serde::{Deserialize, Serialize};

/// A billionth of a dollar.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
pub struct Nanos(u64);

impl Nanos {
    /// `None` when it is not an amount: negative, or not finite.
    pub fn from_usd(usd: f64) -> Option<Self> {
        // The cast stops at the largest value instead of wrapping.
        (usd.is_finite() && usd >= 0.0).then(|| Self((usd * 1e9).round() as u64))
    }

    pub fn usd(self) -> f64 {
        self.0 as f64 / 1e9
    }

    pub fn saturating_add(self, other: Self) -> Self {
        Self(self.0.saturating_add(other.0))
    }
}

/// `partial`: some requests in it had no price or no token counts.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Money {
    pub usd: f64,
    pub partial: bool,
}

/// `input` includes `cached` and `cache_write`.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub input: u64,
    pub output: u64,
    pub cached: u64,
    pub cache_write: u64,
    pub total: u64,
}

/// Dollars per million tokens.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Price {
    input: f64,
    output: f64,
    cached_input: Option<f64>,
    cache_write: Option<f64>,
}

impl Price {
    /// `None` when the price is not usable. Some catalogues say -1 for "it varies".
    pub fn cost(&self, tokens: &Tokens) -> Option<Nanos> {
        let fresh = tokens
            .input
            .saturating_sub(tokens.cached)
            .saturating_sub(tokens.cache_write);
        let mut cost: u128 = 0;
        for (tokens, price) in [
            (fresh, self.input),
            (tokens.cached, self.cached_input.unwrap_or(self.input)),
            (tokens.cache_write, self.cache_write.unwrap_or(self.input)),
            (tokens.output, self.output),
        ] {
            if !price.is_finite() || price < 0.0 {
                return None;
            }
            // Dollars per million tokens are millionths of a dollar per token.
            // In millionths of those, any published price is a whole number.
            let price = (price * 1e6).round() as u64;
            cost = cost.checked_add(u128::from(tokens) * u128::from(price))?;
        }
        u64::try_from(cost.checked_add(500)? / 1000).ok().map(Nanos)
    }
}
