import { asciiBytes } from "../chain/bytes.js";

// ABI constants of the perps program and the engine's signed messages, transcribed from this repository's `perps/` tree:
// pinned by `test/perps/abi.test.ts` and, for the messages, `perps/crates/core/tests/vectors.json`.

/** `PerpsInstruction`'s Borsh variant tags, one byte each (`perps/program/src/instruction.rs:8-43`). */
export const CREATE_ACCOUNT_TAG = 2;
export const SET_AGENT_TAG = 3;
export const DEPOSIT_TAG = 4;
export const WITHDRAW_TAG = 5;
export const REQUEST_WITHDRAW_TAG = 6;
export const CANCEL_WITHDRAW_TAG = 7;
export const EXECUTE_WITHDRAW_TAG = 8;

/** PDA seeds (`perps/program/src/processor.rs:32-35`). */
export const AUTHORITY_SEED: Uint8Array = asciiBytes("authority");
export const VAULT_SEED: Uint8Array = asciiBytes("vault");
export const ACCOUNT_SEED: Uint8Array = asciiBytes("account");

/** `Account`: its discriminator and `#[repr(C)]` size (`perps/program/src/state.rs:11`, `:49-74`). */
export const ACCOUNT_DISCRIMINATOR: Uint8Array = asciiBytes("PXACCNT1");
export const ACCOUNT_SIZE = 176;

/** The signing tags of the messages an account's owner or agent signs (`perps/crates/core/src/message.rs:116-244`). */
export const RFQ_TAG = "arch-perps/rfq/v1";
export const ORDER_TAG = "arch-perps/order/v1";
export const ORDER_WITH_EXITS_TAG = "arch-perps/order-with-exits/v1";
/** An order that states its `slippage_margin` or a builder, signed over every field (`perps/crates/core/src/message.rs`). */
export const ORDER_V2_TAG = "arch-perps/order/v2";
/** An `OrderWithExits` whose order is signed as v2. */
export const ORDER_WITH_EXITS_V2_TAG = "arch-perps/order-with-exits/v2";
export const CANCEL_TAG = "arch-perps/cancel/v1";
export const MARGIN_TAG = "arch-perps/margin/v1";
export const LEVERAGE_TAG = "arch-perps/leverage/v1";
export const AUTH_TAG = "arch-perps/auth/v1";
/** The tags the owner's wallet signs an API key's approval and revocation under (`perps/crates/core/src/message.rs:308-337`). */
export const API_KEY_APPROVE_TAG = "arch-perps/api-key-approve/v1";
export const API_KEY_REVOKE_TAG = "arch-perps/api-key-revoke/v1";
/** The tag the owner's wallet signs a builder's fee approval under (`perps/crates/core/src/message.rs`, `ApproveBuilderFee`). */
export const BUILDER_FEE_APPROVE_TAG = "arch-perps/builder-fee-approve/v1";

/** `OrderKind`'s Borsh variant tags (`perps/crates/core/src/message.rs:124-135`). */
export const ORDER_KIND_MARKET = 0;
export const ORDER_KIND_RFQ = 1;
export const ORDER_KIND_LIMIT = 2;
export const ORDER_KIND_TRIGGER = 3;

export const PPM = 1_000_000n;

/** How long an agent's registration lasts from the transaction that sets it, and how close to its end `fund` renews it. */
export const AGENT_TTL_SECONDS = 30 * 24 * 60 * 60;
export const AGENT_RENEW_WITHIN_SECONDS = 7 * 24 * 60 * 60;

/**
 * The engine's rules for API keys (`perps/crates/engine/src`): an account holds at most eight live keys, a key's end is
 * any time ahead of the engine's clock or none (`API_KEY_NEVER_LAPSES`, `perps/crates/core/src/message.rs`), and an
 * approval or a revocation can be submitted for at most ten minutes ahead of the engine's clock. The SDK measures both
 * from the engine's clock as the list read states it (`checked_at_ms`), never the device's: a key lasts thirty days
 * from it unless the request names its end or its lifetime, and a signed change five minutes, which a wallet prompt left
 * open longer outlives.
 */
export const API_KEY_TTL_DEFAULT_MS = 30 * 24 * 60 * 60 * 1_000;
/** The `valid_until_ms` an approval signs for a key that lapses only when it is revoked. */
export const API_KEY_NEVER_LAPSES = 0;
/** The latest instant an ISO time states, so a key's end always reads back as one. */
export const API_KEY_LATEST_END_MS = 8_640_000_000_000_000;
export const API_KEY_CHANGE_TTL_MS = 5 * 60 * 1_000;
/** The SDK's ceiling on the keys a list read states, far over the engine's eight, so that no list is read without one. */
export const API_KEYS_LIST_MAX = 64;
/** The most a builder fee may be on any engine (`MAX_BUILDER_FEE_PPM`, `perps/crates/engine/src/config.rs`): 0.1%. An engine may allow less, which `PerpsBuilders.maxFeePpm` states. */
export const BUILDER_FEE_MAX_PPM = 1_000;
/** A bound on the builders list a parse takes, past the engine's own cap (`MAX_BUILDERS`, 10), which the list states. */
export const BUILDERS_LIST_MAX = 64;

/** An `Auth` proof and an order that fills now or never live a minute, as the engine's own client signs them (`perps/crates/client/src/api.rs:164-172`, `:245-261`). */
export const SIGNED_TTL_MS = 60_000;
/** A resting order's life, under the engine's default ceiling of 120 days (`perps/crates/engine/src/config.rs:135-137`), which no route serves. */
export const RESTING_ORDER_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

/** The widths the engine folds its one-minute candles into (`Interval`, `perps/crates/client/src/api.rs:90-105`), finest first. */
export const CANDLE_INTERVALS = ["1m", "5m", "15m", "1h", "4h", "1d"] as const;
/** The most candles one read is served (`CANDLES_MAX`, `perps/crates/server/src/api.rs:149`). */
export const CANDLES_LIMIT_MAX = 1_000;

/** The most funding readings the engine keeps and one read is served: thirty days of five minutes (`KEPT`, `perps/crates/server/src/funding.rs:14`). */
export const FUNDING_LIMIT_MAX = 8_640;

/** The most trades one read of a market's latest is served (`TRADES_MAX`, `perps/crates/server/src/api.rs`). */
export const MARKET_TRADES_LIMIT_MAX = 200;

/** The engine indexes its markets by a `u16` and its configuration refuses more (`EngineConfig::validate`, `perps/crates/engine/src/config.rs`): the most a list of them, or of one entry a market, holds. */
export const MARKETS_MAX = 0xffff;
/** The fills the engine keeps for an account's read (`FILLS_PER_ACCOUNT`, `perps/crates/server/src/app.rs`). */
export const ACCOUNT_FILLS_MAX = 200;
/** The orders the engine keeps for an account's history (`ORDERS_PER_ACCOUNT`, `perps/crates/engine/src/history.rs`). */
export const ORDER_HISTORY_MAX = 200;
/** The funding payments the engine keeps for an account (`FUNDING_LOG_KEPT`, `perps/crates/engine/src/state.rs`). */
export const FUNDING_PAYMENTS_MAX = 720;
/** A resting order holds a take-profit and a stop-loss at most (`OrderWithExits`, `perps/crates/core/src/message.rs`). */
export const ORDER_EXITS_MAX = 2;
/**
 * The engine caps an account's open orders by its configuration (`max_open_orders`, 50 by default,
 * `perps/crates/engine/src/config.rs`), which no route serves, and names no cap on the fills one order's answer states.
 * These two are the SDK's own ceilings, far over either, so that no list is read without one.
 */
export const OPEN_ORDERS_MAX = 4_096;
export const ORDER_FILLS_MAX = 4_096;
/**
 * The most positions one `closeAll` names and the most orders one `cancelAll` names, checked before either list is
 * read: an account holds a position a market at most and no more open orders than `OPEN_ORDERS_MAX`.
 */
export const CLOSE_ALL_MAX = MARKETS_MAX;
export const CANCEL_ALL_MAX = OPEN_ORDERS_MAX;

/** `POST v2/withdraw` answers once the chain has processed the withdrawal, which the engine waits a minute for (`perps/crates/client/src/chain.rs:204-232`). */
export const WITHDRAW_TIMEOUT_MS = 75_000;

/**
 * The first configured market's id. A market's id is its place in the engine's configured list, and `v2/markets`
 * serves that list in order, less the retired ones (`perps/crates/engine/src/view.rs`, `market_views`): this market
 * is the first listed unless it is retired, and what is listed says so.
 */
export const PERPS_FIRST_MARKET_ID = 0;
