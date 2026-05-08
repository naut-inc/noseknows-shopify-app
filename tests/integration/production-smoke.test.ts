/**
 * Production smoke tests.
 *
 * 本番エンドポイントを実際に叩いて 200 + 正常 JSON shape を検証する。
 * 通常の `npx vitest run` には含まれない (vitest.config.ts の include 対象外)。
 * 実行方法:
 *   npm run test:smoke
 *
 * 必須 env: CRON_SECRET (本番のものをローカルから export しておく)
 *   例: CRON_SECRET=$(grep "^CRON_SECRET=" .env.production.backup | cut -d= -f2- | tr -d '"') npm run test:smoke
 *
 * 本番影響: ほぼゼロ
 *   - cron endpoint は条件 (draw_at 経過 + 未抽選) に合致する Drop 商品があったときだけ
 *     抽選を実行する。通常は skipped で 200 が返るのみで副作用なし。
 *   - 偶然テスト実行時に Drop が抽選 ready でも、cron 自身が同じ処理を行う想定なので
 *     重複処理は冪等性 (P2002 unique 制約) で防がれる。
 *
 * このテストの目的:
 *   Shopify Admin API バージョンアップで GraphQL field が削除/deprecated になった
 *   場合に CI で気付くこと。2026-04-28 に発見した
 *   `Query.collection(handle:)` 削除と同種の事案を再発させない。
 */
import { describe, expect, it, beforeAll } from "vitest";

const PROD_BASE_URL = "https://noseknows-shopify-app-phi.vercel.app";
const CRON_SECRET = process.env.CRON_SECRET;

describe("Production smoke tests", () => {
  beforeAll(() => {
    if (!CRON_SECRET) {
      throw new Error(
        "CRON_SECRET env var is required. Run with:\n" +
          '  CRON_SECRET=$(grep "^CRON_SECRET=" .env.production.backup | cut -d= -f2- | tr -d \'"\') npm run test:smoke',
      );
    }
  });

  describe("/api/cron/draw-pending", () => {
    it("returns 200 with valid response shape", async () => {
      const res = await fetch(`${PROD_BASE_URL}/api/cron/draw-pending`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${CRON_SECRET}`,
        },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        ok: true,
        processed: expect.any(Array),
        skipped: expect.any(Array),
        errors: expect.any(Array),
      });
    });

    it("rejects unauthenticated requests with 401", async () => {
      const res = await fetch(`${PROD_BASE_URL}/api/cron/draw-pending`, {
        method: "GET",
      });
      expect(res.status).toBe(401);
    });

    it("rejects requests with wrong cron secret", async () => {
      const res = await fetch(`${PROD_BASE_URL}/api/cron/draw-pending`, {
        method: "GET",
        headers: {
          Authorization: "Bearer wrong-secret-value-12345",
        },
      });
      expect(res.status).toBe(401);
    });

    it("touches Shopify Admin GraphQL API without errors", async () => {
      // この test は draw-pending が Drop コレクションを fetch する処理を
      // 経由するため、Shopify Admin API の GraphQL field 削除を検知する。
      // errors[] が空であることが、少なくとも fetch 段階で問題がないことを保証。
      const res = await fetch(`${PROD_BASE_URL}/api/cron/draw-pending`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${CRON_SECRET}`,
        },
      });

      const body = await res.json();
      // Drop 商品が GraphQL から取得できなかった場合、loader は INTERNAL_ERROR を返す
      // (ok: false)。errors[] は drop ごとの抽選失敗用なので、ここで気にすべきは
      // ok === true かどうか。
      expect(body.ok).toBe(true);
    });
  });

  // 補足 endpoint テスト (GraphQL もしくは Admin SDK 経由のもの)
  // ※ /api/cron/reconcile は POST で副作用 (Penalty 設定 + 繰り上げ抽選) があるため
  //    smoke test に含めない。手動 trigger 想定。
});
