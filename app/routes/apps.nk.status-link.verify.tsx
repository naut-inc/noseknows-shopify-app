/**
 * GET /apps/nk/status-link/verify?t={token}
 *
 * 案A: 公開ステータス確認ページが JS から叩くエンドポイント。
 *
 * - Shopify App Proxy 署名検証
 * - `t` クエリを `verifyStatusToken` で検証 (HMAC + TTL)
 * - 成功時: tokenのemailでShopify顧客を検索、状態を判定して簡易版のJSONを返す
 *
 * 簡易版として含めるもの:
 *   email (マスク版), state, current_drop, purchase_right, penalty_until,
 *   draw_at, has_line, verified
 * 含めないもの:
 *   fragment (完全な値), applies 全量, notification_log, tags
 *
 * 顧客未発見 / BAN の場合は `{ ok: true, email: マスク版, state: { kind: "NONE" } }` を返す
 * (エンメレーション防止と同じ思想で「情報量ゼロ」に寄せる)。
 */

import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { determineMemberState } from "../lib/customer-state.server";
import { findCustomerByEmail } from "../lib/customer-upsert.server";
import { verifyStatusToken } from "../lib/status-link-token.server";
import {
  extractRelevantDropId,
  fetchDropInfo,
  maskEmail,
  parseCustomerFields,
  type CustomerStatusResult,
} from "../lib/status-view.server";

/** JSON response helper. */
function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.public.appProxy(request);

  if (!admin) {
    return jsonResponse({ ok: false, error: "APP_NOT_INSTALLED" });
  }

  const url = new URL(request.url);
  const token = url.searchParams.get("t");

  if (!token) {
    return jsonResponse({ ok: false, error: "INVALID_TOKEN" });
  }

  // 1. トークン検証
  const verifyResult = verifyStatusToken(token);
  if (!verifyResult.ok) {
    if (verifyResult.error === "EXPIRED") {
      return jsonResponse({ ok: false, error: "EXPIRED" });
    }
    if (verifyResult.error === "STATUS_LINK_NOT_CONFIGURED") {
      console.error(
        "status-link verify: STATUS_LINK_SIGNING_SECRET is not configured",
      );
      // クライアントにはINVALID_TOKENとして扱わせる (設定不備は外部に漏らさない)
      return jsonResponse({ ok: false, error: "INVALID_TOKEN" });
    }
    // MALFORMED / INVALID_TOKEN はどちらも同じクライアント表示で良い
    return jsonResponse({ ok: false, error: "INVALID_TOKEN" });
  }

  const email = verifyResult.email;
  const maskedEmail = maskEmail(email);

  // 2. 顧客取得 - /apps/nk/status と同じクエリで情報取得
  try {
    // 先に存在確認。permanent_ban もここで取得する。
    const existing = await findCustomerByEmail(admin, email);

    if (!existing) {
      return jsonResponse({
        ok: true,
        email: maskedEmail,
        state: { kind: "NONE" },
        current_drop: null,
        purchase_right: null,
        penalty_until: null,
        draw_at: null,
        has_line: false,
        verified: false,
      });
    }

    if (existing.permanentBan?.value === "true") {
      // BAN顧客は存在を隠す (NONE扱い)
      return jsonResponse({
        ok: true,
        email: maskedEmail,
        state: { kind: "NONE" },
        current_drop: null,
        purchase_right: null,
        penalty_until: null,
        draw_at: null,
        has_line: false,
        verified: false,
      });
    }

    // 2b. /apps/nk/status と同じ全metafieldクエリ
    const customerResponse = await admin.graphql(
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
      { variables: { id: existing.id } },
    );

    const customerJson = await customerResponse.json();
    const customer = customerJson.data?.customer as CustomerStatusResult | null;

    if (!customer) {
      return jsonResponse({
        ok: true,
        email: maskedEmail,
        state: { kind: "NONE" },
        current_drop: null,
        purchase_right: null,
        penalty_until: null,
        draw_at: null,
        has_line: false,
        verified: false,
      });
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
    const dropInfo = relevantDropId
      ? await fetchDropInfo(admin, relevantDropId)
      : { drawAt: null, currentDrop: null };

    return jsonResponse({
      ok: true,
      email: maskedEmail,
      state,
      current_drop: dropInfo.currentDrop,
      purchase_right: parsed.purchaseRight,
      penalty_until: parsed.penaltyUntil,
      draw_at: dropInfo.drawAt,
      has_line: parsed.hasLine,
      verified: parsed.verified,
    });
  } catch (error) {
    console.error("status-link verify error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" });
  }
};
