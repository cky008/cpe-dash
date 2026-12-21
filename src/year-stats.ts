import type { Extremes } from "./history-period.ts";

/** Each day reports sum and count as well as both extrema. Prefer the earlier observation on ties. */
export function combine(readings: (Extremes | undefined)[]): Extremes | null {
  let total: Extremes | null = null;
  for (const r of readings) {
    if (!r?.count) continue;
    if (!total) { total = { ...r }; continue; }
    total.sum += r.sum;
    total.count += r.count;
    if (r.min < total.min || (r.min === total.min && r.minAt < total.minAt)) {
      total.min = r.min;
      total.minAt = r.minAt;
    }
    if (r.max > total.max || (r.max === total.max && r.maxAt < total.maxAt)) {
      total.max = r.max;
      total.maxAt = r.maxAt;
    }
  }
  return total;
}

export function maximum<T>(rows: Iterable<T>, metric: (row: T) => number | null): T | null {
  let best: T | null = null;
  let high = -Infinity;
  for (const row of rows) {
    const score = metric(row);
    if (score !== null && score > high) { best = row; high = score; }
  }
  return best;
}

/** Never turn a missing counter into a measured zero. Keys come from a closed list. */
export function sumKeys<K extends string | number>(
  keys: readonly K[], records: (Partial<Record<K, number>> | undefined)[],
): Partial<Record<K, number>> {
  const sums: Partial<Record<K, number>> = {};
  for (const r of records) if (r) for (const key of keys) {
    const value = r[key];
    if (typeof value === "number" && Number.isFinite(value)) sums[key] = (sums[key] ?? 0) + value;
  }
  return sums;
}

export const MODES = ["LTE", "NSA", "SA", "WCDMA"] as const;
