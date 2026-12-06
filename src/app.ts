import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import type { Pool } from "pg";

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

export function buildApp(pool: Pool, options: { logger?: boolean } = {}) {
  const app = Fastify({ logger: options.logger ?? false });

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
