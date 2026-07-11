import { describe, expect, it, vi } from "vitest";
import { reserveLineIdentity } from "../../app/lib/line-identity.server";

describe("reserveLineIdentity", () => {
  it("rejects a LINE account already owned by another customer", async () => {
    const db = {
      lineIdentity: {
        findUnique: vi.fn()
          .mockResolvedValueOnce({ lineUserId: "U1", shopifyCustomerId: "C1" }),
      },
    };
    await expect(
      reserveLineIdentity(db as never, "U1", "C2"),
    ).resolves.toBe("LINE_ALREADY_LINKED");
  });

  it("rejects a customer already linked to a different LINE account", async () => {
    const db = {
      lineIdentity: {
        findUnique: vi.fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ lineUserId: "U1", shopifyCustomerId: "C1" }),
      },
    };
    await expect(
      reserveLineIdentity(db as never, "U2", "C1"),
    ).resolves.toBe("CUSTOMER_ALREADY_LINKED");
  });
});
