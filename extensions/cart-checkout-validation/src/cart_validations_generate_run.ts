// ---------------------------------------------------------------------------
// Types (typegen未使用のため手動定義)
// ---------------------------------------------------------------------------

/**
 * Purchase right metafield JSON structure.
 * Set by Epic 3 lottery draw when a customer wins.
 */
interface PurchaseRight {
  drop_id: string;
  expires_at: string;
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
 * Cart attribute node shape from the input query.
 */
interface AttributeNode {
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
  localization: Localization;
  cart: {
    buyerIdentity: {
      customer: Customer | null;
    };
    currentTimestamp: AttributeNode | null;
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
    expired: "購入権限の有効期限が切れています。",
    wrong_product: "このアイテムはあなたの購入権限の対象外です。",
    quota: "購入可能な数量を超えています。",
  },
  en: {
    no_right:
      "You do not have permission to purchase this item. Only lottery winners can purchase.",
    expired: "Your purchase right has expired.",
    wrong_product: "This item is not covered by your purchase right.",
    quota: "You have exceeded the purchase quantity limit.",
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
 * Returns null if parsing fails or the shape is invalid.
 */
function parsePurchaseRight(raw: string): PurchaseRight | null {
  try {
    const parsed = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof parsed.drop_id === "string" &&
      typeof parsed.expires_at === "string" &&
      typeof parsed.quota === "number" &&
      Number.isInteger(parsed.quota) &&
      parsed.quota > 0
    ) {
      return parsed as PurchaseRight;
    }
    return null;
  } catch {
    return null;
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
 * 4. Expired purchase_right -> block
 * 5. Quota exceeded -> block
 * 6. Product mismatch (drop_id) -> block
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
  const purchaseRight = parsePurchaseRight(purchaseRightRaw);
  if (!purchaseRight) {
    errors.push({
      message: msg(locale, "no_right"),
      target: "$.cart",
    });
    return buildResult(errors);
  }

  // Case 4: 期限切れチェック（cart attributeから現在時刻を取得）
  const nowRaw = input.cart.currentTimestamp?.value;
  // _nk_nowがない場合はフェイルセーフでブロック（改ざん防止）
  if (!nowRaw) {
    errors.push({
      message: msg(locale, "expired"),
      target: "$.cart",
    });
    return buildResult(errors);
  }
  if (purchaseRight.expires_at) {
    // ISO 8601文字列同士の辞書順比較で時系列比較が可能
    if (nowRaw > purchaseRight.expires_at) {
      errors.push({
        message: msg(locale, "expired"),
        target: "$.cart",
      });
      return buildResult(errors);
    }
  }

  // Case 5: 数量チェック（quota超過）
  const totalQuantity = input.cart.lines.reduce(
    (sum: number, line: CartLine) => sum + line.quantity,
    0,
  );
  if (totalQuantity > (purchaseRight.quota ?? 1)) {
    errors.push({
      message: msg(locale, "quota"),
      target: "$.cart",
    });
    return buildResult(errors);
  }

  // Case 6: 商品照合（drop_idとカート内商品の一致チェック）
  const hasWrongProduct = input.cart.lines.some(
    (line) => line.merchandise.product?.id !== purchaseRight.drop_id,
  );
  if (hasWrongProduct) {
    errors.push({
      message: msg(locale, "wrong_product"),
      target: "$.cart",
    });
    return buildResult(errors);
  }

  // 全チェック通過
  return buildResult([]);
}
