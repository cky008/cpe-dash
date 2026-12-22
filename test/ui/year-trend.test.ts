import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { type HistoryDay, calendarDate, dayStart } from "../../src/history-period.ts";
import { TimeSeriesRingBuffer } from "../../src/timeseries.ts";
import { PHONE, isOpen, literal, sidewaysOverflow, signIn, visible, world } from "./console-helpers.ts";
import { setup, step, teardown } from "./hooks.ts";

describe("report dates with only a history curve, in a browser", () => {
  let chrome: ChromeHandle | null = null;
  let page: Page;

  setup(async () => {
    const launched = await step("headless Chrome", () => launchChrome());
    chrome = launched;
    page = await step("a browser tab", () => openPage(launched));
  });

  teardown(async () => {
    const running = chrome;
    if (running) await step("closing Chrome", () => closeChrome(running));
  });

  // Noon two days ago: inside the retention and, except in the first days of January, in this year.
  const now = new Date();
  const old = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 12);
  const date = calendarDate(old);
  const year = old.getFullYear();
  function curve(): TimeSeriesRingBuffer {
    const series = new TimeSeriesRingBuffer();
    for (let i = 0; i < 120; i++) {
      const tsMs = old.getTime() + i * 60_000;
      series.push({ tsMs, downloadBps: i === 30 ? 90_000_000 : 10_000_000, uploadBps: null, lteRsrpDbm: -100, lteSinrDb: null,
        nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: 41 }, tsMs);
    }
    return series;
  }
  const text = (selector: string) => page.evaluate<string>(`document.querySelector(${literal(selector)}).textContent`);

  it("shows the speed, signal and temperature that remain, says why usage is blank and opens the history chart", async () => {
    const d = await world();
    try {
      const archive = d.stack.core.reports!, preview = archive.preview.bind(archive), series = curve();
      archive.preview = (_, _year, at) => preview({ timeseries: series, getCachedTelemetry: () => null }, year, at);
      await signIn(page, d, PHONE);
      await page.click('[data-action="open-year"]');
      await page.waitUntil("!!document.querySelector('#yearDialog [data-year=usage]')", "analysis");
      assert.ok(await page.evaluate("!!document.querySelector('#yearDialog [data-year=create]:enabled')"));
      assert.match(await text("#yearDialog .yr-period"), new RegExp(`Only the history curve is available, from ${date}`));
      assert.match(await text("#yearDialog .yr-content"), /Curve-only dates1/);

      await page.click("#yearDialog [data-year=usage]");
      const day = await text("#yearDialog [data-chart=curve]");
      assert.match(day, /No usage was recorded on this day/);
      assert.match(day, /90\.0 Mbps · within /);
      assert.ok(!await page.evaluate<boolean>("!!document.querySelector('#yearDialog [data-chart=hours]')"));
      assert.match(await page.evaluate<string>("document.querySelector('#yearDialog [data-chart=days] [aria-pressed=true][data-slot]').title"),
        new RegExp(`^${date} · Curve only, no usage$`));
      assert.doesNotMatch(await text("#yearDialog .yr-content"), /\b0(\.0+)? (B|KiB|MiB)\b/);
      await page.click("#yearDialog [data-year=radio]");
      assert.match(await text("#yearDialog [data-chart=signal]"), /-100 dBm/);
      await page.click("#yearDialog [data-year=activity]");
      assert.match(await text("#yearDialog .yr-content"), /41 °C/);
      assert.equal(await sidewaysOverflow(page), 0);

      await page.click("#yearDialog [data-year=usage]");
      await page.click("#yearDialog [data-chart=curve] [data-year=trend]");
      await page.waitUntil("!" + isOpen("yearDialog"), "dialog closed");
      await page.waitUntil(`document.querySelector('#chartsCard input[type=datetime-local]').value.startsWith(${literal(date)})`, "the date on the chart");
      assert.equal(await page.evaluate("document.activeElement.matches('#chartsCard .fs-chart')"), true);

      // The same from the full page: the dashboard has to come back first.
      await page.evaluate("location.hash = 'analysis'; true");
      await page.waitUntil("!!document.querySelector('#analysisView [data-year=radio]')", "analysis page");
      await page.click("#analysisView [data-year=radio]");
      await page.click("#analysisView .yr-content [data-year=trend]");
      await page.waitUntil(`${visible("dashboardView")} && document.activeElement.matches('#chartsCard .fs-chart')`, "chart on the dashboard");
      assert.deepEqual(page.exceptions, []);
    } finally { await d.close(); }
  });

  it("clears the chart and points to the reason when a date's curve is no longer kept", async () => {
    const d = await world();
    try {
      await signIn(page, d, PHONE);
      const lines = "[...document.querySelectorAll('#chartsCard .fs-chart.h-56 path.line')].filter(p => p.getAttribute('d')).length";
      await page.waitUntil(lines + " > 0", "the last hour on the chart");
      const from = new Date(year - 20, 0, 1).getTime();
      await page.evaluate(`document.dispatchEvent(new CustomEvent("fengsui:history", { detail: { fromMs: ${from}, toMs: ${from + 3_600_000}, metric: "throughput" } })); true`);
      assert.equal(await page.evaluate("document.activeElement.id"), "chartRangeError");
      assert.notEqual(await text("#chartRangeError"), "");
      assert.equal(await page.evaluate(lines), 0);
      assert.deepEqual(page.exceptions, []);
    } finally { await d.close(); }
  });

  it("says that an old bucket covers two dates together and does not call it left out on the first day of statistics", async () => {
    const d = await world();
    try {
      const archive = d.stack.core.reports!, preview = archive.preview.bind(archive), series = curve();
      const next = new Date(year, old.getMonth(), old.getDate() + 1, 12), at = next.getTime(), through = calendarDate(next);
      series.journal.restore({ usageHour: [], usageDay: [{ epochMs: dayStart(next), date: through, hour: 0, first: at, last: at + 5000,
        traffic: { bytes: 33_554_432, down: 33_554_432, up: 0, measuredMs: 5000, resets: 0 } }] }, series.policy, at + 5000);
      archive.preview = (_, _year, clock) => {
        const result = preview({ timeseries: series, getCachedTelemetry: () => null }, year, clock);
        const { trend } = result.report;
        if (trend) {
          trend.metrics = {};
          for (const part of trend.days) Object.assign(part, { through, shared: true, hours: null });
        }
        return result;
      };
      await signIn(page, d, PHONE);
      await page.click('[data-action="open-year"]');
      await page.waitUntil("!!document.querySelector('#yearDialog [data-year=usage]')", "analysis");
      await page.click("#yearDialog [data-year=usage]");
      const first = await text("#yearDialog .yr-split");
      assert.match(first, /32\.00 MiB/);
      assert.match(first, /also includes readings already in the statistics/);
      assert.doesNotMatch(first, /leave it out/);
      await page.click('#yearDialog .yr-picker [data-step="-1"]');
      assert.match(await text("#yearDialog [data-chart=curve]"), new RegExp(`These readings cover ${date} and ${through} together`));
      assert.deepEqual(page.exceptions, []);
    } finally { await d.close(); }
  });

  it("offers no chart for a curve of less than a minute", async () => {
    const d = await world();
    try {
      const archive = d.stack.core.reports!, preview = archive.preview.bind(archive);
      const series = new TimeSeriesRingBuffer();
      for (let at = old.getTime(); at < old.getTime() + 30_000; at += 5000) series.push({ tsMs: at, downloadBps: 10_000_000, uploadBps: null,
        lteRsrpDbm: null, lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: null }, at);
      archive.preview = (_, _year, at) => {
        const result = preview({ timeseries: series, getCachedTelemetry: () => null }, year, at);
        // What is left when the statistics began within that minute.
        for (const part of result.report.trend?.days ?? []) part.toMs = part.fromMs + 35_000;
        return result;
      };
      await signIn(page, d, PHONE);
      await page.click('[data-action="open-year"]');
      await page.waitUntil("!!document.querySelector('#yearDialog [data-year=usage]')", "analysis");
      await page.click("#yearDialog [data-year=usage]");
      assert.match(await text("#yearDialog [data-chart=curve]"), /No usage was recorded on this day/);
      assert.equal(await page.evaluate("document.querySelectorAll('#yearDialog [data-year=trend]').length"), 0);
      assert.deepEqual(page.exceptions, []);
    } finally { await d.close(); }
  });

  it("adds one chapter to the story instead of an empty cover", async () => {
    const d = await world();
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `{ const clock = Date.now, offset = new Date(${year}, 11, 28, 12).getTime() - clock(); Date.now = () => clock() + offset; }`,
    });
    try {
      const archive = d.stack.core.reports!, preview = archive.preview.bind(archive), series = curve();
      archive.preview = (_, _year, at) => preview({ timeseries: series, getCachedTelemetry: () => null }, year, at);
      await signIn(page, d, PHONE);
      await page.evaluate("location.hash = 'year'; true");
      await page.waitUntil("!!document.querySelector('#yearView [data-chapter=curve]')", "curve chapter");
      assert.ok(!await page.evaluate<boolean>("!!document.querySelector('#yearView .yr-cover')"));
      const chapter = await text("#yearView [data-chapter=curve]");
      assert.match(chapter, /some or all hours have only a curve/);
      assert.match(chapter, /FengSui does not estimate them/);
      assert.match(await text("#yearView [data-chapter=speed]"), /Peak recorded within /);
      assert.equal(await sidewaysOverflow(page), 0);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await d.close();
    }
  });

  it("opens an older copy as it was saved and calls its dates unknown", async () => {
    const d = await world();
    try {
      const archive = d.stack.core.reports!, at = old.getTime();
      const series = new TimeSeriesRingBuffer();
      const usageDay: HistoryDay = { epochMs: dayStart(old), date, hour: 0, first: at, last: at + 5000,
        traffic: { bytes: 33_554_432, down: 33_554_432, up: 0, measuredMs: 5000, resets: 0 } };
      series.journal.restore({ usageHour: [], usageDay: [usageDay] }, series.policy, at + 5000);
      const ref = await archive.capture({ timeseries: series, getCachedTelemetry: () => null }, at + 5000);
      const get = archive.get.bind(archive), preview = archive.preview.bind(archive);
      archive.preview = (source, _year, clock) => preview(source, year, clock);
      archive.get = id => {
        const report = get(id);
        if (!report) return report;
        const { trend: _trend, dates: _dates, ...older } = report;
        return older;
      };
      await signIn(page, d, PHONE);
      await page.evaluate("location.hash = 'analysis'; true");
      const copies = "document.querySelector('#analysisView [data-year=copies]')";
      await page.waitUntil(`${copies}?.options.length === 2`, "saved copy");
      await page.evaluate(`${copies}.value = ${literal(ref.id)}; ${copies}.dispatchEvent(new Event('change')); true`);
      await page.waitUntil(`${copies}?.value === ${literal(ref.id)}`, "older copy");
      assert.match(await text("#analysisView .yr-limited"), /these are unknown/);
      await page.click("#analysisView [data-year=usage]");
      const missing = date.endsWith("-01-01") ? `${year}-01-02` : `${year}-01-01`;
      await page.evaluate(`(() => {
        const input = document.querySelector('#analysisView .yr-picker input[type=date]');
        input.value = ${literal(missing)};
        input.dispatchEvent(new Event('change'));
        return true;
      })()`);
      assert.match(await text("#analysisView .yr-intraday [role=status]"), /does not say whether that day had a curve/);
      assert.deepEqual(page.exceptions, []);
    } finally { await d.close(); }
  });
});
