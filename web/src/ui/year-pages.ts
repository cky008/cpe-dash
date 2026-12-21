import type { Extremes } from "../../../src/history-period.ts";
import type { HistoryCategory } from "../../../src/history-retention.ts";
import type { YearReport } from "../../../src/year-report.ts";
import type { DayUsage, HourUsage, Usage } from "../../../src/year-usage.ts";
import { DASH, formatBitRate, formatBytes, formatDuration, joinScaled } from "../core/format.ts";
import type { Locale, MessageParams } from "../core/i18n.ts";
import type { PanelWords } from "../i18n/panels-zh-CN.ts";
import { type Child, h, icon, mount } from "./dom.ts";

export type Chapter = "overview" | "usage" | "radio" | "devices" | "activity";
export type YearWord = keyof PanelWords["year"];
type Text = (key: YearWord, params?: MessageParams) => string;
type Reading = number | null | undefined;
const bytes = (n: Reading | string) => n == null ? DASH : joinScaled(formatBytes(Number(n)));
const speed = (n: Reading) => n == null ? DASH : joinScaled(formatBitRate(n));
const hour = (n: number) => String(n).padStart(2, "0") + ":00";
const info = (message: string) => h("p", { class: "text-xs muted leading-relaxed" }, message);
const row = (label: string, value: Child, foot?: Child) =>
  h("div", { class: "grid grid-cols-2 gap-x-3 gap-y-1 py-2 border-b border-base-content/10 last:border-none" },
    h("span", { class: "muted" }, label), h("span", { class: "text-right font-medium tabular-nums min-w-0" }, value ?? DASH),
    foot && h("div", { class: "text-xs muted col-span-2" }, foot));
const stat = (title: string, value: Child, detail?: Child) =>
  h("div", { class: "rounded-xl p-3 sm:p-4 bg-base-200/55 min-w-0" }, info(title),
    h("div", { class: "font-semibold text-lg sm:text-xl tabular-nums mt-1" }, value ?? DASH),
    detail && h("div", { class: "mt-1 text-xs muted" }, detail));
const grid = (...children: Child[]) => h("div", { class: "grid grid-cols-2 sm:grid-cols-3 gap-2" }, ...children);
const group = (title: string, ...content: Child[]) =>
  h("section", { class: "space-y-2" }, h("h3", { class: "font-semibold text-base" }, title), ...content);
const fold = (label: string, ...content: Child[]) =>
  h("details", { class: "rounded-xl border border-base-content/10 px-3" },
    h("summary", { class: "cursor-pointer py-3 font-medium" }, label), h("div", { class: "pb-3 space-y-3" }, ...content));

function heatmap(heat: (number | null)[][], locale: Locale, t: Text): HTMLElement {
  const scale = Math.max(1, ...heat.flat().map(n => n ?? 0));
  const names = heat.map((_, day) => new Date(2024, 0, day + 1).toLocaleDateString(locale, { weekday: "short" }));
  const detail = h("output", { class: "text-sm tabular-nums text-primary font-medium", attrs: { "aria-live": "polite" } }, DASH);
  const table = h("div", { class: "grid grid-cols-8 gap-1 text-center text-xs max-w-lg mx-auto items-center" },
    h("span", null, t("hour")), ...names.map(name => h("span", null, name)));
  for (let i = 0; i < 24; i++) {
    table.append(h("span", { class: "muted tabular-nums" }, hour(i)));
    heat.forEach((column, j) => {
      const n = column[i];
      const label = `${names[j]} · ${hour(i)} · ${bytes(n)}`;
      const show = () => { detail.textContent = label; };
      const tile = h("button", { class: "h-6 relative rounded bg-base-200 text-xs", title: label,
        attrs: { type: "button", "aria-label": label }, on: { mouseenter: show, click: show, focus: show } },
        n == null ? DASH : h("span", { class: "absolute inset-0 rounded bg-primary", style: `opacity:${0.12 + 0.88 * Math.sqrt(n / scale)}` }));
      tile.disabled = n == null;
      table.append(tile);
    });
  }
  return fold(t("heat"), info(t("heat_help")), h("div", { class: "sticky top-0 z-10 py-2 text-center bg-base-100" }, detail), table);
}

/** Use the daemon's calendar labels. During a clock change, repeated hours stay separate. */
function slotLabel(date: string, slot: HourUsage): string {
  const local = date + " " + hour(slot.hour);
  const minutes = Math.round((Date.parse(local.replace(" ", "T") + ":00Z") - slot.at) / 60_000);
  if (!Number.isFinite(minutes) || Math.abs(minutes) > 14 * 60) return local;
  const offset = String(Math.floor(Math.abs(minutes) / 60)).padStart(2, "0") + ":" + String(Math.abs(minutes) % 60).padStart(2, "0");
  return local + " (UTC" + (minutes < 0 ? "-" : "+") + offset + ")";
}

function daily(days: DayUsage[], t: Text, duration: (ms: Reading) => string): HTMLElement {
  const select = h("select", { class: "select select-sm", attrs: { "aria-label": t("date") } },
    ...days.map(d => h("option", { attrs: { value: d.date } }, `${d.date} · ${bytes(d.bytes)}`)));
  const body = h("div", { data: { year: "hours" } });
  function show(d: DayUsage): void {
    const header = [t("hour"), t("down"), t("up"), t("traffic")];
    mount(body, grid(stat(t("down"), bytes(d.down)), stat(t("up"), bytes(d.up)), stat(t("observed"), duration(d.measuredMs))),
      d.hours.length ? h("table", { class: "w-full table-fixed text-xs tabular-nums text-right mt-2" },
        h("thead", null, h("tr", null, ...header.map(label => h("th", { class: "py-2 first:text-left", attrs: { scope: "col" } }, label)))),
        h("tbody", null, ...d.hours.map(slot => h("tr", { class: "border-t border-base-content/10" },
          h("th", { class: "text-left py-2", title: slotLabel(d.date, slot), attrs: { scope: "row" } }, hour(slot.hour)),
          ...[slot.down, slot.up, slot.bytes].map(n => h("td", { class: "py-2" }, bytes(n))))))) : info(t("hour_none")));
  }
  select.selectedIndex = days.length - 1;
  select.addEventListener("change", () => show(days[select.selectedIndex]!));
  show(days.at(-1)!);
  return group(t("date"), select, body);
}

export function yearPage(
  r: YearReport, chapter: Chapter, locale: Locale, t: Text, reveal: boolean, toggle: () => void,
): HTMLElement {
  const time = (at: number) => new Date(at).toLocaleString(locale, { timeZoneName: "short" });
  const duration = (ms: Reading) => ms == null ? DASH : formatDuration(ms / 1000, locale);
  const percent = (n: number) => n.toLocaleString(locale, { style: "percent", maximumFractionDigits: 1 });
  const decimal = (n: number) => n.toLocaleString(locale, { maximumFractionDigits: 1 });
  const area = (key: HistoryCategory, title: YearWord, ...content: Child[]) => {
    const c = r.coverage[key];
    return group(t(title), !r.enabled[key] ? info(t("disabled")) : !r[key] ? info(t("missing")) :
      h("div", { class: "space-y-3" }, c && info(`${c.firstDay} – ${c.lastDay} · ${t("coverage", { count: c.days })}`), ...content));
  };
  const range = (name: string, v: Extremes | null, unit: string | ((n: number) => string)) => {
    if (!v) return null;
    const show = (n: number) => typeof unit === "string" ? `${decimal(n)} ${unit}` : unit(n);
    return h("div", { class: "space-y-2" }, h("h4", { class: "font-medium" }, name),
      grid(stat(t("max"), show(v.max), time(v.maxAt)), stat(t("min"), show(v.min), time(v.minAt)),
        stat(t("mean"), show(v.sum / v.count), t("samples", { count: v.count }))));
  };
  const { traffic: u, connection: w, signal: s, devices: d, cells: c, service: f, router: a, messages } = r;
  const content = h("div", { class: "space-y-6" });
  const identity = () => h("button", { class: "btn btn-sm btn-outline h-auto py-2 whitespace-normal", data: { year: "reveal" },
    attrs: { "aria-pressed": String(reveal) }, on: { click: toggle } }, icon(reveal ? "eye-off" : "eye"), t(reveal ? "hide" : "show"));
  const peak = () => stat(t("peak"), d?.peak, d?.at ? time(d.at) : null);
  const measured = (title: string, values: Usage) => stat(title, bytes(values.bytes), duration(values.measuredMs));
  const together = () => stat(t("together"), f?.since ? duration((r.throughMs ?? r.generatedAtMs) - f.since) : DASH,
    f?.since ? t("since", { day: new Date(f.since).toLocaleDateString(locale) }) : null);

  if (chapter === "overview") {
    const high = Math.max(1, ...u?.months.map(m => m.bytes ?? 0) ?? []);
    const label = (n: number) => new Date(r.year, n - 1, 1).toLocaleDateString(locale, { month: "short" });
    const months = u && group(t("months"),
      h("div", { class: "grid grid-cols-12 gap-1 tabular-nums text-center", attrs: { role: "list" } }, ...u.months.map(m => {
        const name = `${label(m.month)} · ${bytes(m.bytes)}`;
        return h("div", { title: name, attrs: { role: "listitem", "aria-label": name } },
          h("div", { class: "bg-base-200 rounded flex items-end justify-center h-16 overflow-hidden" },
            m.bytes == null ? h("span", { class: "muted self-center" }, DASH) :
              h("div", { class: "bg-primary w-full rounded", style: `height:${m.bytes ? Math.max(3, 100 * m.bytes / high) : 0}%` })),
          h("span", { class: "text-xs muted" }, m.month));
      })),
      h("div", null, ...u.months.filter(m => m.bytes != null).map(m => row(label(m.month), bytes(m.bytes),
        `${t("down")} ${bytes(m.down)} · ${t("up")} ${bytes(m.up)} · ${duration(m.measuredMs)}`))));
    content.append(area("traffic", "traffic", u && h("div", { class: "rounded-2xl bg-primary/10 px-4 py-5 space-y-2" },
      h("p", { class: "text-3xl sm:text-4xl font-semibold tabular-nums text-primary" }, bytes(u.total.bytes)),
      info(`${t("down")} ${bytes(u.total.down)} · ${t("up")} ${bytes(u.total.up)} · ${t("observed")} ${duration(u.total.measuredMs)}`)),
      months), grid(
      stat(t("often"), u?.favoriteHour ? hour(u.favoriteHour.hour) : DASH,
        u?.favoriteHour && t("active_days", { count: u.favoriteHour.days })),
      stat(t("fast"), speed(u?.dl?.max), u?.dl && time(u.dl.maxAt)), peak(), stat(t("online"), duration(w?.onlineMs)),
      stat(t("seen_time"), duration(a?.observedMs)), together()));
  }
  if (chapter === "usage") {
    const current = u?.current;
    const peakHour = (slot: (HourUsage & { date?: string }) | null) => {
      if (!slot) return null;
      const date = slot.date ?? u?.days.find(day => day.hours.some(h => h.at === slot.at && h.hour === slot.hour))?.date;
      return date ? slotLabel(date, slot) : time(slot.at);
    };
    content.append(area("traffic", "usage", u && grid(
      measured(t("traffic"), u.total), measured(t("week"), u.weekday), measured(t("weekend"), u.weekend),
      stat(t("top_day"), bytes(u.busiestDay?.bytes), u.busiestDay?.date),
      stat(t("top_hour"), bytes(u.busiestHour?.bytes), peakHour(u.busiestHour)),
      stat(t("fast_hour"), speed(u.fastestHour?.meanBps), peakHour(u.fastestHour))),
      u?.days.length ? daily(u.days, t, duration) : null,
      u?.favoriteHour && row(t("often"), hour(u.favoriteHour.hour), t("often_hint")),
      u?.days.some(v => v.hours.length) && heatmap(u.heatmap, locale, t),
      range(t("rate_down"), u?.dl ?? null, speed), range(t("rate_up"), u?.ul ?? null, speed),
      u?.days.length ? row(t("resets"), u.resets) : null,
      current && group(t("counters"), info(t("separate")), info(time(current.at)),
        grid(stat(t("down"), bytes(current.totalDown)), stat(t("up"), bytes(current.totalUp)),
          stat(t("cycle"), bytes(current.cycle?.bytes), current.cycle?.start))),
      u?.cycles.length ? fold(t("cycles"), info(t("separate")), ...u.cycles.map(cycle => row(cycle.start ?? DASH,
        bytes(cycle.bytes) + (cycle.limit ? ` / ${bytes(cycle.limit)}` : ""), time(cycle.at) + (cycle.over ? ` · ${t("over")}` : "")))) : null));
  }

  if (chapter === "radio") {
    const distribution = (title: string, values: Partial<Record<string, number>>, network: boolean) => {
      const total = Object.values(values).reduce<number>((n, value) => n + (value ?? 0), 0);
      if (!total) return null;
      return group(title, ...Object.entries(values).map(([label, ms]) =>
        row(network ? label : `${label}×`, percent(ms! / total), network ?
          `${duration(ms)} · ${bytes(u?.byRat?.[label as keyof typeof u.byRat])}` : duration(ms))));
    };
    content.append(area("signal", "signal", s && range("LTE · RSRP", s.lte, "dBm"), s && range("NR · RSRP", s.nr, "dBm"),
      s?.worstLteDay && row(`LTE · ${t("worst")}`, s.worstLteDay.date, `${decimal(s.worstLteDay.mean)} dBm`),
      s?.worstNrDay && row(`NR · ${t("worst")}`, s.worstNrDay.date, `${decimal(s.worstNrDay.mean)} dBm`),
      s && distribution(t("modes"), s.modeMs, true), s && distribution(t("aggregation"), s.carrierMs, false),
      s && info(t("mode_note")),
      s?.carriers.length ? fold(t("carrier"), ...s.carriers.map(cr => group(cr.name, range("RSRP", cr.rsrp, "dBm"),
        range("RSRQ", cr.rsrq, "dB"), range("SINR", cr.sinr, "dB"), range("RSSI", cr.rssi, "dBm")))) : null),
      area("connection", "connection", w && grid(stat(t("online"), duration(w.onlineMs)), stat(t("offline"), duration(w.offlineMs)),
        stat(t("drops"), w.drops), stat(t("most_drops"), w.mostDrops?.count, w.mostDrops?.date),
        stat(t("longest"), duration(w.longest?.durationMs), w.longest && time(w.longest.at) + (w.longest.complete ? "" : ` · ${t("incomplete")}`)),
        stat(t("reboots"), w.reboots), stat(t("redials"), w.redials), stat(t("heals"), w.heals),
        stat(t("ip"), w.ipChanges), stat(t("roaming"), duration(w.roamingMs)), stat(t("operator"), w.operatorChanges))));
  }

  if (chapter === "devices") {
    if (d?.top.length || c?.top.length) content.append(identity());
    content.append(area("devices", "clients",
      d?.truncated && info(t("limitedClients")), d && grid(peak(), stat(t("average"), d.average == null ? DASH : decimal(d.average)),
        stat(t("unique"), d.distinct ?? DASH)),
      d && d.distinct !== null && d.distinct > 0 && group(t("medium"), ...Object.entries(d.media).filter(([, n]) => n > 0).map(([k, n]) =>
        row(k === "wired" || k === "other" ? t(k) : k.replace("g", " GHz"), n))),
      d?.top.length ? group(t("top"), ...d.top.map((v, i) =>
        row(`#${i + 1} ${reveal && v.name ? v.name : ""}`, duration(v.onlineMs),
          `${t("seen", { day: new Date(v.first).toLocaleDateString(locale) })} · ${t("coverage", { count: v.days })}`))) : null),
      area("cells", "cells", c?.truncated && info(t("limitedCells")),
        c && grid(stat(t("cells"), c.distinct), stat(t("switches"), c.switches), stat(t("adjacent"), c.neighbors)),
        ...c?.top.map((v, i) => row(`#${i + 1} ${reveal ? v.key : ""}`, duration(v.ms), t("samples", { count: v.samples }))) ?? []));
  }

  if (chapter === "activity") {
    if (a?.sensors.length) content.append(identity());
    content.append(area("service", "service", f && grid(together(), stat(t("running"), duration(f.upMs)),
      stat(t("reads"), f.reads ? percent((f.readOK ?? 0) / f.reads) : DASH,
        f.reads ? `${f.readOK ?? 0} / ${f.reads}` : null), stat(t("yields"), f.yields), stat(t("writes"), f.writes),
      stat(t("alerts"), f.alerts), stat(t("telegram"), f.telegram))),
      area("router", "router", a && grid(stat(t("seen_time"), duration(a.observedMs)),
        stat(t("uptime"), duration(a.lastUptimeSec === null ? null : a.lastUptimeSec * 1000))),
        a && range(t("temperature"), a.temperature, "°C"), a && range(t("cpu"), a.cpu, "%"),
        a && range(t("memory"), a.memory, "%"), a && range(t("battery"), a.battery, "%"),
        ...a?.sensors.map((sensor, i) => range(reveal ? sensor.name : `${t("temperature")} #${i + 1}`, sensor.temperature, "°C")) ?? []),
      area("messages", "messages", messages && grid(stat(t("received"), messages.received), stat(t("sent"), messages.sent))));
  }
  return content;
}
