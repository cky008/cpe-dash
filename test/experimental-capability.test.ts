import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { nicknameRows } from "../src/protocols/hilink/host-identity.ts";
import { DEVICE_PROBE_PATHS, EXPERIMENTAL_PROBE_PATHS, PROBE_BUDGET_MS, PROBE_REQUEST_TIMEOUT_MS, type ProbeSession, deviceProfileOf, experimentalEvidence, isDeviceProbeResult, lockFreqRatsOf, probeDevice } from "../src/device-profile.ts";
import { DEFAULT_SESSION_MAX_HOLD_MS } from "../src/session-errors.ts";
import { DeviceAccess } from "../src/device-access.ts";
import { DEVICE_FEATURES, WRITE_FEATURES } from "../src/features.ts";
import { FAMILY_WRITE_FEATURES, ROUTER_FAMILIES, ROUTER_FAMILY_FACTS } from "../src/router-family.ts";
import { withoutRegistrations } from "./helpers/registrations.ts";

/**
 * Multi-model phase 3: what a model nobody verified shows of the writes FengSui could do there. The
 * probe asks more GETs, for what was not verified on the model (what the writes read first and read back), and each
 * generic write counts as supported when the probe found the endpoint it reads back, or for a
 * write-only endpoint the module it belongs to. Mocks and placeholders only.
 */

const NOW = "2026-11-03T08:00:00.000Z";

class FakeCpeError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`[CPE ${code}]`);
    this.name = "CpeApiError";
    this.code = code;
  }
}

function fakeSession(bodies: Readonly<Record<string, string>>): ProbeSession & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    loginScheme: "sha256",
    eccVerified: false,
    tokenFlow: "webserver-token",
    open: true,
    async get(apiPath: string): Promise<string> {
      asked.push(apiPath);
      const body = bodies[apiPath];
      if (body === undefined) throw new FakeCpeError("100002");
      return body;
    },
  };
}

/** An LTE router of another model, as the reference project's facts describe it (placeholders only). */
const B535: Readonly<Record<string, string>> = {
  "/api/user/state-login": "<response><State>-1</State><password_type>4</password_type></response>",
  "/api/device/information": "<response><DeviceName>B535-232</DeviceName><SoftwareVersion>11.0.1.2(H7SP2C00)</SoftwareVersion><Imei>860000000000000</Imei></response>",
  "/api/device/basic_information": "<response><devicename>B535-232</devicename></response>",
  "/api/net/net-feature-switch": "<response><reconnect_switch>1</reconnect_switch></response>",
  "/api/net/net-mode-list":
    "<response><LTEBandList><LTEBand><Name>All bands</Name><Value>7FFFFFFFFFFFFFFF</Value></LTEBand><LTEBand><Name>LTE BC1/BC3/BC7/BC8/BC20/BC32</Name><Value>800800C5</Value></LTEBand></LTEBandList></response>",
  "/api/net/net-mode": "<response><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>800800C5</LTEBand></response>",
  "/api/dialup/mobile-dataswitch": "<response><dataswitch>1</dataswitch></response>",
  "/api/sms/sms-count": "<response><LocalUnread>1</LocalUnread><LocalInbox>2</LocalInbox><LocalOutbox>1</LocalOutbox><LocalDraft>0</LocalDraft><LocalMax>500</LocalMax></response>",
  "/api/global/module-switch": "<response><ussd_enabled>1</ussd_enabled><sms_enabled>1</sms_enabled><statistic_enabled>1</statistic_enabled></response>",
};

/**
 * A model of the H168-383's web interface (the H165-383 of #71): on top of the B535's, the endpoints
 * the H168-383's locks, switches and access control read first and read back (placeholders only).
 */
const H165: Readonly<Record<string, string>> = {
  ...B535,
  "/api/device/information": "<response><DeviceName>H165-383</DeviceName><SoftwareVersion>4.4.0.1(H1600SP1C983)</SoftwareVersion></response>",
  "/api/net/lock-freq":
    "<response><lte_info><lock_mode>0</lock_mode><freq_infos></freq_infos><all_bands></all_bands></lte_info><nr_info><lock_mode>0</lock_mode><freq_infos></freq_infos><all_bands></all_bands></nr_info></response>",
  "/api/security/upnp": "<response><UpnpStatus>1</UpnpStatus></response>",
  "/api/security/dmz": "<response><DmzStatus>0</DmzStatus><DmzIPAddress></DmzIPAddress></response>",
  "/api/security/firewall-switch":
    "<response><FirewallMainSwitch>1</FirewallMainSwitch><FirewallIPFilterSwitch>0</FirewallIPFilterSwitch><FirewallWanPortPingSwitch>1</FirewallWanPortPingSwitch><firewallmacfilterswitch>0</firewallmacfilterswitch><firewallurlfilterswitch>0</firewallurlfilterswitch></response>",
  "/api/wlan/wlandbho": '{"MloEnable":false,"DbhoEnable":true}',
  "/api/device/antenna_set_type": "<response><antennasettype>0</antennasettype></response>",
  "/api/wlan/multi-macfilter-settings-ex": "<response><Ssids><Ssid><Index>0</Index></Ssid></Ssids><wifimacfilterstatus>2</wifimacfilterstatus><enable>0</enable></response>",
  "/api/system/HostInfo": "[]",
};

const H168: Readonly<Record<string, string>> = {
  "/api/user/state-login": "<response><State>-1</State><password_type>4</password_type></response>",
  "/api/device/information": "<response><DeviceName>H168-383</DeviceName><SoftwareVersion>4.4.0.1(H1006SP19C00)</SoftwareVersion></response>",
  "/api/net/net-mode-list": "<response><LTEBandList><LTEBand><Name>LTE BC1/LTE BC3</Name><Value>5</Value></LTEBand></LTEBandList></response>",
};

const without = (bodies: Readonly<Record<string, string>>, ...paths: string[]): Record<string, string> =>
  Object.fromEntries(Object.entries(bodies).filter(([p]) => !paths.includes(p)));

describe("experimental capability: the probe", () => {
  it("asks the GETs of a write's read side after the fixed list: all of them of a model nobody verified, on the H168-383 those of what was not verified on it", async () => {
    assert.deepEqual(
      [...EXPERIMENTAL_PROBE_PATHS],
      [
        "/api/net/net-mode",
        "/api/dialup/mobile-dataswitch",
        "/api/sms/sms-count",
        "/api/net/lock-freq",
        "/api/security/upnp",
        "/api/security/dmz",
        "/api/security/firewall-switch",
        "/api/wlan/wlandbho",
        "/api/device/antenna_set_type",
        "/api/wlan/multi-macfilter-settings-ex",
        "/api/system/HostInfo",
        "/api/security/feature-switch",
        "/api/security/lan-ip-filter",
        "/api/security/url-filter",
        "/api/security/virtual-servers",
        "/api/security/sip",
        "/config/global/config.xml",
        "/api/dhcp/settings",
        "/api/dhcp/static-addr-info",
      ]
    );
    for (const p of EXPERIMENTAL_PROBE_PATHS) assert.ok(!(DEVICE_PROBE_PATHS as ReadonlyArray<string>).includes(p));

    const other = fakeSession(B535);
    const probe = await probeDevice(other, { nowIso: NOW, origin: "startup" });
    assert.deepEqual(other.asked, [...DEVICE_PROBE_PATHS, ...EXPERIMENTAL_PROBE_PATHS]);
    // The B535 answers the first three; the rest are the H168-383's, which it does not have
    assert.deepEqual(
      probe.endpoints.slice(-EXPERIMENTAL_PROBE_PATHS.length).map((e) => [e.path, e.state === "supported"]),
      EXPERIMENTAL_PROBE_PATHS.map((p, i) => [p, i < 3])
    );
    assert.ok(isDeviceProbeResult(JSON.parse(JSON.stringify(probe))), "a stored probe with them reads back");

    const verified = fakeSession(H168);
    await probeDevice(verified, { nowIso: NOW, origin: "startup" });
    assert.deepEqual(
      verified.asked,
      [
        ...DEVICE_PROBE_PATHS,
        "/api/security/upnp",
        "/api/security/feature-switch",
        "/config/global/config.xml",
      ],
      "only what the UPnP port list and the router log go by: nothing its verified locks, switches, lists and LAN settings would be judged by"
    );

    const nameless = fakeSession(without(B535, "/api/device/information", "/api/device/basic_information"));
    await probeDevice(nameless, { nowIso: NOW, origin: "startup" });
    assert.deepEqual(nameless.asked, [...DEVICE_PROBE_PATHS], "a router that names no model gets nothing more");
  });

  it("stays inside the session budget on a router that leaves unknown endpoints hanging", async () => {
    // Every GET takes its full timeout: the clock moves by what each one was given
    let now = 0;
    const given: Array<[string, number]> = [];
    const hanging: ProbeSession = {
      loginScheme: "sha256",
      eccVerified: false,
      tokenFlow: "webserver-token",
      open: true,
      async get(apiPath: string, _headers?: Record<string, string>, timeoutMs?: number): Promise<string> {
        given.push([apiPath, timeoutMs ?? -1]);
        // It names itself and leaves everything else hanging
        const body = apiPath === "/api/device/information" ? B535[apiPath] : undefined;
        if (body !== undefined) return body;
        now += timeoutMs ?? 0;
        throw new Error("timed out");
      },
    };
    const probe = await probeDevice(hanging, { nowIso: NOW, origin: "startup", clock: () => now });
    assert.ok(now <= PROBE_BUDGET_MS, `${now} ms`);
    assert.ok(given.every(([, ms]) => ms > 0 && ms <= PROBE_REQUEST_TIMEOUT_MS), "no GET gets more than its own timeout or what is left");
    // What was never sent is unknown, and the identification still stands
    const sent = new Set(given.map(([path]) => path));
    const unsent = probe.endpoints.filter((e) => !sent.has(e.path));
    assert.ok(unsent.length > 0 && unsent.every((e) => e.state === "unknown" && e.code === null));
    assert.deepEqual(probe.endpoints.map((e) => e.path), [...DEVICE_PROBE_PATHS, ...EXPERIMENTAL_PROBE_PATHS], "every endpoint has its line");
    assert.equal(probe.identity.model, "B535-232");
    assert.ok(PROBE_BUDGET_MS + 10_000 <= DEFAULT_SESSION_MAX_HOLD_MS, "room for the login and the logout");
  });

  it("keeps their structure but no value: a switch or a count is not allowlisted", async () => {
    const probe = await probeDevice(fakeSession(B535), { nowIso: NOW, origin: "startup" });
    const probe165 = await probeDevice(fakeSession(H165), { nowIso: NOW, origin: "startup" });
    assert.ok(probe.observations.filter((o) => o.path === "/api/net/lock-freq").every((o) => o.fields.length === 0), "a refused read leaves no structure");
    const observed = probe165.observations.filter((o) => (EXPERIMENTAL_PROBE_PATHS as ReadonlyArray<string>).includes(o.path) && o.format === "xml");
    assert.equal(observed.length, 9);
    assert.ok(observed.every((o) => o.fields.length > 0 && o.fields.every((f) => f.value === undefined)));
    // JSON answers are only classified: no field of the host list or of Wi-Fi 7
    assert.ok(probe165.observations.filter((o) => o.format === "json").every((o) => o.fields.length === 0));
    assert.deepEqual(observed.find((o) => o.path === "/api/dialup/mobile-dataswitch")?.fields, [{ tag: "dataswitch", shape: "int", count: 1 }]);
  });

  it("reads an entry that stands for all bands as no band at all", async () => {
    const probe = await probeDevice(fakeSession(B535), { nowIso: NOW, origin: "startup" });
    assert.deepEqual(probe.lteBands, [1, 3, 7, 8, 20, 32]);
    const allOnly = await probeDevice(
      fakeSession({ ...B535, "/api/net/net-mode-list": "<response><LTEBandList><LTEBand><Name>All</Name><Value>7fffffffffffffff</Value></LTEBand></LTEBandList></response>" }),
      { nowIso: NOW, origin: "startup" }
    );
    assert.equal(allOnly.lteBands, null, "a list that only says 'all' names no band FengSui could check a lock against");
  });
});

const LAN_ANSWERS = {
  "/api/security/sip": "<response><SipStatus>1</SipStatus><SipPort>5060</SipPort></response>",
  "/api/security/virtual-servers": "<response><Servers/></response>",
  "/api/security/url-filter": "<response><urlfilters/></response>",
  "/api/security/feature-switch": "<response><ipv6_enable>1</ipv6_enable></response>",
  "/api/security/lan-ip-filter": "<response><IPFilters/></response>",
  "/api/dhcp/settings": "<response><DhcpIPAddress/><DhcpLanNetmask/><DhcpStatus>1</DhcpStatus></response>",
  "/api/dhcp/static-addr-info": "<response><Hosts/></response>",
};

describe("LAN panels", () => {
  it("opens IP rules by default only on a router offering the menu and list, keeping reads after opt-out", async () => {
    const device = new DeviceAccess();
    device.see("B535-232", null);
    const answers = { ...B535, ...LAN_ANSWERS, "/api/system/HostInfo": "[]" };
    device.noteProbe(await probeDevice(fakeSession(answers), { nowIso: NOW, origin: "startup" }));
    assert.equal(device.writeState("ipFilter"), "enabled");
    device.setDisabledWrites([{ model: "B535-232", feature: "ipFilter" }]);
    assert.equal(device.writeState("ipFilter"), "disabled");
    assert.ok(device.lanSections.includes("ipFilter"));
    device.setDisabledWrites([]);
    assert.equal(device.writeState("ipFilter"), "enabled");
    for (const path of ["/api/security/feature-switch", "/api/security/lan-ip-filter"]) {
      const probe = await probeDevice(fakeSession(Object.fromEntries(Object.entries(answers).filter(([key]) => key !== path))), { nowIso: NOW, origin: "startup" });
      device.noteProbe(probe);
      assert.equal(device.writeState("ipFilter"), "unsupported");
      assert.equal(device.lanSections.includes("ipFilter"), false);
    }
  });

  it("offers domain filtering where the list is refused but the menu names its options: the H168-383 with that filter off", async () => {
    const device = new DeviceAccess();
    device.see("B535-232", null);
    const menuOf = (entry: string) => `<config><advanceset><security><lanipfilter>lanipfilter</lanipfilter>${entry}</security></advanceset></config>`;
    const see = async (features: string, list: boolean, menu = menuOf("<urlfilter>urlfilter</urlfilter>")) => {
      const answers = { ...B535, ...LAN_ANSWERS, "/api/system/HostInfo": "[]", "/api/security/feature-switch": `<response>${features}</response>`, ...(menu ? { "/config/global/config.xml": menu } : {}) };
      const session = fakeSession(list ? answers : without(answers, "/api/security/url-filter"));
      device.noteProbe(await probeDevice(session, { nowIso: NOW, origin: "startup" }));
      return [device.writeState("domainFilter"), device.lanSections.includes("domainFilter")];
    };
    const options = "<url_whitelist_display>1</url_whitelist_display><url_devmac_enable>1</url_devmac_enable>";
    assert.deepEqual(await see(options, false), ["enabled", true]);
    assert.deepEqual(await see("<ipv6_enable>1</ipv6_enable>", true), ["enabled", true], "the list itself is enough");
    assert.deepEqual(await see("<ipv6_enable>1</ipv6_enable>", false), ["unsupported", false]);
    // The options count only beside a menu that shows the page: a router without the filter may name them as 0
    const zero = options.replaceAll(">1<", ">0<");
    const cut = menuOf("<urlfilter>1</urlfilter>" + "<lanipfilter>1</lanipfilter>".repeat(401));
    for (const menu of ["", "<config><other/></config>", menuOf(""), menuOf("<urlfilter>0</urlfilter>"), cut]) {
      for (const features of [options, zero]) assert.deepEqual(await see(features, false, menu), ["unsupported", false], menu.slice(0, 120));
    }
    assert.deepEqual(await see(zero, true, ""), ["enabled", true], "an older layout still goes by the list itself");
  });

  it("honours a recognised security menu even if an endpoint answers for a hidden feature", async () => {
    const device = new DeviceAccess();
    device.see("B535-232", null);
    const security = "/config/global/config.xml";
    for (const [yes, no] of [["ipFilter", "domainFilter"], ["sipAlg", "portForward"]] as const) {
      const tag = yes === "ipFilter" ? "lanipfilter" : "sipalgsettings";
      const menu = "<config><advanceset><security><" + tag + ">" + tag + "</" + tag + ">" +
        "<urlfilter>0</urlfilter><unknown>Desk</unknown></security></advanceset></config>";
      const sample = { ...B535, ...LAN_ANSWERS, "/api/system/HostInfo": "[]", [security]: menu };
      const probe = await probeDevice(fakeSession(sample), { nowIso: NOW, origin: "startup" });
      device.noteProbe(probe);
      assert.equal(device.writeState(yes), "enabled");
      assert.ok(device.lanSections.includes(yes));
      assert.equal(device.writeState(no), "unsupported");
      assert.ok(!device.lanSections.includes(no));
      assert.doesNotMatch(JSON.stringify(probe.observations.find(r => r.path === security)), /Desk|unknown/);
    }
    const fallback = fakeSession({ ...B535, ...LAN_ANSWERS, "/api/system/HostInfo": "[]", [security]: "<config><other/></config>" });
    device.noteProbe(await probeDevice(fallback, { nowIso: NOW, origin: "startup" }));
    assert.equal(device.writeState("ipFilter"), "enabled", "an unrecognised layout is not evidence that a feature is hidden");
  });

  for (const prefix of [true, false]) {
    it(`honours explicit visibility bits ${prefix ? "before" : "after"} a large unrelated configuration`, async () => {
      const device = new DeviceAccess();
      device.see("B535-232", null);
      const path = "/config/global/config.xml";
      const flags = "<advanceset><security><sipalgsettings>0</sipalgsettings><lanipfilter>1</lanipfilter></security></advanceset><systemlog_enabled>1</systemlog_enabled>";
      const others = "<unrelated>extra</unrelated>".repeat(500);
      const body = "<config>" + (prefix ? flags + others : others + flags) + "</config>";
      const probe = await probeDevice(fakeSession({ ...B535, ...LAN_ANSWERS, "/api/system/HostInfo": "[]", [path]: body }), { nowIso: NOW, origin: "startup" });
      device.noteProbe(probe);
      assert.equal(device.writeState("sipAlg"), "unsupported");
      assert.ok(!device.lanSections.includes("sipAlg"));
      assert.equal(device.writeState("ipFilter"), "enabled");
      assert.ok(device.lanSections.includes("routerLog"));
      const entry = probe.observations.find(r => r.path === path);
      assert.equal(entry?.truncated, false);
      assert.doesNotMatch(JSON.stringify(entry), /unrelated|extra/);
    });
  }

  it("keeps a truncated menu distinct from a firmware without any menu", async () => {
    const device = new DeviceAccess();
    device.see("B535-232", null);
    const path = "/config/global/config.xml";
    const body = "<config><systemlog_enabled>1</systemlog_enabled><advanceset><security><sipalgsettings>1</sipalgsettings>" +
      "<lanipfilter>1</lanipfilter>".repeat(401) + "<sipalgsettings>0</sipalgsettings></security></advanceset></config>";
    const probe = await probeDevice(fakeSession({ ...B535, ...LAN_ANSWERS, "/api/system/HostInfo": "[]", [path]: body }), { nowIso: NOW, origin: "startup" });
    device.noteProbe(probe);
    assert.ok(probe.observations.find(r => r.path === path)?.truncated);
    assert.equal(device.writeState("sipAlg"), "unsupported");
    assert.ok(!device.lanSections.includes("sipAlg"));
    assert.ok(!device.lanSections.includes("routerLog"));
  });

  it("uses only the explicit router log menu flag during discovery and never requests the log itself", async () => {
    const device = new DeviceAccess();
    device.see("B535-232", null);
    const on = "<systemlog_enabled>1</systemlog_enabled>";
    for (const [body, enabled] of [
      ["<?xml version='1.0'?><config>" + on + "<Other>2</Other></config>", true],
      ["<config><systemlog_enabled>0</systemlog_enabled></config>", false],
      ["<config>" + on + on + "</config>", false],
      ["<config><Other>" + on + "</Other></config>", false],
      ["<html>" + on + "</html>", false],
      ["<config>" + on, false],
    ] as const) {
      const session = fakeSession({ ...B535, "/config/global/config.xml": body });
      const probe = await probeDevice(session, { nowIso: NOW, origin: "startup" });
      device.noteProbe(probe);
      assert.equal(device.lanSections.includes("routerLog"), enabled);
      assert.equal(deviceProfileOf(probe).capabilities.features.routerLog.state === "supported", enabled);
      assert.ok(!session.asked.includes("/api/log/loginfo"));
      assert.doesNotMatch(JSON.stringify(probe.observations.find(r => r.path === "/config/global/config.xml")), /Other/);
    }
    device.see("H168-383", null);
    assert.ok(!device.lanSections.includes("routerLog"));
  });

  it("requires the UPnP display bit and switch without collecting port mappings or unknown flag values during identification", async () => {
    const device = new DeviceAccess();
    device.see("B535-232", null);
    for (const [bit, switchPresent] of [["0", true], ["1", true], ["1", false], ["2", true]] as const) {
      const fake = fakeSession({ ...B535,
        "/api/security/feature-switch": "<response><upnp_portmapping_display>" + bit + "</upnp_portmapping_display><unrelated>3</unrelated></response>",
        ...(switchPresent ? { "/api/security/upnp": "<response><UpnpStatus>1</UpnpStatus></response>" } : {}),
      });
      const probe = await probeDevice(fake, { nowIso: NOW, origin: "startup" });
      device.noteProbe(probe);
      assert.equal(device.lanSections.includes("upnpMappings"), bit === "1" && switchPresent);
      assert.ok(!fake.asked.includes("/api/ntwk/lan_upnp_portmapping"));
      const item = probe.observations.find(r => r.path === "/api/security/feature-switch");
      assert.equal(item?.fields.find(f => f.tag === "unrelated")?.value, undefined);
    }
    device.see("H168-383", null);
    assert.equal(device.readState("upnpMappings").state, "unknown");
    assert.ok(!device.lanSections.includes("upnpMappings"));
  });

  it("can show a pool alone but needs both DHCP reads and HostInfo to offer a write", async () => {
    const device = new DeviceAccess();
    device.see("B535-232", null);
    for (const [hasPool, hasTable, hasHosts] of [[true, true, true], [true, false, true], [false, true, true], [false, false, true], [true, true, false]]) {
      const probe = await probeDevice(fakeSession({
        ...B535,
        ...(hasPool ? { "/api/dhcp/settings": LAN_ANSWERS["/api/dhcp/settings"] } : {}),
        ...(hasTable ? { "/api/dhcp/static-addr-info": LAN_ANSWERS["/api/dhcp/static-addr-info"] } : {}),
        ...(hasHosts ? { "/api/system/HostInfo": "[]" } : {}),
      }), { nowIso: NOW, origin: "startup" });
      device.noteProbe(probe);
      assert.equal(device.snapshot().lanSections?.includes("dhcp") ?? false, hasPool || hasTable);
      assert.equal(device.writeState("dhcpReservation"), hasPool && hasTable && hasHosts ? "enabled" : "unsupported");
    }
    device.see("H168-383", null);
    assert.deepEqual(device.snapshot().lanSections ?? [], ["dhcp", "ipFilter", "domainFilter", "portForward", "sipAlg"], "what is verified on it, and nothing of the other model's answers");
  });
});

describe("experimental capability: evidence per write", () => {
  it("finds every generic write on a router that shows them all", async () => {
    // Huawei's facts give each of its generic writes a sign, and no other write one
    const signed = Object.keys(ROUTER_FAMILY_FACTS.huawei.probe ?? {});
    assert.deepEqual(signed, [
      "bandLock", "cellLock", "securitySwitches", "wifi", "antenna", "deviceNickname", "dhcpReservation", "ipFilter", "domainFilter", "portForward", "sipAlg", "firewallMacFilter", "accessControl",
      "reboot", "reconnect", "mobileData", "smsWrite", "networkMode", "operatorSelect", "roaming", "trafficReset", "ussd",
    ]);
    assert.deepEqual([...ROUTER_FAMILY_FACTS.huawei.writes].sort(), [...signed].sort());
    // A sign names only endpoints the probe reads; no driver family needs one (their writes open by the facts)
    const probed: ReadonlySet<string> = new Set([...DEVICE_PROBE_PATHS, ...EXPERIMENTAL_PROBE_PATHS]);
    for (const sign of Object.values(ROUTER_FAMILY_FACTS.huawei.probe ?? {})) {
      for (const answer of [...(sign.all ?? []), ...(sign.any ?? [])]) assert.ok(probed.has(answer.path), answer.path);
      if (sign.enabledSwitch) assert.ok(probed.has(sign.enabledSwitch.path), sign.enabledSwitch.path);
    }
    for (const family of ROUTER_FAMILIES.filter((f) => f !== "huawei")) assert.equal(ROUTER_FAMILY_FACTS[family].probe, undefined, family);
    for (const family of ROUTER_FAMILIES) for (const feature of ROUTER_FAMILY_FACTS[family].writes) assert.ok((FAMILY_WRITE_FEATURES as ReadonlyArray<string>).includes(feature) && (WRITE_FEATURES as ReadonlyArray<string>).includes(feature), `${family} ${feature}`);
    const all = { ...H165, ...LAN_ANSWERS,
      "/api/system/HostInfo": JSON.stringify([{ ID: "unit3", MACAddress: "02:00:5E:10:00:02", ActualName: "Desk" }]),
      "/api/global/module-switch": (H165["/api/global/module-switch"] ?? "").replace("</response>", "<fw_macfilter_enabled>1</fw_macfilter_enabled></response>") };
    const probe = await probeDevice(fakeSession(all), { nowIso: NOW, origin: "startup", nicknameRows });
    assert.deepEqual(experimentalEvidence(probe), Object.fromEntries(signed.map((feature) => [feature, true])));
    assert.deepEqual(lockFreqRatsOf(probe), ["LTE", "NR"]);
    // The B535 has none of the H168-383's endpoints: only the ten of appendix A.11 and A.12
    const b535 = experimentalEvidence(await probeDevice(fakeSession(B535), { nowIso: NOW, origin: "startup" }));
    assert.deepEqual(Object.keys(b535).filter((feature) => b535[feature as keyof typeof b535]).sort(), ["bandLock", "mobileData", "networkMode", "operatorSelect", "reboot", "reconnect", "roaming", "smsWrite", "trafficReset", "ussd"]);
    assert.deepEqual(experimentalEvidence(probe, "openwrt"), {}, "a brand without signs gets no evidence");
    // A model no report names (the H165-383 has its own: test/verified-features.test.ts)
    const unnamed = await probeDevice(fakeSession({ ...all, "/api/device/information": "<response><DeviceName>H160-383</DeviceName><SoftwareVersion>4.4.0.1(H1600SP1C00)</SoftwareVersion></response>" }), { nowIso: NOW, origin: "startup", nicknameRows });
    const { features } = deviceProfileOf(unnamed).capabilities;
    for (const feature of DEVICE_FEATURES) {
      const expected = signed.includes(feature) ? { state: "supported", source: "probe" } : { state: "unknown", source: "none" };
      assert.deepEqual(features[feature], expected, feature);
    }
  });

  it("asks each write for its own evidence", async () => {
    const evidence = async (bodies: Readonly<Record<string, string>>) => experimentalEvidence(await probeDevice(fakeSession(bodies), { nowIso: NOW, origin: "startup" }));
    // Band lock needs both the advertised bands and the mask it reads back
    assert.equal((await evidence(without(B535, "/api/net/net-mode-list"))).bandLock, false);
    assert.equal((await evidence(without(B535, "/api/net/net-mode"))).bandLock, false);
    assert.equal((await evidence({ ...B535, "/api/net/net-mode": "<response><NetworkMode>00</NetworkMode></response>" })).bandLock, false, "without an LTEBand to read back");
    assert.equal(
      (await evidence({ ...B535, "/api/net/net-mode-list": "<response><LTEBandList><LTEBand><Value>7FFFFFFFFFFFFFFF</Value></LTEBand></LTEBandList></response>" })).bandLock,
      false,
      "without a band to check a lock against"
    );
    // The net module answers either way for a redial
    assert.equal((await evidence(without(B535, "/api/net/net-mode-list"))).reconnect, true);
    assert.equal((await evidence(without(B535, "/api/net/net-mode-list", "/api/net/net-mode"))).reconnect, false);
    assert.equal((await evidence(without(B535, "/api/device/information"))).reboot, false, "device/control belongs to the device module");
    assert.equal((await evidence(without(B535, "/api/dialup/mobile-dataswitch"))).mobileData, false);
    assert.equal((await evidence({ ...B535, "/api/dialup/mobile-dataswitch": "<response><other>1</other></response>" })).mobileData, false);
    assert.equal((await evidence(without(B535, "/api/sms/sms-count"))).smsWrite, false);
    assert.equal((await evidence({ ...B535, "/api/sms/sms-count": "<response><LocalMax>500</LocalMax></response>" })).smsWrite, false);
    // The cellular settings: the mode needs what it sends back and the list it chooses from; the operator and
    // roaming writes go by their module; the traffic counters and USSD by the module switch that names them
    assert.equal((await evidence(without(B535, "/api/net/net-mode-list"))).networkMode, false);
    assert.equal((await evidence({ ...B535, "/api/net/net-mode": "<response><NetworkMode>00</NetworkMode></response>" })).networkMode, false);
    assert.equal((await evidence(without(B535, "/api/net/net-mode-list"))).operatorSelect, true);
    assert.equal((await evidence(without(B535, "/api/net/net-mode-list", "/api/net/net-mode"))).operatorSelect, false);
    assert.equal((await evidence(without(B535, "/api/dialup/mobile-dataswitch"))).roaming, false);
    const noSwitch = await evidence(without(B535, "/api/global/module-switch"));
    assert.deepEqual([noSwitch.trafficReset, noSwitch.ussd], [false, false]);
    const smsOnly = await evidence({ ...B535, "/api/global/module-switch": "<response><sms_enabled>1</sms_enabled></response>" });
    assert.deepEqual([smsOnly.trafficReset, smsOnly.ussd], [false, false], "a switch list that names neither");
  });

  it("opens the H168-383's locks, switches and access control only where the probe found what they read (#71)", async () => {
    const evidence = async (bodies: Readonly<Record<string, string>>) => {
      const probe = await probeDevice(fakeSession(bodies), { nowIso: NOW, origin: "startup" });
      return { ...experimentalEvidence(probe), rats: lockFreqRatsOf(probe) };
    };
    const lockFreq = (sides: string) => ({ ...H165, "/api/net/lock-freq": `<response>${sides}</response>` });
    const side = (tag: string) => `<${tag}><lock_mode>0</lock_mode><freq_infos></freq_infos><all_bands></all_bands></${tag}>`;
    // A cell lock on either side; the 5G band lock needs the 5G one
    assert.deepEqual(((await evidence(lockFreq(side("lte_info")))).cellLock), true);
    assert.deepEqual((await evidence(lockFreq(side("lte_info")))).rats, ["LTE"]);
    assert.deepEqual((await evidence(lockFreq(side("nr_info")))).rats, ["NR"]);
    const noMode = await evidence(lockFreq("<lte_info><freq_infos></freq_infos></lte_info>"));
    assert.deepEqual([noMode.cellLock, noMode.rats], [false, []], "a side without lock_mode is no side FengSui writes");
    const refused = await evidence(without(H165, "/api/net/lock-freq"));
    assert.deepEqual([refused.cellLock, refused.rats], [false, []], "the H168-383's own answer to this read");
    // The switches: every one the write reads first, with the settings it writes
    assert.equal((await evidence(without(H165, "/api/security/dmz"))).securitySwitches, false);
    assert.equal((await evidence({ ...H165, "/api/security/firewall-switch": "<response><FirewallMainSwitch>1</FirewallMainSwitch></response>" })).securitySwitches, false);
    assert.equal((await evidence(without(H165, "/api/wlan/wlandbho"))).wifi, false);
    assert.equal((await evidence({ ...H165, "/api/device/antenna_set_type": "<response><antenna>0</antenna></response>" })).antenna, false);
    // The access control: the filter with its switches, and the host list that protects the machine running FengSui
    assert.equal((await evidence(without(H165, "/api/system/HostInfo"))).accessControl, false);
    assert.equal((await evidence(H165)).firewallMacFilter, false);
    const advertised = { ...H165, "/api/global/module-switch": "<response><fw_macfilter_enabled>1</fw_macfilter_enabled></response>" };
    assert.equal((await evidence(without(advertised, "/api/system/HostInfo"))).firewallMacFilter, false);
    assert.equal((await evidence(without(advertised, "/api/wlan/multi-macfilter-settings-ex"))).firewallMacFilter, true);
    assert.equal((await evidence({ ...H165, "/api/wlan/multi-macfilter-settings-ex": "<response><Ssids></Ssids></response>" })).accessControl, false);
  });

  it("offers USSD only when the HiLink module switch explicitly enables it (#71)", async () => {
    for (const [xml, state] of [
      ["<ussd_enabled>0</ussd_enabled>", "unsupported"],
      ["<ussd_enabled>1</ussd_enabled>", "supported"],
      ["<USSD_ENABLED>1</USSD_ENABLED>", "supported"],
      ["<USSD_ENABLED>1</USSD_ENABLED><ussd_enabled>0</ussd_enabled>", "unknown"],
      ["<ussd_enabled>unknown</ussd_enabled>", "unknown"],
      ["<ussd_enabled>1</ussd_enabled><ussd_enabled>0</ussd_enabled>", "unknown"],
      ["<sms_enabled>1</sms_enabled>", "unknown"],
    ] as const) {
      const session = fakeSession({ ...B535, "/api/global/module-switch": `<response>${xml}</response>` });
      const probe = await probeDevice(session, { nowIso: NOW, origin: "startup" });
      const access = new DeviceAccess();
      access.see(probe.identity.model, probe.identity.softwareVersion);
      access.noteProbe(probe);
      assert.deepEqual(deviceProfileOf(probe).capabilities.features.ussd, { state, source: state === "unknown" ? "none" : "probe" }, xml);
      assert.equal(access.writeState("ussd"), state === "supported" ? "enabled" : "unsupported", xml);
      assert.deepEqual(session.asked, [...DEVICE_PROBE_PATHS, ...EXPERIMENTAL_PROBE_PATHS]);
    }
  });

  it("never goes by the probe for what is verified on the H168-383, and calls verified the writes the gate does", async () => {
    const probe = await probeDevice(fakeSession(H168), { nowIso: NOW, origin: "startup" });
    for (const feature of DEVICE_FEATURES) assert.notEqual(deviceProfileOf(probe).capabilities.features[feature].source, "probe", feature);
    // Were the SIP settings not filed for it, that write would go by the answer; the verified ones still do not
    const fileAgain = withoutRegistrations("H168-383", ["sipAlg"]);
    const answers = deviceProfileOf(await probeDevice(fakeSession({ ...H168, "/api/security/sip": "<response><SipStatus>1</SipStatus><SipPort>5060</SipPort></response>" }), { nowIso: NOW, origin: "startup" })).capabilities.features;
    assert.deepEqual([answers.sipAlg, answers.bandLock, answers.accessControl], [{ state: "supported", source: "probe" }, { state: "supported", source: "verified" }, { state: "supported", source: "verified" }]);
    fileAgain();
    for (const feature of WRITE_FEATURES) {
      const access = new DeviceAccess();
      access.see("H168-383", "4.4.0.1(H1006SP19C00)");
      assert.equal(deviceProfileOf(probe).capabilities.features[feature].source === "verified", access.writeState(feature) === "verified", `${feature}: the Device tab says verified where the gate does`);
    }
  });
});
