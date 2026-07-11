import { describe, expect, it, vi } from "vitest";
import { runNotificationAttempt } from "../../app/lib/notification-attempt.server";

const input = {
  eventKey: "winner:draw:customer:drop:line",
  shopifyCustomerId: "customer",
  email: "owner@example.com",
  dropId: "drop",
  drawId: "draw",
  channel: "line" as const,
  providerKey: "stable-provider-key",
};

describe("runNotificationAttempt", () => {
  it("reuses the persisted provider key and records success", async () => {
    const db = {
      notificationAttempt: {
        upsert: vi.fn().mockResolvedValue({ id: "a", status: "failed", ...input }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: vi.fn().mockResolvedValue({}),
      },
    };
    const send = vi.fn().mockResolvedValue(undefined);

    await expect(
      runNotificationAttempt(db as never, input, send),
    ).resolves.toEqual({ status: "sent" });
    expect(send).toHaveBeenCalledWith("stable-provider-key");
    expect(db.notificationAttempt.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "sent" }) }),
    );
  });

  it("does not call the provider again after a sent checkpoint", async () => {
    const db = {
      notificationAttempt: {
        upsert: vi.fn().mockResolvedValue({ id: "a", status: "sent", ...input }),
      },
    };
    const send = vi.fn();
    await expect(
      runNotificationAttempt(db as never, input, send),
    ).resolves.toEqual({ status: "sent" });
    expect(send).not.toHaveBeenCalled();
  });

  it("does not retry an account invite after an ambiguous first attempt", async () => {
    const db = {
      notificationAttempt: {
        upsert: vi.fn().mockResolvedValue({
          id: "a",
          status: "processing",
          attemptCount: 1,
          lastError: null,
          ...input,
        }),
        update: vi.fn().mockResolvedValue({}),
      },
    };
    const send = vi.fn();
    await expect(
      runNotificationAttempt(
        db as never,
        { ...input, deliveryMode: "at_most_once" },
        send,
      ),
    ).resolves.toEqual({
      status: "manual_required",
      error: "Notification requires manual review",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("does not persist the delivery policy as a Prisma column", async () => {
    const upsert = vi.fn().mockResolvedValue({
      id: "a",
      status: "sent",
      attemptCount: 1,
      ...input,
    });
    const db = { notificationAttempt: { upsert } };

    await runNotificationAttempt(
      db as never,
      { ...input, deliveryMode: "at_most_once" },
      vi.fn(),
    );

    expect(upsert).toHaveBeenCalledWith({
      where: { eventKey: input.eventKey },
      create: { ...input, status: "pending" },
      update: {},
    });
  });
});
