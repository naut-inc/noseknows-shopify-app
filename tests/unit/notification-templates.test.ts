/**
 * Unit tests for notification message templates.
 *
 * Templates encode the brand voice / purchase window / URL conventions,
 * so any unintended drift is caught here.
 */

import { describe, it, expect } from "vitest";
import {
  buildAccountInviteContent,
  buildWinnerEmailContent,
} from "../../app/lib/notification-templates.server";

describe("buildWinnerEmailContent", () => {
  it("includes the store domain in login and member links", () => {
    const content = buildWinnerEmailContent("noseknows.jp", 24);
    expect(content.text).toContain("https://noseknows.jp/account/login");
    expect(content.text).toContain("https://noseknows.jp/pages/member");
  });

  it("substitutes purchase window hours into the deadline line", () => {
    const c12 = buildWinnerEmailContent("noseknows.jp", 12);
    expect(c12.text).toContain("購入期限: 12時間以内");

    const c48 = buildWinnerEmailContent("noseknows.jp", 48);
    expect(c48.text).toContain("購入期限: 48時間以内");
  });

  it("uses the brand-prefixed subject", () => {
    const content = buildWinnerEmailContent("noseknows.jp", 24);
    expect(content.subject).toBe("NOSE KNOWS - 当選のお知らせ");
  });

  it("works with arbitrary store domain (no hardcoded host)", () => {
    const content = buildWinnerEmailContent("example.test", 24);
    expect(content.text).toContain("https://example.test/account/login");
    expect(content.text).not.toContain("noseknows.jp");
  });
});

describe("buildAccountInviteContent", () => {
  it("returns a Shopify-friendly subject and customMessage", () => {
    const content = buildAccountInviteContent(24);
    expect(content.subject).toBe("NOSE KNOWS 当選のお知らせ");
    expect(content.customMessage).toContain("購入期限: 24時間以内");
    expect(content.customMessage).toContain("以下のリンクからお進みください。");
  });

  it("substitutes a custom purchase window", () => {
    const content = buildAccountInviteContent(48);
    expect(content.customMessage).toContain("購入期限: 48時間以内");
  });
});
