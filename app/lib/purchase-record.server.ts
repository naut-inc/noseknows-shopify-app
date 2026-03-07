/**
 * Purchase record processor for orders/paid webhook.
 * Records purchase, issues Fragment, assigns NK_EARLY tag.
 */

import { Prisma } from "@prisma/client";
import type { AdminGraphQL, LotteryApplyRecord, PurchaseRight } from "./types.server";
import { generateOwnershipFragment } from "./fragment-generator.server";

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
}

// --- GraphQL queries ---

const CUSTOMER_METAFIELDS_QUERY = `#graphql
  query customerMetafields($id: ID!) {
    customer(id: $id) {
      metafield(namespace: "nkf", key: "purchase_right") { value }
      purchasedDropIds: metafield(namespace: "nkf", key: "purchased_drop_ids") { value }
      lotteryApplies: metafield(namespace: "nkf", key: "lottery_applies") { value }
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
      type: "single_line_text_field",
      // 購入権を消費済みとして空文字列で上書き（削除の代替）
      value: "",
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
    `[purchase-record] Recorded purchase: customer=${shopifyCustomerId}, order=${shopifyOrderId}, drop=${dropId}`,
  );

  return { recorded: true, dropId };
}
