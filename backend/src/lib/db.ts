import "server-only";
import dns from "node:dns";
import pg, { type Pool, type PoolClient, types } from "pg";

// Render has no IPv6 egress, but Node resolves Supabase hostnames to AAAA
// first. Without this, every connection attempt dies with ENETUNREACH.
dns.setDefaultResultOrder("ipv4first");

/**
 * PostgreSQL connection layer (Supabase).
 *
 * The rest of the codebase still speaks MySQL-style SQL (`?` placeholders and
 * backtick-quoted identifiers). toPostgres() translates those on the way out
 * so route files stay readable and the same query text works in both dialects.
 */

// mysql2 returned numbers for BIGINT/DECIMAL; match that so JS comparisons and
// JSON responses do not suddenly receive strings.
types.setTypeParser(20, (value) => Number(value)); // int8 / bigint
types.setTypeParser(1700, (value) => Number(value)); // numeric / decimal

export type SqlValue = string | number | boolean | Date | Buffer | null;
export type SqlParams = SqlValue[];
/** Kept so existing `RowDataPacket & {...}` type annotations keep compiling. */
export type RowDataPacket = Record<string, unknown>;

export interface ResultSetHeader {
  insertId: number;
  affectedRows: number;
}

export interface TxClient {
  query<T = Record<string, unknown>>(sql: string, params?: SqlParams): Promise<T[]>;
  execute(sql: string, params?: SqlParams): Promise<ResultSetHeader>;
}

const globalForDb = globalThis as unknown as { __minuteWarPool?: Pool };

/**
 * Translates `?` placeholders to `$1, $2, ...` and backticks to double quotes.
 * Quoted strings, comments and dollar-quoted bodies are skipped so literals
 * containing `?` are left alone.
 */
export function toPostgres(text: string): string {
  let out = "";
  let index = 0;
  let placeholder = 0;

  let quote: "'" | '"' | null = null;
  let lineComment = false;
  let blockComment = false;
  let dollarTag = "";

  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];

    if (lineComment) {
      out += char;
      if (char === "\n") lineComment = false;
      index += 1;
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        out += "*/";
        index += 2;
        blockComment = false;
      } else {
        out += char;
        index += 1;
      }
      continue;
    }
    if (dollarTag) {
      if (text.startsWith(dollarTag, index)) {
        out += dollarTag;
        index += dollarTag.length;
        dollarTag = "";
      } else {
        out += char;
        index += 1;
      }
      continue;
    }
    if (quote === "'") {
      if (char === "'" && next === "'") {
        out += "''";
        index += 2;
        continue;
      }
      if (char === "\\" && next) {
        out += char + next;
        index += 2;
        continue;
      }
      if (char === "'") quote = null;
      out += char;
      index += 1;
      continue;
    }
    if (quote === '"') {
      // A backtick-opened identifier must close on a backtick too; otherwise
      // ``SELECT `key`, `value` FROM settings`` becomes an unterminated quote.
      if (char === '`') {
        out += '"';
        quote = null;
        index += 1;
        continue;
      }
      if (char === '"' && next === '"') {
        out += '""';
        index += 2;
        continue;
      }
      if (char === '"') quote = null;
      out += char;
      index += 1;
      continue;
    }

    if (char === "'") {
      quote = "'";
      out += char;
      index += 1;
      continue;
    }

    if (char === "-" && next === "-") {
      lineComment = true;
      out += "--";
      index += 2;
      continue;
    }
    if (char === "/" && next === "*") {
      blockComment = true;
      out += "/*";
      index += 2;
      continue;
    }
    if (char === "$") {
      const tag = /^\$[A-Za-z0-9_]*\$/.exec(text.slice(index));
      if (tag) {
        dollarTag = tag[0];
        out += tag[0];
        index += tag[0].length;
        continue;
      }
    }
    if (char === "`") {
      quote = '"';
      out += '"';
      index += 1;
      continue;
    }
    if (char === "?") {
      placeholder += 1;
      out += `$${placeholder}`;
      index += 1;
      continue;
    }

    out += char;
    index += 1;
  }

  return out;
}

function createPool(): Pool {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not set. Set the Supabase connection string in Render.");
  }

  const ca = process.env.DB_SSL_CA?.replace(/\\n/g, "\n");
  const base64 = process.env.DB_SSL_CA_BASE64?.trim();
  const ssl =
    process.env.DB_SSL === "false"
      ? undefined
      : {
          rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== "false",
          ...(ca || base64
            ? {
                ca: ca ?? Buffer.from(base64!, "base64").toString("utf8"),
              }
            : {}),
        };

  return new pg.Pool({
    connectionString: url,
    ...(ssl ? { ssl } : {}),
    max: Number(process.env.DB_POOL_SIZE ?? 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
}

export const pool: Pool = globalForDb.__minuteWarPool ?? createPool();

if (process.env.NODE_ENV !== "production") {
  globalForDb.__minuteWarPool = pool;
}

async function rawQuery<T>(
  executor: Pool | PoolClient,
  sql: string,
  params: SqlParams = []
): Promise<T[]> {
  const result = await executor.query(toPostgres(sql), params);
  return result.rows as T[];
}

async function rawExecute(
  executor: Pool | PoolClient,
  sql: string,
  params: SqlParams = []
): Promise<ResultSetHeader> {
  let text = toPostgres(sql);
  if (/^\s*(INSERT|WITH\b[\s\S]*?\bINSERT)\b/i.test(text) && !/\bRETURNING\b/i.test(text)) {
    // RETURNING * is safe for every table. Some (e.g. user_sessions) have no
    // `id` column at all, so RETURNING id would break those inserts.
    text = text.replace(/;?\s*$/, " RETURNING *");
  }
  const result = await executor.query(text, params);
  const first = result.rows[0] as { id?: number | string } | undefined;
  return {
    insertId: first?.id == null ? 0 : Number(first.id),
    affectedRows: result.rowCount ?? 0,
  };
}

function clientExecutor(client: PoolClient): TxClient {
  return {
    query: <T>(sql: string, params: SqlParams = []) => rawQuery<T>(client, sql, params),
    execute: (sql: string, params: SqlParams = []) => rawExecute(client, sql, params),
  };
}

/** Runs a query and returns typed rows. */
export async function query<T = Record<string, unknown>>(
  sql: string,
  params: SqlParams = []
): Promise<T[]> {
  return rawQuery<T>(pool, sql, params);
}

/** Runs a query and returns the first row, or null. */
export async function queryOne<T = Record<string, unknown>>(
  sql: string,
  params: SqlParams = []
): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return rows[0] ?? null;
}

/** Runs a write and returns an insertId/affectedRows pair like mysql2 did. */
export async function execute(
  sql: string,
  params: SqlParams = []
): Promise<ResultSetHeader> {
  return rawExecute(pool, sql, params);
}

/**
 * Runs `fn` inside a transaction, committing on success and rolling back on
 * any throw. The client is always released.
 */
export async function transaction<T>(fn: (conn: TxClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(clientExecutor(client));
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* the connection is already broken; the pool will discard it */
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Bridges the old MySQL `CALL sp_x(?, @out)` convention to PostgreSQL
 * functions. The Postgres functions are named without the `sp_` prefix and
 * return a single row whose columns are named after the old OUT parameters.
 */
export async function callProcedure<T = Record<string, unknown>>(
  executor: Pool | PoolClient | TxClient,
  procedure: string,
  args: SqlParams,
  outVars: string[] = []
): Promise<T> {
  const functionName = procedure.replace(/^sp_/, "");
  const placeholders = args.map((_, i) => `$${i + 1}`).join(", ");
  const columns = outVars.length ? outVars.join(", ") : "*";
  const sql = `SELECT ${columns} FROM ${functionName}(${placeholders})`;

  let rows: unknown[];
  if ("execute" in executor) {
    rows = await (executor as TxClient).query(sql, args);
  } else {
    rows = await rawQuery(executor as Pool | PoolClient, sql, args);
  }
  return (rows[0] ?? {}) as T;
}

/** Health probe used by /api/health and the start scripts. */
export async function ping(): Promise<boolean> {
  try {
    await query("SELECT 1");
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[db] health probe failed:", message);
    return false;
  }
}
