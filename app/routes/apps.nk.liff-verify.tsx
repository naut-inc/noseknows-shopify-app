import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import {
  consumeRateLimit,
  RATE_LIMITS,
} from "../lib/rate-limit.server";
import type { AdminGraphQL } from "../lib/types.server";
import { reserveLineIdentity } from "../lib/line-identity.server";
import { shopifyGraphql, throwOnUserErrors } from "../lib/shopify-graphql.server";
import { initializeCommerceAndRecordWeightEvent } from "../lib/weight-event.server";
import { syncCustomerCommerceProjection } from "../lib/purchase-record.server";

/** JSON response helper - all responses are HTTP 200 */
function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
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
  const data = await shopifyGraphql<{
    customer: {
      verified: { value: string } | null;
      weight: { value: string } | null;
      lineUserId: { value: string } | null;
    } | null;
  }>(
    admin,
    `#graphql
      query customerVerifyStatus($id: ID!) {
        customer(id: $id) {
          verified: metafield(namespace: "nkf", key: "verified") { value }
          weight: metafield(namespace: "nkf", key: "lottery_weight") { value }
          lineUserId: metafield(namespace: "nkf", key: "line_user_id") { value }
        }
      }`,
    { id: customerGid },
  );
  const customer = data.customer;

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
): Promise<void> {
  const data = await shopifyGraphql<{
    metafieldsSet: { userErrors: Array<{ field?: string[]; message?: string }> };
  }>(
    admin,
    `#graphql
      mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          userErrors { field message }
        }
      }`,
    {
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
      ],
    },
  );
  throwOnUserErrors("metafieldsSet(LIFF)", data.metafieldsSet.userErrors);
}

/** Backfill-safe lookup for LINE mappings created before LineIdentity existed. */
async function findCustomerByLineUserId(
  admin: AdminGraphQL,
  lineUserId: string,
  currentCustomerId: string,
): Promise<string | null> {
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const data: {
      customers: {
        nodes: Array<{
          id: string;
          lineUserId: { value: string } | null;
        }>;
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } = await shopifyGraphql(
      admin,
      `#graphql
        query customersByLineIdentity($cursor: String) {
          customers(first: 100, after: $cursor) {
            nodes {
              id
              lineUserId: metafield(namespace: "nkf", key: "line_user_id") {
                value
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { cursor },
    );
    const match = data.customers.nodes.find(
      (customer) =>
        customer.id !== currentCustomerId &&
        customer.lineUserId?.value === lineUserId,
    );
    if (match) return match.id;
    if (!data.customers.pageInfo.hasNextPage) return null;
    cursor = data.customers.pageInfo.endCursor;
    if (!cursor) throw new Error("Customer pagination is missing endCursor");
  }
  throw new Error("Customer pagination exceeded the safety limit");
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

  // 4. Shopify署名済みのログイン顧客単位で制限。
  if (
    !(await consumeRateLimit(db, {
      key: `liff:customer:${loggedInCustomerId}`,
      ...RATE_LIMITS.IP,
    }))
  ) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }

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

    const legacyOwner = await findCustomerByLineUserId(
      admin,
      lineProfile.userId,
      customerGid,
    );
    if (legacyOwner) {
      return jsonResponse({ ok: false, error: "LINE_ALREADY_LINKED" });
    }

    // 7. 既にverified済みかチェック (冪等性: weight二重加算を防止)
    const existingMeta = await fetchVerificationStatus(admin, customerGid);
    if (
      existingMeta.lineUserId &&
      existingMeta.lineUserId !== lineProfile.userId
    ) {
      return jsonResponse({ ok: false, error: "CUSTOMER_ALREADY_LINKED" });
    }

    const reservation = await reserveLineIdentity(
      db,
      lineProfile.userId,
      customerGid,
    );
    if (reservation !== "ok") {
      return jsonResponse({ ok: false, error: reservation });
    }

    if (existingMeta.verified) {
      const pendingProjection = await db.weightEvent.findUnique({
        where: { eventKey: `line-verify:${customerGid}` },
        select: { id: true },
      });
      if (pendingProjection) {
        await syncCustomerCommerceProjection(admin, db, customerGid);
      }
      return jsonResponse({
        ok: true,
        verified: true,
        message: "ALREADY_VERIFIED",
      });
    }

    // 8. metafieldsSet: verified + line_user_id + weight加算
    const currentWeight = existingMeta.weight;
    await initializeCommerceAndRecordWeightEvent(db, {
      eventKey: `line-verify:${customerGid}`,
      shopifyCustomerId: customerGid,
      delta: 3,
      kind: "line_verification",
      observedShopifyWeight: currentWeight,
    });
    await setVerifiedMetafields(
      admin,
      customerGid,
      lineProfile.userId,
    );
    await syncCustomerCommerceProjection(
      admin,
      db,
      customerGid,
    );

    return jsonResponse({ ok: true, verified: true });
  } catch (error) {
    console.error("LIFF verify error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" });
  }
};
