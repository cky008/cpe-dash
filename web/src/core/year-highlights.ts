import type { Extremes } from "../../../src/history-period.ts";
import type { HistoryCategory } from "../../../src/history-retention.ts";
import type { YearReport } from "../../../src/year-report.ts";
import { TREND_KEYS, type TrendDay, type TrendKey, type TrendMoment, type TrendStat, type YearTrend, dateState, trendOver } from "../../../src/year-trend.ts";
import type { HourUsage, MonthUsage, Usage } from "../../../src/year-usage.ts";
import type { HistoryRange } from "./history-range.ts";
import type { Locale } from "./i18n.ts";

/** A month as it is shown: the router's count where it stands for the month, else what FengSui measured. */
export const shownMonth = (m: MonthUsage): MonthUsage => (m.router ? { ...m, bytes: m.router.bytes, down: m.router.down, up: m.router.up } : m);
/** The year as it is shown: its months as they are shown, added up. */
export const shownYear = (u: { total: Usage; shown?: Pick<Usage, "bytes" | "down" | "up"> }): Pick<Usage, "bytes" | "down" | "up"> => u.shown ?? u.total;

export type Scene = "usage" | "day" | "night" | "speed" | "devices" | "radio" | "end";
/** One more chapter, only for dates where the history curve is all that remains. */
export type StoryScene = Scene | "curve";

const categoryOf = (key: TrendKey) => key.endsWith("Bps") ? "traffic" : key.endsWith("Celsius") ? "router" : "signal";
const CHARTS = { traffic: "throughput", signal: "signal", router: "temperature" } as const;
/** The history chart for some curves: speed if there is any, then signal, then temperature. */
export const chartOf = (metrics: YearTrend["metrics"]): HistoryRange["metric"] =>
  CHARTS[categoryOf(TREND_KEYS.find(key => metrics[key]) ?? "downloadBps")];
type Dated = Pick<YearReport, "dates" | "trend">;
const datesOf = (d: TrendDay) => d.through ? [d.date, d.through] : [d.date];

/** Dates known from the curve alone, for one subject or as a whole. */
export function onlyCurve(r: Dated, subject?: HistoryCategory | "usage"): string[] {
  const dates = new Set((r.trend?.days ?? []).flatMap(datesOf));
  return [...dates].filter(date => dateState(r, date, subject) === "trend").sort();
}

/** The part of a category that only the curve covers, including hours before its statistics began.
 * SINR alone does not count on a date with signal statistics: some of these never kept it. */
export function curveOf(r: Dated, category: HistoryCategory) {
  const days = (r.trend?.days ?? []).filter(d => TREND_KEYS.some(key => d.metrics[key] && categoryOf(key) === category &&
    (!key.endsWith("SinrDb") || datesOf(d).some(date => dateState(r, date, category) === "trend"))));
  const first = days[0], last = days.at(-1);
  return first && last ? {
    first: first.date, last: last.through ?? last.date, count: new Set(days.flatMap(datesOf)).size,
    fromMs: first.fromMs, toMs: Math.max(...days.map(d => d.toMs)),
    metric: category === "traffic" || category === "router" ? CHARTS[category] : "signal" as const,
  } : null;
}

/** Only the dates with no statistics at all, unlike `trend.metrics`, which also holds the hours before the
 * statistics began on their first day. Readings that a date with statistics has a part in are left out. */
export function curveStory(r: Dated) {
  const dates = onlyCurve(r);
  const days = (r.trend?.days ?? []).filter(d => datesOf(d).some(date => dates.includes(date)));
  return {
    dates, facts: trendOver(days.filter(d => !d.shared && datesOf(d).every(date => dates.includes(date)))), shared: days.filter(d => d.shared),
    fromMs: Math.min(...days.map(d => d.fromMs)), toMs: Math.max(...days.map(d => d.toMs)), metric: chartOf(trendOver(days)),
  };
}

/** Every date from the first record on, by what is left of it. Null for a copy that never listed its dates. */
export function dateCounts(r: YearReport) {
  const curve = r.trend?.firstDay;
  const from = curve && (!r.firstDay || curve < r.firstDay) ? curve : r.firstDay;
  if (!r.dates || !from) return null;
  const counts = { statistics: 0, trend: 0, none: 0, unknown: 0 };
  for (const { date } of annualGrid(r.year).rows) if (date >= from && date <= r.through) counts[dateState(r, date)]++;
  return counts;
}

/** A curve knows only the bucket of a peak. Its end is written to the second when it is not a full minute. */
export function momentRange({ from, to }: { from: number; to: number }, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    ...(to % 60_000 ? { second: "2-digit" } : {}), timeZoneName: "short" }).formatRange(from, to);
}

/** Summaries for the story and the analysis use the exact same denominators.
 * Missing hours are gaps. A measured zero can contribute a date to the daily average. */
export function yearHighlights(report: YearReport) {
  const { traffic, signal, connection, devices, trend } = report;
  const days = traffic?.days.filter(d => d.bytes != null) ?? [];
  const measured = days.length ? { days: days.length, first: days[0]!.date, last: days.at(-1)!.date } : null;
  const total = traffic?.total.bytes;
  const dayRatio = total && traffic?.busiestDay && days.length > 1 ? traffic.busiestDay.bytes! / (total / days.length) : null;
  const hourlyDays = traffic?.days.filter(d => d.hours.some(h => h.bytes != null)).length ?? 0;
  // Weight every observed sample equally, including zero. Daily averages cannot be averaged again.
  const rate = (v?: Extremes | null, both?: TrendStat): { mean: number; peak: number; when: TrendMoment } | null =>
    both ? { mean: both.sum / both.count, peak: both.max, when: both.maxWhen } :
    v?.count ? { mean: v.sum / v.count, peak: v.max, when: { at: v.maxAt } } : null;
  const download = rate(traffic?.dl, trend?.combined.downloadBps), upload = rate(traffic?.ul, trend?.combined.uploadBps);
  const hours: (number | null)[] = Array.from({ length: 24 }, () => null);
  for (const weekday of traffic?.heatmap ?? []) {
    weekday.forEach((value, i) => { if (value !== null) hours[i] = (hours[i] ?? 0) + value; });
  }
  const max = Math.max(...hours.map(n => n ?? 0));
  const peakHour = max > 0 ? hours.indexOf(max) : null;
  const modes = signal?.modeMs;
  const nr = (modes?.SA ?? 0) + (modes?.NSA ?? 0);
  const known = nr + (modes?.LTE ?? 0) + (modes?.WCDMA ?? 0);
  const fiveG = known ? nr / known : null;
  const online = connection?.onlineMs ?? 0, observed = online + (connection?.offlineMs ?? 0);
  const wan = observed ? online / observed : null;
  const scenes: StoryScene[] = [];
  if (total != null) scenes.push("usage");
  if (traffic?.busiestDay?.bytes) scenes.push("day");
  if (peakHour !== null) scenes.push("night");
  if (download || upload) scenes.push("speed");
  if (devices?.distinct != null || devices?.peak != null) scenes.push("devices");
  if (fiveG !== null || wan !== null) scenes.push("radio");
  if (onlyCurve(report).length) scenes.push("curve");
  scenes.push("end");
  return { scenes, measured, dayRatio, hours, hourlyDays, peakHour, fiveG, wan, download, upload };
}

/** The daemon has assigned calendar dates. Never reinterpret them in the browser's timezone. */
export function annualGrid(year: number) {
  const first = Date.UTC(year, 0, 1);
  const lead = (new Date(first).getUTCDay() + 6) % 7;
  const length = (Date.UTC(year + 1, 0, 1) - first) / 86_400_000;
  const rows = Array.from({ length }, (_, i) => ({
    date: new Date(first + i * 86_400_000).toISOString().slice(0, 10),
    week: Math.floor((i + lead) / 7),
    weekday: (i + lead) % 7,
  }));
  return { rows, columns: Math.ceil((length + lead) / 7) };
}

/** A calendar date in the report's year, independent of the browser's locale and time zone. */
export function typedDay(raw: string, year: number): string | null {
  const text = raw.normalize("NFKC").trim();
  const compact = /^(?:(\d{4}))?(\d{2})(\d{2})$/.exec(text);
  const parts = compact ?? /^(?:(\d{4})[-./年])?(\d{1,2})[-./月](\d{1,2})日?$/.exec(text);
  if (!parts || (parts[1] && Number(parts[1]) !== year)) return null;
  const month = Number(parts[2]), day = Number(parts[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10) : null;
}

export function hourSlots(hours: HourUsage[]): (HourUsage | null)[] {
  const slots = Array.from({ length: 24 }, () => [] as HourUsage[]);
  for (const h of hours) slots[h.hour]!.push(h);
  return slots.flatMap<HourUsage | null>(list => list.length ? list.sort((a, b) => a.at - b.at) : [null]);
}
