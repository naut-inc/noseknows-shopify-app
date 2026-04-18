/**
 * POST /apps/nk/notify/resend
 *
 * Member pageからの「もう一度送信する」ボタン用エンドポイント。
 * 当選通知を再送する（LINE + email）。
 *
 * Security:
 * - logged_in_customer_id 必須（App Proxy）
 * - Rate limit: 1時間に3回まで（IP + 顧客単位）
 * - 24時間以内の通知のみ再送対象
 */

import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import {
  checkRateLimit,
  recordRateLimitHits,
} from "../lib/rate-limit.server";
import {
  sendLinePushMessage,
  buildWinnerLineMessage,
} from "../lib/line-messaging.server";
import {
  appendNotificationLog,
  fetchNotificationLog,
  type NotificationLogEntry,
} from "../lib/notification-log.server";
import { sendAccountInviteEmail } from "../lib/winner-notification.server";
import type { AdminGraphQL } from "../lib/types.server";

// Resend専用のrate limit（1h3回）
const RESEND_LIMIT = { maxCount: 3, windowMs: 60 * 60 * 1000 };

// 再送可能な通知は24h以内のもののみ
const RESEND_WINDOW_MS = 24 * 60 * 60 * 1000;

function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** 顧客のline_user_id + state を取得 */
async function fetchCustomerForResend(
  admin: AdminGraphQL,
  customerGid: string,
): Promise<{ lineUserId: string | null; state: string } | null> {
  try {
    const response = await admin.graphql(
      `#graphql
        query customerForResend($id: ID!) {
          customer(id: $id) {
            state
            lineUserId: metafield(namespace: "nkf", key: "line_user_id") { value }
          }
        }`,
      { variables: { id: customerGid } },
    );
    const json = await response.json();
    const customer = json.data?.customer;
    if (!customer) return null;
    return {
      lineUserId: customer.lineUserId?.value ?? null,
      state: customer.state ?? "DISABLED",
    };
  } catch {
    return null;
  }
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.public.appProxy(request);
  if (!admin) {
    return jsonResponse({ ok: false, error: "APP_NOT_INSTALLED" });
  }

  const url = new URL(request.url);
  const loggedInCustomerId = url.searchParams.get("logged_in_customer_id");
  if (!loggedInCustomerId) {
    return jsonResponse({ ok: false, error: "NOT_LOGGED_IN" });
  }

  // リクエストボディ
  let body: { drop_id?: string };
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "INVALID_REQUEST" });
  }

  const { drop_id: dropId } = body;
  if (!dropId || !/^gid:\/\/shopify\/Product\/\d+$/.test(dropId)) {
    return jsonResponse({ ok: false, error: "INVALID_DROP" });
  }

  // Rate limit (IP + 顧客単位)
  const clientIp =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("cf-connecting-ip") ||
    "unknown";
  const ipKey = `resend:ip:${clientIp}`;
  const customerKey = `resend:customer:${loggedInCustomerId}`;

  const ipAllowed = await checkRateLimit(
    db,
    ipKey,
    RESEND_LIMIT.maxCount,
    RESEND_LIMIT.windowMs,
  );
  if (!ipAllowed) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }

  const customerAllowed = await checkRateLimit(
    db,
    customerKey,
    RESEND_LIMIT.maxCount,
    RESEND_LIMIT.windowMs,
  );
  if (!customerAllowed) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }

  const customerGid = loggedInCustomerId.startsWith("gid://")
    ? loggedInCustomerId
    : `gid://shopify/Customer/${loggedInCustomerId}`;

  try {
    // 24h以内の通知履歴があるか確認
    const logs = await fetchNotificationLog(admin, customerGid);
    const recent = logs.find(
      (l) =>
        l.drop_id === dropId &&
        l.type === "winner_notification" &&
        Date.now() - new Date(l.sent_at).getTime() < RESEND_WINDOW_MS,
    );
    if (!recent) {
      return jsonResponse({
        ok: false,
        error: "NO_RECENT_NOTIFICATION",
      });
    }

    // 顧客情報取得
    const customer = await fetchCustomerForResend(admin, customerGid);
    if (!customer) {
      return jsonResponse({ ok: false, error: "CUSTOMER_NOT_FOUND" });
    }

    // LINE + Email を送信
    const channels: NotificationLogEntry["channels"] = {};

    // LINE送信（line_user_idあれば）
    if (customer.lineUserId) {
      const storeDomain = process.env.CUSTOMER_DOMAIN ?? "noseknows.jp";
      const lineResult = await sendLinePushMessage(
        customer.lineUserId,
        buildWinnerLineMessage(storeDomain),
      );
      channels.line = lineResult.sent ? "sent" : "failed";
    }

    // Email送信（DISABLED/INVITEDのみ）
    if (
      customer.state === "DISABLED" ||
      customer.state === "INVITED"
    ) {
      try {
        await sendAccountInviteEmail(admin, customerGid);
        channels.email = "sent";
      } catch (error) {
        console.error("[resend] Email failed:", error);
        channels.email = "failed";
      }
    }

    // Rate limitカウンター（送信成否に関わらず試行はリソース消費するため先に記録）
    await recordRateLimitHits(db, [
      { key: ipKey, windowMs: RESEND_LIMIT.windowMs },
      { key: customerKey, windowMs: RESEND_LIMIT.windowMs },
    ]);

    // いずれかが sent なら成功。失敗した場合はエラー
    const anySuccess = channels.line === "sent" || channels.email === "sent";
    if (!anySuccess) {
      return jsonResponse({ ok: false, error: "SEND_FAILED" });
    }

    // ログ追記（成功時のみ履歴として意味がある）
    await appendNotificationLog(admin, customerGid, {
      type: "resend",
      drop_id: dropId,
      sent_at: new Date().toISOString(),
      channels,
    });

    return jsonResponse({ ok: true, channels });
  } catch (error) {
    console.error("[resend] Unexpected error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" });
  }
};
