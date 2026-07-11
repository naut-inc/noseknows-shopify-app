import { describe, expect, it } from "vitest";
import { getTrustedClientAddress } from "../../app/lib/request-security.server";

describe("getTrustedClientAddress", () => {
  it("prefers an edge-controlled address over spoofable XFF", () => {
    const request = new Request("https://example.com", {
      headers: {
        "x-vercel-forwarded-for": "203.0.113.10",
        "x-forwarded-for": "1.2.3.4, 198.51.100.2",
      },
    });
    expect(getTrustedClientAddress(request)).toBe("203.0.113.10");
  });

  it("uses the right-most generic proxy hop, not the client-supplied first hop", () => {
    const request = new Request("https://example.com", {
      headers: { "x-forwarded-for": "1.2.3.4, 198.51.100.2" },
    });
    expect(getTrustedClientAddress(request)).toBe("198.51.100.2");
  });
});
