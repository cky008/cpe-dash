import type { DayUsage, HourUsage, Usage } from "../../../src/year-usage.ts";
import type { YearReport } from "../../../src/year-report.ts";
import type { Locale, MessageParams } from "../core/i18n.ts";
import { annualGrid, hourSlots, typedDay } from "../core/year-highlights.ts";
import { DASH, formatBitRate, formatBytes, joinScaled } from "../core/format.ts";
import type { PanelWords } from "../i18n/panels-zh-CN.ts";
import { type Child, h, icon, mount } from "./dom.ts";

export type Chapter = "overview" | "usage" | "radio" | "devices" | "activity";
export type YearWord = keyof PanelWords["year"];
export type Words = (key: YearWord, params?: MessageParams) => string;
type Traffic = NonNullable<YearReport["traffic"]>;
export const bytes = (n: number | string | null | undefined) => n == null ? DASH : joinScaled(formatBytes(Number(n)));
const pad = (n: number) => String(n).padStart(2, "0");
export const hour = (n: number) => pad(n) + ":00";
const weekday = (i: number, locale: Locale) => new Date(2024, 0, i + 1).toLocaleDateString(locale, { weekday: "short" });
export const panel = (title: string, right: Child, ...body: Child[]) =>
  h("section", { class: "yr-panel" }, h("div", { class: "yr-panel-head" }, h("h3", null, title), right), ...body);
const note = (text: string) => h("p", { class: "yr-note" }, text);

/** A single tab stop per chart. Movement selects only observed values. */
function pickable(container: HTMLElement, onPick: (button: HTMLButtonElement) => void, stride = 1) {
  let active: HTMLButtonElement | undefined;
  const choose = (button: HTMLButtonElement, select = true) => {
    if (active) {
      active.setAttribute("aria-pressed", "false");
      active.tabIndex = -1;
    }
    active = button;
    button.setAttribute("aria-pressed", String(select));
    button.tabIndex = 0;
    if (select) onPick(button);
  };
  container.addEventListener("keydown", e => {
    if (e.altKey || e.ctrlKey || e.metaKey || !(e.target instanceof HTMLButtonElement)) return;
    const items = [...container.querySelectorAll<HTMLButtonElement>("button[data-slot]:enabled")];
    const current = items.indexOf(e.target);
    if (current < 0) return;
    // Use the physical coordinates of the grid. Missing samples don't
    // shorten a week or change the weekday of a later observation.
    let next: HTMLButtonElement | undefined;
    if (e.key === "Home") next = items[0];
    else if (e.key === "End") next = items.at(-1);
    // Sequential access also reaches observations isolated in both axes.
    else if (stride !== 1 && (e.key === "PageUp" || e.key === "PageDown")) next = items[current + (e.key === "PageUp" ? -1 : 1)];
    else {
      const horizontal = e.key === "ArrowLeft" || e.key === "ArrowRight";
      if (!horizontal && e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      const step = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1;
      const position = (b: HTMLButtonElement) => Number(b.dataset.position ?? b.dataset.slot);
      const across = horizontal === (stride === 24);
      const axis = (pos: number) => across ? Math.floor(pos / stride) : pos % stride;
      const line = axis(position(e.target));
      for (let i = current + step; items[i]; i += step) {
        if (stride === 1 || axis(position(items[i]!)) === line) { next = items[i]; break; }
      }
    }
    e.preventDefault();
    if (!next) return;
    choose(next);
    next.focus();
  });
  return { choose, item(index: number, label: string, enabled: boolean, ...children: Child[]) {
    const button: HTMLButtonElement = h("button", { title: label, data: { slot: String(index) },
      attrs: { type: "button", "aria-label": label, "aria-pressed": "false", tabindex: "-1" },
      on: { click: () => choose(button) } }, ...children);
    if (stride !== 1) button.setAttribute("aria-keyshortcuts", "PageUp PageDown");
    button.disabled = !enabled;
    return button;
  } };
}

function directions(t: Words, v: Usage) {
  return h("span", { class: "yr-pair" },
    h("span", null, icon("arrow-down"), t("down") + " " + bytes(v.down)),
    h("span", null, icon("arrow-up"), t("up") + " " + bytes(v.up)));
}
interface Slot {
  tick: string;
  name: string;
  value?: Usage | null;
  meanBps?: number | null;
}

function bars(kind: "months" | "hours", slots: Slot[], t: Words) {
  const scale = Math.max(...slots.map(s => s.value?.bytes ?? 0), 1);
  const output = h("output", { class: "yr-readout" });
  const chart = h("div", { class: "yr-bars" });
  const selection = pickable(chart, button => {
    const s = slots[Number(button.dataset.slot)]!;
    mount(output, h("strong", null, s.name + " · " + bytes(s.value!.bytes)), directions(t, s.value!),
      s.meanBps != null && note(t("hourly_avg", { value: joinScaled(formatBitRate(s.meanBps)) })));
  });
  let peak: HTMLButtonElement | undefined, max = -1, partial = false;
  slots.forEach(({ tick, name, value }, i) => {
    const size = value?.bytes, down = value?.down, up = value?.up;
    const split = down != null && up != null && down + up === size;
    const label = `${name} · ${bytes(size)}` + (split ? ` · ${t("down")} ${bytes(down)} · ${t("up")} ${bytes(up)}` : "");
    const bar = h("span", { class: "yr-column" }, size != null && h("span", { class: "yr-stack" + (split ? "" : " total-only"),
      style: `height:${100 * size / scale}%` }, split && h("span", { style: `height:${size ? 100 * up / size : 0}%` })));
    const button = selection.item(i, label, size != null, bar, h("span", { class: "yr-tick" }, tick));
    chart.append(button);
    if (size != null && size > max) { peak = button; max = size; }
    if (size != null && !split) partial = true;
  });
  if (peak) selection.choose(peak);
  return h("div", { data: { chart: kind }, class: "yr-chart" }, chart, peak ? output : note(t("missing")), partial && note(t("no_split")));
}

export function monthly(u: Traffic, locale: Locale, t: Words) {
  const slots = Array.from({ length: 12 }, (_, i) => ({
    name: new Date(2024, i, 1).toLocaleDateString(locale, { month: "long" }),
    tick: String(i + 1), value: u.months.find(m => m.month === i + 1),
  }));
  const legend = h("span", { class: "yr-legend" }, h("span", null, t("down")), h("span", null, t("up")));
  return panel(t("months"), legend, bars("months", slots, t));
}

/** Repeat a wall hour with its own offset on a clock change, including half-hour zones. */
export function slotLabel(date: string, slot: HourUsage): string {
  const local = date + " " + hour(slot.hour);
  const minutes = Math.round((Date.parse(local.replace(" ", "T") + ":00Z") - slot.at) / 60_000);
  if (!Number.isFinite(minutes) || Math.abs(minutes) > 14 * 60) return local;
  return local + " (UTC" + (minutes < 0 ? "-" : "+") + pad(Math.floor(Math.abs(minutes) / 60)) + ":" + pad(Math.abs(minutes) % 60) + ")";
}

const shade = (n: number | null, scale: number) => n == null ? "0" : String(1 + Math.round(5 * Math.sqrt(n / scale)));

function weekGrid(u: Traffic, t: Words, locale: Locale, hourlyDays: number) {
  const scale = Math.max(1, ...u.heatmap.flat().map(n => n ?? 0));
  const grid = h("div", { class: "yr-week-grid", data: { chart: "week" } });
  const detail = h("output", { class: "yr-readout" });
  const selection = pickable(grid, button => {
    const k = Number(button.dataset.slot), d = Math.floor(k / 24), i = k % 24;
    mount(detail, h("strong", null, weekday(d, locale) + " " + hour(i)), bytes(u.heatmap[d]![i]));
  }, 24);
  let peak: HTMLButtonElement | undefined, max = -1;
  u.heatmap.forEach((values, d) => {
    const day = weekday(d, locale);
    grid.append(h("span", null, day));
    values.forEach((n, i) => {
      const button = selection.item(d * 24 + i, `${day} ${hour(i)} · ${bytes(n)}`, n != null);
      button.dataset.shade = shade(n, scale);
      grid.append(button);
      if (n != null && n > max) { peak = button; max = n; }
    });
  });
  for (let i = 0; i < 24; i += 3) grid.append(h("span", { style: `grid-column:${i + 2}/span 2` }, pad(i)));
  if (peak) selection.choose(peak);
  return panel(t("weekly_title"), null, note(t("heat_help") + " " + t("hourly_span", { count: hourlyDays })), grid, detail);
}

function hourly(day: DayUsage, t: Words, duration: (ms: number) => string) {
  const ticks = hourSlots(day.hours);
  let next = 0;
  const slots = ticks.map((value, i) => {
    const n = value?.hour ?? next;
    next = n + 1;
    const repeated = ticks[i - 1]?.hour === n || ticks[i + 1]?.hour === n;
    return { meanBps: value?.meanBps ?? null, tick: n % 3 || ticks[i - 1]?.hour === n ? "" : pad(n), value,
      name: repeated && value ? slotLabel(day.date, value).slice(11) : hour(n) };
  });
  const header = [t("hour"), t("down"), t("up"), t("traffic")];
  const table = h("table", { class: "yr-hour-table" },
    h("thead", null, h("tr", null, ...header.map(label => h("th", { attrs: { scope: "col" } }, label)))),
    h("tbody", null, ...ticks.flatMap(slot => {
      if (!slot) return [];
      const stamp = slotLabel(day.date, slot);
      const repeated = day.hours.filter(item => item.hour === slot.hour).length > 1;
      return [h("tr", null, h("th", { title: stamp, attrs: { scope: "row" } }, repeated ? stamp.slice(11) : hour(slot.hour)),
        ...[slot.down, slot.up, slot.bytes].map(n => h("td", null, bytes(n))))];
    })));
  const chart = h("div", { class: "yr-intraday" },
    h("div", { class: "yr-day-sum" }, h("strong", null, bytes(day.bytes)), directions(t, day)),
    day.hours.length ? bars("hours", slots, t) : note(t("hour_none")),
    note(t("observed") + " · " + duration(day.measuredMs)));
  const detail = h("details", { class: "yr-fold" }, h("summary", null, day.date + " · " + t("hours_detail")), table);
  return { chart, detail };
}

/** The calendar, month headings and date controls all select the same measured day. */
export function dailyCharts(year: number, u: Traffic, locale: Locale, t: Words, duration: (ms: number) => string, expanded: boolean, hourlyDays: number, selected?: string, onDate?: (date: string) => void) {
  const { rows, columns } = annualGrid(year);
  const { days } = u;
  const byDate = new Map(days.map((day, i) => [day.date, i]));
  const scale = Math.max(1, ...days.map(d => d.bytes ?? 0));
  const hint = t("date_hint", { year });
  const input = h("input", { title: hint, attrs: { type: "text", inputmode: "numeric", enterkeyhint: "go",
    autocomplete: "off", placeholder: "YYYY-MM-DD", "aria-label": t("date"), "aria-description": hint } });
  const calendar = h("input", { attrs: { type: "date", min: `${year}-01-01`, max: `${year}-12-31`, "aria-label": t("date_pick") } });
  const field = h("div", { class: "yr-date" }, input,
    h("span", { title: t("date_pick") }, icon("calendar"), calendar));
  let last = "", previous = -1, following = -1;
  const dayGrid = h("div", { class: "yr-calendar", data: { chart: "days" }, style: `--weeks:${columns}` });
  const slide = h("div", { class: "yr-slide" }, dayGrid);
  const arrows = (key: "prev_day" | "next_day", delta: number) =>
    h("button", { title: t(key), data: { step: String(delta) }, attrs: { type: "button", "aria-label": t(key) },
      on: { click: () => chooseIndex(delta < 0 ? previous : following) } }, icon("chevron-left"));
  const prev = arrows("prev_day", -1), next = arrows("next_day", 1);
  const body = h("div", null);
  const rowsByHour = h("div", { class: "yr-hours-detail", data: { year: "hours" } });
  let showRows = expanded, ready = false;
  const sync = (date: string | null) => {
    calendar.value = date ?? "";
    if (date) {
      last = date;
      if (ready) onDate?.(date);
      input.value = date;
      input.removeAttribute("aria-invalid");
    } else input.setAttribute("aria-invalid", "true");
    previous = date ? days.findLastIndex(d => d.date < date) : -1;
    following = date ? days.findIndex(d => d.date > date) : -1;
    prev.disabled = previous < 0;
    next.disabled = following < 0;
    showRows = rowsByHour.querySelector("details")?.open ?? showRows;
    for (const m of dayGrid.querySelectorAll("button[data-month]")) {
      m.setAttribute("aria-pressed", String(m.getAttribute("data-month") === date?.slice(5, 7)));
    }
  };
  const selection = pickable(dayGrid, button => {
    const i = Number(button.dataset.slot);
    const day = days[i]!;
    sync(day.date);
    const { chart, detail } = hourly(day, t, duration);
    detail.open = showRows;
    mount(body, chart);
    mount(rowsByHour, day.hours.length > 0 && detail);
    requestAnimationFrame(() => {
      if (!button.isConnected) return;
      const left = button.getBoundingClientRect().left - slide.getBoundingClientRect().left;
      if (left < 0 || left + button.offsetWidth > slide.clientWidth) slide.scrollLeft += left - slide.clientWidth / 2;
    });
  }, 7);
  const available = new Map<number, HTMLButtonElement>();
  function chooseIndex(i: number) {
    const tile = available.get(i);
    if (tile) selection.choose(tile);
  }
  function go(raw: string) {
    const date = typedDay(raw, year);
    const i = date ? byDate.get(date) : undefined;
    if (i !== undefined) return chooseIndex(i);
    // Keep an entry point for keyboard users, but no stale highlight or
    // hourly details for a different date while this field has no match.
    sync(date);
    const nearby = available.get(previous >= 0 ? previous : following >= 0 ? following : 0);
    if (nearby) selection.choose(nearby, false);
    mount(body, h("div", { class: "yr-intraday" },
      h("p", { class: "yr-note", attrs: { role: "status" } }, date ? t("date_missing", { date }) : hint)));
    mount(rowsByHour);
  }
  input.addEventListener("focus", () => input.select());
  input.addEventListener("change", () => go(input.value));
  input.addEventListener("input", event => {
    if (event instanceof InputEvent && event.isComposing) return;
    if ((event instanceof InputEvent && event.inputType === "insertFromPaste") ||
        /^(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(input.value)) go(input.value);
  });
  input.addEventListener("keydown", event => {
    if (event.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
    event.preventDefault();
    event.stopPropagation();
    go(event.key === "Enter" ? input.value : last);
    input.select();
  });
  calendar.addEventListener("change", () => go(calendar.value || last));
  calendar.addEventListener("click", event => {
    if (calendar.showPicker && event.isTrusted) {
      try { calendar.showPicker(); event.preventDefault(); }
      catch { /* The browser still has the native date field. */ }
    }
  });
  for (const { date, week, weekday: day } of rows) {
    const col = week + 1, i = byDate.get(date), value = i == null ? null : days[i]!.bytes;
    if (date.endsWith("-01")) {
      const month = date.slice(5, 7);
      const recorded = days.filter(d => d.date.slice(5, 7) === month && d.bytes != null);
      const peak = recorded.sort((a, b) => b.bytes! - a.bytes!)[0];
      const monthName = new Date(2024, Number(month) - 1, 1).toLocaleDateString(locale, { month: "short" });
      const monthButton = h("button", { class: "yr-month", style: `grid-area:1/${col}/2/span 4`, data: { month },
        title: peak ? t("view_day", { date: peak.date }) : t("missing"),
        on: { click: () => { if (peak) chooseIndex(byDate.get(peak.date)!); } } }, monthName);
      monthButton.disabled = !peak;
      dayGrid.append(monthButton);
    }
    const label = `${date} · ${bytes(value)}`;
    const tile = i == null ? h("span", { title: label }) : selection.item(i, label, true);
    tile.style.gridArea = `${day + 2}/${col}`;
    tile.dataset.shade = shade(value, scale);
    dayGrid.append(tile);
    if (i != null && tile instanceof HTMLButtonElement) {
      tile.dataset.position = String(week * 7 + day);
      available.set(i, tile);
    }
  }
  if (selected) go(selected);
  else chooseIndex(byDate.get(u.busiestDay?.date ?? "") ?? days.length - 1);
  ready = true;
  const legend = h("div", { class: "yr-scale" }, t("low"),
    ...[1, 2, 3, 4, 5, 6].map(n => h("i", { data: { shade: String(n) } })), t("high"));
  const labels = h("div", { class: "yr-day-labels" }, ...[0, 2, 4, 6].map(i =>
    h("span", { style: `grid-row:${i + 2}` }, weekday(i, locale))));
  return h("div", { class: "yr-flow" },
    panel(t("daily_title"), legend, note(t("chart_hint")), h("div", { class: "yr-daymap" }, labels, slide)),
    h("div", { class: "yr-split" }, panel(t("hour_title"), h("div", { class: "yr-picker" }, prev, field, next), body),
      hourlyDays > 0 && weekGrid(u, t, locale, hourlyDays)), rowsByHour);
}

export function connectionCharts(r: YearReport, fiveG: number | null, t: Words, locale: Locale) {
  const s = r.signal!;
  const series = ["NSA", "SA", "LTE", "WCDMA"] as const;
  const labels = ["5G NSA", "5G SA", "4G LTE", "3G WCDMA"];
  const total = series.reduce((sum, mode) => sum + (s.modeMs[mode] ?? 0), 0);
  const ratio = (value: number) => value.toLocaleString(locale, { style: "percent", maximumFractionDigits: 1 });
  let start = 0;
  const segments: string[] = [];
  const legend = h("div", { class: "yr-donut-key" });
  series.forEach((mode, i) => {
    const ms = s.modeMs[mode];
    if (ms == null || !total) return;
    const frac = ms / total, color = `var(--yr-mode${i})`;
    if (ms > 0) segments.push(`${color} ${start}% ${start + frac * 100}%`);
    start += frac * 100;
    legend.append(h("div", null, h("span", { style: `--key:${color}` }, labels[i]), h("strong", null, ratio(frac))));
  });
  const donut = h("div", { class: "yr-donut-box", data: { chart: "modes" } },
    h("div", { class: "yr-donut", style: `background:conic-gradient(${segments.join(",")})` },
      h("div", null, h("strong", null, fiveG != null ? ratio(fiveG) : DASH), t("fiveg_time"))),
    legend);
  const values = [["5G · NR", s.nr], ["4G · LTE", s.lte]] as const;
  const samples = values.flatMap(([, v]) => v ? [v.max, v.min] : []);
  const lo = Math.min(-120, ...samples), hi = Math.max(-50, ...samples);
  const pos = (n: number) => 100 * (n - lo) / (hi - lo);
  const fixed = (n: number) => n.toLocaleString(locale, { maximumFractionDigits: 1 });
  const ranges = h("div", { class: "yr-ranges", data: { chart: "signal" } },
    ...values.map(([label, sample]) => {
      if (!sample) return null;
      const avg = sample.sum / sample.count;
      return h("div", null,
        h("div", { class: "yr-line" }, label, h("strong", null, fixed(avg) + " dBm")),
        h("div", { class: "yr-rail" },
          h("i", { style: `left:${pos(sample.min)}%;width:${pos(sample.max) - pos(sample.min)}%` }),
          h("b", { style: `left:${pos(avg)}%` })),
        note(`${t("min")} ${fixed(sample.min)} · ${t("max")} ${fixed(sample.max)} dBm`));
    }));
  return h("div", { class: "yr-split" },
    panel(t("modes_title"), null, total > 0 ? donut : note(t("missing"))),
    panel(t("mean_strength"), note(t("signal_key")), samples.length ? ranges : note(t("missing"))));
}

export function ranking(title: string, rows: { label: string; ms: number; info: string }[], duration: (ms: number) => string) {
  const scale = Math.max(1, ...rows.map(r => r.ms));
  return panel(title, null, h("ol", { class: "yr-ranks", data: { chart: "ranking" } }, ...rows.map((entry, i) =>
    h("li", null, h("span", { class: "yr-rank" }, pad(i + 1)), h("div", null,
      h("div", { class: "yr-line" }, h("bdi", null, entry.label), h("strong", null, duration(entry.ms))),
      h("div", { class: "yr-rail" }, h("i", { style: `width:${100 * entry.ms / scale}%` })),
      note(entry.info))))));
}
