/**
 * Webhook handler for orders/paid topic.
 *
 * 注文確定時に購入記録・Fragment発行・NK_EARLYタグ付与を行う。
 * Shopifyはエラー時にリトライするため、常に200を返す。
 */

import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { processPurchaseRecord } from "../lib/purchase-record.server";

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
  const { shop, topic, payload, admin } = await authenticate.webhook(request);

  console.log(`Received ${topic} webhook for ${shop}`);

  const order = payload as unknown as OrdersPaidPayload;

  // 顧客情報がない注文はスキップ（ゲスト購入など）
  if (!order.customer?.id) {
    console.log("[webhook:orders/paid] No customer in order, skipping");
    return new Response();
  }

  // 数値IDをGID形式に変換
  const shopifyCustomerId = `gid://shopify/Customer/${order.customer.id}`;
  const shopifyOrderId = `gid://shopify/Order/${order.id}`;
  const email = order.email || "";

  const lineItemProductIds = (order.line_items || []).map(
    (item) => `gid://shopify/Product/${item.product_id}`,
  );

  if (lineItemProductIds.length === 0) {
    console.log("[webhook:orders/paid] No line items in order, skipping");
    return new Response();
  }

  try {
    // adminがundefinedの場合はwebhookのtopic登録のみの可能性がある
    if (!admin) {
      console.error("[webhook:orders/paid] Admin API client not available");
      return new Response();
    }

    const result = await processPurchaseRecord(admin, db, {
      shopifyCustomerId,
      shopifyOrderId,
      email,
      lineItemProductIds,
    });

    console.log("[webhook:orders/paid] Result:", JSON.stringify(result));
  } catch (error) {
    // エラーログのみ出力し、200を返す（Shopifyリトライ防止）
    console.error("[webhook:orders/paid] Error processing purchase:", error);
  }

  // Shopifyはエラー時にリトライするため、常に200を返す
  return new Response();
};
