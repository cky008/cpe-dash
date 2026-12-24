import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import type { WriteCheck } from "../src/device-access.ts";
import type { DriverCellular } from "../src/drivers/types.ts";
import { bandsToHex } from "../src/drivers/bands.ts";
import { parseFibocomAct, parseFibocomCaInfo, parseFibocomCcInfo } from "../src/protocols/at/fibocom.ts";
import { parseQuectelCaInfo, parseQuectelNeighbours, parseQuectelServingCell, parseQuectelTemp } from "../src/protocols/at/quectel.ts";
import type { ControlAppliedEvent } from "../src/scheduler.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { mockConnection } from "./helpers/connection.ts";
import { OPENWRT_PASSWORD, type OpenwrtRouterOptions, openwrtRouter } from "./helpers/openwrt-router.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

/**
 * The OpenWrt driver's AT commands and answers as the modules' public manuals and captures record them
 * (docs/dev/sources.md): the forms each module line takes, and the columns, units and codes of its answers.
 * Placeholder cells only.
 */

function newCheck(): WriteCheck {
  return { endpoints: [], readback: "none", reason: null };
}

const ati = (make: string, model: string): string => `${make}\n${model}\nRevision: TEST01\n\nOK\n`;
const fibocom = (model: string, opts: OpenwrtRouterOptions = {}) => openwrtRouter({ brand: "fibocom", ati: ati("Fibocom Wireless Inc.", model), ...opts });
const quectel = (model: string, opts: OpenwrtRouterOptions = {}) => openwrtRouter({ brand: "quectel", ati: ati("Quectel", model), ...opts });
const cellularOf = (session: { cellular?: DriverCellular }): DriverCellular => {
  assert.ok(session.cellular);
  return session.cellular;
};
/** The `AT+GTACT` writes among the commands the module was sent. */
const actWrites = (commands: ReadonlyArray<string>): string[] => commands.filter((cmd) => cmd.startsWith("AT+GTACT=") && cmd !== "AT+GTACT=?");

const SUPPORTED = "(1,2,4,10,14,16,17,20),(2,3,6),(2,3,6),(),(1,5,8),(101,103,107,120,128,166),(),(),(501,503,5028,5041,5078)";

describe("openwrt records: Fibocom band codes", () => {
  it("reads 5G band codes as 50 and the band number, up to five digits", () => {
    const act = parseFibocomAct("+GTACT: 20,6,3,1,8,101,120,501,5041,5078,50258\r\n\r\nOK\r\n");
    assert.deepEqual([act?.rat, act?.preferRat, act?.preferBand, act?.lte, act?.nr], [20, 6, 3, [1, 20], [1, 41, 78, 258]]);
    assert.deepEqual(parseFibocomAct("+GTACT: 17,6,2,850,900,541,578\nOK")?.nr, [41, 78], "2G codes are no 5G bands; 500 + band is still read");
  });

  it("locks 5G bands with the module's own codes and reads them back", async () => {
    const { state, client } = fibocom("FM160-EAU");
    state.fibocomAct = "17,6,3,101,103,5041,5078";
    await client.withSession(async (s) => {
      const check = newCheck();
      await s.setBandLock({ lte: [1, 3], nr: [1, 78, 258], networkMode: null }, check);
      assert.equal(state.fibocomAct, "17,6,3,101,103,501,5078,50258");
      assert.equal(check.readback, "match");
      assert.deepEqual((await s.lockState()).nrBands, [1, 78, 258]);
    });
  });

  it("keeps the 5G bands the module reported when only the 4G bands or the network mode change", async () => {
    const { state, client } = fibocom("FM160-EAU");
    state.fibocomAct = "17,6,3,101,103,501,5041,5078,50258";
    await client.withSession(async (s) => {
      const lte = newCheck();
      await s.setBandLock({ lte: [3], nr: null, networkMode: null }, lte);
      assert.equal(state.fibocomAct, "17,6,3,103,501,5041,5078,50258");
      assert.equal(lte.readback, "match");
      const mode = newCheck();
      await cellularOf(s).setNetworkMode?.("nr_sa", mode);
      assert.equal(state.fibocomAct, "14,6,3,103,501,5041,5078,50258");
      assert.equal(mode.readback, "match");
    });
  });
});

describe("openwrt records: empty fields in AT+GTACT?", () => {
  it("reads an answer with empty preferences, and still not one without the three fields", () => {
    const sa = parseFibocomAct("+GTACT: 14,6,,501,5078\r\n\r\nOK\r\n");
    assert.deepEqual([sa?.rat, sa?.preferRat, sa?.preferBand, sa?.lte, sa?.nr], [14, 6, null, "all", [1, 78]]);
    const lte = parseFibocomAct("+GTACT: 2,,3,101,103\nOK");
    assert.deepEqual([lte?.rat, lte?.preferRat, lte?.preferBand, lte?.lte], [2, null, 3, [1, 3]]);
    assert.equal(parseFibocomAct("+GTACT: ,,,101\nOK"), null, "no RAT, no answer");
    assert.equal(parseFibocomAct("+GTACT: 17\nOK"), null);
  });

  it("writes the empty fields back empty with a band change and with a mode change", async () => {
    const { state, client } = fibocom("FM160-EAU");
    state.fibocomAct = "14,6,,501,5078";
    await client.withSession(async (s) => {
      const bands = newCheck();
      await s.setBandLock({ lte: "all", nr: [78], networkMode: null }, bands);
      assert.equal(state.fibocomAct, "14,6,,5078");
      assert.equal(bands.readback, "match");
      const mode = newCheck();
      await cellularOf(s).setNetworkMode?.("auto", mode);
      assert.equal(state.fibocomAct, "17,6,,5078");
      assert.equal(mode.readback, "match");
    });
  });
});

describe("openwrt records: Fibocom unlock", () => {
  it("writes back the bands AT+GTACT=? lists, with no 3G preference in a mode without 3G", async () => {
    const { state, client } = fibocom("FM160-EAU", { fibocomSupported: SUPPORTED });
    state.fibocomAct = "17,,,103,5078";
    await client.withSession(async (s) => {
      const check = newCheck();
      await s.unlockAll(check);
      assert.equal(state.fibocomAct, "17,,,101,103,107,120,128,166,501,503,5028,5041,5078");
      assert.equal(check.readback, "match", "the module's whole list is every band");
      assert.ok(state.executedCommands.indexOf("AT+GTACT=?") < state.executedCommands.indexOf("AT+GTCELLLOCK=0"), "read before the first write");
      assert.equal(actWrites(state.executedCommands).length, 1, "sent once");
    });
  });

  it("gives an FM350 its 3G list first, under RAT 20", async () => {
    const { state, client } = fibocom("FM350-GL", { fibocomSupported: SUPPORTED });
    state.fibocomAct = "20,6,3,1,5,8,103,5078";
    await client.withSession(async (s) => {
      const check = newCheck();
      await s.unlockAll(check);
      assert.equal(state.fibocomAct, "20,6,3,1,5,8,101,103,107,120,128,166,501,503,5028,5041,5078");
      assert.equal(check.readback, "match");
    });
  });

  it("keeps today's reset when the lists cannot be read or are laid out another way, and the current mode when it may not be reset", async () => {
    for (const fibocomSupported of [undefined, "(17),(6),(2),(101),(5078)", "(17),(6),(2),(),(),(5078),(),(),(101)"]) {
      const { state, client } = fibocom("FM160-EAU", fibocomSupported === undefined ? {} : { fibocomSupported });
      await client.withSession((s) => s.unlockAll(newCheck()));
      assert.deepEqual(actWrites(state.executedCommands), ["AT+GTACT=17,6,2"]);
    }
    const kept = fibocom("FM160-EAU", { fibocomSupported: SUPPORTED });
    kept.state.fibocomAct = "14,6,,5078";
    await kept.client.withSession((s) => s.unlockAll(newCheck(), undefined, () => false));
    assert.equal(kept.state.fibocomAct, "14,6");
    assert.ok(!kept.state.executedCommands.includes("AT+GTACT=?"));
  });
});

/** The lock settings written, in order (a query names the setting alone). */
const settingWrites = (commands: ReadonlyArray<string>): string[] => commands.filter((cmd) => /^AT\+(?:QNWPREFCFG|QNWLOCK|QCFG)="[^"]+",/.test(cmd));
const UNISOC = { quectelLine: "unisoc", unisocOptions: { lte: "1:3:7:20", nr: "1:41:78" } } as const;

describe("openwrt records: RM500U, RG500U and RG200U", () => {
  it("locks bands with the two lists these modules have, and the mode with its one word", async () => {
    for (const model of ["RM500U-CN", "RG500U-CN", "RG200U-CN"]) {
      const { state, client } = quectel(model, UNISOC);
      await client.withSession(async (s) => {
        const check = newCheck();
        await s.setBandLock({ lte: [1, 3], nr: [78], networkMode: "nr_sa" }, check);
        assert.deepEqual(settingWrites(state.executedCommands), ['AT+QNWPREFCFG="lte_band",1:3', 'AT+QNWPREFCFG="nr5g_band",78', 'AT+QNWPREFCFG="mode_pref",NR5G-SA'], model);
        assert.deepEqual([check.readback, check.reason], ["match", null]);
        const locks = await s.lockState();
        assert.deepEqual([locks.lteBands, locks.nrBands, locks.networkMode], [[1, 3], [78], "nr_sa"]);
      });
    }
  });

  it("locks cells with a count first, channel before PCI, and reads one line per cell", async () => {
    const { state, client } = quectel("RM500U-CN", UNISOC);
    await client.withSession(async (s) => {
      const nr = newCheck();
      await s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, nr);
      const lte = newCheck();
      await s.setCellLocks?.([{ rat: "LTE", band: 3, arfcn: 1850, pci: 211, scsKhz: null }, { rat: "LTE", band: 1, arfcn: 300, pci: 142, scsKhz: null }], lte);
      assert.deepEqual(settingWrites(state.executedCommands), ['AT+QNWLOCK="common/5g",1,650000,142', 'AT+QNWLOCK="common/lte",2,1850,211,300,142']);
      assert.deepEqual([nr.readback, lte.readback], ["match", "match"]);
      const locks = await s.lockState();
      assert.deepEqual(locks.nrCell, { locked: true, arfcn: 650000, pci: 142, band: null });
      assert.deepEqual(locks.lteCell, { locked: true, arfcn: 1850, pci: 211, band: null, others: [{ arfcn: 300, pci: 142 }] });
    });
  });

  it("takes a list without a cell for no lock, and an error or a line that is no pair for no reading", async () => {
    const { state, client } = quectel("RM500U-CN", UNISOC);
    await client.withSession(async (s) => {
      assert.deepEqual((await s.lockState()).nrCell, { locked: false });
      state.lock5g = "650000";
      assert.equal((await s.lockState()).nrCell, null);
    });
    const refusing = quectel("RM500U-CN", { ...UNISOC, atErrors: ["AT+QNWLOCK"] });
    assert.equal((await refusing.client.withSession((s) => s.lockState()))?.lteCell, null);
  });

  it("unlocks with 0 for every band, and says so only when the module names the bands it has", async () => {
    const named = quectel("RM500U-CN", UNISOC);
    named.state.nrBand = "78";
    named.state.lock5g = "650000,142";
    await named.client.withSession(async (s) => {
      const check = newCheck();
      await s.unlockAll(check);
      assert.deepEqual(settingWrites(named.state.executedCommands), [
        'AT+QNWLOCK="common/lte",0', 'AT+QNWLOCK="common/5g",0', 'AT+QNWPREFCFG="lte_band",0', 'AT+QNWPREFCFG="nr5g_band",0', 'AT+QNWPREFCFG="mode_pref",AUTO',
      ]);
      assert.equal(check.readback, "match");
      assert.deepEqual([(await s.lockState()).lteBands, (await s.lockState()).nrBands], ["all", "all"]);
    });
    const unnamed = quectel("RM500U-CN", { quectelLine: "unisoc" });
    await unnamed.client.withSession(async (s) => {
      const check = newCheck();
      await s.unlockAll(check);
      assert.notEqual(check.readback, "mismatch", "a list nothing can be compared with is unread, not wrong");
      assert.notEqual(check.readback, "match");
    });
  });

  it("sets and reads the network mode without the setting these modules do not have", async () => {
    const { state, client } = quectel("RM500U-CN", UNISOC);
    await client.withSession(async (s) => {
      for (const [mode, word] of [["nr_nsa", "NR5G-NSA"], ["lte", "LTE"], ["auto", "AUTO"], ["nr_sa", "NR5G-SA"]] as const) {
        const check = newCheck();
        await cellularOf(s).setNetworkMode?.(mode, check);
        assert.equal(state.modePref, word);
        assert.equal(check.readback, "match");
        assert.equal((await cellularOf(s).read()).networkMode, mode);
      }
      assert.ok(!state.executedCommands.some((cmd) => cmd.includes("nr5g_disable_mode")));
      state.modePref = "NR5G:LTE";
      assert.equal((await cellularOf(s).read()).networkMode, null, "a combination FengSui has no name for");
    });
  });
});

describe("openwrt records: EC2x, EG2x, EG9x and EM05", () => {
  it("locks 4G bands with a hexadecimal mask that leaves 2G and 3G alone", async () => {
    for (const model of ["EC25", "EG25-G", "EG95", "EM05-CE"]) {
      const { state, client } = quectel(model, { quectelLine: "lte" });
      await client.withSession(async (s) => {
        assert.deepEqual((await s.lockState()).lteBands, [1, 3]);
        const check = newCheck();
        await s.setBandLock({ lte: [3, 7, 20], nr: null, networkMode: null }, check);
        assert.deepEqual(settingWrites(state.executedCommands), ['AT+QCFG="band",0,80044,0'], model);
        assert.equal(check.readback, "match");
      });
    }
  });

  it("locks one cell by channel and PCI with action 2, and does not call an unfinished change done", async () => {
    const { state, client } = quectel("EC25", { quectelLine: "lte" });
    await client.withSession(async (s) => {
      const check = newCheck();
      await s.setCellLock({ rat: "LTE", band: 3, arfcn: 1850, pci: 211, scsKhz: null }, check);
      assert.deepEqual(settingWrites(state.executedCommands), ['AT+QNWLOCK="common/lte",2,1850,211']);
      assert.equal(check.readback, "match");
      assert.deepEqual((await s.lockState()).lteCell, { locked: true, arfcn: 1850, pci: 211, band: null });
      state.lock4g = "0,1850,211,1";
      assert.equal((await s.lockState()).lteCell, null, "status 1: not finished");
      state.lock4g = "0,1850,211,0";
      assert.deepEqual((await s.lockState()).lteCell, { locked: false });
    });
  });

  it("unlocks with action 0 and every band, and leaves the network mode alone", async () => {
    const { state, client } = quectel("EC25", { quectelLine: "lte" });
    await client.withSession(async (s) => {
      const check = newCheck();
      await s.unlockAll(check);
      assert.deepEqual(settingWrites(state.executedCommands), ['AT+QNWLOCK="common/lte",0', 'AT+QCFG="band",0,7fffffffffffffff,0']);
      assert.notEqual(check.readback, "mismatch");
    });
  });

  it("sends nothing for a 5G band, a mode or a second cell these modules have no form for", async () => {
    const { state, client } = quectel("EC25", { quectelLine: "lte" });
    await client.withSession(async (s) => {
      await assert.rejects(s.setBandLock({ lte: [3], nr: [78], networkMode: null }, newCheck()), /4G only/);
      await assert.rejects(s.setBandLock({ lte: [3], nr: null, networkMode: "lte" }, newCheck()), /network mode/);
      const cell = { rat: "LTE", band: 3, arfcn: 1850, pci: 211, scsKhz: null } as const;
      await assert.rejects(async () => s.setCellLocks?.([cell, { ...cell, pci: 142 }], newCheck()), /one cell/);
      assert.deepEqual(settingWrites(state.executedCommands), []);
    });
  });

  it("keeps the 5G modules' form for a model of neither line", async () => {
    for (const model of ["EC200U-CN", "EG915U-EU", "EM160R-GL", "EM12-G", "RM520N-GL"]) {
      const { state, client } = quectel(model);
      await client.withSession((s) => s.setCellLock({ rat: "LTE", band: 3, arfcn: 1850, pci: 211, scsKhz: null }, newCheck()));
      assert.deepEqual(settingWrites(state.executedCommands), ['AT+QNWLOCK="common/4g",1,1850,211'], model);
    }
  });
});

describe("openwrt records: the other forms through the daemon's own controls", () => {
  /** The daemon's queue, gate and controls on such a router. */
  async function withCore(router: ReturnType<typeof openwrtRouter>, work: (core: ReturnType<typeof createFengSuiCore>, applied: ControlAppliedEvent[]) => Promise<void>): Promise<void> {
    const dir = tempDir("fengsui-at-records-");
    const core = createFengSuiCore({
      connection: mockConnection({ password: OPENWRT_PASSWORD, fetchImpl: router.mock.fetchImpl }, { cpeUrl: "http://192.168.1.1", cpeUsername: "root", requestTimeoutMs: 2000 }),
      stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "records_key" }),
      timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }),
      family: "openwrt",
      pollIntervalMs: 600_000,
      neighborScanIntervalMs: 600_000,
    });
    core.monitor.init();
    const applied: ControlAppliedEvent[] = [];
    core.scheduler.on("control:applied", (event: ControlAppliedEvent) => applied.push(event));
    try {
      await work(core, applied);
    } finally {
      await stopFengSuiCore(core);
      removeTempDir(dir);
    }
  }

  it("locks, puts back and unlocks an RM500U, the mode included", async () => {
    const router = quectel("RM500U-CN", UNISOC);
    await withCore(router, async ({ controls }, applied) => {
      const lock = await controls.lockBands({ lteBands: [3], nrBands: [78], networkMode: "08" });
      assert.deepEqual([router.state.lteBand, router.state.nrBand, router.state.modePref], ["3", "78", "NR5G-SA"]);
      assert.equal(applied.at(-1)?.check?.readback, "match");
      router.state.serving = "none";
      router.state.dial.up = false;
      const back = await controls.rollBackLocks(lock.updatedAtIso, { lteMask: "45", nrMask: bandsToHex([41, 78]), networkMode: "auto" }, "band", () => true, true);
      assert.equal(back.applied, true);
      assert.deepEqual([router.state.lteBand, router.state.nrBand, router.state.modePref], ["1:3:7", "41:78", "AUTO"]);
      const cell = await controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      assert.equal(cell.mode, "cell_lock");
      assert.equal((await controls.unlockAllLocks()).mode, "unlocked");
      assert.equal(applied.at(-1)?.check?.readback, "match");
    });
  });

  it("locks and puts back an EC25's 4G bands, and sends its unlock", async () => {
    const router = quectel("EC25", { quectelLine: "lte" });
    await withCore(router, async ({ controls }, applied) => {
      const lock = await controls.lockBands({ lteBands: [3] });
      assert.equal(router.state.qcfgBand[1], "0x4");
      assert.equal(applied.at(-1)?.check?.readback, "match");
      router.state.serving = "none";
      router.state.dial.up = false;
      const back = await controls.rollBackLocks(lock.updatedAtIso, { lteMask: "5" }, "band", () => true, true);
      assert.equal(back.applied, true);
      assert.equal(router.state.qcfgBand[1], "0x5");
      await controls.unlockAllLocks();
      assert.equal(router.state.qcfgBand[1], "0x1e00b0e18df");
      assert.notEqual(applied.at(-1)?.check?.readback, "mismatch");
    });
  });
});

describe("openwrt records: Fibocom AT+GTCCINFO?", () => {
  it("reads a serving cell's band, bandwidth, signal-to-noise, RSRP and RSRQ from their own columns", () => {
    // 4G and 5G at once; channels and PCIs in hexadecimal (300, 650000, 211, 142), TAC 10001, cell ID 134217758
    const cc = parseFibocomCcInfo("+GTCCINFO: 1,4,272,01,2711,800001E,12C,D3,101,100,24,58,58,20\r\n1,9,272,01,2711,800001E,9EB10,8E,5078,100,82,74,74,67\r\n\r\nOK\r\n", "FM160-EAU");
    assert.equal(cc.mode, "NSA");
    assert.deepEqual(
      [cc.lte, cc.nr].map((c) => [c?.band, c?.bandwidthMhz, c?.arfcn, c?.pci, c?.rsrpDbm, c?.rsrqDb, c?.sinrDb, c?.rssiDbm, c?.tac, c?.cellId]),
      [[1, 20, 300, 211, -82, -10, 12, null, "10001", "134217758"], [78, 100, 650000, 142, -82, -10, 18, null, "10001", "134217758"]]
    );
  });

  it("leaves 255 and what a 3G line has in those columns unread", () => {
    const none = parseFibocomCcInfo("+GTCCINFO: 1,9,272,01,2711,800001E,9EB10,8E,5078,100,255,255,255,255\nOK").nr;
    assert.deepEqual([none?.rsrpDbm, none?.rsrqDb, none?.sinrDb, none?.band], [null, null, null, 78]);
    const umts = parseFibocomCcInfo("+GTCCINFO: 1,2,272,01,2711,800001E,2A3D,D3,1,20,40,1,45,0,30\nOK").lte;
    assert.deepEqual([umts?.rsrpDbm, umts?.rsrqDb, umts?.sinrDb, umts?.bandwidthMhz], [null, null, null, null]);
  });

  it("reads a neighbour's RSRP and RSRQ, and a 5G one's signal-to-noise, where the manuals list them", () => {
    const { neighbours } = parseFibocomCcInfo(
      "+GTCCINFO: 1,4,272,01,2711,800001E,12C,D3,101,100,24,58,58,20\n2,4,272,01,2711,800001E,73A,8E,75,50,50,20\n2,9,272,01,2711,800001E,9EB10,D3,60,66,66,57\nOK", "FM160-EAU");
    assert.deepEqual(neighbours.map((n) => [n.rat, n.arfcn, n.pci, n.rsrpDbm, n.rsrqDb, n.rssiDbm, n.sinrDb]), [
      ["LTE", 1850, 142, -90, -10, null, null],
      ["NR", 650000, 211, -90, -15, null, 7],
    ]);
  });

  it("tells decimal channels from hexadecimal ones by the serving cell's band, the PCI with them", () => {
    const decimal = parseFibocomCcInfo("+GTCCINFO: 1,9,272,01,2711,800001E,650000,211,5078,500,18,74,74,67\n2,4,272,01,2711,800001E,1850,142,75,50,50,20\nOK", "FM350-GL");
    assert.deepEqual([decimal.nr?.arfcn, decimal.nr?.pci, decimal.nr?.tac, decimal.nr?.cellId], [650000, 211, "10001", "134217758"]);
    assert.deepEqual([decimal.neighbours[0]?.arfcn, decimal.neighbours[0]?.pci], [1850, 142]);
    // The band decides whatever the model is, and the model only where no band does
    assert.equal(parseFibocomCcInfo("+GTCCINFO: 1,4,272,01,2711,800001E,1850,211,103,100,20,58,58,20\nOK", "FM650-CN").lte?.arfcn, 1850);
    assert.equal(parseFibocomCcInfo("+GTCCINFO: 1,4,272,01,2711,800001E,1850,211,,,,58,58,20\nOK", "FM350-GL").lte?.pci, 211);
    assert.equal(parseFibocomCcInfo("+GTCCINFO: 1,4,272,01,2711,800001E,672,211,,,,58,58,20\nOK", "FM160-EAU").lte?.arfcn, 1650);
  });

  it("divides an FM350's 5G bandwidth by five and leaves its signal-to-noise, whose unit is not settled, out", async () => {
    const { client } = fibocom("FM350-GL", { servingReply: "+GTCCINFO: 1,9,272,01,2711,800001E,650000,142,5078,500,18,74,74,67\r\n\r\nOK\r\n" });
    const nr = (await client.withSession((s) => s.telemetry()))?.nr;
    assert.deepEqual([nr?.arfcn, nr?.pci, nr?.bandwidthMhz, nr?.rsrpDbm, nr?.sinrDb], [650000, 142, 100, -82, null]);
  });
});

describe("openwrt records: Fibocom carriers and temperature", () => {
  it("takes a carrier line that names its RAT, and a positive RSRP as an index", () => {
    const carriers = parseFibocomCaInfo("+GTCAINFO:\r\nLTE PCC:101,211,300,100,2,1,3,1,58\r\nLTE SCC1:2,0,103,142,1850,75,75,2,1,3,1,52\r\nNR SCC1:2,0,5078,142,650000,100,0,4,1,3,66\r\nSCC 2:2,0,103,211,1850,75,75,2,1,3,1,-88\r\n\r\nOK");
    assert.deepEqual(carriers.map((c) => [c.rat, c.band, c.pci, c.rsrpDbm]), [["LTE", 3, 142, -88], ["NR", 78, 142, -90], ["LTE", 3, 211, -88]]);
  });

  it("reads the temperature from the answer, not from the command echoed before it", async () => {
    const echoing = fibocom("FM650-CN");
    const plain = await echoing.client.withSession((s) => s.telemetry());
    assert.equal(plain?.temperatureC, 45.5);
    const mute = fibocom("FM650-CN", { temperatureReply: "AT+MTSM=1\r\n\r\nOK\r\n" });
    assert.equal((await mute.client.withSession((s) => s.telemetry()))?.temperatureC, null, "the 1 of the echo is no temperature");
    const echoed = fibocom("FM650-CN", { temperatureReply: "AT+MTSM=1\r\n+MTSM: 47\r\n\r\nOK\r\n" });
    assert.equal((await echoed.client.withSession((s) => s.telemetry()))?.temperatureC, 47);
  });

  it("asks an FM350 with its own command, in thousandths of a degree", async () => {
    const { state, client } = fibocom("FM350-GL");
    assert.equal((await client.withSession((s) => s.telemetry()))?.temperatureC, 46.2);
    assert.ok(!state.executedCommands.includes("AT+MTSM=1"));
    const other = fibocom("FM160-EAU");
    await other.client.withSession((s) => s.telemetry());
    assert.ok(!other.state.executedCommands.some((cmd) => cmd.startsWith("AT+GTSENRDTEMP")));
  });
});

describe("openwrt records: Quectel readings", () => {
  it("reads an LTE neighbour's RSRQ before its RSRP beside an LTE cell, and after it beside a 3G one", () => {
    const signals = (text: string, line?: "qualcomm" | "unisoc" | "lte") => parseQuectelNeighbours(text, line).map((n) => [n.arfcn, n.pci, n.rsrpDbm, n.rsrqDb, n.rssiDbm, n.sinrDb]);
    assert.deepEqual(signals('+QENG: "neighbourcell intra","LTE",300,211,-11,-90,-60,10,37,7,16,6,44\n+QENG: "neighbourcell inter","LTE",1850,142,-12,-95,-66,8,30,0,30,7\nOK'), [[300, 211, -90, -11, -60, 0], [1850, 142, -95, -12, -66, -4]]);
    assert.deepEqual(signals('+QENG: "neighbourcell inter","LTE",1850,-,-,-,-,-,37,0,30,7\nOK'), [[1850, null, null, null, null, null]]);
    assert.deepEqual(signals('+QENG: "neighbourcell","LTE",300,211,-90,-11,-60\nOK'), [[300, 211, -90, -11, null, null]], "the last field is the selection level");
  });

  it("reads an RM500U's neighbours in their own order", async () => {
    const signals = (text: string) => parseQuectelNeighbours(text, "unisoc").map((n) => [n.rat, n.pci, n.rsrpDbm, n.rsrqDb, n.rssiDbm, n.sinrDb]);
    assert.deepEqual(signals('+QENG: "neighbourcell intra","LTE",300,211,-90,-11,38,12,7,16,6,4\nOK'), [["LTE", 211, -90, -11, null, 12]]);
    assert.deepEqual(signals('+QENG: "neighbourcell","LTE",300,211,-90,-11,12,38,4\n+QENG: "neighbourcell","NR",650000,142,-88,-12,9,-,32\nOK'), [["LTE", 211, -90, -11, null, 12], ["NR", 142, -88, -12, null, 9]]);
    assert.deepEqual(signals('+QENG: "neighbourcell","LTE",300,211,-90,-11,18,1,2,3,4,4\nOK'), [["LTE", 211, -90, -11, null, null]], "beside a 3G cell");
  });

  it("reads a 5G carrier's short and long line", () => {
    const row = (text: string) => parseQuectelCaInfo(text).map((c) => [c.band, c.bandwidthMhz, c.pci, c.rsrpDbm, c.rsrqDb, c.rssiDbm, c.sinrDb]);
    assert.deepEqual(row('+QCAINFO: "SCC",650000,12,"NR5G BAND 78",142'), [[78, 100, 142, null, null, null, null]]);
    assert.deepEqual(row('+QCAINFO: "SCC",650000,12,"NR5G BAND 78",142,-88,-11,1850'), [[78, 100, 142, -88, -11, null, 18.5]]);
    assert.deepEqual(row('+QCAINFO: "SCC",650000,12,"NR5G BAND 78",2,142,1,2,650000'), [[78, 100, 142, null, null, null, null]], "the uplink's fields are no signal");
    assert.deepEqual(row('+QCAINFO: "SCC",650000,12,"NR5G BAND 78",2,142,0,-,-,-88,-11,-250'), [[78, 100, 142, -88, -11, null, -2.5]]);
  });

  it("lists the carriers in use only, and their LTE signal-to-noise where its unit is certain", () => {
    const lte = (state: number, sinr: number): string => `+QCAINFO: "SCC",1850,75,"LTE BAND 3",${state},211,-88,-11,-60,${sinr},0,-,-`;
    assert.deepEqual(parseQuectelCaInfo([lte(1, 10), lte(0, 10), '+QCAINFO: "SCC",650000,12,"NR5G BAND 78",1,142,0,-,-'].join("\n")), [], "configured is not in use");
    const sinr = (value: number, model?: string) => parseQuectelCaInfo(lte(2, value), model)[0]?.sinrDb;
    assert.deepEqual([sinr(10, "RM520N-GL"), sinr(10, "RM551E-GL"), sinr(-4, "RM500Q-GL")], [10, 10, -4]);
    assert.deepEqual([sinr(10, "RM500Q-GL"), sinr(10)], [null, null], "whole dB or fifths of one, by the firmware");
    assert.deepEqual([sinr(150, "RM500Q-GL"), sinr(10, "RM500U-CN")], [10, -18], "fifths of a dB from -20");
  });

  it("reads the 5G bandwidth codes of the current manuals, and an RM500U's as MHz", () => {
    const sa = (band: number, code: number, line?: "unisoc") => parseQuectelServingCell(`+QENG: "servingcell","NOCONN","NR5G-SA","TDD",272,01,800001E,142,2711,650000,${band},${code},-82,-10,18,1,0`, line).nr?.bandwidthMhz;
    assert.deepEqual([8, 9, 10, 11, 12, 15, 16].map((code) => sa(78, code)), [60, 70, 80, 90, 100, 35, 45]);
    assert.deepEqual([sa(78, 13), sa(78, 14), sa(258, 13), sa(258, 14)], [null, null, 200, 400], "no band below n257 is that wide");
    assert.deepEqual([sa(78, 100, "unisoc"), sa(78, 20, "unisoc"), sa(78, 12, "unisoc")], [100, 20, null]);
    const nsa = '+QENG: "servingcell","NOCONN"\n+QENG: "LTE","FDD",272,01,800001E,211,300,1,5,5,2711,-82,-8,-56,19,14,85,30\n+QENG: "NR5G-NSA",272,01,142,-82,18,-10,650000,78,';
    assert.equal(parseQuectelServingCell(`${nsa}12,1`).nr?.bandwidthMhz, 100);
    assert.equal(parseQuectelServingCell(`${nsa}100,2711,1`, "unisoc").nr?.bandwidthMhz, null, "that field is the cell ID there");
  });

  it("reads the temperature whether its value is quoted or not", async () => {
    assert.equal(parseQuectelTemp('+QTEMP:"aoss0-usr","26"\r\n+QTEMP:"mdm-q6-usr","31"\r\n\r\nOK'), 31);
    assert.equal(parseQuectelTemp('+QTEMP: "soc-thermal",42\nOK'), 42);
  });

  it("reads the 4G transmit power in tenths of a dBm, and in dBm on an RM500U", async () => {
    const reply = (power: number): string => `+QENG: "servingcell","NOCONN","LTE","FDD",272,01,800001E,211,300,1,5,5,2711,-82,-8,-56,19,14,${power},30\r\n\r\nOK\r\n`;
    const power = async (model: string, value: number) => (await quectel(model, { servingReply: reply(value) }).client.withSession((s) => s.telemetry()))?.lte?.puschTxDbm;
    assert.deepEqual([await power("RM520N-GL", 20), await power("RM520N-GL", -35), await power("RM520N-GL", 210)], [2, -3.5, 21]);
    assert.equal(await power("RM500U-CN", 20), 20);
  });

  it("gives each RAT its own antenna readings", async () => {
    const servingReply = '+QENG: "servingcell","NOCONN"\r\n+QENG: "LTE","FDD",272,01,800001E,211,300,1,5,5,2711,-82,-8,-56,19,14,85,30\r\n+QENG: "NR5G-NSA",272,01,142,-90,18,-10,650000,78,12,1\r\n\r\nOK\r\n';
    const chains = async (antennaReply: string) => {
      const t = await quectel("RM520N-GL", { servingReply, antennaReply }).client.withSession((s) => s.telemetry());
      return [t?.lte?.rxRsrpDbm, t?.nr?.rxRsrpDbm];
    };
    assert.deepEqual(await chains("+QRSRP: -82,-84,-85,-32768,LTE\r\n+QRSRP: -90,-91,-92,-93,NR5G\r\n\r\nOK\r\n"), [[-82, -84, -85, null], [-90, -91, -92, -93]]);
    assert.deepEqual(await chains("+QRSRP: -82,-84,-85,-86,LTE\r\n\r\nOK\r\n"), [[-82, -84, -85, -86], null]);
    assert.deepEqual(await chains("+QRSRP: -82,-84,-85,-86\r\n\r\nOK\r\n"), [[-82, -84, -85, -86], [-82, -84, -85, -86]], "a line without a RAT stands for both, as before");
  });
});
