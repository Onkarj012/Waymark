// Fixed-window rate limiter in D1. AllowRequest() in internal/store/ratelimit.go
// runs the same statement on the same table: a bucket resets once its window has
// fully elapsed, and until then counts requests against `limit`.
//
// Buckets are deleted only by `pruneRateLimits`, a day after their window
// started. Dropping one early, for example to cap the table, would hand its
// source a fresh allowance.

import type { D1Like } from "./types";

export async function rateLimitAllow(
  db: D1Like,
  key: string,
  limit: number,
  windowSeconds: number,
  nowIso: string,
): Promise<boolean> {
  const windowStartedBy = new Date(Date.parse(nowIso) - windowSeconds * 1000).toISOString();
  // One statement, so parallel requests can't all read the same count. It
  // changes a row only when the request is allowed.
  const result = await db
    .prepare(
      `INSERT INTO rate_limits (key, window_start, count) VALUES (?1, ?2, 1)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN window_start <= ?3 THEN 1 ELSE count + 1 END,
         window_start = CASE WHEN window_start <= ?3 THEN excluded.window_start ELSE window_start END
       WHERE window_start <= ?3 OR count < ?4`,
    )
    .bind(key, nowIso, windowStartedBy, limit)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** Deletes rate-limit buckets whose window closed before `cutoffIso`. Call
 * periodically (e.g. from the control worker's scheduled handler) to bound
 * table growth — see the file-level note above. */
export async function pruneRateLimits(db: D1Like, cutoffIso: string): Promise<number> {
  const result = await db.prepare(`DELETE FROM rate_limits WHERE window_start <= ?`).bind(cutoffIso).run();
  return result.meta.changes ?? 0;
}
