import type { GlobalTelemetrySnapshot, RfSignalSnapshot, TerminalHostEntry } from "./cpe-domain.ts";
import { DAY, HOUR, type HistoryCategory, type HistoryPolicy } from "./history-retention.ts";
import type { TrafficMeasurement } from "./traffic-measurements.ts";
import { parseDataLimitBytes } from "./units.ts";

export type MeasuredMode = "LTE" | "NSA" | "SA" | "WCDMA";
export type Medium = "wired" | "2.4g" | "5g" | "6g" | "other";
export type ServiceCounter = "reads" | "readOK" | "yields" | "writes" | "alerts" | "telegram" | "upMs";
export type HistoryEvent = ServiceCounter | "sent" | "received" | "redials" | "heals";

export interface Extremes {
  sum: number;
  count: number;
  min: number;
  minAt: number;
  max: number;
  maxAt: number;
}
export interface ClientDay {
  mac: string;
  name: string;
  first: number;
  last: number;
  medium: Medium;
  onlineMs: number;
}
export interface CycleReading {
  start: string | null;
  at: number;
  bytes: string;
  limit: number | null;
  over: boolean | null;
}
export interface PeriodTraffic {
  bytes: number | null;
  down: number | null;
  up: number | null;
  measuredMs: number;
  resets: number;
  byRat?: Partial<Record<MeasuredMode, number>>;
  dl?: Extremes;
  ul?: Extremes;
}

type Usage = Pick<PeriodTraffic, "bytes" | "down" | "up" | "measuredMs">;

/** Add comparable intervals only. A partial direction must never cover more
 * or fewer intervals than the total it is displayed alongside. */
export function addUsage(into: Usage, source: Usage): void {
  if (source.bytes === null) return;
  const { bytes, down, up } = source;
  const inconsistent = down !== null && up !== null && down + up !== bytes;
  for (const key of ["down", "up"] as const) {
    const n = source[key];
    into[key] = inconsistent || n === null || n < 0 || n > bytes || (into.bytes !== null && into[key] === null)
      ? null : (into[key] ?? 0) + n;
  }
  into.bytes = (into.bytes ?? 0) + bytes;
  into.measuredMs += source.measuredMs;
}

export interface PeriodSignal {
  lte?: Extremes;
  nr?: Extremes;
  modeMs?: Partial<Record<MeasuredMode, number>>;
  carrierMs?: Partial<Record<number, number>>;
}
export interface PeriodConnection {
  statusReads?: number;
  onlineMs?: number;
  offlineMs?: number;
  drops?: number;
  reboots?: number;
  roamingMs?: number;
  roamingChanges?: number;
  ipChanges?: number;
  operatorChanges?: number;
  heals?: number;
  redials?: number;
}
export interface PeriodRouter {
  observedMs?: number;
  temperature?: Extremes;
  cpu?: Extremes;
  memory?: Extremes;
  battery?: Extremes;
  uptimeSec?: number;
  /** Other events can extend this period without another uptime sample. */
  uptimeAt?: number;
}

/** epochMs is the actual start in the daemon's time zone. Keep its calendar label too: repeated
 * autumn hours remain distinct, and a later change of time zone won't relabel the old year. */
export interface HistoryPeriod {
  epochMs: number;
  /** Hourly rows keep the paired local midnight. Optional for older archives. */
  dayEpochMs?: number;
  date: string;
  hour: number;
  first: number;
  last: number;
  traffic?: PeriodTraffic;
  signal?: PeriodSignal;
  connection?: PeriodConnection;
  devices?: { peak: number; at: number; sum: number; samples: number };
  router?: PeriodRouter;
  service?: Partial<Record<ServiceCounter, number>>;
  messages?: { sent?: number; received?: number };
}

export interface HistoryDay extends HistoryPeriod {
  /** First counter of each segment survives a same-day catch-up. Only the closing
   * reading belongs in a report. A router change always starts a separate segment. */
  cycles?: (CycleReading & {
    firstBytes?: string;
    /** Whose counter it is, as far as the router says (`otherSource`). Stays in the encrypted journal: no report, API or log has it. */
    source?: string;
    /** When that first counter was read. Kept once there is a later reading, as `firstBytes` is. Absent beside it in files written before it was kept. */
    firstAt?: number;
    /** The day the router itself said it last cleared this counter, null when it named none. Always written.
     * Without it the readings are an earlier version's (1.12.0 and before), which did not keep it. */
    cleared?: string | null;
    /** How long the router says it was connected since it last cleared this counter, and since it last cleared its running
     * totals, in seconds. Of the reading at `at`, absent where that one did not say it. Like `source`, kept in the journal alone. */
    connectedSec?: number;
    totalConnectedSec?: number;
    downloadBytes?: string;
    uploadBytes?: string;
    /** A later segment can continue across a different local midnight.
     * Absent on older files, in which later segments always mean a reset. */
    separate?: boolean;
    closed?: true;
  })[];
  carriers?: { name: string; rsrp?: Extremes; rsrq?: Extremes; sinr?: Extremes; rssi?: Extremes }[];
  sensors?: { name: string; temperature: Extremes }[];
  outages?: { at: number; durationMs: number; complete: boolean }[];
  clients?: ClientDay[];
  clientsTruncated?: true;
  cells?: {
    combinations: { key: string; samples: number; ms: number }[];
    neighbors: string[];
    switches: number;
    scanned?: true;
    unidentifiedNeighbors?: true;
    compared?: true;
    truncated?: true;
  };
  truncated?: true;
}

export const JOURNAL_SHARD = { usageHour: 7 * DAY, usageDay: 31 * DAY };
export type JournalTier = keyof typeof JOURNAL_SHARD;
// An explicit change of time zone can create a second local label for the same
// absolute hour. Natural DST folds already differ by epoch.
export const periodKey = (epoch: number, date: string, hour: number, dayEpochMs?: number) => `${epoch}/${date}/${hour}/${dayEpochMs ?? ""}`;
export const JOURNAL_LIMIT = { usageHour: 216, usageDay: 64 };
export interface JournalBlock {
  tier: JournalTier;
  start: number;
  revision: number;
  rows: Map<string, HistoryDay>;
}
export interface JournalSnapshot {
  usageHour: HistoryPeriod[];
  usageDay: HistoryDay[];
}

const pad = (n: number) => String(n).padStart(2, "0");
export const calendarDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const hourStart = (d: Date) => d.getTime() - (d.getMinutes() * 60 + d.getSeconds()) * 1000 - d.getMilliseconds();
export const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
export const unitStart = (tier: JournalTier, at: number) => tier === "usageHour" ? hourStart(new Date(at)) : dayStart(new Date(at));

/** Split observed time across wall-clock boundaries. Never extrapolate it to fill an unobserved gap. */
export function intervals(from: number, to: number, add: (at: number, duration: number) => void): void {
  for (let t = from; t < to;) {
    const next = Math.min(to, hourStart(new Date(t)) + HOUR);
    add(t, next - t);
    t = next;
  }
}

export function forgetCategory(row: HistoryDay, category: HistoryCategory): void {
  delete row[category];
  switch (category) {
    case "traffic": delete row.cycles; break;
    case "signal":
      delete row.carriers;
      if (row.traffic) delete row.traffic.byRat;
      break;
    case "connection": delete row.outages; break;
    case "devices": delete row.clients; delete row.clientsTruncated; break;
    case "router": delete row.sensors; break;
    case "cells": case "service": case "messages": break;
  }
}

/** Calendar summaries expire by the daemon's local day. Carry elapsed time
 * since local midnight through a DST fold and clamp to the final target bucket. */
export function localMonthsBefore(now: number, months: number): number {
  const date = new Date(now);
  const year = date.getFullYear(), month = date.getMonth() - months, day = date.getDate();
  const last = new Date(year, month + 1, 0).getDate();
  if (day > last) return new Date(year, month + 1, 1).getTime() - 1;
  const start = new Date(year, month, day).getTime();
  const end = new Date(year, month, day + 1).getTime();
  return Math.min(start + (now - dayStart(date)), end - 1);
}

export function journalStart(tier: JournalTier, policy: HistoryPolicy, now: number): number {
  return unitStart(tier, localMonthsBefore(now, tier === "usageHour" ? policy.hourMonths : policy.dayYears * 12));
}

export function track(prev: Extremes | undefined, value: number, time: number): Extremes {
  if (!prev) return { count: 1, sum: value, min: value, max: value, minAt: time, maxAt: time };
  prev.count++;
  prev.sum += value;
  if (value < prev.min) { prev.min = value; prev.minAt = time; }
  if (value > prev.max) { prev.max = value; prev.maxAt = time; }
  return prev;
}

export function measuredMode(rf: RfSignalSnapshot): MeasuredMode | null {
  // Some modems leave the last serving band in the no-service response.
  if (rf.ratCode === "NONE" || rf.modeUnreported) return null;
  if (rf.ratCode === "SA" || rf.ratCode === "NSA" || rf.ratCode === "LTE" || rf.ratCode === "WCDMA") return rf.ratCode;
  // Numeric RATs alone do not distinguish standalone NR from an LTE anchor plus NR.
  // A carrier remains evidence of the link when the modem omits its power reading.
  const lte = /^B\d+$/i.test(rf.pccBand) || rf.caCarriers.some(c => c.rat === "LTE") || rf.lteScc.length > 0 ||
    [rf.lteRsrpDbm, rf.lteRsrqDb, rf.lteSinrDb].some(Number.isFinite);
  const primaryNr = /^N\d+$/i.test(rf.pccBand) || rf.caCarriers[0]?.rat === "NR";
  const nr = primaryNr || rf.caCarriers.some(c => c.rat === "NR") || rf.nrScc.length > 0 ||
    [rf.nrRsrpDbm, rf.nrRsrqDb, rf.nrSinrDb].some(Number.isFinite);
  if (lte) return nr ? "NSA" : "LTE";
  if (primaryNr) return "SA";
  return rf.wcdma ? "WCDMA" : null;
}

export function mediumOf(host: TerminalHostEntry): Medium {
  if (host.medium.startsWith("LAN_")) return "wired";
  if (host.medium === "WIFI_5G") return "5g";
  if (host.medium === "WIFI_2_4G") return "2.4g";
  if (host.medium === "WIFI_OTHER" && /^6(?:\.0)?(?:\s*GHz)?$/i.test(host.frequency)) return "6g";
  return "other";
}

/** HiLink can report the same band as e.g. 78, n78 or N78. Only infer the prefix from a known radio. */
function cellBand(band: string, rat?: "LTE" | "NR"): string | null {
  const match = /^([BN]?)(\d{1,3})$/.exec(band.trim().toUpperCase());
  if (!match || !Number(match[2])) return null;
  const expected = rat === "NR" ? "N" : rat === "LTE" ? "B" : null;
  if (expected && match[1] && match[1] !== expected) return null;
  const prefix = match[1] || expected;
  return prefix ? prefix + Number(match[2]) : null;
}

export function cellToken(band: string, arfcn: number | null, pci: number | null, rat?: "LTE" | "NR"): string | null {
  const name = cellBand(band, rat);
  if (!name || arfcn === null || !Number.isSafeInteger(arfcn) || arfcn < 0 || arfcn > 3279165 ||
    pci === null || !Number.isSafeInteger(pci) || pci < 0 || pci > (name.startsWith("B") ? 503 : 1007)) return null;
  return `${name}@${arfcn}#${pci}`;
}

/** The banner can omit carriers present in the secondary cell list. */
export function measuredCarrierCount(rf: RfSignalSnapshot, mode: MeasuredMode | null): number {
  if (!rf.caComponentCount) return 0;
  if (mode !== "NSA") return mode === "SA" || mode === "LTE"
    ? Math.max(rf.caComponentCount, 1 + rf.nrScc.length + rf.lteScc.length) : rf.caComponentCount;
  const primaryNr = /^N/i.test(rf.pccBand.trim());
  const lte = Math.max(Number(!primaryNr) + rf.lteScc.length, rf.caCarriers.filter(c => c.rat === "LTE").length);
  const nr = Math.max(Number(primaryNr) + rf.nrScc.length, rf.caCarriers.filter(c => c.rat === "NR").length);
  return lte && nr ? Math.max(rf.caComponentCount, lte + nr) : 0;
}

export function combinationOf(rf: RfSignalSnapshot): string | null {
  if (rf.ratCode === "NONE") return null;
  const band = cellBand(rf.pccBand) ?? cellBand(rf.pccBand,
    rf.ratCode === "SA" ? "NR" : rf.ratCode === "LTE" || rf.ratCode === "NSA" ? "LTE" : undefined);
  if (!band) return null;
  const nr = band.startsWith("N");
  const raw = nr ? rf.nrArfcnRaw : rf.earfcnRaw;
  const channel = rf.caCarriers.find(c => cellBand(c.band, c.rat) === band)?.arfcn ?? Number(/(?:^|DL:\s*)(\d{1,7})\b/i.exec(raw)?.[1]);
  const primary = cellToken(band, channel, rf.pci);
  if (!primary) return null;
  const others = new Set<string>();
  for (const cell of [...rf.lteScc, ...rf.nrScc]) {
    const key = cellToken(cell.band, cell.arfcn, cell.pci, cell.rat);
    if (!key) return null;
    if (key !== primary) others.add(key);
  }
  // An incomplete secondary list must not look like a handover to the primary alone.
  const mode = measuredMode(rf);
  if (mode === "NSA" && ![...others].some(key => key.startsWith(nr ? "B" : "N"))) return null;
  if (others.size + 1 < measuredCarrierCount(rf, mode) || others.size > 7) return null;
  return [primary, ...[...others].sort()].join(" + ");
}

const combined = (x: bigint | null, y: bigint | null) => x !== null && y !== null ? x + y : null;
export const monthBytes = (m: TrafficMeasurement): bigint | null => m.monthTotalBytes ?? combined(m.monthDownloadBytes, m.monthUploadBytes);

/**
 * More than any line carries: 20 Gbit/s, the peak downlink rate that ITU-R M.2410 asks of 5G under ideal
 * conditions. A router may bring its count up to date only now and then, hence a minute more.
 */
const MOST_BYTES_PER_MS = 2_500_000n;
/** Whether a counter cannot have counted this much in that time. It is then another counter, or a false reading. */
export const beyondLine = (bytes: bigint, ms: number) => bytes > MOST_BYTES_PER_MS * BigInt(Math.max(0, ms) + 60_000);

/** Whether two readings name another router, SIM card or slot. Each is a list of marks, the first letter saying of what. One left out says nothing. */
export function otherSource(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const marks = b.split(" ");
  return a.split(" ").some(mark => marks.some(other => other[0] === mark[0] && other !== mark));
}

/** The day the router itself says it last cleared its monthly counter, or null when it names none. */
export function lastClearDate(s: GlobalTelemetrySnapshot): string | null {
  const numeric = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s|T|$)/.exec(s.traffic.monthLastClearDate);
  if (numeric) {
    const d = new Date(Number(numeric[1]), Number(numeric[2]) - 1, Number(numeric[3]));
    if (d.getMonth() + 1 === Number(numeric[2]) && d.getDate() === Number(numeric[3]) && d.getTime() <= s.capturedAtMs) return calendarDate(d);
  }
  return null;
}

function cycleStart(s: GlobalTelemetrySnapshot): string | null {
  const told = lastClearDate(s);
  if (told) return told;
  const day = s.traffic.billingStartDay;
  if (!day || day < 1 || day > 31) return null;
  const d = new Date(s.capturedAtMs);
  const cycle = (month: number) => new Date(d.getFullYear(), month, Math.min(day, new Date(d.getFullYear(), month + 1, 0).getDate()));
  const current = cycle(d.getMonth());
  return calendarDate(current.getTime() > s.capturedAtMs ? cycle(d.getMonth() - 1) : current);
}

export function cycleReading(s: GlobalTelemetrySnapshot, m: TrafficMeasurement): CycleReading | null {
  const bytes = monthBytes(m);
  if (bytes === null) return null;
  const limit = parseDataLimitBytes(s.traffic.dataLimitRaw) || null;
  return { start: cycleStart(s), at: s.capturedAtMs, bytes: bytes.toString(), limit, over: limit === null ? null : bytes > limit };
}

export interface ByteDelta {
  bytes: number | null;
  down: number | null;
  up: number | null;
  reset: boolean;
}

const unknown: ByteDelta = { bytes: null, down: null, up: null, reset: false };

/** A single comparable counter family per interval. Counter reset is a discontinuity, never a
 * negative value or an excuse to sum two overlapping sources. Keep high counters as BigInts. */
export function byteDelta(a: TrafficMeasurement, b: TrafficMeasurement, sameDay: boolean, sameCycle: boolean): ByteDelta {
  if (a.counterSource !== b.counterSource) return unknown;
  const change = (x: bigint | null, y: bigint | null) => {
    if (x === null || y === null) return null;
    const value = Number(y - x);
    return Number.isSafeInteger(value) ? value : null;
  };
  const pair = (down: number | null, up: number | null, total: number | null = null) => {
    if (down === null && up === null && total === null) return null;
    if ((down ?? 0) < 0 || (up ?? 0) < 0 || (total ?? 0) < 0) return { ...unknown, reset: true };
    return { down, up, bytes: total ?? (down !== null && up !== null ? down + up : null), reset: false };
  };
  const month = sameCycle && pair(change(a.monthDownloadBytes, b.monthDownloadBytes), change(a.monthUploadBytes, b.monthUploadBytes), change(monthBytes(a), monthBytes(b)));
  const running = pair(change(a.totalDownloadBytes, b.totalDownloadBytes), change(a.totalUploadBytes, b.totalUploadBytes));
  const day = sameDay && pair(null, null, change(a.todayBytes ?? null, b.todayBytes ?? null));
  if (month && month.down !== null && month.up !== null) return month;
  if (month && month.reset) return month;
  if (running && (running.reset || running.bytes !== null)) return running;
  const session = a.sessionSeconds !== null && b.sessionSeconds !== null && a.sessionSeconds > b.sessionSeconds
    ? { ...unknown, reset: true }
    : pair(change(a.sessionDownloadBytes, b.sessionDownloadBytes), change(a.sessionUploadBytes, b.sessionUploadBytes));
  if (month && month.bytes !== null) {
    if (a.counterSource === "session" && session?.bytes === month.bytes) return session;
    return month;
  }
  if (day) return day;
  if (session && (session.reset || session.bytes !== null)) return session;
  return unknown;
}
