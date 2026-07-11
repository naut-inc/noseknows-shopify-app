// ---------------------------------------------------------------------------
// Types (typegen未使用のため手動定義)
// ---------------------------------------------------------------------------

/**
 * Purchase right metafield JSON structure.
 * Set by Epic 3 lottery draw when a customer wins.
 */
interface PurchaseRight {
  drop_id: string;
  entitlement_id?: string;
  expires_at: string;
  expires_on?: string;
  quota: number;
}

/**
 * Validation error returned by the function.
 */
interface ValidationError {
  message: string;
  target: string;
}

/**
 * Metafield node shape from the input query.
 */
interface MetafieldNode {
  value: string;
}

/**
 * Cart line item from the input query.
 */
interface CartLine {
  quantity: number;
  merchandise: {
    __typename: string;
    id?: string;
    product?: {
      id: string;
    };
  };
}

/**
 * Customer shape from the input query.
 */
interface Customer {
  purchaseRight: MetafieldNode | null;
  numberOfOrders: number;
}

/**
 * Localization shape from the input query.
 */
interface Localization {
  language: {
    isoCode: string;
  };
}

/**
 * Full input shape for the Cart Validation Function.
 */
export interface CartValidationsGenerateRunInput {
  shop: { localTime: { date: string } };
  localization: Localization;
  cart: {
    buyerIdentity: {
      customer: Customer | null;
    };
    lines: CartLine[];
  };
}

/**
 * Function result shape.
 */
export interface CartValidationsGenerateRunResult {
  operations: Array<{
    validationAdd: {
      errors: ValidationError[];
    };
  }>;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const MESSAGES: Record<string, Record<string, string>> = {
  ja: {
    no_right:
      "このアイテムの購入権限がありません。抽選に当選した方のみ購入できます。",
    wrong_product: "このアイテムはあなたの購入権限の対象外です。",
    quota: "購入可能な数量を超えています。",
    expired: "購入期限が終了しています。",
  },
  en: {
    no_right:
      "You do not have permission to purchase this item. Only lottery winners can purchase.",
    wrong_product: "This item is not covered by your purchase right.",
    quota: "You have exceeded the purchase quantity limit.",
    expired: "Your purchase window has expired.",
  },
};

/**
 * Get a localized message by locale and key.
 * Falls back to English if the locale is not supported.
 */
function msg(locale: string, key: string): string {
  return MESSAGES[locale]?.[key] ?? MESSAGES["en"][key];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build the function result from a list of validation errors.
 */
function buildResult(errors: ValidationError[]): CartValidationsGenerateRunResult {
  if (errors.length === 0) {
    return { operations: [] };
  }
  return {
    operations: [
      {
        validationAdd: { errors },
      },
    ],
  };
}

/**
 * Parse and validate the purchase_right metafield JSON.
 * Supports both the legacy single object and the current array format.
 */
function parsePurchaseRights(raw: string): PurchaseRight[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    const values = Array.isArray(parsed) ? parsed : [parsed];
    return values.filter((value): value is PurchaseRight => {
      if (!value || typeof value !== "object") return false;
      const right = value as Partial<PurchaseRight>;
      return (
        typeof right.drop_id === "string" &&
        typeof right.expires_at === "string" &&
        typeof right.quota === "number" &&
        Number.isInteger(right.quota) &&
        right.quota > 0
      );
    });
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Main Function
// ---------------------------------------------------------------------------

/**
 * Cart and Checkout Validation Function.
 * Ensures only lottery winners with valid purchase rights can check out.
 *
 * Validation cases:
 * 1. Guest checkout (no customer) -> block
 * 2. No purchase_right metafield -> block
 * 3. Invalid purchase_right JSON -> block
 * Exact expiry is removed by the authenticated reconcile cron; Shopify's
 * trusted local date provides a fail-safe without browser-controlled time.
 * 4. Quota exceeded -> block
 * 5. Product mismatch (drop_id) -> block
 */
export function cartValidationsGenerateRun(input: CartValidationsGenerateRunInput): CartValidationsGenerateRunResult {
  const locale = input.localization?.language?.isoCode?.toLowerCase() ?? "en";
  const errors: ValidationError[] = [];
  const customer = input.cart.buyerIdentity?.customer;

  // カートが空の場合はバリデーション不要
  if (input.cart.lines.length === 0) {
    return buildResult([]);
  }

  // Case 1: 未ログイン（ゲストチェックアウト）
  if (!customer) {
    errors.push({
      message: msg(locale, "no_right"),
      target: "$.cart",
    });
    return buildResult(errors);
  }

  // Case 2: purchase_right metafieldが存在しない
  const purchaseRightRaw = customer.purchaseRight?.value;
  if (!purchaseRightRaw) {
    errors.push({
      message: msg(locale, "no_right"),
      target: "$.cart",
    });
    return buildResult(errors);
  }

  // Case 3: JSONパース失敗 or 不正なフォーマット
  const purchaseRights = parsePurchaseRights(purchaseRightRaw);
  if (purchaseRights.length === 0) {
    errors.push({
      message: msg(locale, "no_right"),
      target: "$.cart",
    });
    return buildResult(errors);
  }

  // Exact expiry is enforced by the server cron. Shopify's trusted local date
  // is a fail-safe: a stalled cron cannot leave a right valid indefinitely.
  const shopDate = input.shop.localTime.date;
  const unexpiredRights = purchaseRights.filter((right) =>
    right.expires_on ? shopDate <= right.expires_on : true,
  );
  if (unexpiredRights.length === 0) {
    errors.push({
      message: msg(locale, "expired"),
      target: "$.cart",
    });
    return buildResult(errors);
  }

  const productIds = new Set(
    input.cart.lines.map((line) => line.merchandise.product?.id ?? ""),
  );
  if (productIds.size !== 1 || productIds.has("")) {
    errors.push({
      message: msg(locale, "wrong_product"),
      target: "$.cart",
    });
    return buildResult(errors);
  }

  // Case 4: 商品ごとに有効な購入権が必要。
  const hasWrongProduct = input.cart.lines.some(
    (line) =>
      !unexpiredRights.some(
        (right) => right.drop_id === line.merchandise.product?.id,
      ),
  );
  if (hasWrongProduct) {
    errors.push({
      message: msg(locale, "wrong_product"),
      target: "$.cart",
    });
    return buildResult(errors);
  }

  // Case 5: Dropごとにquotaを検証する。
  for (const right of unexpiredRights) {
    const quantity = input.cart.lines
      .filter((line) => line.merchandise.product?.id === right.drop_id)
      .reduce((sum, line) => sum + line.quantity, 0);
    if (quantity > right.quota) {
      errors.push({
        message: msg(locale, "quota"),
        target: "$.cart",
      });
      return buildResult(errors);
    }
  }

  // 全チェック通過
  return buildResult([]);
}
