import type { AntennaModeName, BandLockRequest, RedialStatus, RouterSettingsSnapshot, SchedulerStatusSnapshot, SettingWrite } from "../../../src/api-contract.ts";
import type { WatchedSetting } from "../../../src/write-effect.ts";
import { H168_383_LTE_BANDS, H168_383_NR_BANDS, bandsToHexMask } from "../../../src/rf-bounds.ts";
import { VERIFIED_FIRMWARE } from "../../../src/firmware.ts";
import { ApiError } from "../core/api.ts";
import type { DriverFamily } from "../../../src/router-family.ts";
import type { SecuritySwitch, WriteFeature } from "../../../src/features.ts";
import type { LanSection } from "../../../src/lan-settings.ts";
import { cellularOpen } from "../core/cellular-view.ts";
import { writing } from "../core/endpoints.ts";
import { BLOCK_TEXT, type ControlsBlock, type EffectNote, type RedialSeen, activatesUnseen, agedRedial, controlsBlock, firewallActivation, mobileDataUnsure, redialNote, redialSeen, settingWriteNote, shownRedial } from "../core/controls-block.ts";
import { canWrite, experimentalWrites, firewallEditor, locksGuarded, reportVerified, unavailableSection, unconfirmedSwitch, unconfirmedWrite, unlockTextKeys, unverifiedModel } from "../core/device-access-view.ts";
import { lazyLoad, loaded } from "../core/feedback.ts";
import { AUTO_READ_MS, FILTER_SWITCH, FRESH_READ_MS, LAN_ASKED, ROUTER_GROUPS, sameReading } from "../core/router-groups.ts";
import { bandText, cellLockEffect, driverFamilyOf, lockScopeText, locksNrBands, parseBandText } from "../core/lock-form.ts";
import { formatClock } from "../core/format.ts";
import { revealButton } from "./sensitive.ts";
import { bandLabel } from "../core/rf.ts";
import { lockRollbackNote, selfHealRows } from "../core/self-heal-view.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";
import { settingsReply } from "./access-result.ts";
import { sameRouter, type AppContext, type RouterGroup, type RouterTarget } from "./context.ts";
import { tellNotRead } from "./not-read.ts";
import { type Child, byId, fieldError, h, holdsUnsavedWork, icon, modalBackdrop, mount } from "./dom.ts";
import { describeLock } from "../core/status-view.ts";
import { noteReboot, submitLock } from "./progress.ts";
import { scheduleButton } from "./schedule-button.ts";
import { runBusy } from "./widgets.ts";
import type { HelpTopicId } from "../core/help.ts";
import { withHelp } from "./help.ts";

type FirewallKey = keyof RouterSettingsSnapshot["firewall"];

const FIREWALL_SWITCHES: ReadonlyArray<[FirewallKey, MessageKey, HelpTopicId]> = [
  ["mainSwitch", "ctl.firewall", "firewall"],
  ["ipFilterSwitch", "ctl.fw_ip", "firewall"],
  ["wanPortPingSwitch", "ctl.fw_ping", "wan-ping"],
  ["macFilterSwitch", "ctl.fw_mac", "fw-mac"],
  ["urlFilterSwitch", "ctl.fw_url", "firewall"],
];

interface FirewallConfirmCopy {
  onTitle: MessageKey;
  onBody: MessageKey;
  offTitle: MessageKey;
  offBody: MessageKey;
}

const FIREWALL_CONFIRM: Readonly<Record<FirewallKey, FirewallConfirmCopy>> = {
  mainSwitch: {
    onTitle: "ctl.fw_main_on_title",
    onBody: "ctl.fw_main_on_body",
    offTitle: "ctl.fw_main_off_title",
    offBody: "ctl.fw_main_off_body",
  },
  ipFilterSwitch: {
    onTitle: "ctl.fw_ip_on_title",
    onBody: "ctl.fw_ip_on_body",
    offTitle: "ctl.fw_ip_off_title",
    offBody: "ctl.fw_ip_off_body",
  },
  wanPortPingSwitch: {
    onTitle: "ctl.fw_ping_on_title",
    onBody: "ctl.fw_ping_on_body",
    offTitle: "ctl.fw_ping_off_title",
    offBody: "ctl.fw_ping_off_body",
  },
  macFilterSwitch: {
    onTitle: "ctl.fw_mac_on_title",
    onBody: "ctl.fw_mac_on_body",
    offTitle: "ctl.fw_mac_off_title",
    offBody: "ctl.fw_mac_off_body",
  },
  urlFilterSwitch: {
    onTitle: "ctl.fw_url_on_title",
    onBody: "ctl.fw_url_on_body",
    offTitle: "ctl.fw_url_off_title",
    offBody: "ctl.fw_url_off_body",
  },
};

const ANTENNA_MODES: ReadonlyArray<[AntennaModeName, MessageKey]> = [
  ["auto", "ctl.antenna_auto"],
  ["internal", "ctl.antenna_internal"],
  ["external", "ctl.antenna_external"],
];

const ANTENNA_CONFIRM: Readonly<Record<AntennaModeName, { title: MessageKey; body: MessageKey }>> = {
  auto: {
    title: "ctl.antenna_auto_title",
    body: "ctl.antenna_auto_body",
  },
  internal: {
    title: "ctl.antenna_internal_title",
    body: "ctl.antenna_internal_body",
  },
  external: {
    title: "ctl.antenna_external_title",
    body: "ctl.antenna_external_body",
  },
  hybrid: {
    title: "ctl.antenna_hybrid_title",
    body: "ctl.antenna_hybrid_body",
  },
};

/** A router of another brand may also use both at once (the H168-383 has the three above). */
const DRIVER_ANTENNA_MODES: ReadonlyArray<[AntennaModeName, MessageKey]> = [...ANTENNA_MODES, ["hybrid", "ctl.antenna_hybrid"]];

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

function section(title: Child, ...children: Child[]): HTMLElement {
  return h("section", { class: "space-y-2.5" }, h("h4", { class: "fs-card-title text-[0.9rem]" }, title), ...children);
}

/** How each group of the router's settings shows in the tabs (the groups and their LAN panels are in core/router-groups.ts). */
const GROUP_FACE: Readonly<Record<RouterGroup, { icon: string; label: MessageKey }>> = {
  cellular: { icon: "signal", label: "rs.cellular" },
  wifi: { icon: "wifi", label: "rs.wifi" },
  devices: { icon: "network", label: "rs.devices" },
  firewall: { icon: "shield", label: "rs.firewall" },
  lan: { icon: "ethernet", label: "rs.lan" },
  system: { icon: "cpu", label: "rs.system" },
};
/** From this width the settings dock beside the dashboard, which stays live; under it they are a sheet over it. */
const DOCK_QUERY = "(min-width: 80rem)";

/**
 * A confirm button that names what it does to which switch ("Turn on UPnP"), not a bare "On". In
 * Chinese a Latin name is set off by a space, as elsewhere in the console.
 */
function switchAction(ctx: AppContext, next: boolean, name: string): string {
  return ctx.t(next ? "ctl.turn_on" : "ctl.turn_off", { name: ctx.tr.locale === "zh-CN" && /^[A-Za-z0-9]/.test(name) ? ` ${name}` : name });
}

/** Right-hand drawer with every router write the contract offers, each confirmed and re-validated server-side. */
export function mountControls(ctx: AppContext): { open(target?: RouterTarget): void } {
  const dialog = byId<HTMLDialogElement>("controlsDialog");
  let group: RouterGroup = "cellular";
  /** Docked beside the dashboard, not a sheet over it. */
  let docked = false;
  /** The connection the settings were opened on. */
  let openedEpoch = 0;
  let openedAt = 0;
  /** The settings are read unasked once per opening at most. */
  let settingsAsked = false;
  /** What the drawer was last drawn for (the writes open, the panels offered): a change draws it again. */
  let shownShape = "";
  const shape = (): string => {
    const { scheduler } = ctx.store.state;
    return JSON.stringify([unverifiedModel(scheduler), experimentalWrites(scheduler), scheduler?.device?.lanSections ?? [], canWrite(scheduler, "accessControl"), canWrite(scheduler, "firewallMacFilter"), driverFamilyOf(scheduler)]);
  };
  // One element each for good: each LAN panel has a card whose head is drawn with the drawer and whose body
  // draws itself, and the access panel draws itself in its own
  type LanCard = { card: HTMLElement; head: HTMLElement; body: HTMLElement };
  const lanCards = new Map<LanSection, LanCard>();
  const lanCard = (key: LanSection): LanCard => {
    let made = lanCards.get(key);
    if (!made) {
      const head = h("div", { class: "space-y-2" });
      const body = h("div", { class: "space-y-3" });
      made = { card: h("section", { class: "space-y-2.5", data: { allowWhenBlocked: "", section: key } }, head, body), head, body };
      lanCards.set(key, made);
    }
    return made;
  };
  const lanViews = new Map<LanSection, { dispose(): void; redraw(): void; read(): Promise<void>; refresh(): Promise<void> }>();
  const dropLan = (): void => {
    for (const view of lanViews.values()) view.dispose();
    lanViews.clear();
    listReadAt.clear();
    lanReadMs.clear();
  };
  /** The firewall switches as last drawn: a list that is not in force offers the one that is off. */
  const fwToggles = new Map<FirewallKey, HTMLInputElement>();
  // A firewall switch written here is read back in its own session, so it is newer than a list read before it:
  // the list is then judged by the switches, without a login to read it again and without losing an unsaved edit
  let switched = 0;
  const listReadAt = new Map<LanSection, number>();
  const filterSwitch = (key: LanSection): "ipFilterSwitch" | "urlFilterSwitch" | null => (key === "ipFilter" || key === "domainFilter" ? FILTER_SWITCH[key] : null);
  const listActive = (key: LanSection): boolean | undefined => {
    const own = filterSwitch(key);
    const fw = ctx.store.state.settings?.firewall;
    return own && fw && switched > (listReadAt.get(key) ?? switched) ? fw.mainSwitch && fw[own] : undefined;
  };
  const listOff = (key: LanSection): HTMLElement | undefined => {
    const own = filterSwitch(key);
    const fw = ctx.store.state.settings?.firewall;
    const off = own && fw ? ([["mainSwitch", "ctl.firewall"], [own, own === "ipFilterSwitch" ? "ctl.fw_ip" : "ctl.fw_url"]] as const).filter(([k]) => !fw[k]) : [];
    if (off.length === 0) return undefined;
    const can = canWrite(ctx.store.state.scheduler, "securitySwitches");
    return h("div", { class: "fs-notice", data: { tone: "pending", role: "list-off" } }, icon("alert", "text-warning mt-0.5"),
      h("div", { class: "min-w-0 space-y-1.5" },
        h("p", { class: "text-xs" }, ctx.t("lan.offBecause", { list: off.map(([, label]) => ctx.t(label)).join(ctx.t("lan.offJoin")) })),
        can ? h("div", { class: "flex flex-wrap gap-1.5" }, ...off.map(([k, label]) =>
          h("button", { class: "btn btn-xs rounded-lg", attrs: { type: "button" }, data: { enable: k }, on: { click: () => fwToggles.get(k)?.click() } }, switchAction(ctx, true, ctx.t(label))))) : null));
  };
  const accessHost = h("div", { class: "space-y-3", data: { allowWhenBlocked: "", section: "access" } });
  const notLoaded = (err: unknown): HTMLElement => h("p", { class: "text-sm text-warning", attrs: { role: "status" } }, ctx.describeError(err));
  let access: { show(): void; hide(keep?: boolean): void; redraw(): void; refresh(quiet?: boolean): Promise<void> } | null = null;
  // Not kept when it fails: showing the group again loads it again
  const loadAccess = lazyLoad(() => ctx.panel(import("./access.ts")).then((m) => m.mountAccessPanel(ctx, accessHost)), (err) => accessHost.replaceChildren(notLoaded(err)));
  /** The LAN panels of a group, among those this router offers. */
  const lanOf = (id: RouterGroup): LanSection[] => {
    const offered = ctx.store.state.scheduler?.device?.lanSections ?? [];
    return (ROUTER_GROUPS.find((g) => g.id === id)?.lan ?? []).filter((key) => offered.includes(key));
  };
  let turn = 0;
  /** Whether a button's target is still about this connection. */
  const current = (target?: RouterTarget): boolean => target?.routerEpoch === undefined || target.routerEpoch === ctx.store.state.routerEpoch;
  /**
   * Draw what the group borrows from the other panels. Each LAN panel of the group is read once when the
   * group is first shown (a login each, one after another in the daemon's queue), but for the log, which
   * waits to be asked for. While the drawer is open a panel stays as it was left: what is staged in it is
   * still there after a look at another group, and the read every quarter of a minute brings it up to date.
   */
  const embed = (target?: RouterTarget): void => {
    const now = ++turn;
    const here = group;
    if (here === "devices" && accessHost.isConnected) {
      if (access) access.show();
      else
        void loadAccess().then(
          (view) => {
            access = view;
            if (dialog.open && group === "devices" && accessHost.isConnected) view.show();
          },
          () => undefined
        );
    } else access?.hide(true);
    // A panel the router no longer offers goes with its card
    const offered = ctx.store.state.scheduler?.device?.lanSections ?? [];
    for (const [key, view] of lanViews) {
      if (offered.includes(key)) continue;
      view.dispose();
      lanViews.delete(key);
      listReadAt.delete(key);
      lanReadMs.delete(key);
    }
    const host = current(target) ? target?.host : undefined;
    const shownHere = lanOf(here).filter((key) => lanCard(key).card.isConnected);
    // The panel a device's button asks for starts over for that device. The others stay as they are
    const sections = shownHere.filter((key) => !lanViews.has(key) || (host !== undefined && target?.lan === key));
    const land = (): void => {
      if (target?.lan && shownHere.includes(target.lan)) lanCard(target.lan).card.scrollIntoView({ block: "start" });
    };
    // A panel that waits to be asked for, asked for by a button elsewhere on the page
    if (target?.lan && LAN_ASKED.has(target.lan) && !sections.includes(target.lan) && !lanReadMs.has(target.lan)) void lanViews.get(target.lan)?.read();
    if (sections.length === 0) {
      land();
      return;
    }
    void loaded(import("./lan.ts")).then(
      (m) => {
        if (now !== turn || !dialog.open) return;
        for (const key of sections) {
          lanViews.get(key)?.dispose();
          lanReadMs.delete(key);
          lanViews.set(key, m.mountLan(ctx, lanCard(key).body, {
            section: key,
            read: !LAN_ASKED.has(key) || target?.lan === key,
            ...(host ? { host } : {}),
            ...(filterSwitch(key) ? { active: () => listActive(key), inactive: () => listOff(key) } : {}),
            onRead: () => {
              listReadAt.set(key, switched);
              lanReadMs.set(key, ctx.now());
              if (reading === 0) stamp();
            },
            onGone: () => dialog.close(),
          }));
        }
        land();
      },
      (err: unknown) => {
        for (const key of sections) lanCard(key).body.replaceChildren(notLoaded(err));
      }
    );
  };
  const select = (next: RouterGroup, target?: RouterTarget): void => {
    // The tab it is on already: nothing to show again
    if (next === group && !target?.lan && !target?.host) return;
    group = next;
    render(true);
    const scroller = dialog.querySelector<HTMLElement>("[data-scroll]");
    if (scroller) scroller.scrollTop = 0;
    embed(target);
  };
  /** The block the drawer was last drawn under: a poll that changes it draws the drawer again. */
  let shownBlock: ControlsBlock | null = null;
  const lteSelected = new Set<number>(H168_383_LTE_BANDS);
  const nrSelected = new Set<number>(H168_383_NR_BANDS);
  /** An experimental band lock (a model nobody verified): LTE only, among the bands the router advertises. */
  const genericSelected = new Set<number>();
  /** A band lock on another brand's router: the bands as typed (kept across re-renders). */
  const typedBands = { lte: "", nr: "" };

  const currentLock = (details: boolean): HTMLElement => {
    const { lockState, lockVerification } = ctx.store.state;
    return h("p", { class: "text-xs muted", data: { currentLock: details ? "details" : "summary" } },
      ctx.t("ctl.current", { summary: describeLock(ctx, lockState) }),
      details && lockVerification?.status === "drift" ? h("span", { class: "text-warning" }, ` · ${lockVerification.issues.join("; ")}`) : null);
  };

  // The lock the ticks were last taken from, and the ticks as they were then: docked, the lock can change
  // elsewhere on the page (the banner's unlock, a cell lock from the neighbours card) while the drawer is open
  let syncedLock = "";
  let syncedChoice = "";
  const lockKey = (): string => {
    const lock = ctx.store.state.lockState;
    return JSON.stringify(lock ? [lock.mode, lock.lteBands, lock.nrBands] : null);
  };
  /** What the drawer says of the lock: the lock FengSui applied, and what the router shows against it. */
  const lockShown = (): string => {
    const { lockState, lockVerification: check } = ctx.store.state;
    return describeLock(ctx, lockState) + (check?.status === "drift" ? check.issues.join() : "");
  };
  /** When this page last read the lock from the router, by its own clock. A poll's reading over the event stream does not bring what the lock is judged by. */
  let lockSeenMs = 0;
  /** Before a lock or an unlock: the lock as the router has it now, unless this page has just read it. */
  const lockCurrent = async (button: HTMLButtonElement): Promise<boolean> => {
    if (ctx.now() - lockSeenMs < FRESH_READ_MS) return true;
    const shown = lockShown();
    const before = ctx.store.state;
    button.disabled = true;
    try {
      // The daemon answers with the reading it had when it could not read: no lock is judged by that one
      const read = await ctx.api.refreshTelemetry();
      if (!read.fresh) {
        tellNotRead(ctx, read.schedulerStatus);
        return false;
      }
      ctx.store.syncLocks(before, await ctx.api.telemetry());
      lockSeenMs = ctx.now();
    } catch (err) {
      fail(err);
      return false;
    } finally {
      if (button.isConnected) button.disabled = false;
    }
    if (lockShown() === shown) return true;
    ctx.toast(ctx.t("ctl.changed_since"), "warning");
    return false;
  };
  // In band order: a band unticked and ticked again is the choice it was
  const inOrder = (bands: Set<number>): number[] => [...bands].sort((a, b) => a - b);
  const choiceKey = (): string => JSON.stringify([inOrder(lteSelected), inOrder(nrSelected), inOrder(genericSelected), typedBands.lte, typedBands.nr]);
  const syncSelectionFromLock = (): void => {
    const lock = ctx.store.state.lockState;
    lteSelected.clear();
    nrSelected.clear();
    for (const b of !lock || lock.lteBands === "all" ? H168_383_LTE_BANDS : lock.lteBands) lteSelected.add(b);
    for (const b of !lock || lock.nrBands.length === 0 ? H168_383_NR_BANDS : lock.nrBands) nrSelected.add(b);
    const advertised = ctx.store.state.scheduler?.device.lteBands ?? [];
    const locked = lock && lock.lteBands !== "all" ? lock.lteBands.filter((b) => advertised.includes(b)) : [];
    genericSelected.clear();
    for (const b of locked.length > 0 ? locked : advertised) genericSelected.add(b);
    typedBands.lte = bandText(lock && lock.mode !== "unlocked" && lock.lteBands !== "all" ? lock.lteBands : null);
    typedBands.nr = bandText(lock && lock.mode !== "unlocked" ? lock.nrBands : null);
    syncedLock = lockKey();
    syncedChoice = choiceKey();
  };
  // Bands ticked or typed and not applied yet are only here, and the drawer starts from the lock again each time it opens
  holdsUnsavedWork(() => dialog.open && choiceKey() !== syncedChoice);

  // What self-healing will do next: updated in place, because the "scheduler" topic it comes with is
  // polled every 10 s and a full render would reset a half-typed DMZ address
  const selfHealList = h("div");
  const renderSelfHeal = (): void => {
    const { selfHeal, scheduler, telemetry } = ctx.store.state;
    const guarded = locksGuarded(scheduler) && experimentalWrites(scheduler).some(f => f === "bandLock" || f === "cellLock");
    selfHealList.replaceChildren(
      ...selfHealRows(selfHeal, ctx.t, (ms) => formatClock(ms, false), telemetry, guarded).map((row) =>
        h(
          "div",
          { class: "flex items-start justify-between gap-3 py-1.5 border-b border-dashed border-base-content/10" },
          h("span", { class: "text-sm shrink-0" }, row.label),
          h("span", { class: `text-xs text-right ${row.tone === "pending" ? "text-warning" : row.tone === "muted" ? "faint" : "muted"}` }, row.value)
        )
      )
    );
  };

  /** An effect note as text, with the date where the reading is not today's. */
  const effectText = (note: EffectNote): string =>
    ctx.t(note.key, note.atMs === undefined ? undefined : { time: formatClock(note.atMs, new Date(note.atMs).toDateString() !== new Date(ctx.now()).toDateString()) });
  const effectClass = (note: EffectNote): string => `text-[0.6875rem] ${note.tone === "ok" ? "text-success" : "text-warning"}`;

  /** The reply to the redial asked for here, until the polls carry it. */
  let redialAnswer: { redial: RedialStatus; routerEpoch: number } | null = null;
  // One element for good: it follows the polls without the drawer being drawn again
  const redialLine = h("p", { attrs: { role: "status" }, data: { role: "redial" } });
  let seenRedial: RedialSeen | null = null;
  /** The redial to speak of, aged by this page's clock: with no poll getting through, no telemetry comes to end the watch. */
  const currentRedial = (): RedialStatus | null => {
    const { telemetry, routerEpoch } = ctx.store.state;
    const redial = shownRedial(telemetry, redialAnswer?.routerEpoch === routerEpoch ? redialAnswer.redial : null);
    if (!redial) return null;
    seenRedial = redialSeen(redial, seenRedial, ctx.now());
    return agedRedial(redial, seenRedial, ctx.now());
  };
  const renderRedial = (): void => {
    const redial = currentRedial();
    const note = redial && redialNote(redial);
    const text = note
      ? [note.selfHeal ? ctx.t("ctl.redial_self_heal") : "", effectText(note), note.link ? effectText(note.link) : ""].filter(Boolean).join(ctx.tr.locale === "zh-CN" ? "" : " ")
      : "";
    redialLine.className = note ? effectClass(note) : "hidden";
    // The same words again would be read out again
    if (redialLine.textContent !== text) redialLine.textContent = text;
  };
  const sendRedial = async (): Promise<void> => {
    const { routerEpoch } = ctx.store.state;
    try {
      const { redial } = await ctx.api.reconnect();
      redialAnswer = redial ? { redial, routerEpoch } : null;
      renderRedial();
    } catch (err) {
      fail(err);
    }
  };

  /**
   * How a read of the settings went. `kept`: the daemon could not read just then (someone on the router's
   * own page, a pause) and answered with the settings it had, or this page did not take the answer.
   */
  type SettingsRead = { state: "read" } | { state: "kept"; status: SchedulerStatusSnapshot } | { state: "failed"; error: unknown };
  /** Read the settings now: one login. */
  let settingsRead: Promise<SettingsRead> | null = null;
  /** When this page last had the settings from the router, by its own clock: the daemon's may differ. */
  let settingsSeenMs = 0;
  const readSettings = (): Promise<SettingsRead> =>
    // Asked for twice at once (the drawer's button, a check before a change): one login
    (settingsRead ??= (async (): Promise<SettingsRead> => {
      try {
        const acceptRead = settingsReply(ctx, true);
        const res = await ctx.api.refreshSettings();
        await acceptRead(res.settings, undefined, res.schedulerStatus);
        // The same read may have come over the event stream as another object
        if (!res.fresh || !res.settings || ctx.store.state.settings?.capturedAtMs !== res.settings.capturedAtMs) return { state: "kept", status: res.schedulerStatus };
        settingsSeenMs = ctx.now();
        return { state: "read" };
      } catch (error) {
        return { state: "failed", error };
      } finally {
        settingsRead = null;
      }
    })());
  /** A read its owner asked for says so when it fails. One nobody asked for says nothing: the time in the head stays where it was. */
  const readSettingsAloud = async (): Promise<void> => {
    const read = await readSettings();
    if (read.state === "failed") fail(read.error);
  };
  const readSettingsOn = (button: HTMLButtonElement): void => runBusy(button, readSettingsAloud);
  /**
   * The settings read once more, for a change about to be made. False when they differ from what was on
   * screen (which shows the new ones by then) or could not be read: its owner is told which.
   */
  const settingsCurrent = async (): Promise<boolean> => {
    const before = ctx.store.state.settings;
    const read = await readSettings();
    const after = ctx.store.state.settings;
    if (read.state === "failed") {
      fail(read.error);
      return false;
    }
    if (read.state === "kept" || !before || !after) {
      tellNotRead(ctx, read.state === "kept" ? read.status : undefined);
      return false;
    }
    if (sameReading(after, before, ["capturedAtIso", "capturedAtMs", "writes"])) return true;
    ctx.toast(ctx.t("ctl.changed_since"), "warning");
    return false;
  };
  /** The control whose check against the router has just passed: its handler goes straight on. */
  let cleared: string | null = null;
  /**
   * Before a change to something the settings read shows. Just read: `go` at once. Otherwise they are
   * read once more, which draws the drawer anew. When they are what was on screen, the change goes on
   * from the control as it is drawn now (`again`, given that control, with whatever `carry` took along of
   * what was typed beside it). When they differ, the drawer shows them, its owner is told to look again,
   * and nothing is changed.
   */
  const checkedFirst = <E extends HTMLInputElement | HTMLButtonElement>(key: string, el: E, go: () => void, again: (live: E) => void, back?: () => void, carry?: () => () => void): void => {
    if (cleared === key || !ctx.store.state.settings || ctx.now() - settingsSeenMs < FRESH_READ_MS) {
      cleared = null;
      go();
      return;
    }
    const restore = carry?.();
    el.disabled = true;
    void settingsCurrent().then((same) => {
      // Still on screen: nothing arrived to draw the drawer anew
      if (el.isConnected) el.disabled = false;
      const live = dialog.querySelector<E>(`[data-setting="${key}"]`);
      if (!same || !live || live.disabled) return back?.();
      restore?.();
      cleared = key;
      again(live);
      cleared = null;
    });
  };

  /** The reads the drawer's one button has in flight. */
  let reading = 0;
  /** When each group was last read, or asked to be, by this page's clock. */
  const groupAskedMs = new Map<RouterGroup, number>();
  /** A read nobody asked for is still on its way: the next one waits for it, however long the daemon's queue is. */
  let readingQuietly = false;
  /** When each LAN panel was last read, by this page's clock. */
  const lanReadMs = new Map<LanSection, number>();
  /** Whether the group on screen has cards of the settings read. */
  let showsSettings = false;
  /** The settings the drawer was last drawn from. */
  let drawnSettings: RouterSettingsSnapshot | null = null;
  /** The oldest read among what the group shows, or null with nothing read. */
  const groupReadAt = (): number | null => {
    const times: Array<number | null | undefined> = lanOf(group).filter((key) => lanViews.has(key) && (!LAN_ASKED.has(key) || lanReadMs.has(key))).map((key) => lanReadMs.get(key));
    if (showsSettings) times.push(ctx.store.state.settings?.capturedAtMs);
    if (group === "cellular") times.push(cellularView?.readAt());
    if (group === "devices") times.push(ctx.store.state.accessControl?.capturedAtMs);
    const read = times.filter((at): at is number => typeof at === "number");
    return read.length ? Math.min(...read) : null;
  };
  /** The line in the head: when what the group shows was last read. */
  const stampText = (): string => {
    const at = groupReadAt();
    return reading > 0 ? ctx.t("ctl.reading") : at === null ? ctx.t("ctl.settings_waiting") : ctx.t("ctl.settings_captured", { time: new Date(at).toTimeString().slice(0, 8) });
  };
  const stamp = (): void => {
    const line = dialog.querySelector<HTMLElement>('[data-role="group-read"]');
    if (line) line.textContent = stampText();
  };
  /**
   * Read again everything the group on screen shows: a login for each part, one after another in the
   * daemon's queue. Asked for by the button, the drawer shows that it is reading. `quiet` is the read every
   * quarter of a minute: nothing is drawn anew unless the router shows something else, so what is being
   * typed stays, and a read that fails says nothing.
   */
  const readGroup = (quiet = false): void => {
    if (reading > 0 || (quiet && readingQuietly)) return;
    groupAskedMs.set(group, ctx.now());
    const jobs: Array<Promise<unknown>> = [];
    // Unasked, what was read a moment ago (as the drawer opened, by a change just made) is not read again
    if (showsSettings && !(quiet && ctx.now() - settingsSeenMs < FRESH_READ_MS)) jobs.push(quiet ? readSettings() : readSettingsAloud());
    if (group === "cellular" && cellularView) jobs.push(quiet ? cellularView.refresh() : cellularView.read());
    if (group === "devices" && access) jobs.push(access.refresh(quiet));
    for (const key of lanOf(group)) {
      const view = lanViews.get(key);
      if (!view) continue;
      if (!quiet) jobs.push(view.read());
      // The log stays as it was read: it is read again when asked
      else if (!LAN_ASKED.has(key)) jobs.push(view.refresh());
    }
    if (jobs.length === 0) return;
    if (quiet) {
      readingQuietly = true;
      void Promise.allSettled(jobs).then(() => {
        readingQuietly = false;
        stamp();
      });
      return;
    }
    reading = jobs.length;
    render();
    void Promise.allSettled(jobs).then(() => {
      reading = 0;
      if (dialog.open) render();
    });
  };
  ctx.onTick(() => {
    // Open and looked at, nothing being read, confirmed or written, the router within reach
    if (!dialog.open || reading > 0 || readingQuietly || shownBlock || writing() || ctx.now() - (groupAskedMs.get(group) ?? 0) < AUTO_READ_MS) return;
    if (document.querySelector("dialog[open]:not(#controlsDialog)")) return;
    readGroup(true);
  });

  /** Under a control: what the readings since say of its last write, and a read to settle it where one can. */
  const writeStatus = (setting: WatchedSetting): HTMLElement | null => {
    const record = ctx.store.state.settings?.writes?.find((w) => w.setting === setting);
    if (!record) return null;
    const note = settingWriteNote(record);
    let check: HTMLElement | null = null;
    if (note.check) {
      const button = h("button", { class: "btn btn-ghost btn-xs rounded-lg gap-1", attrs: { type: "button", title: ctx.t("ctl.write_check_hint") }, data: { allowWhenBlocked: "", action: "check-write" } }, icon("refresh"), ctx.t("ctl.write_check"));
      button.addEventListener("click", () => readSettingsOn(button));
      check = h("div", { class: "flex items-center gap-2" }, button, h("span", { class: "text-[0.6875rem] faint" }, ctx.t("ctl.write_check_hint")));
    }
    return h(
      "div",
      { class: "space-y-1", attrs: { role: "status" }, data: { write: setting, state: record.state } },
      h("p", { class: effectClass(note) }, effectText(note)),
      note.otherSession ? h("p", { class: "text-[0.6875rem] faint" }, ctx.t("ctl.write_other_session")) : null,
      check
    );
  };

  /**
   * Send a write whose "OK" promises nothing. The switch goes back to the last value read from the
   * router (drawn again here where no new settings came to do it), and the record of what was
   * asked for goes with the settings.
   */
  const submitSetting = async (send: () => Promise<ReadonlyArray<SettingWrite>>): Promise<void> => {
    const before = ctx.store.state;
    const writes = await send();
    ctx.store.noteSettingWrites(before, writes);
    if (dialog.open && ctx.store.state.settings === before.settings) render();
  };

  /**
   * A security write is read back in a second session: a 502 may mean the write applied but the
   * read-back failed (contract §2.4), so ask for a re-read instead of claiming failure.
   */
  const fail = (err: unknown, mayHaveApplied = false): void => {
    if (mayHaveApplied && err instanceof ApiError && err.kind === "upstream") {
      ctx.toast(ctx.t("ctl.write_partial"), "warning");
      return;
    }
    ctx.toast(ctx.describeError(err), "error");
  };

  const bandGrid = (rat: "LTE" | "NR", bands: ReadonlyArray<number>, selected: Set<number>, onChange: () => void): HTMLElement =>
    h(
      "div",
      { class: "grid grid-cols-4 sm:grid-cols-5 gap-1.5" },
      ...bands.map((band) => {
        const box = h("input", { class: "checkbox checkbox-xs checkbox-primary", attrs: { type: "checkbox" } });
        box.checked = selected.has(band);
        box.addEventListener("change", () => {
          if (box.checked) selected.add(band);
          else selected.delete(band);
          onChange();
        });
        return h("label", { class: "flex items-center gap-1.5 rounded-lg px-2 py-1 bg-base-content/[0.04] cursor-pointer num text-xs" }, box, bandLabel(rat, band));
      })
    );

  const selection = (bands: ReadonlyArray<number>, selected: Set<number>): Array<number> | "all" | undefined => {
    if (selected.size === 0) return undefined;
    if (selected.size === bands.length) return "all";
    return bands.filter((b) => selected.has(b));
  };

  // The count is what a person reads; the router's hex mask stays in the tooltip for whoever checks it against the admin page
  const paintMask = (el: HTMLElement, bands: ReadonlyArray<number>, selected: Set<number>): HTMLElement => {
    el.textContent = selected.size === 0 ? ctx.t("ctl.mask_none") : ctx.t("ctl.band_count", { count: selected.size }) + (selected.size === bands.length ? ctx.t("ctl.all_bands_suffix") : "");
    if (selected.size === 0) el.removeAttribute("title");
    else el.title = ctx.t("ctl.mask", { mask: bandsToHexMask([...selected]) });
    return el;
  };
  const maskSpan = (bands: ReadonlyArray<number>, selected: Set<number>): HTMLElement => paintMask(h("span", { class: "num text-[0.6875rem] faint" }), bands, selected);

  const applyBands = (button: HTMLButtonElement): void => {
    const body: BandLockRequest = {};
    const lte = selection(H168_383_LTE_BANDS, lteSelected);
    const nr = selection(H168_383_NR_BANDS, nrSelected);
    if (lte !== undefined) body.lteBands = lte;
    if (nr !== undefined) body.nrBands = nr;
    if (lte === undefined && nr === undefined) {
      ctx.toast(ctx.t("ctl.nothing_selected"), "warning");
      return;
    }
    const describe = (rat: "LTE" | "NR", value: Array<number> | "all" | undefined): string =>
      value === undefined ? "" : value === "all" ? ctx.t("ctl.all_bands", { rat }) : value.map((b) => bandLabel(rat, b)).join("+");
    const summary = [describe("LTE", lte), describe("NR", nr)].filter(Boolean).join(" · ");
    // What it writes and what cannot be put back, and whether a lock that cuts the WAN is rolled back on its own: said before it is applied
    void lockCurrent(button)
      .then((same) => (same ? ctx.confirm({ title: ctx.t("ctl.lock_bands_title"), body: [ctx.t("ctl.lock_bands_body", { summary }), ...lockScopeText({ kind: "bands", ...body }, ctx.store.state, ctx.t), ...rollbackNotes()], confirmLabel: ctx.t("ctl.apply_bands"), tone: "warning" }) : false))
      .then((ok) => {
        if (!ok) return;
        runBusy(button, async () => {
          try {
            await submitLock(ctx, ctx.api.bandLock(body));
          } catch (err) {
            fail(err);
          }
        });
      });
  };

  // Numbers the switches' hints, for their ids
  let hints = 0;
  const toggle = (checked: boolean, disabled: boolean, onChange: (next: boolean, input: HTMLInputElement) => void): HTMLInputElement => {
    // A switch that takes effect at once, not a box ticked for later
    const input = h("input", { class: "toggle toggle-sm toggle-primary", attrs: { type: "checkbox", role: "switch" } });
    input.checked = checked;
    input.disabled = disabled;
    input.addEventListener("change", () => onChange(input.checked, input));
    return input;
  };

  const switchRow = (label: Child, control: HTMLElement, hint?: string): HTMLElement => {
    // Named by its words alone: the label also holds the "?" link and the hint, which would
    // otherwise be read into the switch's name ("UPnP Help: UPnP …"). The hint is its description
    // (read from a copy: the label itself still goes in the row)
    const words = h("span", null, label instanceof Node ? label.cloneNode(true) : label);
    for (const mark of words.querySelectorAll(".fs-help")) mark.remove();
    control.setAttribute("aria-label", words.textContent?.trim() ?? "");
    const hintEl = hint ? h("span", { class: "block text-[0.6875rem] faint", attrs: { id: `ctl-hint-${++hints}` } }, hint) : null;
    if (hintEl) control.setAttribute("aria-describedby", hintEl.id);
    return h(
      "label",
      { class: "flex items-center justify-between gap-3 py-1.5 border-b border-dashed border-base-content/10 cursor-pointer" },
      h("span", { class: "text-sm" }, label, hintEl),
      control
    );
  };

  /** Optimistic toggle: revert the switch when the router refuses. */
  const write = (input: HTMLInputElement, task: () => Promise<void>, mayHaveApplied = false): void => {
    input.disabled = true;
    const currentRouter = sameRouter(ctx);
    task()
      .catch((err: unknown) => {
        if (!currentRouter()) return;
        if (mayHaveApplied && err instanceof ApiError && err.kind === "upstream") {
          fail(err, true);
          const accept = settingsReply(ctx, true);
          void ctx.api
            .refreshSettings()
            .then(res => accept(res.settings, undefined, res.schedulerStatus))
            .catch(() => undefined);
          return;
        }
        input.checked = !input.checked;
        fail(err, mayHaveApplied);
      })
      .finally(() => {
        input.disabled = false;
      });
  };

  /**
   * The confirm dialog of an experimental write, on any model: its own text, then that it was never checked
   * on a real router, unless someone verified it on this model (an unlock: either lock).
   */
  // `untested`: part of a write a report verified that the report did not cover (a 5G band lock where only 4G was tested)
  const confirmExperimental = (features: ReadonlyArray<WriteFeature>, options: Parameters<AppContext["confirm"]>[0], untested = false): Promise<boolean> =>
    ctx.confirm(untested || unconfirmedWrite(ctx.store.state.scheduler, features) ? { ...options, body: [...options.body, ctx.t("ctl.experimental_note")] } : options);

  /** The same for one of the security switches, which are verified one by one. */
  const confirmSwitch = (name: SecuritySwitch, options: Parameters<AppContext["confirm"]>[0]): Promise<boolean> =>
    confirmExperimental([], options, unconfirmedSwitch(ctx.store.state.scheduler, name));

  /**
   * Mobile data off cuts the way back for an owner who reaches FengSui over it, so a word is typed
   * first, as for a reboot (which at least comes back on its own).
   */
  const mobileOffConfirm = (): Parameters<AppContext["confirm"]>[0] => ({
    title: ctx.t("ctl.mobile_off_title"),
    body: [ctx.t("ctl.mobile_off_body"), ctx.t("ctl.mobile_off_remote"), ctx.t("common.type_to_confirm", { word: ctx.t("ctl.mobile_off_word") })],
    confirmLabel: ctx.t("ctl.mobile_data_off"),
    tone: "error",
    typeToConfirm: ctx.t("ctl.mobile_off_word"),
  });

  const rollbackNotes = (): string[] => {
    const note = lockRollbackNote(ctx.store.state.selfHeal, ctx.t, ctx.store.state.telemetry, locksGuarded(ctx.store.state.scheduler));
    return note ? [note] : [];
  };

  /** A band field typed as text (`1, 3, 41`, `n78`, `all`): left empty, that kind stays as the router has it. */
  const bandField = (rat: "LTE" | "NR", key: "lte" | "nr", placeholder: string): HTMLElement => {
    const input = h("input", { class: "input input-sm rounded-lg w-full num", attrs: { type: "text", spellcheck: "false", autocomplete: "off", placeholder }, data: { bands: key } });
    input.value = typedBands[key];
    // The field's own error line, tied to it, so a screen reader hears why it is marked
    const error = h("p", { class: "text-xs text-error hidden", attrs: { id: `ctlBandsError-${key}`, "aria-live": "polite" } });
    input.addEventListener("input", () => {
      typedBands[key] = input.value;
      const bad = parseBandText(rat, input.value) === null;
      input.classList.toggle("input-error", bad);
      error.textContent = bad ? ctx.t("ctl.bands_invalid", { rat: rat === "LTE" ? "4G" : "5G" }) : "";
      error.classList.toggle("hidden", !bad);
      if (bad) {
        input.setAttribute("aria-invalid", "true");
        input.setAttribute("aria-describedby", error.id);
      } else {
        input.removeAttribute("aria-invalid");
        input.removeAttribute("aria-describedby");
      }
    });
    return h("label", { class: "block space-y-1" }, h("span", { class: "text-xs font-semibold" }, ctx.t(rat === "LTE" ? "ctl.lte_bands" : "ctl.nr_bands")), input, error);
  };

  /**
   * The band lock on another HiLink model: the LTE bands it advertises, and 5G bands typed where its
   * lock-freq has a 5G part (`nrOpen`). With the band lock off but the cell lock on, only the way back.
   */
  const experimentalBandSection = (bands: ReadonlyArray<number>, bandLockOpen: boolean, nrOpen: boolean): HTMLElement => {
    const current = currentLock(false);
    if (!bandLockOpen) return section(withHelp(ctx, ctx.t("ctl.band_lock"), "lock-band"), current, h("div", { class: "flex gap-2 justify-end" }, experimentalUnlockButton()));
    const mask = maskSpan(bands, genericSelected);
    const refreshMask = (): void => {
      paintMask(mask, bands, genericSelected);
    };
    const applyBtn = h("button", { class: "btn btn-warning btn-sm rounded-lg gap-1.5", attrs: { type: "button" } }, icon("lock"), ctx.t("ctl.apply_bands"));
    applyBtn.addEventListener("click", () => {
      const lte = selection(bands, genericSelected);
      const nr = nrOpen ? parseBandText("NR", typedBands.nr) : undefined;
      if (nr === null) {
        ctx.toast(ctx.t("ctl.bands_invalid", { rat: "5G" }), "warning");
        return;
      }
      if (lte === undefined && nr === undefined) {
        ctx.toast(ctx.t("ctl.nothing_selected"), "warning");
        return;
      }
      const describe = (rat: "LTE" | "NR", value: Array<number> | "all" | undefined): string =>
        value === undefined ? "" : value === "all" ? ctx.t("ctl.all_bands", { rat }) : value.map((b) => bandLabel(rat, b)).join("+");
      const summary = [describe("LTE", lte), describe("NR", nr)].filter(Boolean).join(" · ");
      const body: BandLockRequest = { ...(lte !== undefined ? { lteBands: lte } : {}), ...(nr !== undefined ? { nrBands: nr } : {}) };
      // No report covers a 5G band lock on another HiLink model yet
      void lockCurrent(applyBtn).then((same) => (same ? confirmExperimental(
        ["bandLock"],
        { title: ctx.t("ctl.lock_bands_title"), body: [ctx.t("ctl.lock_bands_body", { summary }), ...rollbackNotes()], confirmLabel: ctx.t("ctl.apply_bands"), tone: "warning" },
        nr !== undefined
      ) : false)).then((ok) => {
        if (!ok) return;
        runBusy(applyBtn, async () => {
          try {
            await submitLock(ctx, ctx.api.bandLock(body));
          } catch (err) {
            fail(err);
          }
        });
      });
    });
    const quickAll = (all: boolean): void => {
      genericSelected.clear();
      if (all) for (const b of bands) genericSelected.add(b);
      render();
    };
    return section(
      withHelp(ctx, ctx.t("ctl.band_lock"), "lock-band"),
      current,
      h(
        "div",
        { class: "flex items-center gap-2 text-xs font-semibold" },
        ctx.t("ctl.lte_bands"),
        mask,
        h(
          "span",
          { class: "ml-auto inline-flex gap-1" },
          h("button", { class: "btn btn-ghost btn-xs", attrs: { type: "button" }, on: { click: () => quickAll(true) } }, ctx.t("ctl.select_all")),
          h("button", { class: "btn btn-ghost btn-xs", attrs: { type: "button" }, on: { click: () => quickAll(false) } }, ctx.t("ctl.select_none"))
        )
      ),
      bandGrid("LTE", bands, genericSelected, refreshMask),
      nrOpen ? bandField("NR", "nr", "41, 78") : null,
      // A model with a 4G side of lock-freq but no 5G one still locks 4G cells: the note must not say it has none
      h(
        "p",
        { class: "text-[0.6875rem] faint" },
        ctx.t(nrOpen ? "dev.experimental_nr_typed" : (ctx.store.state.scheduler?.device.lockRats ?? []).includes("LTE") ? "dev.experimental_lte_bands" : "dev.experimental_lte_only")
      ),
      h("div", { class: "flex gap-2 justify-end" }, experimentalUnlockButton(), applyBtn)
    );
  };

  /** Describe the locks this interface can remove before asking for confirmation. */
  const experimentalUnlockButton = (): HTMLButtonElement => {
    const keys = unlockTextKeys(ctx.store.state.scheduler);
    const unlockBtn = h("button", { class: "btn btn-ghost btn-sm rounded-lg gap-1.5", attrs: { type: "button" } }, icon("unlock"), ctx.t(keys.label));
    unlockBtn.addEventListener("click", () => {
      // A router whose removed cell lock takes effect only later: said before the unlock
      const effect = cellLockEffect(driverFamilyOf(ctx.store.state.scheduler));
      const later = effect === "restart" ? [ctx.t("ctl.unlock_effect_restart")] : effect === "unlock-toggle" ? [ctx.t("ctl.unlock_effect_toggle")] : [];
      void lockCurrent(unlockBtn).then((same) => (same ? confirmExperimental(["bandLock", "cellLock"], { title: ctx.t(keys.title), body: [ctx.t(keys.body), ...later], confirmLabel: ctx.t(keys.label) }) : false)).then((ok) => {
        if (!ok) return;
        runBusy(unlockBtn, async () => {
          try {
            await submitLock(ctx, ctx.api.unlock());
            syncSelectionFromLock();
            render();
          } catch (err) {
            fail(err);
          }
        });
      });
    });
    return unlockBtn;
  };

  /**
   * Locks on another brand's router: its driver takes any 3GPP band, so the bands are typed, 5G ones
   * where the brand locks them; a field left empty keeps what the router has. With the cell lock
   * alone turned on there is no band to lock, only the way back.
   */
  const driverLockSection = (family: DriverFamily, bandLockOpen: boolean): HTMLElement => {
    const current = currentLock(false);
    if (!bandLockOpen) return section(withHelp(ctx, ctx.t("ctl.band_lock"), "lock-band"), current, h("div", { class: "flex gap-2 justify-end" }, experimentalUnlockButton()));
    const nrShown = locksNrBands(family);
    const applyBtn = h("button", { class: "btn btn-warning btn-sm rounded-lg gap-1.5", attrs: { type: "button" } }, icon("lock"), ctx.t("ctl.apply_bands"));
    applyBtn.addEventListener("click", () => {
      const lte = parseBandText("LTE", typedBands.lte);
      const nr = nrShown ? parseBandText("NR", typedBands.nr) : undefined;
      if (lte === null || nr === null) {
        ctx.toast(ctx.t("ctl.bands_invalid", { rat: lte === null ? "4G" : "5G" }), "warning");
        return;
      }
      if (lte === undefined && nr === undefined) {
        ctx.toast(ctx.t("ctl.bands_nothing"), "warning");
        return;
      }
      const describe = (rat: "LTE" | "NR", value: Array<number> | "all" | undefined): string =>
        value === undefined ? "" : value === "all" ? ctx.t("ctl.all_bands", { rat }) : value.map((b) => bandLabel(rat, b)).join("+");
      const summary = [describe("LTE", lte), describe("NR", nr)].filter(Boolean).join(" · ");
      const body: BandLockRequest = { ...(lte !== undefined ? { lteBands: lte } : {}), ...(nr !== undefined ? { nrBands: nr } : {}) };
      void lockCurrent(applyBtn).then((same) => (same ? confirmExperimental(["bandLock"], { title: ctx.t("ctl.lock_bands_title"), body: [ctx.t("ctl.lock_bands_body", { summary }), ...rollbackNotes()], confirmLabel: ctx.t("ctl.apply_bands"), tone: "warning" }) : false)).then((ok) => {
        if (!ok) return;
        runBusy(applyBtn, async () => {
          try {
            await submitLock(ctx, ctx.api.bandLock(body));
          } catch (err) {
            fail(err);
          }
        });
      });
    });
    return section(
      withHelp(ctx, ctx.t("ctl.band_lock"), "lock-band"),
      current,
      bandField("LTE", "lte", "1, 3, 41"),
      nrShown ? bandField("NR", "nr", "41, 78") : null,
      h("p", { class: "text-[0.6875rem] faint" }, ctx.t("ctl.bands_typed", { example: "1, 3, 41" })),
      h("div", { class: "flex gap-2 justify-end" }, experimentalUnlockButton(), applyBtn)
    );
  };

  /**
   * The antenna on a router of another brand, written with its own notes' codes. The mode is not read
   * here, so no button shows as the current one.
   */
  const experimentalAntennaSection = (): HTMLElement =>
    section(
      withHelp(ctx, ctx.t("ctl.antenna"), "antenna"),
      h(
        "div",
        { class: "join w-full" },
        ...DRIVER_ANTENNA_MODES.map(([mode, label]) => {
          const button = h("button", { class: "btn btn-sm join-item flex-1 btn-ghost", attrs: { type: "button" }, data: { antenna: mode } }, ctx.t(label));
          button.addEventListener("click", () => {
            const conf = ANTENNA_CONFIRM[mode];
            void confirmExperimental(["antenna"], { title: ctx.t(conf.title), body: [ctx.t(conf.body)], confirmLabel: ctx.t(label) }).then((ok) => {
              if (ok) runBusy(button, () => ctx.api.antenna(mode).then(() => undefined, fail));
            });
          });
          return button;
        })
      )
    );

  /** Mobile data on and off as two buttons, for where its state is not read, or not read back since the last change. */
  const mobileDataButtons = (): HTMLButtonElement[] => {
    const on = h("button", { class: "btn btn-ghost btn-sm rounded-lg gap-1.5", attrs: { type: "button" }, data: { action: "mobile-on" } }, icon("signal"), ctx.t("ctl.mobile_data_on"));
    const off = h("button", { class: "btn btn-ghost btn-sm rounded-lg gap-1.5", attrs: { type: "button" }, data: { action: "mobile-off" } }, icon("x"), ctx.t("ctl.mobile_data_off"));
    on.addEventListener("click", () => {
      void confirmExperimental(["mobileData"], { title: ctx.t("ctl.mobile_data_on"), body: [], confirmLabel: ctx.t("ctl.mobile_data_on") }).then((ok) => {
        if (ok) runBusy(on, () => submitSetting(async () => (await ctx.api.mobileData(true)).writes).catch(fail));
      });
    });
    off.addEventListener("click", () => {
      void confirmExperimental(["mobileData"], mobileOffConfirm()).then((ok) => {
        if (ok) runBusy(off, () => submitSetting(async () => (await ctx.api.mobileData(false)).writes).catch(fail));
      });
    });
    return [on, off];
  };

  /** Mobile data, redial and reboot on a model nobody verified: only those turned on. */
  const experimentalSystemSection = (open: ReadonlyArray<string>, title: string): HTMLElement => {
    const buttons: HTMLElement[] = [];
    if (open.includes("mobileData")) buttons.push(...mobileDataButtons());
    if (open.includes("reconnect")) {
      const redial = h("button", { class: "btn btn-ghost btn-sm rounded-lg gap-1.5", attrs: { type: "button" } }, icon("zap"), ctx.t("ctl.reconnect"));
      redial.addEventListener("click", () => {
        void confirmExperimental(["reconnect"], { title: ctx.t("ctl.reconnect_title"), body: [ctx.t("ctl.reconnect_body")], confirmLabel: ctx.t("ctl.reconnect"), tone: "warning" }).then((ok) => {
          if (ok) runBusy(redial, sendRedial);
        });
      });
      buttons.push(redial);
    }
    if (open.includes("reboot")) {
      const reboot = h("button", { class: "btn btn-error btn-outline btn-sm rounded-lg gap-1.5", attrs: { type: "button" } }, icon("power"), ctx.t("ctl.reboot"));
      reboot.addEventListener("click", () => {
        void confirmExperimental(["reboot"], {
          title: ctx.t("ctl.reboot_title"),
          body: [ctx.t("ctl.reboot_body")],
          confirmLabel: ctx.t("ctl.reboot"),
          tone: "error",
          typeToConfirm: ctx.t("ctl.reboot_word"),
        }).then((ok) => {
          if (ok) runBusy(reboot, () => ctx.api.reboot().then(noteReboot, fail));
        });
      });
      buttons.push(reboot);
    }
    return section(title, h("div", { class: "flex flex-wrap gap-2 justify-end" }, ...buttons), open.includes("mobileData") ? writeStatus("mobileDataEnabled") : null, open.includes("reconnect") ? redialLine : null);
  };

  // The cellular settings are a section of their own, loaded when a router has one of them open
  const cellularHost = h("section", { class: "space-y-1", data: { section: "cellular" } });
  // The router's own count of traffic, drawn by the same view: empty (and not shown) on a router without it
  const countersHost = h("section", { class: "space-y-1", data: { section: "counters" } });
  let cellularView: ReturnType<(typeof import("./cellular.ts"))["mountCellular"]> | null = null;
  // A section that did not load says so once, in its place; opening the drawer again tries again
  let cellularMissing = false;
  const cellularSection = (open: ReadonlyArray<WriteFeature>, opening: boolean): HTMLElement[] => {
    const settings = cellularOpen(open);
    if (settings.length === 0) return [];
    // Its first drawing reads the router: not for a group it is not in
    if (group !== "cellular") return [cellularHost, countersHost];
    if (opening) cellularMissing = false;
    if (cellularView) cellularView.render(settings);
    else if (!cellularMissing)
      void loaded(import("./cellular.ts")).then(
        (m) => {
          cellularView ??= m.mountCellular(ctx, cellularHost, countersHost, confirmExperimental);
          cellularView.render(settings);
        },
        (err: unknown) => {
          cellularMissing = true;
          cellularHost.replaceChildren(h("p", { class: "text-sm text-warning", attrs: { role: "status" }, data: { cellularMissing: "" } }, ctx.describeError(err)));
        }
      );
    return [cellularHost, countersHost];
  };

  const render = (opening = false): void => {
    const { settings, avoidance, scheduler } = ctx.store.state;
    const noSettings = settings === null;

    const lteMask = maskSpan(H168_383_LTE_BANDS, lteSelected);
    const nrMask = maskSpan(H168_383_NR_BANDS, nrSelected);
    const refreshMasks = (): void => {
      paintMask(lteMask, H168_383_LTE_BANDS, lteSelected);
      paintMask(nrMask, H168_383_NR_BANDS, nrSelected);
    };
    const quickSelect = (bands: ReadonlyArray<number>, selected: Set<number>, all: boolean): void => {
      selected.clear();
      if (all) for (const b of bands) selected.add(b);
      render();
    };
    const applyBtn = h("button", { class: "btn btn-warning btn-sm rounded-lg gap-1.5", attrs: { type: "button" } }, icon("lock"), ctx.t("ctl.apply_bands"));
    applyBtn.addEventListener("click", () => applyBands(applyBtn));
    const unlockBtn = h("button", { class: "btn btn-ghost btn-sm rounded-lg gap-1.5", attrs: { type: "button" } }, icon("unlock"), ctx.t("ctl.unlock_all"));
    unlockBtn.addEventListener("click", () => {
      void lockCurrent(unlockBtn).then((same) => (same ? ctx.confirm({ title: ctx.t("ctl.unlock_title"), body: [ctx.t("ctl.unlock_body"), ...lockScopeText({ kind: "unlock" }, ctx.store.state, ctx.t)], confirmLabel: ctx.t("ctl.unlock_all") }) : false)).then((ok) => {
        if (!ok) return;
        runBusy(unlockBtn, async () => {
          try {
            await submitLock(ctx, ctx.api.unlock());
            syncSelectionFromLock();
            render();
          } catch (err) {
            fail(err);
          }
        });
      });
    });
    const quick = (bands: ReadonlyArray<number>, selected: Set<number>): HTMLElement =>
      h(
        "span",
        { class: "ml-auto inline-flex gap-1" },
        h("button", { class: "btn btn-ghost btn-xs", attrs: { type: "button" }, on: { click: () => quickSelect(bands, selected, true) } }, ctx.t("ctl.select_all")),
        h("button", { class: "btn btn-ghost btn-xs", attrs: { type: "button" }, on: { click: () => quickSelect(bands, selected, false) } }, ctx.t("ctl.select_none"))
      );

    const bandSection = section(
      withHelp(ctx, ctx.t("ctl.band_lock"), "lock-band"),
      currentLock(true),
      h("div", { class: "flex items-center gap-2 text-xs font-semibold" }, ctx.t("ctl.lte_bands"), lteMask, quick(H168_383_LTE_BANDS, lteSelected)),
      bandGrid("LTE", H168_383_LTE_BANDS, lteSelected, refreshMasks),
      h("div", { class: "flex items-center gap-2 text-xs font-semibold pt-1" }, ctx.t("ctl.nr_bands"), nrMask, quick(H168_383_NR_BANDS, nrSelected)),
      bandGrid("NR", H168_383_NR_BANDS, nrSelected, refreshMasks),
      h("p", { class: "text-[0.6875rem] faint" }, ctx.t("ctl.band_hint")),
      h("p", { class: "text-[0.6875rem] faint" }, ctx.t("ctl.sa_note")),
      h("div", { class: "flex gap-2 justify-end" }, unlockBtn, applyBtn)
    );

    // A read: offered while writes are refused too
    const reply = settingsReply(ctx);
    // What a write answers with was read from the router after it
    const accept: typeof reply = async (snapshot, ...rest) => {
      await reply(snapshot, ...rest);
      if (snapshot && ctx.store.state.settings?.capturedAtMs === snapshot.capturedAtMs) settingsSeenMs = ctx.now();
    };

    // Whether antennas are plugged in is the H168-383's to say: another model's answer carries no such state
    const insertKnown = unverifiedModel(scheduler) === null;
    // Another model may lack one of the endpoints the settings read takes: say so, not that they are still to be read
    const settingsGone = noSettings ? unavailableSection(scheduler, "settings") : null;
    const settingsMissing = (): HTMLElement =>
      h("p", { class: "text-xs muted" }, settingsGone ? (settingsGone.code ? ctx.t("dev.unavailable_code", { code: settingsGone.code }) : ctx.t("dev.unavailable")) : ctx.t("ctl.settings_waiting"));
    /** A switch of the settings read: before its confirmation the settings are checked against the router once more. */
    const settingToggle = (key: string, checked: boolean, onChange: (next: boolean, input: HTMLInputElement) => void, carry?: () => () => void): HTMLInputElement => {
      const made = toggle(checked, noSettings, (next, input) =>
        checkedFirst(
          key,
          input,
          () => onChange(next, input),
          (live) => {
            live.checked = next;
            live.dispatchEvent(new Event("change"));
          },
          () => {
            input.checked = !next;
          },
          carry
        )
      );
      made.dataset["setting"] = key;
      return made;
    };
    const dmzInput = h("input", { class: "input input-sm rounded-lg num w-36", attrs: { type: "text", inputmode: "decimal", placeholder: "192.168.8.10", "aria-label": ctx.t("ctl.dmz_ip") } });
    dmzInput.value = settings?.dmzIpAddress ?? "";
    dmzInput.disabled = noSettings;
    dmzInput.dataset["setting"] = "dmzIp";
    // A wrong address is said beside the field, which keeps what was typed
    const dmzError = fieldError(dmzInput, "fs-dmz-error");
    dmzInput.addEventListener("input", () => dmzError.say(null));
    const dmzToggle = settingToggle("dmz", settings?.dmzEnabled ?? false, (next, input) => {
      const ip = dmzInput.value.trim();
      if (next && (!ip || !IPV4_RE.test(ip))) {
        input.checked = false;
        dmzError.say(ctx.t("ctl.dmz_invalid"));
        dmzInput.focus();
        return;
      }
      void confirmSwitch("dmz", {
          title: ctx.t(next ? "ctl.dmz_on_title" : "ctl.dmz_off_title"),
          body: [ctx.t(next ? "ctl.dmz_on_body" : "ctl.dmz_off_body", { ip })],
          confirmLabel: switchAction(ctx, next, ctx.t("ctl.dmz")),
          ...(next ? { tone: "warning" as const } : {}),
        })
        .then((ok) => {
          if (!ok) {
            input.checked = !next;
            return;
          }
          write(
            input,
            async () => {
              const res = await ctx.api.security({ expectedRouter: settings?.routerRevision, dmz: { enabled: next, ...(ip ? { ipAddress: ip } : {}) } });
              await accept(res.settings);
            },
            true
          );
        });
    }, () => {
      // The address typed goes with the switch into the drawer as the read draws it
      const typed = dmzInput.value;
      return () => {
        const field = dialog.querySelector<HTMLInputElement>('[data-setting="dmzIp"]');
        if (field) field.value = typed;
      };
    });
    dmzToggle.setAttribute("aria-label", ctx.t("ctl.dmz"));

    const editor = firewallEditor(ctx.store.state.scheduler);
    const macHint = editor === "disabled" ? "ctl.fw_mac_disabled" : editor === "local" ? "ctl.fw_mac_local" : "ctl.fw_mac_hint";
    // A card that shows the settings read: the drawer's head says when that was and reads again. A card says
    // only that there is nothing to show yet, or that this router has no such read
    const settingsCard = (title: Child, attrs: { section?: string }, ...children: Child[]): HTMLElement =>
      h(
        "section",
        { class: "space-y-2.5", data: { reads: "settings", ...attrs } },
        title === null ? null : h("h4", { class: "fs-card-title text-[0.9rem] flex flex-wrap items-center gap-x-2 gap-y-1" }, title),
        noSettings ? h("div", { data: { role: "settings-read" } }, settingsMissing()) : null,
        ...children
      );
    const upnpSection = settingsCard(
      null,
      { section: "upnp" },
      switchRow(
        withHelp(ctx, ctx.t("ctl.upnp"), "upnp"),
        settingToggle("upnp", settings?.upnpEnabled ?? false, (next, input) => {
          void confirmSwitch("upnp", {
              title: ctx.t(next ? "ctl.upnp_on_title" : "ctl.upnp_off_title"),
              body: [ctx.t(next ? "ctl.upnp_on_body" : "ctl.upnp_off_body")],
              confirmLabel: switchAction(ctx, next, ctx.t("ctl.upnp")),
              ...(next ? { tone: "warning" as const } : {}),
            })
            .then((ok) => {
              if (!ok) {
                input.checked = !next;
                return;
              }
              write(
                input,
                async () => {
                  const res = await ctx.api.security({ expectedRouter: settings?.routerRevision, upnpEnabled: next });
                  await accept(res.settings);
                },
                true
              );
            });
        })
      ),
      // On, with a list FengSui does not offer here: said, so that it does not pass for "no ports open"
      settings?.upnpEnabled && !scheduler?.device?.lanSections?.includes("upnpMappings") && (scheduler?.device?.model ? h("p", { class: "text-xs muted", data: { upnpUnlisted: "1" } }, ctx.t("lan.upnpUnlisted")) : null)
    );
    fwToggles.clear();
    const firewallToggle = (key: FirewallKey, label: MessageKey): HTMLInputElement => {
      const conf = FIREWALL_CONFIRM[key];
      const input = settingToggle(`firewall.${key}`, settings?.firewall[key] ?? false, (next, input) => {
        // Switching protection off weakens it; the firewall MAC list can cut devices off (even this host) when on
        const list = next && settings && (key === "mainSwitch" || key === "macFilterSwitch")
          ? firewallActivation(key, settings.firewall, ctx.store.state.accessControl, ctx.store.state.scheduler) : null;
        const tone = (!next && key !== "wanPortPingSwitch") || (next && key === "macFilterSwitch") || list?.note ? ("warning" as const) : undefined;
        void confirmSwitch("firewall", {
            title: ctx.t(next ? conf.onTitle : conf.offTitle),
            body: [ctx.t(next ? conf.onBody : conf.offBody), ...(next && settings && activatesUnseen(key, settings.firewall) ? [ctx.t("ctl.fw_unseen")] : []), ...(list?.note ? [ctx.t(list.note.key, { count: list.note.count })] : [])],
            confirmLabel: switchAction(ctx, next, ctx.t(label)),
            ...(tone ? { tone } : {}),
          })
          .then((ok) => {
            if (!ok) {
              input.checked = !next;
              return;
            }
            write(
              input,
              async () => {
                const res = await ctx.api.security({ expectedRouter: settings?.routerRevision, ...list?.reviewed, firewall: { [key]: next } });
                await accept(res.settings, key);
                // The lists judge themselves by the switches from here on, until they are read again
                switched++;
                for (const view of lanViews.values()) view.redraw();
              },
              true
            );
          });
      });
      input.setAttribute("aria-label", ctx.t(label));
      fwToggles.set(key, input);
      return input;
    };
    // A filter's switch stands in the head of its list's card. Where the router offers no such list, it stays with the others
    const filterLists = lanOf("firewall");
    const withList = (key: FirewallKey): boolean => (key === "ipFilterSwitch" && filterLists.includes("ipFilter")) || (key === "urlFilterSwitch" && filterLists.includes("domainFilter"));
    const firewallSection = settingsCard(
      ctx.t("ctl.security"),
      {},
      ...FIREWALL_SWITCHES.filter(([key]) => !withList(key)).map(([key, label, help]) =>
        // What the firewall MAC list does, and where it is edited (not the Wi-Fi list)
        switchRow(withHelp(ctx, ctx.t(label), help), firewallToggle(key, label), key === "macFilterSwitch" ? ctx.t(macHint) : undefined)),
      h("div", { class: "flex items-center gap-2 py-1.5 border-b border-dashed border-base-content/10" }, h("span", { class: "text-sm flex-1" }, withHelp(ctx, ctx.t("ctl.dmz"), "dmz")), dmzInput, dmzToggle),
      dmzError.node
    );

    const wifiSection = settingsCard(
      ctx.t("ctl.wifi7"),
      {},
      switchRow(
        withHelp(ctx, ctx.t("ctl.mlo"), "mlo"),
        settingToggle("mlo", settings?.wifi7.mloEnable ?? false, (next, input) => {
          void confirmExperimental(["wifi"], {
              title: ctx.t(next ? "ctl.mlo_on_title" : "ctl.mlo_off_title"),
              body: [ctx.t(next ? "ctl.mlo_on_body" : "ctl.mlo_off_body")],
              confirmLabel: switchAction(ctx, next, ctx.t("ctl.mlo")),
            })
            .then((ok) => {
              if (!ok) {
                input.checked = !next;
                return;
              }
              write(input, () => submitSetting(async () => (await ctx.api.wifi7({ mloEnable: next })).wifi7.writes));
            });
        })
      ),
      writeStatus("mloEnable"),
      switchRow(
        withHelp(ctx, ctx.t("ctl.dbho"), "dbho"),
        settingToggle("dbho", settings?.wifi7.dbhoEnable ?? false, (next, input) => {
          void confirmExperimental(["wifi"], {
              title: ctx.t(next ? "ctl.dbho_on_title" : "ctl.dbho_off_title"),
              body: [ctx.t(next ? "ctl.dbho_on_body" : "ctl.dbho_off_body")],
              confirmLabel: switchAction(ctx, next, ctx.t("ctl.dbho")),
            })
            .then((ok) => {
              if (!ok) {
                input.checked = !next;
                return;
              }
              write(input, () => submitSetting(async () => (await ctx.api.wifi7({ dbhoEnable: next })).wifi7.writes));
            });
        })
      ),
      writeStatus("dbhoEnable")
    );

    const antennaSection = settingsCard(
      withHelp(ctx, ctx.t("ctl.antenna"), "antenna"),
      {},
      h(
        "div",
        { class: "join w-full" },
        ...ANTENNA_MODES.map(([mode, label]) => {
          const button = h("button", { class: `btn btn-sm join-item flex-1 ${settings?.antenna.mode === mode ? "btn-primary" : "btn-ghost"}`, attrs: { type: "button", "aria-pressed": String(settings?.antenna.mode === mode) }, data: { setting: `antenna.${mode}` } }, ctx.t(label));
          button.disabled = noSettings;
          button.addEventListener("click", () => {
            // Not read back since the last change: the mode shown may no longer be the router's
            if (settings?.antenna.mode === mode && !settings.writes?.some((w) => w.setting === "antennaMode" && w.state === "unread")) return;
            checkedFirst(`antenna.${mode}`, button, askAntenna, (live) => live.click());
          });
          const askAntenna = (): void => {
            const a1 = insertKnown && Boolean(settings?.antenna.antenna1Inserted);
            const a2 = insertKnown && Boolean(settings?.antenna.antenna2Inserted);
            const tone =
              insertKnown && mode === "external" && !a1 && !a2
                ? ("warning" as const)
                : mode === "internal" && (a1 || a2)
                  ? ("warning" as const)
                  : undefined;
            const conf = ANTENNA_CONFIRM[mode];
            void confirmExperimental(["antenna"], {
                title: ctx.t(conf.title),
                body: [ctx.t(conf.body)],
                confirmLabel: ctx.t(label),
                ...(tone ? { tone } : {}),
              })
              .then((ok) => {
                if (!ok) return;
                runBusy(button, async () => {
                  try {
                    await submitSetting(async () => (await ctx.api.antenna(mode)).antenna.writes);
                  } catch (err) {
                    fail(err);
                  }
                });
              });
          };
          return button;
        })
      ),
      writeStatus("antennaMode"),
      // Set on the router's own page: none of the three buttons is the mode in use
      settings?.antenna.mode === "hybrid" ? h("p", { class: "text-xs muted" }, `${ctx.t("ctl.antenna")}: ${ctx.t("ctl.antenna_hybrid")}`) : null,
      settings && insertKnown
        ? h(
            "p",
            { class: "text-[0.6875rem] faint" },
            ctx.t("ctl.antenna_inserted", {
              a1: ctx.t(settings.antenna.antenna1Inserted ? "ctl.inserted" : "ctl.not_inserted"),
              a2: ctx.t(settings.antenna.antenna2Inserted ? "ctl.inserted" : "ctl.not_inserted"),
            })
          )
        : null
    );

    const reconnectBtn = h("button", { class: "btn btn-ghost btn-sm rounded-lg gap-1.5", attrs: { type: "button" } }, icon("zap"), ctx.t("ctl.reconnect"));
    reconnectBtn.addEventListener("click", () => {
      void ctx.confirm({ title: ctx.t("ctl.reconnect_title"), body: [ctx.t("ctl.reconnect_body")], confirmLabel: ctx.t("ctl.reconnect"), tone: "warning" }).then((ok) => {
        if (ok) runBusy(reconnectBtn, sendRedial);
      });
    });
    const rebootBtn = h("button", { class: "btn btn-error btn-outline btn-sm rounded-lg gap-1.5", attrs: { type: "button" } }, icon("power"), ctx.t("ctl.reboot"));
    rebootBtn.addEventListener("click", () => {
      void ctx
        .confirm({
          title: ctx.t("ctl.reboot_title"),
          body: [ctx.t("ctl.reboot_body")],
          confirmLabel: ctx.t("ctl.reboot"),
          tone: "error",
          typeToConfirm: ctx.t("ctl.reboot_word"),
        })
        .then((ok) => {
          if (ok) runBusy(rebootBtn, () => ctx.api.reboot().then(noteReboot, fail));
        });
    });

    const dataSection = settingsCard(
      ctx.t("rs.link"),
      {},
      // A switch would offer only the opposite of a reading that may no longer hold: both ways, so that turning it off never hides the way back
      mobileDataUnsure(settings)
        ? h("div", { class: "space-y-1.5", data: { role: "mobile-data-unsure" } }, h("p", { class: "text-sm" }, withHelp(ctx, ctx.t("ctl.mobile_data"), "mobile-data")), h("div", { class: "flex flex-wrap gap-2 justify-end" }, ...mobileDataButtons()))
        : switchRow(
            withHelp(ctx, ctx.t("ctl.mobile_data"), "mobile-data"),
            settingToggle("mobileData", settings?.mobileDataEnabled ?? true, (next, input) => {
              const run = (): void =>
                write(input, () => submitSetting(async () => (await ctx.api.mobileData(next)).writes));
              if (next) {
                run();
                return;
              }
              void ctx.confirm(mobileOffConfirm()).then((ok) => {
                if (ok) run();
                else input.checked = true;
              });
            })
          ),
      writeStatus("mobileDataEnabled"),
      h("div", { class: "flex flex-wrap gap-2 justify-end pt-1" }, reconnectBtn),
      redialLine
    );
    const powerSection = section(ctx.t("ctl.system"), h("div", { class: "flex flex-wrap gap-2 justify-end" }, rebootBtn));

    const block = controlsBlock(scheduler, avoidance);
    shownBlock = block;
    let blockNotice: HTMLElement | null = null;
    if (block) {
      // Paused by its owner: resumed from here, as from the banner
      const resume =
        block === "paused"
          ? h("button", { class: "btn btn-primary btn-xs rounded-lg gap-1 mt-2", attrs: { type: "button" }, data: { allowWhenBlocked: "", action: "resume-connection" } }, icon("refresh"), ctx.t("banner.paused_resume"))
          : null;
      resume?.addEventListener("click", () =>
        runBusy(resume, async () => {
          try {
            await ctx.api.resumeConnection();
            const { status } = await ctx.api.sessionStatus();
            ctx.store.update({ scheduler: status, avoidance: status.avoidance }, ["scheduler"]);
          } catch (err) {
            fail(err);
          }
        })
      );
      blockNotice = h("div", { class: "fs-notice", data: { tone: "danger", block } }, icon("alert", "text-error mt-0.5"), h("div", { class: "text-xs" }, h("span", null, ctx.t(BLOCK_TEXT[block])), resume ? h("div", null, resume) : null));
    }
    // A model FengSui was not verified on: say so instead of offering the H168-383's controls, and
    // offer the experimental writes open there (those FengSui implements for it, unless turned off)
    const lockedModel = unverifiedModel(scheduler);
    const open = experimentalWrites(scheduler);
    const otherBrand = driverFamilyOf(scheduler);
    const deviceBtn = h("button", { class: "btn btn-sm btn-primary rounded-lg gap-1.5", attrs: { type: "button" }, data: { action: "open-device", allowWhenBlocked: "" } }, icon("cpu"), ctx.t("dev.open_device"));
    deviceBtn.addEventListener("click", () => dialog.close());
    renderSelfHeal();
    renderRedial();
    // What FengSui does by itself, among what the router is told: marked as its own, last in the group, with the way to where it is set
    const ownSettings = h("button", { class: "btn btn-ghost btn-xs rounded-lg gap-1", attrs: { type: "button" }, data: { action: "open-general", allowWhenBlocked: "" } }, icon("settings"), ctx.t("nav.settings"));
    // Over a sheet the settings would be a dialog on a dialog: the sheet gives way, the dock stays beside them
    ownSettings.addEventListener("click", () => { if (!docked) dialog.close(); });
    const selfHealSection = h(
      "section",
      { class: "fs-rs-own space-y-2.5", data: { section: "self-heal" } },
      h("h4", { class: "fs-card-title text-[0.9rem] flex flex-wrap items-center gap-x-2 gap-y-1" }, withHelp(ctx, ctx.t("ctl.self_heal"), "self-heal"), h("span", { class: "fs-badge" }, ctx.t("rs.own")), h("span", { class: "ml-auto" }, ownSettings)),
      selfHealList,
      h("p", { class: "text-[0.6875rem] faint" }, ctx.t("heal.hint"))
    );
    // Said above every group: what this model is to FengSui
    const lead: HTMLElement[] = [];
    const parts: Record<RouterGroup, HTMLElement[]> = { cellular: [], wifi: [], devices: [], firewall: [], lan: [], system: [] };
    if (lockedModel === null) {
      // The verified model's own controls, and the cellular settings open on it
      parts.cellular.push(bandSection, dataSection, ...cellularSection(open, opening), antennaSection, selfHealSection);
      parts.wifi.push(wifiSection);
      parts.firewall.push(firewallSection);
      parts.lan.push(upnpSection);
      parts.system.push(powerSection);
    } else if (open.length === 0) {
      lead.push(
        h(
          "div",
          { class: "space-y-3" },
          h("div", { class: "fs-notice", data: { tone: "pending" } }, icon("lock", "mt-0.5"), h("span", { class: "text-sm" }, ctx.t("dev.no_writes_controls", { model: lockedModel, verified: [...new Set(VERIFIED_FIRMWARE.map((entry) => entry.model))].join(", ") }))),
          h("div", { class: "flex justify-end" }, deviceBtn)
        )
      );
      parts.cellular.push(selfHealSection);
    } else {
      lead.push(
        h(
          "div",
          { class: "space-y-3" },
          reportVerified(scheduler)
            ? h("div", { class: "fs-notice", data: { tone: "success" } }, icon("check", "text-success mt-0.5"), h("span", { class: "text-sm" }, ctx.t("dev.report_verified_controls", { model: lockedModel })))
            : h("div", { class: "fs-notice", data: { tone: "pending" } }, icon("alert", "text-warning mt-0.5"), h("span", { class: "text-sm" }, ctx.t("dev.experimental_controls", { model: lockedModel }))),
          h("div", { class: "flex justify-end" }, deviceBtn)
        )
      );
      // Another brand's driver locks what is typed; a HiLink model the LTE bands it advertises, and 5G bands where its lock-freq has a 5G part
      if (otherBrand !== null && (open.includes("bandLock") || open.includes("cellLock"))) parts.cellular.push(driverLockSection(otherBrand, open.includes("bandLock")));
      if (otherBrand === null && (open.includes("bandLock") || open.includes("cellLock")))
        parts.cellular.push(experimentalBandSection(scheduler?.device.lteBands ?? [], open.includes("bandLock"), (scheduler?.device.lockRats ?? []).includes("NR")));
      if (open.some((f) => f === "mobileData" || f === "reconnect")) parts.cellular.push(experimentalSystemSection(open.filter((f) => f !== "reboot"), ctx.t("rs.link")));
      parts.cellular.push(...cellularSection(open, opening));
      if (open.includes("antenna")) parts.cellular.push(otherBrand === null ? antennaSection : experimentalAntennaSection());
      parts.cellular.push(selfHealSection);
      // A HiLink model with the H168-383's switches gets the H168-383's sections, which read the settings it reports
      if (otherBrand === null && open.includes("wifi")) parts.wifi.push(wifiSection);
      if (otherBrand === null && open.includes("securitySwitches")) {
        parts.firewall.push(firewallSection);
        parts.lan.push(upnpSection);
      }
      if (open.includes("reboot")) parts.system.push(experimentalSystemSection(["reboot"], ctx.t("ctl.system")));
    }
    // What the devices card's own buttons open: the access panel, and with each group the LAN panels this router offers
    if (canWrite(scheduler, "accessControl") || canWrite(scheduler, "firewallMacFilter")) parts.devices.push(accessHost);
    // The access panel has the way to the plans. Where it is not offered (its writes turned off, another router), plans made earlier stay in reach
    else parts.devices.push(h("section", { class: "space-y-2.5", data: { section: "schedules" } }, scheduleButton(ctx)));
    for (const g of ROUTER_GROUPS) {
      for (const key of lanOf(g.id)) {
        const { card, head } = lanCard(key);
        const own = filterSwitch(key);
        // A filter list has its switch in its own head, where the firewall's switches are drawn at all
        const lead = own && parts.firewall.includes(firewallSection) ? firewallToggle(own, own === "ipFilterSwitch" ? "ctl.fw_ip" : "ctl.fw_url") : null;
        mount(head, h("h4", { class: "fs-card-title text-[0.9rem] flex flex-wrap items-center gap-x-2 gap-y-1" }, own ? withHelp(ctx, ctx.t(`lan.${key}`), "firewall") : ctx.t(`lan.${key}`), lead ? h("span", { class: "ml-auto inline-flex" }, lead) : null));
        parts[g.id].push(card);
      }
    }
    const available = ROUTER_GROUPS.filter((g) => parts[g.id].length > 0);
    const firstGroup = available[0];
    if (firstGroup && !available.some((g) => g.id === group)) {
      // The group asked for is not on this router: the first one it has, drawn as its own
      group = firstGroup.id;
      render(opening);
      return;
    }
    shownShape = shape();
    const nav = h(
      "nav",
      { class: "fs-rs-nav", attrs: { "aria-label": ctx.t("nav.controls") }, data: { keepScroll: "" } },
      ...available.map((g) =>
        h(
          "button",
          { class: g.id === group ? "is-active" : "", attrs: { type: "button", "aria-current": g.id === group ? "true" : "false" }, data: { group: g.id }, on: { click: () => select(g.id) } },
          icon(GROUP_FACE[g.id].icon),
          h("span", null, ctx.t(GROUP_FACE[g.id].label))
        )
      )
    );
    const model = scheduler?.device?.model;
    // The one read of the drawer: everything the group on screen shows, offered while writes are refused too
    const readAll = h("button", { class: "btn btn-ghost btn-sm rounded-lg gap-1", attrs: { type: "button" }, data: { action: "read-group" } },
      reading > 0 ? h("span", { class: "loading loading-spinner loading-xs" }) : icon("refresh"), ctx.t("ctl.read_group"));
    readAll.disabled = reading > 0;
    readAll.addEventListener("click", () => readGroup());
    // Addresses and names are in the lists of these groups: one switch shows or hides them all
    const masked = group === "devices" || lanOf(group).length > 0;
    showsSettings = (parts[group] ?? []).some((part) => part.dataset["reads"] === "settings");
    drawnSettings = ctx.store.state.settings;
    // A redraw (a poll, a write elsewhere) builds the drawer anew: keep the place its reader had scrolled to
    const scrolledTo = dialog.querySelector<HTMLElement>("[data-scroll]")?.scrollTop ?? 0;
    mount(
      dialog,
      h(
        "div",
        { class: docked ? "fs-dock-box" : "modal-box h-full max-h-dvh w-full sm:max-w-lg rounded-none sm:rounded-l-2xl p-0 flex flex-col" },
        h(
          "div",
          { class: "flex items-center gap-2 px-5 pt-4 pb-3" },
          icon("sliders", "text-primary text-lg"),
          h(
            "div",
            { class: "min-w-0" },
            h("div", { class: "flex items-center gap-2" }, h("h3", { class: "text-lg font-bold serif" }, ctx.t("nav.controls")), model ? h("span", { class: "fs-badge" }, model) : null),
            // One line for the whole group: when the oldest thing it shows was read
            h("p", { class: "text-[0.6875rem] faint", data: { role: "group-read" } }, stampText())
          ),
          h("span", { class: "ml-auto inline-flex items-center gap-1" }, masked ? h("span", { class: "inline-flex", data: { role: "eye" } }, revealButton(ctx, "topology")) : null, readAll),
          h("form", { attrs: { method: "dialog" } }, h("button", { class: "btn btn-ghost btn-sm btn-circle", attrs: { "aria-label": ctx.t("common.close") } }, icon("x", "text-base")))
        ),
        available.length > 1 ? nav : null,
        h(
          "div",
          { class: "fs-rs-body flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-3", data: { scroll: "controls", group } },
          blockNotice,
          ...lead,
          ...(parts[group] ?? [])
        )
      ),
      docked ? null : modalBackdrop(ctx.t("common.close"))
    );
    const scroller = dialog.querySelector<HTMLElement>("[data-scroll]");
    if (scroller && scrolledTo > 0) scroller.scrollTop = scrolledTo;

    // A scan after a pause may have retired the previous connection's
    // switches. Read them once on demand, never on a background redraw.
    // On a narrow phone the tabs scroll sideways: the one entered is in view
    if (opening) dialog.querySelector(".fs-rs-nav .is-active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    // Unasked, the settings are read once per opening, in a group that shows them
    if (opening && !block && noSettings && !settingsGone && !settingsAsked && showsSettings) {
      settingsAsked = true;
      void readSettingsAloud();
    }
    // A write the daemon would refuse is not offered: no confirmation gone through for nothing
    if (block) {
      for (const el of dialog.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("[data-scroll] button, [data-scroll] input, [data-scroll] select, [data-scroll] textarea")) {
        if (!el.closest("[data-allow-when-blocked]")) el.disabled = true;
      }
    }
  };

  // Not on "scheduler": its 10 s poll would reset a half-typed DMZ address
  /** Docked, the settings can outlast a change of router, which they would then read unasked: they close and say why. */
  const routerGone = (): boolean => {
    if (!docked || !dialog.open || ctx.store.state.routerEpoch === openedEpoch) return false;
    ctx.toast(ctx.t("rs.switched"), "warning");
    dialog.close();
    return true;
  };
  ctx.store.subscribe(["settings"], () => {
    if (!dialog.open || routerGone()) return;
    const next = ctx.store.state.settings;
    // A read that shows what the drawer shows already leaves it as it is: what is being typed stays, and only the time in the head moves
    if (next && drawnSettings && sameReading(next, drawnSettings, ["capturedAtIso", "capturedAtMs"])) stamp();
    else render();
  });
  // A background verification must not replace the field being edited.
  ctx.store.subscribe(["locks"], () => {
    if (!dialog.open) return;
    // Locked or unlocked elsewhere with nothing ticked here since: the ticks follow, so that applying them cannot send the old lock's bands
    if (lockKey() !== syncedLock && choiceKey() === syncedChoice) {
      syncSelectionFromLock();
      if (group === "cellular") {
        render();
        return;
      }
    }
    const label = dialog.querySelector<HTMLElement>("[data-current-lock]");
    label?.replaceWith(currentLock(label.dataset["currentLock"] === "details"));
  });
  ctx.store.subscribe(["scheduler", "telemetry"], () => {
    // Its time on this page starts when it arrives, not when the drawer is opened
    currentRedial();
    if (!dialog.open || routerGone()) return;
    // A block that starts or ends turns the controls off or on again, and a write turned off or on elsewhere changes what is offered; otherwise only the self-heal rows change
    const { scheduler, avoidance } = ctx.store.state;
    const reshaped = shape() !== shownShape;
    if (controlsBlock(scheduler, avoidance) !== shownBlock || reshaped) {
      render();
      if (!reshaped) return;
      // What is offered changed: the cards that came with it get their panels, and those that stay say what they may do now
      embed();
      for (const view of lanViews.values()) view.redraw();
      access?.redraw();
    } else {
      renderSelfHeal();
      renderRedial();
    }
  });
  ctx.tr.onChange(() => {
    if (dialog.open) render();
  });
  // The lists redraw themselves when names and addresses are shown or hidden: the one switch in the head follows, wherever it was pressed
  ctx.privacy.onChange(() => {
    const eye = dialog.querySelector<HTMLElement>('[data-role="eye"]');
    if (!eye) return;
    const focused = eye.contains(document.activeElement);
    const button = revealButton(ctx, "topology");
    eye.replaceChildren(button);
    if (focused) button.focus();
  });
  const wide = window.matchMedia(DOCK_QUERY);
  /** The header's button: lit while the settings are open, since docked they sit beside the page it is on. */
  const opener = byId("controlsBtn");
  /** The dock starts under the header, which stays whole above it. */
  const placeDock = (): void => {
    const bottom = document.querySelector<HTMLElement>(".fs-header")?.getBoundingClientRect().bottom ?? 0;
    document.documentElement.style.setProperty("--fs-dock-top", `${Math.max(0, Math.round(bottom))}px`);
  };
  const dashboard = byId("dashboardView");
  const onDashboard = (): boolean => !dashboard.hidden && !dashboard.classList.contains("hidden");
  /** Put the settings in the frame this width and view call for: docked beside the dashboard, or a sheet over the page. */
  const frame = (opening: boolean): void => {
    docked = wide.matches && onDashboard();
    dialog.className = docked ? "fs-dock" : "modal modal-end";
    render(opening);
    // Docked, the dashboard beside it stays live and in reach: the readings a lock is judged by are in view
    if (docked) dialog.show();
    else dialog.showModal();
    document.documentElement.classList.toggle("fs-docked", docked);
    opener.setAttribute("aria-expanded", "true");
    placeDock();
  };
  /** Whether what the last opening held has been let go. */
  let letGo = true;
  /** Closed: what was read, staged or half chosen in it goes. */
  const letGoOfOpening = (): void => {
    if (letGo) return;
    letGo = true;
    opener.setAttribute("aria-expanded", "false");
    turn++;
    dropLan();
    access?.hide();
  };
  const present = (target?: RouterTarget): void => {
    // The close event comes up to a frame after close(): opened again before it, the last opening is let go here
    letGoOfOpening();
    letGo = false;
    group = target?.group ?? "cellular";
    openedEpoch = ctx.store.state.routerEpoch;
    openedAt = ctx.now();
    settingsAsked = false;
    groupAskedMs.clear();
    syncSelectionFromLock();
    frame(true);
    embed(target);
  };
  /** Changing frames closes the dialog for a moment: what it shows stays as it is. */
  let reframing = false;
  dialog.addEventListener("close", () => {
    // Open again by the time its close is heard of: this is the new opening's, and nothing of it is taken away
    if (dialog.open) return;
    document.documentElement.classList.remove("fs-docked");
    if (reframing) return;
    letGoOfOpening();
  });
  // A dialog that is not modal has no Escape of its own. Taken on the window, after a term's help has had its Escape
  window.addEventListener("keydown", (event) => {
    if (!docked || !dialog.open || event.key !== "Escape" || event.defaultPrevented || event.isComposing || !(event.target instanceof Node) || !dialog.contains(event.target)) return;
    dialog.close();
  });
  const reframe = (): void => {
    // Under a confirmation it stays as it is: opened again as a sheet it would come out on top of the question
    if (!dialog.open || document.querySelectorAll("dialog:modal").length > (docked ? 0 : 1)) return;
    // The same settings in the other frame: nothing is read again and nothing typed is lost
    reframing = true;
    dialog.addEventListener(
      "close",
      () => {
        reframing = false;
        frame(false);
      },
      { once: true }
    );
    dialog.close();
  };
  wide.addEventListener("change", reframe);
  // A change of width that came under a confirmation is followed once the question is answered
  ctx.onTick(() => {
    if (dialog.open && docked !== (wide.matches && onDashboard())) reframe();
  });
  // Docked, the settings stand beside the dashboard: when another view takes the page they close, and open there as a sheet
  new MutationObserver(() => {
    if (dialog.open && docked && !onDashboard()) dialog.close();
  }).observe(dashboard, { attributes: true, attributeFilter: ["class", "hidden"] });
  window.addEventListener("resize", () => {
    if (dialog.open && docked) placeDock();
  });
  return {
    open: (target) => {
      // A device of a connection changed since the button was drawn
      if (!current(target)) ctx.toast(ctx.t("topo.switched"), "warning");
      else if (!dialog.open) present(target);
      // Docked and open already: a card's button goes to its group, the header's own closes it (a second click of a double one does not)
      else if (target) select(target.group, target);
      else if (ctx.now() - openedAt > 500) dialog.close();
    },
  };
}
