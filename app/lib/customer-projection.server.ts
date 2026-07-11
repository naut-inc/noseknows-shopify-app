import type { PrismaClient } from "@prisma/client";
import type { AdminGraphQL, LotteryApplyRecord } from "./types.server";
import {
  createPurchaseRightForExpiry,
  parsePurchaseRights,
  serializePurchaseRights,
  type PurchaseRight,
} from "./purchase-right.server";
import {
  shopifyGraphql,
  throwOnUserErrors,
} from "./shopify-graphql.server";

const PROJECTION_QUERY = `#graphql
  query customerProjectionDigests($id: ID!) {
    customer(id: $id) {
      id
      applies: metafield(namespace: "nkf", key: "lottery_applies") {
        compareDigest
      }
      rights: metafield(namespace: "nkf", key: "purchase_right") {
        value
        compareDigest
      }
    }
  }
`;

const PROJECTION_MUTATION = `#graphql
  mutation syncCustomerLotteryProjection($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      userErrors { field message code }
    }
  }
`;

function publicStatus(status: string): string {
  if (["applying", "application_processing"].includes(status)) return "pending";
  if (status === "winner_processing") return "won";
  if (status === "loser_processing") return "lost";
  if (status === "expiring") return "expired";
  if (status === "purchase_processing") return "purchased";
  if (status === "backfill_revocation_pending") return "lost";
  return status;
}

/**
 * Project DB-owned lottery state to Shopify with optimistic concurrency.
 * A retry rebuilds the complete projection, so concurrent Drop updates converge.
 */
export async function syncCustomerLotteryProjection(
  admin: AdminGraphQL,
  db: PrismaClient,
  shopifyCustomerId: string,
  now = new Date(),
): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const [rows, customerData] = await Promise.all([
      db.lotteryApply.findMany({
        where: { shopifyCustomerId },
        orderBy: { appliedAt: "asc" },
      }),
      shopifyGraphql<{
        customer: {
          id: string;
          applies: { compareDigest: string } | null;
          rights: { value: string; compareDigest: string } | null;
        } | null;
      }>(admin, PROJECTION_QUERY, { id: shopifyCustomerId }),
    ]);

    if (!customerData.customer) {
      throw new Error(`Shopify customer ${shopifyCustomerId} not found`);
    }

    const applies: LotteryApplyRecord[] = rows.map((row) => ({
      drop_id: row.dropId,
      applied_at: row.appliedAt.toISOString(),
      status: publicStatus(row.status),
    }));

    const activeRights: PurchaseRight[] = rows.flatMap((row) => {
      if (
        !["winner_processing", "won"].includes(row.status) ||
        !row.purchaseExpiresAt ||
        row.purchaseExpiresAt <= now
      ) {
        return [];
      }
      return parsePurchaseRights(
        createPurchaseRightForExpiry(row.dropId, row.purchaseExpiresAt, row.id),
      );
    });

    // Preserve a valid legacy right during rolling deployment if its DB row has
    // not been backfilled yet. DB-backed rows still win per Drop.
    const legacyRights = parsePurchaseRights(customerData.customer.rights?.value);
    // During rolling migration a legacy `won` row may not yet have its exact
    // DB expiry. Preserve that Shopify right until the migration job records
    // purchaseExpiresAt; otherwise the first unrelated projection deletes it.
    const authoritativeDrops = new Set(
      rows
        .filter(
          (row) =>
            row.purchaseExpiresAt !== null ||
            !["winner_processing", "won"].includes(row.status),
        )
        .map((row) => row.dropId),
    );
    const rights = [
      ...activeRights,
      ...legacyRights.filter(
        (right) =>
          !authoritativeDrops.has(right.drop_id) &&
          new Date(right.expires_at) > now,
      ),
    ];

    try {
      const data = await shopifyGraphql<{
        metafieldsSet: {
          userErrors: Array<{ field?: string[]; message?: string; code?: string }>;
        };
      }>(admin, PROJECTION_MUTATION, {
        metafields: [
          {
            ownerId: shopifyCustomerId,
            namespace: "nkf",
            key: "lottery_applies",
            type: "json",
            value: JSON.stringify(applies),
            compareDigest: customerData.customer.applies?.compareDigest ?? null,
          },
          {
            ownerId: shopifyCustomerId,
            namespace: "nkf",
            key: "purchase_right",
            type: "json",
            value: serializePurchaseRights(rights),
            compareDigest: customerData.customer.rights?.compareDigest ?? null,
          },
        ],
      });
      throwOnUserErrors("syncCustomerLotteryProjection", data.metafieldsSet.userErrors);
      return;
    } catch (error) {
      const message = String(error).toLowerCase();
      if (
        attempt === 3 ||
        (!message.includes("digest") && !message.includes("stale_object"))
      ) {
        throw error;
      }
    }
  }
}
