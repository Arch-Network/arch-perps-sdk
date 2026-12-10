import { SanitizedMessageUtil } from "@arch-network/arch-sdk";

import { InvalidArgumentError } from "../domain/errors.js";
import type { ReadOptions } from "../transport/http.js";
import { hexToBytes, isHex } from "./bytes.js";
import type { ChainContext } from "./context.js";
import { advanceNonceInstruction, openNonceAccountInstructions, readOpenWalletNonce, readWalletNonce, type WalletNonce } from "./nonce.js";
import { RpcResultShapeError, type JsonRpcClient } from "./rpc.js";
import type { RuntimeTransaction } from "./wire.js";

export interface AccountMeta {
  readonly pubkey: Uint8Array;
  readonly is_signer: boolean;
  readonly is_writable: boolean;
}

export interface Instruction {
  readonly program_id: Uint8Array;
  readonly accounts: readonly AccountMeta[];
  readonly data: Uint8Array;
}

export interface PreparedTransaction {
  readonly transaction: RuntimeTransaction;
  /** The key that pays the fee and signs through the caller's signer; `check_fee_payer` reads it at `account_keys[0]`, which `compileTransaction` guarantees. */
  readonly feePayer: Uint8Array;
  /** Epoch ms when this SDK instance fetched the blockhash; `undefined` for one it did not issue (server-built), whose age is unknown, and for a nonce, which does not age. */
  readonly blockhashIssuedAt: number | undefined;
}

/**
 * A flow's instructions, or a function of how many instructions the transaction leads with, for a flow that names an
 * instruction by its absolute index (clend's `start_flashloan`).
 */
export type FlowInstructions = readonly Instruction[] | ((leading: number) => readonly Instruction[]);

export function instructionsAfter(instructions: FlowInstructions, leading: number): readonly Instruction[] {
  return typeof instructions === "function" ? instructions(leading) : instructions;
}

export class CompileError extends Error {
  override readonly name = "CompileError";

  constructor(reason: string) {
    super(`Failed to compile transaction: ${reason}`);
  }
}

export function compileTransaction(instructions: readonly Instruction[], feePayer: Uint8Array, recentBlockhash: Uint8Array): RuntimeTransaction {
  if (feePayer.length !== 32) throw new InvalidArgumentError("feePayer must be 32 bytes");
  if (recentBlockhash.length !== 32) throw new InvalidArgumentError("recentBlockhash must be 32 bytes");
  const result = SanitizedMessageUtil.createSanitizedMessage(
    instructions.map((ix) => ({ program_id: ix.program_id, accounts: [...ix.accounts], data: ix.data })),
    feePayer,
    recentBlockhash,
  );
  if (typeof result === "string") throw new CompileError(result);
  return {
    version: 0,
    signatures: [],
    message: {
      header: { ...result.header },
      account_keys: result.account_keys.map((key) => Uint8Array.from(key)),
      recent_blockhash: Uint8Array.from(result.recent_blockhash),
      instructions: result.instructions.map((ix) => ({
        program_id_index: ix.program_id_index,
        accounts: [...ix.accounts],
        data: Uint8Array.from(ix.data),
      })),
    },
  };
}

/** `get_best_block_hash`: the upstream answers with a hex string or 32 numbers. */
export async function fetchBestBlockhash(rpc: JsonRpcClient, options: ReadOptions = {}): Promise<Uint8Array> {
  const raw = await rpc.call("get_best_block_hash", [], options);
  const text = typeof raw === "string" ? raw.trim() : undefined;
  const bytes =
    text !== undefined
      ? isHex(text) && !text.startsWith("0x")
        ? hexToBytes(text)
        : null
      : Array.isArray(raw) && raw.every((item: unknown): item is number => typeof item === "number")
        ? Uint8Array.from(raw)
        : null;
  if (bytes === null || bytes.length !== 32) throw new RpcResultShapeError("get_best_block_hash", raw);
  return bytes;
}

/** A transaction a recent blockhash bounds: one a wallet does not sign for (a display quote), and the fallback below. */
export async function prepareBlockhashTransaction(context: ChainContext, instructions: readonly Instruction[], feePayer: Uint8Array, options: ReadOptions = {}): Promise<PreparedTransaction> {
  const blockhash = await fetchBestBlockhash(context.rpc, options);
  const blockhashIssuedAt = context.clock();
  return { transaction: compileTransaction(instructions, feePayer, blockhash), feePayer, blockhashIssuedAt };
}

function durableTransaction(nonce: Extract<WalletNonce, { kind: "ready" }>, instructions: FlowInstructions, feePayer: Uint8Array): PreparedTransaction {
  const advance = advanceNonceInstruction(nonce.account, feePayer);
  return { transaction: compileTransaction([advance, ...instructionsAfter(instructions, 1)], feePayer, nonce.nonce), feePayer, blockhashIssuedAt: undefined };
}

/**
 * The fee payer's transaction under its nonce account: the advance leads and the stored nonce stands where the blockhash
 * would, so the wallet prompt may take as long as it takes. Where neither the wallet's own account nor the one the
 * faucet opens for it is open, the transaction opens the wallet's own and a recent blockhash bounds it.
 */
export async function prepareTransaction(context: ChainContext, instructions: FlowInstructions, feePayer: Uint8Array, options: ReadOptions = {}): Promise<PreparedTransaction> {
  const nonce = await readWalletNonce(context, feePayer, options);
  if (nonce.kind === "ready") return durableTransaction(nonce, instructions, feePayer);
  const open = openNonceAccountInstructions(nonce.account, feePayer, nonce);
  return prepareBlockhashTransaction(context, [...open, ...instructionsAfter(instructions, open.length)], feePayer, options);
}

/** A transaction a service co-signs with the advance leading and nothing else: never under a blockhash, and never opening the account. */
export async function prepareDurableTransaction(context: ChainContext, instructions: FlowInstructions, feePayer: Uint8Array, options: ReadOptions = {}): Promise<PreparedTransaction> {
  return durableTransaction(await readOpenWalletNonce(context, feePayer, options), instructions, feePayer);
}
