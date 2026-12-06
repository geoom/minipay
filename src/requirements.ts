import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { balances, type PaymentStatus, type RefundStatus } from "./balance.ts";
import { AppError } from "./errors.ts";
import { formatAmount, parseAmount } from "./money.ts";

const createBody = z.strictObject({
  customer_reference: z.string().min(1).max(255),
  currency: z.string(),
  amount: z.string(),
});

export const createHeaders = z.object({
  "idempotency-key": z.string().min(1).max(255).optional(),
});

const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const cursorContent = z.tuple([
  z.string().regex(timestampPattern).refine((at) => {
    const ms = Date.parse(at);
    return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 19) === at.slice(0, 19);
  }),
  z.uuid(),
]);

export const cursor = z.string().transform((text, ctx) => {
  try {
    return cursorContent.parse(JSON.parse(Buffer.from(text, "base64url").toString("utf8")));
  } catch {
    ctx.addIssue({ code: "custom", message: "Invalid cursor" });
    return z.NEVER;
  }
});

const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: cursor.optional(),
  status: z.enum(["open", "closed"]).optional(),
});

const uuid = z.uuid();

export function cursorAt(column: string): string {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at`;
}

const columns = `id, customer_reference, currency, amount_minor, created_at, ${cursorAt("created_at")}`;

type Row = {
  id: string;
  customer_reference: string;
  currency: string;
  amount_minor: bigint;
  created_at: Date;
  cursor_at: string;
};

type Fact<S> = { amount_minor: bigint; status: S };

export function validate<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AppError(
      422,
      "validation_error",
      "Request is invalid",
      result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    );
  }
  return result.data;
}

async function loadFacts<S>(pool: Pool, table: "payments" | "refunds", requirementIds: string[]) {
  const { rows } = await pool.query<Fact<S> & { requirement_id: string }>(
    `SELECT requirement_id, amount_minor, status FROM ${table} WHERE requirement_id = ANY($1::uuid[])`,
    [requirementIds],
  );
  const byRequirement = new Map<string, Fact<S>[]>();
  for (const { requirement_id, ...fact } of rows) {
    byRequirement.set(requirement_id, [...(byRequirement.get(requirement_id) ?? []), fact]);
  }
  return byRequirement;
}

function toJson(row: Row, payments: Fact<PaymentStatus>[], refunds: Fact<RefundStatus>[]) {
  const balance = balances(row, payments, refunds);
  const format = (amount: bigint) => formatAmount(amount, row.currency);
  return {
    id: row.id,
    customer_reference: row.customer_reference,
    currency: row.currency,
    amount: format(row.amount_minor),
    status: balance.status,
    balances: {
      paid: format(balance.paid),
      pending_in: format(balance.pending_in),
      refunded: format(balance.refunded),
      net: format(balance.net),
      outstanding: format(balance.outstanding),
      refundable: format(balance.refundable),
    },
    created_at: row.created_at.toISOString(),
  };
}

async function withBalances(pool: Pool, rows: Row[]) {
  const ids = rows.map((row) => row.id);
  const payments = await loadFacts<PaymentStatus>(pool, "payments", ids);
  const refunds = await loadFacts<RefundStatus>(pool, "refunds", ids);
  return rows.map((row) => toJson(row, payments.get(row.id) ?? [], refunds.get(row.id) ?? []));
}

type MovementRow =
  | { type: "payment"; id: string; amount_minor: bigint; status: PaymentStatus; at: Date | null }
  | { type: "refund"; id: string; amount_minor: bigint; status: RefundStatus; at: Date };

async function readMovements(pool: Pool, id: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const requirement = await client.query<Row>(`SELECT ${columns} FROM requirements WHERE id = $1`, [id]);
    if (!requirement.rows[0]) throw notFound();
    const facts = await client.query<MovementRow>(
      `SELECT 'payment' AS type, id, amount_minor, status, succeeded_at AS at FROM payments WHERE requirement_id = $1
       UNION ALL
       SELECT 'refund', id, amount_minor, status, created_at FROM refunds WHERE requirement_id = $1
       ORDER BY at NULLS LAST, type, id`,
      [id],
    );
    await client.query("COMMIT");
    return { requirement: requirement.rows[0], facts: facts.rows };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function encodeCursor(row: { cursor_at: string; id: string }): string {
  return Buffer.from(JSON.stringify([row.cursor_at, row.id])).toString("base64url");
}

function notFound(): AppError {
  return new AppError(404, "not_found", "Requirement not found");
}

async function createRequirement(
  pool: Pool,
  input: { customer_reference: string; currency: string; amount_minor: bigint },
  idempotencyKey: string | undefined,
  requestHash: string | null,
): Promise<Row> {
  const inserted = await pool.query<Row>(
    `INSERT INTO requirements (customer_reference, currency, amount_minor, idempotency_key, request_hash)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING ${columns}`,
    [input.customer_reference, input.currency, input.amount_minor, idempotencyKey ?? null, requestHash],
  );
  if (inserted.rows[0]) return inserted.rows[0];

  const existing = await pool.query<Row & { request_hash: string }>(
    `SELECT ${columns}, request_hash FROM requirements WHERE idempotency_key = $1`,
    [idempotencyKey],
  );
  const { request_hash, ...row } = existing.rows[0];
  if (request_hash !== requestHash) {
    throw new AppError(422, "idempotency_key_reused", "Idempotency-Key was already used with a different request");
  }
  return row;
}

export function requirementRoutes(app: FastifyInstance, pool: Pool) {
  app.post("/requirements", async (request, reply) => {
    const headers = validate(createHeaders, request.headers);
    const body = validate(createBody, request.body);
    const amount_minor = parseAmount(body.amount, body.currency);
    const idempotencyKey = headers["idempotency-key"];
    const requestHash =
      idempotencyKey === undefined
        ? null
        : createHash("sha256")
            .update(JSON.stringify([body.customer_reference, body.currency, body.amount]))
            .digest("hex");
    const row = await createRequirement(
      pool,
      { customer_reference: body.customer_reference, currency: body.currency, amount_minor },
      idempotencyKey,
      requestHash,
    );
    const [json] = await withBalances(pool, [row]);
    return reply.code(201).send(json);
  });

  app.get("/requirements/:id", async (request) => {
    const { id } = request.params as { id: string };
    if (!uuid.safeParse(id).success) throw notFound();
    const { rows } = await pool.query<Row>(`SELECT ${columns} FROM requirements WHERE id = $1`, [id]);
    if (!rows[0]) throw notFound();
    const [json] = await withBalances(pool, rows);
    return json;
  });

  app.get("/requirements/:id/movements", async (request) => {
    const { id } = request.params as { id: string };
    if (!uuid.safeParse(id).success) throw notFound();
    const { requirement, facts } = await readMovements(pool, id);
    const payments = facts.filter((fact) => fact.type === "payment");
    const refunds = facts.filter((fact) => fact.type === "refund");
    const format = (amount: bigint) => formatAmount(amount, requirement.currency);
    let net = 0n;
    const movements = facts.flatMap((fact) => {
      if (fact.at === null) return [];
      net += fact.type === "payment" ? fact.amount_minor : -fact.amount_minor;
      return [
        {
          type: fact.type,
          id: fact.id,
          amount: format(fact.amount_minor),
          currency: requirement.currency,
          status: fact.status,
          at: fact.at.toISOString(),
          net: format(net),
        },
      ];
    });
    return { ...toJson(requirement, payments, refunds), movements };
  });

  app.get("/requirements", async (request) => {
    const query = validate(listQuery, request.query);
    const { rows } = await pool.query<Row>(
      `SELECT ${columns} FROM requirements
       WHERE ($1::timestamptz IS NULL OR (created_at, id) < ($1::timestamptz, $2::uuid))
         AND ($3::text IS NULL OR ($3::text = 'open') = (amount_minor > (
           SELECT COALESCE(sum(p.amount_minor), 0) FROM payments p
           WHERE p.requirement_id = requirements.id AND p.status = 'succeeded'
         )))
       ORDER BY created_at DESC, id DESC
       LIMIT $4`,
      [query.cursor?.[0] ?? null, query.cursor?.[1] ?? null, query.status ?? null, query.limit + 1],
    );
    const page = rows.slice(0, query.limit);
    return {
      data: await withBalances(pool, page),
      next_cursor: rows.length > query.limit ? encodeCursor(page[page.length - 1]) : null,
    };
  });
}
