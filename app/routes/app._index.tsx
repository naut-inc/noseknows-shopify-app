import { useState, useEffect, useMemo } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { Prisma } from "@prisma/client";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { executeDraw } from "../lib/lottery-draw.server";
import { executeReconcile } from "../lib/reconcile.server";
import db from "../db.server";

const MAX_QUOTA = 1000;
const HISTORY_LIMIT = 10;

// --- Loader: 商品一覧(+allocation_plan)+最近の抽選履歴 ---
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  // ACTIVE商品のみ、nkf.allocation_plan metafieldも含めて取得
  const response = await admin.graphql(
    `#graphql
      query products {
        products(first: 50, sortKey: CREATED_AT, reverse: true, query: "status:ACTIVE") {
          edges {
            node {
              id
              title
              status
              allocationPlan: metafield(namespace: "nkf", key: "allocation_plan") {
                value
              }
            }
          }
        }
      }`,
  );
  const json = await response.json();
  const products =
    json.data?.products?.edges?.map(
      (e: {
        node: {
          id: string;
          title: string;
          status: string;
          allocationPlan: { value: string } | null;
        };
      }) => ({
        id: e.node.id,
        title: e.node.title,
        status: e.node.status,
        allocationPlan: e.node.allocationPlan?.value ?? null,
      }),
    ) ?? [];

  const recentDraws = await db.lotteryDraw.findMany({
    orderBy: { drawnAt: "desc" },
    take: HISTORY_LIMIT,
  });

  // 抽選履歴のdropIdから商品名を解決
  const drawProductIds = [...new Set(recentDraws.map((d) => d.dropId))];
  const productTitleMap = new Map<string, string>();
  if (drawProductIds.length > 0) {
    const drawProductsResp = await admin.graphql(
      `#graphql
        query nodes($ids: [ID!]!) {
          nodes(ids: $ids) {
            ... on Product {
              id
              title
            }
          }
        }`,
      { variables: { ids: drawProductIds } },
    );
    const drawProductsJson = await drawProductsResp.json();
    const nodes = (drawProductsJson.data?.nodes ?? []) as Array<{
      id?: string;
      title?: string;
    } | null>;
    for (const node of nodes) {
      if (node?.id && node?.title) {
        productTitleMap.set(node.id, node.title);
      }
    }
  }

  const recentDrawsWithTitle = recentDraws.map((d) => ({
    ...d,
    productTitle: productTitleMap.get(d.dropId) ?? "(不明な商品)",
  }));

  return { products, recentDraws: recentDrawsWithTitle };
};

// --- Action: 抽選実行 or 繰り上げ実行 ---
export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  const formData = await request.formData();
  const intent = formData.get("intent") as string;

  if (intent === "draw") {
    const dropId = formData.get("dropId") as string;
    const quotaStr = formData.get("quota") as string;
    const allocationPlanStr = formData.get("allocationPlan") as string;
    const dayStr = formData.get("day") as string;

    if (!dropId || !dropId.startsWith("gid://shopify/Product/")) {
      return { ok: false, error: "Drop IDを選択してください", intent };
    }

    let drawOptions: { allocationPlan: number[]; day: number } | { quota: number };
    let drawDay = 1;

    if (allocationPlanStr && dayStr) {
      let allocationPlan: number[];
      try {
        allocationPlan = JSON.parse(allocationPlanStr);
      } catch {
        return { ok: false, error: "Allocation PlanのJSON形式が不正です", intent };
      }
      if (
        !Array.isArray(allocationPlan) ||
        allocationPlan.length === 0 ||
        !allocationPlan.every(
          (n) => typeof n === "number" && Number.isInteger(n) && n > 0,
        )
      ) {
        return { ok: false, error: "Allocation Planは正の整数配列で指定してください", intent };
      }
      const day = parseInt(dayStr, 10);
      if (!Number.isInteger(day) || day < 1 || day > allocationPlan.length) {
        return {
          ok: false,
          error: `Dayは1〜${allocationPlan.length}の範囲で指定してください`,
          intent,
        };
      }
      const resolvedQuota = allocationPlan[day - 1];
      if (resolvedQuota > MAX_QUOTA) {
        return { ok: false, error: `枠数は${MAX_QUOTA}以下にしてください`, intent };
      }
      drawDay = day;
      drawOptions = { allocationPlan, day };
    } else {
      const quota = parseInt(quotaStr, 10);
      if (!Number.isInteger(quota) || quota < 1) {
        return { ok: false, error: "枠数を1以上の整数で入力してください", intent };
      }
      if (quota > MAX_QUOTA) {
        return { ok: false, error: `枠数は${MAX_QUOTA}以下にしてください`, intent };
      }
      drawOptions = { quota };
    }

    try {
      const result = await executeDraw(admin, db, dropId, drawOptions);
      return { ok: true, intent, ...result };
    } catch (error) {
      // 冪等性: P2002 = dropId+day既存
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        const existingDraw = await db.lotteryDraw.findUnique({
          where: { dropId_day: { dropId, day: drawDay } },
        });
        return {
          ok: false,
          error: `この商品のDay ${drawDay}は既に抽選済みです（Draw ID: ${existingDraw?.id}）`,
          intent,
          drawId: existingDraw?.id,
        };
      }
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, error: msg, intent };
    }
  }

  if (intent === "reconcile") {
    const dropId = formData.get("dropId") as string;

    if (!dropId || !dropId.startsWith("gid://shopify/Product/")) {
      return { ok: false, error: "Drop IDを選択してください", intent };
    }

    try {
      const result = await executeReconcile(admin, db, dropId);
      return { ok: true, intent, ...result };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, error: msg, intent };
    }
  }

  return { ok: false, error: "不明な操作です" };
};

type Product = {
  id: string;
  title: string;
  status: string;
  allocationPlan: string | null;
};

export default function Index() {
  const { products, recentDraws } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();

  const [productSearch, setProductSearch] = useState("");
  const [selectedProduct, setSelectedProduct] = useState("");
  const [quota, setQuota] = useState("1");
  const [useAllocation, setUseAllocation] = useState(false);
  const [allocationPlan, setAllocationPlan] = useState("[18, 9, 3]");
  const [day, setDay] = useState("1");

  const isLoading =
    ["loading", "submitting"].includes(fetcher.state) &&
    fetcher.formMethod === "POST";

  // 商品検索フィルタ
  const filteredProducts = useMemo(() => {
    if (!productSearch.trim()) return products as Product[];
    const q = productSearch.toLowerCase();
    return (products as Product[]).filter((p) =>
      p.title.toLowerCase().includes(q),
    );
  }, [products, productSearch]);

  // 商品選択時にallocation_plan metafieldを自動入力
  useEffect(() => {
    if (!selectedProduct) return;
    const product = (products as Product[]).find(
      (p) => p.id === selectedProduct,
    );
    if (product?.allocationPlan) {
      setAllocationPlan(product.allocationPlan);
      setUseAllocation(true);
    }
  }, [selectedProduct, products]);

  // Allocation Plan + Day から実枠数を計算（プレビュー用）
  const allocationPreview = useMemo(() => {
    if (!useAllocation) return null;
    try {
      const plan = JSON.parse(allocationPlan);
      if (!Array.isArray(plan) || plan.length === 0) return null;
      const dayNum = parseInt(day, 10);
      if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > plan.length) {
        return { valid: false, message: `Dayは1〜${plan.length}` };
      }
      const resolvedQuota = plan[dayNum - 1];
      return {
        valid: true,
        message: `Day ${dayNum} = ${resolvedQuota}枠（全${plan.length}日: 合計${plan.reduce((a: number, b: number) => a + b, 0)}枠）`,
      };
    } catch {
      return { valid: false, message: "JSONが不正" };
    }
  }, [useAllocation, allocationPlan, day]);

  // Draw成功後にフォームリセット
  useEffect(() => {
    if (!fetcher.data) return;
    const d = fetcher.data as Record<string, unknown>;
    if (d.ok) {
      if (d.intent === "draw") {
        shopify.toast.show(
          `抽選完了: ${d.winnersSelected ?? 0}名当選 / ${d.totalApplicants ?? 0}名応募`,
        );
        // 成功後は商品選択をクリア（誤って再実行を防止）
        setSelectedProduct("");
      } else if (d.intent === "reconcile") {
        shopify.toast.show("繰り上げ処理が完了しました");
      }
    } else if (d.error) {
      shopify.toast.show(String(d.error), { isError: true });
    }
  }, [fetcher.data, shopify]);

  return (
    <s-page heading="NOSE KNOWS Drop管理">
      {/* 抽選実行セクション */}
      <s-section heading="抽選実行">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            Drop商品を選択し、当選枠数を指定して抽選を実行します。
          </s-paragraph>

          {products.length >= 5 && (
            <s-text-field
              label="商品を検索"
              name="productSearch"
              placeholder="商品名で絞り込み..."
              value={productSearch}
              onChange={(e: Event) =>
                setProductSearch((e.target as HTMLInputElement).value)
              }
            />
          )}

          <s-select
            label="Drop商品"
            name="dropId"
            placeholder="商品を選択..."
            value={selectedProduct}
            onChange={(e: Event) =>
              setSelectedProduct((e.target as HTMLSelectElement).value)
            }
          >
            {filteredProducts.map((p) => (
              <s-option key={p.id} value={p.id}>
                {p.title}
                {p.allocationPlan ? " ★allocation_plan設定済" : ""}
              </s-option>
            ))}
          </s-select>

          <s-checkbox
            label="Allocation Plan（日次配分）を使用"
            name="useAllocation"
            checked={useAllocation}
            onChange={(e: Event) =>
              setUseAllocation((e.target as HTMLInputElement).checked)
            }
          />

          {useAllocation ? (
            <s-stack direction="block" gap="base">
              <s-stack direction="inline" gap="base">
                <s-text-field
                  label="Allocation Plan (JSON)"
                  name="allocationPlan"
                  placeholder="[18, 9, 3]"
                  value={allocationPlan}
                  onChange={(e: Event) =>
                    setAllocationPlan((e.target as HTMLInputElement).value)
                  }
                />
                <s-number-field
                  label="Day (何日目か)"
                  name="day"
                  min={1}
                  value={day}
                  onChange={(e: Event) =>
                    setDay((e.target as HTMLInputElement).value)
                  }
                />
              </s-stack>
              {allocationPreview && (
                <s-banner
                  tone={allocationPreview.valid ? "info" : "warning"}
                >
                  {allocationPreview.message}
                </s-banner>
              )}
            </s-stack>
          ) : (
            <s-number-field
              label="当選枠数"
              name="quota"
              min={1}
              max={1000}
              value={quota}
              onChange={(e: Event) =>
                setQuota((e.target as HTMLInputElement).value)
              }
            />
          )}

          <s-button
            variant="primary"
            onClick={() => {
              const product = (products as Product[]).find(
                (p) => p.id === selectedProduct,
              );
              const quotaInfo = useAllocation
                ? `Allocation Plan ${allocationPlan} / Day ${day}`
                : `枠数 ${quota}`;
              const ok = window.confirm(
                `以下の内容で抽選を実行しますか?\n\n商品: ${product?.title}\n${quotaInfo}\n\nこの操作は取り消せません。`,
              );
              if (!ok) return;

              const data: Record<string, string> = {
                intent: "draw",
                dropId: selectedProduct,
              };
              if (useAllocation) {
                data.allocationPlan = allocationPlan;
                data.day = day;
              } else {
                data.quota = quota;
              }
              fetcher.submit(data, { method: "POST" });
            }}
            {...(isLoading ? { loading: true } : {})}
            disabled={!selectedProduct || isLoading}
          >
            {isLoading ? "実行中..." : "抽選を実行"}
          </s-button>
        </s-stack>
      </s-section>

      {/* 繰り上げ実行セクション */}
      <s-section heading="繰り上げ・ペナルティ処理">
        <s-stack direction="block" gap="base">
          <s-paragraph>
            24時間以内に購入しなかった当選者にペナルティを適用し、次点の応募者を繰り上げ当選させます。
          </s-paragraph>

          <s-button
            onClick={() => {
              const product = (products as Product[]).find(
                (p) => p.id === selectedProduct,
              );
              const ok = window.confirm(
                `以下の商品で繰り上げ処理を実行しますか?\n\n商品: ${product?.title}\n\n未購入の当選者にペナルティが適用されます。`,
              );
              if (!ok) return;
              fetcher.submit(
                { intent: "reconcile", dropId: selectedProduct },
                { method: "POST" },
              );
            }}
            {...(isLoading ? { loading: true } : {})}
            disabled={!selectedProduct || isLoading}
          >
            {isLoading ? "実行中..." : "繰り上げ処理を実行"}
          </s-button>
        </s-stack>
      </s-section>

      {/* 処理中ローディング */}
      {isLoading && (
        <s-section heading="処理中">
          <s-stack direction="inline" gap="base" align-items="center">
            <s-spinner accessibility-label="処理中" />
            <s-paragraph>サーバーで処理を実行しています...</s-paragraph>
          </s-stack>
        </s-section>
      )}

      {/* 実行結果 */}
      {!isLoading && fetcher.data && (() => {
        const d = fetcher.data as Record<string, unknown>;
        const isError = !d.ok;
        return (
          <s-section heading={isError ? "エラー" : "実行結果"}>
            {isError ? (
              <s-banner heading="処理に失敗しました" tone="critical">
                {String(d.error ?? "不明なエラー")}
              </s-banner>
            ) : d.intent === "draw" ? (
              <s-stack direction="block" gap="base">
                <s-banner heading="抽選が完了しました" tone="success">
                  {String(d.winnersSelected ?? 0)}名当選 / {String(d.totalApplicants ?? 0)}名応募
                </s-banner>
                <s-stack direction="inline" gap="base">
                  <s-paragraph>
                    <strong>当選: </strong>{String(d.winnersSelected ?? 0)}名
                  </s-paragraph>
                  <s-paragraph>
                    <strong>落選: </strong>{String(d.losersCount ?? 0)}名
                  </s-paragraph>
                  <s-paragraph>
                    <strong>更新失敗: </strong>{String(d.failedUpdates ?? 0)}件
                  </s-paragraph>
                </s-stack>
                <s-stack direction="inline" gap="base">
                  <s-paragraph>
                    <strong>通知送信: </strong>{String(d.notificationsSent ?? 0)}件
                  </s-paragraph>
                  <s-paragraph>
                    <strong>通知失敗: </strong>{String(d.notificationsFailed ?? 0)}件
                  </s-paragraph>
                  <s-paragraph>
                    <strong>通知スキップ: </strong>{String(d.notificationsSkipped ?? 0)}件
                  </s-paragraph>
                </s-stack>
              </s-stack>
            ) : (
              <s-stack direction="block" gap="base">
                <s-banner heading="繰り上げ処理が完了しました" tone="success">
                  期限切れ {String(d.expiredCount ?? 0)}件 / 繰り上げ {String(d.backfilledCount ?? 0)}名
                </s-banner>
                <s-stack direction="inline" gap="base">
                  <s-paragraph>
                    <strong>期限切れ: </strong>{String(d.expiredCount ?? 0)}名
                  </s-paragraph>
                  <s-paragraph>
                    <strong>繰り上げ当選: </strong>{String(d.backfilledCount ?? 0)}名
                  </s-paragraph>
                  <s-paragraph>
                    <strong>通知送信: </strong>{String(d.notificationsSent ?? 0)}件
                  </s-paragraph>
                  <s-paragraph>
                    <strong>エラー: </strong>{String(d.errors ?? 0)}件
                  </s-paragraph>
                </s-stack>
              </s-stack>
            )}
          </s-section>
        );
      })()}

      {/* 最近の抽選履歴 */}
      <s-section slot="aside" heading={`最近の抽選履歴（${recentDraws.length}件）`}>
        {recentDraws.length === 0 ? (
          <s-paragraph>まだ抽選が実行されていません</s-paragraph>
        ) : (
          <s-stack direction="block" gap="base">
            {recentDraws.map((draw) => (
              <s-box
                key={draw.id}
                padding="base"
                borderWidth="base"
                borderRadius="base"
              >
                <s-paragraph>
                  <strong>{draw.productTitle}</strong>
                </s-paragraph>
                <s-paragraph>
                  Day {draw.day} — {draw.status}
                </s-paragraph>
                <s-paragraph>
                  {draw.winnersSelected}/{draw.totalApplicants}名当選 (枠: {draw.quotaRequested})
                </s-paragraph>
                <s-paragraph>
                  {new Date(draw.drawnAt).toLocaleString("ja-JP")}
                </s-paragraph>
              </s-box>
            ))}
          </s-stack>
        )}
      </s-section>

      {/* ヘルプ */}
      <s-section slot="aside" heading="操作ガイド">
        <s-unordered-list>
          <s-list-item>
            商品を選択 → 枠数入力 → 「抽選を実行」
          </s-list-item>
          <s-list-item>
            ★印付き商品はallocation_planが自動入力されます
          </s-list-item>
          <s-list-item>
            抽選の翌日: 「繰り上げ処理を実行」で未購入者にペナルティ + 繰り上げ
          </s-list-item>
          <s-list-item>
            Allocation Planを使う場合はDayを指定（Day 1, 2, 3...）
          </s-list-item>
        </s-unordered-list>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
