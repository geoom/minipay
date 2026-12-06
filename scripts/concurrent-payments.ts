import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { databaseUrl, port } from "../src/config.ts";
import { createPool } from "../src/db.ts";

const baseUrl = `http://127.0.0.1:${port()}`;
const currency = "USD";
const sameKeyRequests = 20;
const transitionsPerTarget = 10;

const pool = createPool(databaseUrl());
try {
  const sameKeyHeld = await sameKeyPayments(pool);
  console.log();
  const transitionsHeld = await competingTransitions(pool);
  process.exitCode = sameKeyHeld && transitionsHeld ? 0 : 1;
} finally {
  await pool.end();
}

async function sameKeyPayments(pool: Pool): Promise<boolean> {
  const requirementId = await createRequirement();
  const key = randomUUID();

  const responses = await Promise.all(
    Array.from({ length: sameKeyRequests }, () =>
      post(`/requirements/${requirementId}/payments`, { amount: "30.00", currency }, { "idempotency-key": key }),
    ),
  );

  const { rows } = await pool.query<{ payments: bigint; keyed_rows: bigint }>(
    `SELECT (SELECT COUNT(*) FROM payments WHERE requirement_id = $1) AS payments,
            (SELECT COUNT(*) FROM payments WHERE idempotency_key = $2) AS keyed_rows`,
    [requirementId, key],
  );
  const { payments, keyed_rows } = rows[0];
  const ids = new Set(responses.map((r) => r.json.id));
  const held = payments === 1n && keyed_rows === 1n && responses.every((r) => r.status === 201) && ids.size === 1;

  console.log("Same idempotency key, payments in parallel");
  console.log(`requirement ${requirementId}`);
  console.log(`  ${sameKeyRequests} requests:          ${tally(responses.map((r) => r.status))}`);
  console.log(`  payment ids returned: ${ids.size}`);
  console.log(`  payments in db: ${payments}   rows with the key: ${keyed_rows}`);
  console.log(`  invariant: ${held ? "HELD" : "BROKEN"}`);
  return held;
}

async function competingTransitions(pool: Pool): Promise<boolean> {
  const requirementId = await createRequirement();
  const paymentId = await setup(`/requirements/${requirementId}/payments`, { amount: "100.00", currency });
  await setup(`/payments/${paymentId}/transitions`, { to: "processing" });

  const targets = shuffled([
    ...Array<string>(transitionsPerTarget).fill("succeeded"),
    ...Array<string>(transitionsPerTarget).fill("failed"),
  ]);
  const responses = await Promise.all(
    targets.map(async (to) => ({ to, ...(await post(`/payments/${paymentId}/transitions`, { to })) })),
  );

  const { rows } = await pool.query<{ status: string }>("SELECT status FROM payments WHERE id = $1", [paymentId]);
  const finalStatus = rows[0].status;
  const winners = responses.filter((r) => r.status === 200);
  const held = winners.length === 1 && winners[0].to === finalStatus;
  const statusesFor = (to: string) => tally(responses.filter((r) => r.to === to).map((r) => r.status));

  console.log("processing → succeeded and processing → failed in parallel, same payment");
  console.log(`payment ${paymentId}`);
  console.log(`  ${transitionsPerTarget} to succeeded:    ${statusesFor("succeeded")}`);
  console.log(`  ${transitionsPerTarget} to failed:       ${statusesFor("failed")}`);
  console.log(`  winning transition: ${winners.map((w) => `processing → ${w.to}`).join(", ") || "none"}`);
  console.log(`  payment status in db: ${finalStatus}`);
  console.log(`  invariant: ${held ? "HELD" : "BROKEN"}`);
  return held;
}

function createRequirement(): Promise<string> {
  return setup("/requirements", {
    customer_reference: `concurrent-payments-${Date.now()}`,
    currency,
    amount: "100.00",
  });
}

async function setup(path: string, body: unknown): Promise<string> {
  const { status, json } = await post(path, body);
  if (status !== 200 && status !== 201) {
    throw new Error(`POST ${path} returned ${status}: ${JSON.stringify(json)}`);
  }
  return json.id;
}

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as { id: string } };
}

function shuffled<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function tally(statuses: number[]): string {
  const counts = new Map<number, number>();
  for (const status of statuses) counts.set(status, (counts.get(status) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a - b).map(([status, n]) => `${status}×${n}`).join("  ");
}
