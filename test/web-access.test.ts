import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHostInfoJson, parseHostListXml } from "../src/protocols/hilink/parsers.ts";
import type { TerminalHostEntry, TimeRule } from "../src/api-contract.ts";
import { QUARTER_TIMES, dayNames, formatWeekMask, hostLink, isOvernight, previewGuard, rulesByDevice, scheduleTargets, sameScheduleTarget, wifiListCandidates, wifiListNote } from "../web/src/core/access-view.ts";

/** RFC 7042 documentation MACs only (AGENTS.md 铁律二). */
function host(mac: string, over: Partial<TerminalHostEntry> = {}): TerminalHostEntry {
  return {
    macAddress: mac,
    displayName: mac.slice(-2),
    active: true,
    interfaceType: "Wireless",
    layer2Interface: "SSID1",
    frequency: "5GHz",
    medium: "WIFI_5G",
    negotiatedRateMbps: 866,
    rssi: 30,
    ipv4Address: "192.168.8.20",
    ipv6Addresses: [],
    ipv6Active: false,
    addressSource: "DHCP",
    leaseTimeRemainingSec: 3600,
    associatedTimeSec: 60,
    isLocalDevice: false,
    ...over,
  };
}

describe("web core: access-control view helpers", () => {
  it("uses the same eligible devices for new windows and scheduled access", () => {
    const mac = (n: number) => `00:00:5E:00:53:0${n}`;
    const hosts = [1, 2, 3, 4].map(n => host(mac(n)));
    hosts.push(host(mac(3), { isLocalDevice: true, active: false }), host("invalid"));
    const guard = { daemonHostMac: mac(1), requesterMac: mac(2).replaceAll(":", "-").toLowerCase() };
    assert.deepEqual([...scheduleTargets(hosts, guard).keys()], [mac(4)]);
    assert.equal(scheduleTargets(hosts, null).size, 0);
  });

  it("checks the displayed and original router names when confirming a scheduled target", () => {
    const target = host("00:00:5E:00:53:01", { displayName: "Local", routerDisplayName: "Original" });
    assert.ok(sameScheduleTarget(target, { ...target, leaseTimeRemainingSec: 8 }));
    assert.ok(!sameScheduleTarget(target, undefined));
    assert.ok(!sameScheduleTarget(host("invalid"), host("invalid")));
    assert.ok(!sameScheduleTarget(target, { ...target, displayName: "Renamed" }));
    assert.ok(!sameScheduleTarget(target, { ...target, routerDisplayName: "Changed" }));
    assert.ok(!sameScheduleTarget(target, { ...target, macAddress: "00:00:5E:00:53:02" }));
  });

  it("offers Wi-Fi only with wireless evidence and protects an administrator on an unknown link", () => {
    const rows = [{}, { InterfaceType: "Other", Layer2Interface: "LAN1" }, { InterfaceType: "Wireless", Layer2Interface: "LAN1" },
      { InterfaceType: "wifi7-mld" }, { Layer2Interface: "SSID1" }, { Frequency: "6GHz" }, { Frequency: "5GHz" },
      { Frequency: "2.4GHz" }, { InterfaceType: "Ethernet", Frequency: "5GHz" }];
    const hosts = parseHostInfoJson(JSON.stringify(rows.map((row, i) => ({
      ...row, MACAddress: `00:00:5E:00:53:0${i + 1}`, Active: true,
    }))), { sanitize: false });
    assert.deepEqual(hosts.map(hostLink), ["unknown", "unknown", "mesh-wifi", "wifi", "wifi", "wifi", "wifi", "wifi", "wired"]);
    assert.deepEqual(wifiListCandidates(hosts, []), hosts.slice(2, 8));
    const guard = previewGuard({ daemonHostMac: hosts[0]!.macAddress, requesterMac: null }, hosts);
    assert.ok(guard.protectedDevices[0]!.wireless);
    assert.equal(guard.onlineWifiMacs.length, 6);
    const xml = "<response><Hosts><Host><MACAddress>00:00:5E:00:53:01</MACAddress></Host></Hosts></response>";
    assert.equal(parseHostListXml(xml, { wifiOnly: false })?.[0]?.medium, "UNKNOWN");
    assert.equal(parseHostListXml(xml, { wifiOnly: true })?.[0]?.medium, "WIFI_OTHER");
  });

  it("offers the router UI's 15-minute grid and labels weekly masks", () => {
    assert.equal(QUARTER_TIMES.length, 96);
    assert.deepEqual([QUARTER_TIMES[0], QUARTER_TIMES[1], QUARTER_TIMES.at(-1)], ["00:00", "00:15", "23:45"]);
    assert.deepEqual(dayNames("en").slice(0, 2), ["Mon", "Tue"]);
    assert.equal(formatWeekMask("1111111", "zh-CN"), "每天");
    assert.equal(formatWeekMask("1111100", "zh-CN"), "周一至周五");
    assert.equal(formatWeekMask("0000011", "en"), "Weekends");
    assert.equal(formatWeekMask("1010100", "en"), "Mon, Wed, Fri");
    assert.equal(formatWeekMask("0100001", "zh-CN"), "周二、周日");
    assert.equal(isOvernight("22:00", "06:30"), true);
    assert.equal(isOvernight("08:00", "21:00"), false);
  });

  it("groups rules per device and builds the planner guard from the topology", () => {
    const rule = (id: string, mac: string, start: string): TimeRule => ({ id, enabled: true, devices: [{ macAddress: mac, name: id }], weekMask: "1111111", startTime: start, endTime: "23:00" });
    const groups = rulesByDevice([rule("2", "00:00:5E:00:53:03", "09:00"), rule("1", "00:00:5E:00:53:03", "07:00"), rule("3", "00:00:5E:00:53:04", "08:00")]);
    assert.deepEqual([...groups.keys()], ["00:00:5E:00:53:03", "00:00:5E:00:53:04"]);
    assert.deepEqual(groups.get("00:00:5E:00:53:03")?.map((r) => r.id), ["1", "2"], "earliest window first");

    const hosts = [
      host("00:00:5E:00:53:01", { medium: "LAN_1000M", isLocalDevice: true }),
      host("00:00:5E:00:53:02"),
      host("00:00:5E:00:53:03", { active: false }),
    ];
    assert.deepEqual(previewGuard({ daemonHostMac: "00:00:5E:00:53:01", requesterMac: "00:00:5E:00:53:02" }, hosts), {
      protectedDevices: [
        { macAddress: "00:00:5E:00:53:01", reason: "daemon-host", wireless: false },
        { macAddress: "00:00:5E:00:53:02", reason: "requester", wireless: true },
      ],
      onlineWifiMacs: ["00:00:5E:00:53:02"],
    });
    assert.deepEqual(previewGuard(null, []), { protectedDevices: [], onlineWifiMacs: [] });
  });

  it("tells wired devices, Wi-Fi devices and Wi-Fi devices behind a Mesh node apart", () => {
    assert.equal(hostLink(host("00:00:5E:00:53:01", { interfaceType: "Ethernet", layer2Interface: "LAN1", frequency: "", medium: "LAN_1000M" })), "wired");
    assert.equal(hostLink(host("00:00:5E:00:53:02")), "wifi");
    // Wi-Fi 7 multi-link devices are Wi-Fi devices too
    assert.equal(hostLink(host("00:00:5E:00:53:03", { interfaceType: "wifi7-mld", layer2Interface: "SSID5" })), "wifi");
    // A phone on the Mesh node's Wi-Fi: the router reports it as wireless, behind the node's LAN port
    assert.equal(hostLink(host("00:00:5E:00:53:04", { layer2Interface: "LAN1", frequency: "", medium: "WIFI_OTHER" })), "mesh-wifi");
    assert.equal(hostLink(host("00:00:5E:00:53:05", { layer2Interface: "lan2", frequency: "", medium: "WIFI_OTHER" })), "mesh-wifi");
    // A bare "SSID" or no interface at all is still the router's own Wi-Fi
    assert.equal(hostLink(host("00:00:5E:00:53:06", { layer2Interface: "SSID" })), "wifi");
    assert.equal(hostLink(host("00:00:5E:00:53:07", { layer2Interface: "" })), "wifi");
    // A DHCP lease does not say how the device is connected
    assert.equal(hostLink(host("00:00:5E:00:53:08", { interfaceType: "", layer2Interface: "", medium: "UNKNOWN" })), "unknown");
  });

  it("prefers the current link for each MAC in both orders, keeping offline-only choices and every guard", () => {
    const mac = "00:00:5E:00:53:06";
    for (const reverse of [true, false]) {
      for (const wireless of [true, false]) {
        const lan = host(mac.toLowerCase(), { medium: "LAN_1000M", active: !wireless, displayName: "LAN" });
        const wifi = host(mac, { active: wireless, displayName: "Wi-Fi" });
        const rows = reverse ? [lan, wifi] : [wifi, lan];
        assert.deepEqual(wifiListCandidates(rows, []), wireless ? [wifi] : []);
        assert.equal(wifiListNote(rows, mac), wireless ? null : "wired");
        lan.active = wifi.active = true;
        assert.deepEqual(wifiListCandidates(rows, []), []);
        assert.equal(wifiListNote(rows, mac), "wired");
        assert.ok(previewGuard(null, rows).onlineWifiMacs.includes(mac));
        lan.active = wifi.active = false;
        assert.deepEqual(wifiListCandidates(rows, []), [wifi]);
        assert.equal(wifiListNote(rows, mac), null);
      }
    }
  });

  it("offers only Wi-Fi devices for the Wi-Fi list and notes what it cannot do", () => {
    const hosts = [
      host("00:00:5E:00:53:01", { interfaceType: "Ethernet", layer2Interface: "LAN1", medium: "LAN_1000M" }),
      host("00:00:5E:00:53:02"),
      host("00:00:5E:00:53:03", { layer2Interface: "LAN1", frequency: "", medium: "WIFI_OTHER" }),
      host("00:00:5E:00:53:04", { interfaceType: "", medium: "UNKNOWN" }),
      host("00:00:5E:00:53:05", { interfaceType: "wifi7-mld", active: false }),
    ];
    assert.deepEqual(
      wifiListCandidates(hosts, []).map((x) => x.macAddress),
      ["00:00:5E:00:53:02", "00:00:5E:00:53:03", "00:00:5E:00:53:05"],
      "wired and unknown devices are left out"
    );
    assert.deepEqual(
      wifiListCandidates(hosts, ["00:00:5e:00:53:02"]).map((x) => x.macAddress),
      ["00:00:5E:00:53:03", "00:00:5E:00:53:05"],
      "devices already on the list are left out, whatever the MAC's case"
    );
    assert.equal(wifiListNote(hosts, "00:00:5E:00:53:01"), "wired");
    assert.equal(wifiListNote(hosts, "00-00-5e-00-53-01"), "wired", "a typed MAC in another spelling still matches");
    assert.equal(wifiListNote(hosts, "00:00:5E:00:53:03"), "mesh");
    assert.equal(wifiListNote(hosts, "00:00:5E:00:53:02"), null);
    assert.equal(wifiListNote(hosts, "00:00:5E:00:53:04"), null, "a device of unknown link is not called wired");
    assert.equal(wifiListNote(hosts, "00:00:5E:00:53:99"), null, "a MAC no device has");
    assert.equal(wifiListNote(hosts, "not a mac"), null);
  });
});
