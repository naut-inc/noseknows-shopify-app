/**
 * POST /api/cron/reconcile
 *
 * 失効処理 + 繰り上げ当選エンドポイント。
 * CRONジョブまたは手動トリガーで呼び出される。
 * CRON_SECRETによる認証が必須。
 */

import type { ActionFunctionArgs } from "react-router";
import { unauthenticated } from "../shopify.server";
import db from "../db.server";
import { executeReconcile } from "../lib/reconcile.server";
import { verifyCronRequest } from "../lib/cron-auth.server";

/** JSON response helper with explicit status codes */
function jsonResponse(
  data: Record<string, unknown>,
  status: number,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Verify CRON_SECRET using timing-safe comparison.
 * Authorizationヘッダーの"Bearer <token>"形式を検証。
 */
/**
 * POST handler for /api/cron/reconcile
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  // 1. CRON_SECRET認証
  if (!verifyCronRequest(request, "reconcile")) {
    return jsonResponse({ ok: false, error: "UNAUTHORIZED" }, 401);
  }

  // 2. リクエストボディのパースとバリデーション
  let body: { drop_id?: string };
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "INVALID_REQUEST" }, 400);
  }

  const { drop_id: dropId } = body;

  // drop_idのバリデーション (GID形式)
  if (!dropId || typeof dropId !== "string") {
    return jsonResponse({ ok: false, error: "INVALID_DROP_ID" }, 400);
  }
  if (!/^gid:\/\/shopify\/Product\/\d+$/.test(dropId)) {
    return jsonResponse({ ok: false, error: "INVALID_DROP_ID" }, 400);
  }

  try {
    // 3. Shopify Admin APIクライアントの取得
    const shopDomain =
      process.env.SHOP_DOMAIN || "nose-knows.myshopify.com";
    const { admin } = await unauthenticated.admin(shopDomain);

    // 4. 失効処理 + 繰り上げ当選の実行
    const result = await executeReconcile(admin, db, dropId);
    return jsonResponse({ ok: true, ...result }, 200);
  } catch (error) {
    console.error("[reconcile] Unexpected error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" }, 500);
  }
};
