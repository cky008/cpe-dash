import { HISTORY_CATEGORIES } from "./history-retention.ts";
import {
  amounts, count, decimal, maybeAmount, record, validCycle, validDate, validDevice, validExtremes,
  validHour, validUsage, value,
} from "./history-validation.ts";
import type { YearReport } from "./year-report.ts";
import { TREND_KEYS, type ReportDate, type TrendMoment, type TrendStat, type YearTrend } from "./year-trend.ts";
import { type HourUsage, monthsAsShown } from "./year-usage.ts";
import type { Extremes } from "./history-period.ts";

const list = <T>(a: T[], test: (item: T) => boolean) => Array.isArray(a) && a.every(test);
const metric = (r: Extremes | null) => r === null || validExtremes(r);
const hour = (h: HourUsage) => validUsage(h) && count(h.at) && validHour(h.hour) && maybeAmount(h.meanBps);

/**
 * What a year shows besides FengSui's own sums agrees with itself: a month's router count is more than FengSui
 * measured in it, and the year is its months as shown, said exactly when one of them shows the router's count.
 */
function validShown(t: NonNullable<YearReport["traffic"]>, inside: (d: string) => boolean): boolean {
  const sum = monthsAsShown(t.months);
  if (!sum) return t.shown === undefined;
  return t.shown !== undefined && t.total.bytes !== null && (["bytes", "down", "up"] as const).every(key => t.shown![key] === sum[key]) &&
    t.months.every(({ router, bytes, month }) => !router || (router.bytes > (bytes ?? 0) &&
      // Directions are both given and add up to the count, or neither is given
      (router.down === null ? router.up === null : router.up !== null && router.down + router.up === router.bytes) &&
      (router.until === undefined || (validDate(router.until) && inside(router.until) && Number(router.until.slice(5, 7)) === month))));
}

function validTraffic(t: NonNullable<YearReport["traffic"]>, inside: (d: string) => boolean, months: number): boolean {
  const { current, busiestDay, favoriteHour } = t;
  return [t.total, t.weekday, t.weekend].every(validUsage) &&
    list(t.months, m => validUsage(m) && count(m.month) && (m.router === undefined ||
      (record(m.router) && count(m.router.bytes) && [m.router.down, m.router.up].every(maybeAmount) && count(m.router.at)))) &&
    t.months.length === months &&
    (t.shown === undefined || (record(t.shown) && [t.shown.bytes, t.shown.down, t.shown.up].every(maybeAmount))) && validShown(t, inside) &&
    t.months.every((m, i) => m.month === i + 1) &&
    list(t.days, d => validUsage(d) && inside(d.date) && list(d.hours, hour)) && t.days.length <= 366 &&
    list(t.heatmap, row => list(row, maybeAmount) && row.length === 24) && t.heatmap.length === 7 &&
    list(t.cycles, validCycle) &&
    (current === null || (record(current) && count(current.at) &&
      [current.totalDown, current.totalUp].every(n => n === null || decimal(n)) &&
      (current.cycle === null || validCycle(current.cycle)))) &&
    (t.byRat === null || amounts(t.byRat)) &&
    (busiestDay === null || (record(busiestDay) && inside(busiestDay.date) && maybeAmount(busiestDay.bytes))) &&
    [t.busiestHour, t.fastestHour].every(h => h === null || (hour(h) && (h.date === undefined || inside(h.date)))) &&
    (favoriteHour === null || (record(favoriteHour) && validHour(favoriteHour.hour) && count(favoriteHour.days) && value(favoriteHour.bytes))) &&
    count(t.resets) && metric(t.dl) && metric(t.ul);
}

function moment(w: TrendMoment): boolean {
  if (!record(w)) return false;
  return "at" in w ? count(w.at) : count(w.from) && count(w.to) && w.to > w.from;
}
const stat = (s: TrendStat) => record(s) && count(s.count) && s.count > 0 && [s.sum, s.min, s.max].every(Number.isFinite) &&
  s.max >= s.min && moment(s.minWhen) && moment(s.maxWhen);
const stats = (m: YearTrend["metrics"]) => record(m) && Object.entries(m).every(([key, s]) =>
  (TREND_KEYS as readonly string[]).includes(key) && stat(s));

function validTrend(t: YearTrend, inside: (d: string) => boolean): boolean {
  return record(t) && stats(t.metrics) && stats(t.combined) && inside(t.firstDay) && inside(t.lastDay) && t.firstDay <= t.lastDay &&
    Object.keys(t.combined).length > 0 && Object.keys(t.metrics).every(key => Object.hasOwn(t.combined, key)) &&
    list(t.days, d => record(d) && inside(d.date) && (d.through === undefined || (inside(d.through) && d.through > d.date)) &&
      (d.shared === undefined || d.shared === true) &&
      count(d.fromMs) && count(d.toMs) && d.toMs > d.fromMs && maybeAmount(d.hours) && stats(d.metrics)) && t.days.length <= 732;
}
const validDates = (dates: ReportDate[], inside: (d: string) => boolean) => list(dates, d => record(d) && inside(d.date) &&
  typeof d.usage === "boolean" && list(d.statistics, key => HISTORY_CATEGORIES.includes(key))) && dates.length <= 366;

/** The calendar labels are frozen in the time zone used when saving. The
 * current host may be in a different zone, including on the other side of midnight. */
export function validReport(r: YearReport): boolean {
  if (!record(r) || !count(r.generatedAtMs) || !Number.isSafeInteger(r.fromMs) || r.fromMs > r.generatedAtMs ||
    (r.throughMs !== undefined && (!count(r.throughMs) || r.throughMs < r.fromMs || r.throughMs > r.generatedAtMs)) ||
    !count(r.year) || !validDate(r.through) || r.through.slice(0, 4) !== String(r.year) ||
    !record(r.enabled) || !record(r.coverage) || typeof r.truncated !== "boolean") return false;
  const inside = (date: string) => validDate(date) && date.startsWith(`${r.year}-`) && date <= r.through;
  const starts: string[] = [];
  for (const key of HISTORY_CATEGORIES) {
    const coverage = r.coverage[key];
    if (typeof r.enabled[key] !== "boolean" || (r[key] !== null && (!r.enabled[key] || !record(r[key])))) return false;
    if (coverage !== undefined) {
      if (!record(coverage) || !r[key] || !inside(coverage.firstDay) || !inside(coverage.lastDay) ||
        coverage.firstDay > coverage.lastDay || !count(coverage.days) || !coverage.days || coverage.days > 366) return false;
      starts.push(coverage.firstDay);
    } else if (key !== "service" && key !== "traffic" && r[key] !== null) return false;
  }
  // Copies saved before the curve was read have neither field.
  if ((r.trend != null && !validTrend(r.trend, inside)) || (r.dates !== undefined && !validDates(r.dates, inside))) return false;
  if (r.firstDay !== (starts.sort()[0] ?? null)) return false;
  const { traffic, signal, devices, cells, connection, router, service, messages } = r;
  if (traffic && !validTraffic(traffic, inside, Number(r.through.slice(5, 7)))) return false;
  if (signal && (!metric(signal.lte) || !metric(signal.nr) || !amounts(signal.modeMs) || !amounts(signal.carrierMs) ||
    ![signal.worstLteDay, signal.worstNrDay].every(d => d === null || (record(d) && inside(d.date) && Number.isFinite(d.mean))) ||
    !list(signal.carriers, c => record(c) && typeof c.name === "string" && [c.rsrp, c.rsrq, c.sinr, c.rssi].every(metric)))) return false;
  if (devices && ((devices.distinct === null ? devices.truncated !== true : !count(devices.distinct)) || ![devices.peak, devices.at, devices.average].every(maybeAmount) ||
    !amounts(devices.media) || typeof devices.truncated !== "boolean" ||
    !list(devices.top, d => validDevice(d) && count(d.days)) || devices.top.length > 10)) return false;
  if (cells && (![cells.distinct, cells.neighbors, cells.switches].every(maybeAmount) || typeof cells.truncated !== "boolean" ||
    !list(cells.top, c => record(c) && typeof c.key === "string" && count(c.samples) && value(c.ms)) || cells.top.length > 10)) return false;
  if (connection) {
    const { longest, mostDrops, ...totals } = connection;
    if (!amounts(totals) || (longest !== null && (!record(longest) || !count(longest.at) || !value(longest.durationMs) ||
      typeof longest.complete !== "boolean")) || (mostDrops !== null && (!record(mostDrops) || !inside(mostDrops.date) || !count(mostDrops.count)))) return false;
  }
  if (router && (![router.battery, router.cpu, router.memory, router.temperature].every(metric) || !maybeAmount(router.lastUptimeSec) ||
    (router.observedMs !== undefined && !value(router.observedMs)) ||
    !list(router.sensors, s => record(s) && typeof s.name === "string" && validExtremes(s.temperature)))) return false;
  if (service) {
    const { since, ...totals } = service;
    if (!maybeAmount(since) || !amounts(totals)) return false;
  }
  return !messages || amounts(messages);
}
