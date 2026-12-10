import { decimalLiteralFromNumber, formatScaled, scaleDecimalParts, splitDecimalLiteral } from "./decimal.js";
import { InvalidArgumentError } from "./errors.js";
import type { Rounding } from "./rounding.js";

export const BPS_PER_WHOLE = 10_000n;

const PERCENT_DECIMALS = 2;

export class BasisPoints {
  readonly bps: bigint;

  private constructor(bps: bigint) {
    this.bps = bps;
    Object.freeze(this);
  }

  static of(bps: bigint | number): BasisPoints {
    if (typeof bps === "bigint") return new BasisPoints(bps);
    if (!Number.isSafeInteger(bps)) {
      throw new InvalidArgumentError(`BasisPoints.of: expected a safe integer, got ${String(bps)}`);
    }
    return new BasisPoints(BigInt(bps));
  }

  static readonly ZERO: BasisPoints = new BasisPoints(0n);

  /** The half-up default matches the legacy `Math.round(pct * 100)`. */
  static fromPercent(percent: string | number, rounding: Rounding = "half-up"): BasisPoints {
    const text = typeof percent === "number" ? decimalLiteralOrThrow(percent) : percent;
    const split = splitDecimalLiteral(text);
    if (!split.ok) {
      throw new InvalidArgumentError(`BasisPoints.fromPercent: ${split.reason} percent literal ${JSON.stringify(percent)}`);
    }
    const scaled = scaleDecimalParts(split.parts, PERCENT_DECIMALS, rounding);
    if (!scaled.ok) throw new InvalidArgumentError("unreachable: a Rounding never rejects");
    return new BasisPoints(scaled.value);
  }

  /**
   * A fraction (`0.0505` for 5.05 %) at the basis point, from the number's shortest decimal literal scaled four places:
   * multiplying by 100 in floating point first can land a half-way literal below its half (`0.12345 * 100` is
   * `12.344999…`), and half-up then rounds it the wrong way.
   */
  static fromFraction(fraction: number, rounding: Rounding = "half-up"): BasisPoints {
    if (!Number.isFinite(fraction)) throw new InvalidArgumentError(`BasisPoints.fromFraction: expected a finite number, got ${String(fraction)}`);
    const split = splitDecimalLiteral(decimalLiteralFromNumber(fraction));
    if (!split.ok) throw new InvalidArgumentError(`BasisPoints.fromFraction: ${split.reason} fraction ${String(fraction)}`);
    const scaled = scaleDecimalParts(split.parts, PERCENT_DECIMALS + 2, rounding);
    if (!scaled.ok) throw new InvalidArgumentError("unreachable: a Rounding never rejects");
    return new BasisPoints(scaled.value);
  }

  toPercentString(): string {
    return formatScaled(this.bps, PERCENT_DECIMALS);
  }

  toNumber(): number {
    if (this.bps > BigInt(Number.MAX_SAFE_INTEGER) || this.bps < -BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new InvalidArgumentError(`BasisPoints.toNumber: ${this.bps.toString()} bps exceeds the safe integer range`);
    }
    return Number(this.bps);
  }

  toJSON(): number {
    return this.toNumber();
  }

  toString(): string {
    return `${this.bps.toString()}bps`;
  }

  isZero(): boolean {
    return this.bps === 0n;
  }

  isNegative(): boolean {
    return this.bps < 0n;
  }

  equals(other: BasisPoints): boolean {
    return this.bps === other.bps;
  }

  compare(other: BasisPoints): -1 | 0 | 1 {
    return this.bps < other.bps ? -1 : this.bps > other.bps ? 1 : 0;
  }
}

function decimalLiteralOrThrow(value: number): string {
  if (!Number.isFinite(value)) {
    throw new InvalidArgumentError(`BasisPoints.fromPercent: expected a finite number, got ${String(value)}`);
  }
  return decimalLiteralFromNumber(value);
}
