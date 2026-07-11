/**
 * Unit tests for the NOSE KNOWS winner notification system (Epic 4).
 *
 * Covers:
 * - sendWinnerNotifications: notification dispatch based on customer state
 * - sendAccountInviteEmail: GraphQL mutation call
 * - NotificationLog DB recording
 * - Mixed state scenarios
 */

import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";

// Resend 連携 (ENABLED顧客向け Mail+LINE デュアル配信) は外部API依存のため、
// テストでは email.server をモックして Resend 呼び出しを差し替える。
// デフォルトは「成功 (sent)」、個別テストで `vi.mocked(...).mockResolvedValueOnce(...)` で失敗動作を上書きする。
vi.mock("../../app/lib/email.server", () => ({
  sendWinnerNotificationEmail: vi
    .fn()
    .mockResolvedValue({ ok: true, id: "mock-email-id" }),
}));

import {
  sendWinnerNotifications,
  sendAccountInviteEmail,
  type WinnerForNotification,
} from "../../app/lib/winner-notification.server";
import { sendWinnerNotificationEmail } from "../../app/lib/email.server";

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

/**
 * Query-aware mock dispatcher: respond based on the GraphQL query string.
 * - customerSendAccountInviteEmail → invite response
 * - customer(...) metafield(notification_log) → empty/null
 * - metafieldsSet → empty userErrors
 */
function makeGraphqlDispatcher(
  inviteResponse: Record<string, unknown>,
): ReturnType<typeof vi.fn> {
  return vi.fn().mockImplementation(async (query: string) => {
    const payload = (() => {
      if (query.includes("customerSendAccountInviteEmail")) {
        return inviteResponse;
      }
      if (query.includes("notification_log")) {
        return { data: { customer: { metafield: null } } };
      }
      if (query.includes("metafieldsSet")) {
        return { data: { metafieldsSet: { userErrors: [] } } };
      }
      return { data: {} };
    })();
    return new Response(JSON.stringify(payload));
  });
}

/**
 * Create a mock AdminGraphQL that resolves with the given response.
 */
function mockAdmin(
  responseOverride?: Record<string, unknown>,
): { graphql: ReturnType<typeof vi.fn> } {
  const defaultResponse = {
    data: {
      customerSendAccountInviteEmail: {
        customer: { id: "gid://shopify/Customer/1001" },
        userErrors: [],
      },
    },
  };

  return {
    graphql: makeGraphqlDispatcher(responseOverride ?? defaultResponse),
  };
}

/**
 * Create a mock AdminGraphQL that rejects or returns userErrors.
 */
function mockAdminWithErrors(
  userErrors: Array<{ field: string[]; message: string }>,
): { graphql: ReturnType<typeof vi.fn> } {
  return {
    graphql: makeGraphqlDispatcher({
      data: {
        customerSendAccountInviteEmail: {
          customer: null,
          userErrors,
        },
      },
    }),
  };
}

/**
 * Create a mock PrismaClient with notificationLog.create tracking.
 */
function mockDb(): {
  notificationLog: { create: ReturnType<typeof vi.fn> };
  notificationAttempt: {
    upsert: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
} {
  return {
    notificationLog: {
      create: vi.fn().mockResolvedValue({ id: "mock-log-id" }),
    },
    notificationAttempt: {
      upsert: vi.fn().mockImplementation(async ({ create }) => ({
        id: `attempt-${create.eventKey}`,
        ...create,
      })),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      update: vi.fn().mockImplementation(async ({ data }) => data),
    },
  };
}

/**
 * Create a WinnerForNotification object for testing.
 */
function makeWinner(
  overrides: Partial<WinnerForNotification> & { idx?: number } = {},
): WinnerForNotification {
  const idx = overrides.idx ?? 1;
  return {
    shopifyCustomerId:
      overrides.shopifyCustomerId ??
      `gid://shopify/Customer/${1000 + idx}`,
    email: overrides.email ?? `user${idx}@example.com`,
    dropId: overrides.dropId ?? "gid://shopify/Product/12345",
    drawId: overrides.drawId ?? "draw-001",
    state: overrides.state ?? "DISABLED",
    lineUserId: overrides.lineUserId,
  };
}

// ===========================================================================
// sendAccountInviteEmail
// ===========================================================================

describe("sendAccountInviteEmail", () => {
  it("should call admin.graphql with correct mutation and variables", async () => {
    const admin = mockAdmin();
    await sendAccountInviteEmail(admin, "gid://shopify/Customer/1001");

    expect(admin.graphql).toHaveBeenCalledTimes(1);
    const [query, options] = admin.graphql.mock.calls[0];
    expect(query).toContain("customerSendAccountInviteEmail");
    expect(options.variables.customerId).toBe(
      "gid://shopify/Customer/1001",
    );
    expect(options.variables.email.subject).toBe(
      "NOSE KNOWS 当選のお知らせ",
    );
  });

  it("should throw when userErrors are returned", async () => {
    const admin = mockAdminWithErrors([
      { field: ["customerId"], message: "Customer not found" },
    ]);

    await expect(
      sendAccountInviteEmail(admin, "gid://shopify/Customer/9999"),
    ).rejects.toThrow("Account invite failed: Customer not found");
  });
});

// ===========================================================================
// sendWinnerNotifications
// ===========================================================================

describe("sendWinnerNotifications", () => {
  let admin: ReturnType<typeof mockAdmin>;
  let db: ReturnType<typeof mockDb>;

  beforeEach(() => {
    admin = mockAdmin();
    db = mockDb();
    // Resend mock を成功にリセット (個別テストで mockResolvedValueOnce で上書き可)
    vi.mocked(sendWinnerNotificationEmail).mockReset();
    vi.mocked(sendWinnerNotificationEmail).mockResolvedValue({
      ok: true,
      id: "mock-email-id",
    });
  });

  afterEach(() => {
    delete process.env.LINE_MESSAGING_TOKEN;
    vi.unstubAllGlobals();
  });

  // UT-1: DISABLED顧客にinvite送信
  it("UT-1: should send invite to DISABLED customers and count correctly", async () => {
    const winners = [makeWinner({ idx: 1, state: "DISABLED" })];
    const result = await sendWinnerNotifications(
      admin as never,
      db as never,
      winners,
    );

    expect(result.sent).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(0);
    // Invite送信 + notification_log取得 + metafieldsSet の3コール
    const inviteCalls = admin.graphql.mock.calls.filter((c) =>
      String(c[0]).includes("customerSendAccountInviteEmail"),
    );
    expect(inviteCalls).toHaveLength(1);

    // NotificationLog記録の確認
    expect(db.notificationLog.create).toHaveBeenCalledTimes(1);
    const logData = db.notificationLog.create.mock.calls[0][0].data;
    expect(logData.notificationType).toBe("account_invite");
    expect(logData.status).toBe("sent");
    expect(logData.customerState).toBe("DISABLED");
  });

  // UT-2: ENABLED顧客には Resend 経由の当選メールが送られる (mock成功)
  it("UT-2: should send Resend winner email to ENABLED customers", async () => {
    const winners = [makeWinner({ idx: 1, state: "ENABLED" })];
    const result = await sendWinnerNotifications(
      admin as never,
      db as never,
      winners,
    );

    expect(result.sent).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(0);

    // Resend が呼ばれていること (subject/text は builder で構築されたもの)
    expect(sendWinnerNotificationEmail).toHaveBeenCalledTimes(1);
    expect(sendWinnerNotificationEmail).toHaveBeenCalledWith({
      to: "user1@example.com",
      subject: expect.stringContaining("当選"),
      text: expect.stringContaining("当選"),
      idempotencyKey: expect.stringContaining("winner:"),
    });

    // Shopify accountInvite mutation は呼ばれない
    const inviteCalls = admin.graphql.mock.calls.filter((c) =>
      String(c[0]).includes("customerSendAccountInviteEmail"),
    );
    expect(inviteCalls).toHaveLength(0);

    const logData = db.notificationLog.create.mock.calls[0][0].data;
    expect(logData.status).toBe("sent");
    expect(logData.customerState).toBe("ENABLED");
  });

  // UT-3: INVITED顧客にinvite再送されること
  it("UT-3: should resend invite to INVITED customers", async () => {
    const winners = [makeWinner({ idx: 1, state: "INVITED" })];
    const result = await sendWinnerNotifications(
      admin as never,
      db as never,
      winners,
    );

    expect(result.sent).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(0);
    const inviteCalls = admin.graphql.mock.calls.filter((c) =>
      String(c[0]).includes("customerSendAccountInviteEmail"),
    );
    expect(inviteCalls).toHaveLength(1);

    const logData = db.notificationLog.create.mock.calls[0][0].data;
    expect(logData.notificationType).toBe("account_invite");
    expect(logData.status).toBe("sent");
    expect(logData.customerState).toBe("INVITED");
  });

  // UT-4: 招待API失敗は重複送信せず手動対応に回す。
  it("UT-4: should require manual review when an invite call fails", async () => {
    const failAdmin = mockAdminWithErrors([
      { field: ["customerId"], message: "Rate limit exceeded" },
    ]);
    const winners = [makeWinner({ idx: 1, state: "DISABLED" })];

    const result = await sendWinnerNotifications(
      failAdmin as never,
      db as never,
      winners,
    );

    expect(result.sent).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.manualRequired).toBe(1);

    const logData = db.notificationLog.create.mock.calls[0][0].data;
    expect(logData.notificationType).toBe("account_invite");
    expect(logData.status).toBe("manual_required");
    expect(logData.errorMessage).toContain("Rate limit exceeded");
  });

  // UT-5: 混在ケース: DISABLED 3名 (Shopify invite) + ENABLED 2名 (Resend)
  // Mail+LINE デュアル配信化により、ENABLED 2名にも Resend 経由でメール送信される
  it("UT-5: should handle mixed states - 3 DISABLED (invite) + 2 ENABLED (Resend)", async () => {
    const winners = [
      makeWinner({ idx: 1, state: "DISABLED" }),
      makeWinner({ idx: 2, state: "DISABLED" }),
      makeWinner({ idx: 3, state: "DISABLED" }),
      makeWinner({ idx: 4, state: "ENABLED" }),
      makeWinner({ idx: 5, state: "ENABLED" }),
    ];

    const result = await sendWinnerNotifications(
      admin as never,
      db as never,
      winners,
    );

    // 全5名にメールが届く
    expect(result.sent).toBe(5);
    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(0);

    // Invite 送信は DISABLED 3名分
    const inviteCalls = admin.graphql.mock.calls.filter((c) =>
      String(c[0]).includes("customerSendAccountInviteEmail"),
    );
    expect(inviteCalls).toHaveLength(3);

    // Resend 送信は ENABLED 2名分
    expect(sendWinnerNotificationEmail).toHaveBeenCalledTimes(2);

    // 全5名分の NotificationLog が作成される
    expect(db.notificationLog.create).toHaveBeenCalledTimes(5);
  });

  it("keeps the winner retryable until every required channel succeeds", async () => {
    process.env.LINE_MESSAGING_TOKEN = "test-token";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("failed", { status: 500 })),
    );
    const result = await sendWinnerNotifications(
      admin as never,
      db as never,
      [makeWinner({ state: "ENABLED", lineUserId: "line-user" })],
    );

    expect(result.sent).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.manualRequired).toBe(0);
    expect(result.deliveryCommitted).toBe(1);
  });

  // DECLINED顧客はメール送信ルートが無いためスキップされる
  it("should skip DECLINED customers (no email channel matches)", async () => {
    const winners = [makeWinner({ idx: 1, state: "DECLINED" })];
    const result = await sendWinnerNotifications(
      admin as never,
      db as never,
      winners,
    );

    expect(result.sent).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(1);
    // accountInvite mutation も Resend も呼ばれない
    const inviteCalls = admin.graphql.mock.calls.filter((c) =>
      String(c[0]).includes("customerSendAccountInviteEmail"),
    );
    expect(inviteCalls).toHaveLength(0);
    expect(sendWinnerNotificationEmail).not.toHaveBeenCalled();
  });

  // 空配列の場合
  it("should return zeros for empty winners array", async () => {
    const result = await sendWinnerNotifications(
      admin as never,
      db as never,
      [],
    );

    expect(result.sent).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.skipped).toBe(0);
    expect(admin.graphql).not.toHaveBeenCalled();
    expect(db.notificationLog.create).not.toHaveBeenCalled();
  });

  // 全フィールドがNotificationLogに正しく記録されること
  it("should record all fields in NotificationLog correctly", async () => {
    const winner = makeWinner({
      idx: 1,
      state: "DISABLED",
      email: "test@example.com",
      dropId: "gid://shopify/Product/99999",
      drawId: "draw-xyz",
    });

    await sendWinnerNotifications(admin as never, db as never, [winner]);

    const logData = db.notificationLog.create.mock.calls[0][0].data;
    expect(logData).toEqual({
      shopifyCustomerId: winner.shopifyCustomerId,
      email: "test@example.com",
      dropId: "gid://shopify/Product/99999",
      drawId: "draw-xyz",
      notificationType: "account_invite",
      customerState: "DISABLED",
      status: "sent",
      errorMessage: null,
    });
  });
});
