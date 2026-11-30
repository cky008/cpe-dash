import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseZwrtTelemetry } from "../src/drivers/zte/zwrt.ts";
import { zwrtScanRows } from "../src/drivers/zte/cellular.ts";
import { SectionUnavailableError } from "../src/cpe-domain.ts";
import { cellularOf, fullSession, newCheck, noWait } from "./helpers/driver-daemon.ts";
import { zwrtRouter } from "./helpers/zte-zwrt-router.ts";

/**
 * What the G5 series answers where it differs from the U60 Pro's way: as the G5 TS's own page and the
 * zte-cpe-rs project record it (docs/dev/sources.md). Mock routers only; placeholder cells and networks.
 */

const methods = (calls: Array<{ method: string }>): string[] => calls.map((call) => call.method);

describe("zte-zwrt on the G5 series", () => {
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
    const { client, netinfo } = zwrtRouter({ everyBand });
    netinfo["lte_band_lock"] = "1,3";
    netinfo["nr5g_sa_band_lock"] = "41";
    const first = newCheck();
    await client.withSession((s) => s.unlockAll(first));
    assert.deepEqual([first.readback, first.reason], ["match", null]);
    // Already open: the same lists again tell nothing either way
    const again = newCheck();
    await client.withSession((s) => s.unlockAll(again));
    assert.deepEqual([again.readback, again.reason], ["unknown", "unreadable"]);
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
