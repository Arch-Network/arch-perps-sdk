import { InvalidArgumentError } from "./errors.js";

export interface Asset {
  readonly symbol: string;
  readonly decimals: number;
}

/** The APL/SPL mint `decimals` field is a u8. */
export const MAX_ASSET_DECIMALS = 255;

export function defineAsset(init: Asset): Asset {
  assertAsset(init);
  return Object.freeze({ symbol: init.symbol, decimals: init.decimals });
}

function assertAsset(asset: Asset): void {
  const { symbol, decimals } = asset;
  if (typeof symbol !== "string" || symbol.length === 0 || /\s/.test(symbol)) {
    throw new InvalidArgumentError(`Asset symbol must be a non-empty string without whitespace, got ${JSON.stringify(symbol)}`);
  }
  if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > MAX_ASSET_DECIMALS) {
    throw new InvalidArgumentError(`Asset decimals must be an integer in [0, ${String(MAX_ASSET_DECIMALS)}], got ${String(decimals)}`);
  }
}

export function isSameAsset(a: Asset, b: Asset): boolean {
  return a.symbol === b.symbol && a.decimals === b.decimals;
}

export function describeAsset(asset: Asset): string {
  return `${asset.symbol}(${String(asset.decimals)}dp)`;
}
