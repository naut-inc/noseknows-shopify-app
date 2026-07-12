import { describe, it, expect } from "vitest";
import {
  determineMemberState,
  type MemberStateInput,
} from "../../app/lib/customer-state.server";

const baseInput: MemberStateInput = {
  tags: [],
  permanentBan: false,
  penaltyUntil: null,
  purchasedDropIds: [],
  purchaseRight: null,
  lotteryApplies: [],
  now: new Date("2026-04-17T12:00:00Z"),
};

describe("determineMemberState", () => {
  it("returns NONE when no data", () => {
    expect(determineMemberState(baseInput)).toEqual({ kind: "NONE" });
  });

  it("returns LOCKED when permanent_ban is true (highest priority)", () => {
    const state = determineMemberState({
      ...baseInput,
      permanentBan: true,
      penaltyUntil: "2027-01-01T00:00:00Z",
      purchasedDropIds: ["gid://shopify/Product/1"],
      purchaseRight: {
        drop_id: "gid://shopify/Product/1",
        expires_at: "2030-01-01T00:00:00Z",
        quota: 1,
      },
      lotteryApplies: [
        { drop_id: "gid://shopify/Product/1", applied_at: "", status: "won" },
      ],
      tags: ["NK_WAITLIST"],
    });
    expect(state).toEqual({ kind: "LOCKED", reason: "permanent_ban" });
  });

  it("returns PENALTY when penalty_until is future", () => {
    const state = determineMemberState({
      ...baseInput,
      penaltyUntil: "2027-01-01T00:00:00Z",
    });
    expect(state).toEqual({
      kind: "PENALTY",
      until: "2027-01-01T00:00:00Z",
    });
  });

  it("ignores past penalty_until", () => {
    const state = determineMemberState({
      ...baseInput,
      penaltyUntil: "2025-01-01T00:00:00Z",
    });
    expect(state).toEqual({ kind: "NONE" });
  });

  it("returns ACTIVE when purchase_right is valid", () => {
    const state = determineMemberState({
      ...baseInput,
      purchaseRight: {
        drop_id: "gid://shopify/Product/42",
        expires_at: "2026-04-18T12:00:00Z",
        quota: 1,
      },
    });
    expect(state).toEqual({
      kind: "ACTIVE",
      dropId: "gid://shopify/Product/42",
      expiresAt: "2026-04-18T12:00:00Z",
    });
  });

  it("ignores expired purchase_right", () => {
    const state = determineMemberState({
      ...baseInput,
      purchaseRight: {
        drop_id: "gid://shopify/Product/42",
        expires_at: "2026-04-16T12:00:00Z", // 24時間前
        quota: 1,
      },
    });
    expect(state).toEqual({ kind: "NONE" });
  });

  it("returns PURCHASED with latest drop when purchased_drop_ids exist", () => {
    const state = determineMemberState({
      ...baseInput,
      purchasedDropIds: [
        "gid://shopify/Product/1",
        "gid://shopify/Product/2",
        "gid://shopify/Product/3",
      ],
    });
    expect(state).toEqual({ kind: "PURCHASED", dropId: "gid://shopify/Product/3" });
  });

  it("ACTIVE takes priority over PURCHASED", () => {
    const state = determineMemberState({
      ...baseInput,
      purchasedDropIds: ["gid://shopify/Product/1"],
      purchaseRight: {
        drop_id: "gid://shopify/Product/2",
        expires_at: "2026-04-18T12:00:00Z",
        quota: 1,
      },
    });
    expect(state.kind).toBe("ACTIVE");
  });

  it("returns EXPIRED when a won apply has no active purchase right", () => {
    const state = determineMemberState({
      ...baseInput,
      lotteryApplies: [
        { drop_id: "gid://shopify/Product/99", applied_at: "", status: "won" },
      ],
    });
    expect(state).toEqual({ kind: "EXPIRED", dropId: "gid://shopify/Product/99" });
  });

  it("returns EXPIRED when the purchase right for a won apply has expired", () => {
    const state = determineMemberState({
      ...baseInput,
      purchaseRight: {
        drop_id: "gid://shopify/Product/99",
        expires_at: "2026-04-16T12:00:00Z",
        quota: 1,
      },
      lotteryApplies: [
        { drop_id: "gid://shopify/Product/99", applied_at: "", status: "won" },
      ],
    });
    expect(state).toEqual({ kind: "EXPIRED", dropId: "gid://shopify/Product/99" });
  });

  it("returns APPLIED when lottery_applies has pending status", () => {
    const state = determineMemberState({
      ...baseInput,
      lotteryApplies: [
        { drop_id: "gid://shopify/Product/50", applied_at: "", status: "pending" },
      ],
    });
    expect(state).toEqual({ kind: "APPLIED", dropId: "gid://shopify/Product/50" });
  });

  it("EXPIRED takes priority over APPLIED", () => {
    const state = determineMemberState({
      ...baseInput,
      lotteryApplies: [
        { drop_id: "gid://shopify/Product/1", applied_at: "", status: "pending" },
        { drop_id: "gid://shopify/Product/2", applied_at: "", status: "won" },
      ],
    });
    expect(state.kind).toBe("EXPIRED");
  });

  it("returns WAITLISTED when only NK_WAITLIST tag", () => {
    const state = determineMemberState({
      ...baseInput,
      tags: ["NK_WAITLIST"],
    });
    expect(state).toEqual({ kind: "WAITLISTED" });
  });

  it("APPLIED takes priority over WAITLISTED", () => {
    const state = determineMemberState({
      ...baseInput,
      tags: ["NK_WAITLIST"],
      lotteryApplies: [
        { drop_id: "gid://shopify/Product/1", applied_at: "", status: "pending" },
      ],
    });
    expect(state.kind).toBe("APPLIED");
  });

  it("ignores lost applies", () => {
    const state = determineMemberState({
      ...baseInput,
      lotteryApplies: [
        { drop_id: "gid://shopify/Product/1", applied_at: "", status: "lost" },
      ],
    });
    expect(state).toEqual({ kind: "NONE" });
  });
});
