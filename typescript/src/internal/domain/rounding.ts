/** `half-up` is ties away from zero, as `Number.prototype.toFixed` and `Intl.NumberFormat` (`halfExpand`) round. */
export type Rounding = "floor" | "ceil" | "half-up";

export function assertRounding(rounding: string): asserts rounding is Rounding {
  if (rounding !== "floor" && rounding !== "ceil" && rounding !== "half-up") {
    throw new RangeError(`unknown rounding ${JSON.stringify(rounding)}; expected "floor", "ceil" or "half-up"`);
  }
}

export function divRound(numerator: bigint, denominator: bigint, rounding: Rounding): bigint {
  assertRounding(rounding);
  if (denominator === 0n) throw new RangeError("divRound: division by zero");
  let n = numerator;
  let d = denominator;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  // BigInt division truncates toward zero, so `r` carries the sign of `n`.
  const q = n / d;
  const r = n % d;
  if (r === 0n) return q;
  switch (rounding) {
    case "floor":
      return n < 0n ? q - 1n : q;
    case "ceil":
      return n > 0n ? q + 1n : q;
    case "half-up": {
      const twiceRemainder = (r < 0n ? -r : r) * 2n;
      if (twiceRemainder >= d) return n < 0n ? q - 1n : q + 1n;
      return q;
    }
  }
}

export function pow10(decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0) {
    throw new RangeError(`pow10: decimals must be a non-negative integer, got ${String(decimals)}`);
  }
  return 10n ** BigInt(decimals);
}
