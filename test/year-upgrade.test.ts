import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { gzipTimeSeries } from "../src/timeseries-gzip.ts";
import { EncryptedTimeSeriesStore } from "../src/timeseries-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { YearArchive } from "../src/year-archive.ts";
import { readYearReports } from "../src/year-reading.ts";
import { dateState } from "../src/year-trend.ts";
import { mockConnection } from "./helpers/connection.ts";
import { createMockSmsCpe } from "./helpers/mock-sms-cpe.ts";
import { tempDir } from "./helpers/temp-dir.ts";

/**
 * The two installations that upgrade directly. Their files are written out here by hand, field by field, instead of
 * by today's stores: a change to a store must not change what these tests feed it.
 */
const KEY = "upgrade-fixture-key";
const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const CHANNELS = ["dl", "ul", "lteRsrp", "lteSinr", "nrRsrp", "nrSinr", "temp"] as const;
type Channel = { sum: number; count: number; min: number | null; max: number | null };
type Slot = { epochMs: number; sampleCount: number } & Record<typeof CHANNELS[number], Channel>;

// Summer time: local midnight is 23:00 UTC. The upgrade is at 11:23 local time.
const EVE = Date.UTC(2026, 9, 19, 23), MIDNIGHT = EVE + DAY, UPGRADE = MIDNIGHT + 11 * HOUR + 23 * MINUTE;
const PEAK = EVE + 14 * HOUR + 30 * MINUTE;
const FIRST = UPGRADE + 10 * SECOND, LAST = UPGRADE + 15 * SECOND;

const channel = (count: number, value: number): Channel => ({ sum: count * value, count, min: value, max: value });
// JSON turns the infinities of an empty channel into null.
const none = (): Channel => ({ sum: 0, count: 0, min: null, max: null });
const slot = (epochMs: number, sampleCount: number, down: number, up: number, rsrp: number): Slot => ({
  epochMs, sampleCount, dl: channel(sampleCount, down), ul: channel(sampleCount, up), lteRsrp: channel(sampleCount, rsrp),
  lteSinr: none(), nrRsrp: none(), nrSinr: none(), temp: none(),
});

/** Twelve polls a minute. One minute holds the peak, and nothing says at which second. */
function oldMinutes(): Slot[] {
  const rows: Slot[] = [];
  for (let at = EVE; at < UPGRADE; at += MINUTE) {
    const row = slot(at, 12, 100, 50, -100);
    if (at === PEAK) row.dl = { sum: 11 * 100 + 9000, count: 12, min: 100, max: 9000 };
    rows.push(row);
  }
  return rows;
}
function oldFine(): Slot[] {
  const rows: Slot[] = [];
  for (let at = UPGRADE - 3 * HOUR; at < UPGRADE; at += 5 * SECOND) rows.push(slot(at, 1, 100, 50, -100));
  return rows;
}
const newPolls = () => [FIRST, LAST].map(at => slot(at, 1, 8000, 800, -90));

function roll(rows: readonly Slot[], step: number): Slot[] {
  const out = new Map<number, Slot>();
  for (const row of rows) {
    const at = Math.floor(row.epochMs / step) * step;
    const into = out.get(at);
    if (!into) { out.set(at, structuredClone({ ...row, epochMs: at })); continue; }
    into.sampleCount += row.sampleCount;
    for (const key of CHANNELS) {
      const a = into[key], b = row[key];
      if (!b.count) continue;
      into[key] = { sum: a.sum + b.sum, count: a.count + b.count, min: Math.min(a.min ?? Infinity, b.min!), max: Math.max(a.max ?? -Infinity, b.max!) };
    }
  }
  return [...out.values()];
}

function files() {
  const dir = tempDir("fengsui-year-upgrade-");
  const cipher = new StorageCipher(KEY);
  const file = (name: string) => path.join(dir, name);
  const unharmed = () => { assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes(".unreadable-")), []); };
  return { cipher, file, unharmed, series: file("timeseries.json"), reports: file("year-reports.json"), state: file("state.json") };
}
type Files = ReturnType<typeof files>;

/** What the daemon does at start: the state, the history, the saved reports. No router request. */
function start(f: Files) {
  const reports = new YearArchive({ filePath: f.reports, cipher: f.cipher, compression: gzipTimeSeries });
  reports.load();
  const core = createFengSuiCore({
    connection: mockConnection(createMockSmsCpe()), reports, timeseries: new TimeSeriesRingBuffer({ retentionHours: 168 }),
    stateStore: new EncryptedStateStore({ filePath: f.state, encryptionKey: KEY }),
    timeseriesStore: new EncryptedTimeSeriesStore({ filePath: f.series, cipher: f.cipher, compression: gzipTimeSeries }),
  });
  core.monitor.init();
  return { core, reports, view: (now: number) => reports.preview({ timeseries: core.monitor.timeseries, getCachedTelemetry: () => null }, 2026, now).report };
}

const v1117 = () => ({ schemaVersion: 1, savedAtMs: UPGRADE - SECOND, lastClosedMinuteMs: UPGRADE - MINUTE, fineSlots: oldFine(), coarseSlots: oldMinutes() });

/** Format 2 as e2df73aa published it after migrating: four curve tiers, and statistics from the upgrade on. */
async function developmentHistory(f: Files): Promise<void> {
  const all = [...oldMinutes(), ...newPolls()];
  const extremes = (value: number) => ({ count: 2, sum: 2 * value, min: value, max: value, minAt: FIRST, maxAt: FIRST });
  const measured = {
    date: "2026-10-21", first: FIRST, last: LAST,
    traffic: { bytes: 5100, down: 5000, up: 100, measuredMs: 5000, resets: 0, dl: extremes(8000), ul: extremes(800) },
    signal: { lte: extremes(-90), modeMs: { LTE: 5000 } }, connection: { statusReads: 2, onlineMs: 5000 },
  };
  type Row = { epochMs: number; [field: string]: unknown };
  const tiers: [string, number, Row[]][] = [
    ["fine", HOUR, [...oldFine(), ...newPolls()]], ["minute", 6 * HOUR, roll(all, MINUTE)],
    ["hour", 7 * DAY, roll(all, HOUR)], ["day", 31 * DAY, roll(all, DAY)],
    ["usageHour", 7 * DAY, [{ epochMs: MIDNIGHT + 11 * HOUR, dayEpochMs: MIDNIGHT, hour: 11, ...measured }]],
    ["usageDay", 31 * DAY, [{ epochMs: MIDNIGHT, hour: 0, ...measured }]],
  ];
  const parts = [];
  for (const [tier, size, rows] of tiers) {
    const shards = new Map<number, Row[]>();
    for (const row of rows) {
      const at = Math.floor(row.epochMs / size) * size;
      const shard = shards.get(at);
      if (shard) shard.push(row);
      else shards.set(at, [row]);
    }
    for (const [at, shard] of shards) {
      const id = crypto.randomBytes(16).toString("hex"), text = JSON.stringify(shard);
      const name = `${f.series}.part-${id}`;
      f.cipher.writeJsonFile(name, { version: 1, id, start: at, tier, gzip: await gzipTimeSeries.compress(text) });
      parts.push({ id, tier, start: at, plainBytes: Buffer.byteLength(text), bytes: fs.statSync(name).size });
    }
  }
  f.cipher.writeJsonFile(f.series, { format: 2, savedAtMs: LAST, parts, policy: {
    fineHours: 3, minuteHours: 168, hourMonths: 13, dayYears: 5, deviceMonths: 13, cellMonths: 13,
    categories: { traffic: true, signal: true, connection: true, devices: true, cells: true, router: true, service: true, messages: true },
  } });
}

/** A report e2df73aa saved: no `trend`, no `dates`. Its summary of the eve says only what it knew. */
const oldCopy = () => ({
  year: 2026, fromMs: Date.UTC(2026, 0, 1), generatedAtMs: LAST, through: "2026-10-21", firstDay: "2026-10-21",
  enabled: { traffic: true, signal: true, connection: true, devices: true, cells: true, router: true, service: true, messages: true },
  coverage: { traffic: { firstDay: "2026-10-21", lastDay: "2026-10-21", days: 1 }, messages: { firstDay: "2026-10-21", lastDay: "2026-10-21", days: 1 } },
  truncated: false,
  traffic: {
    total: { bytes: 5100, down: 5000, up: 100, measuredMs: 5000 },
    months: Array.from({ length: 10 }, (_, i) => i === 9 ? { month: 10, bytes: 5100, down: 5000, up: 100, measuredMs: 5000 } :
      { month: i + 1, bytes: null, down: null, up: null, measuredMs: 0 }),
    days: [{ date: "2026-10-21", bytes: 5100, down: 5000, up: 100, measuredMs: 5000, hours: [] }],
    heatmap: Array.from({ length: 7 }, () => Array<null>(24).fill(null)),
    weekday: { bytes: 5100, down: 5000, up: 100, measuredMs: 5000 }, weekend: { bytes: null, down: null, up: null, measuredMs: 0 },
    current: null, byRat: null, cycles: [], busiestDay: { date: "2026-10-21", bytes: 5100 },
    busiestHour: null, fastestHour: null, favoriteHour: null, resets: 0,
    dl: { count: 2, sum: 16_000, min: 8000, max: 8000, minAt: FIRST, maxAt: FIRST }, ul: null,
  },
  signal: null, connection: null, devices: null, cells: null, router: null, service: null, messages: { received: 3 },
});

function inDublin(run: (t: TestContext, at: (now: number) => void) => Promise<void>) {
  return async (t: TestContext) => {
    const zone = process.env["TZ"];
    process.env["TZ"] = "Europe/Dublin";
    let now = UPGRADE;
    t.mock.method(Date, "now", () => now);
    try { await run(t, value => { now = value; }); }
    finally { if (zone === undefined) delete process.env["TZ"]; else process.env["TZ"] = zone; }
  };
}

describe("a direct upgrade keeps the history the annual report reads", () => {
  for (const place of ["timeseries.json", "state.json"] as const) {
    it(`migrates what v1.11.7 left in ${place}, and reports its days as a curve without usage`, inDublin(async () => {
      const f = files();
      if (place === "timeseries.json") {
        f.cipher.writeJsonFile(f.series, { format: 1, gzip: await gzipTimeSeries.compress(JSON.stringify(v1117())) });
      } else {
        const text = JSON.stringify(v1117());
        const state = new EncryptedStateStore({ filePath: f.state, encryptionKey: KEY });
        state.update({ timeseries: JSON.parse(text) as ReturnType<TimeSeriesRingBuffer["toSnapshot"]> });
        await state.flushAsync();
      }
      const first = start(f);
      const report = first.view(UPGRADE);
      try {
        assert.deepEqual(report.trend?.days.map(d => [d.date, d.hours, d.metrics.downloadBps?.count]), [["2026-10-20", 24, 17_280], ["2026-10-21", 12, 8196]]);
        const eve = report.trend!.days[0]!.metrics;
        assert.equal(eve.downloadBps?.sum, 17_279 * 100 + 9000);
        assert.deepEqual(eve.downloadBps?.maxWhen, { from: PEAK, to: PEAK + MINUTE });
        assert.equal(eve.uploadBps?.sum, 17_280 * 50);
        assert.equal(eve.lteRsrpDbm?.sum, -17_280 * 100);
        assert.equal(eve.temperatureCelsius, undefined);
        assert.equal(report.traffic, null, "no usage is made up");
        assert.equal(report.connection, null);
        assert.equal(dateState(report, "2026-10-20"), "trend");
        assert.equal(dateState(report, "2026-10-20", "usage"), "trend");
        assert.equal(dateState(report, "2026-10-19"), "none");
        await first.core.monitor.flushTimeseries();
        assert.equal(f.cipher.readJsonFile<{ format: number }>(f.series)?.format, 2);
        assert.deepEqual(first.view(UPGRADE), report);
      } finally { await stopFengSuiCore(first.core); }
      const again = start(f);
      try { assert.deepEqual(again.view(UPGRADE).trend, report.trend); }
      finally { await stopFengSuiCore(again.core); }
      f.unharmed();
    }));
  }

  it("reads what e2df73aa already migrated, freezes it in a copy and changes no figure on restart", inDublin(async (_, at) => {
    at(LAST);
    const f = files();
    await developmentHistory(f);
    const first = start(f);
    const report = first.view(LAST);
    let id = "";
    try {
      assert.deepEqual(report.trend?.days.map(d => [d.date, d.hours, d.toMs, d.metrics.downloadBps?.count]),
        [["2026-10-20", 24, MIDNIGHT, 17_280], ["2026-10-21", 12, UPGRADE, 8196]]);
      assert.equal(report.traffic?.total.bytes, 5100);
      assert.deepEqual(report.traffic?.days.map(d => d.date), ["2026-10-21"]);
      assert.equal(report.traffic?.dl?.count, 2, "the statistics are untouched");
      assert.equal(report.trend?.combined.downloadBps?.count, 17_280 + 8196 + 2);
      assert.equal(report.trend?.combined.downloadBps?.sum, 17_279 * 100 + 9000 + 819_600 + 16_000);
      assert.deepEqual(report.trend?.combined.lteRsrpDbm?.maxWhen, { at: FIRST });
      assert.equal(dateState(report, "2026-10-20", "usage"), "trend");
      assert.equal(dateState(report, "2026-10-21", "usage"), "statistics");
      id = (await first.reports.capture({ timeseries: first.core.monitor.timeseries, getCachedTelemetry: () => null }, LAST, 2026)).id;
    } finally { await stopFengSuiCore(first.core); }
    const again = start(f);
    try {
      assert.deepEqual(again.view(LAST).trend, report.trend);
      const copy = again.reports.get(id)!;
      assert.deepEqual(copy.trend, report.trend);
      assert.deepEqual(copy.dates, report.dates);
      assert.equal(copy.traffic?.total.bytes, 5100);
      assert.equal(f.cipher.readJsonFile<{ version: number }>(f.reports)?.version, 1);
      assert.equal(f.cipher.readJsonFile<{ format: number }>(f.series)?.format, 2);
    } finally { await stopFengSuiCore(again.core); }
    f.unharmed();
  }));

  it("opens a report e2df73aa saved exactly as it was, beside a history that knows more", inDublin(async (_, at) => {
    at(LAST);
    const f = files();
    await developmentHistory(f);
    const id = "a".repeat(32), saved = oldCopy();
    f.cipher.writeJsonFile(f.reports, { version: 1, entries: [{ id, year: 2026, generatedAtMs: LAST, gzip: await gzipTimeSeries.compress(JSON.stringify(saved)) }] });
    const bytes = fs.readFileSync(f.reports);
    const { core, reports, view } = start(f);
    try {
      assert.ok(view(LAST).trend, "the live report has the curve");
      const copy = reports.get(id)!;
      for (const date of ["2026-10-20", "2026-10-21"]) assert.equal(dateState(copy, date), "unknown");
      assert.deepEqual(copy, saved);
      const source = { timeseries: core.monitor.timeseries, getCachedTelemetry: () => null };
      const eve = (await readYearReports(reports, source, { id, date: "2026-10-20" }, false)).report!;
      assert.equal(Object.hasOwn(eve, "trend"), false);
      assert.equal(dateState(eve, "2026-10-20"), "unknown");
      // Saving another copy must carry the old one over unchanged.
      await reports.capture(source, LAST, 2026);
      const reopened = new YearArchive({ filePath: f.reports, cipher: f.cipher, compression: gzipTimeSeries });
      assert.equal(fs.readFileSync(f.reports).equals(bytes), false);
      reopened.load();
      assert.equal(reopened.list().length, 2);
      assert.deepEqual(reopened.get(id), saved);
    } finally { await stopFengSuiCore(core); }
    f.unharmed();
  }));
});
