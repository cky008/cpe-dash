import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readTimeSeriesArgs, readTimeSeriesQuery } from "../src/control-input.ts";
import {
  DAY, HOUR, HISTORY_CATEGORIES, HISTORY_TIERS, historyEstimate, historyLimits, historyPreset,
  historyStart, initialHistory, readHistoryPolicy, type HistoryPolicy,
} from "../src/history-retention.ts";
import { TimeSeriesRingBuffer, type TimeSeriesSampleInput } from "../src/timeseries.ts";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const sample = (tsMs: number, speed = 10, signal: number | null = -82): TimeSeriesSampleInput => ({
  tsMs, downloadBps: speed, uploadBps: speed / 2, lteRsrpDbm: signal, lteSinrDb: 12,
  nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: 40,
});
const history = (ring: TimeSeriesRingBuffer, fromMs: number, maxPoints = 1440, toMs = NOW) =>
  ring.query({ preset: "custom", fromMs, toMs, nowMs: NOW, maxPoints });
const policy = (patch: Partial<HistoryPolicy> = {}) => ({ ...historyPreset("standard"), ...patch });

describe("history policy", () => {
  it("keeps all categories by default, covers the year and carries over the minute retention only as a seed", () => {
    const defaults = initialHistory(168);
    assert.deepEqual(defaults, historyPreset("standard"));
    assert.deepEqual([defaults.fineHours, defaults.minuteHours, defaults.hourMonths, defaults.dayYears], [3, 168, 13, 5]);
    assert.ok(HISTORY_CATEGORIES.every(key => defaults.categories[key]));
    assert.equal(initialHistory(48).minuteHours, 48);
    assert.equal(initialHistory(100000).minuteHours, historyLimits(false).minuteHours);
    assert.equal(historyStart("hour", defaults, Date.UTC(2025, 2, 31, 9)), Date.UTC(2024, 1, 29, 23));
    assert.equal(historyStart("day", defaults, Date.UTC(2024, 1, 29)), Date.UTC(2019, 1, 28));
    assert.ok(historyPreset("compact").hourMonths < 12);
    assert.ok(historyPreset("detailed").hourMonths > defaults.hourMonths);
  });
  it("never moves an expiry boundary backwards at month end or on leap day", () => {
    const compact = historyPreset("compact");
    for (const tier of ["hour", "day"] as const) {
      for (const time of [Date.UTC(2026, 2, 28), Date.UTC(2024, 1, 28), Date.UTC(2025, 6, 30)]) {
        let start = historyStart(tier, compact, time);
        for (let n = 1; n <= 120; n++) {
          const next = historyStart(tier, compact, time + n * HOUR);
          assert.ok(next >= start, tier + " cutoff regressed");
          start = next;
        }
      }
    }
  });

  it("bounds disk, memory and the offline demo, rejects malformed switches and estimates each change", () => {
    const standard = policy();
    for (const demo of [false, true]) {
      const limits = historyLimits(demo);
      for (const key of ["fineHours", "minuteHours", "hourMonths", "dayYears", "deviceMonths", "cellMonths"] as const) {
        for (const value of [-1, 0, 1.5, "12", limits[key] + 1, Infinity]) assert.throws(() => readHistoryPolicy({ ...standard, [key]: value }, demo));
      }
      for (const preset of ["compact", "standard", "detailed"] as const) {
        const p = historyPreset(preset, demo);
        assert.deepEqual(readHistoryPolicy(p, demo), p);
        const estimate = historyEstimate(p, demo);
        assert.ok(estimate.bytes > 0 && estimate.bytes < limits.maxBytes);
        assert.ok(estimate.slots > 0 && estimate.slots < 100_000);
      }
    }
    const estimate = (p: HistoryPolicy) => historyEstimate(p).bytes;
    assert.ok(estimate(historyPreset("compact")) < estimate(standard));
    assert.ok(estimate(standard) < estimate(historyPreset("detailed")));
    assert.ok(historyLimits(true).maxBytes < historyLimits(false).maxBytes);
    for (const key of HISTORY_CATEGORIES) {
      assert.throws(() => readHistoryPolicy({ ...standard, categories: { ...standard.categories, [key]: "off" } }));
      assert.ok(estimate(policy({ categories: { ...standard.categories, [key]: false } })) < estimate(standard));
    }
    for (const invalid of [null, [], {}, { ...standard, categories: {} }, { ...standard, extra: true }]) assert.throws(() => readHistoryPolicy(invalid));
  });

  it("lets five-second readings be kept for a week and minutes for a year, with caps that leave room for them", () => {
    const limits = historyLimits();
    const detailed = historyPreset("detailed");
    assert.deepEqual([detailed.fineHours, detailed.minuteHours, detailed.hourMonths, detailed.dayYears], [24, 720, 36, 10]);
    assert.deepEqual([limits.fineHours, limits.minuteHours, limits.hourMonths, limits.dayYears, limits.deviceMonths, limits.cellMonths], [168, 8760, 36, 10, 36, 36]);
    const longest = { ...detailed, fineHours: limits.fineHours, minuteHours: limits.minuteHours };
    assert.deepEqual(readHistoryPolicy(longest), longest);
    // The form's estimate covers what the benchmark measured at these limits (55.3 MiB, and 72 MiB with full
    // minutes), and stays well inside the cap it is shown against
    const estimate = historyEstimate(longest);
    assert.ok(estimate.bytes > historyEstimate(detailed).bytes && estimate.bytes > 72 * 1024 * 1024 && estimate.bytes < limits.maxBytes * 0.6);
    assert.deepEqual([limits.maxBytes, limits.maxPlainBytes], [192 * 1024 * 1024, 448 * 1024 * 1024]);
    // The live demo keeps its own short limits
    assert.deepEqual([historyLimits(true).fineHours, historyLimits(true).minuteHours], [3, 48]);
    assert.equal(initialHistory(100000).minuteHours, 8760);
  });
});

describe("four history tiers", () => {
  it("uses the same long presets in the REST and tool readers and caps the result at 1440", () => {
    const ring = new TimeSeriesRingBuffer();
    for (let i = 365 * 24; i >= 0; i--) ring.push(sample(NOW - i * HOUR, i), NOW);
    for (const [preset, days] of [["7d", 7], ["30d", 30], ["1y", 365]] as const) {
      const expected = readTimeSeriesQuery({ preset, maxPoints: "5000" });
      assert.deepEqual(readTimeSeriesArgs({ preset, maxPoints: 5000 }), expected);
      const points = ring.query({ ...expected, nowMs: NOW }).points;
      assert.ok(points.length && points.length <= 1440);
      assert.equal(points.reduce((sum, row) => sum + row.sampleCount, 0), days * 24 + 1);
    }
  });

  it("joins all three seams once, keeps weighted means, nulls and peaks, and never drops the first bucket at the point cap", () => {
    const ring = new TimeSeriesRingBuffer();
    const offsets = [600 * DAY, 500 * DAY, 20 * DAY, 7 * DAY + HOUR, 7 * DAY, 3 * HOUR + 60_000, 3 * HOUR, 5000, 0];
    for (const [i, age] of offsets.entries()) assert.ok(ring.push(sample(NOW - age, i === 3 ? 1000 : 10, i === 3 ? -120 : i === 2 ? null : -80), NOW));
    const q = history(ring, NOW - 601 * DAY);
    assert.equal(q.points.reduce((n, p) => n + p.sampleCount, 0), offsets.length);
    assert.equal(q.points.reduce((n, p) => Math.max(n, p.dlPeakBps ?? 0), 0), 1000);
    for (const n of [1, 2, 4, 7, 120, 1440]) {
      const bounded = history(ring, NOW - 601 * DAY + 1300, n);
      assert.ok(bounded.points.length <= n);
      assert.equal(bounded.points.reduce((sum, p) => sum + p.sampleCount, 0), offsets.length);
    }
    const [point] = history(ring, NOW - 601 * DAY, 1).points;
    assert.equal(point?.lteRsrpMinDbm, -120);
    assert.equal(point?.lteRsrpAvgDbm, -85);
    assert.equal(point?.nrRsrpAvgDbm, null);
    assert.equal(point?.dlAvgBps, 120);
    assert.equal(history(ring, NOW - 5000).points.length, 2);
    assert.equal(history(ring, NOW - 6 * DAY, 5000).points.reduce((sum, p) => sum + p.sampleCount, 0), 4);
  });
  it("keeps retained children visible when a parent window is extended, including the persisted projection", () => {
    for (const old of [true, false]) {
      const ring = new TimeSeriesRingBuffer();
      const short = old ? policy({ dayYears: 1, hourMonths: 36 }) : policy({ minuteHours: 1 });
      const longer = old ? policy({ dayYears: 5, hourMonths: 36 }) : policy();
      ring.configure(short, NOW);
      const at = NOW - (old ? 500 * DAY : HOUR * 1.5);
      const stride = old ? HOUR : HOUR / 6;
      ring.push(sample(at, 10), at);
      ring.push(sample(at + stride, 20), at + stride);
      ring.configure(short, NOW);
      const rates = (r: TimeSeriesRingBuffer) => history(r, at - 60_000, 1440, at + 2 * stride - 1).points.map(p => p.dlPeakBps);
      assert.deepEqual(rates(ring), [10, 20]);
      const previous = ring.toSnapshot(NOW);
      const copy = ring.project(longer, NOW, []);
      assert.deepEqual(ring.toSnapshot(NOW), previous, "a preview must leave live rows intact");
      assert.deepEqual(rates(copy), [10, 20]);
      ring.configure(longer, NOW);
      assert.deepEqual(rates(ring), [10, 20]);
      const reloaded = new TimeSeriesRingBuffer();
      reloaded.restoreSnapshot(ring.toSnapshot(NOW));
      assert.deepEqual(rates(reloaded), [10, 20]);
      assert.equal(history(reloaded, at, 1).points[0]?.sampleCount, 2);
    }
  });

  it("preserves signal points after removing a traffic-only observation from the same hour", () => {
    const ring = new TimeSeriesRingBuffer();
    const t = NOW - HOUR;
    ring.push({ ...sample(t + 10000, 50, null), temperatureCelsius: null, lteSinrDb: null }, NOW);
    for (const [minute, signal] of [[30, -95], [45, -75]] as const) {
      ring.push({ ...sample(t + minute * 60_000, 0, signal), temperatureCelsius: null, downloadBps: null, uploadBps: null }, NOW);
    }
    const next = policy();
    next.categories.traffic = false;
    ring.configure(next, NOW, ["traffic"]);
    const reloaded = new TimeSeriesRingBuffer();
    reloaded.restoreSnapshot(ring.toSnapshot(NOW));
    for (const r of [ring, reloaded]) {
      assert.deepEqual(history(r, t).points.map(p => [p.lteRsrpAvgDbm, p.sampleCount]), [[-95, 1], [-75, 1]]);
      assert.equal(history(r, t, 1).points[0]?.sampleCount, 2);
    }
  });

  it("preserves partial hours and days across restart, late samples and a return from a backwards clock", () => {
    const ring = new TimeSeriesRingBuffer();
    for (const age of [2 * DAY, 2 * HOUR, 25000, 20000, 35000]) assert.ok(ring.push(sample(NOW - age), NOW));
    const restored = new TimeSeriesRingBuffer();
    restored.restoreSnapshot(JSON.parse(JSON.stringify(ring.toSnapshot(NOW))));
    assert.ok(restored.push(sample(NOW - 10000, 400), NOW));
    assert.equal(history(restored, NOW - 3 * DAY, 1).points[0]?.sampleCount, 6);
    assert.equal(history(restored, NOW - 3 * DAY, 1).points[0]?.dlPeakBps, 400);
    for (const ok of [false, false, true]) assert.equal(restored.push(sample(NOW - DAY), NOW), ok);
    assert.ok(history(restored, NOW - 3 * DAY).points.every(p => p.tsMs < NOW - 2 * HOUR));
    assert.equal(history(restored, NOW - 3 * DAY, 1).points[0]?.sampleCount, 2);
  });
  it("previews expiration, preserves coarser rows on shortening and never reconstructs deleted detail", () => {
    const ring = new TimeSeriesRingBuffer();
    for (const age of [500 * DAY, 75 * DAY, 2 * DAY, 2 * HOUR]) ring.push(sample(NOW - age), NOW);
    const compact = historyPreset("compact");
    const before = ring.counts(NOW);
    const plan = ring.preview(compact, NOW);
    assert.deepEqual(ring.counts(NOW), before);
    assert.deepEqual(plan, { fine: 0, minute: 1, hour: 1, day: 1 });
    ring.configure(compact, NOW);
    for (const kind of HISTORY_TIERS) assert.equal(ring.counts(NOW)[kind], before[kind] - plan[kind]);
    const after = ring.counts(NOW);
    ring.configure(historyPreset("detailed"), NOW);
    assert.deepEqual(ring.counts(NOW), after);
    assert.equal(history(ring, NOW - 600 * DAY, 1).points[0]?.sampleCount, 3);
    const restored = new TimeSeriesRingBuffer({ retentionHours: 24 });
    restored.restoreSnapshot(ring.toSnapshot(NOW));
    assert.deepEqual(restored.policy, ring.policy);
    assert.deepEqual(restored.counts(NOW), after);
  });
  it("stops a category without deleting it and can separately erase its observations from every tier", () => {
    const ring = new TimeSeriesRingBuffer();
    ring.push(sample(NOW - DAY, 600), NOW);
    const next = policy();
    next.categories.traffic = false;
    ring.configure(next, NOW);
    ring.push(sample(NOW, 1200), NOW);
    const old = history(ring, NOW - 2 * DAY, 1).points[0];
    assert.equal(old?.dlPeakBps, 600);
    assert.equal(history(ring, NOW - 60_000).points[0]?.dlAvgBps, null);
    ring.configure(next, NOW, ["traffic"]);
    const masked = history(ring, NOW - 2 * DAY, 1).points[0];
    assert.equal(masked?.dlPeakBps, null);
    assert.equal(masked?.ulAvgBps, null);
    assert.equal(masked?.lteRsrpAvgDbm, -82);
    assert.equal(ring.toSnapshot(NOW).coarseSlots[0]?.dl.count, 0);
    for (const key of HISTORY_CATEGORIES) next.categories[key] = false;
    ring.configure(next, NOW, [...HISTORY_CATEGORIES]);
    assert.deepEqual(history(ring, NOW - 3 * DAY).points, []);
    ring.push(sample(NOW + 1000), NOW + 1000);
    assert.deepEqual(ring.counts(NOW), { fine: 0, minute: 0, hour: 0, day: 0 });
  });
  it("does not include later measurements on a zoom ending inside the only retained bucket", () => {
    const ring = new TimeSeriesRingBuffer();
    const hour = Math.floor((NOW - 20 * DAY) / HOUR) * HOUR;
    ring.push(sample(hour + 58 * 60_000, 99), NOW);
    assert.deepEqual(history(ring, hour, 100, hour + 60_000).points, []);
    assert.deepEqual(history(ring, hour, 100, hour + HOUR - 1).points.map(p => p.dlAvgBps), [99]);
  });
  it("uses the finest retained child even across a shorter intermediate retention or a partial start", () => {
    const ring = new TimeSeriesRingBuffer({ retentionHours: 1 });
    const first = NOW - 2 * HOUR + 40_000;
    ring.push(sample(first, 9), NOW);
    ring.push(sample(first + 5000, 99), NOW);
    assert.deepEqual(history(ring, first - 5000, 100, first + 10000).points.map(p => p.dlAvgBps), [9, 99]);
    ring.push(sample(NOW, 90), NOW);
    assert.equal(history(ring, NOW - DAY, 1).points[0]?.sampleCount, 3);
    const restored = new TimeSeriesRingBuffer();
    restored.restoreSnapshot(ring.toSnapshot(NOW));
    assert.deepEqual(history(restored, first - 5000, 100, first + 10000).points.map(p => p.dlAvgBps), [9, 99]);
  });

  it("rebuilds the coarse tiers of older snapshots without re-counting the overlapping fine tail", () => {
    const ring = new TimeSeriesRingBuffer();
    for (const age of [5 * DAY, HOUR, 10000, 0]) ring.push(sample(NOW - age, 500), NOW);
    const { fineSlots, coarseSlots, savedAtMs, lastClosedMinuteMs } = ring.toSnapshot(NOW);
    for (const coarse of [coarseSlots, coarseSlots.slice(0, 1)]) {
      const restored = new TimeSeriesRingBuffer();
      restored.restoreSnapshot({ schemaVersion: 1, savedAtMs, lastClosedMinuteMs, fineSlots, coarseSlots: coarse });
      const late = history(restored, NOW - 6 * DAY, 1);
      assert.equal(late.points[0]?.sampleCount, 4);
      const snap = restored.toSnapshot(NOW);
      assert.equal(snap.hourSlots?.reduce((n, row) => n + row.sampleCount, 0), 4);
      assert.equal(snap.daySlots?.reduce((n, row) => n + row.sampleCount, 0), 4);
    }
  });
});
