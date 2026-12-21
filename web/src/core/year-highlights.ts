import type { Extremes } from "../../../src/history-period.ts";
import type { YearReport } from "../../../src/year-report.ts";
import type { HourUsage } from "../../../src/year-usage.ts";

export type Scene = "usage" | "day" | "night" | "speed" | "devices" | "radio" | "end";

/** Summaries for the story and the analysis use the exact same denominators.
 * Missing hours are gaps. A measured zero can contribute a date to the daily average. */
export function yearHighlights({ traffic, signal, connection, devices }: YearReport) {
  const days = traffic?.days.filter(d => d.bytes != null) ?? [];
  const measured = days.length ? { days: days.length, first: days[0]!.date, last: days.at(-1)!.date } : null;
  const total = traffic?.total.bytes;
  const dayRatio = total && traffic?.busiestDay && days.length > 1 ? traffic.busiestDay.bytes! / (total / days.length) : null;
  const hourlyDays = traffic?.days.filter(d => d.hours.some(h => h.bytes != null)).length ?? 0;
  // Weight every observed sample equally, including zero. Daily averages cannot be averaged again.
  const rate = (v?: Extremes | null) => v?.count ? { mean: v.sum / v.count, peak: v.max, at: v.maxAt } : null;
  const download = rate(traffic?.dl), upload = rate(traffic?.ul);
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
  const scenes: Scene[] = [];
  if (total != null) scenes.push("usage");
  if (traffic?.busiestDay?.bytes) scenes.push("day");
  if (peakHour !== null) scenes.push("night");
  if (download || upload) scenes.push("speed");
  if (devices?.distinct != null || devices?.peak != null) scenes.push("devices");
  if (fiveG !== null || wan !== null) scenes.push("radio");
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
