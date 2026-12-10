import { sleep as hostSleep } from "../platform/host.js";
import type { Fetch, UpstreamOptions } from "../transport/http.js";
import type { ProgramErrorTables } from "./program-error.js";
import { createJsonRpcClient, createRestClient, type JsonRpcClient, type RestClient } from "./rpc.js";
import type { SharedRead } from "./shared-read.js";
import { NO_TELEMETRY, type TelemetrySink } from "./telemetry.js";

export interface ChainContext {
  /** Indexer RPC (a validator-proxied endpoint or the indexer's `/rpc`): retried, dialect-probed. */
  readonly rpc: JsonRpcClient;
  /** Validator RPC for node-only methods (`get_block_count`, the expiry verdict's `get_processed_transaction`): single attempt. */
  readonly node: JsonRpcClient;
  readonly rest: RestClient;
  /** Epoch milliseconds. */
  readonly clock: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly programErrors: ProgramErrorTables;
  readonly verboseProgramErrors: boolean;
  readonly telemetry: TelemetrySink;
  /** The nonces this instance saw the chain spend, by nonce account (lowercase hex), oldest first: how `readWalletNonce` tells a node that trails. */
  readonly spentNonces: Map<string, readonly string[]>;
  /** The faucet's key, base of the nonce account it opens for each wallet (`nonce.ts` `sponsoredNonceAccountAddress`); `null` where it opens none. */
  readonly nonceSponsor: Uint8Array | null;
  /** The polled reads this instance shares between callers for a few seconds, by key (`shared-read.ts`). */
  readonly sharedReads: Map<string, SharedRead>;
}

export interface ChainOptions {
  readonly fetch: Fetch;
  readonly indexerRpc: UpstreamOptions;
  readonly indexerRest: UpstreamOptions;
  readonly validatorRpc: UpstreamOptions;
  readonly clock?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Program id (lowercase hex) → error table, composed by the SDK from its program modules and the registry (ARCHITECTURE.md 5.2, map §7, §8). */
  readonly programErrors?: ProgramErrorTables;
  /** `false` trims decoded program errors to `{ code, name }`. Defaults to `true`. */
  readonly verboseProgramErrors?: boolean;
  /** Defaults to a no-op. */
  readonly telemetry?: TelemetrySink;
  /** The registry's `nonceSponsor`, as bytes; defaults to `null`. */
  readonly nonceSponsor?: Uint8Array | null;
}

export function createChainContext(options: ChainOptions): ChainContext {
  const { fetch } = options;
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? hostSleep;
  return {
    rpc: createJsonRpcClient({ fetch, upstream: options.indexerRpc, clock, sleep, label: "Indexer RPC", retry: true }),
    node: createJsonRpcClient({ fetch, upstream: options.validatorRpc, clock, sleep, label: "Arch RPC", retry: false }),
    rest: createRestClient({ fetch, upstream: options.indexerRest, sleep }),
    clock,
    sleep,
    programErrors: options.programErrors ?? new Map(),
    verboseProgramErrors: options.verboseProgramErrors ?? true,
    telemetry: options.telemetry ?? NO_TELEMETRY,
    spentNonces: new Map(),
    nonceSponsor: options.nonceSponsor ?? null,
    sharedReads: new Map(),
  };
}
