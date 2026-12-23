/** Retention is local to this installation. The same limits and estimate run in the settings form and daemon. */
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const FIXED_WINDOWS = ["1h", "6h", "12h", "24h", "7d", "30d", "1y"] as const;
export const HISTORY_WINDOWS = [...FIXED_WINDOWS, "custom"] as const;
export const HISTORY_TIERS = ["fine", "minute", "hour", "day"] as const;
export type HistoryTier = typeof HISTORY_TIERS[number];
export type HistoryCounts = Record<HistoryTier, number>;

export const HISTORY_STEP = { fine: 5000, minute: 60_000, hour: HOUR, day: DAY } as const;
export const HISTORY_SHARD = { fine: HOUR, minute: 6 * HOUR, hour: 7 * DAY, day: 31 * DAY } as const;

/** How long the two dense tiers stay in memory once saved. Older blocks are read from their encrypted
 * parts when a query needs them. Hours, days and the calendar summaries always stay. */
const HISTORY_IN_MEMORY: Partial<HistoryCounts> = { fine: DAY, minute: 7 * DAY };
export function staysInMemory(tier: HistoryTier, start: number, now: number): boolean {
  const kept = HISTORY_IN_MEMORY[tier];
  return kept === undefined || start + HISTORY_SHARD[tier] > now - kept;
}

export const HISTORY_CATEGORIES = ["traffic", "signal", "connection", "devices", "cells", "router", "service", "messages"] as const;
export type HistoryCategory = typeof HISTORY_CATEGORIES[number];
export const HISTORY_PRESETS = ["compact", "standard", "detailed"] as const;
export type HistoryPreset = typeof HISTORY_PRESETS[number];
export const HISTORY_DURATIONS = ["fineHours", "minuteHours", "hourMonths", "dayYears", "deviceMonths", "cellMonths"] as const;
export type DurationKey = typeof HISTORY_DURATIONS[number];

export interface HistoryPolicy extends Record<DurationKey, number> {
  categories: Record<HistoryCategory, boolean>;
}

const MIB = 1024 * 1024;
// Five-second rows for a week and minute rows for a year: older ones stay on disk, so these periods cost
// disk space and little memory. The size caps follow the measurement in docs/dev/sources.md.
const NORMAL = { fineHours: 168, minuteHours: 8760, hourMonths: 36, dayYears: 10, deviceMonths: 36, cellMonths: 36,
  maxBytes: 192 * MIB, maxPlainBytes: 448 * MIB };
const DEMO = { fineHours: 3, minuteHours: 48, hourMonths: 1, dayYears: 1, deviceMonths: 1, cellMonths: 1,
  maxBytes: 16 * MIB, maxPlainBytes: 12 * MIB };
export const HISTORY_MIN = { fineHours: 3, minuteHours: 1, hourMonths: 1, dayYears: 1, deviceMonths: 1, cellMonths: 1 } as const;

export const historyLimits = (demo = false): Readonly<typeof NORMAL> => demo ? DEMO : NORMAL;

export function historyPreset(key: HistoryPreset, demo = false): HistoryPolicy {
  const values = {
    compact: [3, 24, 1, 1, 1, 1],
    standard: [3, 168, 13, 5, 13, 13],
    detailed: [24, 720, 36, 10, 36, 36],
  }[key];
  const caps = historyLimits(demo);
  const durations = Object.fromEntries(HISTORY_DURATIONS.map((name, i) => [name, Math.min(caps[name], values[i]!)])) as Record<DurationKey, number>;
  return { ...durations, categories: { traffic: true, signal: true, connection: true, devices: true, cells: true, router: true, service: true, messages: true } };
}

/** HISTORY_RETENTION_HOURS seeds the minute tier only when there is no saved policy. */
export function initialHistory(hours = 168, demo = false): HistoryPolicy {
  const policy = historyPreset("standard", demo);
  if (Number.isSafeInteger(hours)) policy.minuteHours = Math.max(1, Math.min(historyLimits(demo).minuteHours, hours));
  return policy;
}

export function readHistoryPolicy(value: unknown, demo = false): HistoryPolicy {
  const invalid = () => new Error("Invalid history retention settings");
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== HISTORY_DURATIONS.length + 1) throw invalid();
  const caps = historyLimits(demo);
  const input = value as HistoryPolicy;
  const policy = historyPreset("standard", demo);
  for (const key of HISTORY_DURATIONS) {
    const n = input[key];
    if (!Object.hasOwn(input, key) || !Number.isSafeInteger(n) || n < HISTORY_MIN[key] || n > caps[key]) throw invalid();
    policy[key] = n;
  }
  const flags = input.categories;
  if (!flags || typeof flags !== "object" || Array.isArray(flags) || Object.keys(flags).length !== HISTORY_CATEGORIES.length) throw invalid();
  for (const name of HISTORY_CATEGORIES) {
    if (!Object.hasOwn(flags, name) || typeof flags[name] !== "boolean") throw invalid();
    policy.categories[name] = flags[name];
  }
  return policy;
}

/** Fixed-duration UTC buckets. If the target month is shorter, stay in the
 * last bucket of its last day instead of repeating that day for each extra date. */
function monthsBefore(now: number, months: number, step: number): number {
  const date = new Date(now);
  const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - months + 1, 1);
  date.setUTCMonth(date.getUTCMonth() - months);
  return Math.floor(Math.min(date.getTime(), end - 1) / step) * step;
}

export function historyStart(tier: HistoryTier, policy: HistoryPolicy, now: number): number {
  switch (tier) {
    case "fine": return now - policy.fineHours * HOUR;
    case "minute": return now - policy.minuteHours * HOUR;
    case "hour": return monthsBefore(now, policy.hourMonths, HOUR);
    case "day": return monthsBefore(now, policy.dayYears * 12, DAY);
  }
}

/** Full-window estimate, not a reservation. The hard caps are enforced independently by the store. */
export function historyEstimate(policy: HistoryPolicy, demo = false): { bytes: number; slots: number } {
  const c = policy.categories;
  const fine = policy.fineHours * 720;
  const minute = policy.minuteHours * 60;
  const hour = policy.hourMonths * 31 * 24;
  const day = policy.dayYears * 366;
  const fraction = (Number(c.traffic) * 2 + Number(c.signal) * 4 + Number(c.router)) / 7;
  const rates = (fine * 95 + minute * 125 + (hour + day) * 130) * fraction;
  const summaries = (hour + day) * (170 * Number(c.traffic) + 115 * Number(c.signal) +
    115 * Number(c.connection) + 100 * Number(c.router) + 70 * Number(c.service) + 35 * Number(c.messages));
  const privateRows = (c.devices ? 900 * Math.min(day, policy.deviceMonths * 31) + hour * 75 : 0) +
    (c.cells ? 500 * Math.min(day, policy.cellMonths * 31) : 0);
  const scale = demo ? 4 : 1;
  return { slots: fine + minute + hour + day, bytes: 16384 + Math.ceil((rates + summaries + privateRows) * scale) };
}

export interface HistorySettings {
  demo: boolean;
  policy: HistoryPolicy;
  counts: HistoryCounts;
}

export interface HistoryChange {
  original: HistoryPolicy;
  policy: HistoryPolicy;
  forget: HistoryCategory[];
}

export interface HistoryRemoval {
  curves: HistoryCounts;
  hours: number;
  days: number;
  devicePeriods: number;
  cellPeriods: number;
  devices: number;
  cells: number;
  /** How many saved periods or curve rows contain values of each explicitly erased category. */
  categories: Partial<Record<HistoryCategory, number>>;
}

export interface HistoryReview {
  ok: true;
  reviewId: string;
  removal: HistoryRemoval;
}

export function removesHistory({ original, policy, forget }: HistoryChange): boolean {
  return forget.length > 0 || HISTORY_DURATIONS.some(k => policy[k] < original[k]);
}
