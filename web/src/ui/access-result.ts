import { firewallDenies, type WifiFilterPolicy } from "../../../src/access-state.ts";
import type { NicknameResult } from "../../../src/device-nickname.ts";
import type { AccessControlChangeResponse, AccessControlSnapshot, RouterSettingsSnapshot, SchedulerStatusSnapshot } from "../../../src/api-contract.ts";
import { type MessageParams, interpolate } from "../core/i18n.ts";
import { accessTrail } from "../core/access-evidence.ts";
import type { AccessTextKey } from "../i18n/access.ts";
import { sameRouter, type AppContext } from "./context.ts";

type T = (key: AccessTextKey, params?: MessageParams) => string;

export function texts(ctx: AppContext): T {
  return (key, params) => interpolate(ctx.tr.template(ctx.words.access, key, params), params);
}

/** Capture before awaiting a settings read or switch confirmation.
 * The daemon already reread the list. Only fetch its cached copy here
 * if the event stream missed that update. */
export function settingsReply(ctx: AppContext, reading = false) {
  const valid = sameRouter(ctx, reading ? "settings" : "settingsReply");
  const original = ctx.store.state.accessControl;
  return async (settings: RouterSettingsSnapshot | null, key?: keyof RouterSettingsSnapshot["firewall"], scheduler?: SchedulerStatusSnapshot) => {
    if (!valid(settings)) return;
    const before = ctx.store.state.accessControl;
    const affected = key === "mainSwitch" || key === "macFilterSwitch";
    ctx.store.update({ settings, ...(scheduler && { scheduler }) }, scheduler ? ["settings", "scheduler"] : ["settings"]);
    if (!settings) {
      if (affected && before && before === original) ctx.store.update({ accessControl: { ...before, firewallMacFilter: null } }, ["accessControl"]);
      if (!reading) ctx.toast(texts(ctx)("fw_unverified"), "warning");
      return;
    }
    const current = ctx.store.state;
    if (!current.settings || current.accessControl?.firewallMacFilter || (!before?.firewallMacFilter && !affected)) return;
    const pending = sameRouter(ctx, "accessReply");
    const result = await ctx.api.accessControl().catch(() => null);
    if (ctx.store.state.settings !== settings) return;
    const latest = result?.accessControl;
    const table = latest?.firewallMacFilter;
    if (latest && table && result && pending(latest) && table.mainSwitch === settings.firewall.mainSwitch &&
        table.macFilterSwitch === settings.firewall.macFilterSwitch) {
      ctx.store.loadAccess(current, result);
    } else if (!ctx.store.state.accessControl?.firewallMacFilter) ctx.toast(texts(ctx)("fw_unknown"), "warning");
  };
}

/** Why the firewall list is not in effect, or that its switches are unknown. Empty while it is. */
export function firewallStatus(ctx: AppContext, lists: AccessControlSnapshot | null): string {
  const f = lists?.firewallMacFilter;
  if (f?.mainSwitch && f.macFilterSwitch) return "";
  return texts(ctx)(f?.mainSwitch === false || f?.macFilterSwitch === false ? "fw_off" : "fw_unknown");
}

export function applied(ctx: AppContext, res: AccessControlChangeResponse, kind: "wifi" | "firewall" | "rule"): void {
  if (res.accessControl) ctx.store.update({ accessControl: res.accessControl }, ["accessControl"]);
  if (res.verified === false) {
    ctx.toast(texts(ctx)("fw_unverified"), "error");
    return;
  }
  if (kind === "firewall" && res.changed) {
    const status = firewallStatus(ctx, res.accessControl);
    ctx.toast(texts(ctx)("fw_checked") + (status && " " + status), status ? "info" : "success");
    return;
  }
  ctx.toast(texts(ctx)(!res.changed ? "nothing" : kind === "rule" ? "rule_done" : "done"), res.changed ? "success" : "info");
}

interface OptionalWifiChange {
  expectedRouter: string;
  policy: WifiFilterPolicy;
  macAddress: string;
  block: boolean;
  send(): Promise<AccessControlChangeResponse>;
}

// A periodic read can reach the console before the acknowledgement. Reuse
// that newer observation only if the verified lists and their availability
// still match. This preserves the latest time and any local history notes.
function reconcile(ctx: AppContext, result: AccessControlChangeResponse): AccessControlChangeResponse {
  const prior = result.accessControl;
  const live = ctx.store.state.accessControl;
  if (!result.verified || !prior?.routerRevision || !live || live.routerRevision !== prior.routerRevision ||
    live.capturedAtMs < prior.capturedAtMs) return result;
  const rules = (s: typeof live) => JSON.stringify([s.wifiUnavailable, s.wifiMacFilter, s.firewallMacFilter, s.timeRules]);
  return rules(prior) === rules(live) ? { ...result, accessControl: live } : result;
}

/** Reconcile each HTTP response with updates pushed during the request. `macs`: the devices the change named. */
export async function finishFirewallChange(ctx: AppContext, current: ReturnType<typeof sameRouter>, res: AccessControlChangeResponse, wifi?: OptionalWifiChange, macs: readonly string[] = []): Promise<boolean> {
  const t = texts(ctx);
  res = reconcile(ctx, res);
  if (!current(res.accessControl, wifi && res.verified ? t("fw_switched") : undefined)) return false;
  // Only once the router is known to be the same, and before the store tells the open panel to draw again
  if (res.changed && res.verified) accessTrail.changed(res.accessControl, "firewall", macs);
  if (!wifi) {
    applied(ctx, res, "firewall");
    return res.verified === true;
  }
  if (res.accessControl) ctx.store.update({ accessControl: res.accessControl }, ["accessControl"]);
  if (res.verified !== true || !res.accessControl) {
    ctx.toast(t("fw_stopped"), "error");
    return false;
  }
  // Another console may already have undone the first action. Check the
  // actual list before the optional step and again before claiming success.
  const stillApplied = () => {
    const snapshot = ctx.store.state.accessControl;
    const list = snapshot?.firewallMacFilter;
    return snapshot?.routerRevision === wifi.expectedRouter && list?.policy === wifi.policy && firewallDenies(list, wifi.macAddress) === wifi.block;
  };
  if (!stillApplied()) {
    ctx.toast(t("fw_stopped"), "warning");
    return false;
  }
  const currentLists = sameRouter(ctx, "accessReply");
  const second = await wifi.send().then(reply => reconcile(ctx, reply), () => null);
  if (!currentLists(second?.accessControl)) return false;
  if (second?.changed && second.verified) accessTrail.changed(second.accessControl, "wifi", [wifi.macAddress]);
  if (second?.accessControl) ctx.store.update({ accessControl: second.accessControl }, ["accessControl"]);
  if (!stillApplied()) {
    ctx.toast(ctx.t("topo.newer"), "warning");
    return false;
  }
  const done = second?.verified === true;
  const status = firewallStatus(ctx, (second ?? res).accessControl);
  ctx.toast(t(done ? "fw_dual_done" : "fw_partial") + (status && " " + status), done ? "success" : "warning");
  return done;
}

export async function finishNickname(ctx: AppContext, current: ReturnType<typeof sameRouter>, result: NicknameResult, selected: () => boolean | undefined): Promise<void> {
  const t = ctx.t;
  if (!current()) return;
  // The write has a definitive result. A failed cached read never
  // warrants sending it again, including while SSE reconnects.
  if (result.verified && (result.changed || result.storage === "local") && selected()) {
    const before = ctx.store.state.topology;
    const cached = await ctx.api.topology().catch(() => null);
    if (!current(cached?.topology)) return;
    if (cached?.topology && ctx.store.state.topology === before) ctx.store.update({ topology: cached.topology }, ["topology"]);
    if (selected() && !result.cleanupPending) return ctx.toast(t("topo.name_reload"), "warning");
  }
  if (result.cleanupPending) return ctx.toast(t("topo.name_cleanup"), "warning");
  if (result.storage === "local" && result.verified) return ctx.toast(t("topo.name_saved_here"), "success");
  if (!result.changed || !result.verified || ctx.store.state.sse.state !== "live") {
    ctx.toast(t(result.verified ? "topo.name_changed" : "topo.name_unknown"), result.verified ? "success" : "warning");
  }
}
