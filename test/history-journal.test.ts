import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { type GlobalTelemetrySnapshot, type TerminalHostEntry, topologySnapshot } from "../src/cpe-domain.ts";
import { parseNeighborCellsXml, parseRfSignalSnapshot } from "../src/protocols/hilink/parsers.ts";
import { driverTopologySnapshot } from "../src/drivers/hosts.ts";
import { parseTozedTelemetry } from "../src/drivers/tozed.ts";
import { parseZwrtTelemetry } from "../src/drivers/zte/zwrt.ts";
import { parseDecoHosts, parseDecoTelemetry } from "../src/drivers/tplink/deco.ts";
import { parseDlinkTelemetry } from "../src/drivers/dlink/parts.ts";
import { parseFiberhomeProTelemetry, parseFiberhomeTelemetry } from "../src/drivers/fiberhome.ts";
import { CounterRates, driverNeighbourSnapshot, driverTelemetrySnapshot } from "../src/drivers/snapshot.ts";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { mockConnection } from "./helpers/connection.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { DAY, HOUR, historyPreset } from "../src/history-retention.ts";
import type { DriverTraffic } from "../src/protocols/readings.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { buildYearReport } from "../src/year-report.ts";
import { validReport } from "../src/year-validation.ts";
import { calendarDate } from "../src/history-period.ts";
import { measuredTraffic, rememberTraffic } from "../src/traffic-measurements.ts";
import { YearArchive } from "../src/year-archive.ts";
import { EncryptedTimeSeriesStore } from "../src/timeseries-store.ts";
import { gzipTimeSeries } from "../src/timeseries-gzip.ts";
import { tempDir } from "./helpers/temp-dir.ts";

const T = new Date(2026, 0, 3, 10, 15).getTime();

function sample(at: number, counters: Partial<DriverTraffic> | null = {}): GlobalTelemetrySnapshot {
  const reading = driverTelemetrySnapshot({
    model: "test", softwareVersion: null, hardwareVersion: null, operatorName: "Example", plmn: "00101",
    mode: "LTE", lte: null, nr: null, carriers: [],
    wan: { ipv4: "192.0.2.9", ipv6: null, connected: true, uptimeSec: 105 },
    status: { system: { uptimeSec: 2000, cpuPercent: 12, memoryPercent: 57 }, roaming: { active: false, dataAllowed: true } },
    temperatureC: 25, temperatures: [{ kind: "board", name: null, celsius: 25 }], signalBars: 4,
    traffic: counters ? { downloadBytesPerSec: 1000, uploadBytesPerSec: null, totalDownloadBytes: null, totalUploadBytes: null,
      sessionDownloadBytes: null, sessionUploadBytes: null, sessionSeconds: null,
      monthDownloadBytes: null, monthUploadBytes: null, monthTotalBytes: null, monthSeconds: null, ...counters } : null,
  }, at);
  Object.assign(reading.rf, { pccBand: "B1", earfcnRaw: "DL:300", pci: 211, caComponentCount: 1, lteRsrpDbm: -89, lteSinrDb: 20,
    lteRsrqDb: -9, lteRssiDbm: -70 });
  return reading;
}

function measured(t: number, d: bigint, u: bigint): GlobalTelemetrySnapshot {
  return sample(t, { monthDownloadBytes: d, monthUploadBytes: u, dataLimitBytes: 1024n ** 3n });
}

function hosts(at: number, rows: [string, string, TerminalHostEntry["medium"], boolean?][]) {
  const snap = topologySnapshot(rows.map(([macAddress, displayName, medium, active = true]): TerminalHostEntry => ({
    macAddress, displayName, active, medium, interfaceType: "", layer2Interface: "", frequency: "",
    negotiatedRateMbps: 900, rssi: -30, ipv4Address: "192.0.2.101", ipv6Addresses: [], ipv6Active: false,
    addressSource: "", leaseTimeRemainingSec: null, associatedTimeSec: null, isLocalDevice: false,
  })), { topLevelNodes: 1, totalActiveNodes: rows.length, meshChildNodes: 0, ethernetNodes: 0, wirelessNodes: 0 });
  return { ...snap, capturedAtMs: at, capturedAtIso: new Date(at).toISOString() };
}

const desk: [string, string, TerminalHostEntry["medium"]] = ["02:00:5E:10:00:01", "Example desk", "LAN_1000M"];
const radio: [string, string, TerminalHostEntry["medium"]] = ["02:00:5E:10:00:02", "Example speaker", "WIFI_5G"];

describe("calendar history from observed samples", () => {
  it("leaves an unobserved traffic channel absent and chooses complete intervals over single counters", () => {
    const unreadable = { downloadBytesPerSec: null, uploadBytesPerSec: null };
    const { journal } = new TimeSeriesRingBuffer();
    journal.telemetry(sample(T, unreadable));
    journal.telemetry(sample(T + 5000, unreadable));
    assert.equal(journal.hours(T)[0]?.traffic, undefined);
    assert.equal(journal.days(T)[0]?.traffic, undefined);
    for (const source of ["day", "session"] as const) {
      const current = new TimeSeriesRingBuffer().journal;
      for (const n of [0, 1]) {
        const totals = source === "day" ? { todayBytes: BigInt(n * 5000 + 1) }
          : { sessionUploadBytes: BigInt(3000 * n), sessionDownloadBytes: BigInt(2000 * n) };
        current.telemetry(sample(T + 5000 * n, { ...unreadable, ...totals, totalDownloadBytes: BigInt(8000 + 1000 * n) }));
      }
      const usage = current.days(T)[0]!.traffic;
      assert.deepEqual([usage?.bytes, usage?.measuredMs], [5000, 5000]);
      assert.equal(usage?.down, source === "day" ? null : 2000, "use one counter family");
    }
  });

  for (const [missing, count] of [["none", 2], ["some", 2], ["all", null]] as const) {
    it(`normalizes numeric HiLink neighbour bands with ${missing} identities missing`, () => {
      const ring = new TimeSeriesRingBuffer();
      const push = (lte: string, nr: string) => {
        const parsed = parseNeighborCellsXml(`<response><nbrcell_ltelist>${lte}</nbrcell_ltelist><nbrcell_nrlist>${nr}</nbrcell_nrlist></response>`);
        assert.ok(parsed);
        ring.journal.neighbors({ capturedAtMs: T, capturedAtIso: new Date(T).toISOString(),
          ...parsed, totalCount: parsed.lteNeighbors.length + parsed.nrNeighbors.length });
      };
      if (missing !== "none") push("300,1,--,-83,-8,-65,11;", "650000,--,211,-91,-9,-70,8;");
      if (missing !== "all") push("300,1,142,-83,-8,-65,11;", "650000,78,211,-91,-9,-70,8;");
      const read = () => buildYearReport({ days: ring.journal.days(T), hours: [], now: T, policy: ring.policy, since: null, current: null }).cells;
      assert.deepEqual([read()?.neighbors, read()?.truncated], [count, missing !== "none"]);
      push("300,b1,142,-83,-8,-65,11;", "650000,N78,211,-91,-9,-70,8;");
      assert.equal(read()?.neighbors, 2);
      assert.deepEqual(ring.journal.days(T)[0]?.cells?.neighbors, ["B1@300#142", "N78@650000#211"]);
    });
  }

  it("recognizes secondary cells across HiLink numeric and prefixed band notation", () => {
    const ring = new TimeSeriesRingBuffer();
    const now = T + 10_000;
    for (const [n, band, pci] of [[0, "N78", 211], [1, "78", 211], [2, "78", 142]] as const) {
      const row = sample(T + n * 5000);
      row.rf = parseRfSignalSnapshot({
        signalXml: "<response><bandInfo>B1</bandInfo><pci>111</pci><earfcn>DL:300</earfcn></response>",
        secCellXml: `<response><nrseccell_list>650000,${band},100MHz,${pci},-91,-9,-70,8;</nrseccell_list></response>`,
      });
      ring.recordTelemetry(row);
    }
    const report = buildYearReport({ days: ring.journal.days(now), hours: [], now, policy: ring.policy, since: null, current: null });
    assert.deepEqual(report.cells?.top.map(c => [c.key, c.samples]), [["B1@300#111 + N78@650000#211", 2], ["B1@300#111 + N78@650000#142", 1]]);
    assert.equal(report.cells?.switches, 1);
  });

  it("records whether an empty neighbour scan or a comparison between cells actually took place", () => {
    const { journal } = new TimeSeriesRingBuffer();
    journal.telemetry(sample(T));
    assert.equal(journal.days(T)[0]?.cells?.scanned, undefined);
    assert.equal(journal.days(T)[0]?.cells?.compared, undefined);
    journal.neighbors(driverNeighbourSnapshot([], T));
    journal.telemetry(sample(T + 5000));
    assert.equal(journal.days(T)[0]?.cells?.scanned, true);
    assert.equal(journal.days(T)[0]?.cells?.compared, true);
  });

  it("uses counter differences, even above the JS integer range, independently of rates", () => {
    const ring = new TimeSeriesRingBuffer();
    const start = 10n ** 17n;
    for (const [t, d, u] of [[0, 0, 0], [1, 200, 30], [2, 200, 30]] as const) {
      const row = measured(T + 5000 * t, start + BigInt(d), BigInt(u));
      row.rf.lteRsrpDbm = -80 - t;
      ring.recordTelemetry(row);
    }
    const traffic = ring.journal.hours(T)[0]?.traffic;
    assert.ok(traffic);
    assert.deepEqual([traffic.down, traffic.up, traffic.bytes, traffic.measuredMs], [200, 30, 230, 10000]);
    assert.equal(traffic.dl?.max, 8000);
    assert.equal(traffic.ul, undefined);
    assert.equal(ring.toSnapshot(T + 10_000).fineSlots[0]?.ul.count, 0);
    const day = ring.journal.days(T)[0]!;
    assert.equal(day.traffic?.byRat?.LTE, 230);
    assert.equal(day.connection?.onlineMs, 10000);
    assert.equal(day.signal?.lte?.minAt, T + 10_000);
    assert.equal(day.signal?.lte?.sum, -243);
    assert.equal(day.cycles?.at(-1)?.over, true);
    assert.equal(day.cycles?.at(-1)?.bytes, (start + 230n).toString());
  });

  it("does not charge a reset, reboot, a second router, swapped counter sources or missing polls to the following hour", () => {
    const { journal } = new TimeSeriesRingBuffer();
    journal.telemetry(measured(T, 900n, 200n));
    journal.telemetry(measured(T + 5000, 20n, 40n));
    const reboot = measured(T + 10_000, 55n, 47n);
    reboot.device.uptimeSec = 1;
    reboot.status!.system!.uptimeSec = 1;
    journal.telemetry(reboot);
    journal.resetContinuity();
    journal.telemetry(measured(T + 15000, 700n, 500n));
    journal.telemetry(measured(T + 25 * 60_000, 2300n, 500n));
    for (const [t, src] of [[1600, "a"], [1605, "b"]] as const) {
      journal.telemetry(sample(T + t * 1000, { totalDownloadBytes: BigInt(t), totalUploadBytes: BigInt(t), counterSource: src }));
    }
    const day = journal.days(T)[0]!;
    assert.equal(day.traffic?.bytes, null);
    assert.equal(day.traffic?.resets, 1);
    assert.equal(day.connection?.reboots, 1);
    assert.ok((day.connection?.onlineMs ?? 0) <= 15000);
    assert.deepEqual(day.cycles?.map(c => c.bytes), ["1100", "102", "2800"]);
  });

  for (const crossing of ["gap", "fold"] as const) {
    it(`retains each hour's original local day through expiry and disk reload (${crossing})`, async run => {
      const dir = tempDir("fengsui-day-zones-"), cipher = new StorageCipher("synthetic-history");
      const store = new EncryptedTimeSeriesStore({ filePath: path.join(dir, "timeseries.json"), cipher, compression: gzipTimeSeries });
      const open = () => new YearArchive({ filePath: path.join(dir, "reports.json"), cipher, compression: gzipTimeSeries });
      const archive = open();
      archive.load();
      const mixed = crossing === "fold";
      const from = mixed ? Date.UTC(2025, 9, 26) : Date.UTC(2025, 5, 21);
      const zone = process.env["TZ"];
      let now = from;
      run.mock.method(Date, "now", () => now);
      let ring = new TimeSeriesRingBuffer();
      ring.configure({ ...ring.policy, dayYears: 1, hourMonths: mixed ? 12 : 36 }, now);
      const record = async (tz: string, hour: number, bytes = 1000n, received = 5) => {
        process.env["TZ"] = tz;
        now = from + hour * HOUR;
        ring.journal.telemetry(measured(now, 0n, 0n));
        ring.journal.event("received", now, received);
        now += 5000;
        ring.journal.telemetry(measured(now, bytes, 0n));
        await store.saveSeries(ring, now);
        ring = new TimeSeriesRingBuffer();
        store.restoreSeries(ring, null);
      };
      try {
        if (mixed) {
          await record("UTC", 1);
          await record("UTC", 3);
          await record("Europe/Dublin", 3.25, 100n, 1);
        } else {
          await record("UTC", 6);
          await record("Asia/Shanghai", 9);
          await record("UTC", 12);
        }
        process.env["TZ"] = "UTC";
        const monitor = { timeseries: ring, getCachedTelemetry: () => null };
        for (const offset of mixed ? [1, 2, 4] : [-12, 12, 36]) {
          now = from + 365 * DAY + offset * HOUR;
          const preview = archive.preview(monitor, 2025, now).report;
          const copy = await archive.capture(monitor, now, 2025);
          const disk = open();
          disk.load();
          for (const report of [preview, disk.get(copy.id)!]) {
            assert.equal(report.traffic?.total.bytes, mixed ? (offset <= 2 ? 2100 : 2000) : 3000, String(offset));
            assert.equal(report.messages?.received, mixed ? (offset <= 2 ? 11 : 10) : 15);
            assert.equal(report.traffic?.days[0]?.hours.length, mixed ? (offset === 1 ? 2 : offset === 2 ? 1 : 0) : 3);
            if (mixed && offset <= 2) assert.equal(report.traffic?.days[0]?.hours.at(-1)?.bytes, 1100);
            if (!mixed || offset <= 2) assert.equal(report.truncated, mixed || offset > 0);
          }
        }
      } finally { if (zone === undefined) delete process.env["TZ"]; else process.env["TZ"] = zone; }
    });
  }

  for (const kind of ["continuation", "reset", "uptime", "devices"] as const) {
    it(`merges observations in timestamp order across a zone change and return (${kind})`, async run => {
      const dir = tempDir("fengsui-history-return-"), cipher = new StorageCipher("synthetic-history");
      const store = new EncryptedTimeSeriesStore({ filePath: path.join(dir, "timeseries.json"), cipher, compression: gzipTimeSeries });
      const open = () => new YearArchive({ filePath: path.join(dir, "reports.json"), cipher, compression: gzipTimeSeries });
      const zone = process.env["TZ"];
      const year = kind === "devices" ? 2024 : 2025;
      let now = Date.UTC(year, kind === "devices" ? 11 : 5, 21);
      const start = now;
      run.mock.method(Date, "now", () => now);
      let ring = new TimeSeriesRingBuffer();
      const reload = async () => {
        await store.saveSeries(ring, now);
        ring = new TimeSeriesRingBuffer();
        store.restoreSeries(ring, null);
      };
      try {
        if (kind === "devices") {
          process.env["TZ"] = "Asia/Shanghai";
          now = start + 13 * HOUR;
          ring.journal.topology(hosts(now, [desk]));
          ring.journal.event("received", now, 1);
          await reload();
          process.env["TZ"] = "UTC";
          now += DAY;
          ring.journal.topology(hosts(now, []));
          await reload();
          now = Date.UTC(2026, 0, 21, 12);
          assert.deepEqual(ring.journal.hours(now).map(h => h.devices?.peak), [1, 0]);
        } else {
          for (const [hour, bytes] of [[6, 1000n], [9, kind === "reset" ? 250n : 2000n], [12, 3000n]] as const) {
            process.env["TZ"] = hour === 9 ? "Asia/Shanghai" : "UTC";
            now = start + hour * HOUR;
            const s = measured(now, bytes, 0n);
            s.status!.system!.uptimeSec = hour * 3600;
            ring.journal.telemetry(s);
            await reload();
          }
          // An event with no uptime reading must not move that reading forward.
          process.env["TZ"] = "Asia/Shanghai";
          now += HOUR;
          ring.journal.event("received", now, 1);
          await reload();
          process.env["TZ"] = "UTC";
        }
        const archive = open();
        archive.load();
        const monitor = { timeseries: ring, getCachedTelemetry: () => null };
        const preview = archive.preview(monitor, year, now).report;
        const copy = await archive.capture(monitor, now, year);
        const disk = open();
        disk.load();
        for (const report of [preview, disk.get(copy.id)!]) {
          if (kind === "devices") {
            assert.equal(report.messages?.received, 1);
            assert.equal(report.devices?.peak, 1);
            assert.equal(report.devices?.average, 0.5);
            assert.deepEqual(report.devices?.top, []);
            assert.equal(report.devices?.truncated, true);
            assert.equal(report.truncated, true);
          } else if (kind === "uptime") assert.equal(report.router?.lastUptimeSec, 43200);
          else assert.deepEqual(report.traffic?.cycles.map(c => c.bytes), kind === "reset" ? ["1000", "3000"] : ["3000"]);
        }
      } finally { if (zone === undefined) delete process.env["TZ"]; else process.env["TZ"] = zone; }
    });
  }

  it("never republishes expired client names when a zone change prunes part of a restored day", async run => {
    const dir = tempDir("fengsui-history-prune-"), cipher = new StorageCipher("synthetic-history");
    const filePath = path.join(dir, "timeseries.json");
    const open = () => new EncryptedTimeSeriesStore({ filePath, cipher, compression: gzipTimeSeries });
    const zone = process.env["TZ"];
    let now = Date.UTC(2024, 11, 21, 13);
    run.mock.method(Date, "now", () => now);
    try {
      process.env["TZ"] = "Asia/Shanghai";
      const ring = new TimeSeriesRingBuffer();
      ring.journal.topology(hosts(now, [desk]));
      ring.journal.event("received", now, 1);
      now = Date.UTC(2026, 0, 21, 12);
      await open().saveSeries(ring, now);
      assert.equal(open().load()?.journal?.usageDay[0]?.clients?.length, 1);
      process.env["TZ"] = "UTC";
      now += 300_000;
      const store = open();
      const restored = new TimeSeriesRingBuffer();
      store.restoreSeries(restored, null);
      const old = restored.journal.days(now)[0];
      assert.equal(old?.clients, undefined);
      assert.equal(old?.messages?.received, 1);
      restored.journal.event("received", now, 2);
      await store.saveSeries(restored, now);
      const disk = open().load()?.journal?.usageDay.find(row => row.date === old.date);
      assert.equal(disk?.messages?.received, 1);
      assert.equal(disk?.clients, undefined);
      process.env["TZ"] = "Asia/Shanghai";
      const again = new TimeSeriesRingBuffer();
      open().restoreSeries(again, null);
      assert.equal(again.journal.days(now)[0]?.clients, undefined);
      assert.equal(again.journal.days(now)[0]?.messages?.received, 1);
    } finally { if (zone === undefined) delete process.env["TZ"]; else process.env["TZ"] = zone; }
  });

  it("preserves the uptime baseline and a readable archive through missing or invalid uptime", async () => {
    const ring = new TimeSeriesRingBuffer();
    const store = new EncryptedTimeSeriesStore({ filePath: path.join(tempDir("fengsui-clock-"), "timeseries.json"),
      cipher: new StorageCipher("synthetic-history"), compression: gzipTimeSeries });
    const now = new Date(Date.now() - HOUR).setMinutes(15, 0, 0);
    for (const [i, uptime] of [1234, -1, NaN, Infinity, -5].entries()) {
      const reading = sample(now + 5000 * i);
      reading.device.uptimeSec = uptime;
      reading.status!.system!.uptimeSec = i === 4 ? null : uptime;
      ring.journal.telemetry(reading);
    }
    const at = now + 20_000;
    await store.saveSeries(ring, at);
    const copy = new TimeSeriesRingBuffer();
    store.restoreSeries(copy, null);
    assert.equal(copy.journal.days(at)[0]?.router?.uptimeSec, 1234);
    assert.equal(copy.journal.days(at)[0]?.connection?.reboots ?? 0, 0);
    const after = sample(at + 5000);
    after.status!.system!.uptimeSec = 10;
    ring.journal.telemetry(after);
    assert.equal(ring.journal.days(at + 5000)[0]?.connection?.reboots, 1);
  });

  it("preserves both monthly readings after just one direction decreases despite a higher total", async () => {
    for (const boundary of [T, new Date(2026, 0, 4).getTime()]) for (const restart of [false, true]) {
      const open = () => new TimeSeriesRingBuffer();
      let ring = open();
      const store = new EncryptedTimeSeriesStore({ filePath: path.join(tempDir("fengsui-reset-"), "timeseries.json"),
        cipher: new StorageCipher("synthetic-history"), compression: gzipTimeSeries });
      const read = (at: number, down: bigint, up: bigint) => {
        const s = measured(at, down, up);
        s.traffic.monthLastClearDate = restart ? "2026-01-01" : "";
        s.traffic.billingStartDay = null;
        ring.journal.telemetry(s);
      };
      const reload = async (now: number) => {
        await store.saveSeries(ring, now);
        ring = open();
        store.restoreSeries(ring, null);
      };
      read(boundary - 5000, 100n, 0n);
      if (restart) await reload(boundary - 5000);
      read(boundary, 80n, 100n);
      read(boundary + 5000, 95n, 120n);
      const now = boundary + 5000;
      await reload(now);
      const data = buildYearReport({ days: ring.journal.days(now), hours: [], policy: ring.policy, now, since: null, current: null });
      assert.deepEqual(data.traffic?.cycles.map(c => c.bytes), ["100", "215"]);
      assert.equal(data.traffic?.total.bytes, 35);
      assert.ok(data.traffic?.cycles.every(c => !("downloadBytes" in c) && !("uploadBytes" in c)));
      if (!restart) assert.equal(data.traffic?.resets, 1);
    }
  });

  it("does not split a monthly counter just because a session or daily counter reset", () => {
    const ring = new TimeSeriesRingBuffer();
    for (const [t, other] of [[0, 500n], [5000, 1n]] as const) {
      ring.journal.telemetry(sample(T + t, { monthTotalBytes: t ? 5100n : 5000n, sessionUploadBytes: other, todayBytes: other }));
    }
    assert.deepEqual(ring.journal.days(T + 5000)[0]?.cycles?.map(c => c.bytes), ["5100"]);
  });

  it("keeps the previous cycle when a reset at midnight catches up five seconds later, even after a save", async () => {
    const midnight = new Date(2026, 4, 3).getTime();
    for (const start of ["", "2026-05-01"]) {
      const ring = new TimeSeriesRingBuffer();
      const store = new EncryptedTimeSeriesStore({ filePath: path.join(tempDir("fengsui-cycle-"), "timeseries.json"),
        cipher: new StorageCipher("synthetic-history"), compression: gzipTimeSeries });
      const counter = (at: number, bytes: bigint) => {
        const s = measured(at, bytes, 0n);
        s.traffic.monthLastClearDate = start;
        s.traffic.billingStartDay = null;
        return s;
      };
      ring.journal.telemetry(counter(midnight - 5000, 1000n));
      ring.journal.telemetry(counter(midnight, 20n));
      await store.saveSeries(ring, midnight);
      const copy = new TimeSeriesRingBuffer();
      store.restoreSeries(copy, null);
      const now = midnight + 5000;
      copy.journal.telemetry(counter(now, 2000n));
      const data = buildYearReport({ days: copy.journal.days(now), hours: [], policy: copy.policy, now, since: null, current: null });
      assert.deepEqual(data.traffic?.cycles.map(c => c.bytes), ["1000", "2000"]);
      assert.deepEqual(data.traffic?.cycles.map(c => c.start), [start || null, start || null]);
      assert.equal(data.traffic?.total.bytes, null);
    }
  });

  /** What a year's months show after the router was read every `step`, as `read` tells it: its monthly count, and the date it says it cleared. */
  function monthsRead(from: number, to: number, step: number, read: (at: number) => [bytes: number, cleared: string] | null, now = to) {
    const ring = new TimeSeriesRingBuffer();
    for (let at = from; at < to; at += step) {
      const counter = read(at);
      if (!counter) continue;
      const bytes = BigInt(Math.round(counter[0])), s = measured(at, bytes - bytes / 4n, bytes / 4n);
      s.traffic.monthLastClearDate = counter[1];
      s.traffic.billingStartDay = 1;
      ring.journal.telemetry(s, step);
    }
    const data = buildYearReport({ days: ring.journal.days(to), hours: [], policy: ring.policy, now, generatedAtMs: to, since: null, current: null });
    assert.equal(validReport(data), true);
    return data.traffic!.months;
  }

  it("never gives an idle month the count of the next one, though the counter did not fall in between", () => {
    const MIN = 60_000, january = new Date(2026, 0, 1).getTime(), february = new Date(2026, 1, 1).getTime();
    // January counted nothing, or one byte, and has three days without a reading. Five minutes into February the count is far above it
    for (const idle of [0, 1]) for (const end of [february + 10 * HOUR, february + 19 * DAY]) {
      const months = monthsRead(january + MIN, end, 5 * MIN, at => at < february
        ? at > january + 4 * DAY && at < january + 7 * DAY ? null : [idle, "2026-1-1"]
        : at > february + 4 * DAY && at < february + 7 * DAY ? null : [at - february, "2026-2-1"]);
      // The one byte is January's own. Nothing shows that the counter was cleared before February: it only rose
      assert.deepEqual(months.map(m => m.router?.bytes), [idle || undefined, undefined], `idle at ${idle}`);
    }
    // Nor a small month, when nobody read the router from three minutes before midnight until ten in the morning.
    // FengSui came on the 30th: January shows what the router says, and that is all January's
    assert.deepEqual(monthsRead(january + 29 * DAY, february + 19 * DAY, MIN, at => at > february - 3 * MIN && at < february + 10 * HOUR ? null
      : at < february ? [2_000_000, "2026-1-1"] : [at - february, "2026-2-1"]).map(m => m.router?.bytes), [2_000_000, undefined]);
  });

  it("never takes a counter that is not cleared for a month's, however slowly it is read and whenever FengSui came", () => {
    const MIN = 60_000, used = new Date(2025, 5, 1).getTime();
    const total = (at: number): [number, string] => [at - used, ""];
    // The start is worked out from the billing day, and says the 1st of every month
    for (const step of [5 * MIN, 10 * MIN + 300, 15 * MIN]) {
      const months = monthsRead(new Date(2025, 11, 20).getTime(), new Date(2026, 3, 10).getTime(), step, total);
      assert.ok(months.every(m => m.bytes! > 0 && m.router === undefined), `read every ${step} ms`);
    }
    // Installed on 23 December, and the year looked at in January
    const year = new Date(2026, 0, 1).getTime();
    const december = monthsRead(new Date(2025, 11, 23, 12).getTime(), year + 19 * DAY, 15 * MIN, total, year - 1);
    assert.ok(december[11]!.bytes! > 0);
    assert.equal(december[11]!.router, undefined);
  });

  it("does not take a counter for a month's that began 16 hours from it, after the daemon's time zone changed", () => {
    const zone = process.env.TZ, MIN = 60_000;
    try {
      process.env.TZ = "Europe/Dublin";
      const first = (m: number) => new Date(2026, m, 1).getTime();
      const january = first(0), february = first(1), march = first(2);
      const quiet = [[february + 4 * HOUR, february + 9 * HOUR], [february + 12 * DAY, february + 15 * DAY], [march - HOUR, march + 9 * HOUR]] as const;
      // The router clears eight hours after midnight in Dublin, while nobody reads it. From 10 February the daemon
      // keeps Shanghai's time, and by that February began eight hours before Dublin's
      const read = (at: number): [number, string] | null => {
        if (at >= january + 10 * DAY) process.env.TZ = at >= february + 9 * DAY ? "Asia/Shanghai" : "Europe/Dublin";
        if (quiet.some(([from, to]) => at > from && at < to)) return null;
        const cleared = [march, february, january, january - 31 * DAY].map(edge => edge + 8 * HOUR).find(edge => edge <= at)!;
        return [at - cleared, ""];
      };
      const months = monthsRead(january - 2 * DAY, march + 2 * DAY, 20 * MIN, read);
      assert.ok(months[1]!.bytes! > 0);
      assert.equal(months[1]!.router, undefined);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  /** The journal as 1.12.0 left it: neither the router's date, nor whose counter it is, nor the time of a first reading. */
  function asEarlier(ring: TimeSeriesRingBuffer, now: number): void {
    const data = ring.journal.snapshot(now);
    for (const day of data.usageDay) for (const c of day.cycles ?? []) {
      delete c.cleared;
      delete c.source;
      delete c.firstAt;
    }
    ring.journal.restore(data, ring.policy, now);
  }

  it("keeps showing a December that an earlier version began to read, over New Year and whenever FengSui was upgraded", () => {
    const MIN = 60_000, december = new Date(2026, 11, 1).getTime(), year = new Date(2027, 0, 1).getTime();
    const installed = december + 13.5 * DAY, daily = december + 21 * DAY;
    // The router clears on the 1st and says so. It counts a byte a millisecond
    const shown = (upgraded: number, looked: number[], dated = true) => {
      const ring = new TimeSeriesRingBuffer(), seen: unknown[] = [];
      for (let at = installed; at <= looked.at(-1)!; at += 5 * MIN) {
        if (at === upgraded) {
          asEarlier(ring, at);
          // Usage by day began on the 22nd
          const data = ring.journal.snapshot(at);
          for (const day of data.usageDay) if (day.epochMs < daily) delete day.traffic;
          ring.journal.restore(data, ring.policy, at);
        }
        const from = at < year ? december : year, bytes = BigInt(at - from), s = measured(at, bytes - bytes / 4n, bytes / 4n);
        s.traffic.monthLastClearDate = !dated ? "" : at < year ? "2026-12-1" : "2027-1-1";
        s.traffic.billingStartDay = 1;
        ring.journal.telemetry(s, 5 * MIN);
        if (looked.includes(at)) {
          const data = buildYearReport({ days: ring.journal.days(at), hours: [], policy: ring.policy, now: Math.min(at, year - 1), generatedAtMs: at, since: null, current: null });
          assert.equal(validReport(JSON.parse(JSON.stringify(data))), true);
          const { bytes: own, router } = data.traffic!.months[11]!;
          assert.ok(own! < 10.1 * DAY);
          seen.push(router && { bytes: router.bytes, until: router.until });
        }
      }
      return seen;
    };
    const last = year - 5 * MIN, whole = 31 * DAY - 5 * MIN;
    // Upgraded on the 24th: the same number, and the same mark, in December's last minutes, just after midnight and days later
    const same = { bytes: whole, until: undefined };
    assert.deepEqual(shown(december + 23.5 * DAY, [last, year, year + HOUR, year + 5 * DAY]), [same, same, same, same]);
    // Upgraded only on 3 January: all of December is the earlier version's, and it says up to when it goes
    assert.deepEqual(shown(year + 2 * DAY, [year + 2 * DAY, year + 5 * DAY]), Array(2).fill({ bytes: whole, until: "2026-12-31" }));
    // A router that names no date: what the earlier version read counts, up to the upgrade
    const until = { bytes: 23.5 * DAY - 5 * MIN, until: "2026-12-24" };
    assert.deepEqual(shown(december + 23.5 * DAY, [last, year + 5 * DAY], false), [until, until]);
  });

  it("shows what a counter that never clears held when an earlier version read it, until it is read on past a month's end", () => {
    const MIN = 60_000, december = new Date(2026, 11, 1).getTime(), year = new Date(2027, 0, 1).getTime(), GB = 1e9;
    // 800 GB since the SIM was first used, by the 14th, and 10 GB more every day. The start is worked out from the billing day
    const ring = new TimeSeriesRingBuffer(), upgraded = december + 23.5 * DAY, seen: unknown[] = [];
    for (let at = december + 13.5 * DAY; at <= year + DAY; at += 5 * MIN) {
      if (at === upgraded) asEarlier(ring, at);
      const bytes = BigInt(Math.round(800 * GB + (at - december - 13.5 * DAY) / DAY * 10 * GB)), s = measured(at, bytes - bytes / 4n, bytes / 4n);
      s.traffic.billingStartDay = 1;
      ring.journal.telemetry(s, 5 * MIN);
      if (![upgraded, year - 5 * MIN, year + HOUR, year + DAY].includes(at)) continue;
      const router = buildYearReport({ days: ring.journal.days(at), hours: [], policy: ring.policy, now: Math.min(at, year - 1), generatedAtMs: at, since: null, current: null }).traffic!.months[11]!.router;
      seen.push(router && [Math.round(router.bytes / GB), router.until]);
    }
    // Nothing in December shows that the count is not December's. On 1 January it is not cleared: then it is known
    assert.deepEqual(seen, [[900, "2026-12-24"], [900, "2026-12-24"], [900, "2026-12-24"], undefined]);
  });

  it("leaves an earlier version's readings as they are, and goes on beside them", () => {
    const ring = new TimeSeriesRingBuffer();
    for (const [i, bytes] of [100n, 150n].entries()) ring.journal.telemetry(measured(T + i * 5000, bytes, 0n));
    asEarlier(ring, T + 5000);
    const left = structuredClone(ring.journal.days(T + 5000)[0]!.cycles!);
    for (const [i, bytes] of [210n, 260n].entries()) ring.journal.telemetry(measured(T + 10_000 + i * 5000, bytes, 0n));
    const cycles = ring.journal.days(T + 15_000)[0]!.cycles!;
    assert.deepEqual(cycles.slice(0, -1), left);
    assert.equal(cycles.length, 2);
    assert.deepEqual([cycles[1]!.firstBytes, cycles[1]!.bytes, cycles[1]!.separate, cycles[1]!.cleared], ["210", "260", false, null]);
    // One counter all the same, as the list of cycles has it
    const data = buildYearReport({ days: ring.journal.days(T + 15_000), hours: [], policy: ring.policy, now: T + 15_000, since: null, current: null });
    assert.deepEqual(data.traffic!.cycles.map(c => c.bytes), ["260"]);
  });

  it("goes on in an earlier version's reading on a day that has room for no more", () => {
    const ring = new TimeSeriesRingBuffer();
    for (let i = 0; i < 8; i++) ring.journal.telemetry(measured(T + i * 5000, BigInt(100 - i), 0n));
    asEarlier(ring, T + 35_000);
    ring.journal.telemetry(measured(T + 40_000, 200n, 0n));
    const day = ring.journal.days(T + 40_000)[0]!;
    assert.deepEqual(day.cycles!.map(c => c.bytes), ["100", "99", "98", "97", "96", "95", "94", "200"]);
    assert.equal(day.truncated, undefined);
  });

  it("notes with every reading what the router says of its last clear, and that it says nothing", () => {
    const cleared = (...dates: string[]) => {
      const ring = new TimeSeriesRingBuffer();
      for (const [i, date] of dates.entries()) {
        const s = measured(T + i * 5000, BigInt(100 + i), 0n);
        s.traffic.monthLastClearDate = date;
        s.traffic.billingStartDay = 1;
        ring.journal.telemetry(s);
      }
      return ring.journal.days(T + 60_000)[0]!.cycles!.map(c => c.cleared);
    };
    const first = calendarDate(new Date(new Date(T).getFullYear(), new Date(T).getMonth(), 1)), tomorrow = calendarDate(new Date(T + DAY));
    assert.deepEqual(cleared(`${first} 00:00:05`), [first]);
    // Told from the billing day, or still to come: the router has not said it
    for (const date of ["", tomorrow, "2026-02-30", "soon"]) assert.deepEqual(cleared(date), [null], date);
  });

  it("keeps the date the router named for the month when a reading leaves it out, until the count falls or it names another", () => {
    const MIN = 60_000, december = new Date(2026, 11, 1).getTime(), at = december + 20 * DAY;
    const read = (dates: string[], counts: number[] = [], day: number | null = null) => {
      const ring = new TimeSeriesRingBuffer();
      for (const [i, date] of dates.entries()) {
        const bytes = BigInt(at + i * 5 * MIN - december + (counts[i] ?? 0)), s = measured(at + i * 5 * MIN, bytes, 0n);
        s.traffic.monthLastClearDate = date;
        s.traffic.billingStartDay = day;
        ring.journal.telemetry(s, 5 * MIN);
      }
      const now = at + dates.length * 5 * MIN;
      const month = buildYearReport({ days: ring.journal.days(now), hours: [], policy: ring.policy, now, since: null, current: null }).traffic!.months[11]!;
      return { rows: ring.journal.days(now).flatMap(d => d.cycles!.map(c => [c.start, c.cleared])), router: month.router?.bytes, own: month.bytes };
    };
    const kept = [["2026-12-01", "2026-12-01"]];
    for (const day of [null, 15]) {
      const once = read(["2026-12-1", "", "2026-12-1", ""], [], day);
      assert.deepEqual(once, { rows: kept, router: 20 * DAY + 15 * MIN, own: 15 * MIN });
    }
    // A lower count, another date, or one still to come
    assert.deepEqual(read(["2026-12-1", ""], [0, -10 * DAY]).rows, [...kept, [null, null]]);
    assert.deepEqual(read(["2026-12-1", "2026-12-5"]).rows, [...kept, ["2026-12-05", "2026-12-05"]]);
    assert.deepEqual(read(["2026-12-1", "2027-1-1"]).rows, [...kept, [null, null]]);
    assert.deepEqual(read(["", ""]).rows, [[null, null]]);
    // Another card's higher count, and a router that gives totals only
    const rows = (total: bigint, swap: boolean) => {
      const ring = new TimeSeriesRingBuffer();
      for (const [i, bytes] of [9000n, total].entries()) {
        const s = sample(at + i * 5000, { monthTotalBytes: bytes, monthDownloadBytes: null, monthUploadBytes: null });
        s.traffic.monthLastClearDate = i ? "" : "2026-12-1";
        s.traffic.billingStartDay = null;
        if (i && swap) ring.journal.resetTrafficBaseline();
        ring.journal.telemetry(s);
      }
      return ring.journal.days(at + 5000)[0]!.cycles!.map(c => c.cleared);
    };
    assert.deepEqual(rows(9100n, false), ["2026-12-01"]);
    assert.deepEqual(rows(9100n, true), ["2026-12-01", null]);
    assert.deepEqual(rows(8900n, false), ["2026-12-01", null]);
  });

  it("knows another SIM card, slot or router after a restart, and keeps no number of it", () => {
    const card = "8935301000000000000", other = `${card.slice(0, -1)}1`, imei = "860000000000000";
    const read = (ring: TimeSeriesRingBuffer, at: number, bytes: bigint, ids: { iccid?: string; imei?: string }) => {
      const s = measured(at, bytes, 0n);
      s.device.iccid = ids.iccid ?? "";
      s.device.imei = ids.imei ?? "";
      ring.journal.telemetry(s);
    };
    const cycles = (after: { iccid?: string; imei?: string }, between?: { iccid?: string; imei?: string }) => {
      const ring = new TimeSeriesRingBuffer(), copy = new TimeSeriesRingBuffer();
      read(ring, T, 100n, { iccid: card, imei });
      if (between) read(ring, T + 1000, 101n, between);
      const saved = ring.journal.snapshot(T + 1000);
      assert.equal(/8600000|8935301/.test(JSON.stringify(saved)), false);
      copy.journal.restore(saved, copy.policy, T + 1000);
      read(copy, T + 5000, 900n, after);
      return copy.journal.days(T + 5000)[0]!.cycles!.map(c => c.bytes);
    };
    assert.deepEqual(cycles({ iccid: card, imei }), ["900"]);
    assert.deepEqual(cycles({}), ["900"]);
    assert.deepEqual(cycles({ iccid: other }), ["100", "900"]);
    assert.deepEqual(cycles({ iccid: card, imei: `${imei.slice(0, -1)}1` }), ["100", "900"]);
    // A reading that names neither in between does not make it forget
    assert.deepEqual(cycles({ iccid: other }, {}), ["101", "900"]);
  });

  it("takes neither a false reading of nothing nor a leap no line can carry for a counter's use", () => {
    const TB = 1_000_000_000_000n, MIN = 60_000;
    const read = (step: number, ...counts: bigint[]) => {
      const ring = new TimeSeriesRingBuffer();
      for (const [i, n] of counts.entries()) ring.journal.telemetry(measured(T + i * step, n, 0n), step);
      const day = ring.journal.days(T + counts.length * step)[0]!;
      return { cycles: day.cycles!.map(c => c.bytes), own: day.traffic?.bytes ?? 0 };
    };
    // A router that restarts reads 0 for once, and then what it held before: only what it holds more was used
    assert.deepEqual(read(5000, TB, 0n, TB + 7n, TB + 9n), { cycles: [TB, 0n, TB + 9n].map(String), own: 9 });
    assert.deepEqual(read(5 * MIN, 5000n, 0n, 5007n, 5010n), { cycles: ["5000", "0", "5010"], own: 10 });
    assert.deepEqual(read(5 * MIN, 5000n, 0n, 5000n), { cycles: ["5000", "0", "5000"], own: 0 });
    // Fewer than before, or read only more than an hour after: the sum takes it for a counter cleared and used again
    assert.deepEqual(read(5 * MIN, 5000n, 0n, 4990n), { cycles: ["5000", "0", "4990"], own: 4990 });
    assert.equal(read(30 * MIN, 5000n, 0n, 5007n).own, 7);
    assert.deepEqual(read(30 * MIN + 1, 5000n, 0n, 5007n), { cycles: ["5000", "0", "5007"], own: 5007 });
    // Read as almost nothing for more than an hour, it was cleared
    assert.deepEqual(read(30 * MIN, 5000n, 0n, 1n, 2n, 5007n).cycles, ["5000", "2", "5007"]);
    assert.deepEqual(read(30 * MIN, 5000n, 0n, 1n, 2n, 3n, 5007n).cycles, ["5000", "5007"]);
    // Cleared and used again, however soon it holds as much as before
    assert.deepEqual(read(5 * MIN, 5000n, 0n, 5600n), { cycles: ["5000", "5600"], own: 5600 });
    assert.deepEqual(read(5 * MIN, 5000n, 600n, 5007n), { cycles: ["5000", "5007"], own: 4407 });
    // Another counter that holds more
    assert.deepEqual(read(5000, 7n, TB, TB + 5n), { cycles: ["7", String(TB + 5n)], own: 5 });
  });

  it("knows a false reading of nothing over midnight, and in either direction, from a counter the router says it cleared", () => {
    const midnight = new Date(2026, 4, 3).getTime(), GB = 1_000_000_000n;
    const read = (step: number, counts: [number, bigint][], dates: string[] = []) => {
      const ring = new TimeSeriesRingBuffer();
      for (const [i, [n, bytes]] of counts.entries()) {
        const s = measured(midnight + n * step, bytes - bytes / 4n, bytes / 4n);
        s.traffic.monthLastClearDate = dates[i] ?? "";
        ring.journal.telemetry(s, step);
      }
      const days = ring.journal.days(midnight + DAY), sum = (key: "bytes" | "down" | "up") => days.reduce((n, d) => n + (d.traffic?.[key] ?? 0), 0);
      return { cycles: days.flatMap(d => d.cycles!.map(c => [c.bytes, c.separate === true])), own: [sum("bytes"), sum("down"), sum("up")] };
    };
    const over = read(5000, [[-2, 120n * GB], [-1, 0n], [0, 0n], [1, 120n * GB + 400n], [2, 120n * GB + 800n]]);
    assert.deepEqual(over.cycles, [[String(120n * GB), false], ["0", true], ["0", false], [String(120n * GB + 800n), true]]);
    assert.deepEqual(over.own, [800, 600, 200]);
    // Nothing was in the counter a day before as well: it was cleared then
    const idle = read(5000, [[-2 * DAY / 5000, 4000n], [-DAY / 5000, 0n], [0, 0n], [1, 4100n]]);
    assert.deepEqual([idle.cycles.length, idle.own[0]], [3, 4100]);
    // Totals only, beside a counter of all time that reads as nothing too
    const ring = new TimeSeriesRingBuffer();
    for (const [i, bytes] of [5000n, 0n, 5010n].entries()) ring.journal.telemetry(sample(T + i * 5000, { monthTotalBytes: bytes, monthDownloadBytes: null, monthUploadBytes: null, totalDownloadBytes: bytes * 9n, totalUploadBytes: 0n }));
    assert.equal(ring.journal.days(T + DAY)[0]!.traffic!.bytes, 10);
    // The router says that it cleared, and has counted as much again within the minute
    const cleared = read(5000, [[-1, 4000n], [0, 0n], [1, 4100n]], ["2026-4-1", "2026-5-3", "2026-5-3"]);
    assert.deepEqual(cleared.own, [4100, 3075, 1025]);
    assert.deepEqual(cleared.cycles.map(c => c[0]), ["4000", "4100"]);
    assert.deepEqual(read(5000, [[-1, 4000n], [0, 0n], [1, 4100n]], ["2026-4-1", "2026-4-1", "2026-4-1"]).own, [100, 75, 25]);
  });

  it("counts nothing twice when slow polling meets the false reading twice, and takes any other count between for a clear", () => {
    const newYear = new Date(2026, 0, 1).getTime(), midnight = new Date(2026, 4, 3).getTime(), MIN = 60_000, GB = 1_000_000_000n;
    const own = (from: number, ...counts: [number, bigint][]) => {
      const ring = new TimeSeriesRingBuffer();
      for (const [minute, bytes] of counts) ring.journal.telemetry(measured(from + minute * MIN, bytes, 0n), 5 * MIN);
      return ring.journal.days(from + DAY).reduce((n, d) => n + (d.traffic?.bytes ?? 0), 0);
    };
    // Every five minutes, 0 twice in a row: a quarter of an hour from the reading before to the one after
    assert.equal(own(midnight, [-10, 500n * GB], [-5, 0n], [0, 0n], [5, 500n * GB + 400n], [10, 500n * GB + 900n]), 900);
    assert.equal(own(midnight + 60 * MIN, [-10, 5000n], [-5, 0n], [0, 0n], [5, 5400n]), 400);
    // 600 in between is no false reading of nothing: cleared, used, cleared and used again
    assert.equal(own(midnight + 60 * MIN, [-10, 5000n], [-5, 0n], [0, 600n], [5, 5400n]), 5400);
    assert.equal(own(midnight + 60 * MIN, [-15, 5000n], [-10, 0n], [-5, 600n], [0, 0n], [5, 5400n]), 6000);
    // Over New Year nobody can tell which year the difference belongs to
    assert.equal(own(newYear, [-10, 5000n], [-5, 0n], [1, 0n], [5, 5400n], [10, 5500n]), 100);
  });

  it("counts all that was used after FengSui cleared the counters itself, however soon it is as much as before", () => {
    const own = (...steps: (bigint | "clear")[]) => {
      const ring = new TimeSeriesRingBuffer();
      for (const [i, step] of steps.entries()) {
        if (step === "clear") ring.journal.resetTrafficBaseline();
        else ring.journal.telemetry(measured(T + i * 5 * 60_000, step, 0n), 5 * 60_000);
      }
      return ring.journal.days(T + DAY)[0]!.traffic?.bytes ?? 0;
    };
    assert.equal(own(5000n, 0n, 5200n), 200);
    assert.equal(own(5000n, "clear", 0n, 5200n), 5200);
    // Cleared while it read as nothing already
    assert.equal(own(5000n, 0n, "clear", 0n, 5200n), 5200);
  });

  it("does not let a clock set back by seconds over a restart leave a first reading after the last", async () => {
    const ring = new TimeSeriesRingBuffer(), copy = new TimeSeriesRingBuffer();
    ring.journal.telemetry(measured(T, 100n, 0n));
    copy.journal.restore(ring.journal.snapshot(T), copy.policy, T);
    copy.journal.telemetry(measured(T - 30_000, 105n, 0n));
    assert.deepEqual(copy.journal.days(T)[0]!.cycles!.map(c => [c.firstAt, c.at]), [[T - 30_000, T - 30_000]]);
    await new EncryptedTimeSeriesStore({ filePath: path.join(tempDir("fengsui-back-"), "timeseries.json"), cipher: new StorageCipher("synthetic-history"), compression: gzipTimeSeries }).saveSeries(copy, T);
  });

  it("keeps when the first counter of a stretch was read, once there is a later one", () => {
    const ring = new TimeSeriesRingBuffer();
    for (const [i, bytes] of [100n, 150n, 210n].entries()) ring.journal.telemetry(measured(T + i * 5000, bytes, 0n));
    const cycles = ring.journal.days(T + 10_000)[0]!.cycles!;
    assert.deepEqual(cycles.map(c => [c.firstBytes, c.firstAt, c.bytes, c.at]), [["100", T, "210", T + 10_000]]);
  });

  it("keeps how long the router was connected beside the reading it came with, and only where the router said it", async () => {
    const read = (...times: ([month: number | null, total: number | null] | null)[]) => {
      const ring = new TimeSeriesRingBuffer();
      for (const [i, time] of times.entries()) {
        const s = measured(T + i * 5000, BigInt(100 + i), 0n), m = measuredTraffic(s.traffic)!;
        assert.equal(m.totalSeconds, null, "no other brand tells it");
        rememberTraffic(s.traffic, { ...m, monthSeconds: time?.[0] ?? null, totalSeconds: time?.[1] ?? null });
        ring.journal.telemetry(s);
      }
      return ring;
    };
    const kept = (ring: TimeSeriesRingBuffer) => ring.journal.days(T + 60_000)[0]!.cycles!.map(c => [c.at - T, c.connectedSec, c.totalConnectedSec]);
    assert.deepEqual(kept(read([10, 20], [15, 25])), [[5000, 15, 25]]);
    assert.deepEqual(kept(read([0, 0])), [[0, 0, 0]]);
    // Never the times of an older reading beside a newer count
    for (const [later, held] of [[null, [undefined, undefined]], [[15, null], [15, undefined]], [[null, 25], [undefined, 25]]] as const) {
      const ring = read([10, 20], later && [...later]);
      assert.deepEqual(kept(ring), [[5000, ...held]]);
      assert.equal("connectedSec" in ring.journal.days(T + 60_000)[0]!.cycles![0]!, held[0] !== undefined);
    }
    // What cannot be a number of seconds is not written: the file would not read again
    assert.deepEqual(kept(read([-1, 1.5])), [[0, undefined, undefined]]);

    const filePath = path.join(tempDir("fengsui-connected-"), "timeseries.json");
    const store = () => new EncryptedTimeSeriesStore({ filePath, cipher: new StorageCipher("synthetic-history"), compression: gzipTimeSeries });
    await store().saveSeries(read([10, 20], [15, 25]), T + 5000);
    const copy = new TimeSeriesRingBuffer();
    store().restoreSeries(copy, null);
    assert.deepEqual(kept(copy), [[5000, 15, 25]]);
  });

  it("never shows a counter that is not cleared where the router says 0 for how long it was connected in the month", () => {
    const day = new Date(2026, 10, 13, 12).getTime(), december = new Date(2026, 11, 1).getTime(), stop = december + 10 * HOUR, again = december + 14 * DAY + 9 * HOUR;
    const ring = new TimeSeriesRingBuffer();
    // Connected all along since noon on 13 November, half a megabyte a second
    const read = (at: number) => {
      const since = Math.floor((at - day) / 1000), s = measured(at, BigInt(since) * 500_000n, 0n);
      s.traffic.monthLastClearDate = "2026-11-13";
      s.traffic.billingStartDay = 1;
      rememberTraffic(s.traffic, { ...measuredTraffic(s.traffic)!, monthSeconds: 0, totalSeconds: since });
      ring.journal.telemetry(s, 5 * 60_000);
    };
    for (let at = december - 10 * DAY; at <= stop; at += 5 * 60_000) read(at);
    for (let at = again; at <= again + HOUR; at += 5 * 60_000) read(at);
    const data = buildYearReport({ days: ring.journal.days(again + HOUR), hours: [], policy: ring.policy, now: again + HOUR, since: null, current: null });
    assert.ok(data.traffic!.months[11]!.bytes! > 0);
    assert.equal(data.traffic!.months[11]!.router, undefined);
  });

  it("goes on with a file written before those times were kept", () => {
    const ring = new TimeSeriesRingBuffer(), copy = new TimeSeriesRingBuffer();
    ring.journal.telemetry(measured(T, 100n, 0n));
    assert.equal("connectedSec" in ring.journal.days(T)[0]!.cycles![0]!, false);
    copy.journal.restore(ring.journal.snapshot(T), copy.policy, T);
    const s = measured(T + 5000, 110n, 0n);
    rememberTraffic(s.traffic, { ...measuredTraffic(s.traffic)!, monthSeconds: 15, totalSeconds: 25 });
    copy.journal.telemetry(s);
    assert.deepEqual(copy.journal.days(T + 5000)[0]!.cycles!.map(c => [c.firstBytes, c.bytes, c.connectedSec, c.totalConnectedSec]), [["100", "110", 15, 25]]);
  });

  it("gives a month with days unrecorded the router's own count, whether the router clears seconds or hours from the daemon's midnight", () => {
    const MIN = 60_000, january = new Date(2026, 0, 1).getTime(), february = new Date(2026, 1, 1).getTime();
    // Three days of January without a reading
    const off = (at: number) => at >= january + 5 * DAY && at < january + 8 * DAY;
    for (const lastClear of [true, false]) for (const offset of [2500, -8000, 8 * HOUR, -8 * HOUR]) {
      const ring = new TimeSeriesRingBuffer(), end = february + 3 * DAY;
      const clears = [january + offset, february + offset];
      let counted = 0n;
      // A reading every five minutes, and every five seconds around midnight and around the moment the router clears
      const near = (at: number) => [january, january + offset, february, february + offset].some(edge => Math.abs(at - edge) < 2 * MIN);
      for (let at = january - 2 * DAY + 1234; at < end; at += near(at) ? 5000 : 5 * MIN) {
        if (off(at)) continue;
        // The router counts a byte a millisecond from when it last cleared, by its own clock
        const cleared = clears.findLast(c => c <= at) ?? new Date(2025, 11, 1).getTime() + offset;
        const bytes = BigInt(at - cleared);
        const s = measured(at, bytes - bytes / 4n, bytes / 4n);
        s.traffic.monthLastClearDate = lastClear ? calendarDate(new Date(cleared - offset)) : "";
        s.traffic.billingStartDay = 1;
        if (at < Math.min(february, february + offset)) counted = bytes;
        ring.journal.telemetry(s, 5 * MIN);
      }
      const data = buildYearReport({ days: ring.journal.days(end), hours: [], policy: ring.policy, now: end, since: null, current: null });
      const [first, second] = data.traffic!.months, router = first?.router, where = `cleared ${offset} ms off, last clear date ${lastClear}`;
      assert.equal(router?.bytes, Number(counted), where);
      assert.equal(router!.down! + router!.up!, router!.bytes, where);
      assert.equal(router?.until, undefined, where);
      // FengSui's own sum lacks the three days and is what the days of the month add up to. The router's month
      // is taken to where FengSui's ends, so one that began late is shorter by as much
      assert.ok(Math.abs(router!.bytes - first!.bytes! - 3 * DAY + Math.max(0, offset)) < 0.1 * DAY, where);
      // February was measured from its first minute: its own sum stands
      assert.equal(second?.router, undefined, where);
      assert.equal(validReport(data), true, where);
    }
  });

  it("keeps the old modem's final monthly reading when a replacement has already counted more", () => {
    const ring = new TimeSeriesRingBuffer();
    ring.journal.telemetry(measured(T, 1000n, 0n));
    ring.journal.resetContinuity();
    ring.journal.telemetry(measured(T + 5000, 2000n, 0n));
    ring.journal.telemetry(measured(T + 10000, 2020n, 0n));
    const now = T + 10_000;
    const data = buildYearReport({ days: ring.journal.days(now), hours: [], policy: ring.policy, now, since: null, current: null });
    assert.deepEqual(data.traffic?.cycles.map(c => c.bytes), ["1000", "2020"]);
    assert.equal(data.traffic?.total.bytes, 20);
  });

  it("distinguishes a partial day or month from a complete zero reported by FiberHome", () => {
    const read = (extra: Record<string, string>) => {
      const { telemetry } = parseFiberhomeTelemetry({ WorkMode: "LTE", RxSpeed: "0", ...extra });
      return driverTelemetrySnapshot(telemetry, T).traffic;
    };
    for (const field of ["todayRxBytes", "todayTxBytes"]) {
      const report = read({ [field]: "2500", monthRxBytes: "3000", monthTxBytes: "40" });
      assert.deepEqual(report.unreportedUsage, ["today"]);
      assert.equal(report.todayUsedFormatted, "--");
      assert.equal(report.monthTotalBytes, 3040);
      assert.deepEqual(report.unreportedRates, ["upload"]);
    }
    const zero = read({ todayRxBytes: "0", todayTxBytes: "0", monthRxBytes: "0" });
    assert.equal(zero.todayUsedBytes, 0);
    assert.deepEqual(zero.unreportedUsage?.sort(), ["month", "monthUpload"]);
    assert.equal(zero.monthTotalFormatted, "--");
  });

  for (const absent of [true, false]) {
    it(`treats a Deco zero as ${absent ? "missing with no SIM" : "a real baseline with a ready SIM"}`, () => {
      const ring = new TimeSeriesRingBuffer();
      const push = (n: number, status: string, value: number) => {
        const telemetry = parseDecoTelemetry({ mobile_cpe: { sim_status: status, data_usage: String(value),
          downlink_rate: 0, uplink_rate: 0 } }, null, null);
        const row = driverTelemetrySnapshot(telemetry, T + n * 5000);
        ring.recordTelemetry(row);
        return row;
      };
      const total = 12_948_105_728;
      if (absent) push(0, "ready", total);
      const zero = push(1, absent ? "absent" : "ready", 0);
      push(2, "ready", total);
      push(3, "ready", total + 100);
      const now = T + 15_000;
      const days = ring.journal.days(now);
      const report = buildYearReport({ days, hours: ring.journal.hours(now), now, policy: ring.policy, since: null, current: null });
      assert.equal(report.traffic?.total.bytes, absent ? 100 : total + 100);
      assert.equal(days[0]?.traffic?.resets, 0);
      assert.equal(zero.traffic.monthTotalFormatted === "--", absent);
      assert.equal(zero.traffic.downloadRateFormatted === "--", absent);
      assert.equal(zero.traffic.uploadRateFormatted === "--", absent);
    });
  }

  it("never fills a missing FiberHome direction with zero before comparing daily totals", () => {
    for (const field of ["todayRxBytes", "todayTxBytes"]) {
      const ring = new TimeSeriesRingBuffer();
      const push = (at: number, values: Record<string, string>) => {
        const { telemetry } = parseFiberhomeTelemetry({ WorkMode: "LTE", ...values });
        ring.recordTelemetry(driverTelemetrySnapshot(telemetry, at));
      };
      push(T, { [field]: "100" });
      push(T + 5000, { todayRxBytes: "110", todayTxBytes: "500000" });
      push(T + 10000, { todayRxBytes: "125", todayTxBytes: "500000" });
      const now = T + 10000;
      const data = buildYearReport({ days: ring.journal.days(now), hours: [], policy: ring.policy, now, since: null, current: null });
      assert.equal(data.traffic?.total.bytes, 15);
    }
  });

  for (const connection of [true, false]) for (const monthly of [true, false]) {
    it(`does not bridge Tozed session counters across a disconnect (WAN ${connection}, monthly ${monthly})`, () => {
      const rates = new CounterRates();
      const ring = new TimeSeriesRingBuffer();
      const policy = historyPreset("standard");
      policy.categories.connection = connection;
      ring.configure(policy, T);
      for (const [i, flow] of [10, 10, 30, 32].entries()) {
        const at = T + i * 5000;
        const t = parseTozedTelemetry({ flow_dl: flow, flow_ul: 0, mon_total_flow: monthly ? [100, 100, 130, 132][i] : undefined },
          null, { network_status: i === 1 ? 0 : 1 });
        const measured = rates.apply(t, at);
        assert.equal(measured.traffic?.downloadBytesPerSec, i === 3 ? Math.round(2 * 1024 ** 2 / 5) : null);
        ring.recordTelemetry(driverTelemetrySnapshot(measured, at));
      }
      const now = T + 15000;
      const data = buildYearReport({ days: ring.journal.days(now), hours: [], policy: ring.policy, now, since: null, current: null });
      assert.equal(data.traffic?.total.bytes, (monthly ? 32 : 2) * 1024 ** 2);
      assert.equal(data.traffic?.total.measuredMs, monthly ? 15000 : 5000);
    });
  }

  it("preserves the two Tozed directions only when their increments reconcile with monthly usage", () => {
    for (const month of [103, 105]) {
      const ring = new TimeSeriesRingBuffer();
      for (const i of [0, 1]) {
        const sample = parseTozedTelemetry({ flow_dl: 10 + 2 * i, flow_ul: 1 + i, mon_total_flow: i ? month : 100 }, null, { network_status: 1 });
        ring.recordTelemetry(driverTelemetrySnapshot(sample, T + 5000 * i));
      }
      const totals = ring.journal.days(T + 5000)[0]?.traffic;
      assert.equal(totals?.bytes, (month - 100) * 1024 ** 2);
      assert.equal(totals?.down, month === 103 ? 2 * 1024 ** 2 : null);
      assert.equal(totals?.up, month === 103 ? 1024 ** 2 : null);
    }
  });

  it("resets derived speed before an identifier or model change can set a false annual peak", () => {
    for (const byModel of [false, true]) {
      const rates = new CounterRates();
      const ring = new TimeSeriesRingBuffer();
      const push = (at: number, identity: string, value: bigint | null) => {
        const { telemetry } = parseFiberhomeTelemetry({ WorkMode: "LTE" });
        telemetry.model = byModel ? identity : "Fixture";
        telemetry.ids = { imei: byModel ? null : identity };
        telemetry.traffic = value === null ? null : { downloadBytesPerSec: null, uploadBytesPerSec: null, totalDownloadBytes: value, totalUploadBytes: 0n,
          sessionDownloadBytes: null, sessionUploadBytes: null, sessionSeconds: null,
          monthDownloadBytes: null, monthUploadBytes: null, monthTotalBytes: null, monthSeconds: null };
        const reading = rates.apply(telemetry, at);
        ring.recordTelemetry(driverTelemetrySnapshot(reading, at));
        return reading.traffic?.downloadBytesPerSec;
      };
      push(T, "test-modem-a", 1000n);
      assert.equal(push(T + 5000, "test-modem-b", 1000001000n), null);
      assert.equal(push(T + 10000, "test-modem-b", 1000001010n), 2);
      push(T + 15000, "test-modem-c", null);
      assert.equal(push(T + 20000, "", 2000001000n), null);
      const now = T + 20000;
      const data = buildYearReport({ days: ring.journal.days(now), hours: [], policy: ring.policy, now, since: null, current: null });
      assert.equal(data.traffic?.dl?.max, 16);
      assert.doesNotMatch(JSON.stringify(data), /test-modem/);
    }
  });

  it("splits usage after a counter reset or SIM switch without breaking WAN or client duration", async t => {
    const start = T;
    t.mock.method(Date, "now", () => start + 7500);
    for (const action of ["set_sim_slot", "auto_restore_sim_slot", "reset_traffic", "external"]) {
      const ring = new TimeSeriesRingBuffer();
      const { journal } = ring;
      const core = createFengSuiCore({
        connection: mockConnection({ password: "example", fetchImpl: async () => { throw new Error("no I/O"); } }),
        stateStore: new EncryptedStateStore({ filePath: path.join(tempDir("fengsui-counter-"), "state.json"), encryptionKey: "test_counter" }),
        timeseries: ring,
      });
      try {
        core.monitor.init();
        const tick = (ms: number, d: bigint, kind: "physical" | "embedded" | null) => {
          const s = measured(start + ms, d, 10n);
          if (kind) s.status!.sim = { slot: { kind, index: 1 }, state: "ready", pinLockEnabled: null, pinAttemptsLeft: null, pukAttemptsLeft: null };
          journal.telemetry(s);
          journal.topology(hosts(start + ms, [desk]));
        };
        tick(0, 100n, "physical");
        core.scheduler.emit("control:audit", { outcome: "refused", action, actor: { channel: "web" } });
        tick(5000, 130n, null);
        if (action !== "external") core.scheduler.emit("control:audit", { outcome: "applied", action, actor: { channel: "web" } });
        const next = action === "external" ? "embedded" : null;
        tick(10000, 10000000100n, next);
        tick(15000, 10000000120n, next);
        const now = start + 15000;
        const day = journal.days(now)[0]!;
        assert.equal(day.traffic?.bytes, 50, action);
        assert.equal(day.traffic?.measuredMs, 10000);
        assert.deepEqual(day.cycles?.map(c => c.bytes), ["140", "10000000130"]);
        assert.equal(day.connection?.onlineMs, 15000);
        assert.equal(day.clients?.[0]?.onlineMs, 15000);
        const report = buildYearReport({ days: [day], hours: [], policy: ring.policy, now, since: null, current: null });
        assert.deepEqual(report.traffic?.cycles.map(c => c.bytes), ["140", "10000000130"]);
      } finally { await stopFengSuiCore(core); }
    }
  });

  it("excludes cross-reboot counter rates from curves and yearly peaks, and resumes on the next poll", () => {
    for (const interval of [5000, 60_000]) {
      const rates = new CounterRates();
      const ring = new TimeSeriesRingBuffer();
      for (const [ms, uptime, rx] of [[0, 6000, 100], [60_000, 20, 60000100], [65_000, 25, 60000110]] as const) {
        const raw = parseDlinkTelemetry({ system_uptime: uptime }, null, { rx, tx: 0 }, null);
        const snapshot = driverTelemetrySnapshot(rates.apply(raw, T + ms, interval), T + ms);
        ring.recordTelemetry(snapshot, interval);
      }
      const now = T + 65_000;
      const report = buildYearReport({ days: ring.journal.days(now), hours: ring.journal.hours(now), now, policy: ring.policy, since: null, current: null });
      assert.equal(report.connection?.reboots, 1);
      assert.equal(report.traffic?.total.bytes, 10);
      assert.equal(report.traffic?.total.measuredMs, 5000);
      assert.equal(report.traffic?.dl?.max, 16);
      assert.deepEqual(ring.toSnapshot(now).fineSlots.filter(s => s.dl.count).map(s => s.dl.max), [16]);
    }
  });

  it("keeps the last reported uptime across a blank reading but not a router change", () => {
    for (const replace of [false, true]) {
      const rates = new CounterRates();
      const ring = new TimeSeriesRingBuffer();
      const push = (ms: number, uptime: number | null, rx: number | null) => {
        const raw = parseDlinkTelemetry(uptime === null ? {} : { system_uptime: uptime }, null, rx === null ? null : { rx, tx: 0 }, null);
        const snapshot = driverTelemetrySnapshot(rates.apply(raw, T + ms), T + ms);
        ring.recordTelemetry(snapshot, 5000);
      };
      push(0, 5000, null);
      push(5000, null, 100);
      if (replace) ring.journal.resetContinuity();
      push(10_000, 2, 1_000_000_000);
      push(15_000, 7, 1_000_000_010);
      const now = T + 15_000;
      const report = buildYearReport({ days: ring.journal.days(now), hours: ring.journal.hours(now), now, policy: ring.policy, since: null, current: null });
      assert.equal(report.connection?.reboots ?? 0, replace ? 0 : 1);
      assert.equal(report.traffic?.total.bytes, 10);
      assert.equal(report.traffic?.total.measuredMs, 5000);
      assert.equal(report.traffic?.dl?.max, 16);
    }
  });

  for (const interval of [600_000, 900_000, HOUR]) {
    it(`allows jitter with ${interval} ms polls without bridging a missed slow poll`, () => {
      const rates = new CounterRates();
      const ring = new TimeSeriesRingBuffer();
      const step = interval + 100;
      const push = (ms: number, rx: number) => {
        const raw = parseDlinkTelemetry({ ipv4: { status: "Connected" } }, null, { rx, tx: 0 }, null);
        const snapshot = driverTelemetrySnapshot(rates.apply(raw, T + ms, interval), T + ms);
        ring.recordTelemetry(snapshot, interval);
        ring.journal.topology(hosts(T + ms, [desk]), interval);
      };
      for (let i = 0; i <= 4; i++) push(i * step, i * 100000);
      const now = T + step * 6;
      push(step * 6, 9_000_000);
      const day = ring.journal.days(now)[0]!;
      const report = buildYearReport({ days: [day], hours: ring.journal.hours(now), now, policy: ring.policy, since: null, current: null });
      assert.equal(report.traffic?.total.bytes, 400_000);
      assert.equal(report.traffic?.total.measuredMs, 4 * step);
      assert.equal(report.traffic?.dl?.max, Math.round(100_000 * 1000 / step) * 8);
      assert.equal(day.connection?.onlineMs, 4 * step);
      assert.equal(day.clients?.[0]?.onlineMs, 4 * step);
    });
  }

  it("uses the configured polling gap, handles a reboot with missing counters and keeps measured rates", () => {
    const rates = new CounterRates();
    const raw = (uptime: number, rx: number | null) => parseDlinkTelemetry({ system_uptime: uptime }, null, rx === null ? null : { rx, tx: 0 }, null);
    rates.apply(raw(1000, 0), T);
    const slow = new CounterRates();
    slow.apply(raw(1000, 0), T);
    assert.equal(slow.apply(raw(8200, 18000), T + 2 * HOUR, 2 * HOUR).traffic?.downloadBytesPerSec, null);
    assert.equal(rates.apply(raw(1600, 18000), T + 600_000).traffic?.downloadBytesPerSec, null);
    assert.equal(rates.apply(raw(1630, 18030), T + 630_000, 30_000).traffic?.downloadBytesPerSec, 1);
    rates.apply(raw(1, null), T + 635_000);
    assert.equal(rates.apply(raw(6, 88000), T + 640_000).traffic?.downloadBytesPerSec, null);
    assert.equal(rates.apply(raw(11, 88005), T + 645_000).traffic?.downloadBytesPerSec, 1);
    const measured = raw(12, 88006);
    measured.traffic!.downloadBytesPerSec = 26;
    assert.equal(rates.apply(measured, T + 700_000).traffic?.downloadBytesPerSec, 26);
  });

  for (const id of ["iccid", "imsi"] as const) {
    for (const slot of [false, true]) {
      it(`does not compare traffic across a changed ${id} with ${slot ? "the same slot" : "no slot"}`, () => {
        const rates = new CounterRates();
        const ring = new TimeSeriesRingBuffer();
        const original = id === "iccid" ? "8935301000000000000" : "272010000000000";
        const replacement = original.slice(0, -1) + "1";
        const tick = (minute: number, card: string | null, rx: number) => {
          const at = T + minute * 60_000;
          const raw = parseDlinkTelemetry({ system_uptime: 6000 + minute * 60 }, null, { rx, tx: 0 }, { [id]: card });
          if (slot) raw.status!.sim!.slot = { kind: "physical", index: 1 };
          const snapshot = driverTelemetrySnapshot(rates.apply(raw, at, 60_000), at);
          ring.recordTelemetry(snapshot, 60_000);
        };
        tick(0, original, 100);
        tick(1, null, 220);
        tick(2, replacement, 60000220);
        tick(3, replacement, 60000340);
        const now = T + 180_000;
        const days = ring.journal.days(now);
        const report = buildYearReport({ days, hours: ring.journal.hours(now), now, policy: ring.policy, since: null, current: null });
        assert.equal(report.traffic?.total.bytes, 240);
        assert.equal(report.traffic?.total.measuredMs, 120_000);
        assert.equal(report.traffic?.dl?.max, 16);
        assert.deepEqual(days[0]?.cycles?.map(c => c.bytes), ["220", "60000340"]);
        assert.deepEqual(ring.toSnapshot(now).fineSlots.filter(s => s.dl.count).map(s => s.dl.max), [16, 16]);
        const recorded = JSON.stringify([days, report]);
        assert.ok(!recorded.includes(original) && !recorded.includes(replacement));
      });
    }
  }

  it("does not infer SIM changes from redacted or masked identifiers", () => {
    const { journal } = new TimeSeriesRingBuffer();
    for (let i = 0; i < 3; i++) {
      const reading = measured(T + i * 5000, BigInt(100 + i * 10), 0n);
      reading.device.iccid = i === 1 ? "89*********" : "8935301000000000000";
      reading.device.imsi = i === 2 ? "272010000000000".slice(0, -1) + "1" : "272010000000000";
      reading.device.sensitiveRedacted = i === 2;
      journal.telemetry(reading);
    }
    assert.equal(journal.days(T + 10_000)[0]?.traffic?.bytes, 20);
  });

  it("does not turn a SIM slot change into a new annual download record", () => {
    const rates = new CounterRates();
    const read = (ms: number, kind: "physical" | "embedded", d: bigint | null) => {
      const { telemetry } = parseFiberhomeTelemetry({ WorkMode: "LTE" });
      telemetry.status = { sim: { slot: { kind, index: 1 }, state: null, pinLockEnabled: null, pinAttemptsLeft: null, pukAttemptsLeft: null } };
      telemetry.traffic = d === null ? null : { downloadBytesPerSec: null, uploadBytesPerSec: null, totalDownloadBytes: d, totalUploadBytes: 0n,
        sessionDownloadBytes: null, sessionUploadBytes: null, sessionSeconds: null,
        monthDownloadBytes: null, monthUploadBytes: null, monthTotalBytes: null, monthSeconds: null };
      return rates.apply(telemetry, T + ms).traffic?.downloadBytesPerSec;
    };
    read(0, "physical", 100n);
    read(5000, "embedded", null);
    assert.equal(read(10000, "embedded", 10000000100n), null);
    assert.equal(read(15000, "embedded", 10000000110n), 2);
    assert.equal(read(20000, "physical", 20000000110n), null);
  });

  it("preserves the end of a billing period through a restart before the next counter", () => {
    const ring = new TimeSeriesRingBuffer();
    ring.journal.telemetry(measured(T, 900n, 100n));
    ring.journal.resetTrafficBaseline();
    const loaded = new TimeSeriesRingBuffer();
    loaded.restoreSnapshot(ring.toSnapshot(T + 500));
    loaded.journal.telemetry(measured(T + 5000, 1900n, 100n));
    assert.deepEqual(loaded.journal.days(T + 5000)[0]?.cycles?.map(c => c.bytes), ["1000", "2000"]);
  });

  it("does not bridge two modems of the same model or keep their identifiers in history", () => {
    const { journal } = new TimeSeriesRingBuffer();
    const seen = (t: number, bytes: bigint, imei: string) => {
      const reading = measured(t, bytes, 0n);
      reading.device.imei = imei;
      journal.telemetry(reading);
    };
    seen(T, 1000n, "test-modem-one");
    seen(T + 5000, 1005n, "");
    seen(T + 10_000, 2000n, "test-modem-two");
    assert.equal(journal.days(T + 10_000)[0]?.traffic?.bytes, 5);
    assert.deepEqual(journal.days(T + 10_000)[0]?.cycles?.map(c => c.bytes), ["1005", "2000"]);
    assert.doesNotMatch(JSON.stringify(journal.snapshot(T + 10_000)), /test-modem/);
  });

  it("keeps expiry monotone through short months, including local days and an encrypted restart", async () => {
    const zone = process.env["TZ"];
    try {
      for (const tz of ["UTC", "Asia/Shanghai", "Europe/Dublin"]) {
        process.env["TZ"] = tz;
        const ring = new TimeSeriesRingBuffer();
        const at = new Date(2026, 1, 28, 12).getTime();
        ring.configure(historyPreset("compact"), at);
        ring.recordTelemetry(sample(at));
        ring.journal.topology(hosts(at, [desk]));
        const query = (source: TimeSeriesRingBuffer, nowMs: number) => source.query({
          preset: "custom", nowMs, fromMs: at - HOUR, toMs: at + HOUR - 1, bucketMs: HOUR,
        }).points.length;
        const before = Date.UTC(2026, 2, 28, 23, 59);
        assert.equal(query(ring, before), 0);
        const store = new EncryptedTimeSeriesStore({ filePath: path.join(tempDir("fengsui-calendar-"), "timeseries.json"),
          cipher: new StorageCipher("synthetic-history"), compression: gzipTimeSeries });
        await store.saveSeries(ring, before);
        const restored = new TimeSeriesRingBuffer();
        store.restoreSeries(restored, null);
        const endOfMarch = new Date(2026, 2, 31, 23, 59).getTime();
        for (let now = before + 60_000; now <= endOfMarch; now += HOUR) {
          for (const source of [ring, restored]) {
            assert.equal(query(source, now), 0, tz);
            assert.equal(source.counts(now).hour, 0, tz);
            assert.equal(source.journal.hours(now).length, 0, tz);
            assert.equal(source.journal.days(now)[0]?.clients?.length, 1, tz);
          }
        }
        const next = new Date(2026, 3, 1).getTime();
        assert.equal(ring.journal.days(next)[0]?.clients, undefined);
        assert.deepEqual(restored.journal.days(next), ring.journal.days(next));
      }
    } finally { if (zone === undefined) delete process.env["TZ"]; else process.env["TZ"] = zone; }
  });

  it("keeps local hour labels without counting duplicate dates or inventing a first sighting after changing time zone", async () => {
    const zone = process.env["TZ"];
    try {
      process.env["TZ"] = "UTC";
      const ring = new TimeSeriesRingBuffer();
      const at = Date.UTC(2026, 4, 1, 1);
      const now = at + 10000;
      ring.journal.topology(hosts(at, [desk]));
      ring.journal.telemetry(measured(at, 1000n, 0n));
      process.env["TZ"] = "Asia/Shanghai";
      for (const [t, n] of [[at + 5000, 2000n], [now, 2020n]] as const) {
        ring.journal.topology(hosts(t, [desk]));
        ring.journal.telemetry(measured(t, n, 0n));
      }
      const store = new EncryptedTimeSeriesStore({ filePath: path.join(tempDir("fengsui-rezone-"), "timeseries.json"),
        cipher: new StorageCipher("synthetic-history"), compression: gzipTimeSeries });
      await store.saveSeries(ring, now);
      const copy = new TimeSeriesRingBuffer();
      store.restoreSeries(copy, null);
      const data = buildYearReport({ days: copy.journal.days(now), hours: copy.journal.hours(now), policy: copy.policy, now, since: null, current: null });
      assert.equal(data.coverage.devices?.days, 1);
      assert.equal(data.coverage.traffic?.days, 1);
      assert.equal(data.devices?.top[0]?.days, 1);
      assert.equal(data.devices?.top[0]?.first, at);
      assert.equal(data.devices?.top[0]?.onlineMs, 5000);
      assert.equal(data.traffic?.total.bytes, 20);
      assert.deepEqual(data.traffic?.days[0]?.hours.map(h => h.hour), [1, 9]);
    } finally {
      if (zone === undefined) delete process.env["TZ"];
      else process.env["TZ"] = zone;
    }
  });

  for (const [capture, review, start] of [
    ["UTC", "Asia/Shanghai", "2025-12-31T20:20:00"],
    ["Asia/Shanghai", "UTC", "2026-01-01T01:15:00"],
    ["UTC", "Asia/Shanghai", "2025-12-31T23:59:50"],
    ["Asia/Shanghai", "UTC", "2025-12-31T23:59:50"],
  ] as const) it(`clips outages at the recorded New Year (${start}, ${capture} to ${review})`, () => {
    const zone = process.env["TZ"];
    try {
      process.env["TZ"] = capture;
      const ring = new TimeSeriesRingBuffer();
      const at = new Date(start).getTime(), boundary = new Date(2026, 0, 1).getTime();
      for (const t of [boundary - 86400000, at, at + 5000, at + 10000, at + 15000, boundary + 86400000]) {
        const s = sample(t);
        s.device.connectionStatus = t === at + 5000 || t === at + 10000 ? "902" : "901";
        ring.journal.telemetry(s);
      }
      process.env["TZ"] = review;
      const generatedAtMs = new Date(2026, 0, 5).getTime();
      for (const year of [2025, 2026]) {
        const now = year === 2025 ? new Date(2026, 0, 1).getTime() - 1 : generatedAtMs;
        const data = buildYearReport({ days: ring.journal.days(generatedAtMs), hours: ring.journal.hours(generatedAtMs),
          policy: ring.policy, now, generatedAtMs, since: null, current: null });
        const from = year === 2025 ? at + 5000 : Math.max(boundary, at + 5000);
        const to = year === 2025 ? Math.min(at + 15000, boundary) : at + 15000;
        const durationMs = Math.max(0, to - from);
        assert.equal(data.connection?.offlineMs ?? 0, durationMs);
        assert.deepEqual(data.connection?.longest, durationMs ? { at: from, durationMs, complete: to === at + 15000 } : null);
      }
    } finally { if (zone === undefined) delete process.env["TZ"]; else process.env["TZ"] = zone; }
  });

  it("clips a continuing outage to the year without counting another drop on New Year's Day", () => {
    const midnight = new Date(2026, 0, 1).getTime();
    const ring = new TimeSeriesRingBuffer();
    for (const sec of [-10, -5, 0, 5, 10]) {
      const now = midnight + sec * 1000;
      const s = sample(now);
      s.device.connectionStatus = sec === -10 || sec === 10 ? "901" : "902";
      ring.journal.telemetry(s);
      if (sec <= 0) continue;
      const data = buildYearReport({ days: ring.journal.days(now), hours: [], policy: ring.policy, now, since: null, current: null });
      assert.equal(data.connection?.offlineMs, sec * 1000);
      assert.equal(data.connection?.drops ?? 0, 0);
      assert.deepEqual(data.connection?.longest, { at: midnight, durationMs: sec * 1000, complete: sec === 10 });
    }
  });

  it("does not charge a straddling counter difference to the new year and keeps an exact midnight close", () => {
    const boundary = new Date(2026, 0, 1).getTime();
    for (const delay of [0, 1000]) {
      const ring = new TimeSeriesRingBuffer();
      const now = boundary + delay + 5000;
      for (const [at, n] of [[boundary - 4000, 100n], [boundary + delay, 900n], [now, 950n]] as const) {
        ring.journal.telemetry(sample(at, { totalDownloadBytes: n, totalUploadBytes: 0n }));
      }
      const days = ring.journal.days(now);
      assert.equal(days[0]?.traffic?.bytes, delay === 0 ? 800 : null);
      const report = buildYearReport({ days, hours: ring.journal.hours(now), policy: ring.policy, now, since: null, current: null });
      assert.deepEqual(report.traffic?.total, { bytes: 50, down: 50, up: 0, measuredMs: 5000 });
      assert.equal(report.traffic?.busiestHour?.bytes, 50);
    }
  });

  it("uses comparable periods for totals and directions when a counter disappears", () => {
    const ring = new TimeSeriesRingBuffer();
    for (const [i, d, u] of [[0, 100n, 1n], [1, 500n, null], [2, 600n, 2n], [3, 650n, 3n]] as const) {
      ring.journal.telemetry(sample(T + i * 5000, { monthDownloadBytes: d, monthUploadBytes: u }));
    }
    const now = T + 15000;
    const days = ring.journal.days(now), hours = ring.journal.hours(now);
    const usage = buildYearReport({ days, hours, now, since: null, current: null, policy: ring.policy }).traffic!;
    for (const r of [hours[0]!.traffic!, days[0]!.traffic!, usage.total, usage.months[0]!, usage.days[0]!, usage.days[0]!.hours[0]!]) {
      assert.deepEqual([r.bytes, r.down, r.up, r.measuredMs], [51, 50, 1, 5000]);
    }
  });

  it("rebuilds the damaged day from surviving local hours after the clock moves back", () => {
    const ring = new TimeSeriesRingBuffer();
    const noon = new Date(2026, 0, 3, 12, 1).getTime();
    const start = noon + HOUR + 60_000;
    ring.recordTelemetry(measured(noon, 100n, 0n));
    ring.recordTelemetry(measured(noon + 5000, 900n, 0n));
    ring.journal.event("received", noon + 5000, 2);
    ring.journal.event("writes", noon + 5000);
    ring.journal.topology(hosts(noon + 5000, [desk]));
    ring.recordTelemetry(measured(start + 180000, 1000n, 0n));
    ring.journal.event("received", start + 180000, 3);
    for (const [i, d] of [1100n, 1200n, 1300n, 1301n].entries()) ring.recordTelemetry(measured(start + i * 5000, d, 0n));
    const now = start + 15000;
    const days = ring.journal.days(now), hours = ring.journal.hours(now);
    const report = buildYearReport({ days, hours, now, policy: ring.policy, since: null, current: null });
    assert.equal(report.traffic?.busiestHour?.bytes, 800);
    assert.deepEqual(report.traffic?.total, { bytes: 801, down: 801, up: 0, measuredMs: 10000 });
    assert.equal(report.truncated, true);
    assert.equal(days[0]?.connection?.onlineMs, 10000);
    assert.equal(days[0]?.router?.observedMs, 10000);
    assert.equal(days[0]?.signal?.lte?.count, 4);
    assert.equal(days[0]?.signal?.modeMs?.LTE, 10000);
    assert.equal(days[0]?.devices?.peak, 1);
    assert.equal(days[0]?.clients, undefined);
    assert.equal(days[0]?.service?.writes, 1);
    assert.equal(days[0]?.messages?.received, 2);
  });

  it("keeps a combined-only counter combined, uses no invented zero and splits around midnight", () => {
    const at = new Date(2026, 1, 1).getTime();
    const { journal } = new TimeSeriesRingBuffer();
    for (const [t, bytes] of [[-5000, 1400n], [5000, 1700n], [10000, 1800n]] as const) {
      const row = sample(at + t, { downloadBytesPerSec: null, monthTotalBytes: bytes });
      row.traffic.billingStartDay = 15;
      journal.telemetry(row);
    }
    const days = journal.days(at + 10000);
    assert.deepEqual(days.map(r => r.connection?.onlineMs), [5000, 10000]);
    assert.equal(days.reduce((n,r) => n + (r.traffic?.bytes ?? 0), 0), 400);
    assert.equal(days[1]?.traffic?.dl, undefined);
    assert.equal(days[1]?.traffic?.down, null);
    assert.equal(days[1]?.cycles?.[0]?.start, "2026-01-15");
    assert.equal(journal.hours(at).length, 2);
    journal.telemetry(sample(at + HOUR, null));
    assert.equal(journal.hours(at + HOUR).at(-1)?.traffic, undefined);
  });

  it("compares operator codes and names separately when a reading loses its PLMN", () => {
    const changes = (readings: [string, string][]) => {
      const ring = new TimeSeriesRingBuffer();
      for (const [i, [plmnNumeric, operatorName]] of readings.entries()) {
        const row = sample(T + 5000 * i);
        Object.assign(row.rf, { plmnNumeric, operatorName });
        ring.recordTelemetry(row);
      }
      const now = T + 10_000;
      const days = ring.journal.days(now);
      assert.doesNotMatch(JSON.stringify(days), /Example|0010[12]/);
      const report = buildYearReport({ days, hours: [], now, policy: ring.policy, since: null, current: null });
      return report.connection?.operatorChanges ?? 0;
    };
    assert.equal(changes([["00101", "Example"], ["", "Example"], ["00101", "Example"]]), 0);
    assert.equal(changes([["00101", "Example"], ["00102", "Example"]]), 1);
    assert.equal(changes([["00101", "Example"], ["00101", "Example Mobile"]]), 0);
    assert.equal(changes([["", "Example"], ["", "Second"]]), 1);
    assert.equal(changes([["00101", ""], ["", "Example"]]), 0);
  });

  it("counts comparable WAN addresses and ignores placeholders and equivalent IPv6 spellings", () => {
    const { journal } = new TimeSeriesRingBuffer();
    const add = (i: number, wanIpv4: string, wanIpv6: string, status = "901") => {
      const row = sample(T + 5000 * i);
      Object.assign(row.device, { wanIpv4, wanIpv6, connectionStatus: status });
      journal.telemetry(row);
    };
    add(0, "198.51.100.8", "2001:db8::1");
    add(1, "198.51.100.8", "2001:DB8:0:0:0:0:0:1");
    add(2, "0.0.0.0", "0:0:0:0:0:0:0:0", "902");
    add(3, "198.51.100.8", "2001:db8::1/64");
    add(4, "198.51.100.8", "2001:db8::1");
    assert.equal(journal.days(T)[0]?.connection?.drops, 1);
    assert.equal(journal.days(T)[0]?.connection?.ipChanges ?? 0, 0);
    add(5, "198.51.100.8", "2001:db8::2");
    add(6, "198.51.100.9", "2001:db8::2");
    add(7, "0.0.0.0", "fe80::2%lan");
    add(8, "198.51.100.10", "2001:db8::1");
    add(9, "no address", "2001:::1");
    const day = journal.days(T)[0];
    assert.equal(day?.connection?.ipChanges, 2);
    assert.doesNotMatch(JSON.stringify(day), /198\.51\.100|2001:db8/i);
  });

  it("tracks connection transitions and drops addresses and carrier names at the persistence boundary", () => {
    const { journal } = new TimeSeriesRingBuffer();
    for (const [i, state] of ["901", "902", "902", "901", "", "901"].entries()) {
      const row = sample(T + 5000 * i);
      row.device.connectionStatus = state;
      if (i > 0) {
        row.device.wanIpv4 = "198.51.100.8";
        row.rf.plmnNumeric = "00102";
        row.status!.roaming!.active = true;
      }
      journal.telemetry(row);
    }
    const day = journal.days(T)[0]!;
    assert.equal(day.connection?.drops, 1);
    assert.equal(day.connection?.offlineMs, 10000);
    assert.equal(day.connection?.roamingChanges, 1);
    assert.equal(day.connection?.operatorChanges, 1);
    assert.equal(day.connection?.ipChanges, 1);
    assert.equal(day.outages?.[0]?.durationMs, 10000);
    assert.equal(day.outages?.[0]?.at, T + 5000);
    assert.equal(day.router?.cpu?.count, 6);
    assert.equal(day.router?.memory?.max, 57);
    assert.equal(day.sensors?.[0]?.temperature.max, 25);
    assert.doesNotMatch(JSON.stringify(day), /192\.0\.2|198\.51\.100|Example|00102/);
  });

  for (const [first, last, connected, expected] of [
    ["1", "1", false, 5000], ["1", null, true, undefined], [null, "1", true, undefined],
    ["0", "0", true, 0], ["1", "0", true, 5000],
  ] as const) {
    it(`tracks roaming ${first} to ${last} independently of ${connected ? "available" : "missing"} WAN status`, () => {
      const ring = new TimeSeriesRingBuffer();
      const now = T + 5000;
      for (const [at, flag] of [[T, first], [now, last]] as const) {
        ring.recordTelemetry(driverTelemetrySnapshot(parseZwrtTelemetry({ info: {}, device: null,
          netinfo: flag === null ? {} : { simcard_roam: flag },
          traffic: connected ? { ppp_status: "connected" } : {},
        }), at));
      }
      const days = ring.journal.days(now), hours = ring.journal.hours(now);
      const report = buildYearReport({ days, hours, now, policy: ring.policy, since: null, current: null });
      for (const c of [hours[0]?.connection, days[0]?.connection, report.connection]) {
        assert.equal(c?.roamingMs, expected);
        assert.equal(c?.onlineMs, connected ? 5000 : undefined);
      }
    });
  }

  for (const [field, rat] of [["SSB_RSRP", "NR"], ["RSRP", "LTE"]] as const) {
    it(`keeps a FiberHome Pro ${rat} reading and usage without inferring the operating mode or carrier count`, () => {
      const ring = new TimeSeriesRingBuffer();
      const now = T + 5000;
      for (const [at, rx] of [[T, "100"], [now, "5100"]] as const) {
        ring.recordTelemetry(driverTelemetrySnapshot(parseFiberhomeProTelemetry({
          [field]: "-79", BAND: rat === "NR" ? "78" : "1", MonthRxBytes: rx, MonthTxBytes: "500",
        }), at));
      }
      const days = ring.journal.days(now), hours = ring.journal.hours(now);
      for (const period of [days[0], hours[0]]) {
        assert.equal(period?.traffic?.bytes, 5000);
        assert.equal(period?.traffic?.byRat, undefined);
        assert.equal(period?.signal?.modeMs, undefined);
        assert.equal(period?.signal?.carrierMs, undefined);
      }
      const report = buildYearReport({ days, hours, now, policy: ring.policy, since: null, current: null });
      assert.deepEqual(report.signal?.modeMs, {});
      assert.deepEqual(report.signal?.carrierMs, {});
      assert.deepEqual(days[0]?.carriers?.map(c => [c.name, c.rsrp?.count]), [[rat, 2]]);
    });
  }

  for (const gap of ["PCI", "reading", "single"] as const) {
    it(`distinguishes a missing secondary cell from an actual switch to one carrier (${gap})`, () => {
      const ring = new TimeSeriesRingBuffer();
      const now = T + 10_000;
      const single = gap === "single";
      for (const n of [0, 1, 2]) {
        const row = sample(T + n * 5000);
        const band = n === 1 && single ? "" : " + 100MHz@650000(N78)";
        row.rf = parseRfSignalSnapshot({
          signalXml: `<response><bandInfo>B1</bandInfo><pci>142</pci><earfcn>DL:300</earfcn><band>20MHz@300(B1)${band}</band><rsrp>-87dBm</rsrp></response>`,
          secCellXml: n === 1 && gap !== "PCI" ? "" :
            `<response><nrseccell_list>650000,N78,100MHz,${n === 1 ? "--" : "211"},-93dBm,-10dB,-70dBm,8dB;</nrseccell_list></response>`,
        });
        ring.recordTelemetry(row);
      }
      const report = buildYearReport({ days: ring.journal.days(now), hours: [], now, policy: ring.policy, since: null, current: null });
      assert.equal(report.cells?.distinct, single ? 2 : 1);
      assert.equal(report.cells?.switches, single ? 2 : null);
      assert.equal(report.cells?.truncated, !single);
      assert.equal(report.cells?.top.reduce((sum, row) => sum + row.ms, 0), single ? 10000 : 0);
    });
  }

  it("does not charge a no-service interval to the stale serving band on a zWRT router", () => {
    const ring = new TimeSeriesRingBuffer();
    for (const n of [0, 1]) {
      const row = driverTelemetrySnapshot(parseZwrtTelemetry({ info: {}, device: null,
        netinfo: { network_type: "NO_SERVICE", wan_active_band: "1", wan_active_channel: "300", lte_pci: "142" },
        traffic: { ppp_status: "disconnected", total_rx_bytes: String(1000 + n * 25), total_tx_bytes: "55" },
      }), T + n * 5000);
      assert.equal(row.rf.ratCode, "NONE");
      assert.equal(row.rf.pccBand, "B1");
      ring.recordTelemetry(row);
    }
    const day = ring.journal.days(T + 5000)[0]!;
    assert.equal(day.traffic?.bytes, 25);
    assert.equal(day.traffic?.byRat, undefined);
    assert.equal(day.signal?.modeMs, undefined);
    assert.equal(day.signal?.carrierMs, undefined);
    assert.equal(day.cells?.combinations.length ?? 0, 0);
  });

  for (const [ca, lte] of [[true, true], [false, true], [true, false], [false, false]] as const) {
    it(`ignores case changes in an SA cell name (carrier list ${ca}, LTE channel ${lte})`, () => {
      const ring = new TimeSeriesRingBuffer();
      const now = T + 5000;
      for (const [at, band] of [[T, "N78"], [now, "n78"]] as const) {
        const row = sample(at);
        row.rf = parseRfSignalSnapshot({
          signalXml: `<response><bandInfo>${band}</bandInfo><pci>142</pci><nrrsrp>-91dBm</nrrsrp>` +
            (ca ? "<band>100MHz@650000(n78)</band>" : "") + (lte ? "<earfcn>DL:300</earfcn>" : "") +
            "<nrearfcn>650000</nrearfcn></response>",
        });
        ring.recordTelemetry(row);
      }
      const days = ring.journal.days(now);
      const report = buildYearReport({ days, hours: [], now, policy: ring.policy, since: null, current: null });
      assert.deepEqual([report.cells?.distinct, report.cells?.switches], [1, 0]);
      assert.deepEqual(report.cells?.top.map(c => [c.key, c.samples, c.ms]), [["N78@650000#142", 2, 5000]]);
    });
  }

  for (const power of [null, -78]) {
    it(`does not copy an NR secondary signal into an SA primary with ${power === null ? "missing" : "partial"} readings`, () => {
      const { journal } = new TimeSeriesRingBuffer();
      for (const at of [T, T + 5000]) {
        const row = sample(at);
        row.rf = parseRfSignalSnapshot({
          signalXml: `<response><bandInfo>N78</bandInfo><pci>142</pci><nrearfcn>640000</nrearfcn><nrrsrp>${power ?? "--"}</nrrsrp></response>`,
          secCellXml: "<response><nrseccell_list>650000,N78,100MHz,211,-93dBm,-10dB,-70dBm,8dB;</nrseccell_list></response>",
        });
        assert.deepEqual([row.rf.nrRsrpDbm, row.rf.nrRsrqDb, row.rf.nrSinrDb], [power, null, null]);
        journal.telemetry(row);
      }
      const day = journal.days(T + 5000)[0]!;
      assert.deepEqual(day.signal?.modeMs, { SA: 5000 });
      assert.equal(day.signal?.nr?.count, power === null ? undefined : 2);
      assert.deepEqual(day.carriers?.map(c => [c.name, c.rsrp?.max, c.rsrq?.max, c.sinr?.max]),
        [...(power === null ? [] : [["NR", power, undefined, undefined]]), ["NR SCC 1", -93, -10, 8]]);
    });
  }

  it("leaves an ambiguous NR-only reading unclassified and does not count the fallback carrier twice", () => {
    const { journal } = new TimeSeriesRingBuffer();
    for (const at of [T, T + 5000]) {
      const row = sample(at);
      row.rf = parseRfSignalSnapshot({
        signalXml: "<response><rsrp>--</rsrp></response>",
        plmnXml: "<response><Rat>7</Rat></response>",
        secCellXml: "<response><nrseccell_list>650000,N78,100MHz,211,-93dBm,-10dB,-70dBm,8dB;</nrseccell_list></response>",
      });
      journal.telemetry(row);
    }
    const day = journal.days(T + 5000)[0]!;
    assert.equal(day.signal?.modeMs, undefined);
    assert.deepEqual(day.carriers?.map(c => [c.name, c.rsrp?.count]), [["NR", 2]]);
  });

  it("recognizes an LTE anchor and counts the first NR leg once even if one signal is missing", () => {
    for (const missing of ["LTE", "NR"]) {
      const { journal } = new TimeSeriesRingBuffer();
      for (const at of [T, T + 5000]) {
        const row = sample(at);
        row.rf = parseRfSignalSnapshot({
          signalXml: "<response><bandInfo>B1</bandInfo><pci>142</pci><earfcn>DL:300</earfcn>" +
            "<band>20MHz@300(B1) + 100MHz@650000(N78)</band><rsrp>" + (missing === "LTE" ? "--" : "-87dBm") + "</rsrp><rsrq>-10dB</rsrq></response>",
          plmnXml: "<response><Rat>7</Rat></response>",
          secCellXml: "<response><nrseccell_list>650000,N78,100MHz,211," + (missing === "NR" ? "--" : "-93dBm") + ",-10dB,-70dBm,8dB;</nrseccell_list></response>",
        });
        journal.telemetry(row);
      }
      const day = journal.days(T + 5000)[0]!;
      assert.deepEqual(day.signal?.modeMs, { NSA: 5000 });
      assert.deepEqual(day.carriers?.map(c => c.name), ["LTE", "NR"]);
      assert.equal(day.carriers?.[1]?.rsrp?.count, missing === "NR" ? undefined : 2);
      assert.equal(day.carriers?.[1]?.rsrq?.count, 2);
    }
  });

  for (const banner of ["", "<band>20MHz@300(B1)</band>"]) for (const fallback of [false, true]) {
    it(`distinguishes missing NSA cell information from LTE fallback (${banner ? "LTE banner" : "no banner"}, fallback ${fallback})`, () => {
      const { journal } = new TimeSeriesRingBuffer();
      for (const i of [0, 1, 2]) {
        const row = sample(T + i * 5000);
        const nr = i === 1 ? "" : "650000,N78,100MHz,211,-91dBm,-10dB,-70dBm,8dB;";
        row.rf = parseRfSignalSnapshot({
          signalXml: "<response><bandInfo>B1</bandInfo><pci>142</pci><earfcn>DL:300</earfcn><rsrp>-87dBm</rsrp>" +
            banner + (i === 1 && fallback ? "" : "<nrrsrp>-91dBm</nrrsrp>") + "</response>",
          plmnXml: "<response><Rat>7</Rat></response>",
          secCellXml: `<response><nrseccell_list>${nr}</nrseccell_list></response>`,
        });
        journal.telemetry(row);
      }
      const day = journal.days(T + 10000)[0]!;
      assert.equal(day.cells?.switches, fallback ? 2 : 0);
      assert.equal(day.cells?.combinations.length, fallback ? 2 : 1);
      assert.equal(!!day.cells?.truncated, !fallback);
      assert.equal(day.signal?.modeMs?.NSA, fallback ? 5000 : 10000);
      assert.equal(day.signal?.carrierMs?.[1], fallback ? 5000 : undefined);
      assert.equal(day.signal?.carrierMs?.[2], 5000);
    });
  }

  for (const extra of ["<nrsinr>8dB</nrsinr>", "<nrrsrq>-10dB</nrrsrq>"]) {
    it(`does not lose an NR leg represented by ${extra} when RSRP is absent`, () => {
      const { journal } = new TimeSeriesRingBuffer();
      for (const i of [0, 1, 2]) {
        const reading = sample(T + i * 5000);
        const nr = i === 1 ? "" : "650000,N78,100MHz,211,-91dBm,-10dB,-70dBm,8dB;";
        reading.rf = parseRfSignalSnapshot({
          signalXml: "<response><bandInfo>B1</bandInfo><pci>142</pci><earfcn>DL:300</earfcn><rsrp>-87dBm</rsrp><nrrsrp>--</nrrsrp>" + extra + "</response>",
          plmnXml: "<response><Rat>7</Rat></response>",
          secCellXml: `<response><nrseccell_list>${nr}</nrseccell_list></response>`,
        });
        journal.telemetry(reading);
      }
      const day = journal.days(T + 10000)[0]!;
      assert.equal(day.cells?.switches, 0);
      assert.equal(day.cells?.truncated, true);
      assert.deepEqual(day.signal?.modeMs, { NSA: 10000 });
      assert.deepEqual(day.signal?.carrierMs, { 2: 5000 });
    });
  }

  for (const standalone of [true, false]) for (const full of [true, false]) {
    it(`counts ${standalone ? "SA" : "LTE"} secondaries even when the primary banner is ${full ? "complete" : "partial"}`, () => {
      const { journal } = new TimeSeriesRingBuffer();
      const pcc = standalone ? "100MHz@650000(N78)" : "20MHz@300(B1)";
      const secondary = standalone ? "20MHz@155000(N28)" : "20MHz@1850(B3)";
      const tag = standalone ? "nrseccell_list" : "lteseccell_list";
      for (const at of [T, T + 5000]) {
        const reading = sample(at);
        reading.rf = parseRfSignalSnapshot({
          signalXml: `<response><pci>142</pci><band>${pcc}${full ? " + " + secondary : ""}</band></response>`,
          plmnXml: "<response><Rat>7</Rat></response>",
          secCellXml: `<response><${tag}>${standalone ? "155000,N28" : "1850,B3"},20MHz,211,-91dBm,-10dB,-70dBm,8dB;</${tag}></response>`,
        });
        journal.telemetry(reading);
      }
      const day = journal.days(T + 5000)[0]!;
      assert.deepEqual(day.signal?.modeMs, { [standalone ? "SA" : "LTE"]: 5000 });
      assert.deepEqual(day.signal?.carrierMs, { 2: 5000 });
      assert.equal(day.cells?.combinations[0]?.ms, 5000);
    });
  }

  for (const mode of ["WCDMA", "SA", null]) {
    it(`does not treat a generic RSSI as a separate LTE carrier (${mode ?? "unknown"})`, () => {
      const { journal } = new TimeSeriesRingBuffer();
      const primary = mode === "SA" ? "<bandInfo>N78</bandInfo><pci>142</pci><nrearfcn>640000</nrearfcn>" :
        mode === "WCDMA" ? "<rscp>-78dBm</rscp><ecio>-6dB</ecio><sc>128</sc>" : "";
      for (const at of [T, T + 5000]) {
        const reading = sample(at);
        reading.rf = parseRfSignalSnapshot({
          signalXml: `<response>${primary}<rssi>-70dBm</rssi></response>`,
          plmnXml: `<response><Rat>${mode === "SA" ? 11 : 2}</Rat></response>`,
          secCellXml: mode === "SA" ? "<response><nrseccell_list>650000,N78,100MHz,211,-93dBm,-10dB,-70dBm,8dB;</nrseccell_list></response>" : "",
        });
        journal.telemetry(reading);
      }
      const day = journal.days(T + 5000)[0]!;
      assert.deepEqual(day.signal?.modeMs, mode ? { [mode]: 5000 } : undefined);
      assert.ok(!day.carriers?.some(c => c.name === "LTE"));
      if (mode === "SA") {
        assert.deepEqual(day.signal?.carrierMs, { 2: 5000 });
        assert.equal(day.cells?.combinations[0]?.ms, 5000);
        assert.equal(day.carriers?.[0]?.name, "NR SCC 1");
      }
    });
  }

  for (const mode of ["LTE", "SA"]) {
    it(`keeps ${mode} duration separate from an unknown carrier count`, () => {
      const { journal } = new TimeSeriesRingBuffer();
      const { telemetry } = parseFiberhomeTelemetry({ WorkMode: mode, RxSpeed: "0" });
      for (const at of [T, T + 5000]) {
        const reading = driverTelemetrySnapshot(telemetry, at);
        assert.equal(reading.rf.caComponentCount, 0);
        journal.telemetry(reading);
      }
      const day = journal.days(T + 5000)[0]!;
      assert.deepEqual(day.signal?.modeMs, { [mode]: 5000 });
      assert.equal(day.signal?.carrierMs, undefined);
    });
  }

  it("records only known carrier fields, RAT and carrier durations, unique neighbours and cell switches", () => {
    const { journal } = new TimeSeriesRingBuffer();
    for (const [i, pci] of [211, 211, 142].entries()) {
      const row = sample(T + 5000 * i);
      const carrier = { rat: "NR" as const, band: "N78", arfcn: 650000, pci: 142, rsrpDbm: -86, rsrqDb: -6, sinrDb: 18, rssiDbm: null, bandwidthMhz: 80 };
      Object.assign(row.rf, { ratCode: "NSA", nrRsrpDbm: -86, pci, nrScc: [carrier], caComponentCount: 2 });
      journal.telemetry(row);
      journal.neighbors(driverNeighbourSnapshot([{ ...carrier, band: 78 }], row.capturedAtMs));
    }
    const row = journal.days(T)[0]!;
    assert.equal(row.signal?.modeMs?.NSA, 10000);
    assert.equal(row.signal?.carrierMs?.[2], 10000);
    assert.equal(row.cells?.switches, 1);
    assert.equal(row.cells?.combinations.length, 2);
    assert.equal(row.cells?.combinations[0]?.samples, 2);
    assert.equal(row.cells?.neighbors.length, 1);
    assert.equal(row.carriers?.[0]?.rssi?.min, -70);
    assert.equal(row.carriers?.[1]?.rsrq?.max, -6);
    assert.equal(row.carriers?.[1]?.rssi, undefined);
    assert.doesNotMatch(JSON.stringify(journal.hours(T)), /650000/);
  });

  it("distinguishes Deco 6 GHz clients from Wi-Fi clients with no reported band", () => {
    const ring = new TimeSeriesRingBuffer();
    const snapshot = driverTopologySnapshot(parseDecoHosts({ client_list: [
      { mac: "02-00-5E-10-00-01", online: true, wire_type: "wireless", connection_type: "band6" },
      { mac: "02-00-5E-10-00-02", online: true, wire_type: "wireless" },
      { mac: "02-00-5E-10-00-03", online: true, wire_type: "wired", connection_type: "band6" },
    ] }));
    ring.journal.topology({ ...snapshot, capturedAtMs: T });
    const data = buildYearReport({ days: ring.journal.days(T), hours: [], now: T, policy: ring.policy, since: null, current: null });
    assert.deepEqual(data.devices?.media, { "6g": 1, other: 1, wired: 1, "2.4g": 0, "5g": 0 });
  });

  it("distinguishes missing device identifiers from an observed empty network", () => {
    for (const mac of ["", "invalid", "00:00:00:00:00:00", "01:00:5E:00:53:01"]) {
      const ring = new TimeSeriesRingBuffer();
      const report = (now: number) => buildYearReport({ days: ring.journal.days(now), hours: [], now, policy: ring.policy, since: null, current: null });
      ring.journal.topology(hosts(T, []));
      assert.equal(report(T).devices?.distinct, 0);
      ring.journal.topology(hosts(T + 5000, [[mac, "Example client", "UNKNOWN"]]));
      const one = report(T + 5000).devices;
      assert.equal(one?.peak, 1);
      assert.equal(one?.distinct, null);
      assert.equal(one?.truncated, true);
      ring.journal.topology(hosts(T + 10_000, [desk]));
      const mixed = report(T + 10_000).devices;
      assert.equal(mixed?.distinct, 1);
      assert.equal(mixed?.truncated, true);
    }
  });

  it("keeps DHCP leases out of online counts and does not bridge real connections through them", () => {
    const ring = new TimeSeriesRingBuffer();
    const leases = (at: number) => ({ ...hosts(at, [desk]), source: "dhcp-leases" as const });
    const report = (now: number) => buildYearReport({ days: ring.journal.days(now), hours: [], policy: ring.policy, now, since: null, current: null });
    ring.journal.topology(leases(T));
    ring.journal.topology(leases(T + 60_000));
    assert.equal(report(T + 60_000).devices, null);
    ring.journal.topology(hosts(T + 90_000, [desk]));
    ring.journal.topology(leases(T + 105_000));
    ring.journal.topology(hosts(T + 120_000, [desk]));
    ring.journal.topology(hosts(T + 150_000, [desk]));
    ring.journal.topology(hosts(T + 180_000, []));
    const data = report(T + 180_000);
    assert.equal(data.devices?.average, 0.75);
    assert.equal(data.devices?.top[0]?.onlineMs, 30_000);
  });

  it("deduplicates devices by MAC and counts only adjacent, active observations, with a bounded daily list", () => {
    const { journal } = new TimeSeriesRingBuffer();
    journal.topology(hosts(T, [desk, desk, radio]));
    journal.topology(hosts(T + 30_000, [desk, [...radio, false]]));
    journal.topology(hosts(T + HOUR, [desk]));
    const one = journal.days(T + HOUR)[0]!;
    assert.equal(one.devices?.peak, 2);
    assert.equal(one.devices?.at, T);
    assert.equal(one.clients?.length, 2);
    assert.equal(one.clients?.[0]?.onlineMs, 30_000);
    assert.equal(one.clients?.[1]?.onlineMs, 0);
    assert.equal(one.clients?.[0]?.medium, "wired");
    assert.equal(one.clients?.[1]?.medium, "5g");
    assert.doesNotMatch(JSON.stringify(journal.hours(T)), /Example desk|192\.0\.2|02:00:5E/);
    const many = Array.from({ length: 170 }, (_, i): typeof desk => [`02:00:5E:10:01:${i.toString(16).padStart(2, "0")}`, "Screen", "WIFI_2_4G"]);
    journal.topology(hosts(T + HOUR + 10000, many));
    assert.equal(one.clients?.length, 128);
    assert.equal(one.clientsTruncated, true);
    assert.equal(one.devices?.peak, 170);
  });

  it("drops observations from the abandoned clock after a confirmed step back", () => {
    const ring = new TimeSeriesRingBuffer();
    const later = T + 2 * DAY;
    ring.recordTelemetry(measured(T - DAY, 10n, 10n));
    ring.recordTelemetry(measured(later, 50n, 10n));
    ring.journal.topology(hosts(later, [desk]));
    ring.journal.event("received", later);
    for (let i = 0; i < 3; i++) ring.recordTelemetry(measured(T + 5000 * i, 100n, 10n));
    const days = ring.journal.days(T + 10_000);
    assert.equal(days.length, 2);
    assert.ok(days.every(row => row.first <= T + 10_000));
    assert.ok(ring.journal.hours(T + 10_000).every(row => row.last <= T + 10_000));
    assert.doesNotMatch(JSON.stringify(ring.journal.snapshot(T + 10_000)), /Example desk|received/);
    ring.recordTelemetry(measured(T + 15_000, 110n, 12n));
    assert.equal(ring.journal.days(T + 15_000).at(-1)?.traffic?.bytes, 12);
  });

  it("counts affected device and cell periods even when a scan found no clients or cells", async () => {
    const ring = new TimeSeriesRingBuffer();
    ring.journal.topology(hosts(T, []));
    ring.journal.neighbors(driverNeighbourSnapshot([], T));
    const change = await ring.review(historyPreset("compact"), [], T + 80 * DAY);
    assert.equal(change.devicePeriods, 2);
    assert.equal(change.cellPeriods, 1);
    assert.equal(change.devices, 0);
    assert.equal(change.cells, 0);
  });

  it("retains devices and cells on their own schedules and erases whole categories on request", () => {
    const ring = new TimeSeriesRingBuffer();
    const t = T + 100 * DAY;
    ring.recordTelemetry(measured(T, 42n, 3n));
    ring.journal.topology(hosts(T, [desk]));
    ring.journal.event("received", T, 2);
    ring.journal.event("reads", T, 1);
    const policy = historyPreset("standard");
    policy.deviceMonths = 1;
    policy.cellMonths = 1;
    ring.configure(policy, t);
    const day = ring.journal.days(t)[0]!;
    assert.ok(day.traffic);
    assert.equal(day.cells, undefined);
    assert.equal(day.clients, undefined);
    assert.equal(day.devices, undefined);
    assert.equal(ring.journal.hours(t)[0]?.devices, undefined);
    policy.categories.messages = false;
    ring.configure(policy, t);
    ring.journal.event("received", t, 3);
    assert.equal(day.messages?.received, 2);
    assert.equal(ring.journal.days(t).length, 1);
    ring.configure(policy, t, ["messages", "traffic", "signal"]);
    assert.equal(day.messages, undefined);
    assert.equal(day.cycles, undefined);
    assert.equal(day.signal, undefined);
    assert.equal(day.carriers, undefined);
    assert.equal(day.service?.reads, 1);
    assert.doesNotMatch(JSON.stringify(day), /Example desk|02:00:5E|B1@300/);
  });

  it("leaves WAN duration unknown while only a serving cell is reported", () => {
    const { journal } = new TimeSeriesRingBuffer();
    const row = sample(T + 5000);
    row.device.connectionInferred = true;
    for (const reading of [sample(T), row, sample(T + 10000)]) journal.telemetry(reading);
    const day = journal.days(T + 10000)[0]!;
    assert.equal(day.connection?.statusReads, 2);
    assert.equal(day.connection?.onlineMs, undefined);
    assert.equal(day.signal?.modeMs?.LTE, 10000);
  });

  it("keeps a running outage, throughput, topology and heartbeat across unrelated retention edits", () => {
    const ring = new TimeSeriesRingBuffer();
    const j = ring.journal;
    for (const ms of [0, 5_000, 10_000, 15_000, 20_000]) {
      const row = measured(T + ms, BigInt(ms), 0n);
      row.device.connectionStatus = !ms || ms === 20_000 ? "901" : "902";
      j.telemetry(row);
      j.tick(T + ms);
      j.topology(hosts(T + ms, [desk]));
      if (ms === 5000 || ms === 10_000) {
        const policy = ring.policy;
        if (ms === 5000) policy.fineHours = 12;
        else policy.categories.messages = false;
        ring.configure(policy, T + ms);
      }
    }
    const day = j.days(T + 20_000)[0]!;
    assert.deepEqual(day.outages, [{ at: T + 5000, durationMs: 15_000, complete: true }]);
    assert.deepEqual([day.connection?.onlineMs, day.connection?.offlineMs], [5000, 15_000]);
    for (const value of [day.traffic?.bytes, day.traffic?.measuredMs, day.router?.observedMs, day.signal?.modeMs?.LTE,
      day.clients?.[0]?.onlineMs, day.service?.upMs]) assert.equal(value, 20_000);
  });

  it("breaks just the disabled streams, even if they are re-enabled before the next poll", () => {
    for (const withPoll of [true, false]) {
      const ring = new TimeSeriesRingBuffer();
      const j = ring.journal;
      const observe = (ms: number) => {
        const row = measured(T + ms, BigInt(ms), 0n);
        if (ms >= 15_000) row.device.connectionStatus = "902";
        j.telemetry(row);
        j.tick(T + ms);
        j.topology(hosts(T + ms, [desk]));
      };
      observe(0);
      observe(5000);
      const old = ring.policy, off = ring.policy;
      Object.assign(off.categories, { connection: false, devices: false, traffic: false, service: false, router: false, cells: false });
      ring.configure(off, T + 6000);
      if (withPoll) observe(10_000);
      ring.configure(old, T + 12_000);
      observe(15_000);
      observe(20_000);
      const day = j.days(T + 20_000)[0]!;
      assert.equal(day.signal?.modeMs?.LTE, 20_000);
      assert.equal(day.connection?.drops, undefined);
      assert.deepEqual([day.connection?.onlineMs, day.connection?.offlineMs], [5000, 5000]);
      for (const value of [day.traffic?.bytes, day.traffic?.measuredMs, day.router?.observedMs, day.service?.upMs,
        day.clients?.[0]?.onlineMs, day.cells?.combinations[0]?.ms]) assert.equal(value, 10_000);
    }
  });

  it("separates uptime from WAN connectivity and keeps an ongoing outage incomplete across missing polls", () => {
    const { journal } = new TimeSeriesRingBuffer();
    for (const ms of [0, 5_000, 10_000, HOUR, HOUR + 5_000]) {
      const row = sample(T + ms, null);
      row.device.connectionStatus = ms === 5000 || ms === 10000 ? "902" : "";
      if (ms === 0) row.device.connectionStatus = "901";
      journal.telemetry(row);
    }
    const day = journal.days(T + HOUR + 5000)[0]!;
    assert.equal(day.router?.observedMs, 15000);
    assert.equal(day.connection?.onlineMs, 5000);
    assert.equal(day.connection?.offlineMs, 5000);
    assert.deepEqual(day.outages, [{ at: T + 5000, durationMs: 5000, complete: false }]);
    assert.equal(day.traffic, undefined);
  });

  it("refuses a session counter across reconnection, and records an actual zero separately from no reading", () => {
    const ring = new TimeSeriesRingBuffer();
    for (const [i, age] of [100, 1, 6].entries()) {
      ring.recordTelemetry(sample(T + i * 5000, { downloadBytesPerSec: 0, sessionDownloadBytes: 100n + BigInt(i), sessionUploadBytes: 87n, sessionSeconds: age }));
    }
    const day = ring.journal.days(T + 10000)[0]!;
    assert.equal(day.traffic?.down, 1);
    assert.equal(day.traffic?.up, 0);
    assert.equal(day.traffic?.measuredMs, 5000);
    assert.equal(day.traffic?.dl?.sum, 0);
    assert.equal(day.traffic?.ul, undefined);
    assert.equal(day.traffic?.resets, 1);
  });

  it("never revives a deleted category on a later save or lengthening, including secondary-cell statistics", async () => {
    const ring = new TimeSeriesRingBuffer();
    const t = T + 50 * DAY;
    const store = new EncryptedTimeSeriesStore({ filePath: path.join(tempDir("fengsui-trim-"), "timeseries.json"),
      cipher: new StorageCipher("synthetic-history"), compression: gzipTimeSeries });
    ring.journal.topology(hosts(T, [desk]));
    ring.recordTelemetry(measured(T, 900n, 123n));
    await store.saveSeries(ring, T);
    const policy = ring.policy;
    policy.deviceMonths = 1;
    policy.cellMonths = 1;
    policy.categories.signal = false;
    ring.configure(policy, t, ["signal"]);
    await store.saveSeries(ring, t);
    const copy = new TimeSeriesRingBuffer();
    store.restoreSeries(copy, null);
    copy.configure(historyPreset("detailed"), t);
    const day = copy.journal.days(t)[0]!;
    assert.equal(day.devices, undefined);
    assert.equal(day.signal, undefined);
    assert.equal(day.cells, undefined);
    assert.equal(day.carriers, undefined);
    assert.ok(day.traffic);
    assert.equal(copy.toSnapshot(t).daySlots![0]!.lteRsrp.count, 0);
  });

  it("stores journal rows beside the curves, including hours with only local activity", async () => {
    const dir = tempDir("fengsui-journal-");
    const filePath = path.join(dir, "timeseries.json");
    const cipher = new StorageCipher("synthetic-history");
    const open = () => new EncryptedTimeSeriesStore({ filePath, cipher, compression: gzipTimeSeries });
    const ring = new TimeSeriesRingBuffer();
    ring.journal.event("alerts", T);
    ring.journal.event("sent", T);
    ring.journal.event("telegram", T);
    ring.journal.tick(T);
    ring.journal.tick(T + 30_000);
    ring.recordTelemetry(measured(T + HOUR, 42n, 1n));
    ring.journal.topology(hosts(T + HOUR, [desk]));
    const now = T + HOUR;
    await open().saveSeries(ring, now);
    const copy = new TimeSeriesRingBuffer();
    const store = open();
    store.restoreSeries(copy, null);
    assert.deepEqual(copy.journal.days(now), ring.journal.days(now));
    assert.equal(copy.journal.hours(now)[0]?.service?.upMs, 30_000);
    assert.equal(copy.journal.hours(now)[0]?.messages?.sent, 1);
    const files = fs.readdirSync(dir);
    assert.ok(files.every(f => !fs.readFileSync(path.join(dir, f), "utf8").includes("Example desk")));
    await store.saveSeries(copy, now);
    assert.deepEqual(fs.readdirSync(dir).sort(), files.sort());
    const embedded = new TimeSeriesRingBuffer();
    embedded.restoreSnapshot(JSON.parse(JSON.stringify(ring.toSnapshot(now))));
    assert.deepEqual(embedded.journal.days(now), ring.journal.days(now));
    const compact = historyPreset("compact");
    ring.configure(compact, now + 2 * 366 * DAY);
    assert.equal(ring.journal.days(now + 2 * 366 * DAY).length, 0);
  });
});
