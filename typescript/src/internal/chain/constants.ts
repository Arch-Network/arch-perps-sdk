import { defineAsset, type Asset } from "../domain/asset.js";

/** The chain's native balance unit: 1 ARCH = 1e9 lamports (arch-network `native_mint.rs`, DECIMALS = 9). */
export const NATIVE_ASSET: Asset = defineAsset({ symbol: "ARCH", decimals: 9 });

/** The validator's `BASE_FEE_PER_SIGNATURE`, in lamports. */
export const BASE_FEE_LAMPORTS_PER_SIGNATURE = 5_000n;
