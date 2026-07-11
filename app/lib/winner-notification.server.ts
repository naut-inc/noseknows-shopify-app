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
  createLineRetryKey,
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
import { runNotificationAttempt } from "./notification-attempt.server";
import { shopifyGraphql, throwOnUserErrors } from "./shopify-graphql.server";

/**
 * Purchase deadline window after winning (hours).
 * 24h はビジネスルール (cart-validation の expires_at と整合)。
 * Drop運用で長さを変えるなら env 化する。
 */
export const PURCHASE_WINDOW_HOURS = 24;

export interface NotificationResult {
  sent: number;
  failed: number;
  skipped: number;
  manualRequired: number;
  deliveryCommitted: number;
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
  const data = await shopifyGraphql<{
    customerSendAccountInviteEmail: {
      userErrors: Array<{ field?: string[]; message?: string }>;
    };
  }>(
    admin,
    `#graphql
      mutation CustomerSendAccountInviteEmail($customerId: ID!, $email: EmailInput) {
        customerSendAccountInviteEmail(customerId: $customerId, email: $email) {
          customer { id }
          userErrors { field message }
        }
      }`,
    {
      customerId,
      email: {
        subject: invite.subject,
        customMessage: invite.customMessage,
      },
    },
  );
  throwOnUserErrors(
    "Account invite",
    data.customerSendAccountInviteEmail.userErrors,
  );
}

/** Per-channel send outcome. */
type ChannelOutcome = "sent" | "failed" | "skipped" | "manual_required";

interface NotifyOneResult {
  line: ChannelOutcome;
  email: ChannelOutcome;
  /** First failure message encountered (if any), for log recording. */
  errorMessage?: string;
}

/** Aggregate per-winner channel outcome into a single status. */
function aggregateStatus(
  outcome: NotifyOneResult,
): "sent" | "failed" | "skipped" | "manual_required" {
  if (
    outcome.line === "manual_required" ||
    outcome.email === "manual_required"
  ) return "manual_required";
  if (outcome.line === "failed" || outcome.email === "failed") return "failed";
  if (outcome.line === "sent" || outcome.email === "sent") return "sent";
  return "skipped";
}

/**
 * Attempt to notify a single winner via LINE and email (in parallel intent).
 *
 * 戻り値はチャネル別outcome。aggregateStatus で1ステータスに集約する。
 */
async function notifyOne(
  admin: AdminGraphQL,
  db: PrismaClient,
  winner: WinnerForNotification,
): Promise<NotifyOneResult> {
  const storeDomain = process.env.CUSTOMER_DOMAIN ?? "noseknows.jp";
  let errorMessage: string | undefined;

  // --- LINE channel ---
  let lineOutcome: ChannelOutcome = "skipped";
  if (winner.lineUserId) {
    const lineMessages = buildWinnerLineMessage(storeDomain);
    const eventKey =
      `winner:${winner.drawId}:${winner.shopifyCustomerId}:${winner.dropId}:line`;
    const providerKey = createLineRetryKey(eventKey);
    const attempt = await runNotificationAttempt(
      db,
      {
        eventKey,
        shopifyCustomerId: winner.shopifyCustomerId,
        email: winner.email,
        dropId: winner.dropId,
        drawId: winner.drawId,
        channel: "line",
        providerKey,
      },
      async (retryKey) => {
        const lineResult = await sendLinePushMessage(
          winner.lineUserId!,
          lineMessages,
          retryKey,
        );
        if (!lineResult.sent) throw new Error(lineResult.error ?? "LINE push failed");
      },
    );
    if (attempt.status === "sent") {
      lineOutcome = "sent";
    } else if (attempt.status === "manual_required") {
      lineOutcome = "manual_required";
      errorMessage = attempt.error ?? "LINE notification requires manual review";
    } else {
      lineOutcome = "failed";
      errorMessage = attempt.error ?? "LINE notification attempt failed";
    }
  }

  // --- Email channel ---
  // DISABLED/INVITED は Shopify standard invite (アクティベーションリンクを含む)
  // ENABLED は Resend で 当選通知メール (アカウントは既にあるのでログイン誘導)
  let emailOutcome: ChannelOutcome = "skipped";
  if (winner.state === "DISABLED" || winner.state === "INVITED") {
    const eventKey =
      `winner:${winner.drawId}:${winner.shopifyCustomerId}:${winner.dropId}:email`;
    const attempt = await runNotificationAttempt(
      db,
      {
        eventKey,
        shopifyCustomerId: winner.shopifyCustomerId,
        email: winner.email,
        dropId: winner.dropId,
        drawId: winner.drawId,
        channel: "email",
        providerKey: eventKey,
        deliveryMode: "at_most_once",
      },
      () => sendAccountInviteEmail(admin, winner.shopifyCustomerId),
    );
    if (attempt.status === "sent") {
      emailOutcome = "sent";
    } else if (attempt.status === "manual_required") {
      emailOutcome = "manual_required";
      errorMessage = errorMessage ?? attempt.error ?? "Account invite requires manual review";
    } else {
      emailOutcome = "failed";
      errorMessage = errorMessage ?? attempt.error ?? "Account invite attempt failed";
    }
  } else if (winner.state === "ENABLED") {
    const content = buildWinnerEmailContent(storeDomain, PURCHASE_WINDOW_HOURS);
    const eventKey =
      `winner:${winner.drawId}:${winner.shopifyCustomerId}:${winner.dropId}:email`;
    const attempt = await runNotificationAttempt(
      db,
      {
        eventKey,
        shopifyCustomerId: winner.shopifyCustomerId,
        email: winner.email,
        dropId: winner.dropId,
        drawId: winner.drawId,
        channel: "email",
        providerKey: eventKey,
      },
      async (idempotencyKey) => {
        const result = await sendWinnerNotificationEmail({
          to: winner.email,
          subject: content.subject,
          text: content.text,
          idempotencyKey,
        });
        if (!result.ok) throw new Error(result.error);
      },
    );
    if (attempt.status === "sent") {
      emailOutcome = "sent";
    } else if (attempt.status === "manual_required") {
      emailOutcome = "manual_required";
      errorMessage = errorMessage ?? attempt.error ?? "Winner email requires manual review";
    } else {
      emailOutcome = "failed";
      errorMessage = errorMessage ?? attempt.error ?? "Winner email attempt failed";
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
  const result: NotificationResult = {
    sent: 0,
    failed: 0,
    skipped: 0,
    manualRequired: 0,
    deliveryCommitted: 0,
  };

  const batchResults = await processInBatches(
    winners,
    5, // API呼出しを含むため小さめのバッチ
    (winner) => notifyOne(admin, db, winner),
    500, // バッチ間ディレイ
  );

  // DB記録とカウント集計
  for (const br of batchResults) {
    const winner = br.item;
    let status: "sent" | "failed" | "skipped" | "manual_required" = "skipped";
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
      if (
        (status === "failed" || status === "manual_required") &&
        outcome.errorMessage
      ) {
        errorMessage = outcome.errorMessage;
      }
    }

    if (status === "sent") result.sent++;
    else if (status === "failed") result.failed++;
    else if (status === "manual_required") result.manualRequired++;
    else result.skipped++;
    if (
      outcome.line === "sent" ||
      outcome.email === "sent" ||
      outcome.line === "manual_required" ||
      outcome.email === "manual_required"
    ) {
      result.deliveryCommitted++;
    }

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
