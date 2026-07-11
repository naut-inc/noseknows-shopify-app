/**
 * Core lottery draw logic for the NOSE KNOWS system.
 *
 * Handles weighted random selection, Shopify customer metafield updates,
 * and DB record management for the lottery draw process.
 */

import { Prisma, type PrismaClient } from "@prisma/client";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  AdminGraphQL,
  DrawOptions,
  LotteryApplyRecord,
} from "./types.server";
import { PURCHASE_RIGHT_HOURS, parsePurchaseRights } from "./purchase-right.server";
import { processInBatches } from "./batch-processor.server";
import { sendWinnerNotifications } from "./winner-notification.server";
import { syncCustomerLotteryProjection } from "./customer-projection.server";
import { shopifyGraphql, throwOnUserErrors } from "./shopify-graphql.server";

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
  purchaseRights: ReturnType<typeof parsePurchaseRights>;
  purchasedDropIds: string[];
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
  randomSource: () => number = () => {
    const randomBuffer = new Uint32Array(1);
    crypto.getRandomValues(randomBuffer);
    return randomBuffer[0] / 0x100000000;
  },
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

    const randomValue = randomSource() * totalWeight;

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

function seededRandom(seed: string): () => number {
  let counter = 0;
  return () => {
    const digest = createHash("sha256")
      .update(`${seed}:${counter++}`)
      .digest();
    return digest.readUInt32BE(0) / 0x100000000;
  };
}

// ---------------------------------------------------------------------------
// fetchCustomerMetafields - Batch fetch customer data from Shopify
// ---------------------------------------------------------------------------

/**
 * Fetch customer metafields in bulk using the nodes query.
 * Uses conservative 100-customer batches; shopifyGraphql handles bucket-aware
 * THROTTLED retries.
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
  const batchSize = 100;

  for (let i = 0; i < customerIds.length; i += batchSize) {
    const batch = customerIds.slice(i, i + batchSize);

    const data = await shopifyGraphql<{
      nodes: Array<{
        id?: string;
        tags?: string[];
        state?: string;
        lotteryApplies?: { value: string } | null;
        permanentBan?: { value: string } | null;
        weight?: { value: string } | null;
        penaltyUntil?: { value: string } | null;
        lineUserId?: { value: string } | null;
        purchaseRight?: { value: string } | null;
        purchasedDropIds?: { value: string } | null;
      } | null>;
    }>(
      admin,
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
              purchaseRight: metafield(namespace: "nkf", key: "purchase_right") {
                value
              }
              purchasedDropIds: metafield(namespace: "nkf", key: "purchased_drop_ids") {
                value
              }
            }
          }
        }`,
      { ids: batch },
    );
    if (!Array.isArray(data.nodes) || data.nodes.length !== batch.length) {
      throw new Error(
        `Shopify returned an incomplete customer batch (${data.nodes?.length ?? 0}/${batch.length})`,
      );
    }

    for (const node of data.nodes) {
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
      let purchasedDropIds: string[] = [];
      try {
        const parsed = JSON.parse(node.purchasedDropIds?.value ?? "[]");
        if (Array.isArray(parsed)) {
          purchasedDropIds = parsed.filter(
            (value: unknown): value is string => typeof value === "string",
          );
        }
      } catch {
        purchasedDropIds = [];
      }
      result.set(node.id, {
        weight: Number.isNaN(parsedWeight) ? 0 : parsedWeight,
        permanentBan: node.permanentBan?.value === "true",
        penaltyUntil: node.penaltyUntil?.value ?? null,
        tags: node.tags ?? [],
        lotteryApplies,
        state: node.state ?? "DISABLED",
        lineUserId: node.lineUserId?.value ?? null,
        purchaseRights: parsePurchaseRights(node.purchaseRight?.value),
        purchasedDropIds,
      });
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
  db: PrismaClient,
  winner: EnrichedApplicant,
  purchaseExpiresAt = new Date(
    Date.now() + PURCHASE_RIGHT_HOURS * 60 * 60 * 1000,
  ),
): Promise<void> {
  // tagsAdd: NK_INVITE_READYタグを安全に追加（既存タグを上書きしない）
  const tagData = await shopifyGraphql<{
    tagsAdd: { userErrors: Array<{ field?: string[]; message?: string }> };
  }>(
    admin,
    `#graphql
      mutation tagsAdd($id: ID!, $tags: [String!]!) {
        tagsAdd(id: $id, tags: $tags) {
          userErrors {
            field
            message
          }
        }
      }`,
    { id: winner.shopifyCustomerId, tags: ["NK_INVITE_READY"] },
  );
  throwOnUserErrors("tagsAdd", tagData.tagsAdd.userErrors);

  // The DB row already contains the fixed expiry. Rebuilding the whole
  // projection preserves any entitlement for another active Drop.
  void purchaseExpiresAt;
  await syncCustomerLotteryProjection(admin, db, winner.shopifyCustomerId);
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
  db: PrismaClient,
  loser: EnrichedApplicant,
): Promise<void> {
  await syncCustomerLotteryProjection(admin, db, loser.shopifyCustomerId);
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
  let quota = resolveQuota(options);
  const day = options.day ?? 1;
  let isFinalDay =
    !options.allocationPlan || day >= options.allocationPlan.length;
  const now = new Date();
  const leaseToken = randomUUID();
  const leaseUntil = new Date(now.getTime() + 10 * 60 * 1000);
  const newRandomSeed = randomBytes(32).toString("hex");
  let draw;

  try {
    draw = await db.lotteryDraw.create({
      data: {
        dropId,
        day,
        isFinalDay,
        quotaRequested: quota,
        winnersSelected: 0,
        totalApplicants: 0,
        status: "processing",
        leaseToken,
        leaseUntil,
        algorithmVersion: "weighted-v2",
        randomSeed: newRandomSeed,
      },
    });
  } catch (error) {
    if (
      !(error instanceof Prisma.PrismaClientKnownRequestError) ||
      error.code !== "P2002"
    ) {
      throw error;
    }

    const existing = await db.lotteryDraw.findUnique({
      where: { dropId_day: { dropId, day } },
    });
    if (!existing || existing.status === "completed") throw error;

    const claimed = await db.lotteryDraw.updateMany({
      where: {
        id: existing.id,
        status: { in: ["processing", "partial"] },
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
      },
      data: {
        status: "processing",
        leaseToken,
        leaseUntil,
        lastError: null,
      },
    });
    if (claimed.count === 0) {
      throw new Error(`DRAW_IN_PROGRESS:${dropId}:${day}`);
    }
    draw = { ...existing, leaseToken, leaseUntil, status: "processing" };
    quota = existing.quotaRequested;
    isFinalDay = existing.isFinalDay;
  }

  let failedUpdates = 0;
  let notificationsSent = 0;
  let notificationsFailed = 0;
  let notificationsSkipped = 0;

  const renewLease = async () => {
    const renewed = await db.lotteryDraw.updateMany({
      where: { id: draw.id, status: "processing", leaseToken },
      data: { leaseUntil: new Date(Date.now() + 10 * 60 * 1000) },
    });
    if (renewed.count !== 1) {
      throw new Error(`DRAW_LEASE_LOST:${dropId}:${day}`);
    }
  };

  try {
    await renewLease();
    const applications = await db.lotteryApply.findMany({
      where: {
        dropId,
        OR: [
          { status: "pending" },
          {
            drawId: draw.id,
            status: {
              in: ["winner_processing", "loser_processing", "won", "lost"],
            },
          },
        ],
      },
    });
    const totalApplicants = await db.lotteryApply.count({ where: { dropId } });
    const customerIds = [
      ...new Set(
        applications.flatMap((application) =>
          application.shopifyCustomerId
            ? [application.shopifyCustomerId]
            : [],
        ),
      ),
    ];
    const metafieldMap = await fetchCustomerMetafields(admin, customerIds);

    const toEnriched = (
      application: (typeof applications)[number],
    ): EnrichedApplicant | null => {
      if (!application.shopifyCustomerId) return null;
      const meta = metafieldMap.get(application.shopifyCustomerId);
      if (!meta) return null;
      return {
        dbId: application.id,
        shopifyCustomerId: application.shopifyCustomerId,
        email: application.email,
        dropId: application.dropId,
        weight: meta.weight,
        tags: meta.tags,
        lotteryApplies: meta.lotteryApplies,
        permanentBan: meta.permanentBan,
        state: meta.state,
      };
    };

    const eligiblePending: EnrichedApplicant[] = [];
    for (const application of applications.filter(
      (candidate) => candidate.status === "pending",
    )) {
      const enriched = toEnriched(application);
      if (!enriched) {
        await db.lotteryApply.update({
          where: { id: application.id },
          data: {
            status: "ineligible",
            drawId: draw.id,
            lastError: "SHOPIFY_CUSTOMER_NOT_FOUND",
          },
        });
        continue;
      }
      const meta = metafieldMap.get(enriched.shopifyCustomerId)!;
      if (meta.permanentBan) {
        await db.lotteryApply.update({
          where: { id: application.id },
          data: { status: "banned", drawId: draw.id, lastError: null },
        });
        continue;
      }
      if (meta.penaltyUntil && new Date(meta.penaltyUntil) > now) {
        await db.lotteryApply.update({
          where: { id: application.id },
          data: {
            status: "ineligible",
            drawId: draw.id,
            lastError: "PENALTY_ACTIVE_AT_DRAW",
          },
        });
        continue;
      }
      eligiblePending.push(enriched);
    }

    const processWinner = async (
      winner: EnrichedApplicant,
      purchaseExpiresAt: Date,
    ) => {
      try {
        await renewLease();
        await updateWinnerInShopify(admin, db, winner, purchaseExpiresAt);
        await renewLease();
        const committed = await db.lotteryApply.updateMany({
          where: {
            id: winner.dbId,
            drawId: draw.id,
            status: "winner_processing",
          },
          data: {
            status: "won",
            notificationStatus: "pending",
            notificationReadyAt: new Date(),
            lastError: null,
          },
        });
        if (committed.count !== 1) {
          throw new Error(`WINNER_STATE_FENCE_LOST:${winner.dbId}`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("DRAW_LEASE_LOST")) throw error;
        failedUpdates++;
        await db.lotteryApply.updateMany({
          where: { id: winner.dbId, drawId: draw.id, status: "winner_processing" },
          data: { lastError: message },
        });
      }
    };

    // Recover ambiguous winner writes before selecting anyone else.
    for (const application of applications.filter(
      (candidate) =>
        candidate.drawId === draw.id &&
        candidate.status === "winner_processing",
    )) {
      const enriched = toEnriched(application);
      if (!enriched) {
        await db.lotteryApply.update({
          where: { id: application.id },
          data: {
            status: "ineligible",
            lastError: "SHOPIFY_CUSTOMER_NOT_FOUND_AFTER_SELECTION",
          },
        });
        continue;
      }
      const purchaseExpiresAt =
        application.purchaseExpiresAt ??
        new Date(now.getTime() + PURCHASE_RIGHT_HOURS * 60 * 60 * 1000);
      if (!application.purchaseExpiresAt) {
        await db.lotteryApply.update({
          where: { id: application.id },
          data: {
            purchaseExpiresAt,
            selectionCommittedAt:
              application.selectionCommittedAt ??
              application.wonAt ??
              now,
          },
        });
      } else if (!application.selectionCommittedAt) {
        await db.lotteryApply.update({
          where: { id: application.id },
          data: { selectionCommittedAt: application.wonAt ?? now },
        });
      }
      await processWinner(enriched, purchaseExpiresAt);
    }

    const committedSelectionCount = await db.lotteryApply.count({
      where: { drawId: draw.id, selectionCommittedAt: { not: null } },
    });
    const selectionFinalized = draw.selectionFinalizedAt !== null;
    const remainingSlots = selectionFinalized
      ? 0
      : Math.max(0, quota - committedSelectionCount);
    const selectionSeed = draw.randomSeed ?? newRandomSeed;
    const stableEligiblePending = [...eligiblePending].sort((a, b) =>
      a.dbId.localeCompare(b.dbId),
    );
    const computedSnapshotHash = createHash("sha256")
      .update(
        JSON.stringify(
          {
            algorithm: "weighted-v2",
            dropId,
            day,
            quota,
            allocationPlan: options.allocationPlan ?? null,
            candidates: stableEligiblePending.map((candidate) => ({
              id: candidate.dbId,
              weight: candidate.weight,
            })),
          },
        ),
      )
      .digest("hex");
    if (
      !selectionFinalized &&
      draw.eligibleSnapshotHash &&
      draw.eligibleSnapshotHash !== computedSnapshotHash
    ) {
      throw new Error(
        `DRAW_ELIGIBLE_SNAPSHOT_CHANGED_REQUIRES_MANUAL_REVIEW:${dropId}:${day}`,
      );
    }
    const eligibleSnapshotHash =
      draw.eligibleSnapshotHash ?? computedSnapshotHash;
    const selected = selectWinners(
      stableEligiblePending,
      remainingSlots,
      seededRandom(selectionSeed),
    );
    const fixedWinners = selected.map((winner) => {
      const wonAt = new Date();
      return {
        winner,
        wonAt,
        purchaseExpiresAt: new Date(
          wonAt.getTime() + PURCHASE_RIGHT_HOURS * 60 * 60 * 1000,
        ),
      };
    });
    if (!selectionFinalized) {
      await renewLease();
      await db.$transaction(async (tx) => {
        for (const fixed of fixedWinners) {
          const claimed = await tx.lotteryApply.updateMany({
            where: { id: fixed.winner.dbId, status: "pending" },
            data: {
              status: "winner_processing",
              drawId: draw.id,
              wonAt: fixed.wonAt,
              selectionCommittedAt: fixed.wonAt,
              purchaseExpiresAt: fixed.purchaseExpiresAt,
              processingAttempts: { increment: 1 },
              lastError: null,
            },
          });
          if (claimed.count !== 1) {
            throw new Error(`WINNER_CLAIM_CONFLICT:${fixed.winner.dbId}`);
          }
        }
        const finalizedSelection = await tx.lotteryDraw.updateMany({
          where: {
            id: draw.id,
            status: "processing",
            leaseToken,
            selectionFinalizedAt: null,
          },
          data: {
            algorithmVersion: "weighted-v2",
            randomSeed: selectionSeed,
            eligibleSnapshotHash,
            selectionFinalizedAt: new Date(),
            initialSelectionCount:
              committedSelectionCount + fixedWinners.length,
          },
        });
        if (finalizedSelection.count !== 1) {
          throw new Error(`DRAW_SELECTION_FENCE_LOST:${dropId}:${day}`);
        }
      });
    }

    for (const fixed of fixedWinners) {
      await processWinner(fixed.winner, fixed.purchaseExpiresAt);
    }

    // Notify only winners that have not already reached at least one channel.
    const notifyRows = await db.lotteryApply.findMany({
      where: {
        drawId: draw.id,
        status: "won",
        OR: [
          { notificationStatus: null },
          { notificationStatus: { in: ["pending", "failed"] } },
        ],
      },
    });
    for (const application of notifyRows) {
      await renewLease();
      const enriched = toEnriched(application);
      if (!enriched) continue;
      try {
        const notificationResult = await sendWinnerNotifications(admin, db, [
          {
            shopifyCustomerId: enriched.shopifyCustomerId,
            email: enriched.email,
            dropId: enriched.dropId,
            drawId: draw.id,
            state: enriched.state,
            lineUserId:
              metafieldMap.get(enriched.shopifyCustomerId)?.lineUserId ??
              undefined,
          },
        ]);
        notificationsSent += notificationResult.sent;
        notificationsFailed += notificationResult.failed;
        notificationsSkipped += notificationResult.skipped;
        await renewLease();
        await db.lotteryApply.updateMany({
          where: { id: application.id, drawId: draw.id, status: "won" },
          data: {
            notificationStatus:
              notificationResult.sent > 0
                ? "sent"
                : notificationResult.manualRequired > 0
                  ? "manual_required"
                : notificationResult.skipped > 0
                  ? "manual_required"
                  : "failed",
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("DRAW_LEASE_LOST")) throw error;
        notificationsFailed++;
        await db.lotteryApply.updateMany({
          where: { id: application.id, drawId: draw.id, status: "won" },
          data: {
            notificationStatus: "failed",
            lastError: message,
          },
        });
      }
    }

    const unresolvedWinners = await db.lotteryApply.count({
      where: { drawId: draw.id, status: "winner_processing" },
    });

    // Non-winners stay pending until the last allocation day.
    if (unresolvedWinners === 0 && isFinalDay) {
      const finalLosers = eligiblePending.filter(
        (candidate) => !selected.some((winner) => winner.dbId === candidate.dbId),
      );
      await db.$transaction(async (tx) => {
        for (const loser of finalLosers) {
          const claimed = await tx.lotteryApply.updateMany({
            where: { id: loser.dbId, status: "pending" },
            data: {
              status: "loser_processing",
              drawId: draw.id,
              processingAttempts: { increment: 1 },
              lastError: null,
            },
          });
          if (claimed.count !== 1) {
            throw new Error(`LOSER_CLAIM_CONFLICT:${loser.dbId}`);
          }
        }
      });
    }

    const loserRows = await db.lotteryApply.findMany({
      where: { drawId: draw.id, status: "loser_processing" },
    });
    for (const application of loserRows) {
      await renewLease();
      const loser = toEnriched(application);
      if (!loser) {
        await db.lotteryApply.update({
          where: { id: application.id },
          data: {
            status: "ineligible",
            lastError: "SHOPIFY_CUSTOMER_NOT_FOUND_DURING_LOSER_UPDATE",
          },
        });
        continue;
      }
      try {
        await updateLoserInShopify(admin, db, loser);
        await renewLease();
        const committed = await db.lotteryApply.updateMany({
          where: { id: loser.dbId, drawId: draw.id, status: "loser_processing" },
          data: { status: "lost", lastError: null },
        });
        if (committed.count !== 1) {
          throw new Error(`LOSER_STATE_FENCE_LOST:${loser.dbId}`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("DRAW_LEASE_LOST")) throw error;
        failedUpdates++;
        await db.lotteryApply.updateMany({
          where: { id: loser.dbId, drawId: draw.id, status: "loser_processing" },
          data: {
            lastError: message,
          },
        });
      }
    }

    const [winnersSelected, losersCount, unresolvedUpdates, failedNotifies] =
      await Promise.all([
        db.lotteryApply.count({
          where: { drawId: draw.id, selectionCommittedAt: { not: null } },
        }),
        db.lotteryApply.count({ where: { drawId: draw.id, status: "lost" } }),
        db.lotteryApply.count({
          where: {
            drawId: draw.id,
            status: { in: ["winner_processing", "loser_processing"] },
          },
        }),
        db.lotteryApply.count({
          where: {
            drawId: draw.id,
            status: "won",
            OR: [
              { notificationStatus: null },
              { notificationStatus: { in: ["pending", "failed"] } },
            ],
          },
        }),
      ]);
    const finalStatus =
      unresolvedUpdates > 0 || failedNotifies > 0 ? "partial" : "completed";

    const finalized = await db.lotteryDraw.updateMany({
      where: { id: draw.id, leaseToken },
      data: {
        status: finalStatus,
        quotaRequested: quota,
        winnersSelected,
        totalApplicants,
        completedAt: finalStatus === "completed" ? new Date() : null,
        leaseToken: null,
        leaseUntil: null,
        lastError: null,
      },
    });
    if (finalized.count !== 1) {
      throw new Error(`DRAW_LEASE_LOST_AT_FINALIZE:${dropId}:${day}`);
    }

    return {
      drawId: draw.id,
      dropId,
      totalApplicants,
      winnersSelected,
      losersCount,
      status: finalStatus,
      failedUpdates,
      notificationsSent,
      notificationsFailed,
      notificationsSkipped,
    };
  } catch (error) {
    await db.lotteryDraw.updateMany({
      where: { id: draw.id, leaseToken },
      data: {
        status: "partial",
        leaseToken: null,
        leaseUntil: null,
        lastError: error instanceof Error ? error.message : String(error),
      },
    });
    throw error;
  }
}
