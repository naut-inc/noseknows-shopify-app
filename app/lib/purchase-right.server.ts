/**
 * Purchase right metafield helper for lottery winners.
 * Generates JSON data to be stored in the nkf.purchase_right metafield.
 */

/** Purchase right data stored in customer metafield */
export interface PurchaseRight {
  drop_id: string;
  entitlement_id?: string;
  expires_at: string;
  /** Store-local calendar date used as a trusted coarse checkout guard. */
  expires_on?: string;
  quota: number;
}

export const PURCHASE_RIGHT_HOURS = 24;

/**
 * Create a purchase right JSON string for a metafield value.
 *
 * @param dropId - Product GID for the lottery drop
 * @param hoursValid - Hours until purchase right expires (default: 24)
 * @returns JSON string of PurchaseRight
 */
export function createPurchaseRight(
  dropId: string,
  hoursValid = PURCHASE_RIGHT_HOURS,
  now = new Date(),
): string {
  const expiresAt = new Date(now);
  expiresAt.setHours(expiresAt.getHours() + hoursValid);
  return createPurchaseRightForExpiry(dropId, expiresAt);
}

/** Create a stable purchase right for retryable cross-system writes. */
export function createPurchaseRightForExpiry(
  dropId: string,
  expiresAt: Date,
  entitlementId?: string,
): string {
  const timeZone = process.env.SHOP_TIME_ZONE ?? "Asia/Tokyo";
  const right: PurchaseRight = {
    drop_id: dropId,
    ...(entitlementId ? { entitlement_id: entitlementId } : {}),
    expires_at: expiresAt.toISOString(),
    expires_on: new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(expiresAt),
    quota: 1,
  };
  return JSON.stringify(right);
}

function isPurchaseRight(value: unknown): value is PurchaseRight {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PurchaseRight>;
  return (
    typeof candidate.drop_id === "string" &&
    typeof candidate.expires_at === "string" &&
    typeof candidate.quota === "number" &&
    Number.isInteger(candidate.quota) &&
    candidate.quota > 0
  );
}

/** Parse both the legacy single object and the current array representation. */
export function parsePurchaseRights(
  value: string | null | undefined,
): PurchaseRight[] {
  if (!value || value.trim() === "" || value === "null") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    const values = Array.isArray(parsed) ? parsed : [parsed];
    return values.filter(isPurchaseRight).map((right) => {
      if (typeof right.expires_on === "string") return right;
      const expiresAt = new Date(right.expires_at);
      const timeZone = process.env.SHOP_TIME_ZONE ?? "Asia/Tokyo";
      return {
        ...right,
        expires_on: Number.isNaN(expiresAt.getTime())
          ? right.expires_at.slice(0, 10)
          : new Intl.DateTimeFormat("en-CA", {
              timeZone,
              year: "numeric",
              month: "2-digit",
              day: "2-digit",
            }).format(expiresAt),
      };
    });
  } catch {
    return [];
  }
}

/** Keep one stable entitlement per Drop, preferring the latest expiry. */
export function serializePurchaseRights(rights: PurchaseRight[]): string {
  const byDrop = new Map<string, PurchaseRight>();
  for (const right of rights) {
    const current = byDrop.get(right.drop_id);
    if (!current || current.expires_at < right.expires_at) {
      byDrop.set(right.drop_id, right);
    }
  }
  return JSON.stringify([...byDrop.values()]);
}
