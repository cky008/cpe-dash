import type { YearReportResponse } from "../../../src/api-contract.ts";
import type { MessageParams } from "../core/i18n.ts";
import { interpolate } from "../core/i18n.ts";
import type { AppContext } from "./context.ts";
import { byId, h, icon, modalBackdrop, mount } from "./dom.ts";
import { type Chapter, type YearWord, yearPage } from "./year-pages.ts";

/** Each opening starts with an empty view. A late read or confirmation must never reveal an old report. */
export function mountYear(ctx: AppContext): { open(): void } {
  const dialog = byId<HTMLDialogElement>("yearDialog");
  const t = (key: YearWord, params?: MessageParams): string => interpolate(ctx.tr.template(ctx.words.year, key, params), params);
  const stamp = (at: number) => new Date(at).toLocaleString(ctx.tr.locale);
  const chapters: Chapter[] = ["overview", "usage", "radio", "devices", "activity"];
  let generation = 0;
  let data: YearReportResponse | null = null;
  let saved = "", error = "";
  let chapter: Chapter = "overview";
  let reveal = false;

  function reset(): void {
    data = null;
    saved = error = "";
    chapter = "overview";
    reveal = false;
  }

  async function load(id?: string, action?: "create" | "delete"): Promise<void> {
    const run = ++generation;
    if (action) {
      const confirmed = await ctx.confirm({
        title: t(action), confirmLabel: t(action), tone: action === "delete" ? "error" : "primary",
        body: [action === "delete" ? t("delete_hint", { time: stamp(data!.report!.generatedAtMs) }) : t(ctx.demo ? "demo" : "create_hint")],
      });
      if (!confirmed || run !== generation) return;
    }
    reset();
    render();
    try {
      if (action === "create") id = (await ctx.api.createYearReport()).saved.id;
      if (action === "delete" && id) {
        await ctx.api.deleteYearReport(id);
        id = undefined;
      }
      if (run !== generation) return;
      const list = id ? null : await ctx.api.yearReports();
      if (run !== generation) return;
      const choice = id ?? list?.reports[0]?.id;
      const value = choice ? await ctx.api.yearReports(choice) : list;
      if (run !== generation) return;
      data = value;
      saved = choice ?? "";
    } catch (e) {
      if (run !== generation) return;
      error = ctx.describeError(e);
    }
    render();
  }

  function render(): void {
    const close = ctx.t("common.close");
    const box = h("div", { class: "modal-box sm:max-w-4xl p-0 flex flex-col max-h-[92dvh]" });
    const main = h("div", { class: "px-4 sm:px-6 pb-6 min-h-0 overflow-y-auto space-y-4 text-sm break-words" });
    const head = h("div", { class: "px-4 sm:px-6 py-3 flex items-center justify-between gap-2" },
      h("h2", { class: "font-semibold text-lg", attrs: { id: "yearTitle" } }, ctx.t("traffic.year")),
      h("form", { attrs: { method: "dialog" } }, h("button", { class: "btn btn-sm btn-square btn-ghost", attrs: { "aria-label": close } }, icon("x"))));
    box.append(head, main);
    mount(dialog, box, modalBackdrop(close));
    if (error) {
      main.append(h("p", { class: "text-error", attrs: { role: "alert" } }, error),
        h("button", { class: "btn btn-sm", on: { click: () => { void load(); } } }, t("retry")));
      return;
    }
    if (!data) {
      main.append(h("p", { class: "muted", attrs: { role: "status" } }, t("loading")));
      return;
    }
    const { reports, limit, report } = data;
    const select = h("select", { class: "select select-sm min-w-0 w-full sm:max-w-xs", attrs: { "aria-label": t("saved") } },
      ...reports.map(r => h("option", { attrs: { value: r.id } }, stamp(r.generatedAtMs))));
    select.value = saved;
    select.addEventListener("change", () => { void load(select.value); });
    const create = h("button", { class: "btn btn-sm btn-primary", data: { year: "create" },
      on: { click: () => { void load(undefined, "create"); } } }, t("create"));
    create.disabled = reports.length >= limit;
    main.append(h("div", { class: "flex flex-wrap items-center gap-2" }, report && select, create,
      report && h("button", { class: "btn btn-ghost btn-sm text-error sm:ml-auto", data: { year: "delete" },
        on: { click: () => { void load(saved, "delete"); } } }, t("delete"))));
    if (create.disabled) main.append(h("p", { class: "text-warning" }, t("full", { count: limit })));
    if (ctx.demo) main.append(h("p", { class: "text-xs muted" }, t("demo")));
    if (!report) {
      main.append(h("div", { class: "rounded-2xl bg-base-200/60 p-5 space-y-2", data: { year: "empty" } },
        h("h3", { class: "font-semibold" }, t("empty")), h("p", { class: "muted" }, t("intro"))));
      return;
    }
    const tabs = h("div", { class: "sticky top-0 bg-base-100 z-20 py-1 flex flex-wrap gap-1", attrs: { role: "group", "aria-label": ctx.t("traffic.year") } });
    const page = h("div", { class: "space-y-4" });
    main.append(h("div", { class: "space-y-1" }, h("p", { class: "font-medium" }, t("period", { year: report.year, end: stamp(report.generatedAtMs) })),
      h("p", { class: "text-xs muted" }, report.firstDay ? t("start", { day: report.firstDay }) : t("missing")),
      report.truncated && h("p", { class: "text-warning" }, t("limited"))), tabs, page);
    const show = (part: Chapter): void => {
      chapter = part;
      for (const button of tabs.querySelectorAll("button")) {
        const active = button.dataset.year === part;
        button.setAttribute("aria-pressed", String(active));
        button.classList.toggle("btn-primary", active);
        button.classList.toggle("btn-ghost", !active);
      }
      mount(page, yearPage(report, part, ctx.tr.locale, t, reveal, () => {
        reveal = !reveal;
        show(part);
        page.querySelector<HTMLButtonElement>('[data-year="reveal"]')?.focus({ preventScroll: true });
      }));
    };
    for (const part of chapters) tabs.append(h("button", { class: "btn btn-xs sm:btn-sm rounded-full px-2 sm:px-3", data: { year: part },
      on: { click: () => show(part) } }, t(part)));
    show(chapter);
  }

  dialog.addEventListener("close", () => {
    // A close event is queued. A new opening may already be displaying a different report.
    if (dialog.open) return;
    generation++;
    reset();
    mount(dialog);
  });
  const conceal = (): void => {
    reveal = false;
    if (dialog.open) render();
  };
  ctx.privacy.onChange(conceal);
  ctx.tr.onChange(conceal);
  return { open() { void load(); dialog.showModal(); } };
}
