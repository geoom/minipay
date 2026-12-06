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
  test("applies each currency's exponent", () => {
    expect(parseAmount("150.5", "USD")).toBe(15050n);
    expect(parseAmount("1500", "JPY")).toBe(1500n);
    expect(parseAmount("1.234", "KWD")).toBe(1234n);
  });

  test("does not lose precision where a float would", () => {
    expect(parseAmount("0.29", "USD")).toBe(29n);
    expect(parseAmount("9007199254740993", "JPY")).toBe(9007199254740993n);
    expect(parseAmount("90071992547409.93", "USD")).toBe(9007199254740993n);
  });

  test("accepts the BIGINT maximum and rejects one minor unit more", () => {
    expect(parseAmount("92233720368547758.07", "USD")).toBe(BIGINT_MAX);
    expectAppError(() => parseAmount("92233720368547758.08", "USD"), "invalid_amount");
  });

  test("rejects more decimals than the currency allows", () => {
    expectAppError(() => parseAmount("1.001", "USD"), "invalid_amount");
  });

  test("rejects zero", () => {
    expectAppError(() => parseAmount("0.00", "USD"), "invalid_amount");
  });

  test("rejects anything but digits with an optional decimal part", () => {
    expectAppError(() => parseAmount("-1.00", "USD"), "invalid_amount");
    expectAppError(() => parseAmount("1e3", "USD"), "invalid_amount");
    expectAppError(() => parseAmount("1,00", "USD"), "invalid_amount");
  });

  test("rejects an unsupported currency", () => {
    expectAppError(() => parseAmount("1.00", "GBP"), "unsupported_currency");
  });
});

describe("formatAmount", () => {
  test("applies each currency's exponent, zero included", () => {
    expect(formatAmount(15000n, "USD")).toBe("150.00");
    expect(formatAmount(0n, "USD")).toBe("0.00");
    expect(formatAmount(1500n, "JPY")).toBe("1500");
    expect(formatAmount(1n, "KWD")).toBe("0.001");
  });

  test("rejects a negative amount", () => {
    expectAppError(() => formatAmount(-1n, "USD"), "invalid_amount");
  });

  test("a parsed amount formats back normalized", () => {
    expect(formatAmount(parseAmount("150.5", "USD"), "USD")).toBe("150.50");
  });
});
