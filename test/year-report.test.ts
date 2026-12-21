import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type HistoryDay, type HistoryPeriod, calendarDate, track } from "../src/history-period.ts";
import { type HistoryCategory, HISTORY_CATEGORIES, historyPreset, HOUR } from "../src/history-retention.ts";
import { buildYearReport } from "../src/year-report.ts";

const t = (m: number, d = 2, h = 9) => new Date(2026, m - 1, d, h).getTime();
const now = t(4, 14, 11) + 35 * 60_000;
const period = (at: number, fields: Partial<HistoryDay>): HistoryDay => ({
  epochMs: at, date: calendarDate(new Date(at)), hour: new Date(at).getHours(), first: at, last: at + 5000, ...fields,
});
const traffic = (bytes: number | null, down: number | null = bytes, up: number | null = null) =>
  ({ bytes, down, up, measuredMs: bytes === null ? 0 : 5000, resets: 0 });
const report = (days: HistoryDay[], hours: HistoryPeriod[] = [], off: HistoryCategory[] = []) => {
  const policy = historyPreset("standard");
  for (const k of off) policy.categories[k] = false;
  return buildYearReport({ days, hours, policy, now, since: t(2), current: null });
};

describe("year in review from local observations", () => {
  it("marks the annual temperature list incomplete only when visible sensors exceed the limit", () => {
    const sensors = Array.from({ length: 12 }, (_, i) => ({ name: `tsens${i}`, temperature: track(undefined, 40 + i, t(1)) }));
    const first = period(t(1), { sensors });
    const extra = period(t(2), { sensors: [{ name: "extra", temperature: track(undefined, 70, t(2)) }] });
    const limited = report([first, extra]);
    assert.equal(limited.router?.sensors.length, 12);
    assert.equal(limited.truncated, true);
    assert.equal(report([first, period(t(2), { sensors })]).truncated, false);
    assert.equal(report([first, extra], [], ["router"]).truncated, false);
    assert.equal(report([first, period(t(5), { sensors: extra.sensors })]).truncated, false);
  });

  it("uses the current local year through generation, never double counts hours and distinguishes missing from measured zero", () => {
    const prev = new Date(2025, 11, 31, 23).getTime();
    const entries = [
      period(prev, { traffic: traffic(40000) }),
      period(t(1,1), { traffic: traffic(90, 81, 9) }),
      period(t(1,2), { traffic: traffic(30, 20, 10) }),
      period(t(2, 7), { traffic: traffic(0, 0, 0) }),
      period(t(4), { traffic: traffic(100, null, null) }),
      period(now + HOUR, { traffic: traffic(90000) }),
    ];
    const data = report(entries, entries);
    assert.equal(data.year, 2026);
    assert.equal(data.fromMs, new Date(2026, 0, 1).getTime());
    assert.equal(data.generatedAtMs, now);
    assert.equal(data.firstDay, "2026-01-01");
    assert.equal(data.coverage.traffic?.days, 4);
    assert.deepEqual(data.traffic?.months.map(m => m.bytes), [120, 0, null, 100]);
    assert.deepEqual(data.traffic?.months.map(m => m.down), [101, 0, null, null]);
    assert.equal(data.traffic?.total.bytes, 220);
    assert.equal(data.traffic?.total.measuredMs, 20000);
    assert.equal(data.traffic?.busiestDay?.date, "2026-04-02");
    assert.equal(data.traffic?.busiestHour?.at, t(4));
    assert.equal(data.traffic?.days.length, 4);
    assert.equal(data.traffic?.days[1]?.hours[0]?.up, 10);
    assert.equal(data.traffic?.favoriteHour?.hour, 9);
    assert.equal(data.traffic?.favoriteHour?.bytes, 220);
    assert.equal(data.traffic?.heatmap[3]?.[9], 190, "Thursday, Monday first");
    assert.equal(data.traffic?.heatmap[6]?.[9], null);
    assert.equal((data.traffic?.weekday.bytes ?? 0) + (data.traffic?.weekend.bytes ?? 0), 220);
    assert.equal(data.traffic?.weekend.bytes, 0);
    assert.equal(data.traffic?.cycles.length, 0);
  });

  it("uses the recorded date across a change of time zone at year end and still excludes future samples", () => {
    const end = new Date(2027, 0, 1).getTime() - 1;
    const at = end + 4 * HOUR, generatedAtMs = at + HOUR;
    const date = "2026-12-31";
    const day = period(at, { date, hour: 0, traffic: traffic(1000), messages: { received: 5 },
      cycles: [{ at, start: null, bytes: "1100", over: null, limit: null }] });
    const future = period(generatedAtMs + 1, { date, messages: { received: 13 } });
    const otherYear = period(end - HOUR, { date: "2027-01-01", messages: { received: 7 } });
    const build = (now: number) => buildYearReport({ days: [day, future, otherYear], hours: [day], policy: historyPreset("standard"),
      now, generatedAtMs, since: null, current: null });
    const last = build(end);
    assert.equal(last.messages?.received, 5);
    assert.equal(last.traffic?.total.bytes, 1000);
    assert.equal(last.traffic?.cycles[0]?.bytes, "1100");
    assert.equal(last.throughMs, end);
    assert.equal(last.traffic?.months.length, 12);
    assert.equal(build(generatedAtMs).messages?.received, 7);
  });

  it("keeps the original calendar date on both hourly highlights across midnight UTC", () => {
    const at = Date.UTC(2025, 11, 31, 17);
    const date = "2026-01-01";
    const slot = period(at, { date, hour: 1, traffic: { ...traffic(5), dl: track(undefined, 20, at) } });
    const data = report([slot], [slot]);
    for (const peak of [data.traffic?.busiestHour, data.traffic?.fastestHour]) {
      assert.deepEqual([peak?.date, peak?.hour, peak?.at], [date, 1, at]);
    }
  });

  it("keeps local hours distinct at a clock change, picks peaks by event time and weights signal averages by samples", () => {
    const at = t(1, 2, 1);
    const first = { ...traffic(5), dl: track(track(undefined, 20, at), 100, at + 5000) };
    const next = { ...traffic(6), dl: track(undefined, 80, at + HOUR) };
    const hours = [period(at, { traffic: first }), period(at + HOUR, { traffic: next, hour: 1 })];
    const lte = track(track(undefined, -100, at), -70, at + 5000);
    const second = track(undefined, -100, t(3));
    const days = [
      period(at, { last: at + HOUR + 5000, traffic: { ...traffic(11), dl: first.dl, byRat: { NSA: 7 } }, signal: { lte, modeMs: { LTE: 20, NSA: 40 }, carrierMs: { 2: 40 } } }),
      period(t(3), { signal: { lte: second, modeMs: { LTE: 20 } }, traffic: { ...traffic(null), dl: next.dl } }),
    ];
    const data = report(days, hours);
    assert.equal(data.traffic?.days[0]?.hours.length, 2);
    assert.equal(data.traffic?.favoriteHour?.bytes, 11);
    assert.equal(data.traffic?.dl?.maxAt, at + 5000);
    assert.equal(data.traffic?.fastestHour?.at, at + HOUR);
    assert.deepEqual(data.signal?.modeMs, { LTE: 40, NSA: 40 });
    assert.equal(data.signal?.carrierMs[2], 40);
    assert.equal(data.signal?.lte?.count, 3);
    assert.equal(data.signal?.lte?.sum, -270);
    assert.equal(data.signal?.lte?.minAt, at);
    assert.equal(data.signal?.lte?.maxAt, at + 5000);
    assert.equal(data.signal?.worstLteDay?.date, "2026-03-02");
    assert.equal(data.signal?.nr, null);
    assert.equal(data.traffic?.byRat?.NSA, 7);
  });

  it("preserves the final reading before resets even with an unchanged or missing cycle start", () => {
    for (const start of [null, "2026-01-01"]) {
      const reading = (at: number, bytes: string) => ({ at, bytes, start, over: null, limit: null });
      const data = report([
        period(t(1,1), { cycles: [reading(t(1,1), "1000"), reading(t(1,1) + 1, "20")] }),
        period(t(1,2), { cycles: [reading(t(1,2), "25")] }),
        period(t(1,3), { cycles: [reading(t(1,3), "2"), reading(t(1,3) + 1, "2000")] }),
      ]);
      assert.deepEqual(data.traffic?.cycles.map(c => c.bytes), ["1000", "25", "2", "2000"]);
    }
  });

  it("distinguishes no scan from no neighbours, and no cell observations from no switches", () => {
    const counts = (cells: HistoryDay["cells"]) => {
      const found = report([period(t(1), { cells })]).cells;
      return [found?.distinct, found?.neighbors, found?.switches];
    };
    const base = { combinations: [], neighbors: [], switches: 0 };
    assert.deepEqual(counts({ ...base, scanned: true }), [null, 0, null]);
    const one = { ...base, combinations: [{ key: "B1@300#10", samples: 1, ms: 0 }] };
    assert.deepEqual(counts(one), [1, null, null]);
    assert.deepEqual(counts({ ...one, compared: true }), [1, null, 0]);
  });

  it("keeps the last cycle counter separate from calendar usage and does not infer a starting month for an unknown cycle", () => {
    const reading = (at: number, n: string, start: string | null) => period(at, { cycles: [{ at, start, bytes: n, over: null, limit: null }] });
    const data = report([reading(t(1), "50", "2025-12-15"), reading(t(1, 4), "75", "2025-12-15"),
      reading(t(3, 5), "100000000000000003", "2026-02-15"), reading(t(4), "10", null)]);
    assert.deepEqual(data.traffic?.cycles.map(c => c.bytes), ["75", "100000000000000003", "10"]);
    assert.equal(data.traffic?.total.bytes, null);
    assert.equal(data.traffic?.busiestDay, null);
    assert.equal(data.traffic?.busiestHour, null);
    assert.equal(data.traffic?.favoriteHour, null);
    assert.equal(data.traffic?.dl, null);
  });

  it("covers a full leap year in a bounded snapshot and counts the most frequent hour by active dates", () => {
    const start = new Date(2024, 0, 1).getTime();
    const at = new Date(2024, 11, 31, 23, 59, 59).getTime();
    const days: HistoryDay[] = [], hours: HistoryPeriod[] = [];
    // A fixed-offset clock here lets the test exercise every slot independent of the test runner's zone.
    for (let d = 0; d < 366; d++) {
      const ms = start + d * 24 * HOUR;
      const date = new Date(Date.UTC(2024, 0, d + 1)).toISOString().slice(0, 10);
      let bytes = 0;
      for (let h = 0; h < 24; h++) {
        const n = h === 2 ? d + 1 : d === 0 && h === 23 ? 1_000_000_000 : 0;
        bytes += n;
        const t = ms + h * HOUR;
        hours.push(period(t, { date, hour: h, epochMs: t, first: t, last: Math.min(at, t + 5000),
          traffic: { ...traffic(n, n, 0), dl: track(undefined, n * 8, t) } }));
      }
      days.push(period(ms, { date, last: Math.min(at, ms + 23 * HOUR + 5000), traffic: traffic(bytes) }));
    }
    const result = buildYearReport({ policy: historyPreset("standard"), now: at, days, hours, since: at + 100, current: null });
    assert.equal(result.coverage.traffic?.days, 366);
    assert.equal(result.traffic?.months[1]?.bytes, (32 + 60) * 29 / 2);
    assert.equal(result.traffic?.favoriteHour?.hour, 2);
    assert.equal(result.traffic?.busiestHour?.hour, 23);
    assert.equal(result.traffic?.days.reduce((n, d) => n + d.hours.length, 0), 8784);
    assert.equal(result.service, null);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 2 * 1024 * 1024);
  });

  it("counts unique devices by MAC and ranks by observed duration without retaining any address", () => {
    const client = { mac: "02:00:5E:10:00:01", name: "Example", first: t(1), last: t(1), onlineMs: 2000, medium: "wired" as const };
    const cells = { combinations: [{ key: "B1@300#211", samples: 2, ms: 9000 }, { key: "N78@650000#142", samples: 3, ms: 4000 }], neighbors: ["B3@1850#142"], switches: 1 };
    const days = [
      period(t(1), { clients: [client], devices: { peak: 2, at: t(1), samples: 2, sum: 3 }, cells }),
      period(t(2), { clients: [{ ...client, name: "Updated", last: t(2), onlineMs: 9000, medium: "5g" },
        { ...client, name: "Second", mac: "00:00:5E:00:53:01", onlineMs: 10000 }],
        clientsTruncated: true, devices: { peak: 5, at: t(2), samples: 1, sum: 5 }, cells }),
    ];
    const data = report(days);
    assert.equal(data.devices?.distinct, 2);
    assert.equal(data.devices?.top[0]?.name, "Updated");
    assert.equal(data.devices?.top[0]?.first, t(1));
    assert.equal(data.devices?.top[0]?.days, 2);
    assert.equal(data.devices?.top[0]?.onlineMs, 11000);
    assert.equal(data.devices?.media.wired, 1);
    assert.equal(data.devices?.media["5g"], 1);
    assert.equal(data.devices?.at, t(2));
    assert.equal(data.devices?.peak, 5);
    assert.equal(data.devices?.truncated, true);
    assert.doesNotMatch(JSON.stringify(data), /00:5E/i);
    assert.equal(data.cells?.top[0]?.key, "B1@300#211");
    assert.equal(data.cells?.top[0]?.samples, 4);
    assert.equal(data.cells?.top[0]?.ms, 18000);
    assert.equal(data.cells?.neighbors, 1);
    assert.equal(data.cells?.switches, 2);
    cells.combinations[0]!.key = "changed";
    assert.equal(data.cells?.top[0]?.key, "B1@300#211");
  });

  it("distinguishes WAN time, observed router time, directory age, daemon runtime and interrupted outages", () => {
    const days = [period(t(1), {
      connection: { statusReads: 12, onlineMs: 5000, offlineMs: 10000, drops: 1, redials: 1, ipChanges: 3 },
      outages: [{ at: t(1), durationMs: 10000, complete: true }],
      router: { observedMs: 15000, cpu: track(undefined, 20, t(1)) },
      sensors: [{ name: "board", temperature: track(undefined, 33, t(1)) }],
      service: { reads: 4, readOK: 2, upMs: 16000, writes: 1, yields: 2, alerts: 4 }, messages: { sent: 2 },
    }), period(t(2), {
      connection: { statusReads: 20, offlineMs: 20000, drops: 2, reboots: 1, heals: 1 },
      outages: [{ at: t(2), durationMs: 20000, complete: false }],
      router: { observedMs: 20000, cpu: track(undefined, 30, t(2)) },
      service: { reads: 10, readOK: 9, telegram: 2 }, messages: { received: 5 },
    })];
    const data = report(days);
    assert.equal(data.connection?.onlineMs, 5000);
    assert.equal(data.connection?.offlineMs, 30000);
    assert.equal(data.connection?.drops, 3);
    assert.equal(data.connection?.mostDrops?.date, "2026-02-02");
    assert.deepEqual(data.connection?.longest, days[1]?.outages?.[0]);
    assert.equal(data.connection?.heals, 1);
    assert.equal(data.router?.observedMs, 35000);
    assert.equal(data.router?.cpu?.sum, 50);
    assert.equal(data.router?.sensors[0]?.temperature.max, 33);
    assert.equal(data.service?.since, t(2));
    assert.equal(data.service?.upMs, 16000);
    assert.equal(data.service?.reads, 14);
    assert.equal(data.service?.readOK, 11);
    assert.equal(data.service?.telegram, 2);
    assert.deepEqual(data.messages, { sent: 2, received: 5 });
  });

  it("separates disabled categories from absent readings and does not reconstruct data from earlier retention", () => {
    const old = period(t(3), { signal: { modeMs: { SA: 10000 } }, traffic: { ...traffic(5), byRat: { SA: 5 } },
      messages: { received: 100 }, cells: { combinations: [{ key: "B1@300#211", samples: 3, ms: 500 }], neighbors: [], switches: 0 } });
    const data = report([old], [old], [...HISTORY_CATEGORIES]);
    for (const k of HISTORY_CATEGORIES) {
      assert.equal(data.enabled[k], false);
      assert.equal(data.coverage[k], undefined);
      assert.equal(data[k], null);
    }
    assert.equal(data.firstDay, null);
    assert.doesNotMatch(JSON.stringify(data), /B1@300|received|SA/);
    const few = report([old], [], ["signal", "messages"]);
    assert.equal(few.enabled.service, true);
    assert.equal(few.traffic?.busiestHour, null);
    assert.equal(few.traffic?.days[0]?.hours.length, 0);
    assert.equal(few.traffic?.byRat, null);
    assert.equal(few.coverage.signal, undefined);
    assert.equal(few.router, null);
    assert.doesNotMatch(JSON.stringify(few), /received|SA/);
  });
});
