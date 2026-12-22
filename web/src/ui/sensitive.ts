import { maskDeviceName } from "../../../src/privacy-mask.ts";
import { DASH } from "../core/format.ts";
import { type SensitiveKind, displayValue } from "../core/privacy.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";
import type { AppContext } from "./context.ts";
import { h, icon } from "./dom.ts";

/** Privacy-aware rendering of identifiers (IMEI, IMSI, numbers, IPs, MACs, cell fingerprints). */

/** A sensitive value, masked while its privacy scope is. */
export function sensitive(ctx: AppContext, kind: SensitiveKind, value: string, scope: string): HTMLElement {
  if (!value) return h("span", { class: "faint" }, DASH);
  return h("span", { class: "num select-all" }, kind === "mac" && scope === "topology" ? ctx.privacy.deviceAddress(value) : displayValue(kind, value, ctx.privacy.isMasked(scope)));
}

/** A router or a previous entry can use the address itself as the device name. */
export function visibleDeviceName(ctx: AppContext, name: string, address?: string): string {
  return ctx.privacy.isMasked("topology") ? maskDeviceName(name, address) : name;
}

/** Use one label for the option, the preview and the confirmation. */
export function deviceLabel(ctx: AppContext, name: string, address: string): string {
  const id = ctx.privacy.deviceAddress(address);
  return name && name.toUpperCase() !== address.toUpperCase() ? visibleDeviceName(ctx, name, address) + " · " + id : id;
}

/** The eye buttons' names: one per scope, so a list of the page's buttons tells them apart. */
const REVEAL_KEYS: Readonly<Record<string, MessageKey>> = {
  identity: "id.reveal_identity",
  network: "id.reveal_network",
  cell: "id.reveal_cell",
  sms: "id.reveal_sms",
};

/** Eye button that flips one privacy scope (the header button flips all of them). */
export function revealButton(ctx: AppContext, scope: string): HTMLButtonElement {
  const masked = ctx.privacy.isMasked(scope);
  const button = h(
    "button",
    {
      class: `btn btn-ghost btn-xs btn-square rounded-md ${masked ? "" : "text-primary"}`,
      title: ctx.t(masked ? "id.reveal" : "id.mask"),
      // A toggle: the name stays the same and aria-pressed says whether it is on, so it is never
      // read as "Mask, pressed"
      attrs: { type: "button", "aria-pressed": String(!masked), "aria-label": ctx.t(REVEAL_KEYS[scope] ?? "id.reveal") },
    },
    icon(masked ? "eye-off" : "eye", "text-sm")
  );
  button.addEventListener("click", () => ctx.privacy.toggleScope(scope));
  return button;
}
