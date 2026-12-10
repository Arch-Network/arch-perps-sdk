import { hexToBytes } from "../chain/bytes.js";
import { TransactionError } from "../chain/transaction-error.js";
import type { NetworkId } from "./registry.js";
import type { PreparedPerpsFund } from "./core-types.js";

/** Bumped when the payload's JSON shape changes; execution refuses any other tag before a phase is reported. */
export const PERPS_PAYLOAD_FORMAT = "arch-prime.perps.v1";

/**
 * Freezes the funding the user agreed to: the exchange, the owner, the amount, the agent to register and what the
 * deposit draws on. Whether the account exists and which agent it holds are read again at the press.
 */
export interface PerpsFundPayload {
  readonly format: typeof PERPS_PAYLOAD_FORMAT;
  readonly networkId: NetworkId;
  readonly action: "fund";
  readonly programId: string;
  readonly exchange: string;
  /** 64 hex characters: the fee payer and the only signer. */
  readonly owner: string;
  /** As the u64's own digits. */
  readonly amountAtoms: string;
  /** The agent's x-only key, 64 hex characters. */
  readonly agent: string;
  /** `lending` carries `sdk.lending.previewWithdraw`'s handle, which the lending surface opens and plans again at the press. */
  readonly source: { readonly kind: "wallet" } | { readonly kind: "lending"; readonly lending: unknown };
}

export function sealFundPayload(payload: PerpsFundPayload): PreparedPerpsFund {
  return payload as unknown as PreparedPerpsFund;
}

export interface OpenedFundPayload {
  readonly payload: PerpsFundPayload;
  readonly owner: Uint8Array;
  readonly agent: Uint8Array;
  readonly amountAtoms: bigint;
}

function refuse(message: string): TransactionError {
  return new TransactionError("unknown", { message }, `perps: ${message}`);
}

const HEX_64 = /^[0-9a-f]{64}$/;
const DIGITS = /^\d+$/;
const U64_MAX = (1n << 64n) - 1n;

/** Verifies a handle the web handed back before any phase is reported; a caller bug rejects as `unknown`. */
export function openFundPayload(prepared: unknown, networkId: NetworkId, deployment: { readonly programId: string; readonly exchange: string }): OpenedFundPayload {
  const payload = (typeof prepared === "object" && prepared !== null ? prepared : {}) as Partial<Record<keyof PerpsFundPayload, unknown>>;
  if (payload.format !== PERPS_PAYLOAD_FORMAT || payload.action !== "fund") throw refuse("the payload is not a prepared perps funding of this SDK");
  if (payload.networkId !== networkId) throw refuse(`the payload was prepared for ${String(payload.networkId)}, this instance is ${networkId}`);
  if (payload.programId !== deployment.programId || payload.exchange !== deployment.exchange) throw refuse("the payload was prepared for another perps deployment than the registry's");
  const { owner, agent, amountAtoms } = payload;
  if (typeof owner !== "string" || !HEX_64.test(owner)) throw refuse("the payload names no owner");
  if (typeof agent !== "string" || !HEX_64.test(agent) || /^0+$/.test(agent)) throw refuse("the payload names no agent");
  if (typeof amountAtoms !== "string" || !DIGITS.test(amountAtoms)) throw refuse("the payload's amount is unreadable");
  const atoms = BigInt(amountAtoms);
  if (atoms === 0n || atoms > U64_MAX) throw refuse("the payload's amount is zero or outside u64");
  const source = (typeof payload.source === "object" && payload.source !== null ? payload.source : {}) as { readonly kind?: unknown; readonly lending?: unknown };
  if (source.kind !== "wallet" && source.kind !== "lending") throw refuse("the payload names no source");
  return {
    payload: { format: PERPS_PAYLOAD_FORMAT, networkId, action: "fund", programId: deployment.programId, exchange: deployment.exchange, owner, amountAtoms, agent, source: source.kind === "wallet" ? { kind: "wallet" } : { kind: "lending", lending: source.lending } },
    owner: hexToBytes(owner),
    agent: hexToBytes(agent),
    amountAtoms: atoms,
  };
}
