import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type HistoryDay, type HistoryPeriod, calendarDate, track } from "../src/history-period.ts";
import { type HistoryCategory, HISTORY_CATEGORIES, historyPreset, HOUR } from "../src/history-retention.ts";
import { buildYearReport } from "../src/year-report.ts";
import { validReport } from "../src/year-validation.ts";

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

  describe("a month the router counted itself", () => {
    const MINUTE = 60_000;
    const monthStart = (m: number) => new Date(2026, m - 1, 1).getTime();
    /** The router's count of a billing cycle as the journal keeps its last reading. */
    const counted = (at: number, bytes: string, start: string | null, split?: [string, string], more: object = {}) =>
      ({ at, start, bytes, over: null, limit: null, cleared: null as string | null, ...(split ? { downloadBytes: split[0], uploadBytes: split[1] } : {}), ...more });
    /** The same as 1.12.0 and earlier versions left it: without the router's date and the time of the first reading. */
    const earlier = (at: number, bytes: string, start: string | null, more: object = {}) => ({ at, start, bytes, over: null, limit: null, ...more });
    /** A day on which FengSui measured `bytes` over `measuredMs`. */
    const measuredDay = (at: number, bytes: number, measuredMs: number, cycles: HistoryDay["cycles"]) =>
      period(at, { traffic: { bytes, down: bytes - 100, up: 100, measuredMs, resets: 0 }, cycles });
    const label = (m: number) => calendarDate(new Date(2026, m - 1, 1));
    /** FengSui watching the router clear its counter, `offMs` after its own month began: the old count, and the new one five seconds later. */
    const begun = (m: number, offMs = 0): HistoryDay[] => {
      const at = monthStart(m) + offMs;
      return [period(at - 3000, { cycles: [counted(at - 3000, "900000000", label(m - 1))] }),
        period(at + 2000, { cycles: [counted(at + 2000, "1", offMs < 0 ? label(m - 1) : label(m), undefined, { separate: true })] })];
    };

    it("stands for the month when FengSui's own record has gaps and it saw the router's counter begin with the month", () => {
      const at = t(1, 31, 23);
      const data = report([
        ...begun(1),
        measuredDay(at, 300, 2 * HOUR, [counted(at, "5000", "2026-01-01", ["4000", "1000"])]),
        period(t(2, 7), { traffic: traffic(50, 30, 20) }),
      ]);
      const [january, february] = data.traffic!.months;
      assert.deepEqual(january?.router, { bytes: 5000, down: 4000, up: 1000, at });
      // What FengSui measured itself stays what it was: the days, the weekdays and the averages are made of it
      assert.equal(january?.bytes, 300);
      assert.equal(data.traffic?.total.bytes, 350);
      assert.equal(february?.router, undefined);
      // The year is the months as they are shown
      assert.deepEqual(data.traffic?.shown, { bytes: 5050, down: 4030, up: 1020 });
    });

    it("is not used for a month FengSui recorded from the 1st to its last reading without a gap, even when the two differ", () => {
      const at = t(2, 20, 12);
      const whole = at - monthStart(2);
      const withGap = (unmeasuredMs: number) => report([...begun(2), measuredDay(at, 900, whole - unmeasuredMs, [counted(at, "950", "2026-02-01", ["700", "250"])])]).traffic!;
      assert.equal(withGap(0).months[1]?.router, undefined);
      assert.equal("shown" in withGap(0), false, "a year with no such month says nothing more than it did");
      // Readings a few seconds apart never add up to the second, an upgrade takes a minute, and with a slow
      // poll the first reading after New Year comes minutes into January
      assert.equal(withGap(10 * MINUTE).months[1]?.router, undefined);
      assert.equal(withGap(10 * MINUTE + 1).months[1]?.router?.bytes, 950);
      assert.equal(withGap(3 * HOUR).shown?.bytes, 950);
    });

    it("leaves a month to FengSui's own sum when the router's count is within a hundredth of it", () => {
      const at = t(1, 31, 23);
      const shown = (router: string) => report([...begun(1), measuredDay(at, 100_000, HOUR, [counted(at, router, "2026-01-01")])]).traffic!;
      // A few minutes unmeasured in a month move the count by less than anyone reads: the days still add up to the month
      assert.equal(shown("100500").months[0]?.router, undefined);
      assert.equal(shown("101000").months[0]?.router, undefined);
      assert.equal("shown" in shown("101000"), false);
      assert.equal(shown("101001").months[0]?.router?.bytes, 101_001);
    });

    it("never shows less for a month than FengSui measured itself", () => {
      const at = t(1, 31, 23);
      const data = report([...begun(1), measuredDay(at, 300, HOUR, [counted(at, "200", "2026-01-01", ["150", "50"])])]);
      assert.equal(data.traffic?.months[0]?.router, undefined);
      assert.equal("shown" in data.traffic!, false);
      // Counted alike, there is nothing to tell apart
      assert.equal(report([...begun(1), measuredDay(at, 300, HOUR, [counted(at, "300", "2026-01-01")])]).traffic?.months[0]?.router, undefined);
    });

    it("stands for a month of which FengSui has the router's count and no usage of its own", () => {
      const at = t(3, 31, 20);
      const own = period(t(2, 7), { traffic: traffic(50, 30, 20) });
      const data = report([own, ...begun(3), period(at, { cycles: [counted(at, "7000", "2026-03-01", ["6000", "1000"])] })]);
      assert.equal(data.traffic?.months[2]?.bytes, null);
      assert.deepEqual(data.traffic?.months[2]?.router, { bytes: 7000, down: 6000, up: 1000, at });
      assert.deepEqual(data.traffic?.shown, { bytes: 7050, down: 6030, up: 1020 });
      // A year in which FengSui measured no usage at all says so, and shows no annual figure made of the router's counts alone
      const none = report([...begun(3), period(at, { cycles: [counted(at, "7000", "2026-03-01", ["6000", "1000"])] })]);
      assert.equal(none.traffic?.total.bytes, null);
      assert.equal(none.traffic?.months.some(m => m.router !== undefined), false);
      assert.equal("shown" in none.traffic!, false);
      assert.equal(none.traffic?.cycles.length, 2, "the router's counters are still listed");
    });

    it("is left alone when the billing cycle is not the calendar month, was cleared on the way or cannot be told", () => {
      const at = t(1, 31, 23);
      const none = (...cycles: NonNullable<HistoryDay["cycles"]>) => {
        const data = report([...begun(1), measuredDay(at, 300, HOUR, cycles)]);
        assert.equal(data.traffic?.months.some(m => m.router !== undefined), false);
        assert.equal("shown" in data.traffic!, false);
      };
      none(counted(at, "5000", "2026-01-15"));
      none(counted(at, "5000", "2025-12-01"));
      none(counted(at, "5000", null));
      // Cleared in the middle of the month: neither reading is the whole month
      const cleared = report([
        ...begun(1),
        measuredDay(t(1, 15), 100, HOUR, [counted(t(1, 15), "5000", "2026-01-01")]),
        measuredDay(at, 300, HOUR, [counted(t(1, 16), "40", "2026-01-01", undefined, { separate: true }), counted(at, "900", "2026-01-01", undefined, { separate: false })]),
      ]);
      assert.equal(cleared.traffic?.cycles.length, 2);
      assert.equal(cleared.traffic?.months.some(m => m.router !== undefined), false);
      // Said to be January's still, but read in February: not January's count
      const late = t(2, 3);
      const data = report([...begun(1), measuredDay(late, 300, HOUR, [counted(late, "5000", "2026-01-01")])]);
      assert.equal(data.traffic?.months.some(m => m.router !== undefined), false);
    });

    it("gives the month and the year as totals only when the router counts no directions", () => {
      const at = t(1, 31, 23);
      const data = report([
        ...begun(1),
        measuredDay(at, 300, HOUR, [counted(at, "5000", "2026-01-01")]),
        period(t(2, 7), { traffic: traffic(50, 30, 20) }),
      ]);
      assert.deepEqual(data.traffic?.months[0]?.router, { bytes: 5000, down: null, up: null, at });
      assert.deepEqual(data.traffic?.shown, { bytes: 5050, down: null, up: null });
    });

    it("is kept in a saved copy only as numbers that can be shown, and a copy saved without it still reads", () => {
      const at = t(1, 31, 23);
      const data = report([...begun(1), measuredDay(at, 300, HOUR, [counted(at, "5000", "2026-01-01", ["4000", "1000"])])]);
      assert.equal(validReport(data), true);
      type Traffic = NonNullable<typeof data.traffic>;
      const changed = (change: (traffic: Traffic) => void): boolean => {
        const copy = structuredClone(data);
        change(copy.traffic!);
        return validReport(copy);
      };
      assert.equal(changed(u => { u.months[0]!.router!.bytes = -1; }), false);
      assert.equal(changed(u => { u.months[0]!.router!.down = Number.NaN; }), false);
      assert.equal(changed(u => { u.months[0]!.router!.at = 1.5; }), false);
      assert.equal(changed(u => { u.shown!.bytes = -5; }), false);
      assert.equal(changed(u => { u.shown!.up = Infinity; }), false);
      assert.equal(changed(u => { delete u.shown; delete u.months[0]!.router; }), true);
    });

    it("is left alone when another counter was read in the month after the one that began on the 1st", () => {
      const early = t(1, 10, 9), late = t(1, 20, 12);
      const none = (after: ReturnType<typeof counted>, first: object = {}) => {
        const data = report([
          ...begun(1),
          measuredDay(early, 100, HOUR, [counted(early, "300000", "2026-01-01", undefined, first)]),
          measuredDay(late, 100, HOUR, [after]),
        ]);
        assert.equal(data.traffic?.cycles.length, 2);
        assert.equal(data.traffic?.months.some(m => m.router !== undefined), false);
        assert.equal("shown" in data.traffic!, false);
      };
      // The billing day moved to the 15th: what the first counter held on the 10th is not January
      none(counted(late, "200000", "2026-01-15"));
      // Another router, which does not say when its cycle began
      none(counted(late, "200000", null));
      none(counted(late, "400000", "2026-01-01"), { closed: true });
    });

    describe("what one counter is", () => {
      const first = t(1, 10, 9), second = t(1, 20, 12);
      /** Two days in the middle of January, each with what the router showed. */
      const january = (a: ReturnType<typeof counted>, b: ReturnType<typeof counted>) => report([
        ...begun(1), measuredDay(first, 100, HOUR, [a]), measuredDay(second, 100, HOUR, [b]),
      ]).traffic!.months[0]?.router;

      it("goes on while the count does not fall, over days in which it was not read", () => {
        assert.equal(january(counted(first, "3000", "2026-01-01"), counted(second, "9000", "2026-01-01"))?.bytes, 9000);
        assert.equal(january(counted(first, "3000", "2026-01-01"), counted(second, "3000", "2026-01-01"))?.bytes, 3000);
      });

      it("ends where the count falls, with or without the journal saying so", () => {
        assert.equal(january(counted(first, "3000", "2026-01-01"), counted(second, "900", "2026-01-01")), undefined);
        // The first reading after the clear is what tells, not how far the count got by the evening
        assert.equal(january(counted(first, "3000", "2026-01-01"), counted(second, "9000", "2026-01-01", undefined, { firstBytes: "2" })), undefined);
      });

      it("is not known to go on where the day has lost some of its readings", () => {
        const lost = (truncated?: true) => report([...begun(1), { ...measuredDay(second, 100, HOUR,
          [...Array.from({ length: 7 }, (_, i) => counted(first + i, "3000", "2026-01-01", undefined, { separate: false })), counted(second, "9000", "2026-01-01", undefined, { separate: false })]), ...(truncated && { truncated }) }]).traffic!.months[0]?.router?.bytes;
        assert.equal(lost(), 9000);
        // The day lost something else, or a stretch after these
        assert.equal(report([...begun(1), { ...measuredDay(second, 100, HOUR, [counted(first, "3000", "2026-01-01"), counted(second, "9000", "2026-01-01")]), truncated: true }]).traffic!.months[0]?.router?.bytes, 9000);
        assert.equal(lost(true), undefined);
      });

      it("ends where a direction fell though the total did not, as with another SIM", () => {
        assert.equal(january(counted(first, "3000", "2026-01-01"), counted(second, "9000", "2026-01-01", undefined, { separate: true })), undefined);
      });

      it("is not the month's when it is read with another start, or with none, in the middle of the month", () => {
        // Read seconds after the reading before it: FengSui saw the same counter go on, now said to have begun
        // on the 15th, as when the billing day is changed on the router
        const sameDay = (start: string | null) => report([...begun(1), measuredDay(second, 100, HOUR, [
          counted(second - 5000, "3000", "2026-01-01"), counted(second, "3001", start),
        ])]).traffic!;
        assert.equal(sameDay("2026-01-01").months[0]?.router?.bytes, 3001);
        assert.equal(sameDay("2026-01-15").months[0]?.router, undefined);
        assert.equal(sameDay(null).months[0]?.router, undefined);
      });
    });

    describe("a month whose start FengSui did not see", () => {
      const last = t(1, 5, 9);

      it("shows FengSui's own sum, whatever the router's count and start say afterwards", () => {
        const again = monthStart(2) + 10 * HOUR, late = t(2, 20);
        const data = (at: number, count: string) => report([
          ...begun(1),
          measuredDay(last, 100, HOUR, [counted(last, "1000", "2026-01-01")]),
          measuredDay(at, 100, HOUR, [counted(at, count, "2026-02-01")]),
        ]).traffic!.months.map(m => [m.router?.bytes, m.router?.until]).slice(0, 2);
        // January is what its own counter last held, on the 5th, and never what is read in February. For February
        // nobody was there: neither a count that went on, nor one that fell, says when it began
        for (const count of ["2000", "900", "20"]) for (const at of [again, late]) {
          assert.deepEqual(data(at, count), [[1000, "2026-01-05"], [undefined, undefined]]);
        }
      });

      it("is not told by a start on the 1st alone: that may only come from the billing day", () => {
        const at = t(1, 31, 23);
        assert.equal(report([measuredDay(at, 300, HOUR, [counted(at, "5000", "2026-01-01")])]).traffic?.months[0]?.router, undefined);
      });

      it("knows a counter that goes on past the 1st for what it is: the month before's, as it was read in that month", () => {
        const february = monthStart(2);
        // Told from the billing day, the start moves at midnight. From January on the router no longer clears this counter
        const data = report([
          ...begun(1),
          measuredDay(t(1, 20), 100, HOUR, [counted(t(1, 20), "3000", "2026-01-01")]),
          measuredDay(february - 3000, 100, HOUR, [counted(february - 3000, "5000", "2026-01-01")]),
          measuredDay(february + 2000, 100, HOUR, [counted(february + 2000, "5001", "2026-02-01")]),
          measuredDay(t(2, 20), 100, HOUR, [counted(t(2, 20), "9000", "2026-02-01")]),
        ]).traffic!;
        assert.equal(data.cycles.length, 2, "the list of cycles is by their starts, as it was");
        assert.deepEqual(data.months.map(m => m.router?.bytes), [5000, undefined, undefined, undefined]);
      });

      it("takes a small fall for bytes lost in a reboot, not for a clear", () => {
        const february = monthStart(2), at = t(2, 20);
        const shown = (first: string) => report([
          period(february - 3000, { cycles: [counted(february - 3000, "500000", "2026-01-01")] }),
          measuredDay(at, 100, HOUR, [counted(at, "600000", "2026-02-01", undefined, { firstBytes: first, firstAt: february + HOUR, separate: true })]),
        ]).traffic!.months[1]?.router?.bytes;
        assert.equal(shown("499000"), undefined);
        assert.equal(shown("50001"), undefined);
        assert.equal(shown("50000"), 600_000);
      });

      it("sees no clear where the old count was nothing, or where FengSui cleared the counter or changed the router itself", () => {
        const february = monthStart(2), at = t(2, 20);
        const shown = (held: string, more: object = {}) => report([
          period(february - 3000, { cycles: [counted(february - 3000, held, "2026-01-01", undefined, more)] }),
          period(february + 2000, { cycles: [counted(february + 2000, "0", "2026-02-01")] }),
          measuredDay(at, 100, HOUR, [counted(at, "600000", "2026-02-01")]),
        ]).traffic!.months[1]?.router?.bytes;
        assert.equal(shown("500000"), 600_000);
        assert.equal(shown("0"), undefined);
        assert.equal(shown("500000", { closed: true }), undefined);
      });

      it("knows the time of the first reading after the clear, and trusts none it was not told", () => {
        const february = monthStart(2), at = t(2, 1, 23);
        const shown = (from: number, more: object) => report([
          period(from, { cycles: [counted(from, "500000", "2026-01-01")] }),
          { ...measuredDay(at, 100, HOUR, [counted(at, "600000", "2026-02-01", undefined, { firstBytes: "7", ...more })]), first: february + 2000 },
        ]).traffic!.months[1]?.router?.bytes;
        assert.equal(shown(february - 14 * HOUR, { firstAt: february + 14 * HOUR }), 600_000);
        assert.equal(shown(february - 14 * HOUR - 1, { firstAt: february + 14 * HOUR }), undefined);
        assert.equal(shown(february - 14 * HOUR, { firstAt: february + 14 * HOUR + 1 }), undefined);
        // Kept by an older version, which did not note the time: it may have been any time that day
        assert.equal(shown(february - 3000, {}), undefined);
      });
    });

    describe("by the date the router itself says it last cleared", () => {
      const at = t(4, 14, 11);
      const april = (cleared: string | null, { days = [], year = now }: { days?: HistoryDay[]; year?: number } = {}) => {
        return buildYearReport({ days: [...days, measuredDay(at, 100, HOUR, [counted(at, "600000", "2026-04-01", undefined, { cleared })])], hours: [],
          policy: historyPreset("standard"), now: year, since: null, current: null }).traffic!.months[3]?.router?.bytes;
      };

      it("shows the router's count when that date is the 1st, though FengSui was not there", () => {
        assert.equal(april("2026-04-01"), 600_000);
      });

      it("shows FengSui's own where the router names no date, or another", () => {
        // With no date the start on the 1st is worked out from the billing day, and says nothing
        for (const date of [null, "2026-03-01", "2026-04-03", "2025-04-01"]) assert.equal(april(date), undefined, String(date));
      });

      it("does not believe the date over a counter that was read before the 1st and never lower since", () => {
        const march = (bytes: string) => [period(t(3, 20), { cycles: [counted(t(3, 20), bytes, "2026-03-01")] })];
        assert.equal(april("2026-04-01", { days: march("400000") }), undefined);
        assert.equal(april("2026-04-01", { days: march("7000000") }), 600_000);
      });

      it("does not take a counter for the month's when another one was read in the middle of it", () => {
        assert.equal(april("2026-04-01", { days: [period(t(4, 5), { cycles: [counted(t(4, 5), "700000", "2026-04-01")] })] }), undefined);
      });

      it("keeps the month's number once the month is over", () => {
        assert.equal(april("2026-04-01", { year: t(5, 3) }), 600_000);
        const may = (more: object) => [period(t(5, 1), { cycles: [counted(t(5, 1), "40", "2026-05-01", undefined, { cleared: "2026-05-01", ...more })] })];
        assert.equal(april("2026-04-01", { year: t(5, 3), days: may({}) }), 600_000);
        assert.equal(april("2026-04-01", { year: t(5, 3), days: may({ bytes: "900000", separate: false }) }), 600_000);
      });

      it("goes on over a reboot that lost a few unsaved bytes, and ends where more is missing", () => {
        const before = (bytes: string) => [period(t(4, 5), { cycles: [counted(t(4, 5), bytes, "2026-04-01", undefined, { cleared: "2026-04-01" })] })];
        assert.equal(april("2026-04-01", { days: before("666666") }), 600_000);
        assert.equal(april("2026-04-01", { days: before("666667") }), undefined);
        const tenth = (now: string) => report([...begun(1), period(t(1, 5), { cycles: [counted(t(1, 5), "10000", "2026-01-01")] }),
          measuredDay(t(1, 20), 100, HOUR, [counted(t(1, 20), now, "2026-01-01")])]).traffic!.months[0]?.router?.bytes;
        assert.equal(tenth("9000"), 9000);
        assert.equal(tenth("8999"), undefined);
      });

      it("goes by the last reading of the month that names the date, and by no counter before it", () => {
        // Cleared again by hand on the 1st, and read only 15 hours into it: the router names the same day for both counts
        const again = (hours: number, bytes: string) => period(monthStart(4) + hours * HOUR, { cycles: [counted(monthStart(4) + hours * HOUR, bytes, "2026-04-01", undefined, { cleared: "2026-04-01" })] });
        assert.equal(april("2026-04-01", { days: [again(1, "9000000"), again(15, "5")] }), 600_000);
      });

      it("keeps the month's number when another counter comes after it and the router still names the same day", () => {
        const after = [period(t(5, 3), { cycles: [counted(t(5, 3), "70000", "2026-04-01", undefined, { cleared: "2026-04-01" })] })];
        assert.equal(april("2026-04-01", { year: t(5, 4), days: after }), 600_000);
      });

      it("does not believe the date over an earlier reading that shows no clear, however old", () => {
        const before = (bytes: string, more: object = {}) => [period(t(3, 20), { cycles: [counted(t(3, 20), bytes, "2026-03-01", undefined, more)] })];
        // A tenth of it is a clear; a few per cent less, or half, is not
        assert.equal(april("2026-04-01", { days: before("6000000") }), 600_000);
        for (const bytes of ["5999999", "1200000", "610000"]) assert.equal(april("2026-04-01", { days: before(bytes) }), undefined, bytes);
        // Read from the month before to its middle in one day's stretch, as after the clock was set right
        const across = (firstAt: number) => april("2026-04-01", { days: [period(t(4, 2), { cycles: [counted(t(4, 2), "500", "2026-04-01", undefined, { firstBytes: "1", firstAt })] })] });
        assert.equal(across(monthStart(4) - 14 * HOUR), 600_000);
        assert.equal(across(monthStart(4) - 14 * HOUR - 1), undefined);
      });

      it("does not believe the date in January over a counter last read long before New Year", () => {
        const january = (at: number, bytes: string) => buildYearReport({ days: [period(at, { cycles: [counted(at, bytes, "2025-12-01")] }),
          measuredDay(t(1, 20), 100, HOUR, [counted(t(1, 20), "600000", "2026-01-01", undefined, { cleared: "2026-01-01" })])], hours: [],
          policy: historyPreset("standard"), now, since: null, current: null }).traffic!.months[0]?.router?.bytes;
        for (const days of [1, 6, 40]) {
          assert.equal(january(monthStart(1) - days * 24 * HOUR, "300000"), undefined, `${days} days`);
          assert.equal(january(monthStart(1) - days * 24 * HOUR, "9000000"), 600_000, `${days} days`);
        }
      });
    });

    describe("by how long the router says it was connected", () => {
      const DAY = 24 * HOUR, from = monthStart(4), at = t(4, 14, 11), march = "2026-03-13";
      const midnight = (date: string) => new Date(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8))).getTime();
      /** What a router holds at `read` whose monthly counter cannot have begun before `earliest` nor after `latest`. */
      const between = (earliest: number, latest: number, day = march, read = at) =>
        ({ cleared: day, connectedSec: (read - latest) / 1000, totalConnectedSec: (read - latest + earliest - midnight(day)) / 1000 });
      const inApril = (held: object, start: string | null = march, days: HistoryDay[] = [], bytes = "600000") => buildYearReport({
        days: [...days, measuredDay(at, 100, HOUR, [counted(at, bytes, start, undefined, held)])], hours: [],
        policy: historyPreset("standard"), now, since: null, current: null }).traffic!.months[3]?.router?.bytes;
      const known = between(from - 2 * HOUR, from + HOUR);

      it("shows December as a router counted it that cleared itself on the 1st and still names a day in November", () => {
        const read = new Date(2026, 11, 24, 13, 44, 27).getTime(), day = "2026-11-13", year = new Date(2027, 0, 1).getTime();
        const held = { cleared: day, connectedSec: 2036051, totalConnectedSec: 3547601 };
        assert.equal(new Date(read - held.connectedSec * 1000).getTime(), new Date(2026, 11, 1, 0, 10, 16).getTime());
        assert.equal(new Date(midnight(day) + (held.totalConnectedSec - held.connectedSec) * 1000).getTime(), new Date(2026, 10, 30, 11, 52, 30).getTime());
        // Two days an earlier version read, then the first reading after the upgrade
        const old = [new Date(2026, 11, 22, 23, 59), new Date(2026, 11, 23, 23, 59)].map((d, i) =>
          measuredDay(d.getTime(), 50_000_000_000, 20 * HOUR, [earlier(d.getTime(), String(1_300_000_000_000 + i * 60_000_000_000), day)]));
        const first = measuredDay(read, 15_964_116_992, 13 * HOUR, [counted(read, "1439377046311", day, undefined, held)]);
        const shown = (days: HistoryDay[], seen: number) => {
          const data = buildYearReport({ days, hours: [], policy: historyPreset("standard"), now: Math.min(seen, year - 1), generatedAtMs: seen, since: null, current: null });
          assert.equal(validReport(data), true);
          assert.doesNotMatch(JSON.stringify(data), /onnectedSec/, "how long it was connected stays in the journal");
          return data.traffic!.months[11]!;
        };
        assert.equal(shown(old, read + MINUTE).router, undefined, "nothing an earlier version kept shows it");
        const now24 = shown([...old, first], read + MINUTE);
        assert.deepEqual(now24.router, { bytes: 1_439_377_046_311, down: null, up: null, at: read });
        assert.equal(now24.bytes, 115_964_116_992);
        // The month goes on to its last reading, and keeps that when the router has cleared the counter on 1 January
        const seconds = (ms: number) => ({ cleared: day, connectedSec: held.connectedSec + Math.floor((ms - read) / 1000), totalConnectedSec: held.totalConnectedSec + Math.floor((ms - read) / 1000) });
        const last = year - 5 * MINUTE, rest = measuredDay(last, 1000, HOUR, [counted(last, "1900000000000", day, undefined, seconds(last))]);
        const january = (ms: number, bytes: string) => period(year + ms, { cycles: [counted(year + ms, bytes, day, undefined, { ...seconds(year + ms), connectedSec: ms / 1000 })] });
        for (const days of [[], [january(5 * MINUTE, "2000000")], [january(5 * MINUTE, "2000000"), january(20 * DAY, "2500000000000")]]) {
          const december31 = shown([...old, first, rest, ...days], year + 21 * DAY);
          assert.equal(december31.router?.bytes, 1_900_000_000_000);
          assert.equal(december31.router?.until, undefined);
        }
      });

      it("holds the start of the count to 14 hours on either side of the month's", () => {
        assert.equal(inApril(known), 600_000);
        assert.equal(inApril(between(from - 14 * HOUR, from + HOUR)), 600_000);
        assert.equal(inApril(between(from - 14 * HOUR - 1000, from + HOUR)), undefined);
        assert.equal(inApril(between(from - 2 * HOUR, from + 14 * HOUR)), 600_000);
        assert.equal(inApril(between(from - 2 * HOUR, from + 14 * HOUR + 1000)), undefined);
      });

      it("shows nothing where the times cannot be of these counters", () => {
        // Connected for longer in the month than in all. The day it names is before the month, so this alone puts the start too early
        assert.equal(inApril({ ...known, totalConnectedSec: known.connectedSec - 1 }), undefined);
        // Connected for longer than since the day it names: that is not when the total was cleared
        assert.equal(inApril(between(from + HOUR, from + HOUR)), 600_000);
        assert.equal(inApril(between(from + HOUR + 1000, from + HOUR)), undefined);
        assert.equal(inApril({ ...known, cleared: null }), undefined);
        // Either of the two not reported
        for (const key of ["connectedSec", "totalConnectedSec"]) assert.equal(inApril({ ...known, [key]: undefined }), undefined, key);
        assert.equal(inApril({ cleared: march }), undefined);
      });

      it("does not take a counter for the month's that was not cleared since, however long the line was down", () => {
        // Cleared by hand on 13 March with the total, and connected just as long as April has lasted
        const same = (at - from) / 1000;
        assert.equal(inApril({ cleared: march, connectedSec: same, totalConnectedSec: same }), undefined);
      });

      it("does not take a counter for the month's that was cleared by hand in the middle of it", () => {
        const since = (at - t(4, 10, 9)) / 1000, both = { connectedSec: since, totalConnectedSec: since };
        // Whether the router names that day or still the one before
        assert.equal(inApril({ cleared: "2026-04-10", ...both }, "2026-04-10"), undefined);
        assert.equal(inApril({ cleared: march, ...both }), undefined);
      });

      it("does not take it when another SIM card or router was read in the month, before it or after", () => {
        const other = (day: number, held: object = {}) => [period(t(4, day), { cycles: [counted(t(4, day), "500000", march, undefined, { cleared: march, source: "cbbbbbb", ...held })] })];
        const own = { ...known, source: "caaaaaa" };
        assert.equal(inApril(own), 600_000);
        assert.equal(inApril(own, march, other(5)), undefined);
        assert.equal(inApril(own, march, [period(at + HOUR / 2, { cycles: [counted(at + HOUR / 2, "700000", march, undefined, { cleared: march, source: "cbbbbbb" })] })]), undefined);
        assert.equal(inApril(own, march, other(5, { source: "caaaaaa" })), 600_000);
        assert.equal(inApril(own, march, other(5, { source: "caaaaaa", closed: true })), undefined);
      });

      it("does not take it when the start moved in the month though the count did not fall", () => {
        const before = (start: string | null) => [period(t(4, 5), { cycles: [counted(t(4, 5), "500000", start, undefined, { cleared: start })] })];
        assert.equal(inApril(known, march, before(march)), 600_000);
        for (const start of ["2026-03-20", "2026-04-01", null]) assert.equal(inApril(known, march, before(start)), undefined, String(start));
      });

      it("leaves readings from before the month to the counter before it, though the count was never seen to fall", () => {
        // Nobody read the router over the 1st, and by the 14th the new count is above the old one
        const old = (ms: number) => [period(from - ms, { cycles: [counted(from - ms, "400000", march, undefined, { cleared: march })] })];
        for (const ms of [12 * DAY, 15 * HOUR, 13 * HOUR]) assert.equal(inApril(known, march, old(ms)), 600_000);
      });

      it("says it for all of the month that was read of the counter, not only for the reading that shows it", () => {
        const later = t(4, 14, 11) + 20 * MINUTE;
        // Down for so long since that the last reading alone no longer shows it
        const data = buildYearReport({ days: [measuredDay(t(4, 3), 100, HOUR, [counted(t(4, 3), "500000", march, undefined, between(from - HOUR, from + HOUR, march, t(4, 3)))]),
          period(later, { cycles: [counted(later, "900000", march, undefined, between(from - HOUR, from + 3 * DAY, march, later))] })],
          hours: [], policy: historyPreset("standard"), now, since: null, current: null });
        assert.equal(data.traffic!.months[3]?.router?.bytes, 900_000);
      });

      const GB = 1e9;
      const date = (m: number, d: number, h = 0, min = 0) => new Date(2026, m - 1, d, h, min).getTime();
      /** A reading of `gb` with the day the router names and how long it was connected, in the month and in all. */
      const read = (when: number, gb: number, day: string | null, month?: number, total?: number, more: object = {}) =>
        period(when, { cycles: [counted(when, String(gb * GB), day, undefined, { cleared: day, connectedSec: month, totalConnectedSec: total, ...more })] });
      /** What the months of 2026 show of the router's count, in GB, with some usage of FengSui's own so that there is any. */
      const shownIn = (month: number, ...days: HistoryDay[]) => {
        const seen = Math.max(...days.map(d => d.last)) + HOUR;
        const data = buildYearReport({ days: [...days, period(days.at(-1)!.epochMs + 6000, { traffic: traffic(1) })], hours: [], policy: historyPreset("standard"),
          now: Math.min(seen, date(13, 1) - 1), generatedAtMs: seen, since: null, current: null });
        const bytes = data.traffic!.months[month - 1]!.router?.bytes;
        return bytes === undefined ? undefined : bytes / GB;
      };
      const seconds = (from: number, to: number) => (to - from) / 1000;

      it("takes a time of nothing for no time at all: some routers never count it", () => {
        // In the month's first 14 hours the count would seem to have begun just now, whatever it holds
        const day = "2026-11-13", when = date(12, 1, 10);
        assert.equal(shownIn(12, read(when, 3000, day, 0, seconds(date(11, 13, 12), when))), undefined);
        assert.equal(shownIn(12, read(date(11, 20), 400, "2026-11-01", 0, 0), read(when, 600, "2026-12-01", 0, 0)), undefined);
        assert.equal(shownIn(12, read(when, 3000, day, 9 * 3600, 9 * 3600 + seconds(date(11, 13), date(12, 1)))), 3000);
      });

      it("leaves a router that names the 1st to its date: earlier readings can show that nothing was cleared then", () => {
        const when = date(12, 1, 10), since = 9 * 3600;
        assert.equal(shownIn(12, read(date(11, 20), 400, "2026-11-01"), read(when, 600, "2026-12-01", since, since)), undefined);
        assert.equal(shownIn(12, read(when, 600, "2026-12-01", since, since)), 600);
      });

      it("does not take a counter for the month's that was running before the last reading of the month before", () => {
        // Used since 1 November. On the 16th the monthly count alone was cleared, after 15 days of connection, and the line was down from the 20th to 6 December
        const day = "2026-11-16", before = 15 * 86400, held = seconds(date(11, 16), date(11, 20, 23, 59)), later = held + 14 * 86400;
        const last = read(date(12, 20), 1500, day, later, before + later);
        assert.equal(shownIn(12, last), 1500, "nothing shows it without a reading from before the month");
        assert.equal(shownIn(12, read(date(11, 20, 23, 59), 500, day, held, before + held), last), undefined);
        // Nor when an earlier one shows it, and those after it say nothing
        assert.equal(shownIn(12, read(date(11, 18), 300, day, 2 * 86400, before + 2 * 86400), read(date(11, 20, 23, 59), 500, day), last), undefined);
        // Of totals cleared at another time, or read as the counter began, a reading shows nothing
        assert.equal(shownIn(12, read(date(11, 20, 23, 59), 500, "2026-11-15", held, before + held), last), 1500);
        assert.equal(shownIn(12, read(date(11, 16), 500, day, 0, before), last), 1500);
        // Nor does another router's, whatever its totals
        const other = read(date(11, 20, 23, 59), 500, day, held, before + held, { source: "cbbbbbb" });
        assert.equal(shownIn(12, other, read(date(12, 20), 1500, day, later, before + later, { source: "caaaaaa" })), 1500);
      });

      it("takes a counter cleared over New Year while FengSui was not running, above the old count or below it", () => {
        const day = "2025-11-13", old = new Date(2025, 11, 28).getTime(), total = (when: number) => seconds(new Date(2025, 10, 13).getTime(), when);
        const month = (when: number) => seconds(date(1, 1), when);
        for (const count of [300, 1500]) {
          const january = read(date(1, 20), count, day, month(date(1, 20)), total(date(1, 20)));
          const december = read(old, 900, day, seconds(new Date(2025, 11, 1).getTime(), old), total(old));
          assert.equal(shownIn(1, december, january), count);
          assert.equal(shownIn(1, december, read(date(1, 3), count / 10, day, month(date(1, 3)), total(date(1, 3))), january), count);
        }
      });

      it("goes by readings taken in the month alone", () => {
        const none = read(at, 600, march);
        const proof = (when: number, gb: number, began: number) => read(when, gb, march, seconds(began, when), seconds(midnight(march), when));
        assert.equal(shownIn(4, none, proof(at + MINUTE, 601, from)), 601);
        // An hour before it, or in the month after it
        assert.equal(shownIn(4, proof(from - HOUR, 1, from - 8 * HOUR), none), undefined);
        assert.equal(shownIn(4, none, proof(t(5, 2), 900, from)), undefined);
      });

      it("does not take a stretch read on from more than 14 hours before the month", () => {
        const across = (firstAt: number) => shownIn(4, read(t(4, 2), 5, march, seconds(from, t(4, 2)), seconds(midnight(march), t(4, 2)), { firstBytes: "1", firstAt }));
        assert.equal(across(from - 14 * HOUR), 5);
        assert.equal(across(from - 14 * HOUR - 1), undefined);
      });
    });

    describe("a router that goes on naming an old day after it cleared the counter", () => {
      const old = "2025-11-13", start = monthStart(1), last = t(1, 31, 23);
      const january = (...days: HistoryDay[]) => report([
        period(start - 3000, { cycles: [counted(start - 3000, "900000000", old, undefined, { cleared: old })] }),
        period(start + 2000, { cycles: [counted(start + 2000, "1", old, undefined, { cleared: old, separate: true })] }), ...days,
      ]).traffic!.months[0]?.router?.bytes;
      const read = (at: number, bytes: string, day: string | null = old) => measuredDay(at, 100, HOUR, [counted(at, bytes, day, undefined, { cleared: day })]);

      it("has its count shown where FengSui saw it cleared as the month began", () => {
        assert.equal(january(read(last, "5000")), 5000);
        assert.equal(january(read(t(1, 10), "3000"), read(last, "5000")), 5000);
      });

      it("does not when it names another day in the middle of the month", () => {
        for (const day of ["2026-01-15", "2025-12-15", null]) {
          assert.equal(january(read(t(1, 10), "3000"), read(t(1, 25), "5000", day)), undefined, String(day));
          assert.equal(january(read(t(1, 10), "3000", day), read(t(1, 25), "5000", day)), undefined, String(day));
        }
      });
    });

    describe("a clear that FengSui saw, after which the router names a day", () => {
      const before = new Date(2026, 1, 28, 20).getTime(), after = t(3, 1, 10), last = t(3, 20);
      const march = (old: string | null, day: string | null, then: string | null = day, held: (at: number) => object = () => ({})) => report([
        period(before, { cycles: [counted(before, "900000", old, undefined, { cleared: old })] }),
        period(after, { cycles: [counted(after, "40000", day, undefined, { cleared: day, ...held(after) })] }),
        measuredDay(last, 100, HOUR, [counted(last, "300000", then, undefined, { cleared: then, ...held(last) })]),
      ]).traffic!.months[2]?.router?.bytes;

      it("is none of this counter when that is a new day and not the 1st: another card or router, most likely", () => {
        assert.equal(march("2026-02-13", "2026-02-20"), undefined);
        assert.equal(march(null, "2026-02-20"), undefined);
        // Its connection times say the same
        assert.equal(march("2026-02-13", "2026-02-20", undefined, at => {
          const since = (at - new Date(2026, 1, 20).getTime()) / 1000;
          return { connectedSec: since, totalConnectedSec: since };
        }), undefined);
      });

      it("counts when the day stays as it was, is the 1st, or was never named", () => {
        assert.equal(march("2026-02-13", "2026-02-13"), 300_000);
        assert.equal(march("2026-02-13", "2026-03-01"), 300_000);
        assert.equal(march(null, null), 300_000);
        assert.equal(march("2026-02-13", null), 300_000);
      });

      it("counts by the 1st where the router names that only some time after the clear", () => {
        assert.equal(march("2026-02-01", "2026-02-01", "2026-03-01"), 300_000);
      });

      it("counts when the router stops naming one: the start is then worked out from the billing day, and is not its word", () => {
        // Its clock is eight hours ahead: it clears at four in the afternoon, when the billing day still gives 1 February
        const cleared = monthStart(3) - 8 * HOUR;
        assert.equal(report([
          period(cleared - 5000, { cycles: [counted(cleared - 5000, "900000", "2026-02-13", undefined, { cleared: "2026-02-13" })] }),
          period(cleared, { cycles: [counted(cleared, "10", "2026-02-01")] }),
          measuredDay(last, 100, HOUR, [counted(last, "300000", "2026-03-01")]),
        ]).traffic!.months[2]?.router?.bytes, 300_000);
      });

      it("goes by the first day the router names of the counter, though its first readings named none", () => {
        const cleared = monthStart(3) - 8 * HOUR;
        // Until it names a day the start is worked out from the billing day, and that can be the very day it then names
        const shown = (then: string) => report([
          period(cleared - 5000, { cycles: [counted(cleared - 5000, "900000", "2026-02-13", undefined, { cleared: "2026-02-13" })] }),
          period(cleared, { cycles: [counted(cleared, "40000", then === "2026-03-01" ? "2026-02-01" : then)] }),
          period(monthStart(3) + 5000, { cycles: [counted(monthStart(3) + 5000, "41000", then, undefined, { cleared: then })] }),
          measuredDay(last, 100, HOUR, [counted(last, "300000", then, undefined, { cleared: then })]),
        ]).traffic!.months[2]?.router?.bytes;
        assert.equal(shown("2026-02-01"), undefined);
        assert.equal(shown("2026-02-13"), 300_000);
        assert.equal(shown("2026-03-01"), 300_000);
      });

      it("keeps a month whose counter first names a day after the month is over", () => {
        // What the router says in April is not March's to lose: a month keeps its number once it is over
        const april = t(4, 10);
        const shown = (later: HistoryDay[]) => report([
          period(before, { cycles: [counted(before, "900000", "2026-02-13", undefined, { cleared: "2026-02-13" })] }),
          period(after, { cycles: [counted(after, "40000", null)] }),
          measuredDay(last, 100, HOUR, [counted(last, "300000", null)]),
          ...later,
        ]).traffic!.months[2]?.router?.bytes;
        assert.equal(shown([]), 300_000);
        assert.equal(shown([period(april, { cycles: [counted(april, "500000", "2026-04-13", undefined, { cleared: "2026-04-13" })] })]), 300_000);
      });

      it("does not take a start worked out before the clear for a day the router had named", () => {
        assert.equal(report([
          period(before, { cycles: [counted(before, "900000", "2026-02-01")] }),
          period(after, { cycles: [counted(after, "40000", "2026-02-01", undefined, { cleared: "2026-02-01" })] }),
          measuredDay(last, 100, HOUR, [counted(last, "300000", "2026-02-01", undefined, { cleared: "2026-02-01" })]),
        ]).traffic!.months[2]?.router?.bytes, undefined);
      });

      it("counts beside a reading an earlier version left, which kept the start alone", () => {
        const shown = (old: object, now: object) => report([
          period(before, { cycles: [{ ...earlier(before, "900000", "2026-02-13"), ...old }] }),
          period(after, { cycles: [{ ...earlier(after, "40000", "2026-02-13"), ...now }] }),
          measuredDay(last, 100, HOUR, [counted(last, "300000", "2026-02-13", undefined, { cleared: "2026-02-13" })]),
        ]).traffic!.months[2]?.router?.bytes;
        assert.equal(shown({ cleared: "2026-02-13" }, {}), 300_000);
        assert.equal(shown({}, { cleared: "2026-02-13" }), 300_000);
        assert.equal(shown({ start: "2026-02-01" }, { cleared: "2026-02-13" }), undefined);
      });
    });

    describe("readings an earlier version left", () => {
      const december = new Date(2025, 11, 1).getTime(), feb = monthStart(2), last = t(1, 20);
      const row = (reading: ReturnType<typeof earlier>, more: object = {}) => period(reading.at, { ...more, cycles: [reading] });
      const one = (at: number, bytes: string, more: object = {}) => row(earlier(at, bytes, "2026-01-01", more));
      const january = (...days: HistoryDay[]) => {
        const m = report([...days, measuredDay(t(2, 20), 300, HOUR, [])]).traffic!.months[0]!.router;
        return m && [m.bytes, m.until];
      };

      it("count for their month with nothing to vouch for them, and say up to when", () => {
        assert.deepEqual(january(one(t(1, 10), "3000"), one(last, "5000")), [5000, "2026-01-20"]);
        // Up to the month's last minute as well
        assert.deepEqual(january(one(feb - 3000, "9000")), [9000, "2026-01-31"]);
        // A router that tells neither a date nor a billing day
        assert.deepEqual(january(row(earlier(last, "5000", null))), [5000, "2026-01-20"]);
        // One reading is written alike by every version but for the router's date, which this one always notes
        assert.equal(january(one(last, "5000", { cleared: null })), undefined);
      });

      it("never count for a month in which they were not taken, or whose cycle began on another day", () => {
        assert.equal(january(one(feb + HOUR, "5000")), undefined);
        assert.equal(january(row(earlier(last, "5000", "2026-01-15"))), undefined);
        assert.equal(january(row(earlier(last, "5000", "2025-12-15"))), undefined);
      });

      it("do not count when they end within the month's first 14 hours: the router may clear later than that", () => {
        const until = (at: number) => january(one(monthStart(1) + HOUR / 2, "3000"), one(at, "5000"));
        assert.equal(until(monthStart(1) + 14 * HOUR - 1), undefined);
        assert.deepEqual(until(monthStart(1) + 14 * HOUR), [5000, "2026-01-01"]);
      });

      it("do not count when no clear is known since the reading before the month", () => {
        const before = (bytes: string, at = monthStart(1) - HOUR) => january(row(earlier(at, bytes, "2025-12-01")), one(last, "5000"));
        for (const bytes of ["400", "4000", "5001", "6000", "49999"]) assert.equal(before(bytes), undefined, bytes);
        assert.equal(before("4000", december + 20 * 24 * HOUR), undefined);
        assert.deepEqual(before("50000"), [5000, "2026-01-20"]);
        // Cleared, but too long before the month
        assert.equal(january(row(earlier(monthStart(1) - 16 * HOUR, "90000", "2025-12-01")), row(earlier(monthStart(1) - 15 * HOUR, "10", "2025-12-01")), one(last, "5000")), undefined);
      });

      it("do not count when the counter fell in the month, or another router or SIM came", () => {
        assert.equal(january(one(t(1, 10), "90000"), one(last, "5000")), undefined);
        assert.equal(january(one(t(1, 10), "9000"), one(last, "5000")), undefined);
        assert.equal(january(one(t(1, 10), "3000", { closed: true }), one(last, "5000")), undefined);
        assert.equal(january(one(monthStart(1) + HOUR, "3000", { closed: true }), one(last, "5000")), undefined);
        // What came after says nothing of them
        assert.deepEqual(january(one(last, "5000"), row(counted(t(1, 25), "70", "2026-01-01"))), [5000, "2026-01-20"]);
      });

      it("do not count when the router says of the same counter that it was last cleared on another day", () => {
        const next = (cleared: string | null, bytes = "5100") => row(counted(t(1, 25), bytes, "2026-01-01", undefined, { cleared }));
        assert.equal(january(one(last, "5000"), next("2025-06-01")), undefined);
        assert.equal(january(one(last, "5000"), next("2026-01-05")), undefined);
        assert.deepEqual(january(one(last, "5000"), next(null)), [5000, "2026-01-20"]);
        // Another counter by then, or cleared since
        assert.deepEqual(january(one(last, "5000"), next("2025-06-01", "70")), [5000, "2026-01-20"]);
        assert.deepEqual(january(one(last, "5000"), next("2026-01-22")), [5000, "2026-01-20"]);
      });

      it("do not count when the counter was read on both sides of a month's end and went on", () => {
        const after = (at: number, bytes: string, more: object = {}) => row(counted(at, bytes, "2026-02-01", undefined, more));
        const day = feb + 20 * HOUR, kept = [9000, "2026-01-31"];
        // Lost a few unsaved bytes or not
        for (const firstBytes of ["9001", "8990"]) assert.equal(january(one(feb - 3000, "9000"), after(day, "9900", { firstBytes, firstAt: feb + 2000 })), undefined);
        assert.equal(january(one(feb - 14 * HOUR, "9000"), after(day, "9900", { firstBytes: "9001", firstAt: feb + 14 * HOUR })), undefined);
        // It may have been cleared while nobody read it, and have counted past the old value
        assert.deepEqual(january(one(feb - 14 * HOUR - 1, "9000"), after(day, "9900", { firstBytes: "9001", firstAt: feb + 2000 })), [9000, "2026-01-31"]);
        assert.deepEqual(january(one(feb - 3000, "9000"), after(day, "9900", { firstBytes: "9001", firstAt: feb + 14 * HOUR + 1 })), kept);
        assert.deepEqual(january(row(earlier(feb - 6 * HOUR, "8900", "2026-01-01")), row(counted(feb - HOUR, "9000", "2026-01-01")), after(t(2, 3), "9900")), [8900, "2026-01-31"]);
        // Then it is the next month's end that tells
        const march = monthStart(3), gap = after(day, "9900", { firstBytes: "9001", firstAt: feb + 14 * HOUR + 1 });
        const later = report([one(feb - 3000, "9000"), gap, after(march - 3000, "9950"), row(counted(march + 15 * HOUR, "9999", "2026-03-01", undefined, { firstBytes: "9951", firstAt: march + 2000 })),
          measuredDay(t(3, 20), 300, HOUR, [])]).traffic!.months[0]!.router;
        assert.equal(later, undefined);
        // The router says that it cleared
        assert.deepEqual(january(one(feb - 3000, "9000"), after(day, "9900", { firstBytes: "9001", firstAt: feb + 2000, cleared: "2026-02-01" })), kept);
        // Cleared within 14 hours, as by a router whose clock is behind
        assert.deepEqual(january(one(feb - 3000, "9000"), after(feb + 8 * HOUR, "9900", { firstBytes: "9001", firstAt: feb + 2000 }), after(day, "50")), kept);
      });

      it("do not count when the next clear came long before the month's end and the router dates it to the next month", () => {
        const early = (ms: number, cleared = "2026-02-01", before = one(last, "5000")) => january(before,
          row(counted(feb - ms - HOUR, "6000", "2026-01-01")), row(counted(feb - ms, "10", "2026-01-01")), row(counted(feb + HOUR, "700", "2026-02-01", undefined, { cleared })));
        assert.equal(early(6 * 24 * HOUR), undefined);
        assert.equal(early(14 * HOUR + 1), undefined);
        const kept = [5000, "2026-01-20"];
        // A time zone apart, or a clear by hand the router does not date
        assert.deepEqual(early(14 * HOUR), kept);
        assert.deepEqual(early(6 * 24 * HOUR, "2025-12-01"), kept);
        // Nobody saw when it began again
        assert.deepEqual(january(one(last, "5000"), row(counted(feb - 24 * HOUR, "2000", "2026-01-01")), row(counted(feb + HOUR, "2700", "2026-02-01", undefined, { cleared: "2026-02-01" }))), kept);
        // Read after that clear, it was the new count's
        assert.equal(early(6 * 24 * HOUR, "2026-02-01", row(earlier(feb - 9 * 24 * HOUR, "5000", "2026-01-01"))), undefined);
      });

      it("stay when the counter was cleared while nobody read it and holds more by the time it is read again", () => {
        // Recorded on 13 to 20 January at 2.5 a day, then nothing until 15 February, whose count had grown at 5 a day
        const days = [row(earlier(t(1, 13), "31000", "2026-01-01")), row(earlier(t(1, 20), "50000", "2026-01-01"))];
        const later = (day: number, bytes: string) => row(counted(t(2, day), bytes, "2026-02-01", undefined, { cleared: "2026-02-01" }));
        const kept = [50_000, "2026-01-20"];
        assert.deepEqual(january(...days), kept);
        assert.deepEqual(january(...days, later(8, "37000")), kept);
        assert.deepEqual(january(...days, later(15, "72000"), later(16, "77000")), kept);
      });

      it("are found not to be December's by the start of February, when nobody read the counter at New Year", () => {
        // December's, whose end nobody saw. Only the 1st of February shows that the counter is not cleared
        const year = monthStart(1), days = [row(earlier(december + 20 * 24 * HOUR, "9000", "2025-12-01")), measuredDay(december + 21 * 24 * HOUR, 300, HOUR, []),
          ...[t(1, 4), feb - 3000].map((at, i) => row(counted(at, String(9100 + i), "2026-01-01")))];
        const shown = (...more: HistoryDay[]) => buildYearReport({ days: [...days, ...more], hours: [], policy: historyPreset("standard"), now: year - 1, generatedAtMs: t(2, 3), since: null, current: null }).traffic!.months[11]!.router?.bytes;
        assert.equal(shown(), 9000);
        assert.equal(shown(row(counted(feb + 15 * HOUR, "9200", "2026-02-01", undefined, { firstBytes: "9102", firstAt: feb + 2000 }))), undefined);
        // With a reading on each day of January in between
        const each = Array.from({ length: 27 }, (_, i) => row(counted(t(1, 4 + i, 12), "9100", "2026-01-01")));
        assert.equal(shown(...each, row(counted(feb + 15 * HOUR, "9200", "2026-02-01", undefined, { firstBytes: "9102", firstAt: feb + 2000 }))), undefined);
      });

      it("vouch for no reading of this version: that needs a clear FengSui saw or the router's date", () => {
        const own = (at: number, bytes: string) => row(counted(at, bytes, "2026-01-01"));
        assert.equal(january(own(last, "9000")), undefined);
        assert.deepEqual(january(one(t(1, 10), "5000"), own(last, "9000")), [5000, "2026-01-10"]);
        // With the router's date the count goes on past them, and is the month's like the rest
        assert.deepEqual(january(one(t(1, 10), "5000"), row(counted(feb - 3000, "9000", "2026-01-01", undefined, { cleared: "2026-01-01" }))), [9000, undefined]);
      });
    });

    describe("another counter that holds more", () => {
      const first = t(1, 10, 9), MB = 1_000_000;
      const january = (a: object, b: object, gapMs = 5 * MINUTE, bytes = 9_000 * MB) => report([...begun(1), measuredDay(first + gapMs, 100, HOUR, [
        counted(first, String(3_000 * MB), "2026-01-01", undefined, a), counted(first + gapMs, String(bytes), "2026-01-01", undefined, b)])]).traffic!.months[0]?.router?.bytes;

      it("is known by the router, SIM card or slot kept with its readings, and not by one that is left out", () => {
        const same = 9_000 * MB;
        assert.equal(january({}, {}), same);
        assert.equal(january({ source: "caaaaaa" }, {}), same);
        assert.equal(january({ source: "caaaaaa s111111" }, { source: "d123456 caaaaaa" }), same);
        assert.equal(january({ source: "caaaaaa" }, { source: "mbbbbbb" }), same);
        assert.equal(january({ source: "caaaaaa" }, { source: "cbbbbbb" }), undefined);
        assert.equal(january({ source: "caaaaaa s111111" }, { source: "caaaaaa s222222" }), undefined);
      });

      it("is known over days on which an earlier version read the counter and kept nothing of whose it is", () => {
        const swapped = (a: object, between: object) => report([...begun(1), period(first, { cycles: [counted(first, "3000", "2026-01-01", undefined, a)] }),
          period(t(1, 12), { cycles: [earlier(t(1, 12), "3100", "2026-01-01", between)] }),
          measuredDay(t(1, 20), 100, HOUR, [counted(t(1, 20), "9000", "2026-01-01", undefined, { source: "cbbbbbb" })])]).traffic!.months[0]?.router?.bytes;
        assert.equal(swapped({ source: "cbbbbbb" }, {}), 9000);
        assert.equal(swapped({}, {}), 9000);
        assert.notEqual(swapped({ source: "caaaaaa" }, {}), 9000);
        // It did see a card change: what came after is another's. Read twice from that card, the count is one again
        const after = report([...begun(1).slice(0, 1), period(monthStart(1) - 2000, { cycles: [counted(monthStart(1) - 2000, "900000001", "2025-12-01", undefined, { source: "caaaaaa", closed: true })] }),
          period(monthStart(1) - 1000, { cycles: [earlier(monthStart(1) - 1000, "800000000", "2025-12-01")] }), period(monthStart(1) + 1000, { cycles: [counted(monthStart(1) + 1000, "7", "2026-01-01", undefined, { source: "cbbbbbb" })] }),
          measuredDay(t(1, 20), 100, HOUR, [counted(t(1, 20), "9000", "2026-01-01", undefined, { source: "cbbbbbb" })])]).traffic!.months[0]?.router?.bytes;
        assert.equal(after, 9000);
      });

      it("is known by a count no line can have reached in the time between two readings", () => {
        // 20 Gbit/s over ten seconds and the minute a router may take to bring its count up to date
        const most = 2_500 * 70_000 * MB / 1000;
        assert.equal(january({}, {}, 10_000, 3_000 * MB + most), 3_000 * MB + most);
        assert.equal(january({}, {}, 10_000, 3_000 * MB + most + 1), undefined);
        // Nor does a counter cleared a few seconds ago hold that much
        const cleared = (bytes: number) => report([period(monthStart(1) - 5000, { cycles: [counted(monthStart(1) - 5000, "9000000000000", "2025-12-01")] }),
          period(monthStart(1) + 5000, { cycles: [counted(monthStart(1) + 5000, String(bytes), "2026-01-01")] }),
          measuredDay(t(1, 20), 100, HOUR, [counted(t(1, 20), "800000000000", "2026-01-01")])]).traffic!.months[0]?.router?.bytes;
        assert.equal(cleared(most), 800_000_000_000);
        assert.equal(cleared(most + 1), undefined);
      });
    });

    it("does not take a counter that went on from December for January's, though the year's own days begin with its new start", () => {
      const year = monthStart(1);
      const december = (at: number, bytes: string): HistoryDay => period(at, { cycles: [counted(at, bytes, "2025-12-01")] });
      // Told from the billing day, the start says January from midnight. The router does not clear the counter
      const days = [december(year - 26 * HOUR, "400000"), december(year - 3000, "500000"),
        period(year + 2000, { first: year + 2000, traffic: { bytes: 100, down: 90, up: 10, measuredMs: HOUR, resets: 0 }, cycles: [counted(t(1, 1, 23), "500900", "2026-01-01")] }),
        period(t(1, 20), { cycles: [counted(t(1, 20), "510000", "2026-01-01")] })];
      const january = (days: HistoryDay[], now: number) => {
        const u = buildYearReport({ days, hours: [], policy: historyPreset("standard"), now, since: null, current: null }).traffic!;
        return [u.months[0]?.router?.bytes, u.cycles.length];
      };
      assert.deepEqual(january(days, t(1, 20) + HOUR), [undefined, 1], "December's readings are in no list of the year");
      // Without December's days nothing shows when the counter began either
      assert.equal(january(days.slice(2), t(1, 20) + HOUR)[0], undefined);
      // December's last reading, though it is of another year, shows the counter cleared at New Year
      assert.deepEqual(january([december(year - 3000, "90000000"), period(year + 2000, { cycles: [counted(year + 2000, "9", "2026-01-01")] }), ...days.slice(2)], t(1, 20) + HOUR), [510_000, 1]);
      days.push(period(t(1, 25), { traffic: { bytes: 100, down: 90, up: 10, measuredMs: HOUR, resets: 0 }, cycles: [counted(t(1, 25), "7000", "2026-01-01", undefined, { separate: true })] }));
      assert.equal(january(days, t(1, 25) + HOUR)[0], undefined, "cleared in the middle of the month: no count is the whole month");
    });

    it("sees a gap in a month whose counter the router cleared hours before FengSui's month ended", () => {
      const february = monthStart(2), month = february - monthStart(1);
      // A router eight hours ahead of a daemon left in UTC. FengSui went on measuring January with the next counter
      const cleared = february - 8 * HOUR;
      const data = (measuredMs: number) => report([
        ...begun(1, -8 * HOUR),
        period(february - 3000, { first: cleared - 6 * HOUR, traffic: { bytes: 100_000, down: 90_000, up: 10_000, measuredMs, resets: 1 },
          cycles: [counted(cleared - 3000, "150000", "2026-01-01"), counted(february - 3000, "500", "2026-01-01")] }),
        period(t(2, 20), { cycles: [counted(t(2, 20), "9000", "2026-02-01")] }),
      ]).traffic!.months[0]?.router?.bytes;
      assert.equal(data(month), undefined);
      assert.equal(data(month - 2 * HOUR), 150_000);
    });

    it("takes the last reading in the month, and nothing a counter that goes on held after it", () => {
      const february = monthStart(2), month = february - monthStart(1), read = february + 8 * HOUR;
      // The router clears eight hours late, and says itself that it still counts January
      const data = (measuredMs: number) => report([
        ...begun(1),
        measuredDay(february - 3000, 100_000, measuredMs, [counted(february - 3000, "120000", "2026-01-01")]),
        period(read, { cycles: [counted(read, "150000", "2026-01-01")] }),
      ]).traffic!.months[0]?.router?.bytes;
      assert.equal(data(month), undefined);
      assert.equal(data(month - HOUR), 120_000);
      // Read across the month's end as one day, the daemon having been in another time zone: January ends where it ends
      const across = report([...begun(1),
        measuredDay(february - 26 * HOUR, 100_000, month, [counted(february - 26 * HOUR, "120000", "2026-01-01")]),
        period(read, { cycles: [counted(read, "150000", "2026-01-01", undefined, { firstBytes: "121000", firstAt: february - HOUR })] })]);
      assert.equal(across.traffic!.months[0]?.router, undefined);
    });

    it("says until when the router was read where its count stops before the month does and nothing else was read in it", () => {
      const early = t(1, 10, 9), next = t(2, 5, 9);
      const data = report([
        ...begun(1),
        measuredDay(early, 100, HOUR, [counted(early, "3000", "2026-01-01", ["2500", "500"])]),
        // Read again only in February, the router counting a new cycle by then
        measuredDay(next, 100, next - new Date(2026, 1, 1).getTime(), [counted(next, "40", "2026-02-01", undefined, { separate: true })]),
      ]);
      assert.deepEqual(data.traffic?.months[0]?.router, { bytes: 3000, down: 2500, up: 500, at: early, until: "2026-01-10" });
      assert.equal(data.traffic?.months[1]?.router, undefined);
      // The month still running is counted so far, as everything in it is
      const running = t(4, 14, 11);
      assert.deepEqual(report([...begun(4), measuredDay(running, 100, HOUR, [counted(running, "3000", "2026-04-01")])]).traffic?.months[3]?.router,
        { bytes: 3000, down: null, up: null, at: running });
      // Last read days ago in the month still running: until then
      const stale = t(4, 3, 9);
      assert.equal(report([...begun(4), measuredDay(stale, 100, HOUR, [counted(stale, "3000", "2026-04-01")])]).traffic?.months[3]?.router?.until, "2026-04-03");
    });

    describe("where the router's month and FengSui's begin seconds or hours apart", () => {
      const SECOND = 1000;
      const february = new Date(2026, 1, 1).getTime();
      const months = (days: HistoryDay[]) => report(days).traffic!.months.map(m => m.router?.bytes);

      /** January's last reading before FengSui's month ends, what is read around the router's clear, and February's last reading. */
      const around = (...between: ReturnType<typeof counted>[]) => months([
        ...begun(1),
        ...[counted(february - 5 * MINUTE, "5000", "2026-01-01"), ...between].map(c => period(c.at, { cycles: [c] })),
        measuredDay(t(2, 20), 20, HOUR, [counted(t(2, 20), "900", "2026-02-01")]),
        // February's own sum has a gap, and January's
        period(t(1, 20), { traffic: { bytes: 300, down: 200, up: 100, measuredMs: HOUR, resets: 0 } }),
      ]).slice(0, 2);

      it("ends January with its own month where the router clears late, whether the start says so or is told from the billing day", () => {
        for (const start of ["2026-01-01", "2026-02-01"]) for (const late of [2 * SECOND, 8 * HOUR]) {
          assert.deepEqual(around(counted(february + late, "5001", start), counted(february + late + 5 * SECOND, "3", "2026-02-01")), [5000, 900]);
        }
      });

      it("takes the count read before the router cleared where it clears early, not what was counted after it", () => {
        for (const early of [8 * SECOND, 8 * HOUR]) {
          // After the clear the router's date is ahead of FengSui's, and the cycle is told from the billing day: still January
          assert.deepEqual(months([
            ...begun(1),
            measuredDay(february - early, 300, HOUR, [counted(february - early, "5000", "2026-01-01"), counted(february - 3 * SECOND, "70", "2026-01-01", undefined, { firstBytes: "1", firstAt: february - early + 5 * SECOND, separate: true })]),
            measuredDay(t(2, 20), 20, HOUR, [counted(t(2, 20), "900", "2026-02-01", undefined, { firstBytes: "71", firstAt: february + 2 * SECOND })]),
          ]).slice(0, 2), [5000, 900]);
        }
      });

      it("takes no reading from before the month, as one labelled in another time zone can be", () => {
        const read = february - 7 * HOUR;
        assert.deepEqual(months([...begun(2, -8 * HOUR), period(read, { cycles: [counted(read, "700", "2026-02-01")] }),
          // Then fewer, and nothing more of February
          period(february + 10 * HOUR, { cycles: [counted(february + 10 * HOUR, "600", "2026-02-01", undefined, { separate: true })] }),
          period(t(3, 20), { traffic: traffic(50) })]).slice(0, 2), [undefined, undefined]);
      });

      it("begins the month with the later of two clears around its start", () => {
        // Cleared by hand at nine in the morning, after the router did so at midnight
        const hand = february + 9 * HOUR;
        assert.deepEqual(around(counted(february + 2 * SECOND, "1", "2026-02-01"), counted(hand - 5 * SECOND, "80", "2026-02-01"),
          counted(hand, "2", "2026-02-01")), [5000, 900]);
      });

      it("places a clear on the month's last day by what an older version kept: after the day began and after the reading before it", () => {
        const evening = february - 4 * HOUR, last = february - 5 * MINUTE;
        const january = (...lastDay: ReturnType<typeof counted>[]) => months([...begun(1),
          measuredDay(t(1, 20), 100, HOUR, [counted(t(1, 20), "3000", "2026-01-01")]),
          period(last, { first: february - 24 * HOUR, cycles: [...lastDay, counted(last, "60", "2026-01-01", undefined, { firstBytes: "2", separate: true })] })])[0];
        // It may have been cleared at one in the morning, by hand: not the router's month
        assert.equal(january(), undefined);
        assert.equal(january(counted(evening, "5000", "2026-01-01")), 5000);
      });

      it("does not take a counter cleared more than 14 hours into the month", () => {
        const late = (ms: number) => around(counted(february + ms - 5 * SECOND, "5070", "2026-01-01"), counted(february + ms, "3", "2026-02-01"));
        assert.deepEqual(late(14 * HOUR), [5000, 900]);
        assert.deepEqual(late(15 * HOUR), [5000, undefined]);
      });
    });

    it("gives no directions for a month whose directions do not add up to the router's count of it", () => {
      const at = t(1, 31, 23);
      const data = report([
        ...begun(1),
        measuredDay(at, 300, HOUR, [counted(at, "5000", "2026-01-01", ["4000", "900"])]),
        period(t(2, 7), { traffic: traffic(50, 30, 20) }),
      ]);
      assert.deepEqual(data.traffic?.months[0]?.router, { bytes: 5000, down: null, up: null, at });
      assert.deepEqual(data.traffic?.shown, { bytes: 5050, down: null, up: null });
    });

    it("reads a saved copy only when its shown numbers agree with one another", () => {
      const at = t(1, 10, 9);
      const data = report([
        ...begun(1),
        measuredDay(at, 300, HOUR, [counted(at, "5000", "2026-01-01", ["4000", "1000"])]),
        period(t(2, 7), { traffic: traffic(50, 30, 20) }),
      ]);
      assert.equal(data.traffic?.months[0]?.router?.until, "2026-01-10");
      assert.equal(validReport(data), true);
      type Traffic = NonNullable<typeof data.traffic>;
      const changed = (change: (traffic: Traffic) => void): boolean => {
        const copy = structuredClone(data);
        change(copy.traffic!);
        return validReport(copy);
      };
      // Never less than FengSui measured itself
      assert.equal(changed(u => { u.months[0]!.router!.bytes = 300; u.shown!.bytes = 350; }), false);
      // The year is its months as shown, and is said exactly when a month shows the router's count
      assert.equal(changed(u => { u.shown!.bytes = 5051; }), false);
      assert.equal(changed(u => { delete u.shown; }), false);
      assert.equal(changed(u => { delete u.months[0]!.router; }), false);
      assert.equal(changed(u => { u.shown!.down = null; }), false);
      assert.equal(changed(u => { u.months[0]!.router!.until = "the 10th"; }), false);
      assert.equal(changed(u => { u.months[0]!.router!.until = "2026-01-32"; }), false);
      assert.equal(changed(u => { u.months[0]!.router!.until = "2026-03-09"; }), false);
      // Directions that do not add up to the count are not given
      assert.equal(changed(u => { u.months[0]!.router!.down = 1; u.months[0]!.router!.up = 1; u.shown!.down = null; u.shown!.up = null; }), false);
      assert.equal(changed(u => { u.months[0]!.router!.up = null; u.shown!.down = null; u.shown!.up = null; }), false);
      assert.equal(changed(u => { u.months[0]!.router!.up = null; u.months[0]!.router!.down = null; u.shown!.down = null; u.shown!.up = null; }), true);
    });

    it("takes the last reading of a cycle that went on over several days", () => {
      const first = t(1, 10, 9), last = t(1, 12, 9);
      const data = report([
        ...begun(1),
        measuredDay(first, 100, HOUR, [counted(first, "1000", "2026-01-01", ["800", "200"])]),
        measuredDay(last, 100, HOUR, [counted(last, "3000", "2026-01-01", ["2500", "500"])]),
      ]);
      // The month is over and the router was last read on the 12th: the count is the month's up to that day, and says so
      assert.deepEqual(data.traffic?.months[0]?.router, { bytes: 3000, down: 2500, up: 500, at: last, until: "2026-01-12" });
      assert.equal(data.traffic?.cycles.length, 1);
      assert.deepEqual(Object.keys(data.traffic!.cycles[0]!).sort(), ["at", "bytes", "limit", "over", "start"], "the list of cycles is as it was");
    });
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
