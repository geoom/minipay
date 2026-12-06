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
- A new payment on a closed requirement is rejected; one created while it was open can still succeed.
- Currency: each payment and refund states its currency; it must equal the requirement's, else 422.
- Money: integer minor units (`BIGINT` / `bigint`), decimal strings in the API. Supported currencies and their exponents live in code: PEN, USD, EUR 2; JPY 0; KWD 3. Any other is rejected. Amounts are built from the string, never through a float; zero, extra decimals and values above the BIGINT maximum are rejected.
- Idempotency: optional `Idempotency-Key` header on every create, refunds included. The key and a hash of the request are stored under a unique index, which is the guarantee; a check in code alone races. Same key and same body replays the original response; same key with a different body is rejected (422). Keys are unique per resource type. An idempotent replay is resolved before any business rule: a retry of the payment that closed a requirement returns that payment, not 409.
- Pagination: cursor on (created_at, id), newest first. Offset pages shift when rows are inserted between requests.
- Balances are computed by one pure function from a requirement, its payments and its refunds.
- A new payment on a closed requirement is rejected (409); one created while it was open can still succeed.
- Transitions: payments and refunds move through endpoints that simulate the gateway; the allowed moves live in one table. Payments: created → processing → succeeded | failed. Any other is rejected (409). A requirement's status is never moved by hand.
- A refund above the refundable balance is rejected (409).
- Concurrency: refunds and payments take a row lock on their requirement (`SELECT ... FOR UPDATE`) in the same transaction that reads the balance and inserts. Under READ COMMITTED, without it, two refunds read the same balance and both insert.
- Refunds: pending → completed. A refund cannot fail, kept to the brief.
- Movements: a payment counts when it succeeds, a refund when it is created, read in one consistent snapshot.

## Verified

- Money parsing and formatting: unit tests in `test/money.test.ts`.
- Errors: one shape, `{ "error": { "code", "message", "details" } }`, validated before anything is written. Codes: `validation_error` 422 (`details` is `[{ path, message }]`), `invalid_amount` 422, `unsupported_currency` 422, `idempotency_key_reused` 422, `invalid_json` 400, `not_found` 404: integration tests in `test/requirements.test.ts`.
- Idempotent replay returns `201` with the original body and writes nothing; same key with a different body is rejected (422); pages do not overlap or skip rows, even when rows share a `created_at`: integration tests in `test/requirements.test.ts`.
- Balance formulas; a failed payment changes no balance (unit).
- Overpayment opens a refundable balance; a payment on a closed requirement is rejected; currency mismatch (integration).
- 10 parallel requests with one key create one payment, with no lock yet: the unique index alone holds.
- The transition table (unit); invalid transitions rejected (integration).
- A pending refund reduces refundable at once; completing it changes nothing; a refund never reopens a requirement; idempotent refund retries; invalid refund transitions (integration).
- 100.00 due; 80.00 and 50.00 succeeded, 30.00 failed; refund 20.00 → net 110.00, outstanding 0.00, refundable 10.00, closed.

## Found in tests

- Without a lock, 20 parallel refunds of 10.00 against 50.00 refundable created `<min>`–`<max>` refunds instead of 5. Failed`<N>`/10 runs.

## Open, to settle in code

- How concurrent refunds are serialized. A test must fail without the protection first.
- What breaks at 100k payments/day.

## What the brief leaves open

- Who moves statuses is not said.
- A refund cannot fail: a refund the gateway rejects would keep its balance reserved.
- Editing the amount is asked about, but no update is defined.
- Payments on a closed requirement are not covered.
