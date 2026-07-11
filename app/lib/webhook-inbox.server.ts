export const MAX_WEBHOOK_ATTEMPTS = 8;

export type WebhookFailureStatus =
  | "failed"
  | "needs_manual"
  | "dead_letter";

export function terminalPurchaseStatus(
  reason: string | undefined,
): "ignored" | "needs_manual" | null {
  if (reason === "duplicate_entitlement_paid") return "needs_manual";
  if (reason === "no_purchase_right" || reason === "product_mismatch") {
    return "ignored";
  }
  return null;
}

export function classifyWebhookFailure(
  error: unknown,
  attemptCount: number,
): WebhookFailureStatus {
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.includes("LATE_PURCHASE_BACKFILL_ALREADY_ALLOCATED") ||
    message.includes("LATE_PURCHASE_BACKFILL_CANCELLATION_CONFLICT")
  ) {
    return "needs_manual";
  }
  return attemptCount >= MAX_WEBHOOK_ATTEMPTS ? "dead_letter" : "failed";
}
