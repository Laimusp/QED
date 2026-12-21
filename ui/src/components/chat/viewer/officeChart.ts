/**
 * The arithmetic of a slide's chart (T-309): the scale of its axis, the stacks of its bars, the angles of a pie's
 * slices. No DOM: officeSlides.ts draws the result as SVG.
 */
import type { ChartModel } from './officePptx';

/** Round numbers for an axis from `lo` to `hi`: about `count` steps of 1, 2, 2.5 or 5 × 10ⁿ; the range always holds 0…hi. */
export function niceTicks(lo: number, hi: number, count = 5): number[] {
  let a = Math.min(lo, hi);
  let b = Math.max(lo, hi);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return [0, 1];
  if (a === b) {
    if (a === 0) return [0, 1];
    a = Math.min(0, a);
    b = Math.max(0, b);
  }
  const raw = (b - a) / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= raw * 0.999) ?? 10 * mag;
  const start = Math.floor(a / step + 1e-9) * step;
  const end = Math.ceil(b / step - 1e-9) * step;
  const out: number[] = [];
  for (let v = start, k = 0; v <= end + step * 1e-6 && k < 100; v += step, k++) out.push(Math.round(v / step) * step);
  return out.length >= 2 ? out : [start, start + step];
}

/** «1 250», «0,5», «12 %» — a number of an axis as a Russian reader writes it. */
export function axisLabel(v: number, percent = false): string {
  const abs = Math.abs(v);
  const s = abs >= 1000 || Number.isInteger(v) ? Math.round(v).toLocaleString('ru-RU') : String(Number(v.toPrecision(3))).replace('.', ',');
  return percent ? `${s} %` : s;
}

/**
 * The bars of a category as segments of the value axis: side by side (`none`) each from 0, stacked one on another
 * (negative ones below 0), in % of the category's sum.
 */
export function barSegments(chart: Pick<ChartModel, 'series' | 'stacked'>, cat: number): { from: number; to: number }[] {
  const vals = chart.series.map((s) => s.values[cat] ?? 0);
  if (chart.stacked === 'none') return vals.map((v) => ({ from: 0, to: v }));
  const total = vals.reduce((s, v) => s + Math.abs(v), 0) || 1;
  let up = 0;
  let down = 0;
  return vals.map((v0) => {
    const v = chart.stacked === 'percent' ? (v0 / total) * 100 : v0;
    if (v >= 0) {
      const seg = { from: up, to: up + v };
      up += v;
      return seg;
    }
    const seg = { from: down, to: down + v };
    down += v;
    return seg;
  });
}

/** The extent of the value axis over all categories. */
export function valueRange(chart: Pick<ChartModel, 'series' | 'stacked' | 'categories'>): { lo: number; hi: number } {
  let lo = 0;
  let hi = 0;
  const n = Math.max(chart.categories.length, ...chart.series.map((s) => s.values.length));
  for (let c = 0; c < n; c++)
    for (const seg of barSegments(chart, c)) {
      lo = Math.min(lo, seg.from, seg.to);
      hi = Math.max(hi, seg.from, seg.to);
    }
  return { lo, hi };
}

/** A pie's slices: start and end angles (radians, from 12 o'clock, clockwise); zero and negative values take none. */
export function pieSlices(values: readonly (number | null)[]): { start: number; end: number; share: number }[] {
  const vals = values.map((v) => (v !== null && v > 0 ? v : 0));
  const total = vals.reduce((s, v) => s + v, 0);
  let at = 0;
  return vals.map((v) => {
    const share = total > 0 ? v / total : 0;
    const slice = { start: at, end: at + share * 2 * Math.PI, share };
    at = slice.end;
    return slice;
  });
}
