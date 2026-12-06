import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { testDatabaseUrl } from "../src/config.ts";
import { createPool, migrate } from "../src/db.ts";

type Requirement = {
  id: string;
  customer_reference: string;
  currency: string;
  amount: string;
  status: "open" | "closed";
  balances: Record<string, string>;
  created_at: string;
};

type Page = { data: Requirement[]; next_cursor: string | null };

type Movement = {
  type: "payment" | "refund";
  id: string;
  amount: string;
  currency: string;
  status: string;
  at: string;
  net: string;
};

type Movements = Requirement & { movements: Movement[] };

type Response = Awaited<ReturnType<typeof app.inject>>;

const pool = createPool(testDatabaseUrl());
const app = buildApp(pool);

const validBody = { customer_reference: "cust-42", currency: "USD", amount: "150.00" };

beforeAll(async () => {
  await migrate(pool);
});

beforeEach(async () => {
  await pool.query("TRUNCATE refunds, payments, requirements");
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

function post(body: unknown, idempotencyKey?: string) {
  return app.inject({
    method: "POST",
    url: "/requirements",
    headers: idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey },
    payload: body as object,
  });
}

function get(id: string) {
  return app.inject({ method: "GET", url: `/requirements/${id}` });
}

function list(query: Record<string, string> = {}) {
  return app.inject({ method: "GET", url: `/requirements?${new URLSearchParams(query)}` });
}

async function count(): Promise<bigint> {
  const { rows } = await pool.query<{ count: bigint }>("SELECT count(*) AS count FROM requirements");
  return rows[0].count;
}

function expectError(response: Response, statusCode: number, code: string) {
  expect(response.statusCode).toBe(statusCode);
  const body = response.json();
  expect(Object.keys(body)).toEqual(["error"]);
  expect(Object.keys(body.error).sort()).toEqual(["code", "details", "message"]);
  expect(body.error.code).toBe(code);
  expect(typeof body.error.message).toBe("string");
  return body.error as { code: string; message: string; details: unknown };
}

async function ok<T = { id: string }>(method: "GET" | "POST", url: string, payload?: object): Promise<T> {
  const response = await app.inject({ method, url, payload });
  expect(response.statusCode).toBeLessThan(300);
  return response.json<T>();
}

function createPayment(requirementId: string, amount: string) {
  return ok("POST", `/requirements/${requirementId}/payments`, { amount, currency: "USD" });
}

async function moveTo(paymentId: string, ...statuses: string[]) {
  for (const to of statuses) await ok("POST", `/payments/${paymentId}/transitions`, { to });
}

function expectValidationError(response: Response, path?: string) {
  const error = expectError(response, 422, "validation_error");
  expect(Array.isArray(error.details)).toBe(true);
  if (path !== undefined) {
    expect(error.details).toEqual(expect.arrayContaining([expect.objectContaining({ path, message: expect.any(String) })]));
  }
}

describe("POST /requirements", () => {
  test("stores the amount as minor units and returns it, with zero balances, as decimal strings", async () => {
    const response = await post({ ...validBody, amount: "150.5" });

    expect(response.statusCode).toBe(201);
    const body = response.json<Requirement>();
    expect(body).toEqual({
      id: expect.any(String),
      customer_reference: "cust-42",
      currency: "USD",
      amount: "150.50",
      status: "open",
      balances: {
        paid: "0.00",
        pending_in: "0.00",
        refunded: "0.00",
        net: "0.00",
        outstanding: "150.50",
        refundable: "0.00",
      },
      created_at: expect.any(String),
    });
    const { rows } = await pool.query("SELECT amount_minor FROM requirements WHERE id = $1", [body.id]);
    expect(rows).toEqual([{ amount_minor: 15050n }]);
  });

  describe("rejects invalid input before writing anything", () => {
    test.each([
      ["a missing field", { customer_reference: "cust-42", currency: "USD" }, "amount"],
      ["an amount sent as a JSON number", { ...validBody, amount: 150 }, "amount"],
      ["an unknown field", { ...validBody, status: "closed" }, undefined],
    ])("422 validation_error: %s", async (_name, body, path) => {
      expectValidationError(await post(body), path);
      expect(await count()).toBe(0n);
    });

    test("422 invalid_amount", async () => {
      expectError(await post({ ...validBody, amount: "1.001" }), 422, "invalid_amount");
      expect(await count()).toBe(0n);
    });

    test("422 unsupported_currency", async () => {
      expectError(await post({ ...validBody, currency: "GBP" }), 422, "unsupported_currency");
      expect(await count()).toBe(0n);
    });

    test("400 invalid_json", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/requirements",
        headers: { "content-type": "application/json" },
        payload: "{",
      });

      expectError(response, 400, "invalid_json");
      expect(await count()).toBe(0n);
    });
  });
});

describe("GET /requirements/:id", () => {
  test("returns the requirement as it was created", async () => {
    const created = (await post(validBody)).json<Requirement>();

    const response = await get(created.id);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(created);
  });

  test.each([
    ["an unknown id", randomUUID()],
    ["an id that is not a UUID", "not-a-uuid"],
  ])("404 not_found for %s", async (_name, id) => {
    expectError(await get(id), 404, "not_found");
  });
});

describe("GET /requirements/:id/movements", () => {
  test("lists payments by success time and refunds by creation time, with a running net: 100.00 due, 80.00 and 50.00 succeeded, 30.00 failed, 20.00 refunded", async () => {
    const requirement = (await post({ ...validBody, amount: "100.00" })).json<Requirement>();
    const fifty = await createPayment(requirement.id, "50.00");
    const eighty = await createPayment(requirement.id, "80.00");
    const thirty = await createPayment(requirement.id, "30.00");
    await moveTo(eighty.id, "processing", "succeeded");
    await moveTo(fifty.id, "processing", "succeeded");
    await moveTo(thirty.id, "processing", "failed");
    const refund = await ok("POST", `/requirements/${requirement.id}/refunds`, { amount: "20.00", currency: "USD" });

    const body = await ok<Movements>("GET", `/requirements/${requirement.id}/movements`);

    expect(body.status).toBe("closed");
    expect(body.balances).toMatchObject({ net: "110.00", outstanding: "0.00", refundable: "10.00" });
    const at = expect.any(String);
    expect(body.movements).toEqual([
      { type: "payment", id: eighty.id, amount: "80.00", currency: "USD", status: "succeeded", at, net: "80.00" },
      { type: "payment", id: fifty.id, amount: "50.00", currency: "USD", status: "succeeded", at, net: "130.00" },
      { type: "refund", id: refund.id, amount: "20.00", currency: "USD", status: "pending", at, net: "110.00" },
    ]);
  });

  test("a refund that waited for the requirement lock is listed after the payment that succeeded during the wait and made it possible", async () => {
    const requirement = (await post({ ...validBody, amount: "100.00" })).json<Requirement>();
    const first = await createPayment(requirement.id, "100.00");
    const second = await createPayment(requirement.id, "50.00");
    await moveTo(first.id, "processing", "succeeded");
    await moveTo(second.id, "processing");

    const holder = await pool.connect();
    let refund: Promise<{ id: string }>;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM requirements WHERE id = $1 FOR UPDATE", [requirement.id]);
      refund = ok("POST", `/requirements/${requirement.id}/refunds`, { amount: "50.00", currency: "USD" });
      let waiting = 0n;
      for (let attempt = 0; attempt < 200 && waiting === 0n; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const { rows } = await pool.query<{ count: bigint }>(
          "SELECT count(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        waiting = rows[0].count;
      }
      expect(waiting).toBe(1n);
      await moveTo(second.id, "succeeded");
    } finally {
      await holder.query("COMMIT");
      holder.release();
    }
    const { id: refundId } = await refund;

    const body = await ok<Movements>("GET", `/requirements/${requirement.id}/movements`);

    expect(body.movements.map(({ id, net }) => [id, net])).toEqual([
      [first.id, "100.00"],
      [second.id, "150.00"],
      [refundId, "100.00"],
    ]);
  });
});

describe("Idempotency-Key", () => {
  test("a replay with the same key and body returns the original and writes nothing", async () => {
    const first = await post(validBody, "key-1");
    const replay = await post(validBody, "key-1");

    expect(first.statusCode).toBe(201);
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(first.json());
    expect(await count()).toBe(1n);
  });

  test("422 idempotency_key_reused when the same key comes with a different body", async () => {
    const first = (await post(validBody, "key-1")).json<Requirement>();

    const response = await post({ ...validBody, amount: "200.00" }, "key-1");

    expectError(response, 422, "idempotency_key_reused");
    expect(await count()).toBe(1n);
    expect((await get(first.id)).json()).toEqual(first);
  });

  test("422 idempotency_key_reused when the same key comes with the same amount written differently", async () => {
    await post(validBody, "key-1");

    const response = await post({ ...validBody, amount: "150" }, "key-1");

    expectError(response, 422, "idempotency_key_reused");
    expect(await count()).toBe(1n);
  });
});

describe("GET /requirements", () => {
  test("pages 20 at a time, newest first, without skipping or repeating rows that share or nearly share a created_at", async () => {
    await pool.query(
      `INSERT INTO requirements (customer_reference, currency, amount_minor, created_at)
       SELECT 'seed-' || g, 'USD', 100, t::timestamptz
       FROM unnest($1::text[], $2::int[]) AS s(t, n), generate_series(1, n) AS g`,
      [
        ["2026-01-01T00:00:00.000999Z", "2026-01-01T00:00:00.000001Z", "2026-01-01T00:00:00.000000Z"],
        [20, 20, 5],
      ],
    );

    const pages: Page[] = [];
    let cursor: string | null = null;
    do {
      const response = await list(cursor === null ? {} : { cursor });
      expect(response.statusCode).toBe(200);
      pages.push(response.json<Page>());
      cursor = pages[pages.length - 1].next_cursor;
    } while (cursor !== null && pages.length < 10);

    expect(pages.map((page) => page.data.length)).toEqual([20, 20, 5]);
    const ids = pages.flatMap((page) => page.data.map((item) => item.id));
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM requirements ORDER BY created_at DESC, id DESC");
    expect(ids).toEqual(rows.map((row) => row.id));
  });

  test("filters by status: closed once succeeded payments cover the amount, pending payments do not count", async () => {
    const { rows } = await pool.query<{ id: string; customer_reference: string }>(
      `INSERT INTO requirements (customer_reference, currency, amount_minor)
       SELECT unnest($1::text[]), 'USD', 10000
       RETURNING id, customer_reference`,
      [["unpaid", "pending", "exact", "over"]],
    );
    const id = Object.fromEntries(rows.map((row) => [row.customer_reference, row.id]));
    await pool.query(
      `INSERT INTO payments (requirement_id, amount_minor, status, succeeded_at, failed_at)
       SELECT r, a, s,
         CASE WHEN s = 'succeeded' THEN now() END,
         CASE WHEN s = 'failed' THEN now() END
       FROM unnest($1::uuid[], $2::bigint[], $3::text[]) AS p(r, a, s)`,
      [
        [id.pending, id.exact, id.exact, id.over, id.over],
        [10000, 10000, 50000, 8000, 5000],
        ["processing", "succeeded", "failed", "succeeded", "succeeded"],
      ],
    );

    const ids = async (status: string) => {
      const response = await list({ status });
      expect(response.statusCode).toBe(200);
      const page = response.json<Page>();
      expect(page.data.every((item) => item.status === status)).toBe(true);
      return page.data.map((item) => item.id).sort();
    };

    expect(await ids("open")).toEqual([id.unpaid, id.pending].sort());
    expect(await ids("closed")).toEqual([id.exact, id.over].sort());
  });

  test.each([
    ["limit=0", { limit: "0" }, "limit"],
    ["limit=101", { limit: "101" }, "limit"],
    ["a cursor that is not ours", { cursor: "garbage" }, "cursor"],
    ["an unknown status", { status: "paid" }, "status"],
  ])("422 validation_error: %s", async (_name, query, path) => {
    expectValidationError(await list(query), path);
  });
});
