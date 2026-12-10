//! The messages a taker or the maker signs, and how they are signed.
//!
//! A signature is BIP-340 Schnorr over
//! `sha256(sha256(tag) || sha256(tag) || exchange || borsh(message))`. The tag
//! names the message type and the exchange address names the deployment, so a
//! signature is good for one kind of message on one exchange.

use bitcoin::{
    key::Keypair,
    secp256k1::{schnorr::Signature, Message, Secp256k1, XOnlyPublicKey},
};
use borsh::{BorshDeserialize, BorshSerialize};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::key::{Key, Sig};

#[derive(
    Clone,
    Copy,
    Debug,
    PartialEq,
    Eq,
    Hash,
    Serialize,
    Deserialize,
    BorshSerialize,
    BorshDeserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum Side {
    Buy,
    Sell,
}

impl Side {
    pub fn opposite(self) -> Self {
        match self {
            Side::Buy => Side::Sell,
            Side::Sell => Side::Buy,
        }
    }

    /// `lots` signed from this side's point of view: positive when buying.
    pub fn signed(self, lots: u64) -> i64 {
        let lots = i64::try_from(lots).unwrap_or(i64::MAX);
        match self {
            Side::Buy => lots,
            Side::Sell => -lots,
        }
    }

    /// Whether `price` is at least as good as `limit` for this side.
    pub fn accepts(self, price: u64, limit: u64) -> bool {
        match self {
            Side::Buy => price <= limit,
            Side::Sell => price >= limit,
        }
    }

    /// Whether `a` is a strictly better price than `b` for this side.
    pub fn better(self, a: u64, b: u64) -> bool {
        match self {
            Side::Buy => a < b,
            Side::Sell => a > b,
        }
    }
}

/// A message with a signing tag.
pub trait Signable: BorshSerialize {
    const TAG: &'static str;

    /// The tag a signature over this message names, and the bytes it covers.
    fn signing(&self) -> (&'static str, Vec<u8>) {
        // Borsh into a Vec cannot fail.
        (Self::TAG, borsh::to_vec(self).unwrap_or_default())
    }
}

/// One size tier of a quote: the maker buys at `bid` and sells at `ask` any
/// single clip of up to `max_lots`.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize,
)]
pub struct QuoteLevel {
    pub max_lots: u64,
    pub bid: u64,
    pub ask: u64,
}

/// The maker's two-sided price for a market. While it is live the engine
/// fills takers at it without asking the maker again; a price a taker was
/// handed earlier is checked against the latest one, which is the maker's
/// last look.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize)]
pub struct Quote {
    pub market: u16,
    /// Rises with every quote for a market. A newer quote replaces the older.
    pub seq: u64,
    /// Zero for a standing quote. Otherwise the request this answers, with a
    /// single level sized for it.
    pub rfq_id: u64,
    /// When a standing quote runs out. On an answer to a request, when its
    /// price does, if that is sooner than the request's own time to be
    /// taken; zero for an answer that names none.
    pub expires_at_ms: u64,
    /// Tiers in ascending `max_lots`; a larger tier is never priced better.
    pub levels: Vec<QuoteLevel>,
}

impl Signable for Quote {
    const TAG: &'static str = "arch-perps/quote/v1";
}

/// The maker's quotes for many markets under one signature, so a maker of
/// every market signs once a pass and not once a market. Each is judged as
/// one sent alone is.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize)]
pub struct QuoteList {
    pub quotes: Vec<Quote>,
}

impl Signable for QuoteList {
    const TAG: &'static str = "arch-perps/quotes/v1";
}

/// A taker asking for a price for a size, without saying which way.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize)]
pub struct RfqRequest {
    pub account: Key,
    pub market: u16,
    pub lots: u64,
    pub nonce: u64,
}

impl Signable for RfqRequest {
    const TAG: &'static str = "arch-perps/rfq/v1";
}

#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize,
)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OrderKind {
    /// Fill now at the maker's price, or not at all.
    Market,
    /// Take the price of request `rfq_id`, subject to the maker's last look.
    Rfq { rfq_id: u64 },
    /// Fill at `limit_price` or better, now or later. While it waits it is
    /// liquidity other takers can trade against.
    Limit,
    /// Becomes a market order once the mark price is at or beyond
    /// `trigger_price` (at or above it when `above`, else at or below).
    Trigger { trigger_price: u64, above: bool },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize)]
pub struct Order {
    pub account: Key,
    pub market: u16,
    pub side: Side,
    pub lots: u64,
    pub kind: OrderKind,
    /// The worst price accepted: the most a buy pays, the least a sell takes.
    /// Zero means no limit, which a limit order may not use.
    pub limit_price: u64,
    /// Only ever shrink the position, never open or flip one.
    pub reduce_only: bool,
    pub expires_at_ms: u64,
    /// Unique per account among its unexpired orders.
    pub nonce: u64,
    /// Collateral atoms this order sets aside for its position alone: zero
    /// for cross margin. It opens an isolated position, or adds to the margin
    /// of one the order grows.
    #[serde(default)]
    pub isolated_margin: u64,
    /// Of `isolated_margin`, what the client counted for a fill as far as
    /// `limit_price` giving up against the mark. A fill at a better price
    /// keeps back the part it did not give up. Zero signs the order as v1,
    /// whose bytes end before this field.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub slippage_margin: u64,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

/// The tag of an order with no `slippage_margin`, signed over the bytes
/// before it.
pub const ORDER_V1_TAG: &str = "arch-perps/order/v1";

impl Order {
    pub fn has_limit(&self) -> bool {
        self.limit_price != 0
    }

    /// Whether `price` is within the order's limit.
    pub fn accepts(&self, price: u64) -> bool {
        !self.has_limit() || self.side.accepts(price, self.limit_price)
    }
}

impl Signable for Order {
    const TAG: &'static str = "arch-perps/order/v2";

    fn signing(&self) -> (&'static str, Vec<u8>) {
        let mut bytes = borsh::to_vec(self).unwrap_or_default();
        if self.slippage_margin == 0 {
            // `slippage_margin` is the last field, a u64.
            bytes.truncate(bytes.len() - 8);
            (ORDER_V1_TAG, bytes)
        } else {
            (Self::TAG, bytes)
        }
    }
}

/// A limit order or a stop with the take-profit and the stop-loss that close
/// what it opens, signed as one, so neither half is accepted without the
/// other. Each exit is a trigger price, zero for none: the engine holds them
/// with the order and, as it fills, places each as a reduce-only stop on the
/// other side for what the fill opened.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize)]
pub struct OrderWithExits {
    pub order: Order,
    pub take_profit: u64,
    pub stop_loss: u64,
}

/// The tag of an `OrderWithExits` whose order has no `slippage_margin`,
/// signed over the order's v1 bytes.
pub const ORDER_WITH_EXITS_V1_TAG: &str = "arch-perps/order-with-exits/v1";

impl Signable for OrderWithExits {
    const TAG: &'static str = "arch-perps/order-with-exits/v2";

    fn signing(&self) -> (&'static str, Vec<u8>) {
        let (order_tag, mut bytes) = self.order.signing();
        bytes.extend_from_slice(&self.take_profit.to_le_bytes());
        bytes.extend_from_slice(&self.stop_loss.to_le_bytes());
        let tag = if order_tag == ORDER_V1_TAG {
            ORDER_WITH_EXITS_V1_TAG
        } else {
            Self::TAG
        };
        (tag, bytes)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize)]
pub struct Cancel {
    pub account: Key,
    pub order_id: u64,
}

impl Signable for Cancel {
    const TAG: &'static str = "arch-perps/cancel/v1";
}

/// Moves collateral between an account's free balance and the margin of its
/// isolated position in `market`: into the position when `delta` is positive,
/// out of it when negative.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize)]
pub struct AdjustMargin {
    pub account: Key,
    pub market: u16,
    pub delta: i64,
    /// Above every nonce the account has adjusted margin or set leverage
    /// with before.
    pub nonce: u64,
}

impl Signable for AdjustMargin {
    const TAG: &'static str = "arch-perps/margin/v1";
}

/// Sets the leverage an account's cross position in `market` is margined at:
/// it must hold `1 / leverage` of the position's value to open or grow it,
/// where that is more than the market asks of everyone.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize)]
pub struct SetLeverage {
    pub account: Key,
    pub market: u16,
    /// In hundredths: 500 is 5x. From 1x to the market's largest.
    pub leverage_x100: u32,
    /// Above every nonce the account has adjusted margin or set leverage
    /// with before.
    pub nonce: u64,
}

impl Signable for SetLeverage {
    const TAG: &'static str = "arch-perps/leverage/v1";
}

/// Proves control of an account to read its private state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize)]
pub struct Auth {
    pub account: Key,
    pub expires_at_ms: u64,
}

impl Signable for Auth {
    const TAG: &'static str = "arch-perps/auth/v1";
}

fn digest<T: Signable>(exchange: &Key, message: &T) -> [u8; 32] {
    let (tag, bytes) = message.signing();
    let tag = Sha256::digest(tag.as_bytes());
    let mut hasher = Sha256::new();
    hasher.update(tag);
    hasher.update(tag);
    hasher.update(exchange.0);
    hasher.update(bytes);
    hasher.finalize().into()
}

pub fn sign<T: Signable>(exchange: &Key, message: &T, keypair: &Keypair) -> Sig {
    let secp = Secp256k1::new();
    let message = Message::from_digest(digest(exchange, message));
    Sig(secp.sign_schnorr_no_aux_rand(&message, keypair).serialize())
}

pub fn verify<T: Signable>(exchange: &Key, message: &T, signer: &Key, signature: &Sig) -> bool {
    let Ok(public) = XOnlyPublicKey::from_slice(&signer.0) else {
        return false;
    };
    let Ok(signature) = Signature::from_slice(&signature.0) else {
        return false;
    };
    let secp = Secp256k1::verification_only();
    let message = Message::from_digest(digest(exchange, message));
    secp.verify_schnorr(&signature, &message, &public).is_ok()
}

/// A message with the key that signed it. The signer is the account's owner
/// or the agent the owner registered on chain; which keys may sign for whom
/// is the engine's check, not this type's.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Signed<T> {
    #[serde(flatten)]
    pub body: T,
    pub signer: Key,
    pub signature: Sig,
}

impl<T: Signable> Signed<T> {
    pub fn new(exchange: &Key, body: T, keypair: &Keypair) -> Self {
        let signature = sign(exchange, &body, keypair);
        Self {
            body,
            signer: Key::of(keypair),
            signature,
        }
    }

    pub fn verify(&self, exchange: &Key) -> bool {
        verify(exchange, &self.body, &self.signer, &self.signature)
    }
}

#[cfg(test)]
mod tests {
    use bitcoin::secp256k1::SecretKey;

    use super::*;

    fn keypair(byte: u8) -> Keypair {
        let secp = Secp256k1::new();
        Keypair::from_secret_key(&secp, &SecretKey::from_slice(&[byte; 32]).unwrap())
    }

    fn order(account: Key) -> Order {
        Order {
            account,
            market: 0,
            side: Side::Buy,
            lots: 10,
            kind: OrderKind::Rfq { rfq_id: 7 },
            limit_price: 0,
            reduce_only: false,
            expires_at_ms: 1_000,
            nonce: 1,
            isolated_margin: 0,
            slippage_margin: 0,
        }
    }

    #[test]
    fn a_signature_binds_message_signer_and_exchange() {
        let alice = keypair(1);
        let exchange = Key([9; 32]);
        let signed = Signed::new(&exchange, order(Key::of(&alice)), &alice);
        assert!(signed.verify(&exchange));

        // Another exchange.
        assert!(!signed.verify(&Key([8; 32])));
        // Another message.
        let mut changed = signed.clone();
        changed.body.lots = 11;
        assert!(!changed.verify(&exchange));
        // Another signer.
        let mut forged = signed.clone();
        forged.signer = Key::of(&keypair(2));
        assert!(!forged.verify(&exchange));
        // Another message type with the same bytes would need the same tag.
        let cancel = Cancel {
            account: Key::of(&alice),
            order_id: 1,
        };
        assert!(!verify(
            &exchange,
            &cancel,
            &signed.signer,
            &signed.signature
        ));
    }

    #[test]
    fn a_list_of_quotes_is_signed_whole_and_as_nothing_else() {
        let maker = keypair(1);
        let exchange = Key([9; 32]);
        let quote = |market| Quote {
            market,
            seq: 7,
            rfq_id: 0,
            expires_at_ms: 9,
            levels: vec![QuoteLevel {
                max_lots: 1,
                bid: 99,
                ask: 101,
            }],
        };
        let list = QuoteList {
            quotes: vec![quote(0), quote(1)],
        };
        let signed = Signed::new(&exchange, list, &maker);
        assert!(signed.verify(&exchange));

        // A quote changed, one dropped, or their order.
        let mut changed = signed.clone();
        changed.body.quotes[1].levels[0].ask = 100;
        assert!(!changed.verify(&exchange));
        let mut shorter = signed.clone();
        shorter.body.quotes.pop();
        assert!(!shorter.verify(&exchange));
        let mut swapped = signed.clone();
        swapped.body.quotes.swap(0, 1);
        assert!(!swapped.verify(&exchange));

        // A list of one is not that quote signed alone, nor the other way.
        let alone = Signed::new(&exchange, quote(0), &maker);
        let of_one = QuoteList {
            quotes: vec![quote(0)],
        };
        assert!(!verify(&exchange, &of_one, &alone.signer, &alone.signature));
        let listed = Signed::new(&exchange, of_one, &maker);
        assert!(!verify(
            &exchange,
            &quote(0),
            &listed.signer,
            &listed.signature
        ));
    }

    #[test]
    fn an_order_with_no_slippage_margin_is_signed_as_v1() {
        let alice = keypair(1);
        let exchange = Key([9; 32]);
        let v1 = order(Key::of(&alice));
        let (tag, bytes) = v1.signing();
        assert_eq!(tag, ORDER_V1_TAG);
        assert_eq!(bytes.len() + 8, borsh::to_vec(&v1).unwrap().len());
        let json = serde_json::to_value(Signed::new(&exchange, v1.clone(), &alice)).unwrap();
        assert!(json.get("slippage_margin").is_none());

        let v2 = Order {
            isolated_margin: 100,
            slippage_margin: 10,
            ..v1
        };
        assert_eq!(v2.signing(), (Order::TAG, borsh::to_vec(&v2).unwrap()));
        let signed = Signed::new(&exchange, v2, &alice);
        assert!(signed.verify(&exchange));
        // The field is signed: an order that drops it does not verify.
        let mut dropped = signed.clone();
        dropped.body.slippage_margin = 0;
        assert!(!dropped.verify(&exchange));
        let mut raised = signed;
        raised.body.slippage_margin = 11;
        assert!(!raised.verify(&exchange));

        // An order with exits takes its order's version.
        let exits = |order| OrderWithExits {
            order,
            take_profit: 0,
            stop_loss: 1,
        };
        assert_eq!(exits(v1.clone()).signing().0, ORDER_WITH_EXITS_V1_TAG);
        assert_eq!(
            exits(v1).signing().1.len() + 8,
            borsh::to_vec(&exits(order(Key::of(&alice)))).unwrap().len()
        );
        assert_eq!(exits(raised.body).signing().0, OrderWithExits::TAG);
    }

    #[test]
    fn signed_messages_are_flat_json() {
        let alice = keypair(1);
        let exchange = Key([9; 32]);
        let signed = Signed::new(&exchange, order(Key::of(&alice)), &alice);
        let json = serde_json::to_value(&signed).unwrap();
        assert_eq!(json["side"], "buy");
        assert_eq!(json["kind"]["type"], "rfq");
        assert_eq!(json["kind"]["rfq_id"], 7);
        assert!(json["signature"].is_string());
        let back: Signed<Order> = serde_json::from_value(json).unwrap();
        assert_eq!(back, signed);
        assert!(back.verify(&exchange));
    }

    #[test]
    fn sides_compare_prices() {
        assert!(Side::Buy.accepts(100, 100));
        assert!(!Side::Buy.accepts(101, 100));
        assert!(Side::Sell.accepts(100, 100));
        assert!(!Side::Sell.accepts(99, 100));
        assert!(Side::Buy.better(99, 100));
        assert!(Side::Sell.better(101, 100));
        assert_eq!(Side::Sell.signed(5), -5);
    }
}
