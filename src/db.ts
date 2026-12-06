import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

pg.types.setTypeParser(pg.types.builtins.INT8, (value) => BigInt(value));

const migrationsDir = new URL("../migrations/", import.meta.url);
const migrationLock = "hashtext('minipay_migrations')";

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString });
}

export async function migrate(pool: pg.Pool): Promise<void> {
  const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
  const client = await pool.connect();
  try {
    await client.query(`SELECT pg_advisory_lock(${migrationLock})`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const { rows } = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const applied = new Set(rows.map((row) => row.name));
    for (const name of files) {
      if (applied.has(name)) continue;
      const sql = await readFile(new URL(name, migrationsDir), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${name} failed`, { cause: error });
      }
    }
  } finally {
    await client.query(`SELECT pg_advisory_unlock(${migrationLock})`);
    client.release();
  }
}
