/**
 * LINE Messaging API client for NOSE KNOWS.
 * Sends push messages to verified customers via LINE.
 */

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
): Promise<LineMessageResult> {
  const token = process.env.LINE_MESSAGING_TOKEN;
  if (!token) {
    return { sent: false, error: "LINE_MESSAGING_TOKEN not configured" };
  }

  // UUID v4相当のretry keyで冪等性を確保
  const retryKey = crypto.randomUUID();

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
    const body = await response.text();
    console.error(`[line] Push message failed: ${response.status} ${body}`);
    return { sent: false, error: `LINE API error: ${response.status}` };
  }

  return { sent: true };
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
        "You have been selected.",
        "Your purchase window expires in 24 hours.",
        "",
        `https://${storeDomain}/account/login`,
      ].join("\n"),
    },
  ];
}
