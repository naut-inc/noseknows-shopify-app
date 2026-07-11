/**
 * LINE Messaging API client for NOSE KNOWS.
 * Sends push messages to verified customers via LINE.
 */

import { createHash, randomUUID } from "node:crypto";

export interface LineTextMessage {
  type: "text";
  text: string;
}

export interface LineMessageResult {
  sent: boolean;
  error?: string;
}

/**
 * Send a push message to a LINE user.
 *
 * @param lineUserId - LINE user ID (from nkf.line_user_id metafield)
 * @param messages - Array of LINE text message objects
 * @returns Result indicating success or failure
 */
export async function sendLinePushMessage(
  lineUserId: string,
  messages: LineTextMessage[],
  retryKey: string = randomUUID(),
): Promise<LineMessageResult> {
  const token = process.env.LINE_MESSAGING_TOKEN;
  if (!token) {
    return { sent: false, error: "LINE_MESSAGING_TOKEN not configured" };
  }

  const response = await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "X-Line-Retry-Key": retryKey,
    },
    body: JSON.stringify({
      to: lineUserId,
      messages,
    }),
  });

  if (!response.ok) {
    // LINE returns 409 when the same X-Line-Retry-Key was already accepted.
    // Treat it as delivered so a crash-after-send retry can close its outbox.
    if (response.status === 409) return { sent: true };
    const body = await response.text();
    console.error(`[line] Push message failed: ${response.status} ${body}`);
    return { sent: false, error: `LINE API error: ${response.status}` };
  }

  return { sent: true };
}

/** Build a stable UUID-shaped LINE retry key for a durable event key. */
export function createLineRetryKey(eventKey: string): string {
  const hex = createHash("sha256").update(eventKey).digest("hex").slice(0, 32);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

/**
 * Build the winner notification message for LINE.
 *
 * @param storeDomain - Store domain for login link
 * @returns LINE text message object
 */
// Classic Customer Accounts前提のURLパス。New Customer Accounts移行時は要変更。
export function buildWinnerLineMessage(
  storeDomain: string,
): LineTextMessage[] {
  return [
    {
      type: "text",
      text: [
        "NOSE KNOWS",
        "",
        "当選のお知らせ",
        "ご購入いただける状態になりました。",
        "購入期限: 24時間以内",
        "",
        "以下のリンクからお進みください。",
        `https://${storeDomain}/account/login`,
      ].join("\n"),
    },
  ];
}

/**
 * Build the purchase-complete notification message for LINE (0419 #8).
 *
 * 購入完了後、Memberページ（Fragment表示あり）へ誘導してSNS拡散を狙う。
 *
 * @param storeDomain - 顧客向けドメイン (customer_domain)
 * @param fragment - 発行された fragment 文字列（ellipsis付き想定）
 * @returns LINE text message object
 */
export function buildPurchaseCompleteLineMessage(
  storeDomain: string,
  fragment: string,
): LineTextMessage[] {
  return [
    {
      type: "text",
      text: [
        "NOSE KNOWS",
        "",
        "ご購入ありがとうございました。",
        "",
        "あなたの Fragment:",
        fragment,
        "",
        "メンバーページから確認・シェアできます。",
        `https://${storeDomain}/pages/member`,
      ].join("\n"),
    },
  ];
}
