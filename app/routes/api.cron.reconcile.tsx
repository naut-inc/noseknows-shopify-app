/**
 * POST /api/cron/reconcile
 *
 * 失効処理 + 繰り上げ当選エンドポイント。
 * CRONジョブまたは手動トリガーで呼び出される。
 * CRON_SECRETによる認証が必須。
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { ActionFunctionArgs } from "react-router";
import { unauthenticated } from "../shopify.server";
import db from "../db.server";
import { executeReconcile } from "../lib/reconcile.server";

/** JSON response helper with explicit status codes */
function jsonResponse(
  data: Record<string, unknown>,
  status: number,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Verify CRON_SECRET using timing-safe comparison.
 * Authorizationヘッダーの"Bearer <token>"形式を検証。
 */
function verifyCronSecret(request: Request): boolean {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    console.error("[reconcile] CRON_SECRET is not configured");
    return false;
  }

  const authHeader = request.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return false;
  }

  const token = authHeader.slice(7);

  // タイミング攻撃対策: HMAC化して長さを揃え、一定時間で比較
  const hmac = (data: string) =>
    createHmac("sha256", "nk-cron").update(data).digest();
  return timingSafeEqual(hmac(token), hmac(cronSecret));
}

/**
 * POST handler for /api/cron/reconcile
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  // 1. CRON_SECRET認証
  if (!verifyCronSecret(request)) {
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
