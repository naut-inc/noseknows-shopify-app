import { createHmac } from "node:crypto";

export interface FragmentResult {
  fragment: string; // "…a7d3f…" format (Unicode ellipsis)
  rawFragment: string; // 5-8 char raw string (for logging)
}

/**
 * Generate an ownership fragment using HMAC-SHA256.
 * Uses customer_id + order_id + timestamp + FRAGMENT_SECRET as input.
 * Extracts a random 5-8 char slice from the 64-char hex digest.
 */
export function generateOwnershipFragment(
  customerId: string,
  orderId: string,
): FragmentResult {
  const secret = process.env.FRAGMENT_SECRET;
  if (!secret) {
    throw new Error("FRAGMENT_SECRET environment variable is not set");
  }

  const timestamp = Date.now().toString();
  const payload = `${customerId}:${orderId}:${timestamp}`;

  // HMAC-SHA256で64桁hexを生成
  const fullHex = createHmac("sha256", secret)
    .update(payload)
    .digest("hex");

  // 5-8文字のランダムな長さを決定
  const lengthBuf = new Uint8Array(1);
  crypto.getRandomValues(lengthBuf);
  const length = (lengthBuf[0] % 4) + 5;

  // ランダムな開始位置を決定
  const startBuf = new Uint32Array(1);
  crypto.getRandomValues(startBuf);
  const startIndex = startBuf[0] % (64 - length);

  const rawFragment = fullHex.slice(startIndex, startIndex + length);

  return {
    fragment: `\u2026${rawFragment}\u2026`,
    rawFragment,
  };
}
