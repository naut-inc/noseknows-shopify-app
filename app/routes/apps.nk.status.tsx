import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";

/** JSON response helper */
function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** Apply entry returned from lottery_applies metafield */
interface ApplyEntry {
  drop_id: string;
  applied_at: string;
  status: string;
}

/** Purchase right returned from purchase_right metafield */
interface PurchaseRight {
  drop_id: string;
  expires_at: string;
}

/** Shape of the GraphQL customer response */
interface CustomerStatusResult {
  id: string;
  tags: string[];
  metafield: { value: string } | null;
  fragment: { value: string } | null;
  purchasedDropIds: { value: string } | null;
  purchaseRight: { value: string } | null;
  penaltyUntil: { value: string } | null;
  verified: { value: string } | null;
  lineUserId: { value: string } | null;
}

/**
 * GET /apps/nk/status
 *
 * Retrieve the logged-in customer's lottery status, ownership fragment,
 * purchase rights, penalty info, and tags.
 * Shopify App Proxy automatically appends logged_in_customer_id as a query parameter.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  // 1. Shopify署名検証
  const { admin } = await authenticate.public.appProxy(request);

  if (!admin) {
    return jsonResponse({ ok: false, error: "APP_NOT_INSTALLED" });
  }

  // 2. ログイン顧客IDを取得 (Shopify App Proxyが自動付与)
  const url = new URL(request.url);
  const loggedInCustomerId = url.searchParams.get("logged_in_customer_id");

  // 未ログイン時はデフォルト値を返す
  if (!loggedInCustomerId) {
    return jsonResponse({
      ok: true,
      applies: [],
      fragment: null,
      purchased_drop_ids: [],
      purchase_right: null,
      penalty_until: null,
      tags: [],
      verified: false,
      has_line: false,
    });
  }

  try {
    // 顧客IDをShopify GID形式に変換
    const customerGid = loggedInCustomerId.startsWith("gid://")
      ? loggedInCustomerId
      : `gid://shopify/Customer/${loggedInCustomerId}`;

    // 3. 顧客のmetafieldとタグを一括取得
    const response = await admin.graphql(
      `#graphql
        query customerLotteryStatus($id: ID!) {
          customer(id: $id) {
            id
            tags
            metafield(namespace: "nkf", key: "lottery_applies") {
              value
            }
            fragment: metafield(namespace: "nkf", key: "ownership_fragment") {
              value
            }
            purchasedDropIds: metafield(namespace: "nkf", key: "purchased_drop_ids") {
              value
            }
            purchaseRight: metafield(namespace: "nkf", key: "purchase_right") {
              value
            }
            penaltyUntil: metafield(namespace: "nkf", key: "penalty_until") {
              value
            }
            verified: metafield(namespace: "nkf", key: "verified") {
              value
            }
            lineUserId: metafield(namespace: "nkf", key: "line_user_id") {
              value
            }
          }
        }`,
      {
        variables: { id: customerGid },
      },
    );

    const json = await response.json();
    const customer = json.data?.customer as CustomerStatusResult | null;

    if (!customer) {
      return jsonResponse({
        ok: true,
        applies: [],
        fragment: null,
        purchased_drop_ids: [],
        purchase_right: null,
        penalty_until: null,
        tags: [],
        verified: false,
        has_line: false,
      });
    }

    // --- メタフィールドの値をパース ---

    // applies (既存ロジック + Array.isArrayガード)
    let applies: ApplyEntry[] = [];
    if (customer.metafield?.value) {
      try {
        const parsed = JSON.parse(customer.metafield.value);
        applies = Array.isArray(parsed) ? parsed : [];
      } catch {
        applies = [];
      }
    }

    // fragment
    const fragment: string | null = customer.fragment?.value || null;

    // purchased_drop_ids (JSONパース失敗時は空配列 + Array.isArrayガード)
    let purchasedDropIds: string[] = [];
    if (customer.purchasedDropIds?.value) {
      try {
        const parsed = JSON.parse(customer.purchasedDropIds.value);
        purchasedDropIds = Array.isArray(parsed) ? parsed : [];
      } catch {
        purchasedDropIds = [];
      }
    }

    // purchase_right ("null"文字列はnullとして扱う)
    let purchaseRight: PurchaseRight | null = null;
    if (
      customer.purchaseRight?.value &&
      customer.purchaseRight.value !== "null"
    ) {
      try {
        purchaseRight = JSON.parse(customer.purchaseRight.value);
      } catch {
        purchaseRight = null;
      }
    }

    // penalty_until
    const penaltyUntil: string | null = customer.penaltyUntil?.value || null;

    // tags
    const tags: string[] = customer.tags || [];

    // verified: metafieldの値が"true"の場合のみtrue
    const verified: boolean = customer.verified?.value === "true";

    // has_line: line_user_idが存在するかどうかのみ公開（プライバシー保護のため実値は非公開）
    const hasLine: boolean =
      customer.lineUserId?.value != null &&
      customer.lineUserId.value.length > 0;

    return jsonResponse({
      ok: true,
      applies,
      fragment,
      purchased_drop_ids: purchasedDropIds,
      purchase_right: purchaseRight,
      penalty_until: penaltyUntil,
      tags,
      verified,
      has_line: hasLine,
    });
  } catch (error) {
    console.error("Status query error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" });
  }
};
