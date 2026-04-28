/**
 * Smoke test config (本番エンドポイントを叩く統合テスト用).
 *
 * 通常の vitest.config.ts は tests/unit/ のみを含み、本ファイルは
 * tests/integration/ を対象とする smoke 専用の独立 config。
 *
 * 実行:
 *   CRON_SECRET=$(grep "^CRON_SECRET=" .env.production.backup | cut -d= -f2- | tr -d '"') npm run test:smoke
 *
 * 通常の `npm test` ではこの config は使われないため、誤って本番 endpoint を
 * 叩く CI が走ることはない。
 */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    environment: "node",
    testTimeout: 30000, // 本番 endpoint への HTTP 往復を考慮して 30 秒
  },
});
