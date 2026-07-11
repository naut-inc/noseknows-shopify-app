import type { ActionFunctionArgs } from "react-router";
import { Prisma, type LotteryApply } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { consumeRateLimits, RATE_LIMITS } from "../lib/rate-limit.server";
import {
  isValidEmail,
  isDisposableEmail,
  normalizeEmail,
} from "../lib/email-validation.server";
import {
  findCustomerByEmail,
  createCustomer,
  setWeight,
  type LotteryApplyRecord,
} from "../lib/customer-upsert.server";
import { shopifyGraphql } from "../lib/shopify-graphql.server";
import { syncCustomerLotteryProjection } from "../lib/customer-projection.server";
import { initializeCommerceAndRecordWeightEvent } from "../lib/weight-event.server";
import { syncCustomerCommerceProjection } from "../lib/purchase-record.server";
import { verifyTurnstileToken } from "../lib/turnstile.server";

/** JSON response helper - all responses are HTTP 200 */
function jsonResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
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
  const { admin } = await authenticate.public.appProxy(request);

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
    turnstile_token?: string;
  };

  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "INVALID_REQUEST" });
  }

  const {
    email: rawEmail,
    drop_id: dropId,
    hp_field: hpField,
    _t: timestamp,
    turnstile_token: turnstileToken,
  } = body;

  // メール正規化: Gmailエイリアス/ドット除去で重複応募を防止
  let email = rawEmail ? normalizeEmail(rawEmail) : undefined;
  const proxyUrl = new URL(request.url);
  const loggedInCustomerId = proxyUrl.searchParams.get("logged_in_customer_id");
  const shop = proxyUrl.searchParams.get("shop") ?? "unknown";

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
  if (
    !loggedInCustomerId &&
    !(await verifyTurnstileToken(turnstileToken, "apply"))
  ) {
    return jsonResponse({ ok: false, error: "CHALLENGE_REQUIRED" });
  }

  // 3d. レートリミット（原子的に消費）
  const emailKey = !loggedInCustomerId && email ? `email:${email}` : null;
  const rateLimitRules = [
    { key: `proxy-circuit:apply:${shop}`, ...RATE_LIMITS.PROXY_CIRCUIT },
    ...(loggedInCustomerId
      ? [{ key: `customer:${loggedInCustomerId}`, ...RATE_LIMITS.EMAIL }]
      : []),
    ...(emailKey ? [{ key: emailKey, ...RATE_LIMITS.EMAIL }] : []),
  ];
  if (!(await consumeRateLimits(db, rateLimitRules))) {
    return jsonResponse({ ok: false, error: "RATE_LIMITED" });
  }

  // --- Validation ---

  // Logged-in App Proxy identity is signed by Shopify. Never let a body email
  // create or modify another customer's application.
  if (loggedInCustomerId) {
    const customerGid = loggedInCustomerId.startsWith("gid://")
      ? loggedInCustomerId
      : `gid://shopify/Customer/${loggedInCustomerId}`;
    try {
      const data = await shopifyGraphql<{
        customer: {
          defaultEmailAddress?: { emailAddress?: string } | null;
          email?: string | null;
        } | null;
      }>(
        admin,
        `#graphql
          query applyCustomerIdentity($id: ID!) {
            customer(id: $id) {
              email
              defaultEmailAddress { emailAddress }
            }
          }`,
        { id: customerGid },
      );
      const authoritative =
        data.customer?.defaultEmailAddress?.emailAddress ?? data.customer?.email;
      if (!authoritative) {
        return jsonResponse({ ok: false, error: "INVALID_EMAIL" });
      }
      email = normalizeEmail(authoritative);
    } catch {
      return jsonResponse({ ok: false, error: "INTERNAL_ERROR" });
    }
  }

  // 4. メールフォーマット検証
  if (!email || !isValidEmail(email) || isDisposableEmail(email)) {
    return jsonResponse({ ok: false, error: "INVALID_EMAIL" });
  }

  // 5. Drop ID検証 (GID形式チェック + 商品が存在するか)
  if (!dropId || !/^gid:\/\/shopify\/Product\/\d+$/.test(dropId)) {
    return jsonResponse({ ok: false, error: "INVALID_DROP" });
  }

  try {
    const productData = await shopifyGraphql<{
      product: {
        id: string;
        status: string;
        drawAt?: { value: string } | null;
      } | null;
    }>(admin,
      `#graphql
        query productById($id: ID!) {
          product(id: $id) {
            id
            status
            drawAt: metafield(namespace: "nkf", key: "draw_at") { value }
          }
        }`,
      { id: dropId },
    );
    const product = productData.product;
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

  const leaseToken = randomUUID();
  try {
    const existingDb = await db.lotteryApply.findUnique({
      where: { email_dropId: { email, dropId } },
    });
    if (existingDb?.status === "banned") {
      return jsonResponse({ ok: false, error: "BANNED" });
    }
    if (
      existingDb &&
      !["applying", "penalty_blocked"].includes(existingDb.status)
    ) {
      return jsonResponse({ ok: false, error: "ALREADY_APPLIED" });
    }

    // Actionとcronは同じlease列を使う。二重POSTでも稼働中のtokenは奪わない。
    let application: LotteryApply;
    try {
      application = await db.lotteryApply.create({
        data: {
          email,
          dropId,
          status: "application_processing",
          applicationLeaseToken: leaseToken,
          applicationLeaseUntil: new Date(Date.now() + 10 * 60 * 1_000),
          processingAttempts: 1,
        },
      });
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== "P2002"
      ) {
        throw error;
      }
      const claimed = await db.lotteryApply.updateMany({
        where: {
          email,
          dropId,
          status: { in: ["applying", "penalty_blocked"] },
        },
        data: {
          status: "application_processing",
          applicationLeaseToken: leaseToken,
          applicationLeaseUntil: new Date(Date.now() + 10 * 60 * 1_000),
          processingAttempts: { increment: 1 },
          lastError: null,
        },
      });
      if (claimed.count !== 1) {
        return jsonResponse({ ok: false, error: "ALREADY_APPLIED" });
      }
      application = await db.lotteryApply.findUniqueOrThrow({
        where: { email_dropId: { email, dropId } },
      });
    }
    const updateClaimedApplication = async (
      data: Prisma.LotteryApplyUpdateManyMutationInput,
    ) => {
      const updated = await db.lotteryApply.updateMany({
        where: {
          id: application.id,
          status: "application_processing",
          applicationLeaseToken: leaseToken,
        },
        data,
      });
      if (updated.count !== 1) {
        throw new Error(`APPLICATION_LEASE_LOST:${application.id}`);
      }
      application = await db.lotteryApply.findUniqueOrThrow({
        where: { id: application.id },
      });
      return application;
    };

    // 6. 既存顧客を検索
    const existingCustomer = await findCustomerByEmail(admin, email);

    if (existingCustomer) {
      const customerDropApplication = await db.lotteryApply.findUnique({
        where: {
          shopifyCustomerId_dropId: {
            shopifyCustomerId: existingCustomer.id,
            dropId,
          },
        },
      });
      if (
        customerDropApplication &&
        customerDropApplication.id !== application.id
      ) {
        await db.lotteryApply.deleteMany({
          where: {
            id: application.id,
            status: "application_processing",
            applicationLeaseToken: leaseToken,
          },
        });
        return jsonResponse({ ok: false, error: "ALREADY_APPLIED" });
      }
      // 7. BANチェック
      if (existingCustomer.permanentBan?.value === "true") {
        await updateClaimedApplication({
          shopifyCustomerId: existingCustomer.id,
          status: "banned",
          applicationLeaseToken: null,
          applicationLeaseUntil: null,
          lastError: null,
        });
        return jsonResponse({ ok: false, error: "BANNED" });
      }
      if (
        existingCustomer.penaltyUntil?.value &&
        new Date(existingCustomer.penaltyUntil.value) > new Date()
      ) {
        await updateClaimedApplication({
          shopifyCustomerId: existingCustomer.id,
          status: "penalty_blocked",
          applicationLeaseToken: null,
          applicationLeaseUntil: null,
          lastError: "PENALTY_ACTIVE_AT_APPLICATION",
        });
        return jsonResponse({ ok: false, error: "BANNED" });
      }

      // 既存の応募記録をパース
      let existingApplies: LotteryApplyRecord[] = [];
      if (existingCustomer.metafield?.value) {
        try {
          const parsed: unknown = JSON.parse(existingCustomer.metafield.value);
          existingApplies = Array.isArray(parsed)
            ? parsed.filter(
                (value): value is LotteryApplyRecord =>
                  Boolean(
                    value &&
                    typeof value === "object" &&
                    "drop_id" in value &&
                    typeof value.drop_id === "string",
                  ),
              )
            : [];
        } catch {
          existingApplies = [];
        }
      }

      try {
        application = await updateClaimedApplication({
          shopifyCustomerId: existingCustomer.id,
        });
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2002"
        ) {
          await db.lotteryApply.deleteMany({
            where: {
              id: application.id,
              status: "application_processing",
              applicationLeaseToken: leaseToken,
            },
          });
          return jsonResponse({ ok: false, error: "ALREADY_APPLIED" });
        }
        throw error;
      }

      let weightTarget = application.weightTarget;
      let weightDelta = application.weightDelta;
      if (existingApplies.length === 0 && weightTarget === null) {
        const currentWeight = existingCustomer.weight?.value
          ? parseInt(existingCustomer.weight.value, 10)
          : 0;
        const isWaitlist = existingCustomer.tags.includes("NK_WAITLIST");
        const increment = isWaitlist ? 2 : 1;
        weightDelta = increment;
        weightTarget = currentWeight + increment;
        await updateClaimedApplication({
          weightTarget,
          weightDelta,
        });
      }

      if (weightTarget !== null) {
        if (weightDelta) {
          await initializeCommerceAndRecordWeightEvent(db, {
            eventKey: `application:${application.id}:initial`,
            shopifyCustomerId: existingCustomer.id,
            delta: weightDelta,
            kind: "initial_application",
            observedShopifyWeight: weightTarget - weightDelta,
          });
          await syncCustomerCommerceProjection(
            admin,
            db,
            existingCustomer.id,
          );
        } else {
          // Legacy in-flight row created before weightDelta was persisted.
          await setWeight(admin, existingCustomer.id, weightTarget);
        }
      }
      await syncCustomerLotteryProjection(admin, db, existingCustomer.id);

      await updateClaimedApplication({
        status: "pending",
        applicationLeaseToken: null,
        applicationLeaseUntil: null,
        lastError: null,
      });
    } else {
      // 6b. 新規顧客を作成 (createCustomer内でweight=1, lottery_applies設定済み)
      const customerId = await createCustomer(admin, email, dropId);

      await updateClaimedApplication({
        shopifyCustomerId: customerId,
        weightTarget: 1,
        lastError: null,
      });
      await syncCustomerLotteryProjection(admin, db, customerId);
      await updateClaimedApplication({
        status: "pending",
        applicationLeaseToken: null,
        applicationLeaseUntil: null,
        lastError: null,
      });
    }

    // 10. 成功レスポンス
    return jsonResponse({ ok: true, status: "applied", message: "APPLY:OK" });
  } catch (error) {
    console.error("Apply error:", error);
    await db.lotteryApply.updateMany({
      where: {
        email,
        dropId,
        status: "application_processing",
        applicationLeaseToken: leaseToken,
      },
      data: {
        status: "applying",
        applicationLeaseToken: null,
        applicationLeaseUntil: null,
        lastError: error instanceof Error ? error.message : String(error),
      },
    }).catch(() => undefined);
    return jsonResponse({ ok: false, error: "INTERNAL_ERROR" });
  }
};
