import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { findCustomerByEmail } from "../lib/customer-upsert.server";
import {
  isDisposableEmail,
  isValidEmail,
  normalizeEmail,
} from "../lib/email-validation.server";
import { consumeRateLimits, RATE_LIMITS } from "../lib/rate-limit.server";
import { shopifyGraphql, throwOnUserErrors } from "../lib/shopify-graphql.server";
import { verifyTurnstileToken } from "../lib/turnstile.server";

function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.public.appProxy(request);
  if (!admin) return jsonResponse({ ok: false, error: "APP_NOT_INSTALLED" });

  let body: {
    email?: string;
    hp_field?: string;
    _t?: number;
    turnstile_token?: string;
  };
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "INVALID_REQUEST" });
  }
  if (body.hp_field) return jsonResponse({ ok: true });
  const requestAge = body._t
    ? Math.floor(Date.now() / 1000) - body._t
    : Number.NaN;
  if (!Number.isFinite(requestAge) || requestAge < 0 || requestAge > 3600) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }
  const email = body.email ? normalizeEmail(body.email) : "";
  if (!isValidEmail(email) || isDisposableEmail(email)) {
    return jsonResponse({ ok: false, error: "INVALID_EMAIL" });
  }
  if (!(await verifyTurnstileToken(body.turnstile_token, "waitlist"))) {
    return jsonResponse({ ok: false, error: "CHALLENGE_REQUIRED" });
  }
  const shop = new URL(request.url).searchParams.get("shop") ?? "unknown";
  const allowed = await consumeRateLimits(db, [
    { key: `proxy-circuit:waitlist:${shop}`, ...RATE_LIMITS.PROXY_CIRCUIT },
    { key: `waitlist:email:${email}`, ...RATE_LIMITS.EMAIL },
  ]);
  if (!allowed) return jsonResponse({ ok: false, error: "RATE_LIMITED" });

  try {
    const existing = await findCustomerByEmail(admin, email);
    let customerId = existing?.id;
    if (!customerId) {
      const data = await shopifyGraphql<{
        customerCreate: {
          customer: { id: string } | null;
          userErrors: Array<{ field?: string[]; message?: string }>;
        };
      }>(
        admin,
        `#graphql
          mutation waitlistCustomerCreate($input: CustomerInput!) {
            customerCreate(input: $input) {
              customer { id }
              userErrors { field message }
            }
          }`,
        { input: { email } },
      );
      throwOnUserErrors("customerCreate(waitlist)", data.customerCreate.userErrors);
      customerId = data.customerCreate.customer?.id;
    }
    if (!customerId) throw new Error("Waitlist customer ID is missing");

    const tagData = await shopifyGraphql<{
      tagsAdd: { userErrors: Array<{ field?: string[]; message?: string }> };
    }>(
      admin,
      `#graphql
        mutation waitlistTagsAdd($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
        }`,
      { id: customerId, tags: ["NK_WAITLIST"] },
    );
    throwOnUserErrors("tagsAdd(waitlist)", tagData.tagsAdd.userErrors);
    return jsonResponse({ ok: true });
  } catch (error) {
    console.error("[waitlist] Failed:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" });
  }
};
