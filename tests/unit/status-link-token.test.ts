import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  createStatusToken,
  verifyStatusToken,
} from "../../app/lib/status-link-token.server";

/**
 * Snapshot the process.env values we touch and restore after each test.
 * Avoids leakage across the suite and with other vitest files.
 */
const ENV_KEYS = [
  "STATUS_LINK_SIGNING_SECRET",
  "STATUS_LINK_TTL_MINUTES",
] as const;

function snapshotEnv() {
  const saved: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) {
    const v = saved[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

describe("status-link-token", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = snapshotEnv();
    process.env.STATUS_LINK_SIGNING_SECRET = "test-secret-0123456789abcdef";
    delete process.env.STATUS_LINK_TTL_MINUTES;
  });

  afterEach(() => {
    restoreEnv(saved);
  });

  describe("createStatusToken + verifyStatusToken round-trip", () => {
    it("returns ok + recoverable email on valid token", () => {
      const created = createStatusToken("user@example.com");
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error("unreachable");

      expect(created.token).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      expect(created.expiresAt).toBeInstanceOf(Date);
      expect(created.expiresAt.getTime()).toBeGreaterThan(Date.now());

      const verified = verifyStatusToken(created.token);
      expect(verified.ok).toBe(true);
      if (!verified.ok) throw new Error("unreachable");
      expect(verified.email).toBe("user@example.com");
      expect(verified.payload.email).toBe("user@example.com");
      expect(typeof verified.payload.exp).toBe("number");
      expect(typeof verified.payload.nonce).toBe("string");
      expect(verified.payload.nonce.length).toBeGreaterThan(0);
    });

    it("issues different nonces for the same email", () => {
      const a = createStatusToken("same@example.com");
      const b = createStatusToken("same@example.com");
      if (!a.ok || !b.ok) throw new Error("unreachable");
      expect(a.token).not.toBe(b.token);
    });
  });

  describe("expiration", () => {
    it("returns EXPIRED when TTL=0 (issued-in-the-past token)", () => {
      // TTL=0にするとexp=now(秒)、verify時には exp <= now で expired になる。
      process.env.STATUS_LINK_TTL_MINUTES = "0";
      const created = createStatusToken("expired@example.com");
      if (!created.ok) throw new Error("unreachable");

      const verified = verifyStatusToken(created.token);
      expect(verified.ok).toBe(false);
      if (verified.ok) throw new Error("unreachable");
      expect(verified.error).toBe("EXPIRED");
    });
  });

  describe("tampering", () => {
    it("returns INVALID_TOKEN when payload is tampered", () => {
      const created = createStatusToken("user@example.com");
      if (!created.ok) throw new Error("unreachable");

      const parts = created.token.split(".");
      expect(parts.length).toBe(3);

      // Replace payload with a different but well-formed base64url string of
      // a JSON { email: "attacker@example.com", exp: future, nonce: "x" }.
      const tamperedPayload = Buffer.from(
        JSON.stringify({
          email: "attacker@example.com",
          exp: Math.floor(Date.now() / 1000) + 600,
          nonce: "abc",
        }),
        "utf8",
      )
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/g, "");

      const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

      const verified = verifyStatusToken(tampered);
      expect(verified.ok).toBe(false);
      if (verified.ok) throw new Error("unreachable");
      expect(verified.error).toBe("INVALID_TOKEN");
    });

    it("returns INVALID_TOKEN when signature is tampered", () => {
      const created = createStatusToken("user@example.com");
      if (!created.ok) throw new Error("unreachable");

      const parts = created.token.split(".");
      // Flip the first character of the signature (valid base64url char).
      const sig = parts[2]!;
      const flipped = (sig.startsWith("A") ? "B" : "A") + sig.slice(1);
      const tampered = `${parts[0]}.${parts[1]}.${flipped}`;

      const verified = verifyStatusToken(tampered);
      expect(verified.ok).toBe(false);
      if (verified.ok) throw new Error("unreachable");
      expect(verified.error).toBe("INVALID_TOKEN");
    });

    it("returns INVALID_TOKEN for a token signed with a different secret", () => {
      const created = createStatusToken("user@example.com");
      if (!created.ok) throw new Error("unreachable");

      // Switch the signing secret → signature no longer matches.
      process.env.STATUS_LINK_SIGNING_SECRET = "a-totally-different-secret";
      const verified = verifyStatusToken(created.token);
      expect(verified.ok).toBe(false);
      if (verified.ok) throw new Error("unreachable");
      expect(verified.error).toBe("INVALID_TOKEN");
    });
  });

  describe("malformed tokens", () => {
    it("returns MALFORMED when prefix is missing", () => {
      const verified = verifyStatusToken("notatoken");
      expect(verified.ok).toBe(false);
      if (verified.ok) throw new Error("unreachable");
      expect(verified.error).toBe("MALFORMED");
    });

    it("returns MALFORMED when version prefix is not v1", () => {
      const verified = verifyStatusToken("v2.abc.def");
      expect(verified.ok).toBe(false);
      if (verified.ok) throw new Error("unreachable");
      expect(verified.error).toBe("MALFORMED");
    });

    it("returns MALFORMED when one segment is empty", () => {
      const verified = verifyStatusToken("v1..sig");
      expect(verified.ok).toBe(false);
      if (verified.ok) throw new Error("unreachable");
      expect(verified.error).toBe("MALFORMED");
    });

    it("returns MALFORMED on empty string", () => {
      const verified = verifyStatusToken("");
      expect(verified.ok).toBe(false);
      if (verified.ok) throw new Error("unreachable");
      expect(verified.error).toBe("MALFORMED");
    });
  });

  describe("secret not configured", () => {
    it("createStatusToken returns STATUS_LINK_NOT_CONFIGURED when secret missing", () => {
      delete process.env.STATUS_LINK_SIGNING_SECRET;
      const result = createStatusToken("user@example.com");
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.error).toBe("STATUS_LINK_NOT_CONFIGURED");
    });

    it("verifyStatusToken returns STATUS_LINK_NOT_CONFIGURED when secret missing", () => {
      // まずsecretありでtokenを作る
      const created = createStatusToken("user@example.com");
      if (!created.ok) throw new Error("unreachable");

      delete process.env.STATUS_LINK_SIGNING_SECRET;
      const verified = verifyStatusToken(created.token);
      expect(verified.ok).toBe(false);
      if (verified.ok) throw new Error("unreachable");
      expect(verified.error).toBe("STATUS_LINK_NOT_CONFIGURED");
    });
  });
});
