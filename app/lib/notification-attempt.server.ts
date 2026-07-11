import type { PrismaClient } from "@prisma/client";

interface AttemptInput {
  eventKey: string;
  shopifyCustomerId: string;
  email: string;
  dropId: string;
  drawId?: string;
  channel: "line" | "email";
  providerKey: string;
  deliveryMode?: "provider_idempotent" | "at_most_once";
}

export const MAX_NOTIFICATION_ATTEMPTS = 8;

/** Persist channel progress and reuse the provider key on every retry. */
export async function runNotificationAttempt(
  db: PrismaClient,
  input: AttemptInput,
  send: (providerKey: string) => Promise<void>,
): Promise<{
  status: "sent" | "failed" | "in_progress" | "manual_required";
  error?: string;
}> {
  const { deliveryMode = "provider_idempotent", ...columns } = input;
  const existing = await db.notificationAttempt.upsert({
    where: { eventKey: input.eventKey },
    create: { ...columns, status: "pending" },
    update: {},
  });
  if (existing.status === "sent") return { status: "sent" };

  const attemptCount = existing.attemptCount ?? 0;
  const atMostOnce = deliveryMode === "at_most_once";
  if (
    existing.status === "manual_required" ||
    attemptCount >= MAX_NOTIFICATION_ATTEMPTS ||
    (atMostOnce && attemptCount > 0)
  ) {
    if (existing.status !== "manual_required") {
      await db.notificationAttempt.update({
        where: { id: existing.id },
        data: { status: "manual_required" },
      });
    }
    return {
      status: "manual_required",
      error: existing.lastError ?? "Notification requires manual review",
    };
  }

  const stale = new Date(Date.now() - 5 * 60 * 1000);
  const claimed = await db.notificationAttempt.updateMany({
    where: {
      id: existing.id,
      attemptCount: { lt: MAX_NOTIFICATION_ATTEMPTS },
      ...(atMostOnce
        ? { status: "pending" }
        : {
            status: { in: ["pending", "failed", "processing"] },
            OR: [
              { status: { in: ["pending", "failed"] } },
              { updatedAt: { lt: stale } },
            ],
          }),
    },
    data: {
      status: "processing",
      attemptCount: { increment: 1 },
      lastError: null,
    },
  });
  if (claimed.count !== 1) return { status: "in_progress" };

  try {
    await send(existing.providerKey);
    await db.notificationAttempt.update({
      where: { id: existing.id },
      data: { status: "sent", sentAt: new Date(), lastError: null },
    });
    return { status: "sent" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const manualRequired =
      atMostOnce || attemptCount + 1 >= MAX_NOTIFICATION_ATTEMPTS;
    await db.notificationAttempt.update({
      where: { id: existing.id },
      data: {
        status: manualRequired ? "manual_required" : "failed",
        lastError: message,
      },
    });
    return {
      status: manualRequired ? "manual_required" : "failed",
      error: message,
    };
  }
}
