/**
 * Notification log for customer metafield.
 *
 * Memberページで通知履歴を表示・再送ボタンの判定に使う。
 * 古いエントリは自動削除（最大10件）。
 */

import type { AdminGraphQL } from "./types.server";

const MAX_LOG_ENTRIES = 10;

export type NotificationChannelStatus = "sent" | "failed" | "skipped";

export interface NotificationLogEntry {
  type: "winner_notification" | "resend";
  drop_id: string;
  sent_at: string; // ISO 8601
  channels: {
    email?: NotificationChannelStatus;
    line?: NotificationChannelStatus;
  };
}

/**
 * Append a new entry to the customer's notification_log metafield.
 * Keeps only the latest MAX_LOG_ENTRIES entries.
 */
export async function appendNotificationLog(
  admin: AdminGraphQL,
  customerGid: string,
  entry: NotificationLogEntry,
): Promise<void> {
  // 既存のログを取得
  const existing = await fetchNotificationLog(admin, customerGid);

  // 新エントリを先頭に追加し、最大件数でトリム
  const updated = [entry, ...existing].slice(0, MAX_LOG_ENTRIES);

  // 書き戻し
  const response = await admin.graphql(
    `#graphql
      mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          userErrors { field message }
        }
      }`,
    {
      variables: {
        metafields: [
          {
            ownerId: customerGid,
            namespace: "nkf",
            key: "notification_log",
            type: "json",
            value: JSON.stringify(updated),
          },
        ],
      },
    },
  );

  const json = await response.json();
  const errors = json.data?.metafieldsSet?.userErrors;
  if (errors?.length > 0) {
    const msg = errors
      .map((e: { field: string[]; message: string }) => e.message)
      .join(", ");
    console.error(`[notification-log] Failed to update: ${msg}`);
  }
}

/**
 * Fetch the customer's notification_log metafield.
 */
export async function fetchNotificationLog(
  admin: AdminGraphQL,
  customerGid: string,
): Promise<NotificationLogEntry[]> {
  try {
    const response = await admin.graphql(
      `#graphql
        query customerNotificationLog($id: ID!) {
          customer(id: $id) {
            metafield(namespace: "nkf", key: "notification_log") {
              value
            }
          }
        }`,
      { variables: { id: customerGid } },
    );
    const json = await response.json();
    const value = json.data?.customer?.metafield?.value;
    if (!value) return [];
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
