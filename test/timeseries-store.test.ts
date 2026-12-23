import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { FIXTURE_DATA_KEY } from "../scripts/data-fixture.ts";
import { JOURNAL_SHARD } from "../src/history-period.ts";
import { DAY, HISTORY_SHARD, HOUR, historyLimits, historyPreset, historyStart } from "../src/history-retention.ts";
import { loadConfig } from "../src/config.ts";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { DataFormatTooNewError, onStorageWriteFailure, StorageCipher } from "../src/encrypted-file.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { gzipTimeSeries } from "../src/timeseries-gzip.ts";
import { EncryptedTimeSeriesStore, historyParts, type TimeSeriesCompression } from "../src/timeseries-store.ts";
import { type SerializedTimeSeriesSnapshot, TimeSeriesRingBuffer, drain } from "../src/timeseries.ts";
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
