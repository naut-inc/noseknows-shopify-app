/**
 * Purchase record processor for orders/paid webhook.
 * Records purchase, issues Fragment, assigns NK_EARLY tag.
 */

import { Prisma } from "@prisma/client";
import type { AdminGraphQL, LotteryApplyRecord, PurchaseRight } from "./types.server";
import { generateOwnershipFragment } from "./fragment-generator.server";
import {
  sendLinePushMessage,
  buildPurchaseCompleteLineMessage,
} from "./line-messaging.server";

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

/**
 * Parse purchase_right metafield value into PurchaseRight or null.
 * 空文字列やJSON parse失敗時はnullを返す。
 */
function parsePurchaseRight(value: string | null | undefined): PurchaseRight | null {
  if (!value || value.trim() === "") return null;
  try {
    const parsed = JSON.parse(value) as PurchaseRight;
    if (!parsed.drop_id || !parsed.expires_at) return null;
    return parsed;
  } catch {
    return null;
  }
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
  db: any, // PrismaClient
  input: PurchaseRecordInput,
): Promise<PurchaseRecordResult> {
  const { shopifyCustomerId, shopifyOrderId, email, lineItemProductIds } = input;

  // 1. 顧客のmetafieldを取得
  const metaResponse = await admin.graphql(CUSTOMER_METAFIELDS_QUERY, {
    variables: { id: shopifyCustomerId },
  });
  const metaJson = await metaResponse.json();
  const customer = metaJson.data?.customer;

  if (!customer) {
    console.warn("[purchase-record] Customer not found:", shopifyCustomerId);
    return { recorded: false, reason: "no_purchase_right" };
  }

  // 2. purchase_rightをパースして検証
  const purchaseRight = parsePurchaseRight(customer.metafield?.value);
  if (!purchaseRight) {
    return { recorded: false, reason: "no_purchase_right" };
  }

  const { drop_id: dropId } = purchaseRight;

  // 3. カート内商品にdrop_idが含まれるか確認
  if (!lineItemProductIds.includes(dropId)) {
    return { recorded: false, reason: "product_mismatch" };
  }

  // 4. DB記録 (冪等性: shopifyOrderId @uniqueによりP2002で二重処理を検知)
  try {
    await db.purchaseRecord.create({
      data: {
        shopifyCustomerId,
        shopifyOrderId,
        email,
        dropId,
      },
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return { recorded: false, reason: "already_recorded" };
    }
    throw error;
  }

  // 5. metafield一括更新
  // purchased_drop_ids: 既存配列にdrop_idを追加（重複なし）
  const existingDropIds: string[] = (() => {
    try {
      const val = customer.purchasedDropIds?.value;
      return val ? (JSON.parse(val) as string[]) : [];
    } catch {
      return [];
    }
  })();
  // Weight scoring: T9-5/T9-6/T9-7 (dropId追加前の状態で計算)
  const currentWeight = parseInt(customer.weight?.value ?? "0", 10) || 0;
  const weightBonus = calculatePurchaseWeightBonus(existingDropIds, dropId);

  if (!existingDropIds.includes(dropId)) {
    existingDropIds.push(dropId);
  }

  // lottery_applies: 該当エントリのstatusを"purchased"に変更
  const lotteryApplies: LotteryApplyRecord[] = (() => {
    try {
      const val = customer.lotteryApplies?.value;
      return val ? (JSON.parse(val) as LotteryApplyRecord[]) : [];
    } catch {
      return [];
    }
  })();
  for (const entry of lotteryApplies) {
    if (entry.drop_id === dropId) {
      entry.status = "purchased";
    }
  }

  // Fragment生成
  const { fragment } = generateOwnershipFragment(shopifyCustomerId, shopifyOrderId);

  const metafields = [
    {
      ownerId: shopifyCustomerId,
      namespace: "nkf",
      key: "purchased_drop_ids",
      type: "json",
      value: JSON.stringify(existingDropIds),
    },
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
      key: "purchase_right",
      type: "json",
      // 購入権を消費済みとしてnullで上書き（削除の代替）
      value: "null",
    },
    {
      ownerId: shopifyCustomerId,
      namespace: "nkf",
      key: "lottery_applies",
      type: "json",
      value: JSON.stringify(lotteryApplies),
    },
    {
      ownerId: shopifyCustomerId,
      namespace: "nkf",
      key: "ownership_fragment",
      type: "single_line_text_field",
      value: fragment,
    },
    {
      ownerId: shopifyCustomerId,
      namespace: "nkf",
      key: "lottery_weight",
      type: "number_integer",
      value: String(currentWeight + weightBonus),
    },
  ];

  const setResponse = await admin.graphql(METAFIELDS_SET_MUTATION, {
    variables: { metafields },
  });
  const setJson = await setResponse.json();
  const setErrors = setJson.data?.metafieldsSet?.userErrors;
  if (setErrors?.length > 0) {
    console.error("[purchase-record] metafieldsSet errors:", setErrors);
  }

  // 6. NK_EARLYタグを付与
  const tagsResponse = await admin.graphql(TAGS_ADD_MUTATION, {
    variables: { id: shopifyCustomerId, tags: ["NK_EARLY"] },
  });
  const tagsJson = await tagsResponse.json();
  const tagErrors = tagsJson.data?.tagsAdd?.userErrors;
  if (tagErrors?.length > 0) {
    console.error("[purchase-record] tagsAdd errors:", tagErrors);
  }

  console.log(
    `[purchase-record] Recorded purchase: customer=${shopifyCustomerId}, order=${shopifyOrderId}, drop=${dropId}, weight=${currentWeight}+${weightBonus}=${currentWeight + weightBonus}`,
  );

  // 7. LINE連携済み顧客にMemberページへ誘導するpush通知 (0419 #8 SNS拡散)
  // 失敗しても購入処理自体は成功扱い（catchでログのみ）
  try {
    const lineUserId = customer.lineUserId?.value;
    if (lineUserId && lineUserId.length > 0) {
      const storeDomain = process.env.CUSTOMER_DOMAIN ?? "noseknows.jp";
      const messages = buildPurchaseCompleteLineMessage(storeDomain, fragment);
      const lineResult = await sendLinePushMessage(lineUserId, messages);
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
