import { experimentalWrites, hasReportedFeatures, reportVerified, unverifiedModel } from "../core/device-access-view.ts";
import { loadAlertsSeen, saveAlertsSeen } from "../core/prefs.ts";
import { sessionView } from "../core/freshness.ts";
import { liveStreamPill } from "../core/sse.ts";
import { unreadBadgeCount, unseenAlertCount } from "../core/store.ts";
import { reportSeason } from "../core/year-season.ts";
import type { AppContext } from "./context.ts";
import { byId, h, icon } from "./dom.ts";

export type ViewName = "dashboard" | "sms" | "year" | "analysis";

/** Fired on `document` when the visible view changes (`detail` = view name). */
export const VIEW_EVENT = "fengsui:view";
/** Fired on `document` when the alerts panel has been opened (resets the unseen badge). */
export const ALERTS_SEEN_EVENT = "fengsui:alerts-seen";

type Tone = "ok" | "busy" | "warn" | "danger" | "none";

/** A pill's text may be cut short (or, for the live stream, shown as its dot only): the tooltip keeps all of it. */
function setPill(pill: HTMLElement, tone: Tone, text: string, pulsing: boolean, detail = ""): void {
  if (tone === "none") pill.removeAttribute("data-tone");
  else pill.dataset["tone"] = tone;
  pill.querySelector(".fs-dot")?.classList.toggle("is-pulsing", pulsing);
  const label = pill.querySelector<HTMLElement>("[data-role=text]");
  if (label && label.textContent !== text) label.textContent = text;
  pill.title = detail ? `${text} · ${detail}` : text;
}

/** Focuses the first shown h1 in `view` (or the view itself), without scrolling and without a ring for a mouse user. */
function focusHeading(view: HTMLElement): void {
  const target = [...view.querySelectorAll<HTMLElement>("h1")].find((el) => el.offsetParent !== null) ?? view;
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

export function mountHeader(ctx: AppContext): void {
  const views: Record<ViewName, HTMLElement> = {
    dashboard: byId("dashboardView"), sms: byId("smsView"), year: byId("yearView"), analysis: byId("analysisView"),
  };
  const navButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-view]")];
  const footer = document.getElementById("appFooter");
  // The dashboard's own heading, for the outline and a screen reader's heading list (the SMS centre has one)
  views.dashboard.prepend(h("h1", { class: "sr-only", data: { i18n: "nav.dashboard" } }, ctx.t("nav.dashboard")));
  // The skip link goes past the header's buttons to the shown view's heading
  document.querySelector("[data-skip-link]")?.addEventListener("click", (event) => {
    event.preventDefault();
    focusHeading(Object.values(views).find(v => !v.hidden) ?? views.dashboard);
  });

  const setView = (view: ViewName, pushHistory: boolean): void => {
    for (const [name, el] of Object.entries(views)) el.classList.toggle("hidden", name !== view);
    // Only the active main landmark belongs in the accessibility tree.
    for (const [name, el] of Object.entries(views)) el.hidden = name !== view;
    footer?.classList.toggle("hidden", view !== "dashboard");
    for (const button of navButtons) {
      const on = button.dataset["view"] === view;
      button.classList.toggle("is-active", on);
      // The class alone said nothing to a screen reader: the shown view is the current page
      if (on) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
    if (pushHistory) history.replaceState(null, "", view === "sms" ? "#sms" : "#");
    document.dispatchEvent(new CustomEvent<ViewName>(VIEW_EVENT, { detail: view }));
    // A switch the user made takes focus to the new view's heading, so a screen reader hears where they are (A16)
    if (pushHistory || view === "year" || view === "analysis") focusHeading(views[view]);
  };
  for (const button of navButtons) {
    button.addEventListener("click", () => setView(button.dataset["view"] === "sms" ? "sms" : "dashboard", true));
  }
  const route = () => {
    if (location.hash === "#year" && reportSeason(ctx.now()) === null) history.replaceState(null, "", "#");
    const view = location.hash === "#year" || location.hash === "#year-archive" ? "year" : location.hash === "#analysis" ? "analysis" :
      location.hash === "#sms" ? "sms" : "dashboard";
    setView(view, false);
  };
  window.addEventListener("hashchange", route);
  route();

  const sessionPill = byId("sessionPill");
  const renderSession = (): void => {
    const status = ctx.store.state.scheduler;
    const view = sessionView(status, ctx.store.state.avoidance);
    setPill(sessionPill, view.tone, ctx.t(view.key), view.pulsing, status?.lastError ?? "");
    sessionPill.classList.toggle("fs-breathe", view.key === "session.yielding");
  };

  // A model FengSui was not verified on: said in the header, one click away from its device page
  const readOnlyBadge = byId("readOnlyBadge");
  const controlsBtn = byId("controlsBtn");
  const renderReadOnly = (): void => {
    // Reports verified every feature of this model: nothing to warn about in the header
    const model = reportVerified(ctx.store.state.scheduler) ? null : unverifiedModel(ctx.store.state.scheduler);
    const open = experimentalWrites(ctx.store.state.scheduler);
    // On a phone the badge takes the controls button's place while there are no controls to offer
    // (nothing implemented for this model, or every write turned off); with writes open, the
    // controls button keeps it (its drawer says they were never checked on a real router)
    const noControls = model !== null && open.length === 0;
    const experimental = model !== null && open.length > 0;
    readOnlyBadge.classList.toggle("hidden", model === null || experimental);
    readOnlyBadge.classList.toggle("sm:inline-flex", experimental);
    controlsBtn.classList.toggle("hidden", noControls);
    controlsBtn.classList.toggle("sm:inline-flex", noControls);
    if (model === null) return;
    const text = readOnlyBadge.querySelector<HTMLElement>("[data-role=text]");
    const partial = hasReportedFeatures(ctx.store.state.scheduler);
    if (text) text.textContent = ctx.t(partial
      ? (open.length > 0 ? "dev.partial_badge" : "dev.partial_readonly_badge")
      : (open.length > 0 ? "dev.unverified_badge" : "dev.no_writes_badge"));
    // A lock only while nothing can be written; else the sign that says "not checked"
    readOnlyBadge.querySelector("use")?.setAttribute("href", open.length > 0 ? "#i-alert" : "#i-lock");
    readOnlyBadge.title = open.length > 0 ? ctx.t("dev.unverified_title", { model, count: open.length }) : ctx.t("dev.no_writes_title", { model });
    readOnlyBadge.setAttribute("aria-label", readOnlyBadge.title);
  };

  // The page's own live updates. Live is the normal state: it shows where there is room for its
  // label (a dot alone says nothing); a page that is not receiving updates says so from desktop width up
  const ssePill = byId("ssePill");
  const renderSse = (): void => {
    const pill = liveStreamPill(ctx.store.state.sse.state);
    setPill(ssePill, pill.tone, ctx.t(pill.key), pill.pulsing, ctx.t(pill.hint));
    ssePill.classList.toggle("2xl:inline-flex", pill.wideOnly);
    ssePill.classList.toggle("lg:inline-flex", !pill.wideOnly);
  };

  const unreadBadge = byId("smsUnreadBadge");
  const renderUnread = (): void => {
    const count = unreadBadgeCount(ctx.store.state.sms);
    unreadBadge.textContent = count > 99 ? "99+" : String(count);
    const shown = count > 0 && ctx.store.state.smsEnabled;
    unreadBadge.classList.toggle("hidden", !shown);
    // The button's aria-label is its whole name, so the badge's number has to be in it to be heard
    unreadBadge.closest("button")?.setAttribute("aria-label", shown ? ctx.t("nav.sms_unread", { count }) : ctx.t("nav.sms"));
  };

  // Kept per browser: a reload must not show the alerts it already looked at as new
  let alertsSeenAt = loadAlertsSeen(ctx.storage);
  const alertsBadge = byId("alertsBadge");
  const renderAlerts = (): void => {
    const unseen = unseenAlertCount(ctx.store.state.alerts, alertsSeenAt);
    alertsBadge.textContent = unseen > 9 ? "9+" : String(unseen);
    alertsBadge.classList.toggle("hidden", unseen === 0);
    alertsBadge.closest("button")?.setAttribute("aria-label", unseen > 0 ? ctx.t("nav.alerts_unseen", { count: unseen }) : ctx.t("nav.alerts"));
  };
  document.addEventListener(ALERTS_SEEN_EVENT, () => {
    const newest = ctx.store.state.alerts.at(-1)?.tsIso;
    if (newest && newest > alertsSeenAt) {
      alertsSeenAt = newest;
      saveAlertsSeen(ctx.storage, newest);
    }
    renderAlerts();
  });

  const privacyBtn = byId("privacyBtn");
  const renderPrivacy = (): void => {
    const masked = ctx.privacy.globalMasked;
    privacyBtn.replaceChildren(icon(masked ? "eye-off" : "eye", "text-base"));
    privacyBtn.title = ctx.t(masked ? "nav.privacy_on" : "nav.privacy_off");
    privacyBtn.setAttribute("aria-label", privacyBtn.title);
    privacyBtn.classList.toggle("text-primary", !masked);
  };

  ctx.store.subscribe("scheduler", renderSession);
  ctx.store.subscribe("scheduler", renderReadOnly);
  ctx.store.subscribe("sse", renderSse);
  ctx.store.subscribe("sms", renderUnread);
  ctx.store.subscribe("alerts", renderAlerts);
  ctx.privacy.onChange(renderPrivacy);
  ctx.tr.onChange(() => {
    renderSession();
    renderReadOnly();
    renderSse();
    renderPrivacy();
    renderUnread();
    renderAlerts();
  });
  renderSession();
  renderReadOnly();
  renderSse();
  renderUnread();
  renderAlerts();
  renderPrivacy();
}
