import { describe, it, expect } from "vitest";
import {
  cartValidationsGenerateRun,
  type CartValidationsGenerateRunInput,
  type CartValidationsGenerateRunResult,
} from "../../extensions/cart-checkout-validation/src/cart_validations_generate_run";

// ---------------------------------------------------------------------------
// Test Helpers
// ---------------------------------------------------------------------------

/**
 * Create a mock cart line item.
 */
function mockLine(
  quantity = 1,
  productId = "gid://shopify/Product/1",
): CartValidationsGenerateRunInput["cart"]["lines"][number] {
  return {
    quantity,
    merchandise: {
      __typename: "ProductVariant",
      id: "gid://shopify/ProductVariant/1",
      product: {
        id: productId,
      },
    },
  };
}

/**
 * Build a CartValidationsGenerateRunInput object with sensible defaults.
 * Override individual fields as needed.
 */
function createInput(
  overrides: {
    customer?: CartValidationsGenerateRunInput["cart"]["buyerIdentity"]["customer"];
    lines?: CartValidationsGenerateRunInput["cart"]["lines"];
    locale?: string;
    shopDate?: string;
  } = {},
): CartValidationsGenerateRunInput {
  return {
    shop: { localTime: { date: overrides.shopDate ?? "2026-02-25" } },
    localization: {
      language: {
        isoCode: overrides.locale ?? "EN",
      },
    },
    cart: {
      buyerIdentity: {
        customer: overrides.customer === undefined ? null : overrides.customer,
      },
      lines: overrides.lines ?? [],
    },
  };
}

/**
 * Convenience: extract the first error message from a blocked result.
 */
function firstErrorMessage(result: CartValidationsGenerateRunResult): string | undefined {
  return result.operations[0]?.validationAdd?.errors[0]?.message;
}

/**
 * Valid purchase right JSON for reuse in tests.
 */
function validPurchaseRightJson(overrides: {
  drop_id?: string;
  expires_at?: string;
  quota?: number;
} = {}): string {
  return JSON.stringify({
    drop_id: overrides.drop_id ?? "gid://shopify/Product/1",
    expires_at: overrides.expires_at ?? "2026-02-26T00:00:00.000Z",
    expires_on: "2026-02-26",
    quota: overrides.quota ?? 1,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Cart Validation Function", () => {
  // Case 1: ゲストチェックアウト（未ログイン）
  it("blocks guest checkout (no customer)", () => {
    const input = createInput({
      customer: null,
      lines: [mockLine()],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(result.operations[0].validationAdd.errors).toHaveLength(1);
    expect(result.operations[0].validationAdd.errors[0].target).toBe("$.cart");
    expect(firstErrorMessage(result)).toContain("permission");
  });

  // Case 2: purchase_rightなし
  it("blocks customer without purchase_right metafield", () => {
    const input = createInput({
      customer: { purchaseRight: null, numberOfOrders: 0 },
      lines: [mockLine()],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(result.operations[0].validationAdd.errors[0].target).toBe("$.cart");
    expect(firstErrorMessage(result)).toContain("permission");
  });

  // Case 3: 不正なJSON
  it("blocks customer with invalid purchase_right JSON", () => {
    const input = createInput({
      customer: {
        purchaseRight: { value: "not-valid-json" },
        numberOfOrders: 0,
      },
      lines: [mockLine()],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("permission");
  });

  // Case 3b: 不完全なJSONオブジェクト（必須フィールド不足）
  it("blocks customer with incomplete purchase_right JSON (missing drop_id)", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: JSON.stringify({ expires_at: "2026-02-26T00:00:00.000Z", quota: 1 }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine()],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("permission");
  });

  // Case 4: quota超過
  it("blocks customer exceeding quota", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: validPurchaseRightJson({ quota: 1 }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine(), mockLine()], // 2個 > quota 1
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("quantity limit");
  });

  // Case 5b: quota超過（quantityが複数の場合）
  it("blocks customer when single line quantity exceeds quota", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: validPurchaseRightJson({ quota: 2 }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine(3)], // 1行で3個 > quota 2
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("quantity limit");
  });

  // Case 6: 有効な購入権 -> 通過
  it("allows customer with valid purchase_right", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: validPurchaseRightJson(),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine()],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(0);
  });

  it("blocks an expired right using Shopify's trusted local date", () => {
    const input = createInput({
      shopDate: "2026-02-27",
      customer: {
        purchaseRight: { value: validPurchaseRightJson() },
        numberOfOrders: 0,
      },
      lines: [mockLine()],
    });

    expect(firstErrorMessage(cartValidationsGenerateRun(input))).toContain(
      "expired",
    );
  });

  it("does not expire a legacy UTC right early before server rotation", () => {
    const input = createInput({
      shopDate: "2026-07-12",
      customer: {
        numberOfOrders: 0,
        purchaseRight: {
          value: JSON.stringify({
            drop_id: "gid://shopify/Product/1",
            expires_at: "2026-07-11T16:00:00.000Z",
            quota: 1,
          }),
        },
      },
      lines: [mockLine()],
    });

    expect(cartValidationsGenerateRun(input).operations).toEqual([]);
  });

  it("preserves independent rights for two Drops but rejects a mixed order", () => {
    const rights = [
      JSON.parse(validPurchaseRightJson({ drop_id: "gid://shopify/Product/1" })),
      JSON.parse(validPurchaseRightJson({ drop_id: "gid://shopify/Product/2" })),
    ];
    const customer = {
      purchaseRight: { value: JSON.stringify(rights) },
      numberOfOrders: 0,
    };

    expect(
      cartValidationsGenerateRun(
        createInput({ customer, lines: [mockLine(1, rights[1].drop_id)] }),
      ).operations,
    ).toHaveLength(0);
    expect(
      firstErrorMessage(
        cartValidationsGenerateRun(
          createInput({
            customer,
            lines: [mockLine(1, rights[0].drop_id), mockLine(1, rights[1].drop_id)],
          }),
        ),
      ),
    ).toContain("covered");
  });

  // Case 6b: quota内の複数アイテム -> 通過
  it("allows customer with quantity within quota", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: validPurchaseRightJson({ quota: 3 }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine(2), mockLine(1)], // 合計3 = quota 3
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(0);
  });

  // Case 7: カートが空
  it("allows empty cart (no validation needed)", () => {
    const input = createInput({
      customer: null,
      lines: [],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(0);
  });

  // Case 8b: ログイン済みでカートが空
  it("allows empty cart even for logged-in customer without purchase_right", () => {
    const input = createInput({
      customer: { purchaseRight: null, numberOfOrders: 0 },
      lines: [],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(0);
  });

  // Case 9: ローカライズ（日本語）
  it("returns Japanese error message for ja locale", () => {
    const input = createInput({
      customer: null,
      lines: [mockLine()],
      locale: "JA",
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("購入権限");
  });

  // Case 8b: ローカライズ（日本語 - quota超過）
  it("returns Japanese quota message for ja locale", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: validPurchaseRightJson({ quota: 1 }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine(), mockLine()],
      locale: "JA",
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("数量");
  });

  // Case 9d: 未知のロケール -> 英語フォールバック
  it("falls back to English for unknown locale", () => {
    const input = createInput({
      customer: null,
      lines: [mockLine()],
      locale: "FR",
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("permission");
  });

  // quotaが未設定の場合 -> parsePurchaseRightがnullを返すためブロック
  it("blocks when quota is missing from purchase_right", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: JSON.stringify({
            drop_id: "gid://shopify/Product/1",
            expires_at: "2026-02-26T00:00:00.000Z",
            // quotaフィールドなし
          }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine()],
    });
    const result = cartValidationsGenerateRun(input);

    // quota型検証に失敗 -> parsePurchaseRight null -> no_right
    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("permission");
  });

  // quotaが文字列の場合 -> 型検証でブロック
  it("blocks when quota is a string", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: JSON.stringify({
            drop_id: "gid://shopify/Product/1",
            expires_at: "2026-02-26T00:00:00.000Z",
            quota: "1",
          }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine()],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("permission");
  });

  // quotaがnullの場合 -> 型検証でブロック
  it("blocks when quota is null", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: JSON.stringify({
            drop_id: "gid://shopify/Product/1",
            expires_at: "2026-02-26T00:00:00.000Z",
            quota: null,
          }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine()],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("permission");
  });

  // quotaが負数の場合 -> 型検証でブロック
  it("blocks when quota is negative", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: JSON.stringify({
            drop_id: "gid://shopify/Product/1",
            expires_at: "2026-02-26T00:00:00.000Z",
            quota: -1,
          }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine()],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("permission");
  });

  // quotaが小数の場合 -> 型検証でブロック
  it("blocks when quota is a float", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: JSON.stringify({
            drop_id: "gid://shopify/Product/1",
            expires_at: "2026-02-26T00:00:00.000Z",
            quota: 1.5,
          }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine()],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("permission");
  });

  // Case 10: drop_id照合 - 正しいdrop_idの商品 -> 通過
  it("allows cart with matching drop_id product", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: validPurchaseRightJson({
            drop_id: "gid://shopify/Product/42",
          }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine(1, "gid://shopify/Product/42")],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(0);
  });

  // Case 10b: drop_id照合 - 異なるdrop_idの商品 -> ブロック
  it("blocks cart with wrong drop_id product", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: validPurchaseRightJson({
            drop_id: "gid://shopify/Product/42",
          }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine(1, "gid://shopify/Product/99")],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("not covered");
  });

  // Case 10c: drop_id照合 - 混在（正しい + 異なる） -> ブロック
  it("blocks cart with mixed drop_id products", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: validPurchaseRightJson({
            drop_id: "gid://shopify/Product/42",
            quota: 3,
          }),
        },
        numberOfOrders: 0,
      },
      lines: [
        mockLine(1, "gid://shopify/Product/42"),
        mockLine(1, "gid://shopify/Product/99"),
      ],
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("not covered");
  });

  // Case 10d: drop_id照合 - 日本語ローカライズ
  it("returns Japanese wrong_product message for ja locale", () => {
    const input = createInput({
      customer: {
        purchaseRight: {
          value: validPurchaseRightJson({
            drop_id: "gid://shopify/Product/42",
          }),
        },
        numberOfOrders: 0,
      },
      lines: [mockLine(1, "gid://shopify/Product/99")],
      locale: "JA",
    });
    const result = cartValidationsGenerateRun(input);

    expect(result.operations).toHaveLength(1);
    expect(firstErrorMessage(result)).toContain("対象外");
  });
});
