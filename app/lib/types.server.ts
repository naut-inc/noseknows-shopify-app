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

/** Purchase right JSON stored in nkf.purchase_right metafield */
export interface PurchaseRight {
  drop_id: string;
  expires_at: string;
  quota: number;
}

/** Draw options for executeDraw (supports both direct quota and allocation plan) */
export interface DrawOptions {
  allocationPlan?: number[];
  day?: number;
  quota?: number;
}

/** Penalty information for applicant filtering */
export interface PenaltyInfo {
  penaltyUntil?: string; // ISO 8601
}
