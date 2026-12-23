/**
 * Run with node --expose-gc --experimental-strip-types scripts/history-benchmark.ts [compact|standard|detailed|longest|demo] [heap MiB]
 * (`longest` is the detailed preset with the five-second and minute periods at the limits a custom setting may reach).
 * One process fills and saves the history. A second one with no more than `heap MiB` (300) starts on it, as the daemon
 * does, and answers the slowest reads. `retainedHeap` counts what each step leaves behind. A third one makes the change
 * which rewrites every file, with more memory if it does not fit.
 * Uses only synthetic samples and a private temporary directory. No daemon, router, configuration or network.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { driverTopologySnapshot } from "../src/drivers/hosts.ts";
import { driverTelemetrySnapshot } from "../src/drivers/snapshot.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { DAY, HOUR, historyEstimate, historyLimits, historyPreset, historyStart } from "../src/history-retention.ts";
import { backupDataDir, inspectDataFiles, listBackups, rekeyDataDir, restoreDataDir } from "../src/maintenance.ts";
import type { DriverCell } from "../src/protocols/readings.ts";
import { gzipTimeSeries } from "../src/timeseries-gzip.ts";
import { EncryptedTimeSeriesStore, historyParts, partPath } from "../src/timeseries-store.ts";
import { TimeSeriesRingBuffer, type TimeSeriesQueryParams } from "../src/timeseries.ts";
import { YearArchive } from "../src/year-archive.ts";

const preset = process.argv[2] ?? "standard";
if (preset !== "standard" && preset !== "compact" && preset !== "detailed" && preset !== "longest" && preset !== "demo") throw new Error("Unknown preset");
if (!global.gc) throw new Error("Run with --expose-gc to measure retained heap");
const demo = preset === "demo";
const policy = preset === "longest"
  ? { ...historyPreset("detailed"), fineHours: historyLimits().fineHours, minuteHours: historyLimits().minuteHours }
  : historyPreset(preset === "demo" ? "standard" : preset, demo);
const heapMiB = Number(process.argv[3] ?? 300);
const existing = process.argv[4];
const dir = existing ?? fs.mkdtempSync(path.join(os.tmpdir(), "fengsui-bench-"));
const file = (name: string) => path.join(dir, name);
const filePath = file("timeseries.json");
const key = "generated-traffic-fixture";
const cipher = new StorageCipher(key);
const dataConfig = (at: string, dataEncryptionKey: string) => ({ dataEncryptionKey, timeseriesFile: path.join(at, "timeseries.json"),
  stateFile: path.join(at, "state.json"), smsFile: path.join(at, "sms.json"), contactsFile: path.join(at, "contacts.json"),
  telegramStateFile: path.join(at, "telegram.json"), settingsFile: path.join(at, "settings.json"), auditFile: path.join(at, "audit.json"),
  yearReportsFile: path.join(at, "year-reports.json") });
const store = () => new EncryptedTimeSeriesStore({ filePath, cipher, demo, compression: demo ? null : gzipTimeSeries });
const bytes = (p: string) => fs.statSync(p).size;
const ms = (n: number) => Number(n.toFixed(2));
const heap = () => { global.gc?.(); return process.memoryUsage().heapUsed; };
// Close to the end of all four shard windows, so the final flush is a full-size one.
const now = Math.floor(Date.now() / (217 * DAY)) * 217 * DAY - 5000;

/** The daemon's side: start on the saved history, then ask for what needs the most of it. */
async function read(): Promise<void> {
  const initial = heap();
  const loadStart = performance.now();
  const ring = new TimeSeriesRingBuffer({ demo });
  store().restoreSeries(ring, null);
  const loadMs = performance.now() - loadStart;
  const retainedAtStart = heap() - initial;
  let longestPauseMs = 0;
  const timed = async (work: () => Promise<unknown>) => {
    const start = performance.now();
    let last = start;
    longestPauseMs = 0;
    const clock = setInterval(() => { longestPauseMs = Math.max(longestPauseMs, performance.now() - last); last = performance.now(); }, 1);
    await work();
    clearInterval(clock);
    longestPauseMs = Math.max(longestPauseMs, performance.now() - last);
    return { ms: ms(performance.now() - start), longestPauseMs: ms(longestPauseMs), retainedHeap: heap() - initial };
  };
  const query = async (params: TimeSeriesQueryParams) => {
    const { points } = await ring.queryInTurns({ nowMs: now, maxPoints: 1440, ...params });
    if (!points.length || points.length > 1440) throw new Error("invalid result");
  };
  const times: number[] = [];
  for (let i = 0; i < 105; i++) {
    const before = performance.now();
    await query({ preset: "1y" });
    times.push(performance.now() - before);
  }
  times.splice(0, 5);
  times.sort((a, b) => a - b);
  // A bucket which is not a whole number of hours has to be put together from minutes
  const minutesOfOneYear = await timed(() => query({ preset: "custom", fromMs: Math.max(now - 365 * DAY, historyStart("minute", policy, now)), toMs: now }));
  const fineOfAWeek = await timed(() => query({ preset: "custom", fromMs: Math.max(now - 7 * DAY, historyStart("fine", policy, now)), toMs: now, bucketMs: 425_000 }));
  const archive = new YearArchive({ filePath: file("year-reports.json"), cipher });
  archive.load();
  const source = { timeseries: ring, getCachedTelemetry: () => null };
  const year = new Date(now).getFullYear();
  const yearReport = await timed(() => archive.read(source, year, now));
  const forget = { ...policy, categories: { ...policy.categories, signal: false } };
  const forgetPreview = await timed(() => ring.review(forget, ["signal"], now));
  // A history from before the calendar statistics has only its curve
  ring.journal.restore(undefined, policy, now);
  const yearReportFromCurveOnly = await timed(() => archive.read(source, year, now));
  console.log(JSON.stringify({ step: "read", maxOldSpaceMiB: heapMiB, loadMs: ms(loadMs), retainedAtStart, yearMedianMs: ms(times[50]!), yearP95Ms: ms(times[94]!),
    minutesOfOneYear, fineOfAWeek, yearReport, forgetPreview, yearReportFromCurveOnly }));
}

/** The most memory a change can need: every part of every tier is rewritten. */
async function change(): Promise<void> {
  const initial = heap();
  const ring = new TimeSeriesRingBuffer({ demo });
  const saved = store();
  saved.restoreSeries(ring, null);
  const start = performance.now();
  await saved.changePolicy(ring, { ...policy, categories: { ...policy.categories, signal: false } }, ["signal"], now);
  console.log(JSON.stringify({ step: "change", maxOldSpaceMiB: heapMiB, forgetAppliedMs: ms(performance.now() - start), retainedHeap: heap() - initial }));
}

/** The commands an owner runs, on the same history: every one of them checks every file. */
function maintain(): void {
  const took = (work: () => unknown) => { const start = performance.now(); work(); return ms(performance.now() - start); };
  const at = file("restored");
  fs.mkdirSync(at);
  const backups = file("backups");
  const backup = path.join(backups, listBackups(backups)[0]!);
  const restoreMs = took(() => restoreDataDir(dataConfig(at, key), backup));
  const inspectMs = took(() => { if (inspectDataFiles(dataConfig(at, key)).some(f => f.status !== "ok" && f.status !== "missing")) throw new Error("damaged file"); });
  const rekeyMs = took(() => rekeyDataDir(dataConfig(at, "another-generated-key"), key));
  fs.rmSync(at, { recursive: true });
  console.log(JSON.stringify({ step: "maintain", maxOldSpaceMiB: heapMiB, restoreMs, inspectMs, rekeyMs }));
}
if (existing) {
  if (process.argv[5] === "maintain") maintain();
  else await (process.argv[5] === "change" ? change() : read());
  process.exit(0);
}
const child = (step: string, mib: number) => spawnSync(process.execPath,
  ["--expose-gc", `--max-old-space-size=${mib}`, "--experimental-strip-types", import.meta.filename, preset, String(mib), dir, step], { encoding: "utf8" });

const ring = new TimeSeriesRingBuffer({ demo });
ring.configure(policy, now);
const hosts = driverTopologySnapshot(Array.from({ length: 16 }, (_, i) => ({
  mac: `02:00:5E:10:00:${(i + 1).toString(16).padStart(2, "0")}`,
  name: `Station ${i + 1}`, ipv4: null, ipv6: [], link: i < 4 ? "lan" : "wifi_5", connectedSec: null, leaseSec: null, rssiDbm: null,
})));

const cell = (nr: boolean, t: number): DriverCell => ({
  band: nr ? 78 : 1, arfcn: nr ? 650000 : 300, pci: Math.floor(t / (4 * HOUR)) % 2 ? 211 : 142,
  rsrpDbm: -70 - t % 43, rsrqDb: -7 - t % 5, sinrDb: 20 - t % 27, rssiDbm: -58 - t % 29, bandwidthMhz: nr ? 80 : 20,
  cellId: null, tac: null, cqi: null, mimoLayers: null, dlMcs: null, ulMcs: null, rxRsrpDbm: null,
});

function push(at: number): void {
  const phase = Math.floor(at / 5000);
  const t = (Math.imul(phase, 1_103_515_245) + 12345) >>> 0;
  const temp = 25 + t % 40;
  const snapshot = driverTelemetrySnapshot({
    model: "Sample", softwareVersion: null, hardwareVersion: null, mode: "NSA", lte: cell(false, at + t % 2000), nr: cell(true, at + t % 3000),
    carriers: [], operatorName: "Example", plmn: null, signalBars: 4, wan: { connected: true, ipv4: null, ipv6: null, uptimeSec: null },
    status: { system: { uptimeSec: Math.floor(at / 1000), cpuPercent: t % 30, memoryPercent: t % 40 } },
    temperatureC: temp, temperatures: [{ kind: "board", name: null, celsius: temp }],
    traffic: { downloadBytesPerSec: t % 53_000_000, uploadBytesPerSec: t % 4_000_000,
      totalDownloadBytes: null, totalUploadBytes: null, sessionDownloadBytes: null, sessionUploadBytes: null, sessionSeconds: null,
      monthDownloadBytes: BigInt(phase % 518400) * 123456n, monthUploadBytes: BigInt(phase % 518400) * 29371n, monthTotalBytes: null, monthSeconds: null },
  }, at);
  ring.recordTelemetry(snapshot, 60_000);
  ring.journal.topology({ ...hosts, capturedAtMs: at });
  ring.journal.event("reads", at);
  ring.journal.event("readOK", at);
}

try {
  const initial = heap();
  const fine = historyStart("fine", policy, now);
  const minute = historyStart("minute", policy, now);
  const hour = historyStart("hour", policy, now);
  const day = historyStart("day", policy, now);
  // Fill each tier and give each calendar period at least two observations, without simulating
  // several years of router calls. The last three hours are dense even in the smallest profile.
  for (let at = day; at < hour; at += DAY) push(at);
  for (let at = hour; at < minute; at += HOUR) { push(at); push(at + 5000); }
  for (let at = minute; at < fine; at += 60000) push(at);
  const writer = store();
  for (let at = fine; at <= now - 600000; at += 5000) push(at);
  await writer.saveSeries(ring, now - 600000);
  const previous = new Set(historyParts(cipher.readJsonFile(filePath), demo).map(p => p.id));
  for (let at = now - 595000; at <= now; at += 5000) push(at);
  const start = performance.now();
  await writer.saveSeries(ring, now);
  const flushMs = performance.now() - start;
  const parts = historyParts(cipher.readJsonFile(filePath), demo);
  const written = parts.filter(p => !previous.has(p.id)).reduce((n,p) => n + p.bytes, bytes(filePath));
  const size = parts.reduce((n,p) => n + bytes(partPath(filePath, p.id)), bytes(filePath));
  const plain = parts.reduce((n,p) => n + p.plainBytes, 0);
  // Minutes from before the five-second period come from one reading each. A real one has twelve, and longer sums.
  const dense = parts.filter(p => p.tier === "minute" && p.start >= fine);
  const allFull = (key: "bytes" | "plainBytes") => parts.reduce((n, p) => n + p[key], 0) +
    parts.filter(p => p.tier === "minute").reduce((n, p) => n + (dense.length ? dense.reduce((sum, d) => sum + d[key], 0) / dense.length : p[key]) - p[key], 0);
  const retained = heap() - initial;
  const backup = backupDataDir(dataConfig(dir, key));
  console.log(JSON.stringify({ step: "write", preset, rows: ring.counts(now), hours: ring.journal.hours(now).length, days: ring.journal.days(now).length,
    files: parts.length + 1, bytes: size, estimate: historyEstimate(policy, demo).bytes, plainBytes: plain, withFullMinutes: { bytes: Math.round(allFull("bytes")), plainBytes: Math.round(allFull("plainBytes")) }, retainedHeap: retained,
    flushBytes: written, flushMs: ms(flushMs),
    backupBytes: fs.readdirSync(backup.dir).reduce((n, name) => n + bytes(path.join(backup.dir, name)), 0) }));
  for (const step of ["read", "maintain"]) {
    const run = child(step, heapMiB);
    console.log(run.status === 0 ? run.stdout.trim() : JSON.stringify({ step, maxOldSpaceMiB: heapMiB, failed: run.stderr.slice(-300) }));
  }
  // A run which does not fit leaves the saved history as it was, so the next size starts from the same files
  for (const mib of [heapMiB, 340, 380, 424, 520]) {
    const changing = child("change", mib);
    console.log(changing.status === 0 ? changing.stdout.trim() : JSON.stringify({ step: "change", maxOldSpaceMiB: mib, failed: true }));
    if (changing.status === 0) break;
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
