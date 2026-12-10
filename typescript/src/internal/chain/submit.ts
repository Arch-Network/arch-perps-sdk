import { InvalidArgumentError } from "../domain/errors.js";
import type { PreparedTransaction } from "./compile.js";
import type { ChainContext } from "./context.js";
import { RpcError, RpcResultShapeError } from "./rpc.js";
import { TransactionError, classifyTransactionError, type TransactionErrorDetail } from "./transaction-error.js";
import { toWireTransaction } from "./wire.js";

// The indexer wraps a failure of its own upstream call in this code: the validator may still have accepted the transaction.
const INDEXER_UPSTREAM_FAILURE = -32001;
/** The validator's `TransactionPoolError::TxExists` (`validator/src/rpc/methods.rs`): an earlier send of this transaction is in the pool. */
export const TRANSACTION_ALREADY_IN_POOL = "transaction already exists in pool";

/**
 * Map §9-38. A validator JSON-RPC rejection precedes pool ingress (sanitize, pool limit, fee payer, signature, gossip), so
 * nothing was broadcast, except the duplicate rejection, which proves an earlier send reached the pool. A timeout, dropped
 * connection, HTTP failure, indexer upstream wrapper or unreadable answer leaves the outcome unknown.
 */
function sendOutcome(error: unknown): NonNullable<TransactionErrorDetail["outcome"]> {
  if (!(error instanceof RpcError) || error.code === undefined || error.code === INDEXER_UPSTREAM_FAILURE) return "unknown";
  return error.message.includes(TRANSACTION_ALREADY_IN_POOL) ? "unknown" : "not-broadcast";
}

function sendFailure(error: unknown): TransactionError {
  const classified = classifyTransactionError(error);
  return new TransactionError(classified.kind, { ...classified.detail, outcome: sendOutcome(error) }, classified.message, { cause: error });
}

/**
 * Refuses an incomplete signature array, then `send_transaction`; resolves with the txid the validator issued. A blockhash
 * past the validator's 150 blocks is the validator's to refuse: it answers `Recent blockhash is unknown or older than …`
 * at admission (`validate_sanitized_tx`, arch-network v0.10.0+), which reads as `stale-blockhash`, not broadcast.
 */
export async function submitTransaction(context: ChainContext, prepared: PreparedTransaction): Promise<string> {
  const { signatures, message } = prepared.transaction;
  // The validator's `check_runtime_tx_sigs` rejects a count mismatch as `SignatureCountMismatch`; refusing locally names the flow bug without the round trip.
  if (signatures.length !== message.header.num_required_signatures) {
    throw new InvalidArgumentError(
      `Transaction not submitted: it carries ${String(signatures.length)} of ${String(message.header.num_required_signatures)} required signatures`,
    );
  }
  let raw: unknown;
  try {
    raw = await context.rpc.call("send_transaction", toWireTransaction(prepared.transaction));
  } catch (error) {
    throw sendFailure(error);
  }
  if (typeof raw !== "string") throw sendFailure(new RpcResultShapeError("send_transaction", raw));
  return raw;
}
