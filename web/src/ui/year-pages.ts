import type { Extremes } from "../../../src/history-period.ts";
import type { HistoryCategory } from "../../../src/history-retention.ts";
import type { YearReport } from "../../../src/year-report.ts";
import type { TrendKey } from "../../../src/year-trend.ts";
import type { HourUsage, Usage } from "../../../src/year-usage.ts";
import { DASH, formatBitRate, formatDuration, joinScaled } from "../core/format.ts";
import type { Locale } from "../core/i18n.ts";
import { type Scene, curveOf, dateCounts, onlyCurve, shownMonth, shownYear, yearHighlights } from "../core/year-highlights.ts";
import { type Child, h, icon } from "./dom.ts";
import { type Chapter, type OpenTrend, type Words, type YearWord, bytes, connectionCharts, curveSpan, dailyCharts, hour, moment, monthly, panel, ranking, routerMark, routerMonths, slotLabel, trendLink } from "./year-charts.ts";
import { amount, breakdown } from "./year-story.ts";
import type { landscape } from "./year-landscape.ts";

export type { Chapter, YearWord };
type Reading = number | null | undefined;
const speed = (n: Reading) => n == null ? DASH : joinScaled(formatBitRate(n));
const info = (message: string) => h("p", { class: "yr-note" }, message);
const row = (label: string, value: Child, foot?: Child) =>
  h("div", { class: "grid grid-cols-2 gap-x-3 gap-y-1 py-2 border-b border-base-content/10 last:border-none" },
    h("span", { class: "muted" }, label), h("span", { class: "text-right font-medium tabular-nums min-w-0" }, value ?? DASH),
    foot && h("div", { class: "text-xs muted col-span-2" }, foot));
const stat = (title: string, value: Child, detail?: Child) =>
  h("div", { class: "yr-stat" }, info(title),
    h("div", { class: "font-semibold text-lg sm:text-xl tabular-nums mt-1" }, value ?? DASH),
    detail && h("div", { class: "mt-1 text-xs muted" }, detail));
const grid = (...children: Child[]) => h("div", { class: "yr-stat-grid" }, ...children);
const group = (title: string, ...content: Child[]) =>
  h("section", { class: "space-y-2" }, h("h3", { class: "font-semibold text-base" }, title), ...content);
const fold = (label: string, ...content: Child[]) =>
  h("details", { class: "yr-fold" },
    h("summary", { class: "cursor-pointer py-3 font-medium" }, label), h("div", { class: "pb-3 space-y-3" }, ...content));

export function yearPage(
  r: YearReport, chapter: Chapter, locale: Locale, t: Words, reveal: boolean, toggle: () => void,
  standalone: boolean, open: (part: Chapter, day?: string) => void, openTrend: OpenTrend, selected?: string, art?: typeof landscape, onDate?: (date: string) => void,
): HTMLElement {
  const time = (at: number) => new Date(at).toLocaleString(locale, { timeZoneName: "short" });
  const duration = (ms: Reading) => ms == null ? DASH : formatDuration(ms / 1000, locale);
  const percent = (n: number) => n.toLocaleString(locale, { style: "percent", maximumFractionDigits: 1 });
  const decimal = (n: number) => n.toLocaleString(locale, { maximumFractionDigits: 1 });
  const absent: YearWord = !r.firstDay && r.trend ? "curve_lacks" : "missing";
  const area = (key: HistoryCategory, title: YearWord, ...content: Child[]) => {
    const c = r.coverage[key];
    // Speeds from the curve have their own panel. They never fill in for usage.
    const old = curveOf(r, key), known = r[key] || (old && key !== "traffic");
    return panel(t(title), null, !r.enabled[key] ? info(t("disabled")) :
      h("div", { class: "space-y-3" }, c && info(`${c.firstDay} – ${c.lastDay} · ${t("coverage", { count: c.days })}`),
        old && h("div", null, info(curveSpan(t, old.first, old.last, old.count) + " " + t(key === "traffic" ? "curve_usage" : "curve_note")),
          trendLink(t, openTrend, old)),
        ...(known ? content : [!old && info(t(absent))])));
  };
  /** With a key, the curve's part is included: the daemon has already combined them by samples. */
  const range = (name: string, v: Extremes | null | undefined, unit: string | ((n: number) => string), key?: TrendKey) => {
    const s = (key && r.trend?.combined[key]) ?? (v && { ...v, maxWhen: { at: v.maxAt }, minWhen: { at: v.minAt } });
    if (!s) return null;
    const show = (n: number) => typeof unit === "string" ? `${decimal(n)} ${unit}` : unit(n);
    return h("div", { class: "space-y-2" }, h("h4", { class: "font-medium" }, name),
      grid(stat(t("max"), show(s.max), moment(s.maxWhen, t, locale)), stat(t("min"), show(s.min), moment(s.minWhen, t, locale)),
        stat(t("mean"), show(s.sum / s.count), t("samples", { count: s.count }))));
  };
  const { traffic: u, connection: w, signal: s, devices: d, cells: c, service: f, router: a, messages } = r;
  const content = h("div", { class: "yr-flow", data: { chapter } });
  // The data analysis dialog names devices as the home page does (the daemon already took what looks like a MAC out of
  // a name); its switch is for cell combinations and sensor names. The annual report keeps device names behind it too.
  const identity = () => h("button", { class: "yr-reveal", data: { year: "reveal" },
    attrs: { "aria-pressed": String(reveal) }, on: { click: toggle } }, icon(reveal ? "eye-off" : "eye"),
    t(standalone ? (reveal ? "hide" : "show") : reveal ? "hide_cells" : "show_cells"));
  const deviceName = (v: { name: string }, i: number) => (reveal || !standalone) && v.name ? v.name : t("rank_device", { i: String(i + 1).padStart(2, "0") });
  const peak = () => stat(t("peak"), d?.peak, d?.at ? time(d.at) : null);
  const measured = (title: string, values: Usage) => stat(title, bytes(values.bytes), duration(values.measuredMs));
  const together = () => stat(t("together"), f?.since ? duration((r.throughMs ?? r.generatedAtMs) - f.since) : DASH,
    f?.since ? t("since", { day: new Date(f.since).toLocaleDateString(locale) }) : null);

  const { fiveG, wan, peakHour: busy, hours, hourlyDays, download, upload, measured: coverage } = yearHighlights(r);
  const success = f?.reads ? (f.readOK ?? 0) / f.reads : null;
  const fraction = (n: number | null) => n == null ? DASH :
    n.toLocaleString(locale, { style: "percent", maximumFractionDigits: 2, minimumFractionDigits: 2 });
  const quantity = d?.distinct ?? d?.peak;
  const units = quantity == null ? DASH : quantity + " " + t("count_unit", { count: quantity });
  const deviceLabel = d?.distinct == null && d?.peak != null ? "peak" : d?.truncated ? "partial_devices" : "active_routers";
  const leading = download ?? upload;
  const rateLabel = download || !upload ? "fast" : "peak_upload";
  const hero = (scene: Scene, label: string, value: Child, below: Child, more?: Child) => {
    if (!standalone) return;
    content.append(h("div", { class: "yr-hero", data: { scene } },
      h("div", { class: "yr-copy" }, h("h2", { class: "yr-kicker" }, label),
        typeof value === "string" ? h("p", { class: "yr-big" }, value) : value, below, more),
      art?.(scene)));
  };
  // The year as its months are shown: a month FengSui has gaps in can show the router's own count of it
  const annual = u ? shownYear(u) : null;
  // Said beside the year's figure when it is not all FengSui's own
  const viaRouter = u ? routerMonths(u, t) : false;
  if (chapter === "overview" || chapter === "usage") {
    if (annual?.bytes == null && leading) hero("speed", t(rateLabel), speed(leading.peak),
      info(t("avg_rate", { value: speed(leading.mean) })));
    else hero(chapter === "overview" ? "usage" : "day", t("annual_volume"),
      annual?.bytes != null ? amount(annual.bytes) : DASH,
      annual?.bytes != null ? breakdown(r, t) : info(t(r.enabled.traffic ? absent : "disabled")),
      viaRouter && info(viaRouter));
  }
  if (chapter === "overview") {
    const figure = (value: string) => {
      const split = standalone ? value.search(/[^0-9.,]/) : -1;
      return split > 0 ? h("strong", null, value.slice(0, split), h("span", null, value.slice(split))) : h("strong", null, value);
    };
    const kpi = (glyph: string, label: YearWord, value: string, hint: Child, part: Chapter) =>
      h("button", { class: "yr-kpi", on: { click: () => open(part) } },
        h("span", { class: "yr-symbol" }, icon(glyph)),
        h("span", null, t(label), figure(value), h("small", null, hint ?? DASH)));
    const jump = (part: Chapter, label: YearWord, value: string, hint: Child, day?: string) =>
      h("button", { class: "yr-record", on: { click: () => open(part, day) } },
        h("span", null, t(label), h("small", null, hint)), h("strong", null, value), icon("chevron-left"));
    const first = d?.top[0];
    const shorter = (date: string) => new Date(date).toLocaleDateString(locale, { timeZone: "UTC", month: "short", day: "numeric", weekday: "short" });
    if (!standalone && annual?.bytes != null) {
      content.append(h("div", { class: "yr-total" }, h("div", null, t("annual_volume"), amount(annual.bytes)), breakdown(r, t)));
    }
    content.append(h("div", { class: "yr-kpis" },
      kpi("zap", rateLabel, speed(leading?.peak), leading && t("avg_rate", { value: speed(leading.mean) }), "usage"),
      kpi("signal", "wan_ratio", fraction(wan), t("known_wan"), "radio"),
      kpi("user", deviceLabel, units, d?.peak != null && d.distinct != null ? t("peak_story", { count: d.peak, n: d.peak }) : null, "devices"),
      kpi("activity", "success_ratio", fraction(success), f?.reads != null ? t("read_total", { n: f.reads.toLocaleString(locale) }) : null, "activity")),
      h("div", { class: "yr-split" }, u && coverage ? monthly(u, locale, t) : area("traffic", "traffic", u && info(t("no_bytes"))),
        panel(t("annual_record"), h("button", { class: "yr-link", on: { click: () => open("usage") } }, t("analysis_more"), icon("chevron-left")),
          h("div", { class: "yr-records" },
            jump("usage", "top_day", bytes(u?.busiestDay?.bytes), u?.busiestDay && shorter(u.busiestDay.date), u?.busiestDay?.date),
            jump("usage", "night_title", busy != null ? bytes(hours[busy]) : DASH, busy != null ? hour(busy) + " – " + hour(busy + 1) : null),
            jump("radio", "fiveg_time", fiveG == null ? DASH : percent(fiveG), t("known_modes")),
            jump("devices", "longest_device", duration(first?.onlineMs), first && deviceName(first, 0))))));
    if (u && coverage) {
      const byMonth = u.months.map(m => ({ m, as: shownMonth(m) })).filter(({ as }) => as.bytes != null).map(({ m, as }) => row(
        new Date(2024, m.month - 1, 1).toLocaleDateString(locale, { month: "long" }), bytes(as.bytes),
        `${m.router ? routerMark(m.router, locale, t) + " · " : ""}${t("down")} ${bytes(as.down)} · ${t("up")} ${bytes(as.up)} · ` +
          (m.router ? t("recorded_own", { value: bytes(m.bytes) }) : duration(m.measuredMs))));
      const months = fold(t("traffic_rows"), ...byMonth);
      months.open = !standalone;
      content.append(area("traffic", "traffic", grid(
        u.shown ? stat(t("annual_volume"), bytes(u.shown.bytes), viaRouter || undefined) : measured(t("traffic"), u.total),
        stat(t("down"), bytes(annual?.down)), stat(t("up"), bytes(annual?.up)), u.shown && measured(t("recorded"), u.total)),
        byMonth.length > 0 && months));
    }
    content.append(grid(stat(t("often"), u?.favoriteHour ? hour(u.favoriteHour.hour) : DASH,
      u?.favoriteHour && t("active_days", { count: u.favoriteHour.days })), peak(), stat(t("online"), duration(w?.onlineMs)),
      stat(t("seen_time"), duration(a?.observedMs)), together()));
    const counts = dateCounts(r);
    if (counts) {
      const begins = (Object.keys(r.enabled) as HistoryCategory[]).map(key => {
        const from = key === "traffic" ? r.dates?.find(d => d.usage)?.date : r.coverage[key]?.firstDay;
        const old = curveOf(r, key);
        return row(t(key === "devices" ? "clients" : key), from, !r.enabled[key] ? t("disabled") : old && (!from || old.first < from) && t("curve_from", { day: old.first }));
      });
      content.append(fold(t("dates"), info(t("dates_help")),
        grid(stat(t("dates_stats"), counts.statistics), stat(t("dates_curve"), counts.trend), stat(t("dates_none"), counts.none)),
        ...begins));
    }
  }
  if (chapter === "usage") {
    const current = u?.current;
    const peakHour = (slot: (HourUsage & { date?: string }) | null) => {
      if (!slot) return null;
      const date = slot.date ?? u?.days.find(day => day.hours.some(h => h.at === slot.at && h.hour === slot.hour))?.date;
      return date ? slotLabel(date, slot) : time(slot.at);
    };
    const speeds = leading && panel(t("speeds"), null, info(t("avg_help")),
      range(t("rate_down"), u?.dl, speed, "downloadBps"), range(t("rate_up"), u?.ul, speed, "uploadBps"));
    if (speeds && !selected) content.append(speeds);
    if ((u && (coverage || hourlyDays)) || onlyCurve(r, "usage").length) {
      content.append(dailyCharts(r, locale, t, duration, !standalone, hourlyDays, openTrend, selected, onDate));
    }
    if (speeds && selected) content.append(speeds);
    content.append(area("traffic", "usage_detail", u && grid(
      measured(t(u.shown ? "recorded" : "traffic"), u.total), measured(t("week"), u.weekday), measured(t("weekend"), u.weekend),
      stat(t("top_day"), bytes(u.busiestDay?.bytes), u.busiestDay?.date),
      stat(t("top_hour"), bytes(u.busiestHour?.bytes), peakHour(u.busiestHour)),
      stat(t("fast_hour"), speed(u.fastestHour?.meanBps), peakHour(u.fastestHour))),

      u?.favoriteHour && row(t("often"), hour(u.favoriteHour.hour), t("often_hint")),

      u?.days.length ? row(t("resets"), u.resets) : null,
      current && group(t("counters"), info(t("separate")), info(time(current.at)),
        grid(stat(t("down"), bytes(current.totalDown)), stat(t("up"), bytes(current.totalUp)),
          stat(t("cycle"), bytes(current.cycle?.bytes), current.cycle?.start))),
      u?.cycles.length ? fold(t("cycles"), info(t("separate")), ...u.cycles.map(cycle => row(cycle.start ?? DASH,
        bytes(cycle.bytes) + (cycle.limit ? ` / ${bytes(cycle.limit)}` : ""), time(cycle.at) + (cycle.over ? ` · ${t("over")}` : "")))) : null));
  }

  if (chapter === "radio") {
    hero("radio", t("wan_ratio"), fraction(wan), info(t(wan == null && absent === "curve_lacks" ? absent : "known_wan")));
    if (s || curveOf(r, "signal")) content.append(connectionCharts(r, fiveG, t, locale));
    const distribution = (title: string, values: Partial<Record<string, number>>, network: boolean) => {
      const total = Object.values(values).reduce<number>((n, value) => n + (value ?? 0), 0);
      if (!total) return null;
      return group(title, ...Object.entries(values).map(([label, ms]) =>
        row(network ? label : `${label}×`, percent(ms! / total), network ?
          `${duration(ms)} · ${bytes(u?.byRat?.[label as keyof typeof u.byRat])}` : duration(ms))));
    };
    content.append(area("signal", "signal", range("LTE · RSRP", s?.lte, "dBm", "lteRsrpDbm"), range("NR · RSRP", s?.nr, "dBm", "nrRsrpDbm"),
      range("LTE · SINR", null, "dB", "lteSinrDb"), range("NR · SINR", null, "dB", "nrSinrDb"),
      s?.worstLteDay && row(`LTE · ${t("worst")}`, s.worstLteDay.date, `${decimal(s.worstLteDay.mean)} dBm`),
      s?.worstNrDay && row(`NR · ${t("worst")}`, s.worstNrDay.date, `${decimal(s.worstNrDay.mean)} dBm`),
      s && distribution(t("modes"), s.modeMs, true), s && distribution(t("aggregation"), s.carrierMs, false),
      s && info(t("mode_note")),
      s?.carriers.length ? fold(t("carrier"), ...s.carriers.map(cr => group(cr.name, range("RSRP", cr.rsrp, "dBm"),
        range("RSRQ", cr.rsrq, "dB"),
        // With a curve, LTE and NR have theirs above.
        !(cr.name === "LTE" ? r.trend?.combined.lteSinrDb : cr.name === "NR" && r.trend?.combined.nrSinrDb) && range("SINR", cr.sinr, "dB"),
        range("RSSI", cr.rssi, "dBm")))) : null),
      area("connection", "connection", w && grid(stat(t("online"), duration(w.onlineMs)), stat(t("offline"), duration(w.offlineMs)),
        stat(t("drops"), w.drops), stat(t("most_drops"), w.mostDrops?.count, w.mostDrops?.date),
        stat(t("longest"), duration(w.longest?.durationMs), w.longest && time(w.longest.at) + (w.longest.complete ? "" : ` · ${t("incomplete")}`)),
        stat(t("reboots"), w.reboots), stat(t("redials"), w.redials), stat(t("heals"), w.heals),
        stat(t("ip"), w.ipChanges), stat(t("roaming"), duration(w.roamingMs)), stat(t("operator"), w.operatorChanges))));
  }

  if (chapter === "devices") {
    hero("devices", t(deviceLabel), units, info(d?.truncated ? t("limitedClients") :
      d?.peak == null ? t("record_help") : t("peak_story", { count: d.peak, n: d.peak })));
    if (d?.top.length || c?.top.length) {
      if (standalone || c?.top.length) content.append(h("div", { class: "yr-protect" }, t(standalone ? "rank_help" : "rank_help_cells"), identity()));
      const rankings = h("div", { class: "yr-split" });
      if (d?.top.length) rankings.append(ranking(t("device_rank"), d.top.map((v, i) => ({
        label: deviceName(v, i), ms: v.onlineMs,
        info: `${t("seen", { day: new Date(v.first).toLocaleDateString(locale) })} · ${t("coverage", { count: v.days })}`,
      })), duration));
      if (c?.top.length) rankings.append(ranking(t("cell_rank"), c.top.map((v, i) => ({
        label: reveal ? v.key : t("rank_cell", { i: String(i + 1).padStart(2, "0") }), ms: v.ms,
        info: t("samples", { count: v.samples }),
      })), duration));
      content.append(rankings);
    }
    content.append(h("div", { class: "yr-split" }, area("devices", "clients",
      d?.truncated && info(t("limitedClients")), d && grid(peak(), stat(t("average"), d.average == null ? DASH : decimal(d.average)),
        stat(t("unique"), d.distinct ?? DASH)),
      d && d.distinct !== null && d.distinct > 0 && group(t("medium"), ...Object.entries(d.media).filter(([, n]) => n > 0).map(([k, n]) =>
        row(k === "wired" || k === "other" ? t(k) : k.replace("g", " GHz"), n)))),
      area("cells", "cells", c?.truncated && info(t("limitedCells")),
        c && grid(stat(t("cells"), c.distinct), stat(t("switches"), c.switches), stat(t("adjacent"), c.neighbors)))));
  }

  if (chapter === "activity") {
    if (a?.sensors.length) content.append(identity());
    const counts = f?.reads ? t("read_detail", { ok: (f.readOK ?? 0).toLocaleString(locale), n: f.reads.toLocaleString(locale) }) : t("missing");
    hero("end", t("success_ratio"), fraction(success), info(counts));
    content.append(h("div", { class: "yr-split" },
      area("service", "service", f && grid(together(), stat(t("running"), duration(f.upMs)),
        stat(t("reads"), fraction(success), counts), stat(t("yields"), f.yields), stat(t("writes"), f.writes),
        stat(t("alerts"), f.alerts), stat(t("telegram"), f.telegram))),
      area("messages", "messages", messages && grid(stat(t("received"), messages.received), stat(t("sent"), messages.sent)))),
      area("router", "router", a && grid(stat(t("seen_time"), duration(a.observedMs)),
        stat(t("uptime"), duration(a.lastUptimeSec === null ? null : a.lastUptimeSec * 1000))),
        range(t("temperature"), a?.temperature, "°C", "temperatureCelsius"), a && range(t("cpu"), a.cpu, "%"),
        a && range(t("memory"), a.memory, "%"), a && range(t("battery"), a.battery, "%"),
        ...a?.sensors.map((sensor, i) => range(reveal ? sensor.name : `${t("temperature")} #${i + 1}`, sensor.temperature, "°C")) ?? []));
  }
  return content;
}
