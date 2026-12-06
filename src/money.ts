import { AppError } from "./errors.ts";

const currencyExponents = new Map<string, number>([
  ["PEN", 2],
  ["USD", 2],
  ["EUR", 2],
  ["JPY", 0],
  ["KWD", 3],
]);

const BIGINT_MAX = 9223372036854775807n;
const amountPattern = /^\d+(\.\d+)?$/;

function exponentOf(currency: string): number {
  const exponent = currencyExponents.get(currency);
  if (exponent === undefined) {
    throw new AppError(422, "unsupported_currency", `Unsupported currency ${JSON.stringify(currency)}`);
  }
  return exponent;
}

function invalidAmount(message: string): AppError {
  return new AppError(422, "invalid_amount", message);
}

export function parseAmount(text: string, currency: string): bigint {
  const exponent = exponentOf(currency);
  if (!amountPattern.test(text)) {
    throw invalidAmount('Amount must be a decimal string such as "150.00"');
  }
  const [whole, fraction = ""] = text.split(".");
  if (fraction.length > exponent) {
    throw invalidAmount(`${currency} amounts allow at most ${exponent} decimals`);
  }
  const amount = BigInt(whole + fraction.padEnd(exponent, "0"));
  if (amount === 0n) {
    throw invalidAmount("Amount must be greater than zero");
  }
  if (amount > BIGINT_MAX) {
    throw invalidAmount("Amount is too large");
  }
  return amount;
}

export function formatAmount(amount: bigint, currency: string): string {
  const exponent = exponentOf(currency);
  if (amount < 0n) {
    throw invalidAmount("Amount must not be negative");
  }
  if (exponent === 0) {
    return amount.toString();
  }
  const digits = amount.toString().padStart(exponent + 1, "0");
  return `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
}
