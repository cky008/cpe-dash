import type { ApnView, CellularSettingsSnapshot, DataLimitSetting, FiveGMode, NetworkMode, OperatorChoice, OperatorSelection, SimSlotRef, UssdAnswer } from "../../../src/api-contract.ts";
import { sameSimSlot } from "../../../src/cellular.ts";
import type { WriteFeature, CellularWriteFeature } from "../../../src/features.ts";
import { FIVE_G_KEYS, type LimitUnit, MODE_KEYS, type SwitchWrite, VERDICT_KEYS, type WriteVerdict, alertPercent, apnForm, apnInUse, apnTakesCredentials, apnUsesProfile, apnVerdict, forgetWritten, isPin, isUssdCode, keepReadBack, limitBytes, limitFields, limitVerdict, modeChoices, modeVerdict, operatorLine, operatorVerdict, pinOffer, roamingReading, roamingWrite, slotChoices, switchView } from "../core/cellular-view.ts";

import { type MessageParams, interpolate } from "../core/i18n.ts";
import { driverFamilyOf } from "../core/lock-form.ts";
import { reportsConnection } from "../core/self-heal-view.ts";
import type { CellularTextKey } from "../i18n/cellular.ts";
import type { AppContext, ConfirmOptions } from "./context.ts";
import { tellNotRead } from "./not-read.ts";
import { FRESH_READ_MS, sameReading } from "../core/router-groups.ts";
import { type Child, h, holdsUnsavedWork, isBusy, typingIn } from "./dom.ts";
import { withHelp } from "./help.ts";
import { runBusy } from "./widgets.ts";

/**
 * The cellular settings in the control drawer (lazy chunk): network mode, operator, SIM slot and
 * PIN, airplane mode, data roaming, access point, the router's own data limit and traffic counters,
 * and USSD. Only the settings open on this router are drawn; each write has its own confirmation and
 * is sent with `confirm: true`. What is typed (a PIN, an access point's credentials, a USSD code)
 * lives in this section's fields and nowhere else.
 */

type Confirm = (features: ReadonlyArray<WriteFeature>, options: ConfirmOptions) => Promise<boolean>;

const row = (label: Child, ...children: Child[]): HTMLElement => h("div", { class: "space-y-1.5 py-2 border-b border-dashed border-base-content/10" }, h("div", { class: "text-sm font-semibold" }, label), ...children);
const note = (text: string): HTMLElement => h("p", { class: "text-[0.6875rem] faint" }, text);
const button = (label: string, tone = "btn-ghost"): HTMLButtonElement => h("button", { class: `btn ${tone} btn-sm rounded-lg`, attrs: { type: "button" } }, label);
const field = (attrs: Record<string, string>, value = ""): HTMLInputElement => {
  const input = h("input", { class: "input input-sm rounded-lg w-full num", attrs: { autocomplete: "off", spellcheck: "false", ...attrs } });
  input.value = value;
  return input;
};
const choice = <V extends string>(options: ReadonlyArray<readonly [V, string]>, value: V, label: string): HTMLSelectElement => {
  const select = h("select", { class: "select select-sm rounded-lg", attrs: { "aria-label": label } }, ...options.map(([key, text]) => h("option", { attrs: { value: key } }, text)));
  select.value = value;
  return select;
};

export function mountCellular(ctx: AppContext, host: HTMLElement, counters: HTMLElement, confirm: Confirm): {
  render(open: ReadonlyArray<CellularWriteFeature>): void;
  /** Read the settings from the router again (the drawer's one read button). */
  read(): Promise<void>;
  /** The same without a word: drawn anew only when the router shows something else. */
  refresh(): Promise<void>;
  /** When what is shown was read, or null with nothing read. */
  readAt(): number | null;
} {
  const t = (key: CellularTextKey, params?: MessageParams): string => interpolate(ctx.tr.template(ctx.words.cellular, key, params), params);
  // What happens if a change cuts the internet: put back after 3 minutes, unless the router does not say whether it is connected
  const rollback = (): string => t(reportsConnection(ctx.store.state.telemetry) ? "rollback" : "rollback_blind");
  let cellular: CellularSettingsSnapshot | null = null;
  let asked = false;
  let scan: OperatorChoice[] | null = null;
  let answer: UssdAnswer | null = null;
  let shown: ReadonlyArray<CellularWriteFeature> = [];
  // What is typed survives a redraw (a poll or another write redraws the section)
  const untyped = () => ({ apnMode: null as "auto" | "manual" | null, apn: "", ipType: "ipv4v6", auth: "none", limitRead: false, limitOn: null as boolean | null, amount: "", unit: "GB" as LimitUnit, percent: "" });
  const typed = untyped();
  type Switch = "airplaneSwitch" | "roaming";
  /** The last write of each switch and what was read of it: a later reading of the router says how it stands. */
  const written = new Map<Switch, SwitchWrite>();
  /** The settings written since they were last read, where nothing read back says what they are now. */
  const unread = new Set<CellularWriteFeature>();
  /** The switches drawn, by feature, each with the line under it, and those whose write is being asked for or sent. */
  const inputs = new Map<Switch, { input: HTMLInputElement; line: HTMLElement }>();
  const pending = new Set<Switch>();
  let slotButtons: Array<{ slot: SimSlotRef; pick: HTMLButtonElement }> = [];
  /** The router these readings are of: another one starts with none. */
  let epoch = ctx.store.state.routerEpoch;

  const fail = (err: unknown): void => ctx.toast(ctx.describeError(err), "error");
  /** The fields whose text is held nowhere but in the field itself. */
  const keptFields = (): NodeListOf<HTMLInputElement> => host.querySelectorAll<HTMLInputElement>("input[data-keep]");
  // A PIN, a USSD code or an access point's credentials typed and not sent, while the section is in view
  holdsUnsavedWork(() => [...keptFields()].some((input) => input.value !== "" && input.offsetParent !== null));
  /** Empty one of them once what it held was sent. */
  const forget = (key: string): void => {
    for (const input of keptFields()) if (input.dataset["keep"] === key) input.value = "";
  };
  /** What a write came to: the settings read after it (`null`: that read did not come) and what they say of it. */
  interface Taken {
    cellular?: CellularSettingsSnapshot | null;
    /** Left out: the answer does not say (clearing the traffic counters). */
    verdict?: WriteVerdict;
    /** What to say instead, where reading the settings again would not show the result. */
    text?: CellularTextKey;
    /** The settings as known without the read after it, where the write's own session read the new value. */
    known?: CellularSettingsSnapshot | null;
  }
  /** The router took a write. It is called done only where it reads back as asked; a value from before it is not shown as the one in use. */
  const took = (feature: CellularWriteFeature, { cellular: next, verdict, known, text }: Taken): void => {
    if (next) unread.clear();
    if (verdict === "unread" || (verdict === "differs" && !next)) unread.add(feature);
    else unread.delete(feature);
    cellular = next ?? known ?? forgetWritten(cellular, feature);
    ctx.toast(t(text ?? (verdict ? VERDICT_KEYS[verdict] : "reset_sent")), verdict === undefined ? "info" : verdict === "checked" ? "success" : "warning");
    draw();
  };
  /** One confirmed write: asked, sent once, and the section redrawn with what the router reports afterwards. */
  /**
   * Before a change: read the settings once more, unless they were just read. False when they differ from
   * what was on screen (which now shows the new ones) or could not be read: the change is not offered
   * until its owner has looked again.
   */
  const current = async (quiet = false): Promise<boolean> => {
    const before = cellular;
    // Read a moment ago: not again, asked for or not
    if (!before || ctx.now() - seenMs < FRESH_READ_MS) return true;
    const of = epoch;
    try {
      const res = await ctx.api.refreshCellular();
      if (of !== epoch) return false;
      // The daemon answers with the settings it had when it could not read (someone on the router's own page, a pause): no change rests on those
      if (!res.fresh || !res.cellular) {
        if (!quiet) tellNotRead(ctx, res.schedulerStatus);
        return false;
      }
      cellular = res.cellular;
      seenMs = ctx.now();
      if (sameReading(res.cellular, before, ["capturedAtIso", "capturedAtMs", "readAtMs"])) return true;
    } catch (err) {
      if (!quiet) fail(err);
      return false;
    }
    // Unasked, the new settings are simply shown, unless something was being filled in here
    const typing = typingIn(host, counters);
    unread.clear();
    draw();
    if (!quiet || typing) ctx.toast(ctx.t("ctl.changed_since"), "warning");
    return false;
  };
  const write = (feature: CellularWriteFeature, trigger: HTMLButtonElement, options: ConfirmOptions, send: () => Promise<Taken>, undo?: () => void): void => {
    // Clearing the router's counters changes nothing that is shown here
    void (feature === "trafficReset" ? Promise.resolve(true) : current()).then((same) => {
      if (!same) return undo?.();
      void confirm([feature], options).then((ok) => {
        if (!ok) return undo?.();
        const asked = epoch;
        runBusy(trigger, () =>
          send().then(
            (res) => {
              if (asked === epoch) took(feature, res);
            },
            (err: unknown) => {
              undo?.();
              fail(err);
            }
          )
        );
      });
    });
  };
  /** When this page last had the settings from the router itself, by its own clock: the daemon's may differ. */
  let seenMs = 0;
  /** The last read ended in an error: the read nobody asked for tries again. */
  let failed = false;
  const read = (quiet = false): Promise<void> => {
    // The first time the daemon's last read will do; with none yet (it reads these when asked), read now
    const of = epoch;
    const now = (): ReturnType<AppContext["api"]["refreshCellular"]> => ctx.api.refreshCellular();
    return (asked ? now() : ctx.api.cellular().then((res) => (res.cellular === null ? now() : res)))
      .then((res) => {
        failed = false;
        if (of !== epoch || !res.cellular) return;
        cellular = res.cellular;
        // Read from the router for this request, not the daemon's last read
        if ("fresh" in res && res.fresh) seenMs = ctx.now();
        unread.clear();
      }, (err: unknown) => {
        failed = true;
        if (!quiet) fail(err);
      })
      .finally(() => {
        if (of !== epoch) return;
        asked = true;
        draw();
      });
  };
  const modeName = (mode: NetworkMode): string => t(MODE_KEYS[mode]);
  const slotName = (slot: SimSlotRef): string => t(slot.kind === "physical" ? "slot_physical" : "slot_embedded", { index: slot.index });
  const toggle = (label: string, onChange: (next: boolean, input: HTMLInputElement) => void): HTMLInputElement => {
    const input = h("input", { class: "toggle toggle-sm toggle-primary", attrs: { type: "checkbox", role: "switch", "aria-label": label } });
    input.addEventListener("change", () => onChange(input.checked, input));
    return input;
  };
  /** How a switch stands (`on: null`: the router has not said, drawn as neither on nor off), and what is known of its last write. */
  const switchState = (feature: Switch): ReturnType<typeof switchView> => {
    const telemetry = ctx.store.state.telemetry;
    const status = telemetry?.status ?? null;
    const polled = telemetry && { value: feature === "roaming" ? status?.roaming?.dataAllowed : status?.airplaneMode, atMs: telemetry.capturedAtMs };
    const read = feature === "roaming" ? roamingReading(cellular) : null;
    const last = written.get(feature) ?? null;
    const view = switchView(last, polled, read);
    // Once it was read as asked, a later change is somebody else's and not this write's doing
    if (last && view.verdict === "checked") written.set(feature, { ...last, observed: last.requested });
    return view;
  };
  const showSwitch = (feature: Switch, input: HTMLInputElement, line: HTMLElement): void => {
    const { on, verdict } = switchState(feature);
    input.checked = on === true;
    input.indeterminate = on === null;
    // A write that reads back as asked needs no line: the switch says it
    const text = verdict && verdict !== "checked" ? t(VERDICT_KEYS[verdict]) : "";
    if (line.textContent !== text) line.textContent = text;
    line.hidden = text === "";
    // An empty line describes nothing
    if (text) input.setAttribute("aria-describedby", line.id);
    else input.removeAttribute("aria-describedby");
  };
  const showSlot = (pick: HTMLButtonElement, current: boolean): void => {
    pick.classList.toggle("btn-primary", current);
    pick.classList.toggle("btn-ghost", !current);
    pick.disabled = current;
    pick.setAttribute("aria-pressed", String(current));
  };
  /** Bring the switches and the SIM slots drawn up to the latest poll, in place: a redraw would undo a choice being made in another row. */
  const syncSwitches = (): void => {
    for (const [feature, { input, line }] of inputs) if (!pending.has(feature)) showSwitch(feature, input, line);
    const choices = slotChoices(cellular, ctx.store.state.telemetry?.status ?? null);
    for (const { slot, pick } of slotButtons) {
      const current = choices.some((choice) => choice.current && sameSimSlot(choice.slot, slot));
      if (String(current) !== pick.getAttribute("aria-pressed") && !isBusy(pick)) showSlot(pick, current);
    }
  };
  /**
   * A switch asks first; saying no, or the router refusing, puts it back where it was. It takes no other tap while
   * its write is asked for and sent. The label names it by id: the busy state's hidden button comes first in the row
   * and would be the label's control otherwise, so the row's text would toggle nothing.
   */
  const switchRow = (feature: Switch, label: Child, name: string, copy: (next: boolean) => ConfirmOptions, send: (next: boolean) => Promise<SwitchWrite>): HTMLElement => {
    const proxy = h("button", { class: "hidden", attrs: { type: "button" } });
    const input = toggle(name, (next, input) => {
      input.disabled = true;
      pending.add(feature);
      const { routerEpoch } = ctx.store.state;
      write(
        feature,
        proxy,
        copy(next),
        () =>
          send(next).then((sent): Taken => {
            if (routerEpoch !== ctx.store.state.routerEpoch) return {};
            pending.delete(feature);
            written.set(feature, sent);
            return { verdict: switchState(feature).verdict ?? "differs" };
          }),
        () => {
          if (routerEpoch !== ctx.store.state.routerEpoch) return;
          pending.delete(feature);
          // Another row's write may have redrawn the section meanwhile: the switch now shown, not the one tapped
          const drawn = inputs.get(feature);
          if (drawn) drawn.input.disabled = false;
          syncSwitches();
        }
      );
    });
    input.id = `fs-cellular-${feature}`;
    const line = h("p", { class: "text-[0.6875rem] text-warning pb-2", attrs: { id: `${input.id}-line`, role: "status" } });
    showSwitch(feature, input, line);
    input.disabled = pending.has(feature);
    inputs.set(feature, { input, line });
    return h(
      "div",
      { class: "border-b border-dashed border-base-content/10" },
      h("label", { class: "flex items-center justify-between gap-3 py-2 cursor-pointer", attrs: { for: input.id }, data: { cellular: feature } }, h("span", { class: "text-sm font-semibold" }, label), proxy, input),
      line
    );
  };

  /** The line of a setting written since it was last read, where nothing says yet what it is now. */
  const unreadNote = (feature: CellularWriteFeature): HTMLElement | null => (unread.has(feature) ? h("p", { class: "text-[0.6875rem] text-warning", data: { unread: feature } }, t("done_unread")) : null);

  const modeRow = (): HTMLElement | null => {
    const { current, options, fiveG } = modeChoices(cellular);
    if (options.length === 0) return null;
    const select = choice(
      options.map((mode) => [mode, modeName(mode)] as const),
      current && options.includes(current) ? current : (options[0] ?? "auto"),
      t("mode")
    );
    // The 5G mode, on a router that keeps it apart: sent with the mode, in one write. Out of the automatic
    // mode the router keeps one for when it is back: shown, and sent only when it is changed
    const fiveGNow = fiveG ? (fiveG.current ?? fiveG.kept) : null;
    const fiveGName = (mode: FiveGMode): string => t(FIVE_G_KEYS[mode]);
    const fiveGSelect = fiveG
      ? choice(
          fiveG.options.map((mode) => [mode, fiveGName(mode)] as const),
          fiveGNow && fiveG.options.includes(fiveGNow) ? fiveGNow : fiveG.options.includes("sa_nsa") ? "sa_nsa" : (fiveG.options[0] ?? "sa_nsa"),
          t("fiveg")
        )
      : null;
    fiveGSelect?.setAttribute("name", "fiveGMode");
    // The router's page offers the 5G mode with the automatic mode only (4G only hides it; 5G only is SA)
    const syncFiveG = (): void => {
      if (fiveGSelect) fiveGSelect.disabled = select.value !== "auto";
    };
    select.addEventListener("change", syncFiveG);
    syncFiveG();
    const apply = button(t("mode_apply"), "btn-warning");
    apply.addEventListener("click", () => {
      const mode = select.value as NetworkMode;
      // The 5G mode is sent only where it changes: that part was never checked on a real router, whatever the mode's state
      const fiveGMode = fiveGSelect && mode === "auto" && fiveGSelect.value !== fiveGNow ? (fiveGSelect.value as FiveGMode) : undefined;
      const body = [t("mode_body", { mode: modeName(mode) }), ...(fiveGMode ? [t("fiveg_body", { mode: fiveGName(fiveGMode) }), t("fiveg_unverified")] : []), rollback()];
      write("networkMode", apply, { title: t("mode_title"), body, confirmLabel: t("mode_apply"), tone: "warning" }, () =>
        ctx.api.networkMode(mode, fiveGMode).then((res) => ({ cellular: res.cellular, verdict: modeVerdict({ mode, fiveGMode }, res.readback, res.cellular), ...(res.readback === "match" ? { known: keepReadBack(cellular, { mode }) } : {}) }))
      );
    });
    const now = [current ? t("mode_now", { mode: modeName(current) }) : t(unread.has("networkMode") ? "mode_unread" : "mode_unknown"), ...(fiveG?.current ? [t("fiveg_now", { mode: fiveGName(fiveG.current) })] : fiveG?.kept ? [t("fiveg_kept", { mode: fiveGName(fiveG.kept) })] : [])].join(" · ");
    return row(withHelp(ctx, t("mode"), "network-mode"), note(now), unreadNote("networkMode"), h("div", { class: "flex flex-wrap gap-2", data: { cellular: "networkMode" } }, select, fiveGSelect, apply));
  };

  const sendOperator = (operator: OperatorSelection): Promise<Taken> =>
    ctx.api.operator(operator).then((res) => ({ cellular: res.cellular, verdict: operatorVerdict(operator, res.readback, res.cellular), ...(res.readback === "match" ? { known: keepReadBack(cellular, { operator }) } : {}) }));
  const operatorRow = (): HTMLElement => {
    const selection = cellular?.operator?.selection ?? null;
    const search = button(t("operator_scan"));
    search.addEventListener("click", () => {
      void confirm(["operatorSelect"], { title: t("operator_scan_title"), body: [t("operator_scan_body")], confirmLabel: t("operator_scan"), tone: "warning" }).then((ok) => {
        if (!ok) return;
        const of = epoch;
        runBusy(search, () =>
          ctx.api.operatorScan().then((res) => {
            if (of !== epoch) return;
            scan = res.operators;
            draw();
          }, fail)
        );
      });
    });
    const auto = button(t("operator_use_auto"));
    auto.addEventListener("click", () => write("operatorSelect", auto, { title: t("operator_auto_title"), body: [t("operator_auto_body")], confirmLabel: t("operator_use_auto") }, () => sendOperator({ mode: "auto" })));
    const found = (scan ?? []).map((operator) => {
      const line = operatorLine(operator);
      const use = button(t(line.selectable ? "operator_use" : "operator_forbidden"));
      use.disabled = !line.selectable;
      use.addEventListener("click", () =>
        write("operatorSelect", use, { title: t("operator_select_title"), body: [t("operator_select_body", { name: line.name }), rollback()], confirmLabel: t("operator_use"), tone: "warning" }, () => sendOperator({ mode: "manual", plmn: operator.plmn, rat: operator.rat }))
      );
      return h(
        "div",
        { class: "flex items-center justify-between gap-2 text-sm", data: { operator: operator.plmn } },
        h("span", {}, line.name, h("span", { class: "block text-[0.6875rem] faint num" }, [line.detail, operator.state === "current" ? t("operator_current") : null].filter(Boolean).join(" · "))),
        use
      );
    });
    return row(
      withHelp(ctx, t("operator"), "operator-select"),
      selection ? note(t(selection === "manual" ? "operator_manual" : "operator_auto")) : null,
      unreadNote("operatorSelect"),
      h("div", { class: "flex flex-wrap gap-2", data: { cellular: "operatorSelect" } }, search, auto),
      scan ? (found.length > 0 ? h("div", { class: "space-y-1.5" }, ...found) : note(t("operator_none"))) : null
    );
  };

  const slotRow = (): HTMLElement | null => {
    const slots = slotChoices(cellular, ctx.store.state.telemetry?.status ?? null);
    if (slots.length === 0) return null;
    return row(
      withHelp(ctx, t("slot"), "esim"),
      h(
        "div",
        { class: "flex flex-wrap gap-2", data: { cellular: "simSlot" } },
        ...slots.map(({ slot, current }) => {
          const pick = button(slotName(slot));
          showSlot(pick, current);
          slotButtons.push({ slot, pick });
          pick.addEventListener("click", () => write("simSlot", pick, { title: t("slot_title"), body: [t("slot_body", { slot: slotName(slot) }), rollback()], confirmLabel: slotName(slot), tone: "warning" }, () =>
            // The slot in use comes with the poll, not with the settings: the next one says
            ctx.api.simSlot(slot).then((res) => ({ cellular: res.cellular, verdict: "unread", text: "slot_sent" }))
          ));
          return pick;
        })
      )
    );
  };

  const pinRow = (): HTMLElement => {
    const offer = pinOffer(ctx.store.state.telemetry?.status ?? null);
    if (offer.kind === "none") return row(withHelp(ctx, t("pin"), "sim-pin"), note(t(`pin_none_${offer.reason}`)));
    const pin = field({ type: "password", inputmode: "numeric", maxlength: "8", placeholder: t("pin_placeholder"), "aria-label": t("pin"), "data-keep": "pin" });
    const send = (action: "enter" | "lock" | "unlock", label: string): HTMLButtonElement => {
      const trigger = button(label, "btn-warning");
      trigger.addEventListener("click", () => {
        const value = pin.value;
        if (!isPin(value)) return ctx.toast(t("pin_invalid"), "warning");
        void confirm(["simPin"], { title: t(action === "enter" ? "pin_enter_title" : "pin_lock_title"), body: [t("pin_body", { left: offer.attemptsLeft })], confirmLabel: label, tone: "error" }).then((ok) => {
          if (!ok) return;
          runBusy(trigger, () =>
            ctx.api.simPin(action, value).then((res) => {
              forget("pin");
              if (res.accepted) ctx.toast(t("pin_accepted"), "success");
              else ctx.toast(res.attemptsLeft === null ? t("pin_refused_unknown") : t("pin_refused", { left: res.attemptsLeft }), "error");
            }, fail)
          );
        });
      });
      return trigger;
    };
    const actions = offer.kind === "enter" ? [send("enter", t("pin_enter"))] : [...(offer.lockEnabled !== true ? [send("lock", t("pin_lock_on"))] : []), ...(offer.lockEnabled !== false ? [send("unlock", t("pin_lock_off"))] : [])];
    return row(withHelp(ctx, t("pin"), "sim-pin"), h("div", { class: "flex flex-wrap gap-2", data: { cellular: "simPin" } }, pin, ...actions));
  };

  const apnRow = (): HTMLElement => {
    const family = driverFamilyOf(ctx.store.state.scheduler);
    const view: ApnView | null = cellular?.apn ?? null;
    const mode = typed.apnMode ?? view?.mode ?? "auto";
    const modes = h(
      "div",
      { class: "join" },
      ...(["auto", "manual"] as const).map((key) => {
        const pick = h("button", { class: `btn btn-sm join-item ${mode === key ? "btn-primary" : "btn-ghost"}`, attrs: { type: "button", "aria-pressed": String(mode === key) }, data: { apnMode: key } }, t(key === "auto" ? "apn_auto" : "apn_manual"));
        pick.addEventListener("click", () => {
          typed.apnMode = key;
          draw();
        });
        return pick;
      })
    );
    const name = field({ type: "text", placeholder: "internet", "aria-label": t("apn_name") }, typed.apn);
    name.addEventListener("input", () => (typed.apn = name.value));
    const ipType = choice(
      [
        ["ipv4v6", "IPv4 + IPv6"],
        ["ipv4", "IPv4"],
        ["ipv6", "IPv6"],
      ],
      typed.ipType,
      t("apn_type")
    );
    ipType.addEventListener("change", () => (typed.ipType = ipType.value));
    const auth = choice(
      [
        ["none", t("apn_auth_none")],
        ["pap", "PAP"],
        ["chap", "CHAP"],
      ],
      typed.auth,
      t("apn_auth")
    );
    auth.addEventListener("change", () => (typed.auth = auth.value));
    const user = field({ type: "text", placeholder: t("apn_user"), "aria-label": t("apn_user"), "data-keep": "apn-user" });
    const password = field({ type: "password", placeholder: t("apn_password"), "aria-label": t("apn_password"), "data-keep": "apn-password" });
    const credentials = apnTakesCredentials(family);
    const apply = button(t("apn_apply"), "btn-warning");
    apply.addEventListener("click", () => {
      if (mode === "auto") return write("apn", apply, { title: t("apn_title"), body: [t("apn_body_auto"), rollback()], confirmLabel: t("apn_apply"), tone: "warning" }, () => ctx.api.apn({ mode: "auto" }).then((res) => ({ cellular: res.cellular, verdict: apnVerdict({ mode: "auto" }, res.cellular) })));
      const fields = { apn: name.value.trim(), auth: (credentials ? auth.value : "none") as "none" | "pap" | "chap", username: credentials ? user.value : "", password: credentials ? password.value : "" };
      const verdict = apnForm(fields);
      if (verdict !== "ok") return ctx.toast(t(verdict === "apn" ? "apn_invalid" : "apn_credentials_invalid"), "warning");
      write("apn", apply, { title: t("apn_title"), body: [t("apn_body_manual"), ...(apnUsesProfile(family) ? [t("apn_profile")] : []), rollback()], confirmLabel: t("apn_apply"), tone: "warning" }, () =>
        ctx.api.apn({ mode: "manual", ...fields, ipType: ipType.value as "ipv4" | "ipv6" | "ipv4v6" }).then((res) => {
          forget("apn-password");
          return { cellular: res.cellular, verdict: apnVerdict({ mode: "manual", apn: fields.apn }, res.cellular) };
        })
      );
    });
    // Nothing said where the router does not say: "chosen by the router" is something it reports
    const inUse = apnInUse(view);
    return row(
      withHelp(ctx, t("apn"), "apn"),
      inUse ? note(inUse.kind === "auto" ? t("apn_now_auto") : t("apn_now_manual", { apn: inUse.kind === "named" ? inUse.apn : t("apn_manual") })) : null,
      unreadNote("apn"),
      h("div", { class: "space-y-2", data: { cellular: "apn" } }, modes, ...(mode === "manual" ? [name, h("div", { class: "flex gap-2" }, ipType, ...(credentials ? [auth] : [])), ...(credentials ? [h("div", { class: "flex gap-2" }, user, password)] : [])] : []), h("div", { class: "flex justify-end" }, apply))
    );
  };

  const limitRow = (): HTMLElement => {
    const current = cellular?.dataLimit ?? null;
    if (typed.limitOn === null && !typed.limitRead && current) {
      const fields = limitFields(current.bytes);
      Object.assign(typed, { limitRead: true, limitOn: current.enabled, amount: fields.amount, unit: fields.unit, percent: current.alertPercent === null ? "" : String(current.alertPercent) });
    }
    // A tick, not a switch: unlike airplane mode and roaming beside it, nothing changes until Save
    const on = h("input", { class: "checkbox checkbox-sm checkbox-primary", attrs: { type: "checkbox", "aria-label": t("limit") } });
    on.checked = typed.limitOn === true;
    // The router has not said whether its limit is on: neither ticked nor clear
    on.indeterminate = typed.limitOn === null;
    on.addEventListener("change", () => (typed.limitOn = on.checked));
    on.setAttribute("role", "switch");
    const amount = field({ type: "text", inputmode: "decimal", placeholder: "20", "aria-label": t("limit_size") }, typed.amount);
    amount.addEventListener("input", () => (typed.amount = amount.value));
    const unit = choice(
      [
        ["GB", "GB"],
        ["MB", "MB"],
      ],
      typed.unit,
      t("limit_size")
    );
    unit.addEventListener("change", () => (typed.unit = unit.value as LimitUnit));
    const percent = field({ type: "text", inputmode: "numeric", placeholder: t("limit_alert"), "aria-label": t("limit_alert") }, typed.percent);
    percent.addEventListener("input", () => (typed.percent = percent.value));
    const save = button(t("limit_apply"), "btn-warning");
    const send = (limit: DataLimitSetting): Promise<Taken> =>
      ctx.api.dataLimit(limit.enabled ? { enabled: true, bytes: limit.bytes, alertPercent: limit.alertPercent } : { enabled: false }).then((res) => ({ cellular: res.cellular, verdict: limitVerdict(limit, res.cellular) }));
    save.addEventListener("click", () => {
      if (!on.checked) return write("dataLimit", save, { title: t("limit_title"), body: [t("limit_body_off")], confirmLabel: t("limit_apply") }, () => send({ enabled: false, bytes: null, alertPercent: null }));
      const bytes = limitBytes(amount.value, unit.value as LimitUnit);
      const share = alertPercent(percent.value);
      if (bytes === null) return ctx.toast(t("limit_invalid"), "warning");
      if (share === undefined) return ctx.toast(t("limit_alert_invalid"), "warning");
      write("dataLimit", save, { title: t("limit_title"), body: [t("limit_body_on", { size: `${amount.value.trim()} ${unit.value}` })], confirmLabel: t("limit_apply") }, () => send({ enabled: true, bytes, alertPercent: share }));
    });
    return row(withHelp(ctx, t("limit"), "data-limit"), h("div", { class: "flex items-center gap-2", data: { cellular: "dataLimit" } }, on, amount, unit, percent, save), unreadNote("dataLimit"), note(t("limit_on_save")));
  };

  const ussdRow = (): HTMLElement => {
    const code = field({ type: "text", inputmode: "tel", maxlength: "40", placeholder: t("ussd_placeholder"), "aria-label": t("ussd"), "data-keep": "ussd" });
    const waiting = answer?.awaitsReply === true;
    const send = button(t(waiting ? "ussd_reply" : "ussd_send"), "btn-warning");
    const ask = (body: Parameters<AppContext["api"]["ussd"]>[0], trigger: HTMLButtonElement): void => {
      const of = epoch;
      runBusy(trigger, () =>
        ctx.api.ussd(body).then((res) => {
          if (of !== epoch) return;
          answer = res.ussd;
          forget("ussd");
          draw();
        }, fail)
      );
    };
    send.addEventListener("click", () => {
      const value = code.value.trim();
      if (!isUssdCode(value)) return ctx.toast(t("ussd_invalid"), "warning");
      void confirm(["ussd"], { title: t("ussd_title"), body: [t("ussd_body")], confirmLabel: t("ussd_send"), tone: "warning" }).then((ok) => {
        if (ok) ask({ action: waiting ? "reply" : "send", code: value }, send);
      });
    });
    const end = button(t("ussd_cancel"));
    end.addEventListener("click", () => ask({ action: "cancel" }, end));
    // The operator's words go in as text, never as markup
    const said = answer ? h("div", { class: "rounded-lg bg-base-content/[0.04] p-2 text-sm whitespace-pre-wrap break-words", data: { ussdAnswer: answer.state } }) : null;
    if (said && answer) said.textContent = answer.state === "answered" ? (answer.text ?? "") : t(answer.state === "cancelled" ? "ussd_cancelled" : "ussd_no_answer");
    return row(withHelp(ctx, t("ussd"), "ussd"), h("div", { class: "flex gap-2", data: { cellular: "ussd" } }, code, send, ...(waiting ? [end] : [])), answer?.state === "answered" ? note(t(waiting ? "ussd_awaits" : "ussd_answer")) : null, said);
  };

  const draw = (): void => {
    inputs.clear();
    slotButtons = [];
    const has = (feature: CellularWriteFeature): boolean => shown.includes(feature);
    const reset = button(t("reset"));
    reset.addEventListener("click", () => write("trafficReset", reset, { title: t("reset_title"), body: [t("reset_body")], confirmLabel: t("reset"), tone: "warning" }, () => ctx.api.trafficReset().then(() => ({}))));
    const rows: Array<HTMLElement | null> = [
      h("h4", { class: "fs-card-title text-[0.9rem] flex items-center gap-2" }, t("title")),
      !asked ? note(t("loading")) : cellular === null && shown.some((f) => f === "networkMode" || f === "simSlot") ? note(t("unread")) : null,
      ...[
        has("networkMode") ? modeRow() : null,
        has("operatorSelect") ? operatorRow() : null,
        has("simSlot") ? slotRow() : null,
        has("simPin") ? pinRow() : null,
        has("airplaneSwitch")
          ? switchRow(
              "airplaneSwitch",
              withHelp(ctx, t("airplane"), "airplane-mode"),
              t("airplane"),
              // Nothing but the local network turns it off again: a word is typed first
              (next) => (next ? { title: t("airplane_on_title"), body: [t("airplane_on_body"), t("airplane_on_remote"), ctx.t("common.type_to_confirm", { word: t("airplane_word") })], confirmLabel: t("airplane_on_action"), tone: "error", typeToConfirm: t("airplane_word") } : { title: t("airplane_off_title"), body: [t("airplane_off_body")], confirmLabel: t("airplane_off_action") }),
              // The answer only repeats what was asked: the next poll that carries the switch says how it stands
              (next) => ctx.api.airplaneMode(next).then(() => ({ requested: next, observed: null, atMs: ctx.store.state.telemetry?.capturedAtMs ?? 0 }))
            )
          : null,
        has("roaming")
          ? switchRow(
              "roaming",
              withHelp(ctx, t("roaming"), "roaming"),
              t("roaming"),
              (next) => (next ? { title: t("roaming_on_title"), body: [t("roaming_on_body")], confirmLabel: t("roaming_on_action"), tone: "warning" } : { title: t("roaming_off_title"), body: [t("roaming_off_body")], confirmLabel: t("roaming_off_action"), tone: "warning" }),
              (next) => ctx.api.roaming(next).then((res) => roamingWrite(res.write))
            )
          : null,
        has("apn") ? apnRow() : null,
        has("ussd") ? ussdRow() : null,
      ],
    ];
    // The router's own count of traffic is not a cellular setting: it has a card of its own, which says what the count is
    const counted: Array<HTMLElement | null> = has("dataLimit") || has("trafficReset")
      ? [
          h("h4", { class: "fs-card-title text-[0.9rem] flex items-center gap-2" }, t("counters_title")),
          note(t("counters_note")),
          has("dataLimit") ? limitRow() : null,
          has("trafficReset") ? h("div", { class: "flex justify-end py-2", data: { cellular: "trafficReset" } }, reset) : null,
        ]
      : [];
    // Whether the settings were read: a row that depends on them is drawn once they are
    host.dataset["loaded"] = asked ? "1" : "0";
    // What is being typed (a PIN, a USSD code, an access point's credentials) moves to the fields drawn in its place
    const typing = new Map([...keptFields()].map((input) => [input.dataset["keep"], input.value]));
    host.replaceChildren(...rows.filter((node): node is HTMLElement => node !== null));
    counters.replaceChildren(...counted.filter((node): node is HTMLElement => node !== null));
    for (const input of keptFields()) input.value = typing.get(input.dataset["keep"]) ?? "";
  };

  /** What the section was last drawn for: the settings shown, in which language. */
  let drawnFor = "";
  let reading = false;
  /** Another router: nothing read from the earlier one, or typed for it, is this one's. */
  const startOver = (): void => {
    epoch = ctx.store.state.routerEpoch;
    cellular = null;
    asked = false;
    reading = false;
    failed = false;
    scan = null;
    answer = null;
    drawnFor = "";
    written.clear();
    unread.clear();
    pending.clear();
    Object.assign(typed, untyped());
    host.replaceChildren();
    counters.replaceChildren();
  };
  ctx.store.subscribe("telemetry", syncSwitches);
  return {
    render: (open) => {
      if (epoch !== ctx.store.state.routerEpoch) startOver();
      // The drawer redraws on every poll that touches the locks. Drawing this section again then would
      // empty a PIN or a USSD code being typed, so it is drawn again only for other settings or another language
      const key = `${ctx.tr.locale}|${open.join(",")}`;
      shown = open;
      if (key !== drawnFor) {
        drawnFor = key;
        draw();
      }
      if (!asked && !reading) {
        reading = true;
        void read();
      }
    },
    read: () => read(),
    // The read nobody asked for: settings on screen are compared with the router's, and a read that failed is tried again
    refresh: () => (cellular ? current(true).then(() => undefined) : failed ? read(true) : Promise.resolve()),
    readAt: () => cellular?.capturedAtMs ?? null,
  };
}
