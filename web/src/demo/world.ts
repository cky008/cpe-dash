import type { TerminalTopologySnapshot } from "../../../src/cpe-domain.ts";
import { addUsage, calendarDate, dayStart, hourStart, intervals, journalStart, track, type HistoryPeriod, type JournalSnapshot } from "../../../src/history-period.ts";
import { driverTelemetrySnapshot } from "../../../src/drivers/snapshot.ts";
import type { TimeSeriesRingBuffer, TimeSeriesSampleInput } from "../../../src/timeseries.ts";

/**
 * The demo household's rhythm: a daily usage curve (quiet nights, a lunch bump, a busy evening),
 * download bursts, and radio values that drift around each router's own and sag a little under load.
 * The demo routers (./worlds.ts) answer the daemon with it every 5 s, and the same function fills the
 * 24 h history the page starts with, so the two join up.
 */

export const TICK_MS = 5_000;
const HISTORY_MS = 24 * 60 * 60_000;

/** The NR values: `null` on a router that has no 5G (an LTE-only model), so none is ever invented. */
interface NrSignal {
  rsrpDbm: number;
  rsrqDb: number;
  sinrDb: number;
}

export interface SignalBase {
  lteRsrpDbm: number;
  lteRsrqDb: number;
  lteSinrDb: number;
  lteRssiDbm: number;
  nr: NrSignal | null;
  /** `null` on a router that reports no temperature, so none is ever invented. */
  temperatureCelsius: number | null;
}

export interface WorldSample {
  tsMs: number;
  downloadBytesPerSec: number;
  uploadBytesPerSec: number;
  lteRsrpDbm: number;
  lteRsrqDb: number;
  lteSinrDb: number;
  lteRssiDbm: number;
  nrRsrpDbm: number | null;
  nrRsrqDb: number | null;
  nrSinrDb: number | null;
  temperatureCelsius: number | null;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
const bell = (x: number, centre: number, width: number): number => Math.exp(-(((x - centre) / width) ** 2));

/** Deterministic 0…1 per integer (a 32-bit mix), so history and live ticks agree on any instant. */
function hash01(n: number): number {
  let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4_294_967_296;
}

/** Smooth value noise with one random level per `periodMs`. */
function valueNoise(tsMs: number, periodMs: number, salt: number): number {
  const t = tsMs / periodMs;
  const i = Math.floor(t);
  const f = t - i;
  const s = f * f * (3 - 2 * f);
  return hash01(i * 31 + salt) * (1 - s) + hash01((i + 1) * 31 + salt) * s;
}

/** 0.15 (small hours) … ~1.1 (evening peak), from the browser's local hour. */
export function activityAt(tsMs: number): number {
  const d = new Date(tsMs);
  const hour = d.getHours() + d.getMinutes() / 60;
  return 0.15 + 0.85 * bell(hour, 21, 2.6) + 0.35 * bell(hour, 13, 2) + 0.2 * bell(hour, 8, 1.2);
}

export function worldSample(tsMs: number, base: SignalBase, random: () => number): WorldSample {
  const activity = activityAt(tsMs);
  const noise = (spread: number): number => (random() - 0.5) * spread;
  // Browsing comes in short bursts; a stream or a download holds for minutes
  const browsing = Math.max(0, valueNoise(tsMs, 75_000, 1) - 0.55) / 0.45;
  const session = Math.max(0, valueNoise(tsMs, 540_000, 2) - 0.6) / 0.4;
  const burst = browsing * 5_500_000 + session * 9_000_000;
  const down = Math.round(activity * (300_000 + burst) * (0.85 + random() * 0.3));
  const up = Math.round(down * (0.08 + random() * 0.06) + 45_000);
  // Slow drift (weather, neighbours' load) plus a dip while the cell is busy
  const drift = Math.sin(tsMs / 5_400_000) * 2 + Math.sin(tsMs / 1_300_000) * 1;
  const load = activity - 0.5;
  return {
    tsMs,
    downloadBytesPerSec: down,
    uploadBytesPerSec: up,
    lteRsrpDbm: round1(base.lteRsrpDbm + drift + noise(1.6)),
    lteRsrqDb: round1(base.lteRsrqDb - load * 1.5 + noise(0.8)),
    lteSinrDb: round1(base.lteSinrDb + drift * 0.6 - load * 3 + noise(2)),
    lteRssiDbm: round1(base.lteRssiDbm + drift + noise(1.2)),
    nrRsrpDbm: base.nr ? round1(base.nr.rsrpDbm + drift * 1.3 + noise(2.2)) : null,
    nrRsrqDb: base.nr ? round1(base.nr.rsrqDb - load * 1.5 + noise(0.8)) : null,
    nrSinrDb: base.nr ? round1(base.nr.sinrDb + drift * 0.8 - load * 4 + noise(2.6)) : null,
    temperatureCelsius: base.temperatureCelsius === null ? null : round1(base.temperatureCelsius - 2 + activity * 5 + noise(0.4)),
  };
}

export function seriesInput(s: WorldSample): TimeSeriesSampleInput {
  return {
    tsMs: s.tsMs,
    downloadBps: s.downloadBytesPerSec * 8,
    uploadBps: s.uploadBytesPerSec * 8,
    lteRsrpDbm: s.lteRsrpDbm,
    lteSinrDb: s.lteSinrDb,
    nrRsrpDbm: s.nrRsrpDbm,
    nrSinrDb: s.nrSinrDb,
    temperatureCelsius: s.temperatureCelsius,
  };
}

/** A simulated calendar from before the live demo's 24 hours. Restore the
 * same daily and hourly buckets that the monitor saves, never saved reports.
 * The demo keeps a month of hours. Place its big download in that window. */
function previousCalendar(series: TimeSeriesRingBuffer, base: SignalBase, start: number, now: number, topology?: TerminalTopologySnapshot): void {
  const snapshot: JournalSnapshot = { usageDay: [], usageHour: [] };
  const policy = series.policy;
  const cutoff = journalStart("usageHour", policy, now);
  const today = new Date(now);
  const downloadDay = today.getMonth() === 0 ? new Date(today.getFullYear(), 0, 0) : new Date(now - 5 * HISTORY_MS);
  let day: HistoryPeriod | undefined;
  const row = (date: Date, epochMs: number, hour: number): HistoryPeriod =>
    ({ epochMs, date: calendarDate(date), hour, first: date.getTime(), last: date.getTime() });
  intervals(journalStart("usageDay", policy, now), start, (at, ms) => {
    const date = new Date(at);
    const epoch = dayStart(date);
    if (day?.epochMs !== epoch) {
      day = row(date, epoch, 0);
      snapshot.usageDay.push(day);
    }
    const records = [day];
    if (at >= cutoff) {
      const hour = row(date, hourStart(date), date.getHours());
      snapshot.usageHour.push(hour);
      records.push(hour);
    }
    const wave = hash01(Math.floor(epoch / HISTORY_MS));
    const weekend = date.getDay() === 0 || date.getDay() === 6;
    const month = .7 + .55 * hash01(date.getMonth() * 7) + .25 * bell(date.getMonth(), 7, .8);
    const activity = activityAt(at) * (.45 + wave) * (weekend ? 1.45 : 1) * month;
    const download = epoch === dayStart(downloadDay) ? bell(date.getHours(), 21, .5) * 7 + bell(date.getHours(), 19, 3.2) * 5 : 0;
    const down = Math.floor(ms * (activity * 820 + download * 870));
    const up = Math.floor(ms * (activity * 105 + download * 130 + 16));
    const mode = base.nr && hash01(Math.floor(at / 3_600_000)) > .06 ? "NSA" : "LTE";
    for (const r of records) {
      r.last = at + ms - 1;
      const traffic = r.traffic ??= { bytes: null, down: null, up: null, measuredMs: 0, resets: 0 };
      addUsage(traffic, { bytes: down + up, down, up, measuredMs: ms });
      traffic.dl = track(traffic.dl, down * 8_000 / ms, at);
      traffic.ul = track(traffic.ul, up * 8_000 / ms, at);
      const signal = r.signal ??= {};
      const modes = signal.modeMs ??= {};
      modes[mode] = (modes[mode] ?? 0) + ms;
      const drift = round1((wave - .5) * 8 - activity);
      signal.lte = track(signal.lte, round1(base.lteRsrpDbm + drift), at);
      if (mode === "NSA" && base.nr) signal.nr = track(signal.nr, round1(base.nr.rsrpDbm + drift), at);
      const connection = r.connection ??= {};
      connection.onlineMs = (connection.onlineMs ?? 0) + ms;
      connection.statusReads = (connection.statusReads ?? 0) + 1;
    }
  });
  series.journal.restore(snapshot, policy, now);
  if (topology) {
    // Limit this to the same recent hours as the simulated usage history.
    for (const { epochMs, hour } of snapshot.usageHour) {
      const hosts = topology.hosts.filter((host, i) => host.active && (i === 0 || hour >= 2 + i * 2));
      series.journal.topology({ ...topology, hosts, capturedAtMs: epochMs, capturedAtIso: new Date(epochMs).toISOString() }, 3_600_000);
    }
  }
}

/** Fill the ring buffer with the last 24 h, one sample per poll, as if the daemon had run all day. */
export function backfillHistory(series: TimeSeriesRingBuffer, base: SignalBase, nowMs: number, random: () => number, topology?: TerminalTopologySnapshot): void {
  const start = Math.floor((nowMs - HISTORY_MS) / TICK_MS) * TICK_MS;
  if (series.demo) previousCalendar(series, base, start, nowMs, topology);
  // Give the simulated household its own running byte counters. Feed one snapshot per minute
  // to the same calendar journal as a live poll. Never compare these with a different simulated counter.
  let down = 0n, up = 0n;
  for (let ts = start; ts < nowMs - TICK_MS; ts += TICK_MS) {
    const s = worldSample(ts, base, random);
    series.push(seriesInput(s), ts);
    down += BigInt(s.downloadBytesPerSec * 5);
    up += BigInt(s.uploadBytesPerSec * 5);
    if ((ts - start) % 60_000 !== 0) continue;
    const cell = { band: 1, arfcn: 300, pci: 211, cellId: null, tac: null, cqi: null, mimoLayers: null, dlMcs: null,
      ulMcs: null, rxRsrpDbm: null, bandwidthMhz: null, rsrpDbm: s.lteRsrpDbm, rsrqDb: s.lteRsrqDb, sinrDb: s.lteSinrDb, rssiDbm: s.lteRssiDbm };
    series.journal.telemetry(driverTelemetrySnapshot({
      model: null, hardwareVersion: null, softwareVersion: null, operatorName: null, plmn: null,
      lte: cell, mode: base.nr ? "NSA" : "LTE", carriers: [], signalBars: null,
      nr: base.nr ? { ...cell, band: 78, arfcn: 650000, pci: 142, rsrpDbm: s.nrRsrpDbm, sinrDb: s.nrSinrDb, rsrqDb: s.nrRsrqDb, rssiDbm: null } : null,
      temperatureC: s.temperatureCelsius, temperatures: [], wan: { ipv4: null, ipv6: null, connected: true, uptimeSec: null },
      traffic: {
        downloadBytesPerSec: s.downloadBytesPerSec, uploadBytesPerSec: s.uploadBytesPerSec, counterSource: "simulation",
        totalDownloadBytes: down, totalUploadBytes: up, sessionDownloadBytes: null, sessionUploadBytes: null, sessionSeconds: null,
        monthTotalBytes: null, monthDownloadBytes: null, monthUploadBytes: null, monthSeconds: null,
      },
    }, ts), 60_000);
    series.journal.tick(ts);
  }
  series.journal.resetContinuity();
}
