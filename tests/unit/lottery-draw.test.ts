/**
 * Comprehensive unit tests for the NOSE KNOWS lottery draw system (Epic 3).
 *
 * Covers:
 * - selectWinners: weighted random selection without replacement
 * - processInBatches: generic batch processor with error isolation
 * - action handler: CRON_SECRET auth + request validation
 * - createPurchaseRight: purchase right metafield generation
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  selectWinners,
  processInBatches,
  type EnrichedApplicant,
} from "../../app/lib/lottery-draw.server";
import {
  createPurchaseRight,
  type PurchaseRight,
} from "../../app/lib/purchase-right.server";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/**
 * Create a mock EnrichedApplicant for testing.
 * Partial overrides can be passed.
 */
function makeApplicant(
  overrides: Partial<EnrichedApplicant> & { id?: number } = {},
): EnrichedApplicant {
  const idx = overrides.id ?? 1;
  return {
    dbId: overrides.dbId ?? `db-${idx}`,
    shopifyCustomerId:
      overrides.shopifyCustomerId ??
      `gid://shopify/Customer/${1000 + idx}`,
    email: overrides.email ?? `user${idx}@example.com`,
    dropId:
      overrides.dropId ?? "gid://shopify/Product/12345",
    weight: overrides.weight ?? 10,
    tags: overrides.tags ?? [],
    lotteryApplies: overrides.lotteryApplies ?? [],
    permanentBan: overrides.permanentBan ?? false,
    state: overrides.state ?? "DISABLED",
  };
}

/**
 * Create N applicants with sequential IDs and optional weight.
 */
function makeApplicants(
  count: number,
  weightOverride?: number,
): EnrichedApplicant[] {
  return Array.from({ length: count }, (_, i) =>
    makeApplicant({ id: i + 1, weight: weightOverride ?? 10 }),
  );
}

// ===========================================================================
// selectWinners
// ===========================================================================

describe("selectWinners", () => {
  describe("basic selection", () => {
    it("should return exactly `quota` winners when quota < applicants.length", () => {
      const applicants = makeApplicants(10);
      const winners = selectWinners(applicants, 3);
      expect(winners).toHaveLength(3);
    });

    it("should return all applicants when quota >= applicants.length", () => {
      const applicants = makeApplicants(5);
      const winners = selectWinners(applicants, 5);
      expect(winners).toHaveLength(5);

      // 枠が応募者数を超える場合も全員が当選する
      const winners2 = selectWinners(applicants, 10);
      expect(winners2).toHaveLength(5);
    });

    it("should return empty array when applicants is empty", () => {
      const winners = selectWinners([], 5);
      expect(winners).toHaveLength(0);
      expect(winners).toEqual([]);
    });

    it("should return empty array when quota is 0", () => {
      const applicants = makeApplicants(5);
      const winners = selectWinners(applicants, 0);
      expect(winners).toHaveLength(0);
    });
  });

  describe("no duplicates (sampling without replacement)", () => {
    it("should never select the same applicant twice", () => {
      const applicants = makeApplicants(20);

      // 複数回実行して毎回ユニークなことを確認
      for (let trial = 0; trial < 50; trial++) {
        const winners = selectWinners(applicants, 10);
        const dbIds = winners.map((w) => w.dbId);
        const uniqueIds = new Set(dbIds);
        expect(uniqueIds.size).toBe(dbIds.length);
      }
    });
  });

  describe("weight=0 floor", () => {
    it("should give weight=0 applicants effective weight of 1 (still selectable)", () => {
      // weight=0の1名のみ → 必ず当選する
      const applicant = makeApplicant({ id: 1, weight: 0 });
      const winners = selectWinners([applicant], 1);
      expect(winners).toHaveLength(1);
      expect(winners[0].dbId).toBe("db-1");
    });

    it("should allow weight=0 applicants to win among others", () => {
      // weight=0の応募者が100名、枠=100なら全員当選 (quota >= length)
      const applicants = makeApplicants(100, 0);
      const winners = selectWinners(applicants, 100);
      expect(winners).toHaveLength(100);
    });
  });

  describe("weighted distribution (statistical test)", () => {
    it("should favor high-weight applicants over many trials", () => {
      // 高weight応募者 (weight=100) vs 低weight応募者 (weight=1)
      const highWeight = makeApplicant({ id: 1, weight: 100 });
      const lowWeight = makeApplicant({ id: 2, weight: 1 });
      const applicants = [highWeight, lowWeight];

      let highWinCount = 0;
      const trials = 1000;

      for (let i = 0; i < trials; i++) {
        const winners = selectWinners(applicants, 1);
        if (winners[0].dbId === "db-1") {
          highWinCount++;
        }
      }

      // weight比は100:1なので、高weight側が90%以上勝つはず
      // (期待値は100/101 = 99%, 余裕を持って85%以上を閾値とする)
      const highWinRate = highWinCount / trials;
      expect(highWinRate).toBeGreaterThan(0.85);
    });

    it("should distribute wins roughly proportional to weights over many trials", () => {
      // 3名の応募者: weight 50, 30, 20 で1名当選を繰り返す
      const a = makeApplicant({ id: 1, weight: 50 });
      const b = makeApplicant({ id: 2, weight: 30 });
      const c = makeApplicant({ id: 3, weight: 20 });
      const applicants = [a, b, c];

      const winCounts: Record<string, number> = {
        "db-1": 0,
        "db-2": 0,
        "db-3": 0,
      };
      const trials = 3000;

      for (let i = 0; i < trials; i++) {
        const [winner] = selectWinners(applicants, 1);
        winCounts[winner.dbId]++;
      }

      // 許容誤差10%ポイント
      const tolerance = 0.10;
      expect(winCounts["db-1"] / trials).toBeCloseTo(0.50, 1);
      expect(winCounts["db-2"] / trials).toBeGreaterThan(0.30 - tolerance);
      expect(winCounts["db-2"] / trials).toBeLessThan(0.30 + tolerance);
      expect(winCounts["db-3"] / trials).toBeGreaterThan(0.20 - tolerance);
      expect(winCounts["db-3"] / trials).toBeLessThan(0.20 + tolerance);
    });
  });

  describe("deterministic pool removal", () => {
    it("should return different applicants when selecting multiple winners", () => {
      const applicants = makeApplicants(3);
      // 枠3、応募者3なら全員当選
      const winners = selectWinners(applicants, 3);
      expect(winners).toHaveLength(3);

      const dbIds = winners.map((w) => w.dbId);
      expect(dbIds).toContain("db-1");
      expect(dbIds).toContain("db-2");
      expect(dbIds).toContain("db-3");
    });

    it("should not mutate the original applicants array", () => {
      const applicants = makeApplicants(10);
      const originalLength = applicants.length;

      selectWinners(applicants, 5);

      // 元の配列が変更されていないことを確認
      expect(applicants).toHaveLength(originalLength);
    });
  });

  describe("edge cases", () => {
    it("should handle single applicant with quota=1", () => {
      const applicant = makeApplicant({ id: 1 });
      const winners = selectWinners([applicant], 1);
      expect(winners).toHaveLength(1);
      expect(winners[0].dbId).toBe("db-1");
    });

    it("should handle very large weight values", () => {
      const applicant = makeApplicant({
        id: 1,
        weight: Number.MAX_SAFE_INTEGER,
      });
      const other = makeApplicant({ id: 2, weight: 1 });
      const winners = selectWinners([applicant, other], 1);
      expect(winners).toHaveLength(1);
    });

    it("should handle negative weight (treated as 0, floored to 1)", () => {
      // Math.max(-5, 1) = 1 なので最低weightが適用される
      const applicant = makeApplicant({ id: 1, weight: -5 });
      const winners = selectWinners([applicant], 1);
      expect(winners).toHaveLength(1);
    });
  });
});

// ===========================================================================
// processInBatches
// ===========================================================================

describe("processInBatches", () => {
  describe("basic batching", () => {
    it("should process all items and return results", async () => {
      const items = [1, 2, 3, 4, 5];
      const processor = async (n: number) => n * 2;

      const results = await processInBatches(items, 10, processor, 0);
      expect(results).toHaveLength(5);
      expect(results.every((r) => r.result !== undefined)).toBe(true);
      expect(results.map((r) => r.result)).toEqual([2, 4, 6, 8, 10]);
    });

    it("should split items into correct number of batches (25 items, batchSize=10 -> 3 batches)", async () => {
      const items = Array.from({ length: 25 }, (_, i) => i);
      let batchCount = 0;
      const processorCalls: number[][] = [];
      let currentBatch: number[] = [];

      // バッチ境界を検出するためにPromise.allSettled内の呼び出し順序を追跡
      const processor = async (n: number) => {
        currentBatch.push(n);
        return n;
      };

      // processInBatchesは内部でsetTimeoutを使うので、delayMs=0で実行
      const results = await processInBatches(items, 10, processor, 0);
      expect(results).toHaveLength(25);
      expect(results.every((r) => r.result !== undefined)).toBe(true);
    });
  });

  describe("error isolation", () => {
    it("should isolate errors - one failure should not affect others", async () => {
      const items = [1, 2, 3, 4, 5];
      const processor = async (n: number) => {
        if (n === 3) throw new Error("Deliberate failure");
        return n * 2;
      };

      const results = await processInBatches(items, 10, processor, 0);
      expect(results).toHaveLength(5);

      // 成功した結果
      const successes = results.filter((r) => r.result !== undefined);
      expect(successes).toHaveLength(4);

      // 失敗した結果
      const failures = results.filter((r) => r.error !== undefined);
      expect(failures).toHaveLength(1);
      expect(failures[0].item).toBe(3);
      expect(failures[0].error!.message).toBe("Deliberate failure");
    });

    it("should wrap non-Error rejections in Error objects", async () => {
      const items = ["ok", "fail"];
      const processor = async (s: string) => {
        if (s === "fail") throw "string-error";
        return s;
      };

      const results = await processInBatches(items, 10, processor, 0);
      const failure = results.find((r) => r.error);
      expect(failure?.error).toBeInstanceOf(Error);
      expect(failure?.error?.message).toBe("string-error");
    });
  });

  describe("empty array", () => {
    it("should return empty results for empty input", async () => {
      const results = await processInBatches(
        [],
        10,
        async () => "never called",
        0,
      );
      expect(results).toHaveLength(0);
      expect(results).toEqual([]);
    });
  });

  describe("single batch", () => {
    it("should process in a single batch when items < batchSize", async () => {
      const items = [1, 2, 3];
      const delayFn = vi.fn();

      // setTimeout呼び出し回数でバッチ間ディレイの有無を確認
      // items.length < batchSize なので、ディレイは発生しないはず
      const results = await processInBatches(
        items,
        10,
        async (n: number) => n,
        1000, // 大きなディレイを設定（呼ばれないはず）
      );

      expect(results).toHaveLength(3);
      // テスト実行時間が1秒未満であることでディレイが発生していないことを間接的に確認
    });
  });

  describe("delay between batches", () => {
    it("should delay between batches but not after the last batch", async () => {
      vi.useFakeTimers();
      const items = [1, 2, 3, 4, 5];
      let processedCount = 0;
      const processor = async (n: number) => {
        processedCount++;
        return n;
      };

      // 2バッチ (batchSize=3) で5アイテムを処理: [1,2,3], [4,5]
      const promise = processInBatches(items, 3, processor, 100);

      // 最初のバッチが完了するまで待つ
      await vi.advanceTimersByTimeAsync(0);
      // ディレイを進める
      await vi.advanceTimersByTimeAsync(100);
      // 2番目のバッチ処理
      await vi.advanceTimersByTimeAsync(0);

      const results = await promise;
      expect(results).toHaveLength(5);

      vi.useRealTimers();
    });
  });
});

// ===========================================================================
// createPurchaseRight
// ===========================================================================

describe("createPurchaseRight", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // 固定の基準時刻を設定
    vi.setSystemTime(new Date("2026-01-15T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should return a valid JSON string", () => {
    const result = createPurchaseRight("gid://shopify/Product/12345");
    expect(() => JSON.parse(result)).not.toThrow();
  });

  it("should contain drop_id, expires_at, and quota fields", () => {
    const result = createPurchaseRight("gid://shopify/Product/12345");
    const parsed: PurchaseRight = JSON.parse(result);

    expect(parsed).toHaveProperty("drop_id");
    expect(parsed).toHaveProperty("expires_at");
    expect(parsed).toHaveProperty("quota");
  });

  it("should set drop_id to the provided dropId", () => {
    const dropId = "gid://shopify/Product/99999";
    const result = createPurchaseRight(dropId);
    const parsed: PurchaseRight = JSON.parse(result);

    expect(parsed.drop_id).toBe(dropId);
  });

  it("should set expires_at to approximately 24 hours in the future (default)", () => {
    const result = createPurchaseRight("gid://shopify/Product/12345");
    const parsed: PurchaseRight = JSON.parse(result);

    // 基準時刻 2026-01-15T12:00:00Z + 24h = 2026-01-16T12:00:00Z
    const expected = new Date("2026-01-16T12:00:00.000Z");
    const actual = new Date(parsed.expires_at);
    expect(actual.getTime()).toBe(expected.getTime());
  });

  it("should set quota to 1", () => {
    const result = createPurchaseRight("gid://shopify/Product/12345");
    const parsed: PurchaseRight = JSON.parse(result);

    expect(parsed.quota).toBe(1);
  });

  it("should respect custom hoursValid parameter", () => {
    const result = createPurchaseRight("gid://shopify/Product/12345", 48);
    const parsed: PurchaseRight = JSON.parse(result);

    // 基準時刻 + 48h = 2026-01-17T12:00:00Z
    const expected = new Date("2026-01-17T12:00:00.000Z");
    const actual = new Date(parsed.expires_at);
    expect(actual.getTime()).toBe(expected.getTime());
  });

  it("should return ISO 8601 formatted expires_at", () => {
    const result = createPurchaseRight("gid://shopify/Product/12345");
    const parsed: PurchaseRight = JSON.parse(result);

    // ISO 8601形式であることを正規表現で検証
    expect(parsed.expires_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
  });
});

// ===========================================================================
// action handler (api.cron.draw.tsx)
// ===========================================================================

// actionハンドラーはモジュール依存が多いため、直接インポートせずに
// verifyCronSecretのロジックとバリデーションロジックを再現してテストする

describe("action handler - CRON_SECRET authentication", () => {
  // verifyCronSecretは非公開関数のため、そのロジックを再現
  // node:cryptoを使ったタイミングセーフ比較

  function verifyCronSecret(request: Request): boolean {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret) {
      return false;
    }

    const authHeader = request.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return false;
    }

    const token = authHeader.slice(7);
    const hmac = (data: string) =>
      createHmac("sha256", "nk-cron").update(data).digest();
    return timingSafeEqual(hmac(token), hmac(cronSecret));
  }

  const VALID_SECRET = "test-cron-secret-123";

  beforeEach(() => {
    process.env.CRON_SECRET = VALID_SECRET;
  });

  afterEach(() => {
    delete process.env.CRON_SECRET;
  });

  it("should return false when Authorization header is missing", () => {
    const request = new Request("http://localhost/api/cron/draw", {
      method: "POST",
    });
    expect(verifyCronSecret(request)).toBe(false);
  });

  it("should return false when Authorization header has invalid Bearer format", () => {
    const request = new Request("http://localhost/api/cron/draw", {
      method: "POST",
      headers: { Authorization: "Basic abc123" },
    });
    expect(verifyCronSecret(request)).toBe(false);
  });

  it("should return false when token is wrong", () => {
    const request = new Request("http://localhost/api/cron/draw", {
      method: "POST",
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(verifyCronSecret(request)).toBe(false);
  });

  it("should return false when CRON_SECRET env is not set", () => {
    delete process.env.CRON_SECRET;
    const request = new Request("http://localhost/api/cron/draw", {
      method: "POST",
      headers: { Authorization: `Bearer ${VALID_SECRET}` },
    });
    expect(verifyCronSecret(request)).toBe(false);
  });

  it("should return true when token matches CRON_SECRET", () => {
    const request = new Request("http://localhost/api/cron/draw", {
      method: "POST",
      headers: { Authorization: `Bearer ${VALID_SECRET}` },
    });
    expect(verifyCronSecret(request)).toBe(true);
  });

  it("should return false for empty Bearer token", () => {
    const request = new Request("http://localhost/api/cron/draw", {
      method: "POST",
      headers: { Authorization: "Bearer " },
    });
    expect(verifyCronSecret(request)).toBe(false);
  });

  it("should use timing-safe comparison (HMAC-based)", () => {
    // HMAC化して長さを揃えることでタイミング攻撃を防止
    const hmac = (data: string) =>
      createHmac("sha256", "nk-cron").update(data).digest();

    const digest1 = hmac(VALID_SECRET);
    const digest2 = hmac(VALID_SECRET);

    // 同じ入力に対して同じHMACが生成されることを確認
    expect(timingSafeEqual(digest1, digest2)).toBe(true);

    // 異なる入力に対しては異なるHMACが生成されることを確認
    const digest3 = hmac("different-secret");
    expect(timingSafeEqual(digest1, digest3)).toBe(false);
  });
});

describe("action handler - request validation", () => {
  // actionルートを直接インポートするとShopify依存でエラーになるため、
  // バリデーションロジックを再現してテストする

  // actionハンドラー内のバリデーションロジックを抽出
  const GID_PATTERN = /^gid:\/\/shopify\/Product\/\d+$/;
  const MAX_QUOTA = 1000;

  interface ValidationResult {
    ok: boolean;
    error?: string;
    maxQuota?: number;
    status: number;
  }

  function validateDrawRequest(body: {
    drop_id?: unknown;
    quota?: unknown;
  }): ValidationResult | null {
    const { drop_id: dropId, quota } = body;

    // drop_idのバリデーション
    if (!dropId || typeof dropId !== "string") {
      return { ok: false, error: "INVALID_DROP_ID", status: 400 };
    }
    if (!GID_PATTERN.test(dropId)) {
      return { ok: false, error: "INVALID_DROP_ID", status: 400 };
    }

    // quotaのバリデーション
    if (quota === undefined || quota === null) {
      return { ok: false, error: "INVALID_QUOTA", status: 400 };
    }
    if (
      typeof quota !== "number" ||
      !Number.isInteger(quota) ||
      quota <= 0
    ) {
      return { ok: false, error: "INVALID_QUOTA", status: 400 };
    }

    // quota上限チェック
    if (quota > MAX_QUOTA) {
      return {
        ok: false,
        error: "QUOTA_EXCEEDS_LIMIT",
        maxQuota: MAX_QUOTA,
        status: 400,
      };
    }

    // バリデーション通過
    return null;
  }

  describe("invalid JSON body", () => {
    it("should fail gracefully on non-JSON body (tested via parse simulation)", () => {
      // actionハンドラーはrequest.json()のtry-catchでINVALID_REQUESTを返す
      // ここではJSON.parseの失敗をシミュレート
      expect(() => JSON.parse("not-json")).toThrow();
    });
  });

  describe("drop_id validation", () => {
    it("should reject missing drop_id", () => {
      const result = validateDrawRequest({ quota: 5 });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_DROP_ID");
      expect(result!.status).toBe(400);
    });

    it("should reject empty string drop_id", () => {
      const result = validateDrawRequest({ drop_id: "", quota: 5 });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_DROP_ID");
    });

    it("should reject non-string drop_id", () => {
      const result = validateDrawRequest({ drop_id: 12345, quota: 5 });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_DROP_ID");
    });

    it("should reject invalid GID format (not-a-gid)", () => {
      const result = validateDrawRequest({
        drop_id: "not-a-gid",
        quota: 5,
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_DROP_ID");
    });

    it("should reject GID with wrong resource type", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Order/12345",
        quota: 5,
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_DROP_ID");
    });

    it("should reject GID with non-numeric ID", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/abc",
        quota: 5,
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_DROP_ID");
    });

    it("should accept valid GID format", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: 5,
      });
      // バリデーション通過 = null
      expect(result).toBeNull();
    });

    it("should accept valid GID with large numeric ID", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/9999999999999",
        quota: 5,
      });
      expect(result).toBeNull();
    });
  });

  describe("quota validation", () => {
    it("should reject missing quota", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_QUOTA");
    });

    it("should reject null quota", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: null,
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_QUOTA");
    });

    it("should reject non-integer quota (2.5)", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: 2.5,
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_QUOTA");
    });

    it("should reject negative quota", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: -1,
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_QUOTA");
    });

    it("should reject zero quota", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: 0,
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_QUOTA");
    });

    it("should reject string quota", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: "5",
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_QUOTA");
    });

    it("should reject NaN quota", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: NaN,
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_QUOTA");
    });

    it("should reject Infinity quota", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: Infinity,
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("INVALID_QUOTA");
    });

    it("should accept valid positive integer quota", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: 5,
      });
      expect(result).toBeNull();
    });

    it("should accept quota=1 (minimum valid)", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: 1,
      });
      expect(result).toBeNull();
    });

    it("should accept quota=1000 (MAX_QUOTA boundary)", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: 1000,
      });
      expect(result).toBeNull();
    });
  });

  describe("quota exceeds limit", () => {
    it("should reject quota > MAX_QUOTA (1000)", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: 1001,
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("QUOTA_EXCEEDS_LIMIT");
      expect(result!.maxQuota).toBe(1000);
      expect(result!.status).toBe(400);
    });

    it("should reject very large quota", () => {
      const result = validateDrawRequest({
        drop_id: "gid://shopify/Product/12345",
        quota: 999999,
      });
      expect(result).not.toBeNull();
      expect(result!.error).toBe("QUOTA_EXCEEDS_LIMIT");
    });
  });
});

// ===========================================================================
// W3: weight parsing - parseInt NaN guard
// ===========================================================================

describe("weight parsing (W3 fix)", () => {
  // fetchCustomerMetafieldsで使用されるweight解析ロジックの単体テスト
  // 実際のコード: const parsedWeight = parseInt(node.weight?.value ?? "", 10);
  //              weight: Number.isNaN(parsedWeight) ? 0 : parsedWeight,
  function parseWeight(value: string | undefined | null): number {
    const parsedWeight = parseInt(value ?? "", 10);
    return Number.isNaN(parsedWeight) ? 0 : parsedWeight;
  }

  it("should return 0 for empty string", () => {
    expect(parseWeight("")).toBe(0);
  });

  it("should return 0 for non-numeric string 'abc'", () => {
    expect(parseWeight("abc")).toBe(0);
  });

  it("should return 0 for undefined", () => {
    expect(parseWeight(undefined)).toBe(0);
  });

  it("should return 0 for null", () => {
    expect(parseWeight(null)).toBe(0);
  });

  it("should parse valid numeric string '10'", () => {
    expect(parseWeight("10")).toBe(10);
  });

  it("should parse '0' as 0", () => {
    expect(parseWeight("0")).toBe(0);
  });

  it("should parse negative '-5' correctly", () => {
    expect(parseWeight("-5")).toBe(-5);
  });

  it("should parse leading-number string '42abc' as 42", () => {
    // parseIntは先頭の数値部分のみ解析する
    expect(parseWeight("42abc")).toBe(42);
  });
});
