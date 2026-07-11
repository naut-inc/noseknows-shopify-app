import { Prisma, type PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";

export const RATE_LIMITS = {
  IP: { maxCount: 10, windowMs: 15 * 60 * 1000 },
  EMAIL: { maxCount: 3, windowMs: 60 * 60 * 1000 },
  PROXY_CIRCUIT: { maxCount: 2_000, windowMs: 15 * 60 * 1000 },
} as const;

interface RateLimitRule {
  key: string;
  maxCount: number;
  windowMs: number;
}

/**
 * Consume one request atomically and return whether it is within the limit.
 * The old read-then-write flow lost increments under concurrent requests.
 */
export async function consumeRateLimit(
  db: PrismaClient,
  rule: RateLimitRule,
  now = new Date(),
): Promise<boolean> {
  const cutoff = new Date(now.getTime() - rule.windowMs);
  const rows = await db.$queryRaw<Array<{ count: number }>>(Prisma.sql`
    INSERT INTO "RateLimit" ("id", "key", "count", "windowStart")
    VALUES (${randomUUID()}, ${rule.key}, 1, ${now})
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE
        WHEN "RateLimit"."windowStart" < ${cutoff} THEN 1
        ELSE "RateLimit"."count" + 1
      END,
      "windowStart" = CASE
        WHEN "RateLimit"."windowStart" < ${cutoff} THEN ${now}
        ELSE "RateLimit"."windowStart"
      END
    RETURNING "count"
  `);

  return (rows[0]?.count ?? rule.maxCount + 1) <= rule.maxCount;
}

/** All supplied dimensions must be allowed; every attempt is recorded. */
export async function consumeRateLimits(
  db: PrismaClient,
  rules: RateLimitRule[],
  now = new Date(),
): Promise<boolean> {
  const results = await Promise.all(
    rules.map((rule) => consumeRateLimit(db, rule, now)),
  );
  return results.every(Boolean);
}

export async function cleanupRateLimits(
  db: PrismaClient,
  maxAgeMs: number = 60 * 60 * 1000,
): Promise<void> {
  const cutoff = new Date(Date.now() - maxAgeMs);
  await db.rateLimit.deleteMany({
    where: { windowStart: { lt: cutoff } },
  });
}
