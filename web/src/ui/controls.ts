import type { AntennaModeName, BandLockRequest, RedialStatus, RouterSettingsSnapshot, SettingWrite } from "../../../src/api-contract.ts";
import type { WatchedSetting } from "../../../src/write-effect.ts";
import { H168_383_LTE_BANDS, H168_383_NR_BANDS, bandsToHexMask } from "../../../src/rf-bounds.ts";
import { VERIFIED_FIRMWARE } from "../../../src/firmware.ts";
import { ApiError } from "../core/api.ts";
import type { DriverFamily } from "../../../src/router-family.ts";
import type { WriteFeature } from "../../../src/features.ts";
import { cellularOpen } from "../core/cellular-view.ts";
import { type ControlsBlock, type EffectNote, type RedialSeen, activatesUnseen, agedRedial, controlsBlock, firewallActivation, mobileDataUnsure, redialNote, redialSeen, settingWriteNote, shownRedial } from "../core/controls-block.ts";
import { experimentalWrites, firewallEditor, locksGuarded, reportVerified, unavailableSection, unconfirmedWrite, unlockTextKeys, unverifiedModel } from "../core/device-access-view.ts";
import { loaded } from "../core/feedback.ts";
import { bandText, cellLockEffect, driverFamilyOf, lockScopeText, locksNrBands, parseBandText } from "../core/lock-form.ts";
import { formatAgo, formatClock } from "../core/format.ts";
import { bandLabel } from "../core/rf.ts";
import { lockRollbackNote, selfHealRows } from "../core/self-heal-view.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";
import { settingsReply } from "./access-result.ts";
import { sameRouter, type AppContext } from "./context.ts";
import { type Child, byId, fieldError, h, icon, modalBackdrop, mount } from "./dom.ts";
import { describeLock } from "../core/status-view.ts";
import { noteReboot, submitLock } from "./progress.ts";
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

/**
 * A confirm button that names what it does to which switch ("Turn on UPnP"), not a bare "On". In
 * Chinese a Latin name is set off by a space, as elsewhere in the console.
 */
function switchAction(ctx: AppContext, next: boolean, name: string): string {
  return ctx.t(next ? "ctl.turn_on" : "ctl.turn_off", { name: ctx.tr.locale === "zh-CN" && /^[A-Za-z0-9]/.test(name) ? ` ${name}` : name });
}

/** What the drawer says above its controls when the daemon would refuse every write. */
const BLOCK_TEXT: Record<ControlsBlock, MessageKey> = {
  breaker: "err.breaker",
  peer_standby: "err.peer_standby",
  paused: "ctl.blocked_paused",
  yielded: "err.yielded",
  unreachable: "ctl.blocked_unreachable",
};

/** Right-hand drawer with every router write the contract offers, each confirmed and re-validated server-side. */
export function mountControls(ctx: AppContext): { open(): void } {
  const dialog = byId<HTMLDialogElement>("controlsDialog");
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
  };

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

  /** Read the settings now, because its owner asked: one login. */
  const readSettingsOn = (button: HTMLButtonElement): void =>
    runBusy(button, async () => {
      try {
        const acceptRead = settingsReply(ctx, true);
        const res = await ctx.api.refreshSettings();
        await acceptRead(res.settings, undefined, res.schedulerStatus);
      } catch (err) {
        fail(err);
      }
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
    void ctx
      .confirm({ title: ctx.t("ctl.lock_bands_title"), body: [ctx.t("ctl.lock_bands_body", { summary }), ...lockScopeText({ kind: "bands", ...body }, ctx.store.state, ctx.t), ...rollbackNotes()], confirmLabel: ctx.t("ctl.apply_bands"), tone: "warning" })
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
      void confirmExperimental(
        ["bandLock"],
        { title: ctx.t("ctl.lock_bands_title"), body: [ctx.t("ctl.lock_bands_body", { summary }), ...rollbackNotes()], confirmLabel: ctx.t("ctl.apply_bands"), tone: "warning" },
        nr !== undefined
      ).then((ok) => {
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
      void confirmExperimental(["bandLock", "cellLock"], { title: ctx.t(keys.title), body: [ctx.t(keys.body), ...later], confirmLabel: ctx.t(keys.label) }).then((ok) => {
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
      void confirmExperimental(["bandLock"], { title: ctx.t("ctl.lock_bands_title"), body: [ctx.t("ctl.lock_bands_body", { summary }), ...rollbackNotes()], confirmLabel: ctx.t("ctl.apply_bands"), tone: "warning" }).then((ok) => {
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
  const experimentalSystemSection = (open: ReadonlyArray<string>): HTMLElement => {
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
    return section(ctx.t("ctl.system"), h("div", { class: "flex flex-wrap gap-2 justify-end" }, ...buttons), open.includes("mobileData") ? writeStatus("mobileDataEnabled") : null, open.includes("reconnect") ? redialLine : null);
  };

  // The cellular settings are a section of their own, loaded when a router has one of them open
  const cellularHost = h("section", { class: "space-y-1", data: { section: "cellular" } });
  let cellularView: ReturnType<(typeof import("./cellular.ts"))["mountCellular"]> | null = null;
  // A section that did not load says so once, in its place; opening the drawer again tries again
  let cellularMissing = false;
  const cellularSection = (open: ReadonlyArray<WriteFeature>, opening: boolean): HTMLElement[] => {
    const settings = cellularOpen(open);
    if (settings.length === 0) return [];
    if (opening) cellularMissing = false;
    if (cellularView) cellularView.render(settings);
    else if (!cellularMissing)
      void loaded(import("./cellular.ts")).then(
        (m) => {
          cellularView ??= m.mountCellular(ctx, cellularHost, confirmExperimental);
          cellularView.render(settings);
        },
        (err: unknown) => {
          cellularMissing = true;
          cellularHost.replaceChildren(h("p", { class: "text-sm text-warning", attrs: { role: "status" }, data: { cellularMissing: "" } }, ctx.describeError(err)));
        }
      );
    return [cellularHost];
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
      void ctx.confirm({ title: ctx.t("ctl.unlock_title"), body: [ctx.t("ctl.unlock_body"), ...lockScopeText({ kind: "unlock" }, ctx.store.state, ctx.t)], confirmLabel: ctx.t("ctl.unlock_all") }).then((ok) => {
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
    const accept = settingsReply(ctx);
    const readBtn = h("button", { class: "btn btn-ghost btn-xs rounded-lg gap-1", attrs: { type: "button" }, data: { allowWhenBlocked: "" } }, icon("refresh"), ctx.t("ctl.settings_read"));
    const readSettings = () => readSettingsOn(readBtn);
    readBtn.addEventListener("click", readSettings);

    // Whether antennas are plugged in is the H168-383's to say: another model's answer carries no such state
    const insertKnown = unverifiedModel(scheduler) === null;
    // Another model may lack one of the endpoints the settings read takes: say so, not that they are still to be read
    const settingsGone = noSettings ? unavailableSection(scheduler, "settings") : null;
    const settingsMissing = (): HTMLElement =>
      h("p", { class: "text-xs muted" }, settingsGone ? (settingsGone.code ? ctx.t("dev.unavailable_code", { code: settingsGone.code }) : ctx.t("dev.unavailable")) : ctx.t("ctl.settings_waiting"));
    const dmzInput = h("input", { class: "input input-sm rounded-lg num w-36", attrs: { type: "text", inputmode: "decimal", placeholder: "192.168.8.10", "aria-label": ctx.t("ctl.dmz_ip") } });
    dmzInput.value = settings?.dmzIpAddress ?? "";
    dmzInput.disabled = noSettings;
    // A wrong address is said beside the field, which keeps what was typed
    const dmzError = fieldError(dmzInput, "fs-dmz-error");
    dmzInput.addEventListener("input", () => dmzError.say(null));
    const dmzToggle = toggle(settings?.dmzEnabled ?? false, noSettings, (next, input) => {
      const ip = dmzInput.value.trim();
      if (next && (!ip || !IPV4_RE.test(ip))) {
        input.checked = false;
        dmzError.say(ctx.t("ctl.dmz_invalid"));
        dmzInput.focus();
        return;
      }
      void confirmExperimental(["securitySwitches"], {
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
    });
    dmzToggle.setAttribute("aria-label", ctx.t("ctl.dmz"));

    const upnpList = h("button", {
      class: "btn btn-sm btn-ghost rounded-lg", attrs: { type: "button" }, data: { action: "upnpMappings" },
    }, ctx.t("lan.upnpMappings"));
    upnpList.addEventListener("click", () => runBusy(upnpList, async () => {
      try { (await loaded(import("./lan.ts"))).openLan(ctx, "upnpMappings"); }
      catch (err) { fail(err); }
    }));
    const editor = firewallEditor(ctx.store.state.scheduler);
    const macHint = editor === "disabled" ? "ctl.fw_mac_disabled" : editor === "local" ? "ctl.fw_mac_local" : "ctl.fw_mac_hint";
    const securitySection = section(
      ctx.t("ctl.security"),
      noSettings
        ? settingsMissing()
        : h("p", { class: "text-[0.6875rem] faint" }, ctx.t("ctl.settings_captured", { ago: formatAgo(settings.capturedAtMs, ctx.now(), ctx.tr.locale) })),
      readBtn,
      switchRow(
        withHelp(ctx, ctx.t("ctl.upnp"), "upnp"),
        toggle(settings?.upnpEnabled ?? false, noSettings, (next, input) => {
          void confirmExperimental(["securitySwitches"], {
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
      settings?.upnpEnabled && (scheduler?.device?.lanSections?.includes("upnpMappings") ? upnpList : scheduler?.device?.model ? h("p", { class: "text-xs muted", data: { upnpUnlisted: "1" } }, ctx.t("lan.upnpUnlisted")) : null),
      h("div", { class: "flex items-center gap-2 py-1.5 border-b border-dashed border-base-content/10" }, h("span", { class: "text-sm flex-1" }, withHelp(ctx, ctx.t("ctl.dmz"), "dmz")), dmzInput, dmzToggle),
      dmzError.node,
      ...FIREWALL_SWITCHES.map(([key, label, help]) => {
        const conf = FIREWALL_CONFIRM[key];
        return switchRow(
          withHelp(ctx, ctx.t(label), help),
          toggle(settings?.firewall[key] ?? false, noSettings, (next, input) => {
            // Switching protection off weakens it; the firewall MAC list can cut devices off (even this host) when on
            const list = next && settings && (key === "mainSwitch" || key === "macFilterSwitch")
              ? firewallActivation(key, settings.firewall, ctx.store.state.accessControl, ctx.store.state.scheduler) : null;
            const tone = (!next && key !== "wanPortPingSwitch") || (next && key === "macFilterSwitch") || list?.note ? ("warning" as const) : undefined;
            void confirmExperimental(["securitySwitches"], {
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
                  },
                  true
                );
              });
          }),
          // What the firewall MAC list does, and where it is edited (not the Wi-Fi list)
          key === "macFilterSwitch" ? ctx.t(macHint) : undefined
        );
      }),
      h("div", { class: "fs-notice", data: { tone: "pending" } }, icon("info", "text-warning mt-0.5"), h("span", { class: "text-xs" }, ctx.t("ctl.ddos_note")))
    );

    const wifiSection = section(
      ctx.t("ctl.wifi7"),
      settingsGone ? settingsMissing() : null,
      switchRow(
        withHelp(ctx, ctx.t("ctl.mlo"), "mlo"),
        toggle(settings?.wifi7.mloEnable ?? false, noSettings, (next, input) => {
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
        toggle(settings?.wifi7.dbhoEnable ?? false, noSettings, (next, input) => {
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

    const antennaSection = section(
      withHelp(ctx, ctx.t("ctl.antenna"), "antenna"),
      settingsGone ? settingsMissing() : null,
      h(
        "div",
        { class: "join w-full" },
        ...ANTENNA_MODES.map(([mode, label]) => {
          const button = h("button", { class: `btn btn-sm join-item flex-1 ${settings?.antenna.mode === mode ? "btn-primary" : "btn-ghost"}`, attrs: { type: "button", "aria-pressed": String(settings?.antenna.mode === mode) } }, ctx.t(label));
          button.disabled = noSettings;
          button.addEventListener("click", () => {
            // Not read back since the last change: the mode shown may no longer be the router's
            if (settings?.antenna.mode === mode && !settings.writes?.some((w) => w.setting === "antennaMode" && w.state === "unread")) return;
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
          });
          return button;
        })
      ),
      writeStatus("antennaMode"),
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

    const systemSection = section(
      ctx.t("ctl.system"),
      // A switch would offer only the opposite of a reading that may no longer hold: both ways, so that turning it off never hides the way back
      mobileDataUnsure(settings)
        ? h("div", { class: "space-y-1.5", data: { role: "mobile-data-unsure" } }, h("p", { class: "text-sm" }, withHelp(ctx, ctx.t("ctl.mobile_data"), "mobile-data")), h("div", { class: "flex flex-wrap gap-2 justify-end" }, ...mobileDataButtons()))
        : switchRow(
            withHelp(ctx, ctx.t("ctl.mobile_data"), "mobile-data"),
            toggle(settings?.mobileDataEnabled ?? true, noSettings, (next, input) => {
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
      h("div", { class: "flex flex-wrap gap-2 justify-end pt-1" }, reconnectBtn, rebootBtn),
      redialLine
    );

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
    const selfHealSection = section(withHelp(ctx, ctx.t("ctl.self_heal"), "self-heal"), selfHealList, h("p", { class: "text-[0.6875rem] faint" }, ctx.t("heal.hint")));
    let sections: HTMLElement[];
    if (lockedModel === null) {
      // The verified model's own controls, and the cellular settings open on it
      sections = [bandSection, selfHealSection, securitySection, wifiSection, antennaSection, ...cellularSection(open, opening), systemSection];
    } else if (open.length === 0) {
      sections = [
        h(
          "div",
          { class: "space-y-3" },
          h("div", { class: "fs-notice", data: { tone: "pending" } }, icon("lock", "mt-0.5"), h("span", { class: "text-sm" }, ctx.t("dev.no_writes_controls", { model: lockedModel, verified: [...new Set(VERIFIED_FIRMWARE.map((entry) => entry.model))].join(", ") }))),
          h("div", { class: "flex justify-end" }, deviceBtn)
        ),
        selfHealSection,
      ];
    } else {
      sections = [
        h(
          "div",
          { class: "space-y-3" },
          reportVerified(scheduler)
            ? h("div", { class: "fs-notice", data: { tone: "success" } }, icon("check", "text-success mt-0.5"), h("span", { class: "text-sm" }, ctx.t("dev.report_verified_controls", { model: lockedModel })))
            : h("div", { class: "fs-notice", data: { tone: "pending" } }, icon("alert", "text-warning mt-0.5"), h("span", { class: "text-sm" }, ctx.t("dev.experimental_controls", { model: lockedModel }))),
          h("div", { class: "flex justify-end" }, deviceBtn)
        ),
        // Another brand's driver locks what is typed; a HiLink model the LTE bands it advertises, and 5G bands where its lock-freq has a 5G part
        ...(otherBrand !== null && (open.includes("bandLock") || open.includes("cellLock")) ? [driverLockSection(otherBrand, open.includes("bandLock"))] : []),
        ...(otherBrand === null && (open.includes("bandLock") || open.includes("cellLock"))
          ? [experimentalBandSection(scheduler?.device.lteBands ?? [], open.includes("bandLock"), (scheduler?.device.lockRats ?? []).includes("NR"))]
          : []),
        selfHealSection,
        // A HiLink model with the H168-383's switches gets the H168-383's sections, which read the settings it reports
        ...(otherBrand === null && open.includes("securitySwitches") ? [securitySection] : []),
        ...(otherBrand === null && open.includes("wifi") ? [wifiSection] : []),
        ...(open.includes("antenna") ? [otherBrand === null ? antennaSection : experimentalAntennaSection()] : []),
        ...cellularSection(open, opening),
        ...(open.some((f) => f === "mobileData" || f === "reconnect" || f === "reboot") ? [experimentalSystemSection(open)] : []),
      ];
    }
    // A redraw (a poll, a write elsewhere) builds the drawer anew: keep the place its reader had scrolled to
    const scrolledTo = dialog.querySelector<HTMLElement>("[data-scroll]")?.scrollTop ?? 0;
    mount(
      dialog,
      h(
        "div",
        { class: "modal-box h-full max-h-dvh w-full sm:max-w-md rounded-none sm:rounded-l-2xl p-0 flex flex-col" },
        h(
          "div",
          { class: "flex items-center gap-2 px-5 pt-5 pb-3 border-b border-base-content/[0.06]" },
          icon("sliders", "text-primary text-lg"),
          h("h3", { class: "text-lg font-bold serif" }, ctx.t("ctl.title")),
          h("form", { class: "ml-auto", attrs: { method: "dialog" } }, h("button", { class: "btn btn-ghost btn-sm btn-circle", attrs: { "aria-label": ctx.t("common.close") } }, icon("x", "text-base")))
        ),
        h(
          "div",
          { class: "flex-1 overflow-y-auto px-5 py-4 space-y-6", data: { scroll: "controls" } },
          blockNotice,
          ...sections
        )
      ),
      modalBackdrop(ctx.t("common.close"))
    );
    const scroller = dialog.querySelector<HTMLElement>("[data-scroll]");
    if (scroller && scrolledTo > 0) scroller.scrollTop = scrolledTo;
    // A scan after a pause may have retired the previous connection's
    // switches. Read them once on demand, never on a background redraw.
    if (opening && !block && noSettings && !settingsGone && readBtn.isConnected) readSettings();
    // A write the daemon would refuse is not offered: no confirmation gone through for nothing
    if (block) {
      for (const el of dialog.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("[data-scroll] button, [data-scroll] input, [data-scroll] select, [data-scroll] textarea")) {
        if (!el.closest("[data-allow-when-blocked]")) el.disabled = true;
      }
    }
  };

  // Not on "scheduler": its 10 s poll would reset a half-typed DMZ address
  ctx.store.subscribe(["settings"], () => {
    if (dialog.open) render();
  });
  // A background verification must not replace the field being edited.
  ctx.store.subscribe(["locks"], () => {
    if (!dialog.open) return;
    const label = dialog.querySelector<HTMLElement>("[data-current-lock]");
    label?.replaceWith(currentLock(label.dataset["currentLock"] === "details"));
  });
  ctx.store.subscribe(["scheduler", "telemetry"], () => {
    // Its time on this page starts when it arrives, not when the drawer is opened
    currentRedial();
    if (!dialog.open) return;
    // A block that starts or ends turns the controls off or on again; otherwise only the self-heal rows change
    const { scheduler, avoidance } = ctx.store.state;
    if (controlsBlock(scheduler, avoidance) !== shownBlock) render();
    else {
      renderSelfHeal();
      renderRedial();
    }
  });
  ctx.tr.onChange(() => {
    if (dialog.open) render();
  });
  return {
    open: () => {
      syncSelectionFromLock();
      render(true);
      dialog.showModal();
    },
  };
}
