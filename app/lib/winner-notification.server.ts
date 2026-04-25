/**
 * Winner notification logic for the NOSE KNOWS lottery system.
 *
 * Dual-channel notification: when a winner has both LINE and an email path
 * available, we attempt BOTH so the user does not miss the time-limited
 * 24h purchase window.
 *
 * - DISABLED/INVITED + line: LINE push + Shopify account invite email (both)
 * - DISABLED/INVITED + no line: Shopify account invite email
 * - ENABLED + line: LINE push + Resend transactional winner email (both)
 * - ENABLED + no line: Resend transactional winner email
 *
 * `status` is "sent" if at least one channel succeeded, "failed" if all
 * attempted channels failed, "skipped" if no channel could be attempted.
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
import { sendWinnerNotificationEmail } from "./email.server";
import {
  buildAccountInviteContent,
  buildWinnerEmailContent,
} from "./notification-templates.server";

/**
 * Purchase deadline window after winning (hours).
 * 24h はビジネスルール (cart-validation の expires_at と整合)。
 * Drop運用で長さを変えるなら env 化する。
 */
const PURCHASE_WINDOW_HOURS = 24;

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
 * Send the Shopify standard account invite email to a DISABLED/INVITED customer.
 * Throws on userErrors so the caller can record the failure.
 */
export async function sendAccountInviteEmail(
  admin: AdminGraphQL,
  customerId: string,
): Promise<void> {
  const invite = buildAccountInviteContent(PURCHASE_WINDOW_HOURS);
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
          subject: invite.subject,
          customMessage: invite.customMessage,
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

/** Per-channel send outcome. */
type ChannelOutcome = "sent" | "failed" | "skipped";

interface NotifyOneResult {
  line: ChannelOutcome;
  email: ChannelOutcome;
  /** First failure message encountered (if any), for log recording. */
  errorMessage?: string;
}

/** Aggregate per-winner channel outcome into a single status. */
function aggregateStatus(outcome: NotifyOneResult): "sent" | "failed" | "skipped" {
  if (outcome.line === "sent" || outcome.email === "sent") return "sent";
  if (outcome.line === "failed" || outcome.email === "failed") return "failed";
  return "skipped";
}

/**
 * Attempt to notify a single winner via LINE and email (in parallel intent).
 *
 * 戻り値はチャネル別outcome。aggregateStatus で1ステータスに集約する。
 */
async function notifyOne(
  admin: AdminGraphQL,
  winner: WinnerForNotification,
): Promise<NotifyOneResult> {
  const storeDomain = process.env.CUSTOMER_DOMAIN ?? "noseknows.jp";
  let errorMessage: string | undefined;

  // --- LINE channel ---
  let lineOutcome: ChannelOutcome = "skipped";
  if (winner.lineUserId) {
    const lineMessages = buildWinnerLineMessage(storeDomain);
    const lineResult = await sendLinePushMessage(
      winner.lineUserId,
      lineMessages,
    );
    if (lineResult.sent) {
      lineOutcome = "sent";
    } else {
      lineOutcome = "failed";
      errorMessage = lineResult.error ?? "LINE push failed";
      console.warn(
        `[notify] LINE push failed for ${winner.shopifyCustomerId}: ${lineResult.error}`,
      );
    }
  }

  // --- Email channel ---
  // DISABLED/INVITED は Shopify standard invite (アクティベーションリンクを含む)
  // ENABLED は Resend で 当選通知メール (アカウントは既にあるのでログイン誘導)
  let emailOutcome: ChannelOutcome = "skipped";
  if (winner.state === "DISABLED" || winner.state === "INVITED") {
    try {
      await sendAccountInviteEmail(admin, winner.shopifyCustomerId);
      emailOutcome = "sent";
    } catch (error) {
      emailOutcome = "failed";
      const msg = error instanceof Error ? error.message : String(error);
      errorMessage = errorMessage ?? msg;
      console.warn(
        `[notify] Account invite failed for ${winner.shopifyCustomerId}: ${msg}`,
      );
    }
  } else if (winner.state === "ENABLED") {
    const content = buildWinnerEmailContent(storeDomain, PURCHASE_WINDOW_HOURS);
    const result = await sendWinnerNotificationEmail({
      to: winner.email,
      subject: content.subject,
      text: content.text,
    });
    if (result.ok) {
      emailOutcome = "sent";
    } else {
      emailOutcome = "failed";
      errorMessage = errorMessage ?? result.error;
      console.warn(
        `[notify] Winner email (Resend) failed for ${winner.shopifyCustomerId}: ${result.error}`,
      );
    }
  } else {
    // DECLINED 等: 自動配信はskip、運用で手動対応
    console.warn(
      `[notify] Customer ${winner.shopifyCustomerId} state=${winner.state}, email channel skipped`,
    );
  }

  return { line: lineOutcome, email: emailOutcome, errorMessage };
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
    (winner) => notifyOne(admin, winner),
    500, // バッチ間ディレイ
  );

  // DB記録とカウント集計
  for (const br of batchResults) {
    const winner = br.item;
    let status: "sent" | "failed" | "skipped" = "skipped";
    let outcome: NotifyOneResult = { line: "skipped", email: "skipped" };
    let errorMessage: string | null = null;

    if (br.error) {
      // 想定外の throw (notifyOne 内部でcatchされなかった例外)
      status = "failed";
      errorMessage = br.error.message;
      outcome = { line: "failed", email: "failed" };
      console.error(
        `[notify] Unexpected error for ${winner.shopifyCustomerId}:`,
        br.error.message,
      );
    } else if (br.result) {
      outcome = br.result;
      status = aggregateStatus(outcome);
      if (status === "failed" && outcome.errorMessage) {
        errorMessage = outcome.errorMessage;
      }
    }

    if (status === "sent") result.sent++;
    else if (status === "failed") result.failed++;
    else result.skipped++;

    // notificationType: 互換のため代表的なチャネル名を1つ採用
    const notificationType =
      outcome.line === "sent"
        ? "line_push"
        : outcome.email === "sent"
          ? "account_invite"
          : outcome.line === "failed"
            ? "line_push"
            : "account_invite";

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

    // Customer metafield notification_log には両チャネルのoutcomeを記録
    try {
      const channels: NotificationLogEntry["channels"] = {};
      if (outcome.line !== "skipped") {
        channels.line = outcome.line === "sent" ? "sent" : "failed";
      }
      if (outcome.email !== "skipped") {
        channels.email = outcome.email === "sent" ? "sent" : "failed";
      }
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
