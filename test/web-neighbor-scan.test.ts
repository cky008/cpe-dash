import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SchedulerStatusSnapshot } from "../src/api-contract.ts";
import type { WriteFeatureState } from "../src/device-states.ts";
import { Translator } from "../web/src/core/i18n.ts";
import { missingNeighbors, routerScanOffered, routerScanResult } from "../web/src/core/neighbor-scan.ts";
import { en } from "../web/src/i18n/en.ts";
import { zhCN } from "../web/src/i18n/zh-CN.ts";

/** The nearby-cells panel's button for the router's own scan, which takes the router offline. */

const status = (neighborScan: WriteFeatureState): SchedulerStatusSnapshot => ({ device: { features: { neighborScan } } }) as unknown as SchedulerStatusSnapshot;

describe("console: the router's own scan for nearby cells", () => {
  it("is offered only where the daemon says this router has it switched on", () => {
    assert.equal(routerScanOffered(status("enabled"), false), true);
    assert.equal(routerScanOffered(status("verified"), false), true);
    for (const state of ["disabled", "not_implemented", "unsupported", "unknown"] as const) assert.equal(routerScanOffered(status(state), false), false, state);
    assert.equal(routerScanOffered(null, false), false, "nothing known of the router yet");
  });

  it("keeps the button while a scan is under way, whatever becomes of the write meanwhile", () => {
    assert.equal(routerScanOffered(status("disabled"), true), true);
    assert.equal(routerScanOffered(null, true), true);
  });

  it("shows the cells such a scan found on a router whose own list cannot be read", () => {
    const unreadable = { device: { reads: { neighbors: { state: "unavailable", code: "404" } } } } as unknown as SchedulerStatusSnapshot;
    assert.equal(missingNeighbors(unreadable, true, 3), null);
    assert.deepEqual(missingNeighbors(unreadable, true, 0), { code: "404" });
    assert.deepEqual(missingNeighbors(unreadable, true), { code: "404" }, "no list yet");
    assert.deepEqual(missingNeighbors(unreadable, false, 3), { code: "404" }, "without the scan the panel is as it was");
  });

  it("says how many cells were found, or that there were none and the earlier list was kept", () => {
    const tr = new Translator("en", en);
    tr.add("zh-CN", zhCN);
    const t = tr.t.bind(tr);
    assert.deepEqual(routerScanResult(t, 1), { found: true, text: "The router found 1 cell" });
    assert.deepEqual(routerScanResult(t, 3), { found: true, text: "The router found 3 cells" });
    assert.deepEqual(routerScanResult(t, 0), { found: false, text: en["nb.router_scan_none"] });
    tr.setLocale("zh-CN");
    assert.deepEqual(routerScanResult(t, 3), { found: true, text: "路由器扫到 3 个小区" });
    assert.deepEqual(routerScanResult(t, 0), { found: false, text: zhCN["nb.router_scan_none"] });
  });

  it("names it apart from the plain read next to it, and says what it costs", () => {
    for (const dict of [zhCN, en]) assert.notEqual(dict["nb.router_scan"], dict["nb.scan"]);
    assert.match(zhCN["nb.router_scan"], /断网/);
    assert.match(en["nb.router_scan"], /offline/);
    assert.match(zhCN["nb.router_scan_body"], /断开约一分钟.*两分钟.*只发一次/);
    assert.match(en["nb.router_scan_body"], /about a minute.*two minutes.*sent once/);
  });
});
