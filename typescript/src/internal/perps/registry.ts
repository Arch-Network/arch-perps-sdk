import { defineAsset, type Asset } from "../domain/asset.js";

export type NetworkId = "mainnet" | "testnet";

export interface RegistryToken extends Asset { readonly mint: string }

export interface PerpsDeployment {
  readonly programId: string;
  readonly exchange: string;
  readonly collateralToken: string;
}

export interface NetworkRegistry {
  readonly networkId: NetworkId;
  readonly tokens: readonly RegistryToken[];
  readonly perps?: PerpsDeployment | null;
  readonly nonceSponsor?: string | null;
  readonly ataCreateIsIdempotent: boolean;
}

export function assetOf(token: RegistryToken): Asset {
  return defineAsset({ symbol: token.symbol, decimals: token.decimals });
}

export function tokenBySymbol(registry: NetworkRegistry, symbol: string): RegistryToken | undefined {
  return registry.tokens.find(token => token.symbol === symbol);
}
