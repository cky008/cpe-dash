import type { TerminalHostEntry } from "../../../src/api-contract.ts";
import { type NicknameChange, type NicknameLocalReason, validDeviceName } from "../../../src/device-nickname.ts";
import { canEditNickname, unconfirmedWrite } from "../core/device-access-view.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";
import { type AppContext, sameRouter } from "./context.ts";
import { finishNickname } from "./access-result.ts";
import { h, modalBackdrop } from "./dom.ts";
import { deviceLabel } from "./sensitive.ts";
import { watchDialogsForToasts } from "./services.ts";
import { runBusy } from "./widgets.ts";

/** Why the name stays in FengSui, said before anything is typed and again before it is saved. */
const LOCAL_REASONS: Readonly<Record<NicknameLocalReason, MessageKey>> = {
  not_open: "topo.name_not_open",
  not_implemented: "topo.name_not_built",
  unsupported: "topo.name_unsupported",
  insufficient: "topo.name_unread",
};

/** The selection follows a specific router observation, including the old name. */
export function openNickname(ctx: AppContext, host: TerminalHostEntry): void {
  if (!host.nickname || document.getElementById("nicknameDialog")) return;
  const { revision, canRestore, mode, reason, routerName, routerNameMasked } = host.nickname;
  const binding = !!host.nickname.needsBinding;
  const localName = host.nickname.unboundName ?? host.displayName;
  const local = mode === "local" || binding;
  const conflict = mode === "conflict";
  const masked = ctx.privacy.isMasked("topology");
  const t = ctx.t;
  const storage = t(!local ? "topo.name_native" : reason ? LOCAL_REASONS[reason] : "topo.name_local");
  // Taking the FengSui nickname off never resets the name on the router
  const restoreLabel = t(local ? "topo.remove_local" : "topo.restore_name");
  const localChoice = t(binding ? "topo.bind_name" : "topo.use_local");
  const routerChoice = routerNameMasked ? t("topo.check_router_name") : routerName ?? "";
  const current = sameRouter(ctx);
  const selected = () => ctx.store.state.topology?.hosts.some(row => row.nickname?.revision === revision) &&
    canEditNickname(ctx.store.state.scheduler, local);
  if (!selected()) return ctx.toast(t("topo.name_stale"), "warning");
  const who = deviceLabel(ctx, conflict && masked ? "" : host.displayName, host.macAddress);
  const dialog = h("dialog", { class: "modal", attrs: { id: "nicknameDialog", "aria-labelledby": "nicknameTitle" } });
  const field = h("input", { class: "input input-bordered w-full", attrs: {
    type: "text", autocomplete: "off", "aria-describedby": "nicknameHint", dir: "auto",
  } });
  if (!ctx.privacy.isMasked("topology") && validDeviceName(host.displayName)) field.value = host.displayName;
  const save = h("button", { class: "btn btn-primary btn-sm rounded-lg", attrs: { type: "submit" }, data: { name: "save" } }, t("common.save"));
  const cancel = h("button", { class: "btn btn-ghost btn-sm rounded-lg", attrs: { type: "button" } }, t("common.cancel"));
  const restore = h("button", { class: "btn btn-ghost btn-sm rounded-lg mr-auto", attrs: { type: "button" }, data: { name: "restore" } }, restoreLabel);
  const meter = h("span", { class: "text-xs num muted" });
  const form = h("form", { class: "modal-box max-w-sm space-y-4" },
    h("div", { class: "space-y-1" }, h("h2", { class: "font-semibold", attrs: { id: "nicknameTitle" } }, t("topo.rename")),
      h("p", { class: "text-sm muted break-words" }, who)),
    h("p", { class: "text-xs muted" }, storage),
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
        const chooseRouter = "resolve" in change && change.resolve === "router";
        const title = "resolve" in change ? (chooseRouter ? t("topo.use_router") : localChoice)
          : "nickname" in change ? t("topo.rename") : restoreLabel;
        const body = [who];
        if ("resolve" in change) {
          body.push(t(chooseRouter ? "topo.drop_local" : binding ? "topo.bind_note" : "topo.copy_local"));
          if (routerNameMasked) body.push(routerChoice);
          if (!masked && (!chooseRouter || !routerNameMasked)) body.push(chooseRouter ? routerChoice : localName);
        } else {
          body.push("nickname" in change ? t("topo.nickname") + " · " + change.nickname
            : t(local ? "topo.drop_local" : "topo.restore_note"));
          if (local && "nickname" in change) body.push(storage);
        }
        if (!local && !chooseRouter && unconfirmedWrite(ctx.store.state.scheduler, ["deviceNickname"])) body.push(t("ctl.experimental_note"));
        if (!await ctx.confirm({ title, body, confirmLabel: "nickname" in change ? t("common.save") : title, tone: "warning" })) return;
        if (!dialog.open || !current()) return;
        if (!selected()) {
          dialog.close();
          return ctx.toast(t("topo.name_stale"), "warning");
        }
        const result = await ctx.api.deviceNickname({ ...change, confirm: true });
        dialog.close();
        await finishNickname(ctx, current, result, selected);
        // The router refused the name for good and FengSui kept it: say it did not reach the router
        if (current() && !local && result.storage === "local" && !("resolve" in change && change.resolve === "router")) ctx.toast(t("topo.name_fell_back"), "warning");
      } catch (err) {
        ctx.toast(ctx.describeError(err), "error");
      } finally { busy = false; }
    });
  };
  if (conflict) {
    const choice = (source: "local" | "router", name: string) => {
      const button = h("button", { class: "btn btn-sm btn-outline rounded-lg", attrs: { type: "button" },
        data: { name: source } }, source === "local" ? localChoice : t("topo.use_router"));
      button.addEventListener("click", () => apply(button, { revision, resolve: source }));
      return h("div", { class: "space-y-2" },
        h("p", { class: "text-xs muted" }, t(source === "local" ? "topo.local_name" : "topo.router_name")),
        h("p", { class: "font-medium break-all", attrs: { dir: "auto" } }, name || t("topo.unnamed")),
        h("p", { class: "text-xs muted" }, t(source === "router" ? "topo.drop_local" : binding ? "topo.bind_note" : "topo.copy_local")), button);
    };
    const choices = h("div", { class: "space-y-4" });
    const reveal = () => choices.replaceChildren(choice("router", routerChoice), choice("local", localName));
    if (masked) {
      const button = h("button", { class: "btn btn-sm btn-outline rounded-lg", data: { name: "reveal" }, attrs: { type: "button" } },
        t("topo.show_names"));
      button.addEventListener("click", reveal);
      choices.append(button);
    } else reveal();
    form.replaceChildren(h("h2", { class: "font-semibold", attrs: { id: "nicknameTitle" } }, t(binding ? "topo.check_name" : "topo.name_conflict")),
      h("p", { class: "text-sm muted break-words" }, who), h("p", { class: "text-sm" }, t(binding ? "topo.unbound_note" : "topo.conflict_note")),
      choices, h("div", { class: "flex justify-end" }, cancel));
  }
  field.addEventListener("input", validate);
  cancel.addEventListener("click", () => dialog.close());
  restore.addEventListener("click", () => apply(restore, { revision, restore: true }));
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!conflict && validDeviceName(field.value) && !save.disabled) apply(save, { revision, nickname: field.value });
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
  if (!conflict) field.select();
}
