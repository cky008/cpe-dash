import type { GlobalTelemetrySnapshot } from "./cpe-domain.ts";
import { finish } from "./turns.ts";
import { type ClientDay, type HistoryDay, type HistoryPeriod, type Medium, calendarDate } from "./history-period.ts";
import { HISTORY_CATEGORIES, type HistoryCategory, type HistoryPolicy } from "./history-retention.ts";
import { latestUptime, recoverDay } from "./history-recovery.ts";
import { maskDeviceName } from "./privacy-mask.ts";
import { MODES, combine, maximum, sumKeys } from "./year-stats.ts";
import { type CurveSource, type ReportDate, type YearTrend, buildTrend } from "./year-trend.ts";
import { yearUsage } from "./year-usage.ts";

interface YearInput {
  days: HistoryDay[];
  hours: HistoryPeriod[];
  policy: HistoryPolicy;
  /** Inclusive end of the observation period in the daemon's local calendar. */
  now: number;
  /** A closed year may be saved after midnight on January 1. */
  generatedAtMs?: number;
  /** Birth time of the local data directory, when the file system reports one. */
  since: number | null;
  current: GlobalTelemetrySnapshot | null;
  /** The curve can be older than the calendar statistics: releases before them kept only this. */
  curve?: CurveSource;
}

function byDate<T extends HistoryPeriod>(days: T[]) {
  const groups = new Map<string, T[]>();
  for (const day of days) {
    const group = groups.get(day.date);
    if (group) group.push(day);
    else groups.set(day.date, [day]);
  }
  return groups;
}

function signal(days: HistoryDay[]) {
  const values = days.flatMap(d => d.carriers ?? []);
  const names = new Set(values.map(c => c.name));
  const carriers = [...names].map(name => {
    const group = values.filter(v => v.name === name);
    return { name, rsrp: combine(group.map(c => c.rsrp)), sinr: combine(group.map(c => c.sinr)),
      rsrq: combine(group.map(c => c.rsrq)), rssi: combine(group.map(c => c.rssi)) };
  });
  const groups = [...byDate(days)];
  const worst = (mode: "lte" | "nr") => maximum(groups.flatMap(([date, group]) => {
    const v = combine(group.map(d => d.signal?.[mode]));
    return v?.count ? [{ date, mean: v.sum / v.count }] : [];
  }), v => -v.mean);
  const counts = days.map(d => d.signal?.carrierMs);
  const keys = [...new Set(counts.flatMap(r => Object.keys(r ?? {}).map(Number)))];
  return {
    lte: combine(days.map(d => d.signal?.lte)), nr: combine(days.map(d => d.signal?.nr)),
    worstLteDay: worst("lte"), worstNrDay: worst("nr"), carriers,
    modeMs: sumKeys(MODES, days.map(d => d.signal?.modeMs)), carrierMs: sumKeys(keys, counts),
  };
}

function connections(days: HistoryDay[], retained: HistoryDay[], year: number, generatedAtMs: number) {
  const totals = sumKeys(["statusReads", "onlineMs", "offlineMs", "drops", "reboots", "roamingMs", "roamingChanges",
    "ipChanges", "operatorChanges", "heals", "redials"] as const, days.map(d => d.connection));
  // Continuous outages belong to the zone where the journal observed them.
  // Use the recorded New Year midnight when a run crosses it. If that day
  // is absent, project from the outage's own local midnight, never today's.
  const boundaries = [year, year + 1].map(y => retained.filter(d => d.date === `${y}-01-01`));
  const longest = maximum(retained.flatMap(d => {
    if (!d.outages?.length || Number(d.date.slice(0, 4)) > year) return [];
    const offset = d.epochMs - Date.parse(d.date);
    return d.outages.flatMap(o => {
      const end = o.at + o.durationMs;
      const midnight = (side: 0 | 1) => {
        const observed = boundaries[side]!.find(r => o.at <= r.epochMs && r.first <= end);
        return observed?.epochMs ?? Date.UTC(year + side, 0, 1) + offset;
      };
      const from = d.date.startsWith(`${year}-`) ? d.epochMs : midnight(0);
      const until = Math.min(generatedAtMs, midnight(1));
      const at = Math.max(from, o.at);
      if (at >= until || end <= from) return [];
      return [{ at, durationMs: Math.min(until, end) - at, complete: o.complete && end <= until }];
    });
  }), o => o.durationMs);
  const mostDrops = maximum([...byDate(days)].map(([date, group]) => ({
    date, count: group.reduce((n, d) => n + (d.connection?.drops ?? 0), 0),
  })), d => d.count || null);
  return { ...totals, longest, mostDrops };
}

function devices(days: HistoryDay[]) {
  const members = new Map<string, Omit<ClientDay, "mac"> & { days: number }>();
  const present = new Map<string, Set<string>>();
  let sum = 0, samples = 0;
  let truncated = false;
  for (const day of days) {
    // Older rows can predate the missing-identifier flag.
    truncated ||= !!day.clientsTruncated || (day.devices?.peak ?? 0) > (day.clients?.length ?? 0);
    if (day.devices) { sum += day.devices.sum; samples += day.devices.samples; }
    for (const c of day.clients ?? []) {
      const row = members.get(c.mac);
      if (row) {
        const dates = present.get(c.mac)!;
        dates.add(day.date);
        row.days = dates.size;
        row.first = Math.min(row.first, c.first);
        row.onlineMs += c.onlineMs;
        if (row.last <= c.last) {
          row.last = c.last;
          row.name = c.name || row.name;
          row.medium = c.medium;
        }
      } else {
        present.set(c.mac, new Set([day.date]));
        members.set(c.mac, { name: c.name, medium: c.medium, first: c.first, last: c.last, onlineMs: c.onlineMs, days: 1 });
      }
    }
  }
  const media: Record<Medium, number> = { wired: 0, "2.4g": 0, "5g": 0, "6g": 0, other: 0 };
  for (const m of members.values()) media[m.medium]++;
  const peak = maximum(days, d => d.devices?.peak ?? null)?.devices;
  const top = [...members].sort(([, a], [, b]) => b.onlineMs - a.onlineMs || b.days - a.days || a.first - b.first)
    .slice(0, 10).map(([mac, row]) => ({ ...row, name: maskDeviceName(row.name, mac) }));
  return { peak: peak?.peak ?? null, at: peak?.at ?? null, average: samples ? sum / samples : null,
    distinct: truncated && !members.size ? null : members.size, top, media, truncated };
}

function cells(days: HistoryDay[]) {
  const pairs = new Map<string, { key: string; samples: number; ms: number }>();
  const neighbors = new Set<string>();
  let switches = 0, truncated = false, compared = false, scanned = false, unidentified = false;
  for (const { cells: c } of days) if (c) {
    for (const item of c.combinations) {
      const prev = pairs.get(item.key);
      if (prev) { prev.samples += item.samples; prev.ms += item.ms; }
      else pairs.set(item.key, { ...item });
    }
    for (const n of c.neighbors) neighbors.add(n);
    switches += c.switches;
    compared ||= !!c.compared || c.switches > 0 || c.combinations.some(v => v.ms > 0);
    scanned ||= !!c.scanned || c.neighbors.length > 0;
    unidentified ||= !!c.unidentifiedNeighbors;
    truncated ||= !!c.truncated;
  }
  const top = [...pairs.values()].sort((a, b) => b.ms - a.ms || b.samples - a.samples).slice(0, 10);
  return { distinct: pairs.size || null, top, neighbors: scanned && (!unidentified || neighbors.size > 0) ? neighbors.size : null, switches: compared ? switches : null, truncated };
}

function health(days: HistoryDay[]) {
  const values = days.flatMap(d => d.sensors ?? []);
  const names = new Set(values.map(s => s.name));
  const sensors = [...names].slice(0, 12).map(name => ({
    name, temperature: combine(values.filter(v => v.name === name).map(v => v.temperature))!,
  }));
  const router = {
    ...sumKeys(["observedMs"] as const, days.map(d => d.router)),
    temperature: combine(days.map(d => d.router?.temperature)), battery: combine(days.map(d => d.router?.battery)),
    cpu: combine(days.map(d => d.router?.cpu)), memory: combine(days.map(d => d.router?.memory)), sensors,
    lastUptimeSec: latestUptime(days).uptimeSec ?? null,
  };
  return { router, limited: names.size > sensors.length };
}

interface Coverage { firstDay: string; lastDay: string; days: number }
const recorded = (d: HistoryDay, key: HistoryCategory) => d[key] || (key === "traffic" && d.cycles) ||
  (key === "signal" && d.carriers) || (key === "router" && d.sensors) || (key === "devices" && d.clients) ||
  (key === "connection" && d.outages);

/** Build once, only from observed periods and the switches in force now. No router requests,
 * no extrapolation and no references back into a journal still being updated by the poller. */
export function buildYearReport(input: YearInput) { return finish(yearReportSteps(input)); }

/** The same work, pausing whenever the curve had to be read from disk. */
export function* yearReportSteps({ days, hours, now, generatedAtMs = now, since, policy, current, curve }: YearInput) {
  const date = new Date(now);
  const year = date.getFullYear();
  const fromMs = new Date(year, 0, 1).getTime();
  const end = calendarDate(date);
  const enabled = { ...policy.categories };
  // The day label belongs to the zone at observation. Midnight in today's
  // zone can be earlier than a retained December 31 reading in the old zone.
  const inRange = (r: HistoryPeriod) => r.date.startsWith(`${year}-`) && r.date <= end && r.last <= generatedAtMs;
  const asc = (a: HistoryPeriod, b: HistoryPeriod) => a.first - b.first;
  const retained = days;
  // Every period the statistics measured, whichever date or year it was counted under.
  const observed: HistoryDay[] = [...days, ...hours];
  days = days.filter(inRange);
  hours = hours.filter(inRange).sort(asc);
  // Hourly history can outlive daily history. A day already measured by
  // both tiers counts once. Missing day-only details remain unknown.
  const known = byDate(days);
  for (const [label, rows] of byDate(hours)) {
    // A time-zone change can create multiple daily records with one date
    // and different expiry times. Recover just their uncovered intervals.
    const daily = known.get(label);
    // Subtracting the local hour from a timestamp need not give
    // midnight on a DST transition. Compare the paired observations.
    const covered = (at: number) => daily?.some(d => d.first <= at && at <= d.last);
    const missing: HistoryPeriod[] = [];
    const counts: HistoryPeriod[] = [];
    for (const h of rows) {
      const knownDay = h.dayEpochMs === undefined ? covered(h.first) && covered(h.last)
        : daily?.some(d => d.epochMs === h.dayEpochMs);
      if (!knownDay) missing.push(h);
      else if (h.devices && !daily?.some(d => d.devices && (h.dayEpochMs === undefined
        ? d.first <= h.last && h.first <= d.last : d.epochMs === h.dayEpochMs))) counts.push(h);
    }
    if (daily && missing.some(h => h.dayEpochMs === undefined && daily.some(d => h.first <= d.last && d.first <= h.last))) {
      // The clock moved within a single hourly bucket. Its totals
      // straddle the two days and cannot be split. Count the hourly
      // series once, preserving the original day-only details.
      const recovered = recoverDay(rows[0]!, rows);
      days = days.map(d => {
        if (d.date !== label) return d;
        const details = { ...d };
        for (const key of ["traffic", "signal", "devices", "connection", "router", "service", "messages"] as const) {
          if (recovered[key]) delete details[key];
        }
        return details;
      });
      days.push(recovered);
      continue;
    }
    if (missing.length) days.push(recoverDay(missing[0]!, missing));
    // Device history expires independently. Bring back only anonymous
    // hourly counts, never names or another copy of adjacent measurements.
    if (counts.length) days.push(recoverDay(counts[0]!, counts.map(({ epochMs, date, hour, first, last, devices }) =>
      ({ epochMs, date, hour, first, last, devices: devices! }))));
  }
  days.sort(asc);
  const coverage: Partial<Record<HistoryCategory, Coverage>> = {};
  let firstDay: string | null = null;
  for (const key of HISTORY_CATEGORIES) if (enabled[key]) {
    const dates = [...new Set(days.filter(d => recorded(d, key)).map(d => d.date))].sort();
    if (dates.length) {
      const first = dates[0]!;
      coverage[key] = { firstDay: first, lastDay: dates.at(-1)!, days: dates.length };
      if (firstDay === null || first < firstDay) firstDay = first;
    }
  }
  const dates: ReportDate[] = [...byDate(days)].map(([label, group]) => ({
    date: label, usage: enabled.traffic && group.some(d => d.traffic && d.traffic.bytes !== null),
    statistics: HISTORY_CATEGORIES.filter(key => enabled[key] && group.some(d => recorded(d, key))),
  })).filter(d => d.statistics.length > 0).sort((a, b) => a.date.localeCompare(b.date));
  const trend: YearTrend | null | undefined = curve && (yield* buildTrend({ curve, days, observed, enabled, fromMs, throughMs: now, generatedAtMs }));
  if (since !== null && (!Number.isFinite(since) || since <= 0 || since > now)) since = null;
  if (current && (current.capturedAtMs < fromMs || current.capturedAtMs > now)) current = null;
  const { router, limited } = coverage.router ? health(days) : { router: null, limited: false };
  return {
    year, fromMs, generatedAtMs, ...(generatedAtMs === now ? {} : { throughMs: now }), through: end, firstDay, enabled, coverage,
    // Absent from a copy saved before the report could read the curve.
    ...(trend === undefined ? {} : { trend, dates }),
    truncated: limited || days.some(d => d.truncated && HISTORY_CATEGORIES.some(k => enabled[k] && recorded(d, k))),
    traffic: enabled.traffic ? yearUsage(days, hours, year, date.getMonth() + 1, generatedAtMs, current, enabled.signal,
      // The last days with a counter before the year, however long ago: whether January's first counter is one
      // of the year before going on. And January after it: whether December's was cleared when the year ended
      ((read: HistoryDay[]) => [...read.filter(d => d.date < `${year}-`).slice(-3), ...read.filter(d => d.date > `${year + 1}-`).slice(0, 40)])(
        retained.filter(d => d.cycles?.length && d.first <= generatedAtMs).sort(asc))) : null,
    signal: coverage.signal ? signal(days) : null,
    connection: coverage.connection ? connections(days, retained, year, generatedAtMs) : null,
    devices: coverage.devices ? devices(days) : null,
    cells: coverage.cells ? cells(days) : null,
    router,
    service: enabled.service && (coverage.service || since !== null) ? {
      ...sumKeys(["upMs", "reads", "readOK", "writes", "alerts", "yields", "telegram"] as const, days.map(d => d.service)), since,
    } : null,
    messages: coverage.messages ? sumKeys(["sent", "received"] as const, days.map(d => d.messages)) : null,
  };
}

export type YearReport = ReturnType<typeof buildYearReport>;
