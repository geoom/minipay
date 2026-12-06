# Decisions

## The model

Payments and refunds are immutable money facts: amounts never change, only status moves forward. Balances and status are derived from them on read; none is stored.

```
due         = requirement amount
paid        = sum of payments in succeeded
pending_in  = sum of payments in created or processing   (shown, never counted)
refunded    = sum of refunds in pending or completed     (pending reserves at once)
net         = paid - refunded
outstanding = max(0, due - net)
refundable  = max(0, net - due)
status      = outstanding > 0 ? open : closed
```

## 1. Where the refundable balance lives

Derived on read. Not a stored number, not a credit that moves between requirements.

- Breaks: every read sums payments and refunds, and status cannot be indexed. An overpayment on A cannot pay B: it is refunded and paid again.
- Least bad: a stored number drifts after one missed update; a movable credit is a new product (a wallet, locks across requirements, rules the brief does not give).
- Surprising case: requirement 100.00; payments of 100.00 and 40.00 created while open. The 100.00 succeeds: closed. Later the 40.00 succeeds: refundable 40.00 on a closed requirement, with no new payment.

## 2. How the requirement status is computed

Derived with the formula, never set.

- A refund completes: nothing changes; pending already reserved the balance.
- A payment fails: only pending_in drops.
- Closed is final: succeeded payments never revert and refunds come only out of the excess.
- The amount is edited after payments exist: not allowed. Due 100.00, paid 150.00, refunded 50.00 is valid; raising due to 120.00 leaves 50.00 refunded against 30.00 overpaid and reopens it. Cancelling is out of scope.

## 3. Which payment a refund reduces

None. The excess belongs to all payments together.

- Can answer: how much was refunded, when, in which status, and that the invariant held throughout.
- Cannot answer: which instrument gets the money back, or how much of each payment was refunded, which reconciliation needs.
- Would take a `payment_id` on refunds and an allocation rule; the brief gives none.

## 4. What the brief gets wrong or leaves open

- Who moves statuses is not said: transition endpoints simulate the gateway, and any other transition is rejected (409).
- A refund cannot fail, so one the gateway rejects keeps its balance reserved. Kept to the brief; the next step is a `failed` status that releases it.
- Editing the amount is asked about, but there is no update: forbidden (question 2).
- Idempotency is asked only for payments, but a retried refund is a double refund: every create accepts an optional key.
- `closed` means nothing is owed, not that nothing is left to do: due 100.00, paid 140.00 is closed with 40.00 to refund. Refundable is shown next to status; the list cannot filter by it.

## Other rules

- Money: integer minor units (`BIGINT` / `bigint`), decimal strings in the API; extra decimals are rejected, never rounded.
- A payment or refund in another currency than the requirement's is rejected (422).
- A new payment on a closed requirement is rejected (409).
- Idempotency: a unique index is the guarantee; a check in code alone races. A replay is resolved before any business rule; the same key with a different body is rejected (422).
- Concurrency: a refund locks the requirement row (`SELECT ... FOR UPDATE`) before reading the balance. Without it, two refunds under READ COMMITTED read the same balance and both insert.

## What breaks at 100k payments/day

About 1.2 per second on average: volume alone is not the problem.

- The status filter recomputes paid for every requirement it scans. Fix: a balances projection written under the requirement lock, which payment transitions do not take today, checked by a reconciliation job.
- The row lock serializes payment and refund creation per requirement: a bottleneck for one requirement with many payers.
- Real webhooks arrive late, duplicated and out of order: transitions need event ids and must ignore stale events.
