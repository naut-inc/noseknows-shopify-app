import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { checkRateLimit, recordRateLimitHits, RATE_LIMITS } from "../lib/rate-limit.server";
import {
  isValidEmail,
  isDisposableEmail,
  normalizeEmail,
} from "../lib/email-validation.server";
import {
  findCustomerByEmail,
  createCustomer,
  addApplyRecord,
  incrementWeight,
  type LotteryApplyRecord,
} from "../lib/customer-upsert.server";

/** JSON response helper - all responses are HTTP 200 */
function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * POST /apps/nk/apply
 *
 * 抽選応募エンドポイント。
 * Shopify App Proxyを経由してテーマからPOSTされる。
 * 全レスポンスはHTTP 200で返す (ボットにステータスコードのヒントを与えないため)。
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  // 1. Shopify署名検証
  const { admin, session } = await authenticate.public.appProxy(request);

  // adminが利用できない場合 (アプリ未インストール)
  if (!admin) {
    return jsonResponse({ ok: false, error: "APP_NOT_INSTALLED" });
  }

  // 2. リクエストボディをパース
  let body: {
    email?: string;
    drop_id?: string;
    hp_field?: string;
    _t?: number;
  };

  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "INVALID_REQUEST" });
  }

  const { email: rawEmail, drop_id: dropId, hp_field: hpField, _t: timestamp } = body;

  // メール正規化: Gmailエイリアス/ドット除去で重複応募を防止
  const email = rawEmail ? normalizeEmail(rawEmail) : undefined;

  // --- Bot Protection (early return) ---

  // 3a. Honeypot: 隠しフィールドに値がある場合はボットと判断
  // ボットを欺くためにok:trueを返す
  if (hpField) {
    return jsonResponse({ ok: true, status: "applied", message: "APPLY:OK" });
  }

  // 3b. Timestamp: 未送信またはフォーム表示から3秒未満の送信はボット
  // クライアント側はMath.floor(Date.now()/1000)で秒単位を送信
  if (!timestamp) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }
  const elapsedSec = Math.floor(Date.now() / 1000) - timestamp;
  if (elapsedSec < 3) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }

  // 3c. 使い捨てメールチェック
  if (email && isDisposableEmail(email)) {
    return jsonResponse({ ok: false, error: "INVALID_EMAIL" });
  }

  // 3d. レートリミット (チェックのみ、カウンターは後で更新)
  // 全チェック通過後にrecordRateLimitHitsでインクリメントする
  const clientIp =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("cf-connecting-ip") ||
    "unknown";

  const ipKey = `ip:${clientIp}`;
  const ipAllowed = await checkRateLimit(
    db,
    ipKey,
    RATE_LIMITS.IP.maxCount,
    RATE_LIMITS.IP.windowMs,
  );
  if (!ipAllowed) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }

  // 3e. レートリミット (Emailベース、チェックのみ)
  // 既にnormalizeEmailで小文字化済み
  const emailKey = email ? `email:${email}` : null;
  if (emailKey) {
    const emailAllowed = await checkRateLimit(
      db,
      emailKey,
      RATE_LIMITS.EMAIL.maxCount,
      RATE_LIMITS.EMAIL.windowMs,
    );
    if (!emailAllowed) {
      return jsonResponse({ ok: false, error: "RATE_LIMITED" });
    }
  }

  // --- Validation ---

  // 4. メールフォーマット検証
  if (!email || !isValidEmail(email)) {
    return jsonResponse({ ok: false, error: "INVALID_EMAIL" });
  }

  // 5. Drop ID検証 (GID形式チェック + 商品が存在するか)
  if (!dropId || !/^gid:\/\/shopify\/Product\/\d+$/.test(dropId)) {
    return jsonResponse({ ok: false, error: "INVALID_DROP" });
  }

  try {
    const productResponse = await admin.graphql(
      `#graphql
        query productById($id: ID!) {
          product(id: $id) {
            id
            status
            drawAt: metafield(namespace: "nkf", key: "draw_at") { value }
          }
        }`,
      {
        variables: { id: dropId },
      },
    );

    const productJson = await productResponse.json();
    const product = productJson.data?.product;
    if (!product) {
      return jsonResponse({ ok: false, error: "INVALID_DROP" });
    }

    // 商品ステータスが ACTIVE 以外 (DRAFT / ARCHIVED) は応募不可。
    if (product.status !== "ACTIVE") {
      return jsonResponse({ ok: false, error: "INVALID_DROP" });
    }

    // draw_at は Drop商品の必須フィールド扱い。未設定はメタフィールド未設定の不備とみなす。
    const drawAtValue: string | undefined = product.drawAt?.value;
    if (!drawAtValue) {
      return jsonResponse({ ok: false, error: "INVALID_DROP" });
    }

    // draw_at が過去なら応募締切。date_time metafield → ISO 8601。
    const drawAt = new Date(drawAtValue);
    if (Number.isNaN(drawAt.getTime())) {
      return jsonResponse({ ok: false, error: "INVALID_DROP" });
    }
    if (drawAt.getTime() <= Date.now()) {
      return jsonResponse({ ok: false, error: "APPLY_CLOSED" });
    }
  } catch {
    return jsonResponse({ ok: false, error: "INVALID_DROP" });
  }

  // --- Customer Upsert ---

  try {
    // 6. 既存顧客を検索
    const existingCustomer = await findCustomerByEmail(admin, email);

    if (existingCustomer) {
      // 7. BANチェック
      if (existingCustomer.permanentBan?.value === "true") {
        return jsonResponse({ ok: false, error: "BANNED" });
      }

      // 既存の応募記録をパース
      let existingApplies: LotteryApplyRecord[] = [];
      if (existingCustomer.metafield?.value) {
        try {
          existingApplies = JSON.parse(existingCustomer.metafield.value);
        } catch {
          existingApplies = [];
        }
      }

      // 8. 重複チェック (同じDropに既に応募済み)
      const alreadyApplied = existingApplies.some(
        (a) => a.drop_id === dropId,
      );
      if (alreadyApplied) {
        return jsonResponse({ ok: false, error: "ALREADY_APPLIED" });
      }

      // 9a. 応募記録を追加
      await addApplyRecord(admin, existingCustomer.id, dropId, existingApplies);

      // ローカルDBにも記録
      await db.lotteryApply.create({
        data: {
          shopifyCustomerId: existingCustomer.id,
          email,
          dropId,
          status: "pending",
        },
      });

      // 初回応募の場合はweight加算（NK_WAITLISTユーザーは+2、それ以外は+1）
      if (existingApplies.length === 0) {
        const currentWeight = existingCustomer.weight?.value
          ? parseInt(existingCustomer.weight.value, 10)
          : 0;
        const isWaitlist = existingCustomer.tags.includes("NK_WAITLIST");
        const increment = isWaitlist ? 2 : 1;
        await incrementWeight(admin, existingCustomer.id, currentWeight, increment);
      }
    } else {
      // 6b. 新規顧客を作成 (createCustomer内でweight=1, lottery_applies設定済み)
      const customerId = await createCustomer(admin, email, dropId);

      // ローカルDBにも記録
      await db.lotteryApply.create({
        data: {
          shopifyCustomerId: customerId,
          email,
          dropId,
          status: "pending",
        },
      });
    }

    // 10. 全チェック通過 → レートリミットカウンターをインクリメント
    const rateLimitKeys = [{ key: ipKey, windowMs: RATE_LIMITS.IP.windowMs }];
    if (emailKey) {
      rateLimitKeys.push({ key: emailKey, windowMs: RATE_LIMITS.EMAIL.windowMs });
    }
    await recordRateLimitHits(db, rateLimitKeys);

    // 11. 成功レスポンス
    return jsonResponse({ ok: true, status: "applied", message: "APPLY:OK" });
  } catch (error) {
    console.error("Apply error:", error);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" });
  }
};
