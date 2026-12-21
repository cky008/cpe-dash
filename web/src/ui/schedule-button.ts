import type { AppContext } from "./context.ts";
import { h, icon } from "./dom.ts";

/** The settings entry stays reachable after a write is disabled or the router is replaced. */
export function scheduleButton(ctx: AppContext): HTMLButtonElement {
  return h("button", {
    class: "btn btn-sm btn-soft rounded-xl w-full justify-start gap-2",
    attrs: { type: "button" }, data: { action: "open-schedules" },
    on: { click: () => void ctx.panel(import("./access-schedules.ts")).then(
      panel => panel.openSchedules(ctx), (err: unknown) => ctx.toast(ctx.describeError(err), "error")) },
  }, icon("history", "text-primary"), ctx.t("topo.schedules"));
}
