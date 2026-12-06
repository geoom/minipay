import { buildApp } from "./app.ts";
import { databaseUrl, host, port } from "./config.ts";
import { createPool, migrate } from "./db.ts";

const pool = createPool(databaseUrl());
await migrate(pool);
const app = buildApp(pool, { logger: true });
await app.listen({ host: host(), port: port() });
