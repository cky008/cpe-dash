import type { LockStateResponse } from "../../../src/api-contract.ts";
import { formatClock, formatCountdown } from "../core/format.ts";
import { unlockTextKeys } from "../core/device-access-view.ts";
import { lockScopeText } from "../core/lock-form.ts";
import { type RebootWatch, lockWatchView, rebootView } from "../core/progress-view.ts";
import type { AppContext } from "./context.ts";
import { byId, h, icon } from "./dom.ts";

/** Sent on `document` once a reboot FengSui sent is accepted: the dashboard says the router is restarting. */
export const REBOOT_EVENT = "fengsui:rebooting";

export function noteReboot(): void {
  document.dispatchEvent(new CustomEvent(REBOOT_EVENT));
}

/** Only the event carries the read-back verdict. A 200 reply can retain the previous lock. */
export async function submitLock(ctx: AppContext, request: Promise<LockStateResponse>): Promise<void> {
  const before = ctx.store.state;
  const { lockState } = await request;
  if (before.routerEpoch !== ctx.store.state.routerEpoch) return;
  if (before.lockState === ctx.store.state.lockState) ctx.store.update({ lockState, lockVerification: null }, ["locks"]);
  if (ctx.store.state.sse.state !== "live") ctx.toast(ctx.t("ctl.lock_submitted"), "info");
}

/**
 * Banners for a write that takes the internet down while it plays out, under the state banners: a
 * reboot FengSui sent (until the router is back) and a lock whose rollback window is open (with the
 * time left and a way to take it off now). Each is built once and its text updated in place every
 * second, so a screen reader hears its title once and the keyboard keeps its place.
 */
export function mountProgress(ctx: AppContext, opts: { refreshStatus(): Promise<void> }): void {
  const area = h("div", { class: "mx-auto w-full max-w-[1600px] px-3 sm:px-5 empty:hidden pt-3 space-y-2", attrs: { id: "progressArea" } });
  byId("bannerArea").after(area);
  let reboot: RebootWatch | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const part = (tone: "info" | "warn", iconName: string, key: string, action: HTMLElement | null): { node: HTMLElement; title: HTMLElement; body: HTMLElement } => {
    const title = h("div", { class: "font-semibold", attrs: { role: "status" } });
    const body = h("div", { class: "muted num" });
    const node = h("div", { class: "fs-banner", data: { tone, progress: key } }, icon(iconName, `text-lg mt-0.5 ${tone === "warn" ? "text-warning" : "text-info"}`), h("div", { class: "flex-1 min-w-0 space-y-0.5" }, title, body), action);
    return { node, title, body };
  };

  const undo = h("button", { class: "btn btn-warning btn-sm rounded-lg gap-1.5 shrink-0 self-center", attrs: { type: "button" }, data: { action: "unlock-now" } }, icon("unlock"));
  const undoLabel = h("span");
  undo.append(undoLabel);
  undo.addEventListener("click", () => {
    const keys = unlockTextKeys(ctx.store.state.scheduler);
    void ctx.confirm({ title: ctx.t(keys.title), body: [ctx.t(keys.body), ...lockScopeText({ kind: "unlock" }, ctx.store.state, ctx.t)], confirmLabel: ctx.t(keys.label), tone: "warning" }).then(async (ok) => {
      if (!ok) return;
      undo.disabled = true;
      try {
        await submitLock(ctx, ctx.api.unlock());
        await opts.refreshStatus();
      } catch (err) {
        ctx.toast(ctx.describeError(err), "error");
      } finally {
        undo.disabled = false;
      }
    });
  });

  const rebooting = part("info", "power", "reboot", null);
  const watching = part("warn", "lock", "lock-watch", undo);

  const update = (): void => {
    const now = Date.now();
    const r = rebootView(reboot, ctx.store.state.scheduler?.mode, now);
    reboot = r?.watch ?? null;
    const lock = lockWatchView(ctx.store.state.selfHeal, now);
    const shown: HTMLElement[] = [];
    if (r) {
      rebooting.title.textContent = ctx.t("banner.rebooting_title");
      rebooting.body.textContent = ctx.t("banner.rebooting_body", { seconds: r.seconds });
      shown.push(rebooting.node);
    }
    if (lock) {
      watching.title.textContent = ctx.t("banner.lock_watch_title");
      const key = lock.state === "pending" ? "banner.lock_pending"
        : lock.state === "confirming" ? "banner.lock_confirm_body"
        : lock.undo === "restore" ? "banner.lock_watch_restore_body" : "banner.lock_watch_body";
      watching.body.textContent = ctx.t(key, { time: formatClock(lock.atMs, false), left: formatCountdown(lock.secondsLeft, ctx.tr.locale) });
      undoLabel.textContent = ctx.t("banner.lock_undo");
      shown.push(watching.node);
    }
    // Only a banner that comes or goes changes the area: the others stay the same nodes
    const current = [...area.children];
    if (current.length !== shown.length || current.some((node, i) => node !== shown[i])) area.replaceChildren(...shown);
    if (shown.length > 0 && timer === null) timer = setInterval(update, 1000);
    else if (shown.length === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  document.addEventListener(REBOOT_EVENT, () => {
    reboot = { sinceMs: Date.now(), sawDown: false };
    update();
  });
  ctx.store.subscribe(["scheduler"], update);
  ctx.tr.onChange(update);
  update();
}
