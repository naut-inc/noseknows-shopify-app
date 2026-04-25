/**
 * Notification message templates.
 *
 * 通知系チャネル (LINE / Email / etc) で使う本文を一箇所に集約する。
 * 送信ロジック (line-messaging, email.server) からは subject / text のみを
 * パラメータで受け取らせ、ハードコードを呼出し側に拡散させない。
 *
 * URL や有効期限などの可変部分は引数で受け取る。
 */

/** Built email payload for the winner notification. */
export interface WinnerEmailContent {
  subject: string;
  text: string;
}

/**
 * Build the winner notification email (subject + plain text body).
 *
 * @param storeDomain - Customer-facing domain, e.g. `noseknows.jp` (env CUSTOMER_DOMAIN)
 * @param purchaseWindowHours - Purchase deadline window in hours (typically 24)
 */
export function buildWinnerEmailContent(
  storeDomain: string,
  purchaseWindowHours: number,
): WinnerEmailContent {
  return {
    subject: "NOSE KNOWS - 当選のお知らせ",
    text: [
      "NOSE KNOWS",
      "",
      "当選のお知らせ",
      "ご購入いただける状態になりました。",
      `購入期限: ${purchaseWindowHours}時間以内`,
      "",
      "以下のリンクからログインしてお進みください。",
      `https://${storeDomain}/account/login`,
      "",
      "メンバーページから状態を確認できます。",
      `https://${storeDomain}/pages/member`,
    ].join("\n"),
  };
}

/** Built Shopify account invite custom message (used as customMessage param). */
export interface AccountInviteContent {
  subject: string;
  customMessage: string;
}

/**
 * Build the Shopify customerSendAccountInviteEmail subject/customMessage.
 * Shopifyのテンプレ本文に埋め込まれる説明テキスト。
 */
export function buildAccountInviteContent(
  purchaseWindowHours: number,
): AccountInviteContent {
  return {
    subject: "NOSE KNOWS 当選のお知らせ",
    customMessage: [
      "ご購入いただける状態になりました。",
      `購入期限: ${purchaseWindowHours}時間以内`,
      "",
      "以下のリンクからお進みください。",
    ].join("\n"),
  };
}
