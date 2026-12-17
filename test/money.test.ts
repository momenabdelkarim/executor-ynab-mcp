import { describe, expect, it } from "vitest";
import { InputError, SafetyError } from "../src/core/errors.ts";
import { assertBatchTotal, formatMilliunits, normalizeDigits, numberToDecimalString, sumMilliunits, toMilliunits } from "../src/core/money.ts";

describe("toMilliunits", () => {
  it("converts 2-decimal currencies exactly", () => {
    expect(toMilliunits("-12.34", 2)).toBe(-12340);
    expect(toMilliunits("0.01", 2)).toBe(10);
    expect(toMilliunits("1234567.89", 2)).toBe(1234567890);
    expect(toMilliunits(-294.23, 2)).toBe(-294230);
  });

  it("never uses floating point multiplication", () => {
    // 1.005 * 1000 = 1004.9999999999999 in floating point; the exact result is 1005.
    expect(toMilliunits("1.005", 3)).toBe(1005);
    expect(toMilliunits(4.35, 2)).toBe(4350); // 4.35 * 1000 = 4349.999999999999 in floating point
    expect(toMilliunits("0.29", 2)).toBe(290);
  });

  it("converts 0-decimal currencies (JPY) and refuses fractions", () => {
    expect(toMilliunits("1500", 0)).toBe(1_500_000);
    expect(toMilliunits(1500, 0)).toBe(1_500_000);
    expect(toMilliunits("1500.00", 0)).toBe(1_500_000); // trailing zeros are not extra precision
    expect(() => toMilliunits("1500.5", 0)).toThrow(InputError);
  });

  it("converts 3-decimal currencies (KWD) exactly", () => {
    expect(toMilliunits("1.234", 3)).toBe(1234);
    expect(toMilliunits("-0.001", 3)).toBe(-1);
    expect(() => toMilliunits("1.2345", 3)).toThrow(/more decimal places/);
  });

  it("refuses more decimals than the currency instead of rounding", () => {
    expect(() => toMilliunits("12.345", 2)).toThrow(/Refusing to round/);
    expect(() => toMilliunits(12.345, 2)).toThrow(InputError);
    expect(() => toMilliunits(0.1 + 0.2, 2)).toThrow(InputError); // 0.30000000000000004
  });

  it("refuses NaN, Infinity and non-numbers", () => {
    expect(() => toMilliunits(Number.NaN, 2)).toThrow(/NaN and Infinity/);
    expect(() => toMilliunits(Number.POSITIVE_INFINITY, 2)).toThrow(InputError);
    expect(() => toMilliunits(Number.NEGATIVE_INFINITY, 2)).toThrow(InputError);
    expect(() => toMilliunits(null as unknown as string, 2)).toThrow(InputError);
    expect(() => toMilliunits({} as unknown as string, 2)).toThrow(InputError);
  });

  it("refuses huge and unsafe values", () => {
    expect(() => toMilliunits(1e308, 2)).toThrow(SafetyError);
    expect(() => toMilliunits(Number.MAX_SAFE_INTEGER, 2)).toThrow(SafetyError);
    expect(() => toMilliunits("99999999999999999999", 2)).toThrow(SafetyError);
    expect(() => toMilliunits("10000000.01", 2)).toThrow(/safety cap/); // per-item cap: 10,000,000 units at 2 decimals
    expect(toMilliunits("10000000", 2)).toBe(10_000_000_000);
    expect(() => toMilliunits("1000000001", 0)).toThrow(SafetyError);
  });

  it("handles tiny numbers written with exponents", () => {
    expect(toMilliunits(1e-3, 3)).toBe(1);
    expect(() => toMilliunits(1e-7, 3)).toThrow(InputError);
    expect(toMilliunits(1e3, 2)).toBe(1_000_000);
  });

  it("normalizes negative zero to zero", () => {
    expect(Object.is(toMilliunits(-0, 2), 0)).toBe(true);
    expect(Object.is(toMilliunits("-0.00", 2), 0)).toBe(true);
    expect(Object.is(toMilliunits("-0", 0), 0)).toBe(true);
  });

  it("refuses formats other than a plain decimal", () => {
    for (const bad of ["", " ", "-", ".", "1,000.00", "$12", "12e3", "1.2.3", "--1", "0x10", "12 34", "Infinity"]) {
      expect(() => toMilliunits(bad, 2), bad).toThrow(InputError);
    }
    expect(toMilliunits("+5", 2)).toBe(5000);
    expect(toMilliunits(".5", 2)).toBe(500);
    expect(toMilliunits("5.", 2)).toBe(5000);
  });

  it("applies sign and zero options", () => {
    expect(() => toMilliunits("-1", 2, { allowNegative: false })).toThrow(/must not be negative/);
    expect(() => toMilliunits("0", 2, { allowZero: false })).toThrow(/must not be zero/);
  });

  it("treats invalid decimal_digits as the 2-digit default and clamps above milliunits", () => {
    expect(normalizeDigits(undefined)).toBe(2);
    expect(normalizeDigits(Number.NaN)).toBe(2);
    expect(normalizeDigits(1.5)).toBe(2);
    expect(normalizeDigits(-1)).toBe(0);
    expect(normalizeDigits(4)).toBe(3);
    expect(toMilliunits("1.23", Number.NaN)).toBe(1230);
    expect(() => toMilliunits("1.234", Number.NaN)).toThrow(InputError);
  });
});

describe("formatMilliunits", () => {
  it("formats exactly for 0, 2 and 3 decimals", () => {
    expect(formatMilliunits(-294230, 2)).toBe("-294.23");
    expect(formatMilliunits(10, 2)).toBe("0.01");
    expect(formatMilliunits(-10, 2)).toBe("-0.01");
    expect(formatMilliunits(1_500_000, 0)).toBe("1500");
    expect(formatMilliunits(1234, 3)).toBe("1.234");
    expect(formatMilliunits(0, 2)).toBe("0.00");
    expect(formatMilliunits(-0, 2)).toBe("0.00");
  });

  it("rounds half away from zero only when YNAB holds extra precision", () => {
    expect(formatMilliunits(1235, 2)).toBe("1.24");
    expect(formatMilliunits(-1235, 2)).toBe("-1.24");
    expect(formatMilliunits(1234, 2)).toBe("1.23");
    expect(formatMilliunits(-4, 2)).toBe("0.00");
  });

  it("round-trips every value it parses", () => {
    for (const [text, digits] of [["-12.34", 2], ["0.01", 2], ["1500", 0], ["1.234", 3], ["9999999.99", 2]] as const) {
      expect(formatMilliunits(toMilliunits(text, digits), digits)).toBe(text);
    }
  });

  it("refuses unsafe integers", () => {
    expect(() => formatMilliunits(Number.MAX_SAFE_INTEGER + 2, 2)).toThrow(InputError);
    expect(() => formatMilliunits(1.5, 2)).toThrow(InputError);
  });
});

describe("batch helpers", () => {
  it("caps the absolute total of a batch", () => {
    expect(() => assertBatchTotal([10_000_000_000, -10_000_000_000, 10_000_000_000, 10_000_000_000, 10_000_000_000], 2)).not.toThrow();
    expect(() => assertBatchTotal([10_000_000_000, -10_000_000_000, 10_000_000_000, 10_000_000_000, 10_000_000_000, 10], 2)).toThrow(SafetyError);
  });

  it("sums exactly", () => {
    expect(sumMilliunits([100, 200, -50])).toBe(250);
    expect(() => sumMilliunits([Number.MAX_SAFE_INTEGER, 10])).toThrow(SafetyError);
  });

  it("expands exponent notation without losing digits", () => {
    expect(numberToDecimalString(1e21)).toBe("1000000000000000000000");
    expect(numberToDecimalString(1.5e-7)).toBe("0.00000015");
    expect(numberToDecimalString(-12.5)).toBe("-12.5");
  });
});
