import type { AppContext } from "./context.ts";
import { h, icon } from "./dom.ts";

/**
 * The way to the plans: the wide entry that stays reachable after a write is disabled or the router is
 * replaced, or with a label of its own the small button in the head of the card that lists them.
 */
export function scheduleButton(ctx: AppContext, label?: string): HTMLButtonElement {
  return h("button", {
    class: label ? "btn btn-ghost btn-xs rounded-lg gap-1" : "btn btn-sm btn-soft rounded-xl w-full justify-start gap-2",
    attrs: { type: "button" }, data: { action: "open-schedules" },
    on: { click: () => void ctx.panel(import("./access-schedules.ts")).then(
      panel => panel.openSchedules(ctx), (err: unknown) => ctx.toast(ctx.describeError(err), "error")) },
  }, label ? icon("plus") : icon("history", "text-primary"), label ?? ctx.t("topo.schedules"));
}
