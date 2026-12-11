/**
 * Ad-hoc query runner for debugging the schema.
 *
 *   node scripts/db-query.mjs "SELECT routine_name FROM information_schema.routines WHERE routine_schema = 'public'"
 */
import { all, closePool } from "./lib/pg.mjs";

const sql = process.argv.slice(2).join(" ");
if (!sql) {
  console.error("usage: node scripts/db-query.mjs \"SELECT ...\"");
  process.exit(2);
}

try {
  const rows = await all(sql);
  console.log(JSON.stringify(rows, null, 2));
} finally {
  await closePool();
}
