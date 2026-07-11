import { describe, expect, it, vi } from "vitest";
import {
  initializeCommerceAndRecordWeightEvent,
} from "../../app/lib/weight-event.server";

describe("recordWeightEvent", () => {
  it("initializes the baseline under the same advisory lock as the event", async () => {
    const stateCreate = vi.fn().mockImplementation(async ({ data }) => data);
    const eventUpsert = vi.fn().mockResolvedValue({});
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      customerCommerceState: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: stateCreate,
      },
      purchaseRecord: {
        findMany: vi.fn().mockResolvedValue([{ weightBonus: 6 }]),
      },
      weightEvent: {
        findMany: vi.fn().mockResolvedValue([{ delta: 2 }]),
        upsert: eventUpsert,
      },
    };
    const db = {
      $transaction: vi.fn(async (callback) => callback(tx)),
    };

    await initializeCommerceAndRecordWeightEvent(db as never, {
      eventKey: "line-verify:customer-1",
      shopifyCustomerId: "customer-1",
      delta: 3,
      kind: "line_verification",
      observedShopifyWeight: 10,
    });

    expect(stateCreate).toHaveBeenCalledWith({
      data: {
        shopifyCustomerId: "customer-1",
        baseWeight: 2,
        legacyPurchasedDropIds: [],
      },
    });
    expect(eventUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { eventKey: "line-verify:customer-1" },
      }),
    );
  });
});
