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
  let body: {
    drop_id?: string;
    quota?: number;
    allocation_plan?: number[];
    day?: number;
  };
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "INVALID_REQUEST" }, 400);
  }

  const { drop_id: dropId, quota, allocation_plan, day } = body;

  // drop_idのバリデーション (GID形式)
  if (!dropId || typeof dropId !== "string") {
    return jsonResponse({ ok: false, error: "INVALID_DROP_ID" }, 400);
  }
  if (!/^gid:\/\/shopify\/Product\/\d+$/.test(dropId)) {
    return jsonResponse({ ok: false, error: "INVALID_DROP_ID" }, 400);
  }

  // quota解決: allocation_plan+dayが優先、なければquotaを使用
  let resolvedQuota: number;

  if (allocation_plan !== undefined && day !== undefined) {
    // allocation_planのバリデーション
    if (
      !Array.isArray(allocation_plan) ||
      allocation_plan.length === 0 ||
      !allocation_plan.every(
        (n) => typeof n === "number" && Number.isInteger(n) && n > 0,
      )
    ) {
      return jsonResponse(
        { ok: false, error: "INVALID_ALLOCATION_PLAN" },
        400,
      );
    }

    // dayのバリデーション
    if (
      typeof day !== "number" ||
      !Number.isInteger(day) ||
      day < 1 ||
      day > allocation_plan.length
    ) {
      return jsonResponse({ ok: false, error: "INVALID_DAY" }, 400);
    }

    resolvedQuota = allocation_plan[day - 1];
  } else if (quota !== undefined && quota !== null) {
    // 後方互換: quotaのバリデーション (正の整数)
    if (
      typeof quota !== "number" ||
      !Number.isInteger(quota) ||
      quota <= 0
    ) {
      return jsonResponse({ ok: false, error: "INVALID_QUOTA" }, 400);
    }
    resolvedQuota = quota;
  } else {
    return jsonResponse({ ok: false, error: "INVALID_QUOTA" }, 400);
  }

  // quota上限チェック (異常な値によるリソース枯渇を防止)
  const MAX_QUOTA = 1000;
  if (resolvedQuota > MAX_QUOTA) {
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
    // DrawOptions形式でexecuteDrawに渡す
    const drawOptions = allocation_plan
      ? { allocationPlan: allocation_plan, day: day ?? 1 }
      : { quota: resolvedQuota };
    const result = await executeDraw(admin, db, dropId, drawOptions);
    return jsonResponse({ ok: true, ...result }, 200);
  } catch (error) {
    // 冪等性: Prisma unique constraint violation = 既に抽選済み
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      // @@unique([dropId, day])に対応: 同一Drop+dayの既存レコードを検索
      const drawDay = day ?? 1;
      const existingDraw = await db.lotteryDraw.findUnique({
        where: { dropId_day: { dropId, day: drawDay } },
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
