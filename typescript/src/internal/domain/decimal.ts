import { InvalidArgumentError } from "./errors.js";
import { assertRounding, divRound, pow10, type Rounding } from "./rounding.js";

export interface DecimalParts {
  readonly negative: boolean;
  readonly integer: string;
  readonly fraction: string;
}

export type SplitFailure = "empty" | "malformed";

export type SplitResult = { readonly ok: true; readonly parts: DecimalParts } | { readonly ok: false; readonly reason: SplitFailure };

const DECIMAL_LITERAL = /^(-)?([0-9]*)(?:\.([0-9]*))?$/;

export function splitDecimalLiteral(text: string): SplitResult {
  const match = DECIMAL_LITERAL.exec(text);
  if (match === null) return { ok: false, reason: "malformed" };
  const negative = match[1] !== undefined;
  const integer = match[2] ?? "";
  const fraction = match[3] ?? "";
  if (integer.length === 0 && fraction.length === 0) {
    return { ok: false, reason: negative ? "malformed" : "empty" };
  }
  return { ok: true, parts: { negative, integer, fraction } };
}

export type ExcessPrecision = Rounding | "reject";

export type ScaleResult =
  | { readonly ok: true; readonly value: bigint; readonly rounded: boolean }
  | { readonly ok: false; readonly reason: "excess-precision" };

export function scaleDecimalParts(parts: DecimalParts, decimals: number, excess: ExcessPrecision): ScaleResult {
  if (excess !== "reject") assertRounding(excess);
  const { negative, integer, fraction } = parts;
  const kept = fraction.slice(0, decimals).padEnd(decimals, "0");
  const surplus = fraction.slice(decimals);
  const lossy = /[1-9]/.test(surplus);
  if (lossy && excess === "reject") return { ok: false, reason: "excess-precision" };

  let magnitude = BigInt(`${integer.length === 0 ? "0" : integer}${kept}`);
  if (lossy) {
    switch (excess) {
      case "half-up":
        if (surplus.charAt(0) >= "5") magnitude += 1n;
        break;
      case "floor":
        if (negative) magnitude += 1n;
        break;
      case "ceil":
        if (!negative) magnitude += 1n;
        break;
      case "reject":
        throw new RangeError("unreachable: reject returned above");
    }
  }
  const value = negative ? -magnitude : magnitude;
  return { ok: true, value, rounded: lossy };
}

export function formatScaled(value: bigint, decimals: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString();
  if (decimals === 0) return `${negative ? "-" : ""}${digits}`;
  const padded = digits.padStart(decimals + 1, "0");
  const integer = padded.slice(0, padded.length - decimals);
  const fraction = padded.slice(padded.length - decimals).replace(/0+$/, "");
  const body = fraction.length === 0 ? integer : `${integer}.${fraction}`;
  return negative ? `-${body}` : body;
}

export function formatScaledFixed(value: bigint, decimals: number, fractionDigits: number, rounding: Rounding): string {
  if (!Number.isInteger(fractionDigits) || fractionDigits < 0) {
    throw new RangeError(`fractionDigits must be a non-negative integer, got ${String(fractionDigits)}`);
  }
  let scaled = value;
  let scale = decimals;
  if (fractionDigits < decimals) {
    scaled = divRound(value, pow10(decimals - fractionDigits), rounding);
    scale = fractionDigits;
  }
  const negative = scaled < 0n;
  const digits = (negative ? -scaled : scaled).toString();
  const padded = digits.padStart(scale + 1, "0");
  const integer = padded.slice(0, padded.length - scale);
  const fraction = padded.slice(padded.length - scale).padEnd(fractionDigits, "0");
  const body = fractionDigits === 0 ? integer : `${integer}.${fraction}`;
  return negative ? `-${body}` : body;
}

export function decimalLiteralFromNumber(value: number): string {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`expected a finite number, got ${String(value)}`);
  }
  return expandExponent(String(value));
}

const EXPONENT_LITERAL = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/;

/** `4.91326E-7` -> `0.000000491326`, `1e+21` -> `1000000000000000000000`; a literal without an exponent is returned unchanged. */
export function expandExponent(literal: string): string {
  const match = EXPONENT_LITERAL.exec(literal);
  if (match === null) return literal;
  const sign = match[1] ?? "";
  const integer = match[2] ?? "";
  const fraction = match[3] ?? "";
  const exponent = Number(match[4]);
  const digits = integer + fraction;
  const pointIndex = integer.length + exponent;
  let body: string;
  if (pointIndex <= 0) body = `0.${"0".repeat(-pointIndex)}${digits}`;
  else if (pointIndex >= digits.length) body = digits + "0".repeat(pointIndex - digits.length);
  else body = `${digits.slice(0, pointIndex)}.${digits.slice(pointIndex)}`;
  return `${sign}${body}`;
}

/** An exact figure `n / d`, `d` positive: what a served literal or a quotient is until it is rounded once, at the edge. */
export interface Ratio {
  readonly n: bigint;
  readonly d: bigint;
}

/** The exact value a decimal literal names, exponent notation included. */
export function ratioOf(literal: string): Ratio {
  const split = splitDecimalLiteral(expandExponent(literal));
  if (!split.ok) throw new InvalidArgumentError(`ratioOf: ${split.reason} literal ${JSON.stringify(literal)}`);
  const { negative, integer, fraction } = split.parts;
  const magnitude = BigInt(`${integer}${fraction}` || "0");
  return { n: negative ? -magnitude : magnitude, d: pow10(fraction.length) };
}

/** `n / d` at exactly `places` fraction digits. */
export function formatRatio(n: bigint, d: bigint, places: number, rounding: Rounding): string {
  return formatScaledFixed(divRound(n * pow10(places), d, rounding), places, places, rounding);
}

/** `n / d` rounded half-up to `figures` significant digits, as a canonical decimal string; both positive. */
export function formatSignificant(n: bigint, d: bigint, figures: number): string {
  let exponent = n.toString().length - d.toString().length;
  if (exponent >= 0 ? n < d * pow10(exponent) : n * pow10(-exponent) < d) exponent -= 1;
  const shift = figures - 1 - exponent;
  if (shift >= 0) return formatScaled(divRound(n * pow10(shift), d, "half-up"), shift);
  return (divRound(n, d * pow10(-shift), "half-up") * pow10(-shift)).toString();
}

/** The exact product of two decimal literals, as a canonical decimal string: `"0.0025" × "63654.03"` is `"159.135075"`. */
export function multiplyDecimals(a: string, b: string): string {
  const left = ratioOf(a);
  const right = ratioOf(b);
  return formatScaled(left.n * right.n, left.d.toString().length + right.d.toString().length - 2);
}

/** Orders two decimal strings by value without narrowing either to a float. */
export function compareDecimals(a: string, b: string): -1 | 0 | 1 {
  const left = ratioOf(a);
  const right = ratioOf(b);
  const x = left.n * right.d;
  const y = right.n * left.d;
  return x < y ? -1 : x > y ? 1 : 0;
}
