import type { PrismaClient } from "@prisma/client";

/** Rate limit window presets */
export const RATE_LIMITS = {
  /** IP-based: 10 requests per 15 minutes */
  IP: { maxCount: 10, windowMs: 15 * 60 * 1000 },
  /** Email-based: 3 requests per 1 hour */
  EMAIL: { maxCount: 3, windowMs: 60 * 60 * 1000 },
} as const;

/**
 * Check rate limit for a given key (read-only check).
 * Returns true if the request is allowed, false if rate limited.
 * Does NOT increment the counter - call recordRateLimit() after all checks pass.
 *
 * @param db - Prisma client instance
 * @param key - Rate limit key (e.g. "ip:1.2.3.4" or "email:user@example.com")
 * @param maxCount - Maximum number of requests allowed in the window
 * @param windowMs - Time window in milliseconds
 */
export async function checkRateLimit(
  db: PrismaClient,
  key: string,
  maxCount: number,
  windowMs: number,
): Promise<boolean> {
  const now = new Date();
  const windowStart = new Date(now.getTime() - windowMs);

  const existing = await db.rateLimit.findUnique({
    where: { key },
  });

  if (!existing || existing.windowStart < windowStart) {
    // エントリなし、またはウィンドウ期限切れ: 許可
    return true;
  }

  // ウィンドウ内: カウントを確認
  return existing.count < maxCount;
}

/**
 * Record a rate limit hit (increment counter).
 * upsertで競合状態を回避。全てのチェック通過後に呼び出す。
 *
 * @param db - Prisma client instance
 * @param keys - Rate limit keys to record (e.g. ["ip:1.2.3.4", "email:user@example.com"])
 * @param windowMs - Time window in milliseconds (used for window reset)
 */
export async function recordRateLimitHits(
  db: PrismaClient,
  keys: Array<{ key: string; windowMs: number }>,
): Promise<void> {
  const now = new Date();

  for (const { key, windowMs } of keys) {
    const windowStart = new Date(now.getTime() - windowMs);

    const existing = await db.rateLimit.findUnique({
      where: { key },
    });

    if (!existing || existing.windowStart < windowStart) {
      // 新規 or 期限切れ: upsertでリセット
      await db.rateLimit.upsert({
        where: { key },
        create: { key, count: 1, windowStart: now },
        update: { count: 1, windowStart: now },
      });
    } else {
      // ウィンドウ内: カウントをインクリメント
      await db.rateLimit.update({
        where: { key },
        data: { count: existing.count + 1 },
      });
    }
  }
}

/**
 * Clean up expired rate limit entries.
 * 定期的に呼び出すか、低頻度で実行する。
 *
 * @param db - Prisma client instance
 * @param maxAgeMs - Maximum age of entries to keep (default: 1 hour)
 */
export async function cleanupRateLimits(
  db: PrismaClient,
  maxAgeMs: number = 60 * 60 * 1000,
): Promise<void> {
  const cutoff = new Date(Date.now() - maxAgeMs);
  await db.rateLimit.deleteMany({
    where: { windowStart: { lt: cutoff } },
  });
}
