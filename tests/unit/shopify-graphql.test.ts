import { describe, expect, it, vi } from "vitest";
import { shopifyGraphql } from "../../app/lib/shopify-graphql.server";

describe("shopifyGraphql", () => {
  it("fails closed on top-level THROTTLED errors", async () => {
    const admin = {
      graphql: vi.fn().mockImplementation(async () =>
        new Response(
          JSON.stringify({
            data: { nodes: [] },
            errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
          }),
          { status: 200 },
        ),
      ),
    };
    await expect(
      shopifyGraphql(admin, "query { shop { id } }")
    ).rejects.toThrow("THROTTLED:Throttled");
  });

  it("fails closed on HTTP errors even with JSON data", async () => {
    const admin = {
      graphql: vi.fn().mockImplementation(async () =>
        new Response(JSON.stringify({ data: { shop: null } }), { status: 429 }),
      ),
    };
    await expect(
      shopifyGraphql(admin, "query { shop { id } }")
    ).rejects.toThrow("Shopify HTTP 429");
  });
});
