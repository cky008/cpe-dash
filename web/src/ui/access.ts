import {
  type FirewallChange,
  planFirewallChange,
  AccessPlanError,
  type MacFilterEntry,
  type TimeRule,
  type TimeRuleInput,
  type WifiAccessChange,
  type WifiFilterMode,
  findTimeRuleConflicts,
  isDeviceBlocked,
  normalizeMac,
  normalizeTimeRuleInput,
  planWifiAccessChange,
  wifiFilterMode,
} from "../../../src/access-plan.ts";
import { accessHosts, routerLabel, firewallDenies, type FirewallTable } from "../../../src/access-state.ts";
import { canWrite, firewallEditor, unconfirmedSwitch, unconfirmedWrite, writeReason } from "../core/device-access-view.ts";
import type { AccessScheduleResponse, TerminalHostEntry } from "../../../src/api-contract.ts";
import { QUARTER_TIMES, dayNames, formatWeekMask, hostLink, isOvernight, previewGuard, rulesByDevice, sameScheduleTarget, scheduleTargets, wifiListCandidates, wifiListNote } from "../core/access-view.ts";
import { DASH } from "../core/format.ts";
import { applied, finishFirewallChange, firewallStatus, settingsReply, texts } from "./access-result.ts";
import { readTimes, recentChanges } from "./access-progress.ts";
import { accessTrail, restrictsMore } from "../core/access-evidence.ts";
import { type MessageParams, interpolate } from "../core/i18n.ts";
import { maskValue } from "../core/privacy.ts";
import type { AccessTextKey } from "../i18n/access.ts";
import { scheduleButton } from "./schedule-button.ts";
import { sameRouter, type AppContext } from "./context.ts";
import { tellNotRead } from "./not-read.ts";
import { FRESH_READ_MS, sameReading } from "../core/router-groups.ts";
import { byId, h, holdsUnsavedWork, icon, mount } from "./dom.ts";
import { deviceLabel, sensitive, visibleDeviceName } from "./sensitive.ts";
import { runBusy } from "./widgets.ts";
import { helpMark } from "./help.ts";

/**
 * Access-control panel (lazy chunk): the Wi-Fi MAC filter (mode, lists, add / remove) and the
 * internet time windows. Every change is previewed with src/access-plan.ts — the planner the daemon
 * enforces — confirmed, then sent with `confirm: true`; the daemon re-plans it against live router
 * state and refuses anything that would cut off FengSui's host or this device.
 */

function hosts(ctx: AppContext): ReadonlyArray<TerminalHostEntry> {
  return ctx.store.state.topology?.hosts ?? [];
}

// All labels in one render share the same immutable topology snapshot.
const choices = new WeakMap<readonly TerminalHostEntry[], Map<string, TerminalHostEntry>>();
function deviceChoices(ctx: AppContext): ReadonlyMap<string, TerminalHostEntry> {
  const rows = hosts(ctx);
  let picked = choices.get(rows);
  if (!picked) choices.set(rows, picked = accessHosts(rows));
  return picked;
}

function hostName(ctx: AppContext, mac: string, forRouter = false): string {
  const normalized = normalizeMac(mac);
  const host = normalized ? deviceChoices(ctx).get(normalized) : undefined;
  const name = forRouter ? routerLabel(host) : host?.displayName;
  return name && !normalizeMac(name) ? name : "";
}

function labelFor(ctx: AppContext, mac: string, fallback = ""): string {
  return deviceLabel(ctx, hostName(ctx, mac) || fallback, mac);
}

function describe(ctx: AppContext, err: unknown): string {
  return err instanceof AccessPlanError ? ctx.words.accessErrors[err.code] : ctx.describeError(err);
}

/** The devices one change names. A change of mode concerns every device, so it follows none. */
function changedMacs(change: WifiAccessChange | FirewallChange): string[] {
  if (change.kind === "mode") return [];
  return change.kind === "entries" ? [...(change.add ?? []).map(e => e.macAddress), ...(change.remove ?? [])] : [change.macAddress];
}

/** When this page last had the lists from the router itself, by its own clock: the daemon's may differ. */
let listsSeenMs = 0;
/**
 * Before a change to the lists: read them once more, unless they were just read. False when they differ
 * from what was on screen (which shows the new ones by then) or could not be read: nothing is changed
 * until their owner has looked again.
 */
async function listsCurrent(ctx: AppContext): Promise<boolean> {
  const before = ctx.store.state;
  const shown = before.accessControl;
  if (!shown || ctx.now() - listsSeenMs < FRESH_READ_MS) return true;
  const currentRouter = sameRouter(ctx, "accessControl");
  try {
    const res = await ctx.api.refreshAccessControl();
    if (res.accessControl && !currentRouter(res.accessControl)) return false;
    // The daemon answers with the lists it had when it could not read (someone on the router's own page, a pause): no change rests on those
    if (!res.fresh || !res.accessControl) {
      tellNotRead(ctx, res.schedulerStatus);
      return false;
    }
    ctx.store.loadAccess(before, res);
    listsSeenMs = ctx.now();
    if (sameReading(res.accessControl, shown, ["capturedAtIso", "capturedAtMs", "readAtMs"])) return true;
  } catch (err) {
    ctx.toast(describe(ctx, err), "error");
    return false;
  }
  ctx.toast(ctx.t("ctl.changed_since"), "warning");
  return false;
}

/**
 * Preview, confirm and send one Wi-Fi change. Resolves `true` when the router accepted it.
 */
async function runWifiChange(ctx: AppContext, change: WifiAccessChange, title: string, body: ReadonlyArray<string>, confirmLabel: string): Promise<boolean> {
  if (!(await listsCurrent(ctx))) return false;
  const t = texts(ctx);
  const state = ctx.store.state.accessControl?.wifiMacFilter;
  const currentRouter = sameRouter(ctx, "accessReply");
  const expectedRouter = ctx.store.state.accessControl?.routerRevision;
  if (!state) return false;
  const expectedRevision = state.revision;
  const expectedMode = wifiFilterMode(state);
  let alsoBlocked: string[];
  try {
    const plan = planWifiAccessChange(state, { ...change, expectedMode }, previewGuard(ctx.store.state.accessGuard, hosts(ctx)));
    if (!plan.write) {
      ctx.toast(t("nothing"), "info");
      return false;
    }
    alsoBlocked = plan.alsoBlocked;
  } catch (err) {
    ctx.toast(change.kind === "block" && expectedMode === "off" && err instanceof AccessPlanError && err.code === "WRONG_POLICY" ? t("fw_wifi_separate") : describe(ctx, err), "error");
    return false;
  }
  const lines = alsoBlocked.length > 0 ? [...body, t("also_blocked", { list: alsoBlocked.map((m) => labelFor(ctx, m)).join(t("list_joiner")) })] : body;
  if (!(await ctx.confirm({ title, body: lines, confirmLabel, tone: "warning" }))) return false;
  const macs = changedMacs(change);
  for (const mac of macs) accessTrail.saw(ctx.store.state.topology, mac);
  try {
    const res =
      change.kind === "block" || change.kind === "unblock"
        ? await ctx.api.wifiAccess({ expectedRouter, expectedRevision, expectedMode, action: change.kind, macAddress: change.macAddress, name: change.name ?? "", confirm: true })
        : change.kind === "mode"
          ? await ctx.api.wifiMacFilter({ expectedRouter, expectedRevision, expectedMode, mode: change.mode, ...(change.entries ? { entries: [...change.entries] } : {}), confirm: true })
          : await ctx.api.wifiMacFilter({ expectedRouter, expectedRevision, expectedMode, add: [...(change.add ?? [])], remove: [...(change.remove ?? [])], confirm: true });
    if (!currentRouter(res.accessControl)) return false;
    // Before the store tells the open panel to draw again
    if (res.changed && res.verified) accessTrail.changed(res.accessControl, "wifi", macs);
    applied(ctx, res, "wifi");
    return true;
  } catch (err) {
    ctx.toast(describe(ctx, err), "error");
    return false;
  }
}

function firewallAvailable(ctx: AppContext): boolean {
  return firewallEditor(ctx.store.state.scheduler) === "local";
}

function enforcement(ctx: AppContext): "on" | "off" | "unknown" {
  const f = ctx.store.state.accessControl?.firewallMacFilter;
  if (f?.mainSwitch === false || f?.macFilterSwitch === false) return "off";
  return f?.mainSwitch && f.macFilterSwitch ? "on" : "unknown";
}

function firewallImpact(ctx: AppContext, state: FirewallTable): string[] {
  const t = texts(ctx);
  const items = hosts(ctx).filter(x => x.active && firewallDenies(state, x.macAddress));
  return [
    t(state.policy === "allow" ? "fw_allow_desc" : "fw_deny_desc"),
    ...(items.length ? [t("fw_affected", { list: items.map(x => labelFor(ctx, x.macAddress)).join(t("list_joiner")) })] : []),
  ];
}

/** Offer a second, independent change only if its preview affects this device alone. */
function wifiOption(ctx: AppContext, host: TerminalHostEntry, action: "block" | "unblock", body: string[]) {
  const snapshot = ctx.store.state.accessControl;
  if (!wifiAction(ctx, host) || !snapshot?.routerRevision || snapshot.wifiUnavailable || !canWrite(ctx.store.state.scheduler, "accessControl")) return;
  const block = action === "block";
  const policy = snapshot.firewallMacFilter?.policy;
  if (!policy) return;
  if (block === wifiBlocked(ctx, host)) return;
  const t = texts(ctx);
  const state = snapshot.wifiMacFilter;
  const expectedMode = wifiFilterMode(state);
  const args = { macAddress: host.macAddress, name: routerLabel(host), expectedMode };
  try {
    const plan = planWifiAccessChange(state, { kind: action, ...args }, previewGuard(ctx.store.state.accessGuard, hosts(ctx)));
    if (!plan.write) return;
  } catch {
    body.push(t("fw_wifi_separate"));
    return;
  }
  if (hostLink(host) === "mesh-wifi") body.push(t("mesh_note"));
  const label = expectedMode === "allow" ? t(block ? "fw_also_remove" : "fw_also_add")
    : t(!block ? "fw_also_restore" : expectedMode === "off" ? "fw_also_enable" : "fw_also_block");
  let selected = false;
  return {
    check: { label, checked: false, onChange: (value: boolean) => { selected = value; } },
    expectedRouter: snapshot.routerRevision, policy, macAddress: host.macAddress, block,
    selected: () => selected,
    send: () => ctx.api.wifiAccess({ action, expectedRouter: snapshot.routerRevision, expectedRevision: state.revision, ...args, confirm: true }),
  };
}

async function runFirewallChange(ctx: AppContext, change: FirewallChange, title: string, label: string, detail?: string, host?: TerminalHostEntry): Promise<boolean> {
  if (!(await listsCurrent(ctx))) return false;
  const t = texts(ctx);
  const f = ctx.store.state.accessControl?.firewallMacFilter;
  const currentRouter = sameRouter(ctx, "accessReply");
  const expectedRouter = ctx.store.state.accessControl?.routerRevision;
  if (!f || !firewallAvailable(ctx)) return false;
  const expectedRevision = f.revision;
  let waitingForFirewall = false;
  try {
    const next = planFirewallChange(f, change, previewGuard(ctx.store.state.accessGuard, hosts(ctx)));
    if (!next) {
      ctx.toast(t("nothing"), "info");
      return false;
    }
    const body = [detail ?? t("fw_desc"), ...firewallImpact(ctx, next)];
    const wifi = host && (change.kind === "block" || change.kind === "unblock") ? wifiOption(ctx, host, change.kind, body) : undefined;
    if (host && wifiBlocked(ctx, host)) body.push(t(wifi ? "fw_wifi_optional" : "fw_wifi_remains"));
    else body.push(t(wifi ? "fw_both" : "fw_other"));
    if (enforcement(ctx) !== "on") body.push(t(enforcement(ctx) === "off" ? "fw_off" : "fw_unknown"));
    if (restrictsMore(f, next)) body.push(t("fw_warn"));
    if (unconfirmedWrite(ctx.store.state.scheduler, ["firewallMacFilter"])) body.push(ctx.t("ctl.experimental_note"));
    if (!await ctx.confirm({ title, body, confirmLabel: label, tone: "warning", check: wifi?.check })) return false;
    const macs = changedMacs(change);
    for (const mac of macs) accessTrail.saw(ctx.store.state.topology, mac);
    waitingForFirewall = wifi?.selected() === true;
    const res = change.kind === "mode"
      ? await ctx.api.firewallMacFilter({ expectedRouter, expectedRevision, mode: change.mode, entries: [...change.entries], confirm: true })
      : change.kind === "entries"
        ? await ctx.api.firewallMacFilter({ expectedRouter, expectedRevision, add: [...(change.add ?? [])], remove: [...(change.remove ?? [])], expectedPolicy: f.policy, confirm: true })
        : await ctx.api.firewallDeviceAccess({ expectedRouter, expectedRevision, action: change.kind, macAddress: change.macAddress, name: change.name ?? "", expectedMode: f.policy, confirm: true });
    waitingForFirewall = false;
    return await finishFirewallChange(ctx, currentRouter, res, wifi?.selected() ? wifi : undefined, macs);
  } catch (err) {
    ctx.toast((waitingForFirewall ? t("fw_stopped") + " " : "") + describe(ctx, err), "error");
    return false;
  }
}

function wifiAction(ctx: AppContext, host: TerminalHostEntry): boolean {
  const mac = normalizeMac(host.macAddress);
  if (!mac || !host.medium.startsWith("WIFI")) return false;
  const current = deviceChoices(ctx).get(mac);
  return !!current && current.medium.startsWith("WIFI") && (host.active || !current.active);
}

function wifiBlocked(ctx: AppContext, host: TerminalHostEntry): boolean {
  const filter = ctx.store.state.accessControl?.wifiMacFilter;
  return !ctx.store.state.accessControl?.wifiUnavailable && host.medium.startsWith("WIFI") && !!filter && isDeviceBlocked(filter, host.macAddress);
}

function internetBlocked(ctx: AppContext, host: TerminalHostEntry): boolean {
  const f = ctx.store.state.accessControl?.firewallMacFilter;
  return !!f && enforcement(ctx) === "on" && firewallDenies(f, host.macAddress);
}

/** What the Wi-Fi list will do to one device, before it is sent. */
function wifiEffect(ctx: AppContext, macAddress: string, block: boolean): string[] {
  const t = texts(ctx);
  const filter = ctx.store.state.accessControl?.wifiMacFilter;
  const allow = filter?.enabled && filter.policy === "allow";
  const note = wifiListNote(hosts(ctx), macAddress);
  // The list never reached a wired device, so it will neither drop nor come back
  if (note === "wired") return [t("wired_note")];
  if (!block) return [...(allow ? [t("wifi_restore")] : []), t("unblock_body")];
  // Behind a Mesh node the list may not reach it: say so before it is sent
  return [t(allow ? "wifi_remove" : "block_body"), ...(note === "mesh" ? [t("mesh_note")] : [])];
}

/** The topology row's "Block" / "Restore" button. */
export async function confirmDeviceAccess(ctx: AppContext, host: TerminalHostEntry, action: "block" | "unblock"): Promise<void> {
  const t = texts(ctx);
  const name = deviceLabel(ctx, host.displayName, host.macAddress);
  if (firewallAvailable(ctx)) {
    const allow = ctx.store.state.accessControl?.firewallMacFilter?.policy === "allow";
    const title = action === "block" ? t(allow ? "fw_allow_block" : "fw_block_q", { name }) : t(allow ? "fw_allow_restore" : "fw_restore_q", { name });
    await runFirewallChange(ctx, { kind: action, macAddress: host.macAddress, name: host.displayName },
      title, t(action === "block" ? "fw_block" : "unblock"), undefined, host);
    return;
  }
  const body = wifiEffect(ctx, host.macAddress, action === "block");
  await (action === "block"
    ? runWifiChange(ctx, { kind: "block", macAddress: host.macAddress, name: routerLabel(host) }, t("block_title", { name }), body, t("block"))
    : runWifiChange(ctx, { kind: "unblock", macAddress: host.macAddress, name: routerLabel(host) }, t("unblock_title", { name }), body, t("unblock")));
}

/**
 * The topology table's access column and "Blocked" badge. Loaded with this chunk right after the
 * first paint (the table shows a dash until then), so the first-paint bundle stays small.
 */
export const topologyAccess = {
  status(ctx: AppContext): HTMLElement | null {
    const f = ctx.store.state.accessControl?.firewallMacFilter;
    if (f === undefined || !firewallAvailable(ctx) || enforcement(ctx) === "on") return null;
    const label = !f ? "fw_unknown" : f.mainSwitch === false ? (f.macFilterSwitch === false ? "fw_both_off" : "fw_main_off")
      : f.macFilterSwitch === false ? "fw_mac_off" : "fw_unknown";
    return h("p", { class: "text-xs muted", data: { firewallStatus: "" } }, texts(ctx)(label));
  },

  isBlocked(ctx: AppContext, host: TerminalHostEntry): boolean {
    return wifiBlocked(ctx, host) || internetBlocked(ctx, host);
  },

  badge(ctx: AppContext, host: TerminalHostEntry): HTMLElement {
    const t = texts(ctx);
    const badge = (text: string, title = "") => h("span", { class: "fs-badge ml-1 text-error", title }, text);
    return h("span", null, internetBlocked(ctx, host) ? badge(t("fw_blocked"), t("fw_warn")) : null, wifiBlocked(ctx, host) ? badge(t("fw_wifi")) : null);
  },

  cell(ctx: AppContext, host: TerminalHostEntry): HTMLElement {
    const t = texts(ctx);
    if (!ctx.store.state.accessControl) return h("td", { class: "text-right faint" }, DASH);
    // A wired device: say why there is no button (the Wi-Fi list cannot reach it)
    const fw = firewallAvailable(ctx);
    const f = ctx.store.state.accessControl.firewallMacFilter;
    if (fw && !f) return h("td", { class: "text-right text-xs faint" }, t("fw_missing"));
    if (!fw && hostLink(host) === "wired") {
      return h("td", { class: "text-right" }, h("span", { class: "text-[0.6875rem] faint", title: t("wired_cell_title") }, t("wired_cell")), helpMark(ctx, "fw-mac"));
    }
    if (!fw && (ctx.store.state.accessControl.wifiUnavailable || !wifiAction(ctx, host))) return h("td", { class: "text-right faint" }, DASH);
    const blocked = fw && f ? firewallDenies(f, host.macAddress) : wifiBlocked(ctx, host);
    const guard = ctx.store.state.accessGuard;
    const mac = normalizeMac(host.macAddress);
    const reason = mac && mac === normalizeMac(guard?.daemonHostMac ?? "") ? t("protected_daemon") : mac && mac === normalizeMac(guard?.requesterMac ?? "") ? t("protected_self") : null;
    const button = h(
      "button",
      { class: `btn btn-ghost btn-xs rounded-lg ${blocked ? "text-success" : "text-error"}`, attrs: { type: "button" }, title: reason ?? "" },
      icon(blocked ? "unlock" : "lock"),
      t(blocked ? fw && f?.policy === "deny" && enforcement(ctx) !== "on" ? "fw_restore" : "unblock" : fw ? "fw_block" : "block")
    );
    button.disabled = (!guard || host.isLocalDevice || reason !== null) && !blocked;
    button.addEventListener("click", () => runBusy(button, () => confirmDeviceAccess(ctx, host, blocked ? "unblock" : "block")));
    return h("td", { class: "text-right" }, button, fw && blocked && enforcement(ctx) !== "on" ? h("div", { class: "text-xs text-warning" }, t(f?.policy === "allow" ? "fw_unlisted" : "fw_listed") + " · ", t(enforcement(ctx) === "off" ? "fw_paused" : "fw_unknown")) : null);
  },
};

interface RuleDraft {
  saving?: boolean;
  id: string | null;
  macAddress: string;
  weekMask: string;
  startTime: string;
  endTime: string;
  enabled: boolean;
}

/** The access panel in a host of the router's settings: drawn while shown, its drafts dropped when hidden. */
export function mountAccessPanel(ctx: AppContext, host: HTMLElement): { show(): void; hide(keep?: boolean): void; redraw(): void; refresh(quiet?: boolean): Promise<void> } {
  let shown = false;
  /** Whether the list of earlier changes is unfolded: a redraw leaves it as its reader had it. */
  let historyOpen = false;
  /** What the panel was last drawn from. */
  let drawn: Pick<AppContext["store"]["state"], "accessControl" | "accessGuard" | "topology"> | null = null;
  let generation = 0;
  let previous = ctx.store.state.accessControl;
  const newEditor = () => ({ allowed: null as Set<string> | null, mac: "", name: "", autoName: false, key: ++generation });
  let wifi = newEditor();
  let internet = newEditor();
  // The panel lives as long as the page: a list being chosen, a device being added or a rule being made is not reloaded over
  holdsUnsavedWork(() => draft !== null || [wifi, internet].some((editor) => editor.allowed !== null || editor.mac !== "" || editor.name.trim() !== ""));
  let draft: RuleDraft | null = null;

  const refresh = async (quiet = false): Promise<void> => {
    // Unasked, lists read a moment ago are not read again
    if (quiet && ctx.store.state.accessControl && ctx.now() - listsSeenMs < FRESH_READ_MS) return;
    try {
      const currentRouter = sameRouter(ctx, "accessControl");
      const before = ctx.store.state;
      const res = await ctx.api.refreshAccessControl();
      if (!currentRouter(res.accessControl)) return;
      ctx.store.loadAccess(before, res);
      if (res.fresh && res.accessControl) listsSeenMs = ctx.now();
    } catch (err) {
      // A read nobody asked for says nothing when it fails
      if (!quiet) ctx.toast(describe(ctx, err), "error");
    }
  };

  const deviceTag = (mac: string): HTMLElement | null => {
    const t = texts(ctx);
    const guard = ctx.store.state.accessGuard;
    const normalized = normalizeMac(mac);
    if (normalized && normalized === normalizeMac(guard?.requesterMac ?? "")) return h("span", { class: "fs-badge ml-1" }, t("you"));
    if (normalized && normalized === normalizeMac(guard?.daemonHostMac ?? "")) return h("span", { class: "fs-badge ml-1" }, t("daemon"));
    return null;
  };

  /** Under a device on (or picked for) the Wi-Fi list: the list has no effect on a wired one, and may not reach one behind a Mesh node. */
  const listNote = (mac: string): HTMLElement | null => {
    const note = wifiListNote(hosts(ctx), mac);
    const t = texts(ctx);
    return note === null ? null : h("div", { class: `text-[0.6875rem] ${note === "wired" ? "text-warning" : "faint"}`, data: { listNote: note } }, t(note === "wired" ? "wired_note" : "mesh_note"));
  };

  const entryRow = (entry: MacFilterEntry, removable: boolean, listName: string): HTMLElement => {
    const t = texts(ctx);
    const name = visibleDeviceName(ctx, hostName(ctx, entry.macAddress) || entry.name || entry.macAddress, entry.macAddress);
    const remove = h("button", { class: "btn btn-ghost btn-xs rounded-lg text-error", attrs: { type: "button" } }, icon("trash"), t("remove"));
    remove.addEventListener("click", () =>
      runBusy(remove, async () => {
        await runWifiChange(ctx, { kind: "entries", remove: [entry.macAddress] }, t("remove_entry_title", { name: deviceLabel(ctx, name, entry.macAddress), list: listName }), wifiEffect(ctx, entry.macAddress, ctx.store.state.accessControl?.wifiMacFilter.policy === "allow"), t("remove"));
      })
    );
    return h(
      "li",
      { class: "flex items-center gap-2 py-1.5" },
      h(
        "div",
        { class: "min-w-0 flex-1" },
        h("div", { class: "text-sm truncate" }, name, deviceTag(entry.macAddress)),
        h("div", { class: "text-[0.6875rem] faint" }, sensitive(ctx, "mac", entry.macAddress, "topology")),
        listNote(entry.macAddress)
      ),
      removable ? remove : null
    );
  };

  const allowPicker = (firewall: boolean): HTMLElement | null => {
    const t = texts(ctx);
    const editor = firewall ? internet : wifi;
    if (!editor.allowed) return null;
    const picked = editor.allowed;
    const guard = previewGuard(ctx.store.state.accessGuard, hosts(ctx));
    const locked = new Set(guard.protectedDevices.filter((d) => firewall || d.wireless).map((d) => d.macAddress));
    // A caller can change networks while this editor is open. Keep required
    // rows separate so they do not become permanent user selections.
    const selected = () => [...new Set([...picked, ...locked])];
    const saved = new Map((firewall ? [] : ctx.store.state.accessControl?.wifiMacFilter.allowList ?? []).map(e => [e.macAddress, e.name]));
    const candidates = new Map<string, { active: boolean; displayName: string }>();
    for (const mac of [...saved.keys(), ...selected()]) candidates.set(mac, { active: false, displayName: saved.get(mac) ?? "" });
    for (const x of deviceChoices(ctx).values()) {
      const mac = normalizeMac(x.macAddress);
      if (mac && (firewall || x.medium.startsWith("WIFI") || candidates.has(mac)) && !candidates.get(mac)?.active) candidates.set(mac, x);
    }
    const rows = [...candidates].map(([mac, x]) => {
      const box = h("input", { class: "checkbox checkbox-xs checkbox-primary", attrs: { type: "checkbox" } });
      box.checked = picked.has(mac) || locked.has(mac);
      box.disabled = locked.has(mac);
      box.addEventListener("change", () => {
        if (box.checked) picked.add(mac);
        else picked.delete(mac);
      });
      return h(
        "label",
        { class: "flex items-start gap-2 py-1 cursor-pointer" },
        box,
        h(
          "span",
          { class: "min-w-0" },
          h("span", { class: `text-sm break-words ${x.active ? "" : "opacity-60"}` }, labelFor(ctx, mac, x.displayName)),
          deviceTag(mac),
          locked.has(mac) ? h("span", { class: "text-[0.6875rem] faint ml-1" }, t("allow_locked")) : null,
          firewall ? null : listNote(mac)
        )
      );
    });
    const online = h("button", { class: "btn btn-ghost btn-xs rounded-lg", attrs: { type: "button" } }, t(firewall ? "fw_all" : "allow_online"));
    online.addEventListener("click", () => {
      for (const [mac, x] of candidates) if (x.active) picked.add(mac);
      render();
    });
    const apply = h("button", { class: "btn btn-warning btn-sm rounded-lg", attrs: { type: "button" }, data: { apply: firewall ? "allow" : "wifi" } }, t(firewall ? "fw_to_allow" : "allow_apply"));
    apply.addEventListener("click", () =>
      runBusy(apply, async () => {
        const entries = selected().map((mac) => ({ macAddress: mac, name: saved.get(mac) ?? hostName(ctx, mac, !firewall) }));
        const allowed = t(firewall ? "fw_allow" : "mode_allow") + " · " + entries.map(e => labelFor(ctx, e.macAddress, e.name)).join(t("list_joiner"));
        const ok = firewall
          ? await runFirewallChange(ctx, { kind: "mode", mode: "allow", entries }, t("fw_to_allow"), t("fw_to_allow"), t("fw_replace", { count: entries.length }) + " " + allowed)
          : await runWifiChange(ctx, { kind: "mode", mode: "allow", entries }, t("mode_allow_title"), [t("mode_allow_body", { count: entries.length }), allowed], t("allow_apply"));
        if (ok) {
          editor.allowed = null;
          render();
        }
      })
    );
    const cancel = h("button", { class: "btn btn-ghost btn-sm rounded-lg", attrs: { type: "button" } }, ctx.t("common.cancel"));
    cancel.addEventListener("click", () => {
      editor.allowed = null;
      render();
    });
    return h(
      "div",
      { class: "rounded-xl border border-base-content/10 p-3 space-y-2" },
      h("div", { class: "flex items-center gap-2" }, h("span", { class: "text-sm font-medium" }, t(firewall ? "fw_allow_desc" : "allow_pick")), h("span", { class: "ml-auto" }, online)),
      h("div", { class: "max-h-[26rem] overflow-y-auto" }, ...rows),
      h("div", { class: "flex justify-end gap-2" }, cancel, apply)
    );
  };

  const addForm = (firewall: FirewallTable | null, list: ReadonlyArray<{ macAddress: string }>, listName: string): HTMLElement => {
    const editor = firewall ? internet : wifi;
    const t = texts(ctx);
    const stored = list.map(e => e.macAddress);
    const available = firewall ? [...deviceChoices(ctx).values()].filter(x => !stored.includes(normalizeMac(x.macAddress) ?? "")) : wifiListCandidates(hosts(ctx), stored);
    const select = h("select", { class: "select select-sm w-full", attrs: { "aria-label": t("add_pick") } }, h("option", { attrs: { value: "" } }, t("add_pick")));
    for (const x of available) {
      const mac = normalizeMac(x.macAddress);
      if (!mac) continue;
      select.appendChild(h("option", { attrs: { value: mac } }, `${labelFor(ctx, mac, x.displayName)}${hostLink(x) === "mesh-wifi" ? t("mesh_marker") : ""}`));
    }
    select.value = editor.mac;
    select.addEventListener("change", () => {
      editor.mac = select.value;
      editor.name = hostName(ctx, editor.mac, !firewall);
      editor.autoName = true;
      render();
    });
    const macInput = h("input", { class: "input input-sm w-full", attrs: { type: "text", placeholder: t("mac_placeholder"), "aria-label": t("mac_label"), autocomplete: "off", spellcheck: "false" } });
    const masked = ctx.privacy.isMasked("topology");
    // The address stays in the editor. A privacy change must not restore a focused field's old value.
    const focusKey = editor.key + "-" + masked;
    macInput.dataset["focusKey"] = "mac-" + focusKey;
    const showMac = () => {
      const hide = masked && normalizeMac(editor.mac);
      macInput.value = hide ? "" : editor.mac;
      macInput.placeholder = hide ? maskValue("mac", editor.mac) : t("mac_placeholder");
    };
    showMac();
    macInput.addEventListener("blur", showMac);
    // A typed MAC of a known wired device is not added: the hint says where that device is handled
    const hint = h("p", { class: "text-xs", attrs: { role: "status" } });
    const add = h("button", { class: "btn btn-primary btn-sm rounded-lg gap-1", attrs: { type: "button" } }, icon("plus"), t("add"));
    const showHint = (): void => {
      const note = firewall ? null : wifiListNote(hosts(ctx), editor.mac);
      hint.className = `text-xs ${note === "wired" ? "text-warning" : "faint"}`;
      hint.dataset["listNote"] = note ?? "";
      hint.textContent = note === "wired" ? t(firewallAvailable(ctx) ? "fw_wired" : "wired_typed", { name: labelFor(ctx, editor.mac) }) : note === "mesh" ? t("mesh_note") : "";
      hint.hidden = note === null;
      add.disabled = note === "wired";
    };
    macInput.addEventListener("input", () => {
      editor.mac = macInput.value;
      if (editor.autoName) {
        editor.autoName = false;
        editor.name = nameInput.value = "";
      }
      select.value = "";
      showHint();
    });
    const nameInput = h("input", { class: "input input-sm w-full", attrs: { type: "text", placeholder: t(firewall ? "fw_note" : "name_placeholder"), "aria-label": t(firewall ? "fw_note" : "name_placeholder"), maxlength: "32" } });
    nameInput.dataset["focusKey"] = "name-" + focusKey;
    const showName = () => { nameInput.value = visibleDeviceName(ctx, editor.name, editor.mac); };
    showName();
    nameInput.addEventListener("blur", showName);
    nameInput.addEventListener("input", () => {
      editor.autoName = false;
      editor.name = nameInput.value;
    });
    add.addEventListener("click", () =>
      runBusy(add, async () => {
        const name = editor.name.trim();
        const address = normalizeMac(editor.mac) ?? editor.mac;
        const title = t("add_entry_title", { name: labelFor(ctx, address, name), list: listName });
        const entries = [{ macAddress: editor.mac, name }];
        const ok = firewall
          ? await runFirewallChange(ctx, { kind: "entries", add: entries, expectedPolicy: firewall.policy }, title, t("add"))
          : await runWifiChange(ctx, { kind: "entries", add: entries }, title, wifiEffect(ctx, address, ctx.store.state.accessControl?.wifiMacFilter.policy === "deny"), t("add"));
        if (ok) {
          editor.mac = "";
          editor.name = "";
          render();
        }
      })
    );
    showHint();
    return h("div", { class: "space-y-2 pt-2" }, h("div", { class: "text-xs muted" }, t("add_title")), select, macInput, hint, h("div", { class: "flex gap-2" }, nameInput, add));
  };

  const firewallSection = (): HTMLElement | null => {
    const t = texts(ctx);
    const ac = ctx.store.state.accessControl;
    const f = ac?.firewallMacFilter;
    if (!firewallAvailable(ctx)) {
      if (!ac) return null;
      const off = firewallEditor(ctx.store.state.scheduler) === "disabled";
      // The router says it has no such list, so its own page has none to look at either
      if (writeReason(ctx.store.state.scheduler, "firewallMacFilter") === "unsupported") return null;
      // Never read is not the same as empty: entries saved on the router's page may still be in force
      if (f === undefined) return h("div", { class: "text-xs muted space-y-1", data: { firewallUnread: "" } }, h("p", null, t("fw_unread")), off && h("p", null, ctx.t("ctl.fw_mac_disabled")));
      if (!off) return null;
      // Editing turned off in FengSui does not lift what the router enforces
      return h("div", { class: "text-xs muted space-y-1", data: { firewallReadonly: "" } },
        h("p", null, f ? t("fw_kept", { list: t(f.policy === "allow" ? "fw_allow" : "fw_deny"), count: f.entries.length, active: f.entries.filter(e => e.active).length }) : t("fw_missing")),
        f && enforcement(ctx) !== "on" ? h("p", null, firewallStatus(ctx, ac)) : null,
        h("p", null, ctx.t("ctl.fw_mac_disabled")));
    }
    const section = h("section", { class: "space-y-3", data: { section: "firewall" } },
      h("div", { class: "flex items-center gap-2" }, icon("shield", "text-primary"), h("h4", { class: "font-semibold" }, t("fw_title"))),
      h("p", { class: "text-xs muted" }, t("fw_desc")));
    if (!f) {
      section.append(h("p", { class: "text-xs text-warning", attrs: { role: "status" } }, t("fw_missing")));
      return section;
    }
    const status = enforcement(ctx);
    const history = ac?.firewallHistory ?? [];
    const switches = h("div", { class: "flex flex-wrap gap-2" });
    if (status !== "on") section.append(h("p", { class: "text-xs text-warning", attrs: { role: "status" } }, t(status === "off" ? "fw_off" : "fw_unknown")));
    for (const key of ["mainSwitch", "macFilterSwitch"] as const) {
      if (f[key] !== false || !canWrite(ctx.store.state.scheduler, "securitySwitches")) continue;
      const title = t(key === "mainSwitch" ? "fw_enable" : "fw_switch");
      const button = h("button", { class: "btn btn-sm rounded-lg", attrs: { type: "button" }, data: { enable: key } }, title);
      button.addEventListener("click", () => runBusy(button, async () => {
        if (!(await listsCurrent(ctx))) return;
        const accept = settingsReply(ctx);
        const body = [t("fw_switch_note"), ...firewallImpact(ctx, f), t("fw_warn")];
        if (unconfirmedSwitch(ctx.store.state.scheduler, "firewall")) body.push(ctx.t("ctl.experimental_note"));
        if (!await ctx.confirm({ title, body, confirmLabel: title, tone: "warning" })) return;
        try {
          const res = await ctx.api.security({ expectedRouter: ac.routerRevision, expectedRevision: f.revision, firewall: { [key]: true } });
          await accept(res.settings, key);
          if (ctx.store.state.accessControl?.firewallMacFilter?.[key] === false) ctx.toast(t("fw_unverified"), "error");
        } catch (err) { ctx.toast(describe(ctx, err), "error"); }
      }));
      switches.append(button);
    }
    if (switches.childElementCount) section.append(switches);
    const policy = (target: "allow" | "deny"): HTMLButtonElement => {
      const current = f.policy === target;
      const button = h("button", { class: "btn btn-sm join-item " + (current ? "btn-primary" : "btn-ghost"),
        attrs: { type: "button", "aria-pressed": String(current) }, data: { policy: target } }, t(target === "deny" ? "fw_deny" : "fw_allow"));
      button.addEventListener("click", () => {
        if (current) return;
        if (target === "allow") {
          internet.allowed = new Set();
          render();
        } else runBusy(button, async () => {
          await runFirewallChange(ctx, { kind: "mode", mode: "deny", entries: [] }, t("fw_to_deny"), t("fw_to_deny"), t("fw_clear"));
        });
      });
      return button;
    };
    const listName = t(f.policy === "allow" ? "fw_allow" : "fw_deny");
    const rows = f.entries.map(entry => {
      const mac = entry.macAddress;
      const event = (ac?.firewallNotes ?? history).find(e => e.macAddress === mac && e.policy === f.policy);
      const note = event?.action === "add" && event.name ? visibleDeviceName(ctx, event.name, mac) : "";
      const name = visibleDeviceName(ctx, hostName(ctx, mac) || note || mac, mac);
      const remove = h("button", { class: "btn btn-ghost btn-xs rounded-lg text-error", attrs: { type: "button" } }, icon("trash"), t("remove"));
      remove.addEventListener("click", () => runBusy(remove, async () => {
        await runFirewallChange(ctx, { kind: "entries", remove: [mac], expectedPolicy: f.policy }, t("remove_entry_title", { name: deviceLabel(ctx, name, mac), list: listName }), t("remove"));
      }));
      return h("li", { class: "flex items-center gap-2 py-1.5" },
        h("div", { class: "min-w-0 flex-1" }, h("div", { class: "text-sm truncate" }, name, deviceTag(mac)),
          h("div", { class: "text-[0.6875rem] faint" }, sensitive(ctx, "mac", mac, "topology"), " · ", t(entry.active ? "fw_active" : "fw_inactive")),
          event?.action === "add" ? h("div", { class: "text-[0.6875rem] faint break-words" }, note && note !== name ? note + " · " : null, new Date(event.atIso).toLocaleString(ctx.tr.locale), " · ", visibleDeviceName(ctx, event.actor || event.channel)) : null), remove);
    });
    const details = history.length ? h("details", { class: "text-xs", attrs: historyOpen ? { open: "" } : {}, on: { toggle: (event: Event) => { historyOpen = (event.currentTarget as HTMLDetailsElement).open; } } },
      h("summary", { class: "cursor-pointer py-1 font-medium" }, t("fw_history")),
      h("ol", { class: "max-h-64 overflow-auto divide-y divide-base-content/10" }, ...history.map(e =>
        h("li", { class: "py-2" }, h("div", { class: "truncate" }, [t(e.action === "add" ? "fw_added" : "fw_removed"), t(e.policy === "deny" ? "fw_deny" : "fw_allow"), visibleDeviceName(ctx, e.name, e.macAddress) || labelFor(ctx, e.macAddress)].join(" · ")),
          h("div", { class: "faint truncate" }, new Date(e.atIso).toLocaleString(ctx.tr.locale), " · ", visibleDeviceName(ctx, e.actor || e.channel), " · ", sensitive(ctx, "mac", e.macAddress, "topology")))))) : null;
    section.append(h("div", { class: "join" }, policy("deny"), policy("allow")),
      h("p", { class: "text-xs faint" }, t(f.policy === "allow" ? "fw_allow_desc" : "fw_deny_desc")));
    const picker = allowPicker(true);
    if (picker) section.append(picker);
    section.append(h("div", null, h("div", { class: "text-xs muted" }, listName, " ", f.entries.length, "/", f.maxEntries),
      rows.length ? h("ul", null, ...rows) : h("div", { class: "py-2 text-sm faint" }, t("list_empty"))),
      addForm(f, f.entries, listName), h("p", { class: "text-xs faint" }, t("fw_saved")));
    if (details) section.append(details);
    return section;
  };

  const wifiSection = (): HTMLElement => {
    const t = texts(ctx);
    const ac = ctx.store.state.accessControl;
    if (!ac) return h("div", { class: "text-sm muted" }, t("loading"));
    const f = ac.wifiMacFilter;
    const mode = wifiFilterMode(f);
    const listPolicy = f.policy;
    const list = listPolicy === "deny" ? f.denyList : f.allowList;
    const listName = t(listPolicy === "deny" ? "list_name_deny" : "list_name_allow");

    const modeButton = (target: WifiFilterMode, key: AccessTextKey): HTMLButtonElement => {
      const btn = h("button", { class: `btn btn-sm join-item ${mode === target ? "btn-primary" : "btn-ghost"}`, attrs: { type: "button", "aria-pressed": String(mode === target) } }, t(key));
      btn.addEventListener("click", () => {
        if (mode === target) return;
        if (target === "allow") {
          wifi.allowed = new Set(f.allowList.map(e => e.macAddress));
          render();
          return;
        }
        runBusy(btn, async () => {
          await runWifiChange(
            ctx,
            { kind: "mode", mode: target },
            t(target === "off" ? "mode_off_title" : "mode_deny_title"),
            [target === "off" ? t("mode_off_body") : t("mode_deny_body", { count: f.denyList.length })],
            t(target === "off" ? "mode_off" : "mode_deny")
          );
        });
      });
      return btn;
    };

    return h(
      "section",
      { class: "space-y-3", data: { section: "wifi" } },
      h("div", { class: "flex items-center gap-2" }, icon("wifi", "text-primary"), h("h4", { class: "font-semibold" }, t("wifi_title")), helpMark(ctx, "mac-filter")),
      h("p", { class: "text-xs muted" }, t("wifi_desc")),
      h("div", { class: "join" }, modeButton("off", "mode_off"), modeButton("deny", "mode_deny"), modeButton("allow", "mode_allow")),
      h("p", { class: "text-xs faint" }, t(mode === "off" ? "hint_off" : mode === "deny" ? "hint_deny" : "hint_allow")),
      allowPicker(false),
      h(
        "div",
        null,
        h("div", { class: "text-xs muted mb-1" }, t(listPolicy === "deny" ? "list_deny" : "list_allow", { count: list.length, max: f.maxEntries }), mode === "off" ? h("span", { class: "faint" }, ` · ${t("stored_inactive")}`) : null),
        list.length === 0
          ? h("div", { class: "text-sm faint py-2" }, t("list_empty"))
          : h("ul", { class: "space-y-1" }, ...list.map((e) => entryRow(e, mode !== "off", listName)))
      ),
      mode === "off" ? null : addForm(null, list, listName)
    );
  };

  const ruleRange = (rule: { startTime: string; endTime: string }): string =>
    `${rule.startTime}–${rule.endTime}${isOvernight(rule.startTime, rule.endTime) ? texts(ctx)("overnight_marker") : ""}`;

  const candidates = () => scheduleTargets(hosts(ctx), ctx.store.state.accessGuard);
  const sendRule = async (body: Parameters<AppContext["api"]["timeRule"]>[0], title: string, lines: ReadonlyArray<string>, label: string, editor?: RuleDraft): Promise<void> => {
    if (!(await listsCurrent(ctx))) return;
    const selected = body.action === "create" && body.rule ? candidates().get(body.rule.macAddress) : undefined;
    const expectedRouter = ctx.store.state.accessControl?.routerRevision;
    const currentRouter = sameRouter(ctx, "accessReply");
    const expectedRevision = ctx.store.state.accessControl?.timeRules.revision;
    if (!(await ctx.confirm({ title, body: lines, confirmLabel: label, tone: "warning" }))) return;
    if (editor && editor !== draft) {
      ctx.toast(ctx.t("topo.newer"), "warning");
      return;
    }
    if (body.action === "create" && (!body.rule || draft?.macAddress !== body.rule.macAddress ||
        !sameScheduleTarget(selected, candidates().get(body.rule.macAddress)))) {
      if (draft) draft.macAddress = "";
      render();
      ctx.toast(ctx.t("topo.name_stale"), "warning");
      return;
    }
    if (editor) { editor.saving = true; render(); }
    try {
      const res = await ctx.api.timeRule({ ...body, expectedRouter, expectedRevision });
      if (!currentRouter(res.accessControl)) return;
      applied(ctx, res, "rule");
      // A newer table may have arrived by event and already own another draft.
      if (editor && draft === editor && res.verified !== false) draft = null;
    } catch (err) {
      ctx.toast(describe(ctx, err), "error");
    } finally {
      if (editor) {
        editor.saving = false;
        if (shown && (!draft || draft === editor)) render();
      }
    }
  };

  const ruleEditor = (rules: ReadonlyArray<TimeRule>): HTMLElement | null => {
    if (!draft) return null;
    const t = texts(ctx);
    const current = draft;
    const owner = rules.find(r => r.id === current.id)?.devices[0];
    // An existing rule owns its device even offline. A new one must have a visible choice.
    const choices = candidates();
    if (current.id === null && !choices.has(current.macAddress)) current.macAddress = "";
    const select = h("select", { class: "select select-sm w-full", attrs: { "aria-label": t("pick_device") } }, h("option", { attrs: { value: "" } }, t("pick_device")));
    if (owner) select.appendChild(h("option", { attrs: { value: current.macAddress } }, labelFor(ctx, current.macAddress, owner.name)));
    else for (const [mac, x] of choices) {
      select.appendChild(h("option", { attrs: { value: mac } }, labelFor(ctx, mac, x.displayName)));
    }
    select.value = current.macAddress;
    select.disabled = current.id !== null;
    select.addEventListener("change", () => {
      current.macAddress = select.value;
      render();
    });
    const days = dayNames(ctx.tr.locale).map((day, i) => {
      const on = current.weekMask[i] === "1";
      const chip = h("button", { class: `btn btn-xs rounded-full ${on ? "btn-primary" : "btn-ghost border border-base-content/10"}`, attrs: { type: "button", "aria-pressed": String(on) } }, day);
      chip.addEventListener("click", () => {
        current.weekMask = current.weekMask.slice(0, i) + (on ? "0" : "1") + current.weekMask.slice(i + 1);
        render();
      });
      return chip;
    });
    const timeSelect = (value: string, onPick: (v: string) => void, skipMidnight: boolean): HTMLSelectElement => {
      const el = h("select", { class: "select select-sm" }, ...QUARTER_TIMES.filter((q) => !(skipMidnight && q === "00:00")).map((q) => h("option", { attrs: { value: q } }, q)));
      el.value = value;
      el.addEventListener("change", () => {
        onPick(el.value);
        render();
      });
      return el;
    };
    const input: TimeRuleInput = { macAddress: current.macAddress, name: owner?.name ?? hostName(ctx, current.macAddress, true), weekMask: current.weekMask, startTime: current.startTime, endTime: current.endTime, enabled: current.enabled };
    let problem: string | null = !owner && (!ctx.store.state.topology || !ctx.store.state.accessGuard) ? ctx.words.schedule.missing : null;
    if (current.macAddress) {
      try {
        normalizeTimeRuleInput(input);
        const clashes = findTimeRuleConflicts(rules, input, current.id ?? undefined);
        if (clashes.length > 0) problem = t("conflict", { list: clashes.map((r) => `${formatWeekMask(r.weekMask, ctx.tr.locale)} ${ruleRange(r)}`).join(t("conflict_separator")) });
      } catch (err) {
        problem = describe(ctx, err);
      }
    }
    const save = h("button", { class: "btn btn-warning btn-sm rounded-lg", attrs: { type: "button" } }, t("save"));
    save.disabled = !current.macAddress || problem !== null;
    save.addEventListener("click", () =>
      runBusy(save, async () => {
        await sendRule(
          current.id === null ? { action: "create", rule: input, confirm: true } : { action: "update", id: current.id, rule: input, confirm: true },
          t("rule_save_title"),
          [t("rule_save_body", { name: labelFor(ctx, current.macAddress, input.name), days: formatWeekMask(input.weekMask, ctx.tr.locale), range: ruleRange(input), status: t(current.enabled ? "enabled" : "disabled") })],
          t("save"), current
        );
      })
    );
    const cancel = h("button", { class: "btn btn-ghost btn-sm rounded-lg", attrs: { type: "button" } }, ctx.t("common.cancel"));
    cancel.addEventListener("click", () => {
      draft = null;
      render();
    });
    return h(
      "fieldset",
      { class: "min-w-0 rounded-xl border border-base-content/10 p-3 space-y-3", attrs: current.saving ? { disabled: "" } : {} },
      h("label", { class: "block space-y-1" }, h("span", { class: "text-xs muted" }, t("device")), select),
      h("div", { class: "space-y-1" }, h("span", { class: "text-xs muted" }, t("days")), h("div", { class: "flex flex-wrap gap-1" }, ...days)),
      h(
        "div",
        { class: "flex items-end gap-2" },
        h("label", { class: "space-y-1" }, h("span", { class: "block text-xs muted" }, t("start")), timeSelect(current.startTime, (v) => (current.startTime = v), false)),
        h("label", { class: "space-y-1" }, h("span", { class: "block text-xs muted" }, t("end")), timeSelect(current.endTime, (v) => (current.endTime = v), true)),
        isOvernight(current.startTime, current.endTime) ? h("span", { class: "text-xs text-warning pb-2" }, t("overnight")) : null
      ),
      problem ? h("div", { class: "fs-notice", data: { tone: "pending" } }, icon("alert", "text-warning mt-0.5"), h("span", { class: "text-xs" }, problem)) : null,
      h("div", { class: "flex justify-end gap-2" }, cancel, save)
    );
  };

  // FengSui's own plans, from the daemon's records: reading them is never a login to the router
  let plans: AccessScheduleResponse["jobs"] | null = null;
  const readPlans = (): void => {
    const currentRouter = sameRouter(ctx);
    void ctx.api.accessSchedules().then((res) => {
      if (!shown || !currentRouter() || JSON.stringify(res.jobs) === JSON.stringify(plans)) return;
      plans = res.jobs;
      render();
    }, () => undefined);
  };
  /** The plans FengSui carries out, one line each. Ending one is done where they are made. */
  const plansBlock = (): HTMLElement | null => {
    if (!plans) return null;
    const w = ctx.words.schedule;
    const say = (key: keyof typeof w, params?: MessageParams): string => interpolate(ctx.tr.template(w, key, params), params);
    return h("div", { class: "space-y-1", data: { role: "plans" } },
      h("div", { class: "flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-semibold" }, say("saved"), h("span", { class: "fs-badge" }, texts(ctx)("by_fengsui")),
        plans.length ? h("span", { class: "ml-auto" }, scheduleButton(ctx, texts(ctx)("manage"))) : null),
      plans.length === 0 ? h("div", { class: "text-sm faint py-1" }, say("empty")) : h("ul", { class: "space-y-1" }, ...plans.map((job) => {
        const { timing, issue } = job;
        const when = "minutes" in timing ? say("duration", { n: timing.minutes }) : `${formatWeekMask(timing.weekMask, ctx.tr.locale)} · ${ruleRange(timing)}`;
        const status = issue ? `${say("review")} · ${say(issue)}` : say(job.ending ? "ending" : job.pending ? "pending" : job.applied ? "running" : "waiting");
        return h("li", { class: "flex items-center gap-2 text-sm", data: { plan: job.id } },
          h("div", { class: "min-w-0 flex-1" },
            h("div", { class: "font-medium truncate" }, labelFor(ctx, job.macAddress, job.name)),
            h("div", { class: "text-xs muted" }, `${say(timing.kind)} · ${when}`)),
          h("span", { class: issue ? "fs-badge text-warning" : "fs-badge" }, status));
      })));
  };

  /** Everything timed in one card: the plans FengSui carries out, and the windows the router enforces itself. */
  const schedulesSection = (): HTMLElement => {
    const t = texts(ctx);
    const ac = ctx.store.state.accessControl;
    const tr = ac?.timeRules;
    const section = h("section", { class: "space-y-3", data: { section: "schedules" } },
      h("div", { class: "flex flex-wrap items-center gap-x-2 gap-y-1" }, icon("history", "text-primary"), h("h4", { class: "font-semibold" }, ctx.t("topo.schedules")), h("span", { class: "ml-auto" }, scheduleButton(ctx, ctx.words.schedule.new_plan))),
      h("p", { class: "text-xs muted" }, t("timed_desc")),
      plansBlock());
    if (!canWrite(ctx.store.state.scheduler, "accessControl")) return section;
    const head = h("div", { class: "flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-semibold" }, t("rules_title"), helpMark(ctx, "time-rule"), h("span", { class: "fs-badge" }, t("by_router")),
      tr?.supported ? h("span", { class: "font-normal faint" }, t("rules_count", { count: tr.rules.length, max: tr.maxRules })) : null);
    const rules = h("div", { class: "space-y-2 border-t border-dashed border-base-content/10 pt-3", data: { role: "rules" } }, head);
    section.append(rules);
    if (!ac || !tr) {
      rules.append(h("div", { class: "text-sm muted" }, t("loading")));
      return section;
    }
    if (!tr.supported) {
      rules.append(h("div", { class: "text-sm muted" }, t(tr.knownAbsent ? "rules_unsupported" : "rules_unread")));
      return section;
    }
    const addBtn = h("button", { class: "btn btn-ghost btn-xs rounded-lg gap-1 ml-auto", attrs: { type: "button" } }, icon("plus"), t("add_rule"));
    addBtn.disabled = tr.rules.length >= tr.maxRules || draft !== null;
    addBtn.addEventListener("click", () => {
      draft = { id: null, macAddress: "", weekMask: "1111100", startTime: "07:00", endTime: "21:00", enabled: true };
      render();
    });
    head.appendChild(addBtn);
    const members = (rule: TimeRule) => rule.devices.map(d => labelFor(ctx, d.macAddress, d.name)).join(t("list_joiner"));
    const grouped = rulesByDevice(tr.rules.filter(r => r.devices.length === 1));
    for (const rule of tr.rules) if (rule.devices.length > 1) grouped.set("group-" + rule.id, [rule]);
    const groups = [...grouped].map(([mac, rules]) =>
      h(
        "div",
        { class: "py-2" },
        rules[0] && rules[0].devices.length > 1
          ? h("div", { class: "text-sm font-medium break-words" }, members(rules[0]), h("p", { class: "text-xs muted" }, ctx.words.accessErrors.SHARED_RULE))
          : h("div", { class: "text-sm font-medium" }, labelFor(ctx, mac, rules[0]?.devices[0]?.name ?? ""), deviceTag(mac)),
        h(
          "ul",
          { class: "mt-1 space-y-1" },
          ...rules.map((rule) => {
            const shared = rule.devices.length !== 1;
            const toggle = h("input", { class: "toggle toggle-xs toggle-primary", attrs: { type: "checkbox", role: "switch", "aria-label": t("enabled") } });
            toggle.checked = rule.enabled;
            toggle.addEventListener("change", () => {
              const enabled = toggle.checked;
              toggle.checked = !enabled;
              const device = rule.devices[0] ?? { macAddress: mac, name: "" };
              void sendRule(
                { action: "update", id: rule.id, rule: { macAddress: device.macAddress, name: device.name, weekMask: rule.weekMask, startTime: rule.startTime, endTime: rule.endTime, enabled }, confirm: true },
                t("rule_toggle_title", { action: t(enabled ? "rule_enable" : "rule_disable") }),
                [`${labelFor(ctx, mac, device.name)} · ${formatWeekMask(rule.weekMask, ctx.tr.locale)} ${ruleRange(rule)}`],
                t(enabled ? "rule_enable" : "rule_disable")
              );
            });
            const edit = h("button", { class: "btn btn-ghost btn-xs btn-square rounded-lg", attrs: { type: "button", "aria-label": t("edit") } }, icon("pencil"));
            edit.addEventListener("click", () => {
              draft = { id: rule.id, macAddress: normalizeMac(rule.devices[0]?.macAddress ?? "") ?? "", weekMask: rule.weekMask, startTime: rule.startTime, endTime: rule.endTime, enabled: rule.enabled };
              render();
            });
            const del = h("button", { class: "btn btn-ghost btn-xs btn-square rounded-lg text-error", attrs: { type: "button", "aria-label": t("delete") } }, icon("trash"));
            del.addEventListener("click", () =>
              runBusy(del, async () => {
                await sendRule({ action: "delete", id: rule.id, confirm: true }, t("rule_delete_title"), [`${members(rule)} · ${formatWeekMask(rule.weekMask, ctx.tr.locale)} ${ruleRange(rule)}`], t("delete"));
              })
            );
            return h(
              "li",
              { class: `flex items-center gap-2 text-sm ${rule.enabled ? "" : "opacity-60"}` },
              shared ? null : toggle,
              h("span", { class: "num" }, ruleRange(rule)),
              h("span", { class: "muted" }, formatWeekMask(rule.weekMask, ctx.tr.locale)),
              rule.enabled ? null : h("span", { class: "fs-badge" }, t("disabled")),
              h("span", { class: "ml-auto flex" }, shared ? null : edit, del)
            );
          })
        )
      )
    );
    rules.append(
      h("p", { class: "text-xs muted" }, t("rules_desc")),
      ruleEditor(tr.rules) ?? "",
      groups.length === 0 && !draft ? h("div", { class: "text-sm faint py-2" }, t("rules_empty")) : h("div", { class: "space-y-1" }, ...groups)
    );
    return section;
  };

  const render = (): void => {
    // Drop a draft before drawing a different table, including after a router switch.
    // A new focus key prevents mount from copying an old focused input back into it.
    const ac = ctx.store.state.accessControl;
    const switched = previous?.routerRevision !== ac?.routerRevision;
    if (switched || previous?.firewallMacFilter?.revision !== ac?.firewallMacFilter?.revision) internet = newEditor();
    if (switched || previous?.wifiMacFilter.revision !== ac?.wifiMacFilter.revision) wifi = newEditor();
    if (switched || previous?.timeRules.revision !== ac?.timeRules.revision) draft = null;
    previous = ac;
    const { accessGuard, topology } = ctx.store.state;
    drawn = { accessControl: ac, accessGuard, topology };
    // Drawn anew inside the drawer's one scrolling box: its reader stays where they had scrolled to
    const scroller = host.closest<HTMLElement>("[data-scroll]");
    const scrolledTo = scroller?.scrollTop ?? 0;
    mount(
      host,
      // One read of all the lists is in the drawer's head. They are told apart once a write has read one of them back by itself
      ctx.store.state.accessControl?.readAtMs ? readTimes(ctx) : null,
      recentChanges(ctx),
      firewallSection(),
      canWrite(ctx.store.state.scheduler, "accessControl") && !ctx.store.state.accessControl?.wifiUnavailable ? wifiSection() : null,
      schedulesSection()
    );
    if (scroller && scrolledTo > 0) scroller.scrollTop = scrolledTo;
  };

  ctx.store.subscribe(["accessControl", "topology"], () => {
    if (!shown) return;
    const { accessControl: lists, accessGuard, topology } = ctx.store.state;
    // The same lists and devices read again (the drawer reads the lists every quarter of a minute): what is drawn stays as it is, with whatever is open or being filled in
    const same = (now: object | null, then: object | null): boolean => now === then || (now !== null && then !== null && sameReading(now, then, ["capturedAtIso", "capturedAtMs"]));
    if (drawn?.accessControl && same(lists, drawn.accessControl) && same(topology, drawn.topology) && same(accessGuard, drawn.accessGuard)) return;
    render();
  });
  ctx.privacy.onChange(() => {
    if (shown) render();
  });
  ctx.tr.onChange(() => {
    if (shown) render();
  });
  // A plan is made and ended in its dialog; one that runs out does so by itself, a quarter of a minute at most before it shows here
  byId<HTMLDialogElement>("scheduleDialog").addEventListener("close", () => {
    if (shown) readPlans();
  });
  return {
    show: () => {
      if (shown) return;
      shown = true;
      render();
      // A scan can invalidate the last table before the next slow sweep.
      // Refresh once when shown instead of re-reading the empty cache.
      if (!ctx.store.state.accessControl) void refresh();
      readPlans();
    },
    // `keep`: another group of the drawer is shown for now, and what was being chosen here is still here on the way back
    hide: (keep = false) => {
      if (!keep) {
        wifi = newEditor();
        internet = newEditor();
        draft = null;
        historyOpen = false;
      }
      if (!shown) return;
      shown = false;
      drawn = null;
      host.replaceChildren();
    },
    // What is offered changed (a write turned off or on elsewhere)
    redraw: () => {
      if (shown) render();
    },
    // The lists and the plans, for the drawer's one read button and its read every quarter of a minute
    refresh: (quiet = false) => {
      readPlans();
      return refresh(quiet);
    },
  };
}
