import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { deviceReportOf } from "../src/core.ts";
import type { WriteCheck } from "../src/device-access.ts";
import { DriverCpeClient } from "../src/drivers/client.ts";
import { guardCommand } from "../src/drivers/readback.ts";
import type { DriverBandLockTarget, DriverSession } from "../src/drivers/types.ts";
import { parseZwrtLockState, parseZwrtTelemetry, zteZwrtProtocol } from "../src/drivers/zte/zwrt.ts";
import { type FormMemory, bindFormMemory, bindWriteGate } from "../src/drivers/write-forms.ts";
import { LanHttp } from "../src/protocols/transport.ts";
import { CpeApiError } from "../src/session-errors.ts";
import { cellularOf, daemonOn, fullSession, newCheck, noWait } from "./helpers/driver-daemon.ts";
import { passLanWaits } from "./helpers/lan-waits.ts";
import { ZWRT_PASSWORD, ZWRT_SESSION, type ZwrtAnswer, type ZwrtCall, type ZwrtRouterOptions, zwrtRouter } from "./helpers/zte-zwrt-router.ts";
import { zteSms } from "./helpers/zte-goform-router.ts";

/**
 * ZTE routers on zWRT as public records show them answering, where that differs from what FengSui
 * sent or read before (docs/dev/sources.md). Mock routers only, placeholder cells; nothing here was
 * seen on a real router by FengSui.
 */

type Router = ReturnType<typeof zwrtRouter>;

const IGNORED: ZwrtAnswer = { payload: { result: 0 } };
const DENIED: ZwrtAnswer = { error: -32002 };
const REFUSED: ZwrtAnswer = { status: 2 };
const ALL = { lte: "1,3,7,20,28", nr: "1,28,41,78", nsa: "41,78" };

/** The writes a router got: method and arguments. */
const writes = (calls: ReadonlyArray<ZwrtCall>): Array<[string, Record<string, unknown>]> =>
  calls.filter((call) => /^(?:nwinfo_(?:set|lock|reset)|set_)/.test(call.method)).map((call) => [call.method, call.args]);
const forms = (check: WriteCheck): string[] => (check.forms ?? []).map((a) => `${a.form}:${a.result}`);
const bandsTo = (parts: Partial<DriverBandLockTarget>): DriverBandLockTarget => ({ lte: "all", keepLte: true, nr: null, networkMode: null, ...parts });

async function lock(r: Router, target: Partial<DriverBandLockTarget>): Promise<WriteCheck> {
  const check = newCheck();
  await r.client.withSession((s) => s.setBandLock(bandsTo(target), check));
  return check;
}

async function refusal(work: Promise<unknown>): Promise<CpeApiError> {
  const err = await work.then(() => null, (e: unknown) => e);
  assert.ok(err instanceof CpeApiError, String(err));
  return err;
}

let clock: ReturnType<typeof passLanWaits>;
let onWait: (count: number) => void = () => undefined;
/** A wait takes no real time, but the clock a write's time is measured on goes on by it. */
beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: 1_750_000_000_000 });
  onWait = () => undefined;
  clock = passLanWaits((count) => {
    mock.timers.tick(clock.waits.at(-1) ?? 0);
    onWait(count);
  });
});
afterEach(() => {
  clock.restore();
  mock.timers.reset();
});

describe("zte-zwrt: the MC8512's verified features (#45)", () => {
  const LIMIT = { enable: 0, type: 2, value: "10737418240", ratio: 90, overflow_auto_disconn: 1 };
  /** Object, method and arguments of what a session sent between its login and its logout. */
  const sent = (r: Router): string[] => {
    const bodies = r.mock.requests.map((q) => ({ q, params: (JSON.parse(q.body) as { params: [string, string, string, unknown] }).params }));
    for (const { q } of bodies) assert.deepEqual([q.method, q.path, q.headers["z-mode"]], ["POST", "/ubus/", undefined]);
    return bodies.filter(({ params }) => params[1] !== "zwrt_web").map(({ params }) => `${params[1]}.${params[2]} ${JSON.stringify(params[3])}`);
  };
  const NETINFO = "zte_nwinfo_api.nwinfo_get_netinfo {}";

  it("asks for the readings and the SIM card with the requests that were verified", async () => {
    const r = zwrtRouter({ model: "MC8512" });
    await r.client.withSession((s) => s.telemetry());
    assert.deepEqual(sent(r), [
      'uci.get {"config":"zwrt_common_info","section":"common_config"}',
      NETINFO,
      'zwrt_data.get_wwandst {"source_module":"web","cid":1,"type":4}',
      'zwrt_mc.device.manager.get_device_info {"deviceInfoList":"bat_online,bat_percent,bat_charger_connect,bat_time_to_full,bat_time_to_empty,bat_temperature"}',
      "zwrt_zte_mdm.api.get_sim_info {}",
      'zwrt_data.get_wwaniface {"source_module":"web","cid":1}',
      "system.info {}",
      "zwrt_bsp.thermal.get_cpu_temp {}",
    ]);
  });

  it("switches the network mode with its one form, also when the router refuses it or keeps the old mode", async () => {
    for (const [mode, name] of [["auto", "WL_AND_5G"], ["nr_sa", "Only_5G"], ["nr_nsa", "LTE_AND_5G"], ["lte", "Only_LTE"]] as const) {
      for (const answer of [undefined, IGNORED, DENIED]) {
        const r = zwrtRouter({ model: "MC8512", intercept: (call) => (call.method === "nwinfo_set_netselect" ? answer : undefined) });
        await r.client.withSession((s) => s.identify());
        r.mock.requests.length = 0;
        const check = newCheck();
        const done = r.client.withSession((s) => cellularOf(s).setNetworkMode(mode, check, noWait));
        if (answer === DENIED) await refusal(done);
        else await done;
        const write = `zte_nwinfo_api.nwinfo_set_netselect {"net_select":"${name}"}`;
        assert.deepEqual(sent(r), answer === DENIED ? [write] : [write, NETINFO]);
        assert.equal(check.forms, undefined);
      }
    }
  });

  it("sets the data limit with its one form", async () => {
    const r = zwrtRouter({ model: "MC8512", monthLimit: LIMIT });
    await r.client.withSession((s) => cellularOf(s).setDataLimit({ enabled: true, bytes: 21_474_836_480, alertPercent: 80 }, newCheck()));
    const read = 'zwrt_data.get_wwandst_monthlimit {"source_module":"web","cid":1}';
    assert.deepEqual(sent(r), [read, 'zwrt_data.set_wwandst_monthlimit {"source_module":"web","cid":1,"enable":1,"type":2,"value":"21474836480","ratio":80,"overflow_auto_disconn":1}', read]);
  });

  it("keeps the readings it showed: no carrier signal, and no long 4G carrier rows", () => {
    const read = (lteca: string) =>
      parseZwrtTelemetry({ info: { model_name: "MC8512" }, traffic: null, device: null, netinfo: { network_type: "LTE", wan_active_band: "3", wan_active_channel: "1850", lte_pci: "142", lte_rsrp: "-85", lteca, ltecasig: "-95,-11,9,-65,1,2;" } }).carriers;
    assert.deepEqual(read("142,3,0,1850,20.0;211,1,1,300,20.0;").map((c) => [c.band, c.rsrpDbm]), [[1, null]]);
    assert.deepEqual(read("0,211,2,1,300,20,0,-95,-11,9,-65;"), []);
  });
});

describe("zte-zwrt: a lock is read again before it counts as not taken", () => {
  /** A router that takes a write at once and shows it after `seconds`. */
  const late = (seconds: number, opts: ZwrtRouterOptions = {}): Router => {
    const r = zwrtRouter({ model: "MU5250", ...opts });
    let shown = { ...r.netinfo };
    let pending = false;
    const inner = r.mock.handler;
    r.mock.handler = async (req) => {
      const params = (JSON.parse(req.body) as { params: [string, string, string, unknown] }).params;
      const isRead = params[2] === "nwinfo_get_netinfo";
      const actual = { ...r.netinfo };
      if (isRead && pending) Object.assign(r.netinfo, shown);
      const reply = await inner(req);
      if (isRead) Object.assign(r.netinfo, actual);
      else if (/^nwinfo_(?:set|lock|reset)/.test(params[2])) {
        if (!pending) shown = actual;
        pending = true;
        clock.waits.length = 0;
      }
      return reply;
    };
    onWait = (count) => {
      if (count >= seconds) pending = false;
    };
    return r;
  };

  it("waits for the bands, sent once each", async () => {
    const r = late(4);
    const check = await lock(r, { keepLte: false, lte: [1, 3], nr: [78] });
    assert.equal(check.readback, "match");
    assert.deepEqual(writes(r.calls).map(([method]) => method), ["nwinfo_set_lte_ext_band", "nwinfo_set_nrbandlock"]);
    assert.deepEqual(clock.waits, [1000, 1000, 1000, 1000]);
  });

  it("waits for a cell lock and for its removal", async () => {
    const r = late(3, { model: "MC8520" });
    const locked = newCheck();
    await r.client.withSession((s) => s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, locked));
    assert.deepEqual([locked.readback, clock.waits.length], ["match", 3]);
    const freed = newCheck();
    await r.client.withSession((s) => s.unlockAll(freed));
    assert.deepEqual([freed.readback, clock.waits.length], ["match", 3]);
    assert.deepEqual(writes(r.calls).map(([method]) => method), ["nwinfo_lock_nr_cell", "nwinfo_reset_band_cell_setting"]);
  });

  it("says a cell lock did not take after about seven seconds, without sending it again", async () => {
    const r = zwrtRouter({ intercept: (call) => (call.method === "nwinfo_lock_lte_cell" ? IGNORED : undefined) });
    const check = newCheck();
    await r.client.withSession((s) => s.setCellLock({ rat: "LTE", band: 3, arfcn: 1850, pci: 211, scsKhz: null }, check));
    assert.equal(check.readback, "mismatch");
    assert.equal(clock.waits.reduce((a, b) => a + b, 0), 7000);
    assert.equal(writes(r.calls).length, 1);
  });

  it("reads again when the connection drops right after the lock", async () => {
    let down = 0;
    const r = zwrtRouter({ intercept: (call) => {
      if (call.method === "nwinfo_lock_nr_cell") down = 3;
      return call.method === "nwinfo_get_netinfo" && down-- > 0 ? { status: 7 } : undefined;
    } });
    const check = newCheck();
    await r.client.withSession((s) => s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, check));
    assert.equal(check.readback, "match");
  });

  it("does not wait for a field the firmware does not have", async () => {
    const r = zwrtRouter({ omitCell: "NR" });
    const check = newCheck();
    await r.client.withSession((s) => s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, check));
    assert.deepEqual([check.readback, clock.waits], ["unknown", []]);
  });
});

describe("zte-zwrt: readings", () => {
  it("asks for the battery fields as a list", async () => {
    const r = zwrtRouter({ model: "MU5250", device: { bat_online: 1, bat_percent: 64, bat_temperature: 38 }, intercept: (call) => (call.method === "get_device_info" && !Array.isArray(call.args["deviceInfoList"]) ? REFUSED : undefined) });
    const t = await r.client.withSession((s) => s.telemetry());
    assert.equal(t?.status?.battery?.percent, 64);
    assert.deepEqual(r.calls.find((call) => call.method === "get_device_info")?.args, { deviceInfoList: ["bat_online", "bat_percent", "bat_charger_connect", "bat_time_to_full", "bat_time_to_empty", "bat_temperature"] });
  });

  const carriers = (netinfo: Record<string, unknown>) =>
    parseZwrtTelemetry({ info: { model_name: "MC7530CA" }, traffic: null, device: null, netinfo: { network_type: "LTE", wan_active_band: "3", wan_active_channel: "1850", lte_pci: "142", lte_rsrp: "-85", ...netinfo } });

  it("gives each secondary 4G carrier its own signal", () => {
    const t = carriers({ lteca: "142,3,0,1850,20;211,1,1,300,20;211,3,2,1300,15;", ltecasig: "-95,-11,9,-65,1,2;-140,-43,-23,-120,0,1;" });
    assert.equal(t.lte?.bandwidthMhz, 20);
    assert.equal(t.lte?.rsrpDbm, -85);
    assert.deepEqual(t.carriers.map((c) => [c.band, c.arfcn, c.rsrpDbm, c.rsrqDb, c.sinrDb, c.rssiDbm]), [
      [1, 300, -95, -11, 9, -65],
      [3, 1300, null, null, null, null],
    ]);
  });

  it("gives no carrier another one's signal where the rows cannot be told to belong together", () => {
    // As many signal rows as carriers, and a carrier row nobody can read
    for (const [lteca, ltecasig] of [["142,3,0,1850,20;211,1,1,300,20;", "-85,-9,12,-60,1,2;-95,-11,9,-65,1,2;"], ["142,3,0,1850,20;?,?,1,?,20;211,1,2,300,20;", "-95,-11,9,-65,1,2;-99,-12,5,-70,1,2;"]] as const) {
      assert.deepEqual([...new Set(carriers({ lteca, ltecasig }).carriers.map((c) => c.rsrpDbm))].filter((v) => v !== null), []);
    }
  });

  it("reads 4G carriers in the eleven-column layout too", () => {
    const t = carriers({ lteca: "1,142,2,3,1850,20,0,-85,-9,12,-60;0,211,2,1,300,15,0,-95,-11,9,-65;" });
    assert.equal(t.lte?.bandwidthMhz, 20);
    assert.deepEqual(t.carriers.map((c) => [c.rat, c.band, c.arfcn, c.pci, c.bandwidthMhz, c.rsrpDbm]), [["LTE", 1, 300, 211, 15, -95]]);
  });

  it("knows the other names of a network mode, in the settings and beside the locks", async () => {
    const names = [["NETWORK_auto", "auto", "auto"], ["WL_AND_NSA", "auto", "auto"], ["AUTO_AND_5G", "auto", "auto"], ["ONLY_5G", "nr_sa", "nr_sa"], ["ONLY_LTE", "lte", "lte"], ["4G_AND_5G", "nr_lte", null], ["Only_WCDMA", "wcdma", null], ["made_up", null, null]] as const;
    for (const [raw, setting, lockMode] of names) {
      const r = zwrtRouter({ model: "MC8520" });
      r.netinfo["net_select"] = raw;
      assert.equal((await r.client.withSession((s) => cellularOf(s).read()))?.networkMode, setting, raw);
      assert.equal(parseZwrtLockState({ net_select: raw }).networkMode, lockMode, raw);
    }
  });
});

describe("zte-zwrt: mobile data off", () => {
  const off = async (connectMode: string): Promise<Array<Record<string, unknown>>> => {
    const r = zwrtRouter({ model: "MC8520", intercept: (call) => (call.method === "set_wwaniface" && call.args["connect_mode"] === 0 && call.args["enable"] === 0 ? REFUSED : undefined) });
    r.state.wwan["connect_mode"] = connectMode;
    const check = newCheck();
    await r.client.withSession((s) => fullSession(s).data.set(false, check, noWait));
    assert.equal(check.readback, "match");
    return writes(r.calls).map(([, args]) => args);
  };

  it("leaves the dial mode out when the router dials by hand, which it refuses together with off", async () => {
    assert.deepEqual(await off("0"), [{ source_module: "web", cid: 1, enable: 0 }]);
    assert.deepEqual(await off("1"), [{ source_module: "web", cid: 1, connect_mode: 1, roam_enable: 1, enable: 0 }]);
  });
});

describe("zte-zwrt: the written forms of a 5G band lock", () => {
  const SA = ["nwinfo_set_sa_bandlock", { nr5g_sa_band_lock: "78" }] as const;
  const TYPE_0 = ["nwinfo_set_nrbandlock", { nr5g_band: "78", nr5g_type: "0" }] as const;
  const TYPE_SA = ["nwinfo_set_nrbandlock", { nr5g_band: "78", nr5g_type: "SA" }] as const;
  const nrWrite = (call: ZwrtCall): boolean => /nrbandlock|sa_bandlock/.test(call.method);

  it("starts with the form on record for the model, and stops at the one that takes", async () => {
    for (const [model, first] of [["MC8512", TYPE_SA], ["MC8520", SA], ["G5TS", SA], ["MC7500", SA], ["MU5250", TYPE_0], ["MC7530CA", TYPE_0]] as const) {
      const r = zwrtRouter({ model });
      const check = await lock(r, { nr: [78] });
      assert.deepEqual(writes(r.calls), [first], model);
      assert.deepEqual([check.readback, forms(check).filter((form) => form !== "dev-login:applied").length, check.forms?.at(-1)?.result], ["match", 1, "applied"], model);
      assert.deepEqual(clock.waits, []);
    }
  });

  it("goes on to the next form on an MC8512 that ignores the first ones, after waiting for each", async () => {
    const r = zwrtRouter({ model: "MC8512", intercept: (call) => (call.method === "nwinfo_set_nrbandlock" ? IGNORED : undefined) });
    const check = await lock(r, { nr: [78] });
    assert.deepEqual(writes(r.calls), [TYPE_SA, TYPE_0, SA]);
    assert.deepEqual([check.readback, forms(check)], ["match", ["type-sa:no_effect", "type-0:no_effect", "sa-list:applied"]]);
    assert.deepEqual(check.endpoints, ["zte-zwrt:zte_nwinfo_api.nwinfo_set_nrbandlock", "zte-zwrt:zte_nwinfo_api.nwinfo_set_sa_bandlock"]);
    assert.equal(clock.waits.length, 14);
  });

  it("goes on at once from a form the router refuses", async () => {
    const r = zwrtRouter({ model: "MU5250", intercept: (call) => (call.method === "nwinfo_set_nrbandlock" ? DENIED : undefined) });
    const check = await lock(r, { nr: [78] });
    assert.deepEqual([check.readback, forms(check)], ["match", ["type-0:refused", "sa-list:applied"]]);
    assert.deepEqual(clock.waits, []);
  });

  it("names the forms when all are refused, and writes nothing back", async () => {
    const r = zwrtRouter({ model: "MC8520", intercept: (call) => (nrWrite(call) ? REFUSED : undefined) });
    const err = await refusal(lock(r, { nr: [78] }));
    assert.match(err.message, /forms tried: sa-list \(refused\), type-0 \(refused\), type-sa \(refused\)/);
    assert.equal(writes(r.calls).length, 3);
  });

  it("puts the earlier bands back, once and in the form that moved them, when none took", async () => {
    const r: Router = zwrtRouter({ model: "MU5250", intercept: (call) => {
      if (call.method === "nwinfo_set_sa_bandlock") return IGNORED;
      if (call.args["nr5g_type"] === "SA") return IGNORED;
      if (call.method !== "nwinfo_set_nrbandlock" || call.args["nr5g_band"] !== "78") return undefined;
      r.netinfo["nr5g_sa_band_lock"] = "1";
      return IGNORED;
    } });
    r.netinfo["nr5g_sa_band_lock"] = "28,41";
    const check = await lock(r, { nr: [78] });
    assert.deepEqual([check.readback, r.netinfo["nr5g_sa_band_lock"]], ["mismatch", "28,41"]);
    assert.deepEqual(writes(r.calls).slice(3), [["nwinfo_set_nrbandlock", { nr5g_band: "28,41", nr5g_type: "0" }]]);
    assert.equal(forms(check).at(-1), "restore:applied");
  });

  it("writes back every band the router offers, never the reset, when there was no lock before", async () => {
    const r: Router = zwrtRouter({ model: "MU5250", bandDefaults: ALL, intercept: (call) => {
      if (!nrWrite(call) || call.args["nr5g_band"] === ALL.nr) return undefined;
      r.netinfo["nr5g_sa_band_lock"] = "1";
      return IGNORED;
    } });
    await lock(r, { nr: [78] });
    assert.deepEqual(writes(r.calls).slice(3), [["nwinfo_set_nrbandlock", { nr5g_band: ALL.nr, nr5g_type: "0" }]]);
  });

  it("sends no other form after one that changed the separate NSA list, and says so", async () => {
    const r: Router = zwrtRouter({ model: "MC8512", bandDefaults: ALL, intercept: (call) => {
      if (!nrWrite(call)) return undefined;
      r.netinfo["nr5g_nsa_band_lock"] = "78";
      r.netinfo["nr5g_sa_band_lock"] = "78";
      return IGNORED;
    } });
    r.netinfo["nr5g_nsa_band_lock"] = "41,78";
    const check = await lock(r, { nr: [78], networkMode: "nr_sa" });
    assert.deepEqual([check.readback, forms(check)], ["mismatch", ["type-sa:unknown"]]);
    assert.deepEqual(writes(r.calls), [TYPE_SA, ["nwinfo_set_netselect", { net_select: "Only_5G" }]], "no other form of the bands");
  });

  it("sends no other form when the setting cannot be read back", async () => {
    let written = false;
    const r = zwrtRouter({ model: "MC8512", intercept: (call) => {
      written ||= nrWrite(call);
      return written && call.method === "nwinfo_get_netinfo" ? { status: 7 } : undefined;
    } });
    const check = await lock(r, { nr: [78] });
    assert.deepEqual([check.readback, writes(r.calls)], ["unknown", [TYPE_SA]]);
  });

  it("sends one form where the bands could not be read before", async () => {
    const r = zwrtRouter({ model: "MU5250" });
    delete r.netinfo["nr5g_sa_band_lock"];
    const check = await lock(r, { nr: [78] });
    assert.deepEqual([writes(r.calls), check.forms], [[TYPE_0], undefined]);
  });

  it("gives an MC7510 the time it needs before another form", async () => {
    const r = zwrtRouter({ model: "MC7510", intercept: (call) => (call.args["nr5g_type"] === "0" ? IGNORED : undefined) });
    assert.equal((await lock(r, { nr: [78] })).readback, "match");
    assert.equal(clock.waits.reduce((a, b) => a + b, 0), 30_000);
  });

  it("keeps the waits of one write inside its session", async () => {
    const r = zwrtRouter({ model: "MC7510", bandDefaults: ALL, intercept: (call) => (call.method.startsWith("nwinfo_set") ? IGNORED : undefined) });
    r.netinfo["lte_band"] = "7";
    const check = await lock(r, { keepLte: false, lte: [1], nr: [78], networkMode: "lte" });
    assert.equal(check.readback, "mismatch");
    assert.equal(clock.waits.reduce((a, b) => a + b, 0), 60_000);
    // Out of time: the 5G bands and the mode still go out as they always did, but no second form of either
    assert.deepEqual(writes(r.calls).map(([method]) => method), ["nwinfo_set_lte_ext_band", "nwinfo_set_gwl_bandlock", "nwinfo_set_nrbandlock", "nwinfo_set_netselect"]);
  });

  it("starts the next lock with the form that took, and the report lists them", async () => {
    const r = zwrtRouter({ model: "MC8512", intercept: (call) => (call.method === "nwinfo_set_nrbandlock" ? IGNORED : undefined) });
    const fx = daemonOn("zte-zwrt", r.mock.fetchImpl, "http://192.168.0.1", ZWRT_PASSWORD);
    try {
      await fx.core.controls.lockBands({ nrBands: [78] });
      const first = fx.core.scheduler.genericWrites.at(-1);
      assert.deepEqual(first?.forms?.map((a) => [a.form, a.result]), [["type-sa", "no_effect"], ["type-0", "no_effect"], ["sa-list", "applied"]]);
      assert.match(JSON.stringify(deviceReportOf(fx.core)), /"form":"sa-list","result":"applied"/);
      const before = r.calls.length;
      await fx.core.controls.lockBands({ nrBands: [41] });
      assert.deepEqual(writes(r.calls.slice(before)), [["nwinfo_set_sa_bandlock", { nr5g_sa_band_lock: "41" }]]);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("zte-zwrt: a 5G band lock covers NSA too", () => {
  const SA = (bands: string): [string, Record<string, unknown>] => ["nwinfo_set_nrbandlock", { nr5g_band: bands, nr5g_type: "0" }];
  const NSA = (bands: string): [string, Record<string, unknown>] => ["nwinfo_set_nrbandlock", { nr5g_band: bands, nr5g_type: "1" }];
  const isNsa = (call: ZwrtCall): boolean => call.args["nr5g_type"] === "1";
  /** A router with a separate NSA list; both hold every band unless `sa` / `nsa` say otherwise. */
  const both = (opts: ZwrtRouterOptions & { sa?: string; nsa?: string } = {}): Router => {
    const { sa = "", nsa = "", ...rest } = opts;
    const r = zwrtRouter({ model: "MU5250", bandDefaults: ALL, ...rest });
    Object.assign(r.netinfo, { nr5g_sa_band_lock: sa, nr5g_nsa_band_lock: nsa });
    return r;
  };
  const lists = (r: Router): unknown[] => [r.netinfo["nr5g_sa_band_lock"], r.netinfo["nr5g_nsa_band_lock"]];

  it("writes the same bands to the NSA list once the SA ones took, whether open is an empty list or every band", async () => {
    for (const [sa, nsa] of [["", ""], [ALL.nr, ALL.nsa], ["", ALL.nsa], ["41", "41"]] as const) {
      const r = both({ sa, nsa });
      const check = await lock(r, { nr: [78] });
      assert.deepEqual([writes(r.calls), lists(r)], [[SA("78"), NSA("78")], ["78", "78"]], `${sa} / ${nsa}`);
      assert.deepEqual([check.readback, forms(check)], ["match", ["type-0:applied", "nsa-type-1:applied"]]);
      assert.deepEqual(clock.waits, []);
    }
  });

  it("leaves an NSA list that was set apart alone, with the requests of a lock without one, and says so", async () => {
    const plain = zwrtRouter({ model: "MU5250", bandDefaults: ALL });
    await lock(plain, { nr: [78] });
    for (const nsa of ["41", "78"]) {
      const r = both({ nsa });
      const check = await lock(r, { nr: [78] });
      assert.deepEqual([writes(r.calls), r.calls.length], [[SA("78")], plain.calls.length], "no request more");
      assert.deepEqual([check.readback, forms(check), lists(r)], ["match", ["type-0:applied", "nsa-set-apart:no_effect"], ["78", nsa]]);
      // Now the two may read the same; the next lock still knows whose the list is
      await lock(r, { nr: [41] });
      assert.deepEqual(lists(r), ["41", nsa]);
    }
  });

  it("sends nothing about NSA where the router has no such list", async () => {
    const r = zwrtRouter({ model: "MU5250", bandDefaults: ALL });
    const check = await lock(r, { nr: [78] });
    assert.deepEqual([writes(r.calls), forms(check)], [[SA("78")], ["type-0:applied"]]);
  });

  it("opens the NSA list with every band of its own where all 5G bands are asked for", async () => {
    const r = both({ sa: "78", nsa: "78" });
    const check = await lock(r, { nr: "all" });
    assert.deepEqual([writes(r.calls), check.readback], [[SA(ALL.nr), NSA(ALL.nsa)], "match"]);
  });

  it("does not ask for a band the NSA list does not offer, nor lock it without a way back", async () => {
    const r = both();
    const check = await lock(r, { nr: [28, 78] });
    assert.deepEqual([writes(r.calls), check.readback, forms(check).at(-1)], [[SA("28,78")], "match", "nsa-not-offered:no_effect"]);
    const bare = both({ bandDefaults: { lte: "", nr: "", nsa: "" } });
    const second = await lock(bare, { nr: [78] });
    assert.deepEqual([writes(bare.calls), second.readback, forms(second).at(-1)], [[SA("78")], "match", "nsa-no-full-list:no_effect"]);
  });

  it("keeps the lock where the router refuses the NSA write, notes it and sends nothing again", async () => {
    for (const answer of [DENIED, REFUSED]) {
      const r = both({ model: "MC7500", intercept: (call) => (isNsa(call) ? answer : undefined) });
      const check = await lock(r, { nr: [78] });
      assert.deepEqual([check.readback, forms(check), lists(r)], ["match", ["dev-login:applied", "sa-list:applied", "nsa-type-1:refused"], ["78", ""]]);
      assert.equal(writes(r.calls).length, 2);
    }
  });

  it("keeps the lock where the router accepts the NSA write and nothing shows, after waiting for it once", async () => {
    const r = both({ intercept: (call) => (isNsa(call) ? IGNORED : undefined) });
    const check = await lock(r, { nr: [78] });
    assert.deepEqual([check.readback, forms(check), writes(r.calls).length], ["match", ["type-0:applied", "nsa-type-1:no_effect"], 2]);
    assert.equal(clock.waits.length, 7);
  });

  it("puts the SA bands back and reports a mismatch where the NSA write changed those instead", async () => {
    const r: Router = both({ intercept: (call) => {
      if (!isNsa(call)) return undefined;
      r.netinfo["nr5g_sa_band_lock"] = "41";
      return IGNORED;
    } });
    const check = await lock(r, { nr: [78] });
    assert.deepEqual(writes(r.calls), [SA("78"), NSA("78"), SA("78")]);
    assert.deepEqual([check.readback, lists(r)], ["mismatch", ["78", ""]]);
  });

  it("sends the NSA write the way the SA one was just taken", async () => {
    const r = both({ intercept: (call, headers) => (call.method.startsWith("nwinfo_set") && headers["z-mode"] !== "0" ? DENIED : undefined) });
    const check = await lock(r, { nr: [78] });
    assert.deepEqual([check.readback, forms(check).slice(-2), lists(r)], ["match", ["type-0-zmode0:applied", "nsa-type-1-zmode0:applied"], ["78", "78"]]);
    assert.equal(writes(r.calls).filter(([, args]) => args["nr5g_type"] === "1").length, 1);
  });

  it("gives an MC7510 its time to reconnect first, and leaves the step out where the session has none left", async () => {
    const r = both({ model: "MC7510" });
    assert.equal((await lock(r, { nr: [78] })).readback, "match");
    assert.deepEqual([clock.waits, lists(r)], [[25_000], ["78", "78"]]);
    const slow = both({ model: "MC7510", intercept: (call) => {
      if (call.args["nr5g_type"] === "0") mock.timers.tick(25_000);
      if (call.method === "nwinfo_set_netselect") mock.timers.tick(10_000);
      return undefined;
    } });
    const check = await lock(slow, { nr: [78], networkMode: "nr_nsa" });
    assert.deepEqual([check.readback, forms(check).at(-1), lists(slow)], ["match", "nsa-no-time:no_effect", ["78", ""]]);
  });

  it("asks the gate before the step, and keeps the lock where the owner switched the write off meanwhile", async () => {
    const r = both();
    const check = newCheck();
    bindWriteGate(check, () => {
      if (writes(r.calls).length > 0) throw new Error("switched off");
    });
    await r.client.withSession((s) => s.setBandLock(bandsTo({ nr: [78] }), check));
    assert.deepEqual([check.readback, forms(check).at(-1), lists(r)], ["match", "nsa-switched-off:no_effect", ["78", ""]]);
  });

  it("opens an NSA list it locked where the router's unlock leaves that one as it was", async () => {
    for (const resetOpensNsa of [true, false]) {
      const r = both({ everyBand: ALL, resetOpensNsa });
      await lock(r, { nr: [78] });
      const check = newCheck();
      await r.client.withSession((s) => s.unlockAll(check));
      assert.deepEqual([check.readback, lists(r)], ["match", [ALL.nr, ALL.nsa]]);
      assert.equal(writes(r.calls).filter(([, args]) => args["nr5g_band"] === ALL.nsa).length, resetOpensNsa ? 0 : 1);
    }
    // Refused: the unlock is not failed for it, the reading says what is left
    let locked = false;
    const r = both({ everyBand: ALL, intercept: (call) => (locked && isNsa(call) ? DENIED : undefined) });
    await lock(r, { nr: [78] });
    locked = true;
    const check = newCheck();
    await r.client.withSession((s) => s.unlockAll(check));
    assert.deepEqual([check.readback, lists(r)], ["mismatch", [ALL.nr, "78"]]);
  });

  it("opens it in a rollback too where only the shared reset can bring the 4G bands back", async () => {
    const r = both({ everyBand: ALL, bandDefaults: { ...ALL, lte: "" } });
    await lock(r, { nr: [78] });
    const check = newCheck();
    await r.client.withSession((s) => s.setBandLock({ lte: "all", nr: "all", networkMode: null, restore: { recheck: () => undefined } }, check));
    assert.equal(writes(r.calls).filter(([method]) => method === "nwinfo_reset_band_cell_setting").length, 1);
    assert.deepEqual(lists(r), [ALL.nr, ALL.nsa]);
  });
});

describe("zte-zwrt: the written forms of a 4G band lock", () => {
  /** A router that takes the mask alone and shows it in the mask alone. */
  const masked = (answer: ZwrtAnswer, extra: ZwrtRouterOptions = {}): Router => {
    const r: Router = zwrtRouter({ model: "MC8531", bandDefaults: ALL, ...extra, intercept: (call) => {
      if (call.method === "nwinfo_set_lte_ext_band") return answer;
      if (call.method === "nwinfo_set_gwl_bandlock") r.netinfo["lte_band_lock"] = `0x${BigInt(String(call.args["lte_band_mask"])).toString(16)}`;
      return undefined;
    } });
    Object.assign(r.netinfo, { lte_band: ALL.lte, lte_band_lock: "0x8080045" });
    return r;
  };

  it("sends the list, and the mask only where the list did not take", async () => {
    const plain = zwrtRouter({ model: "MC8531" });
    assert.deepEqual(forms(await lock(plain, { keepLte: false, lte: [1, 3] })), ["list:applied"]);
    assert.equal(writes(plain.calls).length, 1);
    for (const [answer, said] of [[IGNORED, "list:no_effect"], [REFUSED, "list:refused"]] as const) {
      const r = masked(answer);
      const check = await lock(r, { keepLte: false, lte: [3, 7] });
      assert.deepEqual(writes(r.calls), [["nwinfo_set_lte_ext_band", { lte_band: "3,7" }], ["nwinfo_set_gwl_bandlock", { is_lte_band: "1", lte_band_mask: "68", is_gw_band: "0", gw_band_mask: "0" }]]);
      assert.deepEqual([check.readback, forms(check)], ["match", [said, "mask:applied"]]);
      // The list still names every band: the lock shows in the mask alone, and still reads as one
      assert.deepEqual((await r.client.withSession((s) => s.lockState()))?.lteBands, [3, 7]);
    }
  });

  it("never sends a mask for a band it cannot hold", async () => {
    const r = masked(IGNORED);
    const check = await lock(r, { keepLte: false, lte: [3, 71] });
    assert.deepEqual([check.readback, writes(r.calls).length], ["mismatch", 1]);
  });

  it("reads an unlocked router as unlocked, whichever way its mask is written", async () => {
    for (const mask of ["0x8080045", "134742085", "", "8080045"]) {
      const r = zwrtRouter({ model: "MC8520", bandDefaults: { ...ALL, lte: `${ALL.lte},71` } });
      Object.assign(r.netinfo, { lte_band: `${ALL.lte},71`, lte_band_lock: mask });
      assert.deepEqual((await r.client.withSession((s) => s.lockState()))?.lteBands, [1, 3, 7, 20, 28, 71], mask);
    }
  });
});

describe("zte-zwrt: the network mode's names per model", () => {
  const set = async (model: string, mode: "auto" | "nr_sa" | "nr_nsa" | "nr_lte" | "lte" | "wcdma", intercept?: ZwrtRouterOptions["intercept"], start = "Only_LTE"): Promise<{ r: Router; check: WriteCheck; sent: unknown[] }> => {
    const r = zwrtRouter({ model, ...(intercept ? { intercept } : {}) });
    r.netinfo["net_select"] = start;
    await r.client.withSession((s) => s.identify());
    const check = newCheck();
    await r.client.withSession((s) => cellularOf(s).setNetworkMode(mode, check, noWait));
    return { r, check, sent: writes(r.calls).map(([, args]) => args["net_select"]) };
  };

  it("starts with the name on record for the model", async () => {
    for (const [model, mode, name] of [["MC8520", "auto", "NETWORK_auto"], ["MC7530CA", "auto", "WL_AND_NSA"], ["MC7500", "auto", "AUTO_AND_5G"], ["MC7500", "nr_sa", "ONLY_5G"], ["MU5250", "auto", "WL_AND_5G"], ["MC8520", "nr_sa", "Only_5G"], ["MC8520", "nr_nsa", "LTE_AND_5G"], ["MC8520", "nr_lte", "4G_AND_5G"], ["MU5250", "wcdma", "Only_WCDMA"]] as const) {
      const { sent, check } = await set(model, mode);
      assert.deepEqual([sent, check.readback], [[name], "match"], `${model} ${mode}`);
    }
  });

  it("tries the other names where the router refuses one, and keeps the earlier mode when it refuses all", async () => {
    const only = (name: string): NonNullable<ZwrtRouterOptions["intercept"]> => (call) => (call.method === "nwinfo_set_netselect" && call.args["net_select"] !== name ? REFUSED : undefined);
    const { sent, check } = await set("MU5250", "auto", only("NETWORK_auto"));
    assert.deepEqual([sent, check.readback, forms(check)], [["WL_AND_5G", "NETWORK_auto"], "match", ["wl-5g:refused", "network-auto:applied"]]);
    const err = await refusal(set("MC7500", "lte", only("nothing"), "WL_AND_5G"));
    assert.match(err.message, /forms tried: (?:dev-login \(applied\), )?upper \(refused\), mixed \(refused\)/);
  });

  it("sends today's one name to a router whose model it has not read", async () => {
    const r = zwrtRouter({ model: "MC8520" });
    await r.client.withSession((s) => cellularOf(s).setNetworkMode("auto", newCheck(), noWait));
    assert.deepEqual(writes(r.calls), [["nwinfo_set_netselect", { net_select: "WL_AND_5G" }]]);
    assert.ok(!r.calls.some((call) => call.object === "uci"));
  });

  it("uses the model's name when an unlock goes back to automatic", async () => {
    const r = zwrtRouter({ model: "MC8520" });
    r.netinfo["net_select"] = "Only_5G";
    const check = newCheck();
    await r.client.withSession((s) => s.unlockAll(check));
    assert.deepEqual([check.readback, writes(r.calls).at(-1)], ["match", ["nwinfo_set_netselect", { net_select: "NETWORK_auto" }]]);
  });
});

describe("zte-zwrt: back to an automatic operator", () => {
  let paused = 0;
  const back = async (intercept?: ZwrtRouterOptions["intercept"], mode: string | null = "manual_select"): Promise<{ r: Router; check: WriteCheck }> => {
    const r: Router = zwrtRouter({ model: "MC7530CA", operators: { rows: [] }, ...(intercept ? { intercept } : {}) });
    r.netinfo["net_select"] = "LTE_AND_5G";
    if (mode === null) delete r.netinfo["net_select_mode"];
    else r.netinfo["net_select_mode"] = mode;
    const check = newCheck();
    await r.client.withSession((s) => cellularOf(s).selectOperator({ mode: "auto" }, check, { ...noWait, sleep: async () => { paused += 1; } }));
    return { r, check };
  };

  it("sends the current mode again, as the router wrote it, and nothing else where that does it", async () => {
    const r: Router = zwrtRouter({ model: "MC7530CA", operators: { rows: [] }, intercept: (call) => {
      if (call.args["net_select"] !== undefined) r.netinfo["net_select_mode"] = "auto_select";
      return call.args["net_select_mode"] === undefined ? undefined : REFUSED;
    } });
    Object.assign(r.netinfo, { net_select: "4G_AND_5G", net_select_mode: "manual_select" });
    const check = newCheck();
    await r.client.withSession((s) => cellularOf(s).selectOperator({ mode: "auto" }, check, noWait));
    assert.deepEqual([writes(r.calls), check.readback, forms(check)], [[["nwinfo_set_netselect", { net_select: "4G_AND_5G" }]], "match", ["resend-mode:applied"]]);
  });

  it("asks for automatic by name where that did not do it", async () => {
    const { r, check } = await back();
    assert.deepEqual(writes(r.calls).map(([, args]) => args), [{ net_select: "LTE_AND_5G" }, { net_select_mode: "auto_select" }]);
    assert.deepEqual([check.readback, forms(check)], ["match", ["resend-mode:no_effect", "auto-select:applied"]]);
  });

  it("says it does not know where the router does not say how it chooses", async () => {
    paused = 0;
    const { r, check } = await back(undefined, null);
    assert.deepEqual([writes(r.calls).length, check.readback], [1, "unknown"]);
    assert.equal(paused, 0, "waiting does not make a missing field appear");
  });
});

describe("zte-zwrt: an MC7530CA gets the headers it asks for from the start", () => {
  const needs: NonNullable<ZwrtRouterOptions["intercept"]> = (call, headers) => (call.object === "zte_nwinfo_api" && !(headers["z-mode"] === "0" && headers["z-tag"] === "") ? DENIED : undefined);

  it("reads and writes at once, sending nothing twice", async () => {
    const neighbours: Array<string | undefined> = [];
    const r = zwrtRouter({ model: "MC7530CA", bandDefaults: ALL, intercept: (call, headers) => {
      if (call.method.endsWith("nbr_contents")) neighbours.push(headers["z-mode"]);
      return needs(call, headers);
    } });
    r.netinfo["nr5g_nsa_band_lock"] = "";
    await r.client.withSession((s) => s.identify());
    await r.client.withSession(async (s) => {
      assert.ok(await s.telemetry());
      await fullSession(s).neighbours().catch(() => []);
    });
    assert.deepEqual(neighbours, ["0", "0"]);
    const nr = await lock(r, { nr: [78] });
    assert.deepEqual([nr.readback, forms(nr), writes(r.calls).length], ["match", ["type-0-zmode0:applied", "nsa-type-1-zmode0:applied"], 2]);
    const cell = newCheck();
    await r.client.withSession((s) => s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, cell));
    const mode = newCheck();
    await r.client.withSession((s) => cellularOf(s).setNetworkMode("wcdma", mode, noWait));
    assert.deepEqual([cell.readback, mode.readback, writes(r.calls).length], ["match", "match", 4]);
  });

  it("knows it by its firmware's name too, and sends a refused write once", async () => {
    const r = zwrtRouter({ model: "ZTE G5", intercept: (call, headers) => {
      if (call.object === "uci") return { payload: { values: { model_name: "ZTE G5", wa_inner_version: "BD_MC7530CAV1.0.0B01" } } };
      return call.method === "nwinfo_lock_nr_cell" ? DENIED : needs(call, headers);
    } });
    assert.ok(await r.client.withSession((s) => s.telemetry()));
    await refusal(r.client.withSession((s) => s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, newCheck())));
    assert.equal(writes(r.calls).length, 1);
  });

  it("sends no other router a header, nor the next router at the same address", async () => {
    const seen: string[] = [];
    let model = "MC7530CA";
    const r = zwrtRouter({ intercept: (call, headers) => {
      if (call.object === "zte_nwinfo_api") seen.push(headers["z-mode"] ?? "none");
      return call.object === "uci" ? { payload: { values: { model_name: model } } } : undefined;
    } });
    await r.client.withSession((s) => s.telemetry());
    model = "MU5250";
    await r.client.withSession((s) => s.telemetry());
    assert.deepEqual(seen, ["0", "none"]);
  });
});

describe("zte-zwrt: an MC7500's developer login before a radio write", () => {
  const LOGIN = "web_developer_option_login";
  const locksAndLogins = (r: Router): string[] => r.calls.filter((c) => c.method === LOGIN || /^nwinfo_(?:set|lock|reset)/.test(c.method)).map((c) => c.method);
  /** Radio writes are denied until the developer login; `answer` is what that one gets. */
  const unit = (answer: ZwrtAnswer = { payload: { result: 0 } }, model = "MC7500", locked = 0): Router => {
    let open = false;
    const r = zwrtRouter({ model, bandDefaults: ALL, intercept: (call) => {
      if (call.method === "web_logout") open = false;
      if (call.method === LOGIN) {
        open = answer.payload !== undefined && fieldIsZero(answer.payload);
        return answer;
      }
      return !open && /^nwinfo_(?:set|lock|reset)/.test(call.method) ? DENIED : undefined;
    } });
    const inner = r.mock.handler;
    r.mock.handler = async (req) => {
      const body = JSON.parse(req.body) as { params: [string, string, string, unknown] };
      if (locked && body.params[2] === "web_login_info" && /[^0]/.test(body.params[0])) return { json: { jsonrpc: "2.0", id: 1, result: [0, { zte_web_sault: "salt", login_fail_lock_lefttime: locked }] } };
      return await inner(req);
    };
    return r;
  };
  const fieldIsZero = (payload: unknown): boolean => (payload as { result?: unknown }).result === 0;

  it("signs in once a session, with the password that just worked and a fresh salt, and names it in the record", async () => {
    for (const model of ["MC7500", "MC8830"]) {
      const r = unit(undefined, model);
      await r.client.withSession((s) => s.identify());
      r.calls.length = 0;
      const check = await lock(r, { lte: [3], keepLte: false, nr: [78] });
      assert.equal(check.readback, "match", model);
      assert.deepEqual(locksAndLogins(r).filter((name) => name === LOGIN).length, 1);
      assert.equal(locksAndLogins(r)[0], LOGIN);
      const at = r.calls.findIndex((c) => c.method === LOGIN);
      assert.deepEqual([r.calls[at - 1]?.method, r.calls[at]?.object, r.calls[at]?.args], ["web_login_info", "zwrt_web", { password: r.calls.find((c) => c.method === "web_login")?.args["password"] }]);
      assert.equal(r.calls[at]?.session, r.calls[at + 1]?.session);
      assert.ok(check.endpoints.includes(`zte-zwrt:zwrt_web.${LOGIN}`));
      assert.doesNotMatch(JSON.stringify(check), /[0-9A-F]{64}/);
    }
  });

  it("tries a refused one no second time, sends the write as before, and the normal login goes on", async () => {
    for (const answer of [{ payload: { result: 1, login_fail_num: 1 } }, DENIED, { status: 2 }]) {
      const r = unit(answer);
      await r.client.withSession((s) => s.identify());
      r.calls.length = 0;
      await refusal(lock(r, { nr: [78] }));
      assert.equal(r.calls.filter((c) => c.method === LOGIN).length, 1);
      assert.deepEqual(writes(r.calls)[0], ["nwinfo_set_sa_bandlock", { nr5g_sa_band_lock: "78" }]);
      assert.equal((await r.client.withSession((s) => s.identify()))?.model, "MC7500", "no lock-out of FengSui's own");
    }
  });

  it("is not sent while the router counts down a login lock, for a reading, or to another model", async () => {
    const locked = unit(undefined, "MC7500", 60);
    await locked.client.withSession((s) => s.identify());
    await refusal(lock(locked, { nr: [78] }));
    const other = unit(undefined, "MU5250");
    await other.client.withSession((s) => s.identify());
    await refusal(lock(other, { nr: [78] }));
    const reading = unit();
    await reading.client.withSession((s) => s.telemetry());
    await reading.client.withSession((s) => s.lockState());
    for (const r of [locked, other, reading]) assert.ok(!r.calls.some((c) => c.method === LOGIN));
  });

  it("asks the write's gate first", async () => {
    const r = unit();
    await r.client.withSession((s) => s.identify());
    const check = newCheck();
    const verify = (): void => {
      throw new Error("not now");
    };
    await assert.rejects(r.client.withSession((s) => guardCommand(check, verify, () => s.setBandLock(bandsTo({ nr: [78] }), check))), /not now/);
    assert.ok(!r.calls.some((c) => c.method === LOGIN));
  });
});

describe("zte-zwrt: a refused developer login is not sent again", () => {
  const LOGIN = "web_developer_option_login";
  const REFUSED_LOGIN: ZwrtAnswer = { payload: { result: 1 } };
  /** An MC7500 that takes its radio writes either way. `state.answer` is what the developer login gets (`null`: the connection drops). */
  const unit = (over: Partial<{ answer: ZwrtAnswer | null; left: number | string; wait: number | string; counts: boolean; model: string; firmware: string }> = {}) => {
    const state = { answer: REFUSED_LOGIN as ZwrtAnswer | null, left: 5 as number | string | undefined, wait: 0 as number | string | undefined, counts: false, model: "MC7500", firmware: "BD_A", ...over };
    const everyBand = { lte: ALL.lte, nr: ALL.nr };
    const r = zwrtRouter({ bandDefaults: ALL, everyBand, intercept: (call) => {
      if (call.object === "uci" && call.args["config"] === "zwrt_common_info") return { payload: { values: { model_name: state.model, wa_inner_version: state.firmware } } };
      if (call.method !== LOGIN) return undefined;
      if (state.counts && typeof state.left === "number") state.left -= 1;
      if (state.answer === null) throw new TypeError("fetch failed");
      return state.answer;
    } });
    const inner = r.mock.handler;
    r.mock.handler = async (req) => {
      const reply = await inner(req);
      const json = reply.json as { result?: [number, Record<string, unknown>] } | undefined;
      if (r.calls.at(-1)?.method === "web_login_info" && json?.result?.[1]) Object.assign(json.result[1], { login_fail_num: state.left, login_fail_lock_lefttime: state.wait });
      return reply;
    };
    return { r, state, asked: (): number => r.calls.filter((c) => c.method === LOGIN).length };
  };
  const loginForms = (check: WriteCheck): string[] => (check.forms ?? []).filter((f) => f.form.startsWith("dev-login")).map((f) => `${f.form}:${f.result}`);

  it("sends a taken one again in the next session, and says so in the record", async () => {
    const { r, asked } = unit({ answer: { payload: { result: 0 } } });
    for (const n of [1, 2]) {
      const check = await lock(r, { nr: [78] });
      assert.deepEqual([check.readback, loginForms(check), asked()], ["match", ["dev-login:applied"], n]);
      assert.equal(check.forms?.[0]?.endpoint, `zte-zwrt:zwrt_web.${LOGIN}`);
    }
  });

  it("remembers every refusal, names it, and sends the lock and the unlock after it without the login", async () => {
    for (const [answer, counts, name] of [
      [REFUSED_LOGIN, true, "dev-login-password-result1"],
      [REFUSED_LOGIN, false, "dev-login-refused-result1"],
      [DENIED, true, "dev-login-password-rpc-32002"],
      [DENIED, false, "dev-login-refused-rpc-32002"],
      [REFUSED, false, "dev-login-refused-ubus-2"],
      [{ payload: {} }, false, "dev-login-refused-unreadable"],
    ] as const) {
      const { r, asked } = unit({ answer, counts });
      const first = await lock(r, { nr: [78] });
      assert.deepEqual([first.readback, loginForms(first), asked()], ["match", [`${name}:refused`], 1]);
      const infos = r.calls.filter((c) => c.method === "web_login_info").length;
      const next = await lock(r, { nr: [41] });
      const unlock = newCheck();
      await r.client.withSession((s) => s.unlockAll(unlock));
      for (const check of [next, unlock]) assert.deepEqual([check.readback, loginForms(check)], ["match", ["dev-login-refused-before:no_effect"]]);
      assert.deepEqual([asked(), r.netinfo["nr5g_sa_band_lock"]], [1, ALL.nr]);
      assert.equal(r.calls.filter((c) => c.method === "web_login_info").length, infos + 4, "the two of each normal login");
      assert.doesNotMatch(JSON.stringify([first, next, unlock]), new RegExp(`${ZWRT_PASSWORD}|[0-9A-Fa-f]{32}`));
    }
  });

  it("says refused, not wrong password, where the router does not count its tries", async () => {
    const { r } = unit({ left: "" });
    assert.deepEqual(loginForms(await lock(r, { nr: [78] })), ["dev-login-refused-result1:refused"]);
  });

  it("tries once more after a new firmware, a new model name, a connection saved again and a new password", async () => {
    const { r, state, asked } = unit();
    await lock(r, { nr: [78] });
    await lock(r, { nr: [78] });
    assert.equal(asked(), 1);
    for (const change of [
      () => void (state.firmware = "BD_B"),
      () => void (state.model = "MC8830"),
      () => r.client.reconfigure({ cpeUrl: "http://192.168.0.1", cpeUsername: "", cpePassword: ZWRT_PASSWORD }),
    ]) {
      const before = asked();
      change();
      await r.client.withSession((s) => s.identify());
      await lock(r, { nr: [78] });
      await lock(r, { nr: [78] });
      assert.equal(asked(), before + 1);
    }
  });

  it("goes by the password as well: another one is not held to the refusal of the first", async () => {
    const { r, asked } = unit();
    const http = (): LanHttp => new LanHttp({ baseUrl: "http://192.168.0.1", fetchImpl: r.mock.fetchImpl, timeoutMs: 2000, signal: new AbortController().signal });
    const inner = r.mock.handler;
    // This router takes any password for the normal login
    r.mock.handler = async (req) => {
      const reply = await inner(req);
      return r.calls.at(-1)?.method === "web_login" ? { json: { jsonrpc: "2.0", id: 1, result: [0, { result: 0, ubus_rpc_session: ZWRT_SESSION }] } } : reply;
    };
    const names: string[] = [];
    for (const password of [ZWRT_PASSWORD, ZWRT_PASSWORD, "another-password"]) {
      const session = await zteZwrtProtocol.login(http(), { username: "", password, knownScheme: null, allowPlainLogin: false });
      await session.identify();
      const check = newCheck();
      await session.setBandLock(bandsTo({ nr: [78] }), check).catch(() => undefined);
      names.push(...loginForms(check));
    }
    assert.deepEqual([names, asked()], [["dev-login-refused-result1:refused", "dev-login-refused-before:no_effect", "dev-login-refused-result1:refused"], 2]);
  });

  it("keeps nothing where no answer came, and does not repeat it in the session", async () => {
    const { r, state, asked } = unit({ answer: null });
    const check = await lock(r, { lte: [3], keepLte: false, nr: [78] });
    assert.deepEqual([check.readback, loginForms(check), asked()], ["match", ["dev-login:unknown"], 1]);
    state.answer = { payload: { result: 0 } };
    assert.deepEqual([loginForms(await lock(r, { nr: [78] })), asked()], [["dev-login:applied"], 2]);
  });

  it("does not send it with two tries left or fewer, nor while a lock counts down; the write still goes out", async () => {
    for (const [over, name] of [
      [{ left: 2 }, "dev-login-few-tries"], [{ left: "1" }, "dev-login-few-tries"], [{ left: 0, wait: "" }, "dev-login-few-tries"],
      [{ left: 5, wait: 60 }, "dev-login-locked"],
    ] as const) {
      const { r, state, asked } = unit(over);
      // The normal login does not go out during a countdown either: the lock came between the two
      if (state.wait === 60) {
        state.wait = 0;
        const inner = r.mock.handler;
        r.mock.handler = async (req) => {
          const reply = await inner(req);
          if (r.calls.at(-1)?.method === "web_login") state.wait = 60;
          return reply;
        };
      }
      const check = await lock(r, { nr: [78] });
      assert.deepEqual([check.readback, loginForms(check), asked()], ["match", [`${name}:no_effect`], 0]);
      // Not a refusal: once the tries are back it goes out
      r.netinfo["nr5g_sa_band_lock"] = "";
      state.left = 5;
    }
  });

  it("sends the write without it where the router hands out no salt", async () => {
    const { r, asked } = unit();
    const inner = r.mock.handler;
    r.mock.handler = async (req) => {
      const reply = await inner(req);
      const last = r.calls.at(-1);
      return last?.method === "web_login_info" && /[^0]/.test(last.session) ? { json: { jsonrpc: "2.0", id: 1, result: [0, {}] } } : reply;
    };
    const check = await lock(r, { nr: [78] });
    assert.deepEqual([check.readback, loginForms(check), asked()], ["match", ["dev-login-no-salt:no_effect"], 0]);
  });

  it("sends it with three tries left, and where the count reads 0 beside no lock, as the MC7500 on record does", async () => {
    for (const left of [3, 0]) {
      const { r, asked } = unit({ left, answer: { payload: { result: 0 } } });
      assert.deepEqual([loginForms(await lock(r, { nr: [78] })), asked()], [["dev-login:applied"], 1]);
    }
  });

  it("keeps a lock's rollback from sending it too", async () => {
    const { r, asked } = unit();
    const fx = daemonOn("zte-zwrt", r.mock.fetchImpl, "http://192.168.0.1", ZWRT_PASSWORD);
    try {
      await fx.core.monitor.identifyDevice();
      const locked = await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual([asked(), r.netinfo["nr5g_sa_band_lock"]], [1, "78"]);
      r.state.wwan["connect_status"] = "disconnected";
      assert.equal((await fx.core.controls.rollBackLocks(locked.updatedAtIso, undefined, "band", () => true, true)).applied, true);
      assert.deepEqual([asked(), r.netinfo["nr5g_sa_band_lock"]], [1, ALL.nr]);
      assert.ok(fx.core.scheduler.genericWrites.at(-1)?.forms?.some((f) => f.form === "dev-login-refused-before"));
      assert.doesNotMatch(fx.trail(), new RegExp(`${ZWRT_PASSWORD}|[0-9A-F]{64}`));
    } finally {
      await fx.cleanup();
    }
  });
});

describe("zte-zwrt: a write the router denies as FengSui sends it", () => {
  /** The MC7530CA way, here on a router that names itself otherwise: a write is denied unless it says `Z-Mode: 0` with an empty `Z-Tag`. */
  const strict: NonNullable<ZwrtRouterOptions["intercept"]> = (call, headers) => (/^nwinfo_(?:set|lock)/.test(call.method) && !(headers["z-mode"] === "0" && headers["z-tag"] === "") ? DENIED : undefined);

  it("goes out again with the headers on record", async () => {
    const cell = zwrtRouter({ model: "MC7530", intercept: strict });
    const check = newCheck();
    await cell.client.withSession((s) => s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, check));
    assert.deepEqual([check.readback, forms(check), writes(cell.calls).length], ["match", ["plain:refused", "plain-zmode0:applied"], 2]);
    const bands = zwrtRouter({ model: "MC7530", intercept: strict });
    const nr = await lock(bands, { nr: [78] });
    assert.deepEqual([nr.readback, forms(nr)], ["match", ["type-0:refused", "sa-list:refused", "type-sa:refused", "type-0-zmode0:applied"]]);
    const mode = zwrtRouter({ model: "MC7530", intercept: strict });
    await mode.client.withSession((s) => s.identify());
    const wcdma = newCheck();
    await mode.client.withSession((s) => cellularOf(s).setNetworkMode("wcdma", wcdma, noWait));
    assert.deepEqual([wcdma.readback, forms(wcdma)], ["match", ["plain:refused", "plain-zmode0:applied"]]);
  });

  it("goes out again also where the router refused another form for another reason", async () => {
    const r = zwrtRouter({ model: "MC7530", intercept: (call, headers) => (call.method === "nwinfo_set_sa_bandlock" || call.args["nr5g_type"] === "SA" ? REFUSED : strict(call, headers)) });
    const check = await lock(r, { nr: [78] });
    assert.deepEqual([check.readback, forms(check)], ["match", ["type-0:refused", "sa-list:refused", "type-sa:refused", "type-0-zmode0:applied"]]);
  });

  it("does not follow another refusal, nor one that is the session's own end", async () => {
    const other = zwrtRouter({ model: "MC7530", intercept: (call) => (call.method === "nwinfo_lock_nr_cell" ? REFUSED : undefined) });
    const stale = zwrtRouter({ model: "MC7530", intercept: (call) => (call.object === "zte_nwinfo_api" ? DENIED : undefined) });
    for (const r of [other, stale]) {
      await refusal(r.client.withSession((s) => s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, newCheck())));
      assert.equal(writes(r.calls).length, 1);
    }
    let gone = false;
    const later = zwrtRouter({ model: "MU5250", intercept: (call) => {
      gone ||= call.method === "nwinfo_set_nrbandlock";
      return gone ? DENIED : undefined;
    } });
    await refusal(lock(later, { nr: [78] }));
    assert.equal(writes(later.calls).length, 1);
  });

  it("starts with the headers the next time", async () => {
    const r = zwrtRouter({ model: "MC7530", intercept: strict });
    const fx = daemonOn("zte-zwrt", r.mock.fetchImpl, "http://192.168.0.1", ZWRT_PASSWORD);
    try {
      const cell = { rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 } as const;
      await fx.core.controls.lockCell(cell);
      const before = r.calls.length;
      await fx.core.controls.lockCell(cell);
      assert.equal(writes(r.calls.slice(before)).length, 1);
    } finally {
      await fx.cleanup();
    }
  });
});

/** The bands' state behind the two fields a router keeps its 4G lock in. */
const lteFields = (r: Router): [string | undefined, string | undefined] => [r.netinfo["lte_band"], r.netinfo["lte_band_lock"]];
const NR_CELL = { rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 } as const;

describe("zte-zwrt: a write ends inside its session (90 s), requests included", () => {
  /** The session's own deadline and the request timeouts run on the stand-in's clock as well. */
  const wholeClock = (): number => {
    const now = Date.now();
    mock.timers.reset();
    mock.timers.enable({ apis: ["Date", "setTimeout"], now });
    return now;
  };

  for (const seconds of [0.1, 1, 2, 4]) {
    it(`writes the earlier bands back in time where a reading takes ${seconds} s`, async () => {
      const r: Router = zwrtRouter({ model: "MC7510", bandDefaults: { lte: "1,3,7,20", nr: "78" }, intercept: (call) => {
        if (call.method === "nwinfo_get_netinfo") mock.timers.tick(seconds * 1000);
        if (call.method !== "nwinfo_set_lte_ext_band") return undefined;
        r.netinfo["lte_band"] = call.args["lte_band"] === "3,7" ? "7" : String(call.args["lte_band"]);
        return IGNORED;
      } });
      Object.assign(r.netinfo, { lte_band: "20", lte_band_lock: "" });
      const start = wholeClock();
      const client = new DriverCpeClient({ protocol: zteZwrtProtocol, cpeUrl: "http://192.168.0.1", cpePassword: ZWRT_PASSWORD, fetchImpl: r.mock.fetchImpl, requestTimeoutMs: 15_000 });
      const check = newCheck();
      await client.withSession(async (s) => {
        await s.identify();
        await s.setBandLock(bandsTo({ keepLte: false, lte: [3, 7] }), check);
      });
      assert.deepEqual([check.readback, forms(check).at(-1), r.netinfo["lte_band"]], ["mismatch", "restore:applied", "20"]);
      assert.ok(Date.now() - start < 85_000, `took ${Date.now() - start} ms`);
      // Where the requests are quick there is time for the second form as well
      assert.equal(forms(check).includes("mask:differs"), seconds < 1);
    });
  }

  it("does not say a write-back failed where there was no time left to see it", async () => {
    let since = 0;
    const r: Router = zwrtRouter({ model: "MC7510", intercept: (call) => {
      if (call.method !== "nwinfo_set_lte_ext_band") return undefined;
      if (call.args["lte_band"] === "3,7") r.netinfo["lte_band"] = "7";
      else since = Date.now();
      return IGNORED;
    } });
    Object.assign(r.netinfo, { lte_band: "20", lte_band_lock: "" });
    onWait = () => {
      if (since > 0 && Date.now() - since > 25_000) r.netinfo["lte_band"] = "20";
    };
    await r.client.withSession((s) => s.identify());
    const check = await lock(r, { keepLte: false, lte: [3, 7] });
    assert.deepEqual(forms(check).at(-1), "restore:unknown");
  });

  it("reads once more after its last wait", async () => {
    const start = Date.now();
    const r: Router = zwrtRouter({ model: "MC7510", intercept: (call) => (call.method === "nwinfo_set_lte_ext_band" || call.method === "nwinfo_set_gwl_bandlock" ? IGNORED : undefined) });
    Object.assign(r.netinfo, { lte_band: ALL.lte, lte_band_lock: "4" });
    onWait = () => {
      if (Date.now() - start >= 60_000) r.netinfo["lte_band_lock"] = "68";
    };
    await r.client.withSession((s) => s.identify());
    const check = await lock(r, { keepLte: false, lte: [3, 7] });
    assert.deepEqual([check.readback, forms(check)], ["match", ["list:no_effect", "mask:applied"]]);
  });

  for (const kind of ["cell", "bands"] as const) {
    it(`keeps the watch of a ${kind} lock where every reading after it hangs`, async () => {
      const r = zwrtRouter({ model: "MU5250" });
      r.netinfo["nr5g_sa_band_lock"] = "1,28,78";
      let hanging = false;
      const fetchImpl: typeof fetch = async (input, init) => {
        const { signal } = init ?? {};
        if (hanging && signal && String(init?.body).includes("nwinfo_get_netinfo")) {
          return await new Promise<Response>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted")), { once: true });
            mock.timers.tick(15_000);
          });
        }
        const answer = await r.mock.fetchImpl(input, init);
        hanging ||= /"nwinfo_(?:lock|set)/.test(String(init?.body));
        return answer;
      };
      const fx = daemonOn("zte-zwrt", fetchImpl, "http://192.168.0.1", ZWRT_PASSWORD, "", { connection: { requestTimeoutMs: 15_000 } });
      try {
        let watched = 0;
        fx.core.controls.onExperimentalLock = () => { watched += 1; };
        const start = wholeClock();
        const state = await (kind === "cell" ? fx.core.controls.lockCell(NR_CELL) : fx.core.controls.lockBands({ nrBands: [78] }));
        const write = fx.core.scheduler.genericWrites.at(-1);
        assert.deepEqual([state.mode, watched, write?.outcome, write?.readback], [kind === "cell" ? "cell_lock" : "band_lock", 1, "applied", "unknown"]);
        // The bands are read once more after the waiting is over: one request
        assert.ok(Date.now() - start <= (kind === "cell" ? 60_000 : 75_000), `took ${Date.now() - start} ms`);
      } finally {
        hanging = false;
        const now = Date.now();
        mock.timers.reset();
        mock.timers.enable({ apis: ["Date"], now });
        await fx.cleanup();
      }
    });
  }
});

describe("zte-zwrt: what a run of forms says and keeps", () => {
  const memory = (): FormMemory & { kept: string[] } => {
    const kept: string[] = [];
    return { kept, known: () => null, took: (kind, form) => void kept.push(`${kind}:${form}`) };
  };

  it("does not call a write refused where the router accepted a form that has not shown yet", async () => {
    const r = zwrtRouter({ model: "MU5250", intercept: (call) => (call.args["nr5g_type"] === "0" ? IGNORED : /bandlock/.test(call.method) ? { status: 3 } : undefined) });
    r.netinfo["nr5g_sa_band_lock"] = "1,28,78";
    const check = await lock(r, { nr: [78] });
    assert.deepEqual([check.readback, forms(check)], ["mismatch", ["type-0:no_effect", "sa-list:refused", "type-sa:refused"]]);
  });

  it("says it does not know where the session was over before the last form was read back", async () => {
    let gone = false;
    const r = zwrtRouter({ model: "MU5250", intercept: (call) => {
      gone ||= call.method === "nwinfo_set_sa_bandlock";
      return gone ? DENIED : call.args["nr5g_type"] === "0" ? IGNORED : undefined;
    } });
    r.netinfo["nr5g_sa_band_lock"] = "1,28,78";
    const check = await lock(r, { nr: [78] });
    assert.deepEqual([check.readback, forms(check)], ["unknown", ["type-0:no_effect", "sa-list:unknown"]]);
  });

  it("nor does a network mode then read as not taken", async () => {
    let sent = 0;
    const r = zwrtRouter({ model: "MU5250", intercept: (call) => (call.method === "nwinfo_set_netselect" && (sent += 1) === 1 ? IGNORED : sent > 1 ? DENIED : undefined) });
    r.netinfo["net_select"] = "Only_5G";
    await r.client.withSession((s) => s.identify());
    const check = newCheck();
    await r.client.withSession((s) => cellularOf(s).setNetworkMode("auto", check, noWait));
    assert.deepEqual([sent, check.readback], [2, "unknown"]);
  });

  it("does not remember a refused form for what an earlier one did late", async () => {
    const r: Router = zwrtRouter({ model: "MU5250", intercept: (call) => {
      if (call.args["nr5g_type"] === "0") return IGNORED;
      if (call.method !== "nwinfo_set_sa_bandlock") return undefined;
      r.netinfo["nr5g_sa_band_lock"] = "78";
      return { status: 3 };
    } });
    r.netinfo["nr5g_sa_band_lock"] = "1,28,78";
    const check = newCheck();
    const kept = memory();
    bindFormMemory(check, kept);
    await r.client.withSession((s) => s.setBandLock(bandsTo({ nr: [78] }), check));
    assert.deepEqual([check.readback, kept.kept], ["match", []]);
  });

  it("credits no form of a cell lock with a lock that was there before", async () => {
    const r = zwrtRouter({ model: "MU5250", intercept: (call, headers) => (call.method === "nwinfo_lock_nr_cell" && headers["z-mode"] !== "0" ? DENIED : undefined) });
    r.netinfo["lock_nr_cell"] = "142,650000,78";
    const check = newCheck();
    const kept = memory();
    bindFormMemory(check, kept);
    await r.client.withSession((s) => s.setCellLock(NR_CELL, check));
    assert.deepEqual([check.readback, forms(check), kept.kept], ["match", ["plain:refused", "plain-zmode0:unknown"], []]);
  });

  /** The gate says no from the first wait on (the owner switched band locks off meanwhile). */
  it("sends no further form once the owner has switched the write off, nor the same one with the headers", async () => {
    for (const answer of [IGNORED, DENIED]) {
      let off = false;
      const r = zwrtRouter({ model: "MC7530", intercept: (call) => {
        if (answer === DENIED && call.args["nr5g_type"] === "SA") off = true;
        return /bandlock/.test(call.method) ? answer : undefined;
      } });
      onWait = () => { off = true; };
      const fx = daemonOn("zte-zwrt", r.mock.fetchImpl, "http://192.168.0.1", ZWRT_PASSWORD);
      try {
        const { device } = fx.core.scheduler;
        const [action, write] = [device.actionAccess.bind(device), device.writeAccess.bind(device)];
        device.actionAccess = (...args) => (off ? "disabled" : action(...args));
        device.writeAccess = (...args) => (off ? "disabled" : write(...args));
        await assert.rejects(fx.core.controls.lockBands({ nrBands: [78] }), /Write permission changed/);
        assert.equal(writes(r.calls).length, answer === DENIED ? 3 : 1);
      } finally {
        await fx.cleanup();
      }
    }
  });
});

describe("zte-zwrt: a 4G band lock kept in two fields", () => {
  /** Writes leave what `keep` says in the fields (`null`: the router refuses the form). */
  type Fields = { lte_band?: string; lte_band_lock?: string };
  const router = (start: Fields, keep: (call: ZwrtCall) => Fields | null): Router => {
    const r: Router = zwrtRouter({ model: "MU5250", bandDefaults: { lte: ALL.lte, nr: "78" }, intercept: (call) => {
      if (!/ext_band|gwl_bandlock/.test(call.method)) return undefined;
      const left = keep(call);
      if (!left) return REFUSED;
      Object.assign(r.netinfo, left);
      return IGNORED;
    } });
    Object.assign(r.netinfo, start);
    return r;
  };
  const sent = (r: Router): unknown[] => writes(r.calls).map(([, args]) => args["lte_band"] ?? args["lte_band_mask"]);

  it("writes the mask back that was there, not every band", async () => {
    const r = router({ lte_band: ALL.lte, lte_band_lock: "4" }, (call) => (call.args["lte_band_mask"] === undefined ? {} : { lte_band_lock: call.args["lte_band_mask"] === "65" ? "1" : String(call.args["lte_band_mask"]) }));
    const check = await lock(r, { keepLte: false, lte: [1, 7] });
    assert.deepEqual(sent(r), ["1,7", "65", "4"]);
    assert.deepEqual([forms(check), lteFields(r), check.readback], [["list:no_effect", "mask:differs", "restore:applied"], [ALL.lte, "4"], "mismatch"]);
  });

  it("writes both fields back where both were left otherwise", async () => {
    const r = router({ lte_band: "20", lte_band_lock: "524288" }, ({ args }) =>
      args["lte_band"] !== undefined ? { lte_band: args["lte_band"] === "3,7" ? "7" : String(args["lte_band"]) } : { lte_band_lock: args["lte_band_mask"] === "68" ? "1" : String(args["lte_band_mask"]) });
    const check = await lock(r, { keepLte: false, lte: [3, 7] });
    assert.deepEqual(sent(r), ["3,7", "68", "20", "524288"]);
    assert.deepEqual([forms(check).at(-1), lteFields(r)], ["restore:applied", ["20", "524288"]]);
  });

  it("writes back by the form the router takes where it refused the other", async () => {
    const r = router({ lte_band: "20", lte_band_lock: "524288" }, ({ args }) =>
      args["lte_band"] !== undefined ? null : args["lte_band_mask"] === "68" ? { lte_band: "1", lte_band_lock: "1" } : { lte_band: "20", lte_band_lock: String(args["lte_band_mask"]) });
    const check = await lock(r, { keepLte: false, lte: [3, 7] });
    assert.deepEqual([sent(r), forms(check).at(-1), lteFields(r)], [["3,7", "68", "524288"], "restore:applied", ["20", "524288"]]);
  });

  it("does not take the mask for the lock while the list holds another one", async () => {
    const r = router({ lte_band: "20", lte_band_lock: "524288" }, ({ args }) =>
      args["lte_band"] !== undefined ? { lte_band: args["lte_band"] === "3,7" ? "7" : String(args["lte_band"]) } : { lte_band_lock: String(args["lte_band_mask"]) });
    const check = await lock(r, { keepLte: false, lte: [3, 7] });
    assert.deepEqual([check.readback, forms(check), lteFields(r)], ["mismatch", ["list:differs", "mask:differs", "restore:applied"], ["20", "524288"]]);
  });
});

describe("zte-zwrt: a rollback leaves what its forms left", () => {
  /** Lock, lose the WAN, roll back on a router that keeps part of the first form and refuses the others. */
  const rolledBack = async (command: { nrBands?: number[]; lteBands?: number[] }, start: Record<string, string>, keep: (call: ZwrtCall) => Record<string, string> | null): Promise<{ r: Router; sent: Array<[string, Record<string, unknown>]>; tried: string[] }> => {
    let rolling = false;
    const r: Router = zwrtRouter({ model: "MU5250", bandDefaults: { lte: ALL.lte, nr: "1,28,78" }, intercept: (call) => {
      if (!rolling || !/bandlock|ext_band/.test(call.method)) return undefined;
      const left = keep(call);
      if (!left) return REFUSED;
      Object.assign(r.netinfo, left);
      return IGNORED;
    } });
    Object.assign(r.netinfo, start);
    const fx = daemonOn("zte-zwrt", r.mock.fetchImpl, "http://192.168.0.1", ZWRT_PASSWORD);
    try {
      const changes: Array<Parameters<NonNullable<typeof fx.core.controls.onExperimentalLock>>[0]> = [];
      fx.core.controls.onExperimentalLock = (change) => changes.push(change);
      const locked = await fx.core.controls.lockBands(command);
      const [change] = changes;
      assert.ok(change);
      r.state.wwan["connect_status"] = "disconnected";
      rolling = true;
      const at = r.calls.length;
      await fx.core.controls.rollBackLocks(locked.updatedAtIso, change.saved ?? undefined, "band", () => true).catch(() => undefined);
      return { r, sent: writes(r.calls.slice(at)), tried: (fx.core.scheduler.genericWrites.at(-1)?.forms ?? []).map((a) => `${a.form}:${a.result}`) };
    } finally {
      await fx.cleanup();
    }
  };

  it("5G bands: never sends the lock again that cut the connection", async () => {
    const { r, sent, tried } = await rolledBack({ nrBands: [28] }, { nr5g_sa_band_lock: "1,78", lte_band: ALL.lte }, (call) => (call.args["nr5g_type"] !== "0" ? null : { nr5g_sa_band_lock: call.args["nr5g_band"] === "1,78" ? "78" : String(call.args["nr5g_band"]) }));
    assert.deepEqual(sent.map(([, args]) => args["nr5g_band"] ?? args["nr5g_sa_band_lock"]), ["1,78", "1,78", "1,78"]);
    assert.deepEqual([r.netinfo["nr5g_sa_band_lock"], tried], ["78", ["type-0:differs", "sa-list:differs", "type-sa:differs"]]);
  });

  it("4G bands: the same", async () => {
    const { r, sent, tried } = await rolledBack({ lteBands: [20] }, { lte_band: "3,7", lte_band_lock: "68" }, (call) => (call.args["lte_band"] === undefined ? null : { lte_band: call.args["lte_band"] === "3,7" ? "7" : String(call.args["lte_band"]) }));
    assert.deepEqual(sent.map(([, args]) => args["lte_band"] ?? args["lte_band_mask"]), ["3,7", "68"]);
    assert.deepEqual([r.netinfo["lte_band"], tried], ["7", ["list:differs", "mask:differs"]]);
  });
});

describe("zte-zwrt: the repeats with the headers on record are listed from the start", () => {
  const memory = (first: string | null, check: WriteCheck): void => bindFormMemory(check, { known: () => first, took: () => undefined });

  it("sends and names only those the router denied, after the plain forms", async () => {
    const r = zwrtRouter({ model: "MU5250", intercept: (call) => (call.method === "nwinfo_set_sa_bandlock" ? DENIED : call.args["nr5g_type"] === undefined ? undefined : REFUSED) });
    r.netinfo["nr5g_sa_band_lock"] = "1,28,78";
    const check = newCheck();
    const err = await refusal(r.client.withSession((s) => s.setBandLock(bandsTo({ nr: [78] }), check)));
    assert.deepEqual(forms(check), ["type-0:refused", "sa-list:refused", "type-sa:refused", "sa-list-zmode0:refused"]);
    assert.doesNotMatch(err.message, /type-(?:0|sa)-zmode0/);
    assert.equal(writes(r.calls).length, 4);
  });

  it("starts with a remembered one and does not send it twice", async () => {
    const r = zwrtRouter({ model: "MU5250", intercept: (call) => (/bandlock/.test(call.method) ? DENIED : undefined) });
    r.netinfo["nr5g_sa_band_lock"] = "1,28,78";
    const check = newCheck();
    memory("sa-list-zmode0", check);
    await refusal(r.client.withSession((s) => s.setBandLock(bandsTo({ nr: [78] }), check)));
    assert.deepEqual(forms(check), ["sa-list-zmode0", "type-0", "sa-list", "type-sa", "type-0-zmode0", "type-sa-zmode0"].map((name) => `${name}:refused`));
  });

  it("reports the refusal, not the gate, where no form was left to send", async () => {
    const r = zwrtRouter({ model: "MU5250", intercept: (call) => (/bandlock/.test(call.method) ? REFUSED : undefined) });
    r.netinfo["nr5g_sa_band_lock"] = "1,28,78";
    const check = newCheck();
    bindWriteGate(check, () => { if (writes(r.calls).length >= 3) throw new Error("switched off"); });
    assert.match((await refusal(r.client.withSession((s) => s.setBandLock(bandsTo({ nr: [78] }), check)))).message, /forms tried/);
  });
});

describe("zte-zwrt: a write of several parts asks the gate before each", () => {
  const SENT = /^(?:nwinfo_(?:set|lock|reset)|set_|enable_|add_|modify_|zwrt_wms_(?:modify|delete))/;
  const many = Array.from({ length: 41 }, (_, i) => zteSms(i + 1, "+353830000001", "demo"));
  const indices = many.map((row) => row.id);
  const APN = { mode: "manual", apn: "example.apn", ipType: "ipv4", auth: "none", username: "", password: "" } as const;
  const cases: Array<[string, ZwrtRouterOptions, number, (s: DriverSession, check: WriteCheck) => Promise<unknown>]> = [
    ["4G bands, 5G bands and the mode", { model: "MU5250" }, 3, (s, check) => s.setBandLock({ lte: [1], nr: [78], networkMode: "lte" }, check)],
    ["a whole unlock", { model: "MU5250" }, 3, (s, check) => s.unlockAll(check)],
    ["the access point", { model: "MU5250", apn: { mode: 0, profiles: [] } }, 3, (s, check) => cellularOf(s).setApn(APN, check, noWait)],
    ["messages marked as read", { sms: many }, 3, (s, check) => fullSession(s).sms.markRead?.(indices, check) ?? Promise.resolve()],
    ["messages deleted", { sms: many }, 3, (s, check) => fullSession(s).sms.delete?.(indices, check) ?? Promise.resolve()],
  ];
  for (const [name, opts, parts, run] of cases) {
    it(name, async () => {
      for (let open = 1; open <= parts; open += 1) {
        const r = zwrtRouter(opts);
        Object.assign(r.netinfo, { net_select: "Only_5G", lock_lte_cell: "211,300" });
        const sent = (): number => r.calls.filter((call) => SENT.test(call.method)).length;
        const check = newCheck();
        bindWriteGate(check, () => { if (sent() >= open) throw new Error("switched off"); });
        const done = r.client.withSession(async (s) => {
          await s.identify();
          await run(s, check);
        });
        if (open < parts) await assert.rejects(done, /switched off/);
        else await done;
        assert.equal(sent(), open);
      }
    });
  }
});
