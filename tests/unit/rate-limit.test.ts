import { describe, expect, it, vi } from "vitest";
import {
  consumeRateLimit,
  consumeRateLimits,
} from "../../app/lib/rate-limit.server";

describe("atomic rate limits", () => {
  it("allows through the limit and blocks the next atomic count", async () => {
    const db = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ count: 3 }])
        .mockResolvedValueOnce([{ count: 4 }]),
    };
    const rule = { key: "email:a", maxCount: 3, windowMs: 60_000 };
    await expect(consumeRateLimit(db as never, rule)).resolves.toBe(true);
    await expect(consumeRateLimit(db as never, rule)).resolves.toBe(false);
  });

  it("records every dimension and requires all of them to pass", async () => {
    const db = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ count: 1 }])
        .mockResolvedValueOnce([{ count: 4 }]),
    };
    await expect(
      consumeRateLimits(db as never, [
        { key: "ip:a", maxCount: 10, windowMs: 60_000 },
        { key: "email:a", maxCount: 3, windowMs: 60_000 },
      ]),
    ).resolves.toBe(false);
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
  });
});
