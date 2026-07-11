/**
 * Email sending utility (Resend)
 *
 * 公開ステータス確認ページで発行した署名URLをユーザーに送信する。
 * `RESEND_API_KEY` または `STATUS_LINK_FROM_EMAIL` のデフォルトを省略すると
 * 送信元は `status@noseknows.jp` とする。
 *
 * Resendが未設定の場合は throw せず、Result 型で返す。
 */

import { Resend } from "resend";

/** Default sender address used when STATUS_LINK_FROM_EMAIL is unset. */
const DEFAULT_FROM_EMAIL = "status@noseknows.jp";

/** Arguments for sendStatusLinkEmail. */
export interface SendStatusLinkEmailArgs {
  /** Recipient email address. */
  to: string;
  /** Full status page URL (https://noseknows.jp/pages/status?t=...). */
  url: string;
  /** Human-readable expiration shown in the email body (JST). */
  expiresAtJst: string;
}

/** Result of sendStatusLinkEmail. */
export type SendStatusLinkEmailResult =
  | { ok: true; id?: string }
  | { ok: false; error: string };

/**
 * Send the status link email via Resend.
 *
 * Resend / env の未設定時は throw せず `{ ok: false }` を返す。
 * Resend API エラー時はエラーメッセージを `error` に格納して返す。
 */
export async function sendStatusLinkEmail(
  args: SendStatusLinkEmailArgs,
): Promise<SendStatusLinkEmailResult> {
  const apiKey = process.env.RESEND_API_KEY;
  const fromAddress = process.env.STATUS_LINK_FROM_EMAIL ?? DEFAULT_FROM_EMAIL;

  if (!apiKey || apiKey.length === 0) {
    return { ok: false, error: "RESEND_NOT_CONFIGURED" };
  }

  const resend = new Resend(apiKey);

  try {
    const { data, error } = await resend.emails.send({
      from: `NOSE KNOWS <${fromAddress}>`,
      to: args.to,
      subject: "NOSE KNOWS - ステータス確認リンク",
      text: [
        "NOSE KNOWS",
        "",
        "ステータス確認リンクをお送りします。",
        "以下のリンクから15分以内にご確認ください。",
        "",
        args.url,
        "",
        `有効期限: ${args.expiresAtJst}`,
        "",
        "このメールに心当たりがない場合は無視してください。",
      ].join("\n"),
    });

    if (error) {
      return { ok: false, error: error.message ?? "RESEND_SEND_FAILED" };
    }

    return { ok: true, id: data?.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : "RESEND_SEND_FAILED";
    return { ok: false, error: message };
  }
}

/**
 * Format an expiration Date as "YYYY-MM-DD HH:mm JST".
 * 送信メールの本文に埋め込む表示用のみ。
 */
export function formatExpiresAtJst(expiresAt: Date): string {
  // JST = UTC+9
  const jst = new Date(expiresAt.getTime() + 9 * 60 * 60 * 1000);
  const year = jst.getUTCFullYear();
  const month = String(jst.getUTCMonth() + 1).padStart(2, "0");
  const day = String(jst.getUTCDate()).padStart(2, "0");
  const hour = String(jst.getUTCHours()).padStart(2, "0");
  const minute = String(jst.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hour}:${minute} JST`;
}

/** Arguments for sendWinnerNotificationEmail (subject/text builder側で構築済). */
export interface SendWinnerNotificationEmailArgs {
  /** Recipient email address. */
  to: string;
  /** Email subject (built by caller via builder function). */
  subject: string;
  /** Plain text body (built by caller via builder function). */
  text: string;
  /** Stable provider key for retry-safe delivery. */
  idempotencyKey?: string;
}

/**
 * Send a transactional email via Resend.
 *
 * Subject/body は呼出し側で組み立てて渡す。本関数は Resend 経由の
 * 配信のみを担当（ハードコード化したテンプレを避けるため）。
 *
 * Resend / env が未設定なら `{ ok: false, error: "RESEND_NOT_CONFIGURED" }` を返す。
 */
export async function sendWinnerNotificationEmail(
  args: SendWinnerNotificationEmailArgs,
): Promise<SendStatusLinkEmailResult> {
  const apiKey = process.env.RESEND_API_KEY;
  const fromAddress = process.env.STATUS_LINK_FROM_EMAIL ?? DEFAULT_FROM_EMAIL;

  if (!apiKey || apiKey.length === 0) {
    return { ok: false, error: "RESEND_NOT_CONFIGURED" };
  }

  const resend = new Resend(apiKey);

  try {
    const { data, error } = await resend.emails.send(
      {
        from: `NOSE KNOWS <${fromAddress}>`,
        to: args.to,
        subject: args.subject,
        text: args.text,
      },
      args.idempotencyKey
        ? { idempotencyKey: args.idempotencyKey }
        : undefined,
    );

    if (error) {
      return { ok: false, error: error.message ?? "RESEND_SEND_FAILED" };
    }

    return { ok: true, id: data?.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : "RESEND_SEND_FAILED";
    return { ok: false, error: message };
  }
}
