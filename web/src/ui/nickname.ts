import type { TerminalHostEntry } from "../../../src/api-contract.ts";
import { type NicknameChange, validDeviceName } from "../../../src/device-nickname.ts";
import { canWrite, unconfirmedWrite } from "../core/device-access-view.ts";
import { type AppContext, sameRouter } from "./context.ts";
import { h, modalBackdrop } from "./dom.ts";
import { deviceLabel } from "./sensitive.ts";
import { watchDialogsForToasts } from "./services.ts";
import { runBusy } from "./widgets.ts";

/** The selection follows a specific router observation, including the old name. */
export function openNickname(ctx: AppContext, host: TerminalHostEntry): void {
  if (!host.nickname || document.getElementById("nicknameDialog")) return;
  const { revision, canRestore } = host.nickname;
  const t = ctx.t;
  const current = sameRouter(ctx);
  const selected = () => ctx.store.state.topology?.hosts.some(row => row.nickname?.revision === revision) &&
    canWrite(ctx.store.state.scheduler, "deviceNickname");
  if (!selected()) return ctx.toast(t("topo.name_stale"), "warning");
  const who = deviceLabel(ctx, host.displayName, host.macAddress);
  const dialog = h("dialog", { class: "modal", attrs: { id: "nicknameDialog", "aria-labelledby": "nicknameTitle" } });
  const field = h("input", { class: "input input-bordered w-full", attrs: {
    type: "text", autocomplete: "off", "aria-describedby": "nicknameHint", dir: "auto",
  } });
  if (!ctx.privacy.isMasked("topology") && validDeviceName(host.displayName)) field.value = host.displayName;
  const save = h("button", { class: "btn btn-primary btn-sm rounded-lg", attrs: { type: "submit" }, data: { name: "save" } }, t("common.save"));
  const cancel = h("button", { class: "btn btn-ghost btn-sm rounded-lg", attrs: { type: "button" } }, t("common.cancel"));
  const restore = h("button", { class: "btn btn-ghost btn-sm rounded-lg mr-auto", attrs: { type: "button" }, data: { name: "restore" } }, t("topo.restore_name"));
  const meter = h("span", { class: "text-xs num muted" });
  const form = h("form", { class: "modal-box max-w-sm space-y-4" },
    h("div", { class: "space-y-1" }, h("h2", { class: "font-semibold", attrs: { id: "nicknameTitle" } }, t("topo.rename")),
      h("p", { class: "text-sm muted break-words" }, who)),
    h("label", { class: "block space-y-2" },
      h("span", { class: "flex items-center justify-between text-sm" }, t("topo.nickname"), meter), field,
      h("span", { class: "block text-xs muted", attrs: { id: "nicknameHint" } }, t("topo.name_hint"))),
    h("div", { class: "flex flex-wrap gap-2 justify-end" }, canRestore ? restore : null, cancel, save));
  const validate = () => {
    const valid = validDeviceName(field.value);
    const invalid = !!field.value && !valid;
    field.setAttribute("aria-invalid", String(invalid));
    meter.classList.toggle("text-error", invalid);
    meter.textContent = new TextEncoder().encode(field.value).length + " / 32 B";
    save.disabled = !valid || field.value === host.displayName;
  };
  let busy = false;
  const apply = (button: HTMLButtonElement, change: NicknameChange): void => {
    if (busy) return;
    runBusy(button, async () => {
      busy = true;
      try {
        const rename = "nickname" in change;
        const body = [who, rename ? t("topo.nickname") + " · " + change.nickname : t("topo.restore_note")];
        if (unconfirmedWrite(ctx.store.state.scheduler, ["deviceNickname"])) body.push(t("ctl.experimental_note"));
        if (!await ctx.confirm({ title: t(rename ? "topo.rename" : "topo.restore_name"), body,
          confirmLabel: t(rename ? "common.save" : "topo.restore_name"), tone: "warning" })) return;
        if (!dialog.open || !current()) return;
        if (!selected()) {
          dialog.close();
          return ctx.toast(t("topo.name_stale"), "warning");
        }
        const result = await ctx.api.deviceNickname({ ...change, confirm: true });
        dialog.close();
        if (!current()) return;
        if (!result.changed || !result.verified || ctx.store.state.sse.state !== "live") {
          ctx.toast(t(result.verified ? "topo.name_changed" : "topo.name_unknown"), result.verified ? "success" : "warning");
        }
        // When the event stream is unavailable, catch up from the daemon cache only.
        if (result.verified && selected()) {
          const before = ctx.store.state.topology;
          const { topology } = await ctx.api.topology();
          if (topology && current(topology) && ctx.store.state.topology === before) ctx.store.update({ topology }, ["topology"]);
        }
      } catch (err) {
        ctx.toast(ctx.describeError(err), "error");
      } finally { busy = false; }
    });
  };
  field.addEventListener("input", validate);
  cancel.addEventListener("click", () => dialog.close());
  restore.addEventListener("click", () => apply(restore, { revision, restore: true }));
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (validDeviceName(field.value) && !save.disabled) apply(save, { revision, nickname: field.value });
  });
  const privacy = ctx.privacy.onChange(() => dialog.close());
  const language = ctx.tr.onChange(() => dialog.close());
  const connection = ctx.store.subscribe(["topology", "accessControl"], () => {
    if (dialog.open && !current()) dialog.close();
  });
  dialog.addEventListener("close", () => { privacy(); language(); connection(); dialog.remove(); }, { once: true });
  validate();
  dialog.append(form, modalBackdrop(t("common.close")));
  document.body.append(dialog);
  watchDialogsForToasts(dialog);
  dialog.showModal();
  field.select();
}
