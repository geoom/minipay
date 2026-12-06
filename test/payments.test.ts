import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { testDatabaseUrl } from "../src/config.ts";
import { createPool, migrate } from "../src/db.ts";
import { canTransition } from "../src/payments.ts";

type Requirement = {
  id: string;
  currency: string;
  amount: string;
  status: "open" | "closed";
  balances: Record<string, string>;
};

type Payment = {
  id: string;
  requirement_id: string;
  amount: string;
  currency: string;
  status: string;
  created_at: string;
  updated_at: string;
  succeeded_at: string | null;
  failed_at: string | null;
};

type Response = Awaited<ReturnType<typeof app.inject>>;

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

async function createRequirement(amount = "100.00", currency = "USD"): Promise<Requirement> {
  const response = await app.inject({
    method: "POST",
    url: "/requirements",
    payload: { customer_reference: "cust-42", currency, amount },
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

function getRequirement(id: string) {
  return app.inject({ method: "GET", url: `/requirements/${id}` });
}

function postPayment(requirementId: string, body: unknown, idempotencyKey?: string) {
  return app.inject({
    method: "POST",
    url: `/requirements/${requirementId}/payments`,
    headers: idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey },
    payload: body as object,
  });
}

async function createPayment(requirementId: string, amount: string): Promise<Payment> {
  const response = await postPayment(requirementId, { amount, currency: "USD" });
  expect(response.statusCode).toBe(201);
  return response.json();
}

function transition(paymentId: string, to: string) {
  return app.inject({ method: "POST", url: `/payments/${paymentId}/transitions`, payload: { to } });
}

async function moveTo(paymentId: string, ...statuses: string[]): Promise<Payment> {
  let response: Response | undefined;
  for (const to of statuses) {
    response = await transition(paymentId, to);
    expect(response.statusCode).toBe(200);
  }
  return response!.json();
}

async function pay(requirementId: string, amount: string): Promise<Payment> {
  const payment = await createPayment(requirementId, amount);
  return moveTo(payment.id, "processing", "succeeded");
}

function listPayments(query: Record<string, string>) {
  return app.inject({ method: "GET", url: `/payments?${new URLSearchParams(query)}` });
}

async function paymentCount(): Promise<bigint> {
  const { rows } = await pool.query<{ count: bigint }>("SELECT count(*) AS count FROM payments");
  return rows[0].count;
}

function expectError(response: Response, statusCode: number, code: string) {
  expect(response.statusCode).toBe(statusCode);
  const body = response.json();
  expect(Object.keys(body)).toEqual(["error"]);
  expect(Object.keys(body.error).sort()).toEqual(["code", "details", "message"]);
  expect(body.error.code).toBe(code);
}

test("the transitions table allows created -> processing -> succeeded | failed and nothing else", () => {
  const statuses = ["created", "processing", "succeeded", "failed"] as const;

  const allowed = statuses.flatMap((from) =>
    statuses.filter((to) => canTransition(from, to)).map((to) => `${from} -> ${to}`),
  );

  expect(allowed).toEqual(["created -> processing", "processing -> succeeded", "processing -> failed"]);
});

describe("POST /requirements/:id/payments", () => {
  test("an overpayment closes the requirement and leaves the excess refundable; pending payments are not paid", async () => {
    const requirement = await createRequirement("100.00");
    const pending = await createPayment(requirement.id, "25.00");
    await moveTo(pending.id, "processing");
    await pay(requirement.id, "60.00");
    await pay(requirement.id, "70.00");

    const body = (await getRequirement(requirement.id)).json<Requirement>();

    expect(body.status).toBe("closed");
    expect(body.balances).toEqual({
      paid: "130.00",
      pending_in: "25.00",
      refunded: "0.00",
      net: "130.00",
      outstanding: "0.00",
      refundable: "30.00",
    });
  });

  test("409 requirement_closed: a new payment on a closed requirement, nothing written", async () => {
    const requirement = await createRequirement("100.00");
    await pay(requirement.id, "100.00");

    expectError(await postPayment(requirement.id, { amount: "10.00", currency: "USD" }), 409, "requirement_closed");
    expect(await paymentCount()).toBe(1n);
  });

  test("a payment created while the requirement was open can still succeed after it closes", async () => {
    const requirement = await createRequirement("100.00");
    const early = await createPayment(requirement.id, "20.00");
    await pay(requirement.id, "100.00");

    const succeeded = await moveTo(early.id, "processing", "succeeded");

    expect(succeeded.status).toBe("succeeded");
    expect((await getRequirement(requirement.id)).json<Requirement>().balances.refundable).toBe("20.00");
  });

  test("422 currency_mismatch: a payment in another currency than the requirement's, nothing written", async () => {
    const requirement = await createRequirement("100.00", "USD");

    expectError(await postPayment(requirement.id, { amount: "10.00", currency: "EUR" }), 422, "currency_mismatch");
    expect(await paymentCount()).toBe(0n);
  });
});

describe("POST /payments/:id/transitions", () => {
  test("409 invalid_transition: created cannot jump to succeeded, and the payment does not change", async () => {
    const requirement = await createRequirement();
    const payment = await createPayment(requirement.id, "10.00");

    expectError(await transition(payment.id, "succeeded"), 409, "invalid_transition");
    expect((await app.inject({ method: "GET", url: `/payments/${payment.id}` })).json()).toEqual(payment);
  });
});

describe("Idempotency-Key on payments", () => {
  const body = { amount: "10.00", currency: "USD" };

  test("a retry with the same key creates one payment and returns the original", async () => {
    const requirement = await createRequirement();

    const first = await postPayment(requirement.id, body, "key-1");
    const retry = await postPayment(requirement.id, body, "key-1");

    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(201);
    expect(retry.json()).toEqual(first.json());
    expect(await paymentCount()).toBe(1n);
  });

  test("a retry of the payment that closed the requirement returns that payment, not 409", async () => {
    const requirement = await createRequirement("100.00");
    const first = (await postPayment(requirement.id, { amount: "100.00", currency: "USD" }, "key-1")).json<Payment>();
    await moveTo(first.id, "processing", "succeeded");

    const retry = await postPayment(requirement.id, { amount: "100.00", currency: "USD" }, "key-1");

    expect(retry.statusCode).toBe(201);
    expect(retry.json<Payment>().id).toBe(first.id);
    expect(await paymentCount()).toBe(1n);
  });

  test("422 idempotency_key_reused: the same key and body on another requirement", async () => {
    const first = await createRequirement();
    const second = await createRequirement();
    await postPayment(first.id, body, "key-1");

    expectError(await postPayment(second.id, body, "key-1"), 422, "idempotency_key_reused");
    expect(await paymentCount()).toBe(1n);
  });

  test("10 parallel requests with the same key create one payment", async () => {
    const requirement = await createRequirement();
    const opened = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
    opened.forEach((client) => client.release());

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => postPayment(requirement.id, body, "key-1")),
    );

    expect(responses.map((response) => response.statusCode)).toEqual(Array(10).fill(201));
    expect(new Set(responses.map((response) => response.json<Payment>().id)).size).toBe(1);
    expect(await paymentCount()).toBe(1n);
  });
});

describe("GET /payments", () => {
  test("filters by status, by requirement_id, or both, newest first", async () => {
    const a = await createRequirement();
    const b = await createRequirement();
    const aSucceeded = await pay(a.id, "10.00");
    const aCreated = await createPayment(a.id, "10.00");
    const bCreated = await createPayment(b.id, "10.00");

    const ids = async (query: Record<string, string>) => {
      const response = await listPayments(query);
      expect(response.statusCode).toBe(200);
      return response.json<{ data: Payment[] }>().data.map((payment) => payment.id);
    };

    expect(await ids({ requirement_id: a.id })).toEqual([aCreated.id, aSucceeded.id]);
    expect(await ids({ status: "created" })).toEqual([bCreated.id, aCreated.id]);
    expect(await ids({ status: "created", requirement_id: a.id })).toEqual([aCreated.id]);
  });
});
