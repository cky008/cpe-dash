import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { FIXTURE_DATA_KEY } from "../scripts/data-fixture.ts";
import { JOURNAL_SHARD } from "../src/history-period.ts";
import { DAY, HISTORY_SHARD, HOUR, historyLimits, historyPreset, historyStart } from "../src/history-retention.ts";
import { loadConfig } from "../src/config.ts";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { DataFormatTooNewError, onStorageWriteFailure, StorageCipher } from "../src/encrypted-file.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { gzipTimeSeries } from "../src/timeseries-gzip.ts";
import { EncryptedTimeSeriesStore, historyParts, type TimeSeriesCompression } from "../src/timeseries-store.ts";
import { HistoryReadError, type SerializedTimeSeriesSnapshot, TimeSeriesRingBuffer, type TimeSeriesQueryParams, type TimeSeriesSampleInput, drain } from "../src/timeseries.ts";
import { YearArchive } from "../src/year-archive.ts";
import { refusalOf } from "../src/refusal.ts";
import { mockConnection } from "./helpers/connection.ts";
import { createMockSmsCpe } from "./helpers/mock-sms-cpe.ts";
import { tempDir } from "./helpers/temp-dir.ts";

// A restored series keeps only what lies within its retention by the real clock
const NOW = Date.now();

/** The same samples (compared as text: a failing deep comparison of thousands of slots would print them all). */
function assertSameSeries(actual: SerializedTimeSeriesSnapshot | null, expected: SerializedTimeSeriesSnapshot, message?: string): void {
  assert.ok(actual, message);
  assert.ok(expected.fineSlots.length > 0, "the expected series holds samples");
  assert.equal(JSON.stringify([actual.fineSlots, actual.coarseSlots]), JSON.stringify([expected.fineSlots, expected.coarseSlots]), message);
}

/** A ring with `hours` of 5 s samples ending at NOW. */
function ringWith(hours: number): TimeSeriesRingBuffer {
  const ring = new TimeSeriesRingBuffer({ retentionHours: 168 });
  for (let t = NOW - hours * 3_600_000; t <= NOW; t += 5000) {
    ring.push({ tsMs: t, downloadBps: (t / 5000) % 1e6, uploadBps: 1e5, lteRsrpDbm: -95, lteSinrDb: 12, nrRsrpDbm: -88, nrSinrDb: 18, temperatureCelsius: 41 }, NOW);
  }
  return ring;
}

describe("the time series' own file", () => {
  it("rewinds mixed periods across a restart and does not reuse contaminated blocks on the next save", async t => {
    const filePath = path.join(tempDir("fengsui-clock-"), "timeseries.json");
    const cipher = StorageCipher.fromSecret("ts_clock_key");
    const open = () => new EncryptedTimeSeriesStore({ filePath, cipher, compression: gzipTimeSeries });
    const ring = new TimeSeriesRingBuffer();
    let now = new Date(2026, 0, 3, 10, 0).getTime();
    t.mock.method(Date, "now", () => now);
    const first = now - 55 * 60_000;
    const future = now + 45 * 60_000;
    const add = (target: TimeSeriesRingBuffer, tsMs: number, rate: number) => {
      assert.ok(target.push({ tsMs, downloadBps: rate, uploadBps: null, lteRsrpDbm: null, lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: 30 }, tsMs));
      target.journal.event("reads", tsMs);
    };
    add(ring, first, 10);
    add(ring, future, 10_000_000);
    await open().saveSeries(ring, future);
    const changed = new TimeSeriesRingBuffer();
    const store = open();
    store.restoreSeries(changed, null);
    assert.deepEqual(changed.journal.days(now).map(r => r.service?.reads), [1]);
    // Flush before the next sample can make the mixed hour/day dirty again.
    await store.saveSeries(changed, now);
    const restart = new TimeSeriesRingBuffer();
    open().restoreSeries(restart, null);
    for (let i = 0; i < 5; i++) add(restart, now += 5000, 10);
    const data = restart.query({ preset: "1h", nowMs: now });
    assert.equal(data.points.reduce((n, p) => n + p.sampleCount, 0), 6);
    assert.equal(Math.max(...data.points.map(p => p.dlPeakBps ?? 0)), 10);
    for (const rows of [restart.toSnapshot(now).hourSlots, restart.toSnapshot(now).daySlots]) {
      assert.equal(Math.max(...rows!.map(p => p.dl.max)), 10);
    }
    const day = restart.journal.days(now)[0];
    assert.equal(day?.service?.reads, 6);
    assert.equal(day?.last, now);
    assert.equal(day?.truncated, true);
    assert.equal(restart.journal.days(future + HOUR)[0]?.service?.reads, 6);
  });

  it("saves the series gzipped and encrypted, and reads it back", async () => {
    const dir = tempDir("fengsui-ts-store-");
    const cipher = StorageCipher.fromSecret("ts_store_key");
    const filePath = path.join(dir, "timeseries.json");
    const store = new EncryptedTimeSeriesStore({ filePath, cipher, compression: gzipTimeSeries });
    assert.equal(store.load(), null, "no file yet");
    const ring = ringWith(24);
    const snapshot = ring.toSnapshot(NOW);
    await store.save(() => snapshot);
    assertSameSeries(store.load(), snapshot);
    const doc = cipher.readJsonFile<Record<string, unknown>>(filePath);
    assert.equal(doc?.format, 2);
    assert.ok(Array.isArray(doc.parts) && doc.parts.length >= 9);
    for (const { id } of doc.parts) {
      const file = `${filePath}.part-${id}`;
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      const data = cipher.readJsonFile<{ version: number; id: string; gzip: string }>(file);
      assert.ok(data?.version === 1 && data.id === id && data.gzip);
      assert.ok(!fs.readFileSync(file, "utf8").includes("lteSinr"));
    }
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    // The whole series as state.json held it is many times the size
    const total = fs.readdirSync(dir).reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
    assert.ok(total * 4 < cipher.serializeJson({ timeseries: snapshot }).length, "compressed");
  });

  it("stores it as it is without compression, and reads a compressed one only with compression", async () => {
    const dir = tempDir("fengsui-ts-store-plain-");
    const cipher = StorageCipher.fromSecret("ts_store_key");
    const plain = new EncryptedTimeSeriesStore({ filePath: path.join(dir, "plain.json"), cipher });
    const snapshot = ringWith(1).toSnapshot(NOW);
    await plain.save(() => snapshot);
    assertSameSeries(plain.load(), snapshot);

    const gzipped = path.join(dir, "gzipped.json");
    await new EncryptedTimeSeriesStore({ filePath: gzipped, cipher, compression: gzipTimeSeries }).save(() => snapshot);
    assert.throws(() => new EncryptedTimeSeriesStore({ filePath: gzipped, cipher }).load(), /history/i);
    const broken: TimeSeriesCompression = { compress: gzipTimeSeries.compress, decompress: () => "not json" };
    assert.throws(() => new EncryptedTimeSeriesStore({ filePath: gzipped, cipher, compression: broken }).load(), /history/i);
  });

  it("refuses a file a newer version wrote, and saves in order however long each compression takes", async () => {
    const dir = tempDir("fengsui-ts-store-order-");
    const cipher = StorageCipher.fromSecret("ts_store_key");
    const newer = path.join(dir, "newer.json");
    cipher.writeJsonFile(newer, { format: 3 });
    assert.throws(() => new EncryptedTimeSeriesStore({ filePath: newer, cipher }).load(), DataFormatTooNewError);

    const filePath = path.join(dir, "timeseries.json");
    let first = true;
    const slowFirst: TimeSeriesCompression = {
      async compress(text) {
        if (first) {
          first = false;
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        return gzipTimeSeries.compress(text);
      },
      decompress: gzipTimeSeries.decompress,
    };
    const store = new EncryptedTimeSeriesStore({ filePath, cipher, compression: slowFirst });
    const older = ringWith(1).toSnapshot(NOW);
    const newest = ringWith(2).toSnapshot(NOW);
    await Promise.all([store.save(() => older), store.save(() => newest)]);
    assertSameSeries(store.load(), newest);
  });

  it("finishes an embedded migration on disk even when a simultaneous state write began first", async () => {
    const dir = tempDir("fengsui-ts-split-");
    const filePath = path.join(dir, "state.json");
    const cipher = StorageCipher.fromSecret("ts_migrate_key");
    const legacy = new EncryptedStateStore({ filePath, encryptionKey: "ts_migrate_key" });
    legacy.update({ timeseries: ringWith(1).toSnapshot(NOW) });
    await legacy.flushAsync();
    const stateStore = new EncryptedStateStore({ filePath, encryptionKey: "ts_migrate_key" });
    const timeseriesStore = new EncryptedTimeSeriesStore({ filePath: path.join(dir, "timeseries.json"), cipher, compression: gzipTimeSeries });
    const core = createFengSuiCore({ connection: mockConnection(createMockSmsCpe()), stateStore, timeseries: new TimeSeriesRingBuffer(), timeseriesStore });
    try {
      core.monitor.init();
      await Promise.all([core.monitor.flushTimeseries(), stateStore.flushAsync()]);
      assert.ok(cipher.readJsonFile<{timeseries: unknown}>(filePath)?.timeseries === null);
      const policy = historyPreset("compact");
      policy.categories.signal = false;
      await core.monitor.changeHistory(policy, ["signal"]);
      assert.ok(cipher.readJsonFile<{timeseries: unknown}>(filePath)?.timeseries === null);
      assert.equal(timeseriesStore.load()?.fineSlots[0]?.lteRsrp.count, 0);
    } finally { await stopFengSuiCore(core); }
  });

  it("moves the series out of state.json: read from there once, then saved to its own file", async () => {
    const dir = tempDir("fengsui-ts-migrate-");
    const stateFile = path.join(dir, "state.json");
    const cipher = StorageCipher.fromSecret("ts_migrate_key");
    // Under the 3 h of 5 s slots, so a slot leaving that window while the test runs changes nothing
    const old = ringWith(2).toSnapshot(NOW);
    // What an earlier version left: the series inside state.json
    const legacy = new EncryptedStateStore({ filePath: stateFile, encryptionKey: "ts_migrate_key" });
    legacy.update({ timeseries: old });
    await legacy.flushAsync();
    const legacySize = fs.statSync(stateFile).size;

    const stateStore = new EncryptedStateStore({ filePath: stateFile, encryptionKey: "ts_migrate_key" });
    const timeseriesStore = new EncryptedTimeSeriesStore({ filePath: path.join(dir, "timeseries.json"), cipher, compression: gzipTimeSeries });
    const ring = new TimeSeriesRingBuffer({ retentionHours: 168 });
    const core = createFengSuiCore({ connection: mockConnection(createMockSmsCpe()), stateStore, timeseries: ring, timeseriesStore, pollIntervalMs: 60_000 });
    core.monitor.init();
    assertSameSeries(ring.toSnapshot(NOW), old, "restored from state.json");

    await core.monitor.flushTimeseries();
    assertSameSeries(timeseriesStore.load(), old, "in its own file");
    assert.equal(stateStore.getState().timeseries, null);
    // Every save of the state from now on (an alert, the breaker, self-healing) leaves the series out
    stateStore.appendAlert({ severity: "info", code: "TEST", messageZh: "测试", messageEn: "test" });
    await stateStore.flushAsync();
    assert.ok(fs.statSync(stateFile).size * 10 < legacySize, `state.json is ${fs.statSync(stateFile).size} bytes, was ${legacySize}`);

    // A stop saves it once more, and the next start reads it from its own file
    await stopFengSuiCore(core);
    const restarted = new TimeSeriesRingBuffer({ retentionHours: 168 });
    const again = createFengSuiCore({
      connection: mockConnection(createMockSmsCpe()),
      stateStore: new EncryptedStateStore({ filePath: stateFile, encryptionKey: "ts_migrate_key" }),
      timeseries: restarted,
      timeseriesStore,
      pollIntervalMs: 60_000,
    });
    again.monitor.init();
    assertSameSeries(restarted.toSnapshot(NOW), old);
    await stopFengSuiCore(again);
  });

  it("saves nothing before the series was read, so an empty one never replaces a saved one", async () => {
    const dir = tempDir("fengsui-ts-early-");
    const cipher = StorageCipher.fromSecret("ts_early_key");
    const timeseriesStore = new EncryptedTimeSeriesStore({ filePath: path.join(dir, "timeseries.json"), cipher, compression: gzipTimeSeries });
    const saved = ringWith(1).toSnapshot(NOW);
    await timeseriesStore.save(() => saved);
    const core = createFengSuiCore({
      connection: mockConnection(createMockSmsCpe()),
      stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "ts_early_key" }),
      timeseries: new TimeSeriesRingBuffer({ retentionHours: 168 }),
      timeseriesStore,
    });
    await stopFengSuiCore(core);
    assertSameSeries(timeseriesStore.load(), saved);
  });

  it("writes the state and the series to disk every 10 minutes unless STATE_FLUSH_INTERVAL_MS says otherwise", async () => {
    const tmpDir = tempDir("fengsui-flush-default-");
    try {
      const base = { CPE_PASSWORD: "pw_fixture", STATE_FILE: path.join(tmpDir, "data", "state.json") };
      const envPath = path.join(tmpDir, "none.env");
      assert.equal(loadConfig({ overrides: base, ignoreProcessEnv: true, envPath }).stateFlushIntervalMs, 600_000);
      const set = { ...base, STATE_FLUSH_INTERVAL_MS: "3600000" };
      assert.equal(loadConfig({ overrides: set, ignoreProcessEnv: true, envPath }).stateFlushIntervalMs, 3_600_000);
      const core = createFengSuiCore({
        connection: mockConnection(createMockSmsCpe()),
        stateStore: new EncryptedStateStore({ filePath: path.join(tmpDir, "state.json"), encryptionKey: "flush_default_key" }),
        timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }),
        pollIntervalMs: 60_000,
      });
      assert.equal(core.monitor.stateFlushIntervalMs, 600_000);
      await stopFengSuiCore(core);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("immutable encrypted history parts", () => {
  function setup() {
    const dir = tempDir("fengsui-parts-");
    const filePath = path.join(dir, "timeseries.json");
    const cipher = new StorageCipher(FIXTURE_DATA_KEY);
    const open = (compression: TimeSeriesCompression = gzipTimeSeries) =>
      new EncryptedTimeSeriesStore({ filePath, cipher, compression });
    const files = () => fs.readdirSync(dir).sort();
    const parts = () => files().filter(n => n.includes(".part-"));
    const index = () => cipher.readJsonFile<{ format: number; parts: { id: string; start: number; tier: string; bytes: number }[] }>(filePath)!;
    return { dir, cipher, filePath, open, files, parts, index };
  }

  it("migrates the former compressed file and the demo's plain snapshot, counting the open minute once", async () => {
    const f = setup();
    fs.copyFileSync(path.join(import.meta.dirname, "fixtures/history/timeseries-v1.json"), f.filePath);
    const store = f.open();
    const old = store.load()!;
    assert.equal(old.fineSlots.length, 3);
    assert.equal(old.coarseSlots.length, 3);
    const demo = new EncryptedTimeSeriesStore({ filePath: path.join(f.dir, "demo"), cipher: f.cipher });
    f.cipher.writeJsonFile(demo.filePath, { format: 1, snapshot: old });
    assertSameSeries(demo.load(), old);
    assert.equal(new EncryptedTimeSeriesStore({ filePath: f.filePath, cipher: f.cipher }).load(), null);
    const ring = new TimeSeriesRingBuffer({ retentionHours: 120 });
    store.restoreSeries(ring, null);
    assert.equal(ring.policy.minuteHours, 120);
    // A shorter initial minute setting must still give the old rows to the longer-lived parents.
    const short = new TimeSeriesRingBuffer({ retentionHours: 1 });
    f.open().restoreSeries(short, null);
    assert.equal(short.toSnapshot(old.savedAtMs).daySlots?.length, 2);
    assert.equal(short.toSnapshot(old.savedAtMs).coarseSlots.length, 2);
    const now = old.savedAtMs;
    assert.equal(ring.toSnapshot(now).hourSlots?.reduce((a,r) => a + r.sampleCount, 0), 4);
    assert.equal(f.index().format, 1);
    await store.saveSeries(ring, now);
    assert.equal(f.index().format, 2);
    assertSameSeries(f.open().load(), old);
    const restored = new TimeSeriesRingBuffer({ retentionHours: 1 });
    f.open().restoreSeries(restored, null);
    assert.equal(restored.policy.minuteHours, 120);
    assert.equal(restored.toSnapshot(now).daySlots?.at(-1)?.dl.max, 99);
  });

  it("blocks an automatic rewrite if a legacy payload has an unknown schema or invalid samples", async () => {
    const sample = new TimeSeriesRingBuffer().toSnapshot(NOW);
    for (const snapshot of [{ ...sample, schemaVersion: 2 }, { ...sample, coarseSlots: [{ epochMs: 60000, sampleCount: 1 }] }]) {
      for (const form of ["gzip", "snapshot", "embedded"] as const) {
        const f = setup();
        const store = f.open();
        if (form !== "embedded") f.cipher.writeJsonFile(f.filePath, { format: 1, ...(form === "gzip"
          ? { gzip: await gzipTimeSeries.compress(JSON.stringify(snapshot)) } : { snapshot }) });
        const original = form === "embedded" ? null : fs.readFileSync(f.filePath);
        const ring = new TimeSeriesRingBuffer();
        assert.throws(() => store.restoreSeries(ring, form === "embedded" ? snapshot as SerializedTimeSeriesSnapshot : null), /history/i);
        await assert.rejects(store.saveSeries(ring, NOW), /history/i);
        if (original) assert.deepEqual(fs.readFileSync(f.filePath), original);
        else assert.equal(fs.existsSync(f.filePath), false);
        assert.equal(f.parts().length, 0);
      }
    }
  });

  it("never publishes invalid dirty rows over the last readable generation", async () => {
    const filePath = path.join(tempDir("fengsui-dirty-"), "timeseries.json");
    const cipher = StorageCipher.fromSecret("ts_dirty_key");
    const open = () => new EncryptedTimeSeriesStore({ filePath, cipher, compression: gzipTimeSeries });
    const store = open();
    const ring = ringWith(1);
    ring.journal.event("reads", NOW);
    await store.saveSeries(ring, NOW);
    const prior = fs.readFileSync(filePath, "utf8");
    const files = fs.readdirSync(path.dirname(filePath));
    ring.journal.event("reads", NOW);
    const day = ring.journal.days(NOW)[0]!;
    day.service!.reads = -1;
    await assert.rejects(store.saveSeries(ring, NOW), /damaged/);
    assert.equal(fs.readFileSync(filePath, "utf8"), prior);
    assert.deepEqual(fs.readdirSync(path.dirname(filePath)), files);
    const loaded = new TimeSeriesRingBuffer();
    open().restoreSeries(loaded, null);
    assert.equal(loaded.journal.days(NOW)[0]?.service?.reads, 1);
    day.service!.reads = 2;
    await store.saveSeries(ring, NOW);
    open().restoreSeries(loaded, null);
    assert.equal(loaded.journal.days(NOW)[0]?.service?.reads, 2);
  });

  it("changes just the open blocks and reuses the rest even across a restart", async () => {
    const f = setup();
    const ring = ringWith(24);
    const store = f.open();
    await store.saveSeries(ring, NOW);
    const before = f.parts();
    const again = f.open();
    const next = new TimeSeriesRingBuffer();
    again.restoreSeries(next, null);
    await again.saveSeries(next, NOW);
    assert.deepEqual(f.parts(), before);
    next.push({ tsMs: NOW, downloadBps: 1e7, uploadBps: 0, lteRsrpDbm: null, lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: null }, NOW);
    await again.saveSeries(next, NOW);
    assert.equal(f.parts().filter(n => !before.includes(n)).length, 4);
    assert.equal(before.filter(n => !f.parts().includes(n)).length, 4);
    assertSameSeries(f.open().load(), next.toSnapshot(NOW));
    const later = NOW + 9 * DAY;
    await again.saveSeries(next, later);
    assert.ok(f.index().parts.every(p => p.tier === "hour" || p.tier === "day"));
    assert.deepEqual(f.parts(), f.index().parts.map(p => `timeseries.json.part-${p.id}`).sort());
    await again.saveSeries(next, NOW + 366 * DAY * 6);
    assert.equal(f.parts().length, 0);
  });

  it("applies a policy only after the new index is durable, preserving fresh rows on success and the old policy on failure", async () => {
    const f = setup();
    const ring = ringWith(36);
    let fail = false, overlap = false;
    const store = f.open({ ...gzipTimeSeries, async compress(text) {
      if (fail) throw new Error("storage interrupted");
      if (overlap) {
        overlap = false;
        ring.push({ tsMs: NOW + 10000, downloadBps: 1234567, uploadBps: 1, lteRsrpDbm: -98, lteSinrDb: 15, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: null }, NOW + 10000);
        ring.journal.event("writes", NOW + 10000);
      }
      return gzipTimeSeries.compress(text);
    } });
    ring.journal.event("received", NOW);
    await store.saveSeries(ring, NOW);
    const original = ring.toSnapshot(NOW);
    const policy = historyPreset("compact");
    policy.categories.signal = false;
    policy.categories.messages = false;
    fail = true;
    await assert.rejects(store.changePolicy(ring, policy, ["signal", "messages"], NOW), /interrupted/);
    assert.deepEqual(ring.toSnapshot(NOW), original);
    assert.deepEqual(f.open().load()?.policy, original.policy);
    fail = false;
    overlap = true;
    await store.changePolicy(ring, policy, ["signal", "messages"], NOW);
    assert.equal(overlap, false);
    assert.deepEqual(f.open().load()?.policy, policy);
    assert.equal(ring.journal.days(NOW)[0]?.messages, undefined);
    assert.equal(ring.journal.days(NOW).at(-1)?.service?.writes, 1);
    assert.equal(ring.toSnapshot(NOW).fineSlots.at(-1)?.dl.max, 1234567);
    assert.equal(ring.toSnapshot(NOW).fineSlots.at(-1)?.lteRsrp.count, 0);
    await store.saveSeries(ring, NOW + 10000);
    const restarted = new TimeSeriesRingBuffer({ retentionHours: 500 });
    f.open().restoreSeries(restarted, null);
    assert.deepEqual(restarted.policy, policy);
    assertSameSeries(restarted.toSnapshot(NOW + 10000), ring.toSnapshot(NOW + 10000));
  });

  it("keeps a published generation, removes other parts and retries a busy part after restart", async t => {
    const f = setup();
    const store = f.open();
    const ring = ringWith(1);
    await store.saveSeries(ring, NOW);
    const before = f.parts();
    const remove = fs.rmSync;
    const seen: string[] = [];
    const stop = onStorageWriteFailure(file => seen.push(file));
    let busy = "";
    try {
      const rm = t.mock.method(fs, "rmSync", (file: string, opts: fs.RmOptions) => {
        if (!busy && before.includes(path.basename(file))) {
          busy = path.basename(file);
          throw Object.assign(new Error("locked"), { code: "EBUSY" });
        }
        remove(file, opts);
      });
      const policy = historyPreset("compact");
      policy.categories.signal = false;
      await store.changePolicy(ring, policy, ["signal"], NOW);
      assert.deepEqual(f.parts().filter(p => before.includes(p)), [busy]);
      assert.deepEqual(seen, [f.filePath]);
      rm.mock.restore();
      const other = path.join(f.dir, "timeseries.json.part-" + "0".repeat(32));
      fs.writeFileSync(other, "unrelated");
      const next = new TimeSeriesRingBuffer();
      const restart = f.open();
      restart.restoreSeries(next, null);
      assert.deepEqual(next.policy, policy);
      assert.equal(next.toSnapshot(NOW).fineSlots[0]?.lteRsrp.count, 0);
      await restart.saveSeries(next, NOW);
      assert.equal(f.parts().includes(busy), false);
      assert.ok(fs.existsSync(other));
      assertSameSeries(f.open().load(), next.toSnapshot(NOW));
    } finally { stop(); }
  });

  it("never revives retired part references when switching series in a save queue", async () => {
    const f = setup();
    const store = f.open();
    const a = ringWith(1);
    const b = new TimeSeriesRingBuffer();
    await Promise.all([store.saveSeries(a, NOW), store.saveSeries(b, NOW), store.saveSeries(a, NOW)]);
    assertSameSeries(f.open().load(), a.toSnapshot(NOW));
  });

  it("commits an index last, keeps the old generation on failure and discards unfinished parts", async () => {
    const f = setup();
    const ring = ringWith(1);
    let fail = false, i = 0;
    const store = f.open({ ...gzipTimeSeries, async compress(text) {
      if (fail && ++i === 2) throw new Error("compression interrupted");
      return gzipTimeSeries.compress(text);
    } });
    await store.saveSeries(ring, NOW);
    const before = f.files();
    const previous = fs.readFileSync(f.filePath);
    fail = true;
    ring.configure(historyPreset("compact"), NOW, ["signal"]);
    await assert.rejects(store.saveSeries(ring, NOW), /interrupted/);
    assert.deepEqual(f.files(), before);
    assert.deepEqual(fs.readFileSync(f.filePath), previous);
    assert.ok(f.open().load()?.fineSlots[0]?.lteRsrp.count);
    fail = false;
    await store.saveSeries(ring, NOW);
    assert.equal(f.open().load()?.fineSlots[0]?.lteRsrp.count, 0);
    assert.equal(f.open().load()?.policy?.hourMonths, 1);
  });

  it("reports compression and size limit failures before writing the new index", async () => {
    const f = setup();
    const seen: string[] = [];
    const off = onStorageWriteFailure(file => seen.push(file));
    try {
      const ring = ringWith(1);
      await f.open().saveSeries(ring, NOW);
      const old = f.index();
      for (const limit of [false, true]) {
        const failed = f.open({ ...gzipTimeSeries, async compress() {
          if (limit) return "a".repeat(7 * 1024 * 1024);
          throw new Error("compression interrupted");
        } });
        await assert.rejects(() => failed.saveSeries(ring, NOW), /interrupted|history/);
        assert.deepEqual(f.index(), old);
      }
      assert.deepEqual(seen, [f.filePath, f.filePath]);
    } finally { off(); }
  });

  it("freezes a consistent generation before compression, then re-encrypts every part on key change", async () => {
    const f = setup();
    const ring = ringWith(1);
    const snapshot = ring.toSnapshot(NOW);
    let first = true;
    const store = f.open({ ...gzipTimeSeries, async compress(text) {
      if (first) {
        first = false;
        ring.configure(historyPreset("compact"), NOW, ["signal"]);
      }
      return gzipTimeSeries.compress(text);
    } });
    await store.saveSeries(ring, NOW);
    assertSameSeries(f.open().load(), snapshot);
    const before = f.parts();
    const cipher = new StorageCipher("next_fixture_key");
    store.rotateEncryptionKey(cipher);
    await store.saveSeries(ring, NOW);
    assert.ok(f.parts().every(n => !before.includes(n)));
    const copy = new EncryptedTimeSeriesStore({ filePath: f.filePath, cipher, compression: gzipTimeSeries });
    assertSameSeries(copy.load(), ring.toSnapshot(NOW));
    assert.equal(copy.load()?.daySlots?.at(-1)?.lteRsrp.count, 0);
  });

  it("gives up the rows it parsed as they are restored, and never the series handed over from the state file", async () => {
    // The ring by itself: a snapshot is left as it was unless the caller gives it up
    const snap = ringWith(2).toSnapshot(NOW);
    const before = structuredClone(snap);
    const kept = new TimeSeriesRingBuffer();
    kept.restoreSnapshot(snap);
    assert.deepEqual(snap, before);
    const used = new TimeSeriesRingBuffer();
    used.restoreSnapshot(snap, true);
    assert.deepEqual([snap.fineSlots.length, snap.coarseSlots.length, snap.hourSlots?.length, snap.daySlots?.length], [0, 0, 0, 0]);
    assert.deepEqual(used.toSnapshot(NOW), kept.toSnapshot(NOW));
    assert.deepEqual([...drain([1, 2, 3])], [1, 2, 3]);

    // The store: what it read from its own parts comes back the same as what was saved
    const dir = tempDir("fengsui-ts-drain-");
    const open = () => new EncryptedTimeSeriesStore({ filePath: path.join(dir, "timeseries.json"), cipher: StorageCipher.fromSecret("ts_drain_key"), compression: gzipTimeSeries });
    await open().saveSeries(kept, NOW);
    const loaded = new TimeSeriesRingBuffer();
    open().restoreSeries(loaded, null);
    assert.deepEqual(loaded.toSnapshot(NOW), kept.toSnapshot(NOW));

    // A series still embedded in the state file belongs to that file: it is read, not emptied
    const legacy = ringWith(1).toSnapshot(NOW);
    const rows = legacy.fineSlots.length;
    const fresh = new EncryptedTimeSeriesStore({ filePath: path.join(tempDir("fengsui-ts-legacy-"), "timeseries.json"), cipher: StorageCipher.fromSecret("ts_drain_key"), compression: gzipTimeSeries });
    const migrated = new TimeSeriesRingBuffer();
    fresh.restoreSeries(migrated, legacy);
    assert.ok(rows > 0 && legacy.fineSlots.length === rows);
    assert.equal(migrated.toSnapshot(NOW).fineSlots.length, rows);
  });

  it("has room in one index for every part of a history kept as long as the settings allow, and for no more than that", () => {
    const limits = historyLimits();
    const longest = { ...historyPreset("detailed"), fineHours: limits.fineHours, minuteHours: limits.minuteHours, hourMonths: limits.hourMonths, dayYears: limits.dayYears };
    const now = Date.UTC(2026, 11, 20, 12);
    const sizes = { ...HISTORY_SHARD, ...JOURNAL_SHARD };
    const id = (n: number) => n.toString(16).padStart(32, "0");
    let n = 0;
    // Each tier's parts from the start of what it keeps to now; the journals go by the hour and day tiers
    const parts = ([["fine", "fine"], ["minute", "minute"], ["hour", "hour"], ["day", "day"], ["usageHour", "hour"], ["usageDay", "day"]] as const).flatMap(([tier, kept]) => {
      const out = [];
      for (let start = Math.floor(historyStart(kept, longest, now) / sizes[tier]) * sizes[tier]; start <= now; start += sizes[tier]) out.push({ id: id(n++), tier, start, bytes: 1, plainBytes: 1 });
      return out;
    });
    const index = { format: 2, savedAtMs: now, policy: longest, parts };
    assert.equal(historyParts(index).length, parts.length);
    // A fifth more than the longest history has is turned down: the bound is on the count, not only on the windows
    const more = Array.from({ length: Math.ceil(parts.length * 1.2) }, (_, i) => ({ id: id(i), tier: "fine", start: i * HOUR, bytes: 1, plainBytes: 1 }));
    assert.throws(() => historyParts({ ...index, parts: more }));
  });

  it("rejects malformed, missing, swapped, oversize and too-new parts without replacing the index", async () => {
    const f = setup();
    await f.open().saveSeries(ringWith(1), NOW);
    const doc = f.index();
    for (const retired of ["not a list", ["../escape"], [doc.parts[0]!.id], ["a".repeat(32), "a".repeat(32)]]) {
      f.cipher.writeJsonFile(f.filePath, { ...doc, retired });
      assert.throws(() => f.open().load(), /history/i);
    }
    for (const override of [{ id: "../escape" }, { bytes: 129 * 1024 * 1024 }, { start: 5 }]) {
      f.cipher.writeJsonFile(f.filePath, { ...doc, parts: [{ ...doc.parts[0], ...override }] });
      assert.throws(() => f.open().load(), /history/i);
    }
    f.cipher.writeJsonFile(f.filePath, { ...doc, parts: [doc.parts[0], doc.parts[0]] });
    assert.throws(() => f.open().load(), /history/i);
    f.cipher.writeJsonFile(f.filePath, doc);
    const file = path.join(f.dir, f.parts()[0]!);
    const data = f.cipher.readJsonFile<Record<string, unknown>>(file)!;
    f.cipher.writeJsonFile(file, { ...data, version: 2 });
    assert.throws(() => f.open().load(), DataFormatTooNewError);
    fs.copyFileSync(path.join(f.dir, f.parts()[1]!), file);
    assert.throws(() => f.open().load(), /history/i);
    fs.rmSync(file);
    const open = f.open();
    assert.throws(() => open.load(), /history/i);
    await assert.rejects(open.saveSeries(new TimeSeriesRingBuffer(), NOW + HOUR), /history/i);
    assert.deepEqual(f.index(), doc);
  });
});

/** Old five-second and minute parts stay on disk until something needs them. The reference is a ring
 * holding every row, restored from the same files with load(). */
describe("history read from disk on demand", () => {
  const LONG = { ...historyPreset("detailed"), fineHours: 168, minuteHours: 8760 };
  // Not near a shard boundary, and the same in every run
  const END = Date.UTC(2026, 10, 18, 14, 23, 35);
  const HOLD = { fine: DAY, minute: 7 * DAY };

  function random(seed: number) {
    return () => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed / 2 ** 32;
    };
  }

  function record(ring: TimeSeriesRingBuffer, at: number, next: () => number): void {
    const maybe = (n: number) => next() < 0.1 ? null : n;
    assert.ok(ring.push({
      tsMs: at, downloadBps: maybe(next() * 9e8), uploadBps: maybe(next() * 4e7), lteRsrpDbm: maybe(-70 - Math.floor(next() * 40)),
      lteSinrDb: maybe(Math.floor(next() * 25)), nrRsrpDbm: maybe(-70 - Math.floor(next() * 40)), nrSinrDb: maybe(Math.floor(next() * 25)),
      temperatureCelsius: maybe(30 + Math.floor(next() * 30)),
    }, at));
    ring.journal.event("reads", at);
  }

  let made: Promise<string> | undefined;
  /** A month of readings with gaps, the last days denser. */
  function generated(): Promise<string> {
    return made ??= (async () => {
      const dir = tempDir("fengsui-lazy-seed-");
      const ring = new TimeSeriesRingBuffer();
      ring.configure(LONG, END);
      const next = random(20261118);
      for (let at = END - 33 * DAY; at <= END;) {
        record(ring, at, next);
        const dense = at > END - 3.3 * DAY;
        at += next() < 0.0004 ? Math.floor(next() * DAY / 5000) * 5000 : dense ? 5000 * (1 + Math.floor(next() * 12)) : 60_000 * (1 + Math.floor(next() * 4)) + 5000;
      }
      record(ring, END, next);
      await new EncryptedTimeSeriesStore({ filePath: path.join(dir, "timeseries.json"), cipher: new StorageCipher(FIXTURE_DATA_KEY), compression: gzipTimeSeries }).saveSeries(ring, END);
      return dir;
    })();
  }

  /** The files are never changed in place, so every test links to the same ones. */
  const change = (file: string, data?: Buffer) => { fs.rmSync(file, { force: true }); if (data) fs.writeFileSync(file, data); };

  type Index = { format: number; policy: unknown; retired?: string[]; parts: { id: string; tier: string; start: number; bytes: number; rows?: number }[] };
  async function setup(t: TestContext) {
    let now = END;
    t.mock.method(Date, "now", () => now);
    const dir = tempDir("fengsui-lazy-");
    const seed = await generated();
    for (const name of fs.readdirSync(seed)) fs.linkSync(path.join(seed, name), path.join(dir, name));
    const filePath = path.join(dir, "timeseries.json");
    const cipher = new StorageCipher(FIXTURE_DATA_KEY);
    const reads = { count: 0 };
    const open = (key = cipher) => new EncryptedTimeSeriesStore({ filePath, cipher: key, compression: {
      compress: gzipTimeSeries.compress,
      decompress(text, limit) { reads.count++; return gzipTimeSeries.decompress(text, limit); },
    } });
    const index = () => cipher.readJsonFile<Index>(filePath)!;
    const whole = new TimeSeriesRingBuffer();
    whole.restoreSnapshot(open().load());
    const lazy = new TimeSeriesRingBuffer();
    const store = open();
    reads.count = 0;
    store.restoreSeries(lazy, null);
    const partOf = (tier: string, at: number) => index().parts.filter(p => p.tier === tier && p.start <= at).sort((a, b) => b.start - a.start)[0]!;
    const fileOf = (id: string) => `${filePath}.part-${id}`;
    return { dir, filePath, cipher, open, index, whole, lazy, store, reads, partOf, fileOf, at: (value: number) => { now = value; } };
  }

  /** Compared as text. A deep comparison of a failing result would print all of it. */
  const same = (a: unknown, b: unknown, what: string) => assert.ok(JSON.stringify(a) === JSON.stringify(b), `${what} differs`);

  /** What is kept, without the times of the save and of the newest sample. */
  const kept = (s: SerializedTimeSeriesSnapshot | null) => s && [s.policy, s.journal, s.fineSlots, s.coarseSlots, s.hourSlots, s.daySlots];

  it("starts with only the recent readings and the summaries in memory", async t => {
    const f = await setup(t);
    const { parts } = f.index();
    const recent = parts.filter(p => (p.tier !== "fine" && p.tier !== "minute") || p.start + HISTORY_SHARD[p.tier] > END - HOLD[p.tier]);
    assert.ok(parts.length > recent.length + 100, "most of the history is old");
    assert.equal(f.reads.count, recent.length);
    // The number of rows is in the index: only the part at the edge of a retention period is opened to count
    same(f.lazy.counts(END), f.whole.counts(END), "counts");
    assert.ok(f.reads.count <= recent.length + 2);
    for (const preset of ["1h", "6h", "12h", "24h"] as const) f.lazy.query({ preset, nowMs: END });
    assert.ok(f.reads.count <= recent.length + 2, "the last day is answered from memory");
  });

  it("answers every window and range exactly as if all rows were in memory", async t => {
    const f = await setup(t);
    const next = random(7);
    const queries: TimeSeriesQueryParams[] = [];
    for (const preset of ["1h", "6h", "12h", "24h", "7d", "30d", "1y"] as const) {
      for (const maxPoints of [1, 97, 1440]) queries.push({ preset, maxPoints, nowMs: END });
    }
    for (let i = 0; i < 90; i++) {
      const toMs = END - Math.floor(next() ** 2 * 34 * DAY);
      const fromMs = toMs - Math.ceil(next() ** 3 * 30 * DAY) - 5000;
      queries.push({ preset: "custom", fromMs, toMs, nowMs: END, maxPoints: 1 + Math.floor(next() * 1440), ...(next() < 0.5 ? { bucketMs: Math.ceil(next() * 7200) * 1000 } : {}) });
    }
    let answered = 0;
    for (const q of queries) {
      const expected = f.whole.query(q);
      answered += expected.points.length;
      same(f.lazy.query(q), expected, JSON.stringify(q));
      if (queries.indexOf(q) % 8 === 0) same(await f.lazy.queryInTurns(q), expected, `${JSON.stringify(q)} in turns`);
    }
    assert.ok(answered > 10_000 && f.reads.count > 500, "old parts were needed");
    same(f.lazy.toSnapshot(END), f.whole.toSnapshot(END), "the whole history");
  });

  it("builds the same year report, in one go or in turns", async t => {
    const f = await setup(t);
    const report = (ring: TimeSeriesRingBuffer) => ({ timeseries: ring, getCachedTelemetry: () => null });
    const archive = new YearArchive({ filePath: path.join(f.dir, "year-reports.json"), cipher: f.cipher });
    archive.load();
    // Drop the calendar statistics of the first weeks, as a history from before them has none
    for (const ring of [f.whole, f.lazy]) ring.journal.restore({ usageHour: [], usageDay: ring.journal.days(END).filter(d => d.first > END - 10 * DAY) }, ring.policy, END);
    const expected = archive.preview(report(f.whole), 2026, END);
    assert.ok(expected.report.trend!.days.length > 20);
    const before = f.reads.count;
    same(archive.preview(report(f.lazy), 2026, END), expected, "year report");
    assert.ok(f.reads.count > before + 50, "the minutes came from disk");
    same(await archive.read(report(f.lazy), 2026, END), expected, "year report in turns");
  });

  it("lets readings go once they are old and saved, never before, and stores what an old block still gains", async t => {
    const f = await setup(t);
    const rows = () => { const n = f.reads.count; const point = f.lazy.query({ preset: "custom", fromMs: END - 20 * HOUR, toMs: END - 19 * HOUR, nowMs: END + 2 * DAY }).points; return [f.reads.count - n, point.length] as const; };
    for (let at = END + 5000; at < END + 2 * DAY; at += 15 * 60_000) { for (const ring of [f.lazy, f.whole]) record(ring, at, random(at % 9973)); }
    assert.equal(rows()[0], 0, "not saved yet: still in memory");
    f.at(END + 2 * DAY);
    await f.store.saveSeries(f.lazy, END + 2 * DAY);
    const [loaded, points] = rows();
    assert.ok(loaded > 0 && points > 0, "read back from its part");
    same(f.lazy.toSnapshot(END + 2 * DAY), f.whole.toSnapshot(END + 2 * DAY), "after two more days");
    // A late sample cannot be older than a minute, but a corrected clock can write into any block
    const back = END - 20 * DAY;
    for (const ring of [f.lazy, f.whole]) for (let i = 0; i < 4; i++) ring.push({ tsMs: back + i * 5000, downloadBps: 5, uploadBps: 5, lteRsrpDbm: -80, lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: 40 }, back + i * 5000);
    f.at(back + HOUR);
    same(f.lazy.toSnapshot(back + 15_000), f.whole.toSnapshot(back + 15_000), "after the clock went back");
    await f.store.saveSeries(f.lazy, back + 15_000);
    const again = new TimeSeriesRingBuffer();
    f.open().restoreSeries(again, null);
    same(again.toSnapshot(back + 15_000), f.whole.toSnapshot(back + 15_000), "after a restart");
  });

  for (const [name, change, forget] of [
    ["shorter periods", { fineHours: 50, minuteHours: 401 }, []],
    ["a longer hourly period than before", { hourMonths: 1 }, []],
    ["forgetting speeds", {}, ["traffic"]],
    ["forgetting every curve", {}, ["traffic", "signal", "router"]],
    ["forgetting signal with shorter periods", { fineHours: 100, minuteHours: 300, dayYears: 1 }, ["signal", "cells"]],
  ] as const) {
    it(`previews and applies ${name} exactly, a few parts at a time`, async t => {
      const f = await setup(t);
      const policy = { ...LONG, ...change, categories: { ...LONG.categories } };
      for (const key of forget) policy.categories[key] = false;
      same(await f.lazy.review(policy, forget, END), await f.whole.review(policy, forget, END), "preview");
      const files = new Set(f.index().parts.map(p => p.id));
      await f.store.changePolicy(f.lazy, policy, forget, END);
      f.whole.configure(policy, END, forget);
      const check = (what: string) => {
        same(f.lazy.counts(END), f.whole.counts(END), `${what}: counts`);
        same(f.lazy.toSnapshot(END), f.whole.toSnapshot(END), `${what}: rows`);
      };
      check("applied");
      assert.ok(f.index().parts.every(p => fs.existsSync(f.fileOf(p.id))));
      const left = fs.readdirSync(f.dir).filter(n => n.includes(".part-")).length;
      assert.equal(left, f.index().parts.length, "replaced parts are gone");
      if (!forget.length) assert.ok(f.index().parts.filter(p => !files.has(p.id)).length <= 8, "only the parts at an edge are rewritten");
      // Nothing changed since: the next save has nothing to write
      const settled = f.index().parts.map(p => p.id).sort();
      await f.store.saveSeries(f.lazy, END);
      const curves = f.index().parts.filter(p => p.tier === "fine" || p.tier === "minute").map(p => p.id);
      assert.ok(curves.every(id => settled.includes(id)));
      const again = new TimeSeriesRingBuffer();
      f.open().restoreSeries(again, null);
      same(kept(again.toSnapshot(END)), kept(f.whole.toSnapshot(END)), "after a restart");
      // And back to the long periods: what is gone stays gone, missing parents come back from finer rows
      const longer = { ...LONG, categories: policy.categories };
      same(await f.lazy.review(longer, [], END), await f.whole.review(longer, [], END), "second preview");
      await f.store.changePolicy(f.lazy, longer, [], END);
      f.whole.configure(longer, END);
      check("lengthened");
    });
  }

  it("keeps readings polled while a change is being saved", async t => {
    const f = await setup(t);
    const policy = { ...LONG, categories: { ...LONG.categories, traffic: false } };
    let polled = 0;
    const store = new EncryptedTimeSeriesStore({ filePath: f.filePath, cipher: f.cipher, compression: { ...gzipTimeSeries, async compress(text) {
      if (++polled % 50 === 0) for (const ring of [f.lazy, f.whole]) record(ring, END + polled * 100, random(polled));
      return gzipTimeSeries.compress(text);
    } } });
    store.restoreSeries(f.lazy, null);
    await store.changePolicy(f.lazy, policy, ["traffic"], END);
    assert.ok(polled > 150);
    f.whole.configure(policy, END, ["traffic"]);
    const later = END + 60_000;
    same(f.lazy.toSnapshot(later), f.whole.toSnapshot(later), "live");
    await store.saveSeries(f.lazy, later);
    const again = new TimeSeriesRingBuffer();
    f.open().restoreSeries(again, null);
    same(kept(again.toSnapshot(later)), kept(f.whole.toSnapshot(later)), "stored");
  });

  it("re-encrypts the parts on disk when the key changes", async t => {
    const f = await setup(t);
    const before = f.index().parts.map(p => p.id);
    const cipher = new StorageCipher("next_fixture_key");
    f.store.rotateEncryptionKey(cipher);
    same(f.lazy.query({ preset: "custom", fromMs: END - 20 * DAY, toMs: END - 19 * DAY, nowMs: END }), f.whole.query({ preset: "custom", fromMs: END - 20 * DAY, toMs: END - 19 * DAY, nowMs: END }), "before the save");
    await f.store.saveSeries(f.lazy, END);
    const after = cipher.readJsonFile<Index>(f.filePath)!.parts;
    assert.ok(after.every(p => !before.includes(p.id)));
    same(f.lazy.toSnapshot(END), f.whole.toSnapshot(END), "after the save");
    same(f.open(cipher).load()?.coarseSlots, f.whole.toSnapshot(END).coarseSlots, "under the new key");
  });

  it("says that an old part cannot be read, keeps running and keeps the file", async t => {
    const f = await setup(t);
    const bad = f.partOf("minute", END - 20 * DAY);
    const file = f.fileOf(bad.id);
    const data = fs.readFileSync(file);
    const damaged = Buffer.from(data);
    damaged[damaged.length >> 1]! ^= 1;
    const range = { preset: "custom", fromMs: bad.start, toMs: bad.start + HOUR, nowMs: END } as const;
    const near = { preset: "custom", fromMs: END - 15 * DAY, toMs: END - 14 * DAY, nowMs: END } as const;
    for (const break_ of [() => change(file), () => change(file, damaged)]) {
      break_();
      assert.throws(() => f.lazy.query(range), HistoryReadError);
      await assert.rejects(f.lazy.queryInTurns(range), HistoryReadError);
      same(f.lazy.query(near), f.whole.query(near), "another range");
      same(f.lazy.counts(END), f.whole.counts(END), "counts");
      // Neither a preview nor a removal can be exact without it, so nothing is changed
      const policy = { ...LONG, categories: { ...LONG.categories, traffic: false } };
      await assert.rejects(f.lazy.review(policy, ["traffic"], END), HistoryReadError);
      const index = fs.readFileSync(f.filePath);
      await assert.rejects(f.store.changePolicy(f.lazy, policy, ["traffic"], END), HistoryReadError);
      assert.deepEqual(fs.readFileSync(f.filePath), index);
      assert.deepEqual(f.lazy.policy, LONG);
      for (const ring of [f.lazy, f.whole]) record(ring, END + 5000, random(1));
      await f.store.saveSeries(f.lazy, END + 5000);
      assert.ok(f.index().parts.some(p => p.id === bad.id), "a save keeps naming the part");
    }
    const refusal = refusalOf(new HistoryReadError("minute", bad.start, null));
    assert.deepEqual([refusal?.status, refusal?.errorCode], [500, "INTERNAL_ERROR"]);
    for (const text of [refusal!.messageEn, refusal!.messageZh!]) {
      assert.ok(text.includes(new Date(bad.start).toISOString().slice(0, 16)));
      assert.match(text, /cpe-dash doctor/);
    }
    // A new key cannot be applied to it: the file and its entry stay, and everything else is saved
    const cipher = new StorageCipher("next_fixture_key");
    f.store.rotateEncryptionKey(cipher);
    await f.store.saveSeries(f.lazy, END + 5000);
    assert.deepEqual(fs.readFileSync(file), damaged);
    assert.ok(cipher.readJsonFile<Index>(f.filePath)!.parts.some(p => p.id === bad.id));
    // Put back, it is read again without a restart
    change(file, data);
    same(f.lazy.query(range), f.whole.query(range), "once the file is back");
    // Its time comes like that of the rest
    await f.store.changePolicy(f.lazy, { ...LONG, minuteHours: 240 }, [], END + 5000);
    assert.equal(fs.existsSync(file), false);
  });

  it("goes on recording when a corrected clock lands in a part that cannot be read", async t => {
    const f = await setup(t);
    const bad = f.partOf("minute", END - 20 * DAY);
    const back = bad.start + HOUR;
    const known = f.whole.toSnapshot(END).hourSlots!.find(r => r.epochMs === back)!.sampleCount;
    fs.rmSync(f.fileOf(bad.id));
    let taken = 0;
    for (let i = 0; i < 4; i++) taken += Number(f.lazy.push({ tsMs: back + i * 5000, downloadBps: 5, uploadBps: 5, lteRsrpDbm: -80, lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: 40 }, back + i * 5000));
    assert.equal(taken, 2, "the first two only confirm that the clock moved");
    // Minutes cannot be written into that part. The other tiers have the samples, and the hour answers.
    const hour = f.lazy.query({ preset: "custom", fromMs: back, toMs: back + 20_000, nowMs: back + 20_000, bucketMs: HOUR }).points;
    assert.deepEqual(hour.map(p => [p.tsMs, p.sampleCount]), [[back, known + 2]]);
    assert.throws(() => f.lazy.query({ preset: "custom", fromMs: back, toMs: back + 20_000, nowMs: back + 20_000, bucketMs: 5000 }), HistoryReadError);
    await f.store.saveSeries(f.lazy, back + 20_000);
    assert.ok(f.index().parts.some(p => p.id === bad.id));
  });

  it("does not start on a history whose old parts are missing or cut short, and leaves it alone", async t => {
    for (const cut of [true, false]) {
      const f = await setup(t);
      const file = f.fileOf(f.partOf("minute", END - 20 * DAY).id);
      change(file, cut ? fs.readFileSync(file).subarray(0, 100) : undefined);
      const index = fs.readFileSync(f.filePath);
      const store = f.open();
      const ring = new TimeSeriesRingBuffer();
      assert.throws(() => store.restoreSeries(ring, null), /history/i);
      await assert.rejects(store.saveSeries(ring, END), /history/i);
      assert.deepEqual(fs.readFileSync(f.filePath), index);
    }
  });

  it("counts the rows of parts saved by an earlier release once, and refuses a wrong count", async t => {
    const f = await setup(t);
    const doc = f.index();
    assert.ok(doc.parts.every(p => Number.isSafeInteger(p.rows)));
    f.cipher.writeJsonFile(f.filePath, { ...doc, parts: doc.parts.map(p => ({ ...p, rows: undefined })) });
    const store = f.open();
    const ring = new TimeSeriesRingBuffer();
    store.restoreSeries(ring, null);
    same(ring.counts(END), f.whole.counts(END), "counts");
    const n = f.reads.count;
    ring.counts(END);
    assert.ok(f.reads.count - n <= 2);
    await store.saveSeries(ring, END);
    same(f.index().parts.map(p => [p.id, p.rows]).sort(), doc.parts.map(p => [p.id, p.rows]).sort(), "row counts");
    for (const rows of [0, 1.5, 9999, "7"]) {
      f.cipher.writeJsonFile(f.filePath, { ...doc, parts: [{ ...doc.parts[0]!, rows }] });
      assert.throws(() => f.open().load(), /history/i);
    }
    f.cipher.writeJsonFile(f.filePath, { ...doc, parts: [{ ...doc.parts[0]!, rows: doc.parts[0]!.rows! - 1 }] });
    assert.throws(() => f.open().load(), /history/i);
  });

  /** Resolves in the first pause of whatever is running in turns. */
  const paused = () => new Promise<void>(resolve => { setImmediate(resolve); });
  const sample = (at: number, value = 5): TimeSeriesSampleInput => ({ tsMs: at, downloadBps: value, uploadBps: value, lteRsrpDbm: -80, lteSinrDb: null,
    nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: 40 });

  /** A year report which has minutes to read from disk, and a reading of the billing cycle today. */
  async function reporting(t: TestContext) {
    const f = await setup(t);
    const { journal } = f.lazy;
    const usageDay = structuredClone(journal.days(END).filter(d => d.first > END - 10 * DAY));
    const cycle = { at: END, start: "2026-11-01", bytes: "1000", limit: null, over: null };
    usageDay.at(-1)!.cycles = [cycle] as unknown as NonNullable<(typeof usageDay)[number]["cycles"]>;
    usageDay.at(-1)!.signal = { lte: { sum: -80, count: 1, min: -80, max: -80, minAt: END, maxAt: END }, modeMs: {} } as unknown as NonNullable<(typeof usageDay)[number]["signal"]>;
    for (const ring of [f.lazy, f.whole]) ring.journal.restore(structuredClone({ usageHour: [], usageDay }), ring.policy, END);
    const archive = new YearArchive({ filePath: path.join(f.dir, "year-reports.json"), cipher: f.cipher });
    archive.load();
    const source = (ring: TimeSeriesRingBuffer) => ({ timeseries: ring, getCachedTelemetry: () => null });
    return { ...f, archive, source, cycle };
  }

  it("reports the year as it was when the report began, whatever is polled in its pauses", async t => {
    const f = await reporting(t);
    const expected = f.archive.preview(f.source(f.whole), 2026, END);
    assert.equal(expected.report.traffic?.cycles.length, 1);
    const reading = f.archive.read(f.source(f.lazy), 2026, END);
    await paused();
    const today = f.lazy.journal.days(END).at(-1)!;
    today.cycles![0] = { ...today.cycles![0]!, at: END + 5000 };
    today.signal!.lte!.count++;
    today.signal!.lte!.sum -= 80;
    f.lazy.journal.event("reads", END + 5000);
    same(await reading, expected, "report");
  });

  it("does not mix two history settings in one year report", async t => {
    const f = await reporting(t);
    const policy = { ...LONG, categories: { ...LONG.categories, signal: false } };
    const reading = f.archive.read(f.source(f.lazy), 2026, END);
    await paused();
    for (const ring of [f.lazy, f.whole]) ring.configure(policy, END, ["signal"]);
    same(await reading, f.archive.preview(f.source(f.whole), 2026, END), "report");
  });

  it("answers a query that overlaps a poll and a policy change", async t => {
    const f = await setup(t);
    const range = { preset: "custom", fromMs: END - 25 * DAY, toMs: END - 3 * DAY, nowMs: END, bucketMs: 1_000_000 } as const;
    const total = (points: readonly { sampleCount: number }[]) => points.reduce((n, p) => n + p.sampleCount, 0);
    const expected = f.whole.query(range).points;
    const asked = f.lazy.queryInTurns(range);
    await paused();
    record(f.lazy, END + 5000, random(3));
    await f.store.changePolicy(f.lazy, { ...LONG, minuteHours: 240 }, [], END + 5000);
    // What is gone by then is answered from the hours: coarser, never missing, never called damaged
    assert.equal(total((await asked).points), total(expected));
  });

  /** Rewrites everything, and runs `during` once while the parts are being written. */
  async function changing(f: Awaited<ReturnType<typeof setup>>, during: () => void, at = END, when = 20) {
    let writes = 0;
    const store = new EncryptedTimeSeriesStore({ filePath: f.filePath, cipher: f.cipher, compression: { ...gzipTimeSeries, compress(text) {
      if (++writes === when) during();
      return gzipTimeSeries.compress(text);
    } } });
    store.restoreSeries(f.lazy, null);
    const policy = { ...LONG, categories: { ...LONG.categories, traffic: false } };
    await store.changePolicy(f.lazy, policy, ["traffic"], at);
    f.whole.configure(policy, at, ["traffic"]);
    return store;
  }

  it("does not bring back what a corrected clock removed while a change was being saved", async t => {
    const f = await setup(t);
    const back = END - 12 * DAY;
    const store = await changing(f, () => {
      for (const ring of [f.lazy, f.whole]) for (let i = 0; i < 4; i++) ring.push(sample(back + i * 5000), back + i * 5000);
    });
    const later = back + 15_000;
    same(kept(f.lazy.toSnapshot(later)), kept(f.whole.toSnapshot(later)), "live");
    f.at(later);
    await store.saveSeries(f.lazy, later);
    const again = new TimeSeriesRingBuffer();
    f.open().restoreSeries(again, null);
    same(kept(again.toSnapshot(later)), kept(f.whole.toSnapshot(later)), "stored");
  });

  it("takes a late sample for a finished block while a change is being saved", async t => {
    const f = await setup(t);
    const hour = Math.ceil(END / HOUR) * HOUR;
    for (const ring of [f.lazy, f.whole]) for (const at of [hour - 5000, hour + 20_000]) ring.push(sample(at), at);
    f.at(hour + 20_000);
    await f.store.saveSeries(f.lazy, hour + 20_000);
    let late = false;
    await changing(f, () => {
      late = f.lazy.push(sample(hour - 5000, 7), hour + 25_000);
      f.whole.push(sample(hour - 5000, 7), hour + 25_000);
    }, hour + 20_000);
    assert.ok(late);
    same(f.lazy.toSnapshot(hour + 20_000), f.whole.toSnapshot(hour + 20_000), "live");
  });

  it("previews a removal while another change replaces the parts", async t => {
    const f = await setup(t);
    const policy = { ...LONG, categories: { ...LONG.categories, signal: false } };
    const expected = await f.whole.review(policy, ["signal"], END);
    let review: ReturnType<TimeSeriesRingBuffer["review"]> | undefined;
    await changing(f, () => {
      review = f.lazy.review(policy, ["signal"], END);
      review.catch(() => {});
    }, END, f.index().parts.length - 10);
    assert.ok(review);
    same(await review, expected, "preview");
  });

  it("keeps the summary of an hour whose minutes cannot be read when the clock is corrected into it", async t => {
    const f = await setup(t);
    const bad = f.partOf("minute", END - 20 * DAY);
    const hour = bad.start + 2 * HOUR, back = hour + 30 * 60_000;
    const samples = (ring: TimeSeriesRingBuffer, tier: "hourSlots" | "daySlots", at: number) =>
      ring.toSnapshot(back + 15_000)[tier]!.find(r => r.epochMs === at)?.sampleCount ?? 0;
    const day = Math.floor(back / DAY) * DAY;
    const hours = f.whole.toSnapshot(END).hourSlots!;
    const earlier = hours.filter(r => r.epochMs >= day && r.epochMs < hour).reduce((n, r) => n + r.sampleCount, 0);
    const before = hours.find(r => r.epochMs === hour)!.sampleCount;
    const file = f.fileOf(bad.id), data = fs.readFileSync(file);
    change(file);
    for (let i = 0; i < 4; i++) f.lazy.push(sample(back + i * 5000), back + i * 5000);
    change(file, data);
    assert.equal(samples(f.lazy, "hourSlots", hour), before + 2);
    assert.equal(samples(f.lazy, "daySlots", day), earlier + before + 2);
  });

  it("counts the parts of an earlier release after starting, a part at a time", async t => {
    const f = await setup(t);
    const doc = f.index();
    f.cipher.writeJsonFile(f.filePath, { ...doc, parts: doc.parts.map(p => ({ ...p, rows: undefined })) });
    const store = f.open(), ring = new TimeSeriesRingBuffer();
    store.restoreSeries(ring, null);
    change(f.fileOf(f.partOf("minute", END - 20 * DAY).id));
    const counting = ring.countStored();
    f.reads.count = 0;
    await paused();
    assert.ok(f.reads.count <= 1, "other work comes between two parts");
    await counting;
    const n = f.reads.count;
    ring.counts(END, undefined, true);
    assert.ok(n > 100 && f.reads.count - n <= 2);
  });

  it("counts them when the daemon starts, not when the settings are opened", async t => {
    const f = await setup(t);
    const doc = f.index();
    f.cipher.writeJsonFile(f.filePath, { ...doc, parts: doc.parts.map(p => ({ ...p, rows: undefined })) });
    const ring = new TimeSeriesRingBuffer();
    const stateStore = new EncryptedStateStore({ filePath: path.join(f.dir, "state.json"), encryptionKey: FIXTURE_DATA_KEY });
    const core = createFengSuiCore({ connection: mockConnection(createMockSmsCpe()), stateStore, timeseries: ring, timeseriesStore: f.open(), pollIntervalMs: 60_000 });
    try {
      core.monitor.start();
      for (let before = -1; f.reads.count !== before;) {
        before = f.reads.count;
        await new Promise(resolve => { setTimeout(resolve, 200); });
      }
      const n = f.reads.count;
      ring.counts(END, undefined, true);
      assert.ok(n > 100 && f.reads.count - n <= 2);
    } finally { await stopFengSuiCore(core); }
    assert.ok(f.index().parts.every(p => Number.isSafeInteger(p.rows)), "and saved with the index");
  });
});
