# MiniPay

A REST API and a one-page web UI to track money owed (payment requirements), the payments made against it, and refunds of any overpayment.

The modelling decisions are in [`DECISIONS.md`](DECISIONS.md).

## Run

```bash
docker compose up --build
```

Open http://localhost:3100. This starts Postgres 17 and the app. Migrations run when the app starts.

### Run locally

Needs Node 22.18+ and PostgreSQL 17.

```bash
cp .env.example .env
createdb minipay
createdb minipay_test
npm install
npm run dev
```

Edit `.env` if your Postgres needs a user or password in the URL.

## Tests

```bash
docker compose run --rm --build test
```

This runs the suite against its own throwaway Postgres (`db_test`), never the app's database.

Locally, with the `minipay_test` database from above:

```bash
npm test
```

Tests cover only the critical paths, one test per rule:

- **Money:** amounts are exact integers in minor units, never floats.
- **Balances and status:** derived correctly from payments and refunds.
- **Refund invariant:** never above the refundable balance, including under 20 parallel refunds.
- **Idempotency:** a retry never creates a second payment or refund, even when sent in parallel.
- **Lifecycles:** invalid transitions are rejected.
- **Error contract:** one shape, predictable status codes, nothing written on rejection.

Integration tests go through HTTP against a real Postgres (`minipay_test`).

### Concurrency scripts (optional)

To see the concurrency guarantees against a running app, outside the test suite. Each script fires parallel requests at the app and checks the result in the database:

```bash
node scripts/concurrent-refunds.ts
node scripts/concurrent-payments.ts
```

They read `PORT` and `DATABASE_URL` from `.env`, so they need the app run locally, not in Docker.

## API

Amounts are decimal strings next to their currency (`{ "amount": "150.00", "currency": "USD" }`). Supported currencies: PEN, USD and EUR (2 decimals), JPY (0) and KWD (3). A payment or refund must be in its requirement's currency.

| Method | Path | |
|---|---|---|
| `POST` | `/requirements` | Create a requirement |
| `GET` | `/requirements?status=open\|closed` | List, paginated |
| `GET` | `/requirements/:id` | One requirement with its balances |
| `GET` | `/requirements/:id/movements` | Payments in, refunds out, running net |
| `POST` | `/requirements/:id/payments` | Create a payment |
| `GET` | `/payments?status=&requirement_id=` | List, paginated |
| `GET` | `/payments/:id` | One payment |
| `POST` | `/payments/:id/transitions` | `{ "to": "processing" \| "succeeded" \| "failed" }` |
| `POST` | `/requirements/:id/refunds` | Create a refund |
| `GET` | `/refunds?requirement_id=` | List, paginated |
| `POST` | `/refunds/:id/transitions` | `{ "to": "completed" }` |
| `GET` | `/health` | Database check |

Lists return newest first, take `limit` (1–100, default 20) and `cursor`, and return `{ data, next_cursor }`.

Transitions stand in for the payment gateway's webhooks: a payment only counts toward the balance once it is moved to `succeeded`.

### Idempotency

Every create accepts an optional `Idempotency-Key` header. A retry with the same key and body writes nothing and returns `201` with the resource as it is now: a payment that has since succeeded comes back `succeeded`. The same key with a different body, even `"150"` for `"150.00"`, is rejected. Keys are unique per resource type and never expire.

### Errors

Errors share one shape: `{ "error": { "code", "message", "details" } }`. `details` is `null` except on `validation_error`, where it lists `{ path, message }`. Input is validated before anything is written.

| Status | Code | When |
|---|---|---|
| 400 | `invalid_json` | The body is not valid JSON |
| 404 | `not_found` | Unknown route or id |
| 409 | `requirement_closed` | A new payment on a closed requirement |
| 409 | `exceeds_refundable` | A refund above the refundable balance |
| 409 | `invalid_transition` | A move the lifecycle does not allow |
| 422 | `validation_error` | Body, query or header fails validation |
| 422 | `invalid_amount` | Not a positive decimal string, too many decimals, or too large |
| 422 | `unsupported_currency` | A currency not listed above |
| 422 | `currency_mismatch` | A payment or refund in another currency than its requirement's |
| 422 | `idempotency_key_reused` | The same key with a different body |
| 4xx | `bad_request` | Other client errors Fastify raises, such as 413 or 415 |
| 500 | `internal_error` | Anything unexpected |

## How I used AI

I wrote `DECISIONS.md` and `CLAUDE.md` before any code: they are the first two commits. The model could not write in `DECISIONS.md` and had to stop and ask when a request contradicted it. `CLAUDE.md` bounds the rest: no layers or folders, no new file without two real callers and my approval, no new dependency without asking, every money transaction in one function, never weaken a test.

**Tasks.** Exploring scenarios before choosing a solution, checking that a new decision did not break an earlier one, building edge cases, and writing code and tests within those rules.

**What I verified.**

- Tests came first and had to fail before the fix. The concurrent refunds test failed 10/10 without the row lock (10–11 refunds instead of 5) and passed 10/10 with it.
- Tests caught bugs the model wrote: balances did not subtract refunds (`785cfb0`); a refund timestamped before waiting for the lock was listed before the payment it relied on (`79c61f5`, failed 5/5 before the fix).
- The parallel idempotency test first passed without the unique index, because a cold connection pool spaced the requests out. It now opens the connections first.

**What I overrode.**

- The model logged every assumption not in `DECISIONS.md`. I reviewed each: I kept some (a retry returns the payment as it is now) and had others changed, such as the API error format and how currencies and amounts are handled.
- It wrote 114 tests, 70 of them one per bad money input. I cut them to 46, one per rule. The review found one missing, parallel refund retries with the same key, which was added and seen failing without its protections.

## With one more day

1. **Let a refund fail.** Add a `failed` status that releases its reserved balance. Today a refund the gateway rejects keeps that money reserved forever.
2. **Tie refunds to payments.** Add a `payment_id` on refunds and an allocation rule, so a refund goes back to the instrument that paid and settlement can be reconciled per payment.
3. **Filter requirements by refundable balance.** A closed requirement can still hold money to return, and an operator needs to find those.
4. **Handle real webhooks.** Give transitions an event id, ignore duplicates and stale events, and accept events that arrive out of order.
