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
  created_at: string;
};

type Page = { data: Requirement[]; next_cursor: string | null };

type Response = Awaited<ReturnType<typeof app.inject>>;

const pool = createPool(testDatabaseUrl());
const app = buildApp(pool);

const validBody = { customer_reference: "cust-42", currency: "USD", amount: "150.00" };

beforeAll(async () => {
  await migrate(pool);
});

beforeEach(async () => {
  await pool.query("TRUNCATE requirements");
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

function expectValidationError(response: Response, path?: string) {
  const error = expectError(response, 422, "validation_error");
  expect(Array.isArray(error.details)).toBe(true);
  if (path !== undefined) {
    expect(error.details).toEqual(expect.arrayContaining([expect.objectContaining({ path, message: expect.any(String) })]));
  }
}

describe("POST /requirements", () => {
  test("stores the amount as minor units and returns it as a decimal string", async () => {
    const response = await post({ ...validBody, amount: "150.5" });

    expect(response.statusCode).toBe(201);
    const body = response.json<Requirement>();
    expect(body).toEqual({
      id: expect.any(String),
      customer_reference: "cust-42",
      currency: "USD",
      amount: "150.50",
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

  test.each([
    ["limit=0", { limit: "0" }, "limit"],
    ["limit=101", { limit: "101" }, "limit"],
    ["a cursor that is not ours", { cursor: "garbage" }, "cursor"],
    ["a status filter, not supported yet", { status: "open" }, undefined],
  ])("422 validation_error: %s", async (_name, query, path) => {
    expectValidationError(await list(query), path);
  });
});
