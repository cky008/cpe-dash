import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FirewallTable } from "../src/access-state.ts";
import type { AccessControlSnapshot, TerminalHostEntry, TerminalTopologySnapshot } from "../src/api-contract.ts";
import { AccessTrail, deviceSample, listRestricts, partReadAt, placeReturn, planSince, restrictsMore, routerWatch, wifiPlace } from "../web/src/core/access-evidence.ts";
import { ACCESS_TEXT } from "../web/src/i18n/access.ts";
import { schedule as enSchedule } from "../web/src/i18n/panels-en.ts";
import { schedule as zhSchedule } from "../web/src/i18n/panels-zh-CN.ts";

/** RFC 7042 documentation MACs only (AGENTS.md 铁律二). */
const PHONE = "02:00:5E:10:00:03";
const OTHER = "02:00:5E:10:00:04";

function host(over: Partial<TerminalHostEntry> = {}): TerminalHostEntry {
  return {
    macAddress: PHONE, displayName: "phone", active: true, interfaceType: "Wireless", layer2Interface: "SSID1", frequency: "5GHz",
    medium: "WIFI_5G", negotiatedRateMbps: 866, rssi: 30, ipv4Address: "192.168.8.20", ipv6Addresses: [], ipv6Active: false,
    addressSource: "DHCP", leaseTimeRemainingSec: 3600, associatedTimeSec: 60, isLocalDevice: false, ...over,
  };
}
const NODE = { layer2Interface: "LAN1", frequency: "", medium: "WIFI_OTHER" } as const;

function topology(capturedAtMs: number, hosts: TerminalHostEntry[], over: Partial<TerminalTopologySnapshot> = {}): TerminalTopologySnapshot {
  return { routerRevision: "router-a", capturedAtMs, capturedAtIso: new Date(capturedAtMs).toISOString(), hosts, ...over } as TerminalTopologySnapshot;
}

function lists(capturedAtMs: number, denied: string[], over: Partial<AccessControlSnapshot> = {}): AccessControlSnapshot {
  return {
    routerRevision: "router-a", capturedAtMs, capturedAtIso: new Date(capturedAtMs).toISOString(),
    wifiMacFilter: { enabled: true, policy: "deny", allowList: [], denyList: denied.map(macAddress => ({ macAddress, name: "" })), maxEntries: 64 },
    timeRules: { supported: true, maxRules: 16, rules: [] }, ...over,
  };
}

describe("web core: evidence after an access change", () => {
  it("reads one device's state from its own row, whatever the number of devices online", () => {
    const others = [host({ macAddress: OTHER }), host({ macAddress: "02:00:5E:10:00:05" })];
    assert.deepEqual(deviceSample(topology(2000, [host(), ...others]), PHONE.toLowerCase()), { state: "online", atMs: 2000, place: "router", rateMbps: 866 });
    assert.equal(deviceSample(topology(2000, [host({ active: false }), ...others]), PHONE).state, "offline");
    assert.deepEqual(deviceSample(topology(2000, others), PHONE), { state: "offline", atMs: 2000, place: null, rateMbps: null });
  });

  it("waits for a list read after the change and keeps the time of the last one", () => {
    const list = topology(2000, [host()]);
    assert.deepEqual(deviceSample(list, PHONE, 2000), { state: "waiting", atMs: 2000, place: null, rateMbps: null });
    assert.equal(deviceSample(list, PHONE, 1999).state, "online");
  });

  it("claims nothing from a list that cannot show it", () => {
    assert.equal(deviceSample(null, PHONE).state, "unread");
    assert.equal(deviceSample(topology(1, [host()]), "invalid").state, "unread");
    assert.equal(deviceSample(topology(1, [host({ active: false })], { source: "dhcp-leases" }), PHONE).state, "unread");
    assert.equal(deviceSample(topology(1, [host({ ambiguousMac: true })]), PHONE).state, "unread");
    const wifiOnly = { source: "wlan/host-list" } as const;
    assert.equal(deviceSample(topology(1, [], wifiOnly), PHONE).state, "unread", "it may be wired");
    assert.equal(deviceSample(topology(1, [host()], wifiOnly), PHONE).state, "online");
  });

  it("reports a different place only, and never claims that a device is back where it was", () => {
    assert.equal(wifiPlace(host()), "router");
    assert.equal(wifiPlace(host(NODE)), "node");
    assert.equal(wifiPlace(host({ layer2Interface: "" })), null);
    assert.equal(wifiPlace(host({ medium: "LAN_1000M", layer2Interface: "LAN1" })), null);
    assert.equal(placeReturn("router", "router"), "check", "behind a node linked over Wi-Fi it may read the same");
    assert.equal(placeReturn("node", "router"), "changed");
    assert.equal(placeReturn("router", "node"), "changed");
    assert.equal(placeReturn("node", "node"), "check");
    assert.equal(placeReturn(null, "router"), "check");
    assert.equal(placeReturn("node", null), "check");
  });

  it("tells an unread list from one that restricts nobody", () => {
    assert.equal(listRestricts(lists(1, [PHONE]), "wifi", PHONE), true);
    assert.equal(listRestricts(lists(1, []), "wifi", PHONE), false);
    assert.equal(listRestricts(lists(1, [], { wifiUnavailable: true }), "wifi", PHONE), null);
    assert.equal(listRestricts(null, "wifi", PHONE), null);
    assert.equal(listRestricts(lists(1, []), "firewall", PHONE), null, "this router's firewall list was never read");
    const firewall = (active: boolean) => lists(1, [], { firewallMacFilter: { policy: "deny", maxEntries: 32, mainSwitch: true, macFilterSwitch: true, entries: [{ macAddress: PHONE, active }] } });
    assert.equal(listRestricts(firewall(true), "firewall", PHONE), true);
    assert.equal(listRestricts(firewall(false), "firewall", PHONE), false, "an entry switched off restricts nobody");
  });

  it("dates each part by its own reading, and never lends an unread part the time of a change", () => {
    const firewallMacFilter = { policy: "deny", maxEntries: 32, mainSwitch: true, macFilterSwitch: true, entries: [] } as const;
    const whole = lists(5000, [], { firewallMacFilter: { ...firewallMacFilter, entries: [] } });
    const times = (s: AccessControlSnapshot) => (["wifi", "firewall", "timeRules"] as const).map(part => partReadAt(s, part));
    assert.deepEqual(times(whole), [5000, 5000, 5000], "one full read");
    assert.deepEqual(times({ ...whole, readAtMs: { wifi: 5000, firewall: 2000, timeRules: 1000 } }), [5000, 2000, 1000]);
    const partial = { ...whole, readAtMs: { wifi: 5000 } };
    assert.deepEqual(times(partial), [5000, null, null]);
    assert.equal(listRestricts(partial, "firewall", PHONE), null, "no usable reading, no answer");
    assert.deepEqual(times(lists(5000, [], { wifiUnavailable: true, firewallMacFilter: null, timeRules: { supported: false, maxRules: 0, rules: [] } })), [null, null, null]);
    assert.equal(partReadAt(lists(5000, []), "firewall"), null);
    assert.equal(partReadAt(null, "wifi"), null);
    const trail = new AccessTrail();
    trail.changed({ ...lists(5000, [PHONE]), readAtMs: { wifi: 4000 } }, "wifi", [PHONE]);
    assert.equal(trail.recent("router-a")[0]?.atMs, 4000);
  });

  it("warns of new restrictions only where the planned firewall list adds one", () => {
    const table = (policy: "allow" | "deny", ...rows: [string, boolean][]): FirewallTable => ({ policy, maxEntries: 32, entries: rows.map(([macAddress, active]) => ({ macAddress, active })) });
    const phone: [string, boolean] = [PHONE, true];
    const other: [string, boolean] = [OTHER, true];
    assert.equal(restrictsMore(table("deny"), table("deny", phone)), true, "added to the deny list");
    assert.equal(restrictsMore(table("deny", phone), table("deny")), false, "removed from the deny list");
    assert.equal(restrictsMore(table("allow", phone, other), table("allow", phone)), true, "removed from the allow list");
    assert.equal(restrictsMore(table("allow", phone), table("allow", phone, other)), false, "added to the allow list");
    assert.equal(restrictsMore(table("deny"), table("allow", phone)), true, "the allow list restricts every other device");
    assert.equal(restrictsMore(table("allow", phone), table("deny")), false, "an empty deny list restricts nobody");
    assert.equal(restrictsMore(table("allow", phone, [OTHER, false]), table("allow", phone)), false, "an inactive entry let nobody through");
  });

  it("sets a running plan against device lists only where its start is known", () => {
    const createdAt = 2000;
    const since = planSince({ createdAt, timing: { kind: "pause", minutes: 30 } });
    assert.equal(since, createdAt);
    assert.equal(deviceSample(topology(1900, [host()]), PHONE, since ?? 0).state, "waiting", "read before the pause: not proof that it failed");
    assert.equal(planSince({ createdAt, timing: { kind: "bedtime", weekMask: "1111111", startTime: "22:00", endTime: "07:00" } }), null);
  });

  it("notices another router through the gap in which none is known", () => {
    const other = routerWatch("router-a");
    assert.equal(other(undefined), false);
    assert.equal(other("router-a"), false, "the same one again");
    assert.equal(other(undefined), false);
    assert.equal(other("router-b"), true);
    assert.equal(other("router-b"), false, "told once");
    const late = routerWatch(undefined);
    assert.equal(late("router-a"), false, "the first one seen");
    assert.equal(late("router-b"), true);
  });

  it("keeps where a device was through its absence, so a different place shows after the list is restored", () => {
    const trail = new AccessTrail();
    trail.saw(topology(1000, [host(NODE)]), PHONE);
    trail.changed(lists(2000, [PHONE]), "wifi", [PHONE]);
    assert.deepEqual(trail.recent("router-a"), [{ layer: "wifi", macAddress: PHONE, restricted: true, atMs: 2000, before: "node" }]);

    trail.saw(topology(3000, [host({ ...NODE, active: false })]), PHONE);
    trail.changed(lists(4000, []), "wifi", [PHONE]);
    const [restored] = trail.recent("router-a");
    assert.deepEqual(restored, { layer: "wifi", macAddress: PHONE, restricted: false, atMs: 4000, before: "node" });
    assert.equal(trail.recent("router-a").length, 1, "one row per list and device");
    // The list is back, the device not yet, and then it is, elsewhere: three results in turn
    assert.equal(deviceSample(topology(3500, [host(NODE)]), PHONE, restored.atMs).state, "waiting");
    assert.equal(deviceSample(topology(5000, []), PHONE, restored.atMs).state, "offline");
    const back = deviceSample(topology(6000, [host()]), PHONE, restored.atMs);
    assert.equal(back.state, "online");
    assert.equal(placeReturn(restored.before, back.place), "changed");
  });

  it("forgets a place the router stopped naming, and everything about another router", () => {
    const trail = new AccessTrail();
    trail.saw(topology(1000, [host()]), PHONE);
    assert.equal(trail.place("router-a", PHONE), "router");
    trail.saw(topology(2000, [host({ layer2Interface: "" })]), PHONE);
    assert.equal(trail.place("router-a", PHONE), null);
    trail.saw(topology(3000, [host()]), PHONE);
    trail.changed(lists(4000, [PHONE]), "wifi", [PHONE]);
    assert.equal(trail.place("router-b", PHONE), null);
    assert.deepEqual(trail.recent("router-b"), []);
    assert.deepEqual(trail.recent(undefined), []);
    trail.changed(lists(5000, [OTHER], { routerRevision: "router-b" }), "wifi", [OTHER]);
    assert.deepEqual(trail.recent("router-b").map(c => c.macAddress), [OTHER]);
    assert.deepEqual(trail.recent("router-a"), []);
    assert.equal(trail.place("router-a", PHONE), null);
  });

  it("records only what a read list shows, and keeps the last five", () => {
    const trail = new AccessTrail();
    trail.changed(null, "wifi", [PHONE]);
    trail.changed(lists(1, [PHONE]), "firewall", [PHONE]);
    trail.changed(lists(1, [PHONE]), "wifi", ["invalid"]);
    assert.deepEqual(trail.recent("router-a"), []);
    const macs = Array.from({ length: 7 }, (_, i) => `02:00:5E:10:00:1${i}`);
    trail.changed(lists(2, macs), "wifi", macs);
    assert.deepEqual(trail.recent("router-a").map(c => c.macAddress), macs.slice(2).reverse());
  });

  it("says in both languages which way a window works, who ends it, and what was not tested", () => {
    const zh = ACCESS_TEXT["zh-CN"];
    const en = ACCESS_TEXT.en;
    assert.match(zh.rules_desc, /允许上网.*每周.*15 分钟.*路由器自己执行/);
    assert.match(en.rules_desc, /allowed.*every week.*15-minute.*router enforces/);
    assert.match(zh.fw_warn, /已经建立的连接.*新的连接.*不代表/);
    assert.match(en.fw_warn, /already open.*New ones.*does not mean/);
    for (const text of [...Object.values(zh), ...Object.values(en)]) assert.doesNotMatch(text, /立即断|完全断网|immediately cut|completely offline/i);
    assert.match(zh.unblock_body, /一般会.*几分钟.*换一个 Mesh 节点.*手动/);
    assert.match(en.unblock_body, /usually.*few minutes.*different Mesh node.*by hand/);
    assert.match(zh.rule_done, /时段限制的是上网，设备仍会显示在线/);
    assert.match(en.rule_done, /Submitted.*still shows as online/);
    assert.match(zh.ev_internet, /没有检测/);
    assert.match(en.ev_internet, /has not tested/);
    for (const kind of ["pause", "grant", "bedtime", "online"] as const) {
      assert.match(zhSchedule[`rule_${kind}`], /(限制|允许).*由烽燧/);
      assert.match(enSchedule[`rule_${kind}`], /(Restricted|Allowed).*FengSui/);
    }
    assert.match(zhSchedule.native, /允许上网.*路由器自己执行/);
    assert.match(enSchedule.native, /allows.*The router enforces/);
  });
});
