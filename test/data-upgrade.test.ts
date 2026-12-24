import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { FIXTURE_DATA_KEY } from "../scripts/data-fixture.ts";
import { AuditLog } from "../src/audit-log.ts";
import { ConsoleSettings } from "../src/console-settings.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { inspectDataFiles } from "../src/maintenance.ts";
import { TelegramStateStore } from "../src/notify/telegram-bot.ts";
import { ContactBook } from "../src/sms/contacts.ts";
import { SmsMirrorStore } from "../src/sms/mirror.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { YearArchive } from "../src/year-archive.ts";
import { gzipTimeSeries } from "../src/timeseries-gzip.ts";
import { driverTelemetrySnapshot } from "../src/drivers/snapshot.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { EncryptedTimeSeriesStore } from "../src/timeseries-store.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

/** One folder per release, each the data directory that release's own daemon wrote (scripts/data-fixture.ts). */
const FIXTURES = path.join(import.meta.dirname, "fixtures", "data");
const releases = fs.readdirSync(FIXTURES).filter((name) => /^\d+\.\d+\.\d+$/.test(name));

describe("data written by every earlier release", () => {
  it("has the data of at least one release to open", () => {
    assert.ok(releases.includes("1.9.6"), `found ${releases.join(", ")}`);
  });

  for (const release of releases) {
    it(`opens what ${release} wrote as it is, with nothing quarantined`, async () => {
      const dir = tempDir("fengsui-upgrade-");
      try {
        fs.cpSync(path.join(FIXTURES, release), dir, { recursive: true });
        const file = (name: string): string => path.join(dir, name);
        const config = {
          dataEncryptionKey: FIXTURE_DATA_KEY,
          stateFile: file("state.json"),
          smsFile: file("sms.json"),
          contactsFile: file("contacts.json"),
          telegramStateFile: file("telegram.json"),
          settingsFile: file("settings.json"),
          auditFile: file("audit.json"),
          yearReportsFile: file("year-reports.json"),
          timeseriesFile: file("timeseries.json"),
        };
        // A file added after the release (timeseries.json came after 1.9.6) is simply not there yet
        const written = new Set(fs.readdirSync(dir));
        for (const report of inspectDataFiles(config)) {
          assert.equal(report.status, written.has(path.basename(report.path)) ? "ok" : "missing", `${release}/${report.name}`);
          assert.deepEqual(report.quarantined, [], `${release}/${report.name}`);
        }

        // The stores themselves load what the release wrote
        const cipher = new StorageCipher(FIXTURE_DATA_KEY);
        const reports = new YearArchive({ filePath: config.yearReportsFile, cipher, compression: gzipTimeSeries });
        reports.load();
        assert.equal(reports.list().length > 0, written.has("year-reports.json"));
        if (reports.list().length) assert.ok(reports.get(reports.list()[0]!.id));
        if (written.has("timeseries.json")) {
          const history = new EncryptedTimeSeriesStore({ filePath: config.timeseriesFile, cipher, compression: gzipTimeSeries }).load();
          assert.ok(history?.fineSlots.length, "the release's telemetry history");
        }
        const state = new EncryptedStateStore({ filePath: config.stateFile, encryptionKey: FIXTURE_DATA_KEY }).load();
        assert.equal(state.lockState.mode, "band_lock");
        assert.deepEqual(state.lockState.lteBands, [3]);
        assert.ok(state.latestTelemetry, "the last telemetry is kept");
        const contacts = new ContactBook({ filePath: config.contactsFile, cipher, defaultCountryCode: "+353" });
        contacts.load();
        assert.deepEqual(
          contacts.search("Fixture").map((c) => c.phones),
          [["+353830000001"]]
        );
        const sms = new SmsMirrorStore({ filePath: config.smsFile, cipher, defaultCountryCode: "+353", contacts });
        sms.load();
        assert.ok(
          sms.list().some((m) => m.direction === "out" && m.content === "Fixture message"),
          "the sent message"
        );
        assert.ok(sms.list().some((m) => m.direction === "in"), "the synced inbox");
        new TelegramStateStore({ filePath: config.telegramStateFile, cipher }).load();
        const settings = new ConsoleSettings({ filePath: config.settingsFile, cipher });
        assert.equal(settings.load(), true);
        await settings.flush();
        assert.equal(settings.listTokens().length, 1);
        const audit = new AuditLog({ filePath: config.auditFile, cipher });
        audit.load();
        assert.deepEqual(
          audit.list().map((e) => e.action).sort(),
          ["lock_band", "sms_send"]
        );
        assert.deepEqual(
          fs.readdirSync(dir).filter((name) => name.includes(".unreadable-")),
          [],
          "nothing moved aside"
        );
      } finally {
        removeTempDir(dir);
      }
    });
  }

  it("keeps every counter reading of 1.12.0 as it was while the same counter is read on, through a clean-up and a save", async (t) => {
    const dir = tempDir("fengsui-upgrade-");
    try {
      fs.cpSync(path.join(FIXTURES, "1.12.0"), dir, { recursive: true });
      const cipher = new StorageCipher(FIXTURE_DATA_KEY), filePath = path.join(dir, "timeseries.json");
      const store = () => new EncryptedTimeSeriesStore({ filePath, cipher, compression: gzipTimeSeries });
      const open = () => {
        const ring = new TimeSeriesRingBuffer();
        store().restoreSeries(ring, null);
        return ring;
      };
      const readings = (ring: TimeSeriesRingBuffer) => structuredClone(ring.journal.days(Number.MAX_SAFE_INTEGER).flatMap(d => d.cycles ?? []));
      const written = readings(open()), last = written.at(-1)!;
      assert.ok(written.length > 0 && written.every(c => c.cleared === undefined));
      // The same counter goes on, seconds later and a month later. A new process reads it each time
      let now = last.at;
      t.mock.method(Date, "now", () => now);
      const added: string[] = [];
      for (const [later, used] of [[60_000, 1000n], [31 * 86_400_000, 2000n]] as const) {
        now = last.at + later;
        const ring = open(), down = BigInt(last.downloadBytes!) + used, up = BigInt(last.uploadBytes!);
        const snapshot = driverTelemetrySnapshot({
          model: "Demo", softwareVersion: null, hardwareVersion: null, operatorName: "Example", plmn: "00101", mode: "LTE",
          lte: null, nr: null, carriers: [], wan: { ipv4: null, ipv6: null, connected: true, uptimeSec: null },
          status: {}, temperatureC: null, temperatures: [], signalBars: null,
          traffic: {
            downloadBytesPerSec: null, uploadBytesPerSec: null, totalDownloadBytes: null, totalUploadBytes: null, sessionDownloadBytes: null, sessionUploadBytes: null,
            sessionSeconds: null, monthDownloadBytes: down, monthUploadBytes: up, monthTotalBytes: null, monthSeconds: null,
          },
        }, now);
        snapshot.traffic.monthLastClearDate = last.start!;
        ring.recordTelemetry(snapshot);
        ring.journal.tick(now);
        await store().saveSeries(ring, now);
        added.push(String(down + up));
        const read = readings(open());
        assert.deepEqual(read.slice(0, written.length), written);
        assert.deepEqual(read.slice(written.length).map(c => [c.bytes, c.start, c.cleared]), added.map(bytes => [bytes, last.start, last.start]));
      }
    } finally {
      removeTempDir(dir);
    }
  });
});
