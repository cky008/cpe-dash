import { DASH } from "../core/format.ts";
import { accessMode, carrierChips, signalBars } from "../core/rf.ts";
import { airplaneLine, roamingLine, simPinLine, simSlotText, simStateLine } from "../core/status-view.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";
import type { AppContext } from "./context.ts";
import { byId, h, icon, mount } from "./dom.ts";
import { cardHead, kv, toneSpan } from "./widgets.ts";
import { withHelp } from "./help.ts";

const SIM_KEYS: Readonly<Record<string, MessageKey>> = { "1": "op.sim_ready", "0": "op.sim_invalid", "255": "op.sim_absent" };

/** Four signal bars; `role="img"` so the label (which says how many are lit) is read out. */
function signalBarsEl(ctx: AppContext, level: number): HTMLElement {
  const heights = ["h-[30%]", "h-[52%]", "h-[76%]", "h-full"];
  const label = ctx.t("op.signal_bars", { level });
  return h(
    "span",
    { class: "inline-flex items-end gap-[2px] h-3.5", title: label, attrs: { role: "img", "aria-label": label } },
    ...heights.map((height, i) => h("i", { class: `w-[3px] rounded-sm ${height} ${i < level ? "bg-base-content/75" : "bg-base-content/15"}` }))
  );
}

/** Operator & SIM card and the 3CA capsule (`PCC B1(20M) + SCC B3(20M) + 5G N78(100M)`). */
export function mountOperatorCards(ctx: AppContext): void {
  const operatorRoot = byId("operatorCard");
  const caRoot = byId("caCard");

  const render = (): void => {
    const telemetry = ctx.store.state.telemetry;
    const rf = telemetry?.rf;
    const device = telemetry?.device;
    const mode = rf ? accessMode(rf) : "NONE";
    const chips = rf ? carrierChips(rf) : [];
    const status = telemetry?.status ?? null;
    const sim = simStateLine(status?.sim ?? null, ctx.t);
    const slot = simSlotText(status?.sim ?? null, ctx.t);
    const pin = simPinLine(status?.sim ?? null, ctx.t);
    const roaming = roamingLine(status?.roaming ?? null, ctx.t);
    const airplane = airplaneLine(status?.airplaneMode ?? null, ctx.t);
    mount(
      operatorRoot,
      cardHead(ctx.t("op.title"), rf ? signalBarsEl(ctx, signalBars(rf)) : null),
      h(
        "div",
        { class: "fs-card-body" },
        h(
          "div",
          { class: "flex items-baseline gap-2 mb-2" },
          h("span", { class: "text-xl font-bold truncate" }, rf?.operatorName || DASH),
          h("span", { class: "num text-xs faint" }, rf?.plmnNumeric ?? "")
        ),
        kv(withHelp(ctx, ctx.t("op.mode"), "nsa-sa"), h("span", { class: `fs-badge ${mode === "SA" || mode === "NSA" ? "text-primary" : ""}` }, ctx.t(`ca.mode_${mode}`)), "text-right"),
        // The SIM card's own state where the router names it, else HiLink's status code
        kv(ctx.t("op.sim"), sim ? toneSpan(sim) : device ? ctx.t(SIM_KEYS[device.simStatus] ?? "common.unknown") : DASH, "text-right"),
        slot ? kv(withHelp(ctx, ctx.t("op.sim_slot"), "esim"), slot, "text-right") : null,
        pin ? kv(withHelp(ctx, ctx.t("op.sim_pin"), "sim-pin"), toneSpan(pin), "text-right") : null,
        roaming ? kv(withHelp(ctx, ctx.t("op.roaming"), "roaming"), toneSpan(roaming), "text-right") : null,
        airplane ? kv(withHelp(ctx, ctx.t("op.airplane"), "airplane-mode"), toneSpan(airplane), "text-right") : null,
        kv(
          ctx.t("op.connection"),
          device
            ? device.connectionInferred ? h("span", { class: "text-base-content/70" }, ctx.t("op.serving_only"))
            : device.connectionStatus === "901"
              ? h("span", { class: "text-success" }, ctx.t("op.connected"))
              : h("span", { class: "text-warning" }, device.connectionStatus ? ctx.t("op.disconnected", { code: device.connectionStatus }) : ctx.t("op.disconnected_plain"))
            : DASH,
          "text-right"
        )
      )
    );

    const totalBw = rf?.totalAggregatedBandwidthMhz ?? 0;
    mount(
      caRoot,
      // Where the bands in use are read is where a band lock is reached from
      cardHead(withHelp(ctx, ctx.t("ca.title"), "ca"), h("button", { class: "btn btn-ghost btn-xs rounded-lg gap-1", attrs: { type: "button" }, data: { action: "router-cellular" }, on: { click: () => ctx.routerSettings({ group: "cellular" }) } }, icon("sliders"), ctx.t("rs.cellular"))),
      h(
        "div",
        { class: "fs-card-body space-y-3" },
        chips.length > 0
          ? h(
              "div",
              // A list, named: an aria-label on a plain div is not read at all
              { class: "fs-ca", attrs: { role: "list", "aria-label": ctx.t("ca.title") } },
              ...chips.map((chip) => h("span", { class: "fs-ca-chip", data: { rat: chip.rat, role: chip.role }, title: `ARFCN ${chip.arfcn}`, attrs: { role: "listitem" } }, chip.label))
            )
          : h("div", { class: "text-sm muted" }, ctx.t("ca.none")),
        h(
          "div",
          { class: "flex items-center justify-between text-sm" },
          h("span", { class: "font-semibold" }, rf ? (rf.caActive && rf.caComponentCount > 1 ? ctx.t("ca.active", { count: rf.caComponentCount, bandwidth: totalBw }) : ctx.t("ca.single", { bandwidth: totalBw })) : DASH),
          h(
            "span",
            { class: "inline-flex items-center gap-1.5 text-xs font-semibold" },
            h("span", { class: `fs-dot ${mode === "SA" || mode === "NSA" ? "text-primary is-pulsing" : "faint"}` }),
            ctx.t(`ca.mode_${mode}`)
          )
        )
      )
    );
  };

  ctx.store.subscribe("telemetry", render);
  ctx.tr.onChange(render);
  render();
}
