/**
 * Chart geometry: scales, "nice" ticks, gap splitting and monotone cubic Bézier paths
 * (Fritsch–Carlson), which stay smooth without overshooting below zero between samples.
 */

export interface Point {
  x: number;
  y: number;
}

export type Scale = (value: number) => number;

export function linearScale(d0: number, d1: number, r0: number, r1: number): Scale {
  const span = d1 - d0;
  if (span === 0) return () => (r0 + r1) / 2;
  const k = (r1 - r0) / span;
  return (value) => r0 + (value - d0) * k;
}

/** Round a raw step up to 1, 2, 2.5 or 5 × 10ⁿ. */
export function niceStep(rawStep: number): number {
  if (!Number.isFinite(rawStep) || rawStep <= 0) return 1;
  const exponent = Math.floor(Math.log10(rawStep));
  const base = 10 ** exponent;
  const fraction = rawStep / base;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * base;
}

/** Ticks from 0 (or `min`) up to a rounded maximum that covers `max`. */
export function niceTicks(min: number, max: number, maxTicks = 4): { ticks: number[]; top: number } {
  const lo = Math.min(min, max);
  // A flat series still gets a full axis above it
  const hi = Math.max(min, max) > lo ? Math.max(min, max) : lo + (Math.abs(lo) || 1);
  const step = niceStep((hi - lo) / Math.max(1, maxTicks));
  const start = Math.floor(lo / step) * step;
  const top = Math.max(start + step, Math.ceil(hi / step) * step);
  const ticks: number[] = [];
  for (let v = start; v <= top + step / 1e6; v += step) ticks.push(Number(v.toPrecision(12)));
  return { ticks, top };
}

const TIME_STEPS_MS = [
  60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000, 30 * 60_000, 3_600_000, 2 * 3_600_000, 3 * 3_600_000,
  6 * 3_600_000, 12 * 3_600_000, 86_400_000, 2 * 86_400_000,
  ...[5, 7, 14, 30, 60, 90, 180, 365, 730].map(days => days * 86_400_000),
];

/**
 * Clock-aligned (local time) ticks inside `[fromMs, toMs]`. `offsetAt` is the zone's offset at an instant, in
 * `getTimezoneOffset()` terms (UTC minus local, in ms); the browser's own zone by default.
 */
export function timeTicks(
  fromMs: number,
  toMs: number,
  maxTicks = 6,
  offsetAt: (ms: number) => number = (ms) => new Date(ms).getTimezoneOffset() * 60_000
): number[] {
  if (!(toMs > fromMs)) return [];
  const span = toMs - fromMs;
  const step = TIME_STEPS_MS.find((s) => span / s <= maxTicks && (s <= 2 * 86_400_000 || span / s < maxTicks)) ?? TIME_STEPS_MS[TIME_STEPS_MS.length - 1] ?? 86_400_000;
  const ticks: number[] = [];
  // Walk the wall clock (local time written as if it were UTC) in clock steps and turn each wall time back into
  // an instant with the offset in force at that instant: a range across a daylight saving change keeps its
  // ticks on midnight or on the hour, where one offset for the whole range put half of them an hour off.
  // Start a step early in case the offset changes right after fromMs.
  for (let wall = Math.ceil((fromMs - offsetAt(fromMs)) / step) * step - step; ; wall += step) {
    const t = wall + offsetAt(wall + offsetAt(wall));
    if (t > toMs) break;
    // In the hour a clock skips or repeats, two wall times can land on the same instant, or out of order
    if (t >= fromMs && t > (ticks[ticks.length - 1] ?? Number.NEGATIVE_INFINITY)) ticks.push(t);
  }
  return ticks;
}

/** Split a series wherever consecutive samples are more than `maxGap` apart (no line across outages). */
export function splitByGap<T>(items: ReadonlyArray<T>, getX: (item: T) => number, maxGap: number): T[][] {
  const runs: T[][] = [];
  let current: T[] = [];
  let lastX = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    const x = getX(item);
    if (current.length > 0 && x - lastX > maxGap) {
      runs.push(current);
      current = [];
    }
    current.push(item);
    lastX = x;
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

function fmt(n: number): string {
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : "0";
}

/** Tangents for a monotone cubic through points with strictly increasing x. */
function monotoneTangents(points: ReadonlyArray<Point>): number[] {
  const n = points.length;
  const secants: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const a = points[i] as Point;
    const b = points[i + 1] as Point;
    const dx = b.x - a.x;
    secants.push(dx === 0 ? 0 : (b.y - a.y) / dx);
  }
  const tangents: number[] = new Array<number>(n).fill(0);
  tangents[0] = secants[0] ?? 0;
  tangents[n - 1] = secants[n - 2] ?? 0;
  for (let i = 1; i < n - 1; i++) {
    const left = secants[i - 1] ?? 0;
    const right = secants[i] ?? 0;
    tangents[i] = left * right <= 0 ? 0 : (left + right) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    const d = secants[i] ?? 0;
    if (d === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
      continue;
    }
    const a = (tangents[i] ?? 0) / d;
    const b = (tangents[i + 1] ?? 0) / d;
    const h = a * a + b * b;
    if (h > 9) {
      const t = 3 / Math.sqrt(h);
      tangents[i] = t * a * d;
      tangents[i + 1] = t * b * d;
    }
  }
  return tangents;
}

/** SVG path (`M … C …`) of a monotone cubic through the points; a single point draws a dot-length segment. */
export function monotonePath(points: ReadonlyArray<Point>): string {
  const first = points[0];
  if (!first) return "";
  if (points.length === 1) return `M${fmt(first.x)},${fmt(first.y)}h0.01`;
  const tangents = monotoneTangents(points);
  let d = `M${fmt(first.x)},${fmt(first.y)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i] as Point;
    const b = points[i + 1] as Point;
    const h = (b.x - a.x) / 3;
    const c1x = a.x + h;
    const c1y = a.y + (tangents[i] ?? 0) * h;
    const c2x = b.x - h;
    const c2y = b.y - (tangents[i + 1] ?? 0) * h;
    d += `C${fmt(c1x)},${fmt(c1y)},${fmt(c2x)},${fmt(c2y)},${fmt(b.x)},${fmt(b.y)}`;
  }
  return d;
}

/** The monotone line closed down to `baselineY`, for gradient area fills. */
export function areaPath(points: ReadonlyArray<Point>, baselineY: number): string {
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return "";
  return `${monotonePath(points)}L${fmt(last.x)},${fmt(baselineY)}L${fmt(first.x)},${fmt(baselineY)}Z`;
}

/**
 * Each line's latest and highest value, formatted as its axis is, for the chart's words to a screen
 * reader. Peak lines are left out (the line they belong to says it), and so is a line with no value.
 */
export function summaryLines<T>(
  items: ReadonlyArray<T>,
  series: ReadonlyArray<{ label: string; peak?: boolean; value: (item: T) => number | null }>,
  format: (value: number) => string
): Array<{ label: string; latest: string; highest: string }> {
  const lines: Array<{ label: string; latest: string; highest: string }> = [];
  for (const s of series) {
    if (s.peak) continue;
    let latest: number | null = null;
    let highest = Number.NEGATIVE_INFINITY;
    for (const item of items) {
      const v = s.value(item);
      if (v === null || !Number.isFinite(v)) continue;
      latest = v;
      highest = Math.max(highest, v);
    }
    if (latest !== null) lines.push({ label: s.label, latest: format(latest), highest: format(highest) });
  }
  return lines;
}

/** Index of the item whose x is nearest to `x` (items sorted by x); -1 when empty. */
export function nearestIndex(xs: ReadonlyArray<number>, x: number): number {
  if (xs.length === 0) return -1;
  let lo = 0;
  let hi = xs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((xs[mid] ?? 0) < x) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs((xs[lo - 1] ?? 0) - x) <= Math.abs((xs[lo] ?? 0) - x)) return lo - 1;
  return lo;
}

/**
 * The values the y axis is scaled to: those of the series that are not peaks, so one speed test does
 * not flatten the averages (peaks above the top are drawn along the top edge). All values when only
 * peaks have data.
 */
export function scaleValues(series: ReadonlyArray<{ peak?: boolean; values: ReadonlyArray<number | null> }>): number[] {
  const finite = (list: ReadonlyArray<{ values: ReadonlyArray<number | null> }>): number[] =>
    list.flatMap((s) => s.values.filter((v): v is number => v !== null && Number.isFinite(v)));
  const plain = finite(series.filter((s) => !s.peak));
  return plain.length > 0 ? plain : finite(series);
}

/** A tick's number with no trailing zeros ("30", not "30.0"; "2.5"; "0.25"). */
export function tickNumber(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}
