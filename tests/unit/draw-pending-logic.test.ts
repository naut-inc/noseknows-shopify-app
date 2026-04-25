/**
 * Unit tests for the auto-draw cron logic helpers.
 *
 * Covers the pure helpers extracted from `api.cron.draw-pending.tsx`:
 * - isDayReadyToDraw: gates day-N execution by draw_at + (N-1)*24h
 * - findNextUndrawnDay: picks the smallest 1-indexed day not yet drawn
 */

import { describe, it, expect } from "vitest";
import {
  isDayReadyToDraw,
  findNextUndrawnDay,
} from "../../app/lib/draw-pending.server";

describe("isDayReadyToDraw", () => {
  const baseDrawAt = new Date("2026-04-25T12:00:00Z");

  it("returns false when current time is before draw_at (day 1)", () => {
    const now = new Date("2026-04-25T11:59:59Z");
    expect(isDayReadyToDraw(baseDrawAt, 1, now)).toBe(false);
  });

  it("returns true exactly at draw_at for day 1", () => {
    const now = new Date("2026-04-25T12:00:00Z");
    expect(isDayReadyToDraw(baseDrawAt, 1, now)).toBe(true);
  });

  it("returns true after draw_at for day 1", () => {
    const now = new Date("2026-04-25T12:00:01Z");
    expect(isDayReadyToDraw(baseDrawAt, 1, now)).toBe(true);
  });

  it("returns false for day 2 within 24h of draw_at", () => {
    const now = new Date("2026-04-26T11:59:59Z"); // +23h59m59s
    expect(isDayReadyToDraw(baseDrawAt, 2, now)).toBe(false);
  });

  it("returns true for day 2 exactly at draw_at + 24h", () => {
    const now = new Date("2026-04-26T12:00:00Z");
    expect(isDayReadyToDraw(baseDrawAt, 2, now)).toBe(true);
  });

  it("returns false for day 3 within 48h of draw_at", () => {
    const now = new Date("2026-04-27T11:59:59Z");
    expect(isDayReadyToDraw(baseDrawAt, 3, now)).toBe(false);
  });

  it("returns true for day 3 at draw_at + 48h", () => {
    const now = new Date("2026-04-27T12:00:00Z");
    expect(isDayReadyToDraw(baseDrawAt, 3, now)).toBe(true);
  });
});

describe("findNextUndrawnDay", () => {
  it("returns 1 when no days have been drawn", () => {
    expect(findNextUndrawnDay(new Set(), 3)).toBe(1);
  });

  it("returns 2 when day 1 is drawn", () => {
    expect(findNextUndrawnDay(new Set([1]), 3)).toBe(2);
  });

  it("returns 3 when days 1 and 2 are drawn", () => {
    expect(findNextUndrawnDay(new Set([1, 2]), 3)).toBe(3);
  });

  it("returns null when all days are drawn", () => {
    expect(findNextUndrawnDay(new Set([1, 2, 3]), 3)).toBe(null);
  });

  it("returns the smallest gap when days are non-contiguous", () => {
    // 1 と 3 が抽選済み、2 が未実施 → 2 を返す
    expect(findNextUndrawnDay(new Set([1, 3]), 3)).toBe(2);
  });

  it("returns 1 when only day 2 was somehow drawn (defensive)", () => {
    expect(findNextUndrawnDay(new Set([2]), 3)).toBe(1);
  });

  it("returns null for empty plan (totalDays = 0)", () => {
    expect(findNextUndrawnDay(new Set(), 0)).toBe(null);
  });
});
