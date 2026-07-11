/**
 * Notification log for customer metafield.
 *
 * Memberページで通知履歴を表示・再送ボタンの判定に使う。
 * 古いエントリは自動削除（最大10件）。
 */

import type { AdminGraphQL } from "./types.server";
import { shopifyGraphql, throwOnUserErrors } from "./shopify-graphql.server";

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
  for (let attempt = 1; attempt <= 3; attempt++) {
    const snapshot = await fetchNotificationLogSnapshot(admin, customerGid);
    const updated = [entry, ...snapshot.entries].slice(0, MAX_LOG_ENTRIES);
    try {
      const data = await shopifyGraphql<{
        metafieldsSet: {
          userErrors: Array<{ field?: string[]; message?: string; code?: string }>;
        };
      }>(admin, `#graphql
      mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          userErrors { field message code }
        }
      }`,
      {
        metafields: [
          {
            ownerId: customerGid,
            namespace: "nkf",
            key: "notification_log",
            type: "json",
            value: JSON.stringify(updated),
            compareDigest: snapshot.compareDigest,
          },
        ],
      });
      throwOnUserErrors("notification_log update", data.metafieldsSet.userErrors);
      return;
    } catch (error) {
      const message = String(error).toLowerCase();
      if (
        attempt < 3 &&
        (message.includes("digest") || message.includes("stale_object"))
      ) continue;
      throw error;
    }
  }
}

async function fetchNotificationLogSnapshot(
  admin: AdminGraphQL,
  customerGid: string,
): Promise<{ entries: NotificationLogEntry[]; compareDigest: string | null }> {
  const data = await shopifyGraphql<{
    customer: {
      metafield?: { value: string; compareDigest?: string | null } | null;
    } | null;
  }>(admin, `#graphql
      query customerNotificationLog($id: ID!) {
        customer(id: $id) {
          metafield(namespace: "nkf", key: "notification_log") {
            value
            compareDigest
          }
        }
      }`,
    { id: customerGid });
  if (!data.customer) {
    throw new Error(`Shopify customer ${customerGid} not found`);
  }
  const metafield = data.customer.metafield;
  if (!metafield?.value) {
    return { entries: [], compareDigest: metafield?.compareDigest ?? null };
  }
  const parsed: unknown = JSON.parse(metafield.value);
  return {
    entries: Array.isArray(parsed) ? parsed : [],
    compareDigest: metafield.compareDigest ?? null,
  };
}

/**
 * Fetch the customer's notification_log metafield.
 */
export async function fetchNotificationLog(
  admin: AdminGraphQL,
  customerGid: string,
): Promise<NotificationLogEntry[]> {
  try {
    return (await fetchNotificationLogSnapshot(admin, customerGid)).entries;
  } catch {
    return [];
  }
}
