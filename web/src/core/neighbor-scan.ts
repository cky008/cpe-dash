import type { SchedulerStatusSnapshot } from "../../../src/api-contract.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";
import { unavailableSection, writeState } from "./device-access-view.ts";

/**
 * Whether the nearby-cells panel offers the router's own scan: only where the daemon says the write is
 * on. Not yet known counts as no, since most routers have none; one under way keeps its button.
 */
export function routerScanOffered(scheduler: SchedulerStatusSnapshot | null, scanning: boolean): boolean {
  const state = writeState(scheduler, "neighborScan");
  return scanning || state === "enabled" || state === "verified";
}

/** The section this router does not provide, unless a scan of its own found cells all the same: those are shown. */
export function missingNeighbors(scheduler: SchedulerStatusSnapshot | null, offered: boolean, count = 0): { code: string | null } | null {
  return offered && count > 0 ? null : unavailableSection(scheduler, "neighbors");
}

/** What the owner is told of a scan: how many cells, or that there were none and the earlier list was kept. */
export function routerScanResult(t: (key: MessageKey, params?: Record<string, string | number>) => string, count: number): { found: boolean; text: string } {
  return count > 0 ? { found: true, text: t("nb.router_scan_found", { cells: t("nb.count", { count }) }) } : { found: false, text: t("nb.router_scan_none") };
}
