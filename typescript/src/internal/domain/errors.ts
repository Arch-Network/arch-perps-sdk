import { DomainError } from "@arch-network/arch-sdk";

export { DomainError, InvalidArgumentError } from "@arch-network/arch-sdk";

export class AssetMismatchError extends DomainError {
  constructor(message: string) {
    super("asset-mismatch", message);
  }
}

export type AmountParseFailure = "empty" | "malformed" | "negative" | "excess-precision";

export class AmountParseError extends DomainError {
  readonly reason: AmountParseFailure;

  constructor(reason: AmountParseFailure, message: string) {
    super("amount-parse", message);
    this.reason = reason;
  }
}

export class UnsafeNarrowingError extends DomainError {
  constructor(message: string) {
    super("unsafe-narrowing", message);
  }
}
