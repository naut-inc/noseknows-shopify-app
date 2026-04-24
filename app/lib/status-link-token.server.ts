/**
 * Status Link Token utility
 *
 * 公開ステータス確認ページ (案A: 署名付きURL方式) で使用するトークンの
 * 発行・検証ユーティリティ。
 *
 * - HMAC-SHA256 で署名
 * - 環境変数 STATUS_LINK_SIGNING_SECRET を鍵に使用
 * - TTLはデフォルト15分 (STATUS_LINK_TTL_MINUTES で上書き可能)
 * - 形式: `v1.{base64url(JSON payload)}.{base64url(HMAC)}`
 * - payload: { email, exp, nonce }
 * - 検証は crypto.timingSafeEqual で timing-safe 比較
 *
 * 設定不備や検証失敗でも throw せず、Result 型でハンドリングする。
 */

import crypto from "node:crypto";

/** Default TTL: 15 minutes (in minutes). */
const DEFAULT_TTL_MINUTES = 15;

/** Token version prefix. Used for forward compatibility. */
const VERSION_PREFIX = "v1";

/** Payload embedded inside the token. */
export interface StatusTokenPayload {
  /** Normalized email address. */
  email: string;
  /** Expiration (Unix seconds, UTC). */
  exp: number;
  /** UUID for replay detection / log correlation. */
  nonce: string;
}

/** Successful token creation result. */
export interface CreateStatusTokenOk {
  ok: true;
  token: string;
  expiresAt: Date;
}

/** Failed token creation result. */
export interface CreateStatusTokenErr {
  ok: false;
  error: "STATUS_LINK_NOT_CONFIGURED";
}

export type CreateStatusTokenResult =
  | CreateStatusTokenOk
  | CreateStatusTokenErr;

/** Successful token verification result. */
export interface VerifyStatusTokenOk {
  ok: true;
  email: string;
  payload: StatusTokenPayload;
}

/** Failed token verification result. */
export interface VerifyStatusTokenErr {
  ok: false;
  error:
    | "STATUS_LINK_NOT_CONFIGURED"
    | "MALFORMED"
    | "INVALID_TOKEN"
    | "EXPIRED";
}

export type VerifyStatusTokenResult =
  | VerifyStatusTokenOk
  | VerifyStatusTokenErr;

/** Read the TTL (minutes) from env with sensible fallback. */
function resolveTtlMinutes(): number {
  const raw = process.env.STATUS_LINK_TTL_MINUTES;
  if (raw === undefined || raw === "") return DEFAULT_TTL_MINUTES;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) return DEFAULT_TTL_MINUTES;
  // 0 は「即時期限切れ」としてテスト用途で許容する。負値は禁止。
  if (parsed < 0) return DEFAULT_TTL_MINUTES;
  return parsed;
}

/** Base64URL encode a Buffer (no padding). */
function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/** Base64URL decode to Buffer. Returns null on invalid input. */
function base64UrlDecode(input: string): Buffer | null {
  // Base64URL character set check (empty string rejected by caller).
  if (!/^[A-Za-z0-9_-]*$/.test(input)) return null;
  const pad = input.length % 4;
  const padded = pad === 0 ? input : input + "=".repeat(4 - pad);
  const b64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  try {
    return Buffer.from(b64, "base64");
  } catch {
    return null;
  }
}

/** Compute HMAC-SHA256 signature over a signing input and return base64url. */
function sign(secret: string, signingInput: string): string {
  const hmac = crypto.createHmac("sha256", secret);
  hmac.update(signingInput);
  return base64UrlEncode(hmac.digest());
}

/** timing-safe comparison of two base64url signatures. */
function safeEqual(a: string, b: string): boolean {
  const aBuf = base64UrlDecode(a);
  const bBuf = base64UrlDecode(b);
  if (!aBuf || !bBuf) return false;
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

/**
 * Create a signed status link token.
 *
 * @param email - Normalized email (caller responsibility to normalize)
 * @returns Token string and expiration Date, or error when secret unset
 */
export function createStatusToken(email: string): CreateStatusTokenResult {
  const secret = process.env.STATUS_LINK_SIGNING_SECRET;
  if (!secret || secret.length === 0) {
    return { ok: false, error: "STATUS_LINK_NOT_CONFIGURED" };
  }

  const ttlMinutes = resolveTtlMinutes();
  const nowMs = Date.now();
  const expMs = nowMs + ttlMinutes * 60 * 1000;
  const payload: StatusTokenPayload = {
    email,
    exp: Math.floor(expMs / 1000),
    nonce: crypto.randomUUID(),
  };

  const payloadJson = JSON.stringify(payload);
  const payloadB64 = base64UrlEncode(payloadJson);
  const signingInput = `${VERSION_PREFIX}.${payloadB64}`;
  const sig = sign(secret, signingInput);
  const token = `${VERSION_PREFIX}.${payloadB64}.${sig}`;

  return {
    ok: true,
    token,
    expiresAt: new Date(payload.exp * 1000),
  };
}

/**
 * Verify a signed status link token.
 *
 * - signature mismatch や payload 改竄 → INVALID_TOKEN
 * - expired → EXPIRED
 * - フォーマット不正 (prefix 欠落, 区切りが3つでない等) → MALFORMED
 * - secret 未設定 → STATUS_LINK_NOT_CONFIGURED
 *
 * @param token - Raw token string from the URL query
 * @returns Verified email and payload, or typed error
 */
export function verifyStatusToken(token: string): VerifyStatusTokenResult {
  const secret = process.env.STATUS_LINK_SIGNING_SECRET;
  if (!secret || secret.length === 0) {
    return { ok: false, error: "STATUS_LINK_NOT_CONFIGURED" };
  }

  if (typeof token !== "string" || token.length === 0) {
    return { ok: false, error: "MALFORMED" };
  }

  // 形式: "v1.<payload>.<sig>"
  const parts = token.split(".");
  if (parts.length !== 3) {
    return { ok: false, error: "MALFORMED" };
  }
  const [version, payloadB64, sigB64] = parts as [string, string, string];
  if (version !== VERSION_PREFIX) {
    return { ok: false, error: "MALFORMED" };
  }
  if (payloadB64.length === 0 || sigB64.length === 0) {
    return { ok: false, error: "MALFORMED" };
  }

  // 署名検証 (timing-safe)
  const expectedSig = sign(secret, `${version}.${payloadB64}`);
  if (!safeEqual(sigB64, expectedSig)) {
    return { ok: false, error: "INVALID_TOKEN" };
  }

  // 署名が通ってからペイロードを復元
  const payloadBuf = base64UrlDecode(payloadB64);
  if (!payloadBuf) {
    return { ok: false, error: "INVALID_TOKEN" };
  }

  let payload: StatusTokenPayload;
  try {
    payload = JSON.parse(payloadBuf.toString("utf8")) as StatusTokenPayload;
  } catch {
    return { ok: false, error: "INVALID_TOKEN" };
  }

  if (
    typeof payload.email !== "string" ||
    typeof payload.exp !== "number" ||
    typeof payload.nonce !== "string" ||
    payload.email.length === 0 ||
    payload.nonce.length === 0
  ) {
    return { ok: false, error: "INVALID_TOKEN" };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.exp <= nowSec) {
    return { ok: false, error: "EXPIRED" };
  }

  return { ok: true, email: payload.email, payload };
}
