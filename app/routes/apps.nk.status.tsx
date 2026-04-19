import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import {
  determineMemberState,
  type MemberState,
} from "../lib/customer-state.server";
import type {
  AdminGraphQL,
  LotteryApplyRecord,
  PurchaseRight,
} from "../lib/types.server";

/** JSON response helper */
function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** Notification log entry */
interface NotificationLogEntry {
  type: string;
  drop_id: string;
  sent_at: string;
  channels: { email?: string; line?: string };
}

/** Shape of the GraphQL customer response */
interface CustomerStatusResult {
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

/** 状態に応じた関連Drop IDを取得 */
function extractRelevantDropId(state: MemberState): string | null {
  switch (state.kind) {
    case "ACTIVE":
    case "WON":
    case "APPLIED":
    case "PURCHASED":
      return state.dropId;
    default:
      return null;
  }
}

/** Current drop info for member page header + action button */
interface CurrentDropInfo {
  number: number | null;
  title: string;
  handle: string;
}

/** Drop商品の draw_at / drop_number / title / handle を取得 */
async function fetchDropInfo(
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

/**
 * GET /apps/nk/status
 *
 * Retrieve the logged-in customer's lottery status, ownership fragment,
 * purchase rights, penalty info, tags, member state, and notification log.
 * Shopify App Proxy automatically appends logged_in_customer_id as a query parameter.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.public.appProxy(request);

  if (!admin) {
    return jsonResponse({ ok: false, error: "APP_NOT_INSTALLED" });
  }

  const url = new URL(request.url);
  const loggedInCustomerId = url.searchParams.get("logged_in_customer_id");

  // 未ログイン時のデフォルトレスポンス
  const emptyResponse = {
    ok: true as const,
    applies: [] as LotteryApplyRecord[],
    fragment: null,
    purchased_drop_ids: [] as string[],
    purchase_right: null as PurchaseRight | null,
    penalty_until: null as string | null,
    tags: [] as string[],
    verified: false,
    has_line: false,
    state: { kind: "NONE" } as MemberState,
    notification_log: [] as NotificationLogEntry[],
    draw_at: null as string | null,
    current_drop: null as CurrentDropInfo | null,
  };

  if (!loggedInCustomerId) {
    return jsonResponse(emptyResponse);
  }

  try {
    const customerGid = loggedInCustomerId.startsWith("gid://")
      ? loggedInCustomerId
      : `gid://shopify/Customer/${loggedInCustomerId}`;

    const response = await admin.graphql(
      `#graphql
        query customerLotteryStatus($id: ID!) {
          customer(id: $id) {
            id
            tags
            metafield(namespace: "nkf", key: "lottery_applies") { value }
            fragment: metafield(namespace: "nkf", key: "ownership_fragment") { value }
            purchasedDropIds: metafield(namespace: "nkf", key: "purchased_drop_ids") { value }
            purchaseRight: metafield(namespace: "nkf", key: "purchase_right") { value }
            penaltyUntil: metafield(namespace: "nkf", key: "penalty_until") { value }
            verified: metafield(namespace: "nkf", key: "verified") { value }
            lineUserId: metafield(namespace: "nkf", key: "line_user_id") { value }
            permanentBan: metafield(namespace: "nkf", key: "permanent_ban") { value }
            notificationLog: metafield(namespace: "nkf", key: "notification_log") { value }
          }
        }`,
      { variables: { id: customerGid } },
    );

    const json = await response.json();
    const customer = json.data?.customer as CustomerStatusResult | null;

    if (!customer) {
      return jsonResponse(emptyResponse);
    }

    // --- メタフィールドの値をパース ---

    let applies: LotteryApplyRecord[] = [];
    if (customer.metafield?.value) {
      try {
        const parsed = JSON.parse(customer.metafield.value);
        applies = Array.isArray(parsed) ? parsed : [];
      } catch {
        applies = [];
      }
    }

    const fragment: string | null = customer.fragment?.value || null;

    let purchasedDropIds: string[] = [];
    if (customer.purchasedDropIds?.value) {
      try {
        const parsed = JSON.parse(customer.purchasedDropIds.value);
        purchasedDropIds = Array.isArray(parsed) ? parsed : [];
      } catch {
        purchasedDropIds = [];
      }
    }

    let purchaseRight: PurchaseRight | null = null;
    if (
      customer.purchaseRight?.value &&
      customer.purchaseRight.value !== "null"
    ) {
      try {
        purchaseRight = JSON.parse(customer.purchaseRight.value);
      } catch {
        purchaseRight = null;
      }
    }

    const penaltyUntil: string | null = customer.penaltyUntil?.value || null;
    const tags: string[] = customer.tags || [];
    const verified: boolean = customer.verified?.value === "true";
    const hasLine: boolean =
      customer.lineUserId?.value != null &&
      customer.lineUserId.value.length > 0;
    const permanentBan: boolean = customer.permanentBan?.value === "true";

    // notification_log のパース
    let notificationLog: NotificationLogEntry[] = [];
    if (customer.notificationLog?.value) {
      try {
        const parsed = JSON.parse(customer.notificationLog.value);
        notificationLog = Array.isArray(parsed) ? parsed : [];
      } catch {
        notificationLog = [];
      }
    }

    // 状態判定
    const state = determineMemberState({
      tags,
      permanentBan,
      penaltyUntil,
      purchasedDropIds,
      purchaseRight,
      lotteryApplies: applies,
    });

    // 状態に関連する商品の draw_at / drop_number / title を取得
    const relevantDropId = extractRelevantDropId(state);
    const dropInfo = relevantDropId
      ? await fetchDropInfo(admin, relevantDropId)
      : { drawAt: null, currentDrop: null };

    return jsonResponse({
      ok: true,
      applies,
      fragment,
      purchased_drop_ids: purchasedDropIds,
      purchase_right: purchaseRight,
      penalty_until: penaltyUntil,
      tags,
      verified,
      has_line: hasLine,
      state,
      notification_log: notificationLog,
      draw_at: dropInfo.drawAt,
      current_drop: dropInfo.currentDrop,
    });
  } catch (error) {
    console.error("Status query error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" });
  }
};
