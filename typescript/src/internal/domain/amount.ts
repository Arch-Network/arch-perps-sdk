import { type Asset, defineAsset, describeAsset, isSameAsset } from "./asset.js";
import { BPS_PER_WHOLE, type BasisPoints } from "./basis-points.js";
import {
  decimalLiteralFromNumber,
  formatScaled,
  formatScaledFixed,
  scaleDecimalParts,
  splitDecimalLiteral,
  type ExcessPrecision,
} from "./decimal.js";
import { AmountParseError, AssetMismatchError, InvalidArgumentError, UnsafeNarrowingError, type AmountParseFailure } from "./errors.js";
import { divRound, pow10, type Rounding } from "./rounding.js";

const MAX_SAFE_ATOMS = BigInt(Number.MAX_SAFE_INTEGER);
const ATOMS_LITERAL = /^-?[0-9]+$/;

export class Amount {
  readonly asset: Asset;
  readonly atoms: bigint;

  private constructor(asset: Asset, atoms: bigint) {
    this.asset = asset;
    this.atoms = atoms;
    Object.freeze(this);
  }

  static fromAtoms(atoms: bigint | number | string, asset: Asset): Amount {
    const unit = defineAsset(asset);
    if (typeof atoms === "bigint") return new Amount(unit, atoms);
    if (typeof atoms === "number") {
      if (!Number.isSafeInteger(atoms)) {
        throw new InvalidArgumentError(`Amount.fromAtoms: expected a safe integer, got ${String(atoms)}`);
      }
      return new Amount(unit, BigInt(atoms));
    }
    if (!ATOMS_LITERAL.test(atoms)) {
      throw new InvalidArgumentError(`Amount.fromAtoms: expected a decimal integer literal, got ${JSON.stringify(atoms)}`);
    }
    return new Amount(unit, BigInt(atoms));
  }

  static zero(asset: Asset): Amount {
    return new Amount(defineAsset(asset), 0n);
  }

  /** Strict: exact at the asset's decimals, no grouping, whitespace or exponent. User input goes through `parseAmount`. */
  static fromDecimal(text: string, asset: Asset): Amount {
    const unit = defineAsset(asset);
    const split = splitDecimalLiteral(text);
    if (!split.ok) throw new AmountParseError(split.reason, `Amount.fromDecimal: ${split.reason} literal ${JSON.stringify(text)}`);
    const scaled = scaleDecimalParts(split.parts, unit.decimals, "reject");
    if (!scaled.ok) {
      throw new AmountParseError(
        "excess-precision",
        `Amount.fromDecimal: ${JSON.stringify(text)} has more than ${String(unit.decimals)} fraction digits (${describeAsset(unit)})`,
      );
    }
    return new Amount(unit, scaled.value);
  }

  /** Scales the digits of `String(value)` rather than multiplying the float: `1.005` at 2 decimals rounds half-up to 101 atoms, `0.29` floors to 29. */
  static fromNumber(value: number, asset: Asset, rounding: Rounding): Amount {
    const unit = defineAsset(asset);
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new InvalidArgumentError(`Amount.fromNumber: expected a finite number, got ${String(value)}`);
    }
    const split = splitDecimalLiteral(decimalLiteralFromNumber(value));
    if (!split.ok) throw new InvalidArgumentError(`Amount.fromNumber: unreachable ${split.reason} for ${String(value)}`);
    const scaled = scaleDecimalParts(split.parts, unit.decimals, rounding);
    if (!scaled.ok) throw new InvalidArgumentError("Amount.fromNumber: unreachable: a Rounding never rejects");
    return new Amount(unit, scaled.value);
  }

  toDecimalString(): string {
    return formatScaled(this.atoms, this.asset.decimals);
  }

  toString(): string {
    return this.toDecimalString();
  }

  toJSON(): string {
    return this.toDecimalString();
  }

  toAtomsString(): string {
    return this.atoms.toString();
  }

  toFixed(fractionDigits: number, rounding: Rounding): string {
    if (!Number.isInteger(fractionDigits) || fractionDigits < 0) {
      throw new InvalidArgumentError(`Amount.toFixed: fractionDigits must be a non-negative integer, got ${String(fractionDigits)}`);
    }
    return formatScaledFixed(this.atoms, this.asset.decimals, fractionDigits, rounding);
  }

  /** The atom count as a JSON number, for wire fields that carry a u64 as a number. The value crosses as a decimal string everywhere else. */
  atomsToNumber(): number {
    if (this.atoms > MAX_SAFE_ATOMS || this.atoms < -MAX_SAFE_ATOMS) {
      throw new UnsafeNarrowingError(
        `Amount.atomsToNumber: ${this.atoms.toString()} atoms of ${describeAsset(this.asset)} exceeds the safe integer range of a number`,
      );
    }
    return Number(this.atoms);
  }

  add(other: Amount): Amount {
    this.assertSameAsset(other, "add");
    return new Amount(this.asset, this.atoms + other.atoms);
  }

  sub(other: Amount): Amount {
    this.assertSameAsset(other, "sub");
    return new Amount(this.asset, this.atoms - other.atoms);
  }

  negate(): Amount {
    return new Amount(this.asset, -this.atoms);
  }

  abs(): Amount {
    return this.atoms < 0n ? this.negate() : this;
  }

  times(factor: bigint): Amount {
    return new Amount(this.asset, this.atoms * factor);
  }

  mulDiv(numerator: bigint, denominator: bigint, rounding: Rounding): Amount {
    if (denominator === 0n) throw new InvalidArgumentError("Amount.mulDiv: denominator must be non-zero");
    return new Amount(this.asset, divRound(this.atoms * numerator, denominator, rounding));
  }

  fraction(bps: BasisPoints, rounding: Rounding): Amount {
    if (bps.bps < 0n || bps.bps > BPS_PER_WHOLE) {
      throw new InvalidArgumentError(`Amount.fraction: share must be within [0, 10000] bps, got ${bps.toString()}`);
    }
    return this.mulDiv(bps.bps, BPS_PER_WHOLE, rounding);
  }

  /** An enforced cap: the tolerance is applied upward and the result rounds up, so the cap never sits below the exact value. */
  increaseBy(bps: BasisPoints): Amount {
    if (bps.bps < 0n) throw new InvalidArgumentError(`Amount.increaseBy: tolerance must be >= 0 bps, got ${bps.toString()}`);
    return this.mulDiv(BPS_PER_WHOLE + bps.bps, BPS_PER_WHOLE, "ceil");
  }

  /** An enforced floor: the tolerance is applied downward and the result rounds down, so the floor never sits above the exact value. */
  decreaseBy(bps: BasisPoints): Amount {
    if (bps.bps < 0n || bps.bps > BPS_PER_WHOLE) {
      throw new InvalidArgumentError(`Amount.decreaseBy: tolerance must be within [0, 10000] bps, got ${bps.toString()}`);
    }
    return this.mulDiv(BPS_PER_WHOLE - bps.bps, BPS_PER_WHOLE, "floor");
  }

  roundTo(fractionDigits: number, rounding: Rounding): Amount {
    if (!Number.isInteger(fractionDigits) || fractionDigits < 0) {
      throw new InvalidArgumentError(`Amount.roundTo: fractionDigits must be a non-negative integer, got ${String(fractionDigits)}`);
    }
    if (fractionDigits >= this.asset.decimals) return this;
    const step = pow10(this.asset.decimals - fractionDigits);
    return new Amount(this.asset, divRound(this.atoms, step, rounding) * step);
  }

  equals(other: Amount): boolean {
    return isSameAsset(this.asset, other.asset) && this.atoms === other.atoms;
  }

  compare(other: Amount): -1 | 0 | 1 {
    this.assertSameAsset(other, "compare");
    return this.atoms < other.atoms ? -1 : this.atoms > other.atoms ? 1 : 0;
  }

  lt(other: Amount): boolean {
    return this.compare(other) < 0;
  }

  lte(other: Amount): boolean {
    return this.compare(other) <= 0;
  }

  gt(other: Amount): boolean {
    return this.compare(other) > 0;
  }

  gte(other: Amount): boolean {
    return this.compare(other) >= 0;
  }

  isZero(): boolean {
    return this.atoms === 0n;
  }

  isPositive(): boolean {
    return this.atoms > 0n;
  }

  isNegative(): boolean {
    return this.atoms < 0n;
  }

  private assertSameAsset(other: Amount, operation: string): void {
    if (!isSameAsset(this.asset, other.asset)) {
      throw new AssetMismatchError(`Amount.${operation}: ${describeAsset(this.asset)} vs ${describeAsset(other.asset)}`);
    }
  }
}

export interface ParseAmountOptions {
  /** Digits beyond the asset's decimals are refused with `"excess-precision"` unless a rounding is named; a rounding reports itself through `rounded`. */
  readonly excessPrecision?: ExcessPrecision;
}

export type AmountParseResult =
  | { readonly ok: true; readonly amount: Amount; readonly rounded: boolean }
  | { readonly ok: false; readonly reason: AmountParseFailure };

export function parseAmount(text: string, asset: Asset, options: ParseAmountOptions = {}): AmountParseResult {
  const unit = defineAsset(asset);
  const literal = text.trim().replace(/,/g, "");
  const split = splitDecimalLiteral(literal);
  if (!split.ok) return { ok: false, reason: split.reason };
  if (split.parts.negative) return { ok: false, reason: "negative" };
  const scaled = scaleDecimalParts(split.parts, unit.decimals, options.excessPrecision ?? "reject");
  if (!scaled.ok) return { ok: false, reason: scaled.reason };
  return { ok: true, amount: Amount.fromAtoms(scaled.value, unit), rounded: scaled.rounded };
}
