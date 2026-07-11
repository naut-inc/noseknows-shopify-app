import { describe, expect, it } from "vitest";
import {
  classifyWebhookFailure,
  MAX_WEBHOOK_ATTEMPTS,
  terminalPurchaseStatus,
} from "../../app/lib/webhook-inbox.server";

describe("webhook inbox failure classification", () => {
  it("terminalizes orders that are outside the purchase-right workflow", () => {
    expect(terminalPurchaseStatus("no_purchase_right")).toBe("ignored");
    expect(terminalPurchaseStatus("product_mismatch")).toBe("ignored");
    expect(terminalPurchaseStatus("duplicate_entitlement_paid")).toBe(
      "needs_manual",
    );
    expect(terminalPurchaseStatus("already_recorded")).toBeNull();
  });

  it("routes late-purchase conflicts to manual review", () => {
    expect(
      classifyWebhookFailure(
        new Error("LATE_PURCHASE_BACKFILL_ALREADY_ALLOCATED"),
        1,
      ),
    ).toBe("needs_manual");
  });

  it("dead-letters retryable failures at the attempt cap", () => {
    expect(classifyWebhookFailure(new Error("timeout"), 2)).toBe("failed");
    expect(
      classifyWebhookFailure(new Error("timeout"), MAX_WEBHOOK_ATTEMPTS),
    ).toBe("dead_letter");
  });
});
