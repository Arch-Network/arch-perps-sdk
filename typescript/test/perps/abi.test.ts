import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { TOKEN_PROGRAM_ID } from "../../src/internal/chain/ata.js";
import { bytesToHex, hexToBytes } from "../../src/internal/chain/bytes.js";
import type { Instruction } from "../../src/internal/chain/compile.js";
import { AUTH_TAG, CANCEL_TAG, LEVERAGE_TAG, MARGIN_TAG, ORDER_TAG, ORDER_V2_TAG, ORDER_WITH_EXITS_TAG, ORDER_WITH_EXITS_V2_TAG, RFQ_TAG } from "../../src/internal/perps/constants.js";
import { LAST_LOOK, PERPS_ERRORS, perpsRefusalKind } from "../../src/internal/perps/errors.js";
import { cancelWithdrawInstruction, createAccountInstruction, depositInstruction, executeWithdrawInstruction, registerAgentInstruction, requestWithdrawInstruction, revokeAgentInstruction, setAgentInstruction, withdrawInstruction, type PerpsKeys } from "../../src/internal/perps/instructions.js";
import { accountAddress, agentRegistryAddress, authorityAddress, vaultAddress } from "../../src/internal/perps/pda.js";
import { decodePerpsAccount, decodePerpsAgentRegistry, MalformedPerpsAccountError, MalformedPerpsAgentRegistryError } from "../../src/internal/perps/state.js";
import { fakePubkey } from "./synthetic.js";

// The perps program's ABI as `perps/program/src` states it: instruction data byte for byte, account metas in
// `builders.rs` order, the `Account` layout at its `#[repr(C)]` offsets, and the error tables read from the Rust
// sources themselves, so a variant added there fails here.

// A deployment `perps-admin localnet` made on a regtest validator (arch-network 0.13.1), read back on 2026-11-19: the
// vault and the maker's collateral account were found at the addresses derived here, the vault's token authority the
// derived authority.
const PROGRAM = "7a88915886a36ff489862a5fe27e492f4387552268850b1254a7427cbab58d08";
const EXCHANGE = "9aeaea12a60fd55ec6e4f9e68871503c5eff9990a5e74c64944b6f80f9246529";
const MAKER = "e74b85bfb4a8adbc5b7069b45fccdfb8960fb1845d929c532f107bf2557797ae";
const MAKER_ACCOUNT =
  "50584143434e54319aeaea12a60fd55ec6e4f9e68871503c5eff9990a5e74c64944b6f80f9246529e74b85bfb4a8adbc5b7069b45fccdfb8960fb1845d929c532f107bf2557797ae" +
  "0000000000000000000000000000000000000000000000000000000000000000005039278c04000000000000000000000000000000000000000000000000000000000000" +
  "000000000000000000000000005039278c0400000000000000000000ff01000000000000";

const KEYS: PerpsKeys = { programId: hexToBytes(PROGRAM), exchange: hexToBytes(EXCHANGE) };
const OWNER = fakePubkey(0x42);
const OPERATOR = fakePubkey(0x77);
const AGENT = fakePubkey(0x99);
const TOKEN_ACCOUNT = fakePubkey(0x11);

const VAULT = bytesToHex(vaultAddress(KEYS.programId, KEYS.exchange));
const AUTHORITY = bytesToHex(authorityAddress(KEYS.programId, KEYS.exchange));
const ACCOUNT = bytesToHex(accountAddress(KEYS.programId, KEYS.exchange, OWNER));
const SYSTEM = "00".repeat(32);
const TOKEN = bytesToHex(TOKEN_PROGRAM_ID);

/** `[pubkey, "s" signer, "w" writable]` per account, as `AccountMeta::new` / `new_readonly` state them. */
function metas(instruction: Instruction): string[] {
  return instruction.accounts.map((meta) => `${bytesToHex(meta.pubkey)}${meta.is_signer ? " s" : ""}${meta.is_writable ? " w" : ""}`);
}

function source(path: string): string {
  return readFileSync(new URL(`../fixtures/perps/${path}`, import.meta.url), "utf8");
}

describe("addresses", () => {
  it("derives the additional registry as the native program's golden vector", () => {
    expect(bytesToHex(agentRegistryAddress(hexToBytes("11".repeat(32)), hexToBytes("22".repeat(32)), hexToBytes("33".repeat(32))))).toBe("cc9d462466cb6b83e11b96e629a6f4669ff56efc9d66e3cac5e595cb2d17c64a");
    expect(agentRegistryAddress(KEYS.programId, KEYS.exchange, OWNER)).not.toEqual(accountAddress(KEYS.programId, KEYS.exchange, OWNER));
    expect(agentRegistryAddress(KEYS.programId, KEYS.exchange, OWNER)).not.toEqual(agentRegistryAddress(KEYS.programId, KEYS.exchange, AGENT));
  });
  it("derives the vault, its authority and an owner's account as the chain holds them", () => {
    expect(VAULT).toBe("cdfab2c5ddd618b9bd66dd237b28abc3fab3fefc92d98a2270dd8d3241fe1058");
    expect(AUTHORITY).toBe("c1cbb00a77149b343c4a2dc31e8abc29255abe0106e3e942c92d34cb7ddb630a");
    expect(bytesToHex(accountAddress(KEYS.programId, KEYS.exchange, hexToBytes(MAKER)))).toBe("849463bd8067aa7d3c799143d19cb406bb24f3874463892c5cef5ea3411c99dc");
  });
});

describe("instructions", () => {
  it("appends RegisterAgent and RevokeAgent at tags 10 and 11, with the native golden bytes and metas", () => {
    const keys: PerpsKeys = { programId: hexToBytes("11".repeat(32)), exchange: hexToBytes("22".repeat(32)) };
    const owner = hexToBytes("33".repeat(32));
    const agent = hexToBytes("44".repeat(32));
    const registry = "cc9d462466cb6b83e11b96e629a6f4669ff56efc9d66e3cac5e595cb2d17c64a";
    const collateral = bytesToHex(accountAddress(keys.programId, keys.exchange, owner));
    const register = registerAgentInstruction(keys, { owner, agent, expiresAt: 0x0102_0304_0506_0708n });
    expect(bytesToHex(register.data)).toBe(`0a${"44".repeat(32)}0807060504030201`);
    expect(metas(register)).toEqual([`${"33".repeat(32)} s w`, "22".repeat(32), collateral, `${registry} w`, SYSTEM]);
    const revoke = revokeAgentInstruction(keys, { owner, agent });
    expect(bytesToHex(revoke.data)).toBe(`0b${"44".repeat(32)}`);
    expect(metas(revoke)).toEqual([`${"33".repeat(32)} s`, "22".repeat(32), `${collateral} w`, `${registry} w`]);
    const variants = [...source("program/src/instruction.rs").matchAll(/^ {4}([A-Z][A-Za-z]+)[ ,{]/gm)].map((match) => match[1]);
    expect(variants.slice(10, 12)).toEqual(["RegisterAgent", "RevokeAgent"]);
  });
  it("CreateAccount: tag 2 and the owner; payer, exchange, account, system program", () => {
    const ix = createAccountInstruction(KEYS, { payer: OWNER, owner: OWNER });
    expect(bytesToHex(ix.program_id)).toBe(PROGRAM);
    expect(bytesToHex(ix.data)).toBe(`02${bytesToHex(OWNER)}`);
    expect(metas(ix)).toEqual([`${bytesToHex(OWNER)} s w`, EXCHANGE, `${ACCOUNT} w`, SYSTEM]);
  });

  it("SetAgent: tag 3, the agent and an i64 expiry; owner, exchange, account", () => {
    const ix = setAgentInstruction(KEYS, { owner: OWNER, agent: AGENT, expiresAt: 1_800_000_000n });
    expect(bytesToHex(ix.data)).toBe(`03${bytesToHex(AGENT)}00d2496b00000000`);
    expect(metas(ix)).toEqual([`${bytesToHex(OWNER)} s`, EXCHANGE, `${ACCOUNT} w`]);
    expect(bytesToHex(setAgentInstruction(KEYS, { owner: OWNER, agent: AGENT, expiresAt: -1n }).data).endsWith("ffffffffffffffff")).toBe(true);
  });

  it("Deposit: tag 4 and the amount; depositor, exchange, account, vault, source, token program", () => {
    const ix = depositInstruction(KEYS, { depositor: OWNER, owner: OWNER, source: TOKEN_ACCOUNT, amount: 250_000_000n });
    expect(bytesToHex(ix.data)).toBe("0480b2e60e00000000");
    expect(metas(ix)).toEqual([`${bytesToHex(OWNER)} s`, `${EXCHANGE} w`, `${ACCOUNT} w`, `${VAULT} w`, `${bytesToHex(TOKEN_ACCOUNT)} w`, TOKEN]);
  });

  it("Withdraw: tag 5, the amount and the withdraw sequence; owner and operator sign", () => {
    const ix = withdrawInstruction(KEYS, { owner: OWNER, operator: OPERATOR, destination: TOKEN_ACCOUNT, amount: 1_000_000n, withdrawSeq: 3n });
    expect(bytesToHex(ix.data)).toBe("0540420f00000000000300000000000000");
    expect(metas(ix)).toEqual([`${bytesToHex(OWNER)} s`, `${bytesToHex(OPERATOR)} s`, `${EXCHANGE} w`, `${ACCOUNT} w`, `${VAULT} w`, AUTHORITY, `${bytesToHex(TOKEN_ACCOUNT)} w`, TOKEN]);
  });

  it("RequestWithdraw, CancelWithdraw and ExecuteWithdraw: tags 6, 7 and 8", () => {
    const request = requestWithdrawInstruction(KEYS, { owner: OWNER, amount: 5n });
    expect(bytesToHex(request.data)).toBe("060500000000000000");
    expect(metas(request)).toEqual([`${bytesToHex(OWNER)} s`, EXCHANGE, `${ACCOUNT} w`]);
    const cancel = cancelWithdrawInstruction(KEYS, { owner: OWNER });
    expect(bytesToHex(cancel.data)).toBe("07");
    expect(metas(cancel)).toEqual(metas(request));
    const execute = executeWithdrawInstruction(KEYS, { owner: OWNER, destination: TOKEN_ACCOUNT });
    expect(bytesToHex(execute.data)).toBe("08");
    expect(metas(execute)).toEqual([`${bytesToHex(OWNER)} s`, `${EXCHANGE} w`, `${ACCOUNT} w`, `${VAULT} w`, AUTHORITY, `${bytesToHex(TOKEN_ACCOUNT)} w`, TOKEN]);
  });

  it("keeps existing variant tags when new instructions are appended", () => {
    const variants = [...source("program/src/instruction.rs").matchAll(/^ {4}([A-Z][A-Za-z]+)[ ,{]/gm)].map((match) => match[1]);
    const existing = ["Init", "SetConfig", "CreateAccount", "SetAgent", "Deposit", "Withdraw", "RequestWithdraw", "CancelWithdraw", "ExecuteWithdraw", "Settle"];
    expect(variants.slice(0, existing.length)).toEqual(existing);
  });
});

describe("the collateral account", () => {
  it("decodes an account read from the chain", () => {
    const account = decodePerpsAccount(hexToBytes(MAKER_ACCOUNT));
    expect([bytesToHex(account.exchange), bytesToHex(account.owner), bytesToHex(account.agent)]).toEqual([EXCHANGE, MAKER, SYSTEM]);
    expect([account.balance, account.depositedTotal, account.withdrawnTotal, account.withdrawSeq, account.pendingWithdraw]).toEqual([5_000_000_000_000n, 5_000_000_000_000n, 0n, 0n, 0n]);
    expect([account.bump, account.version]).toEqual([255, 1]);
  });

  it("reads every field at its offset", () => {
    const data = hexToBytes(MAKER_ACCOUNT);
    const view = new DataView(data.buffer);
    data.set(AGENT, 72);
    view.setBigUint64(104, 11n, true);
    view.setBigUint64(112, 12n, true);
    view.setBigUint64(120, 13n, true);
    view.setBigUint64(128, 14n, true);
    view.setBigInt64(136, -15n, true);
    view.setBigInt64(144, 1_800_000_000n, true);
    view.setBigUint64(152, 17n, true);
    view.setBigUint64(160, 18n, true);
    expect(decodePerpsAccount(data)).toMatchObject({ agent: AGENT, balance: 11n, settleSeq: 12n, withdrawSeq: 13n, pendingWithdraw: 14n, pendingWithdrawReadyAt: -15n, agentExpiresAt: 1_800_000_000n, depositedTotal: 17n, withdrawnTotal: 18n });
  });

  it("refuses another length or discriminator", () => {
    expect(() => decodePerpsAccount(hexToBytes(MAKER_ACCOUNT).subarray(1))).toThrow(MalformedPerpsAccountError);
    expect(() => decodePerpsAccount(hexToBytes(`50584558${MAKER_ACCOUNT.slice(8)}`))).toThrow(MalformedPerpsAccountError);
  });
});

describe("additional agent registry", () => {
  // Matches `agent_registry_layout_and_bytes_are_frozen` in the native program.
  const vector = "50584147454e5431" + "22".repeat(32) + "33".repeat(32) + "ff01000000000000" +
    "44".repeat(32) + "0807060504030201" + "00".repeat(240) + "55".repeat(32) + "ff".repeat(8);

  it("decodes the native 400-byte vector, including empty slots and signed expiries", () => {
    const registry = decodePerpsAgentRegistry(hexToBytes(vector));
    expect(registry).toEqual({
      exchange: hexToBytes("22".repeat(32)), owner: hexToBytes("33".repeat(32)), bump: 255, version: 1,
      grants: [
        { agent: hexToBytes("44".repeat(32)), expiresAt: 0x0102_0304_0506_0708n },
        ...Array.from({ length: 6 }, () => ({ agent: new Uint8Array(32), expiresAt: 0n })),
        { agent: hexToBytes("55".repeat(32)), expiresAt: -1n },
      ],
    });
  });

  it("refuses another length, discriminator or version", () => {
    expect(() => decodePerpsAgentRegistry(hexToBytes(vector).subarray(1))).toThrow(MalformedPerpsAgentRegistryError);
    expect(() => decodePerpsAgentRegistry(hexToBytes(`00${vector.slice(2)}`))).toThrow(MalformedPerpsAgentRegistryError);
    const unknown = hexToBytes(vector);
    unknown[73] = 2;
    expect(() => decodePerpsAgentRegistry(unknown)).toThrow(MalformedPerpsAgentRegistryError);
  });
});

describe("signed messages", () => {
  it("signs under every tag the engine declares but the maker's quotes", () => {
    const declared = [...source("crates/core/src/message.rs").matchAll(/const TAG: &'static str = "([^"]+)";/g)].map(([, tag]) => tag);
    expect(declared).toEqual(["arch-perps/quote/v1", "arch-perps/quotes/v1", RFQ_TAG, ORDER_V2_TAG, ORDER_WITH_EXITS_V2_TAG, CANCEL_TAG, MARGIN_TAG, LEVERAGE_TAG, AUTH_TAG]);
    const v1 = (name: string): string | undefined => new RegExp(`pub const ${name}: &str = "([^"]+)";`).exec(source("crates/core/src/message.rs"))?.[1];
    expect([v1("ORDER_V1_TAG"), v1("ORDER_WITH_EXITS_V1_TAG")]).toEqual([ORDER_TAG, ORDER_WITH_EXITS_TAG]);
  });

  it("carries an order's fields in the order the engine declares them", () => {
    const body = /pub struct Order \{([\s\S]*?)\n\}/.exec(source("crates/core/src/message.rs"))?.[1] ?? "";
    expect([...body.matchAll(/^ {4}pub (\w+):/gm)].map(([, field]) => field)).toEqual(["account", "market", "side", "lots", "kind", "limit_price", "reduce_only", "expires_at_ms", "nonce", "isolated_margin", "slippage_margin"]);
    const adjust = /pub struct AdjustMargin \{([\s\S]*?)\n\}/.exec(source("crates/core/src/message.rs"))?.[1] ?? "";
    expect([...adjust.matchAll(/^ {4}pub (\w+): (\w+)/gm)].map(([, field, type]) => `${field ?? ""}: ${type ?? ""}`)).toEqual(["account: Key", "market: u16", "delta: i64", "nonce: u64"]);
    const leverage = /pub struct SetLeverage \{([\s\S]*?)\n\}/.exec(source("crates/core/src/message.rs"))?.[1] ?? "";
    expect([...leverage.matchAll(/^ {4}pub (\w+): (\w+)/gm)].map(([, field, type]) => `${field ?? ""}: ${type ?? ""}`)).toEqual(["account: Key", "market: u16", "leverage_x100: u32", "nonce: u64"]);
  });
});

describe("error tables", () => {
  it("names every program error by the code and label the program declares", () => {
    const declared = [...source("program/src/error.rs").matchAll(/^ {4}\((\w+), (\d+), "(\w+)"\),$/gm)].map(([, name, code, label]) => ({ code: Number(code), name, msg: label }));
    expect(declared.length).toBeGreaterThan(30);
    expect(PERPS_ERRORS).toEqual(declared);
  });

  it("gives every engine refusal a kind, the maker's last look its own label", () => {
    const body = /pub enum Reject \{([\s\S]*?)\n\}/.exec(source("crates/engine/src/error.rs"))?.[1] ?? "";
    const labels = [...body.matchAll(/^ {4}([A-Z]\w+),$/gm)].map(([, variant = ""]) => variant.replace(/(?!^)([A-Z])/g, "_$1").toLowerCase());
    expect(labels).toContain(LAST_LOOK);
    const kinds = Object.fromEntries(labels.map((label) => [label, perpsRefusalKind(422, label)]));
    const special = { no_quote: "insufficient-liquidity", maker_capacity: "insufficient-liquidity", halted: "unavailable", stale_mark: "unavailable", not_settled: "unavailable", orders_full: "unavailable", nonces_full: "unavailable", rfqs_full: "unavailable", accounts_full: "unavailable" };
    expect(kinds).toEqual({ ...Object.fromEntries(labels.map((label) => [label, "rejected"])), ...special });
    expect([kinds[LAST_LOOK], kinds["price_limit"], kinds["insufficient_margin"], kinds["margin_mode"], kinds["bad_leverage"]]).toEqual(["rejected", "rejected", "rejected", "rejected", "rejected"]);
    // An account at its own cap is refused until it cancels or its nonces expire; the exchange at its cap, only for now.
    expect([kinds["too_many_orders"], kinds["too_many_nonces"], kinds["orders_full"], kinds["nonces_full"]]).toEqual(["rejected", "rejected", "unavailable", "unavailable"]);
    expect([kinds["too_many_rfqs"], kinds["rfqs_full"], kinds["accounts_full"]]).toEqual(["rejected", "unavailable", "unavailable"]);
  });

  it("reads the API's own statuses by remedy", () => {
    expect([perpsRefusalKind(401, "unauthorized"), perpsRefusalKind(400, "bad_request"), perpsRefusalKind(404, "not_found"), perpsRefusalKind(502, "chain_unknown"), perpsRefusalKind(503, "busy"), perpsRefusalKind(503, undefined), perpsRefusalKind(429, undefined)]).toEqual(["rejected", "rejected", "rejected", "unavailable", "unavailable", "unavailable", "unavailable"]);
  });
});
