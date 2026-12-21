import type { AppContext } from "./context.ts";
import { byId, h, mount, show } from "./dom.ts";
import { reportSeason } from "../core/year-season.ts";
import { VIEW_EVENT } from "./header.ts";
import type { ReportView, YearPanel } from "./year.ts";

const NOTICE = "fengsui.yearNotice";

/** Keep the archive and both report pages off the sign-in and dashboard paths. */
export function mountReportLinks(ctx: AppContext, load: () => Promise<YearPanel>) {
  const link = byId("annualLink"), notice = byId("reportNotice");
  const story = byId("yearView"), analysis = byId("analysisView");
  const dashboard = byId("dashboardView");
  let active = false;
  let panel: YearPanel | undefined;
  let shown: ReportView | null = null;
  let entry = 0;
  let edition: number | null = null;
  let reminder: number | null = null;
  let seen = 0;
  let month = -1;
  const dismiss = () => {
    reminder = null;
    show(notice, false);
  };
  notice.querySelector("button")!.addEventListener("click", dismiss);

  function refresh(): void {
    if (!active) return;
    const now = ctx.now();
    const year = reportSeason(now);
    month = new Date(now).getMonth();
    const changed = year !== edition;
    edition = year;
    link.dataset["season"] = year === null ? "" : String(year);
    show(link, year !== null);
    show(byId("cardAnnualLink"), year !== null);
    if (changed) dismiss();
    if (year !== null && !dashboard.hidden && !document.hidden && year !== seen) {
      seen = year;
      try {
        if (ctx.storage.getItem(NOTICE) !== String(year)) {
          reminder = year;
          ctx.storage.setItem(NOTICE, String(year));
        }
      } catch {
        // Private browsing may allow in-memory dismissal only.
        reminder = year;
      }
    }
    if (reminder !== null) {
      byId("reportGreeting").textContent = ctx.t(month === 0 ? "nav.year_start" : "nav.year_end", { year: reminder });
      byId("reportTeaser").textContent = ctx.t("nav.year_teaser", { year: reminder });
      show(notice, true);
    }
    const target = !story.hidden ? (location.hash === "#year-archive" ? "archive" : "year") : !analysis.hidden ? "analysis" : null;
    if (target === "year" && year === null) {
      location.replace("#");
      return;
    }
    if (target === shown && (!target || target === "archive" || !changed)) return;
    const run = ++entry;
    shown = target;
    if (!target) {
      if ((history.state as { yearDialog?: unknown } | null)?.yearDialog === true) panel?.open();
      else panel?.leave();
      return;
    }
    dismiss();
    void load().then(value => {
      if (run !== entry) return;
      panel = value;
      value.enter(target, year);
    }, () => {
      if (run !== entry) return;
      mount(target === "analysis" ? analysis : story, h("a", { attrs: { href: "#" } }, ctx.t("nav.dashboard")));
    });
  }

  document.addEventListener(VIEW_EVENT, refresh);
  document.addEventListener("visibilitychange", refresh);
  ctx.tr.onChange(refresh);
  ctx.onTick(() => {
    if (active && (reportSeason(ctx.now()) !== edition || new Date(ctx.now()).getMonth() !== month)) refresh();
  });
  return {
    open() {
      if (!active || shown) return;
      const run = ++entry;
      void load().then(value => {
        if (run !== entry) return;
        panel = value;
        value.open();
      }, e => { if (run === entry) ctx.toast(ctx.describeError(e), "error"); });
    },
    resume() { active = true; refresh(); },
    suspend() {
      active = false;
      shown = null;
      entry++;
      dismiss();
      panel?.leave();
    },
  };
}
