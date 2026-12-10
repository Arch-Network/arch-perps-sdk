import { PubkeyUtil } from "@arch-network/arch-sdk";

import { ACCOUNT_SEED, AGENTS_SEED, AUTHORITY_SEED, VAULT_SEED } from "./constants.js";

// `Keys` of `perps/program/src/builders.rs:22-58`: every address of a deployment derives from the program and the
// exchange, which is itself a deployment constant (its seed is the key that initialized it).

function programAddress(seeds: Uint8Array[], programId: Uint8Array): Uint8Array {
  return Uint8Array.from(PubkeyUtil.findProgramAddress(seeds, programId)[0]);
}

/** `["authority", exchange]`: the PDA that signs transfers out of the vault. */
export function authorityAddress(programId: Uint8Array, exchange: Uint8Array): Uint8Array {
  return programAddress([AUTHORITY_SEED, exchange], programId);
}

/** `["vault", exchange]`: the one token account holding every account's collateral. */
export function vaultAddress(programId: Uint8Array, exchange: Uint8Array): Uint8Array {
  return programAddress([VAULT_SEED, exchange], programId);
}

/** `["account", exchange, owner]`: the owner's collateral account. */
export function accountAddress(programId: Uint8Array, exchange: Uint8Array, owner: Uint8Array): Uint8Array {
  return programAddress([ACCOUNT_SEED, exchange, owner], programId);
}

/** `["agents", exchange, owner]`: additional grants (`perps/program/src/builders.rs:60-65`). */
export function agentRegistryAddress(programId: Uint8Array, exchange: Uint8Array, owner: Uint8Array): Uint8Array {
  return agentRegistryPda(programId, exchange, owner).address;
}

export function agentRegistryPda(programId: Uint8Array, exchange: Uint8Array, owner: Uint8Array): { readonly address: Uint8Array; readonly bump: number } {
  const [address, bump] = PubkeyUtil.findProgramAddress([AGENTS_SEED, exchange, owner], programId);
  return { address: Uint8Array.from(address), bump };
}
