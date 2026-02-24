/**
 * Purchase right metafield helper for lottery winners.
 * Generates JSON data to be stored in the nkf.purchase_right metafield.
 */

/** Purchase right data stored in customer metafield */
export interface PurchaseRight {
  drop_id: string;
  expires_at: string;
  quota: number;
}

/**
 * Create a purchase right JSON string for a metafield value.
 *
 * @param dropId - Product GID for the lottery drop
 * @param hoursValid - Hours until purchase right expires (default: 24)
 * @returns JSON string of PurchaseRight
 */
export function createPurchaseRight(dropId: string, hoursValid = 24): string {
  const expiresAt = new Date();
  expiresAt.setHours(expiresAt.getHours() + hoursValid);
  const right: PurchaseRight = {
    drop_id: dropId,
    expires_at: expiresAt.toISOString(),
    quota: 1,
  };
  return JSON.stringify(right);
}
