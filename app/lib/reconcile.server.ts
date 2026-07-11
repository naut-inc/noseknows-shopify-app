/**
 * Reconciliation logic for the NOSE KNOWS lottery system.
 *
 * Handles expiration of unpurchased winning slots (24h deadline)
 * and backfill of vacated slots from the loser pool.
 */

import { Prisma, type PrismaClient } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import type { AdminGraphQL } from "./types.server";
import { processInBatches } from "./batch-processor.server";
import {
  fetchCustomerMetafields,
  selectWinners,
  updateWinnerInShopify,
  type EnrichedApplicant,
} from "./lottery-draw.server";
import { syncCustomerLotteryProjection } from "./customer-projection.server";
import { shopifyGraphql, throwOnUserErrors } from "./shopify-graphql.server";
import { PURCHASE_RIGHT_HOURS } from "./purchase-right.server";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Result summary of a reconcile run */
export interface ReconcileResult {
  expiredCount: number;
  backfilledCount: number;
  notificationsSent: number;
  errors: number;
}

/** A winner whose purchase window has expired */
export interface ExpiredWinner {
  applyId: string;
  shopifyCustomerId: string;
  email: string;
  dropId: string;
  drawId: string;
  purchaseExpiresAt: Date;
}

const PAID_WEBHOOK_GRACE_MS =
  (Number(process.env.PAID_WEBHOOK_GRACE_MINUTES) || 10) * 60 * 1_000;
const MAX_BACKFILL_ATTEMPTS = 8;

// ---------------------------------------------------------------------------
// findExpiredWinners - 未購入の当選者を特定
// ---------------------------------------------------------------------------

/**
 * Find winners who have not purchased within 24 hours of the draw.
 *
 * @param db - Prisma client instance
 * @param now - Current timestamp (injectable for testing)
 * @returns Array of expired winner records
 */
export async function findExpiredWinners(
  db: PrismaClient,
  now: Date,
  dropId?: string,
): Promise<ExpiredWinner[]> {
  // 応募ごとに保存した期限を使う。Drop全体のdrawnAtでは、複数日抽選の
  // 後続当選者を24時間より前に失効させてしまうため使用しない。
  const wonApplies = await db.lotteryApply.findMany({
    where: {
      ...(dropId ? { dropId } : {}),
      status: "won",
      purchaseExpiresAt: { lte: now },
      shopifyCustomerId: { not: null },
    },
  });

  if (wonApplies.length === 0) return [];

  // 購入済み判定は customer + drop の複合キーで行う。他Dropを購入した
  // だけの顧客まで失効対象外にしない。
  const customerIds = wonApplies.flatMap((a) =>
    a.shopifyCustomerId ? [a.shopifyCustomerId] : [],
  );
  const [purchaseRecords, paidFacts] = await Promise.all([
    db.purchaseRecord.findMany({
        where: {
          status: "completed",
          shopifyCustomerId: { in: customerIds },
          dropId: { in: [...new Set(wonApplies.map((a) => a.dropId))] },
        },
        select: { shopifyCustomerId: true, dropId: true },
      }),
    db.paidOrderFact.findMany({
      where: { shopifyCustomerId: { in: customerIds } },
      select: { shopifyCustomerId: true, productIds: true },
    }),
  ]);
  const purchasedKeys = new Set(
    purchaseRecords.map((r) => `${r.shopifyCustomerId}:${r.dropId}`),
  );
  for (const fact of paidFacts) {
    if (!Array.isArray(fact.productIds)) continue;
    for (const productId of fact.productIds) {
      if (typeof productId === "string") {
        purchasedKeys.add(`${fact.shopifyCustomerId}:${productId}`);
      }
    }
  }

  return wonApplies
    .filter(
      (a): a is typeof a & {
        shopifyCustomerId: string;
        drawId: string;
        purchaseExpiresAt: Date;
      } =>
        Boolean(a.shopifyCustomerId && a.drawId && a.purchaseExpiresAt) &&
        !purchasedKeys.has(`${a.shopifyCustomerId}:${a.dropId}`),
    )
    .map((a) => ({
      applyId: a.id,
      shopifyCustomerId: a.shopifyCustomerId,
      email: a.email,
      dropId: a.dropId,
      drawId: a.drawId,
      purchaseExpiresAt: a.purchaseExpiresAt,
    }));
}

// ---------------------------------------------------------------------------
// expireWinner - 個別の失効処理
// ---------------------------------------------------------------------------

/**
 * Expire a single winner: revoke purchase right, apply penalty, update status.
 *
 * @param admin - Shopify Admin GraphQL client
 * @param db - Prisma client instance
 * @param expired - The expired winner record
 * @param now - Current timestamp
 */
export async function expireWinner(
  admin: AdminGraphQL,
  db: PrismaClient,
  expired: ExpiredWinner,
  now: Date,
): Promise<boolean> {
  const claimed = await db.$transaction(async (tx) => {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`application:${expired.applyId}`}))`,
    );
    const paid = await tx.paidOrderFact.findFirst({
      where: {
        shopifyCustomerId: expired.shopifyCustomerId,
        productIds: { array_contains: [expired.dropId] },
      },
      select: { id: true },
    });
    if (paid) return false;
    const row = await tx.lotteryApply.updateMany({
      where: { id: expired.applyId, status: "won" },
      data: {
        status: "expiring",
        processingAttempts: { increment: 1 },
        lastError: null,
      },
    });
    return row.count === 1;
  });
  if (!claimed) return false;

  try {
  // 1. Shopifyから顧客のlottery_appliesを取得
  const metafieldMap = await fetchCustomerMetafields(admin, [
    expired.shopifyCustomerId,
  ]);
  const meta = metafieldMap.get(expired.shopifyCustomerId);
  if (!meta) {
    throw new Error(
      `Customer ${expired.shopifyCustomerId} not found during expiration`,
    );
  }

  // WebhookのDB反映が遅れていてもShopify上で購入済みなら失効させない。
  const alreadyPurchased =
    meta.purchasedDropIds.includes(expired.dropId) ||
    meta.lotteryApplies.some(
      (entry) =>
        entry.drop_id === expired.dropId && entry.status === "purchased",
    );
  if (alreadyPurchased) {
    await db.lotteryApply.update({
      where: { id: expired.applyId },
      data: {
        status: "purchased",
        purchaseExpiresAt: null,
        notificationStatus: null,
        lastError: null,
      },
    });
    return false;
  }

  // penalty_until: 1年後
  const penaltyUntil = new Date(
    now.getTime() + 365 * 24 * 60 * 60 * 1000,
  ).toISOString();

  const data = await shopifyGraphql<{
    metafieldsSet: { userErrors: Array<{ field?: string[]; message?: string }> };
  }>(
    admin,
    `#graphql
      mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          userErrors {
            field
            message
          }
        }
      }`,
    {
      metafields: [{
        ownerId: expired.shopifyCustomerId,
        namespace: "nkf",
        key: "penalty_until",
        value: penaltyUntil,
        type: "date_time",
      }],
    },
  );
  throwOnUserErrors("metafieldsSet(penalty)", data.metafieldsSet.userErrors);

  // expiring is excluded from active entitlements, while other Drop rights
  // remain projected. The vacancy is committed with the expiration.
  await syncCustomerLotteryProjection(admin, db, expired.shopifyCustomerId, now);
  const finalized = await db.$transaction(async (tx) => {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`application:${expired.applyId}`}))`,
    );
    const paid = await tx.paidOrderFact.findFirst({
      where: {
        shopifyCustomerId: expired.shopifyCustomerId,
        productIds: { array_contains: [expired.dropId] },
      },
      select: { id: true },
    });
    if (paid) {
      throw new Error("PAID_FACT_DETECTED_DURING_EXPIRY");
    }
    const expiration = await tx.lotteryApply.updateMany({
      where: { id: expired.applyId, status: "expiring" },
      data: {
        status: "expired",
        notificationStatus: null,
        lastError: null,
      },
    });
    if (expiration.count !== 1) return false;
    await tx.backfillJob.upsert({
      where: { sourceApplicationId: expired.applyId },
      create: {
        sourceApplicationId: expired.applyId,
        drawId: expired.drawId,
        dropId: expired.dropId,
      },
      update: {},
    });
    return true;
  });
  if (!finalized) {
    throw new Error("EXPIRY_FINALIZE_STATE_CONFLICT");
  }
  return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db.lotteryApply.updateMany({
      where: { id: expired.applyId, status: "expiring" },
      data: { status: "won", lastError: message },
    });
    const otherPenaltySources = await db.lotteryApply.count({
      where: {
        shopifyCustomerId: expired.shopifyCustomerId,
        id: { not: expired.applyId },
        status: { in: ["expiring", "expired"] },
      },
    });
    if (otherPenaltySources === 0) {
      await shopifyGraphql<{
        metafieldsDelete: {
          userErrors: Array<{ field?: string[]; message?: string }>;
        };
      }>(
        admin,
        `#graphql
          mutation rollbackExpiryPenalty($metafields: [MetafieldIdentifierInput!]!) {
            metafieldsDelete(metafields: $metafields) {
              userErrors { field message }
            }
          }`,
        {
          metafields: [{
            ownerId: expired.shopifyCustomerId,
            namespace: "nkf",
            key: "penalty_until",
          }],
        },
      ).then((data) =>
        throwOnUserErrors(
          "metafieldsDelete(expiry rollback)",
          data.metafieldsDelete.userErrors,
        ),
      ).catch((rollbackError) => {
        console.error("[reconcile] Failed to roll back penalty:", rollbackError);
      });
    }
    await syncCustomerLotteryProjection(
      admin,
      db,
      expired.shopifyCustomerId,
      now,
    ).catch(() => undefined);
    throw error;
  }
}

/** Resume one durable vacancy without selecting a second replacement on retry. */
export async function runBackfillJob(
  admin: AdminGraphQL,
  db: PrismaClient,
  jobId: string,
): Promise<{
  count: number;
  notificationsSent: number;
  notificationsFailed: number;
}> {
  const now = new Date();
  const leaseToken = randomUUID();
  const claimed = await db.backfillJob.updateMany({
    where: {
      id: jobId,
      status: { in: ["pending", "processing", "failed"] },
      attemptCount: { lt: MAX_BACKFILL_ATTEMPTS },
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
  if (claimed.count === 0) {
    const exhausted = await db.backfillJob.findUnique({
      where: { id: jobId },
      select: {
        attemptCount: true,
        status: true,
        leaseUntil: true,
        dropId: true,
        sourceApplicationId: true,
      },
    });
    if (
      exhausted &&
      exhausted.attemptCount >= MAX_BACKFILL_ATTEMPTS &&
      ["processing", "failed"].includes(exhausted.status) &&
      (!exhausted.leaseUntil || exhausted.leaseUntil < now)
    ) {
      await db.$transaction(async (tx) => {
        const escalated = await tx.backfillJob.updateMany({
          where: {
            id: jobId,
            attemptCount: { gte: MAX_BACKFILL_ATTEMPTS },
            status: { in: ["processing", "failed"] },
            OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
          },
          data: {
            status: "needs_manual",
            leaseToken: null,
            leaseUntil: null,
            lastError: "BACKFILL_ATTEMPTS_EXHAUSTED",
          },
        });
        if (escalated.count !== 1) return;
        await tx.manualReview.upsert({
          where: { eventKey: `backfill:${jobId}` },
          create: {
            eventKey: `backfill:${jobId}`,
            kind: "backfill_attempts_exhausted",
            dropId: exhausted.dropId,
            details: {
              backfillJobId: jobId,
              sourceApplicationId: exhausted.sourceApplicationId,
            },
          },
          update: {},
        });
      });
    }
    return { count: 0, notificationsSent: 0, notificationsFailed: 0 };
  }

  const renewLease = async () => {
    const renewed = await db.backfillJob.updateMany({
      where: { id: jobId, status: "processing", leaseToken },
      data: { leaseUntil: new Date(Date.now() + 10 * 60 * 1000) },
    });
    if (renewed.count !== 1) {
      throw new Error(`BACKFILL_LEASE_LOST:${jobId}`);
    }
  };

  const seededRandom = (seed: string) => {
    let counter = 0;
    return () => {
      const digest = createHash("sha256")
        .update(`${seed}:${counter++}`)
        .digest();
      return digest.readUInt32BE(0) / 0x100000000;
    };
  };

  try {
    await renewLease();
    let job = await db.backfillJob.findUnique({ where: { id: jobId } });
    if (!job) throw new Error(`Backfill job ${jobId} disappeared`);
    if (job.createdAt > new Date(now.getTime() - PAID_WEBHOOK_GRACE_MS)) {
      await db.backfillJob.updateMany({
        where: { id: jobId, leaseToken },
        data: { status: "pending", leaseToken: null, leaseUntil: null },
      });
      return { count: 0, notificationsSent: 0, notificationsFailed: 0 };
    }

    const sourceStillVacant = await db.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`application:${job!.sourceApplicationId}`}))`,
      );
      const source = await tx.lotteryApply.findUnique({
        where: { id: job!.sourceApplicationId },
      });
      if (!source || source.status !== "expired") return false;
      const paid = source.shopifyCustomerId
        ? await tx.paidOrderFact.findFirst({
            where: {
              shopifyCustomerId: source.shopifyCustomerId,
              productIds: { array_contains: [source.dropId] },
            },
            select: { id: true },
          })
        : null;
      return !paid;
    });
    if (!sourceStillVacant) {
      await db.backfillJob.updateMany({
        where: { id: jobId, leaseToken },
        data: {
          status: "cancelled",
          leaseToken: null,
          leaseUntil: null,
          completedAt: new Date(),
          lastError: "CANCELLED_BY_PAID_ORDER_FACT",
        },
      });
      return { count: 0, notificationsSent: 0, notificationsFailed: 0 };
    }

    let replacement = job.replacementApplicationId
      ? await db.lotteryApply.findUnique({
          where: { id: job.replacementApplicationId },
        })
      : null;

    if (!replacement) {
      const pool = await db.lotteryApply.findMany({
        where: {
          dropId: job.dropId,
          status: { in: ["pending", "lost"] },
          shopifyCustomerId: { not: null },
          backfillReplacement: null,
        },
      });
      const ids = [
        ...new Set(
          pool.flatMap((row) =>
            row.shopifyCustomerId ? [row.shopifyCustomerId] : [],
          ),
        ),
      ];
      const meta = await fetchCustomerMetafields(admin, ids);
      const eligible: EnrichedApplicant[] = pool.flatMap((row) => {
        if (!row.shopifyCustomerId) return [];
        const customer = meta.get(row.shopifyCustomerId);
        if (
          !customer ||
          customer.permanentBan ||
          (customer.penaltyUntil && new Date(customer.penaltyUntil) > now)
        ) {
          return [];
        }
        return [{
          dbId: row.id,
          shopifyCustomerId: row.shopifyCustomerId,
          email: row.email,
          dropId: row.dropId,
          weight: customer.weight,
          tags: customer.tags,
          lotteryApplies: customer.lotteryApplies,
          permanentBan: false,
          state: customer.state,
        }];
      });

      const stableEligible = [...eligible].sort((a, b) =>
        a.dbId.localeCompare(b.dbId),
      );
      const snapshotHash = createHash("sha256")
        .update(JSON.stringify({
          algorithm: "weighted-v2-backfill",
          jobId,
          dropId: job.dropId,
          sourceApplicationId: job.sourceApplicationId,
          candidates: stableEligible.map((candidate) => ({
            id: candidate.dbId,
            weight: candidate.weight,
          })),
        }))
        .digest("hex");
      if (
        job.eligibleSnapshotHash &&
        job.eligibleSnapshotHash !== snapshotHash
      ) {
        throw new Error(`BACKFILL_ELIGIBLE_SNAPSHOT_CHANGED:${jobId}`);
      }
      const seed = job.randomSeed ?? randomUUID();
      const selected = selectWinners(stableEligible, 1, seededRandom(seed))[0];
      if (!selected) {
        await db.backfillJob.updateMany({
          where: { id: jobId, leaseToken },
          data: {
            status: "no_candidate",
            leaseToken: null,
            leaseUntil: null,
            completedAt: new Date(),
          },
        });
        return { count: 0, notificationsSent: 0, notificationsFailed: 0 };
      }

      const wonAt = new Date();
      const purchaseExpiresAt = new Date(
        wonAt.getTime() + PURCHASE_RIGHT_HOURS * 60 * 60 * 1000,
      );
      const fixed = await db.$transaction(async (tx) => {
        await tx.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`application:${job!.sourceApplicationId}`}))`,
        );
        const source = await tx.lotteryApply.findUnique({
          where: { id: job!.sourceApplicationId },
        });
        const paid = source?.shopifyCustomerId
          ? await tx.paidOrderFact.findFirst({
              where: {
                shopifyCustomerId: source.shopifyCustomerId,
                productIds: { array_contains: [source.dropId] },
              },
              select: { id: true },
            })
          : null;
        if (!source || source.status !== "expired" || paid) {
          return "source_invalid" as const;
        }
        const candidate = await tx.lotteryApply.updateMany({
          where: { id: selected.dbId, status: { in: ["pending", "lost"] } },
          data: {
            status: "winner_processing",
            drawId: job!.drawId,
            wonAt,
            purchaseExpiresAt,
            processingAttempts: { increment: 1 },
            lastError: null,
          },
        });
        if (candidate.count !== 1) return "candidate_conflict" as const;
        const locked = await tx.backfillJob.updateMany({
          where: {
            id: jobId,
            leaseToken,
            status: "processing",
            replacementApplicationId: null,
          },
          data: {
            replacementApplicationId: selected.dbId,
            randomSeed: seed,
            eligibleSnapshotHash: snapshotHash,
          },
        });
        if (locked.count !== 1) throw new Error("Backfill lease was lost");
        return "fixed" as const;
      });
      if (fixed === "source_invalid") {
        await db.backfillJob.updateMany({
          where: { id: jobId, leaseToken },
          data: {
            status: "cancelled",
            leaseToken: null,
            leaseUntil: null,
            completedAt: new Date(),
            lastError: "CANCELLED_BY_PAID_ORDER_FACT_DURING_PIN",
          },
        });
        return { count: 0, notificationsSent: 0, notificationsFailed: 0 };
      }
      if (fixed === "candidate_conflict") {
        throw new Error("Backfill candidate was claimed concurrently");
      }
      replacement = await db.lotteryApply.findUnique({
        where: { id: selected.dbId },
      });
      job = await db.backfillJob.findUnique({ where: { id: jobId } });
    }

    if (!replacement?.shopifyCustomerId || !replacement.purchaseExpiresAt) {
      throw new Error(`Backfill job ${jobId} has an incomplete replacement`);
    }
    const customerMap = await fetchCustomerMetafields(admin, [
      replacement.shopifyCustomerId,
    ]);
    const customer = customerMap.get(replacement.shopifyCustomerId);
    if (!customer) {
      throw new Error(`Backfill customer ${replacement.shopifyCustomerId} not found`);
    }
    const winner: EnrichedApplicant = {
      dbId: replacement.id,
      shopifyCustomerId: replacement.shopifyCustomerId,
      email: replacement.email,
      dropId: replacement.dropId,
      weight: customer.weight,
      tags: customer.tags,
      lotteryApplies: customer.lotteryApplies,
      permanentBan: customer.permanentBan,
      state: customer.state,
    };

    await renewLease();
    await updateWinnerInShopify(
      admin,
      db,
      winner,
      replacement.purchaseExpiresAt,
    );
    await renewLease();
    const replacementCommitted = await db.$transaction(async (tx) => {
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`application:${job!.sourceApplicationId}`}))`,
      );
      const source = await tx.lotteryApply.findUnique({
        where: { id: job!.sourceApplicationId },
      });
      const paid = source?.shopifyCustomerId
        ? await tx.paidOrderFact.findFirst({
            where: {
              shopifyCustomerId: source.shopifyCustomerId,
              productIds: { array_contains: [source.dropId] },
            },
            select: { id: true },
          })
        : null;
      if (!source || source.status !== "expired" || paid) {
        await tx.lotteryApply.updateMany({
          where: { id: replacement!.id, status: "winner_processing" },
          data: {
            status: "lost",
            purchaseExpiresAt: null,
            notificationStatus: "manual_required",
            lastError: "BACKFILL_REVOKED_BY_PAID_ORDER_FACT",
          },
        });
        await tx.backfillJob.updateMany({
          where: { id: jobId, status: "processing", leaseToken },
          data: {
            status: "cancelled",
            leaseToken: null,
            leaseUntil: null,
            completedAt: new Date(),
            lastError: "CANCELLED_BY_PAID_ORDER_FACT_AFTER_SHOPIFY",
          },
        });
        return false;
      }
      const fenced = await tx.backfillJob.updateMany({
        where: { id: jobId, status: "processing", leaseToken },
        data: {
          status: "completed",
          leaseToken: null,
          leaseUntil: null,
          completedAt: new Date(),
          lastError: null,
          replacementNotificationState: "pending",
          replacementNotificationToken: null,
        },
      });
      if (fenced.count !== 1) {
        throw new Error(`BACKFILL_LEASE_LOST_AFTER_SHOPIFY:${jobId}`);
      }
      const committed = await tx.lotteryApply.updateMany({
        where: { id: replacement!.id, status: "winner_processing" },
        data: {
          status: "won",
          notificationStatus: "pending",
          notificationReadyAt: new Date(Date.now() + 5 * 60 * 1_000),
          lastError: null,
        },
      });
      if (committed.count !== 1) {
        throw new Error(`BACKFILL_REPLACEMENT_STATE_CONFLICT:${replacement!.id}`);
      }
      return true;
    });
    if (!replacementCommitted) {
      await syncCustomerLotteryProjection(
        admin,
        db,
        replacement.shopifyCustomerId,
      );
      return { count: 0, notificationsSent: 0, notificationsFailed: 0 };
    }

    // Notification is intentionally deferred to process-notifications. The
    // delay lets a just-arrived paid fact revoke this replacement before any
    // winner message is sent.
    return { count: 1, notificationsSent: 0, notificationsFailed: 0 };
  } catch (error) {
    const current = await db.backfillJob.findUnique({
      where: { id: jobId },
      select: { attemptCount: true, dropId: true, sourceApplicationId: true },
    });
    const needsManual =
      (current?.attemptCount ?? 0) >= MAX_BACKFILL_ATTEMPTS;
    await db.$transaction(async (tx) => {
      const updated = await tx.backfillJob.updateMany({
        where: { id: jobId, leaseToken },
        data: {
          status: needsManual ? "needs_manual" : "failed",
          leaseToken: null,
          leaseUntil: null,
          lastError: error instanceof Error ? error.message : String(error),
        },
      });
      if (!needsManual || updated.count !== 1) return;
      await tx.manualReview.upsert({
        where: { eventKey: `backfill:${jobId}` },
        create: {
          eventKey: `backfill:${jobId}`,
          kind: "backfill_attempts_exhausted",
          dropId: current?.dropId,
          details: {
            backfillJobId: jobId,
            sourceApplicationId: current?.sourceApplicationId,
            error: error instanceof Error ? error.message : String(error),
          },
        },
        update: {},
      });
    });
    throw error;
  }
}

/** Remove a replacement entitlement durably after the source paid fact arrives. */
async function guardReplacementUnpaid(
  tx: Prisma.TransactionClient,
  input: {
    jobId: string;
    leaseToken: string;
    sourceApplicationId: string;
    replacement: {
      id: string;
      shopifyCustomerId: string;
      dropId: string;
    };
  },
): Promise<boolean> {
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`application:${input.sourceApplicationId}`}))`,
  );
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`application:${input.replacement.id}`}))`,
  );
  const [fact, purchase] = await Promise.all([
    tx.paidOrderFact.findFirst({
      where: {
        shopifyCustomerId: input.replacement.shopifyCustomerId,
        productIds: { array_contains: [input.replacement.dropId] },
      },
      select: { shopifyOrderId: true },
    }),
    tx.purchaseRecord.findFirst({
      where: {
        shopifyCustomerId: input.replacement.shopifyCustomerId,
        dropId: input.replacement.dropId,
        status: { in: ["processing", "completed"] },
      },
      select: { shopifyOrderId: true },
    }),
  ]);
  const paidOrderId = fact?.shopifyOrderId ?? purchase?.shopifyOrderId;
  if (!paidOrderId) return true;

  await tx.backfillJob.updateMany({
    where: {
      id: input.jobId,
      status: "revocation_processing",
      leaseToken: input.leaseToken,
    },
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
    where: { eventKey: `paid-conflict:backfill:${input.jobId}` },
    create: {
      eventKey: `paid-conflict:backfill:${input.jobId}`,
      kind: "source_and_replacement_paid",
      shopifyCustomerId: input.replacement.shopifyCustomerId,
      shopifyOrderId: paidOrderId,
      dropId: input.replacement.dropId,
      details: {
        backfillJobId: input.jobId,
        replacementApplicationId: input.replacement.id,
      },
    },
    update: {},
  });
  return false;
}

export async function processBackfillRevocation(
  admin: AdminGraphQL,
  db: PrismaClient,
  jobId: string,
): Promise<boolean> {
  const now = new Date();
  const leaseToken = randomUUID();
  const claimed = await db.backfillJob.updateMany({
    where: {
      id: jobId,
      status: {
        in: ["revocation_pending", "revocation_failed", "revocation_processing"],
      },
      revocationAttemptCount: { lt: MAX_BACKFILL_ATTEMPTS },
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
    },
    data: {
      status: "revocation_processing",
      leaseToken,
      leaseUntil: new Date(now.getTime() + 10 * 60 * 1_000),
      revocationAttemptCount: { increment: 1 },
    },
  });
  if (claimed.count !== 1) {
    const exhausted = await db.backfillJob.findUnique({
      where: { id: jobId },
      select: {
        revocationAttemptCount: true,
        status: true,
        leaseUntil: true,
        dropId: true,
        sourceApplicationId: true,
        replacementApplicationId: true,
      },
    });
    if (
      exhausted &&
      exhausted.revocationAttemptCount >= MAX_BACKFILL_ATTEMPTS &&
      ["revocation_pending", "revocation_failed", "revocation_processing"].includes(
        exhausted.status,
      ) &&
      (!exhausted.leaseUntil || exhausted.leaseUntil < now)
    ) {
      await db.$transaction(async (tx) => {
        const escalated = await tx.backfillJob.updateMany({
          where: {
            id: jobId,
            revocationAttemptCount: { gte: MAX_BACKFILL_ATTEMPTS },
            status: {
              in: [
                "revocation_pending",
                "revocation_failed",
                "revocation_processing",
              ],
            },
            OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
          },
          data: {
            status: "needs_manual_revocation_failure",
            leaseToken: null,
            leaseUntil: null,
            lastError: "BACKFILL_REVOCATION_ATTEMPTS_EXHAUSTED",
            replacementNotificationState: "manual_required",
            replacementNotificationToken: null,
          },
        });
        if (escalated.count !== 1) return;
        await tx.manualReview.upsert({
          where: { eventKey: `backfill-revocation:${jobId}` },
          create: {
            eventKey: `backfill-revocation:${jobId}`,
            kind: "backfill_revocation_attempts_exhausted",
            dropId: exhausted.dropId,
            details: {
              backfillJobId: jobId,
              sourceApplicationId: exhausted.sourceApplicationId,
              replacementApplicationId: exhausted.replacementApplicationId,
            },
          },
          update: {},
        });
      });
    }
    return false;
  }

  try {
    const job = await db.backfillJob.findUnique({
      where: { id: jobId },
      include: { replacementApplication: true },
    });
    if (!job?.replacementApplication) {
      throw new Error(`Backfill revocation ${jobId} has no replacement customer`);
    }
    const replacement = job.replacementApplication;
    const replacementCustomerId = replacement.shopifyCustomerId;
    if (!replacementCustomerId) {
      throw new Error(`Backfill revocation ${jobId} has no replacement customer`);
    }
    const unpaidBeforeProjection = await db.$transaction((tx) =>
      guardReplacementUnpaid(tx, {
        jobId,
        leaseToken,
        sourceApplicationId: job.sourceApplicationId,
        replacement: {
          id: replacement.id,
          shopifyCustomerId: replacementCustomerId,
          dropId: replacement.dropId,
        },
      }),
    );
    if (!unpaidBeforeProjection) return false;
    await syncCustomerLotteryProjection(
      admin,
      db,
      replacementCustomerId,
    );
    const finalized = await db.$transaction(async (tx) => {
      const unpaid = await guardReplacementUnpaid(tx, {
        jobId,
        leaseToken,
        sourceApplicationId: job.sourceApplicationId,
        replacement: {
          id: replacement.id,
          shopifyCustomerId: replacementCustomerId,
          dropId: replacement.dropId,
        },
      });
      if (!unpaid) return false;
      const fenced = await tx.backfillJob.updateMany({
        where: { id: jobId, status: "revocation_processing", leaseToken },
        data: {
          status: "cancelled",
          leaseToken: null,
          leaseUntil: null,
          completedAt: new Date(),
          lastError: "REVOKED_BY_PAID_ORDER_FACT",
          replacementNotificationState: "cancelled",
          replacementNotificationToken: null,
        },
      });
      if (fenced.count !== 1) {
        throw new Error(`BACKFILL_REVOCATION_LEASE_LOST:${jobId}`);
      }
      await tx.lotteryApply.updateMany({
        where: {
          id: replacement.id,
          status: "backfill_revocation_pending",
        },
        data: {
          status: "lost",
          purchaseExpiresAt: null,
          notificationStatus: "manual_required",
          notificationReadyAt: null,
          lastError: "BACKFILL_REVOKED_BY_PAID_ORDER_FACT",
        },
      });
      return true;
    });
    return finalized;
  } catch (error) {
    const current = await db.backfillJob.findUnique({
      where: { id: jobId },
      select: {
        revocationAttemptCount: true,
        dropId: true,
        sourceApplicationId: true,
        replacementApplicationId: true,
      },
    });
    const needsManual =
      (current?.revocationAttemptCount ?? 0) >= MAX_BACKFILL_ATTEMPTS;
    await db.$transaction(async (tx) => {
      const updated = await tx.backfillJob.updateMany({
        where: { id: jobId, leaseToken },
        data: {
          status: needsManual
            ? "needs_manual_revocation_failure"
            : "revocation_failed",
          leaseToken: null,
          leaseUntil: null,
          lastError: error instanceof Error ? error.message : String(error),
          ...(needsManual
            ? {
                replacementNotificationState: "manual_required",
                replacementNotificationToken: null,
              }
            : {}),
        },
      });
      if (!needsManual || updated.count !== 1) return;
      await tx.manualReview.upsert({
        where: { eventKey: `backfill-revocation:${jobId}` },
        create: {
          eventKey: `backfill-revocation:${jobId}`,
          kind: "backfill_revocation_attempts_exhausted",
          dropId: current?.dropId,
          details: {
            backfillJobId: jobId,
            sourceApplicationId: current?.sourceApplicationId,
            replacementApplicationId: current?.replacementApplicationId,
            error: error instanceof Error ? error.message : String(error),
          },
        },
        update: {},
      });
    });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// executeReconcile - Orchestrator
// ---------------------------------------------------------------------------

/**
 * Execute the full reconciliation process for a given drop.
 *
 * 1. Find expired winners (won but not purchased within 24h)
 * 2. Process each expiration (revoke rights, apply penalty)
 * 3. Backfill vacated slots from loser pool
 *
 * @param admin - Shopify Admin GraphQL client
 * @param db - Prisma client instance
 * @param dropId - Product GID of the drop
 * @returns Summary of reconcile results
 */
export async function executeReconcile(
  admin: AdminGraphQL,
  db: PrismaClient,
  dropId: string,
): Promise<ReconcileResult> {
  const now = new Date();
  const result: ReconcileResult = {
    expiredCount: 0,
    backfilledCount: 0,
    notificationsSent: 0,
    errors: 0,
  };

  // All reconcile entrypoints recover an invocation that died after claiming
  // an expiry. The 15-minute threshold exceeds the 5-minute function limit.
  await db.lotteryApply.updateMany({
    where: {
      dropId,
      status: "expiring",
      updatedAt: { lt: new Date(now.getTime() - 15 * 60 * 1_000) },
    },
    data: {
      status: "won",
      lastError: "STALE_EXPIRY_LEASE_RECOVERED",
    },
  });

  const revocations = await db.backfillJob.findMany({
    where: {
      dropId,
      status: {
        in: ["revocation_pending", "revocation_failed", "revocation_processing"],
      },
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
    },
    select: { id: true },
  });
  for (const revocation of revocations) {
    try {
      await processBackfillRevocation(admin, db, revocation.id);
    } catch (error) {
      console.error(`[reconcile] Backfill revocation ${revocation.id} failed:`, error);
      result.errors++;
    }
  }

  // 1. 失効対象の特定
  const expired = await findExpiredWinners(db, now, dropId);

  // 2. 各失効者に失効処理を実行（個別エラーで停止しない）
  const expireResults = expired.length > 0
    ? await processInBatches(
        expired,
        5,
        (winner) => expireWinner(admin, db, winner, now),
        500,
      )
    : [];

  for (const r of expireResults) {
    if (r.error) {
      result.errors++;
      console.error(
        `[reconcile] Failed to expire ${r.item.shopifyCustomerId}:`,
        r.error.message,
      );
    } else if (r.result) {
      result.expiredCount++;
    }
  }

  // 3. 新規・過去実行どちらの未完了vacancyもDBから再開する。
  const jobs = await db.backfillJob.findMany({
    where: {
      dropId,
      status: { in: ["pending", "failed", "processing"] },
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      createdAt: { lte: new Date(now.getTime() - PAID_WEBHOOK_GRACE_MS) },
    },
    orderBy: { createdAt: "asc" },
  });
  for (const job of jobs) {
    try {
      const backfillResult = await runBackfillJob(admin, db, job.id);
      result.backfilledCount += backfillResult.count;
      result.notificationsSent += backfillResult.notificationsSent;
      result.errors += backfillResult.notificationsFailed;
    } catch (error) {
      console.error(`[reconcile] Backfill job ${job.id} failed:`, error);
      result.errors++;
    }
  }

  return result;
}
