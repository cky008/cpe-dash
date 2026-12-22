import type { YearReportResponse } from "../../../src/api-contract.ts";
import type { MessageParams } from "../core/i18n.ts";
import { interpolate } from "../core/i18n.ts";
import type { AppContext } from "./context.ts";
import { byId, h, icon, modalBackdrop, mount, svg } from "./dom.ts";
import { type Chapter, type YearWord, yearPage } from "./year-pages.ts";
import { HISTORY_EVENT, type HistoryRange } from "../core/history-range.ts";
import { yearTemplatePicker } from "../core/year-season.ts";
import { landscape } from "./year-landscape.ts";
import { annualCover, yearStory } from "./year-story.ts";

// A template can replace the whole story as well as the illustration on each detail page.
const templates = [{ year: 2026, cover: annualCover, story: yearStory, art: landscape }];

export type ReportView = "year" | "archive" | "analysis";
export interface YearPanel {
  open(): void;
  enter(view: ReportView, season: number | null): void;
  leave(): void;
}

/** The two routes share one immutable snapshot. No archive IDs or private dates go in the URL. */
export function mountYear(ctx: AppContext): YearPanel {
  const story = byId("yearView"), analysis = byId("analysisView"), dialog = byId<HTMLDialogElement>("yearDialog");
  const t = (key: YearWord, params?: MessageParams): string => interpolate(ctx.tr.template(ctx.words.year, key, params), params);
  const stamp = (at: number) => new Date(at).toLocaleString(ctx.tr.locale);
  const chooseTemplate = yearTemplatePicker(templates, ctx.storage);
  const chapters: Chapter[] = ["overview", "usage", "radio", "devices", "activity"];
  let view: ReportView | "dialog" | null = null, edition: number | null = null;
  let generation = 0;
  let data: YearReportResponse | null = null;
  let calendar: YearReportResponse["calendar"];
  interface Selection { id?: string | undefined; year?: number | undefined; checkCalendar?: boolean }
  let retry: Selection | undefined;
  let saved = "", error = "";
  let chapter: Chapter = "overview";
  // The eye within analysis is a temporary override for this view only.
  let reveal: boolean | undefined;
  let card = 0;
  let date: string | undefined;

  function reset(): void {
    data = null;
    retry = undefined;
    saved = error = "";
    chapter = "overview";
    date = undefined;
    card = 0;
    reveal = undefined;
  }

  async function load(choice: Selection = {}, action?: "create" | "delete"): Promise<void> {
    const run = ++generation;
    let { id } = choice;
    const checkCalendar = action === "delete" || !!choice.checkCalendar;
    const year = choice.year ?? (view === "year" ? edition ?? undefined : data?.report?.year);
    if (action) {
      const confirmed = await ctx.confirm({
        title: t(action), confirmLabel: t(action), tone: action === "delete" ? "error" : "primary",
        body: action === "delete" ? [t("delete_hint", { time: stamp(data!.report!.generatedAtMs) })] :
          [t("confirm_year", { year: year! }), ...(ctx.demo ? [t("demo")] : [])],
      });
      if (!confirmed || run !== generation) return;
    }
    reset();
    render();
    try {
      if (action === "create") id = (await ctx.api.createYearReport(year)).saved.id;
      if (action === "delete" && id) {
        await ctx.api.deleteYearReport(id);
        id = undefined;
      }
      if (run !== generation) return;
      // An old year may have existed solely because of the deleted copy.
      // Re-read the calendar before requesting a year that can disappear.
      const current = checkCalendar ? await ctx.api.yearReports("auto") : null;
      if (run !== generation) return;
      // A delete reply may have been lost. The refreshed list settles whether the copy remains.
      if (current && id && !current.reports.some(r => r.id === id)) id = undefined;
      const value = current && !id && (!year || current.report?.year === year || !current.calendar?.years.includes(year))
        ? current : await ctx.api.yearReports(id ?? year ?? "auto");
      if (run !== generation) return;
      if (value.calendar) calendar = value.calendar;
      data = value;
      saved = id ?? "";
    } catch (e) {
      if (run !== generation) return;
      // Retry the read only. A successful save has already supplied the new copy's ID.
      retry = { id, year, checkCalendar };
      error = ctx.describeError(e);
    }
    render();
  }

  const storyLink = () => data?.report?.year === edition ? "#year" : "#year-archive";

  function render(): void {
    if (!view) return;
    const isDialog = view === "dialog";
    const archived = view === "archive";
    const isStory = view === "year" || archived;
    const main = isStory ? story : analysis;
    const report = data?.report;
    const year = view === "year" ? edition : report?.year;
    const title = year ? t(isStory ? "stories" : "detail_title", { year }) : ctx.t("nav.analysis");
    const logo = h("a", { class: "yr-logo", data: { year: "home" }, attrs: { href: "#", "aria-label": t("home") }, title: t("home") },
      svg("svg", { class: "fs-mark", "aria-hidden": "true", width: 23, height: 23 }, svg("use", { href: "#i-mark" })),
      h("span", { class: "serif" }, ctx.t("app.brand")));
    const head = h("div", { class: "yr-mast" }, logo, h("h1", { attrs: { tabindex: "-1" } }, title),
      (ctx.demo || saved) && h("span", { class: "yr-demo" },
        [ctx.demo && t("in_demo"), saved && t("copy")].filter(Boolean).join(" · ")),
      h("button", { class: "yr-locale", data: { action: "toggle-locale" }, attrs: { "aria-label": ctx.t("nav.language_switch") } },
        ctx.tr.locale === "zh-CN" ? "EN" : "中"));
    const mountTo = h("div", { class: "yr-surface" }, !isDialog && head);
    const template = !isDialog && year ? chooseTemplate(year) : undefined;
    if (template) mountTo.dataset.template = String(template.year);
    if (isDialog) {
      const close = ctx.t("common.close");
      const heading = h("div", { class: "yr-dialog-head" },
        h("h2", { attrs: { id: "yearTitle" } }, ctx.t("nav.analysis")),
        h("form", { attrs: { method: "dialog" } },
          h("button", { class: "btn btn-sm btn-square btn-ghost", attrs: { "aria-label": close } }, icon("x"))));
      mount(dialog, h("div", { class: "modal-box yr-box" }, heading, mountTo), modalBackdrop(close));
    } else mount(main, mountTo);
    if (error) {
      mountTo.append(h("p", { class: "text-error", attrs: { role: "alert" } }, error),
        h("button", { class: "btn btn-sm", on: { click: () => { void load(retry); } } }, t("retry")));
      if (retry?.id || (retry?.year && view !== "year")) {
        mountTo.append(h("button", { class: "btn btn-sm btn-ghost", on: { click: () => { void load(); } } }, t("live")));
      }
      return;
    }
    if (!data) {
      mountTo.append(h("p", { class: "yr-loading", attrs: { role: "status" } }, t("loading")));
      return;
    }
    if (!report || !calendar) return;
    const { reports, limit } = data;
    const copies = reports.filter(r => r.year === report.year);
    const years = h("select", { class: "select select-sm yr-year", data: { year: "year" },
      attrs: { "aria-label": t("year_label") } },
      ...calendar.years.map(y => h("option", { attrs: { value: String(y) } }, String(y))));
    years.value = String(report.year);
    years.addEventListener("change", () => { void load({ year: Number(years.value) }); });
    const select = h("select", { class: "select select-sm yr-copies", data: { year: "copies" }, attrs: { "aria-label": t("saved") } },
      h("option", { attrs: { value: "" } }, saved ? t("live") : t("copies", { count: copies.length })),
      ...copies.map(r => h("option", { attrs: { value: r.id } }, t("copy") + " · " + stamp(r.generatedAtMs))));
    select.value = saved;
    select.addEventListener("change", () => { void load({ id: select.value || undefined }); });
    const refresh = h("button", { class: "yr-update", data: { year: "refresh" }, title: saved ? t("live") : ctx.t("topo.refresh"),
      attrs: { "aria-label": saved ? t("live") : ctx.t("topo.refresh") }, on: { click: () => { void load(); } } },
      saved ? t("live") : icon("refresh"));
    const create = h("button", { class: "yr-create", data: { year: "create" },
      on: { click: () => { void load(undefined, "create"); } } }, t("create"));
    create.disabled = reports.length >= limit || (!report.firstDay && !report.trend && report.year < calendar.currentYear - 1);
    const actions = h("div", { class: "yr-actions" },
      view !== "year" && years,
      isDialog && h("button", { class: "yr-link", data: { year: "archive" }, on: { click: () => {
        // Back returns to the themed dialog. Neither the URL nor browser history needs a report ID.
        history.replaceState({ yearDialog: true }, "");
        location.hash = "year-archive";
      } } }, t("see_year", { year: report.year }), " ↗"),
      !archived && refresh,
      !archived && !saved && create,
      copies.length > 0 && select,
      !archived && saved && h("button", { class: "yr-remove", data: { year: "delete" },
        on: { click: () => { void load({ id: saved }, "delete"); } } }, t("delete")));
    if (!archived && !saved && reports.length >= limit) actions.append(h("p", { class: "basis-full" }, t("full", { count: limit })));
    if (ctx.demo) actions.append(h("p", { class: "basis-full text-xs" }, t("demo")));
    const details = (part: Chapter, day?: string) => {
      chapter = part;
      date = day;
      location.hash = "analysis";
    };
    const openTrend = (detail: HistoryRange) => {
      const send = () => { document.dispatchEvent(new CustomEvent<HistoryRange>(HISTORY_EVENT, { detail })); };
      if (dialog.open) {
        dialog.close();
        send();
        return;
      }
      // The header shows the dashboard first: the chart needs its width.
      window.addEventListener("hashchange", send, { once: true });
      location.hash = "";
    };
    if (isDialog) mountTo.append(actions);
    else if (!isStory) {
      head.append(h("a", { class: "yr-pill", attrs: { href: storyLink() } }, icon("chevron-left"), t("back")));
    }
    if (isStory && !report.firstDay && !report.trend && !saved) {
      mountTo.append((template?.cover ?? annualCover)(title, t("intro_year"), actions, template?.art));
      mountTo.append(h("a", { class: "yr-archive", attrs: { href: "#analysis" } }, ctx.t("nav.analysis")));
      return;
    }
    if (isStory) {
      (template?.story ?? yearStory)({ ctx, report, art: template?.art, head, mountTo, actions, t, details, openTrend, index: card, remember: i => { card = i; } });
      return;
    }
    const tabs = h("div", { class: "yr-tabs", attrs: { role: "group", "aria-label": t("overview_label") } });
    const page = h("div", { class: "yr-content" });
    const { firstDay: day, trend } = report;
    mountTo.append(tabs,
      h("div", { class: "yr-period" }, h("span", null, t("period", { year: report.year, end: report.through })),
        h("span", null, trend && (!day || trend.firstDay < day) ? t(day ? "start_curve" : "only_curve", { curve: trend.firstDay, day: day ?? "" }) :
          day ? t("start", { day }) : t("missing"))),
      page);
    // Saved before the report listed its dates. A copy is never filled in later.
    if (!report.dates) page.before(h("p", { class: "yr-limited" }, t("dates_unknown")));
    if (report.truncated) page.before(h("p", { class: "yr-limited" }, t("limited")));
    const show = (part: Chapter): void => {
      chapter = part;
      for (const button of tabs.querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.year === part));
      const shown = reveal ?? !ctx.privacy.globalMasked;
      mount(page, yearPage(report, part, ctx.tr.locale, t, shown, () => {
        reveal = !shown;
        show(part);
        page.querySelector<HTMLButtonElement>('[data-year="reveal"]')?.focus({ preventScroll: true });
      }, !isDialog, (target, day) => {
        date = day;
        show(target);
        tabs.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
        tabs.scrollIntoView({ block: "nearest" });
      }, openTrend, date, template?.art, day => { date = day; }));
    };
    for (const part of chapters) tabs.append(h("button", { data: { year: part },
      on: { click: () => { date = undefined; show(part); } } }, t(part)));
    show(chapter);
    if (!isDialog) mountTo.append(h("section", { class: "yr-manage" }, h("h2", null, t("reports")), actions));
  }

  let masked = ctx.privacy.globalMasked;
  ctx.privacy.onChange(() => {
    if (masked === ctx.privacy.globalMasked) return;
    masked = ctx.privacy.globalMasked;
    reveal = undefined;
    if (view === "analysis" || view === "dialog") render();
  });
  ctx.tr.onChange(render);
  // A queued close must not erase a newly opened report.
  const closed = () => {
    if (dialog.open || view !== "dialog") return;
    if ((history.state as { yearDialog?: unknown } | null)?.yearDialog === true) history.replaceState(null, "");
    generation++;
    reset();
    view = null;
    calendar = undefined;
    mount(dialog);
  };
  dialog.addEventListener("close", closed);
  return {
    open() {
      if (dialog.open) return;
      // The next click can run before the previous dialog's queued close event.
      closed();
      generation++;
      view = "dialog";
      edition = null;
      reveal = undefined;
      mount(story);
      mount(analysis);
      if (data?.report) render();
      else void load();
      dialog.showModal();
    },
    enter(next, season) {
      // A seasonal shortcut change is not a navigation. Keep this page's
      // privacy choice, focus, pending read and retry target intact.
      if (view === "analysis" && next === view) {
        edition = season;
        analysis.querySelector(".yr-pill")?.setAttribute("href", storyLink());
        return;
      }
      if (next === "archive" && !data?.report) {
        location.replace("#analysis");
        return;
      }
      if (view === "dialog") {
        dialog.close();
        mount(dialog);
        if (next !== "archive") reset();
      }
      generation++;
      view = next;
      edition = season;
      reveal = undefined;
      mount(next === "analysis" ? story : analysis);
      if (data?.report && (next !== "year" || data.report.year === season)) render();
      else void load();
      window.scrollTo(0, 0);
    },
    leave() {
      generation++;
      reset();
      calendar = undefined;
      view = null;
      if (dialog.open) dialog.close();
      mount(dialog);
      mount(story);
      mount(analysis);
    },
  };
}
