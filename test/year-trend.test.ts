import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import type { GlobalTelemetrySnapshot } from "../src/cpe-domain.ts";
import { driverTelemetrySnapshot } from "../src/drivers/snapshot.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { HOUR } from "../src/history-retention.ts";
import { gzipTimeSeries } from "../src/timeseries-gzip.ts";
import { EncryptedTimeSeriesStore } from "../src/timeseries-store.ts";
import { type SerializedTimeSeriesSnapshot, type TimeSeriesSampleInput, TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { YearArchive } from "../src/year-archive.ts";
import { readYearReports } from "../src/year-reading.ts";
import { dateState, trendOver } from "../src/year-trend.ts";
import { tempDir } from "./helpers/temp-dir.ts";

const MINUTE = 60_000;

function inZone(zone: string, run: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    const before = process.env["TZ"];
    process.env["TZ"] = zone;
    try { await run(); }
    finally { if (before === undefined) delete process.env["TZ"]; else process.env["TZ"] = before; }
  };
}

const curve = (tsMs: number, fields: Partial<TimeSeriesSampleInput> = {}): TimeSeriesSampleInput => ({
  tsMs, downloadBps: 100, uploadBps: null, lteRsrpDbm: null, lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: null, ...fields,
});
const push = (ring: TimeSeriesRingBuffer, at: number, fields?: Partial<TimeSeriesSampleInput>) =>
  { assert.ok(ring.push(curve(at, fields), at)); };

/** What v1.11.7 wrote: fine and minute rows, no policy, no hours or days, no calendar statistics. */
function released(ring: TimeSeriesRingBuffer, at: number): SerializedTimeSeriesSnapshot {
  const { schemaVersion, savedAtMs, lastClosedMinuteMs, fineSlots, coarseSlots } = ring.toSnapshot(at);
  return { schemaVersion, savedAtMs, lastClosedMinuteMs, fineSlots, coarseSlots };
}

/** A poll after the upgrade: 1000 B/s is 8000 bit/s, with its own monthly counters. */
function poll(at: number, down: bigint, up: bigint): GlobalTelemetrySnapshot {
  const snap = driverTelemetrySnapshot({
    model: "test", softwareVersion: null, hardwareVersion: null, operatorName: "Example", plmn: "00101",
    mode: "LTE", lte: null, nr: null, carriers: [], signalBars: 4,
    wan: { ipv4: "192.0.2.9", ipv6: null, connected: true, uptimeSec: 105 }, temperatureC: null, temperatures: [],
    traffic: { downloadBytesPerSec: 1000, uploadBytesPerSec: null, totalDownloadBytes: null, totalUploadBytes: null,
      sessionDownloadBytes: null, sessionUploadBytes: null, sessionSeconds: null,
      monthDownloadBytes: down, monthUploadBytes: up, monthTotalBytes: null, monthSeconds: null },
  }, at);
  snap.rf.lteRsrpDbm = -90;
  return snap;
}

function setup() {
  const dir = tempDir("fengsui-year-trend-");
  const cipher = new StorageCipher("trend-fixture-key");
  const seriesFile = path.join(dir, "timeseries.json"), reportFile = path.join(dir, "year-reports.json");
  const store = () => new EncryptedTimeSeriesStore({ filePath: seriesFile, cipher, compression: gzipTimeSeries });
  const archive = () => {
    const next = new YearArchive({ filePath: reportFile, cipher, compression: gzipTimeSeries });
    next.load();
    return next;
  };
  return { cipher, seriesFile, reportFile, store, archive };
}
const source = (timeseries: TimeSeriesRingBuffer) => ({ timeseries, getCachedTelemetry: () => null });
const reading = (ring: TimeSeriesRingBuffer, now: number, year = 2026) => setup().archive().preview(source(ring), year, now);

// The upgrade: a complete day of 5 s samples, then the morning of the next day.
const eve = () => new Date(2026, 9, 20).getTime();
const upgrade = () => new Date(2026, 9, 21, 11, 23).getTime();
const peak = () => new Date(2026, 9, 20, 14, 30, 5).getTime();
function before(): SerializedTimeSeriesSnapshot {
  const ring = new TimeSeriesRingBuffer();
  const midnight = new Date(2026, 9, 21).getTime();
  for (let at = eve(); at < midnight; at += 5000) push(ring, at, { downloadBps: at === peak() ? 9000 : 100, lteRsrpDbm: -100 });
  for (let at = midnight; at < upgrade(); at += MINUTE) push(ring, at);
  return released(ring, upgrade() - 1000);
}
function pollTwice(ring: TimeSeriesRingBuffer): number {
  ring.recordTelemetry(poll(upgrade() + 10_000, 1000n, 100n));
  ring.recordTelemetry(poll(upgrade() + 15_000, 6000n, 200n));
  return upgrade() + 15_000;
}

describe("the curve from before the calendar statistics", () => {
  it("shows the day before the upgrade with its own sample counts and only a time span for its peak", inZone("Europe/Dublin", () => {
    const ring = new TimeSeriesRingBuffer();
    ring.restoreSnapshot(before());
    const { report } = reading(ring, upgrade());
    assert.equal(report.firstDay, null);
    assert.equal(report.traffic, null);
    assert.equal(report.signal, null);
    assert.equal(report.connection, null);
    assert.deepEqual(report.dates, []);
    const trend = report.trend!;
    assert.deepEqual([trend.firstDay, trend.lastDay], ["2026-10-20", "2026-10-21"]);
    assert.deepEqual(trend.days.map(d => [d.date, d.hours, d.through]), [["2026-10-20", 24, undefined], ["2026-10-21", 12, undefined]]);
    const [day] = trend.days;
    const from = new Date(2026, 9, 20, 14, 30).getTime();
    assert.equal(day?.metrics.downloadBps?.count, 17_280);
    assert.equal(day?.metrics.downloadBps?.sum, 17_279 * 100 + 9000);
    assert.equal(day?.metrics.downloadBps?.max, 9000);
    assert.deepEqual(day?.metrics.downloadBps?.maxWhen, { from, to: from + MINUTE });
    assert.equal(trend.metrics.lteRsrpDbm?.count, 17_280, "the second morning had no signal reading");
    // Never measured, so absent instead of zero.
    for (const key of ["uploadBps", "temperatureCelsius", "nrRsrpDbm"] as const) assert.equal(trend.metrics[key], undefined);
    assert.equal(dateState(report, "2026-10-20"), "trend");
    assert.equal(dateState(report, "2026-10-20", "usage"), "trend");
    assert.equal(dateState(report, "2026-10-20", "signal"), "trend");
    assert.equal(dateState(report, "2026-10-20", "devices"), "none");
    assert.equal(dateState(report, "2026-10-21", "signal"), "none");
    assert.equal(dateState(report, "2026-10-19"), "none");
  }));

  it("puts the new statistics first on the day of the upgrade, and derives neither bytes nor time online", inZone("Europe/Dublin", () => {
    const ring = new TimeSeriesRingBuffer();
    ring.restoreSnapshot(before());
    const now = pollTwice(ring);
    const { report } = reading(ring, now);
    const trend = report.trend!;
    assert.equal(report.traffic?.dl?.count, 2, "exact statistics stay as they are");
    assert.equal(report.traffic?.total.bytes, 5100);
    assert.equal(report.traffic?.days.length, 1);
    assert.equal(report.connection?.onlineMs, 5000);
    assert.equal(report.firstDay, "2026-10-21");
    assert.equal(trend.days[1]?.metrics.downloadBps?.count, 683, "the morning up to the upgrade");
    assert.equal(trend.days[1]?.toMs, upgrade());
    const { combined } = trend;
    assert.equal(combined.downloadBps?.count, 17_280 + 683 + 2);
    assert.equal(combined.downloadBps?.sum, 17_279 * 100 + 9000 + 68_300 + 16_000);
    assert.equal(combined.lteRsrpDbm?.count, 17_282);
    assert.equal(combined.lteRsrpDbm?.sum, -1_728_000 - 180);
    assert.deepEqual(combined.lteRsrpDbm?.maxWhen, { at: upgrade() + 10_000 }, "a measured moment stays exact");
    assert.ok(combined.downloadBps && "from" in combined.downloadBps.maxWhen, "an old peak never becomes a moment");
    assert.equal(dateState(report, "2026-10-21", "usage"), "statistics");
    assert.equal(dateState(report, "2026-10-20", "usage"), "trend");
  }));

  for (const origin of ["v1.11.7 file", "v1.11.7 state", "development format 2"] as const) {
    it(`reads the same before the first save, after it and after a restart (${origin})`, inZone("Europe/Dublin", async () => {
      const f = setup();
      const old = before();
      let legacy: SerializedTimeSeriesSnapshot | null = null;
      if (origin === "v1.11.7 state") legacy = old;
      else f.cipher.writeJsonFile(f.seriesFile, { format: 1, gzip: await gzipTimeSeries.compress(JSON.stringify(old)) });
      let now = upgrade();
      if (origin === "development format 2") {
        // The development build already migrated the file and began its own statistics.
        const ring = new TimeSeriesRingBuffer();
        const store = f.store();
        store.restoreSeries(ring, null);
        now = pollTwice(ring);
        await store.saveSeries(ring, now);
        assert.equal(f.cipher.readJsonFile<{ format: number }>(f.seriesFile)?.format, 2);
      }
      const ring = new TimeSeriesRingBuffer();
      const store = f.store();
      store.restoreSeries(ring, legacy);
      const first = f.archive().preview(source(ring), 2026, now).report;
      assert.equal(first.trend?.days[0]?.metrics.downloadBps?.count, 17_280);
      assert.equal(first.trend?.days[1]?.metrics.downloadBps?.count, 683);
      assert.equal(first.traffic?.total.bytes, origin === "development format 2" ? 5100 : undefined);
      await store.saveSeries(ring, now);
      assert.deepEqual(f.archive().preview(source(ring), 2026, now).report, first);
      const restarted = new TimeSeriesRingBuffer();
      f.store().restoreSeries(restarted, null);
      assert.deepEqual(f.archive().preview(source(restarted), 2026, now).report, first);
    }));
  }

  it("keeps an hour it can no longer split out of the old part, and counts it once in the year", inZone("UTC", () => {
    const old = new TimeSeriesRingBuffer();
    const eight = new Date(2026, 9, 21, 8).getTime();
    for (let at = eight; at < upgrade(); at += MINUTE) push(old, at);
    const ring = new TimeSeriesRingBuffer();
    ring.restoreSnapshot(released(old, upgrade() - 1000));
    pollTwice(ring);
    const now = new Date(2026, 9, 21, 15).getTime();
    ring.configure({ ...ring.policy, minuteHours: 1, fineHours: 3 }, now);
    const trend = reading(ring, now).report.trend!;
    assert.equal(trend.days[0]?.hours, 3);
    assert.equal(trend.metrics.downloadBps?.count, 180);
    assert.deepEqual(trend.metrics.downloadBps?.maxWhen, { from: eight, to: eight + HOUR });
    assert.equal(trend.days.length, 1);
    assert.equal(trend.combined.downloadBps?.count, 205, "203 readings before the upgrade and 2 after");
    assert.equal(trend.combined.downloadBps?.sum, 20_300 + 16_000);
    assert.deepEqual(trend.combined.downloadBps?.maxWhen, { at: upgrade() + 10_000 });
  }));

  it("still shows the old day when an upgrade just after local midnight left one daily bucket", inZone("Europe/Dublin", async () => {
    // 00:30 in summer time is 23:30 UTC on the day before.
    const start = Date.UTC(2026, 9, 20), began = start + 23.5 * HOUR;
    const ring = new TimeSeriesRingBuffer();
    for (let at = start; at < began; at += HOUR) push(ring, at);
    ring.recordTelemetry(poll(began + 10_000, 1000n, 100n));
    ring.recordTelemetry(poll(began + 15_000, 6000n, 200n));
    const now = new Date(2026, 11, 10, 12).getTime();
    ring.configure({ ...ring.policy, hourMonths: 1 }, now);
    const f = setup();
    const { report } = f.archive().preview(source(ring), 2026, now);
    const trend = report.trend!;
    assert.deepEqual(trend.days.map(d => [d.date, d.through, d.shared, d.hours, Object.keys(d.metrics)]),
      [["2026-10-20", "2026-10-21", true, null, ["downloadBps"]]], "the signal readings all belong to the statistics");
    assert.equal(trend.days[0]?.metrics.downloadBps?.count, 26);
    assert.deepEqual(trend.metrics, {}, "readings the statistics hold are not old ones");
    assert.equal(report.traffic?.dl?.count, 2);
    assert.equal(trend.combined.downloadBps?.count, 26);
    assert.equal(trend.combined.downloadBps?.sum, 2400 + 16_000);
    assert.deepEqual(trend.combined.downloadBps?.maxWhen, { at: began + 10_000 });
    assert.equal(trend.combined.lteRsrpDbm, undefined);
    assert.equal(dateState(report, "2026-10-20"), "trend");
    assert.equal(dateState(report, "2026-10-21", "usage"), "statistics");
    const { id } = await f.archive().capture(source(ring), now);
    assert.deepEqual(f.archive().get(id)?.trend, trend);
  }));

  it("does not take an ordinary gap at midnight for an old day once the hours have expired", inZone("Europe/Dublin", () => {
    const ring = new TimeSeriesRingBuffer();
    const midnight = new Date(2026, 6, 10).getTime();
    for (const [i, at] of [midnight - 5000, midnight + 5000, midnight + 12 * HOUR, midnight + 50 * HOUR].entries()) {
      ring.recordTelemetry(poll(at, 1000n + BigInt(i), 100n));
    }
    const now = new Date(2026, 11, 10, 12).getTime();
    ring.configure({ ...ring.policy, hourMonths: 1 }, now);
    const { report } = reading(ring, now);
    assert.equal(report.traffic?.dl?.count, 4);
    assert.equal(report.trend, null);
  }));

  it("sums a choice of days, leaving the morning of the upgrade out of the days with only a curve", inZone("Europe/Dublin", () => {
    const ring = new TimeSeriesRingBuffer();
    ring.restoreSnapshot(before());
    push(ring, upgrade() - 5000, { downloadBps: 90_000 });
    const now = pollTwice(ring);
    const { report } = reading(ring, now);
    const only = report.trend!.days.filter(d => dateState(report, d.date) === "trend");
    assert.deepEqual(only.map(d => d.date), ["2026-10-20"]);
    assert.equal(trendOver(only).downloadBps?.max, 9000);
    assert.equal(report.trend?.metrics.downloadBps?.max, 90_000);
    assert.equal(report.trend?.days[0]?.metrics.downloadBps?.count, 17_280, "a sum never edits the report");
    assert.deepEqual(trendOver([]), {});
  }));

  it("counts all 25 hours of the autumn clock change on one date", inZone("Europe/Dublin", () => {
    const ring = new TimeSeriesRingBuffer();
    const end = new Date(2026, 9, 26).getTime();
    for (let at = new Date(2026, 9, 25).getTime(); at < end; at += HOUR) push(ring, at);
    const { days } = reading(ring, end + 12 * HOUR).report.trend!;
    assert.deepEqual(days.map(d => [d.date, d.hours, d.metrics.downloadBps?.count]), [["2026-10-25", 25, 25]]);
  }));

  it("keeps an unsplittable day with both of its local dates, and out of both years at New Year", inZone("UTC", () => {
    const ring = new TimeSeriesRingBuffer();
    push(ring, Date.UTC(2025, 11, 31, 2));
    push(ring, Date.UTC(2026, 5, 10, 2));
    push(ring, Date.UTC(2026, 5, 10, 20));
    const now = Date.UTC(2026, 9, 1, 12);
    ring.configure({ ...ring.policy, hourMonths: 1 }, now);
    const utc = reading(ring, now);
    assert.deepEqual(utc.report.trend?.days.map(d => [d.date, d.through, d.hours, d.metrics.downloadBps?.count]), [["2026-06-10", undefined, null, 2]]);
    assert.deepEqual(utc.calendar.years, [2026, 2025]);
    assert.equal(reading(ring, now, 2025).report.trend?.metrics.downloadBps?.count, 1);
    process.env["TZ"] = "Asia/Shanghai";
    const { report, calendar } = reading(ring, now);
    assert.deepEqual(report.trend?.days.map(d => [d.date, d.through, d.metrics.downloadBps?.count]), [["2026-06-10", "2026-06-11", 2]]);
    assert.deepEqual([report.trend?.firstDay, report.trend?.lastDay], ["2026-06-10", "2026-06-11"]);
    assert.deepEqual(["2026-06-09", "2026-06-10", "2026-06-11", "2026-06-12"].map(d => dateState(report, d)), ["none", "trend", "trend", "none"]);
    assert.deepEqual(calendar.years, [2026]);
    assert.equal(reading(ring, now, 2025).report.trend, null);
  }));

  it("does not count an interval twice after the time zone changes", inZone("UTC", () => {
    const ring = new TimeSeriesRingBuffer();
    ring.restoreSnapshot(before());
    const now = pollTwice(ring);
    const total = reading(ring, now).report.trend!.combined.downloadBps;
    process.env["TZ"] = "Asia/Shanghai";
    const { report } = reading(ring, now);
    assert.equal(report.trend?.combined.downloadBps?.count, total?.count);
    assert.equal(report.trend?.combined.downloadBps?.sum, total?.sum);
  }));

  it("hides a paused category, and never brings back an erased one", inZone("Europe/Dublin", () => {
    const ring = new TimeSeriesRingBuffer();
    ring.restoreSnapshot(before());
    const now = upgrade();
    const all = ring.policy;
    const paused = { ...all, categories: { ...all.categories, traffic: false } };
    const keys = () => Object.keys(reading(ring, now).report.trend?.metrics ?? {});
    ring.configure(paused, now);
    assert.deepEqual(keys(), ["lteRsrpDbm"]);
    ring.configure(all, now);
    assert.deepEqual(keys(), ["downloadBps", "lteRsrpDbm"]);
    ring.configure(paused, now, ["traffic"]);
    ring.configure(all, now);
    assert.deepEqual(keys(), ["lteRsrpDbm"]);
    ring.configure({ ...all, categories: { ...all.categories, signal: false } }, now, ["signal"]);
    assert.equal(reading(ring, now).report.trend, null);
  }));

  it("follows the retention period: expired days leave the report", inZone("UTC", () => {
    const ring = new TimeSeriesRingBuffer();
    push(ring, Date.UTC(2026, 1, 3, 12));
    push(ring, Date.UTC(2026, 8, 3, 12));
    const days = (now: number, year: number) => reading(ring, now, year).report.trend?.days.map(d => d.date) ?? [];
    ring.configure({ ...ring.policy, dayYears: 1, hourMonths: 1 }, Date.UTC(2026, 8, 3, 13));
    assert.deepEqual(days(Date.UTC(2026, 9, 1), 2026), ["2026-02-03", "2026-09-03"]);
    assert.deepEqual(days(Date.UTC(2027, 5, 1), 2026), ["2026-09-03"]);
  }));

  it("freezes the curve in a new copy, and leaves an older copy exactly as it was saved", inZone("Europe/Dublin", async () => {
    const f = setup();
    const ring = new TimeSeriesRingBuffer();
    ring.restoreSnapshot(before());
    const now = pollTwice(ring);
    const ref = await f.archive().capture(source(ring), now);
    const frozen = f.archive().get(ref.id)!;
    assert.equal(frozen.trend?.metrics.downloadBps?.count, 17_963);
    ring.configure({ ...ring.policy, categories: { ...ring.policy.categories, traffic: false, signal: false } }, now, ["traffic", "signal"]);
    assert.equal(f.archive().preview(source(ring), 2026, now).report.trend, null);
    assert.deepEqual(f.archive().get(ref.id), frozen);
    // e2df73aa saved neither field. It must open unchanged, and an unlisted date is not an empty one.
    const { trend, dates, ...earlier } = frozen;
    assert.ok(trend && dates);
    f.cipher.writeJsonFile(f.reportFile, { version: 1, entries: [{ ...ref, text: JSON.stringify(earlier) }] });
    const opened = f.archive().get(ref.id)!;
    assert.deepEqual(opened, earlier);
    assert.equal(dateState(opened, "2026-10-20"), "unknown");
    const { firstDay } = trend;
    for (const bad of [{ trend: { ...trend, firstDay: "2025-01-01" } }, { trend: { ...trend, combined: {} } }, { trend: { ...trend, days: [{ ...trend.days[0], shared: false }] } }, { trend: { ...trend, firstDay, days: [null] } },
      { trend: { ...trend, metrics: { ...trend.metrics, bytes: trend.metrics.downloadBps } } },
      { trend: { ...trend, metrics: { downloadBps: { ...trend.metrics.downloadBps, maxWhen: { from: 5, to: 5 } } } } }, { dates: [{ date: "2026-10-21" }] }]) {
      f.cipher.writeJsonFile(f.reportFile, { version: 1, entries: [{ ...ref, text: JSON.stringify({ ...frozen, ...bad }) }] });
      assert.throws(() => f.archive(), /report/);
    }
  }));

  it("lets a past year with only a curve be opened and saved", inZone("UTC", async () => {
    const f = setup();
    const ring = new TimeSeriesRingBuffer();
    push(ring, Date.UTC(2024, 11, 20, 12));
    const now = Date.UTC(2026, 9, 1);
    const { report, calendar } = f.archive().preview(source(ring), 2024, now);
    assert.deepEqual(calendar.years, [2026, 2024]);
    assert.equal(report.firstDay, null);
    assert.equal(report.trend?.firstDay, "2024-12-20");
    assert.equal((await f.archive().capture(source(ring), now, 2024)).year, 2024);
    await assert.rejects(f.archive().capture(source(ring), now, 2023), /year/i);
  }));

  it("keeps a summary short and gives one date on request", inZone("Europe/Dublin", async () => {
    const f = setup();
    const ring = new TimeSeriesRingBuffer();
    ring.restoreSnapshot(before());
    const now = pollTwice(ring);
    const archive = f.archive();
    const { id } = await archive.capture(source(ring), now);
    const read = async (date?: string) => (await readYearReports(archive, source(ring), { id, ...(date ? { date } : {}) }, true, true)).report!;
    const summary = await read();
    assert.deepEqual(summary.trend?.days, []);
    assert.equal(summary.trend?.firstDay, "2026-10-20");
    assert.equal(summary.dates, undefined);
    const old = await read("2026-10-20");
    assert.deepEqual(old.trend?.days.map(d => d.date), ["2026-10-20"]);
    assert.deepEqual(old.dates, []);
    assert.equal(dateState(old, "2026-10-20", "usage"), "trend");
    assert.equal(dateState(await read("2026-10-21"), "2026-10-21", "usage"), "statistics");
    assert.equal(archive.get(id)?.trend?.days.length, 2);
  }));
});
