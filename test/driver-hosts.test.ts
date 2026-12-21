import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { SectionUnavailableError } from "../src/cpe-domain.ts";
import { parseDlinkHosts } from "../src/drivers/dlink/parts.ts";
import { parseDecoHosts } from "../src/drivers/tplink/deco.ts";
import { parseExAnswer } from "../src/drivers/tplink/frames.ts";
import { parseTplinkHosts, parseTplinkMeshClients, withTplinkStations } from "../src/drivers/tplink/parts.ts";
import { driverTopologySnapshot } from "../src/drivers/hosts.ts";
import type { DriverHost } from "../src/drivers/types.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { maskedNameKey } from "../src/host-name.ts";
import { buildYearReport } from "../src/year-report.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { LanRouterMock } from "./helpers/lan-router.ts";
import { OPENWRT_PASSWORD, openwrtRouter } from "./helpers/openwrt-router.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";
import { ZTE_PASSWORD, zteRouter } from "./helpers/zte-goform-router.ts";
import { mockConnection } from "./helpers/connection.ts";

/**
 * Connected devices on routers of driver families: the device lists their interfaces document, in the
 * HiLink stack's snapshot. Placeholder MACs and addresses only (RFC 7042, RFC 1918).
 */

const MAC_A = "02:00:5E:10:00:01";
const MAC_B = "00:00:5E:00:53:01";
const MAC_C = "00:00:5E:00:53:02";

function host(overrides: Partial<DriverHost>): DriverHost {
  return { mac: MAC_A, name: null, ipv4: null, ipv6: [], link: null, connectedSec: null, leaseSec: null, rssiDbm: null, ...overrides };
}

describe("driver hosts: the snapshot", () => {
  it("distinguishes hidden host names without adding their comparison keys to a snapshot", () => {
    const read = (name: string) => driverTopologySnapshot([host({ name })]).hosts[0]!;
    const first = read("NAS 192.168.1.20"), second = read("NAS 192.168.3.20");
    assert.equal(first.displayName, second.displayName);
    assert.ok(maskedNameKey(first));
    assert.notEqual(maskedNameKey(first), maskedNameKey(second));
    assert.equal(maskedNameKey(first), maskedNameKey(read("NAS 192.168.1.20")));
    assert.equal(maskedNameKey(read("Study")), undefined);
    assert.equal(JSON.stringify(first).includes(maskedNameKey(first)!), false);
    assert.equal(JSON.stringify(first).includes("192.168.1.20"), false);
  });

  for (const [source, parse] of Object.entries({
    deco: () => parseDecoHosts({ client_list: [
      { online: true }, { online: false, ip: "192.0.2.7" },
      { online: true, ip: "192.0.2.8" }, { online: true, mac: " ", ip: "192.0.2.9" }, { online: true, mac: MAC_A },
    ] }),
    tplink: () => parseTplinkHosts([
      { active: "1" }, { active: "0", IPAddress: "192.0.2.7" },
      { active: "1", IPAddress: "192.0.2.8" }, { active: "1", MACAddress: "", IPAddress: "192.0.2.9" },
      { active: "1", MACAddress: "", physAddress: MAC_A },
    ]),
    mesh: () => parseTplinkMeshClients([
      { active: "1" }, { active: "0", X_TP_IPAddress: "192.0.2.7" },
      { active: "1", X_TP_IPAddress: "192.0.2.8" }, { active: "1", MACAddress: MAC_A },
    ], [{ active: "1", MACAddress: "", IPAddress: "192.0.2.9" }]),
    dlink: () => parseDlinkHosts({ lan_clilist: [{}, { hname: "ghost", mac: "" }, { ip: "192.0.2.8" },
      { mac: " ", ip: "192.0.2.9" }, { mac: MAC_A }] }),
  })) {
    it(`counts confirmed ${source} clients with missing addresses without naming them or counting empty rows`, () => {
      const snap = driverTopologySnapshot(parse());
      assert.equal(snap.summary.totalActiveNodes, 3);
      assert.equal(snap.unidentifiedActive, 2);
      assert.deepEqual(snap.hosts.map(h => h.macAddress), [MAC_A]);
      const ring = new TimeSeriesRingBuffer();
      ring.journal.topology(snap);
      const now = snap.capturedAtMs;
      const stats = buildYearReport({ days: ring.journal.days(now), hours: [], now, policy: ring.policy, since: null, current: null }).devices;
      assert.deepEqual([stats?.peak, stats?.distinct, stats?.truncated], [3, 1, true]);
      assert.ok(!JSON.stringify([snap, stats]).includes("192.0.2."));
    });
  }

  for (const kind of ["MR hosts", "MR stations", "EX hosts", "EX mesh", "Deco", "D-Link"] as const) {
    it(`ignores empty ${kind} rows before counting the last real device`, () => {
      const row = (mac: string, ip: string) => ({
        active: "1", mac, MACAddress: mac, associatedDeviceMACAddress: mac, ip, X_TP_IPAddress: ip, IPAddress: ip,
      });
      const blank = row("00:00:00:00:00:00", "0.0.0.0");
      const last = row(MAC_A, "192.0.2.9");
      for (const live of [0, 255]) {
        const first = Array.from({ length: 256 }, (_, i) =>
          i < live ? row(`02:44:55:66:77:${i.toString(16).padStart(2, "0")}`, "192.0.2.5") : blank);
        const data = [...first, last];
        const rows = kind === "MR hosts" ? withTplinkStations(parseTplinkHosts(first), [last])
          : kind === "MR stations" ? withTplinkStations([], data)
          : kind === "EX hosts" ? parseTplinkHosts(parseExAnswer(JSON.stringify({ data })).result)
          : kind === "EX mesh" ? parseTplinkMeshClients(first, [last])
          : kind === "Deco" ? parseDecoHosts({ client_list: data.map(r => ({ ...r, online: true })) })
          : parseDlinkHosts({ "WiFi_2.4G_clilist": first, lan_clilist: [last] });
        const snap = driverTopologySnapshot(rows);
        assert.equal(snap.summary.totalActiveNodes, live + 1);
        assert.ok(snap.hosts.some(host => host.macAddress === MAC_A));
        const ring = new TimeSeriesRingBuffer();
        ring.journal.topology(snap);
        const now = snap.capturedAtMs;
        const stats = buildYearReport({ days: ring.journal.days(now), hours: [], now, policy: ring.policy, since: null, current: null }).devices;
        assert.equal(stats?.peak, live + 1);
      }
    });
  }

  it("distinguishes a repeated MR association from the same host listed in two tables", () => {
    const station = { associatedDeviceMACAddress: MAC_A };
    const repeated = { associatedDeviceMACAddress: MAC_A.toLowerCase().replace(/:/g, "-") };
    const hosts = parseTplinkHosts([{ MACAddress: MAC_A, active: "1" }]);
    assert.equal(withTplinkStations(hosts, [station])[0]?.ambiguousMac, undefined);
    for (const rows of [[], hosts]) {
      const result = withTplinkStations(rows, [station, repeated]);
      assert.equal(result.length, 1);
      assert.equal(result[0]?.ambiguousMac, true);
    }
    assert.equal(hosts[0]?.ambiguousMac, undefined);
  });

  for (const kind of ["MR hosts", "MR stations", "EX hosts", "EX mesh", "Deco", "D-Link"] as const) {
    it(`checks the MACs beyond the displayed ${kind} rows`, () => {
      const entry = (mac: string, ip: string) => ({
        mac, MACAddress: mac, associatedDeviceMACAddress: mac, ip, IPAddress: ip, X_TP_IPAddress: ip, active: "1",
      });
      const first = entry(MAC_A, "192.0.2.3");
      const last = entry(MAC_A.toLowerCase(), "192.0.2.4");
      const middle = Array.from({ length: 255 }, (_, index) =>
        entry(`02:44:55:66:77:${index.toString(16).padStart(2, "0")}`, "192.0.2.5"));
      for (const pair of [[first, last], [last, first]] as const) {
        const data = [pair[0], ...middle, pair[1]];
        const parsed = () => parseExAnswer(JSON.stringify({ data })).result;
        const hosts = kind === "MR hosts" ? parseTplinkHosts(data)
          : kind === "MR stations" ? withTplinkStations([], data)
          : kind === "EX hosts" ? parseTplinkHosts(parsed())
          : kind === "EX mesh" ? parseTplinkMeshClients(parsed(), null)
          : kind === "Deco" ? parseDecoHosts({ client_list: data.map(row => ({ ...row, online: true })) })
          : parseDlinkHosts({ lan_clilist: data });
        assert.equal(hosts.length, 256);
        assert.equal(driverTopologySnapshot(hosts).hosts[0]?.ambiguousMac, true);
        assert.equal(driverTopologySnapshot(hosts).hosts[1]?.ambiguousMac, undefined);
      }
    });
  }

  for (const wired of [false, true]) {
    it(`marks duplicate MACs within and across EasyMesh host tables (wired ${wired})`, () => {
      const first = { active: "1", MACAddress: MAC_A, X_TP_IPAddress: "192.0.2.8", X_TP_HostName: "Printer" };
      const next = { ...first, MACAddress: MAC_A.toLowerCase(), X_TP_IPAddress: "192.0.2.9", IPAddress: "192.0.2.9", X_TP_HostName: "Tablet" };
      const rows = parseTplinkMeshClients(wired ? [first] : [first, next], wired ? [next] : []);
      const snap = driverTopologySnapshot(rows);
      assert.equal(snap.hosts.length, 1);
      assert.equal(snap.hosts[0]?.displayName, "Printer");
      assert.equal(snap.hosts[0]?.ambiguousMac, true);
      assert.equal(driverTopologySnapshot(parseTplinkMeshClients([first, { ...next, active: "0" }], [])).hosts[0]?.ambiguousMac, undefined);
    });
  }

  it("writes each device once, with its link as the router names it and unknown when it names none", () => {
    const snap = driverTopologySnapshot([
      host({ mac: MAC_A.toLowerCase(), name: "laptop", ipv4: "192.168.0.20", link: "wifi_5", rssiDbm: -61.4 }),
      host({ mac: MAC_A, name: "the same device again", link: "lan" }),
      host({ mac: MAC_B, name: "nas", ipv4: "192.168.0.10", link: "lan", connectedSec: 3600 }),
      host({ mac: MAC_C, name: "phone\u0007\u0000", ipv6: ["2001:db8::42", "not an address"], leaseSec: 43170 }),
      host({ mac: "ff:ff:ff:ff:ff:ff", name: "broadcast" }),
      host({ mac: "garbage", name: "nothing" }),
    ]);
    assert.deepEqual(
      snap.hosts.map((h) => [h.macAddress, h.displayName, h.medium, h.frequency, h.interfaceType, h.ipv4Address, h.rssi]),
      [
        [MAC_A, "laptop", "WIFI_5G", "5GHz", "Wireless", "192.168.0.20", -61],
        [MAC_B, "nas", "LAN_OTHER", "", "Ethernet", "192.168.0.10", null],
        [MAC_C, "phone", "UNKNOWN", "", "", "", null],
      ]
    );
    assert.deepEqual(snap.hosts[2]?.ipv6Addresses, ["2001:db8::42"]);
    assert.deepEqual([snap.hosts[2]?.leaseTimeRemainingSec, snap.hosts[2]?.addressSource, snap.hosts[1]?.associatedTimeSec], [43170, "DHCP", 3600]);
    assert.deepEqual(snap.countsByMedium, { LAN_1000M: 0, LAN_100M: 0, LAN_OTHER: 1, WIFI_2_4G: 0, WIFI_5G: 1, WIFI_OTHER: 0, UNKNOWN: 1 });
    assert.deepEqual(snap.summary, { topLevelNodes: 3, totalActiveNodes: 3, meshChildNodes: 0, ethernetNodes: 1, wirelessNodes: 1 });
    // A reading that is not an RSSI is not shown as one
    assert.equal(driverTopologySnapshot([host({ link: "wifi", rssiDbm: 87 })]).hosts[0]?.rssi, null);
    assert.equal(driverTopologySnapshot([host({ link: "lan", rssiDbm: -50 })]).hosts[0]?.rssi, null, "a wired device has no RSSI");
  });
});

describe("zte-goform: connected devices", () => {
  for (const kind of ["missing", "mixed", "empty"] as const) {
    it(`retains online counts without inventing MACs when ZTE station identifiers are ${kind}`, async () => {
      const wifi: unknown[] = [{}];
      if (kind !== "empty") wifi.push({ hostname: "Unlisted", ip_addr: "192.168.0.22" });
      if (kind === "mixed") wifi.push({ hostname: "Listed", mac_addr: MAC_A, ip_addr: "192.168.0.23" });
      const { client } = zteRouter({ stations: { lan: [], wifi } });
      const snap = driverTopologySnapshot(await client.withSession(s => s.hosts!()) ?? []);
      const ring = new TimeSeriesRingBuffer();
      ring.journal.topology(snap);
      const now = snap.capturedAtMs;
      const stats = buildYearReport({ days: ring.journal.days(now), hours: [], now, policy: ring.policy, since: null, current: null }).devices;
      const count = kind === "mixed" ? 2 : kind === "missing" ? 1 : 0;
      assert.deepEqual([stats?.peak, stats?.average], [count, count]);
      assert.equal(stats?.distinct, kind === "missing" ? null : kind === "mixed" ? 1 : 0);
      assert.equal(stats?.truncated, kind !== "empty");
      assert.deepEqual(snap.hosts.map(h => h.macAddress), kind === "mixed" ? [MAC_A] : []);
      assert.equal(snap.summary.totalActiveNodes, count);
      assert.equal(snap.countsByMedium.WIFI_OTHER, count);
      assert.ok(!JSON.stringify([snap, stats]).includes("Unlisted"));
    });
  }

  it("lists the wired and the Wi-Fi devices the router's page lists", async () => {
    const { client } = zteRouter({
      stations: {
        lan: [{ connect_time: "86400", hostname: "nas", ip_addr: "192.168.0.10", mac_addr: MAC_B, mac_bind_flag: "1" }],
        wifi: [{ hostname: "laptop", ip_addr: "192.168.0.20", mac_addr: MAC_A }, "not a row"],
      },
    });
    const hosts = await client.withSession((s) => s.hosts!());
    assert.deepEqual(hosts?.map((h) => [h.mac, h.name, h.ipv4, h.link, h.connectedSec]), [
      [MAC_B, "nas", "192.168.0.10", "lan", 86400],
      [MAC_A, "laptop", "192.168.0.20", "wifi", null],
    ]);
  });

  it("says the list is not there when the firmware answers neither list", async () => {
    const { client } = zteRouter();
    await assert.rejects(client.withSession((s) => s.hosts!()), SectionUnavailableError);
  });

  it("feeds the console's device card through the daemon", async () => {
    const { mock } = zteRouter({ stations: { lan: [{ hostname: "nas", ip_addr: "192.168.0.10", mac_addr: MAC_B }] } });
    const dir = tempDir("fengsui-hosts-");
    const core = createFengSuiCore({
      connection: mockConnection({ password: ZTE_PASSWORD, fetchImpl: mock.fetchImpl }, { cpeUrl: "http://192.168.0.1", cpeUsername: "", requestTimeoutMs: 2000 }),
      stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "hosts_key" }),
      timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }),
      family: "zte-goform",
      pollIntervalMs: 600_000,
      neighborScanIntervalMs: 600_000,
    });
    core.monitor.init();
    try {
      assert.notEqual(core.scheduler.device.readState("topology").state, "unavailable");
      const snap = await core.monitor.refreshTopology({ ignoreCooldown: true });
      assert.deepEqual(snap?.hosts.map((h) => [h.macAddress, h.medium]), [[MAC_B, "LAN_OTHER"]]);
    } finally {
      await stopFengSuiCore(core);
      removeTempDir(dir);
    }
  });
});

describe("nradio: connected devices", () => {
  it("lists the clients the router's own client page lists, with their link", async () => {
    const mock = new LanRouterMock((req) => {
      if (req.method === "POST" && req.path === "/cgi-bin/luci") return { status: 302, headers: { location: "/cgi-bin/luci" }, setCookie: ["sysauth=0123456789abcdef0123456789abcdef; path=/cgi-bin/luci"] };
      if (req.path === "/cgi-bin/luci/nradio/system/overview") return { text: `<div>设备型号: C2000 MAX</div><script>a['token']='a8f5f167f44f4964e6c998dee827110c';</script>` };
      if (req.path === "/cgi-bin/luci/nradio/client/all_list") {
        return {
          json: {
            result: {
              client: [
                { mac: MAC_B, hostname: "nas", type: "wired", exsit: 1 },
                { mac: MAC_A, hostname: "laptop", type: "wireless", frequency: "5.8G", ssid: "placeholder", rssi: "-55", exsit: "1" },
                { mac: MAC_C, hostname: "phone", type: "wireless", frequency: "2.4G", rssi: "-70", exsit: 1 },
                { mac: "00:00:5E:00:53:09", hostname: "gone", type: "wired", exsit: 0 },
              ],
            },
          },
        };
      }
      if (req.path === "/cgi-bin/luci/nradio/logout") return { status: 302, headers: { location: "/" } };
      return { status: 404, text: "" };
    });
    const { DriverCpeClient } = await import("../src/drivers/client.ts");
    const { nradioProtocol } = await import("../src/drivers/nradio.ts");
    const client = new DriverCpeClient({ protocol: nradioProtocol, cpeUrl: "http://192.168.66.1", cpeUsername: "root", cpePassword: "test-password", fetchImpl: mock.fetchImpl, requestTimeoutMs: 2000 });
    const hosts = await client.withSession((s) => s.hosts!());
    assert.deepEqual(hosts?.map((h) => [h.mac, h.name, h.link, h.rssiDbm]), [
      [MAC_B, "nas", "lan", null],
      [MAC_A, "laptop", "wifi_5", -55],
      [MAC_C, "phone", "wifi_2_4", -70],
    ]);
  });
});

describe("openwrt: connected devices", () => {
  for (const duplicate of ["ipv4", "ipv6"] as const) {
    it(`keeps duplicate ${duplicate} leases ambiguous without rejecting normal dual-stack devices`, async () => {
      const rows = { dhcp_leases: [
        { macaddr: MAC_A, hostname: "Desk", ipaddr: "192.0.2.1" },
        { macaddr: MAC_B, hostname: "Printer", ipaddr: "192.0.2.2" },
      ], dhcp6_leases: [
        { macaddr: MAC_A, hostname: "Desk", ip6addr: "2001:db8::1" },
        { macaddr: MAC_B, hostname: "Printer", ip6addr: "2001:db8::2" },
      ] };
      if (duplicate === "ipv4") rows.dhcp_leases.push({ macaddr: MAC_A.toLowerCase(), hostname: "Other", ipaddr: "192.0.2.3" });
      else rows.dhcp6_leases.push({ macaddr: MAC_A.toLowerCase(), hostname: "Other", ip6addr: "2001:db8::3" });
      const { client } = openwrtRouter({ leases: rows });
      const snap = driverTopologySnapshot(await client.withSession(s => s.hosts!()) ?? [], "dhcp-leases");
      assert.equal(snap.hosts.length, 2);
      assert.equal(snap.hosts[0]?.ambiguousMac, true);
      assert.equal(snap.hosts[1]?.ambiguousMac, undefined);
      assert.deepEqual(snap.hosts[1]?.ipv6Addresses, ["2001:db8::2"]);
    });
  }

  it("lists LuCI's DHCP leases, the IPv6 ones folded in by MAC, with no link claimed", async () => {
    const { client } = openwrtRouter({
      leases: {
        dhcp_leases: [
          { expires: 43170, hostname: "laptop", macaddr: MAC_A.toLowerCase(), ipaddr: "192.168.1.20" },
          { expires: false, macaddr: MAC_B, ipaddr: "192.168.1.10" },
          { expires: 10, hostname: "no mac", ipaddr: "192.168.1.99" },
        ],
        dhcp6_leases: [
          { expires: 3600, hostname: "laptop", macaddr: MAC_A.toLowerCase(), ip6addr: "2001:db8::20", ip6addrs: ["2001:db8::20", "2001:db8::21"] },
          { expires: 3600, hostname: "v6only", macaddr: MAC_C, ip6addr: "2001:db8::30" },
        ],
      },
    });
    const hosts = await client.withSession((s) => s.hosts!());
    assert.deepEqual(hosts?.map((h) => [h.mac.toUpperCase(), h.name, h.ipv4, h.ipv6, h.leaseSec, h.link]), [
      [MAC_A, "laptop", "192.168.1.20", ["2001:db8::20", "2001:db8::21"], 43170, null],
      [MAC_B, null, "192.168.1.10", [], null, null],
      [MAC_C, "v6only", null, ["2001:db8::30"], null, null],
    ]);
  });

  it("distinguishes DHCP leases from confirmed connections even when the lease list is empty", async () => {
    for (const leases of [[], [{ macaddr: MAC_A, expires: 3600, ipaddr: "192.168.1.20" }]]) {
      const { mock } = openwrtRouter({ leases: { dhcp_leases: leases } });
      const dir = tempDir("fengsui-leases-");
      const timeseries = new TimeSeriesRingBuffer();
      const core = createFengSuiCore({
        connection: mockConnection({ password: OPENWRT_PASSWORD, fetchImpl: mock.fetchImpl }, { cpeUrl: "http://192.168.1.1", cpeUsername: "root", requestTimeoutMs: 2000 }),
        stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "hosts_key" }),
        timeseries, family: "openwrt", pollIntervalMs: 600_000, neighborScanIntervalMs: 60_000,
      });
      core.monitor.init();
      try {
        const snap = await core.monitor.refreshTopology({ ignoreCooldown: true });
        assert.ok(snap);
        assert.equal(snap.source, "dhcp-leases");
        assert.equal(snap.hosts.length, leases.length);
        assert.ok(snap.hosts.every(h => !h.active));
        assert.equal(snap.summary.totalActiveNodes, 0);
        assert.equal(timeseries.journal.days(snap.capturedAtMs)[0]?.devices, undefined);
      } finally {
        await stopFengSuiCore(core);
        removeTempDir(dir);
      }
    }
  });

  it("says the list is not there on a router without LuCI's lease list", async () => {
    const { client } = openwrtRouter();
    await assert.rejects(client.withSession((s) => s.hosts!()), SectionUnavailableError);
  });
});
