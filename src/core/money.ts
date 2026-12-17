/**
 * Exact money math. YNAB stores every amount as an integer number of milliunits (thousandths of
 * the plan's currency unit). Tools take amounts in currency units, ideally as decimal strings such
 * as "-12.34", and convert them here by shifting the decimal point in the digit string, never by
 * multiplying binary floats. Results are checked against `Number.isSafeInteger` and a per-currency
 * upper bound, and an amount more precise than the currency allows is refused, not rounded.
 */
import { LIMITS } from "../config.ts";
import { InputError, SafetyError } from "./errors.ts";

/** Milliunits carry three decimals, so no currency can be more precise than that. */
export const MILLIUNIT_DIGITS = 3;
/** Used only when YNAB reports no currency format for a plan. */
export const DEFAULT_DECIMAL_DIGITS = 2;

/** A currency amount as callers may supply it. */
export type AmountInput = string | number;

const DECIMAL = /^([+-])?(\d*)(?:\.(\d*))?$/;

/** Clamp a currency's decimal digits to what milliunits can express. */
export function normalizeDigits(decimalDigits: number | null | undefined): number {
  if (typeof decimalDigits !== "number" || !Number.isInteger(decimalDigits)) return DEFAULT_DECIMAL_DIGITS;
  return Math.min(Math.max(decimalDigits, 0), MILLIUNIT_DIGITS);
}

/** Expand a JavaScript number into a plain decimal string without exponent notation. */
export function numberToDecimalString(value: number): string {
  if (!Number.isFinite(value)) throw new InputError("Amount must be a finite number (NaN and Infinity are refused).");
  if (Object.is(value, -0)) return "0";
  const text = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/i.exec(text);
  if (!match) throw new InputError("Amount could not be read as a decimal number.");
  const [, sign = "", intDigits = "", fracDigits = "", exponentText] = match;
  const exponent = exponentText ? Number(exponentText) : 0;
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 400) {
    throw new InputError("Amount is out of range.");
  }
  let digits = intDigits + fracDigits;
  let pointIndex = intDigits.length + exponent;
  if (pointIndex <= 0) {
    digits = "0".repeat(1 - pointIndex) + digits;
    pointIndex = 1;
  } else if (pointIndex > digits.length) {
    digits = digits + "0".repeat(pointIndex - digits.length);
  }
  const whole = digits.slice(0, pointIndex);
  const fraction = digits.slice(pointIndex);
  return `${sign}${whole}${fraction ? `.${fraction}` : ""}`;
}

/**
 * Parse a currency amount into exact milliunits for a currency with `decimalDigits` decimals.
 * Refuses NaN, Infinity, exponent notation in strings, separators, excess precision (more
 * decimals than the currency has), unsafe integers and amounts above the configured cap.
 */
export function toMilliunits(amount: AmountInput, decimalDigits: number, options: { field?: string; allowNegative?: boolean; allowZero?: boolean } = {}): number {
  const field = options.field ?? "amount";
  const digits = normalizeDigits(decimalDigits);
  let text: string;
  if (typeof amount === "number") {
    try {
      text = numberToDecimalString(amount);
    } catch (error) {
      throw new InputError(`${field}: ${(error as Error).message}`);
    }
  } else if (typeof amount === "string") {
    text = amount.trim();
  } else {
    throw new InputError(`${field} must be a decimal string such as "-12.34" or a number.`);
  }
  const match = DECIMAL.exec(text);
  if (!match || text === "" || /^[+-]?\.?$/.test(text)) {
    throw new InputError(`${field} must be a plain decimal such as "-12.34" (no currency symbols, separators or exponents).`);
  }
  const [, sign, intPartRaw = "", fracPartRaw = ""] = match;
  if (intPartRaw === "" && fracPartRaw === "") {
    throw new InputError(`${field} must contain digits.`);
  }
  const fracPart = fracPartRaw.replace(/0+$/, "");
  if (fracPart.length > digits) {
    throw new InputError(
      `${field} has more decimal places than this plan's currency allows (${digits}). Refusing to round "${text}".`,
    );
  }
  const intPart = intPartRaw.replace(/^0+(?=\d)/, "") || "0";
  if (intPart.length > 18) throw new SafetyError(`${field} is far too large.`);
  const magnitude = BigInt(intPart) * 1000n + BigInt((fracPart + "000").slice(0, MILLIUNIT_DIGITS) || "0");
  const negative = sign === "-" && magnitude !== 0n;
  const cap = LIMITS.maxAbsUnits(digits) * 1000n;
  if (magnitude > cap) {
    throw new SafetyError(
      `${field} ${text} exceeds the safety cap of ${formatMilliunits(Number(cap), digits)} per item for this currency.`,
    );
  }
  const result = Number(negative ? -magnitude : magnitude);
  if (!Number.isSafeInteger(result)) throw new SafetyError(`${field} is not a safe integer number of milliunits.`);
  if (negative && options.allowNegative === false) throw new InputError(`${field} must not be negative.`);
  if (result === 0 && options.allowZero === false) throw new InputError(`${field} must not be zero.`);
  return result === 0 ? 0 : result;
}

/** Whether a currency's decimal digits are ones this app can parse exactly (0 to 3). */
export function isSupportedDigits(decimalDigits: unknown): decimalDigits is number {
  return typeof decimalDigits === "number" && Number.isInteger(decimalDigits) && decimalDigits >= 0 && decimalDigits <= MILLIUNIT_DIGITS;
}

/** Summed absolute value of milliunit amounts, exactly. */
export function absoluteTotal(milliunits: readonly number[]): bigint {
  return milliunits.reduce((sum, value) => sum + BigInt(Math.abs(value)), 0n);
}

/**
 * The money one transaction moves: its own amount or, for a split, the summed absolute value of
 * its lines, whichever is larger. A split of +X and -X nets to zero but still moves 2X between
 * categories, so caps apply to this, never to the net amount alone.
 */
export function exposure(amount: number, lines: readonly number[] = []): bigint {
  const own = BigInt(Math.abs(amount));
  const split = absoluteTotal(lines);
  return split > own ? split : own;
}

/** Check one transaction's exposure (see `exposure`) against the per-item cap. */
export function assertItemExposure(total: bigint, decimalDigits: number, field: string): void {
  const digits = normalizeDigits(decimalDigits);
  const cap = LIMITS.maxAbsUnits(digits) * 1000n;
  if (total > cap) {
    throw new SafetyError(
      `${field} move ${formatMilliunits(Number(total), digits)} in total (summed absolute split lines), above the safety cap of ${formatMilliunits(Number(cap), digits)} per item for this currency.`,
    );
  }
}

/** Check a batch's summed exposure (absolute amounts, split lines counted line by line) against the batch cap. */
export function assertBatchTotal(milliunits: readonly (number | bigint)[], decimalDigits: number): void {
  const digits = normalizeDigits(decimalDigits);
  const total = milliunits.reduce<bigint>((sum, value) => sum + (typeof value === "bigint" ? (value < 0n ? -value : value) : BigInt(Math.abs(value))), 0n);
  const cap = LIMITS.maxAbsUnits(digits) * 1000n * LIMITS.maxBatchTotalFactor;
  if (total > cap) {
    throw new SafetyError(
      `The batch moves ${formatMilliunits(Number(total), digits)} in total, above the batch safety cap of ${formatMilliunits(Number(cap), digits)}.`,
    );
  }
}

/** Round half away from zero when a milliunit value has more precision than the currency. */
function roundToDigits(milliunits: bigint, digits: number): bigint {
  const step = 10n ** BigInt(MILLIUNIT_DIGITS - digits);
  if (step === 1n) return milliunits;
  const negative = milliunits < 0n;
  const magnitude = negative ? -milliunits : milliunits;
  const remainder = magnitude % step;
  let rounded = magnitude - remainder;
  if (remainder * 2n >= step) rounded += step;
  return negative ? -rounded : rounded;
}

/**
 * Format integer milliunits as an exact decimal string with the currency's decimal digits, such as
 * -294230 → "-294.23" (2 digits), 1500000 → "1500" (0 digits), 1234 → "1.234" (3 digits).
 */
export function formatMilliunits(milliunits: number, decimalDigits: number): string {
  if (!Number.isSafeInteger(milliunits)) throw new InputError("Milliunits must be a safe integer.");
  const digits = normalizeDigits(decimalDigits);
  const rounded = roundToDigits(BigInt(milliunits), digits);
  const negative = rounded < 0n;
  const magnitude = (negative ? -rounded : rounded).toString().padStart(MILLIUNIT_DIGITS + 1, "0");
  const whole = magnitude.slice(0, magnitude.length - MILLIUNIT_DIGITS);
  const fraction = magnitude.slice(magnitude.length - MILLIUNIT_DIGITS, magnitude.length - MILLIUNIT_DIGITS + digits);
  const body = digits > 0 ? `${whole}.${fraction}` : whole;
  return negative ? `-${body}` : body;
}

/** Format a value that may be absent. */
export function formatOptional(milliunits: number | null | undefined, decimalDigits: number): string | null {
  return typeof milliunits === "number" ? formatMilliunits(milliunits, decimalDigits) : null;
}

/** Sum milliunits exactly. */
export function sumMilliunits(values: Iterable<number>): number {
  let total = 0n;
  for (const value of values) total += BigInt(value);
  const result = Number(total);
  if (!Number.isSafeInteger(result)) throw new SafetyError("Sum is not a safe integer number of milliunits.");
  return result;
}
