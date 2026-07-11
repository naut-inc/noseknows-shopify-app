import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import db from "../../app/db.server";
import { runNotificationAttempt } from "../../app/lib/notification-attempt.server";

const eventKeys: string[] = [];

afterEach(async () => {
  await db.notificationAttempt.deleteMany({ where: { eventKey: { in: eventKeys } } });
  eventKeys.length = 0;
});

describe("notification attempt Prisma contract", () => {
  it("persists an at-most-once invite without leaking deliveryMode", async () => {
    const eventKey = `db-test:${randomUUID()}`;
    eventKeys.push(eventKey);

    await expect(
      runNotificationAttempt(
        db,
        {
          eventKey,
          shopifyCustomerId: "gid://shopify/Customer/1",
          email: "db-test@example.com",
          dropId: "gid://shopify/Product/1",
          channel: "email",
          providerKey: eventKey,
          deliveryMode: "at_most_once",
        },
        async () => undefined,
      ),
    ).resolves.toEqual({ status: "sent" });

    await expect(
      db.notificationAttempt.findUnique({ where: { eventKey } }),
    ).resolves.toMatchObject({ status: "sent", attemptCount: 1 });
  });
});
