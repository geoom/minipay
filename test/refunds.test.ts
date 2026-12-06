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

describe("POST /requirements/:id/refunds", () => {
  test("a refund lowers the requirement's refundable balance and leaves it closed", async () => {
    const requirementId = await overpaidRequirement("100.00", "150.00");
    await inject("POST", `/requirements/${requirementId}/refunds`, { amount: "20.00", currency: "USD" });

    const requirement = (await app.inject({ method: "GET", url: `/requirements/${requirementId}` })).json();

    expect(requirement.status).toBe("closed");
    expect(requirement.balances).toMatchObject({ refunded: "20.00", net: "130.00", refundable: "30.00" });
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
