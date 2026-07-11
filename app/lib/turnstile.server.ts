import { randomUUID } from "node:crypto";

interface TurnstileResponse {
  success?: boolean;
  action?: string;
  "error-codes"?: string[];
}

/** Validate Cloudflare's single-use browser challenge. */
export async function verifyTurnstileToken(
  token: string | undefined,
  expectedAction: "apply" | "waitlist",
): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return process.env.NODE_ENV !== "production";
  if (!token || token.length > 2_048) return false;

  try {
    const response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secret,
          response: token,
          idempotency_key: randomUUID(),
        }),
      },
    );
    if (!response.ok) return false;
    const result = await response.json() as TurnstileResponse;
    return result.success === true && result.action === expectedAction;
  } catch {
    return false;
  }
}
