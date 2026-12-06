import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { z } from "zod";
import { AppError } from "./errors.ts";
import { formatAmount, parseAmount } from "./money.ts";

const createBody = z.strictObject({
  customer_reference: z.string().min(1).max(255),
  currency: z.string(),
  amount: z.string(),
});

const createHeaders = z.object({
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

const cursor = z.string().transform((text, ctx) => {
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
});

const uuid = z.uuid();

const columns = `id, customer_reference, currency, amount_minor, created_at,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at`;

type Row = {
  id: string;
  customer_reference: string;
  currency: string;
  amount_minor: bigint;
  created_at: Date;
  cursor_at: string;
};

function validate<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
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

function toJson(row: Row) {
  return {
    id: row.id,
    customer_reference: row.customer_reference,
    currency: row.currency,
    amount: formatAmount(row.amount_minor, row.currency),
    created_at: row.created_at.toISOString(),
  };
}

function encodeCursor(row: Row): string {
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
    return reply.code(201).send(toJson(row));
  });

  app.get("/requirements/:id", async (request) => {
    const { id } = request.params as { id: string };
    if (!uuid.safeParse(id).success) throw notFound();
    const { rows } = await pool.query<Row>(`SELECT ${columns} FROM requirements WHERE id = $1`, [id]);
    if (!rows[0]) throw notFound();
    return toJson(rows[0]);
  });

  app.get("/requirements", async (request) => {
    const query = validate(listQuery, request.query);
    const { rows } = query.cursor
      ? await pool.query<Row>(
          `SELECT ${columns} FROM requirements
           WHERE (created_at, id) < ($1::timestamptz, $2::uuid)
           ORDER BY created_at DESC, id DESC
           LIMIT $3`,
          [query.cursor[0], query.cursor[1], query.limit + 1],
        )
      : await pool.query<Row>(
          `SELECT ${columns} FROM requirements
           ORDER BY created_at DESC, id DESC
           LIMIT $1`,
          [query.limit + 1],
        );
    const page = rows.slice(0, query.limit);
    return {
      data: page.map(toJson),
      next_cursor: rows.length > query.limit ? encodeCursor(page[page.length - 1]) : null,
    };
  });
}
