import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { CpeControlValidationError } from "../src/control-error.ts";
import type { ExperimentalLockChange, LinkChangeNotice, SavedBandSetting } from "../src/cpe-controls.ts";
import { DeviceReadOnlyError } from "../src/scheduler.ts";
import { type WriteCheck, newWriteCheck } from "../src/device-access.ts";
import type { DriverBandLockTarget, DriverSession } from "../src/drivers/types.ts";
import { LanHttp } from "../src/protocols/transport.ts";
import { CpeApiError } from "../src/session-errors.ts";
import { daemonOn } from "./helpers/driver-daemon.ts";
import { PRO, fiberhomeProRouter } from "./helpers/fiberhome-pro-router.ts";
import { FIBERHOME_PASSWORD, FIBERHOME_URL } from "./helpers/fiberhome-router.ts";

/**
 * What FengSui writes on FiberHome's Pro series, from public records (docs/dev/sources.md): the nodes
 * of the router's own page, each write read back by node. Mock routers and placeholders only.
 */

type Router = ReturnType<typeof fiberhomeProRouter>;

const refused = (err: unknown): boolean => err instanceof CpeApiError && err.code === "refused";
/** A router whose cellular connection is down (a rollback reads it first). */
const OFFLINE = { [PRO.wanStatus]: "Disconnected" };

let pauses: number[] = [];
let sleep: { mock: { restore: () => void } };
before(() => {
  // The time a setting gets to show passes at once here
  sleep = mock.method(LanHttp.prototype, "sleep", async (ms: number) => void pauses.push(ms));
});
after(() => sleep.mock.restore());

/** One write in a session of its own: its record, and the error it ended with. */
async function run(router: Router, write: (s: DriverSession, check: WriteCheck) => Promise<unknown>): Promise<{ check: WriteCheck; error: unknown }> {
  const check = newWriteCheck();
  pauses = [];
  const error: unknown = await router.client.withSession((s) => write(s, check)).then(() => null, (err: unknown) => err);
  return { check, error };
}

const daemonFor = (router: Router) => daemonOn("fiberhome", router.mock.fetchImpl, FIBERHOME_URL, FIBERHOME_PASSWORD, "admin");

/** A write the owner has switched off is refused with nothing sent, not even a login. */
async function refusedWhenOff(feature: "bandLock" | "cellLock" | "networkMode" | "airplaneSwitch", write: (daemon: ReturnType<typeof daemonFor>) => Promise<unknown>): Promise<void> {
  const router = fiberhomeProRouter();
  const daemon = daemonFor(router);
  try {
    await daemon.core.monitor.identifyDevice();
    const { device } = daemon.core.scheduler;
    assert.equal(device.writeState(feature), "enabled", "on by default");
    device.setDisabledWrites([{ model: "LG6851F", feature }]);
    const requests = router.mock.requests.length;
    await assert.rejects(write(daemon), (err: unknown) => err instanceof DeviceReadOnlyError && err.errorCode === "DEVICE_WRITE_DISABLED" && err.feature === feature);
    assert.equal(router.mock.requests.length, requests);
  } finally {
    await daemon.cleanup();
  }
}

describe("fiberhome Pro: band lock", () => {
  const lock = (target: Partial<DriverBandLockTarget>) => (s: DriverSession, check: WriteCheck) => s.setBandLock({ lte: "all", nr: null, networkMode: null, ...target }, check);
  const URLS = { enable: PRO.bandSwitch, band4: PRO.lteBands, band5: PRO.nrBands };

  it("writes the switch and both lists in one request, and reads the three nodes back", async () => {
    const router = fiberhomeProRouter();
    const { check, error } = await run(router, lock({ lte: [3, 1], nr: [78] }));
    assert.equal(error, null);
    assert.deepEqual(router.state.writes, [{ method: "set_value_by_xmlnode", data: { url: URLS, value: { enable: "1", band4: "1,3", band5: "78" } } }]);
    assert.deepEqual([check.endpoints, check.readback, check.forms, pauses], [["fiberhome:set_value_by_xmlnode"], "match", undefined, []]);
    const state = await router.client.withSession((s) => s.lockState());
    assert.deepEqual([state?.lteBands, state?.nrBands, state?.lteCell, state?.nrCell], [[1, 3], [78], { locked: false }, { locked: false }]);
  });

  it("sends the side left out as the router has it, and an unlocked side as empty text", async () => {
    const router = fiberhomeProRouter({ nodes: { [PRO.bandSwitch]: "1", [PRO.lteBands]: "1", [PRO.nrBands]: "78" } });
    await run(router, lock({ lte: [3] }));
    await run(router, lock({ lte: "all", nr: [41] }));
    assert.deepEqual(router.state.writes.map((w) => w.data["value"]), [{ enable: "1", band4: "3", band5: "78" }, { enable: "1", band4: "", band5: "41" }]);
  });

  it("takes the lock off with the switch alone: the lists the router keeps lock nothing", async () => {
    for (const off of [lock({ lte: "all", nr: "all" }), (s: DriverSession, check: WriteCheck) => s.unlockAll(check)]) {
      const router = fiberhomeProRouter({ nodes: { [PRO.bandSwitch]: "1", [PRO.lteBands]: "1,3", [PRO.nrBands]: "78" } });
      const { check } = await run(router, off);
      assert.deepEqual(router.state.writes, [{ method: "set_value_by_xmlnode", data: { url: { enable: PRO.bandSwitch }, value: { enable: "0" } } }]);
      assert.deepEqual([check.readback, router.nodes[PRO.lteBands]], ["match", "1,3"]);
      const state = await router.client.withSession((s) => s.lockState());
      assert.deepEqual([state?.lteBands, state?.nrBands], ["all", "all"]);
    }
  });

  it("looks a second time where the router shows the lock late, and reports one it ignored without sending again", async () => {
    let late = 0;
    const slow: Router = fiberhomeProRouter({
      intercept: () => {
        late = 1;
        return { json: { success: "true" } };
      },
    });
    const inner = slow.mock.handler;
    slow.mock.handler = (req) => {
      const reply = inner(req);
      if (late > 0 && slow.state.calls.at(-1)?.method === "get_value_by_xmlnode" && req.method === "POST" && late++ === 1) Object.assign(slow.nodes, { [PRO.bandSwitch]: "1", [PRO.lteBands]: "1", [PRO.nrBands]: "" });
      return reply;
    };
    const shown = await run(slow, lock({ lte: [1] }));
    assert.deepEqual([shown.check.readback, pauses, slow.state.writes.length], ["match", [800], 1]);
    const ignoring = fiberhomeProRouter({ intercept: () => ({ json: { success: "true" } }) });
    const { check, error } = await run(ignoring, lock({ lte: [1] }));
    assert.deepEqual([error, check.readback, pauses, ignoring.state.writes.length], [null, "mismatch", [800], 1]);
  });

  it("reports a refusal, sending nothing else", async () => {
    for (const json of [{ success: "false" }, { result: "timeout" }, { ERRORSTATUS: "403" }]) {
      const router = fiberhomeProRouter({ intercept: () => ({ json }) });
      const { check, error } = await run(router, lock({ lte: [1] }));
      assert.ok(refused(error));
      assert.deepEqual([router.state.writes.length, check.readback], [1, "none"]);
    }
  });

  it("refuses before sending: a band 3GPP does not have, and a band lock over a cell lock", async () => {
    const router = fiberhomeProRouter();
    for (const target of [{ lte: [78] }, { lte: "all" as const, nr: [4] }]) assert.ok((await run(router, lock(target))).error instanceof CpeControlValidationError);
    router.nodes[PRO.cellSwitch] = "1";
    router.addRow("2", "650000", "211");
    const { error } = await run(router, lock({ lte: [1] }));
    assert.ok(error instanceof CpeControlValidationError);
    assert.match(error.message, /unlock the cell first/);
    assert.deepEqual(router.state.writes, []);
  });

  it("hands over the bands from before, read in the same session, and the rollback writes them back once", async () => {
    const router = fiberhomeProRouter({ nodes: { ...OFFLINE, [PRO.bandSwitch]: "1", [PRO.lteBands]: "1,3", [PRO.nrBands]: "78" } });
    const daemon = daemonFor(router);
    try {
      await daemon.core.monitor.refreshTelemetry();
      const changes: ExperimentalLockChange[] = [];
      daemon.core.controls.onExperimentalLock = (change) => void changes.push(change);
      await daemon.core.controls.lockBands({ lteBands: [1], nrBands: [41] });
      const saved: SavedBandSetting | null | undefined = changes[0]?.saved;
      assert.ok(saved);
      const back = await daemon.core.controls.rollBackLocks(changes[0]?.lock.updatedAtIso ?? "", saved, "band", () => true, true);
      assert.equal(back.applied, true);
      assert.deepEqual(router.state.writes.map((w) => w.data["value"]), [{ enable: "1", band4: "1", band5: "41" }, { enable: "1", band4: "1,3", band5: "78" }]);
      assert.equal(daemon.core.scheduler.genericWrites.at(-1)?.readback, "match");
    } finally {
      await daemon.cleanup();
    }
  });

  it("is refused before any session once the owner has switched it off", async () => {
    await refusedWhenOff("bandLock", (daemon) => daemon.core.controls.lockBands({ lteBands: [1] }));
  });
});

describe("fiberhome Pro: cell lock", () => {
  const NR = { rat: "NR", band: "N78", arfcn: 650000, pci: 142 } as const;
  const LTE = { rat: "LTE", band: "B3", arfcn: 1850, pci: 211 } as const;
  const lock = (target: typeof NR | typeof LTE) => (s: DriverSession, check: WriteCheck) => s.setCellLock({ ...target, band: Number(target.band.slice(1)), scsKhz: target.rat === "NR" ? 30 : null }, check);
  const row = (value: Record<string, unknown>) => ({ method: "add_set_xmlnode", data: { url: PRO.cells, setNode: { url: { act: "act", arfcn: "arfcn", pci: "pci" }, value } } });
  const lockSwitch = (value: string) => ({ method: "set_value_by_xmlnode", data: { url: { LockEnable: PRO.cellSwitch }, value: { LockEnable: value } } });
  /** Rows as numbers only, or only as text: the router says yes to the other and stores nothing. */
  const takesOnly = (type: "string" | "number") => fiberhomeProRouter({
    intercept: (method, data) => {
      const value = method === "add_set_xmlnode" ? (data["setNode"] as { value: Record<string, unknown> }).value : null;
      return value !== null && typeof value["arfcn"] !== type ? { json: { success: "true" } } : undefined;
    },
  });

  it("puts the cell into the table, then the switch on, and reads both back", async () => {
    for (const [target, act] of [[NR, "2"], [LTE, "1"]] as const) {
      const router = fiberhomeProRouter();
      const { check, error } = await run(router, lock(target));
      assert.equal(error, null);
      assert.deepEqual(router.state.writes, [row({ act, arfcn: String(target.arfcn), pci: String(target.pci) }), lockSwitch("1")]);
      assert.deepEqual([check.readback, check.forms?.map((f) => `${f.form} ${f.result}`), pauses], ["match", ["text applied"], []]);
      const state = await router.client.withSession((s) => s.lockState());
      const locked = { locked: true, arfcn: target.arfcn, pci: target.pci, band: null };
      assert.deepEqual([state?.lteCell, state?.nrCell], target.rat === "NR" ? [{ locked: false }, locked] : [locked, { locked: false }]);
    }
  });

  it("replaces the lock that is on: the switch off, the old cells out from the last, the new one in", async () => {
    const router = fiberhomeProRouter({ nodes: { [PRO.cellSwitch]: "1" } });
    router.addRow("1", "300", "211");
    router.addRow("1", "1850", "142");
    const { check } = await run(router, lock(NR));
    assert.deepEqual(router.state.writes, [
      lockSwitch("0"),
      { method: "del_xmlnode", data: { url: PRO.cells, index: 2 } },
      { method: "del_xmlnode", data: { url: PRO.cells, index: 1 } },
      row({ act: "2", arfcn: "650000", pci: "142" }),
      lockSwitch("1"),
    ]);
    assert.equal(check.readback, "match");
  });

  it("writes the numbers as numbers where the router stores no text, and starts with that form the next time", async () => {
    const router = takesOnly("number");
    const daemon = daemonFor(router);
    try {
      pauses = [];
      await daemon.core.controls.lockCell({ ...NR });
      const forms = () => daemon.core.scheduler.genericWrites.at(-1)?.forms?.map((f) => `${f.form} ${f.result}`);
      assert.equal(forms()?.at(-1), "number applied");
      assert.equal(forms()?.length, 2);
      assert.deepEqual(router.state.writes.at(-2), row({ act: "2", arfcn: 650000, pci: 142 }));
      await daemon.core.controls.unlockAllLocks();
      await daemon.core.controls.lockCell({ ...LTE });
      assert.deepEqual(forms(), ["number applied"]);
    } finally {
      await daemon.cleanup();
    }
  });

  it("goes by the read-back, whatever the answer: `code: 0` for a lock that did not take is a mismatch, and the old table is put back once", async () => {
    for (const json of [{ code: 0 }, { success: "true" }]) {
      const router = fiberhomeProRouter({ intercept: (method, data) => (method === "set_value_by_xmlnode" && JSON.stringify(data["value"]).includes('"1"') ? { json } : undefined) });
      const { check, error } = await run(router, lock(NR));
      assert.equal(error, null);
      assert.equal(check.readback, "mismatch");
      // Each form once; what the last one left in the table is taken out again
      assert.deepEqual(check.forms?.map((f) => `${f.form} ${f.result}`), ["text differs", "number differs", "restore applied"]);
      assert.deepEqual([router.state.writes.filter((w) => w.method === "add_set_xmlnode").length, router.state.rows, router.nodes[PRO.cellSwitch]], [2, [], "0"]);
    }
  });

  it("does not switch the lock on over a table that did not take the cell", async () => {
    const router = fiberhomeProRouter({ intercept: (method) => (method === "add_set_xmlnode" ? { json: { code: 0 } } : undefined) });
    const { error } = await run(router, lock(NR));
    assert.match(String(error), /the cell is not in the table/);
    assert.deepEqual([router.state.writes.map((w) => w.method), router.nodes[PRO.cellSwitch]], [["add_set_xmlnode", "add_set_xmlnode"], "0"]);
  });

  it("reports a refusal of both forms", async () => {
    const router = fiberhomeProRouter({ intercept: () => ({ json: { success: "false" } }) });
    const { check, error } = await run(router, lock(NR));
    assert.ok(refused(error));
    assert.deepEqual([check.forms?.map((f) => `${f.form} ${f.result}`), router.state.rows], [["text refused", "number refused"], []]);
  });

  it("refuses before sending: a channel that is not the band's, and a cell lock over a band lock", async () => {
    const router = fiberhomeProRouter();
    assert.ok((await run(router, (s, check) => s.setCellLock({ rat: "LTE", band: 3, arfcn: 300, pci: 211, scsKhz: null }, check))).error instanceof CpeControlValidationError);
    Object.assign(router.nodes, { [PRO.bandSwitch]: "1", [PRO.lteBands]: "1" });
    const { error } = await run(router, lock(NR));
    assert.ok(error instanceof CpeControlValidationError);
    assert.match(error.message, /unlock the bands first/);
    assert.deepEqual(router.state.writes, []);
  });

  it("unlocks with the switch alone, bands and cells each only where they are locked", async () => {
    const router = fiberhomeProRouter({ nodes: { [PRO.cellSwitch]: "1" } });
    router.addRow("2", "650000", "142");
    const { check } = await run(router, (s, c) => s.unlockAll(c));
    assert.deepEqual([router.state.writes, check.readback], [[lockSwitch("0")], "match"]);
    router.state.writes.length = 0;
    await run(router, (s, c) => s.unlockAll(c));
    assert.deepEqual(router.state.writes, [], "nothing locked: nothing to take off");
  });

  it("rolls back by taking the lock off, and writes nothing back by itself", async () => {
    const router = fiberhomeProRouter({ nodes: OFFLINE });
    const daemon = daemonFor(router);
    try {
      await daemon.core.monitor.refreshTelemetry();
      const locked = await daemon.core.controls.lockCell({ ...NR });
      router.state.writes.length = 0;
      const back = await daemon.core.controls.rollBackLocks(locked.updatedAtIso, undefined, "cell", () => true, true);
      assert.deepEqual([back.applied, router.state.writes], [true, [lockSwitch("0")]]);
      assert.equal(daemon.core.scheduler.genericWrites.at(-1)?.readback, "match");
    } finally {
      await daemon.cleanup();
    }
  });

  it("is refused before any session once the owner has switched it off", async () => {
    await refusedWhenOff("cellLock", (daemon) => daemon.core.controls.lockCell({ ...NR }));
  });
});

describe("fiberhome Pro: network mode", () => {
  const modeWrite = (networkMode: string, endc: string) => ({ method: "set_value_by_xmlnode", data: { url: { NetworkMode: PRO.mode, ENDC: PRO.endc }, value: { NetworkMode: networkMode, ENDC: endc } } });
  const setMode = (mode: "auto" | "nr_sa" | "nr_nsa" | "lte" | "wcdma") => async (s: DriverSession, check: WriteCheck) => await s.cellular?.setNetworkMode?.(mode, check);

  it("writes the mode and the 5G option together, and reads both nodes back", async () => {
    for (const [mode, networkMode, endc] of [["auto", "3", "3"], ["nr_sa", "2", "1"], ["nr_nsa", "3", "2"], ["lte", "0", "1"]] as const) {
      const router = fiberhomeProRouter({ nodes: { [PRO.mode]: "4", [PRO.endc]: "" } });
      const { check, error } = await run(router, setMode(mode));
      assert.deepEqual([error, router.state.writes, check.readback, check.forms], [null, [modeWrite(networkMode, endc)], "match", undefined]);
      assert.deepEqual(await router.client.withSession(async (s) => await s.cellular?.read()), { networkMode: mode });
    }
  });

  it("reports a mode that did not take, and a refusal, sending nothing again", async () => {
    for (const json of [{ success: "true" }, { code: 0 }]) {
      const ignoring = fiberhomeProRouter({ intercept: () => ({ json }) });
      const { check, error } = await run(ignoring, setMode("lte"));
      assert.deepEqual([error, check.readback, ignoring.state.writes.length, pauses], [null, "mismatch", 1, [800]]);
    }
    const refusing = fiberhomeProRouter({ intercept: () => ({ json: { success: "false" } }) });
    const { error } = await run(refusing, setMode("lte"));
    assert.ok(refused(error));
    assert.equal(refusing.state.writes.length, 1);
  });

  it("sends no mode it has no codes for", async () => {
    const router = fiberhomeProRouter();
    assert.ok((await run(router, setMode("wcdma"))).error instanceof CpeControlValidationError);
    assert.deepEqual(router.state.writes, []);
  });

  it("hands over the mode from before, and puts it back only while the router says it is offline", async () => {
    const router = fiberhomeProRouter({ nodes: { [PRO.endc]: "2" } });
    const daemon = daemonFor(router);
    try {
      const notices: LinkChangeNotice[] = [];
      daemon.core.controls.onLinkChange = (notice) => void notices.push(notice);
      await daemon.core.controls.setNetworkMode("lte", { confirm: true });
      assert.deepEqual(notices[0]?.change, { kind: "network_mode", previous: "nr_nsa" });
      router.state.writes.length = 0;
      const change = { kind: "network_mode", previous: "nr_nsa" } as const;
      assert.deepEqual(await daemon.core.controls.revertLinkChange(change), { applied: false, skipped: "wan_up" });
      router.nodes[PRO.wanStatus] = "Disconnected";
      assert.deepEqual(await daemon.core.controls.revertLinkChange(change), { applied: true });
      assert.deepEqual(router.state.writes, [modeWrite("3", "2")], "once");
    } finally {
      await daemon.cleanup();
    }
  });

  it("locks bands and sets the mode in two writes, and a full unlock goes back to automatic", async () => {
    const router = fiberhomeProRouter();
    const { check } = await run(router, (s, c) => s.setBandLock({ lte: [1], nr: "all", networkMode: "lte" }, c));
    assert.deepEqual([check.readback, router.state.writes.at(-1)], ["match", modeWrite("0", "1")]);
    router.state.writes.length = 0;
    const off = await run(router, (s, c) => s.unlockAll(c));
    assert.deepEqual([off.check.readback, router.state.writes.at(-1), router.state.writes.length], ["match", modeWrite("3", "3"), 2]);
    router.state.writes.length = 0;
    router.nodes[PRO.mode] = "2";
    await run(router, (s, c) => s.unlockAll(c, undefined, () => false));
    assert.deepEqual(router.state.writes, [], "the mode's own write is switched off: it stays");
  });

  it("is refused before any session once the owner has switched it off", async () => {
    await refusedWhenOff("networkMode", (daemon) => daemon.core.controls.setNetworkMode("lte", { confirm: true }));
  });
});

describe("fiberhome Pro: the connection", () => {
  it("reads whether the cellular connection is up, and says nothing where the cable carries the traffic or the word is unknown", async () => {
    const cellular = "InternetGatewayDevice.WANDevice.1.";
    for (const [status, device, connected] of [
      ["Connected", cellular, true],
      ["Connected", "", true],
      ["Disconnected", cellular, false],
      ["Connecting", cellular, false],
      ["Disconneting", cellular, false],
      ["Unconfigured", cellular, false],
      ["Unconfigured", "InternetGatewayDevice.WANDevice.2.", null],
      ["", cellular, null],
      ["1", cellular, null],
    ] as const) {
      const router = fiberhomeProRouter({ nodes: { [PRO.wanStatus]: status, [PRO.wanDevice]: device } });
      const telemetry = await router.client.withSession((s) => s.telemetry());
      assert.equal(telemetry?.wan.connected, connected, `${status} / ${device}`);
    }
  });
});

describe("fiberhome Pro: airplane mode", () => {
  const airplaneWrite = (value: string) => ({ method: "set_single_by_xmlnode", data: { url: PRO.airplane, value } });
  const setAirplane = (enabled: boolean) => async (s: DriverSession, check: WriteCheck) => await s.cellular?.setAirplaneMode?.(enabled, check);

  it("reads the switch with the poll, and says nothing where the router does not", async () => {
    for (const [value, status] of [["1", { airplaneMode: true }], ["0", { airplaneMode: false }], ["", undefined]] as const) {
      const router = fiberhomeProRouter({ nodes: { [PRO.airplane]: value } });
      assert.deepEqual((await router.client.withSession((s) => s.telemetry()))?.status, status);
      assert.equal(router.state.calls.filter((c) => c.method === "get_value_by_xmlnode").length, 1, "no request of its own");
    }
  });

  it("writes the one node, once, and reads it back", async () => {
    const router = fiberhomeProRouter();
    for (const enabled of [true, false]) {
      const { check, error } = await run(router, setAirplane(enabled));
      assert.deepEqual([error, check.endpoints, check.readback, check.forms], [null, ["fiberhome:set_single_by_xmlnode"], "match", undefined]);
    }
    assert.deepEqual(router.state.writes, [airplaneWrite("1"), airplaneWrite("0")]);
  });

  it("reports a switch that did not take, and a refusal, sending nothing again", async () => {
    for (const json of [{ success: "true" }, { code: 0 }]) {
      const ignoring = fiberhomeProRouter({ intercept: () => ({ json }) });
      const { check, error } = await run(ignoring, setAirplane(true));
      assert.deepEqual([error, check.readback, ignoring.state.writes.length, pauses], [null, "mismatch", 1, [800]]);
    }
    const refusing = fiberhomeProRouter({ intercept: () => ({ json: { ERRORSTATUS: "403" } }) });
    const { error } = await run(refusing, setAirplane(true));
    assert.ok(refused(error));
    assert.equal(refusing.state.writes.length, 1);
  });

  it("is never undone by FengSui: a mode change waiting to be put back stays while it is on", async () => {
    const router = fiberhomeProRouter({ nodes: OFFLINE });
    const daemon = daemonFor(router);
    try {
      const notices: LinkChangeNotice[] = [];
      daemon.core.controls.onLinkChange = (notice) => void notices.push(notice);
      assert.deepEqual(await daemon.core.controls.setAirplaneMode(true, { confirm: true }), { airplaneMode: true });
      assert.deepEqual(notices, [], "nothing to put back");
      assert.deepEqual(await daemon.core.controls.revertLinkChange({ kind: "network_mode", previous: "auto" }), { applied: false, skipped: "airplane_mode" });
      assert.deepEqual(router.state.writes, [airplaneWrite("1")]);
    } finally {
      await daemon.cleanup();
    }
  });

  it("is refused before any session once the owner has switched it off", async () => {
    await refusedWhenOff("airplaneSwitch", (daemon) => daemon.core.controls.setAirplaneMode(true, { confirm: true }));
  });
});
