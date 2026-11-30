import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { DataFormatTooNewError, StorageCipher } from "../src/encrypted-file.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { gzipTimeSeries } from "../src/timeseries-gzip.ts";
import { EncryptedTimeSeriesStore, type TimeSeriesCompression } from "../src/timeseries-store.ts";
import { type SerializedTimeSeriesSnapshot, TimeSeriesRingBuffer } from "../src/timeseries.ts";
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
    assert.deepEqual(Object.keys(doc ?? {}).sort(), ["format", "gzip"]);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    // The whole series as state.json held it is many times the size
    assert.ok(fs.statSync(filePath).size * 4 < cipher.serializeJson({ timeseries: snapshot }).length, "compressed");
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
    assert.equal(new EncryptedTimeSeriesStore({ filePath: gzipped, cipher }).load(), null);
    const broken: TimeSeriesCompression = { compress: gzipTimeSeries.compress, decompress: () => "not json" };
    assert.equal(new EncryptedTimeSeriesStore({ filePath: gzipped, cipher, compression: broken }).load(), null);
  });

  it("refuses a file a newer version wrote, and saves in order however long each compression takes", async () => {
    const dir = tempDir("fengsui-ts-store-order-");
    const cipher = StorageCipher.fromSecret("ts_store_key");
    const newer = path.join(dir, "newer.json");
    cipher.writeJsonFile(newer, { format: 2 });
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
