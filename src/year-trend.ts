import { type Extremes, type HistoryDay, calendarDate } from "./history-period.ts";
import { HOUR, type HistoryCategory } from "./history-retention.ts";
import type { TimeSeriesRingBuffer, TimeSeriesSlotRecord } from "./timeseries.ts";
import type { Steps } from "./turns.ts";
import { combine } from "./year-stats.ts";

/**
 * What the retained curve can still show for the time before the calendar statistics began.
 * Releases before them kept only the curve: a sum, a sample count and both extremes for each
 * bucket. That is evidence of a rate, a signal level or a temperature. It is no evidence of bytes used, time
 * online, devices or events, so none of these is ever derived from it.
 */
export type CurveSource = Pick<TimeSeriesRingBuffer, "curve">;
export const TREND_KEYS = ["downloadBps", "uploadBps", "lteRsrpDbm", "lteSinrDb", "nrRsrpDbm", "nrSinrDb", "temperatureCelsius"] as const;
export type TrendKey = typeof TREND_KEYS[number];

/** A statistic knows the time of its reading. A curve knows only the bucket: from, up to but not including to. */
export type TrendMoment = { at: number } | { from: number; to: number };
export interface TrendStat {
  /** The mean is sum / count. The count belongs to this metric alone. */
  sum: number;
  count: number;
  min: number;
  max: number;
  minWhen: TrendMoment;
  maxWhen: TrendMoment;
}
export interface TrendDay {
  date: string;
  /** Only when one retained bucket runs across local midnight and nothing finer is left to split it.
   * The figures then belong to both dates together, never to one of them. */
  through?: string;
  /** Only when the statistics began inside one daily bucket and nothing finer is left to split it.
   * The figures then include readings the statistics already hold: show them for the date, but add
   * them to nothing. `YearTrend.metrics` leaves them out. */
  shared?: true;
  /** First and last bucket that contributed. Pass these to the history chart as they are. */
  fromMs: number;
  toMs: number;
  /** Hourly buckets with a sample. Not time online. Null once only daily buckets remain. */
  hours: number | null;
  metrics: Partial<Record<TrendKey, TrendStat>>;
}
export interface YearTrend {
  firstDay: string;
  lastDay: string;
  /** The curve alone, outside every interval the statistics already measured. */
  metrics: Partial<Record<TrendKey, TrendStat>>;
  /** Statistics and curve together, weighted by samples, with a key for every metric in `days`. */
  combined: Partial<Record<TrendKey, TrendStat>>;
  days: TrendDay[];
}
/** A date with calendar statistics. `usage` means that bytes were measured, not merely a rate. */
export interface ReportDate {
  date: string;
  statistics: HistoryCategory[];
  usage: boolean;
}

interface Metric {
  channel: Exclude<keyof TimeSeriesSlotRecord, "epochMs" | "sampleCount">;
  category: HistoryCategory;
  measured: (row: HistoryDay) => Extremes | undefined;
}
const sinr = (name: string) => (row: HistoryDay) => row.carriers?.find(c => c.name === name)?.sinr;
const METRICS: Record<TrendKey, Metric> = {
  downloadBps: { channel: "dl", category: "traffic", measured: r => r.traffic?.dl },
  uploadBps: { channel: "ul", category: "traffic", measured: r => r.traffic?.ul },
  lteRsrpDbm: { channel: "lteRsrp", category: "signal", measured: r => r.signal?.lte },
  // Only the daily statistics keep SINR, so a day rebuilt from its hours can still get it from the curve.
  lteSinrDb: { channel: "lteSinr", category: "signal", measured: sinr("LTE") },
  nrRsrpDbm: { channel: "nrRsrp", category: "signal", measured: r => r.signal?.nr },
  nrSinrDb: { channel: "nrSinr", category: "signal", measured: sinr("NR") },
  temperatureCelsius: { channel: "temp", category: "router", measured: r => r.router?.temperature },
};

interface Span { first: number; last: number; count: number }

/** Merge the daily and hourly records of the same time. Both ends are inclusive. An hour
 * and its day hold the same readings, so the larger count stands for both. */
function spansOf(rows: readonly HistoryDay[], measured: Metric["measured"]): Span[] {
  const out: Span[] = [];
  for (const row of rows.filter(r => measured(r)?.count).sort((a, b) => a.first - b.first)) {
    const { first, last } = row, { count } = measured(row)!;
    const previous = out.at(-1);
    if (previous && first <= previous.last) {
      previous.last = Math.max(previous.last, last);
      previous.count = Math.max(previous.count, count);
    } else out.push({ first, last, count });
  }
  return out;
}

function overlap(spans: readonly Span[], start: number, end: number): "none" | "part" | "all" {
  let low = 0, high = spans.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (spans[middle]!.last < start) low = middle + 1;
    else high = middle;
  }
  const span = spans[low];
  if (!span || span.first >= end) return "none";
  return span.first <= start && span.last >= end - 1 ? "all" : "part";
}

/** Does the bucket hold more readings than all the statistics touching it could account for? Those of
 * a day ending later are counted in full, so a bucket is never taken for old without proof. */
const exceeds = (spans: readonly Span[], start: number, end: number, count: number): boolean =>
  count > spans.reduce((n, s) => s.last >= start && s.first < end ? n + s.count : n, 0);

const startOf = (w: TrendMoment) => "at" in w ? w.at : w.from;
/** On a tie keep the exact time of the reading, then the earlier bucket. */
const better = (a: TrendMoment, b: TrendMoment) => "at" in a === "at" in b ? startOf(a) < startOf(b) : "at" in a;

function merge(into: TrendStat | undefined, value: TrendStat): TrendStat {
  if (!into) return { ...value };
  into.sum += value.sum;
  into.count += value.count;
  if (value.min < into.min || (value.min === into.min && better(value.minWhen, into.minWhen))) {
    into.min = value.min;
    into.minWhen = value.minWhen;
  }
  if (value.max > into.max || (value.max === into.max && better(value.maxWhen, into.maxWhen))) {
    into.max = value.max;
    into.maxWhen = value.maxWhen;
  }
  return into;
}

/** One figure per metric for a choice of days, such as those with nothing but a curve. */
export function trendOver(days: readonly TrendDay[]): Partial<Record<TrendKey, TrendStat>> {
  const out: Partial<Record<TrendKey, TrendStat>> = {};
  for (const key of TREND_KEYS) {
    for (const { metrics: { [key]: value } } of days) if (value) out[key] = merge(out[key], value);
  }
  return out;
}

interface TrendInput {
  curve: CurveSource;
  /** The periods counted in this report. */
  days: readonly HistoryDay[];
  /** All periods with statistics, including those this report leaves out. */
  observed: readonly HistoryDay[];
  enabled: Readonly<Record<HistoryCategory, boolean>>;
  fromMs: number;
  throughMs: number;
  generatedAtMs: number;
}

/**
 * Statistics win: a bucket sharing any time with them is split into finer ones, and a piece that still
 * overlaps is left out of `metrics`. While minutes are retained that is a few seconds. Once only a daily
 * bucket is left the day still appears, marked as shared. Nothing is counted twice.
 * Dates use the daemon's present time zone, because a curve never kept the one it was recorded in.
 */
export function* buildTrend({ curve, days, observed, enabled, fromMs, throughMs, generatedAtMs }: TrendInput): Steps<YearTrend | null> {
  const active = TREND_KEYS.filter(key => enabled[METRICS[key].category])
    .map(key => ({ key, ...METRICS[key], spans: spansOf(observed, METRICS[key].measured) }));
  if (!active.length) return null;
  const toMs = throughMs + 1;
  // The bucket in progress ends at the report. A bucket across New Year stays longer than its year.
  const endOf = (end: number) => Math.min(end, generatedAtMs + 1);
  let day = { start: 0, end: 0, date: "" };
  const dayAt = (at: number) => {
    if (at < day.start || at >= day.end) {
      const d = new Date(at);
      const [y, m, n] = [d.getFullYear(), d.getMonth(), d.getDate()];
      day = { start: new Date(y, m, n).getTime(), end: new Date(y, m, n + 1).getTime(), date: calendarDate(d) };
    }
    return day;
  };
  const groups = new Map<string, TrendDay & { buckets: Set<number> }>();
  const cut = new Set<TrendKey>();
  yield* curve.curve(generatedAtMs, fromMs, toMs, (row, start, bucketEnd) => {
    const end = endOf(bucketEnd);
    if (end <= start) return "skip";
    const states = active.filter(m => row[m.channel].count).map(m => overlap(m.spans, start, end));
    if (states.every(state => state === "all")) return "skip";
    return states.includes("part") || start < fromMs || end > toMs || end > dayAt(start).end ? "split" : "keep";
  }, (row, start, bucketEnd) => {
    const end = endOf(bucketEnd);
    if (start < fromMs || end > toMs) return;
    const { date } = dayAt(start);
    const through = dayAt(end - 1).date;
    const when = { from: start, to: end };
    for (const { key, channel, spans } of active) {
      const { sum, count, min, max } = row[channel];
      if (!count) continue;
      const state = overlap(spans, start, end);
      // Only where the statistics began. A later gap in them is a gap in the curve as well.
      const began = state === "part" && start < spans[0]!.first;
      if (began && bucketEnd - start > 60_000) cut.add(key);
      const shared = began && bucketEnd - start > HOUR && exceeds(spans, start, end, count);
      if (state !== "none" && !shared) continue;
      const id = `${date}/${through}/${shared}`;
      let group = groups.get(id);
      if (!group) {
        group = { date, ...(through === date ? {} : { through }), ...(shared ? { shared } : {}), fromMs: start, toMs: end, hours: 0, metrics: {}, buckets: new Set() };
        groups.set(id, group);
      }
      group.fromMs = Math.min(group.fromMs, start);
      group.toMs = Math.max(group.toMs, end);
      if (bucketEnd - start > HOUR) group.hours = null;
      else group.buckets.add(Math.floor(start / HOUR));
      group.metrics[key] = merge(group.metrics[key], { sum, count, min, max, minWhen: when, maxWhen: when });
    }
  });
  if (!groups.size) return null;
  // The curve kept running beside the statistics, so on its own it also holds each reading once.
  const wholeCurve = function* (): Steps<YearTrend["metrics"]> {
    const out: YearTrend["metrics"] = {};
    yield* curve.curve(generatedAtMs, fromMs, toMs, (_, start, bucketEnd) =>
      start < fromMs || endOf(bucketEnd) > toMs ? "split" : "keep", (row, start, bucketEnd) => {
      const end = endOf(bucketEnd), when = { from: start, to: end };
      if (start < fromMs || end > toMs || end <= start) return;
      for (const { key, channel } of active) {
        const { sum, count, min, max } = row[channel];
        if (cut.has(key) && count) out[key] = merge(out[key], { sum, count, min, max, minWhen: when, maxWhen: when });
      }
    });
    return out;
  };
  const list = [...groups.values()].sort((a, b) => a.fromMs - b.fromMs)
    .map(({ buckets, ...group }): TrendDay => ({ ...group, hours: group.hours === null ? null : buckets.size }));
  const metrics = trendOver(list.filter(d => !d.shared)), combined: YearTrend["combined"] = {};
  const whole = cut.size ? yield* wholeCurve() : {};
  for (const { key, measured } of active) {
    if (!list.some(d => d.metrics[key])) continue;
    const reading = combine(days.map(measured));
    const known: TrendStat | undefined = reading ? { sum: reading.sum, count: reading.count, min: reading.min, max: reading.max,
      minWhen: { at: reading.minAt }, maxWhen: { at: reading.maxAt } } : undefined;
    const old = metrics[key], all = whole[key];
    const joined = known && old ? merge({ ...known }, old) : known ?? old;
    if (!all || (joined && joined.count >= all.count)) {
      if (joined) combined[key] = { ...joined };
      continue;
    }
    // Both ways count each reading once. Take the one holding more, and the exact time of an extreme if known.
    combined[key] = { ...all };
    if (known && known.min <= all.min) Object.assign(combined[key], { min: known.min, minWhen: known.minWhen });
    if (known && known.max >= all.max) Object.assign(combined[key], { max: known.max, maxWhen: known.maxWhen });
  }
  return {
    firstDay: list[0]!.date, lastDay: list.reduce((last, d) => (d.through ?? d.date) > last ? d.through ?? d.date : last, ""),
    metrics, combined, days: list,
  };
}

export const coversDate = (d: Pick<TrendDay, "date" | "through">, date: string): boolean => d.date <= date && date <= (d.through ?? d.date);

/** `statistics`: this subject was measured that day (a curve may add the hours before it began).
 * `trend`: only a curve is left. `none`: neither exists. `unknown`: a copy saved before
 * dates were listed, which must not be shown as an empty day. */
export type DateState = "statistics" | "trend" | "none" | "unknown";

/** Ask about one subject, or leave it out to ask about the date as a whole. */
export function dateState(report: { dates?: ReportDate[]; trend?: YearTrend | null }, date: string, subject?: HistoryCategory | "usage"): DateState {
  if (!report.dates) return "unknown";
  const known = report.dates.find(d => d.date === date);
  if (known && (subject === undefined || (subject === "usage" ? known.usage : known.statistics.includes(subject)))) return "statistics";
  const category = subject === "usage" ? "traffic" : subject;
  const trend = report.trend?.days.some(d => coversDate(d, date) &&
    TREND_KEYS.some(key => d.metrics[key] && (category === undefined || METRICS[key].category === category)));
  return trend ? "trend" : "none";
}
