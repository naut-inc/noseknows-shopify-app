/**
 * Member lifecycle state for the NOSE KNOWS lottery system.
 *
 * Memberページの状態ダッシュボードで表示する状態を判定する。
 * Shopify customer metafields から7種類の状態を決定する。
 *
 * 判定優先度（上から順）:
 * 1. LOCKED:     permanent_ban = true
 * 2. ACTIVE:     purchase_right.expires_at > now (別Dropのpenaltyより優先)
 * 3. PENALTY:    penalty_until > now
 * 4. PURCHASED:  purchased_drop_ids の最新Drop
 * 5. EXPIRED:    lottery_applies[].status = "won" だが有効な購入権がない
 * 6. APPLIED:    lottery_applies[].status = "pending"
 * 7. WAITLISTED: NK_WAITLIST タグ
 * 8. NONE:       上記いずれも該当しない
 */

import type { LotteryApplyRecord, PurchaseRight } from "./types.server";

export type MemberState =
  | { kind: "LOCKED"; reason: "permanent_ban" }
  | { kind: "PENALTY"; until: string /* ISO 8601 */ }
  | { kind: "PURCHASED"; dropId: string }
  | { kind: "ACTIVE"; dropId: string; expiresAt: string }
  | { kind: "EXPIRED"; dropId: string }
  | { kind: "APPLIED"; dropId: string }
  | { kind: "WAITLISTED" }
  | { kind: "NONE" };

/** 状態判定への入力データ */
export interface MemberStateInput {
  tags: string[];
  permanentBan: boolean;
  penaltyUntil: string | null;
  purchasedDropIds: string[];
  purchaseRight: PurchaseRight | null;
  lotteryApplies: LotteryApplyRecord[];
  now?: Date; // テスト用注入ポイント
}

/**
 * Determine member lifecycle state from customer metafields.
 *
 * @param input - Customer metafield data
 * @returns The current member state (highest priority match)
 */
export function determineMemberState(input: MemberStateInput): MemberState {
  const now = input.now ?? new Date();

  // 1. LOCKED: 永久BAN
  if (input.permanentBan) {
    return { kind: "LOCKED", reason: "permanent_ban" };
  }

  // 2. ACTIVE: another Drop's valid right must survive an older Drop penalty.
  if (input.purchaseRight) {
    const expires = new Date(input.purchaseRight.expires_at);
    if (!Number.isNaN(expires.getTime()) && expires > now) {
      return {
        kind: "ACTIVE",
        dropId: input.purchaseRight.drop_id,
        expiresAt: input.purchaseRight.expires_at,
      };
    }
  }

  // 3. PENALTY: ペナルティ期間中
  if (input.penaltyUntil) {
    const until = new Date(input.penaltyUntil);
    if (!Number.isNaN(until.getTime()) && until > now) {
      return { kind: "PENALTY", until: input.penaltyUntil };
    }
  }

  // 4. PURCHASED: 購入済みDrop（最新を表示）
  if (input.purchasedDropIds.length > 0) {
    const latestDropId =
      input.purchasedDropIds[input.purchasedDropIds.length - 1]!;
    return { kind: "PURCHASED", dropId: latestDropId };
  }

  // 5. EXPIRED: 当選記録は残っているが、有効な購入権はない。
  // 購入可能な当選者は上の ACTIVE で返るため、この状態から購入へ誘導しない。
  const wonApply = input.lotteryApplies.find((a) => a.status === "won");
  if (wonApply) {
    return { kind: "EXPIRED", dropId: wonApply.drop_id };
  }

  // 6. APPLIED: 応募中
  const pendingApply = input.lotteryApplies.find((a) => a.status === "pending");
  if (pendingApply) {
    return { kind: "APPLIED", dropId: pendingApply.drop_id };
  }

  // 7. WAITLISTED: ウェイトリスト登録済み
  if (input.tags.includes("NK_WAITLIST")) {
    return { kind: "WAITLISTED" };
  }

  // 8. NONE: いずれにも該当せず
  return { kind: "NONE" };
}
