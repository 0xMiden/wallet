import { HttpError } from './errors';

export async function enforceRateLimit(
  db: D1Database,
  bucket: string,
  limit: number,
  windowSec: number,
  nowMs = Date.now()
): Promise<void> {
  const windowMs = windowSec * 1000;
  const nextReset = nowMs + windowMs;
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (bucket, count, reset_at)
       VALUES (?, 1, ?)
       ON CONFLICT(bucket) DO UPDATE SET
         count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
         reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END
       RETURNING count, reset_at`
    )
    .bind(bucket, nextReset, nowMs, nowMs)
    .first<{ count: number; reset_at: number }>();

  if (row && row.count > limit) {
    const retryAfterSec = Math.max(1, Math.ceil((row.reset_at - nowMs) / 1000));
    throw new HttpError(429, 'rate_limited', 'Too many requests', retryAfterSec);
  }
}
