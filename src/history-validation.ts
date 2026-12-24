import type { ClientDay, CycleReading, Extremes, HistoryDay, PeriodTraffic } from "./history-period.ts";

/** These checks run on parsed store data, before a period or frozen report
 * can be read by the UI, included in a backup rotation or re-encrypted. */
export const record = (v: unknown): v is object => !!v && typeof v === "object" && !Array.isArray(v);
export const count = (v: number) => Number.isSafeInteger(v) && v >= 0;
export const value = (v: number) => Number.isFinite(v) && v >= 0;
export const amounts = (r: unknown) => record(r) && Object.values(r).every(value);
export const maybeAmount = (v: number | null) => v === null || value(v);
export const decimal = (n: unknown) => typeof n === "string" && /^\d{1,42}$/.test(n);
export const validHour = (h: number) => count(h) && h < 24;
export function validDate(s: string): boolean {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const ms = Date.parse(s);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}

export const validCycle = (c: CycleReading) => record(c) && count(c.at) && decimal(c.bytes) &&
  (c.start === null || validDate(c.start)) && maybeAmount(c.limit) && (c.over === null || typeof c.over === "boolean");

export const validUsage = (r: Pick<PeriodTraffic, "bytes" | "down" | "up" | "measuredMs">) => record(r) && [r.down, r.up, r.bytes].every(maybeAmount) && value(r.measuredMs);

export const validExtremes = (r: Extremes) => record(r) && count(r.count) && r.count > 0 &&
  [r.min, r.max, r.sum].every(Number.isFinite) && r.max >= r.min && count(r.minAt) && count(r.maxAt);

export const validDevice = (d: Omit<ClientDay, "mac">) => record(d) && typeof d.name === "string" &&
  ["wired", "2.4g", "5g", "6g", "other"].includes(d.medium) &&
  count(d.first) && count(d.last) && d.last >= d.first && value(d.onlineMs);

const optional = <T>(a: T | undefined, test: (item: T) => boolean) => a === undefined || test(a);
const limited = <T>(a: T[] | undefined, max: number, test: (item: T) => boolean) =>
  a === undefined || (Array.isArray(a) && a.length <= max && a.every(test));
const flag = (f: true | undefined) => f === undefined || f === true;
const metric = (r?: Extremes) => optional(r, validExtremes);

/** Check the fields used for aggregation as well as the size of each list.
 * In-memory restores and offline maintenance both use this check. */
export function validPeriod(row: HistoryDay, tier?: "usageHour" | "usageDay"): boolean {
  if (!record(row) || !count(row.epochMs) || !row.epochMs || !count(row.first) || row.first < row.epochMs ||
    !count(row.last) || row.last < row.first || !validDate(row.date) || !validHour(row.hour)) return false;
  if (row.dayEpochMs !== undefined && (tier === "usageDay" || !count(row.dayEpochMs) || row.dayEpochMs % 60_000 !== 0 ||
    row.first < row.dayEpochMs || row.first - row.dayEpochMs > 48 * 3_600_000)) return false;
  const { traffic, signal, devices, router, cells } = row;
  if (traffic !== undefined && (!validUsage(traffic) || !metric(traffic.dl) || !metric(traffic.ul) ||
    !count(traffic.resets) || !optional(traffic.byRat, amounts))) return false;
  if (signal !== undefined && (!record(signal) || !metric(signal.lte) || !metric(signal.nr) ||
    !optional(signal.modeMs, amounts) || !optional(signal.carrierMs, amounts))) return false;
  if (devices !== undefined && (!record(devices) || !count(devices.peak) || !count(devices.at) || !count(devices.samples) ||
    !count(devices.sum))) return false;
  if (router !== undefined && (!record(router) || ![router.temperature, router.cpu, router.memory, router.battery].every(metric) ||
    !optional(router.uptimeSec, value) || !optional(router.observedMs, value) ||
    (router.uptimeAt !== undefined && (router.uptimeSec === undefined || !count(router.uptimeAt) ||
      router.uptimeAt < row.first || router.uptimeAt > row.last)))) return false;
  if (cells !== undefined && (!record(cells) || !count(cells.switches) || ![cells.scanned, cells.unidentifiedNeighbors, cells.compared, cells.truncated].every(flag) ||
    !Array.isArray(cells.combinations) || !limited(cells.combinations, 64, c =>
      record(c) && typeof c.key === "string" && count(c.samples) && value(c.ms)) ||
    !Array.isArray(cells.neighbors) || !limited(cells.neighbors, 256, n => typeof n === "string"))) return false;
  return flag(row.truncated) && flag(row.clientsTruncated) && optional(row.messages, amounts) &&
    optional(row.connection, amounts) && optional(row.service, amounts) &&
    limited(row.clients, 128, d => validDevice(d) && typeof d.mac === "string" && /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(d.mac)) &&
    limited(row.outages, 128, d => record(d) && count(d.at) && value(d.durationMs) && typeof d.complete === "boolean") &&
    limited(row.carriers, 12, d => record(d) && typeof d.name === "string" && [d.rsrp, d.rsrq, d.sinr, d.rssi].every(metric)) &&
    limited(row.sensors, 12, d => record(d) && typeof d.name === "string" && validExtremes(d.temperature)) &&
    limited(row.cycles, 8, d => validCycle(d) && optional(d.firstBytes, decimal) && (d.firstAt === undefined || (count(d.firstAt) && d.firstAt <= d.at)) && (d.cleared === undefined || d.cleared === null || validDate(d.cleared)) &&
      (d.source === undefined || (typeof d.source === "string" && /^[a-z][0-9a-f]{6}(?: [a-z][0-9a-f]{6}){0,3}$/.test(d.source))) &&
      optional(d.connectedSec, count) && optional(d.totalConnectedSec, count) &&
      optional(d.downloadBytes, decimal) && optional(d.uploadBytes, decimal) && (d.separate === undefined || typeof d.separate === "boolean") && flag(d.closed));
}
