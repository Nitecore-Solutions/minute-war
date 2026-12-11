import { handler, ok, forbidden, bearer } from "@/lib/http";
import { verifyToken } from "@/lib/auth";
import { query } from "@/lib/db";
import { todayIso } from "@/lib/seed";
import type { RowDataPacket } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/admin/stats
 *
 * Headline numbers for the admin overview. Read-only and aggregate-only, so
 * a player who finds this endpoint learns nothing about any individual.
 */
export async function GET(req: Request) {
  return handler(async () => {
    const session = await verifyToken(bearer(req));
    if (!session) return forbidden("Not allowed");
    if (session.role !== "admin") return forbidden("Not allowed");

    const today = todayIso();

    const players = await query<
      RowDataPacket & { total: number; active_today: number; new_today: number; premium: number }
    >(
      `SELECT
         COUNT(*)                                                      AS total,
         COUNT(*) FILTER (WHERE last_seen_at >= CURRENT_DATE)         AS active_today,
         COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)           AS new_today,
         COUNT(*) FILTER (WHERE is_premium IS TRUE)                   AS premium
       FROM users WHERE role = 'player'`
    );

    const runs = await query<RowDataPacket & { runs_today: number; players_today: number; avg_score: number }>(
      `SELECT COUNT(*) AS runs_today,
              COUNT(DISTINCT user_id) AS players_today,
              COALESCE(AVG(total_score), 0) AS avg_score
         FROM daily_runs WHERE run_date = ? AND completed IS TRUE`,
      [today]
    );

    const walletTotals = await query<RowDataPacket & { circulating: number; earned_today: number }>(
      `SELECT
         (SELECT COALESCE(SUM(balance), 0) FROM wallets WHERE frozen IS FALSE) AS circulating,
         (SELECT COALESCE(SUM(delta), 0) FROM wallet_ledger
           WHERE delta > 0 AND created_at >= CURRENT_DATE)                   AS earned_today`
    );

    const challenges = await query<RowDataPacket & { total: number; answered: number; pending: number }>(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE status IN ('won','lost')) AS answered,
              COUNT(*) FILTER (WHERE status = 'pending')      AS pending
         FROM challenges`
    );

    const battles = await query<RowDataPacket & { finished: number; live: number }>(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'finished') AS finished,
         COUNT(*) FILTER (WHERE status IN ('waiting','countdown','active')) AS live
         FROM battle_rooms`
    );

    return ok({
      players: {
        total: Number(players[0]?.total ?? 0),
        activeToday: Number(players[0]?.active_today ?? 0),
        newToday: Number(players[0]?.new_today ?? 0),
        premium: Number(players[0]?.premium ?? 0),
      },
      runs: {
        today: Number(runs[0]?.runs_today ?? 0),
        playersToday: Number(runs[0]?.players_today ?? 0),
        averageScore: Math.round(Number(runs[0]?.avg_score ?? 0)),
      },
      economy: {
        circulating: Number(walletTotals[0]?.circulating ?? 0),
        earnedToday: Number(walletTotals[0]?.earned_today ?? 0),
      },
      social: {
        challenges: Number(challenges[0]?.total ?? 0),
        answered: Number(challenges[0]?.answered ?? 0),
        pending: Number(challenges[0]?.pending ?? 0),
        battlesFinished: Number(battles[0]?.finished ?? 0),
        battlesLive: Number(battles[0]?.live ?? 0),
      },
      date: today,
    });
  });
}