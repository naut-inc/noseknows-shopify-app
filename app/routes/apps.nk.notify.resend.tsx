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
import { Prisma } from "@prisma/client";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import {
  consumeRateLimits,
} from "../lib/rate-limit.server";
import {
  sendLinePushMessage,
  buildWinnerLineMessage,
  createLineRetryKey,
} from "../lib/line-messaging.server";
import {
  appendNotificationLog,
  fetchNotificationLog,
  type NotificationLogEntry,
} from "../lib/notification-log.server";
import {
  PURCHASE_WINDOW_HOURS,
  sendAccountInviteEmail,
} from "../lib/winner-notification.server";
import { sendWinnerNotificationEmail } from "../lib/email.server";
import { buildWinnerEmailContent } from "../lib/notification-templates.server";
import type { AdminGraphQL } from "../lib/types.server";
import { runNotificationAttempt } from "../lib/notification-attempt.server";

// Resend専用のrate limit（1h3回）
const RESEND_LIMIT = { maxCount: 3, windowMs: 60 * 60 * 1000 };

// 再送可能な通知は24h以内のもののみ
const RESEND_WINDOW_MS = 24 * 60 * 60 * 1000;

function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

/** 顧客のline_user_id + state を取得 */
async function fetchCustomerForResend(
  admin: AdminGraphQL,
  customerGid: string,
): Promise<{
  lineUserId: string | null;
  state: string;
  email: string | null;
} | null> {
  try {
    const response = await admin.graphql(
      `#graphql
        query customerForResend($id: ID!) {
          customer(id: $id) {
            state
            defaultEmailAddress { emailAddress }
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
      email: customer.defaultEmailAddress?.emailAddress ?? null,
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
  let body: { drop_id?: string; request_id?: string };
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "INVALID_REQUEST" });
  }

  const { drop_id: dropId } = body;
  if (!dropId || !/^gid:\/\/shopify\/Product\/\d+$/.test(dropId)) {
    return jsonResponse({ ok: false, error: "INVALID_DROP" });
  }
  const requestId = body.request_id;
  if (requestId && !/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) {
    return jsonResponse({ ok: false, error: "INVALID_REQUEST" });
  }

  // App Proxyの送信元IPはShopifyの出口IPなので、署名済み顧客IDで制限する。
  const customerKey = `resend:customer:${loggedInCustomerId}`;

  if (
    !(await consumeRateLimits(db, [{ key: customerKey, ...RESEND_LIMIT }]))
  ) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }

  const customerGid = loggedInCustomerId.startsWith("gid://")
    ? loggedInCustomerId
    : `gid://shopify/Customer/${loggedInCustomerId}`;

  try {
    const hasActiveUnpaidRight = await db.$transaction(async (tx) => {
      const application = await tx.lotteryApply.findUnique({
        where: {
          shopifyCustomerId_dropId: {
            shopifyCustomerId: customerGid,
            dropId,
          },
        },
        select: { id: true },
      });
      if (!application) return false;
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`application:${application.id}`}))`,
      );
      const [fresh, paidFact, purchase] = await Promise.all([
        tx.lotteryApply.findUnique({ where: { id: application.id } }),
        tx.paidOrderFact.findFirst({
          where: {
            shopifyCustomerId: customerGid,
            productIds: { array_contains: [dropId] },
          },
          select: { id: true },
        }),
        tx.purchaseRecord.findFirst({
          where: {
            shopifyCustomerId: customerGid,
            dropId,
            status: { in: ["processing", "completed"] },
          },
          select: { id: true },
        }),
      ]);
      return Boolean(
        fresh?.status === "won" &&
          fresh.purchaseExpiresAt &&
          fresh.purchaseExpiresAt > new Date() &&
          !paidFact &&
          !purchase,
      );
    });
    if (!hasActiveUnpaidRight) {
      return jsonResponse({ ok: false, error: "NO_ACTIVE_PURCHASE_RIGHT" });
    }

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
    const eventPrefix = `resend:${
      requestId ?? `${loggedInCustomerId}:${dropId}:${recent.sent_at}`
    }`;

    // LINE送信（line_user_idあれば）
    if (customer.lineUserId) {
      const storeDomain = process.env.CUSTOMER_DOMAIN ?? "noseknows.jp";
      const eventKey = `${eventPrefix}:line`;
      const attempt = await runNotificationAttempt(
        db,
        {
          eventKey,
          shopifyCustomerId: customerGid,
          email: customer.email ?? "",
          dropId,
          channel: "line",
          providerKey: createLineRetryKey(eventKey),
        },
        async (providerKey) => {
          const lineResult = await sendLinePushMessage(
            customer.lineUserId!,
            buildWinnerLineMessage(storeDomain),
            providerKey,
          );
          if (!lineResult.sent) throw new Error(lineResult.error);
        },
      );
      channels.line = attempt.status === "sent" ? "sent" : "failed";
    }

    // Email送信。未有効アカウントはShopify招待、有効アカウントはResend。
    if (
      customer.state === "DISABLED" ||
      customer.state === "INVITED"
    ) {
      const eventKey = `${eventPrefix}:email`;
      const attempt = await runNotificationAttempt(
        db,
        {
          eventKey,
          shopifyCustomerId: customerGid,
          email: customer.email ?? "",
          dropId,
          channel: "email",
          providerKey: eventKey,
          deliveryMode: "at_most_once",
        },
        () => sendAccountInviteEmail(admin, customerGid),
      );
      channels.email = attempt.status === "sent" ? "sent" : "failed";
    } else if (customer.state === "ENABLED" && customer.email) {
      const storeDomain = process.env.CUSTOMER_DOMAIN ?? "noseknows.jp";
      const content = buildWinnerEmailContent(
        storeDomain,
        PURCHASE_WINDOW_HOURS,
      );
      const eventKey = `${eventPrefix}:email`;
      const attempt = await runNotificationAttempt(
        db,
        {
          eventKey,
          shopifyCustomerId: customerGid,
          email: customer.email,
          dropId,
          channel: "email",
          providerKey: eventKey,
        },
        async (idempotencyKey) => {
          const emailResult = await sendWinnerNotificationEmail({
            to: customer.email!,
            subject: content.subject,
            text: content.text,
            idempotencyKey,
          });
          if (!emailResult.ok) throw new Error(emailResult.error);
        },
      );
      channels.email = attempt.status === "sent" ? "sent" : "failed";
    }

    // いずれかが sent なら成功。失敗した場合はエラー
    const anySuccess = channels.line === "sent" || channels.email === "sent";
    const requiredChannelsSucceeded =
      customer.state === "DISABLED" || customer.state === "INVITED"
        ? channels.email === "sent"
        : anySuccess;
    if (!requiredChannelsSucceeded) {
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
