import type { LoaderFunctionArgs } from "react-router";
import { randomUUID } from "node:crypto";
import { verifyCronRequest } from "../lib/cron-auth.server";
import { unauthenticated } from "../shopify.server";
import db from "../db.server";
import {
  createCustomer,
  findCustomerByEmail,
  setWeight,
} from "../lib/customer-upsert.server";
import { syncCustomerLotteryProjection } from "../lib/customer-projection.server";
import { initializeCommerceAndRecordWeightEvent } from "../lib/weight-event.server";
import { syncCustomerCommerceProjection } from "../lib/purchase-record.server";

export const maxDuration = 300;

function jsonResponse(data: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (!verifyCronRequest(request, "process-applications")) {
    return jsonResponse({ ok: false, error: "UNAUTHORIZED" }, 401);
  }
  const now = new Date();
  const rows = await db.lotteryApply.findMany({
    where: {
      OR: [
        { status: "applying" },
        {
          status: "application_processing",
          OR: [
            { applicationLeaseUntil: null },
            { applicationLeaseUntil: { lt: now } },
          ],
        },
      ],
    },
    orderBy: { updatedAt: "asc" },
    take: 25,
  });
  if (rows.length === 0) {
    return jsonResponse({ ok: true, selected: 0, completed: 0, errors: 0 }, 200);
  }

  const shopDomain = process.env.SHOP_DOMAIN ?? "nose-knows.myshopify.com";
  const { admin } = await unauthenticated.admin(shopDomain);
  let completed = 0;
  let errors = 0;
  for (const selectedRow of rows) {
    const leaseToken = randomUUID();
    const claimed = await db.lotteryApply.updateMany({
      where: {
        id: selectedRow.id,
        OR: [
          { status: "applying" },
          {
            status: "application_processing",
            OR: [
              { applicationLeaseUntil: null },
              { applicationLeaseUntil: { lt: now } },
            ],
          },
        ],
      },
      data: {
        status: "application_processing",
        applicationLeaseToken: leaseToken,
        applicationLeaseUntil: new Date(Date.now() + 10 * 60 * 1_000),
        processingAttempts: { increment: 1 },
        lastError: null,
      },
    });
    if (claimed.count !== 1) continue;
    const row = await db.lotteryApply.findUnique({
      where: { id: selectedRow.id },
    });
    if (!row) continue;
    try {
      const customer = await findCustomerByEmail(admin, row.email);
      let customerId = row.shopifyCustomerId ?? customer?.id ?? null;
      let weightTarget = row.weightTarget;
      let weightDelta = row.weightDelta;

      if (row.shopifyCustomerId && !customer && weightTarget === null) {
        throw new Error(`CUSTOMER_STATE_REQUIRED:${row.id}`);
      }

      if (customer?.permanentBan?.value === "true") {
        await db.lotteryApply.updateMany({
          where: {
            id: row.id,
            status: "application_processing",
            applicationLeaseToken: leaseToken,
          },
          data: {
            status: "banned",
            shopifyCustomerId: customer.id,
            applicationLeaseToken: null,
            applicationLeaseUntil: null,
          },
        });
        completed++;
        continue;
      }

      if (!customerId) {
        customerId = await createCustomer(admin, row.email, row.dropId);
        weightTarget = 1;
      } else if (customer && weightTarget === null) {
        const currentWeight = parseInt(customer.weight?.value ?? "0", 10) || 0;
        let applies: unknown = [];
        try {
          applies = customer.metafield?.value
            ? JSON.parse(customer.metafield.value)
            : [];
        } catch {
          applies = [];
        }
        if (!Array.isArray(applies) || applies.length === 0) {
          weightDelta = customer.tags.includes("NK_WAITLIST") ? 2 : 1;
          weightTarget = currentWeight + weightDelta;
        }
      }

      const existingCustomerDrop = await db.lotteryApply.findUnique({
        where: {
          shopifyCustomerId_dropId: {
            shopifyCustomerId: customerId,
            dropId: row.dropId,
          },
        },
      });
      if (existingCustomerDrop && existingCustomerDrop.id !== row.id) {
        await db.lotteryApply.deleteMany({
          where: {
            id: row.id,
            status: "application_processing",
            applicationLeaseToken: leaseToken,
          },
        });
        completed++;
        continue;
      }

      const persisted = await db.lotteryApply.updateMany({
        where: {
          id: row.id,
          status: "application_processing",
          applicationLeaseToken: leaseToken,
        },
        data: {
          shopifyCustomerId: customerId,
          weightTarget,
          weightDelta,
          lastError: null,
        },
      });
      if (persisted.count !== 1) {
        throw new Error(`APPLICATION_LEASE_LOST:${row.id}`);
      }
      if (weightTarget !== null) {
        if (weightDelta) {
          await initializeCommerceAndRecordWeightEvent(db, {
            eventKey: `application:${row.id}:initial`,
            shopifyCustomerId: customerId,
            delta: weightDelta,
            kind: "initial_application",
            observedShopifyWeight: weightTarget - weightDelta,
          });
          await syncCustomerCommerceProjection(admin, db, customerId);
        } else {
          await setWeight(admin, customerId, weightTarget);
        }
      }
      await syncCustomerLotteryProjection(admin, db, customerId);
      const finalized = await db.lotteryApply.updateMany({
        where: {
          id: row.id,
          status: "application_processing",
          applicationLeaseToken: leaseToken,
        },
        data: {
          status: "pending",
          applicationLeaseToken: null,
          applicationLeaseUntil: null,
          lastError: null,
        },
      });
      if (finalized.count !== 1) {
        throw new Error(`APPLICATION_LEASE_LOST:${row.id}`);
      }
      completed++;
    } catch (error) {
      errors++;
      await db.lotteryApply.updateMany({
        where: {
          id: row.id,
          status: "application_processing",
          applicationLeaseToken: leaseToken,
        },
        data: {
          status: "applying",
          applicationLeaseToken: null,
          applicationLeaseUntil: null,
          lastError: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }
  return jsonResponse(
    { ok: errors === 0, selected: rows.length, completed, errors },
    errors === 0 ? 200 : 207,
  );
};
