import { firewallDenies, type WifiFilterPolicy } from "../../../src/access-state.ts";
import type { AccessControlChangeResponse } from "../../../src/api-contract.ts";
import { type MessageParams, interpolate } from "../core/i18n.ts";
import type { AccessTextKey } from "../i18n/access.ts";
import { sameRouter, type AppContext } from "./context.ts";

type T = (key: AccessTextKey, params?: MessageParams) => string;

export function texts(ctx: AppContext): T {
  return (key, params) => interpolate(ctx.tr.template(ctx.words.access, key, params), params);
}

function firewallStatus(ctx: AppContext, res: AccessControlChangeResponse): string {
  const f = res.accessControl?.firewallMacFilter;
  if (f?.mainSwitch && f.macFilterSwitch) return "";
  return " " + texts(ctx)(f?.mainSwitch === false || f?.macFilterSwitch === false ? "fw_off" : "fw_unknown");
}

export function applied(ctx: AppContext, res: AccessControlChangeResponse, firewall = false): void {
  if (res.accessControl) ctx.store.update({ accessControl: res.accessControl }, ["accessControl"]);
  if (res.verified === false) {
    ctx.toast(texts(ctx)("fw_unverified"), "error");
    return;
  }
  if (firewall && res.changed) {
    const status = firewallStatus(ctx, res);
    ctx.toast(texts(ctx)("fw_checked") + status, status ? "info" : "success");
    return;
  }
  ctx.toast(texts(ctx)(res.changed ? "done" : "nothing"), res.changed ? "success" : "info");
}

interface OptionalWifiChange {
  expectedRouter: string;
  policy: WifiFilterPolicy;
  macAddress: string;
  block: boolean;
  send(): Promise<AccessControlChangeResponse>;
}

/** Reconcile each HTTP response with updates pushed during the request. */
export async function finishFirewallChange(ctx: AppContext, current: ReturnType<typeof sameRouter>, res: AccessControlChangeResponse, wifi?: OptionalWifiChange): Promise<boolean> {
  const t = texts(ctx);
  if (!current(res.accessControl, wifi && res.verified ? t("fw_switched") : undefined)) return false;
  if (!wifi) {
    applied(ctx, res, true);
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
  const second = await wifi.send().catch(() => null);
  if (!currentLists(second?.accessControl)) return false;
  if (second?.accessControl) ctx.store.update({ accessControl: second.accessControl }, ["accessControl"]);
  if (!stillApplied()) {
    ctx.toast(ctx.t("topo.newer"), "warning");
    return false;
  }
  const done = second?.verified === true;
  ctx.toast(t(done ? "fw_dual_done" : "fw_partial") + firewallStatus(ctx, second ?? res), done ? "success" : "warning");
  return done;
}
