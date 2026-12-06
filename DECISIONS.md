# Decisions

## The model

Payments and refunds are immutable facts; only their status moves forward. Balances and status are derived on read, never stored.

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

The invariant `refunded <= max(0, paid - due)` holds: `due` never changes, `paid` only grows (`succeeded` is terminal), and a refund checks `refundable` under a `SELECT ... FOR UPDATE` on the requirement, in the transaction that inserts it. Without the lock, 20 parallel refunds of 10.00 against 50.00 created 10–11, not 5, in 10 of 10 runs. Payment transitions skip the lock: they never lower `refundable`, and each is one conditional `UPDATE`. So refunds never take `net` below `due`: status depends on `paid` alone, and closed is final.

## 1. Refundable balance: derived on read, never stored or moved

- Breaks: every read sums payments and refunds; status cannot be indexed; an overpayment on A cannot pay B, it is refunded and paid again.
- Least bad: a stored number drifts after one missed update; a movable credit is a new product (a wallet, locks across requirements).
- Surprising case: due 100.00; payments of 100.00 and 40.00 created. The 100.00 succeeds and closes it, so new payments are rejected. The 40.00, created while open, succeeds later: 40.00 refundable on a closed requirement.

## 2. Status: derived with the formula, never set

- A refund completes: nothing changes; pending already reserved it. A payment fails: only `pending_in` drops.
- The amount is edited: the brief asks, but defines no update; not allowed. Lowering is safe; raising past `net` after refunds breaks the invariant (due 100.00, paid 150.00, refunded 50.00, raised to 120.00: 50.00 refunded against 30.00 overpaid). Either way it rewrites past status, so edits would need the amount as a fact with an effective time.

## 3. Which payment a refund reduces: none

The excess belongs to all payments together. The model answers how much was refunded, when, and that the invariant held; not which instrument gets the money back, or how much of each payment was refunded, which reconciliation needs. That takes a `payment_id` on refunds and an allocation rule the brief does not give.

## 4. What the brief leaves open

- Who moves statuses: transition endpoints simulate the gateway; any other move is rejected.
- A refund cannot fail, so one the gateway rejects stays reserved. Next step: a `failed` status that releases it.
- Idempotency is asked only for payments, but a retried refund is a double refund: every create takes an optional key.
- `closed` means nothing is owed, not nothing to do: paid 140.00 on 100.00 is closed with 40.00 to refund, and the list cannot filter by it.

## Assumptions

- Money: integer minor units (`BIGINT` / `bigint`), exact, never a float. Decimal strings in the API, since JSON parsers read numbers as floats. Each currency has its exponent (JPY 0, USD 2, KWD 3); extra decimals are rejected, not rounded.
- Idempotency: a unique index is the guarantee; a check in code races. A retry is resolved before any business rule and returns the resource as it is now, not the first response.

## What breaks at 100k payments/day

About 1.2 per second on average: volume alone is not the problem.

- The status filter sums succeeded payments for each requirement it scans, newest first, until the page is full: a rare status scans the whole table. Fix: a balances projection written under the requirement lock, which payment transitions do not take today, checked by a reconciliation job.
- Payment and refund creation hold a pool connection while they wait for the requirement lock: a burst on one requirement can take all 10 connections and stall every other one. Payments take the lock only because every money write does; a created payment moves neither `paid` nor `refundable`, so theirs goes first.
- Gateway events arrive duplicated and out of order. Today a duplicate gets 409, and a `succeeded` that arrives before `processing` is rejected, leaving the payment stuck in `processing`: at 100k a day, a rare reorder happens daily. Transitions need event ids and must ignore stale ones.
