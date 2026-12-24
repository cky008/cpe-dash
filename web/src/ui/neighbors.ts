import type { GlobalTelemetrySnapshot, NeighborCellEntry } from "../../../src/api-contract.ts";
import { checkCellLockInput, parseBandNumber } from "../../../src/rf-bounds.ts";
import { loaded } from "../core/feedback.ts";
import { DASH, formatAgo, formatSigned } from "../core/format.ts";
import { bandLabel, gaugeFraction, qualityLevel } from "../core/rf.ts";
import type { CellLockPrefill } from "./cell-lock.ts";
import type { AppContext } from "./context.ts";
import { byId, h, icon, markBusy, mount, perFrame, setText } from "./dom.ts";
import { meter, qualityReading } from "./gauge.ts";
import { isDriverFamily } from "../../../src/router-family.ts";
import { canWrite, unconfirmedWrite } from "../core/device-access-view.ts";
import { missingNeighbors, routerScanOffered, routerScanResult } from "../core/neighbor-scan.ts";
import { cardHead, emptyState, unavailableState } from "./widgets.ts";
import { withHelp } from "./help.ts";

type RatFilter = "all" | "LTE" | "NR";
// Numbers the hidden reasons under the lock buttons that cannot lock, for their ids
let lockReasons = 0;

function safeBand(band: string): number | null {
  try {
    return parseBandNumber(band);
  } catch {
    return null;
  }
}

/** `rat|arfcn|pci` keys of every serving carrier (PCC, CA components, secondary cells). */
function servingKeys(telemetry: GlobalTelemetrySnapshot | null): Set<string> {
  const keys = new Set<string>();
  if (!telemetry) return keys;
  const rf = telemetry.rf;
  const dl = /DL:\s*(\d+)/i.exec(rf.earfcnRaw)?.[1];
  if (dl && rf.pci !== null) keys.add(`LTE|${dl}|${rf.pci}`);
  for (const cell of [...rf.lteScc, ...rf.nrScc]) {
    if (cell.arfcn !== null && cell.pci !== null) keys.add(`${cell.rat}|${cell.arfcn}|${cell.pci}`);
  }
  return keys;
}

/** The cell-lock form is a lazy chunk: most visits never open it. */
function openCellLock(ctx: AppContext, prefill: CellLockPrefill | null): void {
  void loaded(import("./cell-lock.ts")).then((m) => m.openCellLockDialog(ctx, prefill), (err: unknown) => ctx.toast(ctx.describeError(err), "error"));
}

/** 4G / 5G neighbor table with RSRP gradient bars and a guarded "lock to this cell" per row. */
export function mountNeighbors(ctx: AppContext): void {
  const root = byId("neighborsCard");
  let filter: RatFilter = "all";
  let agoLabel: HTMLElement | null = null;
  // Kept here, not on the button: a redraw while the router scans keeps the button busy, so a
  // second press cannot start a second full-band scan
  let scanning = false;
  // The same for the router's own scan, which takes it offline: from its confirmation to its answer
  let routerScanning = false;
  // Serving cells as last drawn: a telemetry frame redraws the table only when they change
  let servingDrawn = "";

  const scan = async (): Promise<void> => {
    if (scanning) return;
    scanning = true;
    render();
    try {
      const res = await ctx.api.scanNeighbors();
      ctx.store.update({ neighbors: res.neighbors, scheduler: res.schedulerStatus }, ["neighbors", "scheduler"]);
    } catch (err) {
      ctx.toast(ctx.describeError(err), "error");
    } finally {
      scanning = false;
      render();
    }
  };

  const routerScan = async (): Promise<void> => {
    if (routerScanning) return;
    const body = [ctx.t("nb.router_scan_body")];
    if (unconfirmedWrite(ctx.store.state.scheduler, ["neighborScan"])) body.push(ctx.t("ctl.experimental_note"));
    // Looked at again after the answer: a second press may have asked meanwhile
    if (!(await ctx.confirm({ title: ctx.t("nb.router_scan_title"), body, confirmLabel: ctx.t("nb.router_scan"), tone: "warning" })) || routerScanning) return;
    routerScanning = true;
    render();
    try {
      const { neighbors } = await ctx.api.routerCellScan();
      const { found, text } = routerScanResult(ctx.t, neighbors.totalCount);
      if (found) ctx.store.update({ neighbors }, ["neighbors"]);
      ctx.toast(text, found ? "success" : "warning");
    } catch (err) {
      ctx.toast(ctx.describeError(err), "error");
    } finally {
      routerScanning = false;
      render();
    }
  };

  const row = (cell: NeighborCellEntry, serving: boolean, locked: boolean, otherBrand: boolean): HTMLElement => {
    const level = qualityLevel("rsrp", cell.rsrpDbm);
    const band = safeBand(cell.band);
    // Another brand's driver takes any 3GPP band and always one cell (the dialog checks the channel); another HiLink
    // model the sides of its lock-freq, LTE in the bands it advertises (the dialog checks the channel); the verified router its own bands
    const device = ctx.store.state.scheduler?.device;
    const hilinkSides = otherBrand ? null : (device?.lockRats ?? null);
    const advertised = device?.lteBands ?? [];
    const lockable =
      band !== null &&
      cell.arfcn !== null &&
      (otherBrand
        ? cell.pci !== null
        : hilinkSides
          ? hilinkSides.includes(cell.rat) && (cell.rat !== "LTE" || advertised.length === 0 || advertised.includes(band))
          : checkCellLockInput({ rat: cell.rat, band, arfcn: cell.arfcn, pci: cell.pci }).ok);
    const lockBtn = h(
      "button",
      {
        class: "btn btn-ghost btn-xs rounded-md gap-1 text-warning",
        attrs: { type: "button" },
        data: { focusKey: `nb-lock-${cell.rat}-${cell.arfcn ?? "x"}-${cell.pci ?? "x"}` },
        title: lockable ? ctx.t("nb.lock") : ctx.t(otherBrand ? "nb.no_pci" : "nb.unsupported"),
      },
      icon("lock"),
      h("span", { class: "hidden lg:inline" }, ctx.t("nb.lock"))
    );
    // Below lg the word is hidden, so the name is set here. A lock it cannot do stays focusable
    // (aria-disabled, not disabled), so the reason in its description reaches the keyboard too
    lockBtn.setAttribute("aria-label", ctx.t("nb.lock"));
    if (!lockable) {
      const why = h("span", { class: "sr-only", attrs: { id: `nb-lock-why-${++lockReasons}` } }, lockBtn.title);
      lockBtn.append(why);
      lockBtn.setAttribute("aria-describedby", why.id);
      lockBtn.setAttribute("aria-disabled", "true");
      lockBtn.classList.add("opacity-50", "cursor-not-allowed");
    }
    lockBtn.addEventListener("click", () => {
      if (band === null || !lockable) return;
      openCellLock(ctx, { rat: cell.rat, band, arfcn: cell.arfcn, pci: cell.pci });
    });
    return h(
      "tr",
      { class: serving ? "is-serving" : "" },
      // The band label (N78 / B3) already names the RAT, so phones drop this column
      h("td", { class: "hidden sm:table-cell" }, h("span", { class: `fs-badge ${cell.rat === "NR" ? "text-primary" : ""}` }, cell.rat === "NR" ? "5G" : "4G")),
      h("td", { class: "num font-semibold" }, bandLabel(cell.rat, cell.band), serving ? h("span", { class: "fs-badge text-success ml-1.5" }, ctx.t("nb.serving")) : null),
      h("td", { class: "num" }, cell.arfcn ?? DASH),
      h("td", { class: "num" }, cell.pci ?? DASH),
      h(
        "td",
        { class: "sm:min-w-[9rem]" },
        h("div", { class: "flex items-center gap-2" }, qualityReading(ctx, level, formatSigned(cell.rsrpDbm, "dBm"), "num whitespace-nowrap sm:w-16"), h("div", { class: "flex-1 hidden sm:block" }, meter(gaugeFraction("rsrp", cell.rsrpDbm), "", true)))
      ),
      // Phones keep the columns needed to pick a cell; RAT, RSRQ and SINR appear from the sm breakpoint
      h("td", { class: "num hidden sm:table-cell" }, formatSigned(cell.rsrqDb, "dB", 1)),
      h("td", { class: "num hidden sm:table-cell" }, qualityReading(ctx, qualityLevel("sinr", cell.sinrDb), formatSigned(cell.sinrDb, "dB"))),
      h("td", { class: "text-right" }, locked ? null : lockBtn)
    );
  };

  const render = (): void => {
    const snapshot = ctx.store.state.neighbors;
    const serving = servingKeys(ctx.store.state.telemetry);
    servingDrawn = [...serving].sort().join(",");
    // No cell lock where the daemon would refuse one (not implemented for this model, or turned off by its owner)
    const locked = !canWrite(ctx.store.state.scheduler, "cellLock");
    const otherBrand = isDriverFamily(ctx.store.state.scheduler?.device.family);
    const offered = routerScanOffered(ctx.store.state.scheduler, routerScanning);
    const missing = missingNeighbors(ctx.store.state.scheduler, offered, snapshot?.totalCount);
    const scanBtn = h("button", { class: "btn btn-ghost btn-xs rounded-lg gap-1", attrs: { type: "button" }, data: { focusKey: "nb-scan" } }, icon("radar"), ctx.t(scanning ? "nb.scanning" : "nb.scan"));
    if (scanning) markBusy(scanBtn);
    scanBtn.addEventListener("click", () => void scan());
    const routerBtn = h("button", { class: "btn btn-ghost btn-xs rounded-lg gap-1", attrs: { type: "button" }, data: { focusKey: "nb-router-scan" }, title: ctx.t("nb.router_scan_body") }, icon("radar"), ctx.t(routerScanning ? "nb.scanning" : "nb.router_scan"));
    if (routerScanning) markBusy(routerBtn);
    routerBtn.addEventListener("click", () => void routerScan());
    const manualBtn = h("button", { class: "btn btn-ghost btn-xs rounded-lg gap-1", attrs: { type: "button" } }, icon("lock"), ctx.t("nb.manual"));
    manualBtn.addEventListener("click", () => openCellLock(ctx, null));
    const filters = h(
      "div",
      { class: "join" },
      ...(["all", "LTE", "NR"] as const).map((f) => {
        const button = h(
          "button",
          { class: `btn btn-xs join-item ${filter === f ? "btn-primary" : "btn-ghost"}`, attrs: { type: "button", "aria-pressed": String(filter === f) }, data: { focusKey: `nb-filter-${f}` } },
          f === "all" ? ctx.t("nb.all") : f === "NR" ? "5G NR" : "4G LTE"
        );
        button.addEventListener("click", () => {
          filter = f;
          render();
        });
        return button;
      })
    );
    // On every width: on a phone it is the card's only sign of how old the list is
    agoLabel = h("span", { class: "text-[0.6875rem] faint" });

    const cells = snapshot ? [...snapshot.nrNeighbors, ...snapshot.lteNeighbors].filter((c) => filter === "all" || c.rat === filter) : [];
    cells.sort((a, b) => (a.rat === b.rat ? (b.rsrpDbm ?? -999) - (a.rsrpDbm ?? -999) : a.rat === "NR" ? -1 : 1));

    const body = missing
      ? unavailableState(ctx.t, "radar", missing.code)
      : !snapshot
      ? emptyState("radar", ctx.t("nb.empty"), ctx.t("nb.waiting"))
      : cells.length === 0
        ? emptyState("radar", ctx.t("nb.empty"))
        : h(
            "div",
            { class: "overflow-x-auto max-h-[26rem] overflow-y-auto", data: { keepScroll: "" } },
            h(
              "table",
              { class: "fs-table" },
              // Named for a screen reader's list of tables; the card's heading is outside the table
              h("caption", { class: "sr-only" }, ctx.t("nb.title")),
              h(
                "thead",
                null,
                h(
                  "tr",
                  null,
                  ...(["nb.rat", "nb.band", "nb.arfcn", "nb.pci", "nb.rsrp", "nb.rsrq", "nb.sinr"] as const).map((k) =>
                    h("th", { class: k === "nb.rat" || k === "nb.rsrq" || k === "nb.sinr" ? "hidden sm:table-cell" : "" }, ctx.t(k))
                  ),
                  h("th", { class: "text-right" }, h("span", { class: "sr-only" }, ctx.t("nb.action")))
                )
              ),
              h("tbody", null, ...cells.map((cell) => row(cell, serving.has(`${cell.rat}|${cell.arfcn}|${cell.pci}`), locked, otherBrand)))
            )
          );

    mount(
      root,
      // A router that does not provide nearby cells has none to filter or scan for; a cell can still be locked by hand
      cardHead(withHelp(ctx, ctx.t("nb.title"), "neighbors"), agoLabel, snapshot && !missing ? h("span", { class: "text-[0.6875rem] faint" }, ctx.t("nb.count", { count: snapshot.totalCount })) : null, missing ? null : filters, locked ? null : manualBtn, missing || routerScanning ? null : scanBtn, offered ? routerBtn : null),
      h("div", { class: "fs-card-body pt-1" }, body)
    );
    updateAgo();
  };

  const updateAgo = (): void => {
    const captured = ctx.store.state.neighbors?.capturedAtMs;
    if (agoLabel && captured) setText(agoLabel, ctx.t("nb.updated", { ago: formatAgo(captured, ctx.now(), ctx.tr.locale) }));
  };

  const draw = perFrame(render);
  ctx.store.subscribe(["neighbors", "scheduler"], draw);
  // Telemetry only moves the "serving" marks: most frames leave them as they were
  ctx.store.subscribe("telemetry", () => {
    if ([...servingKeys(ctx.store.state.telemetry)].sort().join(",") !== servingDrawn) draw();
  });
  ctx.tr.onChange(render);
  ctx.onTick(updateAgo);
  render();
}
