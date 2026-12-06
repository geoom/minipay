import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import type { Pool } from "pg";
import { AppError } from "./errors.ts";
import { paymentRoutes } from "./payments.ts";
import { refundRoutes } from "./refunds.ts";
import { requirementRoutes } from "./requirements.ts";

const webDist = fileURLToPath(new URL("../web/dist/", import.meta.url));

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const notFoundCodes = new Set(["ENOENT", "EISDIR", "ENOTDIR"]);
const invalidJsonCodes = new Set(["FST_ERR_CTP_INVALID_JSON_BODY", "FST_ERR_CTP_EMPTY_JSON_BODY"]);

function errorBody(code: string, message: string, details: unknown = null) {
  return { error: { code, message, details } };
}

export function buildApp(pool: Pool, options: { logger?: boolean } = {}) {
  const app = Fastify({ logger: options.logger ?? false });

  app.setErrorHandler<Error & { code?: string; statusCode?: number }>((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send(errorBody(error.code, error.message, error.details));
    }
    if (invalidJsonCodes.has(error.code ?? "")) {
      return reply.code(400).send(errorBody("invalid_json", "Request body is not valid JSON"));
    }
    if (error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send(errorBody("bad_request", error.message));
    }
    request.log.error(error);
    return reply.code(500).send(errorBody("internal_error", "Internal server error"));
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send(errorBody("not_found", "Route not found"));
  });

  requirementRoutes(app, pool);
  paymentRoutes(app, pool);
  refundRoutes(app, pool);

  app.get("/health", async (_request, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ok" };
    } catch {
      return reply.code(503).send({ status: "unavailable" });
    }
  });

  app.get("/*", async (request, reply) => {
    const { "*": requested } = request.params as { "*": string };
    const file = resolve(webDist, requested === "" ? "index.html" : requested);
    if (!file.startsWith(webDist)) {
      return reply.code(404).send();
    }
    try {
      const body = await readFile(file);
      return reply.type(contentTypes[extname(file)] ?? "application/octet-stream").send(body);
    } catch (error) {
      if (notFoundCodes.has((error as NodeJS.ErrnoException).code ?? "")) {
        return reply.code(404).send();
      }
      throw error;
    }
  });

  return app;
}
