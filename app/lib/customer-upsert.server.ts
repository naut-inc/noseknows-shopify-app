/**
 * Customer upsert operations for lottery apply flow.
 * Uses Shopify Admin GraphQL API to manage customer data and metafields.
 */

import type { AdminGraphQL, LotteryApplyRecord } from "./types.server";
import { shopifyGraphql, throwOnUserErrors } from "./shopify-graphql.server";

export type { LotteryApplyRecord };

/** Minimal customer data returned from GraphQL queries */
export interface CustomerData {
  id: string;
  defaultEmailAddress: {
    emailAddress: string;
  } | null;
  tags: string[];
  metafield: {
    value: string;
  } | null;
  permanentBan: {
    value: string;
  } | null;
  weight: {
    value: string;
  } | null;
  penaltyUntil: {
    value: string;
  } | null;
}

/**
 * Find a customer by email address using Admin GraphQL API.
 *
 * @param admin - Shopify Admin GraphQL client
 * @param email - Customer email address
 * @returns Customer data or null if not found
 */
export async function findCustomerByEmail(
  admin: AdminGraphQL,
  email: string,
): Promise<CustomerData | null> {
  const data = await shopifyGraphql<{
    customerByIdentifier: CustomerData | null;
  }>(
    admin,
    `#graphql
      query customerByEmail($identifier: CustomerIdentifierInput!) {
        customerByIdentifier(identifier: $identifier) {
          id
          defaultEmailAddress {
            emailAddress
          }
          tags
          metafield(namespace: "nkf", key: "lottery_applies") {
            value
          }
          permanentBan: metafield(namespace: "nkf", key: "permanent_ban") {
            value
          }
          weight: metafield(namespace: "nkf", key: "lottery_weight") {
            value
          }
          penaltyUntil: metafield(namespace: "nkf", key: "penalty_until") {
            value
          }
        }
      }`,
    { identifier: { emailAddress: email } },
  );
  return data.customerByIdentifier;
}

/**
 * Create a new customer with initial metafields.
 * NK_WAITLISTタグの付与と初期weight設定を含む。
 *
 * @param admin - Shopify Admin GraphQL client
 * @param email - Customer email address
 * @param dropId - Product GID for the lottery drop
 * @returns Created customer's GID
 */
export async function createCustomer(
  admin: AdminGraphQL,
  email: string,
  dropId: string,
): Promise<string> {
  const now = new Date().toISOString();
  const initialApplies: LotteryApplyRecord[] = [
    { drop_id: dropId, applied_at: now, status: "pending" },
  ];

  const data = await shopifyGraphql<{
    customerCreate: {
      customer: { id: string } | null;
      userErrors: Array<{ field?: string[]; message?: string }>;
    };
  }>(
    admin,
    `#graphql
      mutation customerCreate($input: CustomerInput!) {
        customerCreate(input: $input) {
          customer {
            id
          }
          userErrors {
            field
            message
          }
        }
      }`,
    {
      input: {
        email,
        tags: ["NK_APPLY"],
        metafields: [
          {
            namespace: "nkf",
            key: "lottery_applies",
            value: JSON.stringify(initialApplies),
            type: "json",
          },
          {
            namespace: "nkf",
            key: "lottery_weight",
            value: "1",
            type: "number_integer",
          },
        ],
      },
    },
  );
  throwOnUserErrors("customerCreate", data.customerCreate.userErrors);
  if (!data.customerCreate.customer) {
    throw new Error("customerCreate returned no customer");
  }
  return data.customerCreate.customer.id;
}

/** Set an exact weight target so retries cannot double-increment it. */
export async function setWeight(
  admin: AdminGraphQL,
  customerId: string,
  targetWeight: number,
): Promise<void> {
  const data = await shopifyGraphql<{
    metafieldsSet: {
      userErrors: Array<{ field?: string[]; message?: string }>;
    };
  }>(
    admin,
    `#graphql
      mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          metafields {
            id
          }
          userErrors {
            field
            message
          }
        }
      }`,
    {
      metafields: [
        {
          ownerId: customerId,
          namespace: "nkf",
          key: "lottery_weight",
          value: String(targetWeight),
          type: "number_integer",
        },
      ],
    },
  );
  throwOnUserErrors("metafieldsSet(weight)", data.metafieldsSet.userErrors);
}
