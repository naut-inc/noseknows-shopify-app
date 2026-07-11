import { Prisma, type PrismaClient } from "@prisma/client";

/**
 * Establish the DB-owned weight baseline before recording a new additive event.
 * The advisory lock serializes this handoff with paid-order initialization.
 */
export async function initializeCommerceAndRecordWeightEvent(
  db: PrismaClient,
  input: {
    eventKey: string;
    shopifyCustomerId: string;
    delta: number;
    kind: string;
    observedShopifyWeight: number;
    legacyPurchasedDropIds?: string[];
  },
): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.$executeRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${input.shopifyCustomerId}))`,
    );
    let state = await tx.customerCommerceState.findUnique({
      where: { shopifyCustomerId: input.shopifyCustomerId },
    });
    if (!state) {
      const [records, events] = await Promise.all([
        tx.purchaseRecord.findMany({
          where: {
            shopifyCustomerId: input.shopifyCustomerId,
            status: { in: ["processing", "completed"] },
          },
          select: { weightBonus: true },
        }),
        tx.weightEvent.findMany({
          where: { shopifyCustomerId: input.shopifyCustomerId },
          select: { delta: true },
        }),
      ]);
      const knownDelta =
        records.reduce((sum, item) => sum + (item.weightBonus ?? 0), 0) +
        events.reduce((sum, item) => sum + item.delta, 0);
      state = await tx.customerCommerceState.create({
        data: {
          shopifyCustomerId: input.shopifyCustomerId,
          baseWeight: Math.max(0, input.observedShopifyWeight - knownDelta),
          legacyPurchasedDropIds: input.legacyPurchasedDropIds ?? [],
        },
      });
    }
    await tx.weightEvent.upsert({
      where: { eventKey: input.eventKey },
      create: {
        eventKey: input.eventKey,
        shopifyCustomerId: input.shopifyCustomerId,
        delta: input.delta,
        kind: input.kind,
      },
      update: {},
    });
  });
}
