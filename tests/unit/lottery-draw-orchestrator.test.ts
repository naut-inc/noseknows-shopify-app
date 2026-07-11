/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

vi.mock("../../app/lib/winner-notification.server", () => ({
  sendWinnerNotifications: vi.fn().mockResolvedValue({
    sent: 1,
    failed: 0,
    skipped: 0,
  }),
}));

import { executeDraw } from "../../app/lib/lottery-draw.server";

type ApplyRow = ReturnType<typeof makeRow>;

function makeRow(id: string, customerId: string) {
  return {
    id,
    shopifyCustomerId: customerId,
    email: `${id}@example.com`,
    dropId: "gid://shopify/Product/1",
    status: "pending",
    appliedAt: new Date("2026-07-10T00:00:00Z"),
    updatedAt: new Date("2026-07-10T00:00:00Z"),
    drawId: null as string | null,
    wonAt: null as Date | null,
    selectionCommittedAt: null as Date | null,
    purchaseExpiresAt: null as Date | null,
    weightTarget: 1,
    processingAttempts: 0,
    notificationStatus: null as string | null,
    lastError: null as string | null,
  };
}

function matchesStatus(value: string, condition: unknown): boolean {
  if (typeof condition === "string") return value === condition;
  if (condition && typeof condition === "object" && "in" in condition) {
    return (condition as { in: string[] }).in.includes(value);
  }
  return true;
}

function fakeDb(rows: ApplyRow[], resume = false) {
  let drawExists = resume;
  const draw = {
    id: "draw-1",
    dropId: rows[0].dropId,
    day: 1,
    isFinalDay: true,
    quotaRequested: 1,
    winnersSelected: 0,
    totalApplicants: 0,
    status: "processing",
    drawnAt: new Date(),
    updatedAt: new Date(),
    completedAt: null,
    leaseToken: null as string | null,
    leaseUntil: null as Date | null,
    lastError: null as string | null,
    algorithmVersion: "weighted-v2",
    randomSeed: resume ? "existing-seed" : null as string | null,
    eligibleSnapshotHash: resume ? "existing-snapshot" : null as string | null,
    selectionFinalizedAt: resume ? new Date() : null as Date | null,
    initialSelectionCount: resume ? 1 : 0,
  };

  const filter = (where: Record<string, any> = {}) =>
    rows.filter((row) => {
      if (where.id && row.id !== where.id) return false;
      if (where.dropId && row.dropId !== where.dropId) return false;
      if (where.shopifyCustomerId && row.shopifyCustomerId !== where.shopifyCustomerId) return false;
      if (where.drawId && row.drawId !== where.drawId) return false;
      if (where.status && !matchesStatus(row.status, where.status)) return false;
      if (
        where.selectionCommittedAt?.not === null &&
        row.selectionCommittedAt === null
      ) return false;
      if (where.OR) {
        const matchesOr = where.OR.some((part: Record<string, any>) => {
          if (part.status && !matchesStatus(row.status, part.status)) return false;
          if (part.drawId && row.drawId !== part.drawId) return false;
          if (part.notificationStatus === null && row.notificationStatus !== null) return false;
          if (
            part.notificationStatus &&
            !matchesStatus(row.notificationStatus ?? "", part.notificationStatus)
          ) return false;
          return true;
        });
        if (!matchesOr) return false;
      }
      return true;
    });

  const applyData = (row: ApplyRow, data: Record<string, any>) => {
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === "object" && "increment" in value) {
        (row as any)[key] += value.increment;
      } else {
        (row as any)[key] = value;
      }
    }
    row.updatedAt = new Date();
  };

  const lotteryApply = {
    findMany: vi.fn(async ({ where }: { where?: Record<string, any> }) => filter(where)),
    count: vi.fn(async ({ where }: { where?: Record<string, any> }) => filter(where).length),
    updateMany: vi.fn(async ({ where, data }: any) => {
      const found = filter(where);
      found.forEach((row) => applyData(row, data));
      return { count: found.length };
    }),
    update: vi.fn(async ({ where, data }: any) => {
      const row = rows.find((candidate) => candidate.id === where.id)!;
      applyData(row, data);
      return row;
    }),
  };

  const lotteryDraw = {
      create: vi.fn(async ({ data }: any) => {
        if (drawExists) {
          throw new Prisma.PrismaClientKnownRequestError("duplicate draw", {
            code: "P2002",
            clientVersion: "test",
          });
        }
        Object.assign(draw, data);
        drawExists = true;
        return draw;
      }),
      findUnique: vi.fn(async () => draw),
      updateMany: vi.fn(async ({ where, data }: any) => {
        if (where.id !== draw.id) return { count: 0 };
        if (where.leaseToken && draw.leaseToken !== where.leaseToken) return { count: 0 };
        Object.assign(draw, data);
        return { count: 1 };
      }),
      update: vi.fn(async ({ data }: any) => Object.assign(draw, data)),
  };
  const db = {
    lotteryApply,
    lotteryDraw,
    $transaction: vi.fn(async (value: any) =>
      typeof value === "function"
        ? value({ lotteryApply, lotteryDraw })
        : Promise.all(value),
    ),
  };
  return { db, draw };
}

function mockAdmin(failTags = false) {
  return {
    graphql: vi.fn(async (query: string, options?: { variables?: Record<string, any> }) => {
      if (query.includes("customerNodes")) {
        return new Response(JSON.stringify({
          data: {
            nodes: (options?.variables?.ids ?? []).map((id: string) => ({
              id,
              tags: [],
              state: "ENABLED",
              lotteryApplies: {
                value: JSON.stringify([{
                  drop_id: "gid://shopify/Product/1",
                  applied_at: "2026-07-10T00:00:00Z",
                  status: "pending",
                }]),
              },
              permanentBan: null,
              weight: { value: "1" },
              penaltyUntil: null,
              lineUserId: null,
              purchaseRight: null,
              purchasedDropIds: { value: "[]" },
            })),
          },
        }));
      }
      if (query.includes("customerProjectionDigests")) {
        return new Response(JSON.stringify({
          data: {
            customer: {
              id: options?.variables?.id,
              applies: null,
              rights: null,
            },
          },
        }));
      }
      if (query.includes("tagsAdd")) {
        return new Response(JSON.stringify({
          data: {
            tagsAdd: {
              userErrors: failTags ? [{ message: "temporary failure" }] : [],
            },
          },
        }));
      }
      if (query.includes("metafieldsSet")) {
        return new Response(JSON.stringify({ data: { metafieldsSet: { userErrors: [] } } }));
      }
      throw new Error(`Unexpected GraphQL: ${query}`);
    }),
  };
}

describe("executeDraw multi-day allocation", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps first-day non-winners pending for the next allocation day", async () => {
    const rows = [makeRow("a", "gid://shopify/Customer/1"), makeRow("b", "gid://shopify/Customer/2")];
    const { db } = fakeDb(rows);

    const result = await executeDraw(
      mockAdmin() as never,
      db as never,
      "gid://shopify/Product/1",
      { allocationPlan: [1, 1], day: 1 },
    );

    expect(result.status).toBe("completed");
    expect(rows.filter((row) => row.status === "won")).toHaveLength(1);
    expect(rows.filter((row) => row.status === "pending")).toHaveLength(1);
    expect(rows.some((row) => row.status === "lost")).toBe(false);
  });

  it("keeps a Shopify write failure retryable instead of declaring a winner", async () => {
    const rows = [makeRow("a", "gid://shopify/Customer/1")];
    const { db } = fakeDb(rows);

    const result = await executeDraw(
      mockAdmin(true) as never,
      db as never,
      "gid://shopify/Product/1",
      { quota: 1 },
    );

    expect(result.status).toBe("partial");
    expect(result.failedUpdates).toBe(1);
    expect(rows[0].status).toBe("winner_processing");
    expect(rows[0].lastError).toContain("temporary failure");
  });

  it("does not reallocate an original slot after its winner purchased", async () => {
    const purchased = makeRow("purchased", "gid://shopify/Customer/1");
    purchased.status = "purchased";
    purchased.drawId = "draw-1";
    purchased.wonAt = new Date("2026-07-11T00:00:00Z");
    purchased.selectionCommittedAt = purchased.wonAt;
    const pending = makeRow("pending", "gid://shopify/Customer/2");
    const rows = [purchased, pending];
    const { db } = fakeDb(rows, true);

    const result = await executeDraw(
      mockAdmin() as never,
      db as never,
      "gid://shopify/Product/1",
      { quota: 1 },
    );

    expect(result.winnersSelected).toBe(1);
    expect(purchased.status).toBe("purchased");
    expect(pending.status).toBe("lost");
  });

  it("finalizes selection when eligible applicants are below quota", async () => {
    const rows = [makeRow("a", "gid://shopify/Customer/1")];
    const { db, draw } = fakeDb(rows);

    const first = await executeDraw(
      mockAdmin(true) as never,
      db as never,
      "gid://shopify/Product/1",
      { quota: 3 },
    );
    expect(first.status).toBe("partial");
    expect(draw.selectionFinalizedAt).toBeInstanceOf(Date);
    expect(draw.initialSelectionCount).toBe(1);

    const resumed = await executeDraw(
      mockAdmin() as never,
      db as never,
      "gid://shopify/Product/1",
      { quota: 3 },
    );
    expect(resumed.winnersSelected).toBe(1);
    expect(rows).toHaveLength(1);
  });
});
