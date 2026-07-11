import { afterEach, describe, expect, it, vi } from "vitest";
import { sendLinePushMessage } from "../../app/lib/line-messaging.server";

describe("sendLinePushMessage", () => {
  afterEach(() => {
    delete process.env.LINE_MESSAGING_TOKEN;
    vi.unstubAllGlobals();
  });

  it("treats LINE retry-key 409 as an already accepted delivery", async () => {
    process.env.LINE_MESSAGING_TOKEN = "test-token";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 409 })),
    );

    await expect(
      sendLinePushMessage("line-user", [{ type: "text", text: "hello" }], "key"),
    ).resolves.toEqual({ sent: true });
  });
});
