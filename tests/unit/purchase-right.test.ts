import { describe, expect, it } from "vitest";
import {
  createPurchaseRightForExpiry,
  parsePurchaseRights,
  serializePurchaseRights,
} from "../../app/lib/purchase-right.server";

describe("purchase rights", () => {
  it("parses the legacy object and adds a coarse expiry date", () => {
    const rights = parsePurchaseRights(
      JSON.stringify({
        drop_id: "gid://shopify/Product/1",
        expires_at: "2026-07-11T12:00:00.000Z",
        quota: 1,
      }),
    );
    expect(rights).toEqual([
      expect.objectContaining({
        drop_id: "gid://shopify/Product/1",
        expires_on: "2026-07-11",
      }),
    ]);
  });

  it("serializes independent Drops and keeps the latest entitlement per Drop", () => {
    const rights = parsePurchaseRights(
      JSON.stringify([
        { drop_id: "A", expires_at: "2026-07-11T00:00:00Z", quota: 1 },
        { drop_id: "A", expires_at: "2026-07-12T00:00:00Z", quota: 1 },
        { drop_id: "B", expires_at: "2026-07-13T00:00:00Z", quota: 1 },
      ]),
    );
    const serialized = parsePurchaseRights(serializePurchaseRights(rights));
    expect(serialized.map((right) => right.drop_id)).toEqual(["A", "B"]);
    expect(serialized[0].expires_at).toContain("2026-07-12");
  });

  it("derives expires_on in the configured store timezone", () => {
    const right = parsePurchaseRights(
      createPurchaseRightForExpiry(
        "gid://shopify/Product/1",
        new Date("2026-07-11T16:00:00Z"),
      ),
    )[0];
    expect(right.expires_on).toBe("2026-07-12");
  });
});
