import type { TimeSeriesBucketPoint, TimeSeriesPreset } from "../../../src/api-contract.ts";
import { DASH, formatBitRate, formatClock, formatDuration, formatSigned, joinScaled, parseDateTimeLocalValue, toDateTimeLocalValue, toMbps } from "../core/format.ts";
import { type LiveSample, seedLive } from "../core/store.ts";
import { tickNumber } from "../core/chart.ts";
import { HISTORY_EVENT, type HistoryRange } from "../core/history-range.ts";
import { type BrushWindow, FIXED_PRESETS, brushToRange, checkCustomRange, timeseriesQuery } from "../core/time-range.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";
import type { AppContext } from "./context.ts";
import { Brush, type Series, TimeChart } from "./chart-view.ts";
import { byId, debounce, h, icon, mount, setText } from "./dom.ts";
import { cardHead } from "./widgets.ts";

const LIVE_WINDOW_MS = 15 * 60_000;
const HISTORY_REFRESH_MS = 60_000;

type Metric = HistoryRange["metric"];

const RANGE_ERRORS: Readonly<Record<"invalid" | "order" | "future" | "too_old" | "too_short", MessageKey>> = {
  invalid: "chart.range_invalid",
  order: "chart.range_order",
  future: "chart.range_future",
  too_old: "chart.range_too_old",
  too_short: "chart.range_too_short",
};

/** A y tick in Mbps: the number alone, with the unit on the top tick only. */
function mbpsTick(v: number, top: boolean): string {
  return top && v !== 0 ? `${tickNumber(v)} Mbps` : tickNumber(v);
}

/** A bucket's length in the console's language (`5m`, `5 分钟`). */
function bucketLabel(ms: number, locale: AppContext["tr"]["locale"]): string {
  return formatDuration(ms / 1000, locale);
}

/** Live 15-minute throughput from SSE `speed` frames plus the multi-scale history with zoom. */
export function mountCharts(ctx: AppContext): void {
  const root = byId("chartsCard");
  const summarize = (lines: ReadonlyArray<{ label: string; latest: string; highest: string }>): string =>
    lines.map((line) => ctx.t("chart.summary_line", line)).join(ctx.t("chart.summary_sep"));
  const liveChart = new TimeChart<LiveSample>("h-44 mt-1 mb-5");
  const historyChart = new TimeChart<TimeSeriesBucketPoint>("h-56 mt-1 mb-5");
  const overview = new TimeChart<TimeSeriesBucketPoint>("h-12", false);

  let preset: TimeSeriesPreset = "1h";
  let custom: { fromMs: number; toMs: number } | null = null;
  let metric: Metric = "throughput";
  let base: { retainedFromMs: number; fromMs: number; toMs: number; points: TimeSeriesBucketPoint[]; bucketMs: number } | null = null;
  let zoomed: { fromMs: number; toMs: number; points: TimeSeriesBucketPoint[]; bucketMs: number } | null = null;
  let requestSeq = 0;
  let historyVersion = 0;
  let hasTemperature = false;

  const liveNow = h("div", { class: "flex items-center gap-4 text-sm" });
  // Polite: a zoom or a new range changes it, and that is how a screen reader learns what the chart now shows
  const statusLine = h("div", { class: "text-[0.6875rem] faint num", attrs: { "aria-live": "polite" } });
  const rangeError = h("div", { class: "text-xs text-error", attrs: { id: "chartRangeError", "aria-live": "polite" } });
  const fromInput = h("input", { class: "input input-xs rounded-md num", attrs: { type: "datetime-local" } });
  const toInput = h("input", { class: "input input-xs rounded-md num", attrs: { type: "datetime-local" } });
  const customRow = h("form", { class: "hidden flex flex-wrap items-center gap-2 text-xs" });
  const presetBar = h("div", { class: "flex flex-wrap gap-0.5 min-w-0" });
  const metricBar = h("div", { class: "join" });
  const resetZoom = h("button", { class: "btn btn-ghost btn-xs rounded-md hidden", attrs: { type: "button" } });
  const brush = new Brush(overview.el, (win) => onBrush(win));
  // The handles say which time they sit at, in the range the overview shows
  brush.describe(() => ({ start: ctx.t("chart.brush_start"), end: ctx.t("chart.brush_end") }), (at) => (base ? formatClock(base.fromMs + at * (base.toMs - base.fromMs), true) : `${Math.round(at * 100)}%`));
  ctx.tr.onChange(() => brush.refresh());

  const rate = (bps: number | null) => bps === null ? DASH : joinScaled(formatBitRate(bps));
  const throughputSeries = (peaks: boolean): ReadonlyArray<Series<TimeSeriesBucketPoint>> => [
    { key: "dl", label: ctx.t("chart.download"), cls: "is-dl", value: (p) => p.dlAvgBps === null ? null : toMbps(p.dlAvgBps), area: true },
    { key: "ul", label: ctx.t("chart.upload"), cls: "is-ul", value: (p) => p.ulAvgBps === null ? null : toMbps(p.ulAvgBps), area: true },
    ...(peaks
      ? [
          { key: "dlPeak", label: `${ctx.t("chart.download")} ${ctx.t("chart.peak")}`, cls: "is-dl", value: (p: TimeSeriesBucketPoint) => p.dlPeakBps === null ? null : toMbps(p.dlPeakBps), peak: true },
          { key: "ulPeak", label: `${ctx.t("chart.upload")} ${ctx.t("chart.peak")}`, cls: "is-ul", value: (p: TimeSeriesBucketPoint) => p.ulPeakBps === null ? null : toMbps(p.ulPeakBps), peak: true },
        ]
      : []),
  ];
  const signalSeries = (): ReadonlyArray<Series<TimeSeriesBucketPoint>> => [
    // Their own colours: blue and orange mean download and upload everywhere else on the page
    { key: "nrRsrp", label: ctx.t("chart.nr_rsrp"), cls: "is-nr", value: (p) => p.nrRsrpAvgDbm },
    { key: "lteRsrp", label: ctx.t("chart.lte_rsrp"), cls: "is-lte", value: (p) => p.lteRsrpAvgDbm },
  ];

  // A hot reading must remain on the scale even when the average is much
  // lower. Draw both lines at full scale, with a fill below the average.
  const temperatureSeries = (): ReadonlyArray<Series<TimeSeriesBucketPoint>> => [
    { key: "meanTemp", label: ctx.t("chart.average_area", { series: ctx.t("health.temperature") }), cls: "text-accent", value: p => p.temperatureAvgCelsius, area: true },
    { key: "maxTemp", label: `${ctx.t("health.temperature")} ${ctx.t("chart.peak")}`, cls: "text-error", value: p => p.temperatureMaxCelsius },
  ];

  const historyTooltip = (p: TimeSeriesBucketPoint): ReadonlyArray<[string, string, string]> =>
    metric === "temperature" ? temperatureSeries().map(s => [s.label, formatSigned(s.value(p), "°C", 1), s.cls]) :
    metric === "throughput"
      ? [
          [ctx.t("chart.download"), `${rate(p.dlAvgBps)} · ${ctx.t("chart.peak")} ${rate(p.dlPeakBps)}`, "is-dl"],
          [ctx.t("chart.upload"), `${rate(p.ulAvgBps)} · ${ctx.t("chart.peak")} ${rate(p.ulPeakBps)}`, "is-ul"],
        ]
      : [
          [ctx.t("chart.nr_rsrp"), formatSigned(p.nrRsrpAvgDbm, "dBm", 1), "is-nr"],
          [ctx.t("chart.nr_sinr"), formatSigned(p.nrSinrAvgDb, "dB", 1), "is-nr"],
          [ctx.t("chart.lte_rsrp"), formatSigned(p.lteRsrpAvgDbm, "dBm", 1), "is-lte"],
          [ctx.t("chart.lte_sinr"), formatSigned(p.lteSinrAvgDb, "dB", 1), "is-lte"],
        ];

  // The legend follows the same series and colours as the plot.
  const legend = h("ul", { class: "fs-legend", attrs: { "aria-label": ctx.t("chart.legend") } });
  const legendItem = (cls: string, label: string, dashed = false): HTMLElement =>
    h("li", null, h("i", { class: `fs-legend-swatch ${cls}${dashed ? " is-dashed" : ""}`, attrs: { "aria-hidden": "true" } }), label);
  const renderLegend = (): void => {
    if (metric !== "throughput") {
      const lines = metric === "signal" ? signalSeries() : temperatureSeries();
      mount(legend, ...lines.map(s => legendItem(s.cls, s.label)));
      return;
    }
    mount(legend, ...throughputSeries(false).flatMap(s => [
      legendItem(s.cls, ctx.t("chart.average_area", { series: s.label })),
      legendItem(s.cls, `${s.label} ${ctx.t("chart.peak")}`, true),
    ]));
  };

  const drawHistory = (): void => {
    renderLegend();
    const shown = zoomed ?? base;
    if (!shown) return;
    historyChart.update({
      items: shown.points,
      fromMs: shown.fromMs,
      toMs: shown.toMs,
      series: metric === "throughput" ? throughputSeries(true) : metric === "signal" ? signalSeries() : temperatureSeries(),
      maxGapMs: shown.bucketMs * 2.5,
      zeroBased: metric === "throughput",
      formatY: metric === "throughput" ? mbpsTick : (v, top) => (top ? `${tickNumber(v)} ${metric === "temperature" ? "°C" : "dBm"}` : tickNumber(v)),
      formatTooltip: historyTooltip,
      emptyText: ctx.t("chart.empty"),
      summarize,
    });
    if (base) {
      overview.update({
        items: base.points,
        fromMs: base.fromMs,
        toMs: base.toMs,
        series: (metric === "temperature" ? temperatureSeries() : metric === "signal" ? signalSeries() : throughputSeries(false)).slice(0, metric === "signal" ? 2 : 1),
        maxGapMs: base.bucketMs * 2.5,
        zeroBased: metric === "throughput",
        formatY: () => "",
        formatTooltip: () => [],
        emptyText: "",
      });
    }
    const zoomText = zoomed ? ctx.t("chart.zoomed", { from: formatClock(zoomed.fromMs, true), to: formatClock(zoomed.toMs, true) }) : ctx.t("chart.brush_hint");
    setText(statusLine, `${ctx.t("chart.bucket", { bucket: bucketLabel(shown.bucketMs, ctx.tr.locale) })} · ${zoomText}`);
    resetZoom.classList.toggle("hidden", zoomed === null);
  };

  const maxPoints = (): number => Math.min(1440, Math.max(120, Math.round(historyChart.el.clientWidth / 2) || 360));

  /** `background`: the periodic refresh, which nobody is waiting on. */
  const loadBase = async (background = false): Promise<void> => {
    const seq = ++requestSeq;
    try {
      const res = await ctx.api.timeseries(timeseriesQuery(preset === "custom" && !custom ? "1h" : preset, custom, maxPoints()), background ? { priority: "low" } : undefined);
      if (seq !== requestSeq) return;
      base = { retainedFromMs: res.retainedFromMs, fromMs: res.fromMs, toMs: res.toMs, points: res.points, bucketMs: res.bucketMs };
      const available = base.points.some(p => p.temperatureAvgCelsius != null);
      if (hasTemperature !== available) {
        hasTemperature = available;
        renderControls();
      }
      brush.refresh();
      if (brush.window) await loadZoom(brush.window);
      else zoomed = null;
      drawHistory();
    } catch (err) {
      if (seq === requestSeq) setText(statusLine, ctx.describeError(err));
    }
  };

  const loadZoom = async (win: BrushWindow): Promise<void> => {
    if (!base) return;
    const range = brushToRange(win, base.fromMs, base.toMs);
    const seq = ++requestSeq;
    try {
      const res = await ctx.api.timeseries(timeseriesQuery("custom", range, maxPoints()));
      if (seq !== requestSeq) return;
      zoomed = { fromMs: res.fromMs, toMs: res.toMs, points: res.points, bucketMs: res.bucketMs };
      drawHistory();
    } catch (err) {
      if (seq === requestSeq) setText(statusLine, ctx.describeError(err));
    }
  };

  const zoomLater = debounce((win: BrushWindow, seq: number) => {
    if (seq === requestSeq) void loadZoom(win);
  }, 250);
  const onBrush = (win: BrushWindow | null): void => {
    ++requestSeq;
    if (!win || win.end - win.start >= 0.999) {
      brush.reset();
      zoomed = null;
      drawHistory();
      return;
    }
    zoomLater(win, requestSeq);
  };

  const drawLive = (): void => {
    const samples = ctx.store.state.live;
    const last = ctx.store.state.telemetry ? samples.at(-1) : undefined;
    const toMs = last?.tsMs ?? ctx.now();
    const fromMs = toMs - LIVE_WINDOW_MS;
    liveChart.update({
      items: samples.filter((s) => s.tsMs >= fromMs),
      fromMs,
      toMs,
      series: [
        { key: "dl", label: ctx.t("chart.download"), cls: "is-dl", value: (s) => s.downloadBps === null ? null : toMbps(s.downloadBps), area: true },
        { key: "ul", label: ctx.t("chart.upload"), cls: "is-ul", value: (s) => s.uploadBps === null ? null : toMbps(s.uploadBps), area: true },
      ],
      maxGapMs: 20_000,
      zeroBased: true,
      formatY: mbpsTick,
      formatTooltip: (s) => [
        [ctx.t("chart.download"), rate(s.downloadBps), "is-dl"],
        [ctx.t("chart.upload"), rate(s.uploadBps), "is-ul"],
      ],
      emptyText: ctx.t("chart.waiting_live"),
      summarize,
    });
    const dl = last?.downloadBps == null ? null : formatBitRate(last.downloadBps);
    const ul = last?.uploadBps == null ? null : formatBitRate(last.uploadBps);
    mount(
      liveNow,
      h("span", { class: "inline-flex items-baseline gap-1 fs-chart" }, h("span", { class: "size-2 rounded-full is-dl self-center", style: "background: currentColor" }), ctx.t("chart.download"), h("b", { class: "num is-dl" }, dl?.value ?? DASH), h("span", { class: "text-xs faint" }, dl?.unit ?? "")),
      h("span", { class: "inline-flex items-baseline gap-1 fs-chart" }, h("span", { class: "size-2 rounded-full is-ul self-center", style: "background: currentColor" }), ctx.t("chart.upload"), h("b", { class: "num is-ul" }, ul?.value ?? DASH), h("span", { class: "text-xs faint" }, ul?.unit ?? ""))
    );
  };

  const renderControls = (): void => {
    mount(
      presetBar,
      ...[...FIXED_PRESETS, "custom" as const].map((p) => {
        const button = h("button", { class: `btn btn-xs ${p === preset ? "btn-primary" : "btn-ghost"}`, attrs: { type: "button", "aria-pressed": String(p === preset) } }, p === "custom" ? ctx.t("chart.custom") : p);
        button.addEventListener("click", () => {
          ++requestSeq;
          preset = p;
          customRow.classList.toggle("hidden", p !== "custom");
          brush.reset();
          zoomed = null;
          renderControls();
          if (p !== "custom") void loadBase();
          else if (!custom) {
            const now = ctx.now();
            fromInput.value = toDateTimeLocalValue(now - 3 * 3_600_000);
            toInput.value = toDateTimeLocalValue(now);
          }
        });
        return button;
      })
    );
    mount(
      metricBar,
      ...(["throughput", "signal", "temperature"] as const).filter(m => m !== "temperature" || hasTemperature || metric === m).map((m) => {
        const button = h("button", { class: `btn btn-xs ${m === metric ? "btn-primary" : "btn-ghost"}`, attrs: { type: "button", "aria-pressed": String(m === metric) } }, ctx.t(m === "throughput" ? "chart.metric_throughput" : m === "signal" ? "chart.metric_signal" : "health.temperature"));
        button.addEventListener("click", () => {
          metric = m;
          renderControls();
          drawHistory();
        });
        return button;
      })
    );
    mount(
      customRow,
      h("label", { class: "inline-flex items-center gap-1" }, ctx.t("chart.from"), fromInput),
      h("label", { class: "inline-flex items-center gap-1" }, ctx.t("chart.to"), toInput),
      h("button", { class: "btn btn-primary btn-xs rounded-md", attrs: { type: "submit" } }, ctx.t("chart.apply")),
      rangeError
    );
    resetZoom.replaceChildren(icon("refresh"), ctx.t("chart.reset_zoom"));
  };

  const applyRange = (fromMs: number | null, toMs: number | null): boolean => {
    const check = checkCustomRange(fromMs, toMs, ctx.now(), base ? ctx.now() - base.retainedFromMs : undefined);
    if (!check.ok) {
      rangeError.textContent = ctx.t(RANGE_ERRORS[check.reason]);
      for (const input of [fromInput, toInput]) {
        input.setAttribute("aria-invalid", "true");
        input.setAttribute("aria-describedby", rangeError.id);
      }
      return false;
    }
    rangeError.textContent = "";
    for (const input of [fromInput, toInput]) {
      input.removeAttribute("aria-invalid");
      input.removeAttribute("aria-describedby");
    }
    custom = { fromMs: check.fromMs, toMs: check.toMs };
    brush.reset();
    zoomed = null;
    void loadBase();
    return true;
  };
  customRow.addEventListener("submit", (event) => {
    event.preventDefault();
    applyRange(parseDateTimeLocalValue(fromInput.value), parseDateTimeLocalValue(toInput.value));
  });
  // From a report date: the exact range, which the two fields can only show to the minute
  document.addEventListener(HISTORY_EVENT, (event) => {
    const range = (event as CustomEvent<HistoryRange>).detail;
    preset = "custom";
    metric = range.metric;
    customRow.classList.remove("hidden");
    fromInput.value = toDateTimeLocalValue(range.fromMs);
    toInput.value = toDateTimeLocalValue(range.toMs);
    renderControls();
    const ok = applyRange(range.fromMs, range.toMs);
    // The curve shown before must not pass for that date, whether the new one is loading or refused
    if (!ok) ++requestSeq;
    base = zoomed = null;
    brush.reset();
    resetZoom.classList.add("hidden");
    setText(statusLine, "");
    historyChart.clear();
    overview.clear();
    const target = ok ? historyChart.el : rangeError;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "center" });
  });
  resetZoom.addEventListener("click", () => onBrush(null));

  const render = (): void => {
    renderControls();
    mount(
      root,
      cardHead(ctx.t("chart.live_title"), liveNow),
      h("div", { class: "px-4 sm:px-5" }, liveChart.el),
      h(
        "div",
        { class: "fs-card-head flex-wrap gap-y-2 border-t border-dashed border-base-content/10 mt-1" },
        h("h2", { class: "fs-card-title" }, ctx.t("chart.history_title")),
        h("div", { class: "ml-auto flex flex-wrap items-center gap-2" }, metricBar, presetBar, resetZoom)
      ),
      h("div", { class: "px-4 sm:px-5 space-y-2 pb-4" }, customRow, legend, historyChart.el, h("div", { class: "pt-4 rounded-lg" }, h("div", { class: "rounded-lg bg-base-content/[0.03]" }, brush.el)), statusLine)
    );
    drawLive();
    drawHistory();
  };

  // The live ring only grows from SSE frames: start it from the daemon's 5 s tier instead of blank
  const seedLiveChart = async (): Promise<void> => {
    const toMs = ctx.now();
    const epoch = ctx.store.state.routerEpoch;
    const version = historyVersion;
    try {
      const res = await ctx.api.timeseries(timeseriesQuery("custom", { fromMs: toMs - LIVE_WINDOW_MS, toMs }, LIVE_WINDOW_MS / 5_000));
      if (epoch !== ctx.store.state.routerEpoch || version !== historyVersion) return;
      ctx.store.update({ live: seedLive(ctx.store.state.live, res.points, res.bucketMs) }, ["live"]);
    } catch {
      // Nothing lost: the chart keeps filling from the stream
    }
  };

  ctx.store.subscribe("history", () => {
    // Drop erased samples before querying. A failed refresh or a queued
    // brush must never bring back an earlier copy.
    ++historyVersion;
    base = zoomed = null;
    brush.reset();
    resetZoom.classList.add("hidden");
    setText(statusLine, "");
    if (ctx.store.state.live.length <= 1) {
      liveChart.clear();
      void seedLiveChart();
    }
    historyChart.clear();
    overview.clear();
    void loadBase();
  });
  ctx.store.subscribe(["live", "telemetry"], drawLive);
  ctx.tr.onChange(render);
  setInterval(() => {
    // offsetParent is null while the dashboard is not displayed (SMS view, or signed out after expiry)
    if (!document.hidden && root.offsetParent !== null && preset !== "custom" && brush.window === null) void loadBase(true);
  }, HISTORY_REFRESH_MS);
  render();
  void loadBase();
  void seedLiveChart();
}
