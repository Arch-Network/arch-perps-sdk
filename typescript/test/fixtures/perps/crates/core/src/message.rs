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
    /// The builder paid a fee on each fill of this order: a frontend or a
    /// program the owner approved (`ApproveBuilderFee`). With no slippage
    /// margin either, the order signs as v1, whose bytes end before both.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder: Option<BuilderFee>,
}

/// What an order pays its builder: `fee_ppm` of each fill's value.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize,
)]
pub struct BuilderFee {
    pub builder: Key,
    pub fee_ppm: u32,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

/// The tag of an order with no `slippage_margin` and no builder, signed over
/// the bytes before them.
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
        if self.slippage_margin == 0 && self.builder.is_none() {
            // The last two fields: `slippage_margin`, a u64, and `builder`,
            // here the one byte of `None`.
            bytes.truncate(bytes.len() - 9);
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

/// The tag of an `OrderWithExits` whose order is signed as v1, over that
/// order's bytes.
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

/// The `valid_until_ms` of an API key that lapses only when its owner revokes
/// it.
pub const API_KEY_NEVER_LAPSES: u64 = 0;

/// The owner lets `agent` sign for `account` until `valid_until_ms`, or until
/// it is revoked at [`API_KEY_NEVER_LAPSES`], or moves the end of a key it
/// already approved. Signed by the owner's wallet: see [`OwnerSigned`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize)]
pub struct ApproveApiKey {
    pub account: Key,
    pub agent: Key,
    pub valid_until_ms: u64,
    /// When this approval can no longer be submitted.
    pub expires_at_ms: u64,
    /// Above every nonce the account has approved or revoked a key with.
    pub nonce: u64,
}

impl Signable for ApproveApiKey {
    const TAG: &'static str = "arch-perps/api-key-approve/v1";
}

/// The owner withdraws a key it approved.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize)]
pub struct RevokeApiKey {
    pub account: Key,
    pub agent: Key,
    pub expires_at_ms: u64,
    pub nonce: u64,
}

impl Signable for RevokeApiKey {
    const TAG: &'static str = "arch-perps/api-key-revoke/v1";
}

/// The owner lets `builder` charge up to `max_fee_ppm` of each fill's value
/// on the orders that name it, or changes that most; zero withdraws the
/// approval. Signed by the owner's wallet: see [`OwnerSigned`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, BorshSerialize, BorshDeserialize)]
pub struct ApproveBuilderFee {
    pub account: Key,
    pub builder: Key,
    pub max_fee_ppm: u32,
    /// When this approval can no longer be submitted.
    pub expires_at_ms: u64,
    /// One more than the nonce of the account's last builder approval.
    pub nonce: u64,
}

impl Signable for ApproveBuilderFee {
    const TAG: &'static str = "arch-perps/builder-fee-approve/v1";
}

/// A message the account's owner signs with its wallet. Wallets sign BIP-322
/// over text, not a raw digest, so the owner signs [`challenge`]: the
/// message's digest as 64 lowercase hex characters, the shape of an Arch
/// transaction's hash, which every wallet that signs Arch transactions signs.
/// `signature` is the BIP-322 "simple" proof for the account's P2TR address
/// with no script tree; the server verifies it, the engine never sees it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OwnerSigned<T> {
    #[serde(flatten)]
    pub body: T,
    pub signature: Sig,
}

/// What the owner's wallet signs for `message`.
pub fn challenge<T: Signable>(exchange: &Key, message: &T) -> String {
    hex::encode(digest(exchange, message))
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
            builder: None,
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
    fn an_order_with_no_slippage_margin_is_signed_as_v1() {
        let alice = keypair(1);
        let exchange = Key([9; 32]);
        let v1 = order(Key::of(&alice));
        let (tag, bytes) = v1.signing();
        assert_eq!(tag, ORDER_V1_TAG);
        assert_eq!(bytes.len() + 9, borsh::to_vec(&v1).unwrap().len());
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
            exits(v1).signing().1.len() + 9,
            borsh::to_vec(&exits(order(Key::of(&alice)))).unwrap().len()
        );
        assert_eq!(exits(raised.body).signing().0, OrderWithExits::TAG);
    }

    #[test]
    fn an_order_with_a_builder_is_signed_as_v2_over_every_byte() {
        let alice = keypair(1);
        let exchange = Key([9; 32]);
        let builder = BuilderFee {
            builder: Key([5; 32]),
            fee_ppm: 500,
        };
        for slippage_margin in [0, 10] {
            let v2 = Order {
                isolated_margin: 100,
                slippage_margin,
                builder: Some(builder),
                ..order(Key::of(&alice))
            };
            assert_eq!(v2.signing(), (Order::TAG, borsh::to_vec(&v2).unwrap()));
            let signed = Signed::new(&exchange, v2, &alice);
            assert!(signed.verify(&exchange));
            for changed in [
                None,
                Some(BuilderFee {
                    fee_ppm: 501,
                    ..builder
                }),
                Some(BuilderFee {
                    builder: Key([6; 32]),
                    ..builder
                }),
            ] {
                let mut moved = signed.clone();
                moved.body.builder = changed;
                assert!(!moved.verify(&exchange));
            }
            let json = serde_json::to_value(&signed).unwrap();
            assert_eq!(json["builder"]["fee_ppm"], 500);
            let back: Signed<Order> = serde_json::from_value(json).unwrap();
            assert_eq!(back, signed);
            let exits = OrderWithExits {
                order: signed.body,
                take_profit: 1,
                stop_loss: 0,
            };
            assert_eq!(exits.signing().0, OrderWithExits::TAG);
        }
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
