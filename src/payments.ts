import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { balances, paymentStatuses, type PaymentStatus } from "./balance.ts";
import { AppError } from "./errors.ts";
import { formatAmount, parseAmount } from "./money.ts";
import { createHeaders, cursor, cursorAt, encodeCursor, validate } from "./requirements.ts";

const transitions: Record<PaymentStatus, readonly PaymentStatus[]> = {
  created: ["processing"],
  processing: ["succeeded", "failed"],
  succeeded: [],
  failed: [],
};

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return transitions[from].includes(to);
}

const createBody = z.strictObject({
  amount: z.string(),
  currency: z.string(),
});

const transitionBody = z.strictObject({
  to: z.enum(paymentStatuses),
});

const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: cursor.optional(),
  status: z.enum(paymentStatuses).optional(),
  requirement_id: z.uuid().optional(),
});

const uuid = z.uuid();

const columns = `p.id, p.requirement_id, p.amount_minor, p.status, p.created_at, p.updated_at,
  p.succeeded_at, p.failed_at, r.currency, ${cursorAt("p.created_at")}`;

type Row = {
  id: string;
  requirement_id: string;
  amount_minor: bigint;
  status: PaymentStatus;
  created_at: Date;
  updated_at: Date;
  succeeded_at: Date | null;
  failed_at: Date | null;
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
    updated_at: row.updated_at.toISOString(),
    succeeded_at: row.succeeded_at?.toISOString() ?? null,
    failed_at: row.failed_at?.toISOString() ?? null,
  };
}

function notFound(resource: "Payment" | "Requirement"): AppError {
  return new AppError(404, "not_found", `${resource} not found`);
}

function keyReused(): AppError {
  return new AppError(422, "idempotency_key_reused", "Idempotency-Key was already used with a different request");
}

async function findByKey(client: PoolClient, idempotencyKey: string): Promise<(Row & { request_hash: string }) | undefined> {
  const { rows } = await client.query<Row & { request_hash: string }>(
    `SELECT ${columns}, p.request_hash FROM payments p JOIN requirements r ON r.id = p.requirement_id
     WHERE p.idempotency_key = $1`,
    [idempotencyKey],
  );
  return rows[0];
}

function replay(existing: Row & { request_hash: string }, requestHash: string | null): Row {
  const { request_hash, ...row } = existing;
  if (request_hash !== requestHash) throw keyReused();
  return row;
}

async function createPayment(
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

    if (idempotencyKey !== undefined) {
      const existing = await findByKey(client, idempotencyKey);
      if (existing) {
        const row = replay(existing, requestHash);
        await client.query("COMMIT");
        return row;
      }
    }

    if (input.currency !== requirement.rows[0].currency) {
      throw new AppError(
        422,
        "currency_mismatch",
        `Payment currency ${input.currency} does not match the requirement's ${requirement.rows[0].currency}`,
      );
    }

    const payments = await client.query<{ amount_minor: bigint; status: PaymentStatus }>(
      "SELECT amount_minor, status FROM payments WHERE requirement_id = $1",
      [requirementId],
    );
    if (balances(requirement.rows[0], payments.rows, []).status === "closed") {
      throw new AppError(409, "requirement_closed", "Requirement is closed and accepts no new payments");
    }

    const inserted = await client.query<Row>(
      `WITH p AS (
         INSERT INTO payments (requirement_id, amount_minor, idempotency_key, request_hash)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING *
       )
       SELECT ${columns} FROM p JOIN requirements r ON r.id = p.requirement_id`,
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

async function transitionPayment(pool: Pool, id: string, to: PaymentStatus): Promise<Row> {
  const from = paymentStatuses.filter((status) => canTransition(status, to));
  const updated = await pool.query<Row>(
    `UPDATE payments p
     SET status = $2::text,
         updated_at = now(),
         succeeded_at = CASE WHEN $2::text = 'succeeded' THEN now() END,
         failed_at = CASE WHEN $2::text = 'failed' THEN now() END
     FROM requirements r
     WHERE p.id = $1 AND r.id = p.requirement_id AND p.status = ANY($3::text[])
     RETURNING ${columns}`,
    [id, to, from],
  );
  if (updated.rows[0]) return updated.rows[0];

  const current = await pool.query<{ status: PaymentStatus }>("SELECT status FROM payments WHERE id = $1", [id]);
  if (!current.rows[0]) throw notFound("Payment");
  throw new AppError(409, "invalid_transition", `A payment cannot move from ${current.rows[0].status} to ${to}`);
}

export function paymentRoutes(app: FastifyInstance, pool: Pool) {
  app.post("/requirements/:id/payments", async (request, reply) => {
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
    const row = await createPayment(pool, id, { amount_minor, currency: body.currency }, idempotencyKey, requestHash);
    return reply.code(201).send(toJson(row));
  });

  app.get("/payments/:id", async (request) => {
    const { id } = request.params as { id: string };
    if (!uuid.safeParse(id).success) throw notFound("Payment");
    const { rows } = await pool.query<Row>(
      `SELECT ${columns} FROM payments p JOIN requirements r ON r.id = p.requirement_id WHERE p.id = $1`,
      [id],
    );
    if (!rows[0]) throw notFound("Payment");
    return toJson(rows[0]);
  });

  app.post("/payments/:id/transitions", async (request) => {
    const { id } = request.params as { id: string };
    const body = validate(transitionBody, request.body);
    if (!uuid.safeParse(id).success) throw notFound("Payment");
    return toJson(await transitionPayment(pool, id, body.to));
  });

  app.get("/payments", async (request) => {
    const query = validate(listQuery, request.query);
    const { rows } = await pool.query<Row>(
      `SELECT ${columns} FROM payments p JOIN requirements r ON r.id = p.requirement_id
       WHERE ($1::timestamptz IS NULL OR (p.created_at, p.id) < ($1::timestamptz, $2::uuid))
         AND ($3::text IS NULL OR p.status = $3::text)
         AND ($4::uuid IS NULL OR p.requirement_id = $4::uuid)
       ORDER BY p.created_at DESC, p.id DESC
       LIMIT $5`,
      [query.cursor?.[0] ?? null, query.cursor?.[1] ?? null, query.status ?? null, query.requirement_id ?? null, query.limit + 1],
    );
    const page = rows.slice(0, query.limit);
    return {
      data: page.map(toJson),
      next_cursor: rows.length > query.limit ? encodeCursor(page[page.length - 1]) : null,
    };
  });
}
