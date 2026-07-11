/**
 * GET /api/cron/draw-pending
 *
 * 自動抽選cron。`drop` コレクション配下の全Drop商品を走査し、
 * `draw_at` 経過済 + まだ抽選未実施のものについて executeDraw を呼ぶ。
 *
 * 多日抽選 (allocation_plan が複数日) の場合は、初回抽選後も
 * day N が draw_at + (N-1) 日経過後に自動実行される。
 *
 * Vercel Cron は GETリクエストで `Authorization: Bearer ${CRON_SECRET}`
 * ヘッダ付きで発火する想定。手動の /api/cron/draw とは別エンドポイント。
 */

import { Prisma } from "@prisma/client";
import type { LoaderFunctionArgs } from "react-router";
import { unauthenticated } from "../shopify.server";
import db from "../db.server";
import { executeDraw } from "../lib/lottery-draw.server";
import {
  findNextUndrawnDay,
  isDayReadyToDraw,
} from "../lib/draw-pending.server";
import { verifyCronRequest } from "../lib/cron-auth.server";
import { shopifyGraphql } from "../lib/shopify-graphql.server";

export const maxDuration = 300;

interface DropProductMeta {
  id: string;
  title: string;
  drawAt: string | null;
  allocationPlan: number[] | null;
  dropNumber: number | null;
}

interface ShopifyDropProduct {
  id: string;
  title: string;
  drawAt?: { value: string } | null;
  allocationPlan?: { value: string } | null;
  dropNumber?: { value: string } | null;
}

interface DropCollectionData {
  collectionByHandle?: {
    products?: {
      nodes?: ShopifyDropProduct[];
      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
    };
  } | null;
}

interface ProcessedEntry {
  id: string;
  title: string;
  day: number;
  drawn: number;
  notified: number;
}

interface SkippedEntry {
  id: string;
  title: string;
  reason: string;
}

interface ErrorEntry {
  id: string;
  title: string;
  error: string;
}

function jsonResponse(
  data: Record<string, unknown>,
  status: number,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      // GETエンドポイントだが副作用 (抽選実行) を持つため、CDN/ブラウザの
      // キャッシュやプリフェッチを抑止する。Vercel Cron からの呼び出しは
      // この影響を受けないが、誤って手動アクセスされた場合の保険。
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Fetch all drop products from the `drop` collection with their
 * draw_at / allocation_plan / drop_number metafields.
 */
async function fetchDropProducts(
  admin: Awaited<ReturnType<typeof unauthenticated.admin>>["admin"],
): Promise<DropProductMeta[]> {
  const products: ShopifyDropProduct[] = [];
  let cursor: string | null = null;
  let hasNextPage = true;
  while (hasNextPage) {
    const json: DropCollectionData = await shopifyGraphql<DropCollectionData>(admin,
    `#graphql
      query dropCollectionProducts($cursor: String) {
        collectionByHandle(handle: "drop") {
          products(first: 50, after: $cursor) {
            nodes {
              id
              title
              drawAt: metafield(namespace: "nkf", key: "draw_at") { value }
              allocationPlan: metafield(namespace: "nkf", key: "allocation_plan") { value }
              dropNumber: metafield(namespace: "nkf", key: "drop_number") { value }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`,
      { cursor },
    );
    if (json.collectionByHandle == null) {
      throw new Error("Shopify collection 'drop' was not found");
    }
    const connection: NonNullable<
      NonNullable<DropCollectionData["collectionByHandle"]>["products"]
    > | undefined = json.collectionByHandle.products;
    if (!connection) {
      throw new Error("Shopify drop collection response is missing products");
    }
    products.push(...(connection.nodes ?? []));
    hasNextPage = connection.pageInfo?.hasNextPage === true;
    cursor = connection.pageInfo?.endCursor ?? null;
    if (hasNextPage && !cursor) {
      throw new Error("Shopify pagination returned no endCursor");
    }
  }

  return products.map((p) => {
    let allocationPlan: number[] | null = null;
    if (p.allocationPlan?.value) {
      try {
        const parsed = JSON.parse(p.allocationPlan.value);
        if (
          Array.isArray(parsed) &&
          parsed.every(
            (n) => typeof n === "number" && Number.isInteger(n) && n > 0,
          )
        ) {
          allocationPlan = parsed;
        }
      } catch {
        // 不正なJSONはスキップ
      }
    }
    const dropNumberRaw = p.dropNumber?.value;
    const dropNumber = dropNumberRaw ? parseInt(dropNumberRaw, 10) : NaN;

    return {
      id: p.id,
      title: p.title,
      drawAt: p.drawAt?.value ?? null,
      allocationPlan,
      dropNumber: Number.isNaN(dropNumber) ? null : dropNumber,
    };
  });
}


export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (!verifyCronRequest(request, "draw-pending")) {
    return jsonResponse({ ok: false, error: "UNAUTHORIZED" }, 401);
  }

  const summary = {
    ok: true,
    processed: [] as ProcessedEntry[],
    skipped: [] as SkippedEntry[],
    errors: [] as ErrorEntry[],
  };

  try {
    const shopDomain =
      process.env.SHOP_DOMAIN || "nose-knows.myshopify.com";
    const { admin } = await unauthenticated.admin(shopDomain);

    const products = await fetchDropProducts(admin);
    const now = new Date();

    for (const product of products) {
      // draw_at 検証
      if (!product.drawAt) {
        summary.skipped.push({
          id: product.id,
          title: product.title,
          reason: "no_draw_at",
        });
        continue;
      }
      const drawAt = new Date(product.drawAt);
      if (Number.isNaN(drawAt.getTime())) {
        summary.skipped.push({
          id: product.id,
          title: product.title,
          reason: "invalid_draw_at",
        });
        continue;
      }
      if (drawAt.getTime() > now.getTime()) {
        summary.skipped.push({
          id: product.id,
          title: product.title,
          reason: "draw_at_not_passed",
        });
        continue;
      }

      // allocation_plan 検証
      if (!product.allocationPlan || product.allocationPlan.length === 0) {
        summary.skipped.push({
          id: product.id,
          title: product.title,
          reason: "no_allocation_plan",
        });
        continue;
      }

      // 既存のLotteryDraw記録から、抽選済みのday一覧を取得
      const drawnRecords = await db.lotteryDraw.findMany({
        where: { dropId: product.id },
        select: { day: true, status: true },
      });
      if (
        drawnRecords.some((record) => record.status === "legacy_manual_review")
      ) {
        summary.skipped.push({
          id: product.id,
          title: product.title,
          reason: "legacy_draw_requires_manual_review",
        });
        continue;
      }
      // partial/processingは同じdayを再開する。completedだけが次dayへ進む。
      const drawnDays = new Set(
        drawnRecords
          .filter((record) => record.status === "completed")
          .map((record) => record.day),
      );

      // 次に抽選すべきday (1から順に最初の未抽選)
      const nextDay = findNextUndrawnDay(
        drawnDays,
        product.allocationPlan.length,
      );

      if (nextDay === null) {
        summary.skipped.push({
          id: product.id,
          title: product.title,
          reason: "all_days_drawn",
        });
        continue;
      }

      // 次のdayが実行可能な時刻に達しているか。
      // day=1 は上の `drawAt > now` ガードで保証済み。
      // day>=2 は draw_at + (day-1)*24h を過ぎているかをここで確認する。
      if (!isDayReadyToDraw(drawAt, nextDay, now)) {
        summary.skipped.push({
          id: product.id,
          title: product.title,
          reason: `too_early_for_day_${nextDay}`,
        });
        continue;
      }

      // 抽選実行
      try {
        const result = await executeDraw(admin, db, product.id, {
          allocationPlan: product.allocationPlan,
          day: nextDay,
        });
        summary.processed.push({
          id: product.id,
          title: product.title,
          day: nextDay,
          drawn: result.winnersSelected,
          notified: result.notificationsSent,
        });
      } catch (error) {
        // unique制約違反 = 並行実行で既に抽選された (冪等性保証)
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2002"
        ) {
          summary.skipped.push({
            id: product.id,
            title: product.title,
            reason: `already_drawn_concurrent_day_${nextDay}`,
          });
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          `[draw-pending] Draw failed for ${product.id} day ${nextDay}: ${message}`,
        );
        summary.errors.push({
          id: product.id,
          title: product.title,
          error: message,
        });
      }
    }

    return jsonResponse(summary, 200);
  } catch (error) {
    console.error("[draw-pending] Unexpected error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" }, 500);
  }
};
