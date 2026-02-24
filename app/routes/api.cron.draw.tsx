/**
 * POST /api/cron/draw
 *
 * 抽選実行エンドポイント。
 * CRONジョブまたは手動トリガーで呼び出される。
 * CRON_SECRETによる認証が必須。
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { ActionFunctionArgs } from "react-router";
import { unauthenticated } from "../shopify.server";
import db from "../db.server";
import { executeDraw } from "../lib/lottery-draw.server";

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
    console.error("[draw] CRON_SECRET is not configured");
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
 * POST handler for /api/cron/draw
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  // 1. CRON_SECRET認証
  if (!verifyCronSecret(request)) {
    return jsonResponse({ ok: false, error: "UNAUTHORIZED" }, 401);
  }

  // 2. リクエストボディのパースとバリデーション
  let body: { drop_id?: string; quota?: number };
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "INVALID_REQUEST" }, 400);
  }

  const { drop_id: dropId, quota } = body;

  // drop_idのバリデーション (GID形式)
  if (!dropId || typeof dropId !== "string") {
    return jsonResponse({ ok: false, error: "INVALID_DROP_ID" }, 400);
  }
  if (!/^gid:\/\/shopify\/Product\/\d+$/.test(dropId)) {
    return jsonResponse({ ok: false, error: "INVALID_DROP_ID" }, 400);
  }

  // quotaのバリデーション (正の整数)
  if (quota === undefined || quota === null) {
    return jsonResponse({ ok: false, error: "INVALID_QUOTA" }, 400);
  }
  if (typeof quota !== "number" || !Number.isInteger(quota) || quota <= 0) {
    return jsonResponse({ ok: false, error: "INVALID_QUOTA" }, 400);
  }

  // quota上限チェック (異常な値によるリソース枯渇を防止)
  const MAX_QUOTA = 1000;
  if (quota > MAX_QUOTA) {
    return jsonResponse(
      { ok: false, error: "QUOTA_EXCEEDS_LIMIT", maxQuota: MAX_QUOTA },
      400,
    );
  }

  try {
    // 3. Shopify Admin APIクライアントの取得
    const shopDomain =
      process.env.SHOP_DOMAIN || "nose-knows.myshopify.com";
    const { admin } = await unauthenticated.admin(shopDomain);

    // 4. 商品の存在確認
    const productResponse = await admin.graphql(
      `#graphql
        query productById($id: ID!) {
          product(id: $id) {
            id
            status
          }
        }`,
      {
        variables: { id: dropId },
      },
    );

    const productJson = await productResponse.json();
    if (!productJson.data?.product) {
      return jsonResponse({ ok: false, error: "INVALID_DROP_ID" }, 400);
    }

    // 5. 抽選の実行 (冪等性はDB unique制約で保証)
    const result = await executeDraw(admin, db, dropId, quota);
    return jsonResponse({ ok: true, ...result }, 200);
  } catch (error) {
    // 冪等性: Prisma unique constraint violation = 既に抽選済み
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      const existingDraw = await db.lotteryDraw.findUnique({
        where: { dropId },
      });
      return jsonResponse(
        {
          ok: false,
          error: "ALREADY_DRAWN",
          drawId: existingDraw?.id,
          status: existingDraw?.status,
        },
        409,
      );
    }
    console.error("[draw] Unexpected error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" }, 500);
  }
};
