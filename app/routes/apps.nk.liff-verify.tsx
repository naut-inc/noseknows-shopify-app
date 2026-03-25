import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import {
  checkRateLimit,
  recordRateLimitHits,
  RATE_LIMITS,
} from "../lib/rate-limit.server";
import type { AdminGraphQL } from "../lib/types.server";

/** JSON response helper - all responses are HTTP 200 */
function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// LINE ID Token verification
// ---------------------------------------------------------------------------

interface LineProfile {
  userId: string;
  name: string;
  picture?: string;
}

/**
 * Verify LINE ID token via LINE Platform API.
 *
 * @param idToken - Raw JWT from liff.getIDToken()
 * @returns Verified LINE profile or null if invalid
 */
async function verifyLineIdToken(
  idToken: string,
): Promise<LineProfile | null> {
  const channelId = process.env.LINE_CHANNEL_ID;
  if (!channelId) {
    throw new Error("LINE_CHANNEL_ID environment variable is not set");
  }

  const response = await fetch("https://api.line.me/oauth2/v2.1/verify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      id_token: idToken,
      client_id: channelId,
    }),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    console.error(
      "[liff-verify] LINE API error:",
      response.status,
      errorBody,
    );
    return null;
  }

  const data = await response.json();

  // audクレームがChannel IDと一致するか確認 (LINE APIがaudを数値で返す場合があるためString比較)
  if (String(data.aud) !== String(channelId)) {
    console.error("LINE verify: aud mismatch", data.aud, channelId);
    return null;
  }

  // subクレームの存在確認 (LINE APIの異常レスポンス対策)
  if (!data.sub) {
    console.error("LINE verify: missing sub claim");
    return null;
  }

  return {
    userId: data.sub,
    name: data.name,
    picture: data.picture,
  };
}

// ---------------------------------------------------------------------------
// Shopify metafield helpers
// ---------------------------------------------------------------------------

/**
 * Fetch current verification status and weight for a customer.
 */
async function fetchVerificationStatus(
  admin: AdminGraphQL,
  customerGid: string,
): Promise<{ verified: boolean; weight: number; lineUserId: string | null }> {
  const response = await admin.graphql(
    `#graphql
      query customerVerifyStatus($id: ID!) {
        customer(id: $id) {
          verified: metafield(namespace: "nkf", key: "verified") { value }
          weight: metafield(namespace: "nkf", key: "lottery_weight") { value }
          lineUserId: metafield(namespace: "nkf", key: "line_user_id") { value }
        }
      }`,
    { variables: { id: customerGid } },
  );

  const json = await response.json();
  const customer = json.data?.customer as {
    verified: { value: string } | null;
    weight: { value: string } | null;
    lineUserId: { value: string } | null;
  } | null;

  return {
    verified: customer?.verified?.value === "true",
    weight: customer?.weight?.value
      ? parseInt(customer.weight.value, 10)
      : 0,
    lineUserId: customer?.lineUserId?.value || null,
  };
}

/**
 * Set verified=true, store line_user_id, and increment weight by 3.
 */
async function setVerifiedMetafields(
  admin: AdminGraphQL,
  customerGid: string,
  lineUserId: string,
  currentWeight: number,
): Promise<void> {
  const response = await admin.graphql(
    `#graphql
      mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          userErrors { field message }
        }
      }`,
    {
      variables: {
        metafields: [
          {
            ownerId: customerGid,
            namespace: "nkf",
            key: "verified",
            value: "true",
            type: "single_line_text_field",
          },
          {
            ownerId: customerGid,
            namespace: "nkf",
            key: "line_user_id",
            value: lineUserId,
            type: "single_line_text_field",
          },
          {
            ownerId: customerGid,
            namespace: "nkf",
            key: "lottery_weight",
            value: String(currentWeight + 3),
            type: "number_integer",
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
    throw new Error(`Failed to set verified metafields: ${errorMsg}`);
  }
}

// ---------------------------------------------------------------------------
// Action handler
// ---------------------------------------------------------------------------

/**
 * POST /apps/nk/liff-verify
 *
 * Verify a LINE LIFF ID token and link the LINE account to a Shopify customer.
 * Sets verified=true, stores line_user_id, and increments lottery_weight by 3.
 *
 * Request body: { id_token: string }
 * Requires logged-in customer (logged_in_customer_id from App Proxy).
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  // 1. Shopify App Proxy署名検証
  const { admin } = await authenticate.public.appProxy(request);
  if (!admin) {
    return jsonResponse({ ok: false, error: "APP_NOT_INSTALLED" });
  }

  // 2. ログイン顧客ID取得 (App Proxyが自動付与)
  const url = new URL(request.url);
  const loggedInCustomerId = url.searchParams.get("logged_in_customer_id");
  if (!loggedInCustomerId) {
    return jsonResponse({ ok: false, error: "NOT_LOGGED_IN" });
  }

  // 3. リクエストボディ
  let body: { id_token?: string };
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "INVALID_REQUEST" });
  }

  const { id_token: idToken } = body;
  if (!idToken) {
    return jsonResponse({ ok: false, error: "MISSING_TOKEN" });
  }

  // 4. Rate limit (IP)
  const clientIp =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("cf-connecting-ip") ||
    "unknown";
  const ipKey = `liff:${clientIp}`;
  const ipAllowed = await checkRateLimit(
    db,
    ipKey,
    RATE_LIMITS.IP.maxCount,
    RATE_LIMITS.IP.windowMs,
  );
  if (!ipAllowed) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }

  // 4.5 Rate limitカウンター即時更新 (無効トークン連打の攻撃防止)
  await recordRateLimitHits(db, [
    { key: ipKey, windowMs: RATE_LIMITS.IP.windowMs },
  ]);

  try {
    // 5. LINE ID Token検証
    const lineProfile = await verifyLineIdToken(idToken);
    if (!lineProfile) {
      return jsonResponse({ ok: false, error: "INVALID_TOKEN" });
    }

    // 6. 顧客GID構築
    const customerGid = loggedInCustomerId.startsWith("gid://")
      ? loggedInCustomerId
      : `gid://shopify/Customer/${loggedInCustomerId}`;

    // 7. 既にverified済みかチェック (冪等性: weight二重加算を防止)
    const existingMeta = await fetchVerificationStatus(admin, customerGid);
    if (existingMeta.verified) {
      return jsonResponse({
        ok: true,
        verified: true,
        message: "ALREADY_VERIFIED",
      });
    }

    // 8. metafieldsSet: verified + line_user_id + weight加算
    const currentWeight = existingMeta.weight;
    await setVerifiedMetafields(
      admin,
      customerGid,
      lineProfile.userId,
      currentWeight,
    );

    return jsonResponse({ ok: true, verified: true });
  } catch (error) {
    console.error("LIFF verify error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" });
  }
};
