use serde::Serialize;

/// Why the engine refused a request. The label is what the API returns.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reject {
    #[error("the signature does not verify")]
    BadSignature,
    #[error("the signer may not act for this account")]
    NotAuthorized,
    #[error("the account does not exist on chain")]
    UnknownAccount,
    #[error("no such market")]
    UnknownMarket,
    #[error("the size is zero or above the market's limit")]
    BadSize,
    #[error("the order is malformed")]
    BadOrder,
    #[error("the order has expired or lives too long")]
    BadExpiry,
    #[error("the nonce was already used")]
    NonceUsed,
    #[error("too many open orders")]
    TooManyOrders,
    #[error("the account has used too many order nonces that have not expired; sign shorter expiries or wait for the earliest")]
    TooManyNonces,
    #[error("the exchange holds as many resting orders as it takes")]
    OrdersFull,
    #[error("the exchange remembers as many order nonces as it takes")]
    NoncesFull,
    #[error("the exchange holds as many accounts as it takes; the account's collateral stays on chain, its owner's to withdraw there")]
    AccountsFull,
    #[error("the exchange holds as many requests for quote as it takes; ask again shortly")]
    RfqsFull,
    #[error("the account has too many requests for quote on record; ask again in a minute")]
    TooManyRfqs,
    #[error("no such order")]
    UnknownOrder,
    #[error("no such request for quote, or it has expired")]
    UnknownRfq,
    #[error("the order does not match the request for quote")]
    RfqMismatch,
    #[error("the maker gives no price for this size now")]
    NoQuote,
    #[error("the price is beyond the order's limit")]
    PriceLimit,
    #[error("the maker's price has moved since the quote; ask again")]
    LastLook,
    #[error("not enough margin")]
    InsufficientMargin,
    #[error("the position's margin mode does not allow this")]
    MarginMode,
    #[error("the leverage is under 1x or over the market's largest")]
    BadLeverage,
    #[error("the position would exceed the market's limit")]
    PositionLimit,
    #[error("a reduce-only order may only shrink the position")]
    ReduceOnly,
    #[error("the maker cannot take more risk on this side")]
    MakerCapacity,
    #[error("the market's price is stale")]
    StaleMark,
    #[error("the amount is more than the account can withdraw now")]
    InsufficientFunds,
    #[error("a withdrawal is already in flight")]
    WithdrawInFlight,
    #[error("the amount is not yet settled on chain; try again shortly")]
    NotSettled,
    #[error("the engine is halted")]
    Halted,
    #[error("the market is closed for a share split of its underlying")]
    MarketClosed,
    #[error("the account no longer holds the position the batch was built for")]
    PositionChanged,
    #[error("the market's lot or mark is no longer what the batch was built for")]
    MarketChanged,
    #[error("the account has as many live API keys as it may; revoke one first")]
    ApiKeysFull,
    #[error("an API key must be a key other than the account's own")]
    BadApiKey,
    #[error("a builder must be an account the engine holds, other than the account and the exchange's own")]
    BadBuilder,
    #[error("the builder holds less than a builder must")]
    BuilderBelowMinimum,
    #[error("the account has approved as many builders as it may; withdraw one first")]
    BuildersFull,
    #[error("the builder fee is above what the exchange allows")]
    BuilderFeeTooHigh,
    #[error("the owner has not approved this builder for this fee")]
    BuilderNotApproved,
}

impl Reject {
    pub fn label(&self) -> String {
        format!("{self:?}")
            .chars()
            .fold(String::new(), |mut out, c| {
                if c.is_uppercase() && !out.is_empty() {
                    out.push('_');
                }
                out.push(c.to_ascii_lowercase());
                out
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_are_snake_case() {
        assert_eq!(Reject::InsufficientMargin.label(), "insufficient_margin");
        assert_eq!(Reject::NoQuote.label(), "no_quote");
        assert_eq!(Reject::MarginMode.label(), "margin_mode");
        assert_eq!(Reject::TooManyNonces.label(), "too_many_nonces");
        assert_eq!(Reject::OrdersFull.label(), "orders_full");
        assert_eq!(Reject::NoncesFull.label(), "nonces_full");
        assert_eq!(Reject::AccountsFull.label(), "accounts_full");
        assert_eq!(Reject::RfqsFull.label(), "rfqs_full");
        assert_eq!(Reject::TooManyRfqs.label(), "too_many_rfqs");
        assert_eq!(Reject::ApiKeysFull.label(), "api_keys_full");
        assert_eq!(Reject::BadApiKey.label(), "bad_api_key");
        assert_eq!(Reject::BuilderFeeTooHigh.label(), "builder_fee_too_high");
        assert_eq!(Reject::BuilderNotApproved.label(), "builder_not_approved");
    }
}
