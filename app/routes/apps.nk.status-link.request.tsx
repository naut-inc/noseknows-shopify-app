/**
 * POST /apps/nk/status-link/request
 *
 * 案A: 公開ステータス確認ページ用の署名URL発行エンドポイント。
 * Shopify App Proxy経由でテーマからPOSTされる。
 *
 * ボット対策は `apps.nk.apply.tsx` と同じパターン:
 * - honeypot `hp_field`
 * - タイムスタンプ `_t` (3秒未満はRATE_LIMITED)
 * - 使い捨てメールドメインブロック
 * - IP + Email のレート制限
 *
 * エンメレーション防止のため、顧客が存在してもしなくても常に
 * `{ ok: true, status: "sent" }` を返す (honeypot / rate limit も同じ)。
 * 但し INVALID_EMAIL / RATE_LIMITED は apply と同様に素直に返す。
 *
 * 顧客が存在するときのみ:
 * 1. `createStatusToken(email)` で署名トークン生成 (15分TTL)
 * 2. URL組み立て: `https://{CUSTOMER_DOMAIN}/pages/status?t={token}`
 * 3. `sendStatusLinkEmail` でResend送信
 *
 * 送信失敗 / env未設定などはログに留め、レスポンスは常に同じ。
 */

import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import {
  checkRateLimit,
  recordRateLimitHits,
  RATE_LIMITS,
} from "../lib/rate-limit.server";
import {
  isValidEmail,
  isDisposableEmail,
  normalizeEmail,
} from "../lib/email-validation.server";
import { findCustomerByEmail } from "../lib/customer-upsert.server";
import { createStatusToken } from "../lib/status-link-token.server";
import { sendStatusLinkEmail, formatExpiresAtJst } from "../lib/email.server";

/** JSON response helper - all responses are HTTP 200. */
function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** 常に返す「送信しました」レスポンス (エンメレーション防止用)。 */
const SENT_RESPONSE = { ok: true, status: "sent" } as const;

/** Default customer-facing domain used to build the status URL. */
const DEFAULT_CUSTOMER_DOMAIN = "noseknows.jp";

export const action = async ({ request }: ActionFunctionArgs) => {
  // 1. Shopify App Proxy 署名検証
  const { admin } = await authenticate.public.appProxy(request);

  if (!admin) {
    return jsonResponse({ ok: false, error: "APP_NOT_INSTALLED" });
  }

  // 2. リクエストボディをパース
  let body: {
    email?: string;
    hp_field?: string;
    _t?: number;
  };

  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "INVALID_REQUEST" });
  }

  const { email: rawEmail, hp_field: hpField, _t: timestamp } = body;
  const email = rawEmail ? normalizeEmail(rawEmail) : undefined;

  // --- Bot Protection ---

  // 3a. Honeypot: 隠しフィールドに値がある場合はボット。
  //     エンメレーション防止のため apply と同じく ok:true で誤魔化す。
  if (hpField) {
    return jsonResponse(SENT_RESPONSE);
  }

  // 3b. Timestamp: 未送信 or 3秒未満はRATE_LIMITED (ここは素直に返す)。
  if (!timestamp) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }
  const elapsedSec = Math.floor(Date.now() / 1000) - timestamp;
  if (elapsedSec < 3) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }

  // 3c. 使い捨てメールブロック
  if (email && isDisposableEmail(email)) {
    return jsonResponse({ ok: false, error: "INVALID_EMAIL" });
  }

  // 3d. IPレート制限 (チェックのみ、成功時にまとめて記録)
  const clientIp =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("cf-connecting-ip") ||
    "unknown";
  const ipKey = `ip:status-link:${clientIp}`;
  const ipAllowed = await checkRateLimit(
    db,
    ipKey,
    RATE_LIMITS.IP.maxCount,
    RATE_LIMITS.IP.windowMs,
  );
  if (!ipAllowed) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }

  // 3e. Emailレート制限
  const emailKey = email ? `email:status-link:${email}` : null;
  if (emailKey) {
    const emailAllowed = await checkRateLimit(
      db,
      emailKey,
      RATE_LIMITS.EMAIL.maxCount,
      RATE_LIMITS.EMAIL.windowMs,
    );
    if (!emailAllowed) {
      return jsonResponse({ ok: false, error: "RATE_LIMITED" });
    }
  }

  // --- Validation ---
  if (!email || !isValidEmail(email)) {
    return jsonResponse({ ok: false, error: "INVALID_EMAIL" });
  }

  // --- Lookup & Send (best-effort, enumeration-safe) ---
  try {
    const existingCustomer = await findCustomerByEmail(admin, email);

    // 全チェック通過後にレート制限を記録 (存在有無に関わらず)
    const rateLimitKeys = [
      { key: ipKey, windowMs: RATE_LIMITS.IP.windowMs },
    ];
    if (emailKey) {
      rateLimitKeys.push({ key: emailKey, windowMs: RATE_LIMITS.EMAIL.windowMs });
    }
    await recordRateLimitHits(db, rateLimitKeys);

    if (!existingCustomer) {
      // 存在しない → 何もしない。ただしレスポンスは同じ。
      return jsonResponse(SENT_RESPONSE);
    }

    // BANユーザーにも送らない (存在と同じく隠す)
    if (existingCustomer.permanentBan?.value === "true") {
      return jsonResponse(SENT_RESPONSE);
    }

    // 署名トークン生成
    const tokenResult = createStatusToken(email);
    if (!tokenResult.ok) {
      console.error("status-link: token creation failed:", tokenResult.error);
      return jsonResponse(SENT_RESPONSE);
    }

    const customerDomain =
      process.env.CUSTOMER_DOMAIN ?? DEFAULT_CUSTOMER_DOMAIN;
    const url = `https://${customerDomain}/pages/status?t=${encodeURIComponent(
      tokenResult.token,
    )}`;
    const expiresAtJst = formatExpiresAtJst(tokenResult.expiresAt);

    const sendResult = await sendStatusLinkEmail({
      to: email,
      url,
      expiresAtJst,
    });

    if (!sendResult.ok) {
      // 送信失敗もログに留め、レスポンスは同じ (エンメレーション防止)
      console.error("status-link: email send failed:", sendResult.error);
    }

    return jsonResponse(SENT_RESPONSE);
  } catch (error) {
    console.error("status-link request error:", error);
    // 予期しないエラーでもエンメレーション耐性を優先する
    return jsonResponse(SENT_RESPONSE);
  }
};
