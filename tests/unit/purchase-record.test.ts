/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, describe, expect, it, vi } from "vitest";
import { processPurchaseRecord } from "../../app/lib/purchase-record.server";

describe("processPurchaseRecord retry", () => {
  afterEach(() => delete process.env.FRAGMENT_SECRET);

  it("resumes the same checkpoint after Shopify tags fail", async () => {
    process.env.FRAGMENT_SECRET = "test-fragment-secret";
    const dropId = "gid://shopify/Product/1";
    const customerId = "gid://shopify/Customer/1";
    const orderId = "gid://shopify/Order/1";
    const apply = {
      id: "apply-1",
      shopifyCustomerId: customerId,
      email: "owner@example.com",
      dropId,
      status: "won",
      appliedAt: new Date("2026-07-10T00:00:00Z"),
      updatedAt: new Date(),
      drawId: "draw-1",
      wonAt: new Date("2026-07-11T00:00:00Z"),
      purchaseExpiresAt: new Date("2026-07-12T00:00:00Z"),
      selectionCommittedAt: new Date("2026-07-11T00:00:00Z"),
      weightTarget: 1,
      processingAttempts: 1,
      notificationStatus: "sent",
      lastError: null,
    };
    let record: any = null;
    const purchaseRecord = {
      findUnique: vi.fn(async () => record),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn(async () => record ? [record] : []),
      create: vi.fn(async ({ data }: any) => {
        record = { id: "record-1", completedAt: null, lastError: null, ...data };
        return record;
      }),
      update: vi.fn(async ({ data }: any) => {
        for (const [key, value] of Object.entries(data)) {
          if (value && typeof value === "object" && "increment" in value) {
            record[key] += (value as { increment: number }).increment;
          } else {
            record[key] = value;
          }
        }
        return record;
      }),
    };
    let commerceState: any = null;
    const customerCommerceState = {
      findUnique: vi.fn(async () => commerceState),
      create: vi.fn(async ({ data }: any) => {
        commerceState = { ...data };
        return commerceState;
      }),
      upsert: vi.fn(async ({ create }: any) => {
        commerceState ??= { ...create };
        return commerceState;
      }),
    };
    const weightEvent = {
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockResolvedValue({}),
    };
    const manualReview = { upsert: vi.fn().mockResolvedValue({}) };
    const lotteryApply = {
      findMany: vi.fn(async () => [apply]),
      findFirst: vi.fn(async () => apply),
      updateMany: vi.fn(async ({ data }: any) => {
        Object.assign(apply, data);
        return { count: 1 };
      }),
    };
    const db = {
      purchaseRecord,
      lotteryApply,
      customerCommerceState,
      weightEvent,
      manualReview,
      $executeRaw: vi.fn().mockResolvedValue(1),
      $transaction: vi.fn(async (value: any) =>
        typeof value === "function"
          ? value({
              purchaseRecord,
              customerCommerceState,
              weightEvent,
              manualReview,
              $executeRaw: vi.fn(),
            })
          : Promise.all(value),
      ),
    };

    let failTagOnce = true;
    const admin = {
      graphql: vi.fn(async (query: string, options?: { variables?: Record<string, any> }) => {
        if (query.includes("customerMetafields")) {
          return new Response(JSON.stringify({
            data: {
              customer: {
                metafield: {
                  value: JSON.stringify([{
                    drop_id: dropId,
                    expires_at: "2026-07-12T00:00:00Z",
                    expires_on: "2026-07-12",
                    quota: 1,
                  }]),
                },
                purchasedDropIds: { value: "[]" },
                lotteryApplies: { value: "[]" },
                weight: { value: "2" },
                lineUserId: null,
              },
            },
          }));
        }
        if (query.includes("customerProjectionDigests")) {
          return new Response(JSON.stringify({
            data: {
              customer: {
                id: customerId,
                applies: null,
                rights: { value: "[]", compareDigest: "digest" },
              },
            },
          }));
        }
        if (query.includes("commerceProjectionDigests")) {
          return new Response(JSON.stringify({
            data: {
              customer: {
                purchased: { compareDigest: "purchased-digest" },
                weight: { compareDigest: "weight-digest" },
              },
            },
          }));
        }
        if (query.includes("tagsAdd")) {
          const errors = failTagOnce ? [{ message: "temporary tag failure" }] : [];
          failTagOnce = false;
          return new Response(JSON.stringify({ data: { tagsAdd: { userErrors: errors } } }));
        }
        if (query.includes("metafieldsSet")) {
          expect(options?.variables?.metafields).toBeDefined();
          return new Response(JSON.stringify({ data: { metafieldsSet: { userErrors: [] } } }));
        }
        throw new Error(`Unexpected query: ${query}`);
      }),
    };
    const input = {
      shopifyCustomerId: customerId,
      shopifyOrderId: orderId,
      email: "owner@example.com",
      lineItemProductIds: [dropId],
    };

    await expect(
      processPurchaseRecord(admin as never, db as never, input),
    ).rejects.toThrow("temporary tag failure");
    const firstFragment = record.fragment;
    const firstTargetWeight = record.targetWeight;
    expect(record.status).toBe("processing");

    await expect(
      processPurchaseRecord(admin as never, db as never, input),
    ).resolves.toEqual({ recorded: true, dropId, weightBonus: 6 });
    expect(record.fragment).toBe(firstFragment);
    expect(record.targetWeight).toBe(firstTargetWeight);
    expect(record.status).toBe("completed");
    expect(purchaseRecord.create).toHaveBeenCalledTimes(1);
  });
});
