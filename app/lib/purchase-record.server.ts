/**
 * Purchase record processor for orders/paid webhook.
 * Records purchase, issues Fragment, assigns NK_EARLY tag.
 */

import { Prisma, type PrismaClient } from "@prisma/client";
import type { AdminGraphQL } from "./types.server";
import { generateOwnershipFragment } from "./fragment-generator.server";
import {
  sendLinePushMessage,
  buildPurchaseCompleteLineMessage,
  createLineRetryKey,
} from "./line-messaging.server";
import { parsePurchaseRights } from "./purchase-right.server";
import { syncCustomerLotteryProjection } from "./customer-projection.server";
import { shopifyGraphql, throwOnUserErrors } from "./shopify-graphql.server";

export interface PurchaseRecordInput {
  shopifyCustomerId: string; // GID形式
  shopifyOrderId: string; // GID形式
  email: string;
  lineItemProductIds: string[]; // カート内の全商品GID
}

export interface PurchaseRecordResult {
  recorded: boolean;
  dropId?: string;
  reason?: string; // "no_purchase_right" | "product_mismatch" | "already_recorded"
  weightBonus?: number;
}

// --- GraphQL queries ---

const CUSTOMER_METAFIELDS_QUERY = `#graphql
  query customerMetafields($id: ID!) {
    customer(id: $id) {
      metafield(namespace: "nkf", key: "purchase_right") { value }
      purchasedDropIds: metafield(namespace: "nkf", key: "purchased_drop_ids") { value }
      lotteryApplies: metafield(namespace: "nkf", key: "lottery_applies") { value }
      weight: metafield(namespace: "nkf", key: "lottery_weight") { value }
      lineUserId: metafield(namespace: "nkf", key: "line_user_id") { value }
    }
  }
`;

const METAFIELDS_SET_MUTATION = `#graphql
  mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      userErrors { field message }
    }
  }
`;

const TAGS_ADD_MUTATION = `#graphql
  mutation tagsAdd($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) {
      userErrors { field message }
    }
  }
`;

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export async function syncCustomerCommerceProjection(
  admin: AdminGraphQL,
  db: PrismaClient,
  shopifyCustomerId: string,
): Promise<{ dropIds: string[]; weight: number }> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${shopifyCustomerId}))`,
    );
    return syncCustomerCommerceProjectionLocked(
      admin,
      tx,
      shopifyCustomerId,
    );
  }, { timeout: 30_000 });
}

async function syncCustomerCommerceProjectionLocked(
  admin: AdminGraphQL,
  db: Prisma.TransactionClient,
  shopifyCustomerId: string,
): Promise<{ dropIds: string[]; weight: number }> {
  const [state, records, weightEvents] = await Promise.all([
    db.customerCommerceState.findUnique({ where: { shopifyCustomerId } }),
    db.purchaseRecord.findMany({
      where: {
        shopifyCustomerId,
        status: { in: ["processing", "completed"] },
      },
      orderBy: { purchasedAt: "asc" },
      select: { dropId: true, weightBonus: true },
    }),
    db.weightEvent.findMany({
      where: { shopifyCustomerId },
      select: { delta: true },
    }),
  ]);
  if (!state) throw new Error(`Commerce state missing for ${shopifyCustomerId}`);
  const dropIds = [
    ...new Set([
      ...stringArray(state.legacyPurchasedDropIds),
      ...records.map((item) => item.dropId),
    ]),
  ];
  const weight =
    state.baseWeight +
    records.reduce((sum, item) => sum + (item.weightBonus ?? 0), 0) +
    weightEvents.reduce((sum, item) => sum + item.delta, 0);

  for (let attempt = 1; attempt <= 3; attempt++) {
    const snapshot = await shopifyGraphql<{
      customer: {
        purchased?: { compareDigest?: string | null } | null;
        weight?: { compareDigest?: string | null } | null;
      } | null;
    }>(admin, `#graphql
      query commerceProjectionDigests($id: ID!) {
        customer(id: $id) {
          purchased: metafield(namespace: "nkf", key: "purchased_drop_ids") {
            compareDigest
          }
          weight: metafield(namespace: "nkf", key: "lottery_weight") {
            compareDigest
          }
        }
      }
    `, { id: shopifyCustomerId });
    if (!snapshot.customer) {
      throw new Error(`Shopify customer ${shopifyCustomerId} not found`);
    }
    try {
      const data = await shopifyGraphql<{
        metafieldsSet: {
          userErrors: Array<{ field?: string[]; message?: string; code?: string }>;
        };
      }>(admin, METAFIELDS_SET_MUTATION, {
        metafields: [
          {
            ownerId: shopifyCustomerId,
            namespace: "nkf",
            key: "purchased_drop_ids",
            type: "json",
            value: JSON.stringify(dropIds),
            compareDigest: snapshot.customer.purchased?.compareDigest ?? null,
          },
          {
            ownerId: shopifyCustomerId,
            namespace: "nkf",
            key: "lottery_weight",
            type: "number_integer",
            value: String(weight),
            compareDigest: snapshot.customer.weight?.compareDigest ?? null,
          },
        ],
      });
      throwOnUserErrors("metafieldsSet(commerce projection)", data.metafieldsSet.userErrors);
      return { dropIds, weight };
    } catch (error) {
      const message = String(error).toLowerCase();
      if (
        attempt === 3 ||
        (!message.includes("digest") && !message.includes("stale_object"))
      ) throw error;
    }
  }
  throw new Error("Commerce projection retries exhausted");
}

export async function syncCustomerCommerceProjectionIfInitialized(
  admin: AdminGraphQL,
  db: PrismaClient,
  shopifyCustomerId: string,
): Promise<boolean> {
  const state = await db.customerCommerceState.findUnique({
    where: { shopifyCustomerId },
    select: { shopifyCustomerId: true },
  });
  if (!state) return false;
  await syncCustomerCommerceProjection(admin, db, shopifyCustomerId);
  return true;
}

/**
 * Calculate weight bonus for a purchase event.
 *
 * T9-5: 初回購入で+4、T9-6: 24h以内購入で+2、T9-7: 異なるDrop購入で+1(最大+2)。
 *
 * @param existingDropIds - Drops the customer has already purchased (before this purchase)
 * @param currentDropId - The drop being purchased now
 * @returns Total weight bonus to add
 */
export function calculatePurchaseWeightBonus(
  existingDropIds: string[],
  currentDropId: string,
): number {
  let bonus = 0;

  // T9-5: 初回購入 +4
  if (existingDropIds.length === 0) {
    bonus += 4;
  }

  // T9-6: 有効な購入権での購入 = 24h以内（cart validationが保証）
  bonus += 2;

  // T9-7: 異なるDrop購入 +1 (最大+2)
  const isNewDrop = !existingDropIds.includes(currentDropId);
  if (isNewDrop && existingDropIds.length >= 1 && existingDropIds.length <= 2) {
    bonus += 1;
  }

  return bonus;
}

/**
 * Process a purchase record from an orders/paid webhook.
 *
 * Validates the customer's purchase_right against the order's line items,
 * records the purchase, issues a fragment, and assigns NK_EARLY tag.
 */
export async function processPurchaseRecord(
  admin: AdminGraphQL,
  db: PrismaClient,
  input: PurchaseRecordInput,
): Promise<PurchaseRecordResult> {
  const { shopifyCustomerId, shopifyOrderId, email, lineItemProductIds } = input;

  let record = await db.purchaseRecord.findUnique({
    where: { shopifyOrderId },
  });
  if (record?.status === "completed") {
    return { recorded: false, reason: "already_recorded" };
  }

  // 1. 顧客のmetafieldを取得
  const metaData = await shopifyGraphql<{
    customer: {
      metafield?: { value: string } | null;
      purchasedDropIds?: { value: string } | null;
      lotteryApplies?: { value: string } | null;
      weight?: { value: string } | null;
      lineUserId?: { value: string } | null;
    } | null;
  }>(admin, CUSTOMER_METAFIELDS_QUERY, { id: shopifyCustomerId });
  const customer = metaData.customer;

  if (!customer) {
    console.warn("[purchase-record] Customer not found:", shopifyCustomerId);
    return { recorded: false, reason: "no_purchase_right" };
  }

  // 2. purchase_rightをパースして検証。既存processingレコードがあれば、
  // Shopify側で権利消費まで済んだ後のretryでもDBのdropIdから再開する。
  const purchaseRights = parsePurchaseRights(customer.metafield?.value);
  const matchingRight = purchaseRights.find((right) =>
    lineItemProductIds.includes(right.drop_id),
  );
  let dropId = record?.dropId ?? matchingRight?.drop_id ?? null;
  let recoveredApply: {
    id: string;
    dropId: string;
    status: string;
    lastError: string | null;
  } | null = null;

  // Checkout後に期限失効処理が先行しても、実際に支払われた注文は当選DBから
  // 対象Dropを復元して購入済みに確定する。
  if (!dropId) {
    recoveredApply = await db.lotteryApply.findFirst({
      where: {
        shopifyCustomerId,
        dropId: { in: lineItemProductIds },
        OR: [
          {
            status: {
              in: [
                "won",
                "expiring",
                "expired",
                "purchase_processing",
                "purchased",
                "backfill_revocation_pending",
              ],
            },
          },
          {
            status: "lost",
            lastError: {
              in: [
                "BACKFILL_REVOKED_BY_LATE_PAID_ORDER",
                "BACKFILL_REVOKED_BY_PAID_ORDER_FACT",
              ],
            },
          },
        ],
      },
      orderBy: { wonAt: "desc" },
    });
    dropId = recoveredApply?.dropId ?? null;
  }

  if (!dropId) return { recorded: false, reason: "no_purchase_right" };
  if (!lineItemProductIds.includes(dropId)) {
    return { recorded: false, reason: "product_mismatch" };
  }
  const targetApply = recoveredApply ?? await db.lotteryApply.findFirst({
    where: { shopifyCustomerId, dropId },
    orderBy: { wonAt: "desc" },
    select: { id: true, dropId: true, status: true, lastError: true },
  });
  const penaltyCleanupRequired = Boolean(
    targetApply &&
      (["expiring", "expired"].includes(targetApply.status) ||
        targetApply.lastError === "STALE_EXPIRY_LEASE_RECOVERED"),
  );
  const entitlementId = matchingRight?.entitlement_id ?? targetApply?.id ?? null;
  if (
    targetApply?.status === "lost" &&
    [
      "BACKFILL_REVOKED_BY_LATE_PAID_ORDER",
      "BACKFILL_REVOKED_BY_PAID_ORDER_FACT",
    ].includes(targetApply.lastError ?? "")
  ) {
    await db.backfillJob.updateMany({
      where: { replacementApplicationId: targetApply.id },
      data: {
        status: "needs_manual_paid_conflict",
        completedAt: new Date(),
        lastError: "SOURCE_AND_REPLACEMENT_BOTH_PAID_OR_PROCESSING",
        replacementNotificationState: "manual_required",
        replacementNotificationToken: null,
      },
    });
    await db.manualReview.upsert({
      where: { eventKey: `paid-conflict:replacement:${targetApply.id}` },
      create: {
        eventKey: `paid-conflict:replacement:${targetApply.id}`,
        kind: "source_and_replacement_paid",
        shopifyCustomerId,
        shopifyOrderId,
        dropId,
        details: { applicationId: targetApply.id },
      },
      update: {},
    });
  }
  // purchased_drop_ids: 既存配列にdrop_idを追加（重複なし）
  const legacyDropIds: string[] = (() => {
    try {
      const val = customer.purchasedDropIds?.value;
      const parsed: unknown = val ? JSON.parse(val) : [];
      return Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === "string")
        : [];
    } catch {
      return [];
    }
  })();
  // 3. retryしても変わらないFragmentとweight目標をDBへ先に保存する。
  const currentWeight = parseInt(customer.weight?.value ?? "0", 10) || 0;
  if (!record) {
    const { fragment } = generateOwnershipFragment(
      shopifyCustomerId,
      shopifyOrderId,
    );
    let duplicateEntitlementOrderId: string | null = null;
    try {
      record = await db.$transaction(async (tx) => {
        await tx.$executeRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${shopifyCustomerId}))`,
        );
        const checkpoint = await tx.purchaseRecord.findUnique({
          where: { shopifyOrderId },
        });
        if (checkpoint) return checkpoint;
        if (entitlementId) {
          const consumed = await tx.purchaseRecord.findFirst({
            where: {
              entitlementId,
              shopifyOrderId: { not: shopifyOrderId },
            },
            select: { shopifyOrderId: true },
          });
          if (consumed) {
            duplicateEntitlementOrderId = consumed.shopifyOrderId;
            await tx.manualReview.upsert({
              where: { eventKey: `duplicate-paid:${shopifyOrderId}` },
              create: {
                eventKey: `duplicate-paid:${shopifyOrderId}`,
                kind: "duplicate_entitlement_paid",
                shopifyCustomerId,
                shopifyOrderId,
                dropId,
                details: {
                  entitlementId,
                  originalOrderId: consumed.shopifyOrderId,
                },
              },
              update: {},
            });
            return null;
          }
        }

        let state = await tx.customerCommerceState.findUnique({
          where: { shopifyCustomerId },
        });
        const [previousRecords, priorWeightEvents] = await Promise.all([
          tx.purchaseRecord.findMany({
          where: {
            shopifyCustomerId,
            status: { in: ["processing", "completed"] },
          },
          select: { dropId: true, weightBonus: true },
          }),
          tx.weightEvent.findMany({
            where: { shopifyCustomerId },
            select: { delta: true },
          }),
        ]);
        if (!state) {
          const priorBonus = previousRecords.reduce(
            (sum, item) => sum + (item.weightBonus ?? 0),
            0,
          );
          state = await tx.customerCommerceState.create({
            data: {
              shopifyCustomerId,
              baseWeight: Math.max(
                0,
                currentWeight -
                  priorBonus -
                  priorWeightEvents.reduce((sum, item) => sum + item.delta, 0),
              ),
              legacyPurchasedDropIds: legacyDropIds,
            },
          });
        }
        const purchasedBefore = [
          ...new Set([
            ...stringArray(state.legacyPurchasedDropIds),
            ...previousRecords.map((item) => item.dropId),
          ]),
        ];
        const weightBonus = calculatePurchaseWeightBonus(
          purchasedBefore,
          dropId,
        );
        const targetWeight =
          state.baseWeight +
          previousRecords.reduce(
            (sum, item) => sum + (item.weightBonus ?? 0),
            0,
          ) +
          weightBonus;
        return tx.purchaseRecord.create({
          data: {
            shopifyCustomerId,
            shopifyOrderId,
            email,
            dropId,
            entitlementId,
            status: "processing",
            fragment,
            weightBonus,
            targetWeight,
            attemptCount: 1,
            penaltyCleanupRequired,
          },
        });
      });
      if (duplicateEntitlementOrderId) {
        return {
          recorded: false,
          dropId,
          reason: "duplicate_entitlement_paid",
        };
      }
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        record = await db.purchaseRecord.findUnique({
          where: { shopifyOrderId },
        });
        if (record?.status === "completed") {
          return { recorded: false, reason: "already_recorded" };
        }
      } else {
        throw error;
      }
    }
  } else {
    record = await db.purchaseRecord.update({
      where: { id: record.id },
      data: {
        attemptCount: { increment: 1 },
        lastError: null,
      },
    });
  }

  if (
    record &&
    penaltyCleanupRequired &&
    !record.penaltyCleanupRequired
  ) {
    record = await db.purchaseRecord.update({
      where: { id: record.id },
      data: { penaltyCleanupRequired: true },
    });
  }

  if (!record?.fragment || record.targetWeight === null) {
    throw new Error(`Purchase checkpoint is incomplete for ${shopifyOrderId}`);
  }
  const ownershipFragment = record.fragment;

  const weightBonus = record.weightBonus ?? 0;

  // Rolling deployments can encounter an already-processing legacy record
  // before CustomerCommerceState exists. Initialize its baseline once.
  const [ledgerRecords, priorWeightEvents] = await Promise.all([
    db.purchaseRecord.findMany({
      where: {
        shopifyCustomerId,
        status: { in: ["processing", "completed"] },
      },
      select: { weightBonus: true },
    }),
    db.weightEvent.findMany({
      where: { shopifyCustomerId },
      select: { delta: true },
    }),
  ]);
  const ledgerBonus = ledgerRecords.reduce(
    (sum, item) => sum + (item.weightBonus ?? 0),
    0,
  );
  await db.customerCommerceState.upsert({
    where: { shopifyCustomerId },
    create: {
      shopifyCustomerId,
      baseWeight: Math.max(
        0,
        currentWeight -
          ledgerBonus -
          priorWeightEvents.reduce((sum, item) => sum + item.delta, 0),
      ),
      legacyPurchasedDropIds: legacyDropIds,
    },
    update: {},
  });

  await db.lotteryApply.updateMany({
    where: {
      shopifyCustomerId,
      dropId,
      status: {
        in: [
          "won",
          "expiring",
          "expired",
          "purchase_processing",
          "backfill_revocation_pending",
        ],
      },
    },
    data: {
      status: "purchase_processing",
      lastError: null,
    },
  });

  // DB-owned projection consumes only this Drop right and preserves all others.
  await syncCustomerLotteryProjection(admin, db, shopifyCustomerId);
  await syncCustomerCommerceProjection(admin, db, shopifyCustomerId);

  const metafields = [
    {
      ownerId: shopifyCustomerId,
      namespace: "nkf",
      key: "last_purchase_drop_id",
      type: "single_line_text_field",
      value: dropId,
    },
    {
      ownerId: shopifyCustomerId,
      namespace: "nkf",
      key: "ownership_fragment",
      type: "single_line_text_field",
      value: record.fragment,
    },
  ];

  try {
    const setData = await shopifyGraphql<{
      metafieldsSet: { userErrors: Array<{ field?: string[]; message?: string }> };
    }>(admin, METAFIELDS_SET_MUTATION, { metafields });
    throwOnUserErrors("metafieldsSet(purchase)", setData.metafieldsSet.userErrors);

    const tagData = await shopifyGraphql<{
      tagsAdd: { userErrors: Array<{ field?: string[]; message?: string }> };
    }>(admin, TAGS_ADD_MUTATION, {
      id: shopifyCustomerId,
      tags: ["NK_EARLY"],
    });
    throwOnUserErrors("tagsAdd(purchase)", tagData.tagsAdd.userErrors);

    if (record.penaltyCleanupRequired && !record.penaltyReconciledAt) {
      const otherPenaltySources = await db.lotteryApply.count({
        where: {
          shopifyCustomerId,
          OR: [
            { status: { in: ["expiring", "expired"] } },
            { lastError: "STALE_EXPIRY_LEASE_RECOVERED" },
          ],
        },
      });
      if (otherPenaltySources === 0) {
        const deleteData = await shopifyGraphql<{
          metafieldsDelete: {
            userErrors: Array<{ field?: string[]; message?: string }>;
          };
        }>(
          admin,
          `#graphql
            mutation clearPurchasePenalty($metafields: [MetafieldIdentifierInput!]!) {
              metafieldsDelete(metafields: $metafields) {
                userErrors { field message }
              }
            }`,
          {
            metafields: [{
              ownerId: shopifyCustomerId,
              namespace: "nkf",
              key: "penalty_until",
            }],
          },
        );
        throwOnUserErrors(
          "metafieldsDelete(penalty)",
          deleteData.metafieldsDelete.userErrors,
        );
      }
      record = await db.purchaseRecord.update({
        where: { id: record.id },
        data: { penaltyReconciledAt: new Date() },
      });
    }

    await db.$transaction([
      db.lotteryApply.updateMany({
        where: { shopifyCustomerId, dropId },
        data: {
          status: "purchased",
          purchaseExpiresAt: null,
          notificationStatus: null,
          lastError: null,
        },
      }),
      db.purchaseRecord.update({
        where: { id: record.id },
        data: {
          status: "completed",
          completedAt: new Date(),
          lastError: null,
        },
      }),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db.purchaseRecord.update({
      where: { id: record.id },
      data: { status: "processing", lastError: message },
    });
    throw error;
  }

  console.log(
    `[purchase-record] Completed purchase: customer=${shopifyCustomerId}, order=${shopifyOrderId}, drop=${dropId}, targetWeight=${record.targetWeight}`,
  );

  // 7. LINE連携済み顧客にMemberページへ誘導するpush通知 (0419 #8 SNS拡散)
  // 失敗しても購入処理自体は成功扱い（catchでログのみ）
  try {
    const lineUserId = customer.lineUserId?.value;
    if (lineUserId && lineUserId.length > 0) {
      const storeDomain = process.env.CUSTOMER_DOMAIN ?? "noseknows.jp";
      const messages = buildPurchaseCompleteLineMessage(
        storeDomain,
        ownershipFragment,
      );
      const lineResult = await sendLinePushMessage(
        lineUserId,
        messages,
        createLineRetryKey(`purchase:${shopifyOrderId}:${shopifyCustomerId}`),
      );
      if (!lineResult.sent) {
        console.warn(
          `[purchase-record] LINE push failed for ${shopifyCustomerId}: ${lineResult.error}`,
        );
      }
    }
  } catch (error) {
    console.error("[purchase-record] LINE notify error:", error);
  }

  return { recorded: true, dropId, weightBonus };
}
