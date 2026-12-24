import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CpeApiError } from "../src/session-errors.ts";
import type { WriteCheck } from "../src/device-access.ts";
import { OPENWRT_ANONYMOUS_SESSION, OpenwrtUbusClient, forgetOpenwrtSimReads, extractAtResponse, openwrtProtocol, openwrtStatusError } from "../src/drivers/openwrt.ts";
import { parseSystemInfo } from "../src/protocols/ubus-system.ts";
import { atValueLine, detectModemBrand, isAtError, modemBrandOf, parseCfun, parseOperatorName, parseSimPin, splitAtCsv } from "../src/protocols/at/common.ts";
import { parseQuectelCaInfo, parseQuectelCsi, parseQuectelDataCounter, parseQuectelNeighbours, parseQuectelRsrp, parseQuectelServingCell, parseQuectelTemp, parseQuectelTempSensors, quectelLteSinr } from "../src/protocols/at/quectel.ts";
import { parseFibocomAct, parseFibocomCaInfo, parseFibocomCcInfo } from "../src/protocols/at/fibocom.ts";
import { LanHttp } from "../src/protocols/transport.ts";
import { OPENWRT_PASSWORD, OPENWRT_SESSION_TOKEN as SESSION_TOKEN, openwrtRouter } from "./helpers/openwrt-router.ts";

function newCheck(): WriteCheck {
  return { endpoints: [], readback: "none", reason: null };
}

describe("openwrt: helpers and parsing", () => {
  it("extracts text responses from varied RPC reply shapes", () => {
    assert.equal(extractAtResponse("OK"), "OK");
    assert.equal(extractAtResponse(["line 1", "line 2"]), "line 1\nline 2");
    assert.equal(extractAtResponse({ response: "AT+QENG: ...\nOK" }), "AT+QENG: ...\nOK");
    assert.equal(extractAtResponse({ stdout: "ATI output" }), "ATI output");
    assert.equal(extractAtResponse({ output: ["part 1", "part 2"] }), "part 1\npart 2");
    assert.equal(extractAtResponse(null), "");
  });

  it("detects modem brand from ATI string", () => {
    assert.equal(detectModemBrand("Quectel\nRM520N-GL\nOK"), "quectel");
    assert.equal(detectModemBrand("Fibocom Wireless Inc.\nFM650-CN\nOK"), "fibocom");
    assert.equal(detectModemBrand("FM350-GL"), "fibocom");
    assert.equal(detectModemBrand("Generic Module"), "quectel");
  });

  it("splits AT csv line handling quoted strings correctly", () => {
    const fields = splitAtCsv('"servingcell","NOCONN","NR5G-SA","TDD",460,00');
    assert.deepEqual(fields, ["servingcell", "NOCONN", "NR5G-SA", "TDD", "460", "00"]);
  });

  it("calculates Quectel LTE SINR using 2*X - 20 formula", () => {
    assert.equal(quectelLteSinr(0), -20);
    assert.equal(quectelLteSinr(10), 0);
    assert.equal(quectelLteSinr(20), 20);
    assert.equal(quectelLteSinr(25), 30);
    assert.equal(quectelLteSinr(30), 40);
    // Values outside [0, 30] left as direct dB
    assert.equal(quectelLteSinr(-5), -5);
    assert.equal(quectelLteSinr(35), 35);
    assert.equal(quectelLteSinr(null), null);
  });

  it("parses Quectel 5G SA serving cell", () => {
    const text = '+QENG: "servingcell","NOCONN","NR5G-SA","TDD",460,00,01A2B3C,142,000A,627264,78,12,-82,-10,18,1,0';
    const parsed = parseQuectelServingCell(text);
    assert.equal(parsed.mode, "SA");
    assert.equal(parsed.plmn, "46000");
    assert.ok(parsed.nr !== null);
    assert.equal(parsed.nr.cellId, "1715004");
    assert.equal(parsed.nr.pci, 142);
    assert.equal(parsed.nr.tac, "10");
    assert.equal(parsed.nr.arfcn, 627264);
    assert.equal(parsed.nr.band, 78);
    assert.equal(parsed.nr.bandwidthMhz, 100);
    assert.equal(parsed.nr.rsrpDbm, -82);
    assert.equal(parsed.nr.rsrqDb, -10);
    assert.equal(parsed.nr.sinrDb, 18);
  });

  it("parses Quectel 5G NSA (EN-DC) serving cells with SINR conversion", () => {
    const text =
      '+QENG: "servingcell","CONNECT","LTE","FDD",460,00,1A2B3C,456,100,1,3,3,1A2B,-80,-10,-55,20,15\n' +
      '+QENG: "NR5G-NSA",460,00,142,-82,18,-10,627264,78,12,1';
    const parsed = parseQuectelServingCell(text);
    assert.equal(parsed.mode, "NSA");
    assert.equal(parsed.plmn, "46000");
    assert.ok(parsed.lte !== null);
    assert.equal(parsed.lte.pci, 456);
    assert.equal(parsed.lte.band, 1);
    assert.equal(parsed.lte.sinrDb, 20); // 2 * 20 - 20 = 20 dB
    assert.ok(parsed.nr !== null);
    assert.equal(parsed.nr.pci, 142);
    assert.equal(parsed.nr.band, 78);
    assert.equal(parsed.nr.bandwidthMhz, 100);
  });

  it("parses Quectel LTE only serving cell", () => {
    const text = '+QENG: "servingcell","CONNECT","LTE","FDD",460,00,1A2B3C,456,100,1,3,3,1A2B,-80,-10,-55,25,15';
    const parsed = parseQuectelServingCell(text);
    assert.equal(parsed.mode, "LTE");
    assert.equal(parsed.plmn, "46000");
    assert.ok(parsed.lte !== null);
    assert.equal(parsed.nr, null);
    assert.equal(parsed.lte.sinrDb, 30); // 2 * 25 - 20 = 30 dB
  });

  it("parses Quectel QCAINFO secondary carriers", () => {
    const text =
      '+QCAINFO: "PCC",627264,12,"NR5G BAND 78",142,-82,-10,1800\n' +
      '+QCAINFO: "SCC",634000,12,"NR5G BAND 78",2,143,0,-,-,-85,-11,1600\n' +
      '+QCAINFO: "SCC",1650,50,"LTE BAND 3",2,211,-88,-12,-62,12,0,-,-';
    const carriers = parseQuectelCaInfo(text);
    assert.equal(carriers.length, 2);
    assert.equal(carriers[0]?.rat, "NR");
    assert.equal(carriers[0]?.arfcn, 634000);
    assert.equal(carriers[0]?.bandwidthMhz, 100);
    assert.equal(carriers[0]?.pci, 143);
    assert.equal(carriers[1]?.rat, "LTE");
    assert.equal(carriers[1]?.arfcn, 1650);
    assert.equal(carriers[1]?.bandwidthMhz, 10); // 50 RB -> 10 MHz
    assert.equal(carriers[1]?.pci, 211);
  });

  it("parses Quectel neighbour cells", () => {
    const text =
      '+QENG: "neighbourcell","NR5G",627264,145,-88,-12,12\n' +
      '+QENG: "neighbourcell intra","LTE",1650,211,-90,-11,-60,15';
    const neighbours = parseQuectelNeighbours(text);
    assert.equal(neighbours.length, 2);
    assert.equal(neighbours[0]?.rat, "NR");
    assert.equal(neighbours[0]?.pci, 145);
    assert.equal(neighbours[0]?.rsrpDbm, -88);
    assert.equal(neighbours[1]?.rat, "LTE");
    assert.equal(neighbours[1]?.pci, 211);
    assert.equal(neighbours[1]?.sinrDb, 10); // 2 * 15 - 20 = 10 dB
  });

  it("parses Quectel QRSRP 4-antenna report", () => {
    const text = "+QRSRP: -82,-84,-85,-86,NR5G";
    const chains = parseQuectelRsrp(text);
    assert.deepEqual(chains, [-82, -84, -85, -86]);
    assert.equal(parseQuectelRsrp("invalid"), null);
  });

  it("parses Quectel QTEMP temperatures", () => {
    const text = '+QTEMP: "soc-thermal",42\n+QTEMP: "pa-thermal",51\n+QTEMP: "modem-thermal",45';
    assert.equal(parseQuectelTemp(text), 51);
    assert.equal(parseQuectelTemp("none"), null);
  });

  it("reads the operator's name from AT+COPS?, never a PLMN or a missing registration for one", () => {
    assert.equal(parseOperatorName('+COPS: 0,0,"Three",11\r\n\r\nOK\r\n'), "Three");
    assert.equal(parseOperatorName('+COPS: 1,1,"3 IRL",7\nOK\n'), "3 IRL");
    assert.equal(parseOperatorName('+COPS: 0,2,"27201",7\nOK\n'), null, "the numeric format is a PLMN, not a name");
    assert.equal(parseOperatorName("+COPS: 0\nOK\n"), null, "not registered");
    assert.equal(parseOperatorName("ERROR\n"), null);
    assert.equal(parseOperatorName(""), null);
    assert.equal(parseOperatorName(`+COPS: 0,0,"${"x".repeat(80)}",7`), null, "an over-long name is not one");
  });

  it("parses Fibocom GTCCINFO serving cells and neighbours with RSRP conversion", () => {
    // raw Rsrp 74: NR RSRP is 74 - 156 = -82 dBm; LTE raw Rsrp 60 is 60 - 140 = -80 dBm
    const text =
      "+GTCCINFO: 1,9,460,00,000A,01A2B3C,99240,8E,5078,100,82,74,74,67\n" +
      "+GTCCINFO: 1,4,460,00,000A,01A2B3D,672,D3,103,100,20,60,60,20\n" +
      "+GTCCINFO: 2,9,460,00,000A,01A2B3E,99240,143,70,68,68,63";
    const parsed = parseFibocomCcInfo(text);
    assert.equal(parsed.mode, "NSA");
    assert.equal(parsed.plmn, "46000");
    assert.ok(parsed.nr !== null);
    assert.equal(parsed.nr.rsrpDbm, -82);
    assert.ok(parsed.lte !== null);
    assert.equal(parsed.lte.rsrpDbm, -80);
    assert.equal(parsed.neighbours.length, 1);
    assert.equal(parsed.neighbours[0]?.rat, "NR");
    assert.equal(parsed.neighbours[0]?.pci, 323); // 0x143 = 323
    assert.equal(parsed.neighbours[0]?.rsrpDbm, -88); // 68 - 156 = -88 dBm
  });
});

describe("openwrt: Quectel's packet data counters", () => {
  it("reads bytes sent, then received, as the module's AT manual orders them", () => {
    assert.deepEqual(parseQuectelDataCounter("+QGDNRCNT: 3832,4618\r\n\r\nOK\r\n", "+QGDNRCNT:"), { sent: 3832n, received: 4618n });
    assert.deepEqual(parseQuectelDataCounter("AT+QGDCNT?\n+QGDCNT: 0,18446744073709551615\nOK", "+QGDCNT:"), { sent: 0n, received: 18446744073709551615n });
    assert.equal(parseQuectelDataCounter("+QGDCNT: 1,2\nOK", "+QGDNRCNT:"), null, "the other mode's counter is not this one");
    assert.equal(parseQuectelDataCounter("+QGDNRCNT: -1,2\nOK", "+QGDNRCNT:"), null);
    assert.equal(parseQuectelDataCounter("+QGDNRCNT: 1\nOK", "+QGDNRCNT:"), null);
    assert.equal(parseQuectelDataCounter("ERROR", "+QGDNRCNT:"), null);
  });

  it("reads the counter of the mode the module is in, and none when it has no service", async () => {
    const { client, state } = openwrtRouter({ brand: "quectel" });
    const sa = await client.withSession((s) => s.telemetry());
    assert.ok(sa);
    assert.deepEqual([sa.traffic?.totalDownloadBytes, sa.traffic?.totalUploadBytes, sa.traffic?.counterSource], [15_849_203_712n, 2_194_810_368n, "AT+QGDNRCNT?"]);
    assert.equal(sa.traffic?.downloadBytesPerSec, null, "a rate comes from two polls");
    assert.ok(!state.executedCommands.includes("AT+QGDCNT?"), "5G standalone counts on QGDNRCNT alone");
    state.serving = "none";
    const searching = await client.withSession((s) => s.telemetry());
    assert.equal(searching?.traffic, null);
  });

  it("leaves the traffic unread when the module answers the counter with an error", async () => {
    const { client } = openwrtRouter({ brand: "quectel", atErrors: ["AT+QGDNRCNT"] });
    assert.equal((await client.withSession((s) => s.telemetry()))?.traffic, null);
  });
});

describe("openwrt: session and Quectel integration", () => {
  it("performs precheck and logs in using anonymous session token", async () => {
    const { mock, calls, client } = openwrtRouter({ brand: "quectel" });
    const http = new LanHttp({
      baseUrl: "http://192.168.1.1",
      fetchImpl: mock.fetchImpl,
      timeoutMs: 2000,
      signal: new AbortController().signal,
    });
    assert.ok(openwrtProtocol.precheck);
    const pre = await openwrtProtocol.precheck(http);
    assert.deepEqual(pre, { occupied: false, locked: null });

    const identity = await client.withSession(async (s) => s.identify());
    assert.ok(identity);
    assert.equal(identity.model, "RM520N-GL");
    assert.equal(identity.variant, "quectel");
    assert.equal(identity.hardwareVersion, null, "the module's make is no hardware version");
    assert.equal(identity.softwareVersion, "RM520NGLAAR01A07M4G");

    // Login call used OPENWRT_ANONYMOUS_SESSION
    const loginCall = calls.find((c) => c.object === "session" && c.method === "login");
    assert.ok(loginCall);
    assert.equal(loginCall.session, OPENWRT_ANONYMOUS_SESSION);

    // Logout destroyed the session
    const destroyCall = calls.find((c) => c.object === "session" && c.method === "destroy");
    assert.ok(destroyCall);
    assert.equal(destroyCall.session, SESSION_TOKEN);
  });

  it("keeps its ubus session longer than an operator search, and reads a later status 6 as the session, never the password", async () => {
    const { calls, client } = openwrtRouter();
    await client.withSession((s) => s.identify());
    const login = calls.find((c) => c.object === "session" && c.method === "login");
    assert.ok(Number(login?.args["timeout"]) > 180, `a session of ${String(login?.args["timeout"])} s outlives an AT+COPS of 3 minutes`);
    // The login's refusal is the password; a later call's is the session or the access list
    const refused = openwrtStatusError(6, "session", "login");
    assert.ok(refused instanceof CpeApiError && refused.code === "108006", "a refused password, which the session client latches on");
    const later = openwrtStatusError(6, "gl-modem", "send_at");
    assert.ok(later instanceof CpeApiError && later.code === "ubus-6" && !later.latchesBreaker && /session may have expired|access list/.test(later.message));
    assert.equal(openwrtStatusError(4, "gl-modem", "send_at"), null, "other statuses: the default error");
  });

  it("handles wrong password and rejects invalid session", async () => {
    const wrong = openwrtRouter({ loginStatus: 6 });
    await assert.rejects(wrong.client.withSession((s) => s.identify()), (err: unknown) => err instanceof CpeApiError && err.code === "108006");

    const invalid = openwrtRouter({ loginPayload: { not_a_session: true } });
    await assert.rejects(invalid.client.withSession((s) => s.identify()), (err: unknown) => err instanceof CpeApiError && err.code === "108006");
  });

  it("polls Quectel telemetry, neighbours and lock state", async () => {
    const { client } = openwrtRouter({ brand: "quectel" });
    await client.withSession(async (s) => {
      const telem = await s.telemetry();
      assert.equal(telem.mode, "SA");
      assert.equal(telem.plmn, "46000");
      assert.equal(telem.temperatureC, 46);
      assert.equal(telem.operatorName, "Three");
      assert.equal(telem.signalBars, null, "the module reports no bars: none are made up");
      assert.equal(telem.carriers.length, 1);
      assert.deepEqual(telem.nr?.rxRsrpDbm, [-82, -84, -85, -86]);

      const neigh = await s.neighbours();
      assert.equal(neigh.length, 2);

      const locks = await s.lockState();
      assert.deepEqual(locks.lteBands, [1, 3, 7]);
      assert.deepEqual(locks.nrBands, [41, 78]);
      assert.equal(locks.networkMode, "auto");
      assert.deepEqual(locks.lteCell, { locked: false });
      assert.deepEqual(locks.nrCell, { locked: false });
    });
  });

  it("executes Quectel band lock, cell lock, unlock, and reboot", async () => {
    const { state, client } = openwrtRouter({ brand: "quectel" });
    await client.withSession(async (s) => {
      // 1. Band lock
      const bandCheck = newCheck();
      await s.setBandLock({ lte: [1, 3], nr: [78], networkMode: "nr_sa" }, bandCheck);
      assert.equal(bandCheck.readback, "match");
      assert.equal(state.lteBand, "1:3");
      assert.equal(state.nrBand, "78");
      assert.equal(state.modePref, "NR5G");

      // 2. Cell lock (5G)
      const cellCheck = newCheck();
      await s.setCellLock({ rat: "NR", band: 78, arfcn: 627264, pci: 142, scsKhz: 30 }, cellCheck);
      assert.equal(cellCheck.readback, "match");
      assert.equal(state.lock5g, "142,627264,30,78");

      // 3. Unlock all
      const unlockCheck = newCheck();
      await s.unlockAll(unlockCheck);
      assert.equal(unlockCheck.readback, "match");
      assert.equal(state.lock4g, "0");
      assert.equal(state.lock5g, "0");
      assert.equal(state.modePref, "AUTO");

      // 4. Reboot
      const rebootCheck = newCheck();
      await s.reboot(rebootCheck);
      assert.equal(rebootCheck.readback, "pending");
      assert.ok(state.executedCommands.includes("AT+CFUN=1,1"));
    });
  });
});

describe("openwrt: Fibocom's carrier aggregation", () => {
  it("lists the activated secondary carriers of AT+GTCAINFO? and leaves the primary to AT+GTCCINFO?", () => {
    const answer = [
      "+GTCAINFO:",
      "PCC:101,211,300,100,100,2,1,3,1,-81",
      "SCC 1:2,1,103,142,1850,75,75,2,1,3,1,-88",
      "SCC2:2,0,578,142,650000,12,255,2,255,3,255,-90",
      "SCC 3:1,0,107,211,3100,50,255,2,255,3,255,-95",
      "SCC 4:2,0,999,1,1,1,1",
      "",
      "OK",
    ].join("\r\n");
    assert.deepEqual(parseFibocomCaInfo(answer), [
      { rat: "LTE", band: 3, arfcn: 1850, pci: 142, bandwidthMhz: 15, rsrpDbm: -88, rsrqDb: null, rssiDbm: null, sinrDb: null },
      // An NR carrier's bandwidth is coded per firmware: not guessed
      { rat: "NR", band: 78, arfcn: 650000, pci: 142, bandwidthMhz: null, rsrpDbm: -90, rsrqDb: null, rssiDbm: null, sinrDb: null },
    ]);
    // NR band codes come as 500 + band on some firmware and 5000 + band on others
    assert.equal(parseFibocomCaInfo("SCC 1:2,0,5078,142,650000,12,255,2,255,3,255,-90")[0]?.band, 78);
    assert.deepEqual(parseFibocomCaInfo("+GTCAINFO:\r\nOK"), []);
    assert.deepEqual(parseFibocomCaInfo("ERROR"), []);
    assert.deepEqual(parseFibocomCaInfo("SCC 1:2,0,103"), [], "too few fields");
    assert.equal(parseFibocomCaInfo("SCC 1:2,0,103,142,1850,75,75")[0]?.rsrpDbm, null, "no RSRP field");
  });
});

describe("openwrt: session and Fibocom integration", () => {
  it("polls Fibocom telemetry, neighbours and lock state", async () => {
    const { client } = openwrtRouter({ brand: "fibocom" });
    await client.withSession(async (s) => {
      const identity = await s.identify();
      assert.equal(identity.model, "FM650-CN");
      assert.equal(identity.variant, "fibocom");
      assert.equal(identity.softwareVersion, "19001.1000.00.01.01.01");

      const telem = await s.telemetry();
      assert.equal(telem.mode, "SA");
      assert.equal(telem.plmn, "46000");
      assert.equal(telem.temperatureC, 45.5);
      assert.equal(telem.operatorName, "Three");
      assert.equal(telem.signalBars, null);
      assert.ok(telem.nr !== null);
      assert.equal(telem.nr.rsrpDbm, -82);
      assert.deepEqual(telem.carriers.map((c) => [c.rat, c.band, c.arfcn, c.pci]), [["NR", 78, 649980, 211]], "the activated secondary only");

      const neigh = await s.neighbours();
      assert.equal(neigh.length, 1);
      assert.equal(neigh[0]?.pci, 323); // 0x143 = 323

      const locks = await s.lockState();
      assert.deepEqual(locks.lteBands, [1, 3]);
      assert.deepEqual(locks.nrBands, [41, 78]);
      assert.deepEqual(locks.lteCell, { locked: false });
      assert.deepEqual(locks.nrCell, { locked: false });
    });
  });

  it("locks a 5G cell on other Fibocom modules with the spacing and the band as the module's codes, and refuses a spacing it has no code for", async () => {
    const { state, client } = openwrtRouter({ brand: "fibocom", ati: "Fibocom Wireless Inc.\nFM160-EAU\nRevision: 89602.1000.00.04.02.12\n\nOK\n" });
    await client.withSession(async (s) => {
      // n78, 30 kHz: SCS code 1, band code 5078
      const tdd = newCheck();
      await s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, tdd);
      assert.equal(state.fibocomCellLock, "1,0,650000,142,1,5078");
      assert.deepEqual((await s.lockState()).nrCell, { locked: true, arfcn: 650000, pci: 142, band: 78, scsKhz: 30 });
      assert.equal(tdd.readback, "match");
      // n1, 15 kHz (the spacing an FDD band gets when none is given): SCS code 0, band code 501
      await s.setCellLock({ rat: "NR", band: 1, arfcn: 428000, pci: 211, scsKhz: null }, newCheck());
      assert.equal(state.fibocomCellLock, "1,0,428000,211,0,501");
      assert.deepEqual((await s.lockState()).nrCell, { locked: true, arfcn: 428000, pci: 211, band: 1, scsKhz: 15 });
      // A millimetre-wave cell (120 kHz): no code on record, refused before anything is sent
      const sent = state.executedCommands.length;
      const fr2 = newCheck();
      await assert.rejects(s.setCellLock({ rat: "NR", band: 258, arfcn: 2050000, pci: 142, scsKhz: 120 }, fr2), /15 or 30 kHz/);
      assert.equal(state.executedCommands.length, sent, "nothing went to the module");
      assert.deepEqual(fr2.endpoints, []);
      assert.equal(state.fibocomCellLock, "1,0,428000,211,0,501");
      assert.deepEqual((await s.lockState()).nrCell, { locked: true, arfcn: 428000, pci: 211, band: 1, scsKhz: 15 });
    });
  });

  it("reads a Fibocom cell lock back from the field it was written to: the RAT second, the lock type third", async () => {
    const { state, client } = openwrtRouter({ brand: "fibocom" });
    await client.withSession(async (s) => {
      const nr = newCheck();
      await s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, nr);
      // An FM6 module (this one is an FM650) takes the channel and PCI alone
      assert.equal(state.fibocomCellLock, "1,0,650000,142");
      assert.equal(nr.readback, "match");
      const locks = await s.lockState();
      assert.deepEqual(locks.nrCell, { locked: true, arfcn: 650000, pci: 142, band: null });
      assert.deepEqual(locks.lteCell, { locked: false });
      const lte = newCheck();
      await s.setCellLock({ rat: "LTE", band: 3, arfcn: 1850, pci: 211, scsKhz: null }, lte);
      assert.equal(lte.readback, "match");
      assert.deepEqual((await s.lockState()).lteCell, { locked: true, arfcn: 1850, pci: 211, band: null });
    });
  });

  it("writes the module's own capability list for every band, and stops at a command the module refuses", async () => {
    const { state, client } = openwrtRouter({ brand: "quectel" });
    await client.withSession(async (s) => {
      // Locked first, so "all" has something to undo
      await s.setBandLock({ lte: [3], nr: [78], networkMode: null }, newCheck());
      const check = newCheck();
      await s.setBandLock({ lte: "all", nr: "all", networkMode: "nr_nsa" }, check);
      assert.equal(state.lteBand, "1:3:5:7:8:20:28:38:40:41");
      assert.equal(state.nrBand, "1:3:28:41:77:78:79");
      assert.deepEqual([state.modePref, state.nrDisableMode], ["LTE:NR5G", "1"]);
      assert.deepEqual([check.readback, check.reason], ["match", null]);
      assert.deepEqual(check.endpoints, [
        "openwrt:AT+QNWPREFCFG/lte_band",
        "openwrt:AT+QNWPREFCFG/nr5g_band",
        "openwrt:AT+QNWPREFCFG/nsa_nr5g_band",
        "openwrt:AT+QNWPREFCFG/nr5g_disable_mode",
        "openwrt:AT+QNWPREFCFG/mode_pref",
      ]);
    });

    const refusing = openwrtRouter({ brand: "quectel", atErrors: ['AT+QNWPREFCFG="nr5g_band",'] });
    const refused = newCheck();
    await assert.rejects(
      refusing.client.withSession((s) => s.setBandLock({ lte: [3], nr: [78], networkMode: "lte" }, refused)),
      (err: unknown) => err instanceof CpeApiError && err.code === "at-error"
    );
    assert.equal(refusing.state.lteBand, "3", "what went before the refusal was written");
    assert.equal(refusing.state.modePref, "AUTO", "nothing after it was sent");
    assert.deepEqual(refused.endpoints, ["openwrt:AT+QNWPREFCFG/lte_band", "openwrt:AT+QNWPREFCFG/nr5g_band"]);

    // No capability list to go by: "all" is not guessed
    const mute = openwrtRouter({ brand: "quectel", atErrors: ['AT+QNWPREFCFG="ue_capability_band"'] });
    await assert.rejects(mute.client.withSession((s) => s.setBandLock({ lte: "all", nr: null, networkMode: null }, newCheck())), /no capability band list/);
    assert.equal(mute.state.lteBand, "1:3:7");
  });

  it("reads a lock setting the module does not answer for as unknown, never as unlocked", async () => {
    const quectel = openwrtRouter({ brand: "quectel", atErrors: ['AT+QNWPREFCFG="lte_band"', 'AT+QNWLOCK="common/5g"'] });
    const q = await quectel.client.withSession((s) => s.lockState());
    assert.deepEqual([q?.lteBands, q?.nrCell, q?.lteCell], [null, null, { locked: false }]);
    assert.deepEqual(q?.nrBands, [41, 78]);
    const fibocom = openwrtRouter({ brand: "fibocom", atErrors: ["AT+GTACT?", "AT+GTCELLLOCK?"] });
    const f = await fibocom.client.withSession((s) => s.lockState());
    assert.deepEqual([f?.lteBands, f?.nrBands, f?.lteCell, f?.nrCell, f?.networkMode], [null, null, null, null, null]);
  });

  it("reads and writes the Fibocom RAT selection with the bands, and refuses a mode the command is not documented for", async () => {
    assert.deepEqual(parseFibocomAct("+GTACT: 17,6,2,101,103,541,578\n\nOK\n"), { rat: 17, preferRat: 6, preferBand: 2, lte: [1, 3], nr: [41, 78] });
    assert.deepEqual(parseFibocomAct("+GTACT: 14,6,2\nOK\n"), { rat: 14, preferRat: 6, preferBand: 2, lte: "all", nr: "all" });
    assert.equal(parseFibocomAct("ERROR\n"), null);
    assert.equal(parseFibocomAct("+GTACT: 17\nOK\n"), null);

    const { state, client } = openwrtRouter({ brand: "fibocom" });
    await client.withSession(async (s) => {
      assert.equal((await s.lockState()).networkMode, "auto");
      const check = newCheck();
      await s.setBandLock({ lte: "all", nr: [41, 78], networkMode: "nr_sa" }, check);
      // 14 is 5G standalone only; the preferences stay as the module reports them
      assert.equal(state.fibocomAct, "14,6,2,5041,5078");
      assert.deepEqual([check.readback, check.reason], ["match", null]);
      assert.equal((await s.lockState()).networkMode, "nr_sa");
      const before = state.executedCommands.length;
      await assert.rejects(s.setBandLock({ lte: [1], nr: null, networkMode: "lte" }, newCheck()), /documented for automatic/);
      assert.ok(!state.executedCommands.slice(before).some((cmd) => cmd.startsWith("AT+GTACT=")), "nothing was written");
    });
    const refusing = openwrtRouter({ brand: "fibocom", atErrors: ["AT+GTACT="] });
    await assert.rejects(refusing.client.withSession((s) => s.setBandLock({ lte: [1], nr: null, networkMode: null }, newCheck())), (err: unknown) => err instanceof CpeApiError && err.code === "at-error");
  });

  it("executes Fibocom band lock with 100 + band and 50-prefixed band codes, and cell lock", async () => {
    const { state, client } = openwrtRouter({ brand: "fibocom" });
    await client.withSession(async (s) => {
      // 1. Band lock: LTE 1, 3 (+100) -> 101, 103; NR 78 (+500) -> 578
      const bandCheck = newCheck();
      await s.setBandLock({ lte: [1, 3], nr: [78], networkMode: null }, bandCheck);
      assert.equal(bandCheck.readback, "match");
      assert.equal(state.fibocomAct, "17,6,2,101,103,5078");

      // 2. Cell lock (LTE Band 3)
      const cellCheck = newCheck();
      await s.setCellLock({ rat: "LTE", band: 3, arfcn: 1650, pci: 211, scsKhz: null }, cellCheck);
      assert.equal(cellCheck.readback, "match");
      assert.equal(state.fibocomCellLock, "0,0,1650,211");

      // 3. Unlock all
      const unlockCheck = newCheck();
      await s.unlockAll(unlockCheck);
      assert.equal(unlockCheck.readback, "match");
      assert.equal(state.fibocomCellLock, "0");
      assert.equal(state.fibocomAct, "17,6,2");

      // 4. Reboot
      const rebootCheck = newCheck();
      await s.reboot(rebootCheck);
      assert.equal(rebootCheck.readback, "pending");
      assert.ok(state.executedCommands.includes("AT+CFUN=1,1"));
    });
  });
});

describe("openwrt: finding the modem's AT service", () => {
  it("passes over a service that answers nothing and takes the one that answers", async () => {
    const { client, calls } = openwrtRouter({ brand: "quectel", modemRpcObject: "modem_ctrl", silentRpcObjects: ["gl-modem"] });
    const identity = await client.withSession((s) => s.identify());
    assert.equal(identity?.model, "RM520N-GL", "ATI was read from the service that answered");
    const atCalls = calls.filter((c) => c.object === "gl-modem" || c.object === "modem_ctrl");
    const lastSilent = atCalls.map((c) => c.object).lastIndexOf("gl-modem");
    assert.equal(lastSilent, 0, "asked once, then never again once the modem's own service answered");
  });

  it("takes a service that answers nothing when nothing else answers at all", async () => {
    const { client, calls } = openwrtRouter({ brand: "quectel", modemRpcObject: "none", silentRpcObjects: ["gl-modem"] });
    await client.withSession(async (s) => {
      assert.equal((await s.identify()).model, "Quectel 5G Module", "no answer: the make's fallback name");
      const before = calls.filter((c) => c.object === "modem_ctrl").length;
      await s.telemetry().catch(() => null);
      assert.equal(calls.filter((c) => c.object === "modem_ctrl").length, before, "the silent service stays the one used in the session");
    });
  });
});

describe("openwrt: telling the module's make apart", () => {
  it("names the make from ATI / CGMM text, or none", () => {
    assert.equal(modemBrandOf("Fibocom Wireless Inc.\nFM650-CN\nOK"), "fibocom");
    assert.equal(modemBrandOf("FM150-AE"), "fibocom");
    assert.equal(modemBrandOf("fm160-na"), "fibocom");
    assert.equal(modemBrandOf("Model: FM350-GL"), "fibocom");
    assert.equal(modemBrandOf("FG370-EA"), "fibocom");
    assert.equal(modemBrandOf("Quectel\nRM520N-GL\nOK"), "quectel");
    assert.equal(modemBrandOf("RG500Q-EA"), "quectel");
    assert.equal(modemBrandOf("EM120R-GL"), "quectel");
    assert.equal(modemBrandOf("Manufacturer: Generic Inc.\nRevision: 1.0"), null);
    assert.equal(modemBrandOf(""), null);
    assert.equal(detectModemBrand("Generic Module"), "quectel");
    assert.equal(isAtError("ERROR"), true);
    assert.equal(isAtError("\r\nerror\r\n"), true);
    assert.equal(isAtError("+CME ERROR: 100"), true);
    assert.equal(isAtError("+CMS ERROR: 500\n"), true);
    assert.equal(isAtError('+QENG: "servingcell","SEARCH"\n\nOK'), false);
    assert.equal(isAtError(""), false);
  });

  it("identifies a Fibocom FM160 from AT+CGMM when ATI names no make, and runs the Fibocom commands", async () => {
    const { state, client } = openwrtRouter({
      brand: "fibocom",
      ati: "Manufacturer: Generic Inc.\nRevision: 81600.0000.00.29.19.21\n\nOK\n",
      cgmm: "FM160-NA\n\nOK\n",
    });
    await client.withSession(async (s) => {
      const identity = await s.identify();
      assert.equal(identity.variant, "fibocom");
      assert.equal(identity.model, "FM160-NA");
      assert.equal(identity.softwareVersion, "19001.1000.00.01.01.01");

      const telem = await s.telemetry();
      assert.equal(telem.mode, "SA");
      assert.equal(telem.nr?.rsrpDbm, -82);
      assert.equal(telem.temperatureC, 45.5);

      const check = newCheck();
      await s.setBandLock({ lte: [1, 3], nr: [78], networkMode: null }, check);
      assert.equal(check.readback, "match");
      // An FM160 takes its bands with the preferences left empty
      assert.equal(state.fibocomAct, "17,,,101,103,5078");
    });
    assert.ok(state.executedCommands.includes("AT+CGMM"), "asked the model when ATI named no make");
    assert.ok(!state.executedCommands.some((c) => c.startsWith("AT+QNWPREFCFG") || c.startsWith("AT+QENG")), "no Quectel command went out");
  });

  it("falls back to Fibocom when neither ATI nor CGMM names the make and the Quectel serving-cell query answers ERROR", async () => {
    const { state, client } = openwrtRouter({
      brand: "fibocom",
      ati: "Manufacturer: Generic Inc.\nModel: 5G Module\n\nOK\n",
      cgmm: "5G Module\n\nOK\n",
      qengError: true,
    });
    await client.withSession(async (s) => {
      const identity = await s.identify();
      assert.equal(identity.variant, "fibocom");
      assert.equal(identity.model, "5G Module");

      const telem = await s.telemetry();
      assert.equal(telem.mode, "SA");
      assert.equal(telem.plmn, "46000");
      const neigh = await s.neighbours();
      assert.equal(neigh.length, 1);
    });
    assert.equal(state.executedCommands.filter((c) => c === 'AT+QENG="servingcell"').length, 1, "probed once");
    assert.ok(state.executedCommands.includes("AT+GTCCINFO?"));
  });

  it("switches to the Fibocom commands when a module taken for Quectel answers the serving-cell query with ERROR", async () => {
    const { state, client } = openwrtRouter({ brand: "fibocom", ati: "Quectel\nRM500Q-GL\n\nOK\n", qengError: true });
    await client.withSession(async (s) => {
      assert.equal((await s.identify()).variant, "quectel");
      const telem = await s.telemetry();
      assert.equal(telem.mode, "SA");
      assert.equal(telem.variant, "fibocom");
      assert.equal((await s.identify()).variant, "fibocom");

      // From here on the session speaks Fibocom
      const check = newCheck();
      await s.setBandLock({ lte: [1], nr: null, networkMode: null }, check);
      assert.equal(check.readback, "match");
      // One command carries every band: the NR bands the lock did not name go back as the module reports them
      assert.equal(state.fibocomAct, "17,6,2,101,541,578");
    });
  });
});

describe("openwrt: the router's and the module's status", () => {
  it("reads the channel state, the radio switch, the SIM card, the identifiers and the router's own load", async () => {
    forgetOpenwrtSimReads();
    const { client, calls } = openwrtRouter({ brand: "quectel", cfun: 4, systemInfo: { uptime: 7200, memory: { total: 1000, free: 300, buffered: 100, available: 600 } } });
    const t = await client.withSession((s) => s.telemetry());
    assert.ok(t);
    // NR SA: the CSI fills in the MCS and the layers the serving-cell line leaves empty (its CQI stays)
    assert.deepEqual([t.nr?.dlMcs, t.nr?.mimoLayers, t.nr?.cqi], [27, 4, 15]);
    assert.equal(t.status?.airplaneMode, true, "AT+CFUN 4: the radio is off");
    assert.deepEqual(t.status?.system, { uptimeSec: 7200, cpuPercent: null, memoryPercent: 40 });
    assert.deepEqual(t.status?.sim, { state: "ready", pinAttemptsLeft: 3, pukAttemptsLeft: 10, pinLockEnabled: null, slot: null });
    assert.deepEqual(t.ids, { imei: "860000000000000", imsi: "272010000000000", iccid: "8935301000000000000" });
    assert.ok(t.temperatures?.some((s) => s.kind === "pa" && s.celsius === 46));
    // The card and the identifiers are kept a minute: the next poll does not ask again
    const before = calls.filter((c) => JSON.stringify(c.args).includes("AT+CIMI")).length;
    await client.withSession((s) => s.telemetry());
    assert.equal(calls.filter((c) => JSON.stringify(c.args).includes("AT+CIMI")).length, before);
    forgetOpenwrtSimReads();
  });

  it("reads the card again once the connection is pointed elsewhere, within the minute", async () => {
    forgetOpenwrtSimReads();
    const { client, calls } = openwrtRouter({ brand: "quectel" });
    const asked = (): number => calls.filter((c) => JSON.stringify(c.args).includes("AT+CIMI")).length;
    await client.withSession((s) => s.telemetry());
    const first = asked();
    client.reconfigure({ cpeUrl: "http://192.168.1.1", cpeUsername: "", cpePassword: OPENWRT_PASSWORD });
    await client.withSession((s) => s.telemetry());
    assert.equal(asked(), first + 1, "a SIM read of the last connection is not shown for the new one");
    assert.equal(openwrtProtocol.forgetConnection, forgetOpenwrtSimReads);
    forgetOpenwrtSimReads();
  });

  it("a Fibocom module: the radio switch and the card, no PIN counts", async () => {
    forgetOpenwrtSimReads();
    const { client } = openwrtRouter({ brand: "fibocom", cpin: "SIM PIN" });
    const t = await client.withSession((s) => s.telemetry());
    assert.equal(t?.status?.airplaneMode, false);
    assert.deepEqual(t?.status?.sim, { state: "pin_required", pinAttemptsLeft: null, pukAttemptsLeft: null, pinLockEnabled: null, slot: null });
    assert.equal(t?.ids?.iccid, null, "QCCID is Quectel's");
    assert.equal(t?.status?.system, null, "no system info");
    forgetOpenwrtSimReads();
  });

  it("parses the answers as the standard and the module's manual write them", () => {
    assert.deepEqual(parseQuectelCsi('+QNWCFG: "lte_csi",20,2,11,1\r\nOK', "lte_csi"), { mcs: 20, layers: 2, cqi: 11 });
    assert.equal(parseQuectelCsi('+QNWCFG: "nr5g_csi",27,4,15,2', "lte_csi"), null, "another carrier's line");
    assert.equal(parseQuectelCsi("ERROR", "nr5g_csi"), null);
    assert.deepEqual([parseCfun("+CFUN: 1"), parseCfun("+CFUN: 4"), parseCfun("+CFUN: 0"), parseCfun("+CFUN: 7"), parseCfun("ERROR")], [false, true, true, null, null]);
    assert.deepEqual(parseSimPin("+CPIN: SIM PUK", ""), { state: "puk_required", pinAttemptsLeft: null, pukAttemptsLeft: null });
    assert.deepEqual(parseSimPin("+CME ERROR: 10", "").state, "absent");
    assert.deepEqual(parseSimPin("+CME ERROR: 13", "").state, "error");
    assert.deepEqual(parseSimPin("", "").state, null);
    assert.deepEqual([atValueLine("860000000000000\nOK", "+CGSN:"), atValueLine('+CGSN: "860000000000000"', "+CGSN:"), atValueLine("ERROR", null)], ["860000000000000", "860000000000000", null]);
    assert.deepEqual(parseSystemInfo({ uptime: 10, memory: { total: 1000, free: 200, buffered: 100, cached: 100 } }), { uptimeSec: 10, cpuPercent: null, memoryPercent: 60 });
    assert.deepEqual([parseSystemInfo(null), parseSystemInfo({ load: [1, 2, 3] })], [null, null]);
    // A router with a gigabyte of memory or more reports ten digits of bytes: read whole, the share is right
    assert.equal(parseSystemInfo({ uptime: 10, memory: { total: 2_090_000_000, available: 836_000_000 } })?.memoryPercent, 60);
    assert.equal(parseSystemInfo({ uptime: 10, memory: { total: 1_073_741_824, free: 400_000_000, buffered: 100_000_000, cached: 36_870_912 } })?.memoryPercent, 50);
    assert.deepEqual(parseQuectelTempSensors('+QTEMP: "modem-lte-sub6-pa1","32"\n+QTEMP: "aoss-0-usr","38"\n+QTEMP: "cpu0-thermal",41\n+QTEMP: 32,33,34'), [
      { kind: "pa", name: null, celsius: 32 },
      { kind: "other", name: "aoss-0-usr", celsius: 38 },
      { kind: "cpu", name: null, celsius: 41 },
    ]);
    // The LTE line's uplink: its bandwidth code and its power in tenths of a dBm
    const lte = parseQuectelServingCell('+QENG: "LTE","FDD",272,01,0800001E,211,300,1,3,5,2711,-82,-8,-56,19,14,85,-');
    assert.deepEqual([lte.lte?.ulBandwidthMhz, lte.lte?.bandwidthMhz, lte.lte?.puschTxDbm], [10, 20, 8.5]);
    assert.equal(parseQuectelServingCell('+QENG: "LTE","FDD",272,01,0800001E,211,300,1,3,5,2711,-82,-8,-56,19,14,8,-').lte?.puschTxDbm, 0.8);
  });
});

describe("openwrt AT: a write goes to one service only (audit 2.7)", () => {
  /**
   * Two services reach the modem: the first runs each command but answers too late (an error here),
   * the second answers. Found by trying each in turn with the write itself, the PIN would be sent
   * twice and use up two of the SIM card's tries.
   */
  function twoServices() {
    const ran: Array<[string, string]> = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id: number; params: [string, string, string, Record<string, unknown>] };
      const [, object, , args] = body.params;
      const cmd = String(args["cmd"] ?? "");
      if (object === "gl-modem" || object === "modem_ctrl") ran.push([object, cmd]);
      const result = object === "modem_ctrl" ? [0, { result: cmd === "ATI" ? "Quectel\nRM520N-GL\n\nOK\n" : "OK\n" }] : [object === "gl-modem" ? 7 : 4];
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    const ubus = new OpenwrtUbusClient(new LanHttp({ baseUrl: "http://192.168.1.1/", fetchImpl, timeoutMs: 1000, signal: new AbortController().signal }));
    return { ubus, ran };
  }

  it("finds the service with ATI before the first write, then sends the write once", async () => {
    const { ubus, ran } = twoServices();
    await ubus.execAt("AT+CPIN=1234");
    assert.deepEqual(ran, [["gl-modem", "ATI"], ["modem_ctrl", "ATI"], ["modem_ctrl", "AT+CPIN=1234"]]);
    await ubus.execAt("AT+CPIN?");
    assert.equal(ran.filter(([object]) => object === "gl-modem").length, 1, "the service found is kept");
  });

  it("sends no write when no service answers ATI", async () => {
    const ran: string[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id: number; params: [string, string, string, Record<string, unknown>] };
      ran.push(String(body.params[3]["cmd"] ?? ""));
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: [4] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    const ubus = new OpenwrtUbusClient(new LanHttp({ baseUrl: "http://192.168.1.1/", fetchImpl, timeoutMs: 1000, signal: new AbortController().signal }));
    await assert.rejects(ubus.execAt("AT+CPIN=1234"), (err: unknown) => err instanceof CpeApiError && err.code === "no-modem-rpc");
    assert.ok(!ran.includes("AT+CPIN=1234"));
  });
});

