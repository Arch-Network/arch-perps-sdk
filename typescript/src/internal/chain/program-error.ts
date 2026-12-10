import { programErrorTable, type DecodedProgramError, type IdlErrorEntry, type ProgramErrorTable, type ProgramErrorTables } from "@arch-network/arch-sdk";

export { programErrorTable, type DecodedProgramError, type IdlErrorEntry, type ProgramErrorTable, type ProgramErrorTables } from "@arch-network/arch-sdk";

import { base58ToBytes, bytesToBase58, bytesToHex } from "./bytes.js";
import type { ProcessedTransaction } from "./wire.js";

/**
 * The system program's `SystemError`, by declaration order, each message its `#[error]` wording, which is how the runtime
 * reports one (`program/src/system_instruction.rs:11-27`).
 */
export const SYSTEM_PROGRAM_ERRORS: readonly IdlErrorEntry[] = [
  { code: 0, name: "AccountAlreadyInUse", msg: "an account with the same address already exists" },
  { code: 1, name: "ResultWithNegativeLamports", msg: "account does not have enough ARCH to perform the operation" },
  { code: 2, name: "InvalidProgramId", msg: "cannot assign account to this program id" },
  { code: 3, name: "InvalidAccountDataLength", msg: "cannot allocate account data of this length" },
  { code: 4, name: "MaxSeedLengthExceeded", msg: "length of requested seed is too long" },
  { code: 5, name: "AddressWithSeedMismatch", msg: "provided address does not match addressed derived from seed" },
  { code: 6, name: "NonceAlreadyAdvanced", msg: "nonce was already advanced in this block" },
];

/** Keyed by the system program's id; decoded by message, since the runtime reports no code for a `SystemError`. */
export function systemProgramErrorTable(): ProgramErrorTable {
  return programErrorTable(SYSTEM_PROGRAM_ERRORS, { decodesWithLogs: true });
}

/** `Error processing Instruction 0, error: custom program error: 0x4` (`runtime/src/transaction.rs:44`, `program/src/instruction.rs:249`). */
const FAILURE_PATTERN = /error processing instruction (\d+).*?custom program error: (0x[0-9a-f]+)/i;

/**
 * A `SystemError` is no custom code: the runtime words it by its message (`program/src/instruction.rs:384-385`), in a
 * CPI as at the top level, e.g. `Error processing Instruction 0, error: Error occured during running of System Program an
 * account with the same address already exists`.
 */
const SYSTEM_FAILURE_PATTERN = /error processing instruction \d+, error: error occured during running of system program (.+)$/i;

/**
 * `Program <base58 id> failed: <error>` (`runtime/src/stable_log.rs:97-110`). A CPI's failure aborts its caller with the
 * same error (`programs/loader/src/syscalls/cpi.rs:232-238`, `programs/loader/src/lib.rs:219-223`), and each frame logs it
 * (`runtime/src/invoke_context.rs:532-547`), the innermost first: the first line naming the status's code is the program
 * the code belongs to.
 */
const PROGRAM_FAILED_LOG = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) failed: custom program error: (0x[0-9a-f]+)$/i;

/** Past the byte budget the runtime drops a line but keeps shorter later ones (`runtime/src/log_collector.rs:25-40`), so the innermost failure line may be the one dropped. */
const LOG_TRUNCATED = "Log truncated";

const SYSTEM_PROGRAM_HEX = "00".repeat(32);

/** `Program log: AnchorError ... Error Code: ConstraintAddress. Error Number: 2012. Error Message: An address constraint was violated.` */
const SATELLITE_ERROR_LOG_PATTERN =
  /AnchorError .*?Error Code:\s*([A-Za-z0-9_]+)\.\s*Error Number:\s*(\d+)\.\s*Error Message:\s*(.+)$/i;

// Framework errors are absent from every program IDL; this no-logs fallback covers the address constraint CLAMM SwapV2 raises.
const SATELLITE_FRAMEWORK_ERRORS: ReadonlyMap<number, DecodedProgramError> = new Map([
  [2012, { code: 2012, name: "ConstraintAddress", message: "An address constraint was violated" }],
]);

function loggedSatelliteError(logs: readonly string[], expectedCode: number): DecodedProgramError | null {
  for (const log of logs) {
    const match = SATELLITE_ERROR_LOG_PATTERN.exec(log);
    if (match === null) continue;
    const [, name = "", number = "", text = ""] = match;
    const code = Number(number);
    if (code !== expectedCode) continue;
    return { code, name, message: text.replace(/\.\s*$/, "") };
  }
  return null;
}

/** The lowercase hex id of the innermost program the logs say failed with `code`; `null` when no line names one, or the log was truncated before it. */
function failingProgram(logs: readonly string[], code: number): string | null {
  for (const log of logs) {
    if (log === LOG_TRUNCATED) return null;
    const match = PROGRAM_FAILED_LOG.exec(log);
    if (match === null) continue;
    const [, address = "", codeText = ""] = match;
    if (Number.parseInt(codeText, 16) !== code) continue;
    try {
      const key = base58ToBytes(address);
      return bytesToBase58(key) === address ? bytesToHex(key) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function systemProgramError(statusMessage: string, tables: ProgramErrorTables): DecodedProgramError | null {
  const match = SYSTEM_FAILURE_PATTERN.exec(statusMessage);
  if (match === null) return null;
  const text = (match[1] ?? "").trim();
  for (const entry of tables.get(SYSTEM_PROGRAM_HEX)?.errors.values() ?? []) if (entry.message === text) return entry;
  return null;
}

/**
 * Names the failure behind a failed status: a `custom program error: 0xN` by the program the logs say raised it, else by
 * the failing instruction's program; a `SystemError` by its message. `null` when any half is missing.
 */
export function decodeProgramError(tx: ProcessedTransaction | null, tables: ProgramErrorTables): DecodedProgramError | null {
  if (tx === null || tx.status.type.toLowerCase() !== "failed" || !("message" in tx.status)) return null;
  const match = FAILURE_PATTERN.exec(tx.status.message);
  if (match === null) return systemProgramError(tx.status.message, tables);
  const [, instructionText = "", codeText = ""] = match;

  const code = Number.parseInt(codeText, 16);
  const { account_keys, instructions } = tx.runtime_transaction.message;
  const instruction = instructions[Number(instructionText)];
  if (instruction === undefined) return null;
  const programKey = account_keys[instruction.program_id_index];
  if (programKey === undefined) return null;

  const origin = failingProgram(tx.logs, code);
  const caller = tables.get(bytesToHex(programKey));
  const table = origin === null ? caller : tables.get(origin);
  if (table === undefined && caller === undefined) return null;

  // A structured AnchorError log is authoritative even when an inner CPI produced it.
  const logged = loggedSatelliteError(tx.logs, code);
  if (logged !== null) return logged;
  const framework = SATELLITE_FRAMEWORK_ERRORS.get(code);
  if (framework !== undefined) return framework;
  if (table === undefined) return null;

  // With logs that name no failing program the raw code may belong to an inner CPI program, which the caller's table cannot name.
  if (origin === null && tx.logs.length > 0 && !table.decodesWithLogs) return null;
  return table.errors.get(code) ?? null;
}

/** `null` → `undefined`; verbose keeps the IDL message, otherwise `{ code, name }`. */
export function trimProgramError(decoded: DecodedProgramError | null, verbose: boolean): DecodedProgramError | undefined {
  if (decoded === null) return undefined;
  return verbose ? decoded : { code: decoded.code, name: decoded.name };
}
