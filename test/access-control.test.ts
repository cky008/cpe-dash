import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { accessGuardFromHosts } from "../src/access-control.ts";
import { checkScheduledList } from "../src/access-schedule.ts";
import { redactAccessControl } from "../src/redact.ts";
import { newWriteCheck } from "../src/device-access.ts";
import { readDomainChange, readSipChange, readForwardChange, readIpChange } from "../src/network-rules.ts";
import { applySecurityRules } from "../src/drivers/huawei/security-rules.ts";
import { applyReservation, fetchLanSettings } from "../src/drivers/huawei/lan-settings.ts";
import { checkFirewallActivation, applyFirewallChange, applyTimeRuleChange, applyWifiAccessChange, fetchAccessControl } from "../src/drivers/huawei/access-control.ts";
import { parseTimeRules, parseWifiMacFilter } from "../src/protocols/hilink/access-control.ts";
import { HuaweiCpeClient, type EphemeralCpeSession } from "../src/protocols/hilink/client.ts";
import { CpeControlValidationError } from "../src/cpe-domain.ts";
import { fetchTerminalTopology } from "../src/drivers/huawei/requests.ts";
import { trailingNumber } from "../src/cpe-controls.ts";
import { type StrictFault, createStrictCpe } from "./helpers/strict-cpe.ts";

/** RFC 7042 documentation MACs and private test LANs (AGENTS.md 铁律二). */
const NAS = "00:00:5E:00:53:01";
const LAPTOP = "00:00:5E:00:53:02";
const PHONE = "00:00:5E:00:53:03";
const TABLET = "00:00:5E:00:53:04";
const HOSTS = JSON.stringify([
  { MACAddress: NAS, HostName: "nas", IPAddress: "192.168.8.10", Active: true, InterfaceType: "Ethernet", EthernetSpeed: 1000, IsLocalDevice: true },
  { MACAddress: LAPTOP, HostName: "laptop", IPAddress: "192.168.8.20", IPv6Address: "fe80::2;2001:db8::20", Active: true, InterfaceType: "Wireless", Frequency: "5GHz", rate: 1201 },
  { MACAddress: PHONE, HostName: "Kid's phone", IPAddress: "192.168.8.30", Active: true, InterfaceType: "Wireless", Frequency: "5GHz", rate: 866 },
  { MACAddress: TABLET, HostName: "tablet", IPAddress: "192.168.8.40", Active: true, InterfaceType: "Wireless", Frequency: "2.4GHz", rate: 72 },
]);

function setup(extraFault?: (path: string, method: string) => StrictFault | undefined, lan = false) {
  const cpe = createStrictCpe({
    lan,
    fault: (p, method) => extraFault?.(p, method) ?? (method === "GET" && p === "/api/system/HostInfo" ? { body: HOSTS } : undefined),
  });
  const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl: cpe.fetchImpl });
  const run = async <T>(fn: (session: EphemeralCpeSession) => Promise<T>): Promise<T> => {
    const outcome = await client.withSessionDetailed(fn);
    if (outcome.status !== "ok") throw new Error(`session ${outcome.status}`);
    return outcome.value;
  };
  const writes = (path: string): string[] => cpe.stats.writes.filter((w) => w.path === path).map((w) => w.body);
  return { cpe, run, writes };
}

describe("access-control: reading the router", () => {
  it("parses the captured Wi-Fi MAC filter and time rule formats, decoding Huawei-escaped names", () => {
    const ex =
      "<response><Ssids><Ssid><wifimacwhitelist></wifimacwhitelist><Index>0</Index><wifimacblacklist><wifihostname0>Kid&#x27;s phone</wifihostname0>" +
      `<WifiMacFilterMac0>${PHONE.toLowerCase()}</WifiMacFilterMac0><wifihostname2>tablet</wifihostname2><WifiMacFilterMac2>${TABLET}</WifiMacFilterMac2></wifimacblacklist></Ssid>` +
      "<Ssid><wifimacwhitelist></wifimacwhitelist><Index>6</Index><wifimacblacklist></wifimacblacklist></Ssid></Ssids><wifimacfilterstatus>2</wifimacfilterstatus><enable>1</enable></response>";
    const parsed = parseWifiMacFilter(ex, "<response><wifimaxmacfilternum>64</wifimaxmacfilternum></response>");
    assert.deepEqual(parsed.state, {
      enabled: true,
      policy: "deny",
      allowList: [],
      denyList: [
        { macAddress: PHONE, name: "Kid's phone" },
        { macAddress: TABLET, name: "tablet" },
      ],
      maxEntries: 64,
    });
    assert.deepEqual(parsed.slots, { allow: 0, deny: 3 }, "slot 1 is empty but slot 2 is used");
    assert.equal(parseWifiMacFilter("<response><Ssids></Ssids></response>", "").state.maxEntries, 10, "the router UI's default");

    const rules = parseTimeRules(
      "<response><TimeControlRules><TimeControlRule><ID>4</ID><Enable>1</Enable><TimeMode>1</TimeMode><WeekEnable>1111100</WeekEnable><StartTime>08:00</StartTime><EndTime>21:00</EndTime>" +
        `<DevicesMACs><DevicesMAC>${PHONE}</DevicesMAC></DevicesMACs><DevicesNames><DevicesName>Kid&#x27;s phone</DevicesName></DevicesNames></TimeControlRule></TimeControlRules><TimeRuleMaxNum>16</TimeRuleMaxNum></response>`
    );
    assert.deepEqual(rules, {
      supported: true,
      maxRules: 16,
      rules: [{ id: "4", enabled: true, devices: [{ macAddress: PHONE, name: "Kid's phone" }], weekMask: "1111100", startTime: "08:00", endTime: "21:00" }],
    });
    assert.deepEqual(parseTimeRules(""), { supported: false, maxRules: 0, rules: [] });
  });

  it("parses the H168-383's own time rule read-back: TR-069 rule IDs and a stray DevicesMAC outside DevicesMACs", () => {
    // Captured from the real router after a create (MAC replaced with a documentation address)
    const real =
      "<response><TimeRuleMaxNum>16</TimeRuleMaxNum><TimeControlRules><TimeControlRule><DevicesNames><DevicesName>phone</DevicesName></DevicesNames>" +
      `<ID>InternetGatewayDevice.X_FireWall.TimeRule.1.</ID><Enable>1</Enable><StartTime>03:00</StartTime><EndTime>04:00</EndTime><WeekEnable>1111111</WeekEnable><TimeMode>0</TimeMode>` +
      `<DevicesMACs><DevicesMAC>${PHONE}</DevicesMAC></DevicesMACs><DevicesMAC>${PHONE}</DevicesMAC></TimeControlRule></TimeControlRules></response>`;
    assert.deepEqual(parseTimeRules(real).rules, [
      { id: "InternetGatewayDevice.X_FireWall.TimeRule.1.", enabled: true, devices: [{ macAddress: PHONE, name: "phone" }], weekMask: "1111111", startTime: "03:00", endTime: "04:00" },
    ]);
  });

  it("distinguishes a missing native time rule endpoint from denied access or broken readings", async () => {
    for (const [fault, absent] of [[{ cpeError: "100002" }, true], [{ cpeError: "100003" }, false],
      [{ body: "<response></response>" }, false]] as const) {
      const { run } = setup(p => p === "/api/timerule/timerule" ? fault : undefined);
      const rules = (await run(s => fetchAccessControl(s))).timeRules;
      assert.equal(rules.supported, false);
      assert.equal(rules.knownAbsent === true, absent);
    }
  });

  it("fetches one snapshot of both features", async () => {
    const { run } = setup();
    const snap = await run((session) => fetchAccessControl(session));
    const { revision: wifiRevision, ...wifi } = snap.wifiMacFilter;
    const { revision: timeRevision, ...time } = snap.timeRules;
    assert.match(wifiRevision ?? "", /^[0-9a-f]{64}$/);
    assert.match(timeRevision ?? "", /^[0-9a-f]{64}$/);
    assert.notEqual(wifiRevision, timeRevision);
    assert.deepEqual(wifi, { enabled: false, policy: "deny", allowList: [], denyList: [], maxEntries: 64 });
    assert.deepEqual(time, { supported: true, maxRules: 16, rules: [] });
    assert.equal(typeof snap.capturedAtMs, "number");
  });

  it("protects a mapped IPv4 address with padded hex and a wireless device also reported as wired", async () => {
    const { run } = setup();
    const hosts = (await run((session) => fetchTerminalTopology(session))).hosts;
    const client = hosts.find(host => host.macAddress === LAPTOP)!;
    const wired = { ...hosts.find(host => host.macAddress === NAS)!, active: false, macAddress: LAPTOP, ipv4Address: "10.1.1.11", isLocalDevice: false };
    const wireless = { ...client, ipv4Address: wired.ipv4Address };
    for (const rows of [[wired, wireless], [wireless, wired]]) {
      const expected = [{ macAddress: LAPTOP, reason: "requester", wireless: true }];
      assert.deepEqual(accessGuardFromHosts(rows, "::ffff:0a01:010b").protectedDevices, expected);
      assert.deepEqual(accessGuardFromHosts(rows, wired.ipv4Address).protectedDevices, expected);
    }
    const local = [{ ...wired, isLocalDevice: true }, client];
    assert.deepEqual(accessGuardFromHosts(local, client.ipv4Address).protectedDevices,
      [{ macAddress: LAPTOP, reason: "daemon-host", wireless: true }]);
  });

  it("derives the protected devices from IsLocalDevice and the requester's address", async () => {
    const { run } = setup();
    const hosts = (await run((session) => fetchTerminalTopology(session))).hosts;
    assert.deepEqual(accessGuardFromHosts(hosts, "::ffff:192.168.8.20"), {
      protectedDevices: [
        { macAddress: NAS, reason: "daemon-host", wireless: false },
        { macAddress: LAPTOP, reason: "requester", wireless: true },
      ],
      onlineWifiMacs: [LAPTOP, PHONE, TABLET],
    });
    assert.deepEqual(accessGuardFromHosts(hosts, "2001:DB8::20").protectedDevices.map((d) => d.reason), ["daemon-host", "requester"]);
    // The same address written out in full, as a client or a router may: still the requester
    assert.deepEqual(accessGuardFromHosts(hosts, "2001:0db8:0000:0000:0000:0000:0000:0020").protectedDevices.map((d) => d.reason), ["daemon-host", "requester"]);
    const written = hosts.map((h) => (h.macAddress === LAPTOP ? { ...h, ipv6Addresses: ["2001:0DB8:0:0:0:0:0:20"] } : h));
    assert.deepEqual(accessGuardFromHosts(written, "2001:db8::20").protectedDevices.map((d) => d.reason), ["daemon-host", "requester"]);
    assert.deepEqual(accessGuardFromHosts(hosts, "100.64.0.7").protectedDevices.map((d) => d.reason), ["daemon-host"], "a Tailscale peer is not a LAN host");
  });
});

describe("guarding scheduled writes at the last router read", () => {
  const target = { layer: "wifi", macAddress: PHONE, policy: "deny" } as const;
  const wifi = "/api/wlan/multi-macfilter-settings";
  const ctx = { requesterIp: "192.168.8.20" };

  for (const duplicate of [false, true]) {
    it(`stops a Wi-Fi block on a new wired connection${duplicate ? " even with a second wireless record" : ""}`, async () => {
      let body = HOSTS;
      const { run, writes } = setup(p => p === "/api/system/HostInfo" ? { body } : undefined);
      const phone = { macAddress: PHONE, name: "Study" };
      const revision = (await run(s => fetchAccessControl(s))).wifiMacFilter.revision;
      const rows = JSON.parse(HOSTS) as { MACAddress: string; InterfaceType: string }[];
      const wired = { ...rows.find(h => h.MACAddress === PHONE)!, InterfaceType: "Ethernet" };
      body = JSON.stringify([...(duplicate ? rows : rows.filter(h => h.MACAddress !== PHONE)), wired]);
      await assert.rejects(run(s => applyWifiAccessChange(s, { kind: "block", ...phone, expectedMode: "off" },
        { ...ctx, expectedRevision: revision })), CpeControlValidationError);
      await assert.rejects(run(s => applyWifiAccessChange(s, { kind: "mode", mode: "deny", entries: [phone] }, ctx)), CpeControlValidationError);
      assert.equal(writes(wifi).length, 0);
      body = HOSTS;
      await run(s => applyWifiAccessChange(s, { kind: "mode", mode: "allow", entries: [phone, { macAddress: LAPTOP, name: "Owner" }] }, ctx));
      body = JSON.stringify([...rows, wired]);
      await assert.rejects(run(s => applyWifiAccessChange(s, { kind: "block", ...phone, expectedMode: "allow" }, ctx)), CpeControlValidationError);
      await run(s => applyWifiAccessChange(s, { kind: "entries", remove: [PHONE] }, ctx));
      await assert.rejects(run(s => applyWifiAccessChange(s, { kind: "entries", add: [phone] }, ctx)), CpeControlValidationError);
      assert.equal((await run(s => applyWifiAccessChange(s, { kind: "unblock", ...phone }, ctx))).verified, true);
      assert.equal(writes(wifi).length, 3);
    });
  }

  it("keeps a missing interface type out of Wi-Fi blocks while still protecting an unknown requester", async () => {
    const rows = JSON.parse(HOSTS) as { MACAddress: string; InterfaceType?: string; Frequency?: string }[];
    for (const host of rows.filter(h => h.MACAddress === PHONE || h.MACAddress === LAPTOP)) {
      delete host.InterfaceType;
      delete host.Frequency;
    }
    const { run, writes } = setup(p => p === "/api/system/HostInfo" ? { body: JSON.stringify(rows) } : undefined);
    const { countsByMedium, hosts } = await run(s => fetchTerminalTopology(s, { tolerant: true }));
    assert.equal(countsByMedium.UNKNOWN, 2);
    assert.equal(accessGuardFromHosts(hosts, ctx.requesterIp).protectedDevices.find(d => d.macAddress === LAPTOP)?.wireless, true);
    await assert.rejects(run(s => applyWifiAccessChange(s, { kind: "block", macAddress: PHONE, name: "Study", expectedMode: "off" }, ctx)), CpeControlValidationError);
    await assert.rejects(run(s => applyWifiAccessChange(s, { kind: "mode", mode: "allow", entries: [{ macAddress: TABLET, name: "Tablet" }] }, ctx)), CpeControlValidationError);
    assert.equal(writes(wifi).length, 0);
  });

  it("rejects manual Wi-Fi edits that would silently drop a malformed slot or an entire stored list", async () => {
    for (const body of [`<wifimacwhitelist><WifiMacFilterMac0>${LAPTOP}</WifiMacFilterMac0><WifiMacFilterMac1>broken</WifiMacFilterMac1><WifiMacFilterMac2>${PHONE}</WifiMacFilterMac2></wifimacwhitelist>`, ""]) {
      const { run, writes } = setup(p => p === "/api/wlan/multi-macfilter-settings-ex" ?
        { body: `<response><Ssids><Ssid><Index>0</Index>${body}</Ssid></Ssids><enable>1</enable><wifimacfilterstatus>1</wifimacfilterstatus></response>` } : undefined);
      await assert.rejects(run(s => applyWifiAccessChange(s, { kind: "unblock", macAddress: TABLET, expectedMode: "allow" }, ctx)), CpeControlValidationError);
      await assert.rejects(run(s => applyWifiAccessChange(s, { kind: "entries", add: [{ macAddress: TABLET, name: "Example" }] }, ctx)), CpeControlValidationError);
      assert.equal(writes(wifi).length, 0);
    }
  });

  it("does not mistake an incomplete native rule for permission to schedule or edit", async () => {
    const row = `<TimeControlRule><ID>1</ID><DevicesMACs><DevicesMAC>${PHONE}</DevicesMAC></DevicesMACs><StartTime>07:00</StartTime><EndTime>22:00</EndTime><WeekEnable>1111111</WeekEnable></TimeControlRule>`;
    for (const value of [row, row.replace("<ID>", "<Enable>0</Enable><Enable>1</Enable><ID>"), "<TimeControlRule/>", ""]) {
      const path = "/api/timerule/timerule";
      const table = value ? `<TimeControlRules>${value}</TimeControlRules>` : "";
      const { run, writes } = setup(p => p === path ? { body: `<response><TimeRuleMaxNum>16</TimeRuleMaxNum>${table}</response>` } : undefined);
      const snapshot = await run(s => fetchAccessControl(s));
      snapshot.wifiMacFilter.enabled = true;
      assert.throws(() => checkScheduledList(snapshot, { ...target, timing: { kind: "pause", minutes: 20 } }), /time rules/);
      await assert.rejects(run(s => applyTimeRuleChange(s, { kind: "delete", id: "1" }, ctx)), CpeControlValidationError);
      assert.equal(writes(path).length, 0);
    }
  });

  it("leaves an administrator's other windows alone when an enabled rule has no weekdays", async () => {
    const path = "/api/timerule/timerule";
    const row = (id: string, days: string, enabled: number) =>
      `<TimeControlRule><ID>${id}</ID><Enable>${enabled}</Enable><DevicesMACs><DevicesMAC>${NAS}</DevicesMAC></DevicesMACs><StartTime>07:00</StartTime><EndTime>20:00</EndTime><WeekEnable>${days}</WeekEnable></TimeControlRule>`;
    const table = (enabled: number) => `<response><TimeRuleMaxNum>16</TimeRuleMaxNum><TimeControlRules>${row("1", "1111111", 1)}${row("2", "0000000", enabled)}</TimeControlRules></response>`;
    assert.equal(parseTimeRules(table(0)).supported, true);
    const { run, writes } = setup((p, m) => p === path && m === "GET" ? { body: table(1) } : undefined);
    const rule = { macAddress: PHONE, name: "Study", weekMask: "1000000", startTime: "08:00", endTime: "09:00" };
    for (const change of [{ kind: "delete", id: "1" }, { kind: "update", id: "1", rule }] as const) {
      await assert.rejects(run(s => applyTimeRuleChange(s, change, ctx)), CpeControlValidationError);
      assert.equal(writes(path).length, 0);
    }
    assert.equal(parseTimeRules(table(1)).supported, false);
  });

  it("never treats equal start and end times as a full day of remaining access", async () => {
    const path = "/api/timerule/timerule";
    const row = (id: string, end: string, enabled: number) =>
      `<TimeControlRule><ID>${id}</ID><Enable>${enabled}</Enable><DevicesMACs><DevicesMAC>${NAS}</DevicesMAC></DevicesMACs><StartTime>07:00</StartTime><EndTime>${end}</EndTime><WeekEnable>1111111</WeekEnable></TimeControlRule>`;
    for (const end of ["7:00", "07:00"]) {
      const table = (enabled: number) => `<response><TimeRuleMaxNum>16</TimeRuleMaxNum><TimeControlRules>${row("1", "12:00", 1)}${row("2", end, enabled)}</TimeControlRules></response>`;
      assert.equal(parseTimeRules(table(0)).supported, true);
      const { run, writes } = setup((p, m) => p === path && m === "GET" ? { body: table(1) } : undefined);
      const rule = { macAddress: PHONE, name: "Study", weekMask: "1000000", startTime: "08:00", endTime: "09:00" };
      for (const change of [{ kind: "delete", id: "1" }, { kind: "update", id: "1", rule }] as const) {
        await assert.rejects(run(s => applyTimeRuleChange(s, change, ctx)), CpeControlValidationError);
        assert.equal(writes(path).length, 0);
      }
      assert.equal(parseTimeRules(table(1)).supported, false);
    }
  });

  it("recognizes unpadded router hours on read-back without changing the submitted time", async () => {
    let written = false;
    const { run, writes } = setup((p, m) => {
      if (p !== "/api/timerule/timerule") return undefined;
      if (m === "POST") written = true;
      else if (written) return { body: `<response><TimeRuleMaxNum>16</TimeRuleMaxNum><TimeControlRules><TimeControlRule><ID>1</ID><Enable>1</Enable><WeekEnable>1000000</WeekEnable><StartTime>7:00</StartTime><EndTime>8:00</EndTime><DevicesMACs><DevicesMAC>${PHONE}</DevicesMAC></DevicesMACs><DevicesNames><DevicesName>Lab</DevicesName></DevicesNames></TimeControlRule></TimeControlRules></response>` };
      return undefined;
    });
    const res = await run(s => applyTimeRuleChange(s, { kind: "create", rule: { macAddress: PHONE, name: "Lab", weekMask: "1000000", startTime: "07:00", endTime: "08:00" } }, ctx, newWriteCheck()));
    assert.equal(res.verified, true);
    assert.deepEqual(res.rules.map(r => [r.startTime, r.endTime]), [["07:00", "08:00"]]);
    assert.match(writes("/api/timerule/timerule")[0]!, /<StartTime>07:00/);
  });

  for (const action of ["create", "delete", "update"] as const) {
    it(`verifies every native rule after ${action}, including the effective week and the untouched devices`, async () => {
      const row = (id: string, mac: string, start = "07:00", mode = "1") =>
        `<TimeControlRule><ID>${id}</ID><Enable>1</Enable><TimeMode>${mode}</TimeMode><WeekEnable>1111100</WeekEnable><StartTime>${start}</StartTime><EndTime>20:00</EndTime><DevicesMACs><DevicesMAC>${mac}</DevicesMAC></DevicesMACs></TimeControlRule>`;
      const kept = row("2", TABLET);
      const old = action === "create" ? "" : row("1", PHONE);
      const input = { name: "", macAddress: PHONE, weekMask: "1111100", startTime: "08:00", endTime: "20:00" };
      for (const result of ["lost", "changed", "extra", "mode", "reordered"]) {
        let written = false;
        const { run } = setup((path, method) => {
          if (path !== "/api/timerule/timerule") return;
          if (method === "POST") { written = true; return { body: "<response>OK</response>" }; }
          const target = action === "delete" ? "" : row("1", PHONE, "08:00");
          const rest = result === "lost" ? "" : result === "changed" ? row("2", TABLET, "06:00") :
            result === "mode" ? row("2", TABLET, "07:00", "0") : result === "extra" ? kept + row("3", LAPTOP) : kept;
          const rows = written ? rest + target : old + kept;
          return { body: `<response><TimeRuleMaxNum>16</TimeRuleMaxNum><TimeControlRules>${rows}</TimeControlRules></response>` };
        });
        const check = newWriteCheck();
        const response = await run(s => applyTimeRuleChange(s, action === "create" ? { kind: action, rule: input } :
          action === "delete" ? { kind: action, id: "1" } : { kind: action, id: "1", rule: input }, ctx, check));
        assert.equal(response.verified, result === "reordered", result);
        assert.equal(check.readback, result === "reordered" ? "match" : "mismatch", result);
        assert.equal(check.endpoints.length, 1);
      }
    });
  }

  it("requires a complete native table before confirming a deletion", async () => {
    let posts = 0;
    const { run } = setup((p, m) => {
      if (p === "/api/timerule/timerule" && m === "POST") posts++;
      else if (p === "/api/timerule/timerule" && posts === 2) return { body: "<response><TimeRuleMaxNum>16</TimeRuleMaxNum></response>" };
      return undefined;
    });
    const create = await run(s => applyTimeRuleChange(s, { kind: "create", rule: { macAddress: PHONE, name: "Lab", weekMask: "1000000", startTime: "07:00", endTime: "08:00" } }, ctx, newWriteCheck()));
    assert.equal(create.verified, true);
    const removed = await run(s => applyTimeRuleChange(s, { kind: "delete", id: create.rules[0]!.id }, ctx, newWriteCheck()));
    assert.equal(removed.verified, false);
  });

  it("cannot treat a partial Wi-Fi response as an empty list in an unattended edit", async () => {
    for (const body of ["", "<wifimacblacklist><WifiMacFilterMac0>broken</WifiMacFilterMac0></wifimacblacklist>",
      "<wifimacblacklist><WifiMacFilterMac0>02:00:5E:10:00:01</WifiMacFilterMac0><extension/></wifimacblacklist>"]) {
      const { run, writes } = setup(p => p === "/api/wlan/multi-macfilter-settings-ex" ?
        { body: `<response><Ssids><Ssid><Index>0</Index>${body}</Ssid></Ssids><enable>1</enable><wifimacfilterstatus>2</wifimacfilterstatus></response>` } : undefined);
      const schedule = { target, expected: { blocked: false, name: "" }, checkBeforeSend: () => {}, prepare: async () => undefined };
      await assert.rejects(run(s => applyWifiAccessChange(s, { kind: "block", macAddress: PHONE, name: "Example" }, { ...ctx, schedule })), CpeControlValidationError);
      assert.equal(writes(wifi).length, 0);
    }
  });

  for (const layer of ["wifi", "firewall"] as const) {
    it(`checks the ${layer} schedule again inside the final POST before sending`, async () => {
      const { run, writes, cpe } = setup();
      cpe.router.firewall.macFilter = 1;
      if (layer === "wifi") await run(s => applyWifiAccessChange(s, { kind: "block", macAddress: PHONE, name: "Example" }, ctx));
      const path = layer === "wifi" ? wifi : "/api/security/mac-filter";
      const before = writes(path).length;
      let posting = false;
      const schedule = {
        target: { ...target, layer }, expected: layer === "wifi" ? { blocked: true, name: "Example" } : { blocked: false, name: "" },
        prepare: async () => {},
        checkBeforeSend: () => { if (posting) throw new Error("window closed"); },
      };
      await assert.rejects(run(async s => {
        const post = s.postXml.bind(s);
        s.postXml = async (...args) => { posting = true; return await post(...args); };
        if (layer === "wifi") await applyWifiAccessChange(s, { kind: "unblock", macAddress: PHONE }, { ...ctx, schedule });
        else await applyFirewallChange(s, { kind: "block", macAddress: PHONE, name: "" }, { ...ctx, schedule }, newWriteCheck());
      }), /window closed/);
      assert.equal(writes(path).length, before);
    });
  }

  it("never enables a filter and checks a Wi-Fi label before removing the exact row", async () => {
    const { run, writes } = setup();
    let prepared = 0;
    const schedule = { target, expected: { blocked: true, name: "Original" }, checkBeforeSend: () => {}, prepare: async () => { prepared++; } };
    const restore = () => run(s => applyWifiAccessChange(s, { kind: "unblock", macAddress: PHONE }, { ...ctx, schedule }));
    await assert.rejects(restore, CpeControlValidationError);
    await run(s => applyWifiAccessChange(s, { kind: "block", macAddress: PHONE, name: "New" }, ctx));
    await assert.rejects(restore, CpeControlValidationError);
    assert.equal(prepared, 0);
    assert.equal(writes(wifi).length, 1);
    schedule.expected.name = "New";
    const result = await restore();
    assert.equal(result.verified, true);
    assert.equal(prepared, 1);
    assert.equal(writes(wifi).length, 2);
  });

  it("never trusts ambiguous, nested or incomplete switches for a scheduled firewall edit", async () => {
    const main = "<FirewallMainSwitch>1</FirewallMainSwitch>";
    const filter = "<firewallmacfilterswitch>1</firewallmacfilterswitch>";
    const schedule = { target: { ...target, layer: "firewall" as const }, expected: { blocked: false, name: "" }, checkBeforeSend: () => {}, prepare: async () => {} };
    for (const fields of [main + main + filter, main + filter + filter, `<extra>${main}</extra>${filter}`, main + filter + "<extra>"]) {
      const { run, writes } = setup(p => p === "/api/security/firewall-switch" ? { body: `<response>${fields}</response>` } : undefined);
      const table = (await run(s => fetchAccessControl(s, true))).firewallMacFilter;
      assert.ok(table);
      assert.equal(table.mainSwitch && table.macFilterSwitch, null);
      await assert.rejects(run(s => applyFirewallChange(s, { kind: "block", macAddress: PHONE, name: "" }, { ...ctx, schedule }, newWriteCheck())), CpeControlValidationError);
      assert.equal(writes("/api/security/mac-filter").length, 0);
    }
  });

  it("refuses a dormant firewall, a different row or a failed durable reservation before POST", async () => {
    const { cpe, run, writes } = setup();
    let prepared = 0;
    const schedule = { target: { ...target, layer: "firewall" as const }, expected: { blocked: false, name: "" },
      checkBeforeSend: () => {}, prepare: async () => { prepared++; throw new Error("storage"); } };
    const apply = (macAddress: string) => run(s => applyFirewallChange(s, { kind: "block", macAddress, name: "" }, { ...ctx, schedule }, newWriteCheck()));
    await assert.rejects(apply(PHONE), CpeControlValidationError);
    cpe.router.firewall.macFilter = 1;
    await assert.rejects(apply(TABLET), CpeControlValidationError);
    assert.equal(prepared, 0);
    await assert.rejects(apply(PHONE), /storage/);
    assert.equal(prepared, 1);
    assert.equal(writes("/api/security/mac-filter").length, 0);
  });

  for (const policy of ["deny", "allow"] as const) {
    it(`allows only a verified Wi-Fi ${policy} restoration after a last-moment change to wired access`, async () => {
      let body = HOSTS;
      const { run, writes } = setup(p => p === "/api/system/HostInfo" ? { body } : undefined);
      const phone = { macAddress: PHONE, name: "Study" };
      const entries = policy === "deny" ? [{ macAddress: TABLET, name: "Other" }] : [{ macAddress: LAPTOP, name: "Owner" }, phone];
      await run(s => applyWifiAccessChange(s, { kind: "mode", mode: policy, entries }, ctx));
      body = HOSTS.replace('"IPAddress":"192.168.8.30","Active":true,"InterfaceType":"Wireless"', '"IPAddress":"192.168.8.30","Active":true,"InterfaceType":"Ethernet"');
      assert.notEqual(body, HOSTS);
      let reserved = 0;
      const apply = (restoring: boolean, originalRequesterIp: string) => run(s =>
        applyWifiAccessChange(s, { kind: "block", ...phone }, { ...ctx, schedule: {
          target: { ...target, policy }, restoring, originalRequesterIp,
          expected: { blocked: false, name: policy === "allow" ? "Study" : "" },
          prepare: async () => { reserved++; }, checkBeforeSend: () => {},
        } }));
      await assert.rejects(apply(false, ctx.requesterIp), CpeControlValidationError);
      await assert.rejects(apply(true, "192.168.8.30"), CpeControlValidationError);
      assert.equal(reserved, 0);
      assert.equal((await apply(true, ctx.requesterIp)).verified, true);
      assert.equal(reserved, 1);
      assert.equal(writes(wifi).length, 2);
    });
  }

  it("still protects the original browser when a different one asks to end a grant", async () => {
    const { run, writes, cpe } = setup();
    cpe.router.firewall.macFilter = 1;
    const schedule = { target: { ...target, layer: "firewall" as const }, expected: { blocked: false, name: "" },
      originalRequesterIp: "192.168.8.30", checkBeforeSend: () => {}, prepare: async () => undefined };
    await assert.rejects(run(s => applyFirewallChange(s, { kind: "block", macAddress: PHONE, name: "" }, { ...ctx, schedule }, newWriteCheck())), CpeControlValidationError);
    assert.deepEqual(writes("/api/security/mac-filter"), []);
  });

  it("refuses narrowing access when any identified peer or local host lacks a usable MAC", async () => {
    for (const [body, requesterIp] of [
      [HOSTS.replace(LAPTOP, ""), "::ffff:192.168.8.20"],
      [HOSTS.replace(LAPTOP, "00:00:00:00:00:00"), "2001:0db8::20"],
      [HOSTS.replace(LAPTOP, "").replace('"laptop"', '"laptop","IsLocalDevice":true'), "100.64.0.7"],
    ] as const) {
      const { run, writes, cpe } = setup(p => p === "/api/system/HostInfo" ? { body } : undefined);
      cpe.router.firewall.macFilter = 1;
      const peer = { requesterIp };
      await assert.rejects(run(s => applyWifiAccessChange(s, { kind: "mode", mode: "allow", entries: [{ macAddress: PHONE, name: "p" }] }, peer)), CpeControlValidationError);
      await assert.rejects(run(s => applyFirewallChange(s, { kind: "mode", mode: "allow", entries: [{ macAddress: NAS, name: "n" }] }, peer, newWriteCheck())), CpeControlValidationError);
      await assert.rejects(run(s => checkFirewallActivation(s, peer, { mainSwitch: true, macFilterSwitch: false }, true)), CpeControlValidationError);
      await assert.rejects(run(s => applyTimeRuleChange(s, { kind: "create", rule: { macAddress: PHONE, name: "p", weekMask: "1111111", startTime: "07:00", endTime: "21:00" } }, peer)), CpeControlValidationError);
      assert.equal(writes(wifi).length + writes("/api/security/mac-filter").length + writes("/api/timerule/timerule").length, 0);
    }
  });

  it("protects an unresolved original schedule owner and still permits direct restoration", async () => {
    const { run, writes, cpe } = setup(p => p === "/api/system/HostInfo" ? { body: HOSTS.replace(LAPTOP, "") } : undefined);
    cpe.router.firewall.macFilter = 1;
    const schedule = { target: { ...target, layer: "firewall" as const }, expected: { blocked: false, name: "" },
      originalRequesterIp: ctx.requesterIp, checkBeforeSend: () => {}, prepare: async () => undefined };
    const proxy = { requesterIp: "100.64.0.7" };
    const block = { kind: "block", macAddress: PHONE, name: "" } as const;
    await assert.rejects(run(s => applyFirewallChange(s, block, { ...proxy, schedule }, newWriteCheck())), CpeControlValidationError);
    assert.equal(writes("/api/security/mac-filter").length, 0);
    await run(s => applyFirewallChange(s, block, proxy, newWriteCheck()));
    assert.ok((await run(s => applyFirewallChange(s, { kind: "unblock", macAddress: PHONE }, ctx, newWriteCheck()))).verified);
  });

  it("never treats an unreadable Wi-Fi allow list as blocking every device", async () => {
    const { run } = setup(p => p === "/api/wlan/multi-macfilter-settings-ex" ?
      { body: "<response><Ssids><Ssid><Index>0</Index></Ssid></Ssids><enable>1</enable><wifimacfilterstatus>1</wifimacfilterstatus></response>" } : undefined);
    const ac = await run(s => fetchAccessControl(s, true));
    assert.equal(ac.wifiUnavailable, true);
    assert.equal(ac.firewallMacFilter?.policy, "deny");
    assert.ok(ac.timeRules.supported);
  });

  it("protects every host matching the daemon flag or requester address, even with ambiguous DHCP records", async () => {
    const { run } = setup();
    const hosts = (await run(s => fetchTerminalTopology(s))).hosts;
    const ambiguous = hosts.map(h => ({ ...h, isLocalDevice: h.isLocalDevice || h.macAddress === TABLET,
      ipv4Address: h.macAddress === PHONE ? "192.168.8.20" : h.ipv4Address }));
    const guarded = accessGuardFromHosts(ambiguous, ctx.requesterIp);
    assert.deepEqual(new Set(guarded.protectedDevices.map(d => d.macAddress)), new Set([NAS, LAPTOP, PHONE, TABLET]));
  });
});

describe("access-control: Wi-Fi MAC filter writes", () => {
  it("blocks and unblocks a device with the payloads the router UI sends, and the router enforces them", async () => {
    const { cpe, run, writes } = setup();
    const blocked = await run((session) => applyWifiAccessChange(session, { kind: "block", macAddress: PHONE, name: "Kid's phone" }, { requesterIp: "192.168.8.20" }));
    assert.equal(
      writes("/api/wlan/multi-macfilter-settings")[0],
      `<?xml version="1.0" encoding="UTF-8"?><request><Ssids><Ssid><WifiMacFilterStatus>2</WifiMacFilterStatus><Index>0</Index><WifiMacFilterMac0>${PHONE}</WifiMacFilterMac0><wifihostname0>Kid&#39;s phone</wifihostname0></Ssid></Ssids></request>`
    );
    assert.deepEqual(blocked.wifiMacFilter.denyList, [{ macAddress: PHONE, name: "Kid's phone" }]);
    assert.equal(blocked.wifiMacFilter.enabled, true);
    assert.equal(cpe.isWifiBlocked(PHONE), true);

    const restored = await run((session) => applyWifiAccessChange(session, { kind: "unblock", macAddress: PHONE }, { requesterIp: null }));
    assert.match(writes("/api/wlan/multi-macfilter-settings")[1] ?? "", /<WifiMacFilterStatus>2<\/WifiMacFilterStatus><Index>0<\/Index><WifiMacFilterMac0><\/WifiMacFilterMac0><wifihostname0><\/wifihostname0>/);
    assert.deepEqual(restored.wifiMacFilter.denyList, []);
    assert.equal(cpe.isWifiBlocked(PHONE), false);

    const again = await run((session) => applyWifiAccessChange(session, { kind: "unblock", macAddress: PHONE }, { requesterIp: null }));
    assert.equal(again.plan.write, null);
    assert.equal(writes("/api/wlan/multi-macfilter-settings").length, 2, "nothing to write, nothing written");
  });

  for (const policy of ["deny", "allow"] as const) {
    it(`preserves labels of untouched entries across ${policy} list edits and reads them back`, async () => {
      const { run, cpe } = setup();
      const filter = cpe.router.macFilter;
      filter.enable = "1";
      filter.status = policy === "deny" ? "2" : "1";
      const entries = filter.ssids[0]![policy];
      const label = "  Example  label ";
      entries.push([TABLET, label]);
      const ctx = { requesterIp: null };
      const kind = policy === "deny" ? "block" : "unblock";
      const result = await run(s => applyWifiAccessChange(s, { kind, macAddress: PHONE, name: "  Study   phone " }, ctx));
      assert.equal(result.verified, true);
      assert.deepEqual(entries, [[TABLET, label], [PHONE, "Study phone"]]);
      await run(s => applyWifiAccessChange(s, { kind: "entries", add: [{ macAddress: LAPTOP, name: "  New  label" }] }, ctx));
      assert.deepEqual(entries[0], [TABLET, label]);
      assert.deepEqual(entries[2], [LAPTOP, "New label"]);
      await run(s => applyWifiAccessChange(s, { kind: "mode", mode: policy }, ctx));
      assert.deepEqual(entries[0], [TABLET, label]);
    });
  }

  it("refuses an unsafe stored label and flags a changed label on read-back", async () => {
    let written = false;
    const { run, cpe, writes } = setup((p, m) => {
      if (p === "/api/wlan/multi-macfilter-settings" && m === "POST") written = true;
      if (p === "/api/wlan/multi-macfilter-settings-ex" && written) {
        return { body: `<response><Ssids><Ssid><Index>0</Index><wifimacblacklist><WifiMacFilterMac0>${TABLET}</WifiMacFilterMac0><wifihostname0>Changed</wifihostname0><WifiMacFilterMac1>${PHONE}</WifiMacFilterMac1><wifihostname1>Phone</wifihostname1></wifimacblacklist></Ssid></Ssids><enable>1</enable><wifimacfilterstatus>2</wifimacfilterstatus></response>` };
      }
      return undefined;
    });
    const deny = cpe.router.macFilter.ssids[0]!.deny;
    deny.push([TABLET, "Broken&#0;label"]);
    const block = () => run(s => applyWifiAccessChange(s, { kind: "block", macAddress: PHONE, name: "Phone" }, { requesterIp: null }, newWriteCheck()));
    await assert.rejects(block(), CpeControlValidationError);
    assert.equal(written, false);
    deny[0] = [TABLET, "Original"];
    assert.equal((await block()).verified, false);
    assert.equal(writes("/api/wlan/multi-macfilter-settings").length, 1);
  });

  it("clears every slot a shorter list no longer uses", async () => {
    const { run, writes } = setup();
    await run((session) => applyWifiAccessChange(session, { kind: "mode", mode: "deny", entries: [{ macAddress: PHONE, name: "p" }, { macAddress: TABLET, name: "t" }] }, { requesterIp: null }));
    const after = await run((session) => applyWifiAccessChange(session, { kind: "entries", remove: [PHONE] }, { requesterIp: null }));
    assert.match(writes("/api/wlan/multi-macfilter-settings")[1] ?? "", new RegExp(`<WifiMacFilterMac0>${TABLET}</WifiMacFilterMac0><wifihostname0>t</wifihostname0><WifiMacFilterMac1></WifiMacFilterMac1><wifihostname1></wifihostname1>`));
    assert.deepEqual(after.wifiMacFilter.denyList, [{ macAddress: TABLET, name: "t" }]);
  });

  it("refuses to cut off the daemon's host or the requesting device before writing anything", async () => {
    const { run, writes } = setup();
    for (const [mac, ip] of [[NAS, null], [LAPTOP, "192.168.8.20"]] as const) {
      await assert.rejects(
        () => run((session) => applyWifiAccessChange(session, { kind: "block", macAddress: mac, name: "x" }, { requesterIp: ip })),
        (err: unknown) => err instanceof CpeControlValidationError && /cannot be cut off/.test(err.message)
      );
    }
    await assert.rejects(
      () => run((session) => applyWifiAccessChange(session, { kind: "mode", mode: "allow", entries: [{ macAddress: PHONE, name: "p" }] }, { requesterIp: "192.168.8.20" })),
      CpeControlValidationError
    );
    assert.equal(writes("/api/wlan/multi-macfilter-settings").length, 0);

    const allowed = await run((session) =>
      applyWifiAccessChange(session, { kind: "mode", mode: "allow", entries: [{ macAddress: LAPTOP, name: "l" }, { macAddress: PHONE, name: "p" }] }, { requesterIp: "192.168.8.20" })
    );
    assert.deepEqual(allowed.plan.alsoBlocked, [TABLET]);
    assert.equal(allowed.wifiMacFilter.policy, "allow");
  });

  it("fails closed when the host list cannot show which machine runs FengSui, but still lets devices back on", async () => {
    let hostInfo = HOSTS;
    const { cpe, run, writes } = setup((p, method) => (method === "GET" && p === "/api/system/HostInfo" ? { body: hostInfo } : undefined));
    await run((session) => applyWifiAccessChange(session, { kind: "block", macAddress: PHONE, name: "p" }, { requesterIp: null }));
    await run((session) =>
      applyTimeRuleChange(session, { kind: "create", rule: { macAddress: TABLET, name: "t", weekMask: "1111111", startTime: "07:00", endTime: "21:00" } }, { requesterIp: null })
    );
    const wifiWrites = writes("/api/wlan/multi-macfilter-settings").length;
    const ruleWrites = writes("/api/timerule/timerule").length;

    const unmarked = JSON.stringify((JSON.parse(HOSTS) as Array<Record<string, unknown>>).map((h) => ({ ...h, IsLocalDevice: false })));
    // Marked, but with no MAC to protect: as good as unmarked
    const macless = (mac: string): string =>
      JSON.stringify((JSON.parse(HOSTS) as Array<Record<string, unknown>>).map((h) => (h["IsLocalDevice"] === true ? { ...h, MACAddress: mac } : h)));
    for (const body of ['[{"MACAddress":"00:00:5E:00:53:01","IsLocalDevice":true', "[]", unmarked, macless(""), macless("not-a-mac")]) {
      hostInfo = body;
      const refused = (err: unknown): boolean => err instanceof CpeControlValidationError && /machine running FengSui/.test(err.message);
      await assert.rejects(() => run((session) => applyWifiAccessChange(session, { kind: "block", macAddress: TABLET, name: "t" }, { requesterIp: null })), refused);
      await assert.rejects(
        () => run((session) => applyWifiAccessChange(session, { kind: "mode", mode: "allow", entries: [{ macAddress: LAPTOP, name: "l" }] }, { requesterIp: null })),
        refused
      );
      await assert.rejects(
        () =>
          run((session) =>
            applyTimeRuleChange(session, { kind: "create", rule: { macAddress: LAPTOP, name: "l", weekMask: "1111111", startTime: "07:00", endTime: "21:00" } }, { requesterIp: null })
          ),
        refused
      );
    }
    assert.equal(writes("/api/wlan/multi-macfilter-settings").length, wifiWrites, "nothing that can cut a device off was written");
    assert.equal(writes("/api/timerule/timerule").length, ruleWrites);

    // Restoring access cannot cut anyone off, so it never depends on the guard
    await run((session) => applyWifiAccessChange(session, { kind: "unblock", macAddress: PHONE }, { requesterIp: null }));
    assert.equal(cpe.isWifiBlocked(PHONE), false);
    const ruleId = cpe.router.timeRules.rules[0]?.ID ?? "";
    await run((session) => applyTimeRuleChange(session, { kind: "delete", id: ruleId }, { requesterIp: null }));
    assert.equal(cpe.router.timeRules.rules.length, 0);
  });

  it("fails loudly when the router acknowledges a write it did not apply", async () => {
    const { run } = setup((p, method) =>
      method === "POST" && p === "/api/wlan/multi-macfilter-settings" ? { body: "<response>OK</response>" } : undefined
    );
    await assert.rejects(
      () => run((session) => applyWifiAccessChange(session, { kind: "block", macAddress: PHONE, name: "p" }, { requesterIp: null })),
      /did not apply/
    );
  });
});

describe("access-control: internet time rules", () => {
  it("guards the original device before a time rule is removed or transferred", async () => {
    let hostInfo = HOSTS;
    const { run, writes } = setup((p, method) => p === "/api/system/HostInfo" && method === "GET" ? { body: hostInfo } : undefined);
    const morning = { macAddress: PHONE, name: "Phone", weekMask: "1111111", startTime: "07:00", endTime: "12:00" };
    const first = await run(s => applyTimeRuleChange(s, { kind: "create", rule: morning }, { requesterIp: null }));
    const second = await run(s => applyTimeRuleChange(s, { kind: "create", rule: { ...morning, startTime: "18:00", endTime: "21:00" } }, { requesterIp: null }));
    const id = first.rules[0]!.id;
    const requesterIp = "192.168.8.30";
    const remove = { kind: "delete", id } as const;
    await assert.rejects(run(s => applyTimeRuleChange(s, remove, { requesterIp })), /device sending this request/);
    await assert.rejects(run(s => applyTimeRuleChange(s, { kind: "update", id, rule: { ...morning, macAddress: TABLET } }, { requesterIp })), /device sending this request/);
    hostInfo = HOSTS.replace(PHONE, "");
    await assert.rejects(run(s => applyTimeRuleChange(s, remove, { requesterIp })), CpeControlValidationError);
    hostInfo = "[]";
    await assert.rejects(run(s => applyTimeRuleChange(s, remove, { requesterIp: null })), /machine running FengSui/);
    assert.equal(writes("/api/timerule/timerule").length, 2);
    hostInfo = HOSTS;
    await run(s => applyTimeRuleChange(s, remove, { requesterIp: null }));
    const last = second.rules.find(r => r.id !== id)!;
    assert.equal((await run(s => applyTimeRuleChange(s, { kind: "delete", id: last.id }, { requesterIp }))).rules.length, 0);
  });

  it("creates, updates and deletes rules with the router UI's payloads and re-reads the table", async () => {
    const { cpe, run, writes } = setup();
    const created = await run((session) =>
      applyTimeRuleChange(session, { kind: "create", rule: { macAddress: PHONE, name: "Kid's phone", weekMask: "1111100", startTime: "07:00", endTime: "21:30" } }, { requesterIp: null })
    );
    assert.equal(
      writes("/api/timerule/timerule")[0],
      `<?xml version="1.0" encoding="UTF-8"?><request><TimeControlRules><TimeControlRule><Action>create</Action><Enable>1</Enable><TimeMode>1</TimeMode><ID></ID><DevicesMACs><DevicesMAC>${PHONE}</DevicesMAC></DevicesMACs><DevicesNames><DevicesName>Kid&#39;s phone</DevicesName></DevicesNames><WeekEnable>1111100</WeekEnable><StartTime>07:00</StartTime><EndTime>21:30</EndTime></TimeControlRule></TimeControlRules></request>`
    );
    assert.equal(created.rules.length, 1);
    const id = created.rules[0]?.id ?? "";

    await assert.rejects(
      () => run((session) => applyTimeRuleChange(session, { kind: "create", rule: { macAddress: PHONE, name: "p", weekMask: "1000000", startTime: "21:00", endTime: "23:00" } }, { requesterIp: null })),
      (err: unknown) => err instanceof CpeControlValidationError && /Overlaps rule/.test(err.message)
    );
    await assert.rejects(
      () => run((session) => applyTimeRuleChange(session, { kind: "create", rule: { macAddress: NAS, name: "nas", weekMask: "1111111", startTime: "07:00", endTime: "08:00" } }, { requesterIp: null })),
      /runs FengSui/
    );

    const updated = await run((session) =>
      applyTimeRuleChange(session, { kind: "update", id, rule: { macAddress: PHONE, name: "Kid's phone", weekMask: "1111111", startTime: "07:00", endTime: "21:30", enabled: false } }, { requesterIp: null })
    );
    assert.match(writes("/api/timerule/timerule")[1] ?? "", new RegExp(`<Action>update</Action><Enable>0</Enable><TimeMode>0</TimeMode><ID>${id}</ID>`));
    assert.equal(updated.rules[0]?.enabled, false);

    const deleted = await run((session) => applyTimeRuleChange(session, { kind: "delete", id }, { requesterIp: null }));
    assert.match(writes("/api/timerule/timerule")[2] ?? "", /<Action>delete<\/Action>/);
    assert.deepEqual(deleted.rules, []);
    assert.equal(cpe.router.timeRules.rules.length, 0);
  });
});

describe("time-rule numbers in control summaries", () => {
  it("takes the number at the end of a TR-069 path, in one pass", () => {
    assert.equal(trailingNumber("InternetGatewayDevice.X_FireWall.TimeRule.3."), "3");
    assert.equal(trailingNumber("InternetGatewayDevice.X_FireWall.TimeRule.12"), "12");
    assert.equal(trailingNumber("rule-without-number"), null);
    assert.equal(trailingNumber(`${"1".repeat(5000)}x`), null);
  });
});

describe("firewall MAC list on a router offering the feature", () => {
  const path = "/api/security/mac-filter";
  const ctx = { requesterIp: "192.168.8.20" };
  const block = { kind: "block", macAddress: PHONE, name: "Example" } as const;

  it("keeps an unreadable list after a Wi-Fi write out of device status and new wireless plans", async () => {
    let calls = 0;
    const { run, cpe } = setup(p => p === "/api/wlan/multi-macfilter-settings-ex" && ++calls > 1 ?
      { body: "<response><Ssids><Ssid><Index>0</Index></Ssid></Ssids><enable>1</enable><wifimacfilterstatus>1</wifimacfilterstatus></response>" } : undefined);
    cpe.router.firewall.macFilter = 1;
    const res = await run(s => applyWifiAccessChange(s, block, ctx, newWriteCheck()));
    assert.equal(res.verified, false);
    assert.equal(res.wifiUnavailable, true);
    const ac = await run(s => fetchAccessControl(s, true));
    const plan = { macAddress: PHONE, layer: "firewall", policy: "deny", timing: { kind: "pause", minutes: 30 } } as const;
    ac.wifiMacFilter.enabled = false;
    assert.throws(() => checkScheduledList(ac, plan, [{ macAddress: PHONE, medium: "WIFI_5G" }]), /Wi-Fi/);
    assert.doesNotThrow(() => checkScheduledList(ac, plan, [{ macAddress: PHONE, medium: "LAN_1000M" }]));
  });

  for (const gap of ["table", "main", "filter"] as const) {
    it(`blocks a Wi-Fi grant with an unresolved firewall conflict when the ${gap} read is incomplete`, async () => {
      const { run, cpe } = setup(p => {
        if (p === path) return { body: gap === "table" ? "<error><code>100003</code></error>" :
          `<response><policy>2</policy><macfilters><macfilter><status>1</status><value>${PHONE}</value></macfilter></macfilters></response>` };
        if (p === "/api/security/firewall-switch" && gap !== "table") return { body: gap === "main"
          ? "<response><firewallmacfilterswitch>1</firewallmacfilterswitch></response>"
          : "<response><FirewallMainSwitch>1</FirewallMainSwitch></response>" };
        return undefined;
      });
      const ac = await run(s => fetchAccessControl(s, true));
      ac.wifiMacFilter.enabled = true;
      ac.wifiMacFilter.policy = "deny";
      ac.wifiMacFilter.denyList = [{ macAddress: PHONE, name: "Example" }];
      const plan = { macAddress: PHONE, layer: "wifi", policy: "deny", timing: { kind: "grant", minutes: 60 } } as const;
      assert.equal(ac.firewallMacFilter === null, gap === "table");
      assert.throws(() => checkScheduledList(ac, plan), /firewall/);
      assert.equal(checkScheduledList(ac, plan, [], true).blocked, true);
      if (ac.firewallMacFilter) {
        if (gap === "main") ac.firewallMacFilter.macFilterSwitch = false;
        else ac.firewallMacFilter.mainSwitch = false;
        assert.equal(checkScheduledList(ac, plan).blocked, true);
      }
      delete ac.firewallMacFilter;
      assert.equal(checkScheduledList(ac, plan).blocked, true);
      assert.equal(cpe.stats.writes.length, 0);
    });
  }

  it("can still read the firewall if the router has no Wi-Fi MAC list", async () => {
    const { run } = setup(p => p === "/api/wlan/multi-macfilter-settings-ex" ? { body: "<error><code>100002</code></error>" } : undefined);
    const read = await run(s => fetchAccessControl(s, true));
    assert.equal(read.firewallMacFilter?.policy, "deny");
    assert.equal(read.wifiUnavailable, true);
  });

  it("only requests the list on demand and keeps the firewall switches independent", async () => {
    const { cpe, run } = setup();
    assert.equal((await run(s => fetchAccessControl(s))).firewallMacFilter, undefined);
    assert.ok(!cpe.stats.requests.some(r => r.path === path));
    const read = await run(s => fetchAccessControl(s, true));
    const { revision, ...table } = read.firewallMacFilter!;
    assert.match(revision ?? "", /^[0-9a-f]{64}$/);
    assert.deepEqual(table, { policy: "deny", entries: [], maxEntries: 32, mainSwitch: true, macFilterSwitch: false });
    assert.equal(cpe.stats.writes.length, 0);
  });

  it("reads, posts once and verifies within the same login, never sending a name or changing another list", async () => {
    const { cpe, run, writes } = setup();
    const check = newWriteCheck();
    const result = await run(s => applyFirewallChange(s, block, ctx, check));
    assert.deepEqual(check, { endpoints: [path], readback: "match", reason: null });
    assert.equal(result.changed, true);
    assert.deepEqual(result.after?.entries, [{ macAddress: PHONE, active: true }]);
    assert.deepEqual(writes(path), ['<?xml version="1.0" encoding="UTF-8"?><request><policy>2</policy><macfilters><macfilter><status>1</status><value>' + PHONE + "</value></macfilter></macfilters></request>"]);
    assert.deepEqual(cpe.stats.requests.filter(r => r.path === path).map(r => r.method), ["GET", "POST", "GET"]);
    assert.equal(cpe.stats.logouts, 1);
    const snap = await run(s => fetchAccessControl(s, true));
    assert.ok(!JSON.stringify(redactAccessControl(snap)).includes(PHONE));
    assert.equal(snap.firewallMacFilter?.entries[0]?.macAddress, PHONE);
    assert.equal(cpe.router.firewall.macFilter, 0);
    assert.equal(cpe.isWifiBlocked(PHONE), false);
    assert.equal((await run(s => applyFirewallChange(s, block, ctx, newWriteCheck()))).changed, false);
    assert.equal(writes(path).length, 1);
    await run(s => applyFirewallChange(s, { kind: "unblock", macAddress: PHONE }, ctx, newWriteCheck()));
    assert.ok(writes(path)[1]?.includes("<macfilters></macfilters>"));
  });

  it("never overwrites an unknown table or cuts off a protected host", async () => {
    for (const macAddress of [NAS, LAPTOP, PHONE]) {
      const { run, writes } = setup(p => p === path && macAddress === PHONE ? { body: "<response><policy>2</policy><unknown/><macfilters/></response>" } : undefined);
      await assert.rejects(run(s => applyFirewallChange(s, { ...block, macAddress }, ctx, newWriteCheck())), CpeControlValidationError);
      assert.equal(writes(path).length, 0);
    }
  });

  it("marks a mismatch or unreadable reply without a second POST or claiming success", async () => {
    for (const body of ["", "<response><policy>2</policy><macfilters/></response>"]) {
      let reads = 0;
      const { run, writes } = setup((p, m) => p === path && m === "GET" && ++reads === 2 ? body ? { body } : "transport" : undefined);
      const check = newWriteCheck();
      const result = await run(s => applyFirewallChange(s, block, ctx, check));
      assert.equal(result.changed, false);
      assert.equal(check.readback, body ? "mismatch" : "unknown");
      assert.equal(writes(path).length, 1);
    }
  });
});

describe("LAN settings in the driver", () => {
  const path = "/api/dhcp/static-addr-info";
  const ctx = { requesterIp: "192.168.8.20" };
  const change = { action: "reserve", macAddress: PHONE, ipAddress: "192.168.8.30" } as const;

  it("shows a partial read and refuses to replace an unreadable reservation list or move a protected device", async () => {
    const partial = setup(p => p === path ? { cpeError: "100002" } : undefined, true);
    const read = await partial.run(s => fetchLanSettings(s, "dhcp"));
    assert.ok(read?.section === "dhcp" && read.pool?.leaseSeconds === 86400 && read.reservations === null);
    await assert.rejects(partial.run(s => applyReservation(s, newWriteCheck(), change, ctx)), CpeControlValidationError);
    assert.equal(partial.writes(path).length, 0);
    const { run, writes } = setup(undefined, true);
    for (const macAddress of [NAS, LAPTOP]) {
      await assert.rejects(run(s => applyReservation(s, newWriteCheck(), { ...change, macAddress, ipAddress: "192.168.8.98" }, ctx)), CpeControlValidationError);
    }
    const missing = setup(p => p === "/api/system/HostInfo" ? { body: "[]" } : undefined, true);
    await assert.rejects(missing.run(s => applyReservation(s, newWriteCheck(), change, ctx)), CpeControlValidationError);
    assert.equal(writes(path).length + missing.writes(path).length, 0);
  });

  it("keeps the DHCP addresses of the host and caller safe even on missing or inactive host rows", async () => {
    const local = { MACAddress: NAS, IPAddress: "192.168.8.10", Active: false, IsLocalDevice: true };
    const client = { MACAddress: LAPTOP, IPAddress: "192.168.8.20", Active: false };
    for (const rows of [[local], [local, client]]) {
      const { run, writes } = setup(p => p === "/api/system/HostInfo" ? { body: JSON.stringify(rows) } : undefined, true);
      for (const ipAddress of [local.IPAddress, client.IPAddress]) {
        for (const requesterIp of [client.IPAddress, "::ffff:192.168.8.20", "::ffff:c0a8:0814"]) {
          await assert.rejects(run(s => applyReservation(s, newWriteCheck(), { ...change, ipAddress }, { requesterIp })), CpeControlValidationError);
        }
      }
      assert.equal(writes(path).length, 0);
    }
    const { run } = setup(undefined, true);
    assert.ok((await run(s => applyReservation(s, newWriteCheck(), { ...change, macAddress: LAPTOP, ipAddress: client.IPAddress }, ctx))).verified);
  });

  it("rejects an old DHCP address even if the protected device still has a stale lease row", async () => {
    const current = { MACAddress: NAS, IPAddress: "192.168.8.10", Active: true, IsLocalDevice: true };
    const previous = { ...current, IPAddress: "192.168.8.11", Active: false, IsLocalDevice: false };
    const { run, writes } = setup(p => p === "/api/system/HostInfo" ? { body: JSON.stringify([previous, current]) } : undefined, true);
    await assert.rejects(run(s => applyReservation(s, newWriteCheck(), { ...change, macAddress: NAS, ipAddress: previous.IPAddress }, ctx)), CpeControlValidationError);
    assert.equal(writes(path).length, 0);
  });

  it("will not release an address on a missing or unusable host snapshot", async () => {
    for (const body of ["[]", "invalid", '[{"Active":true}]']) {
      const { run, writes, cpe } = setup(p => p === "/api/system/HostInfo" ? { body } : undefined, true);
      cpe.router.reservations.push({ HostHw: PHONE, HostIp: change.ipAddress, hostname: "Example" });
      await assert.rejects(run(s => applyReservation(s, newWriteCheck(), { action: "remove", macAddress: PHONE }, ctx)), /host/i);
      assert.equal(writes(path).length, 0);
    }
  });

  it("issues one DHCP write, checks every row, and never retries a mismatch or unreadable reply", async () => {
    for (const fault of ["none", "mismatch", "unreadable"]) {
      let reads = 0;
      const { run, writes } = setup((p, m) => p === path && m === "GET" && ++reads === 2 && fault !== "none"
        ? fault === "mismatch" ? { body: "<response><Hosts/></response>" } : "transport" : undefined, true);
      const check = newWriteCheck();
      const result = await run(s => applyReservation(s, check, change, ctx));
      assert.equal(result.verified, fault === "none");
      assert.equal(check.readback, fault === "none" ? "match" : fault === "mismatch" ? "mismatch" : "unknown");
      if (result.verified) assert.equal((await run(s => applyReservation(s, newWriteCheck(), change, ctx))).changed, false);
      assert.equal(writes(path).length, 1);
    }
  });

  it("confirms a reservation by MAC and IP when the router stores the device's own hostname, and says the name was not kept", async () => {
    const { cpe, run, writes } = setup(undefined, true);
    cpe.router.reservations.push({ HostHw: TABLET, HostIp: "192.168.8.40", hostname: "Shelf" });
    cpe.router.reportedNames.set(PHONE, "example-phone").set(TABLET, "example-tablet");
    const check = newWriteCheck();
    const saved = await run(s => applyReservation(s, check, { ...change, name: "Study" }, ctx));
    assert.deepEqual([saved.changed, saved.verified, saved.nameReplaced], [true, true, true]);
    assert.equal(check.readback, "match");
    assert.ok(saved.settings?.section === "dhcp");
    assert.deepEqual(saved.settings.reservations, [
      { macAddress: TABLET, ipAddress: "192.168.8.40", name: "example-tablet" },
      { macAddress: PHONE, ipAddress: change.ipAddress, name: "example-phone" },
    ]);
    assert.equal(writes(path).length, 1);

    // Saved again as the router shows it, with or without its name: nothing to write
    for (const again of [change, { ...change, name: "example-phone" }]) {
      const same = await run(s => applyReservation(s, newWriteCheck(), again, ctx));
      assert.deepEqual([same.changed, same.verified, same.nameReplaced], [false, true, undefined]);
    }
    assert.equal(writes(path).length, 1);

    // Asking for another name is one more write each time, never a retry
    const renamed = await run(s => applyReservation(s, newWriteCheck(), { ...change, name: "Study" }, ctx));
    assert.deepEqual([renamed.verified, renamed.nameReplaced], [true, true]);
    assert.equal(writes(path).length, 2);
  });

  it("does not mention the name when it was kept, not given, or the row was removed", async () => {
    const kept = setup(undefined, true);
    const named = await kept.run(s => applyReservation(s, newWriteCheck(), { ...change, name: "Study" }, ctx));
    assert.deepEqual([named.verified, "nameReplaced" in named], [true, false]);
    const { cpe, run } = setup(undefined, true);
    cpe.router.reportedNames.set(PHONE, "example-phone");
    for (const request of [change, { ...change, ipAddress: "192.168.8.31", name: "" }, { action: "remove", macAddress: PHONE } as const]) {
      const result = await run(s => applyReservation(s, newWriteCheck(), request, ctx));
      assert.deepEqual([result.changed, result.verified, "nameReplaced" in result], [true, true, false]);
    }
  });

  it("still reports a mismatch when an address, a MAC or a neighbouring row differs, whatever the names say", async () => {
    const line = (mac: string, address: string, name: string) =>
      `<Host><ID>1</ID><HostIndex>1</HostIndex><HostEnabled>1</HostEnabled><HostHw>${mac}</HostHw><HostIp>${address}</HostIp><hostname>${name}</hostname></Host>`;
    const other = line(TABLET, "192.168.8.40", "Shelf"), mine = line(PHONE, change.ipAddress, "Study");
    for (const rows of [
      other + line(PHONE, "192.168.8.31", "Study"),
      other + line("02:00:5E:10:00:09", change.ipAddress, "Study"),
      line(TABLET, "192.168.8.41", "Shelf") + mine,
      mine,
      other,
      other + mine + line("02:00:5E:10:00:09", "192.168.8.99", ""),
    ]) {
      let reads = 0;
      const { cpe, run, writes } = setup((p, m) => p === path && m === "GET" && ++reads === 2
        ? { body: `<response><Hosts>${rows}</Hosts></response>` } : undefined, true);
      cpe.router.reservations.push({ HostHw: TABLET, HostIp: "192.168.8.40", hostname: "Shelf" });
      const check = newWriteCheck();
      const result = await run(s => applyReservation(s, check, { ...change, name: "Study" }, ctx));
      assert.deepEqual([result.changed, result.verified, "nameReplaced" in result, check.readback], [false, false, false, "mismatch"], rows);
      assert.ok(result.settings);
      assert.equal(writes(path).length, 1);
    }
  });

  it("claims nothing about the name when the accepted write could not be read back", async () => {
    let reads = 0;
    const { cpe, run, writes } = setup((p, m) => p === path && m === "GET" && ++reads === 2 ? "transport" : undefined, true);
    cpe.router.reportedNames.set(PHONE, "example-phone");
    const check = newWriteCheck();
    const result = await run(s => applyReservation(s, check, { ...change, name: "Study" }, ctx));
    assert.deepEqual(result, { settings: null, changed: false, verified: false });
    assert.equal(check.readback, "unknown");
    assert.equal(writes(path).length, 1);
  });
});

describe("IP lists in the driver", () => {
  const path = "/api/security/lan-ip-filter";
  const ctx = { requesterIp: "192.168.8.20" };
  const entry = { enabled: true, protocol: "tcp", lan: "192.0.2.77", wanPorts: "443" };
  it("refuses an unsafe or stale whole-table edit and only selects the allow table on explicit request", async () => {
    const { run, writes } = setup(undefined, true);
    const before = await run(s => fetchLanSettings(s, "ipFilter"));
    assert.ok(before?.section === "ipFilter");
    const save = (rules: unknown[], revision: string, mode = "deny") => run(s => applySecurityRules(s, newWriteCheck(), readIpChange({ revision, mode, rules }), ctx));
    await assert.rejects(save([{ ...entry, lan: ctx.requesterIp }], before.revision), /protect/i);
    assert.equal((await save([], before.revision)).changed, false);
    const saved = await save([entry], before.revision);
    assert.ok(saved.settings?.section === "ipFilter" && saved.verified && saved.settings.deny[0]?.lan === entry.lan);
    await assert.rejects(save([], before.revision), /changed/);
    const allow = [{ enabled: true, protocol: "both", lan: "192.168.8.*" }, { enabled: true, protocol: "both", lan: "2001:db8::/32" }];
    const allowed = await save(allow, saved.settings.revision, "allow");
    assert.ok(allowed.settings?.section === "ipFilter" && allowed.settings.mode === "allow" && allowed.verified);
    assert.deepEqual(allowed.settings.deny, saved.settings.deny);
    assert.equal(writes(path).length, 1);
    assert.equal(writes("/api/security/white-lan-ip-filter").length, 1);
  });

  it("protects the caller by IP even if no valid entry identifies its MAC", async () => {
    const { run, writes } = setup(undefined, true);
    const before = await run(s => fetchLanSettings(s, "ipFilter"));
    assert.ok(before?.section === "ipFilter");
    const save = (requesterIp: string, rules: unknown[], mode = "deny") => run(s =>
      applySecurityRules(s, newWriteCheck(), readIpChange({ revision: before.revision, mode, rules }), { requesterIp }));
    for (const peer of ["192.168.8.21", "::ffff:192.168.8.21", "::ffff:c0a8:815"]) {
      await assert.rejects(save(peer, [{ ...entry, lan: "192.168.8.21" }]), /protect/i);
      await assert.rejects(save(peer, [
        { enabled: true, protocol: "both", lan: "192.168.8.10" },
        { enabled: true, protocol: "both", lan: "192.168.8.21", macAddress: PHONE },
      ], "allow"), /protect/i);
    }
    await assert.rejects(save("2001:0db8::abcd", [{ ...entry, lan: "2001:db8::/64" }]), /protect/i);
    assert.equal(writes(path).length, 0);
    assert.equal((await save("192.168.8.21", [entry])).verified, true);
  });

  it("distinguishes main and filter switch changes in the revision and the write verification", async () => {
    for (const duringReadback of [false, true]) {
      let reads = 0;
      const { run, writes } = setup((p, m) => {
        if (p === "/api/security/firewall-switch" && m === "GET") {
          const main = ++reads >= (duringReadback ? 3 : 2) ? 1 : 0;
          return { body: `<response><FirewallMainSwitch>${main}</FirewallMainSwitch><FirewallIPFilterSwitch>0</FirewallIPFilterSwitch></response>` };
        }
        return;
      }, true);
      const before = await run(s => fetchLanSettings(s, "ipFilter"));
      assert.ok(before?.section === "ipFilter" && before.active === false);
      const request = readIpChange({ revision: before.revision, mode: "deny", rules: [entry] });
      const result = run(s => applySecurityRules(s, newWriteCheck(), request, ctx));
      if (duringReadback) assert.equal((await result).verified, false);
      else await assert.rejects(result, /changed/i);
      assert.equal(writes(path).length, duringReadback ? 1 : 0);
    }
  });

  it("never overwrites unknown lists and does not retry if the new list or active mode cannot be verified", async () => {
    for (const fault of ["bad", "mismatch", "unreadable", "mode", "host"]) {
      let reads = 0;
      const { run, writes } = setup((p, m) => {
        if (p === "/api/system/HostInfo" && fault === "host") return { body: "[]" };
        if (m !== "GET") return;
        if (p === path) {
          reads++;
          if (reads === 2 && fault === "bad") return { body: "<response><IPFilters/><unknown/></response>" };
          if (reads === 3 && fault === "unreadable") return "transport";
          if (reads === 3 && fault === "mismatch") return { body: "<response><IPFilters/></response>" };
        }
        if (p === "/api/security/white-lan-ip-filter" && reads === 3 && fault === "mode") return { body: "<response><currentmode>1</currentmode><IPFilters/></response>" };
      }, true);
      const before = await run(s => fetchLanSettings(s, "ipFilter"));
      assert.ok(before?.section === "ipFilter");
      const check = newWriteCheck();
      const save = run(s => applySecurityRules(s, check, readIpChange({ revision: before.revision, rules: [entry], mode: "deny" }), ctx));
      if (fault === "bad" || fault === "host") {
        await assert.rejects(save, CpeControlValidationError);
        assert.equal(writes(path).length, 0);
      } else {
        assert.equal((await save).verified, false);
        assert.equal(check.readback, fault === "unreadable" ? "unknown" : "mismatch");
        assert.equal(writes(path).length, 1);
      }
    }
  });
});

describe("domain lists in the driver", () => {
  const path = "/api/security/url-filter";
  const ctx = { requesterIp: "192.168.8.20" };
  const row = { domain: "media.example.org", enabled: true, macAddresses: [PHONE] };
  it("reads flags at save time and verifies the selected list without losing a disabled rule or changing switches", async () => {
    const { cpe, run, writes } = setup(undefined, true);
    const before = await run(s => fetchLanSettings(s, "domainFilter"));
    assert.ok(before?.section === "domainFilter" && before.allow && before.perDevice.deny && !before.active);
    const send = (rules: unknown[], revision: string, mode = "deny") => run(s => applySecurityRules(s, newWriteCheck(), readDomainChange({ revision, mode, rules }), ctx));
    await assert.rejects(send([{ ...row, macAddresses: [LAPTOP] }], before.revision), /protect/i);
    assert.equal((await send([], before.revision)).changed, false);
    const saved = await send([{ ...row, enabled: false }], before.revision);
    assert.ok(saved.settings?.section === "domainFilter" && saved.verified);
    const allowed = await send([row], saved.settings.revision, "allow");
    assert.ok(allowed.settings?.section === "domainFilter" && allowed.settings.mode === "allow" && allowed.verified);
    assert.equal(allowed.settings.deny[0]?.enabled, false);
    assert.equal(writes(path).length, 1);
    assert.equal(writes("/api/security/white-url-filter").length, 1);
    assert.equal(writes("/api/security/firewall-switch").length, 0);
    cpe.router.lan.flags = "";
    await assert.rejects(send([row], allowed.settings.revision), CpeControlValidationError);
  });

  it("refuses an ambiguous domain GET and never retries a write if its reply differs", async () => {
    for (const fault of ["bad", "mismatch", "unreadable"]) {
      let reads = 0;
      const { run, writes } = setup((p, m) => {
        if (p !== path || m !== "GET") return;
        reads++;
        if (reads === 2 && fault === "bad") return { body: "<response><urlfilters/><unknown/></response>" };
        if (reads === 3 && fault === "unreadable") return "transport";
        if (reads === 3) return { body: "<response><urlfilters/></response>" };
      }, true);
      const before = await run(s => fetchLanSettings(s, "domainFilter"));
      assert.ok(before?.section === "domainFilter");
      const check = newWriteCheck();
      const save = run(s => applySecurityRules(s, check, readDomainChange({ revision: before.revision, rules: [row], mode: "deny" }), ctx));
      if (fault === "bad") {
        await assert.rejects(save, CpeControlValidationError);
        assert.equal(writes(path).length, 0);
      } else {
        assert.equal((await save).verified, false);
        assert.equal(check.readback, fault === "mismatch" ? "mismatch" : "unknown");
        assert.equal(writes(path).length, 1);
      }
    }
  });
});

describe("port forwarding in a single session", () => {
  const path = "/api/security/virtual-servers";
  const ctx = { requesterIp: null };
  const row = { enabled: true, name: "Example", lan: "192.168.8.30", protocol: "tcp", wanPorts: "8043", lanPorts: "443", remote: "198.51.100.24" };
  it("requires a unique active MAC and address pair for a bound forward, even when a stale row still matches", async () => {
    const bound = { ...row, macAddress: PHONE };
    for (const conflicts of [
      [{ MACAddress: PHONE, IPAddress: row.lan, Active: false }],
      [{ MACAddress: PHONE, IPAddress: row.lan, Active: false }, { MACAddress: TABLET, IPAddress: row.lan, Active: true }],
      [{ MACAddress: PHONE, IPAddress: row.lan, Active: true }, { MACAddress: TABLET, IPAddress: row.lan, Active: true }],
      [{ MACAddress: PHONE, IPAddress: row.lan, Active: true }, { MACAddress: PHONE, IPAddress: "192.168.8.50", Active: true }],
    ]) {
      let stale = true;
      const { run, writes } = setup(p => p === "/api/system/HostInfo" && stale ? { body: JSON.stringify(conflicts) } : undefined, true);
      const submit = async (rules: unknown[]) => {
        const before = await run(s => fetchLanSettings(s, "portForward"));
        assert.ok(before?.section === "portForward");
        return run(s => applySecurityRules(s, newWriteCheck(), readForwardChange({ revision: before.revision, rules }), ctx));
      };
      await assert.rejects(submit([bound]), /address|device/i);
      assert.equal(writes(path).length, 0);
      stale = false;
      assert.ok((await submit([bound])).verified);
      stale = true;
      assert.ok((await submit([{ ...bound, enabled: false }])).verified);
      await assert.rejects(submit([bound]), /address|device/i);
      assert.ok((await submit([])).verified);
      assert.equal(writes(path).length, 3);
    }
  });

  it("checks the existing table, LAN and exclusions before one write, and removes without forcing a UPnP override", async () => {
    const { run, writes } = setup(undefined, true);
    const before = await run(s => fetchLanSettings(s, "portForward"));
    assert.ok(before?.section === "portForward" && before.excluded?.length);
    const submit = (rules: unknown[], revision: string) => run(s => applySecurityRules(s, newWriteCheck(), readForwardChange({ revision, rules }), ctx));
    for (const lan of ["192.0.2.21", "192.168.8.1", "192.168.8.255"]) {
      await assert.rejects(submit([{ ...row, lan }], before.revision), CpeControlValidationError);
    }
    await assert.rejects(submit([{ ...row, wanPorts: before.excluded[0] }], before.revision));
    assert.equal((await submit([], before.revision)).changed, false);
    const saved = await submit([row], before.revision);
    assert.ok(saved.settings?.section === "portForward" && saved.verified && saved.settings.rules.length === 1);
    await assert.rejects(submit([], before.revision), /changed/);
    assert.equal((await submit([], saved.settings.revision)).verified, true);
    assert.equal(writes(path).length, 2);
    assert.match(writes(path)[0]!, /<virtual_server_check_upnp>1</);
    assert.doesNotMatch(writes(path)[1]!, /virtual_server_check_upnp/);
  });
  it("does not overwrite unknown settings, retry a conflict or claim success without a matching echo", async () => {
    for (const fault of ["bad", "mismatch", "unreadable", "conflict", "pool"]) {
      let reads = 0;
      const { run, writes } = setup((p, m) => {
        if (p === "/api/dhcp/settings" && fault === "pool") return { body: "<response/>" };
        if (p !== path) return;
        if (m === "POST") return fault === "conflict" ? { cpeError: "100005" } : undefined;
        reads++;
        if (reads === 2 && fault === "bad") return { body: "<response><Servers/><unknown/></response>" };
        if (reads === 3 && fault === "unreadable") return "transport";
        if (reads === 3) return { body: "<response><Servers/></response>" };
      }, true);
      const before = await run(s => fetchLanSettings(s, "portForward"));
      assert.ok(before?.section === "portForward");
      const check = newWriteCheck();
      const save = run(s => applySecurityRules(s, check, readForwardChange({ revision: before.revision, rules: [row] }), ctx));
      if (fault === "bad" || fault === "pool" || fault === "conflict") {
        await assert.rejects(save);
        assert.equal(writes(path).length, 0);
      } else {
        assert.equal((await save).verified, false);
        assert.equal(check.readback, fault === "mismatch" ? "mismatch" : "unknown");
        assert.equal(writes(path).length, 1);
      }
    }
  });
});

describe("on-demand UPnP list", () => {
  const path = "/api/ntwk/lan_upnp_portmapping";
  it("does not fetch ports if a live display flag or switch becomes ambiguous", async () => {
    for (const [endpoint, tag] of [["/api/security/feature-switch", "upnp_portmapping_display"], ["/api/security/upnp", "UpnpStatus"]]) {
      const body = "<response><" + tag + ">1</" + tag + "><" + tag + ">0</" + tag + "></response>";
      const { run, cpe } = setup(p => p === endpoint ? { body } : undefined, true);
      assert.equal(await run(s => fetchLanSettings(s, "upnpMappings")), null);
      assert.equal(cpe.count(path), 0);
    }
  });
  it("checks menu visibility and the live switch before reading any ports, and never opens a port", async () => {
    const { cpe, run } = setup(undefined, true);
    const open = await run(s => fetchLanSettings(s, "upnpMappings"));
    assert.ok(open?.section === "upnpMappings" && open.enabled && open.entries[0]?.protocol === "TCP");
    assert.equal(cpe.count(path), 1);
    assert.equal(cpe.stats.writes.length, 0);
    cpe.router.lan.flags = "";
    assert.equal(await run(s => fetchLanSettings(s, "upnpMappings")), null);
    assert.equal(cpe.count(path), 1);
    const off = setup(p => p === "/api/security/upnp" ? { body: "<response><UpnpStatus>0</UpnpStatus></response>" } : undefined, true);
    assert.deepEqual(await off.run(s => fetchLanSettings(s, "upnpMappings")), { section: "upnpMappings", enabled: false, entries: [] });
    assert.equal(off.cpe.count(path), 0);
    for (const bad of ["/api/security/upnp", path]) {
      const fx = setup(p => p === bad ? { body: "<response/>" } : undefined, true);
      assert.equal(await fx.run(s => fetchLanSettings(s, "upnpMappings")), null);
      assert.equal(fx.cpe.stats.writes.length, 0);
    }
  });
});

describe("SIP ALG in one session", () => {
  const path = "/api/security/sip";
  const ctx = { requesterIp: null };
  it("writes the switch and port together, keeps the port when disabling and checks the echo once", async () => {
    const { run, writes } = setup(undefined, true);
    const before = await run(s => fetchLanSettings(s, "sipAlg"));
    assert.ok(before?.section === "sipAlg" && before.enabled && before.port === 5060 && !before.conflict);
    const save = (enabled: boolean, port: number, revision = before.revision) =>
      run(s => applySecurityRules(s, newWriteCheck(), readSipChange({ enabled, port, revision }), ctx));
    assert.equal((await save(true, 5060)).changed, false);
    await assert.rejects(save(false, 6000), /port/);
    const changed = await save(true, 6060);
    assert.ok(changed.verified && changed.settings?.section === "sipAlg" && changed.settings.port === 6060);
    await assert.rejects(save(false, 5060), /changed/);
    const result = await save(false, 6060, changed.settings.revision);
    assert.ok(result.verified && result.settings?.section === "sipAlg" && !result.settings.enabled);
    assert.equal(writes(path).length, 2);
    assert.match(writes(path)[1]!, /<SipStatus>0<\/SipStatus><SipPort>6060<\/SipPort>/);
  });

  it("blocks incompatible or unreadable uplinks before writing, including changes while the editor is open", async () => {
    for (const [endpoint, body, conflict] of [
      ["/api/security/bridgemode", "<bridgemode>1</bridgemode>", "bridge"],
      ["/api/cradle/status-info", "<connectstatus>901</connectstatus>", "ethernet"],
      ["/api/lan/switch-ipmode", "<switchmode>2</switchmode><ipmode>1</ipmode>", "ipMode"],
      ["/api/lan/switch-ipmode", "<switchmode>2</switchmode><ipmode>8</ipmode>", "unknown"],
      ["/api/cradle/status-info", "<connectstatus/>", "unknown"],
      ["/api/security/bridgemode", "<bridgemode>0</bridgemode><bridgemode>1</bridgemode>", "unknown"],
      ["/api/cradle/status-info", "<connectstatus>902</connectstatus><connectstatus>901</connectstatus>", "unknown"],
      ["/api/lan/switch-ipmode", "<switchmode>2</switchmode><ipmode>3</ipmode><ipmode>1</ipmode>", "unknown"],
      ["/api/global/module-switch", "<bridge_enabled>0</bridge_enabled><bridge_enabled>1</bridge_enabled>", "unknown"],
      ["/api/security/bridgemode", "", "unknown"],
    ]) {
      let fault = false;
      const { run, writes } = setup(p => p === endpoint && fault ?
        (body ? { body: "<response>" + body + "</response>" } : { cpeError: "100002" }) : undefined, true);
      const read = () => run(s => fetchLanSettings(s, "sipAlg"));
      const before = await read();
      assert.ok(before?.section === "sipAlg");
      fault = true;
      const current = await read();
      assert.ok(current?.section === "sipAlg");
      assert.equal(current.conflict, conflict);
      for (const revision of [before.revision, current.revision]) {
        await assert.rejects(run(s => applySecurityRules(s, newWriteCheck(), readSipChange({ enabled: false, port: 5060, revision }), ctx)));
      }
      assert.equal(writes(path).length, 0);
    }
  });

  it("leaves unknown fields alone, refuses bad input, and reports unverifiable changes without retrying", async () => {
    for (const port of [null, 0, "5061", 1.1, 65536, NaN, true]) assert.throws(() => readSipChange({ revision: "f".repeat(64), port, enabled: true }));
    assert.throws(() => readSipChange({ revision: "f".repeat(64), port: 5060, enabled: 1 }));
    for (const fault of ["bad", "mismatch", "unreadable", "rejected"]) {
      let count = 0, posts = 0;
      const { run, writes } = setup((p, m) => {
        if (p !== path) return;
        if (m === "POST") { posts++; return fault === "rejected" ? { cpeError: "100005" } : undefined; }
        count++;
        if (count === 2 && fault === "bad") return { body: "<response><SipStatus>1</SipStatus><SipPort>5060</SipPort><More/></response>" };
        if (count === 3 && fault === "unreadable") return "transport";
        if (count === 3) return { body: "<response><SipStatus>1</SipStatus><SipPort>5060</SipPort></response>" };
      }, true);
      const before = await run(s => fetchLanSettings(s, "sipAlg"));
      assert.ok(before?.section === "sipAlg");
      const change = readSipChange({ revision: before.revision, enabled: false, port: before.port });
      const check = newWriteCheck();
      const saved = run(s => applySecurityRules(s, check, change, ctx));
      if (fault === "bad" || fault === "rejected") await assert.rejects(saved);
      else {
        assert.equal((await saved).verified, false);
        assert.equal(check.readback, fault === "mismatch" ? "mismatch" : "unknown");
      }
      assert.equal(posts, fault === "bad" ? 0 : 1);
      assert.equal(writes(path).length, fault === "bad" || fault === "rejected" ? 0 : 1);
    }
  });
});

describe("router log requested by the operator", () => {
  it("rechecks the menu and skips the log on a disabled or ambiguous router", async () => {
    const path = "/api/log/loginfo";
    const flag = "<systemlog_enabled>1</systemlog_enabled>";
    for (const value of ["<systemlog_enabled>0</systemlog_enabled>", flag + flag, "", flag]) {
      const { run, cpe } = setup(p => p === "/config/global/config.xml" ? { body: "<config>" + value + "</config>" } : undefined, true);
      const settings = await run(s => fetchLanSettings(s, "routerLog"));
      if (value === flag) assert.ok(settings?.section === "routerLog" && settings.lines.length && !settings.redacted);
      else assert.equal(settings, null);
      assert.equal(cpe.count(path), value === flag ? 1 : 0);
      assert.equal(cpe.stats.writes.length, 0);
    }
    const missing = setup(p => p === path ? { cpeError: "100002" } : undefined, true);
    assert.equal(await missing.run(s => fetchLanSettings(s, "routerLog")), null);
  });
});
