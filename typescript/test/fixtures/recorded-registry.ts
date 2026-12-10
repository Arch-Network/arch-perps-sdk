import { MAINNET, TESTNET } from "../../src/defaults.js";
import type { NetworkId, NetworkRegistry } from "../../src/index.js";
export function recordedRegistry(network: NetworkId): NetworkRegistry { return network === "mainnet" ? MAINNET : TESTNET; }
