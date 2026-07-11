import { describe, expect, it, vi } from "vitest";
import { findExpiredWinners } from "../../app/lib/reconcile.server";

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "apply-a",
    shopifyCustomerId: "gid://shopify/Customer/1",
    email: "owner@example.com",
    dropId: "gid://shopify/Product/1",
    status: "won",
    drawId: "draw-1",
    purchaseExpiresAt: new Date("2026-07-11T00:00:00Z"),
    ...overrides,
  };
}

describe("findExpiredWinners", () => {
  it("uses each application expiry and excludes only the purchased customer+drop", async () => {
    const applies = [
      row(),
      row({
        id: "apply-b",
        dropId: "gid://shopify/Product/2",
        drawId: "draw-2",
      }),
    ];
    const db = {
      lotteryApply: { findMany: vi.fn().mockResolvedValue(applies) },
      purchaseRecord: {
        findMany: vi.fn().mockResolvedValue([
          {
            shopifyCustomerId: "gid://shopify/Customer/1",
            dropId: "gid://shopify/Product/1",
          },
        ]),
      },
      paidOrderFact: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const now = new Date("2026-07-11T00:00:01Z");

    const result = await findExpiredWinners(db as never, now);

    expect(db.lotteryApply.findMany).toHaveBeenCalledWith({
      where: {
        status: "won",
        purchaseExpiresAt: { lte: now },
        shopifyCustomerId: { not: null },
      },
    });
    expect(result.map((winner) => winner.applyId)).toEqual(["apply-b"]);
  });

  it("does not auto-expire ambiguous legacy rows without draw or expiry", async () => {
    const db = {
      lotteryApply: {
        findMany: vi.fn().mockResolvedValue([
          row({ id: "no-draw", drawId: null }),
          row({ id: "no-expiry", purchaseExpiresAt: null }),
        ]),
      },
      purchaseRecord: { findMany: vi.fn().mockResolvedValue([]) },
      paidOrderFact: { findMany: vi.fn().mockResolvedValue([]) },
    };

    await expect(
      findExpiredWinners(db as never, new Date("2026-07-12T00:00:00Z")),
    ).resolves.toEqual([]);
  });

  it("does not expire a winner once the paid webhook fact is durable", async () => {
    const db = {
      lotteryApply: { findMany: vi.fn().mockResolvedValue([row()]) },
      purchaseRecord: { findMany: vi.fn().mockResolvedValue([]) },
      paidOrderFact: {
        findMany: vi.fn().mockResolvedValue([{
          shopifyCustomerId: "gid://shopify/Customer/1",
          productIds: ["gid://shopify/Product/1"],
        }]),
      },
    };

    await expect(
      findExpiredWinners(db as never, new Date("2026-07-12T00:00:00Z")),
    ).resolves.toEqual([]);
  });
});
