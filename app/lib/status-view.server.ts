/**
 * Shared helpers to build the "status view" response used by both
 * `/apps/nk/status` (logged-in Member page) and
 * `/apps/nk/status-link/verify` (public signed URL flow).
 *
 * 両者の状態判定は同じロジックを使うため、ここに集約しておく。
 */

import type { AdminGraphQL, LotteryApplyRecord, PurchaseRight } from "./types.server";
import { parsePurchaseRights } from "./purchase-right.server";
import type { MemberState } from "./customer-state.server";

/** Single notification log entry (stored on customer metafield). */
export interface NotificationLogEntry {
  type: string;
  drop_id: string;
  sent_at: string;
  channels: { email?: string; line?: string };
}

/** Shape of the GraphQL customer response used by status endpoints. */
export interface CustomerStatusResult {
  id: string;
  tags: string[];
  metafield: { value: string } | null;
  fragment: { value: string } | null;
  purchasedDropIds: { value: string } | null;
  purchaseRight: { value: string } | null;
  penaltyUntil: { value: string } | null;
  verified: { value: string } | null;
  lineUserId: { value: string } | null;
  permanentBan: { value: string } | null;
  notificationLog: { value: string } | null;
}

/** Current drop info displayed in the status UI. */
export interface CurrentDropInfo {
  number: number | null;
  title: string;
  handle: string;
}

/**
 * Extract the drop id that should be shown next to the current MemberState.
 * Returns null for states that are not tied to a specific drop.
 */
export function extractRelevantDropId(state: MemberState): string | null {
  switch (state.kind) {
    case "ACTIVE":
    case "EXPIRED":
    case "APPLIED":
    case "PURCHASED":
      return state.dropId;
    default:
      return null;
  }
}

/**
 * Fetch the draw_at / drop_number / title / handle for a product.
 *
 * 失敗時は全て null を返す (呼び出し側で「未取得」として扱えるようにする)。
 */
export async function fetchDropInfo(
  admin: AdminGraphQL,
  productId: string,
): Promise<{ drawAt: string | null; currentDrop: CurrentDropInfo | null }> {
  try {
    const response = await admin.graphql(
      `#graphql
        query productDropInfo($id: ID!) {
          product(id: $id) {
            title
            handle
            drawAt: metafield(namespace: "nkf", key: "draw_at") { value }
            dropNumber: metafield(namespace: "nkf", key: "drop_number") { value }
          }
        }`,
      { variables: { id: productId } },
    );
    const json = await response.json();
    const product = json.data?.product;
    if (!product) return { drawAt: null, currentDrop: null };
    const drawAt: string | null = product.drawAt?.value ?? null;
    const title: string = product.title ?? "";
    const handle: string = product.handle ?? "";
    const numStr: string | undefined = product.dropNumber?.value;
    const parsedNumber = numStr ? parseInt(numStr, 10) : NaN;
    const number = Number.isNaN(parsedNumber) ? null : parsedNumber;
    return {
      drawAt,
      currentDrop: title ? { number, title, handle } : null,
    };
  } catch {
    return { drawAt: null, currentDrop: null };
  }
}

/** A single entry in the customer's purchase history. */
export interface PurchaseHistoryEntry {
  drop_id: string;
  number: number | null;
  title: string;
  handle: string;
  /** featured image URL (medium size) for compact display in member page */
  image: string | null;
}

/**
 * Fetch product info (title, handle, drop_number, featured image) for the
 * customer's full list of purchased drops, in one bulk GraphQL query.
 *
 * Returns the entries in the same order as `productIds`, skipping any
 * product that no longer exists. Member ページの購入履歴セクション用 (fb #8)。
 */
export async function fetchPurchaseHistory(
  admin: AdminGraphQL,
  productIds: string[],
): Promise<PurchaseHistoryEntry[]> {
  if (productIds.length === 0) return [];
  try {
    const response = await admin.graphql(
      `#graphql
        query purchaseHistory($ids: [ID!]!) {
          nodes(ids: $ids) {
            __typename
            ... on Product {
              id
              title
              handle
              dropNumber: metafield(namespace: "nkf", key: "drop_number") { value }
              featuredImage { url(transform: { maxWidth: 400, maxHeight: 400 }) }
            }
          }
        }`,
      { variables: { ids: productIds } },
    );
    const json = await response.json();
    const nodes: Array<{
      __typename: string;
      id?: string;
      title?: string;
      handle?: string;
      dropNumber?: { value: string } | null;
      featuredImage?: { url: string } | null;
    }> = json.data?.nodes ?? [];

    const entries: PurchaseHistoryEntry[] = [];
    for (const node of nodes) {
      if (!node || node.__typename !== "Product" || !node.id) continue;
      const numStr = node.dropNumber?.value;
      const parsed = numStr ? parseInt(numStr, 10) : NaN;
      entries.push({
        drop_id: node.id,
        number: Number.isNaN(parsed) ? null : parsed,
        title: node.title ?? "",
        handle: node.handle ?? "",
        image: node.featuredImage?.url ?? null,
      });
    }
    return entries;
  } catch {
    return [];
  }
}

/** Parsed metafields, ready to feed into `determineMemberState`. */
export interface ParsedCustomerFields {
  tags: string[];
  permanentBan: boolean;
  penaltyUntil: string | null;
  purchasedDropIds: string[];
  purchaseRight: PurchaseRight | null;
  purchaseRights: PurchaseRight[];
  lotteryApplies: LotteryApplyRecord[];
  fragment: string | null;
  verified: boolean;
  hasLine: boolean;
  notificationLog: NotificationLogEntry[];
}

/**
 * Parse the raw GraphQL customer result into a structured object.
 *
 * JSON metafield が壊れていた場合は安全側に倒し、空配列/空オブジェクト扱いとする。
 */
export function parseCustomerFields(
  customer: CustomerStatusResult,
): ParsedCustomerFields {
  let lotteryApplies: LotteryApplyRecord[] = [];
  if (customer.metafield?.value) {
    try {
      const parsed = JSON.parse(customer.metafield.value);
      lotteryApplies = Array.isArray(parsed) ? parsed : [];
    } catch {
      lotteryApplies = [];
    }
  }

  let purchasedDropIds: string[] = [];
  if (customer.purchasedDropIds?.value) {
    try {
      const parsed = JSON.parse(customer.purchasedDropIds.value);
      purchasedDropIds = Array.isArray(parsed) ? parsed : [];
    } catch {
      purchasedDropIds = [];
    }
  }

  const rights = parsePurchaseRights(customer.purchaseRight?.value).sort(
    (a, b) => a.expires_at.localeCompare(b.expires_at),
  );
  const purchaseRight: PurchaseRight | null =
    rights.find((right) => new Date(right.expires_at) > new Date()) ??
    rights.at(-1) ??
    null;

  let notificationLog: NotificationLogEntry[] = [];
  if (customer.notificationLog?.value) {
    try {
      const parsed = JSON.parse(customer.notificationLog.value);
      notificationLog = Array.isArray(parsed) ? parsed : [];
    } catch {
      notificationLog = [];
    }
  }

  return {
    tags: customer.tags ?? [],
    permanentBan: customer.permanentBan?.value === "true",
    penaltyUntil: customer.penaltyUntil?.value || null,
    purchasedDropIds,
    purchaseRight,
    purchaseRights: rights,
    lotteryApplies,
    fragment: customer.fragment?.value || null,
    verified: customer.verified?.value === "true",
    hasLine:
      customer.lineUserId?.value != null &&
      customer.lineUserId.value.length > 0,
    notificationLog,
  };
}

/**
 * Mask an email address for display (public / non-authenticated contexts).
 * e.g. "user@example.com" -> "u***@example.com"
 *      "ab@x.co" -> "a***@x.co"
 * Non-email strings are returned as-is.
 */
export function maskEmail(email: string): string {
  if (typeof email !== "string" || email.length === 0) return email;
  const atIdx = email.indexOf("@");
  if (atIdx <= 0) return email;
  const local = email.slice(0, atIdx);
  const domain = email.slice(atIdx);
  const firstChar = local.charAt(0);
  return `${firstChar}***${domain}`;
}
