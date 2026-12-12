import type { ForwardingChange, ForwardingStatus } from "../../../../src/api-contract.ts";
import { newForwardingNumber } from "../../../../src/sms/forwarding.ts";
import { MAX_SMS_RECIPIENTS } from "../../../../src/sms/submission.ts";
import { canWrite } from "../../core/device-access-view.ts";
import { formatClock } from "../../core/format.ts";
import { displayValue } from "../../core/privacy.ts";
import type { AppContext } from "../context.ts";
import { byId, fieldError, h, icon, modalBackdrop, mount, show } from "../dom.ts";

export function forwardingButton(ctx: AppContext, via: "nav" | "general" | "header"): HTMLButtonElement {
  const title = ctx.t("forward.title");
  const cls = via === "nav" ? "nav-item" : via === "header" ? "btn btn-ghost btn-xs btn-square rounded-lg" : "btn btn-sm rounded-lg";
  return h("button", {
    class: cls, title, attrs: { type: "button", "aria-label": title }, data: { smsForwarding: via },
    on: { click: () => openForwarding(ctx) },
  }, icon("send", via === "nav" ? "text-primary" : "text-sm"), via !== "header" && title);
}

/** No recipient list in the global store. Revealing it lasts only until this dialog closes. */
function openForwarding(ctx: AppContext): void {
  const dialog = byId<HTMLDialogElement>("smsForwardingDialog");
  const { t } = ctx;
  const panel = h("div", { class: "modal-box sm:max-w-lg p-5 space-y-4" });
  const active = () => dialog.open && panel.parentElement === dialog;
  const status = h("div", { class: "space-y-2", attrs: { "aria-live": "polite" } });
  const list = h("div", { class: "divide-y divide-base-content/10" });
  const hint = h("p", { class: "text-xs muted" });
  const controls = h("div", { class: "flex flex-wrap gap-2 items-center" });
  const input = h("input", { class: "input input-sm w-full min-w-0 flex-1", attrs: {
    type: "tel", placeholder: t("forward.number"), "aria-label": t("forward.number"), maxlength: "64", autocomplete: "off", dir: "ltr",
  } });
  const error = fieldError(input, "fs-forward-error");
  error.node.setAttribute("role", "alert");
  const add = h("button", { class: "btn btn-sm rounded-lg", attrs: { type: "submit" }, data: { forward: "add" } }, icon("plus"), t("forward.add"));
  const form = h("form", { class: "space-y-1.5" }, h("div", { class: "flex gap-2" }, input, add), error.node);
  const duration = h("select", { class: "select select-sm w-auto", attrs: { "aria-label": t("forward.duration") } },
    ...[1, 8, 24].map((n) => h("option", { attrs: { value: String(n * 60) } }, t("forward.hours", { n }))));
  let masked = ctx.privacy.isMasked("sms");
  let busy = false;
  let state: ForwardingStatus | undefined;
  let until = 0;
  const reveal = h("button", { class: "btn btn-ghost btn-sm btn-square rounded-lg", attrs: { type: "button" } });
  const reload = h("button", { class: "btn btn-ghost btn-sm btn-square rounded-lg ml-auto", title: t("forward.retry"), attrs: { type: "button", "aria-label": t("forward.retry") } }, icon("refresh"));
  const shown = (phone: string) => displayValue("phone", phone, masked);

  const refresh = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      state = (await ctx.api.smsForwarding()).forwarding;
      if (active()) render(state);
    } catch (err) {
      if (active()) mount(status, h("p", { class: "text-sm text-error" }, ctx.describeError(err)));
    } finally {
      busy = false;
    }
  };

  const change = async (command: ForwardingChange, title: string): Promise<void> => {
    if (!state || busy) return;
    busy = true;
    const { action } = command;
    const note = action === "disable" ? "forward.keep" : action === "remove" ? "forward.drop"
      : action === "pause" || action === "pauseAll" ? "forward.skip" : "forward.note";
    const target = "phone" in command ? (action === "add" ? command.phone : shown(command.phone))
      : action === "enable" ? state.recipients.filter((r) => !r.paused).map((r) => shown(r.phone)).join(", ")
      : command.action === "pauseAll" ? t("forward.hours", { n: command.minutes / 60 }) : "";
    try {
      const confirmed = await ctx.confirm({ title, body: [target, t(note)].filter(Boolean), confirmLabel: title,
        tone: action === "remove" ? "error" : note === "forward.note" ? "warning" : "primary" });
      if (!confirmed || !active()) return;
      const response = await ctx.api.changeSmsForwarding(command);
      if (!active()) return;
      state = response.forwarding;
      if (action === "add") input.value = "";
      error.say(null);
      render(state);
    } catch (err) {
      if (active()) {
        ctx.toast(ctx.describeError(err), "error");
        // Another tab may have changed the list. Never repeat the action against a new revision.
        busy = false;
        await refresh();
      }
    } finally {
      busy = false;
    }
  };

  const render = (s: ForwardingStatus): void => {
    const { revision, enabled, recipients, last } = s;
    const supported = canWrite(ctx.store.state.scheduler, "smsWrite") && ctx.store.state.sms?.abilities?.send !== false;
    const someActive = recipients.some((r) => !r.paused);
    until = s.pausedUntil && s.pausedUntil > ctx.now() ? s.pausedUntil : 0;
    const label = !enabled ? t("forward.off") : until ? t("forward.until", { time: formatClock(until, true) }) : someActive ? t("forward.on") : t("forward.paused");
    const running = enabled && !until && someActive && supported;
    hint.textContent = t(enabled ? "forward.count" : "forward.hint", { max: MAX_SMS_RECIPIENTS, count: recipients.length });
    status.dataset["revision"] = String(revision);
    mount(status,
      h("span", { class: running ? "badge badge-success badge-soft" : "badge badge-soft" }, label),
      !supported && h("p", { class: "text-xs text-warning" }, t("forward.unsupported")),
      last && h("p", { class: "text-xs muted" }, t(`forward.${last.outcome}`), " · ", formatClock(last.at, true)));
    reveal.title = t(masked ? "forward.reveal" : "forward.hide");
    reveal.setAttribute("aria-label", reveal.title);
    mount(reveal, icon(masked ? "eye-off" : "eye"));
    show(reveal, recipients.length > 0);
    mount(list, !recipients.length && h("p", { class: "text-sm text-center muted py-2" }, t("forward.empty")),
      ...recipients.map(({ phone, paused }) => {
        const name = shown(phone);
        const rowAction = (action: "pause" | "resume" | "remove"): HTMLButtonElement => {
          const title = t(`forward.${action}`);
          const remove = action === "remove";
          const button = h("button", {
            class: remove ? "btn btn-ghost btn-sm btn-square rounded-lg hover:text-error" : "btn btn-ghost btn-sm rounded-lg",
            title, attrs: { type: "button", "aria-label": title + " " + name }, data: { forward: action },
            on: { click: () => void change({ action, phone, revision }, title) },
          }, remove ? icon("trash") : title);
          button.disabled = action === "resume" && enabled && !supported;
          return button;
        };
        return h("div", { class: "flex items-center gap-1 py-2" },
          h("div", { class: "flex-1 min-w-0" }, h("span", { class: "num text-sm break-all", attrs: { dir: "ltr" } }, name),
            paused && h("p", { class: "text-xs muted" }, t("forward.paused"))),
          rowAction(paused ? "resume" : "pause"), rowAction("remove"));
      }));
    show(form, recipients.length < MAX_SMS_RECIPIENTS && (supported || !enabled));
    const main = (action: "enable" | "disable" | "pauseAll"): HTMLButtonElement => {
      const title = t(action === "enable" && until ? "forward.resumeAll" : `forward.${action}`);
      const button = h("button", {
        class: action === "enable" ? "btn btn-sm btn-primary rounded-lg" : "btn btn-sm rounded-lg",
        attrs: { type: "button" }, data: { forward: action },
        on: { click: () => void change(action === "pauseAll" ? { action, revision, minutes: Number(duration.value) } : { action, revision }, title) },
      }, title);
      button.disabled = action === "enable" && (!supported || !someActive);
      return button;
    };
    mount(controls, (!enabled || until > 0) && main("enable"),
      running && duration, running && main("pauseAll"), enabled && main("disable"));
  };

  input.addEventListener("input", () => error.say(null));
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!state || busy) return;
    const { sms, telemetry } = ctx.store.state;
    const phone = newForwardingNumber(input.value, sms?.defaultCountryCode ?? "", telemetry?.device.msisdn ?? "");
    if (!phone) return error.say(t("forward.invalid"));
    if (state.recipients.some((row) => row.phone === phone)) return error.say(t("forward.duplicate"));
    void change({ action: "add", phone, revision: state.revision }, t("forward.add"));
  });
  reveal.addEventListener("click", () => {
    masked = !masked;
    if (state) render(state);
  });
  reload.addEventListener("click", () => void refresh());
  show(form, false);
  show(reveal, false);
  mount(panel, h("div", { class: "flex items-center gap-1" }, h("h3", { class: "text-lg font-bold serif" }, t("forward.title")),
    reload, reveal, h("form", { attrs: { method: "dialog" } }, h("button", { class: "btn btn-ghost btn-sm btn-circle", attrs: { "aria-label": t("common.close") } }, icon("x")))),
    status, h("p", { class: "text-sm" }, t("forward.note")),
    h("div", { class: "bg-base-200/50 p-3 rounded-xl space-y-2" }, list, form, hint),
    controls);
  mount(dialog, panel, modalBackdrop(t("common.close")));
  dialog.showModal();
  const off = ctx.onTick(() => {
    if (state && until && ctx.now() >= until) render(state);
  });
  dialog.addEventListener("close", () => {
    off();
    if (!dialog.open) mount(dialog);
  }, { once: true });
  void refresh();
}
