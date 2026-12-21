import type { GlobalTelemetrySnapshot } from "./cpe-domain.ts";
import { type ClientDay, type HistoryDay, type HistoryPeriod, type Medium, calendarDate } from "./history-period.ts";
import { HISTORY_CATEGORIES, type HistoryCategory, type HistoryPolicy } from "./history-retention.ts";
import { MODES, combine, maximum, sumKeys } from "./year-stats.ts";
import { yearUsage } from "./year-usage.ts";

interface YearInput {
  days: HistoryDay[];
  hours: HistoryPeriod[];
  policy: HistoryPolicy;
  /** Time of generation. Only a snapshot made in this year belongs here. */
  now: number;
  /** Birth time of the local data directory, when the file system reports one. */
  since: number | null;
  current: GlobalTelemetrySnapshot | null;
}

function signal(days: HistoryDay[]) {
  const values = days.flatMap(d => d.carriers ?? []);
  const names = new Set(values.map(c => c.name));
  const carriers = [...names].map(name => {
    const group = values.filter(v => v.name === name);
    return { name, rsrp: combine(group.map(c => c.rsrp)), sinr: combine(group.map(c => c.sinr)),
      rsrq: combine(group.map(c => c.rsrq)), rssi: combine(group.map(c => c.rssi)) };
  });
  const worst = (mode: "lte" | "nr") => maximum(days.flatMap(d => {
    const v = d.signal?.[mode];
    return v?.count ? [{ date: d.date, mean: v.sum / v.count }] : [];
  }), v => -v.mean);
  const counts = days.map(d => d.signal?.carrierMs);
  const keys = [...new Set(counts.flatMap(r => Object.keys(r ?? {}).map(Number)))];
  return {
    lte: combine(days.map(d => d.signal?.lte)), nr: combine(days.map(d => d.signal?.nr)),
    worstLteDay: worst("lte"), worstNrDay: worst("nr"), carriers,
    modeMs: sumKeys(MODES, days.map(d => d.signal?.modeMs)), carrierMs: sumKeys(keys, counts),
  };
}

function connections(days: HistoryDay[]) {
  const totals = sumKeys(["statusReads", "onlineMs", "offlineMs", "drops", "reboots", "roamingMs", "roamingChanges",
    "ipChanges", "operatorChanges", "heals", "redials"] as const, days.map(d => d.connection));
  const longest = maximum(days.flatMap(d => d.outages ?? []), o => o.durationMs);
  const most = maximum(days, d => d.connection?.drops || null);
  return { ...totals, longest: longest ? { ...longest } : null,
    mostDrops: most ? { date: most.date, count: most.connection!.drops! } : null };
}

function devices(days: HistoryDay[]) {
  const members = new Map<string, Omit<ClientDay, "mac"> & { days: number }>();
  let sum = 0, samples = 0;
  let truncated = false;
  for (const day of days) {
    truncated ||= !!day.clientsTruncated;
    if (day.devices) { sum += day.devices.sum; samples += day.devices.samples; }
    for (const c of day.clients ?? []) {
      const row = members.get(c.mac);
      if (row) {
        row.days++;
        row.first = Math.min(row.first, c.first);
        row.onlineMs += c.onlineMs;
        if (row.last <= c.last) {
          row.last = c.last;
          row.name = c.name || row.name;
          row.medium = c.medium;
        }
      } else {
        members.set(c.mac, { name: c.name, medium: c.medium, first: c.first, last: c.last, onlineMs: c.onlineMs, days: 1 });
      }
    }
  }
  const media: Record<Medium, number> = { wired: 0, "2.4g": 0, "5g": 0, "6g": 0, other: 0 };
  for (const m of members.values()) media[m.medium]++;
  const peak = maximum(days, d => d.devices?.peak ?? null)?.devices;
  const top = [...members.values()].sort((a, b) => b.onlineMs - a.onlineMs || b.days - a.days || a.first - b.first).slice(0, 10);
  return { peak: peak?.peak ?? null, at: peak?.at ?? null, average: samples ? sum / samples : null,
    distinct: members.size, top, media, truncated };
}

function cells(days: HistoryDay[]) {
  const pairs = new Map<string, { key: string; samples: number; ms: number }>();
  const neighbors = new Set<string>();
  let switches = 0, truncated = false, compared = false, scanned = false;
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
    truncated ||= !!c.truncated;
  }
  const top = [...pairs.values()].sort((a, b) => b.ms - a.ms || b.samples - a.samples).slice(0, 10);
  return { distinct: pairs.size || null, top, neighbors: scanned ? neighbors.size : null, switches: compared ? switches : null, truncated };
}

function health(days: HistoryDay[]) {
  const values = days.flatMap(d => d.sensors ?? []);
  const names = new Set(values.map(s => s.name));
  const sensors = [...names].slice(0, 12).map(name => ({
    name, temperature: combine(values.filter(v => v.name === name).map(v => v.temperature))!,
  }));
  return {
    ...sumKeys(["observedMs"] as const, days.map(d => d.router)),
    temperature: combine(days.map(d => d.router?.temperature)), battery: combine(days.map(d => d.router?.battery)),
    cpu: combine(days.map(d => d.router?.cpu)), memory: combine(days.map(d => d.router?.memory)), sensors,
    lastUptimeSec: days.findLast(d => d.router?.uptimeSec !== undefined)?.router?.uptimeSec ?? null,
  };
}

interface Coverage { firstDay: string; lastDay: string; days: number }
const recorded = (d: HistoryDay, key: HistoryCategory) => d[key] || (key === "traffic" && d.cycles) ||
  (key === "signal" && d.carriers) || (key === "router" && d.sensors) || (key === "devices" && d.clients) ||
  (key === "connection" && d.outages);

/** Build once, only from observed periods and the switches in force now. No router requests,
 * no extrapolation and no references back into a journal still being updated by the poller. */
export function buildYearReport({ days, hours, now, since, policy, current }: YearInput) {
  const date = new Date(now);
  const year = date.getFullYear();
  const fromMs = new Date(year, 0, 1).getTime();
  const end = calendarDate(date);
  const enabled = { ...policy.categories };
  const inRange = (r: HistoryPeriod) => r.date.startsWith(`${year}-`) && r.date <= end && r.last <= now;
  const asc = (a: HistoryPeriod, b: HistoryPeriod) => a.epochMs - b.epochMs;
  days = days.filter(inRange).sort(asc);
  hours = hours.filter(inRange).sort(asc);
  const coverage: Partial<Record<HistoryCategory, Coverage>> = {};
  let firstDay: string | null = null;
  for (const key of HISTORY_CATEGORIES) if (enabled[key]) {
    const periods = days.filter(d => recorded(d, key));
    if (periods.length) {
      const first = periods[0]!.date;
      coverage[key] = { firstDay: first, lastDay: periods.at(-1)!.date, days: periods.length };
      if (firstDay === null || first < firstDay) firstDay = first;
    }
  }
  if (since !== null && (!Number.isFinite(since) || since <= 0 || since > now)) since = null;
  if (current && (current.capturedAtMs < fromMs || current.capturedAtMs > now)) current = null;
  return {
    year, fromMs, generatedAtMs: now, through: end, firstDay, enabled, coverage,
    truncated: days.some(d => d.truncated && HISTORY_CATEGORIES.some(k => enabled[k] && recorded(d, k))),
    traffic: enabled.traffic ? yearUsage(days, hours, now, current, enabled.signal) : null,
    signal: coverage.signal ? signal(days) : null,
    connection: coverage.connection ? connections(days) : null,
    devices: coverage.devices ? devices(days) : null,
    cells: coverage.cells ? cells(days) : null,
    router: coverage.router ? health(days) : null,
    service: enabled.service && (coverage.service || since !== null) ? {
      ...sumKeys(["upMs", "reads", "readOK", "writes", "alerts", "yields", "telegram"] as const, days.map(d => d.service)), since,
    } : null,
    messages: coverage.messages ? sumKeys(["sent", "received"] as const, days.map(d => d.messages)) : null,
  };
}

export type YearReport = ReturnType<typeof buildYearReport>;
