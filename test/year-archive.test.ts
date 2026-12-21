import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { StorageCipher, DataFormatTooNewError } from "../src/encrypted-file.ts";
import { YearArchive } from "../src/year-archive.ts";
import { gzipTimeSeries } from "../src/timeseries-gzip.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { parseHostInfoJson } from "../src/protocols/hilink/parsers.ts";
import { driverTelemetrySnapshot } from "../src/drivers/snapshot.ts";
import { tempDir } from "./helpers/temp-dir.ts";

function fixture(demo = false) {
  const filePath = path.join(tempDir("test-reports-"), "year-reports.json");
  const cipher = new StorageCipher("report-fixture-key");
  const open = (key = cipher) => new YearArchive({ filePath, cipher: key, demo, compression: demo ? null : gzipTimeSeries });
  const archive = open();
  archive.load();
  const timeseries = new TimeSeriesRingBuffer({ demo });
  const now = new Date(2026, 9, 20, 12).getTime();
  const snapshot = driverTelemetrySnapshot({
    model: "test", softwareVersion: null, hardwareVersion: null, mode: "LTE", lte: null, nr: null, carriers: [],
    operatorName: "Example", plmn: null, signalBars: 4, wan: { ipv4: "192.0.2.9", ipv6: null, connected: true, uptimeSec: 105 },
    temperatureC: null, temperatures: [],
    traffic: { downloadBytesPerSec: 1000, uploadBytesPerSec: null, totalDownloadBytes: 123456789123456789n, totalUploadBytes: null,
      sessionDownloadBytes: null, sessionUploadBytes: null, sessionSeconds: null,
      monthDownloadBytes: null, monthUploadBytes: null, monthTotalBytes: 1234n, monthSeconds: null },
  }, now);
  const monitor = { timeseries, getCachedTelemetry: () => snapshot };
  timeseries.journal.topology({ hosts: [{ active: true, displayName: "Example desk", macAddress: "02:00:5E:10:00:01", medium: "LAN_1000M" }],
    capturedAtMs: now } as Parameters<typeof timeseries.journal.topology>[0]);
  return { filePath, cipher, open, archive, monitor, timeseries, now };
}

describe("frozen local year reports", () => {
  it("opens a calendar view without saving, including last year in January and today in February", () => {
    const { archive, monitor, timeseries, filePath } = fixture();
    const first = new Date(2027, 0, 1).getTime(), jan = first + 70000, feb = new Date(2027, 1, 1, 12).getTime();
    timeseries.journal.event("received", first - 200, 8);
    timeseries.journal.event("received", first + 100, 4);
    const previous = archive.preview(monitor, "auto", jan);
    assert.deepEqual(previous.calendar, { currentYear: 2027, years: [2027, 2026] });
    assert.equal(previous.report.year, 2026);
    assert.equal(previous.report.messages?.received, 8);
    assert.equal(previous.report.throughMs, first - 1);
    assert.equal(previous.report.through, "2026-12-31");
    assert.equal(archive.preview(monitor, 2027, jan).report.messages?.received, 4);
    timeseries.journal.event("received", feb - 100, 7);
    const today = archive.preview(monitor, "auto", feb);
    assert.equal(today.report.year, 2027);
    assert.equal(today.report.through, "2027-02-01");
    assert.equal(today.report.generatedAtMs, feb);
    assert.equal(today.report.messages?.received, 11);
    assert.deepEqual(archive.list(), []);
    assert.equal(fs.existsSync(filePath), false);
    for (const year of [NaN, 2028, 2026.1, 101, Infinity]) assert.throws(() => archive.preview(monitor, year, feb), /year/i);
  });

  it("counts both recorded parts of a repeated local date during partial expiry, in previews and copies", async () => {
    const { archive, monitor, timeseries, open } = fixture();
    const zone = process.env["TZ"];
    try {
      timeseries.configure({ ...timeseries.policy, hourMonths: 36, dayYears: 1 }, Date.UTC(2025, 0, 1));
      for (const [tz, when] of [["Asia/Shanghai", "2025-12-21T02:00:00"], ["UTC", "2025-12-21T23:00:00"]] as const) {
        process.env["TZ"] = tz;
        const at = new Date(when).getTime();
        const value = { date: "2025-12-21", first: at, last: at + 5000, messages: { received: 5 },
          traffic: { bytes: 1000, down: 900, up: 100, measuredMs: 5000, resets: 0 } };
        const before = timeseries.journal.snapshot(at);
        timeseries.journal.restore({
          usageDay: [...before.usageDay, { ...value, epochMs: new Date(at).setHours(0), hour: 0 }],
          usageHour: [...before.usageHour, { ...value, epochMs: at, hour: new Date(at).getHours() }],
        }, timeseries.policy, at + 5000);
      }
      for (const date of [20, 21, 22]) {
        const now = Date.UTC(2026, 11, date, 12);
        assert.equal(timeseries.journal.days(now).length, 22 - date);
        const report = archive.preview(monitor, 2025, now).report;
        assert.equal(report.traffic?.total.bytes, 2000);
        assert.equal(report.traffic?.days[0]?.hours.length, 2);
        assert.equal(report.messages?.received, 10);
        assert.equal(report.truncated, date > 20);
        const copy = await archive.capture(monitor, now, 2025);
        const disk = open();
        disk.load();
        assert.equal(disk.get(copy.id)?.traffic?.total.bytes, 2000);
        assert.equal(disk.get(copy.id)?.messages?.received, 10);
      }
    } finally { if (zone === undefined) delete process.env["TZ"]; else process.env["TZ"] = zone; }
  });

  for (const sameHour of [false, true]) {
    it(`merges a date across a DST fallback and a time zone move (shared hour ${sameHour})`, async () => {
      const { archive, monitor, timeseries, open } = fixture();
      const zone = process.env["TZ"];
      try {
        timeseries.configure({ ...timeseries.policy, hourMonths: 36, dayYears: 1 }, Date.UTC(2025, 0, 1));
        process.env["TZ"] = "Europe/Dublin";
        const a = new Date(2025, 9, 26, 3).getTime();
        const value = (first: number, parts = 1) => ({
          date: "2025-10-26", first, last: first + 5000, messages: { received: 5 * parts },
          traffic: { bytes: 1000 * parts, down: 900 * parts, up: 100 * parts, measuredMs: 5000 * parts, resets: 0 },
        });
        const day = { ...value(a), epochMs: new Date(2025, 9, 26).getTime(), hour: 0 };
        process.env["TZ"] = "UTC";
        const b = sameHour ? a + 900_000 : Date.UTC(2025, 9, 26, 23);
        const later = { ...value(b), epochMs: Date.UTC(2025, 9, 26), hour: 0,
          cycles: [{ at: b, start: "2025-10-20", bytes: "7000", over: null, limit: null }] };
        const merged = { ...value(a, 2), last: b + 5000, epochMs: a, hour: 3 };
        timeseries.journal.restore({
          usageDay: [day, later], usageHour: sameHour ? [merged] :
            [{ ...value(a), epochMs: a, hour: 3 }, { ...value(b), epochMs: b, hour: 23 }],
        }, timeseries.policy, b + 5000);
        const initial = timeseries.journal.snapshot(b + 5000);
        for (const date of [25, 26, 27]) {
          const now = Date.UTC(2026, 9, date, 12);
          assert.equal(timeseries.journal.days(now).length, 27 - date);
          const preview = archive.preview(monitor, 2025, now).report;
          const copy = await archive.capture(monitor, now, 2025);
          const disk = open();
          disk.load();
          for (const report of [preview, disk.get(copy.id)!]) {
            assert.equal(report.traffic?.total.bytes, 2000, String(date));
            assert.equal(report.traffic?.days[0]?.hours.length, sameHour ? 1 : 2);
            assert.equal(report.messages?.received, 10);
            assert.equal(report.truncated, date > 25);
            if (date < 27) assert.equal(report.traffic?.cycles[0]?.bytes, "7000");
          }
        }
        assert.equal(initial.usageDay[1]?.traffic?.bytes, 1000);
      } finally { if (zone === undefined) delete process.env["TZ"]; else process.env["TZ"] = zone; }
    });
  }

  it("recovers expired days only from retained hours and lets an hours-only year be saved", async () => {
    const { archive, monitor, timeseries, open } = fixture();
    const at = new Date(2026, 11, 21, 12).getTime();
    const policy = { ...timeseries.policy, hourMonths: 36, dayYears: 1 };
    timeseries.configure(policy, at);
    const slot = (date: string, hour: number) => {
      const first = new Date(date + "T00:00:00").setHours(hour);
      return { epochMs: first, first, last: first + 5000, date, hour, messages: { received: 5 },
        traffic: { bytes: 1000, down: 900, up: 100, measuredMs: 5000, resets: 0 } };
    };
    const recent = slot("2025-12-27", 0);
    const usageHour = [slot("2024-12-15", 5), slot("2025-01-02", 9), slot("2025-01-02", 10), recent];
    timeseries.journal.restore({ usageHour, usageDay: [usageHour[0]!, usageHour[1]!, recent] }, policy, at);
    assert.deepEqual(timeseries.journal.days(at).map(row => row.date), ["2025-12-27"]);
    const mixed = archive.preview(monitor, 2025, at).report;
    assert.equal(mixed.traffic?.total.bytes, 3000);
    assert.equal(mixed.traffic?.days[0]?.bytes, 2000);
    assert.equal(mixed.traffic?.heatmap.flat().reduce<number>((sum, v) => sum + (v ?? 0), 0), 3000);
    assert.equal(mixed.messages?.received, 15);
    assert.equal(mixed.truncated, true);
    assert.deepEqual(mixed.coverage.traffic, { firstDay: "2025-01-02", lastDay: "2025-12-27", days: 2 });
    const copy = await archive.capture(monitor, at, 2024);
    const next = open();
    next.load();
    const read = next.get(copy.id)!;
    assert.equal(read.firstDay, "2024-12-15");
    assert.equal(read.traffic?.total.bytes, 1000);
    assert.equal(read.messages?.received, 5);
    assert.equal(read.truncated, true);
    assert.equal(timeseries.journal.days(at).length, 1, "read-only reconstruction");
  });

  it("lists a year once, freezes older retained data on demand and keeps copies after rolling history expires", async () => {
    const { archive, monitor, timeseries, open } = fixture();
    const old = new Date(2024, 1, 29, 22).getTime();
    const t = new Date(2026, 11, 6, 12).getTime();
    timeseries.journal.event("sent", old, 5);
    const first = await archive.capture(monitor, t, 2024);
    const second = await archive.capture(monitor, t + 5, 2024);
    const view = archive.preview(monitor, "auto", t + 6);
    assert.equal(view.report.year, 2026);
    assert.deepEqual(view.calendar.years, [2026, 2024]);
    assert.deepEqual(archive.list(), [second, first]);
    assert.equal(archive.get(first.id)?.messages?.sent, 5);
    assert.equal(archive.get(first.id)?.through, "2024-12-31");
    const later = new Date(2038, 3, 5).getTime();
    const loaded = open();
    loaded.load();
    const empty = loaded.preview(monitor, 2024, later);
    assert.deepEqual(empty.calendar.years, [2038, 2024]);
    assert.equal(empty.report.firstDay, null);
    assert.equal(loaded.get(second.id)?.messages?.sent, 5);
    await assert.rejects(loaded.capture(monitor, later, 2024), /year/i);
    assert.deepEqual(loaded.list(), [second, first]);
    assert.ok(!loaded.preview(monitor, "auto", old - 1).calendar.years.some(y => y > 2024));
  });

  it("freezes the preceding local year in January without borrowing this year's readings or timestamps", async () => {
    const { archive, monitor, timeseries, open } = fixture();
    const start = new Date(2027, 0, 1).getTime(), at = start + 600_000;
    timeseries.journal.event("received", start - 100, 4);
    timeseries.journal.event("received", start + 100, 9);
    const latest = { ...monitor.getCachedTelemetry(), capturedAtMs: start + 100 };
    const source = { timeseries, getCachedTelemetry: () => latest };
    const ref = await archive.capture(source, at, 2026);
    const current = await archive.capture(source, at + 1000);
    assert.equal(ref.year, 2026);
    assert.equal(ref.generatedAtMs, at);
    assert.equal(current.year, 2027);
    const stored = open();
    stored.load();
    const prior = stored.get(ref.id)!;
    assert.equal(prior.generatedAtMs, at);
    assert.equal(prior.through, "2026-12-31");
    assert.equal(prior.throughMs, start - 1);
    assert.equal(prior.fromMs, new Date(2026, 0, 1).getTime());
    assert.equal(prior.messages?.received, 4);
    assert.equal(prior.devices?.top[0]?.name, "Example desk");
    assert.equal(prior.traffic, null);
    assert.equal(stored.get(current.id)?.messages?.received, 9);
    assert.ok(stored.get(current.id)?.traffic?.current);
  });

  it("refuses a past year without retained data, an invalid year or a future year without saving", async () => {
    const { archive, monitor, now } = fixture();
    for (const year of [2024, 2027, 2025.5, NaN]) await assert.rejects(archive.capture(monitor, now, year), /year/i);
    assert.deepEqual(archive.list(), []);
    assert.equal((await archive.capture(monitor, now, 2026)).year, 2026);
  });

  it("removes embedded MAC addresses from names before freezing the yearly device list", async () => {
    const { archive, monitor, timeseries, open, now } = fixture();
    const names = ["Example-02005E100001", "Lab_02:00:5e:10:00:02", "Test-02-00-5E-10-00-03", "Desk 0200.5e10.0004", "Cam-0200-5E10-0005", "Lab_0200_5e10_0006", "Server 0200:5e10:0007"];
    const hosts = names.map((displayName, i) => ({ displayName, active: true, macAddress: `02:00:5E:10:00:0${i + 1}`, medium: "LAN_1000M" }));
    timeseries.journal.topology({ hosts, capturedAtMs: now + 5000 } as Parameters<typeof timeseries.journal.topology>[0]);
    const ref = await archive.capture(monitor, now + 5000);
    const next = open();
    next.load();
    for (const source of [archive, next]) {
      const report = source.get(ref.id)!;
      assert.deepEqual(report.devices?.top.map(d => d.name), ["Example-…", "Lab_…", "Test-…", "Desk …", "Cam-…", "Lab_…", "Server …"]);
      assert.doesNotMatch(JSON.stringify(report), /02[:._-]?00[:._-]?5e[:._-]?10[:._-]?00[:._-]?0[1-7]/i);
    }
    assert.equal(timeseries.journal.days(now)[0]?.clients?.[0]?.name, names[0]);
  });

  it("removes a device address across mixed groups and spaces before freezing its name", async () => {
    const { archive, monitor, timeseries, open, now } = fixture();
    const groups = ["02 00 5E 10 00 01", "0200 5E10 0002", "02005E-100003", "02-00.5E10_00 04", "020 05E-100 005"];
    const hosts = parseHostInfoJson(JSON.stringify(groups.map((id, i) => ({
      HostName: `Desk ${id}${i === 0 ? " West" : ""}`, MACAddress: `02:00:5E:10:00:0${i + 1}`, Active: true,
    }))), { sanitize: false });
    timeseries.journal.topology({ hosts, capturedAtMs: now + 5000 } as Parameters<typeof timeseries.journal.topology>[0]);
    const ref = await archive.capture(monitor, now + 5000);
    const next = open();
    next.load();
    for (const source of [archive, next]) {
      const report = source.get(ref.id)!;
      assert.deepEqual(report.devices?.top.map(d => d.name), ["Desk … West", "Desk …", "Desk …", "Desk …", "Desk …"]);
      for (const id of groups) assert.equal(JSON.stringify(report).includes(id), false);
    }
    assert.deepEqual(timeseries.journal.days(now)[0]?.clients?.map(c => c.name), hosts.map(h => h.displayName));
  });

  it("checks all levels of a saved report before accepting it on restart", async () => {
    const { filePath, cipher, archive, monitor, timeseries, open, now } = fixture(true);
    timeseries.recordTelemetry(monitor.getCachedTelemetry());
    const ref = await archive.capture(monitor, now);
    const report = archive.get(ref.id)!;
    const valid = report.traffic!;
    assert.ok(valid.days[0]?.hours.length);
    for (const partial of [{ days: [null] }, { days: [{ ...valid.days[0], hours: [null] }] },
      { heatmap: [[]] }, { months: [null] }, { cycles: [{ bytes: {} }] }, { current: {} }, { total: {} },
      { dl: { count: 1 } }, { favoriteHour: [] }]) {
      const text = JSON.stringify({ ...report, traffic: { ...valid, ...partial } });
      cipher.writeJsonFile(filePath, { version: 1, entries: [{ ...ref, text }] });
      assert.throws(() => open().load(), /report/);
    }
  });

  for (const demo of [false, true]) it(`saves distinct, encrypted snapshots and deletes only the selected report (demo=${demo})`, async () => {
    const { filePath, archive, timeseries, open, now, monitor } = fixture(demo);
    assert.deepEqual(archive.list(), []);
    timeseries.journal.event("received", now, 3);
    const first = await archive.capture(monitor, now);
    assert.equal(first.year, 2026);
    assert.match(first.id, /^[a-f0-9]{32}$/);
    const old = archive.get(first.id)!;
    assert.equal(old.messages?.received, 3);
    assert.equal(old.traffic?.current?.cycle?.bytes, "1234");
    assert.equal(old.traffic?.current?.totalDown, "123456789123456789");
    assert.equal(old.traffic?.current?.totalUp, null);
    assert.equal(old.traffic?.total.bytes, null);
    assert.equal(old.devices?.top[0]?.name, "Example desk");
    assert.doesNotMatch(JSON.stringify(old), /192\.0\.2|00:5E/i);
    assert.doesNotMatch(fs.readFileSync(filePath, "utf8"), /Example desk|"year":|generatedAtMs|traffic|123456789/);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    old.devices!.top[0]!.name = "Edited";
    const policy = timeseries.policy;
    policy.categories.messages = false;
    policy.categories.devices = false;
    timeseries.configure(policy, now, ["devices", "messages"]);
    const second = await archive.capture(monitor, now + 100);
    assert.notEqual(first.id, second.id);
    const next = open();
    next.load();
    assert.deepEqual(next.list(), [second, first]);
    assert.equal(next.get(first.id)?.devices?.top[0]?.name, "Example desk");
    assert.equal(next.get(second.id)?.messages, null);
    assert.equal(next.get(second.id)?.devices, null);
    assert.equal(await next.delete(second.id), true);
    assert.equal(await next.delete(second.id), false);
    assert.equal(next.get(second.id), null);
    const after = open();
    after.load();
    assert.deepEqual(after.list(), [first]);
    assert.equal(after.get(first.id)?.messages?.received, 3);
  });

  it("serializes concurrent edits, keeps a limit without evicting reports and re-encrypts on rotation", async () => {
    const { archive, monitor, now, open, filePath, cipher } = fixture(true);
    const refs = await Promise.all(Array.from({ length: archive.limit }, () => archive.capture(monitor, now)));
    assert.equal(new Set(refs.map(r => r.id)).size, archive.limit);
    await assert.rejects(archive.capture(monitor, now), /full/i);
    const id = refs[0]!.id;
    const nextCipher = new StorageCipher("replacement-key");
    await Promise.all([archive.delete(id), archive.rotateEncryptionKey(nextCipher), archive.capture(monitor, now + 10)]);
    const after = open(nextCipher);
    after.load();
    assert.equal(after.list().length, after.limit);
    assert.equal(after.get(id), null);
    assert.ok(after.get(refs[1]!.id));
    assert.throws(() => cipher.readJsonFile(filePath));
  });

  it("keeps a failed key rotation pending until a subsequent drain can publish it", async () => {
    const { archive, monitor, now, open, filePath, cipher } = fixture();
    const ref = await archive.capture(monitor, now);
    const nextCipher = new StorageCipher("replacement-key");
    fs.renameSync(filePath, filePath + ".old");
    fs.mkdirSync(filePath);
    await assert.rejects(archive.rotateEncryptionKey(nextCipher));
    await assert.rejects(archive.drain());
    assert.deepEqual(archive.list(), [ref]);
    fs.rmdirSync(filePath);
    fs.renameSync(filePath + ".old", filePath);
    await archive.drain();
    const after = open(nextCipher);
    after.load();
    assert.deepEqual(after.list(), [ref]);
    assert.throws(() => cipher.readJsonFile(filePath));
  });

  it("leaves all published snapshots intact when an edit fails, and refuses unreadable or newer formats", async () => {
    const { archive, monitor, now, open, filePath, cipher } = fixture();
    const ref = await archive.capture(monitor, now);
    fs.renameSync(filePath, filePath + ".old");
    fs.mkdirSync(filePath);
    await assert.rejects(archive.delete(ref.id));
    await assert.rejects(archive.capture(monitor, now));
    assert.deepEqual(archive.list(), [ref]);
    fs.rmdirSync(filePath);
    cipher.writeJsonFile(filePath, { version: 2, entries: [] });
    assert.throws(() => open().load(), DataFormatTooNewError);
    cipher.writeJsonFile(filePath, { version: 1, entries: [{ ...ref, gzip: "bad" }] });
    assert.throws(() => open().load(), /report/i);
  });
});
