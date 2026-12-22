import { accessHosts } from "../../../src/access-state.ts";
import { type ListChange, type WifiPlace, accessTrail, deviceSample, listRestricts, partReadAt, placeReturn } from "../core/access-evidence.ts";
import { firewallStatus, texts } from "./access-result.ts";
import type { AppContext } from "./context.ts";
import { h } from "./dom.ts";
import { deviceLabel } from "./sensitive.ts";

/** With the date: a list read yesterday must not look like one read today. */
export function stamp(ctx: AppContext, atMs: number): string {
  return new Date(atMs).toLocaleString(ctx.tr.locale, { hour12: false });
}

/** When each part was read. After a write only that part is new, and a part that was not read says so. */
export function readTimes(ctx: AppContext): HTMLElement {
  const t = texts(ctx);
  const { accessControl: lists, topology } = ctx.store.state;
  const line = (part: string, atMs: number | null) => h("div", null, atMs === null ? t("part_unread", { part }) : t("part_read", { part, time: stamp(ctx, atMs) }));
  return h("div", { class: "text-[0.6875rem] faint", data: { readTimes: "" } },
    lists ? line(t("part_wifi"), partReadAt(lists, "wifi")) : null,
    // A router whose firewall list is never read has its own note further down
    lists && lists.firewallMacFilter !== undefined ? line(t("part_firewall"), partReadAt(lists, "firewall")) : null,
    lists && !lists.timeRules.knownAbsent ? line(t("rules_title"), partReadAt(lists, "timeRules")) : null,
    topology ? line(t("part_hosts"), topology.capturedAtMs) : null);
}

/**
 * One device, one line per kind of evidence. `sinceMs: null`: nobody knows when the list last changed,
 * so no reading of the device can be set against it. `restored` adds whether it is back where it was,
 * which a restored list alone does not show.
 */
export function deviceLines(ctx: AppContext, macAddress: string, opts: { sinceMs: number | null; restored?: { before: WifiPlace | null } }): HTMLElement {
  const t = texts(ctx);
  if (opts.sinceMs === null) return h("p", { class: "text-xs muted", data: { evidence: "unknown" } }, t("ev_internet"));
  const sample = deviceSample(ctx.store.state.topology, macAddress, opts.sinceMs);
  const time = sample.atMs === null ? "" : stamp(ctx, sample.atMs);
  const lines = [sample.state === "unread" ? t("ev_unread") : t(`ev_${sample.state}`, { time })];
  if (opts.restored && sample.state === "online") {
    const back = placeReturn(opts.restored.before, sample.place);
    lines.push(t(back === "changed" ? sample.place === "node" ? "ev_place_node" : "ev_place_router" : "ev_place_check"));
  }
  if (sample.rateMbps) lines.push(t("ev_rate", { rate: sample.rateMbps }));
  lines.push(t("ev_internet"));
  return h("ul", { class: "text-xs muted space-y-0.5", data: { evidence: sample.state } }, ...lines.map(line => h("li", null, line)));
}

function changeCard(ctx: AppContext, change: ListChange): HTMLElement {
  const { layer, macAddress, restricted, atMs, before } = change;
  const t = texts(ctx);
  const { accessControl, topology } = ctx.store.state;
  const host = accessHosts(topology?.hosts ?? []).get(macAddress);
  const now = listRestricts(accessControl, layer, macAddress);
  const inactive = layer === "firewall" && restricted ? firewallStatus(ctx, accessControl) : "";
  return h("div", { class: "rounded-xl bg-base-200/60 p-3 space-y-1 break-words", data: { change: layer } },
    h("div", { class: "text-sm font-medium" }, deviceLabel(ctx, host?.displayName ?? "", macAddress)),
    h("div", { class: "text-xs" }, t(`ev_${layer}_${restricted ? "on" : "off"}`, { time: stamp(ctx, atMs) })),
    now !== null && now !== restricted ? h("div", { class: "text-xs text-warning", data: { superseded: "" } }, t("ev_superseded")) : null,
    inactive ? h("div", { class: "text-xs text-warning" }, inactive) : null,
    deviceLines(ctx, macAddress, { sinceMs: atMs, ...(layer === "wifi" && !restricted ? { restored: { before } } : {}) }));
}

/** The changes made on this page: the list, the device and its place are three separate results. */
export function recentChanges(ctx: AppContext): HTMLElement | null {
  const changes = accessTrail.recent(ctx.store.state.accessControl?.routerRevision);
  if (!changes.length) return null;
  const t = texts(ctx);
  return h("section", { class: "space-y-2", data: { section: "changes" } },
    h("h4", { class: "font-semibold" }, t("ev_title")),
    h("p", { class: "text-xs muted" }, t("ev_note")),
    ...changes.map(change => changeCard(ctx, change)));
}
