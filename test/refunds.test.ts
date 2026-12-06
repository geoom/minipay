import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { testDatabaseUrl } from "../src/config.ts";
import { createPool, migrate } from "../src/db.ts";

const pool = createPool(testDatabaseUrl());
const app = buildApp(pool);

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

type Requirement = { status: "open" | "closed"; balances: Record<string, string> };

type Refund = {
  id: string;
  requirement_id: string;
  amount: string;
  currency: string;
  status: string;
  created_at: string;
  completed_at: string | null;
};

type Response = Awaited<ReturnType<typeof app.inject>>;

async function inject(method: "POST", url: string, payload: object) {
  const response = await app.inject({ method, url, payload });
  expect(response.statusCode).toBeLessThan(300);
  return response.json<{ id: string }>();
}

async function overpaidRequirement(due: string, paid: string): Promise<string> {
  const requirement = await inject("POST", "/requirements", { customer_reference: "cust-42", currency: "USD", amount: due });
  const payment = await inject("POST", `/requirements/${requirement.id}/payments`, { amount: paid, currency: "USD" });
  await inject("POST", `/payments/${payment.id}/transitions`, { to: "processing" });
  await inject("POST", `/payments/${payment.id}/transitions`, { to: "succeeded" });
  return requirement.id;
}

async function getRequirement(id: string): Promise<Requirement> {
  return (await app.inject({ method: "GET", url: `/requirements/${id}` })).json();
}

function postRefund(requirementId: string, amount: string, idempotencyKey?: string) {
  return app.inject({
    method: "POST",
    url: `/requirements/${requirementId}/refunds`,
    headers: idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey },
    payload: { amount, currency: "USD" },
  });
}

async function createRefund(requirementId: string, amount: string): Promise<Refund> {
  const response = await postRefund(requirementId, amount);
  expect(response.statusCode).toBe(201);
  return response.json();
}

function transition(refundId: string, to: string) {
  return app.inject({ method: "POST", url: `/refunds/${refundId}/transitions`, payload: { to } });
}

async function refundCount(): Promise<bigint> {
  const { rows } = await pool.query<{ count: bigint }>("SELECT count(*) AS count FROM refunds");
  return rows[0].count;
}

function expectError(response: Response, statusCode: number, code: string) {
  expect(response.statusCode).toBe(statusCode);
  const body = response.json();
  expect(Object.keys(body)).toEqual(["error"]);
  expect(Object.keys(body.error).sort()).toEqual(["code", "details", "message"]);
  expect(body.error.code).toBe(code);
}

describe("POST /requirements/:id/refunds", () => {
  test("a pending refund already reduces the refundable balance and leaves the requirement closed", async () => {
    const requirementId = await overpaidRequirement("100.00", "150.00");

    const refund = await createRefund(requirementId, "20.00");
    const requirement = await getRequirement(requirementId);

    expect(refund.status).toBe("pending");
    expect(requirement.status).toBe("closed");
    expect(requirement.balances).toMatchObject({ refunded: "20.00", net: "130.00", refundable: "30.00" });
  });

  test("a refund never reopens a requirement: the whole refundable balance leaves it closed, one cent more is 409", async () => {
    const requirementId = await overpaidRequirement("100.00", "150.00");
    await createRefund(requirementId, "50.00");

    expectError(await postRefund(requirementId, "0.01"), 409, "exceeds_refundable");
    const requirement = await getRequirement(requirementId);
    expect(requirement.status).toBe("closed");
    expect(requirement.balances).toMatchObject({ outstanding: "0.00", refundable: "0.00" });
    expect(await refundCount()).toBe(1n);
  });

  test("20 parallel refunds of 10.00 against 50.00 refundable: 5 succeed, 15 are rejected, 50.00 refunded", async () => {
    const requirementId = await overpaidRequirement("100.00", "150.00");
    const opened = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
    opened.forEach((client) => client.release());

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: "POST",
          url: `/requirements/${requirementId}/refunds`,
          payload: { amount: "10.00", currency: "USD" },
        }),
      ),
    );

    const codes = responses.map((response) => response.statusCode);
    const { rows } = await pool.query<{ total: bigint }>(
      "SELECT COALESCE(sum(amount_minor), 0)::bigint AS total FROM refunds WHERE requirement_id = $1",
      [requirementId],
    );
    expect({
      succeeded: codes.filter((code) => code === 201).length,
      rejected: codes.filter((code) => code === 409).length,
      refunded: rows[0].total,
    }).toEqual({ succeeded: 5, rejected: 15, refunded: 5000n });
  });
});

describe("POST /refunds/:id/transitions", () => {
  test("completing a refund changes no balance", async () => {
    const requirementId = await overpaidRequirement("100.00", "150.00");
    const refund = await createRefund(requirementId, "20.00");
    const before = await getRequirement(requirementId);

    const response = await transition(refund.id, "completed");

    expect(response.statusCode).toBe(200);
    expect(response.json<Refund>()).toMatchObject({ id: refund.id, status: "completed", completed_at: expect.any(String) });
    expect(await getRequirement(requirementId)).toEqual(before);
  });

  test("409 invalid_transition: a completed refund cannot move again, and it does not change", async () => {
    const requirementId = await overpaidRequirement("100.00", "150.00");
    const refund = await createRefund(requirementId, "20.00");
    const completed = (await transition(refund.id, "completed")).json<Refund>();

    expectError(await transition(refund.id, "completed"), 409, "invalid_transition");
    const listed = await app.inject({ method: "GET", url: `/refunds?requirement_id=${requirementId}` });
    expect(listed.json<{ data: Refund[] }>().data).toEqual([completed]);
  });
});

describe("Idempotency-Key on refunds", () => {
  test("a retry of the refund that took the whole refundable balance returns that refund, not 409", async () => {
    const requirementId = await overpaidRequirement("100.00", "150.00");

    const first = await postRefund(requirementId, "50.00", "key-1");
    const retry = await postRefund(requirementId, "50.00", "key-1");

    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(201);
    expect(retry.json()).toEqual(first.json());
    expect(await refundCount()).toBe(1n);
  });

  test("10 parallel retries with the same key create one refund", async () => {
    const requirementId = await overpaidRequirement("100.00", "150.00");
    const opened = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
    opened.forEach((client) => client.release());

    const responses = await Promise.all(Array.from({ length: 10 }, () => postRefund(requirementId, "1.00", "key-1")));

    expect(responses.map((response) => response.statusCode)).toEqual(Array(10).fill(201));
    expect(new Set(responses.map((response) => response.json<Refund>().id)).size).toBe(1);
    expect(await refundCount()).toBe(1n);
  });

  test("422 idempotency_key_reused: the same key with a different amount", async () => {
    const requirementId = await overpaidRequirement("100.00", "150.00");
    await postRefund(requirementId, "20.00", "key-1");

    expectError(await postRefund(requirementId, "30.00", "key-1"), 422, "idempotency_key_reused");
    expect(await refundCount()).toBe(1n);
  });
});
