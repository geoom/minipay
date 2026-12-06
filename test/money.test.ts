import { describe, expect, test } from "vitest";
import { AppError } from "../src/errors.ts";
import { formatAmount, parseAmount } from "../src/money.ts";

const BIGINT_MAX = 9223372036854775807n;

function expectAppError(fn: () => unknown, code: string) {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(AppError);
  expect(thrown).toMatchObject({ statusCode: 422, code });
}

describe("parseAmount", () => {
  test.each([
    ["150.00", "USD", 15000n],
    ["150", "USD", 15000n],
    ["150.5", "PEN", 15050n],
    ["0.01", "EUR", 1n],
    ["007.50", "USD", 750n],
    ["1500", "JPY", 1500n],
    ["1", "JPY", 1n],
    ["1.234", "KWD", 1234n],
    ["0.001", "KWD", 1n],
    ["2.5", "KWD", 2500n],
  ])("parses %s %s as %s minor units", (text, currency, expected) => {
    expect(parseAmount(text, currency)).toBe(expected);
  });

  test.each([
    ["92233720368547758.07", "USD"],
    ["9223372036854775807", "JPY"],
    ["9223372036854775.807", "KWD"],
  ])("accepts %s %s, the BIGINT maximum", (text, currency) => {
    expect(parseAmount(text, currency)).toBe(BIGINT_MAX);
  });

  test.each([
    ["92233720368547758.08", "USD"],
    ["9223372036854775808", "JPY"],
    ["9223372036854775.808", "KWD"],
    ["99999999999999999999999999", "USD"],
  ])("rejects %s %s, above the BIGINT maximum", (text, currency) => {
    expectAppError(() => parseAmount(text, currency), "invalid_amount");
  });

  test.each([
    ["1.001", "USD"],
    ["1.000", "USD"],
    ["1.0", "JPY"],
    ["1.0001", "KWD"],
  ])("rejects %s %s, more decimals than the currency allows", (text, currency) => {
    expectAppError(() => parseAmount(text, currency), "invalid_amount");
  });

  test.each([
    ["0", "USD"],
    ["0.00", "USD"],
    ["000", "JPY"],
    ["0.000", "KWD"],
  ])("rejects %s %s, zero", (text, currency) => {
    expectAppError(() => parseAmount(text, currency), "invalid_amount");
  });

  test.each([
    "",
    " 1.00",
    "1.00 ",
    "-1.00",
    "+1.00",
    ".50",
    "1.",
    "1,00",
    "1,000.00",
    "1e3",
    "1.2.3",
    "0x10",
    "Infinity",
    "NaN",
    "١٢٣",
  ])("rejects %j, not matching ^\\d+(\\.\\d+)?$", (text) => {
    expectAppError(() => parseAmount(text, "USD"), "invalid_amount");
  });

  test.each(["GBP", "usd", "", "US", "USDX", "constructor", "__proto__", "toString"])("rejects currency %j", (currency) => {
    expectAppError(() => parseAmount("1.00", currency), "unsupported_currency");
  });

  test("does not lose precision where a float would", () => {
    expect(parseAmount("0.29", "USD")).toBe(29n);
    expect(parseAmount("9007199254740993", "JPY")).toBe(9007199254740993n);
    expect(parseAmount("90071992547409.93", "USD")).toBe(9007199254740993n);
  });
});

describe("formatAmount", () => {
  test.each([
    [15000n, "USD", "150.00"],
    [15050n, "PEN", "150.50"],
    [1n, "EUR", "0.01"],
    [5n, "USD", "0.05"],
    [0n, "USD", "0.00"],
    [1500n, "JPY", "1500"],
    [0n, "JPY", "0"],
    [1234n, "KWD", "1.234"],
    [1n, "KWD", "0.001"],
    [2500n, "KWD", "2.500"],
    [BIGINT_MAX, "USD", "92233720368547758.07"],
    [BIGINT_MAX, "JPY", "9223372036854775807"],
    [BIGINT_MAX, "KWD", "9223372036854775.807"],
  ])("formats %s %s as %s", (amount, currency, expected) => {
    expect(formatAmount(amount, currency)).toBe(expected);
  });

  test("rejects an unknown currency", () => {
    expectAppError(() => formatAmount(100n, "GBP"), "unsupported_currency");
  });

  test.each([
    [-1n, "USD"],
    [-1500n, "JPY"],
    [-1n, "KWD"],
  ])("rejects %s %s, a negative amount", (amount, currency) => {
    expectAppError(() => formatAmount(amount, currency), "invalid_amount");
  });

  test.each([
    ["150.5", "USD", "150.50"],
    ["007.50", "USD", "7.50"],
    ["2.5", "KWD", "2.500"],
    ["42", "JPY", "42"],
  ])("normalizes %s %s to %s through a round trip", (text, currency, expected) => {
    expect(formatAmount(parseAmount(text, currency), currency)).toBe(expected);
  });
});
