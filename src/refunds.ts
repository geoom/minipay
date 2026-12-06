import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { balances, refundStatuses, type PaymentStatus, type RefundStatus } from "./balance.ts";
import { AppError } from "./errors.ts";
import { formatAmount, parseAmount } from "./money.ts";
import { createHeaders, cursor, cursorAt, encodeCursor, validate } from "./requirements.ts";

const transitions: Record<RefundStatus, readonly RefundStatus[]> = {
  pending: ["completed"],
  completed: [],
};

const createBody = z.strictObject({
  amount: z.string(),
  currency: z.string(),
});

const transitionBody = z.strictObject({
  to: z.enum(refundStatuses),
});

const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: cursor.optional(),
  requirement_id: z.uuid().optional(),
});

const uuid = z.uuid();

const columns = `f.id, f.requirement_id, f.amount_minor, f.status, f.created_at, f.completed_at, r.currency,
  ${cursorAt("f.created_at")}`;

type Row = {
  id: string;
  requirement_id: string;
  amount_minor: bigint;
  status: RefundStatus;
  created_at: Date;
  completed_at: Date | null;
  currency: string;
  cursor_at: string;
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
    if (!requirement.rows[0]) throw notFound("Requirement");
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
         INSERT INTO refunds (requirement_id, amount_minor, idempotency_key, request_hash, created_at)
         VALUES ($1, $2, $3, $4, clock_timestamp())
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

function notFound(resource: "Refund" | "Requirement"): AppError {
  return new AppError(404, "not_found", `${resource} not found`);
}

async function transitionRefund(pool: Pool, id: string, to: RefundStatus): Promise<Row> {
  const from = refundStatuses.filter((status) => transitions[status].includes(to));
  const updated = await pool.query<Row>(
    `UPDATE refunds f
     SET status = $2::text,
         completed_at = CASE WHEN $2::text = 'completed' THEN now() END
     FROM requirements r
     WHERE f.id = $1 AND r.id = f.requirement_id AND f.status = ANY($3::text[])
     RETURNING ${columns}`,
    [id, to, from],
  );
  if (updated.rows[0]) return updated.rows[0];

  const current = await pool.query<{ status: RefundStatus }>("SELECT status FROM refunds WHERE id = $1", [id]);
  if (!current.rows[0]) throw notFound("Refund");
  throw new AppError(409, "invalid_transition", `A refund cannot move from ${current.rows[0].status} to ${to}`);
}

export function refundRoutes(app: FastifyInstance, pool: Pool) {
  app.post("/requirements/:id/refunds", async (request, reply) => {
    const { id } = request.params as { id: string };
    const headers = validate(createHeaders, request.headers);
    const body = validate(createBody, request.body);
    const amount_minor = parseAmount(body.amount, body.currency);
    if (!uuid.safeParse(id).success) throw notFound("Requirement");
    const idempotencyKey = headers["idempotency-key"];
    const requestHash =
      idempotencyKey === undefined
        ? null
        : createHash("sha256").update(JSON.stringify([id, body.amount, body.currency])).digest("hex");
    const row = await createRefund(pool, id, { amount_minor, currency: body.currency }, idempotencyKey, requestHash);
    return reply.code(201).send(toJson(row));
  });
  app.post("/refunds/:id/transitions", async (request) => {
    const { id } = request.params as { id: string };
    const body = validate(transitionBody, request.body);
    if (!uuid.safeParse(id).success) throw notFound("Refund");
    return toJson(await transitionRefund(pool, id, body.to));
  });

  app.get("/refunds", async (request) => {
    const query = validate(listQuery, request.query);
    const { rows } = await pool.query<Row>(
      `SELECT ${columns} FROM refunds f JOIN requirements r ON r.id = f.requirement_id
       WHERE ($1::timestamptz IS NULL OR (f.created_at, f.id) < ($1::timestamptz, $2::uuid))
         AND ($3::uuid IS NULL OR f.requirement_id = $3::uuid)
       ORDER BY f.created_at DESC, f.id DESC
       LIMIT $4`,
      [query.cursor?.[0] ?? null, query.cursor?.[1] ?? null, query.requirement_id ?? null, query.limit + 1],
    );
    const page = rows.slice(0, query.limit);
    return {
      data: page.map(toJson),
      next_cursor: rows.length > query.limit ? encodeCursor(page[page.length - 1]) : null,
    };
  });
}
