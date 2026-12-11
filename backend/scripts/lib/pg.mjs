/**
 * Shared PostgreSQL (`pg`) helpers for the CLI scripts.
 *
 * Supabase is PostgreSQL, so the old mysql2 connection helper is replaced by
 * a small pool wrapper. All queries use `$1`, `$2`, ... placeholders.
 *
 * Usage:
 *   import { all, one, run, closePool } from "./lib/pg.mjs";
 *   const row = await one("SELECT id FROM users WHERE email = $1", [email]);
 *
 * DATABASE_URL is read from the environment; backend/.env.local and
 * backend/.env are loaded as a fallback (they are optional).
 */
import dns from "node:dns";
import { existsSync, readFileSync } from "node:fs";

// Render has no IPv6 egress; resolve Supabase to IPv4 first.
dns.setDefaultResultOrder("ipv4first");
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const backendRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Loads simple KEY=value .env files without overwriting real environment vars. */
function loadEnvFile(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

/** Reads DATABASE_URL from process.env, falling back to the backend .env files. */
export function loadEnv() {
  for (const file of [".env.local", ".env"]) {
    loadEnvFile(join(backendRoot, file));
  }
}

/**
 * pg returns int8 and numeric as strings; the app works in JS numbers.
 * Registering these once globally keeps money / ids consistent in every script.
 */
export function applyTypeParsers() {
  pg.types.setTypeParser(20, Number); // int8 / BIGINT
  pg.types.setTypeParser(1700, Number); // numeric / DECIMAL
}

/**
 * Builds a pg config object from a connection URL.
 *
 * Supabase requires TLS by default, so `ssl: true` unless DB_SSL=false.
 * DB_SSL_CA (or DB_SSL_CA_BASE64) supplies a custom CA certificate, and
 * DB_SSL_REJECT_UNAUTHORIZED=false relaxes verification when needed.
 *
 * The old mysql2-era `ssl-mode` query parameter is stripped: pg does not
 * understand it and would send it as a startup parameter.
 */
export function connectionOptions(url, extra = {}) {
  if (!url) throw new Error("DATABASE_URL is not set");

  const parsed = new URL(url);
  for (const key of [...parsed.searchParams.keys()]) {
    if (key.toLowerCase() === "ssl-mode") parsed.searchParams.delete(key);
  }

  const options = { connectionString: parsed.toString(), ...extra };
  if (String(process.env.DB_SSL ?? "true").trim().toLowerCase() === "false") {
    if (!("ssl" in options)) options.ssl = false;
    return options;
  }

  // An explicit ssl option from the caller always wins.
  if ("ssl" in options) return options;

  const base64 = process.env.DB_SSL_CA_BASE64?.trim();
  const ca =
    process.env.DB_SSL_CA?.replace(/\\n/g, "\n") ??
    (base64 ? Buffer.from(base64, "base64").toString("utf8") : undefined);

  options.ssl = {
    rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== "false",
    ...(ca ? { ca } : {}),
  };

  return options;
}

/** Returns a pg.Pool configured from DATABASE_URL (.env files included). */
export function poolForEnv(extra = {}) {
  loadEnv();
  applyTypeParsers();
  return new pg.Pool(connectionOptions(process.env.DATABASE_URL, extra));
}

let sharedPool = null;

function pool() {
  if (!sharedPool) sharedPool = poolForEnv();
  return sharedPool;
}

/** Returns the first row (`null` when there is none). */
export async function one(sql, params = []) {
  const { rows } = await pool().query(sql, params);
  return rows[0] ?? null;
}

/** Returns all rows. */
export async function all(sql, params = []) {
  const { rows } = await pool().query(sql, params);
  return rows;
}

/** Runs a statement and returns the full pg result (e.g. for rowCount). */
export async function run(sql, params = []) {
  return pool().query(sql, params);
}

/** Closes the shared pool so scripts exit cleanly. */
export async function closePool() {
  if (!sharedPool) return;
  const current = sharedPool;
  sharedPool = null;
  await current.end();
}
