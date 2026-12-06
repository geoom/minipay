import { existsSync } from "node:fs";

if (existsSync(".env")) process.loadEnvFile(".env");

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export function databaseUrl(): string {
  return required("DATABASE_URL");
}

export function testDatabaseUrl(): string {
  return required("TEST_DATABASE_URL");
}

export function host(): string {
  return process.env.HOST ?? "127.0.0.1";
}

export function port(): number {
  const value = Number(required("PORT"));
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  return value;
}
