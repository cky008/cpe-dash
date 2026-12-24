import type { GlobalTelemetrySnapshot } from "./cpe-domain.ts";
import { addUsage as accumulate, beyondLine, otherSource, type CycleReading, type HistoryDay, type HistoryPeriod, type PeriodTraffic, calendarDate, cycleReading } from "./history-period.ts";
import { measuredTraffic } from "./traffic-measurements.ts";
import { MODES, combine, maximum, sumKeys } from "./year-stats.ts";

export type Usage = Pick<PeriodTraffic, "bytes" | "down" | "up" | "measuredMs">;
export type HourUsage = Usage & { hour: number; at: number; meanBps: number | null };
export type DayUsage = Usage & { date: string; hours: HourUsage[] };
const empty = (): Usage => ({ bytes: null, down: null, up: null, measuredMs: 0 });

/**
 * The router's own count of a calendar month: the last reading, taken in the month, of a counter that FengSui
 * saw cleared as the month began. The router's own date of that will do, or how long it says it was connected, and readings an earlier version left count unless they are shown to be of another time. It stands for the month where FengSui's own record of it has gaps.
 */
export interface RouterMonth {
  bytes: number;
  down: number | null;
  up: number | null;
  /** When that reading was taken. */
  at: number;
  /** The day of that reading, where the count stops well before the month (or the report) does, or an earlier version took it: it is the month's up to then. */
  until?: string;
}
export type MonthUsage = Usage & { month: number; router?: RouterMonth };

/** The months as they are shown, added up. Null when no month shows the router's count: the year is then FengSui's own sum. */
export function monthsAsShown(months: MonthUsage[]): Pick<Usage, "bytes" | "down" | "up"> | null {
  if (!months.some(m => m.router)) return null;
  const sum = empty();
  for (const m of months) accumulate(sum, m.router ? { ...m.router, measuredMs: 0 } : m);
  return { bytes: sum.bytes, down: sum.down, up: sum.up };
}

/**
 * How much of a month may go unmeasured before its record has a gap. Readings a few seconds apart never add
 * up to the second, an upgrade takes a minute, and with a slow poll the first reading after New Year comes
 * minutes into January.
 */
const GAP_SLACK_MS = 10 * 60_000;
/**
 * How far from the start or the end of FengSui's month the router may clear its counter: clocks that differ
 * by seconds, or a daemon left in UTC beside a router on local time. No zone is further from UTC than this.
 */
const EDGE_SLACK_MS = 14 * 3_600_000;
/** Counts closer than this are the same count: the days then add up to the month, and nothing needs a mark. */
const SAME_COUNT = 0.01;
/**
 * A counter was cleared when it is read again at no more than a tenth of what it held. A router that loses
 * its last unsaved bytes in a reboot also shows less than before, but nearly all of it.
 */
const CLEARED_TO = 10n;
/** A count lower by no more than a tenth lost its last unsaved bytes. It is still the same counter. */
const LOST_AT_MOST = 10n;

/** Readings of one counter with one cycle start, on one day, in the order FengSui took them: the count never fell between them. */
interface Stretch {
  /** When its first reading was taken: not before, and not after. The two differ where an older journal did not keep the time. */
  notBefore: number;
  notAfter: number;
  /** The last of the readings, and the cycle start it was read with. */
  at: number;
  start: string | null;
  bytes: string;
  down?: string | undefined;
  up?: string | undefined;
  /** The count at its first reading. */
  begun: bigint;
  /** The day the router itself said it last cleared, or null. Undefined where an earlier version took the readings: it did not keep it. */
  cleared: string | null | undefined;
  /** How long the router said, with the last reading, that it was connected since it cleared this counter, and since it cleared its totals. */
  connectedSec: number | undefined;
  totalConnectedSec: number | undefined;
  /**
   * What the first reading says beside the last one of the stretch before it.
   * `same`: the count did not fall, or by a few unsaved bytes. It is the same counter, whatever its start says and however long nobody read it.
   * `cleared`: FengSui saw the counter begin again.
   * `other`: neither is known. Another router or SIM, a count well below what it was, or one no line can have reached.
   */
  is: "same" | "cleared" | "other";
}

/** The router's counters as FengSui read them, oldest first. */
function stretchesOf(days: HistoryDay[]): Stretch[] {
  const readings = days.flatMap(day => (day.cycles ?? []).map((c, i) => ({ ...c, day, lost: day.truncated === true && i === 7 })))
    .sort((a, b) => a.at - b.at);
  const all: Stretch[] = [];
  let before: typeof readings[number] | undefined;
  for (const row of readings) {
    // An earlier version, gone back to for a while, does not say whose counter it read: the one read before it
    const c = { ...row, source: row.source ?? (before?.closed ? undefined : before?.source) };
    // Without `firstBytes` the last reading is the only one. An older journal kept no time for the first of
    // several: it came after the day began and after the stretch before it, and no later than the last
    const first = c.firstAt ?? (c.firstBytes === undefined ? c.at : undefined);
    const held = before && BigInt(before.bytes), now = BigInt(c.firstBytes ?? c.bytes);
    let is: Stretch["is"] = "other";
    // `closed`: FengSui itself cleared the counter, or another router or SIM came. `lost`: a day keeps eight
    // stretches, and those before its last one may have been dropped. What came between is not known then
    if (held !== undefined && !before!.closed && !c.lost && !otherSource(before!.source, c.source)) {
      // A count of nothing cannot fall, so nothing shows that it was cleared
      const fell = held > 0n && now * CLEARED_TO <= held, since = (first ?? c.at) - before!.at;
      // Neither a cleared counter nor one that went on holds more than the line carries in that time
      if (beyondLine(fell ? now : now - held, since)) is = "other";
      else if (fell) is = "cleared";
      // `separate`: the journal saw a direction fall though the total did not, or a count that no usage explains
      else if (now >= held ? c.separate !== true : (held - now) * LOST_AT_MOST <= held) is = "same";
    }
    all.push({
      notBefore: first ?? Math.max(c.day.first, before?.at ?? 0), notAfter: first ?? c.at,
      at: c.at, start: c.start, bytes: c.bytes, down: c.downloadBytes, up: c.uploadBytes, begun: now, cleared: c.cleared,
      connectedSec: c.connectedSec, totalConnectedSec: c.totalConnectedSec, is,
    });
    before = c;
  }
  return all;
}

/**
 * The first stretch of the counter read in `all[i]`: as far back as it did not fall. -1 when a counter was read
 * before it and it is not known to have been cleared since: it may hold what was used before.
 */
function counterBegins(all: Stretch[], i: number): number {
  while (i > 0 && all[i]!.is === "same") i--;
  return i === 0 || all[i]!.is === "cleared" ? i : -1;
}

/**
 * Whether how long the router was connected shows that this counter began within 14 hours of `from`. It was not
 * connected for longer than the counter has run, so the counter began no later than that long ago. And the day the
 * router names is the one on which it cleared its totals. They count on when a new month clears this counter alone:
 * the time they were connected for before it did so passed between that day and the start of this counter.
 * A router that names the 1st itself is judged by that date alone, and 0 is no time: some routers never count it.
 */
function beganAbout(s: Stretch, from: number): boolean {
  const { cleared, connectedSec: month, totalConnectedSec: total } = s;
  // The totals run for at least as long as the month. The day being before the month, `earliest` would be too early anyway
  if (!cleared || cleared >= calendarDate(new Date(from)) || !month || total === undefined || total < month) return false;
  const latest = s.at - month * 1000;
  const earliest = new Date(Number(cleared.slice(0, 4)), Number(cleared.slice(5, 7)) - 1, Number(cleared.slice(8))).getTime() + (total - month) * 1000;
  // Connected for longer than since that day, the totals were not cleared on it
  return earliest <= latest && earliest >= from - EDGE_SLACK_MS && latest <= from + EDGE_SLACK_MS;
}

/**
 * The first stretch of the counter that counted this month from its start, as an index into `all`, and the starts
 * that its readings in the month may name, the likelier first. Null when nothing does. A cycle start that says the
 * 1st shows nothing: it may only be worked out from the billing day.
 */
function monthBegins(all: Stretch[], from: number, to: number): { first: number; starts: (string | null)[] } | null {
  const label = calendarDate(new Date(from));
  // FengSui saw the counter cleared about when the month began: it read the old count no more than 14 hours
  // before, and the new one no more than 14 hours after
  const seen = all.findLastIndex((s, i) => s.is === "cleared" && all[i - 1]!.at >= from - EDGE_SLACK_MS && s.notAfter <= from + EDGE_SLACK_MS);
  // A new day that is not the 1st, named by the router itself, is its word that this count began on another one:
  // most likely it is another card's or router's. A start worked out from the billing day is not its word. An
  // earlier version kept what the router named as the start alone. Cleared hours before FengSui's month began,
  // its first readings can still name the month before: then the 1st from midnight
  if (seen >= 0) {
    const { start } = all[seen]!, old = all[seen - 1]!;
    // The first day it names of this counter: the first readings may name none. What it says after the month is
    // over takes nothing from it
    let day = all[seen]!.cleared;
    for (let i = seen + 1; !day && all[i]?.is === "same" && all[i]!.at < to; i++) day = all[i]!.cleared;
    if (!day || day === label || day === (old.cleared === undefined ? old.start : old.cleared)) return { first: seen, starts: [label, start] };
  }
  // The router's own word, kept with a reading taken in the month: it last cleared on the 1st
  const told = all.findLastIndex(s => s.cleared === label && s.at < to);
  // The date alone does not do where an earlier reading shows that the count was not cleared. Nor for a
  // counter that was read before the month began and is not lower since
  const begun = told < 0 ? -1 : counterBegins(all, told);
  if (begun >= 0 && all[begun]!.notBefore >= from - EDGE_SLACK_MS) return { first: begun, starts: [all[told]!.start] };
  // How long it says it was connected, with a reading taken in the month. What was read more than 14 hours before
  // the month is then the counter's before it, even if this one has grown past that and no fall was seen
  const near = (s: Stretch) => s.notBefore >= from - EDGE_SLACK_MS;
  let first = all.findLastIndex(s => s.at >= from && s.at < to && near(s) && beganAbout(s, from));
  if (first < 0) return null;
  const shownBy = all[first]!;
  while (first > 0 && all[first]!.is === "same" && near(all[first - 1]!)) first--;
  // Unless one of those already found the totals connected for longer than they had been when this counter began:
  // it was running by then, and no month cleared it since
  const then = shownBy.totalConnectedSec! - shownBy.connectedSec!;
  for (let i = first; i > 0 && all[i]!.is === "same"; i--) {
    const { cleared, totalConnectedSec: total } = all[i - 1]!;
    if (cleared === shownBy.cleared && total !== undefined && then < total) return null;
  }
  return { first, starts: [shownBy.start] };
}

/**
 * The last reading of the router's count of this month and nothing else. Null when FengSui cannot show that
 * there is one.
 */
function monthReading(all: Stretch[], from: number, to: number): Stretch | null {
  const begins = monthBegins(all, from, to);
  if (!begins) return null;
  const { first, starts } = begins;
  // The same counter goes on until it falls, or until another one may have taken its place
  let end = first + 1;
  while (end < all.length && all[end]!.is === "same") end++;
  const taken = all.slice(first, end).filter(s => s.at >= from && s.at < to), start = starts.find(day => taken.some(s => s.start === day));
  // Between the first and the last 14 hours of the month, FengSui read this counter alone and always with
  // one start, which need not be the 1st: a router may go on naming the day it was last cleared by hand. Otherwise
  // it was cleared on the way, the billing day was changed, or another SIM or router came
  if (all.some((s, i) => s.at >= from + EDGE_SLACK_MS && s.notBefore < to - EDGE_SLACK_MS && (i < first || i >= end || s.start !== start))) return null;
  // The last reading that says it is this month's and was taken in it. Never a later one: what the counter
  // held after the month ended is not this month's, even while it still goes on
  return taken.findLast(s => s.start === start) ?? null;
}

/**
 * What an earlier version left of a month that nothing above vouches for. It kept neither the router's date nor
 * the time of a clear, and those months have no other record: its last reading in the month counts, unless
 * something shows that it is not the month's. Readings of this version never come this way.
 */
function earlierReading(all: Stretch[], from: number, to: number): Stretch | null {
  const label = calendarDate(new Date(from));
  // Taken in the month, by an earlier version, and not said to be of a cycle that began on another day
  const last = all.findLastIndex(s => s.cleared === undefined && s.at >= from && s.at < to && (s.start === label || s.start === null));
  if (last < 0) return null;
  const reading = all[last]!, day = calendarDate(new Date(reading.at));
  // Read only in the month's first 14 hours: the router may have cleared its counter later than that
  if (reading.at < from + EDGE_SLACK_MS) return null;
  // It goes on from the month before, or no clear is known between them
  const first = counterBegins(all, last);
  if (first < 0 || all[first]!.at < from) return null;
  // Another count was read in the month before it: it was cleared on the way, or is another router's or SIM's
  if (first > 0 && all[first - 1]!.at >= from + EDGE_SLACK_MS) return null;
  // FengSui saw the counter cleared more than 14 hours before the month ended, and the router then says that this was
  // on the 1st of the next month: its calendar is ahead, and it began this count before the month as well
  const next = calendarDate(new Date(to)), dated = all.findIndex(s => s.cleared === next), cleared = dated < 0 ? -1 : counterBegins(all, dated);
  if (cleared >= 0 && all[cleared]!.is === "cleared" && all[cleared]!.notAfter < to - EDGE_SLACK_MS) return null;
  let end = last + 1;
  while (end < all.length && all[end]!.is === "same") end++;
  for (let i = first; i < end; i++) {
    const { cleared, at, notAfter } = all[i]!;
    // The router has cleared it since: what it holds now says nothing of the reading
    if (cleared && cleared > day) break;
    // The router itself says, of the same counter, that it last cleared on another day than the 1st
    if (cleared && cleared !== label) return null;
    // It went on past the start of a later month, read within 14 hours on either side of it and after them: it is
    // not cleared then, and never counted a calendar month
    if (i <= last) continue;
    const old = new Date(all[i - 1]!.at), edge = new Date(old.getFullYear(), old.getMonth() + 1, 1).getTime();
    if (old.getTime() >= edge - EDGE_SLACK_MS && at >= edge && notAfter <= edge + EDGE_SLACK_MS && all[end - 1]!.at >= edge + EDGE_SLACK_MS) return null;
  }
  return reading;
}

/**
 * Which number a month shows. FengSui's own sum when it measured the month from the 1st to its last reading:
 * the month is then the sum of its days. With a gap, what passed meanwhile is in no day, and the router's
 * count of the month is closer, as long as FengSui can show that it is this month's (`monthReading`), or an
 * earlier version took it and nothing shows otherwise (`earlierReading`), and it is more than FengSui measured itself.
 */
function routerMonth(month: MonthUsage, year: number, all: Stretch[], generatedAtMs: number): RouterMonth | null {
  const from = new Date(year, month.month - 1, 1).getTime(), to = new Date(year, month.month, 1).getTime();
  const shown = monthReading(all, from, to), reading = shown ?? earlierReading(all, from, to);
  if (!reading) return null;
  const bytes = Number(reading.bytes), own = month.bytes ?? 0;
  // A gap is time FengSui did not measure between the 1st and the last reading it took in the month, of this
  // counter or of the one after it: a router whose clock is ahead clears hours before FengSui's month ends
  const read = Math.min(to, all.findLast(s => s.notBefore < to)!.at);
  if (!Number.isSafeInteger(bytes) || read - from - month.measuredMs <= GAP_SLACK_MS || bytes - own <= own * SAME_COUNT) return null;
  const side = (n?: string) => {
    const value = n === undefined ? NaN : Number(n);
    return Number.isSafeInteger(value) ? value : null;
  };
  const down = side(reading.down), up = side(reading.up);
  // Directions that do not add up to the count were read apart from it
  const split = down !== null && up !== null && down + up === bytes;
  // What an earlier version left always says up to when it goes
  const stopped = !shown || reading.at < Math.min(to, generatedAtMs) - EDGE_SLACK_MS;
  return { bytes, down: split ? down : null, up: split ? up : null, at: reading.at, ...(stopped ? { until: calendarDate(new Date(reading.at)) } : {}) };
}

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

/**
 * `beside`: the last days recorded before the year and the first after it. Their counters are in no list of the
 * year. They show whether the router's counter was cleared at either New Year or went on.
 */
export function yearUsage(records: HistoryDay[], hours: HistoryPeriod[], year: number, monthsInYear: number, generatedAtMs: number, snapshot: GlobalTelemetrySnapshot | null, signal: boolean, beside: HistoryDay[] = []) {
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
    if (!previousClosed && continues && last && last.start === c.start && BigInt(last.bytes) <= BigInt(firstBytes ?? c.bytes)) {
      cycles[cycles.length - 1] = { ...c };
    } else {
      cycles.push({ ...c });
    }
    previousClosed = closed === true;
  }
  if (!days.length && !cycles.length && !current) return null;

  const months: MonthUsage[] = Array.from({ length: monthsInYear }, (_, i) => ({ month: i + 1, ...empty() }));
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

  // What FengSui measured stays as it is: days, weekdays and averages are made of it. The year as it is shown
  // is the months as they are shown, and is said only when a month shows the router's count.
  // A year in which FengSui measured no usage says so. It shows no annual figure made of the router's counts alone
  const stretches = total.bytes === null ? [] : stretchesOf([...beside, ...records]);
  if (stretches.length) for (const month of months) {
    const router = routerMonth(month, year, stretches, generatedAtMs);
    if (router) month.router = router;
  }
  const shown = monthsAsShown(months);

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
    ...(shown ? { shown } : {}),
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
