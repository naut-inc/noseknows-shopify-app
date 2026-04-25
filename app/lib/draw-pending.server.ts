/**
 * Pure helpers for the auto-draw cron `/api/cron/draw-pending`.
 *
 * 拒否されたroute import経由 (shopify.server を引き込む) を回避するため、
 * 純粋関数だけを切り出している。
 */

/**
 * 多日抽選の day N を「draw_at + (N-1)*24h を経過した時点」で
 * 実行可能と判定する。1日目はdraw_at到達で即実行可能。
 */
export function isDayReadyToDraw(
  drawAt: Date,
  day: number,
  now: Date,
): boolean {
  const minTimeForDay =
    drawAt.getTime() + (day - 1) * 24 * 60 * 60 * 1000;
  return now.getTime() >= minTimeForDay;
}

/**
 * `drawnDays` のSetから、allocation_plan の長さに対する
 * 次に抽選すべき day (1-indexed) を返す。全日抽選済なら null。
 */
export function findNextUndrawnDay(
  drawnDays: Set<number>,
  totalDays: number,
): number | null {
  for (let d = 1; d <= totalDays; d++) {
    if (!drawnDays.has(d)) return d;
  }
  return null;
}
