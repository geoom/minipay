export const paymentStatuses = ["created", "processing", "succeeded", "failed"] as const;
export type PaymentStatus = (typeof paymentStatuses)[number];
export const refundStatuses = ["pending", "completed"] as const;
export type RefundStatus = (typeof refundStatuses)[number];

type Fact<S> = { amount_minor: bigint; status: S };

function sum<S>(facts: Fact<S>[], statuses: S[]): bigint {
  return facts.filter((fact) => statuses.includes(fact.status)).reduce((total, fact) => total + fact.amount_minor, 0n);
}

export function balances(
  requirement: { amount_minor: bigint },
  payments: Fact<PaymentStatus>[],
  refunds: Fact<RefundStatus>[],
) {
  const due = requirement.amount_minor;
  const paid = sum(payments, ["succeeded"]);
  const pending_in = sum(payments, ["created", "processing"]);
  const refunded = sum(refunds, ["pending", "completed"]);
  const net = paid - refunded;
  const outstanding = due > net ? due - net : 0n;
  const refundable = net > due ? net - due : 0n;
  const status: "open" | "closed" = outstanding > 0n ? "open" : "closed";
  return { due, paid, pending_in, refunded, net, outstanding, refundable, status };
}
