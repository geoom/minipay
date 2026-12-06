import { expect, test } from "vitest";
import { balances, type PaymentStatus, type RefundStatus } from "../src/balance.ts";

const requirement = { amount_minor: 10000n };

function payment(amount_minor: bigint, status: PaymentStatus) {
  return { amount_minor, status };
}

function refund(amount_minor: bigint, status: RefundStatus) {
  return { amount_minor, status };
}

test("an underpaid requirement is open, and payments not yet succeeded are pending, not paid", () => {
  const payments = [payment(3000n, "succeeded"), payment(2000n, "processing"), payment(1000n, "created")];

  expect(balances(requirement, payments, [])).toEqual({
    due: 10000n,
    paid: 3000n,
    pending_in: 3000n,
    refunded: 0n,
    net: 3000n,
    outstanding: 7000n,
    refundable: 0n,
    status: "open",
  });
});

test("an overpaid requirement is closed, and its excess less pending and completed refunds is refundable", () => {
  const payments = [payment(10000n, "succeeded"), payment(5000n, "succeeded")];
  const refunds = [refund(1000n, "pending"), refund(2000n, "completed")];

  expect(balances(requirement, payments, refunds)).toEqual({
    due: 10000n,
    paid: 15000n,
    pending_in: 0n,
    refunded: 3000n,
    net: 12000n,
    outstanding: 0n,
    refundable: 2000n,
    status: "closed",
  });
});

test("paying exactly the amount closes the requirement with nothing refundable", () => {
  const result = balances(requirement, [payment(10000n, "succeeded")], []);

  expect(result).toMatchObject({ outstanding: 0n, refundable: 0n, status: "closed" });
});

test("a failed payment changes nothing", () => {
  const succeeded = payment(4000n, "succeeded");

  expect(balances(requirement, [succeeded, payment(50000n, "failed")], [])).toEqual(
    balances(requirement, [succeeded], []),
  );
});
