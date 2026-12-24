import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CpeApiError } from "../src/session-errors.ts";
import { CpeControlValidationError } from "../src/control-error.ts";
import type { WriteCheck } from "../src/device-access.ts";
import { DriverCpeClient } from "../src/drivers/client.ts";
import { DriverLoginMethodError, md5Hex, sha256Hex } from "../src/drivers/login.ts";
import {
  ZTE_LTE_ALL_MASK,
  ZTE_NR_ALL_BANDS,
  parseZteGoformTelemetry,
  parseZteLockState,
  parseZteNeighbours,
  zteActionDigest,
  zteBranch,
  zteCellForm,
  zteGoformProtocol,
  zteLoginMethodOf,
  zteLoginPassword,
  zteLoginScheme,
  zteMethodRefusal,
  zteLteBandForm,
  zteNrBandForm,
  ZTE_STATUS_KEYS,
  withZteGoformStatus,
} from "../src/drivers/zte/goform.ts";
import { driverTelemetrySnapshot } from "../src/drivers/snapshot.ts";
import { LanRouterMock } from "./helpers/lan-router.ts";
import { ZTE_LD, ZTE_PASSWORD, ZTE_VERSION, zteRouter } from "./helpers/zte-goform-router.ts";

const PASSWORD = ZTE_PASSWORD;
const LD = ZTE_LD;
const VERSION = ZTE_VERSION;

function newCheck(): WriteCheck {
  return { endpoints: [], readback: "none", reason: null };
}

describe("zte-goform: login and digests", () => {
  it("computes the login password and AD the way the router's page does", () => {
    const inner = sha256Hex(PASSWORD).toUpperCase();
    assert.equal(zteLoginPassword({ kind: "sha256-ld", ld: LD }, PASSWORD), sha256Hex(`${inner}${LD}`).toUpperCase());
    assert.equal(zteLoginPassword({ kind: "sha256" }, PASSWORD), sha256Hex(Buffer.from(PASSWORD).toString("base64")).toUpperCase());
    assert.equal(zteLoginPassword({ kind: "base64" }, PASSWORD), Buffer.from(PASSWORD).toString("base64"));
    const seed = `${VERSION.waInnerVersion}${VERSION.crVersion}`;
    assert.equal(zteActionDigest("sha256", VERSION, "RD1"), sha256Hex(`${sha256Hex(seed).toUpperCase()}RD1`).toUpperCase());
    assert.equal(zteActionDigest("md5", VERSION, "RD1"), md5Hex(`${md5Hex(seed)}RD1`));
  });

  it("settles the method before any password goes out", () => {
    assert.deepEqual(zteLoginMethodOf(LD, null), { kind: "sha256-ld", ld: LD });
    assert.equal(zteLoginMethodOf("0123456789abcdef0123456789abcdef", null), null);
    assert.deepEqual(zteLoginMethodOf(null, "x WEB_ATTR_IF_SUPPORT_SHA256:1 y"), { kind: "sha256" });
    assert.deepEqual(zteLoginMethodOf(null, "var config = {}"), { kind: "base64" });
    assert.equal(zteLoginMethodOf(null, "WEB_ATTR_IF_SUPPORT_SHA256:2"), null);
    assert.equal(zteLoginMethodOf(null, null), null);
  });

  it("reads the page's SHA-256 switch however it is spelled, and sends no password for a value it cannot read", () => {
    assert.deepEqual(zteLoginMethodOf(null, "WEB_ATTR_IF_SUPPORT_SHA256: 1,"), { kind: "sha256" });
    assert.deepEqual(zteLoginMethodOf(null, '"WEB_ATTR_IF_SUPPORT_SHA256" : "1",'), { kind: "sha256" });
    assert.equal(zteLoginMethodOf(null, "WEB_ATTR_IF_SUPPORT_SHA256 : 2"), null, "the nonce's form, without a nonce");
    assert.deepEqual(zteLoginMethodOf(null, "WEB_ATTR_IF_SUPPORT_SHA256:0"), { kind: "base64" });
    // The switch is there, but not in a form FengSui can read: not Base64 on a guess
    assert.equal(zteLoginMethodOf(null, "WEB_ATTR_IF_SUPPORT_SHA256: true"), null);
    assert.equal(zteLoginMethodOf(null, "WEB_ATTR_IF_SUPPORT_SHA256 = getSha()"), null);
    // A use of the switch before the place that sets it
    assert.deepEqual(zteLoginMethodOf(null, "if (config.WEB_ATTR_IF_SUPPORT_SHA256) {}\nvar config = { WEB_ATTR_IF_SUPPORT_SHA256: 1 };"), { kind: "sha256" });
  });

  it("names the firmware branch from the hardware version", () => {
    assert.equal(zteBranch({ hardwareVersion: "MC801A_HW1.0", modelName: "MC801A" }), 1);
    assert.equal(zteBranch({ hardwareVersion: "MC888HW-1.0.0", modelName: "" }), 2);
    assert.equal(zteBranch({ hardwareVersion: "MC8830", modelName: "" }), 2);
    assert.equal(zteBranch({ hardwareVersion: "MC8020", modelName: "" }), 3);
    assert.equal(zteBranch({ hardwareVersion: "", modelName: "MU5250" }), 4);
    // A version string of the standard generation carries "V1.0.0" too: the model decides, not that mark
    const standard = { hardwareVersion: "MC801A_HW1.0", modelName: "MC801A", waInnerVersion: "BD_ZTE_MC801AV1.0.0B05", crVersion: "CR_ZTE_MC801AV1.0.0B05" };
    assert.equal(zteBranch(standard), 1);
  });

  it("logs in with the double SHA-256, reads, and logs out with a fresh AD", async () => {
    const { mock, state, client } = zteRouter();
    const telemetry = await client.withSession((s) => s.telemetry());
    assert.equal(telemetry?.lte?.pci, 211);
    assert.deepEqual(mock.trail, [
      "GET /goform/goform_get_cmd_process",
      "GET /goform/goform_get_cmd_process",
      // The page's own script, for the digest it signs with
      "GET /js/service.js",
      "GET /goform/goform_get_cmd_process",
      "POST /goform/goform_set_cmd_process",
      // The telemetry read, then the router's status (battery, SIM card…) in the same session
      "GET /goform/goform_get_cmd_process",
      "GET /goform/goform_get_cmd_process",
      "GET /goform/goform_get_cmd_process",
      "POST /goform/goform_set_cmd_process",
    ]);
    // Every goform request names the page it comes from
    assert.ok(mock.requests.filter((r) => r.path.startsWith("/goform/")).every((r) => r.headers["referer"] === "http://192.168.0.1/index.html" && r.headers["x-requested-with"] === "XMLHttpRequest"));
    assert.deepEqual(state.posts.map((p) => p.goformId), ["LOGOUT"]);
    assert.equal(state.loggedIn, false);
  });

  it("triggers DEVELOPER_OPTION_LOGIN on MC888 (branch 2) and MC8020 (branch 3)", async () => {
    for (const hw of ["MC888HW-1.0.0", "MC8020HW-1.0.0"]) {
      const { state, client } = zteRouter({ hw });
      await client.withSession((s) => s.setBandLock({ lte: [1], nr: null, networkMode: null }, newCheck()));
      const developer = state.posts.find((p) => p.goformId === "DEVELOPER_OPTION_LOGIN");
      assert.ok(developer);
      // Signed like every write but LOGIN (notes library A; the community's ZTE script signs it as well)
      assert.match(developer.fields.get("AD") ?? "", /^[0-9A-F]{64}$/);
    }
  });

  describe("the developer options of an MC889", () => {
    const LTE_CELL = { rat: "LTE", band: 1, arfcn: 300, pci: 211, scsKhz: null } as const;
    const MC889 = { hw: "MC889HW-1.0.0", model: "MC889" };
    const lockB1 = { lte: [1], nr: null, networkMode: null };
    /** Every goform action that reached the router, the logins included, taken or not. */
    const sent = (mock: LanRouterMock): string[] => mock.requests.filter((r) => r.method === "POST").map((r) => LanRouterMock.form(r).get("goformId") ?? "");
    const developerLogins = (mock: LanRouterMock): number => sent(mock).filter((id) => id === "DEVELOPER_OPTION_LOGIN").length;

    it("opens them before the first lock of a session, once, with the password the login just took", async () => {
      for (const model of ["MC889", "MC889 Pro", "MC889A Pro"]) {
        const { mock, state, client } = zteRouter({ hw: "", model });
        const [first, second] = [newCheck(), newCheck()];
        await client.withSession(async (s) => {
          await s.setBandLock(lockB1, first);
          await s.setCellLock(LTE_CELL, second);
          await s.unlockAll(newCheck());
        });
        assert.deepEqual(sent(mock).slice(0, 4), ["LOGIN", "DEVELOPER_OPTION_LOGIN", "BAND_SELECT", "LTE_LOCK_CELL_SET"], model);
        assert.equal(developerLogins(mock), 1);
        assert.equal(first.readback, "match");
        // The record names the step and holds neither the password nor its digest
        assert.deepEqual(first.endpoints, ["zte-goform:DEVELOPER_OPTION_LOGIN", "zte-goform:BAND_SELECT"]);
        assert.deepEqual(second.endpoints, ["zte-goform:LTE_LOCK_CELL_SET"]);
        const digest = zteLoginPassword({ kind: "sha256-ld", ld: LD }, PASSWORD);
        assert.equal(state.posts[0]?.fields.get("password"), digest);
        assert.ok(![PASSWORD, digest].some((secret) => JSON.stringify([first, second]).includes(secret)));
        // A session of its own opens them again; one that locks nothing does not
        await client.withSession((s) => s.telemetry());
        assert.equal(developerLogins(mock), 1);
        await client.withSession((s) => s.setBandLock(lockB1, newCheck()));
        assert.equal(developerLogins(mock), 2);
      }
    });

    it("sends no second password to the standard generation, nor after a refused login", async () => {
      for (const model of ["MC801A", "MC7010"]) {
        const { mock, state, client } = zteRouter({ hw: `${model}_HW1.0`, model });
        await client.withSession((s) => s.setBandLock(lockB1, newCheck()));
        assert.equal(developerLogins(mock), 0, model);
        assert.equal(state.values["lte_band_lock"], "0x1");
      }
      const { mock, client } = zteRouter({ ...MC889, loginResult: "3" });
      await assert.rejects(client.withSession((s) => s.setBandLock(lockB1, newCheck())));
      assert.deepEqual(sent(mock), ["LOGIN"]);
      assert.equal(client.getCircuitBreakerState().tripped, true);
    });

    it("tries a refused one no second time, leaves the breaker alone, and still sends the lock", async () => {
      const { mock, client } = zteRouter({ ...MC889, refuse: ["DEVELOPER_OPTION_LOGIN"] });
      const check = newCheck();
      await client.withSession(async (s) => {
        // The lock's own answer is what the write reports
        await assert.rejects(s.setBandLock(lockB1, check), (err: unknown) => err instanceof CpeApiError && err.code === "failure");
        await assert.rejects(s.setCellLock(LTE_CELL, newCheck()), CpeApiError);
        assert.equal((await s.telemetry()).lte?.pci, 211);
      });
      assert.deepEqual(check.endpoints, ["zte-goform:DEVELOPER_OPTION_LOGIN", "zte-goform:BAND_SELECT"]);
      assert.equal(developerLogins(mock), 1);
      assert.ok(sent(mock).includes("BAND_SELECT") && sent(mock).includes("LTE_LOCK_CELL_SET"));
      assert.equal(client.getCircuitBreakerState().tripped, false);
      assert.equal((await client.withSession((s) => s.telemetry()))?.lte?.pci, 211);
      // Firmware that locks without them: the lock takes all the same
      const open = zteRouter({ refuse: ["DEVELOPER_OPTION_LOGIN"] });
      const taken = newCheck();
      await open.client.withSession((s) => s.setBandLock(lockB1, taken));
      assert.deepEqual([taken.readback, developerLogins(open.mock)], ["match", 1]);
    });
  });

  it("logs in with the single SHA-256 or Base64 the page announces, and signs writes with MD5", async () => {
    for (const configJs of ["WEB_ATTR_IF_SUPPORT_SHA256:1", "var x = 1;"]) {
      const { state, client } = zteRouter({ ld: null, configJs, allowPlainLogin: true });
      await client.withSession(async (s) => s.reboot(newCheck()));
      assert.deepEqual(state.posts.map((p) => p.goformId), ["REBOOT_DEVICE"]);
    }
  });

  it("sends a Base64 password only when CPE_ALLOW_PLAINTEXT_LOGIN allows it", async () => {
    for (const configJs of ["var x = 1;", "WEB_ATTR_IF_SUPPORT_SHA256:0"]) {
      const { mock, client } = zteRouter({ ld: null, configJs });
      await assert.rejects(client.withSession((s) => s.telemetry()), (err: unknown) => err instanceof DriverLoginMethodError && /CPE_ALLOW_PLAINTEXT_LOGIN=true/.test(err.message));
      assert.ok(!mock.requests.some((r) => r.method === "POST"), "no password went out");
      assert.equal(client.getCircuitBreakerState().tripped, false);
      assert.equal(client.knownLoginScheme, null);
    }
  });

  it("remembers the strongest method a router logged in with, and sends no password by a weaker one", async () => {
    // The scheme each method is remembered and compared as
    assert.equal(zteLoginScheme({ kind: "sha256-ld", ld: LD }), "sha256");
    assert.equal(zteLoginScheme({ kind: "sha256" }), "sha256-unsalted");
    assert.equal(zteLoginScheme({ kind: "base64" }), "base64");
    const allowAll = { knownScheme: null, allowPlainLogin: true };
    assert.equal(zteMethodRefusal({ kind: "base64" }, allowAll), null);
    assert.match(zteMethodRefusal({ kind: "sha256" }, { ...allowAll, knownScheme: "sha256" }) ?? "", /weaker than the sha256/);
    assert.match(zteMethodRefusal({ kind: "base64" }, { ...allowAll, knownScheme: "sha256-unsalted" }) ?? "", /weaker than the sha256-unsalted/);
    assert.equal(zteMethodRefusal({ kind: "sha256-ld", ld: LD }, { ...allowAll, knownScheme: "base64" }), null, "a stronger method is fine");

    const nonce = zteRouter();
    await nonce.client.withSession((s) => s.telemetry());
    assert.equal(nonce.client.knownLoginScheme, "sha256");

    // The same address, now without a nonce and with a page that asks for less: what someone in the middle would serve
    for (const configJs of ["WEB_ATTR_IF_SUPPORT_SHA256:1", "var x = 1;"]) {
      const { mock, client } = zteRouter({ ld: null, configJs, allowPlainLogin: true });
      client.rememberLoginScheme(nonce.client.knownLoginScheme);
      await assert.rejects(client.withSession((s) => s.telemetry()), (err: unknown) => err instanceof DriverLoginMethodError && /weaker than the sha256 it logged in with before/.test(err.message));
      assert.ok(!mock.requests.some((r) => r.method === "POST"), "no password went out");
      assert.equal(client.getCircuitBreakerState().tripped, false);
      assert.equal(client.knownLoginScheme, "sha256", "a refused login teaches nothing");
    }

    // A stronger method than the one remembered is taken, and remembered from then on; "unknown" forgets
    const upgraded = zteRouter();
    upgraded.client.rememberLoginScheme("sha256-unsalted");
    await upgraded.client.withSession((s) => s.telemetry());
    assert.equal(upgraded.client.knownLoginScheme, "sha256");
    upgraded.client.rememberLoginScheme("unknown");
    assert.equal(upgraded.client.knownLoginScheme, null);
  });

  it("logs in by the unsalted SHA-256 again after it, and the reqproc login counts as nonce-bound", async () => {
    const unsalted = zteRouter({ ld: null, configJs: "WEB_ATTR_IF_SUPPORT_SHA256:1" });
    await unsalted.client.withSession((s) => s.telemetry());
    assert.equal(unsalted.client.knownLoginScheme, "sha256-unsalted");
    await unsalted.client.withSession((s) => s.telemetry());
    const reqproc = zteRouter({ reqproc: true });
    await reqproc.client.withSession((s) => s.telemetry());
    assert.equal(reqproc.client.knownLoginScheme, "sha256");
  });

  it("sends no password for a nonce it does not know", async () => {
    const { mock, client } = zteRouter({ ld: "0123456789abcdef0123456789abcdef" });
    await assert.rejects(client.withSession((s) => s.telemetry()), DriverLoginMethodError);
    assert.ok(!mock.requests.some((r) => r.method === "POST"));
    assert.equal(client.getCircuitBreakerState().tripped, false);
  });

  it("latches the breaker on a wrong password and sends nothing more", async () => {
    const { mock, client } = zteRouter({ loginResult: "3" });
    await assert.rejects(client.withSession((s) => s.telemetry()), (err: unknown) => err instanceof CpeApiError && err.code === "108006" && err.remainCount === 5);
    const before = mock.requests.length;
    await assert.rejects(client.withSession((s) => s.telemetry()), (err: unknown) => err instanceof CpeApiError && err.code === "108006");
    assert.equal(mock.requests.length, before);
  });

  it("refuses to log in while the router's login is locked", async () => {
    const { mock, client } = zteRouter({ lock: { left: "0", wait: "300" } });
    await assert.rejects(client.withSession((s) => s.telemetry()), (err: unknown) => err instanceof CpeApiError && err.code === "108007" && err.waitTime === 300);
    assert.ok(!mock.requests.some((r) => r.method === "POST"));
  });

  it("treats result 2 as someone signed in elsewhere while attempts are left and nothing is locked, else as a lock; 4 as a session that is not FengSui's", async () => {
    // ZTE's own page calls 2 a duplicate user; both notes libraries call it a lock: the router's count decides
    const elsewhere = zteRouter({ loginResult: "2" });
    const yielded = await elsewhere.client.withSessionDetailed((s) => s.telemetry());
    assert.equal(yielded.status, "yielded");
    assert.equal(elsewhere.client.getCircuitBreakerState().tripped, false);
    const locked = zteRouter({ loginResult: "2", lock: { left: "0", wait: "0" } });
    await assert.rejects(locked.client.withSession((s) => s.telemetry()), (err: unknown) => err instanceof CpeApiError && err.code === "108007");
    const unreadable = zteRouter({ loginResult: "2", lock: { left: "", wait: "" } });
    await assert.rejects(unreadable.client.withSession((s) => s.telemetry()), (err: unknown) => err instanceof CpeApiError && err.code === "108007", "no count to go by: the safe reading");
    // ZTE's own page takes 4 ("already logged in at the device") as a success. FengSui signed out of its last session,
    // so a session at its address is one it did not open: it steps aside, and neither works in that session nor ends it
    const busy = zteRouter({ loginResult: "4" });
    const outcome = await busy.client.withSessionDetailed((s) => s.telemetry());
    assert.equal(outcome.status, "yielded");
    assert.equal(busy.client.getCircuitBreakerState().tripped, false);
    assert.equal(busy.mock.requests.filter((request) => request.method === "POST").length, 1, "the login is the only form sent: no write in that session, no LOGOUT that would end it");
    const odd = zteRouter({ loginResult: "9" });
    await assert.rejects(odd.client.withSession((s) => s.telemetry()), (err: unknown) => err instanceof CpeApiError && err.latchesBreaker);
  });

  it("refuses a router that names no firmware version", async () => {
    const mock = new LanRouterMock(() => ({ json: {} }));
    const client = new DriverCpeClient({ protocol: zteGoformProtocol, cpeUrl: "http://192.168.0.1", cpePassword: PASSWORD, fetchImpl: mock.fetchImpl });
    await assert.rejects(client.withSession((s) => s.telemetry()), DriverLoginMethodError);
  });
});

describe("zte-goform: telemetry", () => {
  const raw: Record<string, unknown> = {
    model_name: "MC888",
    hardware_version: "MC888HW-1.0.0",
    wa_inner_version: "BD_ZTE_MC888V1.0.0B05",
    network_type: "ENDC",
    network_provider: "Three",
    rmcc: "272",
    rmnc: "01",
    ppp_status: "ipv4_ipv6_connected",
    wan_ipaddr: "198.51.100.42",
    ipv6_wan_ipaddr: "2001:db8::42",
    signalbar: "4",
    wan_active_band: "LTE BAND 1",
    wan_active_channel: "300",
    lte_pci: "d3",
    cell_id: "0800001e",
    lac_code: "2711",
    lte_rsrp: "-81",
    lte_rsrq: "-8",
    lte_rssi: "-54",
    lte_snr: "19.2",
    lte_ca_pcell_bandwidth: "20.0",
    lte_rx0_rsrp: "-80",
    lte_rx1_rsrp: "-83",
    lte_rx2_rsrp: "",
    lte_rx3_rsrp: "-32768",
    wan_lte_ca: "ca_activated",
    lte_multi_ca_scell_info: "1,142,3,1850,20.0,0.0;",
    nr5g_action_band: "n78",
    nr5g_action_channel: "650000",
    nr5g_pci: "8e",
    Z5g_rsrp: "-76",
    Z5g_rsrq: "-10",
    Z5g_SINR: "25.5",
    nr5g_dl_bandwidth: "100",
    pm_sensor_mdm: "46",
    pm_modem_5g: "49",
    realtime_rx_thrpt: "15600000",
    realtime_tx_thrpt: "125000",
    realtime_rx_bytes: "1073741824",
    realtime_tx_bytes: "104857600",
    realtime_time: "86400",
    monthly_rx_bytes: "85899345920",
    monthly_tx_bytes: "5368709120",
    monthly_time: "999999",
  };

  it("maps an EN-DC poll: hexadecimal identities, four antennas, carriers, traffic and temperature", () => {
    const t = parseZteGoformTelemetry(raw);
    assert.equal(t.mode, "NSA");
    assert.equal(t.model, "MC888");
    assert.equal(t.plmn, "27201");
    assert.equal(t.lte?.band, 1);
    assert.equal(t.lte?.arfcn, 300);
    assert.equal(t.lte?.pci, 211);
    assert.equal(t.lte?.cellId, "134217758");
    assert.equal(t.lte?.tac, "10001");
    assert.deepEqual(t.lte?.rxRsrpDbm, [-80, -83, null, null]);
    assert.equal(t.nr?.pci, 142);
    assert.equal(t.nr?.arfcn, 650000);
    assert.deepEqual(t.carriers, [{ rat: "LTE", band: 3, arfcn: 1850, pci: 142, bandwidthMhz: 20, rsrpDbm: null, rsrqDb: null, rssiDbm: null, sinrDb: null }]);
    assert.equal(t.wan.connected, true);
    assert.equal(t.wan.ipv4, "198.51.100.42");
    assert.equal(t.traffic?.downloadBytesPerSec, 15600000);
    assert.equal(t.traffic?.monthDownloadBytes, 85899345920n);
    assert.equal(t.temperatureC, 49);
    assert.equal(t.signalBars, 4);
    // Lifetime totals only where the firmware keeps them: no made-up zero
    assert.equal(t.traffic?.totalDownloadBytes, null);
    const totals = parseZteGoformTelemetry({ ...raw, total_rx_bytes: "214748364800", total_tx_bytes: "10737418240" }).traffic;
    assert.deepEqual([totals?.totalDownloadBytes, totals?.totalUploadBytes], [214748364800n, 10737418240n]);
  });

  it("reads the other carrier layout the same way", () => {
    const t = parseZteGoformTelemetry({ ...raw, lte_multi_ca_scell_info: "1,142,1,3,1850,20.0;" });
    assert.deepEqual(
      t.carriers.map((c) => [c.band, c.arfcn, c.pci, c.bandwidthMhz]),
      [[3, 1850, 142, 20]]
    );
    // Listed secondary cells stay, whatever the switch beside them says; without a 4G cell they are a leftover
    assert.equal(parseZteGoformTelemetry({ ...raw, wan_lte_ca: "ca_deactivated" }).carriers.length, 1);
    assert.deepEqual(parseZteGoformTelemetry({ ...raw, network_type: "SA", wan_lte_ca: "ca_deactivated" }).carriers, []);
  });

  it("drops a dormant NR leg and the LTE cell of a standalone poll", () => {
    const dormant = parseZteGoformTelemetry({ ...raw, Z5g_rsrp: "-32768", Z5g_SINR: "-20.0" });
    assert.equal(dormant.nr, null);
    const sa = parseZteGoformTelemetry({ ...raw, network_type: "SA" });
    assert.equal(sa.lte, null);
    assert.equal(sa.nr?.band, 78);
  });

  it("falls back to the composite object and the flux counters", () => {
    const t = parseZteGoformTelemetry({
      network_information: { network_type: "SA", Nr_bands: "78", Nr_fcn: "650000", Nr_pci: "8e", nr_rsrp: "-90" },
      flux_realtime_rx_thrpt: "1000",
      flux_monthly_rx_bytes: "42",
      ppp_status: "ppp_disconnected",
      pm_sensor_pa1: "41",
    });
    assert.equal(t.mode, "SA");
    assert.equal(t.nr?.pci, 142);
    assert.equal(t.traffic?.downloadBytesPerSec, 1000);
    assert.equal(t.traffic?.monthDownloadBytes, 42n);
    assert.equal(t.wan.connected, false);
    assert.equal(t.temperatureC, 41);
  });

  it("reads nearby cells from a JSON list or packed rows, and says when there are none", () => {
    const json = parseZteNeighbours({ neighbor_cell_info: [{ band: "3", earfcn: "1850", pci: "142", rsrp: "-95", rsrq: "-12", sinr: "3" }, "junk"] });
    assert.deepEqual(json, [{ rat: "LTE", band: 3, arfcn: 1850, pci: 142, rsrpDbm: -95, rsrqDb: -12, rssiDbm: null, sinrDb: 3 }]);
    const rows = parseZteNeighbours({ neighbour_cell_list: "LTE,1,300,211,-90,-9,10;NR,78,650000,142,-99,-11,2;n78,650000,142,-99,-11,2;1850,142,-95,-12,3;x,y" });
    assert.deepEqual(
      rows?.map((n) => [n.rat, n.band, n.arfcn, n.pci]),
      [
        ["LTE", 1, 300, 211],
        ["NR", 78, 650000, 142],
        ["NR", 78, 650000, 142],
        ["LTE", 3, 1850, 142],
      ]
    );
    assert.equal(parseZteNeighbours({}), null);
  });
});

describe("zte-goform: locks", () => {
  it("builds each branch's band and cell lock forms", () => {
    assert.deepEqual(zteLteBandForm(1, [1, 3]), {
      goformId: "BAND_SELECT",
      fields: [
        ["is_gw_band", "0"],
        ["gw_band_mask", "0"],
        ["is_lte_band", "1"],
        ["lte_band_mask", "0x5"],
      ],
    });
    assert.deepEqual(zteLteBandForm(3, "all"), zteLteBandForm(1, "all"), "the MC8020's page writes the standard forms");
    assert.deepEqual(zteLteBandForm(4, [1, 3]), { goformId: "LTE_BAND_LOCK", fields: [["lte_band_lock", "5"]] });
    assert.equal(zteNrBandForm(1, [78, 41]).fields[0]?.[1], "41,78");
    assert.equal(zteNrBandForm(2, [78]).goformId, "WAN_PERFORM_NR5G_BAND_LOCK_MERGE");
    assert.deepEqual(zteNrBandForm(3, [78]), zteNrBandForm(1, [78]));
    assert.equal(zteNrBandForm(4, [41, 78]).goformId, "NR_BAND_LOCK");
    const nrCell = { rat: "NR" as const, band: 78, arfcn: 650000, pci: 142, scsKhz: 30 as const };
    assert.deepEqual(zteCellForm(1, nrCell).fields, [["nr5g_cell_lock", "142,650000,78,30"]]);
    assert.deepEqual(zteCellForm(1, { ...nrCell, scsKhz: 15 }).fields, [["nr5g_cell_lock", "142,650000,78,15"]]);
    assert.deepEqual(zteCellForm(2, nrCell).fields[3], ["Z5g_lockcell_scs", "30"]);
    assert.deepEqual(zteCellForm(3, nrCell).fields[2], ["rat", "16"]);
    assert.deepEqual(zteCellForm(4, { rat: "LTE", band: 1, arfcn: 300, pci: 211, scsKhz: null }).fields[2], ["rat", "12"]);
    assert.throws(() => zteCellForm(1, { ...nrCell, scsKhz: null }), CpeControlValidationError);
  });

  it("reads locks back, the firmware's 0 / 1 meaning no lock", () => {
    const state = parseZteLockState({ lte_band_lock: "0x5", nr5g_band_mask: "41,78", lte_pci_lock: "211", lte_earfcn_lock: "300", nr5g_cell_lock: "1,1,1,1", net_select: "Only_5G" });
    assert.deepEqual(state.lteBands, [1, 3]);
    assert.deepEqual(state.nrBands, [41, 78]);
    assert.deepEqual(state.lteCell, { locked: true, arfcn: 300, pci: 211, band: null });
    assert.deepEqual(state.nrCell, { locked: false });
    assert.equal(state.networkMode, "nr_sa");
    const open = parseZteLockState({ lte_band_lock: `0x${ZTE_LTE_ALL_MASK.toUpperCase()}`, Z5g_lockband_no_format_mask: ZTE_NR_ALL_BANDS.join(","), lte_earfcn_lock: "0", Z5g_lockcell_arfcn: "650000", Z5g_lockcell_pci: "142", Z5g_lockcell_band: "78" });
    assert.equal(open.lteBands, "all");
    assert.equal(open.nrBands, "all");
    assert.deepEqual(open.lteCell, { locked: false });
    assert.deepEqual(open.nrCell, { locked: true, pci: 142, arfcn: 650000, band: 78 });
    assert.deepEqual(parseZteLockState({}), { lteBands: null, nrBands: null, lteCell: null, nrCell: null, networkMode: null, supportedLte: null, supportedNr: null });
  });

  it("keeps an incomplete goform channel separate from an explicit release", () => {
    const empty = { nr5g_cell_lock: "0,0,0,0", Z5g_lockcell_arfcn: "0" };
    for (const channel of [undefined, "", "bad"]) {
      assert.equal(parseZteLockState({ lte_earfcn_lock: channel, lte_pci_lock: "211" }).lteCell, null);
      assert.equal(parseZteLockState({ ...empty, Z5g_lockcell_arfcn: channel, Z5g_lockcell_pci: "142" }, 2).nrCell, null);
      assert.equal(parseZteLockState({ ...empty, nr5g_cell_lock: `142,${channel ?? ""},78,30` }, 1).nrCell, null);
    }
    assert.deepEqual(parseZteLockState({ lte_earfcn_lock: "0", lte_pci_lock: "0" }).lteCell, { locked: false });
    assert.deepEqual(parseZteLockState(empty, 2).nrCell, { locked: false });
    assert.deepEqual(parseZteLockState(empty, 1).nrCell, { locked: false });
  });

  it("reads an MC888's NR cell lock from the fields it locks with", () => {
    // The merged firmware locks with Z5g_lockcell_* (notes library A, its read-back package C names them); the packed field may stay as it was
    const raw = { nr5g_cell_lock: "0,0,0,0", Z5g_lockcell_pci: "142", Z5g_lockcell_arfcn: "650000", Z5g_lockcell_band: "78", Z5g_lockcell_scs: "30" };
    assert.deepEqual(parseZteLockState(raw, 2).nrCell, { locked: true, pci: 142, arfcn: 650000, band: 78, scsKhz: 30 });
    assert.deepEqual(parseZteLockState({ ...raw, Z5g_lockcell_arfcn: "0" }, 2).nrCell, { locked: false });
    // Without those fields, the packed one
    assert.deepEqual(parseZteLockState({ nr5g_cell_lock: "142,650000,78,30" }, 2).nrCell, { locked: true, pci: 142, arfcn: 650000, band: 78, scsKhz: 30 });
    // The standard firmware's packed field first, as before
    assert.deepEqual(parseZteLockState(raw, 1).nrCell, { locked: false });
  });

  it("never writes an MC888 NR cell lock without a subcarrier spacing, and refuses a cell before anything is sent", async () => {
    const cell = { rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: null } as const;
    assert.throws(() => zteCellForm(2, cell), (err: unknown) => err instanceof CpeControlValidationError && /subcarrier spacing/.test(err.message));
    // The session names the band's own spacing when none was given (n78: 30 kHz)
    const { state, client } = zteRouter();
    await client.withSession((s) => s.setCellLock(cell, newCheck()));
    assert.equal(state.posts.find((p) => p.goformId === "NR5G_LOCK_CELL_SET")?.fields.get("Z5g_lockcell_scs"), "30");
    // A cell the form refuses opens nothing, not even the developer options
    const refused = zteRouter();
    await assert.rejects(refused.client.withSession((s) => s.setCellLock({ ...cell, pci: 2000 }, newCheck())), CpeControlValidationError);
    assert.deepEqual(refused.state.posts.map((p) => p.goformId), ["LOGOUT"]);
  });

  it("unlocks an MC888's NR cell lock and reads the fields it was locked with back", async () => {
    const { state, client } = zteRouter();
    const lock = newCheck();
    await client.withSession((s) => s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, lock));
    assert.deepEqual([state.values["Z5g_lockcell_pci"], state.values["Z5g_lockcell_arfcn"], state.values["nr5g_cell_lock"]], ["142", "650000", "0,0,0,0"], "locked with Z5g_lockcell_*, the packed field left as it was");
    assert.equal(lock.readback, "match");
    const unlock = newCheck();
    await client.withSession((s) => s.unlockAll(unlock));
    // The unlock both forms share (notes library A); it clears what the lock wrote
    assert.equal(state.posts.find((p) => p.goformId === "NR5G_LOCK_CELL_SET" && p.fields.has("nr5g_cell_lock"))?.fields.get("nr5g_cell_lock"), "0,0,0,0");
    assert.equal(state.values["Z5g_lockcell_arfcn"], "0");
    assert.equal(unlock.readback, "match");
    // A firmware that kept the lock is read as locked: never "unlocked" while it is not
    const stuck = zteRouter({ z5gLockSticks: true });
    await stuck.client.withSession((s) => s.setCellLock({ rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 }, newCheck()));
    const still = newCheck();
    await stuck.client.withSession((s) => s.unlockAll(still));
    assert.equal(still.readback, "mismatch");
    assert.equal((await stuck.client.withSession((s) => s.lockState()))?.nrCell?.locked, true);
  });

  it("reads a U60 Pro's LTE band lock back in the hexadecimal form it is written in", async () => {
    // Branch 4 writes the bare mask: B1 + B3 is "5", never band 5
    assert.deepEqual(parseZteLockState({ lte_band_lock: "5" }, 4).lteBands, [1, 3]);
    assert.deepEqual(parseZteLockState({ lte_band_lock: "0x5" }, 4).lteBands, [1, 3]);
    assert.deepEqual(parseZteLockState({ lte_band_lock: "1,3" }, 4).lteBands, [1, 3], "a list, should a firmware report one");
    const { state, client } = zteRouter({ hw: "MC8512_HW1.0", model: "MC8512" });
    const check = newCheck();
    await client.withSession((s) => s.setBandLock({ lte: [1, 3], nr: null, networkMode: null }, check));
    assert.equal(state.posts.find((p) => p.goformId === "LTE_BAND_LOCK")?.fields.get("lte_band_lock"), "5");
    assert.equal(check.readback, "match");
    assert.deepEqual((await client.withSession((s) => s.lockState()))?.lteBands, [1, 3]);
  });

  it("reads each branch's NR band lock back from the key it writes", async () => {
    // MC888 (branch 2) writes Z5g_lockband_no_format_mask; a key another branch writes may still hold every band
    const raw = { nr5g_band_mask: ZTE_NR_ALL_BANDS.join(","), Z5g_lockband_no_format_mask: "78" };
    assert.deepEqual(parseZteLockState(raw, 2).nrBands, [78]);
    assert.equal(parseZteLockState(raw, 1).nrBands, "all");
    const { state, client } = zteRouter({ hw: "MC8020HW-1.0.0", model: "MC8020" });
    const check = newCheck();
    await client.withSession((s) => s.setBandLock({ lte: [1, 3], nr: [78], networkMode: null }, check));
    assert.equal(state.posts.find((p) => p.goformId === "WAN_PERFORM_NR5G_BAND_LOCK")?.fields.get("nr5g_band_mask"), "78");
    assert.equal(check.readback, "match");
    assert.deepEqual((await client.withSession((s) => s.lockState()))?.nrBands, [78]);
  });

  it("locks bands on an MC888, signs every write and reads it back", async () => {
    const { state, client } = zteRouter();
    const check = newCheck();
    await client.withSession((s) => s.setBandLock({ lte: [1, 3], nr: [78], networkMode: "nr_nsa" }, check));
    assert.deepEqual(state.posts.map((p) => p.goformId), ["DEVELOPER_OPTION_LOGIN", "BAND_SELECT", "WAN_PERFORM_NR5G_BAND_LOCK_MERGE", "SET_BEARER_PREFERENCE", "LOGOUT"]);
    // The developer-option login is part of the write's record, ahead of the forms it opens the way for
    const { forms, ...written } = check;
    assert.deepEqual(written, { endpoints: ["zte-goform:DEVELOPER_OPTION_LOGIN", "zte-goform:BAND_SELECT", "zte-goform:WAN_PERFORM_NR5G_SANSA_BAND_LOCK", "zte-goform:WAN_PERFORM_NR5G_BAND_LOCK", "zte-goform:WAN_PERFORM_NR5G_BAND_LOCK_MERGE", "zte-goform:SET_BEARER_PREFERENCE"], readback: "match", reason: null });
    assert.deepEqual(forms?.map((attempt) => [attempt.form, attempt.result]), [["developer-login", "applied"], ["split", "refused"], ["list", "refused"], ["merge", "applied"]]);
  });

  it("locks a cell and unlocks everything, writing only what is locked", async () => {
    const { state, client } = zteRouter({ hw: "MC801A_HW1.0", model: "MC801A" });
    const lock = newCheck();
    await client.withSession((s) => s.setCellLock({ rat: "LTE", band: 1, arfcn: 300, pci: 211, scsKhz: null }, lock));
    assert.equal(lock.readback, "match");
    const unlock = newCheck();
    await client.withSession((s) => s.unlockAll(unlock));
    assert.deepEqual(unlock.endpoints, ["zte-goform:LTE_LOCK_CELL_SET"]);
    assert.equal(unlock.readback, "match");
    assert.deepEqual(state.posts.at(-2)?.fields.get("lte_earfcn_lock"), "0");
  });

  it("writes the 4G firmware's mode names on a goform router whose mode reads back as NETWORK_auto", async () => {
    const { state, client } = zteRouter({ hw: "MF286A_HW1.0", model: "MF286A" });
    state.values["net_select"] = "NETWORK_auto";
    await client.withSession(async (s) => {
      await s.lockState();
      await s.setBandLock({ lte: [1, 3], nr: null, networkMode: "lte" }, newCheck());
    });
    assert.equal(state.posts.find((p) => p.goformId === "SET_BEARER_PREFERENCE")?.fields.get("BearerPreference"), "Only_LTE");
    // Back to automatic by its own name, and no 5G mode on it
    state.values["net_select"] = "NETWORK_auto";
    await assert.rejects(
      client.withSession(async (s) => {
        await s.lockState();
        await s.setBandLock({ lte: [1], nr: null, networkMode: "nr_sa" }, newCheck());
      }),
      CpeControlValidationError
    );
    state.values["net_select"] = "Only_LTE";
    await client.withSession(async (s) => {
      await s.lockState();
      await s.unlockAll(newCheck());
    });
    // Only_LTE alone does not say 4G firmware: the 5G pages' name is written, as before
    assert.equal(state.posts.filter((p) => p.goformId === "SET_BEARER_PREFERENCE").at(-1)?.fields.get("BearerPreference"), "WL_AND_5G");
    const second = zteRouter({ hw: "MF286A_HW1.0", model: "MF286A" });
    second.state.values["net_select"] = "NETWORK_auto";
    second.state.values["lte_band_lock"] = "0x5";
    await second.client.withSession(async (s) => s.unlockAll(newCheck()));
    assert.ok(!second.state.posts.some((p) => p.goformId === "SET_BEARER_PREFERENCE"), "already automatic: the mode is left alone");
  });

  it("checks a write before it is sent and refuses what a router answers with failure", async () => {
    const { mock, client } = zteRouter();
    await assert.rejects(client.withSession((s) => s.setCellLock({ rat: "NR", band: 78, arfcn: 100, pci: 1, scsKhz: 30 }, newCheck())), CpeControlValidationError);
    assert.ok(!mock.requests.some((r) => r.method === "POST" && LanRouterMock.form(r).get("goformId") === "NR5G_LOCK_CELL_SET"));
    mock.handler = ((inner) => (req) => (req.method === "POST" && LanRouterMock.form(req).get("goformId") === "BAND_SELECT" ? { json: { result: "failure" } } : inner(req)))(mock.handler);
    const check = newCheck();
    await assert.rejects(client.withSession((s) => s.setBandLock({ lte: [1], nr: null, networkMode: null }, check)), (err: unknown) => err instanceof CpeApiError && err.code === "failure");
    assert.deepEqual(check.endpoints, ["zte-goform:DEVELOPER_OPTION_LOGIN", "zte-goform:BAND_SELECT"]);
  });

  it("reboots without a logout after it, and reads an empty nearby-cell list as no cells", async () => {
    const { state, client } = zteRouter();
    const check = newCheck();
    await client.withSession((s) => s.reboot(check));
    assert.deepEqual(state.posts.map((p) => p.goformId), ["REBOOT_DEVICE"]);
    assert.equal(check.readback, "pending");
    // The firmware answers every key it is asked for, an empty list included
    assert.deepEqual(await client.withSession((s) => s.neighbours()), []);
    const identity = await client.withSession((s) => s.identify());
    assert.deepEqual(identity, { model: "MC888", softwareVersion: VERSION.waInnerVersion, hardwareVersion: VERSION.hardwareVersion });
  });
});

describe("zte-goform: the router's status", () => {
  /** A mobile router's status keys as ZTE's page reads them (placeholders only). */
  const STATUS = {
    battery_vol_percent: "64",
    battery_charging: "1",
    battery_temp: "36",
    modem_main_state: "modem_init_complete",
    pin_status: "1",
    pinnumber: "3",
    puknumber: "10",
    sim_slot: "1",
    simcard_roam: "Home",
    data_volume_limit_switch: "1",
    data_volume_limit_unit: "data",
    data_volume_limit_size: "20_1024",
    data_volume_alert_percent: "90",
    fota_new_version_state: "has_optional",
    wifi_cur_state: "1",
    m_ssid_enable: "0",
    imei: "860000000000000",
    imsi: "272010000000000",
    msisdn: "+353830000000",
    sim_iccid: "8935301000000000000",
    lte_cqi1: "11",
    lte_tx_power: "12",
    wifi_chip_temp: "52",
    cpu_usage: "23",
    mem_usage: "41%",
  };

  it("reads the battery, the SIM card, roaming, the data plan, a firmware update, Wi-Fi and the identifiers in the poll's session", async () => {
    const { mock, state, client } = zteRouter();
    Object.assign(state.values, STATUS);
    const t = await client.withSession((s) => s.telemetry());
    assert.ok(t);
    // The status is its own request, after the telemetry one, so the telemetry read is unchanged
    const cmds = mock.requests.filter((r) => r.method === "GET" && r.query.get("multi_data") === "1").map((r) => r.query.get("cmd") ?? "");
    assert.equal(cmds.at(-1), ZTE_STATUS_KEYS.join(","));
    assert.deepEqual(t.status?.battery, { percent: 64, charging: true, temperatureC: 36, minutesToFull: null, minutesToEmpty: null });
    assert.deepEqual(t.status?.sim, { state: "ready", pinLockEnabled: true, pinAttemptsLeft: 3, pukAttemptsLeft: 10, slot: { kind: "embedded", index: 1 } });
    assert.deepEqual(t.status?.roaming, { active: false, dataAllowed: null });
    assert.equal(t.status?.firmwareUpdate, "available");
    assert.deepEqual(t.status?.wifi, { enabled: true, guestEnabled: false });
    assert.deepEqual(t.status?.system, { uptimeSec: null, cpuPercent: 23, memoryPercent: 41 });
    assert.deepEqual(t.ids, { imei: "860000000000000", imsi: "272010000000000", msisdn: "+353830000000", iccid: "8935301000000000000" });
    assert.deepEqual([t.lte?.cqi1, t.lte?.puschTxDbm], [11, 12]);
    assert.ok(t.temperatures?.some((s) => s.kind === "wifi" && s.celsius === 52));
    assert.ok(t.temperatures?.some((s) => s.kind === "battery" && s.celsius === 36));
    // The plan reads as HiLink's does: 20 × 1024 MB
    const snap = driverTelemetrySnapshot(t, 1_000);
    assert.deepEqual([snap.traffic.dataLimitRaw, snap.traffic.monthThresholdPercent], ["20GB", 90]);
    assert.equal(snap.status?.battery?.percent, 64);
  });

  it("makes up no battery on a CPE, and keeps the readings when the router refuses the status request", async () => {
    const { client } = zteRouter();
    const t = await client.withSession((s) => s.telemetry());
    assert.equal(t?.status?.battery, null, "no battery keys: no battery");
    assert.equal(t?.status?.sim?.state, null);
    assert.equal(t?.lte?.pci, 211);
    // A firmware whose answer to the status keys is not an object: the telemetry read stands on its own
    const telemetryOnly = parseZteGoformTelemetry({ network_type: "LTE", lte_pci: "d3", wan_active_band: "LTE B1", wan_active_channel: "300", lte_rsrp: "-90" });
    assert.equal(withZteGoformStatus(telemetryOnly, {}).status?.battery, null);
    assert.equal(withZteGoformStatus(telemetryOnly, {}).wcdma, null);
  });

  it("reads each state as ZTE's own page does", () => {
    const t = parseZteGoformTelemetry({ network_type: "LTE", lte_pci: "d3", wan_active_band: "LTE B1", wan_active_channel: "300", lte_rsrp: "-90", pm_sensor_mdm: "46", pm_modem_5g: "49", pm_sensor_pa1: "44" });
    assert.deepEqual(t.temperatures, [
      { kind: "modem_4g", name: null, celsius: 46 },
      { kind: "modem_5g", name: null, celsius: 49 },
      { kind: "pa", name: null, celsius: 44 },
    ]);
    const states = ["modem_waitpin", "modem_waitpuk", "modem_sim_undetected", "modem_sim_destroy", "modem_imsi_waitnck", "something else"].map(
      (state) => withZteGoformStatus(t, { modem_main_state: state }).status?.sim?.state
    );
    assert.deepEqual(states, ["pin_required", "puk_required", "absent", "error", "error", null]);
    // battery_pers: a 0–4 icon on ZTE's page (25 % a step), a percentage in library A
    assert.equal(withZteGoformStatus(t, { battery_pers: "3" }).status?.battery?.percent, 75);
    assert.equal(withZteGoformStatus(t, { battery_pers: "58" }).status?.battery?.percent, 58);
    assert.equal(withZteGoformStatus(t, { battery_pers: "0" }).status?.battery, null);
    assert.equal(withZteGoformStatus(t, { battery_value: "80", battery_vol_percent: "" }).status?.battery?.percent, 80);
    // Roaming as the page counts it; the card slot and the two built-in cards; no update; a plan in hours is no plan
    assert.equal(withZteGoformStatus(t, { simcard_roam: "International" }).status?.roaming?.active, true);
    assert.equal(withZteGoformStatus(t, { simcard_roam: "Internal" }).status?.roaming?.active, true);
    assert.deepEqual(withZteGoformStatus(t, { sim_slot: "0" }).status?.sim?.slot, { kind: "physical", index: 1 });
    assert.deepEqual(withZteGoformStatus(t, { sim_slot: "2" }).status?.sim?.slot, { kind: "embedded", index: 2 });
    assert.equal(withZteGoformStatus(t, { fota_new_version_state: "none" }).status?.firmwareUpdate, "none");
    assert.equal(withZteGoformStatus(t, {}).status?.firmwareUpdate, null);
    assert.equal(driverTelemetrySnapshot(withZteGoformStatus({ ...t, traffic: { downloadBytesPerSec: 0, uploadBytesPerSec: 0, totalDownloadBytes: null, totalUploadBytes: null, sessionDownloadBytes: null, sessionUploadBytes: null, sessionSeconds: null, monthDownloadBytes: null, monthUploadBytes: null, monthTotalBytes: null, monthSeconds: null } }, { data_volume_limit_switch: "1", data_volume_limit_unit: "time", data_volume_limit_size: "100" }), 1).traffic.dataLimitRaw, "");
    // 3G: RSCP, Ec/Io and the scrambling code
    assert.deepEqual(withZteGoformStatus(t, { rscp: "-80", ecio: "-7", sc: "128" }).wcdma, { rscpDbm: -80, ecioDb: -7, psc: 128 });
  });
});
