import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import {
  determineMemberState,
  type MemberState,
} from "../lib/customer-state.server";
import type { LotteryApplyRecord, PurchaseRight } from "../lib/types.server";
import {
  extractRelevantDropId,
  fetchDropInfo,
  fetchPurchaseHistory,
  parseCustomerFields,
  type CurrentDropInfo,
  type CustomerStatusResult,
  type NotificationLogEntry,
  type PurchaseHistoryEntry,
} from "../lib/status-view.server";
import { shopifyGraphql } from "../lib/shopify-graphql.server";

/** JSON response helper */
function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * GET /apps/nk/status
 *
 * Retrieve the logged-in customer's lottery status, ownership fragment,
 * purchase rights, penalty info, tags, member state, and notification log.
 * Shopify App Proxy automatically appends logged_in_customer_id as a query parameter.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.public.appProxy(request);

  if (!admin) {
    return jsonResponse({ ok: false, error: "APP_NOT_INSTALLED" });
  }

  const url = new URL(request.url);
  const loggedInCustomerId = url.searchParams.get("logged_in_customer_id");

  // 未ログイン時のデフォルトレスポンス
  const emptyResponse = {
    ok: true as const,
    applies: [] as LotteryApplyRecord[],
    fragment: null,
    purchased_drop_ids: [] as string[],
    purchase_right: null as PurchaseRight | null,
    purchase_rights: [] as PurchaseRight[],
    penalty_until: null as string | null,
    tags: [] as string[],
    verified: false,
    has_line: false,
    state: { kind: "NONE" } as MemberState,
    notification_log: [] as NotificationLogEntry[],
    draw_at: null as string | null,
    current_drop: null as CurrentDropInfo | null,
    purchase_history: [] as PurchaseHistoryEntry[],
  };

  if (!loggedInCustomerId) {
    return jsonResponse(emptyResponse);
  }

  try {
    const customerGid = loggedInCustomerId.startsWith("gid://")
      ? loggedInCustomerId
      : `gid://shopify/Customer/${loggedInCustomerId}`;

    const data = await shopifyGraphql<{
      customer: CustomerStatusResult | null;
    }>(
      admin,
      `#graphql
        query customerLotteryStatus($id: ID!) {
          customer(id: $id) {
            id
            tags
            metafield(namespace: "nkf", key: "lottery_applies") { value }
            fragment: metafield(namespace: "nkf", key: "ownership_fragment") { value }
            purchasedDropIds: metafield(namespace: "nkf", key: "purchased_drop_ids") { value }
            purchaseRight: metafield(namespace: "nkf", key: "purchase_right") { value }
            penaltyUntil: metafield(namespace: "nkf", key: "penalty_until") { value }
            verified: metafield(namespace: "nkf", key: "verified") { value }
            lineUserId: metafield(namespace: "nkf", key: "line_user_id") { value }
            permanentBan: metafield(namespace: "nkf", key: "permanent_ban") { value }
            notificationLog: metafield(namespace: "nkf", key: "notification_log") { value }
          }
        }`,
      { id: customerGid },
    );
    const customer = data.customer;

    if (!customer) {
      return jsonResponse(emptyResponse);
    }

    const parsed = parseCustomerFields(customer);

    const state = determineMemberState({
      tags: parsed.tags,
      permanentBan: parsed.permanentBan,
      penaltyUntil: parsed.penaltyUntil,
      purchasedDropIds: parsed.purchasedDropIds,
      purchaseRight: parsed.purchaseRight,
      lotteryApplies: parsed.lotteryApplies,
    });

    const relevantDropId = extractRelevantDropId(state);
    // 現在のDrop情報と購入履歴を並列で取得（履歴が空なら fetch自体スキップ）
    const [dropInfo, purchaseHistory] = await Promise.all([
      relevantDropId
        ? fetchDropInfo(admin, relevantDropId)
        : Promise.resolve({ drawAt: null, currentDrop: null }),
      fetchPurchaseHistory(admin, parsed.purchasedDropIds),
    ]);

    return jsonResponse({
      ok: true,
      applies: parsed.lotteryApplies,
      fragment: parsed.fragment,
      purchased_drop_ids: parsed.purchasedDropIds,
      purchase_right: parsed.purchaseRight,
      purchase_rights: parsed.purchaseRights,
      penalty_until: parsed.penaltyUntil,
      tags: parsed.tags,
      verified: parsed.verified,
      has_line: parsed.hasLine,
      state,
      notification_log: parsed.notificationLog,
      draw_at: dropInfo.drawAt,
      current_drop: dropInfo.currentDrop,
      purchase_history: purchaseHistory,
    });
  } catch (error) {
    console.error("Status query error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" });
  }
};
