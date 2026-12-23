/**
 * Run with node --expose-gc --experimental-strip-types scripts/history-benchmark.ts [compact|standard|detailed|longest|demo]
 * (`longest` is the detailed preset with the five-second and minute periods at the limits a custom setting may reach).
 * Uses only synthetic samples and a private temporary directory. No daemon, router, configuration or network.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { driverTopologySnapshot } from "../src/drivers/hosts.ts";
import { driverTelemetrySnapshot } from "../src/drivers/snapshot.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { DAY, HOUR, historyEstimate, historyLimits, historyPreset, historyStart } from "../src/history-retention.ts";
import { backupDataDir } from "../src/maintenance.ts";
import type { DriverCell } from "../src/protocols/readings.ts";
import { gzipTimeSeries } from "../src/timeseries-gzip.ts";
import { EncryptedTimeSeriesStore, historyParts, partPath } from "../src/timeseries-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";

const preset = process.argv[2] ?? "standard";
if (preset !== "standard" && preset !== "compact" && preset !== "detailed" && preset !== "longest" && preset !== "demo") throw new Error("Unknown preset");
if (!global.gc) throw new Error("Run with --expose-gc to measure retained heap");
const demo = preset === "demo";
const policy = preset === "longest"
  ? { ...historyPreset("detailed"), fineHours: historyLimits().fineHours, minuteHours: historyLimits().minuteHours }
  : historyPreset(preset === "demo" ? "standard" : preset, demo);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fengsui-bench-"));
const file = (name: string) => path.join(dir, name);
const filePath = file("timeseries.json");
const key = "generated-traffic-fixture";
const cipher = new StorageCipher(key);
const store = () => new EncryptedTimeSeriesStore({ filePath, cipher, demo, compression: demo ? null : gzipTimeSeries });
const bytes = (p: string) => fs.statSync(p).size;
const ms = (n: number) => Number(n.toFixed(2));
const heap = () => { global.gc?.(); return process.memoryUsage().heapUsed; };
// Close to the end of all four shard windows, so the final flush is a full-size one.
const now = Math.floor(Date.now() / (217 * DAY)) * 217 * DAY - 5000;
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
  const retained = heap() - initial;
  const loadStart = performance.now();
  const copy = new TimeSeriesRingBuffer({ demo });
  store().restoreSeries(copy, null);
  const loadMs = performance.now() - loadStart;
  const times = Array.from({ length: 105 }, () => {
    const before = performance.now();
    const query = copy.query({ preset: "1y", nowMs: now, maxPoints: 1440 });
    if (!query.points.length || query.points.length > 1440) throw new Error("invalid result");
    return performance.now() - before;
  }).slice(5).sort((a,b) => a - b);
  const backup = backupDataDir({ dataEncryptionKey: key, timeseriesFile: filePath, stateFile: file("state.json"),
    smsFile: file("sms.json"), contactsFile: file("contacts.json"), telegramStateFile: file("telegram.json"),
    settingsFile: file("settings.json"), auditFile: file("audit.json"), yearReportsFile: file("year-reports.json") });
  console.log(JSON.stringify({ preset, rows: ring.counts(now), hours: copy.journal.hours(now).length, days: copy.journal.days(now).length,
    files: parts.length + 1, bytes: size, estimate: historyEstimate(policy, demo).bytes, plainBytes: plain, retainedHeap: retained,
    flushBytes: written, flushMs: ms(flushMs), loadMs: ms(loadMs), yearMedianMs: ms(times[50]!), yearP95Ms: ms(times[94]!),
    backupBytes: fs.readdirSync(backup.dir).reduce((n, name) => n + bytes(path.join(backup.dir, name)), 0) }));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
