/**
 * Customer upsert operations for lottery apply flow.
 * Uses Shopify Admin GraphQL API to manage customer data and metafields.
 */

// Shopify Admin GraphQL APIのadminオブジェクトの型
// authenticate.public.appProxy()から返されるadmin
interface AdminGraphQL {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
}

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
}

/** Single lottery apply record stored in metafield */
export interface LotteryApplyRecord {
  drop_id: string;
  applied_at: string;
  status: string;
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
  const response = await admin.graphql(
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
        }
      }`,
    {
      variables: {
        identifier: { emailAddress: email },
      },
    },
  );

  const json = await response.json();
  const customer = json.data?.customerByIdentifier;
  return customer ?? null;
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

  const response = await admin.graphql(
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
      variables: {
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
    },
  );

  const json = await response.json();
  const result = json.data?.customerCreate;

  if (result?.userErrors?.length > 0) {
    const errorMsg = result.userErrors
      .map((e: { field: string[]; message: string }) => e.message)
      .join(", ");
    throw new Error(`Customer creation failed: ${errorMsg}`);
  }

  return result!.customer!.id;
}

/**
 * Add a lottery apply record to customer's metafield.
 * 既存のlottery_appliesメタフィールドに新しい応募を追加。
 *
 * @param admin - Shopify Admin GraphQL client
 * @param customerId - Shopify customer GID
 * @param dropId - Product GID for the lottery drop
 * @param existingApplies - Current array of apply records
 */
export async function addApplyRecord(
  admin: AdminGraphQL,
  customerId: string,
  dropId: string,
  existingApplies: LotteryApplyRecord[],
): Promise<void> {
  const now = new Date().toISOString();
  const updatedApplies: LotteryApplyRecord[] = [
    ...existingApplies,
    { drop_id: dropId, applied_at: now, status: "pending" },
  ];

  const response = await admin.graphql(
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
      variables: {
        metafields: [
          {
            ownerId: customerId,
            namespace: "nkf",
            key: "lottery_applies",
            value: JSON.stringify(updatedApplies),
            type: "json",
          },
        ],
      },
    },
  );

  const json = await response.json();
  const result = json.data?.metafieldsSet;

  if (result?.userErrors?.length > 0) {
    const errorMsg = result.userErrors
      .map((e: { field: string[]; message: string }) => e.message)
      .join(", ");
    throw new Error(`Failed to update lottery_applies: ${errorMsg}`);
  }
}

/**
 * Increment the customer's weight score.
 * 初回応募時にweight +1する。
 *
 * @param admin - Shopify Admin GraphQL client
 * @param customerId - Shopify customer GID
 * @param currentWeight - Current weight value
 */
export async function incrementWeight(
  admin: AdminGraphQL,
  customerId: string,
  currentWeight: number,
): Promise<void> {
  const response = await admin.graphql(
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
      variables: {
        metafields: [
          {
            ownerId: customerId,
            namespace: "nkf",
            key: "lottery_weight",
            value: String(currentWeight + 1),
            type: "number_integer",
          },
        ],
      },
    },
  );

  const json = await response.json();
  const result = json.data?.metafieldsSet;

  if (result?.userErrors?.length > 0) {
    const errorMsg = result.userErrors
      .map((e: { field: string[]; message: string }) => e.message)
      .join(", ");
    throw new Error(`Failed to increment weight: ${errorMsg}`);
  }
}
