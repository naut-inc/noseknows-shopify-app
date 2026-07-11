/**
 * Webhook handler for orders/paid topic.
 *
 * 注文確定時に購入記録・Fragment発行・NK_EARLYタグ付与を行う。
 * Transient failures return 500 so Shopify retries the same idempotent order.
 */

import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { Prisma } from "@prisma/client";

/**
 * Webhook payload types (orders/paid の必要フィールドのみ)
 */
interface OrdersPaidPayload {
  id: number;
  email?: string;
  customer?: {
    id: number;
  };
  line_items?: Array<{
    product_id: number;
    variant_id?: number;
  }>;
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);

  console.log(`Received ${topic} webhook for ${shop}`);

  const webhookId = request.headers.get("x-shopify-webhook-id");
  if (!webhookId) {
    return new Response("Missing webhook id", { status: 500 });
  }
  try {
    const order = payload as unknown as OrdersPaidPayload;
    await db.$transaction(async (tx) => {
      const customerId = order.customer?.id
        ? `gid://shopify/Customer/${order.customer.id}`
        : null;
      const productIds = order.line_items?.map(
        (item) => `gid://shopify/Product/${item.product_id}`,
      ) ?? [];
      if (customerId && productIds.length > 0) {
        const applications = await tx.lotteryApply.findMany({
          where: {
            shopifyCustomerId: customerId,
            dropId: { in: productIds },
          },
          select: { id: true },
          orderBy: { id: "asc" },
        });
        for (const application of applications) {
          await tx.$executeRaw(
            Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`application:${application.id}`}))`,
          );
        }
        const sourceIds = applications.map((application) => application.id);
        if (sourceIds.length > 0) {
          const jobs = await tx.backfillJob.findMany({
            where: {
              sourceApplicationId: { in: sourceIds },
              replacementApplicationId: { not: null },
              status: {
                notIn: [
                  "cancelled",
                  "needs_manual",
                  "needs_manual_paid_conflict",
                  "needs_manual_revocation_failure",
                ],
              },
            },
            include: { replacementApplication: true },
          });
          for (const job of jobs) {
            const replacement = job.replacementApplication;
            if (!replacement) continue;
            await tx.$executeRaw(
              Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`application:${replacement.id}`}))`,
            );
            const [replacementPaidFact, replacementPurchase] = await Promise.all([
              replacement.shopifyCustomerId
                ? tx.paidOrderFact.findFirst({
                    where: {
                      shopifyCustomerId: replacement.shopifyCustomerId,
                      productIds: { array_contains: [replacement.dropId] },
                    },
                    select: { id: true },
                  })
                : null,
              replacement.shopifyCustomerId
                ? tx.purchaseRecord.findFirst({
                    where: {
                      shopifyCustomerId: replacement.shopifyCustomerId,
                      dropId: replacement.dropId,
                      status: { in: ["processing", "completed"] },
                    },
                    select: { id: true },
                  })
                : null,
            ]);
            const notificationCommitted = Boolean(
              job.replacementNotificationCommittedAt ||
                ["claimed", "sent", "partially_sent", "manual_required"].includes(
                  job.replacementNotificationState,
                ),
            );
            if (
              replacementPaidFact ||
              replacementPurchase ||
              notificationCommitted ||
              ["purchase_processing", "purchased"].includes(replacement.status)
            ) {
              await tx.backfillJob.update({
                where: { id: job.id },
                data: {
                  status: "needs_manual_paid_conflict",
                  leaseToken: null,
                  leaseUntil: null,
                  lastError: "SOURCE_AND_REPLACEMENT_BOTH_PAID_OR_PROCESSING",
                  replacementNotificationState: "manual_required",
                  replacementNotificationToken: null,
                },
              });
              await tx.manualReview.upsert({
                where: { eventKey: `paid-conflict:backfill:${job.id}` },
                create: {
                  eventKey: `paid-conflict:backfill:${job.id}`,
                  kind: "source_and_replacement_paid",
                  shopifyCustomerId: customerId,
                  shopifyOrderId: `gid://shopify/Order/${order.id}`,
                  dropId: job.dropId,
                  details: {
                    backfillJobId: job.id,
                    replacementApplicationId: replacement.id,
                  },
                },
                update: {},
              });
              continue;
            }
            const queued = await tx.lotteryApply.updateMany({
              where: {
                id: replacement.id,
                status: { in: ["winner_processing", "won"] },
              },
              data: {
                status: "backfill_revocation_pending",
                notificationStatus: "manual_required",
                notificationReadyAt: null,
                lastError: "PAID_FACT_REQUIRES_BACKFILL_REVOCATION",
              },
            });
            if (queued.count !== 1) {
              const fresh = await tx.lotteryApply.findUnique({
                where: { id: replacement.id },
              });
              if (
                fresh &&
                ["purchase_processing", "purchased"].includes(fresh.status)
              ) {
                await tx.backfillJob.update({
                  where: { id: job.id },
                  data: {
                    status: "needs_manual_paid_conflict",
                    leaseToken: null,
                    leaseUntil: null,
                    lastError: "SOURCE_AND_REPLACEMENT_BOTH_PAID_OR_PROCESSING",
                    replacementNotificationState: "manual_required",
                    replacementNotificationToken: null,
                  },
                });
                await tx.manualReview.upsert({
                  where: { eventKey: `paid-conflict:backfill:${job.id}` },
                  create: {
                    eventKey: `paid-conflict:backfill:${job.id}`,
                    kind: "source_and_replacement_paid",
                    shopifyCustomerId: customerId,
                    shopifyOrderId: `gid://shopify/Order/${order.id}`,
                    dropId: job.dropId,
                    details: {
                      backfillJobId: job.id,
                      replacementApplicationId: replacement.id,
                    },
                  },
                  update: {},
                });
                continue;
              }
              if (fresh?.status !== "backfill_revocation_pending") {
                await tx.backfillJob.update({
                  where: { id: job.id },
                  data: {
                    status: "cancelled",
                    leaseToken: null,
                    leaseUntil: null,
                    lastError: "REPLACEMENT_ALREADY_INACTIVE_AT_PAID_FACT",
                    replacementNotificationState: "cancelled",
                    replacementNotificationToken: null,
                  },
                });
                continue;
              }
            }
            await tx.backfillJob.update({
              where: { id: job.id },
              data: {
                status: "revocation_pending",
                leaseToken: null,
                leaseUntil: null,
                lastError: "PAID_FACT_REQUIRES_BACKFILL_REVOCATION",
                replacementNotificationState: "cancelled",
                replacementNotificationToken: null,
              },
            });
          }

          const replacementJobs = await tx.backfillJob.findMany({
            where: {
              replacementApplicationId: { in: sourceIds },
              OR: [
                {
                  status: {
                    in: [
                      "revocation_pending",
                      "revocation_processing",
                      "revocation_failed",
                      "needs_manual_revocation_failure",
                    ],
                  },
                },
                {
                  status: "cancelled",
                  lastError: "REVOKED_BY_PAID_ORDER_FACT",
                },
              ],
            },
          });
          for (const job of replacementJobs) {
            await tx.backfillJob.update({
              where: { id: job.id },
              data: {
                status: "needs_manual_paid_conflict",
                leaseToken: null,
                leaseUntil: null,
                lastError: "REPLACEMENT_PAID_DURING_REVOCATION",
                replacementNotificationState: "manual_required",
                replacementNotificationToken: null,
              },
            });
            await tx.manualReview.upsert({
              where: { eventKey: `paid-conflict:backfill:${job.id}` },
              create: {
                eventKey: `paid-conflict:backfill:${job.id}`,
                kind: "source_and_replacement_paid",
                shopifyCustomerId: customerId,
                shopifyOrderId: `gid://shopify/Order/${order.id}`,
                dropId: job.dropId,
                details: {
                  backfillJobId: job.id,
                  replacementApplicationId: job.replacementApplicationId,
                },
              },
              update: {},
            });
          }
        }
      }
      await tx.webhookInbox.upsert({
        where: { shop_webhookId: { shop, webhookId } },
        create: {
          shop,
          webhookId,
          topic,
          payload: payload as Prisma.InputJsonValue,
        },
        update: {},
      });
      if (customerId && productIds.length > 0) {
        await tx.paidOrderFact.upsert({
          where: { shopifyOrderId: `gid://shopify/Order/${order.id}` },
          create: {
            shop,
            shopifyOrderId: `gid://shopify/Order/${order.id}`,
            shopifyCustomerId: customerId,
            productIds,
          },
          update: {},
        });
      }
    });
  } catch (error) {
    console.error("[webhook:orders/paid] Inbox persistence failed:", error);
    return new Response("Retry webhook persistence", { status: 500 });
  }

  return new Response();
};

export type { OrdersPaidPayload };
