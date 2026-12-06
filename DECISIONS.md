# Decisions

## The model

Payments and refunds are immutable money facts: amounts never change, only status moves forward. Balances and the requirement status are derived from them on read; none is stored.

```
due         = requirement amount
paid        = sum of payments in succeeded
pending_in  = sum of payments in created or processing
refunded    = sum of refunds in pending or completed
net         = paid - refunded
outstanding = max(0, due - net)
refundable  = max(0, net - due)
status      = outstanding > 0 ? open : closed
```

## Decided

- Refundable balance: derived, not stored, not a credit that moves between requirements. Costs: every read sums payments and refunds, status cannot be indexed, and excess cannot pay another requirement. Accepted because a stored balance can drift from the facts.
- Status: derived with the formula, never set. A stored status needs an update rule for every event, and each rule is a place for a bug.
- Refund allocation: a refund belongs to the requirement, not to a payment. The model cannot say which instrument a refund goes back to.
- Amount edits: not allowed. Raising the amount after a refund breaks the invariant: due 100.00, paid 150.00, refunded 50.00; raise due to 120.00 and 50.00 was refunded against 30.00 overpaid. Cancelling is out of scope.
- `closed` means the customer owes nothing. A closed requirement can still hold a refundable balance, so the list gets a `refundable > 0` filter.
- Transitions: payments and refunds move through endpoints that simulate the gateway. A requirement's status is never moved by hand.
- A new payment on a closed requirement is rejected; one created while it was open can still succeed.
- Money: integer minor units (`BIGINT` / `bigint`), decimal strings in the API. Every amount must be > 0. Currency exponents live in code.
- Currency: each payment and refund states its currency; it must equal the requirement's.
- Idempotency key: optional on every create, refunds included.
- Money: integer minor units (`BIGINT` / `bigint`), decimal strings in the API. Supported currencies and their exponents live in code: PEN, USD, EUR 2; JPY 0; KWD 3. Any other is rejected. Amounts are built from the string, never through a float; zero, extra decimals and values above the BIGINT maximum are rejected.

## Verified

Nothing yet.

## Open, to settle in code

- How concurrent refunds are serialized. A test must fail without the protection first.
- How a retried request is detected, and what a replay returns.
- Status code for each rejected rule.
- What breaks at 100k payments/day.

## What the brief leaves open

- Who moves statuses is not said.
- A refund cannot fail: a refund the gateway rejects would keep its balance reserved.
- Editing the amount is asked about, but no update is defined.
- Payments on a closed requirement are not covered.
