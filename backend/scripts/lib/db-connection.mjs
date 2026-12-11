/**
 * Backwards-compatible import path for `connectionOptions`.
 *
 * New code should import from ./pg.mjs. This shim exists so older scripts that
 * still reference lib/db-connection.mjs keep working after the MySQL -> pg port.
 */
export { connectionOptions, applyTypeParsers, loadEnv, poolForEnv } from "./pg.mjs";
