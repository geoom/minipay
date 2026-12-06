import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { balances, type PaymentStatus, type RefundStatus } from "./balance.ts";
import { AppError } from "./errors.ts";
import { formatAmount, parseAmount } from "./money.ts";
import { createHeaders, validate } from "./requirements.ts";

const createBody = z.strictObject({
  amount: z.string(),
  currency: z.string(),
});

const uuid = z.uuid();

const columns = "f.id, f.requirement_id, f.amount_minor, f.status, f.created_at, f.completed_at, r.currency";

type Row = {
  id: string;
  requirement_id: string;
  amount_minor: bigint;
  status: RefundStatus;
  created_at: Date;
  completed_at: Date | null;
  currency: string;
};

function toJson(row: Row) {
  return {
    id: row.id,
    requirement_id: row.requirement_id,
    amount: formatAmount(row.amount_minor, row.currency),
    currency: row.currency,
    status: row.status,
    created_at: row.created_at.toISOString(),
    completed_at: row.completed_at?.toISOString() ?? null,
  };
}

async function findByKey(client: PoolClient, idempotencyKey: string): Promise<(Row & { request_hash: string }) | undefined> {
  const { rows } = await client.query<Row & { request_hash: string }>(
    `SELECT ${columns}, f.request_hash FROM refunds f JOIN requirements r ON r.id = f.requirement_id
     WHERE f.idempotency_key = $1`,
    [idempotencyKey],
  );
  return rows[0];
}

function replay(existing: Row & { request_hash: string }, requestHash: string | null): Row {
  const { request_hash, ...row } = existing;
  if (request_hash !== requestHash) {
    throw new AppError(422, "idempotency_key_reused", "Idempotency-Key was already used with a different request");
  }
  return row;
}

async function createRefund(
  pool: Pool,
  requirementId: string,
  input: { amount_minor: bigint; currency: string },
  idempotencyKey: string | undefined,
  requestHash: string | null,
): Promise<Row> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const requirement = await client.query<{ amount_minor: bigint; currency: string }>(
      "SELECT amount_minor, currency FROM requirements WHERE id = $1 FOR UPDATE",
      [requirementId],
    );
    if (!requirement.rows[0]) throw new AppError(404, "not_found", "Requirement not found");
    const { currency } = requirement.rows[0];

    if (idempotencyKey !== undefined) {
      const existing = await findByKey(client, idempotencyKey);
      if (existing) {
        const row = replay(existing, requestHash);
        await client.query("COMMIT");
        return row;
      }
    }

    if (input.currency !== currency) {
      throw new AppError(
        422,
        "currency_mismatch",
        `Refund currency ${input.currency} does not match the requirement's ${currency}`,
      );
    }

    const payments = await client.query<{ amount_minor: bigint; status: PaymentStatus }>(
      "SELECT amount_minor, status FROM payments WHERE requirement_id = $1",
      [requirementId],
    );
    const refunds = await client.query<{ amount_minor: bigint; status: RefundStatus }>(
      "SELECT amount_minor, status FROM refunds WHERE requirement_id = $1",
      [requirementId],
    );
    const { refundable } = balances(requirement.rows[0], payments.rows, refunds.rows);
    if (input.amount_minor > refundable) {
      throw new AppError(
        409,
        "exceeds_refundable",
        `Refund of ${formatAmount(input.amount_minor, currency)} exceeds the refundable balance of ${formatAmount(refundable, currency)}`,
      );
    }

    const inserted = await client.query<Row>(
      `WITH f AS (
         INSERT INTO refunds (requirement_id, amount_minor, idempotency_key, request_hash)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING *
       )
       SELECT ${columns} FROM f JOIN requirements r ON r.id = f.requirement_id`,
      [requirementId, input.amount_minor, idempotencyKey ?? null, requestHash],
    );
    const row = inserted.rows[0] ?? replay((await findByKey(client, idempotencyKey!))!, requestHash);

    await client.query("COMMIT");
    return row;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function refundRoutes(app: FastifyInstance, pool: Pool) {
  app.post("/requirements/:id/refunds", async (request, reply) => {
    const { id } = request.params as { id: string };
    const headers = validate(createHeaders, request.headers);
    const body = validate(createBody, request.body);
    const amount_minor = parseAmount(body.amount, body.currency);
    if (!uuid.safeParse(id).success) throw new AppError(404, "not_found", "Requirement not found");
    const idempotencyKey = headers["idempotency-key"];
    const requestHash =
      idempotencyKey === undefined
        ? null
        : createHash("sha256").update(JSON.stringify([id, body.amount, body.currency])).digest("hex");
    const row = await createRefund(pool, id, { amount_minor, currency: body.currency }, idempotencyKey, requestHash);
    return reply.code(201).send(toJson(row));
  });
}
