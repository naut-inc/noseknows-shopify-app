/**
 * Winner notification logic for the NOSE KNOWS lottery system.
 *
 * Sends account invite emails to lottery winners based on their account state.
 * DISABLED/INVITED customers receive Shopify's standard account invite email.
 * ENABLED customers are logged for manual follow-up.
 */

import type { PrismaClient } from "@prisma/client";
import type { AdminGraphQL } from "./types.server";
import { processInBatches } from "./batch-processor.server";
import {
  sendLinePushMessage,
  buildWinnerLineMessage,
} from "./line-messaging.server";
import {
  appendNotificationLog,
  type NotificationLogEntry,
} from "./notification-log.server";

export interface NotificationResult {
  sent: number;
  failed: number;
  skipped: number;
}

export interface WinnerForNotification {
  shopifyCustomerId: string;
  email: string;
  dropId: string;
  drawId: string;
  state: string;
  lineUserId?: string;
}

/**
 * Send account invite email to a DISABLED/INVITED customer.
 */
export async function sendAccountInviteEmail(
  admin: AdminGraphQL,
  customerId: string,
): Promise<void> {
  const response = await admin.graphql(
    `#graphql
      mutation CustomerSendAccountInviteEmail($customerId: ID!, $email: EmailInput) {
        customerSendAccountInviteEmail(customerId: $customerId, email: $email) {
          customer { id }
          userErrors { field message }
        }
      }`,
    {
      variables: {
        customerId,
        email: {
          subject: "NOSE KNOWS - Your access is ready",
          customMessage:
            "You have been selected. Set your password to activate your account. Your purchase window expires in 24 hours.",
        },
      },
    },
  );

  const json = await response.json();
  const errors = json.data?.customerSendAccountInviteEmail?.userErrors;
  if (errors?.length > 0) {
    const msg = errors
      .map((e: { field: string[]; message: string }) => e.message)
      .join(", ");
    throw new Error(`Account invite failed: ${msg}`);
  }
}

/**
 * Send notifications to all winners and record results.
 */
export async function sendWinnerNotifications(
  admin: AdminGraphQL,
  db: PrismaClient,
  winners: WinnerForNotification[],
): Promise<NotificationResult> {
  const result: NotificationResult = { sent: 0, failed: 0, skipped: 0 };

  const batchResults = await processInBatches(
    winners,
    5, // API呼出しを含むため小さめのバッチ
    async (winner) => {
      // LINE通知を優先: line_user_idがあればLINE Push Messageを試行
      if (winner.lineUserId) {
        // 顧客通知には顧客向けドメイン(CUSTOMER_DOMAIN)を使う。
        // SHOP_DOMAINはShopify API用の myshopify.com ドメインのため使わない。
        const storeDomain =
          process.env.CUSTOMER_DOMAIN ?? "noseknows.jp";
        const lineMessages = buildWinnerLineMessage(storeDomain);
        const lineResult = await sendLinePushMessage(
          winner.lineUserId,
          lineMessages,
        );
        if (lineResult.sent) {
          return { type: "line_push" as const, status: "sent" as const };
        }
        // LINE送信失敗時はemailにフォールバック
        console.warn(
          `[notify] LINE push failed for ${winner.shopifyCustomerId}: ${lineResult.error}, falling back to email`,
        );
      }

      // Email fallback: DISABLED/INVITEDにはaccount inviteを送信
      if (winner.state === "DISABLED" || winner.state === "INVITED") {
        await sendAccountInviteEmail(admin, winner.shopifyCustomerId);
        return { type: "account_invite" as const, status: "sent" as const };
      }

      // ENABLED顧客: LINE送信失敗時はfailedとして記録 (通知漏れ防止)
      if (winner.lineUserId) {
        console.error(
          `[notify] Customer ${winner.shopifyCustomerId} is ${winner.state} and LINE push failed, marking as failed`,
        );
        return { type: "line_fallback_failed" as const, status: "failed" as const };
      }

      // LINE未連携 + ENABLED/DECLINEDの場合はスキップ (手動対応)
      console.warn(
        `[notify] Customer ${winner.shopifyCustomerId} is ${winner.state}, skipping auto-notification`,
      );
      return { type: "manual_required" as const, status: "skipped" as const };
    },
    500, // バッチ間ディレイ
  );

  // DB記録とカウント集計
  for (const br of batchResults) {
    const winner = br.item;
    let notificationType = "skipped";
    let status = "skipped";
    let errorMessage: string | null = null;

    if (br.error) {
      // API呼出しでエラーが発生 (LINE or email、どちらの経路かはlineUserIdで判別)
      notificationType = winner.lineUserId ? "line_push" : "account_invite";
      status = "failed";
      errorMessage = br.error.message;
      result.failed++;
      console.error(
        `[notify] Failed for ${winner.shopifyCustomerId}:`,
        br.error.message,
      );
    } else if (br.result) {
      notificationType = br.result.type;
      status = br.result.status;
      if (status === "sent") result.sent++;
      else if (status === "failed") result.failed++;
      else if (status === "skipped") result.skipped++;
    }

    // NotificationLogに記録（DB内部）
    await db.notificationLog.create({
      data: {
        shopifyCustomerId: winner.shopifyCustomerId,
        email: winner.email,
        dropId: winner.dropId,
        drawId: winner.drawId,
        notificationType,
        customerState: winner.state,
        status,
        errorMessage,
      },
    });

    // 顧客metafield notification_log に追記（Memberページ表示用）
    try {
      const channels: NotificationLogEntry["channels"] = {};
      if (notificationType === "line_push") {
        channels.line = status === "sent" ? "sent" : "failed";
      } else if (notificationType === "account_invite") {
        channels.email = status === "sent" ? "sent" : "failed";
      } else if (notificationType === "line_fallback_failed") {
        channels.line = "failed";
      }
      // skip系はログしない（意味のある履歴だけ）
      if (channels.line || channels.email) {
        await appendNotificationLog(admin, winner.shopifyCustomerId, {
          type: "winner_notification",
          drop_id: winner.dropId,
          sent_at: new Date().toISOString(),
          channels,
        });
      }
    } catch (error) {
      console.error(
        `[notify] Failed to update notification_log metafield for ${winner.shopifyCustomerId}:`,
        error,
      );
    }
  }

  return result;
}
