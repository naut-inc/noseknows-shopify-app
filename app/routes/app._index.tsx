import { useState, useEffect } from "react";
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

// --- Loader: 商品一覧+最近の抽選履歴を取得 ---
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  const response = await admin.graphql(
    `#graphql
      query products {
        products(first: 20, sortKey: CREATED_AT, reverse: true) {
          edges {
            node {
              id
              title
              status
            }
          }
        }
      }`,
  );
  const json = await response.json();
  const products =
    json.data?.products?.edges?.map(
      (e: { node: { id: string; title: string; status: string } }) => e.node,
    ) ?? [];

  const recentDraws = await db.lotteryDraw.findMany({
    orderBy: { drawnAt: "desc" },
    take: 5,
  });

  return { products, recentDraws };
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

    // allocation_plan/day/quotaのバリデーション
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
      // 冪等性: Prisma unique constraint violation = 既に抽選済み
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

export default function Index() {
  const { products, recentDraws } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();

  const [selectedProduct, setSelectedProduct] = useState("");
  const [quota, setQuota] = useState("1");
  const [useAllocation, setUseAllocation] = useState(false);
  const [allocationPlan, setAllocationPlan] = useState("[18, 9, 3]");
  const [day, setDay] = useState("1");

  const isLoading =
    ["loading", "submitting"].includes(fetcher.state) &&
    fetcher.formMethod === "POST";

  useEffect(() => {
    if (!fetcher.data) return;
    const d = fetcher.data as Record<string, unknown>;
    if (d.ok) {
      if (d.intent === "draw") {
        shopify.toast.show(
          `抽選完了: ${d.winnersSelected ?? 0}名当選 / ${d.totalApplicants ?? 0}名応募`,
        );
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

          <s-select
            label="Drop商品"
            name="dropId"
            placeholder="商品を選択..."
            value={selectedProduct}
            onChange={(e: Event) =>
              setSelectedProduct((e.target as HTMLSelectElement).value)
            }
          >
            {products.map(
              (p: { id: string; title: string; status: string }) => (
                <s-option key={p.id} value={p.id}>
                  {p.title} ({p.status})
                </s-option>
              ),
            )}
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
              const product = products.find(
                (p: { id: string }) => p.id === selectedProduct,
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
            disabled={!selectedProduct}
          >
            抽選を実行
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
              const product = products.find(
                (p: { id: string }) => p.id === selectedProduct,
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
            disabled={!selectedProduct}
          >
            繰り上げ処理を実行
          </s-button>
        </s-stack>
      </s-section>

      {/* 実行結果 */}
      {fetcher.data && (
        <s-section heading="実行結果">
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
          >
            <pre style={{ margin: 0, fontSize: "12px", whiteSpace: "pre-wrap" }}>
              <code>{JSON.stringify(fetcher.data, null, 2)}</code>
            </pre>
          </s-box>
        </s-section>
      )}

      {/* 最近の抽選履歴 */}
      <s-section slot="aside" heading="最近の抽選履歴">
        {recentDraws.length === 0 ? (
          <s-paragraph>まだ抽選が実行されていません</s-paragraph>
        ) : (
          <s-stack direction="block" gap="base">
            {recentDraws.map(
              (draw) => (
                <s-box
                  key={draw.id}
                  padding="base"
                  borderWidth="base"
                  borderRadius="base"
                >
                  <s-paragraph>
                    <strong>Day {draw.day} — {draw.status}</strong>
                  </s-paragraph>
                  <s-paragraph>
                    {draw.winnersSelected}/{draw.totalApplicants}名当選
                    (枠: {draw.quotaRequested})
                  </s-paragraph>
                  <s-paragraph>
                    {new Date(draw.drawnAt).toLocaleString("ja-JP")}
                  </s-paragraph>
                </s-box>
              ),
            )}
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
