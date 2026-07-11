/**
 * GET /api/cron/reconcile-pending
 *
 * Revokes purchase rights whose authoritative DB expiry has passed and fills
 * only the slots that were successfully revoked. Designed for Vercel Cron.
 */

import type { LoaderFunctionArgs } from "react-router";
import { verifyCronRequest } from "../lib/cron-auth.server";
import { findExpiredWinners, executeReconcile } from "../lib/reconcile.server";
import db from "../db.server";
import { unauthenticated } from "../shopify.server";
import { cleanupRateLimits } from "../lib/rate-limit.server";
import { fetchCustomerMetafields } from "../lib/lottery-draw.server";
import { syncCustomerLotteryProjection } from "../lib/customer-projection.server";

export const maxDuration = 300;

function jsonResponse(data: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (!verifyCronRequest(request, "reconcile-pending")) {
    return jsonResponse({ ok: false, error: "UNAUTHORIZED" }, 401);
  }

  const now = new Date();
  const staleCutoff = new Date(now.getTime() - 15 * 60 * 1000);

  try {
    // A terminated invocation must not leave an entitlement permanently stuck.
    await db.lotteryApply.updateMany({
      where: { status: "expiring", updatedAt: { lt: staleCutoff } },
      data: { status: "won", lastError: "STALE_EXPIRY_LEASE_RECOVERED" },
    });

    const shopDomain = process.env.SHOP_DOMAIN || "nose-knows.myshopify.com";
    const { admin } = await unauthenticated.admin(shopDomain);

    const legacyRows = await db.lotteryApply.findMany({
      where: {
        status: "won",
        purchaseExpiresAt: null,
        shopifyCustomerId: { not: null },
      },
      orderBy: { updatedAt: "asc" },
      take: 100,
    });
    if (legacyRows.length > 0) {
      const customerIds = legacyRows.flatMap((row) =>
        row.shopifyCustomerId ? [row.shopifyCustomerId] : [],
      );
      const customers = await fetchCustomerMetafields(admin, customerIds);
      for (const row of legacyRows) {
        if (!row.shopifyCustomerId) continue;
        const right = customers
          .get(row.shopifyCustomerId)
          ?.purchaseRights.find((candidate) => candidate.drop_id === row.dropId);
        if (!right) {
          await db.lotteryApply.update({
            where: { id: row.id },
            data: {
              processingAttempts: { increment: 1 },
              lastError: "LEGACY_PURCHASE_RIGHT_NOT_FOUND",
            },
          });
          continue;
        }
        const expiresAt = new Date(right.expires_at);
        if (Number.isNaN(expiresAt.getTime())) {
          await db.lotteryApply.update({
            where: { id: row.id },
            data: {
              processingAttempts: { increment: 1 },
              lastError: "LEGACY_PURCHASE_RIGHT_INVALID_EXPIRY",
            },
          });
          continue;
        }
        const expectedWonAt = new Date(
          expiresAt.getTime() - 24 * 60 * 60 * 1000,
        );
        const draw = row.drawId
          ? null
          : await db.lotteryDraw.findFirst({
              where: {
                dropId: row.dropId,
                drawnAt: { lte: expiresAt },
              },
              orderBy: { drawnAt: "desc" },
            });
        await db.lotteryApply.update({
          where: { id: row.id },
          data: {
            purchaseExpiresAt: expiresAt,
            drawId: row.drawId ?? draw?.id,
            wonAt: row.wonAt ?? draw?.drawnAt ?? expectedWonAt,
            selectionCommittedAt:
              row.selectionCommittedAt ?? row.wonAt ?? draw?.drawnAt ?? expectedWonAt,
            lastError: null,
          },
        });
        await syncCustomerLotteryProjection(
          admin,
          db,
          row.shopifyCustomerId,
        );
      }
    }

    const expired = await findExpiredWinners(db, now);
    const pendingJobs = await db.backfillJob.findMany({
      where: {
        status: {
          in: [
            "pending",
            "failed",
            "processing",
            "revocation_pending",
            "revocation_failed",
            "revocation_processing",
          ],
        },
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      },
      select: { dropId: true },
    });
    const dropIds = [
      ...new Set([
        ...expired.map((winner) => winner.dropId),
        ...pendingJobs.map((job) => job.dropId),
      ]),
    ];
    await cleanupRateLimits(db, 24 * 60 * 60 * 1000);

    const legacyWithoutExpiry = await db.lotteryApply.count({
      where: { status: "won", purchaseExpiresAt: null },
    });

    if (dropIds.length === 0) {
      return jsonResponse(
        {
          ok: true,
          processedDrops: 0,
          expiredCount: 0,
          backfilledCount: 0,
          errors: 0,
          legacyWithoutExpiry,
        },
        200,
      );
    }

    let expiredCount = 0;
    let backfilledCount = 0;
    let notificationsSent = 0;
    let errors = 0;

    for (const dropId of dropIds) {
      const result = await executeReconcile(admin, db, dropId);
      expiredCount += result.expiredCount;
      backfilledCount += result.backfilledCount;
      notificationsSent += result.notificationsSent;
      errors += result.errors;
    }

    return jsonResponse(
      {
        ok: errors === 0,
        processedDrops: dropIds.length,
        expiredCount,
        backfilledCount,
        notificationsSent,
        errors,
        legacyWithoutExpiry,
      },
      errors === 0 ? 200 : 207,
    );
  } catch (error) {
    console.error("[reconcile-pending] Unexpected error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" }, 500);
  }
};
