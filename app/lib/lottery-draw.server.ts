/**
 * Core lottery draw logic for the NOSE KNOWS system.
 *
 * Handles weighted random selection, Shopify customer metafield updates,
 * and DB record management for the lottery draw process.
 */

import type { PrismaClient } from "@prisma/client";
import type {
  AdminGraphQL,
  DrawOptions,
  LotteryApplyRecord,
} from "./types.server";
import { createPurchaseRight } from "./purchase-right.server";
import { processInBatches } from "./batch-processor.server";
import { sendWinnerNotifications } from "./winner-notification.server";

// re-export: 既存のテストが lottery-draw.server から processInBatches をインポートしているため
export { processInBatches };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Applicant data enriched with Shopify metafields */
export interface EnrichedApplicant {
  dbId: string;
  shopifyCustomerId: string;
  email: string;
  dropId: string;
  weight: number;
  tags: string[];
  lotteryApplies: LotteryApplyRecord[];
  permanentBan: boolean;
  state: string;
}

/** Result returned from executeDraw */
export interface DrawResult {
  drawId: string;
  dropId: string;
  totalApplicants: number;
  winnersSelected: number;
  losersCount: number;
  status: "completed" | "partial";
  failedUpdates: number;
  notificationsSent: number;
  notificationsFailed: number;
  notificationsSkipped: number;
}

/** Customer metafield data fetched from Shopify */
interface CustomerMetafieldData {
  weight: number;
  permanentBan: boolean;
  penaltyUntil: string | null;
  tags: string[];
  lotteryApplies: LotteryApplyRecord[];
  state: string;
  lineUserId: string | null;
}

// ---------------------------------------------------------------------------
// selectWinners - Pure weighted random selection
// ---------------------------------------------------------------------------

/**
 * Select winners from applicants using weighted random sampling without replacement.
 * Uses crypto.getRandomValues for cryptographically secure randomness.
 *
 * @param applicants - Array of enriched applicants (must already be filtered for bans)
 * @param quota - Number of winners to select
 * @returns Array of selected winner applicants
 */
export function selectWinners(
  applicants: EnrichedApplicant[],
  quota: number,
): EnrichedApplicant[] {
  // 応募者数が枠以下なら全員当選
  if (quota >= applicants.length) {
    return [...applicants];
  }

  // weight=0でもチャンスを与えるため最低weight=1
  const pool = applicants.map((a) => ({
    applicant: a,
    effectiveWeight: Math.max(a.weight, 1),
  }));

  const winners: EnrichedApplicant[] = [];

  for (let i = 0; i < quota; i++) {
    const totalWeight = pool.reduce((sum, p) => sum + p.effectiveWeight, 0);

    // crypto.getRandomValuesで安全な乱数生成
    const randomBuffer = new Uint32Array(1);
    crypto.getRandomValues(randomBuffer);
    // 0-1の範囲に正規化してtotalWeightを掛ける
    const randomValue = (randomBuffer[0] / 0x100000000) * totalWeight;

    let cumulative = 0;
    let selectedIndex = pool.length - 1;

    for (let j = 0; j < pool.length; j++) {
      cumulative += pool[j].effectiveWeight;
      if (randomValue < cumulative) {
        selectedIndex = j;
        break;
      }
    }

    winners.push(pool[selectedIndex].applicant);
    // 重複なしサンプリング: 当選者をプールから除外
    pool.splice(selectedIndex, 1);
  }

  return winners;
}

// ---------------------------------------------------------------------------
// fetchCustomerMetafields - Batch fetch customer data from Shopify
// ---------------------------------------------------------------------------

/**
 * Fetch customer metafields in bulk using the nodes query.
 * Batches requests in groups of 250 with a 500ms delay between batches.
 *
 * @param admin - Shopify Admin GraphQL client
 * @param customerIds - Array of Shopify customer GIDs
 * @returns Map of customerId to metafield data
 */
export async function fetchCustomerMetafields(
  admin: AdminGraphQL,
  customerIds: string[],
): Promise<Map<string, CustomerMetafieldData>> {
  const result = new Map<string, CustomerMetafieldData>();
  const batchSize = 250;

  for (let i = 0; i < customerIds.length; i += batchSize) {
    const batch = customerIds.slice(i, i + batchSize);

    const response = await admin.graphql(
      `#graphql
        query customerNodes($ids: [ID!]!) {
          nodes(ids: $ids) {
            ... on Customer {
              id
              tags
              state
              lotteryApplies: metafield(namespace: "nkf", key: "lottery_applies") {
                value
              }
              permanentBan: metafield(namespace: "nkf", key: "permanent_ban") {
                value
              }
              weight: metafield(namespace: "nkf", key: "lottery_weight") {
                value
              }
              penaltyUntil: metafield(namespace: "nkf", key: "penalty_until") {
                value
              }
              lineUserId: metafield(namespace: "nkf", key: "line_user_id") {
                value
              }
            }
          }
        }`,
      {
        variables: { ids: batch },
      },
    );

    const json = await response.json();
    const nodes = json.data?.nodes ?? [];

    for (const node of nodes) {
      if (!node?.id) continue;

      let lotteryApplies: LotteryApplyRecord[] = [];
      if (node.lotteryApplies?.value) {
        try {
          const parsed: unknown = JSON.parse(node.lotteryApplies.value);
          // 型ガード: 配列であること、各要素がdrop_idを持つことを確認
          if (
            Array.isArray(parsed) &&
            parsed.every(
              (entry: unknown) =>
                typeof entry === "object" &&
                entry !== null &&
                "drop_id" in entry,
            )
          ) {
            lotteryApplies = parsed as LotteryApplyRecord[];
          }
        } catch {
          // パース失敗時は空配列として扱う
          lotteryApplies = [];
        }
      }

      const parsedWeight = parseInt(node.weight?.value ?? "", 10);
      result.set(node.id, {
        weight: Number.isNaN(parsedWeight) ? 0 : parsedWeight,
        permanentBan: node.permanentBan?.value === "true",
        penaltyUntil: node.penaltyUntil?.value ?? null,
        tags: node.tags ?? [],
        lotteryApplies,
        state: node.state ?? "DISABLED",
        lineUserId: node.lineUserId?.value ?? null,
      });
    }

    // バッチ間のレートリミット対策 (最後のバッチは待たない)
    if (i + batchSize < customerIds.length) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Shopify update helpers
// ---------------------------------------------------------------------------

/**
 * Update a single winner in Shopify.
 * - Add NK_INVITE_READY tag (merge with existing tags)
 * - Update lottery_applies metafield status to "won"
 * - Set purchase_right metafield
 *
 * @param admin - Shopify Admin GraphQL client
 * @param winner - Enriched applicant data for the winner
 */
export async function updateWinnerInShopify(
  admin: AdminGraphQL,
  winner: EnrichedApplicant,
): Promise<void> {
  // lottery_appliesの該当エントリのstatusを"won"に更新
  const updatedApplies = winner.lotteryApplies.map((entry) => {
    if (entry.drop_id === winner.dropId && entry.status === "pending") {
      return { ...entry, status: "won" };
    }
    return entry;
  });

  // purchase_rightの生成
  const purchaseRight = createPurchaseRight(winner.dropId);

  // tagsAdd: NK_INVITE_READYタグを安全に追加（既存タグを上書きしない）
  const tagResponse = await admin.graphql(
    `#graphql
      mutation tagsAdd($id: ID!, $tags: [String!]!) {
        tagsAdd(id: $id, tags: $tags) {
          userErrors {
            field
            message
          }
        }
      }`,
    {
      variables: {
        id: winner.shopifyCustomerId,
        tags: ["NK_INVITE_READY"],
      },
    },
  );

  const tagJson = await tagResponse.json();
  if (tagJson.data?.tagsAdd?.userErrors?.length > 0) {
    const errorMsg = tagJson.data.tagsAdd.userErrors
      .map((e: { field: string[]; message: string }) => e.message)
      .join(", ");
    throw new Error(
      `Failed to add tags for ${winner.shopifyCustomerId}: ${errorMsg}`,
    );
  }

  // metafieldsSet: lottery_applies + purchase_right
  const metafieldResponse = await admin.graphql(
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
            ownerId: winner.shopifyCustomerId,
            namespace: "nkf",
            key: "lottery_applies",
            value: JSON.stringify(updatedApplies),
            type: "json",
          },
          {
            ownerId: winner.shopifyCustomerId,
            namespace: "nkf",
            key: "purchase_right",
            value: purchaseRight,
            type: "json",
          },
        ],
      },
    },
  );

  const metafieldJson = await metafieldResponse.json();
  if (metafieldJson.data?.metafieldsSet?.userErrors?.length > 0) {
    const errorMsg = metafieldJson.data.metafieldsSet.userErrors
      .map((e: { field: string[]; message: string }) => e.message)
      .join(", ");
    throw new Error(
      `Failed to update metafields for ${winner.shopifyCustomerId}: ${errorMsg}`,
    );
  }
}

/**
 * Update a single loser in Shopify.
 * - Update lottery_applies metafield status to "lost"
 *
 * @param admin - Shopify Admin GraphQL client
 * @param loser - Enriched applicant data for the loser
 */
export async function updateLoserInShopify(
  admin: AdminGraphQL,
  loser: EnrichedApplicant,
): Promise<void> {
  // lottery_appliesの該当エントリのstatusを"lost"に更新
  const updatedApplies = loser.lotteryApplies.map((entry) => {
    if (entry.drop_id === loser.dropId && entry.status === "pending") {
      return { ...entry, status: "lost" };
    }
    return entry;
  });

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
            ownerId: loser.shopifyCustomerId,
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
      `Failed to update metafields for ${loser.shopifyCustomerId}: ${errorMsg}`,
    );
  }
}

// ---------------------------------------------------------------------------
// resolveQuota - Resolve quota from DrawOptions
// ---------------------------------------------------------------------------

/**
 * Resolve the quota value from DrawOptions.
 * Supports both direct quota and allocation plan + day.
 *
 * @param options - Draw options containing quota or allocationPlan+day
 * @returns Resolved quota number
 * @throws Error if neither quota nor allocationPlan+day is provided, or day is out of range
 */
export function resolveQuota(options: DrawOptions): number {
  if (options.quota !== undefined) return options.quota;
  if (options.allocationPlan && options.day !== undefined) {
    const idx = options.day - 1;
    if (idx < 0 || idx >= options.allocationPlan.length) {
      throw new Error(`Day ${options.day} out of range for allocation_plan`);
    }
    return options.allocationPlan[idx];
  }
  throw new Error("Either quota or allocationPlan+day must be provided");
}

// ---------------------------------------------------------------------------
// executeDraw - Main orchestrator
// ---------------------------------------------------------------------------

/**
 * Execute the lottery draw for a given drop.
 *
 * Processing steps:
 * 1. Query pending LotteryApply records from DB
 * 2. Fetch customer metafields in bulk from Shopify
 * 3. Filter out banned / penalized customers
 * 4. Run selectWinners algorithm
 * 5. Create LotteryDraw audit record
 * 6. Update winners in DB
 * 7. Update winners in Shopify
 * 8. Update losers in DB
 * 9. Update losers in Shopify
 * 10. Finalize LotteryDraw status
 *
 * @param admin - Shopify Admin GraphQL client
 * @param db - Prisma client instance
 * @param dropId - Product GID for the lottery drop
 * @param options - Draw options (quota directly, or allocationPlan+day)
 * @returns DrawResult with summary of the draw
 */
export async function executeDraw(
  admin: AdminGraphQL,
  db: PrismaClient,
  dropId: string,
  options: DrawOptions,
): Promise<DrawResult> {
  const quota = resolveQuota(options);
  // Allocation windowのday情報 (未指定時はデフォルト1)
  const day = options.day ?? 1;
  // Step 1: DBからpendingの応募レコードを取得
  const pendingApplies = await db.lotteryApply.findMany({
    where: { dropId, status: "pending" },
  });

  if (pendingApplies.length === 0) {
    // 応募者ゼロでも監査レコードは作成する
    const draw = await db.lotteryDraw.create({
      data: {
        dropId,
        day,
        quotaRequested: quota,
        winnersSelected: 0,
        totalApplicants: 0,
        status: "completed",
      },
    });

    return {
      drawId: draw.id,
      dropId,
      totalApplicants: 0,
      winnersSelected: 0,
      losersCount: 0,
      status: "completed",
      failedUpdates: 0,
      notificationsSent: 0,
      notificationsFailed: 0,
      notificationsSkipped: 0,
    };
  }

  // Step 2: Shopifyから顧客メタフィールドを一括取得
  const uniqueCustomerIds = [
    ...new Set(pendingApplies.map((a) => a.shopifyCustomerId)),
  ];
  const metafieldMap = await fetchCustomerMetafields(admin, uniqueCustomerIds);

  // Step 3: BAN顧客を除外してEnrichedApplicant配列を構築
  const enrichedApplicants: EnrichedApplicant[] = [];
  const bannedDbIds: string[] = [];

  for (const apply of pendingApplies) {
    const meta = metafieldMap.get(apply.shopifyCustomerId);

    if (!meta) {
      // Shopify側にデータが見つからない場合はスキップ (ログ出力)
      console.warn(
        `[draw] Customer ${apply.shopifyCustomerId} not found in Shopify, skipping`,
      );
      continue;
    }

    if (meta.permanentBan) {
      // BAN済み顧客はDBステータスも更新
      bannedDbIds.push(apply.id);
      continue;
    }

    // penalty期間中の顧客は抽選対象から除外
    if (meta.penaltyUntil && new Date(meta.penaltyUntil) > new Date()) {
      continue;
    }

    enrichedApplicants.push({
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

  // BAN済み顧客のDBレコードを"banned"に更新
  if (bannedDbIds.length > 0) {
    await db.lotteryApply.updateMany({
      where: { id: { in: bannedDbIds } },
      data: { status: "banned" },
    });
  }

  // Step 4: 重み付き抽選の実行
  const winners = selectWinners(enrichedApplicants, quota);
  const winnerDbIds = new Set(winners.map((w) => w.dbId));
  const losers = enrichedApplicants.filter((a) => !winnerDbIds.has(a.dbId));

  // Step 5: 監査レコードの作成 (processing状態で開始)
  const draw = await db.lotteryDraw.create({
    data: {
      dropId,
      day,
      quotaRequested: quota,
      winnersSelected: winners.length,
      totalApplicants: enrichedApplicants.length,
      status: "processing",
    },
  });

  let failedUpdates = 0;
  let notificationsSent = 0;
  let notificationsFailed = 0;
  let notificationsSkipped = 0;

  // Step 6: DBで当選者のステータスを更新
  if (winners.length > 0) {
    await db.lotteryApply.updateMany({
      where: { id: { in: winners.map((w) => w.dbId) } },
      data: { status: "won" },
    });
  }

  // Step 7: Shopifyで当選者を更新 (タグ・メタフィールド・購入権)
  // Shopify更新に成功した当選者のみを通知対象にするためdbIdを収集
  const successfulWinnerDbIds = new Set<string>();

  if (winners.length > 0) {
    const winnerResults = await processInBatches(
      winners,
      10,
      (winner) => updateWinnerInShopify(admin, winner),
      500,
    );

    for (const r of winnerResults) {
      if (r.error) {
        failedUpdates++;
        console.error(
          `[draw] Failed to update winner ${r.item.shopifyCustomerId}:`,
          r.error.message,
        );
      } else {
        successfulWinnerDbIds.add(r.item.dbId);
      }
    }
  }

  // Step 7.5: 当選者への通知メール送信
  // Shopify更新失敗した当選者は通知対象から除外
  if (successfulWinnerDbIds.size > 0) {
    const winnersForNotification = winners
      .filter((w) => successfulWinnerDbIds.has(w.dbId))
      .map((w) => ({
        shopifyCustomerId: w.shopifyCustomerId,
        email: w.email,
        dropId: w.dropId,
        drawId: draw.id,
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
    notificationsSkipped = notificationResult.skipped;
  }

  // Step 8: DBで落選者のステータスを更新
  if (losers.length > 0) {
    await db.lotteryApply.updateMany({
      where: { id: { in: losers.map((l) => l.dbId) } },
      data: { status: "lost" },
    });
  }

  // Step 9: Shopifyで落選者を更新 (メタフィールドのstatus変更)
  if (losers.length > 0) {
    const loserResults = await processInBatches(
      losers,
      10,
      (loser) => updateLoserInShopify(admin, loser),
      500,
    );

    for (const r of loserResults) {
      if (r.error) {
        failedUpdates++;
        console.error(
          `[draw] Failed to update loser ${r.item.shopifyCustomerId}:`,
          r.error.message,
        );
      }
    }
  }

  // Step 10: 監査レコードのステータスを最終更新
  const finalStatus = failedUpdates > 0 ? "partial" : "completed";
  await db.lotteryDraw.update({
    where: { id: draw.id },
    data: { status: finalStatus },
  });

  return {
    drawId: draw.id,
    dropId,
    totalApplicants: enrichedApplicants.length,
    winnersSelected: winners.length,
    losersCount: losers.length,
    status: finalStatus,
    failedUpdates,
    notificationsSent,
    notificationsFailed,
    notificationsSkipped,
  };
}
