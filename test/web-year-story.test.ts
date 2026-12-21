import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type HistoryDay, calendarDate, track } from "../src/history-period.ts";
import { historyPreset } from "../src/history-retention.ts";
import { buildYearReport } from "../src/year-report.ts";
import { hourSlots, annualGrid, yearHighlights } from "../web/src/core/year-highlights.ts";
import { reportSeason } from "../web/src/core/year-season.ts";

function row(day: number, hour: number, bytes: number | null): HistoryDay {
  const d = new Date(2026, 8, day, hour), at = d.getTime();
  return { epochMs: at, first: at, last: at + 5000, date: calendarDate(d), hour,
    traffic: { bytes, down: bytes, up: null, measuredMs: 5000, resets: 0 } };
}
const report = (days: HistoryDay[], hours: HistoryDay[] = []) => buildYearReport({
  days, hours, now: new Date(2026, 11, 25).getTime(), since: null, current: null, policy: historyPreset("standard"),
});

describe("annual story highlights", () => {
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
    assert.deepEqual(f.download, { mean: 40, peak: 100, at: b.first });
    assert.deepEqual(f.upload, { mean: 0, peak: 0, at: a.first });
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
