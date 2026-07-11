import type { LoaderFunctionArgs } from "react-router";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { verifyCronRequest } from "../lib/cron-auth.server";
import { unauthenticated } from "../shopify.server";
import db from "../db.server";
import { fetchCustomerMetafields } from "../lib/lottery-draw.server";
import { sendWinnerNotifications } from "../lib/winner-notification.server";

export const maxDuration = 300;

const NOTIFICATION_CLAIM_TIMEOUT_MS = 15 * 60 * 1000;

type NotificationClaim =
  | { allowed: false }
  | {
      allowed: true;
      backfillJobId: string | null;
      token: string | null;
      deliveryCommitted: boolean;
    };

function jsonResponse(data: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (!verifyCronRequest(request, "process-notifications")) {
    return jsonResponse({ ok: false, error: "UNAUTHORIZED" }, 401);
  }
  const rows = await db.lotteryApply.findMany({
    where: {
      status: "won",
      shopifyCustomerId: { not: null },
      drawId: { not: null },
      AND: [
        {
          OR: [
            { notificationStatus: null },
            { notificationStatus: { in: ["pending", "failed"] } },
          ],
        },
        {
          OR: [
            { notificationReadyAt: null },
            { notificationReadyAt: { lte: new Date() } },
          ],
        },
      ],
    },
    orderBy: { wonAt: "asc" },
    take: 25,
  });
  if (rows.length === 0) {
    return jsonResponse({ ok: true, selected: 0, sent: 0, errors: 0 }, 200);
  }

  const shopDomain = process.env.SHOP_DOMAIN ?? "nose-knows.myshopify.com";
  const { admin } = await unauthenticated.admin(shopDomain);
  const customerIds = rows.flatMap((row) =>
    row.shopifyCustomerId ? [row.shopifyCustomerId] : [],
  );
  const customers = await fetchCustomerMetafields(admin, customerIds);
  let sent = 0;
  let manualRequired = 0;
  let errors = 0;
  for (const row of rows) {
    if (!row.shopifyCustomerId || !row.drawId) continue;
    const claim = await db.$transaction<NotificationClaim>(async (tx) => {
      const fresh = await tx.lotteryApply.findUnique({ where: { id: row.id } });
      if (!fresh || fresh.status !== "won") return { allowed: false };
      const discoveredBackfill = await tx.backfillJob.findUnique({
        where: { replacementApplicationId: row.id },
        select: { id: true, sourceApplicationId: true },
      });
      if (!discoveredBackfill) {
        return {
          allowed: true,
          backfillJobId: null,
          token: null,
          deliveryCommitted: false,
        };
      }
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`application:${discoveredBackfill.sourceApplicationId}`}))`,
      );
      const backfill = await tx.backfillJob.findUnique({
        where: { id: discoveredBackfill.id },
        include: { sourceApplication: true },
      });
      if (!backfill || backfill.replacementApplicationId !== row.id) {
        return { allowed: false };
      }
      const source = backfill.sourceApplication;
      const paid = source.shopifyCustomerId
        ? await tx.paidOrderFact.findFirst({
            where: {
              shopifyCustomerId: source.shopifyCustomerId,
              productIds: { array_contains: [source.dropId] },
            },
            select: { id: true, shopifyOrderId: true },
          })
        : null;
      if (paid) {
        if (
          backfill.replacementNotificationCommittedAt ||
          ["claimed", "sent", "partially_sent", "manual_required"].includes(
            backfill.replacementNotificationState,
          )
        ) {
          await tx.backfillJob.update({
            where: { id: backfill.id },
            data: {
              status: "needs_manual_paid_conflict",
              leaseToken: null,
              leaseUntil: null,
              lastError: "SOURCE_PAID_AFTER_REPLACEMENT_NOTIFICATION_CLAIM",
              replacementNotificationState: "manual_required",
              replacementNotificationToken: null,
            },
          });
          await tx.lotteryApply.updateMany({
            where: { id: row.id, status: "won" },
            data: {
              notificationStatus: "manual_required",
              lastError: "SOURCE_PAID_AFTER_REPLACEMENT_NOTIFICATION_CLAIM",
            },
          });
          await tx.manualReview.upsert({
            where: { eventKey: `paid-conflict:backfill:${backfill.id}` },
            create: {
              eventKey: `paid-conflict:backfill:${backfill.id}`,
              kind: "source_and_replacement_paid",
              shopifyCustomerId: source.shopifyCustomerId,
              shopifyOrderId: paid.shopifyOrderId,
              dropId: backfill.dropId,
              details: {
                backfillJobId: backfill.id,
                replacementApplicationId: row.id,
                notificationState: backfill.replacementNotificationState,
              },
            },
            update: {},
          });
          return { allowed: false };
        }
        await tx.lotteryApply.updateMany({
          where: { id: row.id, status: "won" },
          data: {
            status: "backfill_revocation_pending",
            notificationStatus: "manual_required",
            notificationReadyAt: null,
            lastError: "PAID_FACT_REQUIRES_BACKFILL_REVOCATION",
          },
        });
        await tx.backfillJob.update({
          where: { id: backfill.id },
          data: {
            status: "revocation_pending",
            leaseToken: null,
            leaseUntil: null,
            lastError: "PAID_FACT_REQUIRES_BACKFILL_REVOCATION",
            replacementNotificationState: "cancelled",
            replacementNotificationToken: null,
          },
        });
        return { allowed: false };
      }

      const token = randomUUID();
      const staleBefore = new Date(Date.now() - NOTIFICATION_CLAIM_TIMEOUT_MS);
      const claimed = await tx.backfillJob.updateMany({
        where: {
          id: backfill.id,
          status: "completed",
          OR: [
            { replacementNotificationState: "pending" },
            { replacementNotificationState: "partially_sent" },
            {
              replacementNotificationState: "claimed",
              updatedAt: { lte: staleBefore },
            },
          ],
        },
        data: {
          replacementNotificationState: "claimed",
          replacementNotificationToken: token,
        },
      });
      return claimed.count === 1
        ? {
            allowed: true,
            backfillJobId: backfill.id,
            token,
            deliveryCommitted: Boolean(
              backfill.replacementNotificationCommittedAt ||
                ["partially_sent", "sent", "manual_required"].includes(
                  backfill.replacementNotificationState,
                ),
            ),
          }
        : { allowed: false };
    });
    if (!claim.allowed) continue;

    const finalizeNotification = async (
      notificationStatus: "sent" | "failed" | "manual_required",
      deliveryCommitted = false,
      manualReason?: string,
    ): Promise<boolean> => {
      if (!claim.backfillJobId || !claim.token) {
        return db.$transaction(async (tx) => {
          const updated = await tx.lotteryApply.updateMany({
            where: { id: row.id, status: "won" },
            data: { notificationStatus },
          });
          if (updated.count !== 1) return false;
          if (manualReason) {
            await tx.manualReview.upsert({
              where: { eventKey: `winner-notification:${row.id}` },
              create: {
                eventKey: `winner-notification:${row.id}`,
                kind: "winner_notification_manual_required",
                shopifyCustomerId: row.shopifyCustomerId,
                dropId: row.dropId,
                details: {
                  applicationId: row.id,
                  drawId: row.drawId,
                  reason: manualReason,
                },
              },
              update: {},
            });
          }
          return true;
        });
      }
      return db.$transaction(async (tx) => {
        const committed =
          claim.deliveryCommitted ||
          deliveryCommitted ||
          notificationStatus === "manual_required";
        const finalized = await tx.backfillJob.updateMany({
          where: {
            id: claim.backfillJobId!,
            replacementNotificationState: "claimed",
            replacementNotificationToken: claim.token!,
          },
          data: {
            replacementNotificationState:
              notificationStatus === "sent"
                ? "sent"
                : notificationStatus === "failed"
                  ? committed
                    ? "partially_sent"
                    : "pending"
                  : "manual_required",
            replacementNotificationToken: null,
            replacementNotificationCommittedAt: committed ? new Date() : null,
          },
        });
        if (finalized.count !== 1) return false;
        const applicationUpdated = await tx.lotteryApply.updateMany({
          where: { id: row.id, status: "won" },
          data: { notificationStatus },
        });
        if (manualReason && applicationUpdated.count === 1) {
          await tx.manualReview.upsert({
            where: { eventKey: `winner-notification:${row.id}` },
            create: {
              eventKey: `winner-notification:${row.id}`,
              kind: "winner_notification_manual_required",
              shopifyCustomerId: row.shopifyCustomerId,
              dropId: row.dropId,
              details: {
                applicationId: row.id,
                drawId: row.drawId,
                reason: manualReason,
              },
            },
            update: {},
          });
        }
        return true;
      });
    };

    const customer = customers.get(row.shopifyCustomerId);
    if (!customer) {
      errors++;
      manualRequired++;
      await finalizeNotification(
        "manual_required",
        true,
        "SHOPIFY_CUSTOMER_NOT_FOUND",
      );
      continue;
    }
    const result = await sendWinnerNotifications(admin, db, [{
      shopifyCustomerId: row.shopifyCustomerId,
      email: row.email,
      dropId: row.dropId,
      drawId: row.drawId,
      state: customer.state,
      lineUserId: customer.lineUserId ?? undefined,
    }]);
    sent += result.sent;
    errors += result.failed;
    manualRequired += result.manualRequired;
    const notificationStatus =
      result.sent > 0
        ? "sent"
        : result.manualRequired > 0 || result.skipped > 0
          ? "manual_required"
          : "failed";
    await finalizeNotification(
      notificationStatus,
      result.deliveryCommitted > 0,
      notificationStatus === "manual_required"
        ? result.manualRequired > 0
          ? "DELIVERY_REQUIRES_MANUAL_REVIEW"
          : "NO_DELIVERY_CHANNEL_AVAILABLE"
        : undefined,
    );
  }
  return jsonResponse(
    {
      ok: errors === 0 && manualRequired === 0,
      selected: rows.length,
      sent,
      manualRequired,
      errors,
    },
    errors === 0 ? 200 : 207,
  );
};
