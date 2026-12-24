import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseZwrtTelemetry, zwrtDecryptField } from "../src/drivers/zte/zwrt.ts";
import { zwrtScanRows } from "../src/drivers/zte/cellular.ts";
import { deviceReportOf } from "../src/core.ts";
import { CellularMcpTools } from "../src/mcp-cellular-tools.ts";
import { SectionUnavailableError } from "../src/cpe-domain.ts";
import { cellularOf, daemonOn, fullSession, newCheck, noWait } from "./helpers/driver-daemon.ts";
import { passLanWaits } from "./helpers/lan-waits.ts";
import { ZWRT_PASSWORD, zwrtRouter } from "./helpers/zte-zwrt-router.ts";

// Nothing in this file waits for a setting to show
passLanWaits();

/**
 * What the G5 series answers where it differs from the U60 Pro's way: as the G5 TS's own page and the
 * zte-cpe-rs project record it (docs/dev/sources.md). Mock routers only; placeholder cells and networks.
 */

const methods = (calls: Array<{ method: string }>): string[] => calls.map((call) => call.method);

describe("zte-zwrt on the G5 series", () => {
  it("keeps B71 from the full LTE list when the mask describes only the lower bands", async () => {
    const r = zwrtRouter();
    Object.assign(r.netinfo, { lte_band_lock: "0x5", lte_band: "1,3,71" });
    const read = () => r.client.withSession((s) => s.lockState());
    assert.deepEqual((await read())?.lteBands, [1, 3, 71]);
    r.netinfo["lte_band"] = "";
    assert.deepEqual((await read())?.lteBands, [1, 3]);
  });

  it("decodes a decimal LTE mask separately from the explicit list on zWRT", async () => {
    const r = zwrtRouter();
    const read = async () => (await r.client.withSession((s) => s.lockState()))?.lteBands;
    r.netinfo["lte_band_lock"] = "5";
    assert.deepEqual(await read(), [1,3]);
    r.netinfo["lte_band"] = "5";
    assert.deepEqual(await read(), [5]);
    delete r.netinfo["lte_band"];
    r.netinfo["lte_band_lock"] = String((1n << 70n) | 1n);
    assert.deepEqual(await read(), [1,71]);
    r.netinfo["lte_band_lock"] = "9".repeat(90);
    assert.equal(await read(), null);
  });

  it("keeps daily, monthly and running zWRT counters separate and needs both daily directions", async () => {
    const traffic: Record<string,unknown> = {day_rx_bytes:"1048576", day_tx_bytes:"512", month_rx_bytes:"3145728", month_tx_bytes:"1024", total_rx_bytes:"4194304", total_tx_bytes:"2048"};
    const r = zwrtRouter({traffic});
    const read = async () => (await r.client.withSession((s) => s.telemetry()))?.traffic;
    const t = await read();
    assert.deepEqual([t?.todayBytes,t?.monthDownloadBytes,t?.totalDownloadBytes,t?.totalUploadBytes], [1049088n,3145728n,4194304n,2048n]);
    delete traffic["day_tx_bytes"];
    assert.equal((await read())?.todayBytes, null);
    Object.assign(traffic, {day_rx_bytes:"0", day_tx_bytes:"0"});
    assert.equal((await read())?.todayBytes, 0n);
  });

  it("reads roaming, NR bandwidth and WAN addresses from the fields the router supplied", async () => {
    const r = zwrtRouter();
    Object.assign(r.netinfo, { nr5g_bandwidth: "100", simcard_roam: "1" });
    Object.assign(r.state.wwan, { roam_enable: "0", ipv4_address: "198.51.100.42", ipv6_address: "2001:db8::42" });
    const read = () => r.client.withSession((s) => s.telemetry());
    const t = await read();
    assert.equal(t?.nr?.bandwidthMhz, 100);
    assert.deepEqual(t?.status?.roaming, { active: true, dataAllowed: false });
    assert.deepEqual([t?.wan.ipv4, t?.wan.ipv6], ["198.51.100.42", "2001:db8::42"]);
    for (const [raw, expected] of [["Home", false], ["0", false], ["?", null]] as const) {
      r.netinfo["simcard_roam"] = raw;
      assert.equal((await read())?.status?.roaming?.active, expected);
    }
    r.netinfo["nr5g_bandwidth"] = "-1";
    assert.equal((await read())?.nr?.bandwidthMhz, null);
    assert.equal((await r.client.withSession((s) => cellularOf(s).read()))?.dataRoaming, false);
  });

  it("reads CPU temperature independently of a battery and tolerates missing or invalid readings", async () => {
    for (const [raw, expected] of [["43.5",43.5],[undefined,null],["invalid",null]] as const) {
      const r = zwrtRouter({cpuTemp:raw, device:{bat_online:"0"}});
      const t = await r.client.withSession((s) => s.telemetry());
      assert.equal(t?.temperatures?.find(sensor => sensor.kind === "cpu")?.celsius ?? null, expected);
      assert.equal(t?.status?.battery, null);
      assert.ok(t?.nr);
    }
  });

  it("reads stored LTE and NR neighbors independently without starting a radio scan", async () => {
    const r = zwrtRouter({ neighborResults: { lte: { list: ["211,300,B1,-85,-9,16"] }, nr: { cells: [{ pci: 142, arfcn: 650000, band: "N78", rsrp: -90 }] } } });
    const read = await r.client.withSession((s) => s.neighbours());
    assert.deepEqual(read?.map((row) => [row.rat, row.band, row.arfcn, row.pci, row.rsrpDbm]), [["LTE", 1, 300, 211, -85], ["NR", 78, 650000, 142, -90]]);
    assert.ok(!methods(r.calls).includes("nwinfo_scan_nbr"));
    const partial = zwrtRouter({ neighborResults: { nr: { cells: [] } } });
    assert.deepEqual(await partial.client.withSession((s) => s.neighbours()), []);
    partial.netinfo["lte_neighbor_cell"] = "211,300";
    assert.deepEqual((await partial.client.withSession((s) => s.neighbours()))?.map((row) => [row.rat, row.pci]), [["LTE", 211]]);
    const raw = zwrtRouter({ neighborResults: { lte: "211,300,B1,-85,-9,16", nr: [{pci:142,arfcn:650000}] } });
    assert.deepEqual((await raw.client.withSession((s) => s.neighbours()))?.map(row => row.rat), ["LTE","NR"]);
    const single = zwrtRouter({ neighborResults: { nr: {pci:142,arfcn:650000} } });
    assert.equal((await single.client.withSession((s) => s.neighbours()))?.length, 1);
    const bad = zwrtRouter({ neighborResults: { nr: { cells: ["not a cell"] } } });
    await assert.rejects(bad.client.withSession((s) => s.neighbours()), SectionUnavailableError);
  });
  it("uses the G5 netinfo neighbor pairs only for a missing or empty radio list (#45)", async () => {
    const r = zwrtRouter({ neighborResults: { lte: { cells: [{ pci: 211, earfcn: 300, rsrp: -85 }] }, nr: { cells: [] } } });
    Object.assign(r.netinfo, { lte_neighbor_cell: "142,1850;", nr_neighbor_cell: "bad;142,650000;1008,650000;211,0;" });
    const rows = await r.client.withSession((s) => s.neighbours());
    assert.deepEqual(rows?.map((row) => [row.rat, row.pci, row.arfcn, row.rsrpDbm]), [
      ["LTE", 211, 300, -85], ["NR", 142, 650000, null],
    ]);
    assert.equal(methods(r.calls).filter((m) => m === "nwinfo_get_netinfo").length, 1);
    assert.ok(!methods(r.calls).includes("nwinfo_scan_nbr"));

    const only = zwrtRouter();
    only.netinfo["nr_neighbor_cell"] = "142,650000,-88;";
    assert.deepEqual((await only.client.withSession((s) => s.neighbours()))?.map((cell) => [cell.rat, cell.rsrpDbm]), [["NR", null]]);
    only.netinfo["nr_neighbor_cell"] = "bad";
    await assert.rejects(only.client.withSession((s) => s.neighbours()), SectionUnavailableError);
  });

  it("keeps empty lists available without treating them as successful device checks (#45)", async () => {
    const hosts = { lan: [] as unknown[], wifi: [] as unknown[] };
    const r = zwrtRouter({ hosts });
    const fx = daemonOn("zte-zwrt", r.mock.fetchImpl, "http://192.168.0.1", ZWRT_PASSWORD);
    try {
      await fx.core.monitor.identifyDevice();
      const results = () => deviceReportOf(fx.core).checks.filter(c => c.feature === "neighbors" || c.feature === "topology").map(c => [c.feature, c.result, c.evidence]);
      r.netinfo["nr_neighbor_cell"] = "";
      assert.equal((await fx.core.monitor.refreshNeighbors({ ignoreCooldown: true }))?.totalCount, 0);
      assert.equal((await fx.core.monitor.refreshTopology({ ignoreCooldown: true }))?.hosts.length, 0);
      assert.deepEqual(results(), [["neighbors", "untested", "available"], ["topology", "untested", "available"]]);
      r.netinfo["nr_neighbor_cell"] = "142,650000;";
      hosts.lan.push({ mac_address: "02:00:5E:10:00:11", hostname: "demo-device" });
      await fx.core.monitor.refreshNeighbors({ ignoreCooldown: true });
      await fx.core.monitor.refreshTopology({ ignoreCooldown: true });
      assert.deepEqual(results(), [["neighbors", "works", "available"], ["topology", "works", "available"]]);
      delete r.netinfo["nr_neighbor_cell"];
      await fx.core.monitor.refreshNeighbors({ ignoreCooldown: true });
      assert.deepEqual(results()[0], ["neighbors", "failed", "unavailable"]);
    } finally { await fx.cleanup(); }
  });

  it("uses the freshest roaming permission without inferring an active roaming session (#45)", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
    const r = zwrtRouter();
    const fx = daemonOn("zte-zwrt", r.mock.fetchImpl, "http://192.168.0.1", ZWRT_PASSWORD);
    try {
      await fx.core.monitor.identifyDevice();
      const tools = new CellularMcpTools({ core: fx.core });
      const poll = await fx.core.monitor.refreshTelemetry({ ignoreCooldown: true });
      assert.equal(poll?.status?.roaming?.dataAllowed, true);
      r.state.wwan["roam_enable"] = "0";
      const current = await tools.execute("get_cellular_settings", { refresh: true });
      assert.equal((current["cellular"] as { dataRoaming: boolean }).dataRoaming, false);
      assert.deepEqual(current["roaming"], { active: poll?.status?.roaming?.active ?? null, dataAllowed: false });
      r.state.wwan["roam_enable"] = "1";
      // Even if both responses landed in the same millisecond, a background read should use the poll.
      const next = await fx.core.monitor.refreshTelemetry({ ignoreCooldown: true });
      assert.deepEqual((await tools.execute("get_cellular_settings", {}))["roaming"], { active: next?.status?.roaming?.active ?? null, dataAllowed: true });
      t.mock.timers.tick(1000);
      r.state.wwan["roam_enable"] = "0";
      await tools.execute("get_cellular_settings", { refresh: true });
      assert.equal(((await tools.execute("get_cellular_settings", {}))["roaming"] as { dataAllowed: boolean }).dataAllowed, false);
    } finally { await fx.cleanup(); }
  });

  it("keeps the registered PLMN pair together and preserves the MNC's leading zeros (#45)", () => {
    const read = (netinfo: Record<string, unknown>) => parseZwrtTelemetry({ info: {}, netinfo, traffic: null, device: null }).plmn;
    assert.equal(read({ rmcc: 272, rmnc: 1 }), "27201");
    assert.equal(read({ rmcc: "272", rmnc: "001", mcc: "272", mnc: "02" }), "272001");
    assert.equal(read({ mcc: "272", mnc: "01" }), "27201");
    assert.equal(read({ rmcc: "272", mnc: "01" }), null);
    assert.equal(read({ rmcc: "272", rmnc: "unknown" }), null);
    assert.equal(read({ rmcc: "000", rmnc: 0 }), null);
  });

  it("leaves LTE untouched on an NR-only request even when all LTE bands are open", async () => {
    const r = zwrtRouter();
    const fx = daemonOn("zte-zwrt", r.mock.fetchImpl, "http://192.168.0.1", ZWRT_PASSWORD);
    try {
      await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual(r.calls.filter((call) => call.method.startsWith("nwinfo_set_")).map((call) => call.method), ["nwinfo_set_nrbandlock"]);
    } finally { await fx.cleanup(); }
  });

  it("preserves unrelated cell and NSA locks on a request to release only one radio", async () => {
    const r = zwrtRouter();
    Object.assign(r.netinfo, { nr5g_nsa_band_lock: "41", lock_lte_cell: "211,300" });
    await assert.rejects(r.client.withSession((s) => s.setBandLock({lte:"all",nr:null,networkMode:null}, newCheck())));
    assert.ok(!methods(r.calls).includes("nwinfo_reset_band_cell_setting"));
    await r.client.withSession((s) => s.setBandLock({keepLte:true,lte:"all",nr:"all",networkMode:null}, newCheck()));
    assert.ok(!methods(r.calls).includes("nwinfo_reset_band_cell_setting"));
    r.netinfo["nr5g_sa_band_lock"] = "78";
    await assert.rejects(r.client.withSession((s) => s.setBandLock({keepLte:true,lte:"all",nr:"all",networkMode:null}, newCheck())));
    assert.ok(!methods(r.calls).includes("nwinfo_reset_band_cell_setting"));
  });

  it("uses the factory SA list to restore only SA bands when the firmware names them", async () => {
    const r = zwrtRouter({bandDefaults:{lte:"1,3,71",nr:"41,78"}});
    Object.assign(r.netinfo, { nr5g_sa_band_lock:"41", nr5g_nsa_band_lock:"78" });
    const check = newCheck();
    await r.client.withSession((s) => s.setBandLock({keepLte:true,lte:"all",nr:"all",networkMode:null}, check));
    assert.deepEqual(methods(r.calls).filter(name => name.startsWith("nwinfo_set_")), ["nwinfo_set_nrbandlock"]);
    assert.equal(check.readback, "match");
  });

  it("takes the connection's state from the data call where the traffic counters name none", async () => {
    const counters = { real_time: 0, real_rx_bytes: 1, real_tx_bytes: 1, real_rx_speed: 1, real_tx_speed: 1, month_rx_bytes: 1, month_tx_bytes: 1, month_time: 0 };
    const up = zwrtRouter({ traffic: counters });
    assert.equal((await up.client.withSession((s) => s.telemetry()))?.wan.connected, true);
    const down = zwrtRouter({ traffic: counters });
    down.state.wwan = { ...down.state.wwan, connect_status: "disconnected" };
    assert.equal((await down.client.withSession((s) => s.telemetry()))?.wan.connected, false);
    // The counters' own word comes first; with neither, the state is not known
    const both = zwrtRouter({ traffic: { ...counters, ppp_status: "disconnected" } });
    assert.equal((await both.client.withSession((s) => s.telemetry()))?.wan.connected, false);
    const neither = zwrtRouter({ traffic: counters });
    delete neither.state.wwan["connect_status"];
    assert.equal((await neither.client.withSession((s) => s.telemetry()))?.wan.connected, null);
  });

  it("reads the router's own uptime where its web role may ask, and goes without where it may not", async () => {
    const t = await zwrtRouter({ uptimeSec: 86_400 }).client.withSession((s) => s.telemetry());
    assert.deepEqual(t?.status?.system, { uptimeSec: 86_400, cpuPercent: null, memoryPercent: 75 });
    assert.equal((await zwrtRouter().client.withSession((s) => s.telemetry()))?.status?.system ?? null, null);
  });

  it("reads a carrier list with an index before the channel, and never takes it for the channel", () => {
    const read = (netinfo: Record<string, unknown>) => parseZwrtTelemetry({ info: {}, netinfo: { network_type: "NSA", wan_active_band: "LTE BAND 3", wan_active_channel: "1850", lte_pci: "142", lte_rsrp: "-85", ...netinfo }, traffic: null, device: null });
    const t = read({ lteca: "142,3,0,1850,20.0;211,1,1,300,20.0;" });
    assert.equal(t.lte?.bandwidthMhz, 20);
    assert.deepEqual(t.carriers.map((c) => [c.rat, c.band, c.arfcn, c.pci, c.bandwidthMhz]), [["LTE", 1, 300, 211, 20]]);
  });

  it("reads the G5 extended NR carrier rows without counting the serving cell or inventing measurements (#45)", () => {
    const read = (nrca: string) => parseZwrtTelemetry({ info: {}, traffic: null, device: null,
      netinfo: { network_type: "SA", nr5g_pci: "142", nr5g_action_band: "78", nr5g_action_channel: "650000", nrca } });
    const t = read("1,142,2,78,650000,100,0,-88,-10,15,-76;bad;0,211,2,n78,650000,80,0,-92,-11,14,-71;");
    assert.equal(t.nr?.bandwidthMhz, 100);
    assert.deepEqual(t.carriers, [{ rat: "NR", pci: 211, band: 78, arfcn: 650000, bandwidthMhz: 80,
      rsrpDbm: -92, rsrqDb: -11, sinrDb: 14, rssiDbm: -71 }]);
    const quiet = read("0,211,1,78,650000,80,0,-140,-10,0,-65;0,211,2,3,650000,80,0,-88,-10,15,-76;");
    assert.deepEqual(quiet.carriers, [{ rat: "NR", pci: 211, band: 78, arfcn: 650000, bandwidthMhz: 80,
      rsrpDbm: null, rsrqDb: null, sinrDb: null, rssiDbm: null }]);
    assert.equal(read("0,211,2,78,650000,81,0,-88,-10,15,-76;").carriers.length, 0);
    assert.equal(read("211,78,0,650000,80;").carriers[0]?.pci, 211);
    assert.equal(read("211,78,650000,80,-88,-10,15;").carriers[0]?.rsrpDbm, -88);
  });

  it("reads a search's list written as one string, and registers with the technology as it came", async () => {
    const list = '2,"DemoNet","27201",7;1,"Three",27202,12;3,"OtherNet",27203,0;';
    assert.deepEqual(zwrtScanRows(list), [
      { choice: { plmn: "27201", name: "DemoNet", rat: "4G", state: "current" }, rat: "7" },
      { choice: { plmn: "27202", name: "Three", rat: "5G", state: "available" }, rat: "12" },
      { choice: { plmn: "27203", name: "OtherNet", rat: "2G", state: "forbidden" }, rat: "0" },
    ]);
    assert.deepEqual(zwrtScanRows(""), []);
    const { client, calls } = zwrtRouter({ operators: { rows: list, register: "success" } });
    const check = newCheck();
    assert.equal((await client.withSession((s) => cellularOf(s).scanOperators(check, noWait)))?.length, 3);
    await client.withSession((s) => cellularOf(s).selectOperator({ mode: "manual", plmn: "27202", rat: "5G" }, newCheck(), noWait));
    assert.deepEqual(calls.find((call) => call.method === "nwinfo_manual_register")?.args, { m_mcc_mnc: "27202", m_rat: "12" });
  });

  it("takes an unlock that lists every band as an unlock, and says so only when it shows", async () => {
    const everyBand = { lte: "1,3,7,8,20,28,38,40,41", nr: "1,3,8,28,41,78" };
    const { client, netinfo } = zwrtRouter({ everyBand, bandDefaults: everyBand });
    netinfo["lte_band_lock"] = "1,3";
    netinfo["nr5g_sa_band_lock"] = "41";
    const first = newCheck();
    await client.withSession((s) => s.unlockAll(first));
    assert.deepEqual([first.readback, first.reason], ["match", null]);
    // Already open: reported defaults are still proof.
    const again = newCheck();
    await client.withSession((s) => s.unlockAll(again));
    assert.equal(again.readback, "match");
    const partial = zwrtRouter({ everyBand: { lte: "1,3", nr: "41,78" }, bandDefaults: everyBand });
    partial.netinfo["lte_band_lock"] = "1";
    partial.netinfo["nr5g_sa_band_lock"] = "41";
    const short = newCheck();
    await partial.client.withSession((s) => s.unlockAll(short));
    assert.equal(short.readback, "mismatch");
    const separate = zwrtRouter({ everyBand, bandDefaults: { ...everyBand, nsa: "41,78" } });
    separate.netinfo["nr5g_nsa_band_lock"] = "41";
    const nsa = newCheck();
    await separate.client.withSession((s) => s.unlockAll(nsa));
    assert.equal(nsa.readback, "mismatch");
    separate.netinfo["nr5g_nsa_band_lock"] = "41,78";
    await separate.client.withSession((s) => s.unlockAll(nsa));
    assert.equal(nsa.readback, "match");
    const unknown = zwrtRouter({ everyBand });
    unknown.netinfo["lte_band_lock"] = "1";
    const uncertain = newCheck();
    await unknown.client.withSession((s) => s.unlockAll(uncertain));
    assert.equal(uncertain.readback, "unknown");
    // A list that lost a band it had is not an unlock
    const stuck = zwrtRouter({ everyBand: { lte: "1", nr: "41" } });
    stuck.netinfo["lte_band_lock"] = "1,3";
    stuck.netinfo["nr5g_sa_band_lock"] = "41";
    const kept = newCheck();
    await stuck.client.withSession((s) => s.unlockAll(kept));
    assert.equal(kept.readback, "mismatch");
  });

  it("locks 5G bands the way the model's page does", async () => {
    const g5 = zwrtRouter({ model: "MC8520" });
    const check = newCheck();
    await g5.client.withSession((s) => s.setBandLock({ lte: [1, 3], nr: [41], networkMode: null }, check));
    assert.deepEqual(g5.calls.find((call) => call.method === "nwinfo_set_sa_bandlock")?.args, { nr5g_sa_band_lock: "41" });
    assert.ok(!methods(g5.calls).includes("nwinfo_set_nrbandlock"), "one write, not both");
    assert.equal(check.readback, "match");
    const u60 = zwrtRouter({ model: "MU5250" });
    await u60.client.withSession((s) => s.setBandLock({ lte: [1, 3], nr: [78], networkMode: null }, newCheck()));
    assert.deepEqual(u60.calls.find((call) => call.method === "nwinfo_set_nrbandlock")?.args, { nr5g_band: "78", nr5g_type: "0" });
    assert.ok(!methods(u60.calls).includes("nwinfo_set_sa_bandlock"));
  });

  it("uses the G5 APN form once with its password encrypted", async () => {
    const r = zwrtRouter({ apn: { mode: 0, profiles: [], camel: true } });
    const choice = { mode: "manual", apn: "example.apn", ipType: "ipv4", auth: "pap", username: "demo-user", password: "demo-pass" } as const;
    for (const method of ["addManuApn", "modifyManuApn"]) {
      const firstCall = r.calls.length;
      const check = newCheck();
      const key = await r.client.withSession(async (s) => {
        await cellularOf(s).setApn(choice, check, noWait);
        return r.state.key;
      });
      const writes = r.calls.slice(firstCall).filter((call) => /^(?:add|modify)/.test(call.method));
      assert.deepEqual(writes.map((call) => call.method), [method]);
      assert.ok(key);
      assert.equal(zwrtDecryptField(key, String(writes[0]?.args["password"])), choice.password);
      assert.equal(check.readback, "match");
    }
    const noKey = zwrtRouter({ apn: { mode: 0, profiles: [], camel: true }, encryption: false });
    await assert.rejects(noKey.client.withSession((s) => cellularOf(s).setApn(choice, newCheck(), noWait)));
    assert.ok(!noKey.calls.some((call) => /^(add|modify)/.test(call.method)));
  });

  it("names the access point the router chose, without its credentials, under either spelling of the calls", async () => {
    const auto = [{ profileId: "auto1", profilename: "Other", wanapn: "example.apn", pdpType: 1, pppAuthMode: 0, isEnable: false }, { profileId: "auto2", profilename: "Internet", wanapn: "internet", pdpType: 3, pppAuthMode: 1, username: "demo-user", password: "demo-pass", isEnable: true }];
    for (const camel of [true, false]) {
      const { client } = zwrtRouter({ apn: { mode: 0, profiles: [], auto, camel } });
      const state = await client.withSession((s) => cellularOf(s).read());
      assert.deepEqual(state?.apn, { mode: "auto", apn: "internet", ipType: "ipv4v6", auth: "pap", hasUsername: true });
      assert.ok(!JSON.stringify(state).includes("demo-"));
    }
    const silent = await zwrtRouter({ apn: { mode: 0, profiles: [] } }).client.withSession((s) => cellularOf(s).read());
    assert.deepEqual(silent?.apn, { mode: "auto", apn: null, ipType: null, auth: null, hasUsername: null });
  });

  it("uses the G5 Wi-Fi count for page boundaries and still checks the first page when it says zero (#45)", async () => {
    const wifi = Array.from({ length: 65 }, (_, i) => ({ mac_address: `02:00:5E:10:00:${i.toString(16).padStart(2, "0")}` }));
    const listed = async (counts: Record<string, unknown>) => {
      const { client, calls } = zwrtRouter({ hosts: { lan: [], wifi, counts } });
      const devices = await client.withSession(s => fullSession(s).hosts());
      const pages = calls.filter(c => c.method === "router_wireless_access_list").map(c => [c.args["start_id"], c.args["end_id"]]);
      return [devices?.length, pages];
    };
    assert.deepEqual(await listed({ wireless_num: "65" }), [65, [[1, 64], [65, 65]]]);
    assert.deepEqual(await listed({ wireless_num: 65, access_total_num: 250 }), [65, [[1, 64], [65, 65]]]);
    assert.deepEqual(await listed({ wireless_num: 0, access_total_num: 65 }), [65, [[1, 64], [65, 128]]]);
    assert.deepEqual(await listed({ wireless_num: -1 }), [64, [[1, 64]]]);
  });

  it("lists the connected devices, wired and Wi-Fi, as many pages as there are", async () => {
    const device = (n: number, extra: Record<string, unknown> = {}) => ({ mac_address: `02:00:5E:10:00:${n.toString(16).padStart(2, "0")}`, hostname: `device-${n}`, ip_address: `192.168.8.${n + 10}`, ipv6_address: "", ...extra });
    const wifi = Array.from({ length: 130 }, (_, i) => device(i, { interface_type: i % 2 === 0 ? "5G" : "2.4G", duration_time: 60 }));
    const { client, calls } = zwrtRouter({ hosts: { lan: [device(200, { interface_type: "Ethernet", duration_time: 13745, ipv6_address: "2001:db8::42" })], wifi } });
    const hosts = await client.withSession((s) => fullSession(s).hosts());
    assert.equal(hosts?.length, 131);
    assert.deepEqual(hosts?.[0], { mac: "02:00:5E:10:00:c8", name: "device-200", ipv4: "192.168.8.210", ipv6: ["2001:db8::42"], link: "lan", connectedSec: 13745, leaseSec: null, rssiDbm: null });
    assert.deepEqual([hosts?.[1]?.link, hosts?.[2]?.link, hosts?.[1]?.ipv6], ["wifi_5", "wifi_2_4", []]);
    assert.deepEqual(calls.filter((call) => call.method === "router_wireless_access_list").map((call) => call.args), [
      { start_id: 1, end_id: 64 },
      { start_id: 65, end_id: 128 },
      { start_id: 129, end_id: 192 },
    ]);
    const empty = zwrtRouter({ hosts: { lan: [], wifi: [] } });
    assert.deepEqual(await empty.client.withSession((s) => fullSession(s).hosts()), []);
    await assert.rejects(zwrtRouter().client.withSession((s) => fullSession(s).hosts()), SectionUnavailableError);
  });
});
