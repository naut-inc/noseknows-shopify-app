import { randomUUID } from "node:crypto";
import type { LoaderFunctionArgs } from "react-router";
import { verifyCronRequest } from "../lib/cron-auth.server";
import { unauthenticated } from "../shopify.server";
import db from "../db.server";
import { processPurchaseRecord } from "../lib/purchase-record.server";
import {
  classifyWebhookFailure,
  MAX_WEBHOOK_ATTEMPTS,
  terminalPurchaseStatus,
} from "../lib/webhook-inbox.server";
import type { OrdersPaidPayload } from "./webhooks.orders.paid";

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

type ProcessStatus = "completed" | "ignored" | "needs_manual" | "dead_letter" | "skipped";

async function processInboxRow(rowId: string): Promise<ProcessStatus> {
  const now = new Date();
  const leaseToken = randomUUID();
  const claimed = await db.webhookInbox.updateMany({
    where: {
      id: rowId,
      status: { in: ["pending", "failed", "processing"] },
      attemptCount: { lt: MAX_WEBHOOK_ATTEMPTS },
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
    },
    data: {
      status: "processing",
      leaseToken,
      leaseUntil: new Date(now.getTime() + 10 * 60 * 1000),
      attemptCount: { increment: 1 },
      lastError: null,
    },
  });
  if (claimed.count !== 1) return "skipped";

  const row = await db.webhookInbox.findUnique({ where: { id: rowId } });
  if (!row) return "skipped";
  try {
    if (row.topic === "ORDERS_PAID" || row.topic === "orders/paid") {
      const order = row.payload as unknown as OrdersPaidPayload;
      if (order.customer?.id && order.line_items?.length) {
        const { admin } = await unauthenticated.admin(row.shop);
        const result = await processPurchaseRecord(admin, db, {
          shopifyCustomerId: `gid://shopify/Customer/${order.customer.id}`,
          shopifyOrderId: `gid://shopify/Order/${order.id}`,
          email: order.email ?? "",
          lineItemProductIds: order.line_items.map(
            (item) => `gid://shopify/Product/${item.product_id}`,
          ),
        });
        if (!result.recorded && result.reason !== "already_recorded") {
          const terminalStatus = terminalPurchaseStatus(result.reason);
          if (terminalStatus) {
            await db.paidOrderFact.updateMany({
              where: { shopifyOrderId: `gid://shopify/Order/${order.id}` },
              data: { status: terminalStatus },
            });
            await db.webhookInbox.updateMany({
              where: { id: rowId, leaseToken },
              data: {
                status: terminalStatus,
                leaseToken: null,
                leaseUntil: null,
                completedAt: new Date(),
                lastError: `PURCHASE_NOT_RECORDED:${result.reason}`,
              },
            });
            return terminalStatus;
          }
          throw new Error(`PURCHASE_NOT_RECORDED:${result.reason ?? "unknown"}`);
        }
        await db.paidOrderFact.updateMany({
          where: { shopifyOrderId: `gid://shopify/Order/${order.id}` },
          data: { status: "processed" },
        });
      }
    }
    await db.webhookInbox.updateMany({
      where: { id: rowId, leaseToken },
      data: {
        status: "completed",
        leaseToken: null,
        leaseUntil: null,
        completedAt: new Date(),
      },
    });
    return "completed";
  } catch (error) {
    const terminalStatus = classifyWebhookFailure(error, row.attemptCount);
    if (terminalStatus !== "failed") {
      const reviewDetails = {
        webhookInboxId: row.id,
        topic: row.topic,
        error: error instanceof Error ? error.message : String(error),
      };
      await db.manualReview.upsert({
        where: { eventKey: `webhook:${row.shop}:${row.webhookId}` },
        create: {
          eventKey: `webhook:${row.shop}:${row.webhookId}`,
          kind: terminalStatus === "dead_letter"
            ? "webhook_dead_letter"
            : "webhook_manual_review",
          details: reviewDetails,
        },
        update: { status: "open", resolvedAt: null, details: reviewDetails },
      });
    }
    await db.webhookInbox.updateMany({
      where: { id: rowId, leaseToken },
      data: {
        status: terminalStatus,
        leaseToken: null,
        leaseUntil: null,
        completedAt: terminalStatus === "failed" ? null : new Date(),
        lastError: error instanceof Error ? error.message : String(error),
      },
    });
    if (terminalStatus === "failed") throw error;
    return terminalStatus;
  }
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (!verifyCronRequest(request, "process-webhooks")) {
    return jsonResponse({ ok: false, error: "UNAUTHORIZED" }, 401);
  }
  const terminalized = await db.webhookInbox.updateMany({
    where: {
      status: { in: ["failed", "processing"] },
      attemptCount: { gte: MAX_WEBHOOK_ATTEMPTS },
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
    },
    data: {
      status: "dead_letter",
      leaseToken: null,
      leaseUntil: null,
      completedAt: new Date(),
    },
  });
  if (terminalized.count > 0) {
    const deadRows = await db.webhookInbox.findMany({
      where: { status: "dead_letter", completedAt: { gte: new Date(Date.now() - 60_000) } },
      select: { id: true, shop: true, webhookId: true, topic: true, lastError: true },
    });
    for (const row of deadRows) {
      const reviewDetails = {
        webhookInboxId: row.id,
        topic: row.topic,
        error: row.lastError,
      };
      await db.manualReview.upsert({
        where: { eventKey: `webhook:${row.shop}:${row.webhookId}` },
        create: {
          eventKey: `webhook:${row.shop}:${row.webhookId}`,
          kind: "webhook_dead_letter",
          details: reviewDetails,
        },
        update: { status: "open", resolvedAt: null, details: reviewDetails },
      });
    }
  }
  const rows = await db.webhookInbox.findMany({
    where: {
      status: { in: ["pending", "failed", "processing"] },
      attemptCount: { lt: MAX_WEBHOOK_ATTEMPTS },
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
    },
    orderBy: { receivedAt: "asc" },
    take: 25,
    select: { id: true },
  });
  let completed = 0;
  let ignored = 0;
  let needsManual = 0;
  let deadLetter = terminalized.count;
  let errors = 0;
  for (const row of rows) {
    try {
      const status = await processInboxRow(row.id);
      if (status === "completed") completed++;
      else if (status === "ignored") ignored++;
      else if (status === "needs_manual") needsManual++;
      else if (status === "dead_letter") deadLetter++;
    } catch (error) {
      errors++;
      console.error(`[process-webhooks] ${row.id}:`, error);
    }
  }
  return jsonResponse(
    {
      ok: errors === 0 && needsManual === 0 && deadLetter === 0,
      selected: rows.length,
      completed,
      ignored,
      needsManual,
      deadLetter,
      errors,
    },
    errors === 0 ? 200 : 207,
  );
};
