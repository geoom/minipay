import { afterAll, beforeAll, expect, test } from "vitest";
import { buildApp } from "../src/app.ts";
import { testDatabaseUrl } from "../src/config.ts";
import { createPool, migrate } from "../src/db.ts";

const pool = createPool(testDatabaseUrl());
const app = buildApp(pool);

beforeAll(async () => {
  await migrate(pool);
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

test("GET /health reports ok when the database answers", async () => {
  const response = await app.inject({ method: "GET", url: "/health" });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: "ok" });
});
