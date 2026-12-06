import { randomUUID } from "node:crypto";
import { databaseUrl, port } from "../src/config.ts";
import { createPool } from "../src/db.ts";
import { formatAmount } from "../src/money.ts";

const baseUrl = `http://127.0.0.1:${port()}`;
const currency = "USD";
const plainRefunds = 50;
const keyedRetries = 20;

const requirementId = await createRequirementWith50Refundable();
const key = randomUUID();
const responses = await fireRefundsInParallel(requirementId, key);
const facts = await readFactsFromDatabase(requirementId, key);
const held = printReport(requirementId, responses, facts);
process.exitCode = held ? 0 : 1;

async function createRequirementWith50Refundable(): Promise<string> {
  const requirementId = await setup("/requirements", {
    customer_reference: `concurrent-refunds-${Date.now()}`,
    currency,
    amount: "100.00",
  });
  const paymentId = await setup(`/requirements/${requirementId}/payments`, { amount: "150.00", currency });
  await setup(`/payments/${paymentId}/transitions`, { to: "processing" });
  await setup(`/payments/${paymentId}/transitions`, { to: "succeeded" });
  return requirementId;
}

type Response = { keyed: boolean; status: number };

async function fireRefundsInParallel(requirementId: string, key: string): Promise<Response[]> {
  const url = `/requirements/${requirementId}/refunds`;
  const refund = { amount: "10.00", currency };
  const order = shuffled([...Array<boolean>(plainRefunds).fill(false), ...Array<boolean>(keyedRetries).fill(true)]);
  return Promise.all(
    order.map(async (keyed) => {
      const { status } = await post(url, refund, keyed ? { "idempotency-key": key } : {});
      return { keyed, status };
    }),
  );
}

type Facts = { due: bigint; paid: bigint; refunds: bigint; refunded: bigint; keyed_rows: bigint };

async function readFactsFromDatabase(requirementId: string, key: string): Promise<Facts> {
  const pool = createPool(databaseUrl());
  try {
    const { rows } = await pool.query<Facts>(
      `SELECT r.amount_minor AS due,
         (SELECT COALESCE(SUM(amount_minor), 0)::bigint FROM payments WHERE requirement_id = r.id AND status = 'succeeded') AS paid,
         (SELECT COUNT(*) FROM refunds WHERE requirement_id = r.id) AS refunds,
         (SELECT COALESCE(SUM(amount_minor), 0)::bigint FROM refunds WHERE requirement_id = r.id) AS refunded,
         (SELECT COUNT(*) FROM refunds WHERE idempotency_key = $2) AS keyed_rows
       FROM requirements r WHERE r.id = $1`,
      [requirementId, key],
    );
    return rows[0];
  } finally {
    await pool.end();
  }
}

function printReport(requirementId: string, responses: Response[], facts: Facts): boolean {
  const refundable = facts.paid - facts.due;
  const held = facts.refunded <= refundable && facts.keyed_rows <= 1n;
  const count = (status: number) => responses.filter((r) => r.status === status).length;
  const money = (minor: bigint) => `${formatAmount(minor, currency)} ${currency}`;

  console.log(`requirement ${requirementId}`);
  console.log(`201s: ${count(201)}   409s: ${count(409)}`);
  console.log(`  ${plainRefunds} without key:      ${tally(responses.filter((r) => !r.keyed))}`);
  console.log(`  ${keyedRetries} with one key:     ${tally(responses.filter((r) => r.keyed))}`);
  console.log(`refunds in db: ${facts.refunds}   rows with the key: ${facts.keyed_rows}`);
  console.log(`refunded ${money(facts.refunded)} of ${money(refundable)} refundable`);
  console.log(`invariant: ${held ? "HELD" : "BROKEN"}`);
  return held;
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

function tally(responses: Response[]): string {
  const counts = new Map<number, number>();
  for (const { status } of responses) counts.set(status, (counts.get(status) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a - b).map(([status, n]) => `${status}×${n}`).join("  ");
}
