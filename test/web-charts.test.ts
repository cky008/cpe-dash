import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  areaPath,
  linearScale,
  monotonePath,
  nearestIndex,
  niceStep,
  niceTicks,
  scaleValues,
  splitByGap,
  tickNumber,
  timeTicks,
} from "../web/src/core/chart.ts";
import { chartTime } from "../web/src/core/format.ts";
import { brushToRange, checkCustomRange, clampBrush, timeseriesQuery } from "../web/src/core/time-range.ts";

describe("web core: chart geometry", () => {
  it("scales, rounds steps and builds covering ticks", () => {
    const t = new Date(2026, 10, 9, 20, 1).getTime();
    assert.equal(chartTime(t, 3_600_000), "20:01");
    assert.equal(chartTime(t, 24 * 3_600_000), "11-09 20:01");
    assert.equal(chartTime(t, 7 * 86_400_000), "11-09");
    assert.equal(chartTime(t, 365 * 86_400_000), "2026-11");
    assert.equal(chartTime(t, 365 * 86_400_000, true), "2026-11-09 20:01");
    const s = linearScale(0, 10, 100, 0);
    assert.equal(s(5), 50);
    assert.equal(linearScale(3, 3, 0, 10)(99), 5);
    assert.equal(niceStep(0.37), 0.5);
    assert.equal(niceStep(23), 25);
    assert.equal(niceStep(70), 100);
    assert.equal(niceStep(-1), 1);
    const { ticks, top } = niceTicks(0, 93, 4);
    assert.deepEqual(ticks, [0, 25, 50, 75, 100]);
    assert.equal(top, 100);
    assert.equal(niceTicks(0, 0).top, 1);
  });

  it("aligns time ticks to local clock steps", () => {
    const from = Date.UTC(2026, 9, 31, 10, 7);
    const ticks = timeTicks(from, from + 3_600_000, 6, () => 0);
    assert.equal(ticks.length, 6);
    assert.equal(ticks[0], Date.UTC(2026, 9, 31, 10, 10));
    assert.equal((ticks[1] ?? 0) - (ticks[0] ?? 0), 10 * 60_000);
    assert.deepEqual(timeTicks(10, 10), []);
    for (const days of [30, 365, 400, 1800, 3660]) {
      const result = timeTicks(0, days * 86_400_000, 6, () => 0);
      assert.ok(result.length >= 2 && result.length <= 6, "long-range ticks must fit the plot");
    }
    // Without an offset function, the browser's own zone: whatever it is, the ticks fall inside the range in order
    const local = timeTicks(from, from + 86_400_000, 6);
    assert.ok(local.length >= 4 && local.every((t, i) => t >= from && t <= from + 86_400_000 && (i === 0 || t > (local[i - 1] ?? 0))));
  });

  it("keeps day ticks on local midnight across a daylight saving change", () => {
    // Dublin: GMT until 01:00 UTC on Sunday 29 March 2026, then IST (UTC+1); getTimezoneOffset() goes from 0 to -60
    const springForward = Date.UTC(2026, 2, 29, 1);
    const dublin = (ms: number): number => (ms < springForward ? 0 : -3_600_000);
    const ticks = timeTicks(Date.UTC(2026, 2, 26, 12), Date.UTC(2026, 3, 2, 12), 7, dublin);
    assert.deepEqual(ticks, [
      Date.UTC(2026, 2, 27),
      Date.UTC(2026, 2, 28),
      Date.UTC(2026, 2, 29),
      // Local midnight from here on is 23:00 UTC the day before
      Date.UTC(2026, 2, 29, 23),
      Date.UTC(2026, 2, 30, 23),
      Date.UTC(2026, 2, 31, 23),
      Date.UTC(2026, 3, 1, 23),
    ]);
    // And back in October: IST until 01:00 UTC on Sunday 25 October, then GMT
    const fallBack = Date.UTC(2026, 9, 25, 1);
    const autumn = (ms: number): number => (ms < fallBack ? -3_600_000 : 0);
    assert.deepEqual(timeTicks(Date.UTC(2026, 9, 23, 12), Date.UTC(2026, 9, 27, 12), 7, autumn), [
      Date.UTC(2026, 9, 23, 23),
      Date.UTC(2026, 9, 24, 23),
      Date.UTC(2026, 9, 26),
      Date.UTC(2026, 9, 27),
    ]);
  });

  it("never repeats or reorders an hourly tick in the hour a clock skips or repeats", () => {
    const fallBack = Date.UTC(2026, 9, 25, 1);
    const autumn = (ms: number): number => (ms < fallBack ? -3_600_000 : 0);
    const ticks = timeTicks(Date.UTC(2026, 9, 24, 20), Date.UTC(2026, 9, 25, 8), 12, autumn);
    for (let i = 1; i < ticks.length; i += 1) assert.ok((ticks[i] ?? 0) > (ticks[i - 1] ?? 0), "strictly increasing");
    const springForward = Date.UTC(2026, 2, 29, 1);
    const spring = (ms: number): number => (ms < springForward ? 0 : -3_600_000);
    const springTicks = timeTicks(Date.UTC(2026, 2, 28, 20), Date.UTC(2026, 2, 29, 8), 12, spring);
    for (let i = 1; i < springTicks.length; i += 1) assert.ok((springTicks[i] ?? 0) > (springTicks[i - 1] ?? 0), "strictly increasing");
  });

  it("splits series at gaps and draws monotone curves that never overshoot", () => {
    const runs = splitByGap([0, 10, 20, 100, 110], (x) => x, 30);
    assert.deepEqual(runs, [[0, 10, 20], [100, 110]]);
    assert.deepEqual(splitByGap([], (x: number) => x, 1), []);
    assert.equal(monotonePath([]), "");
    assert.equal(monotonePath([{ x: 1, y: 2 }]), "M1,2h0.01");
    const pts = [
      { x: 0, y: 100 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
      { x: 30, y: 50 },
      { x: 40, y: 50 },
    ];
    const d = monotonePath(pts);
    const ys = [...d.matchAll(/-?\d+(?:\.\d+)?,(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    assert.ok(ys.every((y) => y >= 0 && y <= 100), d);
    assert.match(areaPath(pts, 100), /L40,100L0,100Z$/);
    // A sharp knee forces the Fritsch–Carlson tangent clamp; the curve must still stay inside its data range
    const knee = [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 2, y: 100 },
      { x: 3, y: 101 },
    ];
    const kneeYs = [...monotonePath(knee).matchAll(/-?\d+(?:\.\d+)?,(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
    assert.ok(kneeYs.every((y) => y >= 0 && y <= 101), monotonePath(knee));
    assert.equal(areaPath([], 0), "");
    assert.equal(nearestIndex([0, 10, 20], 14), 1);
    assert.equal(nearestIndex([0, 10, 20], 16), 2);
    assert.equal(nearestIndex([0, 10, 20], 99), 2);
    assert.equal(nearestIndex([], 1), -1);
  });
});

describe("web core: chart y axis", () => {
  it("scales to the averages, not to the peaks, unless only peaks have data", () => {
    assert.deepEqual(scaleValues([{ values: [20, null, 40] }, { peak: true, values: [900, 35] }]), [20, 40]);
    assert.deepEqual(scaleValues([{ values: [null, Number.NaN] }, { peak: true, values: [900, null] }]), [900]);
    assert.deepEqual(scaleValues([]), []);
  });

  it("writes tick numbers without trailing zeros", () => {
    assert.equal(tickNumber(30), "30");
    assert.equal(tickNumber(2.5), "2.5");
    assert.equal(tickNumber(0.25), "0.25");
    assert.equal(tickNumber(0.1 + 0.2), "0.3");
    assert.equal(tickNumber(-95), "-95");
  });
});

describe("web core: history ranges", () => {
  it("checks custom ranges like the daemon clips them", () => {
    const now = 1_000_000_000_000;
    const hour = 3_600_000;
    assert.deepEqual(checkCustomRange(now - 8760 * hour, now, now), { ok: true, fromMs: now - 8760 * hour, toMs: now });
    assert.deepEqual(checkCustomRange(now - hour, now, now), { ok: true, fromMs: now - hour, toMs: now });
    assert.deepEqual(checkCustomRange(now - 200 * hour, now + hour, now, 168 * hour), { ok: true, fromMs: now - 168 * hour, toMs: now });
    assert.deepEqual(checkCustomRange(null, now, now), { ok: false, reason: "invalid" });
    assert.deepEqual(checkCustomRange(now, now - 1, now), { ok: false, reason: "order" });
    assert.deepEqual(checkCustomRange(now + 1, now + hour, now), { ok: false, reason: "future" });
    assert.deepEqual(checkCustomRange(now - 300 * hour, now - 200 * hour, now, 168 * hour), { ok: false, reason: "too_old" });
    assert.deepEqual(checkCustomRange(now - 10_000, now, now), { ok: false, reason: "too_short" });
  });

  it("keeps the brush in bounds and builds strict integer queries", () => {
    assert.deepEqual(clampBrush({ start: -0.2, end: 0.3 }, 0.05), { start: 0, end: 0.5 });
    assert.deepEqual(clampBrush({ start: 0.9, end: 1.3 }, 0.05), { start: 0.6, end: 1 });
    assert.deepEqual(clampBrush({ start: 0.5, end: 0.5 }, 0.1), { start: 0.5, end: 0.6 });
    assert.deepEqual(brushToRange({ start: 0.25, end: 0.75 }, 0, 4000), { fromMs: 1000, toMs: 3000 });
    assert.equal(timeseriesQuery("6h", null, 360), "preset=6h&maxPoints=360");
    assert.equal(timeseriesQuery("custom", { fromMs: 1.4, toMs: 9.6 }, 5000), "preset=custom&maxPoints=1440&fromMs=1&toMs=10");
  });
});
