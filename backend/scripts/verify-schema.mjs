/**
 * Verifies the schema is complete and the wallet/daily-run functions behave.
 *
 *   node scripts/verify-schema.mjs
 *
 * Creates a throwaway user, exercises credit / debit / submit_run /
 * resolve_challenge against the real PostgreSQL functions, then cleans up. If
 * this passes, the money path is sound.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { all, one, run, closePool } from "./lib/pg.mjs";
import bcrypt from "bcryptjs";

const backendRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
for (const file of [".env.local", ".env"]) {
  try {
    for (const line of readFileSync(join(backendRoot, file), "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {
    /* optional */
  }
}

let pass = 0;
let fail = 0;

const check = (label, condition, detail = "") => {
  if (condition) {
    pass += 1;
    console.log(`  ok    ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` -- ${detail}` : ""}`);
  }
};

const EXPECTED_TABLES = [
  "users", "wallets", "wallet_ledger", "mini_games", "questions",
  "daily_runs", "run_scores", "leaderboard_snapshots", "game_sessions",
  "challenges", "challenge_results", "battle_rooms", "battle_participants",
  "battle_events", "streaks", "badges", "user_badges", "sponsors",
  "ad_config", "settings", "admin_audit_log", "user_sessions",
];

const EXPECTED_FUNCS = [
  "credit_wallet", "debit_wallet", "submit_daily_run",
  "calculate_percentile", "resolve_challenge", "finish_battle",
  "close_account",
];

async function main() {
  console.log("\n== structure ==");

  const tables = await all(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
  );
  const tableNames = new Set(tables.map((t) => t.table_name));
  for (const name of EXPECTED_TABLES) {
    check(`table ${name}`, tableNames.has(name));
  }

  const procs = await all(
    `SELECT routine_name FROM information_schema.routines
      WHERE routine_schema = 'public' AND routine_type = 'FUNCTION'`
  );
  const funcNames = new Set(procs.map((p) => p.routine_name));
  for (const name of EXPECTED_FUNCS) {
    check(`function ${name}`, funcNames.has(name));
  }

  const games = await all("SELECT code, duration_seconds FROM mini_games ORDER BY sort_order");
  check(`6 mini games seeded`, games.length === 6, `found ${games.length}`);
  const questions = await one("SELECT COUNT(*) AS n FROM questions");
  check("question bank seeded", Number(questions.n) >= 40, `${questions.n} rows`);
  const celebQuestions = await one(
    `SELECT COUNT(*) AS n FROM questions q
       JOIN mini_games g ON g.id = q.game_id
      WHERE g.code = 'celeb-closeup' AND q.media IS NOT NULL`
  );
  check(
    "celeb-closeup image questions seeded",
    Number(celebQuestions.n) >= 20,
    `${celebQuestions.n} rows`
  );
  const badges = await one("SELECT COUNT(*) AS n FROM badges");
  check("badges seeded", Number(badges.n) >= 10, `${badges.n} rows`);

  console.log("\n== wallet function behaviour ==");

  const email = `verify_${Date.now()}@minutewar.test`;
  const user = await one(
    `INSERT INTO users (player_id, email, name, password_hash, referral_code)
     VALUES (100000, $1, 'Verify Bot', $2, $3)
     ON CONFLICT DO UPDATE SET id = users.id
     RETURNING id`,
    [email, await bcrypt.hash("x", 10), `V${Date.now().toString(36).toUpperCase()}`]
  );
  const userId = user.id;

  const wallet = await one(`INSERT INTO wallets (user_id) VALUES ($1) RETURNING id`, [userId]);
  const walletId = wallet.id;

  const callCredit = (amount, idem) =>
    run("SELECT * FROM credit_wallet($1,$2,$3,$4,$5,$6,$7,$8)", [
      walletId, userId, amount, "admin_credit", "test", null, null, idem,
    ]);

  await callCredit(1000, "verify:1");
  const w1 = await one("SELECT balance FROM wallets WHERE id = $1", [walletId]);
  check("credit adds coins", Number(w1.balance) === 1000, `balance=${w1.balance}`);

  // Same idempotency key must not pay twice.
  await callCredit(1000, "verify:1");
  const w2 = await one("SELECT balance FROM wallets WHERE id = $1", [walletId]);
  check("credit is idempotent", Number(w2.balance) === 1000, `balance=${w2.balance}`);

  await run("SELECT * FROM debit_wallet($1,$2,$3,$4,$5,$6,$7,$8)", [
    walletId, userId, 400, "game_score", "test", null, null, "verify:debit:1",
  ]);
  const w3 = await one("SELECT balance FROM wallets WHERE id = $1", [walletId]);
  check("debit subtracts coins", Number(w3.balance) === 600, `balance=${w3.balance}`);

  // Overdraft must be refused, not go negative.
  let refused = false;
  try {
    await run("SELECT * FROM debit_wallet($1,$2,$3,$4,$5,$6,$7,$8)", [
      walletId, userId, 99999, "game_score", "test", null, null, "verify:overdraft",
    ]);
  } catch (err) {
    refused = err.message.includes("insufficient_balance");
  }
  check("debit refuses overdraft", refused);
  const w4 = await one("SELECT balance FROM wallets WHERE id = $1", [walletId]);
  check("balance stayed non-negative", Number(w4.balance) === 600, `balance=${w4.balance}`);

  const ledger = await one(
    "SELECT COUNT(*) AS n FROM wallet_ledger WHERE wallet_id = $1", [walletId]
  );
  check("ledger recorded every movement", Number(ledger.n) === 2, `${ledger.n} rows`);

  console.log("\n== daily run + streak ==");

  await run("SELECT * FROM submit_daily_run($1,$2,$3,$4,$5,$6,$7)", [
    userId, "2026-01-01", 5000, 3, 2500, 50, "verify:run:1",
  ]);
  const r1 = await one(
    `SELECT total_score, current_streak FROM daily_runs d
       JOIN streaks s ON s.user_id = d.user_id WHERE d.user_id = $1`, [userId]
  );
  check("run score stored", Number(r1.total_score) === 5000, `score=${r1.total_score}`);
  check("streak starts at 1", Number(r1.current_streak) === 1, `streak=${r1.current_streak}`);

  // Consecutive day must extend the streak.
  await run("SELECT * FROM submit_daily_run($1,$2,$3,$4,$5,$6,$7)", [
    userId, "2026-01-02", 6000, 3, 3000, 50, "verify:run:2",
  ]);
  const s2 = await one("SELECT current_streak FROM streaks WHERE user_id = $1", [userId]);
  check("streak extends on consecutive day", Number(s2.current_streak) === 2, `streak=${s2.current_streak}`);

  // A worse score must not replace a better one.
  await run("SELECT * FROM submit_daily_run($1,$2,$3,$4,$5,$6,$7)", [
    userId, "2026-01-02", 1000, 3, 500, 0, "verify:run:3",
  ]);
  const r3 = await one(
    "SELECT total_score FROM daily_runs WHERE user_id = $1 AND run_date = '2026-01-02'", [userId]
  );
  check("a lower score never replaces the best", Number(r3.total_score) === 6000, `score=${r3.total_score}`);

  await run("SELECT * FROM calculate_percentile($1,$2)", [userId, "2026-01-02"]);
  const pct = await one(
    "SELECT percentile, india_rank FROM daily_runs WHERE user_id = $1 AND run_date = '2026-01-02'", [userId]
  );
  check("percentile calculated", pct.percentile !== null, `pct=${pct.percentile}`);

  console.log("\n== challenge resolution ==");

  const chal = await one(
    `INSERT INTO challenges (code, challenger_id, challenger_name, challenger_score, expires_at)
     VALUES ($1, $2, 'Verify Bot', 5000, NOW() + INTERVAL '7 days')
     RETURNING id`,
    [`V${Date.now().toString(36).toUpperCase()}`, userId]
  );
  const challengeId = chal.id;

  await run("SELECT * FROM resolve_challenge($1,$2,$3,$4,$5)", [
    challengeId, userId, 7000, null, "verify:chal:1",
  ]);
  const c1 = await one("SELECT status, challenee_score FROM challenges WHERE id = $1", [challengeId]);
  check("higher score wins the challenge", c1.status === "won", `status=${c1.status}`);

  // Replaying the same attempt must not pay a second bonus.
  const before = await one("SELECT balance FROM wallets WHERE id = $1", [walletId]);
  await run("SELECT * FROM resolve_challenge($1,$2,$3,$4,$5)", [
    challengeId, userId, 7000, null, "verify:chal:1",
  ]);
  const after = await one("SELECT balance FROM wallets WHERE id = $1", [walletId]);
  check(
    "challenge win bonus is idempotent",
    Number(before.balance) === Number(after.balance),
    `${before.balance} -> ${after.balance}`
  );

  console.log("\n== account closure (keeps the coin ledger) ==");

  // A plain DELETE must be refused: the ledger is the audit trail.
  let deleteRefused = false;
  try {
    await run("DELETE FROM users WHERE id = $1", [userId]);
  } catch (err) {
    // 23503 = foreign_key_violation (MySQL used ER_ROW_IS_REFERENCED_2).
    deleteRefused = err.code === "23503";
  }
  check("hard delete is refused while ledger rows exist", deleteRefused);

  await run("SELECT * FROM close_account($1, $2)", [userId, "schema verification"]);
  const closed = await one(
    "SELECT name, email, active FROM users WHERE id = $1", [userId]
  );
  check("PII scrubbed on close", closed.name === "Deleted User" && !closed.email.includes("@test"));
  check("account deactivated", Number(closed.active) === 0);

  const ledgerKept = await one(
    "SELECT COUNT(*) AS n FROM wallet_ledger WHERE user_id = $1", [userId]
  );
  check("coin ledger survives account closure", Number(ledgerKept.n) > 0, `${ledgerKept.n} rows`);

  const walletZero = await one(
    "SELECT balance, frozen FROM wallets WHERE user_id = $1", [userId]
  );
  check("wallet zeroed and frozen", Number(walletZero.balance) === 0 && Number(walletZero.frozen) === 1);

  console.log("\n== cleanup ==");
  // The ledger is RESTRICT, so tear down in dependency order by hand.
  await run("DELETE FROM wallet_ledger WHERE user_id = $1", [userId]);
  await run("DELETE FROM users WHERE id = $1", [userId]);
  const gone = await one("SELECT COUNT(*) AS n FROM users WHERE id = $1", [userId]);
  check("test user fully removed", Number(gone.n) === 0);

  console.log(`\n${fail === 0 ? "ALL CHECKS PASSED" : `${fail} CHECK(S) FAILED`}  (${pass} passed)\n`);
}

try {
  await main();
} finally {
  await closePool();
}
process.exit(fail === 0 ? 0 : 1);
