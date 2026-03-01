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
      if (winner.state === "DISABLED" || winner.state === "INVITED") {
        // DISABLED/INVITEDにはShopify標準のaccount inviteを送信
        await sendAccountInviteEmail(admin, winner.shopifyCustomerId);
        return { type: "account_invite" as const, status: "sent" as const };
      }

      // ENABLED/DECLINEDの場合はスキップ (手動対応)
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
      // API呼出しでエラーが発生
      notificationType = "account_invite";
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
      if (status === "skipped") result.skipped++;
    }

    // NotificationLogに記録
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
  }

  return result;
}
