import { addUsage, type HistoryDay, type HistoryPeriod } from "./history-period.ts";
import { MODES, combine, maximum, sumKeys } from "./year-stats.ts";

/** Old files lack individual sample times. The end of that period is the best estimate. */
export function latestUptime(rows: HistoryPeriod[]) {
  const latest = maximum(rows, row => row.router?.uptimeSec === undefined ? null : row.router.uptimeAt ?? row.last);
  return latest ? { uptimeSec: latest.router!.uptimeSec!, uptimeAt: latest.router!.uptimeAt ?? latest.last } : {};
}

/** Reconstruct only fields that the independent hours actually measured.
 * Device identities, detailed cell data and cycle boundaries exist only in
 * the original day. Never infer them after expiry or a clock correction. */
export function recoverDay(day: HistoryDay, hours: HistoryPeriod[]): HistoryDay {
  const result: HistoryDay = {
    epochMs: day.epochMs, date: day.date, hour: 0, truncated: true,
    first: Math.min(...hours.map(h => h.first)), last: Math.max(...hours.map(h => h.last)),
  };
  const traffic = hours.flatMap(h => h.traffic ?? []);
  if (traffic.length) {
    const total = { bytes: null, down: null, up: null, measuredMs: 0, resets: 0 };
    for (const t of traffic) {
      addUsage(total, t);
      total.resets += t.resets;
    }
    const byRat = sumKeys(MODES, traffic.map(t => t.byRat));
    result.traffic = { ...total, dl: combine(traffic.map(t => t.dl)) ?? undefined, ul: combine(traffic.map(t => t.ul)) ?? undefined,
      byRat: Object.keys(byRat).length ? byRat : undefined };
  }
  const signal = hours.flatMap(h => h.signal ?? []);
  if (signal.length) {
    const carriers = signal.map(s => s.carrierMs);
    const counts = [...new Set(carriers.flatMap(c => Object.keys(c ?? {}).map(Number)))];
    result.signal = { lte: combine(signal.map(s => s.lte)) ?? undefined, nr: combine(signal.map(s => s.nr)) ?? undefined,
      modeMs: sumKeys(MODES, signal.map(s => s.modeMs)), carrierMs: sumKeys(counts, carriers) };
  }
  const router = hours.flatMap(h => h.router ?? []);
  if (router.length) {
    result.router = { ...sumKeys(["observedMs"] as const, router),
      temperature: combine(router.map(r => r.temperature)) ?? undefined, battery: combine(router.map(r => r.battery)) ?? undefined,
      cpu: combine(router.map(r => r.cpu)) ?? undefined, memory: combine(router.map(r => r.memory)) ?? undefined,
      ...latestUptime(hours) };
  }
  const devices = hours.flatMap(h => h.devices ?? []);
  const peak = maximum(devices, d => d.peak);
  if (peak) {
    result.devices = { peak: peak.peak, at: peak.at, samples: devices.reduce((n,d) => n + d.samples, 0), sum: devices.reduce((n,d) => n + d.sum, 0) };
    result.clientsTruncated = true;
  }
  if (hours.some(h => h.connection)) result.connection = sumKeys(["statusReads", "onlineMs", "offlineMs", "drops", "reboots", "roamingMs",
    "roamingChanges", "ipChanges", "operatorChanges", "heals", "redials"] as const, hours.map(h => h.connection));
  if (hours.some(h => h.service)) result.service = sumKeys(["upMs", "reads", "readOK", "writes", "alerts", "yields", "telegram"] as const, hours.map(h => h.service));
  if (hours.some(h => h.messages)) result.messages = sumKeys(["sent", "received"] as const, hours.map(h => h.messages));
  return result;
}
