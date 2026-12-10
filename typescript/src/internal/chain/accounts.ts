import type { ReadOptions } from "../transport/http.js";
import { bytesToBase58, toByteArray } from "./bytes.js";
import { RpcError, RpcResultShapeError, type JsonRpcClient, type RestClient } from "./rpc.js";

/** The slice of the validator's `AccountInfo` the SDK reads. */
export interface AccountData {
  readonly data: Uint8Array;
  /** The owning program; empty when the upstream omitted the field. */
  readonly owner: Uint8Array;
}

/**
 * `read_account_info`: `null` when the upstream answers with no row. An absent account is reported as an error by both
 * upstreams (the indexer as `-32002`, a bare validator as `404`), and each caller decides which it treats as absent.
 */
export async function readAccountInfo(rpc: JsonRpcClient, pubkey: Uint8Array, options: ReadOptions = {}): Promise<AccountData | null> {
  const raw = await rpc.callWithArg("read_account_info", Array.from(pubkey), options);
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object") throw new RpcResultShapeError("read_account_info", raw);
  const { data, owner } = raw as { data?: unknown; owner?: unknown };
  return { data: toByteArray(data), owner: toByteArray(owner) };
}

const ACCOUNTS_PER_READ = 100;

/**
 * `readAccountInfo` for many keys in one request per hundred, over the same upstream: one entry per key, in order, `null`
 * for an account the upstream holds no row for: the indexer's "no row", not the validator's confirmed absence that
 * `readMultipleAccounts` reads. `get_multiple_accounts` takes its keys as one argument on the indexer and as the params
 * themselves on a validator, which refuses the first shape as `-32602`; that refusal alone tries the other. Not
 * `callWithArg`: its one remembered dialect is whichever `read_account_info` probed, which need not be this method's.
 */
export async function readAccountInfos(rpc: JsonRpcClient, pubkeys: readonly Uint8Array[], options: ReadOptions = {}): Promise<(AccountData | null)[]> {
  const chunks: (readonly Uint8Array[])[] = [];
  for (let start = 0; start < pubkeys.length; start += ACCOUNTS_PER_READ) chunks.push(pubkeys.slice(start, start + ACCOUNTS_PER_READ));
  const answers = await Promise.all(
    chunks.map(async (chunk) => {
      const keys = chunk.map((pubkey) => Array.from(pubkey));
      const raw = await rpc.call("get_multiple_accounts", [keys], options).catch((error: unknown) => {
        if (!(error instanceof RpcError) || error.code !== -32602) throw error;
        return rpc.call("get_multiple_accounts", keys, options);
      });
      if (!Array.isArray(raw) || raw.length !== chunk.length) throw new RpcResultShapeError("get_multiple_accounts", raw);
      return raw.map((info: unknown): AccountData | null => {
        if (info === null || info === undefined) return null;
        if (typeof info !== "object") throw new RpcResultShapeError("get_multiple_accounts", info);
        const { data, owner } = info as { data?: unknown; owner?: unknown };
        return { data: toByteArray(data), owner: toByteArray(owner) };
      });
    }),
  );
  return answers.flat();
}

/** The validator's `AccountInfo` as `get_multiple_accounts` and `get_program_accounts` serve it, the byte fields as `Uint8Array`. */
export interface ValidatorAccount {
  readonly lamports: number;
  readonly owner: Uint8Array;
  readonly data: Uint8Array;
  readonly is_executable: boolean;
}

function validatorAccount(method: string, raw: unknown): ValidatorAccount {
  const { lamports, owner, data, is_executable } = (typeof raw === "object" && raw !== null ? raw : {}) as {
    lamports?: unknown;
    owner?: unknown;
    data?: unknown;
    is_executable?: unknown;
  };
  if (typeof lamports !== "number" || typeof is_executable !== "boolean") throw new RpcResultShapeError(method, raw);
  return { lamports, is_executable, owner: toByteArray(owner), data: toByteArray(data) };
}

/** `get_multiple_accounts` on the validator: one entry per key, in order; `null` is its confirmed absence, which an indexer cache miss is not. */
export async function readMultipleAccounts(node: JsonRpcClient, pubkeys: readonly Uint8Array[], options: ReadOptions = {}): Promise<(ValidatorAccount | null)[]> {
  if (pubkeys.length === 0) return [];
  const raw = await node.call("get_multiple_accounts", pubkeys.map((pubkey) => Array.from(pubkey)), options);
  if (!Array.isArray(raw) || raw.length !== pubkeys.length) throw new RpcResultShapeError("get_multiple_accounts", raw);
  return raw.map((info: unknown) => (info === null ? null : validatorAccount("get_multiple_accounts", info)));
}

/** A `get_program_accounts` filter in the casing the validator parses; `dataSize` / `memcmp` are refused. */
export type ProgramAccountFilter = { readonly DataSize: number } | { readonly DataContent: { readonly offset: number; readonly bytes: readonly number[] } };

export interface ProgramAccount {
  readonly pubkey: Uint8Array;
  readonly account: ValidatorAccount;
}

/** `get_program_accounts` on the validator: every account the program owns that passes all of `filters`. */
export async function readProgramAccounts(node: JsonRpcClient, programId: Uint8Array, filters: readonly ProgramAccountFilter[], options: ReadOptions = {}): Promise<ProgramAccount[]> {
  const raw = await node.call("get_program_accounts", [Array.from(programId), filters], options);
  if (!Array.isArray(raw)) throw new RpcResultShapeError("get_program_accounts", raw);
  return raw.map((item: unknown) => {
    const { pubkey, account } = (typeof item === "object" && item !== null ? item : {}) as { pubkey?: unknown; account?: unknown };
    const key = toByteArray(pubkey);
    if (key.length !== 32) throw new RpcResultShapeError("get_program_accounts", item);
    return { pubkey: key, account: validatorAccount("get_program_accounts", account) };
  });
}

/** The not-found answer of either upstream (map §3-2). */
export function isAccountNotFound(error: unknown): boolean {
  return error instanceof RpcError && (error.code === -32002 || error.code === 404);
}

/** The indexer's not-found only: a validator's `404` is not recognised here (map §9-1 at preserve). */
export function isIndexerAccountNotFound(error: unknown): boolean {
  return error instanceof RpcError && error.code === -32002;
}

/** The indexer's `/accounts/{address}/token-balances` row for one token account; `null` when it has no row (not "empty"). */
export async function readTokenAccountBalance(rest: RestClient, account: Uint8Array, options: ReadOptions = {}): Promise<bigint | null> {
  const address = bytesToBase58(account);
  const body = (await rest.get(`/accounts/${encodeURIComponent(address)}/token-balances?limit=25&page=1`, options)) as { balances?: unknown };
  const balances = Array.isArray(body.balances) ? (body.balances as { balance?: unknown; owner_address?: unknown }[]) : [];
  if (balances.length === 0) return null;
  // The route matches owner or account address; prefer the row keyed by the account itself.
  const match = balances.find((entry) => typeof entry.owner_address !== "string" || entry.owner_address.toLowerCase() !== address.toLowerCase()) ?? balances[0];
  if (match === undefined || typeof match.balance !== "string") throw new Error(`token-balances row for ${address} carries no balance`);
  return BigInt(match.balance);
}
