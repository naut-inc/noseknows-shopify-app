import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";

/** JSON response helper */
function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * GET /apps/nk/status
 *
 * ログイン顧客の抽選応募ステータスを取得するエンドポイント。
 * Shopify App Proxyが自動で logged_in_customer_id をクエリパラメータに付与。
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

  if (!loggedInCustomerId) {
    return jsonResponse({ ok: true, applies: [] });
  }

  try {
    // 顧客IDをShopify GID形式に変換
    const customerGid = loggedInCustomerId.startsWith("gid://")
      ? loggedInCustomerId
      : `gid://shopify/Customer/${loggedInCustomerId}`;

    // 3. 顧客のlottery_appliesメタフィールドを取得
    const response = await admin.graphql(
      `#graphql
        query customerLotteryStatus($id: ID!) {
          customer(id: $id) {
            id
            metafield(namespace: "nkf", key: "lottery_applies") {
              value
            }
          }
        }`,
      {
        variables: { id: customerGid },
      },
    );

    const json = await response.json();
    const customer = json.data?.customer;

    if (!customer) {
      return jsonResponse({ ok: true, applies: [] });
    }

    // メタフィールドの値をパース
    let applies: Array<{
      drop_id: string;
      applied_at: string;
      status: string;
    }> = [];

    if (customer.metafield?.value) {
      try {
        applies = JSON.parse(customer.metafield.value);
      } catch {
        applies = [];
      }
    }

    return jsonResponse({ ok: true, applies });
  } catch (error) {
    console.error("Status query error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" });
  }
};
