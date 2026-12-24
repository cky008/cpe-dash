import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WriteCheck } from "../src/device-access.ts";
import { DriverCpeClient } from "../src/drivers/client.ts";
import { ZTE_NR_ALL_BANDS, ZTE_TELEMETRY_KEYS, parseZteGoformTelemetry, parseZteLockState, parseZteNeighbours, withPrefixedNames, zteBranch, zteCellForm, zteDigestOf, zteGoformProtocol, zteLteBandForm, zteNrBandForm } from "../src/drivers/zte/goform.ts";
import { ZTE_PASSWORD, type ZteRouterOptions, zteRouter } from "./helpers/zte-goform-router.ts";

/** What public records show of ZTE goform routers; placeholder values, against the mock router only. */

function newCheck(): WriteCheck {
  return { endpoints: [], readback: "none", reason: null };
}

const MC801A: ZteRouterOptions = { hw: "MC801A_HW1.0", model: "MC801A" };

/** The two rounds of a page's signature, in the shape the pages have, hashed by `fn`. */
const signing = (fn: string, second = fn): string => `var q={goformId:"X"};if(cfg.ON){var a=${fn}(rd0+rd1),b=get({nv:"RD"}).RD,c=${second}(a+b);q.AD=c}`;

describe("zte-goform records: the digest a write is signed with", () => {
  it("reads the digest off the page's own signing code, and nothing it cannot be sure of", () => {
    assert.equal(zteDigestOf(signing("hex_md5")), "md5");
    assert.equal(zteDigestOf(signing("SHA256")), "sha256");
    assert.equal(zteDigestOf(signing("cookWithRequest")), "sha256");
    assert.equal(zteDigestOf(`var rd0="",rd1="";function hex_md5(s){return s}${signing("hex_md5").repeat(3)}`), "md5");
    assert.equal(zteDigestOf("function hex_md5(s){return s}"), null, "a digest the page carries is not one it signs with");
    assert.equal(zteDigestOf(signing("other")), null);
    assert.equal(zteDigestOf(signing("hex_md5", "SHA256")), null, "two rounds, two functions");
    assert.equal(zteDigestOf(signing("hex_md5") + signing("SHA256")), null, "two places that disagree");
    assert.equal(zteDigestOf(""), null);
    const started = performance.now();
    assert.equal(zteDigestOf("hex_md5(rd0+rd1),".repeat(60_000)), null);
    assert.ok(performance.now() - started < 1000, "bounded on a script made to be slow");
  });

  it("signs with MD5 after a nonce login where the page does, for the write and for the logout", async () => {
    const { mock, state, client } = zteRouter({ ...MC801A, signs: "md5", serviceJs: signing("hex_md5") });
    const check = newCheck();
    await client.withSession((s) => s.setBandLock({ lte: [1, 3], nr: null, networkMode: null }, check));
    assert.equal(check.readback, "match");
    assert.deepEqual(state.posts.map((p) => p.goformId), ["BAND_SELECT", "LOGOUT"]);
    for (const { fields } of state.posts) assert.match(fields.get("AD") ?? "", /^[0-9a-f]{32}$/);
    assert.equal(state.loggedIn, false, "the logout is signed as well: a wrong digest leaves the session open");
    // Before the login nonce, so the password goes out right after it as before
    assert.deepEqual(mock.trail.slice(1, 5), ["GET /goform/goform_get_cmd_process", "GET /js/service.js", "GET /goform/goform_get_cmd_process", "POST /goform/goform_set_cmd_process"]);
  });

  it("stays with SHA-256 where the page signs with it, does not say, or cannot be read", async () => {
    for (const serviceJs of [signing("cookWithRequest"), signing("SHA256"), signing("other"), undefined]) {
      const { state, client } = zteRouter({ ...MC801A, ...(serviceJs === undefined ? {} : { serviceJs }) });
      await client.withSession((s) => s.setBandLock({ lte: [1], nr: null, networkMode: null }, newCheck()));
      assert.equal(state.posts.length, 2);
      for (const { fields } of state.posts) assert.match(fields.get("AD") ?? "", /^[0-9A-F]{64}$/);
    }
  });

  it("reads the page once for a router, not in every session", async () => {
    const { mock, client } = zteRouter({ ...MC801A, signs: "md5", serviceJs: signing("hex_md5") });
    for (let i = 0; i < 3; i++) await client.withSession((s) => s.lockState());
    assert.equal(mock.trail.filter((line) => line === "GET /js/service.js").length, 1);
    client.reconfigure({ cpeUrl: "http://192.168.0.1", cpeUsername: "", cpePassword: ZTE_PASSWORD });
    await client.withSession((s) => s.lockState());
    assert.equal(mock.trail.filter((line) => line === "GET /js/service.js").length, 2, "another connection reads its own");
  });

  it("logs in without the page when reading it fails, and does not ask again in the next session", async () => {
    const { mock } = zteRouter(MC801A);
    let asked = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/js/service.js")) {
        asked += 1;
        throw new TypeError("fetch failed");
      }
      return mock.fetchImpl(input, init);
    };
    const client = new DriverCpeClient({ protocol: zteGoformProtocol, cpeUrl: "http://192.168.0.1", cpePassword: ZTE_PASSWORD, fetchImpl, requestTimeoutMs: 2000 });
    for (let i = 0; i < 2; i++) assert.ok(await client.withSession((s) => s.lockState()));
    assert.equal(asked, 1);
  });

  it("sends a refused write once where the page shows its digest: no second one is tried", async () => {
    // The page says SHA-256, the router checks MD5: nothing the driver may second-guess
    const { mock, state, client } = zteRouter({ ...MC801A, signs: "md5", serviceJs: signing("SHA256") });
    await assert.rejects(client.withSession((s) => s.setBandLock({ lte: [1], nr: null, networkMode: null }, newCheck())));
    assert.equal(mock.requests.filter((r) => r.body.includes("goformId=BAND_SELECT")).length, 1);
    assert.deepEqual(state.posts, []);
  });
});

/** An F50 the way its pages name it. */
const F50: ZteRouterOptions = { hw: "MU300HW1.0", model: "MU300" };
const F50_INFO = {
  network_type: "20",
  Nr_bands: "78",
  Nr_fcn: "650000",
  Nr_pci: "142",
  Nr_cell_id: "134217758",
  nr_rsrp: "-88",
  nr_rsrq: "-11",
  Nr_snr: "17",
  Lte_bands: "1",
  Lte_fcn: "300",
  Lte_pci: "211",
  Lte_cell_id: "134217758",
  lte_rsrp: "-92",
  lte_rsrq: "-12",
  Lte_snr: "9",
};
const cell = (rat: "LTE" | "NR") => (rat === "LTE" ? { rat, band: 1, arfcn: 300, pci: 211, scsKhz: null } : { rat, band: 78, arfcn: 650000, pci: 142, scsKhz: null });

describe("zte-goform records: the F50, F50 Pro, V50 and U30 group", () => {
  it("knows the family by its platform and product names, and nothing else by them", () => {
    const of = (hardwareVersion: string, modelName = "", waInnerVersion = "", crVersion = "") => zteBranch({ hardwareVersion, modelName, waInnerVersion, crVersion });
    assert.equal(of("MU300HW1.0"), 5);
    assert.equal(of("F50ProHW1.0"), 5);
    assert.equal(of("", "MU3356"), 5);
    assert.equal(of("MU3351HW1.0"), 5);
    assert.equal(of("MU5358"), 5);
    assert.equal(of("", "", "F50_FLYMODEM_ZYV1.0.0B16"), 5);
    assert.equal(of("", "", "U30ProV1.0.0B24"), 5);
    assert.equal(of("", "", "", "MU3356V1.0.0B28"), 5);
    assert.equal(of("", "U30 Air"), 5);
    for (const [hw, branch] of [["MU5001_HW1.0", 1], ["MC801A_HW1.0", 1], ["MF79U-HW1.0", 1], ["U50S", 1], ["MU5250", 4], ["U60Pro", 4], ["MC8512", 4], ["MC888HW-1.0.0", 2], ["MC8020HW-1.0.0", 3], ["MU3000", 1], ["LF501", 1]] as const) assert.equal(of(hw), branch, hw);
  });

  it("locks 4G and 5G bands with a decimal list, never a mask", async () => {
    assert.deepEqual(zteLteBandForm(5, [41, 1, 3]), { goformId: "LTE_BAND_LOCK", fields: [["lte_band_lock", "1,3,41"]] });
    assert.deepEqual(zteLteBandForm(4, [1, 3]).fields, [["lte_band_lock", "5"]], "the U60 Pro group keeps its mask");
    assert.deepEqual(zteNrBandForm(5, [78, 41]), { goformId: "NR_BAND_LOCK", fields: [["nr_band_lock", "41,78"]] });
    const { state, client } = zteRouter({ ...F50, f50: {} });
    const check = newCheck();
    const after = await client.withSession(async (s) => {
      await s.setBandLock({ lte: [1, 3], nr: [41, 78], networkMode: null }, check);
      return s.lockState();
    });
    assert.deepEqual(state.posts.map((p) => p.goformId), ["LTE_BAND_LOCK", "NR_BAND_LOCK", "LOGOUT"], "no developer login, no older form");
    assert.equal(state.posts[0]?.fields.get("lte_band_lock"), "1,3");
    assert.equal(check.readback, "match");
    assert.deepEqual([after?.lteBands, after?.nrBands], [[1, 3], [41, 78]]);
  });

  it("reads one band as a band, and an empty value, 0 or all as no lock", () => {
    const read = (lte_band_lock: string, nr_band_lock: string) => parseZteLockState({ lte_band_lock, nr_band_lock }, 5);
    assert.deepEqual(read("41", "78").lteBands, [41], "a mask would be B1 and B7");
    assert.deepEqual(read("41", "78").nrBands, [78]);
    for (const none of ["", "0", "all"]) assert.deepEqual([read(none, none).lteBands, read(none, none).nrBands], ["all", "all"]);
    const silent = parseZteLockState({}, 5);
    assert.deepEqual([silent.lteBands, silent.nrBands], [null, null]);
  });

  it("locks a cell on either radio and reads it back from the router's own list", async () => {
    assert.deepEqual(zteCellForm(5, cell("NR")), { goformId: "CELL_LOCK", fields: [["pci", "142"], ["earfcn", "650000"], ["rat", "16"]] });
    for (const cells of ["list", "text"] as const) {
      for (const rat of ["LTE", "NR"] as const) {
        const { state, client } = zteRouter({ ...F50, f50: { cells } });
        const check = newCheck();
        const after = await client.withSession(async (s) => {
          await s.setCellLock(cell(rat), check);
          return s.lockState();
        });
        assert.deepEqual(state.posts.map((p) => p.goformId), ["CELL_LOCK", "LOGOUT"]);
        assert.equal(check.readback, "match");
        const locked = { locked: true, arfcn: cell(rat).arfcn, pci: cell(rat).pci, band: null };
        assert.deepEqual([after?.lteCell, after?.nrCell], rat === "LTE" ? [locked, { locked: false }] : [{ locked: false }, locked]);
      }
    }
  });

  it("releases every lock of the family, and says so only when the router shows it", async () => {
    const { state, client } = zteRouter({ ...F50, f50: {} });
    state.lockedCells.push({ rat: "12", pci: "211", earfcn: "300" }, { rat: "16", pci: "142", earfcn: "650000" });
    Object.assign(state.values, { lte_band_lock: "1,3", nr_band_lock: "78" });
    const check = newCheck();
    await client.withSession((s) => s.unlockAll(check));
    assert.deepEqual(state.posts.map((p) => p.goformId), ["LTE_BAND_LOCK", "NR_BAND_LOCK", "UNLOCK_ALL_CELL", "LOGOUT"]);
    assert.deepEqual([state.values["lte_band_lock"], state.values["nr_band_lock"]], ["", ""]);
    assert.deepEqual([...(state.posts[2]?.fields.keys() ?? [])].sort(), ["AD", "goformId", "isTest"], "the release takes no fields of its own");
    assert.equal(check.readback, "match");
  });

  it("leaves the cell lock unread where the firmware has no list, and lists every cell it names", async () => {
    const { client } = zteRouter({ ...F50, f50: { cells: "none" } });
    const check = newCheck();
    await client.withSession((s) => s.setCellLock(cell("LTE"), check));
    assert.equal(check.readback, "unknown");
    const read = (locked_cell_info: unknown) => parseZteLockState({ locked_cell_info }, 5);
    const two = read([{ rat: 16, pci: 142, earfcn: 650000 }, { rat: "16", pci: "211", earfcn: "650000" }]);
    assert.deepEqual(two.nrCell, { locked: true, arfcn: 650000, pci: 142, band: null, others: [{ arfcn: 650000, pci: 211 }] });
    assert.deepEqual(read([]).nrCell, { locked: false });
    assert.equal(read([{ pci: 142, earfcn: 650000 }]).nrCell, null, "an entry without its radio frees neither side");
    assert.equal(read("nonsense").lteCell, null);
  });

  it("asks for the network information alone and reads it as decimal, in each shape it comes in", async () => {
    for (const shape of ["flat", "nested", "text"] as const) {
      const { mock, state, client } = zteRouter({ ...F50, f50: { info: F50_INFO, shape } });
      for (const key of ["wan_active_band", "wan_active_channel", "lte_pci", "lte_rsrp"]) delete state.values[key];
      const t = await client.withSession((s) => s.telemetry());
      assert.deepEqual([t?.nr?.band, t?.nr?.arfcn, t?.nr?.pci, t?.nr?.cellId, t?.nr?.rsrpDbm, t?.nr?.rsrqDb, t?.nr?.sinrDb], [78, 650000, 142, "134217758", -88, -11, 17], shape);
      assert.deepEqual([t?.lte?.band, t?.lte?.arfcn, t?.lte?.pci, t?.lte?.cellId, t?.lte?.rsrpDbm, t?.lte?.rsrqDb, t?.lte?.sinrDb], [1, 300, 211, "134217758", -92, -12, 9], shape);
      assert.equal(t?.mode, "NSA");
      const asked = mock.requests.map((r) => r.query.get("cmd") ?? "").filter((cmd) => cmd.includes("network_information"));
      assert.deepEqual(asked, ["network_information"]);
    }
  });

  it("keeps the request and the hexadecimal reading of the other routers", async () => {
    const { mock, client } = zteRouter(MC801A);
    await client.withSession((s) => s.telemetry());
    assert.ok(mock.requests.some((r) => r.query.get("cmd") === ZTE_TELEMETRY_KEYS.join(",")));
    const t = parseZteGoformTelemetry({ network_type: "SA", network_information: { Nr_pci: "8e", Nr_bands: "78", nr_rsrp: "-90" } });
    assert.equal(t.nr?.pci, 142);
  });
});

const MC8020: ZteRouterOptions = { hw: "MC8020HW-1.0.0", model: "MC8020" };

describe("zte-goform records: the MC8020 takes the forms of its own page", () => {
  /** The writes of a session, without the developer login that comes before them on this router and the logout. */
  const writes = (state: ReturnType<typeof zteRouter>["state"]) => state.posts.filter((p) => !["DEVELOPER_OPTION_LOGIN", "LOGOUT"].includes(p.goformId));

  it("locks bands with BAND_SELECT and nr5g_band_mask", async () => {
    const { state, client } = zteRouter(MC8020);
    const check = newCheck();
    await client.withSession((s) => s.setBandLock({ lte: [1, 3], nr: [78], networkMode: null }, check));
    assert.deepEqual(writes(state).map((p) => p.goformId), ["BAND_SELECT", "WAN_PERFORM_NR5G_BAND_LOCK"]);
    assert.equal(writes(state)[0]?.fields.get("lte_band_mask"), "0x5");
    assert.equal(writes(state)[1]?.fields.get("nr5g_band_mask"), "78");
    assert.equal(writes(state)[1]?.fields.has("Z5g_lockband_mask"), false);
    assert.equal(check.readback, "match");
    // A lock an earlier version left under the older name still shows
    assert.deepEqual(parseZteLockState({ Z5g_lockband_mask: "78" }, 3).nrBands, [78]);
  });

  it("locks and releases a 4G cell with LTE_LOCK_CELL_SET", async () => {
    const { state, client } = zteRouter(MC8020);
    const check = newCheck();
    await client.withSession((s) => s.setCellLock(cell("LTE"), check));
    assert.deepEqual(writes(state).map((p) => p.goformId), ["LTE_LOCK_CELL_SET"]);
    assert.equal(check.readback, "match");
    const released = newCheck();
    await client.withSession((s) => s.unlockAll(released));
    assert.deepEqual([state.values["lte_pci_lock"], state.values["lte_earfcn_lock"]], ["0", "0"]);
    assert.deepEqual(writes(state).map((p) => p.goformId), ["LTE_LOCK_CELL_SET", "LTE_LOCK_CELL_SET"], "nothing for a 5G cell that is not locked");
    assert.equal(released.readback, "match");
  });

  it("keeps the older commands for a 5G cell, and an unlock goes on when the router has none", async () => {
    const { state, client } = zteRouter({ ...MC8020, refuse: ["UNLOCK_ALL_CELL"] });
    await client.withSession((s) => s.setCellLock(cell("NR"), newCheck()));
    assert.deepEqual(writes(state).map((p) => p.goformId), ["CELL_LOCK"]);
    // The router does not report a 5G cell lock at all
    state.values["nr5g_cell_lock"] = "";
    Object.assign(state.values, { lte_pci_lock: "211", lte_earfcn_lock: "300" });
    await client.withSession((s) => s.unlockAll(newCheck()));
    assert.deepEqual(writes(state).slice(1).map((p) => p.goformId), ["LTE_LOCK_CELL_SET", "UNLOCK_ALL_CELL"]);
    // One it does report, and will not release, is an error
    state.values["nr5g_cell_lock"] = "142,650000,78,30";
    await assert.rejects(client.withSession((s) => s.unlockAll(newCheck())), /UNLOCK_ALL_CELL refused/);
  });
});

describe("zte-goform records: readings under other names and in other orders", () => {
  const asked = (mock: ReturnType<typeof zteRouter>["mock"], key: string): number => mock.requests.filter((r) => (r.query.get("cmd") ?? "").split(",").includes(key)).length;

  it("reads the MC888 Pro's prefixed names where the usual ones are empty", async () => {
    const { mock, state, client } = zteRouter({ hw: "MC888HW-1.0.0", model: "MC888 Pro" });
    Object.assign(state.values, { wan_active_band: "", wan_active_channel: "", lte_pci: "", lte_rsrp: "" });
    Object.assign(state.values, {
      network_lte_rsrp: "-95", network_cell_id: "800001e", network_Z_PCI: "d3", network_ZCELLINFO_band: "1", network_Z_dl_earfcn: "300", network_lte_ca_pcell_bandwidth: "20.0",
      network_Z5g_PCI: "8e", network_Z5g_CELLINFO_band: "78", network_Z5g_dlEarfcn: "650000", network_Z5g_rsrp: "-90", network_rssi: "73", network_sinr: "3.8",
    });
    const t = await client.withSession((s) => s.telemetry());
    assert.deepEqual([t?.lte?.band, t?.lte?.arfcn, t?.lte?.pci, t?.lte?.cellId, t?.lte?.rsrpDbm, t?.lte?.bandwidthMhz], [1, 300, 211, "134217758", -95, 20]);
    assert.deepEqual([t?.nr?.band, t?.nr?.arfcn, t?.nr?.pci, t?.nr?.rsrpDbm], [78, 650000, 142, -90]);
    assert.deepEqual([t?.lte?.rssiDbm, t?.lte?.sinrDb], [null, null], "the serving radio's figures are not called 4G ones");
    assert.equal(asked(mock, "network_rssi"), 0);
  });

  it("keeps a usual name that has a value, and gives the cell identity to the radio that serves", () => {
    const both = withPrefixedNames({ network_type: "LTE", lte_rsrp: "-81", Z_PCI: "" }, { network_lte_rsrp: "-120", network_Z_PCI: "d3", network_cell_id: "800001e" });
    assert.deepEqual([both["lte_rsrp"], both["Z_PCI"], both["cell_id"], both["nr5g_cell_id"]], ["-81", "d3", "800001e", undefined]);
    const sa = withPrefixedNames({ network_type: "SA" }, { network_cell_id: "800001e" });
    assert.deepEqual([sa["cell_id"], sa["nr5g_cell_id"]], [undefined, "800001e"]);
  });

  it("does not ask for the prefixed names on a router that fills the usual ones, or has no service", async () => {
    const usual = zteRouter(MC801A);
    await usual.client.withSession((s) => s.telemetry());
    assert.equal(asked(usual.mock, "network_lte_rsrp"), 0);
    const none = zteRouter(MC801A);
    Object.assign(none.state.values, { network_type: "No Service", lte_pci: "", lte_rsrp: "" });
    await none.client.withSession((s) => s.telemetry());
    assert.equal(asked(none.mock, "network_lte_rsrp"), 0);
  });

  it("reads ngbr_cell_info as channel, PCI, RSRQ, RSRP, RSSI and leaves out the serving cell", async () => {
    const { state, client } = zteRouter({ hw: "MC888HW-1.0.0", model: "MC888 Ultra" });
    state.values["ngbr_cell_info"] = "300,211,-9.5,-81.0,-52.0;1850,142,-13.5,-104.0,-75.5;";
    const list = await client.withSession((s) => s.neighbours());
    assert.deepEqual(list, [{ rat: "LTE", band: 3, arfcn: 1850, pci: 142, rsrpDbm: -104, rsrqDb: -13.5, rssiDbm: -75.5, sinrDb: null }]);
    // Without the serving cell's own reading nothing is left out; a row in the older order is read as before
    assert.equal(parseZteNeighbours({ ngbr_cell_info: "300,211,-9.5,-81.0,-52.0" })?.length, 1);
    assert.deepEqual(parseZteNeighbours({ ngbr_cell_info: "1850,142,-104,-13,5" }), [{ rat: "LTE", band: 3, arfcn: 1850, pci: 142, rsrpDbm: -104, rsrqDb: -13, rssiDbm: null, sinrDb: 5 }]);
    // The order belongs to this key alone
    assert.equal(parseZteNeighbours({ neighbor_cell_info: "1850,142,-104,-13,5" })?.[0]?.rsrpDbm, -104);
  });

  it("keeps secondary carriers the router lists as deactivated, with their own signal", async () => {
    const { mock, state, client } = zteRouter(MC801A);
    await client.withSession((s) => s.telemetry());
    assert.equal(asked(mock, "lte_multi_ca_scell_sig_info"), 0, "nothing to ask without a secondary carrier");
    Object.assign(state.values, { wan_lte_ca: "ca_deactivated", lte_multi_ca_scell_info: "1,142,2,3,1850,20.0;2,211,2,3,1850,10.0;", lte_multi_ca_scell_sig_info: "-88.5,-11.0,12.5,-60.0,0,1;-44.0,-3.0,19.5,0,2,0;" });
    const t = await client.withSession((s) => s.telemetry());
    assert.deepEqual(
      t?.carriers.map((c) => [c.band, c.pci, c.bandwidthMhz, c.rsrpDbm, c.rsrqDb, c.sinrDb, c.rssiDbm]),
      [[3, 142, 20, -88.5, -11, 12.5, -60], [3, 211, 10, null, null, null, null]]
    );
    // Rows pair by their order alone: with another count, nobody's signal is guessed
    state.values["lte_multi_ca_scell_sig_info"] = "-88.5,-11.0,12.5,-60.0,0,1;";
    const short = await client.withSession((s) => s.telemetry());
    assert.deepEqual(short?.carriers.map((c) => c.rsrpDbm), [null, null]);
  });

  it("shows a 5G band lock that only the NSA keys carry", async () => {
    for (const key of ["nr5g_nsa_band_lock", "Z5g_lockband_nsa_mask"]) assert.deepEqual(parseZteLockState({ nr5g_band_mask: "", [key]: "28,78" }).nrBands, [28, 78]);
    const apart = parseZteLockState({ nr5g_sa_band_lock: ZTE_NR_ALL_BANDS.join(","), nr5g_nsa_band_lock: "78" });
    assert.deepEqual([apart.nrBands, apart.nrNsaBands], ["all", [78]]);
    assert.equal("nrNsaBands" in parseZteLockState({ nr5g_sa_band_lock: "78", nr5g_nsa_band_lock: "78" }), false);
    const { state, client } = zteRouter(MC801A);
    Object.assign(state.values, { nr5g_band_mask: "", nr5g_nsa_band_lock: "78" });
    assert.deepEqual((await client.withSession((s) => s.lockState()))?.nrBands, [78]);
  });

  it("does not call the bands a router lists after a release a lock that stayed", async () => {
    const { state, client } = zteRouter({ ...MC801A, writeOnlyNrMask: true });
    Object.assign(state.values, { nr5g_band_mask: "", nr5g_nsa_band_lock: "78" });
    const lock = newCheck();
    await client.withSession((s) => s.setBandLock({ lte: "all", nr: [28, 78], networkMode: null }, lock));
    assert.equal(lock.readback, "match", "the NSA key confirms a lock");
    const release = newCheck();
    await client.withSession((s) => s.unlockAll(release));
    assert.equal(state.values["nr5g_nsa_band_lock"], "1,3,7,8,28,78");
    assert.notEqual(release.readback, "mismatch");
  });
});
