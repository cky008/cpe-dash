import type { YearReport } from "../../../src/year-report.ts";
import { formatBitRate, formatBytes, formatDuration, joinScaled } from "../core/format.ts";
import type { MessageParams } from "../core/i18n.ts";
import { type StoryScene, curveStory, shownMonth, shownYear, yearHighlights } from "../core/year-highlights.ts";
import type { AppContext } from "./context.ts";
import { h, icon } from "./dom.ts";
import type { landscape } from "./year-landscape.ts";
import { type Chapter, type OpenTrend, type YearWord, curveMetric, curveSpan, moment, routerMark, routerMonths, sharedNote, trendLink } from "./year-charts.ts";

interface Story {
  art?: typeof landscape | undefined;
  ctx: AppContext;
  report: YearReport;
  head: HTMLElement;
  mountTo: HTMLElement;
  actions: HTMLElement;
  t: (key: YearWord, params?: MessageParams) => string;
  details: (part: Chapter, day?: string) => void;
  openTrend: OpenTrend;
  index: number;
  remember: (i: number) => void;
}

const pad = (n: number) => String(n).padStart(2, "0");
const number = (value: string | number, unit = "") =>
  h("p", { class: "yr-big", data: { digits: String(value).length > 5 ? "many" : "few" } }, value, unit && h("small", null, " ", unit));

export function amount(n: number) {
  const size = formatBytes(n);
  return number(size.value, size.unit);
}

export function breakdown(report: YearReport, t: Story["t"]) {
  const total = report.traffic && shownYear(report.traffic);
  const text = (key: "down" | "up") => total?.[key] != null &&
    h("span", null, icon("arrow-" + key), t(key), " ", h("b", null, joinScaled(formatBytes(total[key]))));
  return h("div", { class: "yr-transfer" }, text("down"), text("up"));
}

export function annualCover(title: string, intro: string, actions: HTMLElement, art?: typeof landscape) {
  return h("section", { class: "yr-card yr-cover", data: { scene: "usage", year: "empty" } },
    h("div", { class: "yr-copy" }, h("h2", null, title), h("p", null, intro), actions),
    art && h("div", { class: "yr-art" }, art("usage")));
}

function chapterContent(scene: StoryScene, { ctx, report, t, details, openTrend }: Story, f: ReturnType<typeof yearHighlights>) {
  const { traffic: u, devices, cells } = report;
  const locale = ctx.tr.locale;
  const date = (d: string, opts: Intl.DateTimeFormatOptions = { month: "long", day: "numeric" }) =>
    new Date(d + "T12:00Z").toLocaleDateString(locale, { ...opts, timeZone: "UTC" });
  const decimal = (n: number, precision = 1) => n.toLocaleString(locale, { maximumFractionDigits: precision });
  const p = (text: string) => h("p", null, text);
  const title = (text: string) => h("h2", null, text);
  const note = (text: string) => h("p", { class: "yr-caption" }, text);
  const open = (label: string, part: Chapter, day?: string) => h("button", {
    class: part === "overview" ? "yr-pill yr-detail" : "yr-jump",
    data: { year: part === "overview" ? "details" : "read-day" }, on: { click: () => details(part, day) },
  }, label, h("span", { attrs: { "aria-hidden": "true" } }, " ↗"));
  const text = h("div", { class: "yr-copy" });
  let heading = "";
  switch (scene) {
    case "usage": {
      heading = t("annual_volume");
      const period = f.measured!;
      const viaRouter = routerMonths(u!, t);
      text.append(title(t("usage_story")), amount(shownYear(u!).bytes!), breakdown(report, t),
        note(t("days_story", { start: date(period.first), end: date(period.last), coverage: t("coverage", { count: period.days }) })),
        viaRouter ? note(viaRouter) : "");
      break;
    }
    case "day": {
      heading = t("top_day");
      const busy = u!.busiestDay!;
      const shown = u!.months.map(shownMonth);
      const highest = shown.reduce((a, b) => (b.bytes ?? -1) > (a.bytes ?? -1) ? b : a);
      text.append(title(t("max_day_story", { date: date(busy.date), weekday: date(busy.date, { weekday: "long" }) })), amount(busy.bytes!));
      if (f.dayRatio !== null) text.append(p(t("daily_avg", { value: decimal(f.dayRatio) })));
      if (highest.bytes && shown.filter(m => m.bytes != null).length > 1) text.append(p(t("high_month", {
        month: date(`${report.year}-${pad(highest.month)}-01`, { month: "long" }), value: joinScaled(formatBytes(highest.bytes)),
      })), highest.router ? note(routerMark(highest.router, locale, t)) : "");
      text.append(open(t("read_day"), "usage", busy.date));
      break;
    }
    case "night": {
      heading = t("night_title");
      const hour = f.peakHour!, from = pad(hour) + ":00";
      text.append(title(t("night_story")), number(from), p(t("night_read", {
        from, to: pad(hour + 1) + ":00", size: joinScaled(formatBytes(f.hours[hour]!)),
      })), note(t("skyline") + " " + t("hourly_span", { count: f.hourlyDays })));
      break;
    }
    case "speed": {
      heading = t("speeds");
      const rate = (n: number) => joinScaled(formatBitRate(n));
      const leading = f.download ?? f.upload!;
      const peak = formatBitRate(leading.peak);
      const { when } = leading;
      text.append(title(t(f.download ? "peak_dl_story" : "peak_ul_story")), number(peak.value, peak.unit),
        p(t(f.download ? "avg_dl" : "avg_ul", { value: rate(leading.mean) })));
      if (f.download && f.upload) text.append(p(t("speed_up_pair", { peak: rate(f.upload.peak), mean: rate(f.upload.mean) })));
      text.append(note(t("peak_at", { time: "at" in when ? new Date(when.at).toLocaleString(locale, {
        month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short",
      }) : moment(when, t, locale) })));
      break;
    }
    case "devices": {
      heading = t("home_devices");
      const d = devices!, count = d.distinct ?? d.peak!;
      text.append(title(d.distinct == null ? t("peak") : t(d.truncated ? "partial_story" : "devices_story")),
        number(count, t("count_unit", { count })));
      if (d.peak != null && d.distinct != null) text.append(p(t("peak_story", { n: d.peak, count: d.peak })));
      if (d.top[0]?.onlineMs) text.append(p(t("longest_story", { time: formatDuration(d.top[0].onlineMs / 1000, locale) })));
      if (d.truncated) text.append(note(t("record_help")));
      break;
    }
    case "radio": {
      heading = t("radio");
      text.append(title(t(f.fiveG !== null ? "radio_story" : "wan_story")),
        number(decimal((f.fiveG ?? f.wan!) * 100, f.fiveG !== null ? 1 : 2), "%"),
        p(t(f.fiveG !== null ? "known_modes" : "known_wan")));
      if (cells?.distinct && cells.switches != null && !cells.truncated) text.append(p(t("cell_story", { count: cells.distinct, times: cells.switches })));
      if (f.fiveG !== null && f.wan !== null) text.append(note(t("wan_share", { value: decimal(f.wan * 100, 2) + "%" })));
      break;
    }
    case "curve": {
      heading = t("curve_title");
      const { dates, facts, shared, ...range } = curveStory(report);
      text.append(title(t("curve_story")), p(curveSpan(t, date(dates[0]!), date(dates.at(-1)!), dates.length)));
      for (const key of ["downloadBps", facts.nrRsrpDbm ? "nrRsrpDbm" : "lteRsrpDbm", "temperatureCelsius"] as const) {
        const v = facts[key];
        if (!v) continue;
        const { name, show } = curveMetric(key, t, locale);
        text.append(p(t("curve_fact", { name, mean: show(v.sum / v.count), max: show(v.max) })));
      }
      text.append(...shared.map(d => note(sharedNote(d, t, locale))), note(t("curve_why")), trendLink(t, openTrend, range, "yr-jump") || "");
      break;
    }
    case "end": {
      const year = locale === "zh-CN" ? report.year.toLocaleString("zh-CN-u-nu-hanidec", { useGrouping: false }) : report.year;
      const some = report.firstDay || report.trend;
      heading = some ? t("end_volume", { year }) : t("end_title");
      text.append(title(t(some ? "year_ending" : "no_year")));
      if (some) text.append(p(t("end_summary", { year: report.year })));
      text.append(p(t(some ? "year_last" : "skip_empty")), open(t("details"), "overview"));
      if (report.truncated) text.append(note(t("limited")));
      break;
    }
  }
  text.prepend(h("p", { class: "yr-kicker" }, heading));
  return { text, heading };
}

/** A chapter is real scroll content. Native scrolling, keys, dots and contents
 * all move the same viewport. Artwork never supplies dates or readings. */
export function yearStory(options: Story): void {
  const { t, report, mountTo, head, actions, remember } = options;
  const facts = yearHighlights(report);
  const pages = facts.scenes.map(scene => {
    const { heading, text } = chapterContent(scene, options, facts);
    return { scene, heading, text };
  });
  const n = pages.length;
  const track = h("div", { class: "yr-track", attrs: { tabindex: "0", role: "region", "aria-label": t("stories", { year: report.year }) } });
  const jumpList = h("div", { class: "yr-list" });
  const menu = h("details", { class: "yr-menu" },
    h("summary", null, t("contents"), icon("chevron-left")),
    h("div", { class: "yr-sections" }, jumpList, actions));
  const dots = h("div", { class: "yr-dots" });
  const count = h("span", { class: "yr-count", attrs: { "aria-live": "polite", "aria-atomic": "true" } });
  const step = (direction: 1 | -1) => h("button", {
    class: direction === 1 ? "yr-next" : "yr-prev",
    attrs: { "aria-label": t(direction === 1 ? "later" : "earlier") },
    on: { click: () => go(direction === 1 && current === n - 1 ? 0 : current + direction) },
  }, icon(direction === 1 ? "arrow-down" : "arrow-up"));
  const prev = step(-1), next = step(1);
  let current = options.index;
  const cards = pages.map(({ scene, heading, text }, i) => {
    const label = t("section", { i: i + 1, n });
    const on = { click: () => {
      if (menu.open) {
        menu.open = false;
        track.focus({ preventScroll: true });
      }
      go(i);
    } };
    jumpList.append(h("button", { on }, h("span", null, pad(i + 1)), heading));
    dots.append(h("button", { title: heading, attrs: { "aria-label": heading }, on }));
    // The curve chapter borrows the look of the signal chapter.
    const look = scene === "curve" ? "radio" : scene;
    const item = h("section", { class: "yr-card", data: { scene: look, chapter: scene }, attrs: { "aria-label": label } },
      h("span", { class: "yr-seq", attrs: { "aria-hidden": "true" } }, pad(i + 1), h("i"), pad(n)),
      text, options.art && h("div", { class: "yr-art" }, options.art(look, facts.hours)));
    track.append(item);
    return item;
  });
  function mark(i: number): void {
    current = i;
    remember(i);
    prev.disabled = i === 0;
    count.textContent = pad(i + 1) + " / " + pad(n);
    const last = i === n - 1;
    next.setAttribute("aria-label", t(last ? "again" : "later"));
    next.replaceChildren(t(last ? "again" : "later"), icon(last ? "arrow-up" : "arrow-down"));
    cards.forEach((card, j) => {
      for (const el of [dots.children[j]!, jumpList.children[j]!]) el.setAttribute("aria-current", String(i === j));
      card.classList.toggle("yr-active", i === j);
    });
  }
  const top = (i: number) => cards[i]!.offsetTop - cards[0]!.offsetTop;
  function go(i: number, smooth = true): void {
    i = Math.max(0, Math.min(i, n - 1));
    track.scrollTo({ top: top(i), behavior: smooth && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "instant" });
    mark(i);
  }
  let frame = 0;
  track.addEventListener("scroll", () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!track.isConnected) return;
      let i = 0;
      while (i + 1 < n && track.scrollTop > (top(i) + top(i + 1)) / 2) i++;
      if (current !== i) mark(i);
    });
  }, { passive: true });
  mountTo.addEventListener("keydown", event => {
    if (event.key === "Escape" && menu.open) {
      menu.open = false;
      menu.querySelector("summary")?.focus();
      return;
    }
    if (menu.open || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const dest = new Map([["Home", 0], ["End", n - 1], ["ArrowUp", current-1], ["ArrowDown", current+1],
      ["PageUp", current-1], ["PageDown", current+1]]).get(event.key);
    if (dest !== undefined) {
      event.preventDefault();
      go(dest);
    }
  });
  mountTo.addEventListener("click", event => {
    if (event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
  });
  head.append(menu);
  mountTo.append(track);
  if (n > 1) mountTo.append(h("div", { class: "yr-controls" }, prev, count, dots, next));
  go(current, false);
  head.querySelector("h1")!.focus({ preventScroll: true });
}
