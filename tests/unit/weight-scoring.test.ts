import { describe, it, expect } from "vitest";
import { calculatePurchaseWeightBonus } from "../../app/lib/purchase-record.server";

describe("calculatePurchaseWeightBonus", () => {
  // T9-5: First purchase +4, T9-6: always +2
  it("awards +6 for first-ever purchase (T9-5 +4, T9-6 +2)", () => {
    expect(calculatePurchaseWeightBonus([], "gid://shopify/Product/1")).toBe(6);
  });

  // Repeat same drop: T9-6 only
  it("awards +2 for repeat purchase of same drop (T9-6 only)", () => {
    expect(
      calculatePurchaseWeightBonus(
        ["gid://shopify/Product/1"],
        "gid://shopify/Product/1",
      ),
    ).toBe(2);
  });

  // T9-7: 2nd unique drop +1
  it("awards +3 for 2nd unique drop (T9-6 +2, T9-7 +1)", () => {
    expect(
      calculatePurchaseWeightBonus(
        ["gid://shopify/Product/1"],
        "gid://shopify/Product/2",
      ),
    ).toBe(3);
  });

  // T9-7: 3rd unique drop +1
  it("awards +3 for 3rd unique drop (T9-6 +2, T9-7 +1)", () => {
    expect(
      calculatePurchaseWeightBonus(
        ["gid://shopify/Product/1", "gid://shopify/Product/2"],
        "gid://shopify/Product/3",
      ),
    ).toBe(3);
  });

  // T9-7: 4th unique drop (cap reached)
  it("awards +2 for 4th unique drop (T9-7 cap reached)", () => {
    expect(
      calculatePurchaseWeightBonus(
        [
          "gid://shopify/Product/1",
          "gid://shopify/Product/2",
          "gid://shopify/Product/3",
        ],
        "gid://shopify/Product/4",
      ),
    ).toBe(2);
  });

  // Repeat after many unique drops
  it("awards +2 for repeat drop after many purchases", () => {
    expect(
      calculatePurchaseWeightBonus(
        [
          "gid://shopify/Product/1",
          "gid://shopify/Product/2",
          "gid://shopify/Product/3",
          "gid://shopify/Product/4",
        ],
        "gid://shopify/Product/1",
      ),
    ).toBe(2);
  });

  // Edge: 5th unique drop
  it("awards +2 for 5th+ unique drop", () => {
    expect(
      calculatePurchaseWeightBonus(
        [
          "gid://shopify/Product/1",
          "gid://shopify/Product/2",
          "gid://shopify/Product/3",
          "gid://shopify/Product/4",
        ],
        "gid://shopify/Product/5",
      ),
    ).toBe(2);
  });
});
