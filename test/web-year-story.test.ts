import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type HistoryDay, calendarDate, track } from "../src/history-period.ts";
import { historyPreset } from "../src/history-retention.ts";
import { type YearReport, buildYearReport } from "../src/year-report.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { hourSlots, annualGrid, chartOf, curveOf, curveStory, dateCounts, momentRange, onlyCurve, shownMonth, shownYear, typedDay, yearHighlights } from "../web/src/core/year-highlights.ts";
import { reportSeason, yearTemplatePicker } from "../web/src/core/year-season.ts";

function row(day: number, hour: number, bytes: number | null): HistoryDay {
  const d = new Date(2026, 8, day, hour), at = d.getTime();
  return { epochMs: at, first: at, last: at + 5000, date: calendarDate(d), hour,
    traffic: { bytes, down: bytes, up: null, measuredMs: 5000, resets: 0 } };
}
const report = (days: HistoryDay[], hours: HistoryDay[] = []) => buildYearReport({
  // Every hourly reading contributes to the observation interval of its day.
  days: days.map(day => ({ ...day, last: Math.max(day.last, ...hours.filter(h => h.date === day.date).map(h => h.last)) })),
  hours, now: new Date(2026, 11, 25).getTime(), since: null, current: null, policy: historyPreset("standard"),
});

describe("annual report templates", () => {
  const decks = [{ year: 2030 }, { year: 2026 }, { year: 2028 }];
  it("uses an exact template before any saved fallback and never uses a future design", () => {
    const store = { getItem: () => "2026", setItem: () => assert.fail() };
    const choose = yearTemplatePicker(decks, store, () => assert.fail());
    assert.equal(choose(2025), undefined);
    assert.equal(choose(2028)?.year, 2028);
    assert.equal(choose(2027)?.year, 2026);
    assert.equal(yearTemplatePicker([], store)(2038), undefined);
  });

  it("draws from all earlier designs and remembers that one choice across visits to an edition", () => {
    const values = new Map<string, string>();
    const store = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) };
    const outcomes = new Set<number>();
    for (const draw of [0, 0.99999]) {
      values.clear();
      let calls = 0;
      const choose = yearTemplatePicker(decks, store, () => { calls++; return draw; });
      const selected = choose(2029)!;
      assert.equal(choose(2029), selected);
      assert.equal(yearTemplatePicker([...decks].reverse(), store, () => assert.fail())(2029)?.year, selected.year);
      assert.equal(calls, 1);
      assert.equal(values.size, 1);
      assert.deepEqual([...values.values()], [String(selected.year)]);
      outcomes.add(selected.year);
      assert.equal(yearTemplatePicker([...decks, { year: 2029 }], store)(2029)?.year, 2029);
    }
    assert.deepEqual(outcomes, new Set([2026, 2028]));
  });

  it("discards stale or future choices and stays consistent when local preferences are unavailable", () => {
    for (const remembered of ["2030", "bogus", "2024"]) {
      const storage = { getItem: () => remembered, setItem: () => { throw new Error("quota"); } };
      const choose = yearTemplatePicker(decks, storage);
      assert.equal(choose(2027)?.year, 2026);
    }
    const blocked = () => { throw new Error("no storage"); };
    let calls = 0;
    const choose = yearTemplatePicker(decks, { getItem: blocked, setItem: blocked }, () => calls++ / 2);
    assert.equal(choose(2029), choose(2029));
    assert.equal(calls, 1);
    assert.ok(choose(2031));
    assert.equal(calls, 2);
  });
});

describe("annual story highlights", () => {
  it("gives the months and the year as they are shown: the router's count where it stands for a month, FengSui's own elsewhere", () => {
    const at = new Date(2026, 8, 30, 23).getTime();
    // FengSui measured 300 bytes of September in an hour. The router, which it saw clear its counter at the start of the month, counted 5000
    const first = new Date(2026, 8, 1).getTime();
    const cleared = ([[first - 3000, "2026-08-01", "90000"], [first + 2000, "2026-09-01", "1"]] as const).map(([at, start, bytes]): HistoryDay =>
      ({ epochMs: at, date: calendarDate(new Date(at)), hour: 0, first: at, last: at, cycles: [{ at, start, bytes, over: null, limit: null, cleared: null }] }));
    const september: HistoryDay = { ...row(30, 23, 300), traffic: { bytes: 300, down: 200, up: 100, measuredMs: 3_600_000, resets: 0 },
      cycles: [{ at, start: "2026-09-01", bytes: "5000", downloadBytes: "4000", uploadBytes: "1000", over: null, limit: null, cleared: null }] };
    const october: HistoryDay = { ...row(40, 9, 50), traffic: { bytes: 50, down: 30, up: 20, measuredMs: 5000, resets: 0 } };
    const u = report([...cleared, september, october]).traffic!;
    assert.deepEqual(u.months.slice(8, 10).map(shownMonth).map(m => [m.bytes, m.down, m.up]), [[5000, 4000, 1000], [50, 30, 20]]);
    assert.equal(shownMonth(u.months[9]!), u.months[9], "a month of FengSui's own is itself");
    assert.equal(shownMonth(u.months[8]!).measuredMs, 3_600_000, "how long FengSui measured stays with the month");
    assert.deepEqual(shownYear(u), { bytes: 5050, down: 4030, up: 1020 });
    assert.equal(shownYear(u), u.shown);
    const own = report([october]).traffic!;
    assert.equal(shownYear(own), own.total);
    // A year that shows a router's count still tells its story from what FengSui measured
    assert.equal(u.total.bytes, 350);
  });

  it("uses the same edition from December 1 through January 31, only", () => {
    for (const month of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      assert.equal(reportSeason(new Date(2026, month, 1).getTime()), null);
    }
    const start = new Date(2026, 11, 1).getTime(), end = new Date(2027, 1, 1).getTime();
    assert.equal(reportSeason(start - 1), null);
    assert.equal(reportSeason(start), 2026);
    assert.equal(reportSeason(end - 1), 2026);
    assert.equal(reportSeason(end), null);
  });

  it("sums bytes in each clock hour and counts only dates with a measured daily total", () => {
    const days = [row(1, 0, 3), row(2, 0, 5), row(3, 0, null), row(4, 0, 0)];
    const snapshot = report(days, [row(1, 0, 1), row(2, 0, 1), row(2, 23, 4), row(1, 23, 2), row(4, 0, 0)]);
    const facts = yearHighlights(snapshot);
    assert.equal(facts.hours[0], 2);
    assert.equal(facts.hours[1], null);
    assert.equal(facts.peakHour, 23);
    assert.equal(facts.hours[23], 6);
    assert.equal(facts.dayRatio, 5 / (8 / 3));
    assert.equal(facts.hourlyDays, 3);
    assert.deepEqual(facts.measured, { days: 3, first: "2026-09-01", last: "2026-09-04" });
    assert.deepEqual(facts.scenes, ["usage", "day", "night", "end"]);
  });

  it("keeps measured zero distinct from no data, and no data distinct from a full year", () => {
    const facts = yearHighlights(report([row(1, 0, 0)], [row(1, 6, 0)]));
    assert.equal(facts.hours[6], 0);
    assert.equal(facts.peakHour, null);
    assert.equal(facts.dayRatio, null);
    assert.deepEqual(facts.scenes, ["usage", "end"]);
    const empty = yearHighlights(report([]));
    assert.equal(empty.fiveG, null);
    assert.equal(empty.wan, null);
    assert.equal(empty.measured, null);
    assert.deepEqual(empty.scenes, ["end"]);
  });

  it("shows a speed chapter independently of bytes and averages the samples including measured zero", () => {
    const a = row(1, 0, null), b = row(2, 0, null);
    a.traffic!.dl = track(track(undefined, 0, a.first), 20, a.first + 1);
    b.traffic!.dl = track(undefined, 100, b.first);
    a.traffic!.ul = track(undefined, 0, a.first);
    const f = yearHighlights(report([a, b], [a]));
    assert.deepEqual(f.scenes, ["speed", "end"]);
    assert.equal(f.hourlyDays, 0);
    assert.equal(f.measured, null);
    assert.deepEqual(f.download, { mean: 40, peak: 100, when: { at: b.first } });
    assert.deepEqual(f.upload, { mean: 0, peak: 0, when: { at: a.first } });
  });

  it("retains upload-only records without inventing a download, and limits hourly coverage to measured days", () => {
    const a = row(1, 0, 7), b = row(2, 0, 2), c = row(3, 0, 0);
    a.traffic!.ul = track(undefined, 12, a.first);
    const f = yearHighlights(report([a, b, c], [c, row(2, 0, null)]));
    assert.deepEqual(f.scenes, ["usage", "day", "speed", "end"]);
    assert.equal(f.measured?.days, 3);
    assert.equal(f.hourlyDays, 1);
    assert.equal(f.download, null);
    assert.equal(f.upload?.peak, 12);
  });

  it("uses known connection and serving-mode durations independently of the reporting period", () => {
    const partial = { ...row(1, 0, null), signal: { modeMs: { SA: 20, NSA: 10, LTE: 20, WCDMA: 10 } },
      connection: { onlineMs: 15, offlineMs: 5 } };
    const facts = yearHighlights(report([partial]));
    assert.equal(facts.fiveG, .5);
    assert.equal(facts.wan, .75);
    assert.deepEqual(facts.scenes, ["radio", "end"]);
    const offline = yearHighlights(report([{ ...partial, signal: {}, connection: { offlineMs: 5 } }]));
    assert.equal(offline.wan, 0);
    assert.equal(offline.fiveG, null);
  });

  it("avoids guessing device count and serving mode if the router did not supply them", () => {
    const day = { ...row(2, 0, null), devices: { peak: 2, at: 1, samples: 1, sum: 2 }, signal: { modeMs: {} } };
    const snapshot = report([day]);
    assert.equal(snapshot.devices?.distinct, null);
    const facts = yearHighlights(snapshot);
    assert.equal(facts.fiveG, null);
    assert.deepEqual(facts.scenes, ["devices", "end"]);
  });
});

describe("analysis calendar", () => {
  it("accepts typed and pasted dates only within the selected year and handles leap days", () => {
    for (const raw of ["2028-02-29", " 2028/2/29 ", "2028.2.29", "2-29", "2/29", "0229", "20280229", "2028年2月29日", "２月２９日"]) {
      assert.equal(typedDay(raw, 2028), "2028-02-29", raw);
    }
    for (const raw of ["", "2", "2028023", "230", "1/ 31", "2029-01-03", "2028-02-30", "04-31", "0000", "1331", "2028-99-99", "2-4x", "2028-01-02T00:00Z"]) {
      assert.equal(typedDay(raw, 2028), null, raw);
    }
    assert.equal(typedDay("2027年2月29日", 2027), null);
    assert.equal(typedDay("12/31", 2027), "2027-12-31");
  });

  it("leaves unobserved hours blank and keeps both readings at a repeated hour in timestamp order", () => {
    const make = (at: number) => ({ hour: 1, bytes: 42, measuredMs: 2000, down: null, up: null, at, meanBps: null });
    const slots = hourSlots([make(7200000), make(3600000)]);
    assert.equal(slots.length, 25);
    assert.deepEqual(slots.slice(0, 4), [null, make(3600000), make(7200000), null]);
    assert.deepEqual(hourSlots([]), new Array(24).fill(null));
  });

  it("aligns calendar columns to Mondays without local timezone shifts, even in leap years", () => {
    const { rows, columns } = annualGrid(2028);
    assert.equal(rows.length, 366);
    assert.equal(columns, 53);
    assert.deepEqual(rows[0], { date: "2028-01-01", week: 0, weekday: 5 });
    assert.equal(rows[59]!.date, "2028-02-29");
    assert.deepEqual(rows.at(-1), { date: "2028-12-31", week: 52, weekday: 6 });
    assert.equal(annualGrid(2012).columns, 54);
  });
});

describe("dates with only a history curve", () => {
  const start = (day: number, hour = 0) => new Date(2026, 8, day, hour).getTime();
  /** Two days of curve, then statistics from noon on September 3, and one more day after a gap. */
  function upgraded(days = [row(3, 12, 500), row(5, 0, 700)]) {
    const series = new TimeSeriesRingBuffer();
    const sample = (tsMs: number, downloadBps: number, temperatureCelsius: number | null = null) => series.push({ tsMs, downloadBps,
      uploadBps: null, lteRsrpDbm: -100, lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius }, tsMs);
    for (let at = start(1, 10); at < start(1, 12); at += 60_000) sample(at, at === start(1, 11) ? 900 : 100, 40);
    for (let at = start(2, 10); at < start(2, 11); at += 60_000) sample(at, 100);
    for (let at = start(3, 8); at < start(3, 9); at += 60_000) sample(at, 100);
    return buildYearReport({ days, hours: [], now: start(6, 12), since: null, current: null, policy: historyPreset("standard"), curve: series });
  }

  it("separates curve-only dates, dates with statistics and dates with no record", () => {
    const r = upgraded();
    assert.deepEqual(onlyCurve(r), ["2026-09-01", "2026-09-02"]);
    assert.deepEqual(onlyCurve(r, "usage"), ["2026-09-01", "2026-09-02"]);
    assert.deepEqual(onlyCurve(r, "signal"), ["2026-09-01", "2026-09-02", "2026-09-03"]);
    // The 4th and the 6th hold nothing. Days before the first record are not counted as gaps.
    assert.deepEqual(dateCounts(r), { statistics: 2, trend: 2, none: 2, unknown: 0 });
  });

  it("describes the part of each category only the curve covers, with the morning before the statistics", () => {
    const r = upgraded();
    const usage = curveOf(r, "traffic")!;
    assert.deepEqual([usage.first, usage.last, usage.count], ["2026-09-01", "2026-09-03", 3]);
    assert.equal(usage.fromMs, start(1, 10));
    assert.ok(usage.toMs <= start(3, 12));
    assert.equal(curveOf(r, "router")?.count, 1);
    for (const key of ["connection", "devices", "cells", "messages", "service"] as const) assert.equal(curveOf(r, key), null, key);
  });

  it("sums up only the dates without statistics, not the hours before these began", () => {
    const r = upgraded();
    // The morning of September 3 is faster than either date the chapter is about.
    const stat = r.trend!.days.find(d => d.date === "2026-09-03")!.metrics.downloadBps!;
    stat.max = 5000;
    stat.sum = 5000 * stat.count;
    const story = curveStory(r);
    assert.deepEqual(story.dates, ["2026-09-01", "2026-09-02"]);
    const { downloadBps: speed, temperatureCelsius: heat } = story.facts;
    assert.deepEqual([speed?.sum, speed?.count, speed?.max], [179 * 100 + 900, 180, 900]);
    assert.deepEqual([heat?.sum, heat?.count, heat?.max], [120 * 40, 120, 40]);
    assert.equal(story.facts.uploadBps, undefined);
    assert.deepEqual([story.fromMs, story.metric], [start(1, 10), "throughput"]);
    assert.ok(story.toMs <= start(2, 11));
  });

  it("leaves out figures shared with a date that has statistics and picks a chart that has readings", () => {
    const { trend, dates } = upgraded();
    const [day] = trend!.days;
    const shared = { ...day!, date: "2026-09-02", through: "2026-09-03" };
    const story = curveStory({ dates: dates!, trend: { ...trend!, days: [shared] } });
    assert.deepEqual([story.dates, story.facts, story.shared], [["2026-09-02"], {}, []]);
    const { lteRsrpDbm, temperatureCelsius } = day!.metrics;
    assert.equal(chartOf({ temperatureCelsius: temperatureCelsius! }), "temperature");
    assert.equal(chartOf({ temperatureCelsius: temperatureCelsius!, lteRsrpDbm: lteRsrpDbm! }), "signal");
  });

  it("keeps an old bucket mixed with statistics out of the figures, but not its dates", () => {
    const { trend, dates } = upgraded();
    const [day] = trend!.days;
    const shared = { ...day!, date: "2026-09-02", through: "2026-09-03", shared: true as const, hours: null };
    // With nothing else left, the curve alone has no figure of its own.
    const mixed = { dates: dates!, trend: { ...trend!, metrics: {}, days: [shared] } };
    const story = curveStory(mixed);
    assert.deepEqual([story.dates, story.facts, story.shared], [["2026-09-02"], {}, [shared]]);
    assert.deepEqual([story.fromMs, story.toMs, story.metric], [shared.fromMs, shared.toMs, "throughput"]);
    assert.deepEqual([curveOf(mixed, "traffic")?.first, curveOf(mixed, "traffic")?.last], ["2026-09-02", "2026-09-03"]);
    // Next to a clean date, only that one counts.
    const both = curveStory({ dates: dates!, trend: { ...trend!, days: [day!, shared] } });
    assert.deepEqual(both.facts, day!.metrics);
  });

  it("tells the story of an old speed without a volume, a zero or an exact time", () => {
    const f = yearHighlights(upgraded([]));
    assert.deepEqual(f.scenes, ["speed", "curve", "end"]);
    assert.equal(f.measured, null);
    assert.equal(f.upload, null);
    assert.deepEqual(f.hours, new Array(24).fill(null));
    assert.equal(f.download?.peak, 900);
    assert.equal(f.download?.mean, (239 * 100 + 900) / 240);
    const { when } = f.download!;
    assert.ok("from" in when && when.from === start(1, 11) && when.to > when.from);
  });

  it("leaves the exact time of a peak that the statistics measured", () => {
    const day = row(3, 12, 500);
    day.traffic!.dl = track(undefined, 5000, day.first);
    const f = yearHighlights(upgraded([day]));
    assert.deepEqual(f.download?.when, { at: day.first });
    assert.equal(f.download?.peak, 5000);
  });

  it("keeps the dates of an older copy unknown", () => {
    const { trend, dates, ...rest } = upgraded();
    const old: YearReport = rest;
    assert.ok(trend && dates);
    assert.deepEqual(onlyCurve(old), []);
    assert.equal(curveOf(old, "traffic"), null);
    assert.equal(dateCounts(old), null);
    assert.deepEqual(yearHighlights(old).scenes, ["usage", "day", "end"]);
  });

  it("writes a time span with both ends, and to the second when it ends within a minute", () => {
    const from = start(1, 14);
    for (const locale of ["en", "zh-CN"] as const) {
      const minute = momentRange({ from, to: from + 60_000 }, locale);
      assert.match(minute, /00\D+.*01/);
      assert.match(momentRange({ from, to: from + 20_000 }, locale), /00:00\D+.*00:20/);
    }
  });
});
