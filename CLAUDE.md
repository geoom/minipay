# MiniPay

This is a RESTful API + web application to handle payments and refunds against a payment requirement.

## Business rules

- A payment requirement is an amount owed, in one currency, for a customer reference.
- A requirement can be paid in several payments. A payment may exceed what is still owed; the excess is the requirement's refundable balance.
- Refunds are made against a requirement, full or partial, as many as needed, never above its refundable balance.
- Invariant: the total refunded on a requirement never exceeds the amount it was overpaid, at all times, including under concurrent refund requests.
- Lifecycles: a payment goes created → processing → succeeded | failed; a refund goes pending → completed; a requirement is open or closed. Any other transition is rejected.
- Retrying a request with the same idempotency key never creates a second charge.
- Requirements are listed paginated and filtered by status; payments by status or requirement.
- Input is validated before anything is written; errors share one shape and predictable status codes.

Read `DECISIONS.md` before any schema or business-rule change. If a request contradicts it or the business rules above, stop and ask.

Do not pick an answer silently.
Do not build a solution silently.

## Stack

- Node 22, TypeScript strict, Fastify 5.
- PostgreSQL 17, installed locally. `pg` with raw SQL. No ORM, no query builder.
- Plain `.sql` files in `migrations/`, applied at startup by a small runner.
- zod for request validation.
- React + TypeScript with Vite, in `web/`. Function components and hooks only.
- Vitest. Integration tests hit a real Postgres database (`minipay_test`).

## Layout

```
src/
  server.ts, app.ts, config.ts, db.ts
  requirements.ts   routes, zod schemas and SQL for requirements
  payments.ts       routes, zod schemas, SQL and payment transitions
  refunds.ts        routes, zod schemas, SQL and refund transitions
  idempotency.ts
  errors.ts
  money.ts          pure, no db import
  balance.ts        pure, no db import
test/               one file per src file under test
migrations/
web/
```

- One file per feature. Its routes, schemas and SQL live together.
- No folders under `src/`. No `routes/`, `services/`, `repositories/`,
  `controllers/`, `domain/`, `models/`, `utils/`, `lib/` or `shared/`.
- A money write (lock the requirement, read the balance, insert) is one
  function with its `BEGIN … COMMIT` visible inside it. Never split a
  transaction across files or pass a client through layers.
- Before creating a file or folder not listed here: stop, name it, say
  why, and name its two real callers. Wait for my answer.

## Non-goals

- No auth, Kubernetes or CI config. Docker is limited to `Dockerfile` and `docker-compose.yml` to run the app.
- No tests for React components.
- No router, state library, data-fetching library, CSS framework or component library in the UI.
- No features beyond my requests.

## Simplicity rules

- Fewest files and concepts that do the job. Start flat; split a file only when it mixes two reasons to change.
- No abstraction without two real callers today. No repositories, database interfaces, dependency injection or base classes.
- One error type unless a test needs a second.
- No new dependency without asking.
- Before adding anything not in my request: stop, say what it costs (files, lines, concepts).
- When I ask for a structural change, state that cost first and let me decide.

## Money

- Amounts are integer minor units: `BIGINT` in Postgres, `bigint` in TypeScript. Never `number` or floats for money.
- In the API, amounts are decimal strings (`"150.00"`), always next to their currency.
- Configure `pg` to parse `int8` as `BigInt`. Convert explicitly before anything reaches `JSON.stringify`.

## Testing

- Test critical paths only: money representation, business rules, idempotency, concurrency, and the error contract (shape, status codes, nothing written on rejection). A test earns its place by catching a bug that could really happen in one of these.
- One test per rule or error code, not one per bad input. Do not retest a library (zod, Fastify, pg) or, through HTTP, a pure function that already has unit tests.
- Prefer one test that catches the real bug over several covering edge cases of the same logic.
- When proposing tests, list each one with the critical path it protects in a single line. Drop any you cannot justify that way.
- Unit tests for pure functions; integration tests through HTTP (`app.inject`) against real Postgres.
- A concurrency test counts only after it has been seen failing without the protection it checks.
- Never weaken a test to make it pass. If a test fails or is flaky, report it and explain why.

## Workflow

- Before writing code, propose a short plan: the files you will create or change, and why.
- For business rules, write the tests first and wait for my review.
- At every stop, report: the tests you ran and their result, every assumption not written in `DECISIONS.md` or my request, and anything you would delete.
- Do NOT write in `DECISIONS.md`.
- Commit only when I say. Small commits, conventional messages.
- Avoid comments, unless it stronglt clarify ambiguety
- Code, docs and commit messages in English.
