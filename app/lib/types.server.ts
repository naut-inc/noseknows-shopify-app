/**
 * Shared type definitions for the NOSE KNOWS lottery system.
 */

/**
 * Shopify Admin GraphQL API client interface.
 * Returned from authenticate.public.appProxy() or unauthenticated.admin().
 */
export interface AdminGraphQL {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
}

/** Shopify customer account state */
export type CustomerState = "DISABLED" | "ENABLED" | "INVITED" | "DECLINED";

/** Single lottery apply record stored in customer metafield */
export interface LotteryApplyRecord {
  drop_id: string;
  applied_at: string;
  status: string;
}
