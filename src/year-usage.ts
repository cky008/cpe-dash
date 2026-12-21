import type { GlobalTelemetrySnapshot } from "./cpe-domain.ts";
import { addUsage as accumulate, type CycleReading, type HistoryDay, type HistoryPeriod, type PeriodTraffic, cycleReading } from "./history-period.ts";
import { measuredTraffic } from "./traffic-measurements.ts";
import { MODES, combine, maximum, sumKeys } from "./year-stats.ts";

export type Usage = Pick<PeriodTraffic, "bytes" | "down" | "up" | "measuredMs">;
export type HourUsage = Usage & { hour: number; at: number; meanBps: number | null };
export type DayUsage = Usage & { date: string; hours: HourUsage[] };
const empty = (): Usage => ({ bytes: null, down: null, up: null, measuredMs: 0 });

/** The last observed counters are context only. Their starting point can precede January 1. */
function counters(snapshot: GlobalTelemetrySnapshot | null) {
  const m = snapshot && measuredTraffic(snapshot.traffic);
  if (!snapshot || !m) return null;
  const totalDown = m.totalDownloadBytes?.toString() ?? null;
  const totalUp = m.totalUploadBytes?.toString() ?? null;
  const cycle = cycleReading(snapshot, m);
  if (!cycle && totalDown === null && totalUp === null) return null;
  return { at: snapshot.capturedAtMs, totalDown, totalUp, cycle };
}

function usageByDay(records: HistoryDay[], hours: HistoryPeriod[]) {
  const all = new Map<string, DayUsage>();
  function daily(date: string): DayUsage {
    const existing = all.get(date);
    if (existing) return existing;
    const day = { ...empty(), date, hours: [] };
    all.set(date, day);
    return day;
  }
  for (const d of records) if (d.traffic) accumulate(daily(d.date), d.traffic);
  // Separate slices with different local midnights can describe the very
  // same hour. Coalesce only identical clock labels *and* absolute hours,
  // keeping the two occurrences of a repeated autumn hour distinct.
  const counts = new Map<HourUsage, number>();
  for (const h of hours) if (h.traffic) {
    const day = daily(h.date);
    let value = day.hours.find(item => item.hour === h.hour && item.at === h.epochMs);
    if (!value) {
      value = { ...empty(), hour: h.hour, at: h.epochMs, meanBps: null };
      day.hours.push(value);
    }
    accumulate(value, h.traffic);
    const rate = h.traffic.dl;
    if (rate?.count) {
      const prior = counts.get(value) ?? 0;
      value.meanBps = ((value.meanBps ?? 0) * prior + rate.sum) / (prior + rate.count);
      counts.set(value, prior + rate.count);
    }
  }
  return [...all.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export function yearUsage(records: HistoryDay[], hours: HistoryPeriod[], monthsInYear: number, generatedAtMs: number, snapshot: GlobalTelemetrySnapshot | null, signal: boolean) {
  const current = counters(snapshot);
  const days = usageByDay(records, hours);
  const cycles: CycleReading[] = [];
  let previousClosed = false;
  const segments = records.flatMap(day => (day.cycles ?? []).map((reading, i) => ({ reading, i })));
  for (const { reading, i } of segments.sort((a,b) => a.reading.at - b.reading.at)) {
    const { separate, firstBytes, closed, at, start, bytes, limit, over } = reading;
    const c = { at, start, bytes, limit, over };
    if (c.at > generatedAtMs) continue;
    const last = cycles.at(-1);
    // Honor explicit continuations when returning to a previous local day.
    // In older journals only the first segment can continue the preceding day.
    const continues = separate === false || (!i && !separate);
    if (!previousClosed && continues && last && last.start === c.start && BigInt(last.bytes) <= BigInt(firstBytes ?? c.bytes)) cycles[cycles.length - 1] = { ...c };
    else cycles.push({ ...c });
    previousClosed = closed === true;
  }
  if (!days.length && !cycles.length && !current) return null;

  const months = Array.from({ length: monthsInYear }, (_, i) => ({ month: i + 1, ...empty() }));
  const total = empty(), weekday = empty(), weekend = empty();
  const heatmap = Array.from({ length: 7 }, () => Array<number | null>(24).fill(null));
  const byTime = Array.from({ length: 24 }, (_, hour) => ({ hour, bytes: 0, days: 0 }));
  for (const day of days) {
    const month = months[Number(day.date.slice(5, 7)) - 1];
    if (!month) continue;
    // Calendar dates are already local. Use UTC solely to find their weekday without a zone shift.
    const index = (new Date(day.date).getUTCDay() + 6) % 7;
    const row = heatmap[index]!;
    accumulate(index >= 5 ? weekend : weekday, day);
    accumulate(month, day);
    accumulate(total, day);
    const seen = new Set<number>();
    for (const h of day.hours) {
      if (h.bytes === null) continue;
      row[h.hour] = (row[h.hour] ?? 0) + h.bytes;
      const slot = byTime[h.hour]!;
      if (h.bytes > 0 && !seen.has(h.hour)) {
        seen.add(h.hour);
        slot.days++;
      }
      slot.bytes += h.bytes;
    }
  }

  // Hours explain a day but do not get added on top of it. Counts can cover less time than the daily tier.
  const hourly = days.flatMap(d => d.hours);
  // Older archives have only at/hour. New summaries keep the original
  // calendar date even when a client requests no day-by-day detail.
  const dated = (h: HourUsage | null): (HourUsage & { date?: string }) | null => {
    if (!h) return null;
    const day = days.find(d => d.hours.includes(h));
    return day ? { ...h, date: day.date } : h;
  };
  const busiest = maximum(days, d => d.bytes);
  const popular = byTime.filter(t => t.days > 0).sort((a, b) => b.days - a.days || b.bytes - a.bytes);
  const modes = signal ? sumKeys(MODES, records.map(r => r.traffic?.byRat)) : {};
  return {
    total, months, days, heatmap, weekday, weekend, current,
    byRat: Object.keys(modes).length ? modes : null,
    cycles,
    busiestDay: busiest ? { date: busiest.date, bytes: busiest.bytes } : null,
    busiestHour: dated(maximum(hourly, h => h.bytes)),
    fastestHour: dated(maximum(hourly, h => h.meanBps)),
    favoriteHour: popular[0] ?? null,
    resets: records.reduce((n, d) => n + (d.traffic?.resets ?? 0), 0),
    dl: combine(records.map(d => d.traffic?.dl)),
    ul: combine(records.map(d => d.traffic?.ul)),
  };
}
