import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyTurnstileToken } from "../../app/lib/turnstile.server";

describe("verifyTurnstileToken", () => {
  afterEach(() => {
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.NODE_ENV;
    vi.unstubAllGlobals();
  });

  it("rejects a missing challenge in production", async () => {
    process.env.NODE_ENV = "production";
    await expect(verifyTurnstileToken(undefined, "apply")).resolves.toBe(false);
  });

  it("requires a successful response for the expected action", async () => {
    process.env.TURNSTILE_SECRET_KEY = "secret";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      success: true,
      action: "apply",
    }))));

    await expect(verifyTurnstileToken("token", "apply")).resolves.toBe(true);
    await expect(verifyTurnstileToken("token", "waitlist")).resolves.toBe(false);
  });
});
