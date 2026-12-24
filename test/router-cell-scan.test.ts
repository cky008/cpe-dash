import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, mock } from "node:test";
import { loadConfig } from "../src/config.ts";
import type { FengSuiCore } from "../src/core.ts";
import type { NeighborScanSnapshot } from "../src/cpe-domain.ts";
import { DriverCpeClient } from "../src/drivers/client.ts";
import { nradioProtocol } from "../src/drivers/nradio.ts";
import { zteZwrtProtocol } from "../src/drivers/zte/zwrt.ts";
import { FengSuiMcpServer, type JsonRpcSuccessResponse } from "../src/mcp-server.ts";
import { operationFeatures, permissionForRoute, toolDefinition } from "../src/operations/registry.ts";
import { LanHttp, type LanRequest } from "../src/protocols/transport.ts";
import type { RouterFamily } from "../src/router-family.ts";
import { CONTROL_HOLD_MS } from "../src/scheduler.ts";
import { CpeApiError } from "../src/session-errors.ts";
import { SseEventBus } from "../src/sse-bus.ts";
import { daemonOn, fullSession, newCheck, noWait } from "./helpers/driver-daemon.ts";
import { testHttpServer } from "./helpers/http-server.ts";
import { passLanWaits } from "./helpers/lan-waits.ts";
import { NradioPages, NRADIO_PASSWORD, NRADIO_URL, nradioRouter } from "./helpers/nradio-router.ts";
import { Nros2, SCAN_PAGE } from "./helpers/nradio-nros2.ts";
import { PINSU_PASSWORD, pinsuRouter } from "./helpers/pinsu-router.ts";
import { createStrictCpe } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";
import { ZWRT_PASSWORD, type ZwrtAnswer, type ZwrtCall, zwrtRouter } from "./helpers/zte-zwrt-router.ts";

/**
 * The router's own scan for nearby cells: a write, sent once and only when asked for with
 * `confirm: true`, whose result goes where a sweep's does. Mock routers only, placeholder cells.
 */

// The scan's waits (30 s and more) pass at once
const { waits } = passLanWaits();

const TOKEN = "cell_scan_token";
const ROUTE = "/api/neighbors/router-scan";
const URL_ZWRT = "http://192.168.0.1";
const SCAN = "nwinfo_scan_nbr";
const LTE = [{ earfcn: 1850, pci: 142, rsrp: -97 }];
const NR = [{ arfcn: 650000, pci: 211, rsrp: -90 }];

/** Waits that pass at once while the clock moves on `factor` times as far: a router slow to answer in between. */
async function withClock<T>(factor: number, work: (wait: typeof noWait) => Promise<T>): Promise<T> {
  let now = Date.now();
  const clock = mock.method(Date, "now", () => now);
  const wait = { sleep: (ms?: number): Promise<void> => ((now += (ms ?? 0) * factor), Promise.resolve()) };
  try {
    return await work(wait);
  } finally {
    clock.mock.restore();
  }
}

/**
 * A zWRT router whose lists stay empty until its scan ran, and whose scan switches mobile data off, as the
 * public record has it. `after`: how many list reads after the scan still come back empty.
 */
function scanningZwrt(opts: { model?: string; after?: number; found?: boolean; refuse?: ZwrtAnswer; dropsData?: boolean; refuseData?: boolean; version?: string } = {}) {
  let scanned = false;
  let reads = 0;
  const router = zwrtRouter({
    ...(opts.model === undefined ? {} : { model: opts.model }),
    intercept: (call: ZwrtCall) => {
      if (call.method === "get" && call.args["config"] === "zwrt_common_info" && opts.version !== undefined) return { payload: { values: { model_name: opts.model ?? "", wa_inner_version: opts.version } } };
      if (call.method === "set_wwaniface" && opts.refuseData) return { payload: { result: 5 } };
      if (call.method === SCAN) {
        if (opts.refuse) return opts.refuse;
        scanned = true;
        if (opts.dropsData !== false) router.state.wwan = { ...router.state.wwan, enable: "0", connect_status: "disconnected" };
        return { payload: { result: 0 } };
      }
      const list = call.method === "nwinfo_get_lte_nbr_contents" ? LTE : call.method === "nwinfo_get_nr5g_nbr_contents" ? NR : null;
      if (list === null) return undefined;
      if (scanned && list === LTE) reads += 1;
      return { payload: { cells: scanned && opts.found !== false && reads > (opts.after ?? 0) ? list : [] } };
    },
  });
  const count = (method: string): number => router.calls.filter((call) => call.method === method).length;
  return { ...router, count, argsOf: (method: string) => router.calls.filter((call) => call.method === method).map((call) => call.args) };
}

async function serve(core: FengSuiCore) {
  const dir = tempDir("fengsui-cell-scan-");
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, ["CPE_URL=http://192.168.0.1", "CPE_PASSWORD=unused", `API_TOKEN=${TOKEN}`, "WEB_HOST=127.0.0.1", "WEB_PORT=0", `STATE_FILE=${path.join(dir, "state.json")}`, `STATIC_DIR=${path.join(dir, "no-static")}`].join("\n"));
  const sseBus = new SseEventBus({ heartbeatMs: 2000 });
  const mcp = new FengSuiMcpServer({ core, allowMutations: true });
  const server = testHttpServer({ config: loadConfig({ envPath, ignoreProcessEnv: true }), core, sseBus, mcpServer: mcp });
  const { host, port } = await server.listen();
  let id = 0;
  const rpc = async (method: string, params: Record<string, unknown>) =>
    ((await mcp.handleHttpMessage(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), {}, { readOnly: false })).body as JsonRpcSuccessResponse).result as Record<string, unknown>;
  return {
    call: async (method: "GET" | "POST", route: string, body: unknown = {}) => {
      const res = await fetch(`http://${host}:${port}${route}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    },
    tool: async (args: Record<string, unknown>) => (await rpc("tools/call", { name: "scan_nearby_cells", arguments: args })) as { isError?: boolean; structuredContent: Record<string, unknown> },
    tools: async () => ((await rpc("tools/list", {}))["tools"] as Array<{ name: string }>).map((tool) => tool.name),
    close: async () => {
      sseBus.stop();
      await server.close();
      removeTempDir(dir);
    },
  };
}

async function fixture(family: RouterFamily, fetchImpl: typeof fetch, url: string, password: string) {
  const daemon = daemonOn(family, fetchImpl, url, password);
  const api = await serve(daemon.core);
  assert.ok(await daemon.core.monitor.identifyDevice());
  return {
    ...daemon,
    ...api,
    cleanup: async () => {
      await api.close();
      await daemon.cleanup();
    },
  };
}

const cellsOf = (value: unknown): Array<[string, number | null, number | null]> => {
  const snap = value as NeighborScanSnapshot;
  return [...snap.lteNeighbors, ...snap.nrNeighbors].map((cell) => [cell.band, cell.arfcn, cell.pci]);
};
const FOUND = [
  ["B3", 1850, 142],
  ["N78", 650000, 211],
];

describe("the router's own cell scan: a confirmed write", () => {
  it("is filed as a write of its own feature, for a token that may change the router", () => {
    assert.deepEqual(operationFeatures("routerCellScan"), ["neighborScan"]);
    assert.equal(permissionForRoute("POST", ROUTE), "control");
    const tool = toolDefinition("routerCellScan");
    assert.equal(tool.name, "scan_nearby_cells");
    assert.ok(tool.inputSchema.required?.includes("confirm"));
    assert.match(tool.description, /goes offline for up to a minute while it scans, which FengSui's own 60-second sweep does not do/);
    assert.ok((CONTROL_HOLD_MS.scan_neighbors ?? 0) >= 120_000, "its session outlasts the longest scan on record");
  });

  it("is sent once, and its result is what GET /api/neighbors, the event stream and the write's record have from then on", async () => {
    const router = scanningZwrt();
    const fx = await fixture("zte-zwrt", router.mock.fetchImpl, URL_ZWRT, ZWRT_PASSWORD);
    const events: NeighborScanSnapshot[] = [];
    fx.core.monitor.on("neighbors", (snap: NeighborScanSnapshot) => events.push(snap));
    try {
      const done = await fx.call("POST", ROUTE, { confirm: true });
      assert.equal(done.status, 200);
      assert.deepEqual([done.json["ok"], done.json["note"], cellsOf(done.json["neighbors"])], [true, null, FOUND]);
      assert.equal(router.count(SCAN), 1);
      assert.deepEqual(router.argsOf(SCAN), [{}]);
      const kept = await fx.call("GET", "/api/neighbors");
      assert.deepEqual(kept.json["neighbors"], done.json["neighbors"]);
      assert.deepEqual(events.map(cellsOf), [FOUND]);
      const audit = fx.audits.find((event) => event.action === "scan_neighbors");
      assert.ok(audit, "audited");
      const write = fx.core.scheduler.genericWrites.find((entry) => entry.action === "scan_neighbors");
      assert.deepEqual([write?.feature, write?.readback, write?.endpoints], ["neighborScan", "accepted", ["zte-zwrt:zte_nwinfo_api.nwinfo_scan_nbr", "zte-zwrt:zwrt_data.set_wwaniface"]]);
      assert.doesNotMatch(fx.trail(), /1850|650000|"pci"|\b(?:142|211)\b/, "no record names a cell");
    } finally {
      await fx.cleanup();
    }
  });

  it("is never sent by a poll, a sweep or a read", async () => {
    const router = scanningZwrt();
    const fx = await fixture("zte-zwrt", router.mock.fetchImpl, URL_ZWRT, ZWRT_PASSWORD);
    try {
      await fx.core.monitor.refreshTelemetry({ ignoreCooldown: true });
      await fx.core.monitor.refreshNeighbors({ ignoreCooldown: true });
      assert.equal((await fx.call("POST", "/api/neighbors/scan")).status, 200);
      assert.equal((await fx.call("GET", "/api/neighbors")).status, 200);
      assert.ok(router.count("nwinfo_get_lte_nbr_contents") >= 2, "the sweeps read the lists");
      assert.equal(router.count(SCAN), 0);
    } finally {
      await fx.cleanup();
    }
  });

  it("is refused without confirm: true before any session, over REST and MCP", async () => {
    const router = scanningZwrt();
    const fx = await fixture("zte-zwrt", router.mock.fetchImpl, URL_ZWRT, ZWRT_PASSWORD);
    try {
      const sent = router.mock.requests.length;
      const rest = await fx.call("POST", ROUTE, {});
      assert.deepEqual([rest.status, rest.json["errorCode"]], [400, "VALIDATION_ERROR"]);
      assert.match(String(rest.json["message"]), /confirm: true/);
      assert.equal((await fx.tool({ confirm: false })).structuredContent["errorCode"], "CONFIRMATION_REQUIRED");
      await assert.rejects(fx.core.controls.scanNearbyCells({ confirm: false }), /confirm: true/);
      assert.equal(router.mock.requests.length, sent);
    } finally {
      await fx.cleanup();
    }
  });

  it("is refused once its owner turned it off, before any session", async () => {
    const router = scanningZwrt();
    const fx = await fixture("zte-zwrt", router.mock.fetchImpl, URL_ZWRT, ZWRT_PASSWORD);
    try {
      assert.ok((await fx.tools()).includes("scan_nearby_cells"), "on by default");
      fx.core.scheduler.device.setDisabledWrites([{ model: "MC8512", feature: "neighborScan" }]);
      const sent = router.mock.requests.length;
      const rest = await fx.call("POST", ROUTE, { confirm: true });
      assert.deepEqual([rest.status, rest.json["errorCode"]], [409, "DEVICE_WRITE_DISABLED"]);
      assert.equal((await fx.tool({ confirm: true })).structuredContent["errorCode"], "DEVICE_WRITE_DISABLED");
      assert.ok(!(await fx.tools()).includes("scan_nearby_cells"));
      assert.equal(router.mock.requests.length, sent);
    } finally {
      await fx.cleanup();
    }
  });

  it("is refused on a brand that has none on record, and on the verified Huawei", async () => {
    const pinsu = pinsuRouter();
    const cpe = createStrictCpe();
    for (const [family, fetchImpl, url, password, count] of [
      ["pinsu", pinsu.mock.fetchImpl, URL_ZWRT, PINSU_PASSWORD, () => pinsu.mock.requests.length],
      ["huawei", cpe.fetchImpl, "http://192.168.8.1", cpe.password, () => cpe.stats.requests.length],
    ] as const) {
      const fx = await fixture(family, fetchImpl, url, password);
      try {
        assert.equal(fx.core.scheduler.getStatus().device.features.neighborScan, "not_implemented", family);
        const sent = count();
        const rest = await fx.call("POST", ROUTE, { confirm: true });
        assert.deepEqual([rest.status, rest.json["errorCode"]], [409, "DEVICE_UNVERIFIED_READ_ONLY"], family);
        assert.equal((await fx.tool({ confirm: true })).structuredContent["errorCode"], "DEVICE_UNVERIFIED_READ_ONLY", family);
        assert.equal(count(), sent, `${family}: no session for it`);
      } finally {
        await fx.cleanup();
      }
    }
  });

  it("says when the list stays empty, sends no second scan and keeps the earlier list", async () => {
    const router = scanningZwrt({ found: false });
    const fx = await fixture("zte-zwrt", router.mock.fetchImpl, URL_ZWRT, ZWRT_PASSWORD);
    try {
      const earlier: NeighborScanSnapshot = { capturedAtIso: "2026-01-01T00:00:00.000Z", capturedAtMs: 1767225600000, lteNeighbors: [], nrNeighbors: [], totalCount: 0 };
      fx.core.monitor.keepNeighbors(earlier);
      waits.length = 0;
      const done = await fx.tool({ confirm: true });
      assert.equal(done.isError ?? false, false);
      assert.deepEqual(cellsOf(done.structuredContent["neighbors"]), []);
      assert.match(String(done.structuredContent["note"]), /found none or was not done[\s\S]*not sent again/);
      assert.equal(router.count(SCAN), 1);
      assert.ok(waits.slice(0, 6).reduce((sum, ms) => sum + ms, 0) === 45_000, "asked until 45 s after the scan");
      assert.equal(fx.core.monitor.getCachedNeighbors()?.capturedAtIso, earlier.capturedAtIso);
      const write = fx.core.scheduler.genericWrites.find((entry) => entry.action === "scan_neighbors");
      assert.deepEqual([write?.readback, write?.reason], ["unknown", "no_evidence"]);
      assert.match(JSON.stringify(fx.applied), /found none or was not done/);
    } finally {
      await fx.cleanup();
    }
  });

  it("reports the router's refusal with its code and sends nothing after it", async () => {
    const router = scanningZwrt({ refuse: { error: -32002 } });
    const fx = await fixture("zte-zwrt", router.mock.fetchImpl, URL_ZWRT, ZWRT_PASSWORD);
    try {
      const refused = await fx.call("POST", ROUTE, { confirm: true });
      assert.equal(refused.status, 502);
      assert.match(JSON.stringify(refused.json), /32002/);
      assert.equal(router.count(SCAN), 1);
      assert.equal(router.count("set_wwaniface"), 0, "mobile data was never off");
      assert.equal(router.count("nwinfo_get_lte_nbr_contents"), 0);
      assert.equal(fx.core.monitor.getCachedNeighbors(), null);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("the router's own cell scan on zWRT", () => {
  const scan = async (router: ReturnType<typeof scanningZwrt>, check = newCheck()) => ({ check, found: await router.client.withSession((s) => fullSession(s).scanNeighbors(check, noWait)) });

  for (const [model, version] of [["MC8520", "BD_ZTE_MC8520V1.0.0B05"], ["G5 TS", "BD_ZTE_V1.0.0B05"], ["DemoBox 5G", "BD_DEMOG5TSV1.0.0B05"]] as const) {
    it(`never scans on ${model} (${version}): nothing is sent, and why is said`, async () => {
      const router = scanningZwrt({ model, version });
      const check = newCheck();
      await assert.rejects(scan(router, check), /finds nothing and blocks its operator search until a restart: nothing was sent/);
      assert.deepEqual([router.count(SCAN), router.count("set_wwaniface"), check.endpoints], [0, 0, []]);
    });
  }

  it("scans on no router that does not say its model", async () => {
    const router = scanningZwrt({ model: "", version: "BD_DEMO" });
    await assert.rejects(scan(router), /did not say which model/);
    assert.equal(router.count(SCAN), 0);
  });

  it("does not scan while the mobile data switch cannot be read", async () => {
    const router = scanningZwrt();
    delete router.state.wwan["enable"];
    await assert.rejects(scan(router), /could not be read, so it could not be put back: nothing was sent/);
    assert.equal(router.count(SCAN), 0);
  });

  it("gives the scan its 30 s, then asks again until the list has a cell", async () => {
    const router = scanningZwrt({ after: 2 });
    waits.length = 0;
    const asked: number[] = [];
    const found = await router.client.withSession((s) => fullSession(s).scanNeighbors(newCheck(), { sleep: (ms) => Promise.resolve(void asked.push(ms)) }));
    assert.equal(found?.length, 2);
    assert.deepEqual(asked.slice(0, 3), [30_000, 3_000, 3_000]);
    assert.equal(router.count(SCAN), 1);
  });

  it("carries the headers the MC7530CA wants on its radio calls, and none elsewhere", async () => {
    for (const [model, mode] of [["MC7530CA", "0"], ["MC7530", undefined]] as const) {
      const router = scanningZwrt({ model });
      await scan(router);
      const sent = router.mock.requests.filter((req) => req.body.includes(SCAN));
      assert.deepEqual(sent.map((req) => req.headers["z-mode"]), [mode], model);
    }
  });

  it("asks no further once the record's time is over, however few answers came", async () => {
    const router = scanningZwrt({ found: false });
    await withClock(2, (wait) => router.client.withSession((s) => fullSession(s).scanNeighbors(newCheck(), wait)));
    assert.equal(router.count("nwinfo_get_lte_nbr_contents"), 1);
  });

  it("switches mobile data back on as it was where the scan left it off, once", async () => {
    const router = scanningZwrt();
    router.state.wwan = { ...router.state.wwan, connect_mode: "0", roam_enable: "0" };
    await scan(router);
    assert.deepEqual(router.argsOf("set_wwaniface"), [{ source_module: "web", cid: 1, connect_mode: 0, roam_enable: 0, enable: 1 }]);
    const order = router.calls.map((call) => call.method).filter((method) => method === SCAN || method === "nwinfo_get_lte_nbr_contents" || method === "set_wwaniface");
    assert.deepEqual(order, [SCAN, "nwinfo_get_lte_nbr_contents", "set_wwaniface"]);
  });

  it("says that mobile data is still off when the router refuses to switch it back on", async () => {
    const router = scanningZwrt({ refuseData: true });
    await assert.rejects(scan(router), (err: unknown) => err instanceof CpeApiError && err.code === "result5" && /turn mobile data on by hand/.test(err.message));
    assert.equal(router.count("set_wwaniface"), 1);
  });

  it("leaves mobile data alone where the router brought it back itself, or where it was off before", async () => {
    const kept = scanningZwrt({ dropsData: false });
    await scan(kept);
    assert.equal(kept.count("set_wwaniface"), 0);
    const off = scanningZwrt();
    off.state.wwan = { ...off.state.wwan, enable: "0", connect_status: "disconnected" };
    const { found } = await scan(off);
    assert.deepEqual([found?.length, off.count("set_wwaniface"), off.state.wwan["enable"]], [2, 0, "0"]);
  });

  it("switches mobile data back on before the logout when the session is cut in the middle of the scan", async () => {
    const router = scanningZwrt();
    const client = new DriverCpeClient({ protocol: zteZwrtProtocol, cpeUrl: URL_ZWRT, cpePassword: ZWRT_PASSWORD, fetchImpl: router.mock.fetchImpl, requestTimeoutMs: 2000 });
    const run = client.withSession((s) =>
      fullSession(s).scanNeighbors(newCheck(), {
        sleep: () => {
          const reason = new Error("the session was cut short");
          assert.ok(client.abortActiveSession(reason));
          return Promise.reject(reason);
        },
      })
    );
    await assert.rejects(run, /cut short/);
    const methods = router.calls.map((call) => call.method);
    assert.equal(router.count("set_wwaniface"), 1);
    assert.ok(methods.indexOf("set_wwaniface") < methods.indexOf("web_logout"), "before the logout");
    assert.equal(router.count(SCAN), 1);
  });

  it("names a scan the router answers with a result of its own as refused", async () => {
    const router = scanningZwrt({ refuse: { payload: { result: 1 } } });
    await assert.rejects(scan(router), (err: unknown) => err instanceof CpeApiError && err.code === "result1");
    assert.equal(router.count(SCAN), 1);
  });
});

describe("the scan on an NRadio with NROS 2", () => {
  const ROW = [[{ MODE: "NR", BAND: "78", EARFCN: "650000", PCI: "211", RSRP: "-90" }, { MODE: "LTE", BAND: "3", EARFCN: "1850", PCI: "142", RSRP: "-97" }]];
  const answer = (code: number, neighbour: unknown[] = []) => ({ json: { result: { code, neighbour } } });
  const CHECK = "/cgi-bin/luci/nradio/cellular/cpescan/scan_check";

  function scanning(scan: Nros2["scan"], opts: { nros2?: boolean } = {}) {
    const web = new Nros2();
    web.scan = scan;
    const router = nradioRouter({ pages: new NradioPages(), ...(opts.nros2 === false ? {} : { nros2: web }) });
    const client = new DriverCpeClient({ protocol: nradioProtocol, cpeUrl: NRADIO_URL, cpeUsername: "root", cpePassword: NRADIO_PASSWORD, fetchImpl: router.mock.fetchImpl, requestTimeoutMs: 2000 });
    const run = async (check = newCheck(), wait = noWait) => ({ check, found: await client.withSession((s) => fullSession(s).scanNeighbors(check, wait)) });
    return { ...router, web, client, run };
  }

  it("asks once with the module's name and a fresh scan, and takes the list the answer carries", async () => {
    const router = scanning({ answer: answer(0, ROW), checks: [] });
    const { check, found } = await router.run();
    assert.deepEqual(router.web.scanWrites, [{ model: "cpe", force: "1" }]);
    assert.deepEqual(found?.map((cell) => [cell.rat, cell.band, cell.arfcn, cell.pci]), [["NR", 78, 650000, 211], ["LTE", 3, 1850, 142]]);
    assert.equal(router.web.scanChecks, 0);
    assert.deepEqual(check.endpoints, [`nradio:${SCAN_PAGE}`]);
  });

  it("only asks whether it is done after an empty answer, or one that never came, until it is", async () => {
    for (const first of [answer(0), { status: 504, text: "" }]) {
      const router = scanning({ answer: first, checks: [answer(-1), { status: 502, text: "" }, answer(0, ROW), answer(0)] });
      const { found } = await router.run();
      assert.equal(found?.length, 2);
      assert.deepEqual([router.web.scanWrites.length, router.web.scanChecks], [1, 3]);
    }
  });

  it("takes an empty list from a scan that is done, and stops asking after two minutes of one that is not", async () => {
    const done = scanning({ answer: answer(0), checks: [answer(0)] });
    assert.deepEqual((await done.run()).found, []);
    assert.deepEqual([done.web.scanWrites.length, done.web.scanChecks], [1, 1]);
    const never = scanning({ answer: answer(0), checks: [answer(-1)] });
    assert.deepEqual((await never.run()).found, []);
    assert.deepEqual([never.web.scanWrites.length, never.web.scanChecks], [1, 60]);
    // The two minutes are the clock's, for a router slow to answer each question
    const slow = scanning({ answer: answer(0), checks: [answer(-1)] });
    await withClock(4, (wait) => slow.run(newCheck(), wait));
    assert.equal(slow.web.scanChecks, 15);
  });

  it("gives the scan more than its 60 s to answer", async () => {
    const router = scanning({ answer: answer(0, ROW), checks: [] });
    const asked: Array<number | undefined> = [];
    const request = LanHttp.prototype.request;
    const seen = mock.method(LanHttp.prototype, "request", function (this: LanHttp, req: LanRequest) {
      if (req.path === SCAN_PAGE) asked.push(req.timeoutMs);
      return request.call(this, req);
    });
    try {
      await router.run();
    } finally {
      seen.mock.restore();
    }
    assert.deepEqual(asked, [65_000]);
  });

  it("reports a refusal with its code and asks nothing after it", async () => {
    for (const [first, code] of [[{ status: 403, text: "" }, "http403"], [answer(-2), "-2"]] as const) {
      const router = scanning({ answer: first, checks: [answer(0, ROW)] });
      await assert.rejects(router.run(), (err: unknown) => err instanceof CpeApiError && err.code === code);
      assert.deepEqual([router.web.scanWrites.length, router.web.scanChecks], [1, 0]);
    }
  });

  it("gives the first failure when nothing answers after it", async () => {
    const router = scanning({ answer: { status: 504, text: "" }, checks: [{ status: 404, text: "" }] });
    await assert.rejects(router.run(), /scaninfo: HTTP 504/);
    assert.equal(router.web.scanWrites.length, 1);
  });

  it("sends nothing to the first generation, in the session or past the gate", async () => {
    const router = scanning(null, { nros2: false });
    await assert.rejects(router.run(), /first generation of NROS.*nothing was sent/);
    assert.ok(!router.mock.requests.some((req) => req.path.includes("cpescan")));
    const fx = await fixture("nradio", router.mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD);
    try {
      assert.equal((await fx.call("POST", ROUTE, { confirm: true })).json["errorCode"], "DEVICE_UNVERIFIED_READ_ONLY");
      assert.ok(!router.mock.requests.some((req) => req.path.includes("cpescan")));
    } finally {
      await fx.cleanup();
    }
  });

  it("is never sent by a read, and its result is what GET /api/neighbors has", async () => {
    const router = scanning({ answer: answer(0, ROW), checks: [] });
    const fx = await fixture("nradio", router.mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD);
    try {
      await fx.core.monitor.refreshTelemetry({});
      await fx.core.monitor.refreshNeighbors({});
      assert.ok(!router.mock.requests.some((req) => req.path === SCAN_PAGE || req.path === CHECK));
      assert.equal((await fx.call("POST", ROUTE, { confirm: true })).status, 200);
      assert.deepEqual(cellsOf((await fx.call("GET", "/api/neighbors")).json["neighbors"]), [["B3", 1850, 142], ["N78", 650000, 211]]);
      assert.equal(router.web.scanWrites.length, 1);
    } finally {
      await fx.cleanup();
    }
  });
});
