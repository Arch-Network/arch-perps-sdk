import { SYSTEM_PROGRAM_ID, associatedTokenAddress, createAssociatedTokenAccountInstruction } from "@arch-network/arch-sdk";

export { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, associatedTokenAddress, createAssociatedTokenAccountInstruction, ensureAssociatedTokenAccountInstruction } from "@arch-network/arch-sdk";

import type { ReadOptions } from "../transport/http.js";
import { isAccountNotFound, readAccountInfo } from "./accounts.js";
import { bytesEqual } from "./bytes.js";
import type { Instruction } from "./compile.js";
import type { ChainContext } from "./context.js";

/**
 * Both upstreams answer an absent account with an error rather than a null row. Any other failure propagates: a wrong guess
 * either omits a required create (`AccountNotInitialized`) or emits one the non-idempotent program rejects. A system-owned
 * row is a closed token account: APL `CloseAccount` reassigns and empties it, the validator drops it, and the indexer keeps
 * serving the row. It is absent, and the `Create` opens it again.
 */
async function accountExists(context: ChainContext, pubkey: Uint8Array, options: ReadOptions): Promise<boolean> {
  try {
    const info = await readAccountInfo(context.rpc, pubkey, options);
    return info !== null && !bytesEqual(info.owner, SYSTEM_PROGRAM_ID);
  } catch (error) {
    if (isAccountNotFound(error)) return false;
    throw error;
  }
}

export interface MissingAtaInput {
  readonly owner: Uint8Array;
  readonly mints: readonly Uint8Array[];
  /** Who funds the account. Defaults to the owner; a transfer to someone else's address pays for theirs, and they sign nothing. */
  readonly payer?: Uint8Array;
  /** The network's ATA program semantics (registry data): an idempotent `Create` is the existence check; otherwise each ATA is probed first. */
  readonly ataCreateIsIdempotent: boolean;
}

/** `Create` instructions to prepend for the owner's ATAs of `mints`, in input order. */
export async function missingAtaInstructions(context: ChainContext, input: MissingAtaInput, options: ReadOptions = {}): Promise<Instruction[]> {
  const { owner, mints, ataCreateIsIdempotent } = input;
  const payer = input.payer ?? owner;
  const create = (ata: Uint8Array, mint: Uint8Array): Instruction => createAssociatedTokenAccountInstruction({ payer, ata, owner, mint });
  if (ataCreateIsIdempotent) return mints.map((mint) => create(associatedTokenAddress(owner, mint), mint));
  const atas = mints.map((mint) => associatedTokenAddress(owner, mint));
  const exists = await Promise.all(atas.map((ata) => accountExists(context, ata, options)));
  return mints.flatMap((mint, i) => {
    const ata = atas[i];
    return exists[i] === true || ata === undefined ? [] : [create(ata, mint)];
  });
}
