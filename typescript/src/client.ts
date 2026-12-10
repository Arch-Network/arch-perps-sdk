import { aplTokenProgramErrorTable } from "./internal/chain/apl.js";
import { SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID } from "./internal/chain/ata.js";
import { bytesToHex, hexToBytes } from "./internal/chain/bytes.js";
import { createChainContext } from "./internal/chain/context.js";
import { systemProgramErrorTable, type ProgramErrorTable } from "./internal/chain/program-error.js";
import type { TelemetrySink } from "./internal/chain/telemetry.js";
import { InvalidArgumentError } from "./internal/domain/errors.js";
import { createPerpsApi } from "./internal/perps/api.js";
import { perpsProgramErrorTable } from "./internal/perps/errors.js";
import { createPerpsNativeOperations } from "./internal/perps/core.js";
import type { PerpsNativeOperations, PerpsBuilderCode } from "./internal/perps/core-types.js";
import type { NetworkId, NetworkRegistry } from "./internal/perps/registry.js";
import { MAINNET, TESTNET } from "./defaults.js";
import type { Fetch, UpstreamOptions } from "./internal/transport/http.js";
import type { WebSocketFactory } from "./internal/transport/socket.js";

export interface PerpsSdkOptions {
  readonly networkId: NetworkId;
  readonly fetch: Fetch;
  readonly indexerRpc: UpstreamOptions;
  readonly indexerRest: UpstreamOptions;
  readonly validatorRpc: UpstreamOptions;
  readonly perps?: UpstreamOptions & { readonly streamUrl?: string; readonly builder?: PerpsBuilderCode };
  readonly webSocket?: WebSocketFactory;
  readonly registry?: NetworkRegistry;
  readonly clock?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly telemetry?: TelemetrySink;
  readonly verboseProgramErrors?: boolean;
}

export interface PerpsSdk {
  readonly registry: NetworkRegistry;
  readonly perps: PerpsNativeOperations;
}

export function createPerpsSdk(options: PerpsSdkOptions): PerpsSdk {
  const registry = options.registry ?? (options.networkId === "mainnet" ? MAINNET : TESTNET);
  if (registry.networkId !== options.networkId) throw new InvalidArgumentError(`createPerpsSdk: the registry is for ${registry.networkId}, networkId is ${options.networkId}`);
  if (registry.nonceSponsor != null && !/^[0-9a-f]{64}$/.test(registry.nonceSponsor)) throw new InvalidArgumentError("createPerpsSdk: the registry's nonceSponsor must be a 32-byte key in lowercase hex");
  const programErrors = new Map<string, ProgramErrorTable>([
    [bytesToHex(SYSTEM_PROGRAM_ID), systemProgramErrorTable()],
    [bytesToHex(TOKEN_PROGRAM_ID), aplTokenProgramErrorTable()],
  ]);
  if (registry.perps != null) programErrors.set(registry.perps.programId.toLowerCase(), perpsProgramErrorTable());
  const chain = createChainContext({
    fetch: options.fetch,
    indexerRpc: options.indexerRpc,
    indexerRest: options.indexerRest,
    validatorRpc: options.validatorRpc,
    programErrors,
    clock: options.clock ?? (() => Date.now()),
    nonceSponsor: registry.nonceSponsor == null ? null : hexToBytes(registry.nonceSponsor),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
    ...(options.verboseProgramErrors === undefined ? {} : { verboseProgramErrors: options.verboseProgramErrors }),
  });
  const streamUrl = options.perps?.streamUrl;
  return {
    registry,
    perps: createPerpsNativeOperations(
      chain,
      registry,
      options.perps === undefined ? null : createPerpsApi(options.fetch, options.perps),
      streamUrl === undefined || options.webSocket === undefined ? null : { url: streamUrl, webSocket: options.webSocket },
      options.perps?.builder,
    ),
  };
}
