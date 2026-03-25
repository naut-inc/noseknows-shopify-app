/**
 * Reconciliation logic for the NOSE KNOWS lottery system.
 *
 * Handles expiration of unpurchased winning slots (24h deadline)
 * and backfill of vacated slots from the loser pool.
 */

import type { PrismaClient } from "@prisma/client";
import type { AdminGraphQL, LotteryApplyRecord } from "./types.server";
import { processInBatches } from "./batch-processor.server";
import {
  fetchCustomerMetafields,
  selectWinners,
  updateWinnerInShopify,
  type EnrichedApplicant,
} from "./lottery-draw.server";
import { sendWinnerNotifications } from "./winner-notification.server";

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
}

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
): Promise<ExpiredWinner[]> {
  // 24h以上前に完了したDrawを取得
  const expiredDraws = await db.lotteryDraw.findMany({
    where: {
      drawnAt: { lt: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
      status: { in: ["completed", "partial"] },
    },
  });

  if (expiredDraws.length === 0) return [];

  const expiredDropIds = expiredDraws.map((d) => d.dropId);

  // これらのDropで "won" のまま購入していない応募者を取得
  const wonApplies = await db.lotteryApply.findMany({
    where: {
      dropId: { in: expiredDropIds },
      status: "won",
    },
  });

  if (wonApplies.length === 0) return [];

  // PurchaseRecordが存在する顧客を除外
  const purchasedCustomerIds = new Set(
    (
      await db.purchaseRecord.findMany({
        where: { dropId: { in: expiredDropIds } },
        select: { shopifyCustomerId: true },
      })
    ).map((r) => r.shopifyCustomerId),
  );

  return wonApplies
    .filter((a) => !purchasedCustomerIds.has(a.shopifyCustomerId))
    .map((a) => ({
      applyId: a.id,
      shopifyCustomerId: a.shopifyCustomerId,
      email: a.email,
      dropId: a.dropId,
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
): Promise<void> {
  // 1. Shopifyから顧客のlottery_appliesを取得
  const metafieldMap = await fetchCustomerMetafields(admin, [
    expired.shopifyCustomerId,
  ]);
  const meta = metafieldMap.get(expired.shopifyCustomerId);

  // lottery_appliesの該当エントリのstatusを"expired"に変更
  let updatedApplies: LotteryApplyRecord[] = [];
  if (meta?.lotteryApplies) {
    updatedApplies = meta.lotteryApplies.map((entry) => {
      if (entry.drop_id === expired.dropId && entry.status === "won") {
        return { ...entry, status: "expired" };
      }
      return entry;
    });
  }

  // penalty_until: 1年後
  const penaltyUntil = new Date(
    now.getTime() + 365 * 24 * 60 * 60 * 1000,
  ).toISOString();

  // 2. metafieldsSetで一括更新（purchase_right, penalty_until, lottery_applies）
  const response = await admin.graphql(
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
      variables: {
        metafields: [
          {
            ownerId: expired.shopifyCustomerId,
            namespace: "nkf",
            key: "purchase_right",
            value: "null",
            type: "json",
          },
          {
            ownerId: expired.shopifyCustomerId,
            namespace: "nkf",
            key: "penalty_until",
            value: penaltyUntil,
            type: "date_time",
          },
          {
            ownerId: expired.shopifyCustomerId,
            namespace: "nkf",
            key: "lottery_applies",
            value: JSON.stringify(updatedApplies),
            type: "json",
          },
        ],
      },
    },
  );

  const json = await response.json();
  if (json.data?.metafieldsSet?.userErrors?.length > 0) {
    const errorMsg = json.data.metafieldsSet.userErrors
      .map((e: { field: string[]; message: string }) => e.message)
      .join(", ");
    throw new Error(
      `Failed to expire winner ${expired.shopifyCustomerId}: ${errorMsg}`,
    );
  }

  // 3. DBの LotteryApply.status を "expired" に更新
  await db.lotteryApply.update({
    where: { id: expired.applyId },
    data: { status: "expired" },
  });
}

// ---------------------------------------------------------------------------
// runBackfill - 繰り上げ当選
// ---------------------------------------------------------------------------

/**
 * Backfill vacated slots by selecting from the loser pool.
 *
 * @param admin - Shopify Admin GraphQL client
 * @param db - Prisma client instance
 * @param dropId - Product GID of the drop
 * @param vacancies - Number of slots to fill
 * @param drawId - ID of the original draw (for notification logging)
 * @returns Count of backfilled winners and notification results
 */
export async function runBackfill(
  admin: AdminGraphQL,
  db: PrismaClient,
  dropId: string,
  vacancies: number,
  drawId: string,
): Promise<{
  count: number;
  notificationsSent: number;
  notificationsFailed: number;
}> {
  if (vacancies <= 0) {
    return { count: 0, notificationsSent: 0, notificationsFailed: 0 };
  }

  // 1. 落選者プールを取得
  const lostApplies = await db.lotteryApply.findMany({
    where: {
      dropId,
      status: "lost",
    },
  });

  if (lostApplies.length === 0) {
    return { count: 0, notificationsSent: 0, notificationsFailed: 0 };
  }

  // 2. Shopifyから顧客メタフィールドを一括取得
  const uniqueCustomerIds = [
    ...new Set(lostApplies.map((a) => a.shopifyCustomerId)),
  ];
  const metafieldMap = await fetchCustomerMetafields(admin, uniqueCustomerIds);

  // 3. BAN・ペナルティ中の顧客を除外してEnrichedApplicant配列を構築
  const eligibleApplicants: EnrichedApplicant[] = [];

  for (const apply of lostApplies) {
    const meta = metafieldMap.get(apply.shopifyCustomerId);
    if (!meta) {
      console.warn(
        `[reconcile] Customer ${apply.shopifyCustomerId} not found in Shopify, skipping`,
      );
      continue;
    }

    if (meta.permanentBan) continue;

    // ペナルティ期間中は除外
    if (meta.penaltyUntil && new Date(meta.penaltyUntil) > new Date()) {
      continue;
    }

    eligibleApplicants.push({
      dbId: apply.id,
      shopifyCustomerId: apply.shopifyCustomerId,
      email: apply.email,
      dropId: apply.dropId,
      weight: meta.weight,
      tags: meta.tags,
      lotteryApplies: meta.lotteryApplies,
      permanentBan: false,
      state: meta.state,
    });
  }

  if (eligibleApplicants.length === 0) {
    return { count: 0, notificationsSent: 0, notificationsFailed: 0 };
  }

  // 4. 加重抽選で繰り上げ当選者を選出
  const backfillWinners = selectWinners(eligibleApplicants, vacancies);

  // 5. 当選者ごとにDB更新 + Shopify更新
  let failedCount = 0;
  const successfulWinners: EnrichedApplicant[] = [];

  // DBステータスを"won"に一括更新
  if (backfillWinners.length > 0) {
    await db.lotteryApply.updateMany({
      where: { id: { in: backfillWinners.map((w) => w.dbId) } },
      data: { status: "won" },
    });
  }

  // Shopify更新 (タグ・purchase_right・lottery_applies)
  const updateResults = await processInBatches(
    backfillWinners,
    10,
    (winner) => updateWinnerInShopify(admin, winner),
    500,
  );

  for (const r of updateResults) {
    if (r.error) {
      failedCount++;
      console.error(
        `[reconcile] Failed to update backfill winner ${r.item.shopifyCustomerId}:`,
        r.error.message,
      );
    } else {
      successfulWinners.push(r.item);
    }
  }

  // 6. 通知送信
  let notificationsSent = 0;
  let notificationsFailed = 0;

  if (successfulWinners.length > 0) {
    const winnersForNotification = successfulWinners.map((w) => ({
      shopifyCustomerId: w.shopifyCustomerId,
      email: w.email,
      dropId: w.dropId,
      drawId,
      state: metafieldMap.get(w.shopifyCustomerId)?.state ?? "DISABLED",
      lineUserId:
        metafieldMap.get(w.shopifyCustomerId)?.lineUserId ?? undefined,
    }));

    const notificationResult = await sendWinnerNotifications(
      admin,
      db,
      winnersForNotification,
    );

    notificationsSent = notificationResult.sent;
    notificationsFailed = notificationResult.failed;
  }

  return {
    count: backfillWinners.length - failedCount,
    notificationsSent,
    notificationsFailed,
  };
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

  // 1. 失効対象の特定
  const allExpired = await findExpiredWinners(db, now);
  // dropIdでフィルタ
  const expired = allExpired.filter((e) => e.dropId === dropId);

  if (expired.length === 0) {
    return result;
  }

  // 2. 各失効者に失効処理を実行（個別エラーで停止しない）
  const expireResults = await processInBatches(
    expired,
    5,
    (winner) => expireWinner(admin, db, winner, now),
    500,
  );

  let successfulExpires = 0;
  for (const r of expireResults) {
    if (r.error) {
      result.errors++;
      console.error(
        `[reconcile] Failed to expire ${r.item.shopifyCustomerId}:`,
        r.error.message,
      );
    } else {
      successfulExpires++;
    }
  }

  result.expiredCount = successfulExpires;

  // 3. 繰り上げ当選（空いた枠数 = 成功した失効数）
  if (successfulExpires > 0) {
    // drawIdを取得（通知ログ用）
    const draw = await db.lotteryDraw.findFirst({
      where: { dropId },
      orderBy: { drawnAt: "desc" },
    });

    if (draw) {
      try {
        const backfillResult = await runBackfill(
          admin,
          db,
          dropId,
          successfulExpires,
          draw.id,
        );
        result.backfilledCount = backfillResult.count;
        result.notificationsSent = backfillResult.notificationsSent;
        // 通知失敗もエラーカウントに加算
        result.errors += backfillResult.notificationsFailed;
      } catch (error) {
        console.error("[reconcile] Backfill failed:", error);
        result.errors++;
      }
    } else {
      console.warn(
        `[reconcile] No draw record found for dropId ${dropId}, skipping backfill`,
      );
    }
  }

  return result;
}
