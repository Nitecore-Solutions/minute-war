/**
 * Schema setup for Supabase is a MANUAL step, not a CLI migration.
 *
 * Paste these files into the Supabase SQL Editor, in order:
 *   1. db/supabase/001_schema.sql
 *   2. db/supabase/002_seed_questions.sql
 *   3. db/supabase/003_celeb_closeup.sql
 *
 * `npm run db:migrate` only prints those instructions and verifies that
 * DATABASE_URL is configured. `npm run db:reset` is deliberately a no-op: this
 * script never connects to the database and never executes destructive SQL.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const backendRoot = resolve(here, "..");

function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

loadEnv(join(backendRoot, ".env.local"));
loadEnv(join(backendRoot, ".env"));

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("\nDATABASE_URL is not set. Copy .env.example to .env first.\n");
  process.exit(1);
}

const reset = process.argv.includes("--reset");

console.log("\nSupabase schema setup (manual)");
console.log("------------------------------");
console.log("This command does not run migrations. Open the Supabase SQL Editor and");
console.log("paste the following files in this exact order:\n");
for (const file of [
  "db/supabase/001_schema.sql",
  "db/supabase/002_seed_questions.sql",
  "db/supabase/003_celeb_closeup.sql",
]) {
  console.log(`  ${file}`);
}
console.log("\nDATABASE_URL is set; the CLI needs no further action.");
if (reset) {
  console.log("\n--reset is a no-op: nothing is dropped or deleted.");
}
console.log("");

process.exit(0);
