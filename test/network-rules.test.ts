import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type PortForwards, planForwards, readForwardChange, readForward } from "../src/network-rules.ts";
import { buildForwards, parseForwards } from "../src/protocols/hilink/port-forwarding.ts";
import { privateWan } from "../src/drivers/huawei/security-rules.ts";
import { type DomainRules, checkDomainAccess, planDomainRules, readDomainChange, readDomainRule } from "../src/network-rules.ts";
import { buildDomainRules, parseDomainRules } from "../src/protocols/hilink/network-rules.ts";
import { type IpRules, planIpRules, readIpChange, readIpRule } from "../src/network-rules.ts";
import { buildIpRules, parseIpRules, securityOptions } from "../src/protocols/hilink/network-rules.ts";
import { jsonToXml } from "../src/protocols/hilink/xml.ts";
import { lanForOutput } from "../src/redact.ts";

const macAddress = "02:00:5E:10:00:01";
const revision = "f".repeat(64);
const input = { enabled: true, protocol: "both", lan: "192.0.2.21", wan: "", lanPorts: "1-65535", wanPorts: "443", macAddress };
const rule = readIpRule(input);
const hosts = [{ macAddress: "02:00:5E:10:00:02", ipv4Address: "192.0.2.20", ipv6Addresses: ["2001:db8:20::1"] }];
const current: IpRules = { section: "ipFilter", mode: "deny", active: true, limit: 32, allow: [], deny: [], ipv6: true, ranges: true, oneSide: true, revision };
const change = (rules: unknown[], mode = "deny") => readIpChange({ revision, mode, rules });
const xml = (rows = [rule], allow = false) => jsonToXml("response", { ...(allow ? { currentmode: 1 } : {}), ...buildIpRules(allow ? "allow" : "deny", rows) });

describe("IP access lists", () => {
  it("writes the whole deny table, preserving disabled rows, masks, ranges, host choices and IPv6 prefixes", () => {
    const rows = [rule,
      readIpRule({ ...input, enabled: false, protocol: "tcp", lan: "192.0.2.*", wan: "198.51.100.1-198.51.100.9", macAddress: "" }),
      readIpRule({ ...input, protocol: "udp", lan: "2001:0db8:1::/64", macAddress: "" }),
      readIpRule({ protocol: "icmp", lan: "", wan: "2001:db8:3::1", enabled: true }),
    ];
    const raw = xml(rows);
    for (const [field, value] of [["Flag", "1"], ["Policy", "1"], ["LanMacAddress", macAddress], ["WanStartAddress", "0.0.0.0"],
      ["WanEndPort", "443"], ["SrcStartIPMask", "1"], ["WanEndAddress", "198.51.100.9"], ["SrcPreFix", "64"], ["Protocol", "17"]]) {
      assert.ok(raw.includes(`<LanIPFilter${field}>${value}</LanIPFilter${field}>`));
    }
    assert.deepEqual(parseIpRules(raw, "deny"), { rules: rows, mode: "deny" });
    assert.deepEqual(parseIpRules(xml([], true), "allow"), { rules: [], mode: "allow" });
    assert.equal(parseIpRules(xml([rule], true).replace("<currentmode>1", "<currentmode>0"), "allow")?.mode, "deny");
    const echo = xml().replace(/<LanIPFilter(?:\w+EndAddress|SrcPreFix|DestPreFix)>.*?<\/LanIPFilter\w+>/g, "")
      .replace("0.0.0.0", "").replace("<IPFilter>", "<IPFilter><ID>1</ID>");
    assert.deepEqual(parseIpRules(echo, "deny")?.rules, [rule]);
  });

  it("rejects malformed or partial tables and never accepts allow rows in a deny table", () => {
    const row = xml();
    for (const fragment of ["", "<response/>", xml([], true), row.replace("<IPFilters>", "<IPFilters><invalid/>"),
      row.replace("<IPFilter>", "<IPFilter><Hidden/>"), row.replace("<IPFilter>", "<IPFilter><LanIPFilterFlag>0</LanIPFilterFlag>"),
      ...["Status", "Flag", "Policy", "Protocol", "LanStartAddress", "WanEndPort", "SrcStartIPMask", "DestPreFix", "LanMacAddress"].map(field =>
        row.replace(`<LanIPFilter${field}>`, `<LanIPFilter${field}>9xyz`))]) {
      assert.equal(parseIpRules(fragment, "deny"), null);
    }
    assert.equal(parseIpRules(row, "allow"), null);
    assert.equal(parseIpRules(xml([rule], true).replace("<currentmode>1", "<currentmode>8"), "allow"), null);
    assert.equal(parseIpRules(xml([rule, rule]), "deny"), null);
  });

  it("sends 1 to 65535 for blank ports, and reads that range, typed or sent back, as blank", () => {
    const blank = { enabled: true, protocol: "tcp", lan: "192.0.2.21", wan: "198.51.100.10", lanPorts: "", wanPorts: "", macAddress: "" };
    const every = (side: string) => `<LanIPFilter${side}StartPort>1</LanIPFilter${side}StartPort><LanIPFilter${side}EndPort>65535</LanIPFilter${side}EndPort>`;
    // ICMP, a blank WAN side and IPv6 go by the same rule; nobody has sent those to a real router yet
    for (const row of [blank, { ...blank, protocol: "icmp" }, { ...blank, protocol: "both", lan: "2001:db8::21", wan: "" }]) {
      const read = readIpRule(row);
      const raw = xml([read]);
      assert.ok(raw.includes(every("Lan")) && raw.includes(every("Wan")), raw);
      assert.deepEqual(parseIpRules(raw, "deny")?.rules, [read]);
      assert.deepEqual(readIpRule({ ...row, lanPorts: "1-65535", wanPorts: "1-65535" }), read, "one spelling");
    }
    const mixed = readIpRule({ ...blank, wanPorts: "443" });
    assert.ok(xml([mixed]).includes(every("Lan")) && xml([mixed]).includes("<LanIPFilterWanEndPort>443<"));
    assert.throws(() => change([blank, { ...blank, lanPorts: "1-65535" }]), /duplicate/i);
    // 0 and 0 still read as every port, a narrower range does not
    assert.deepEqual(parseIpRules(xml([mixed]).replace(every("Lan"), every("Lan").replace(">1<", ">0<").replace(">65535<", ">0<")), "deny")?.rules, [mixed]);
    assert.equal(parseIpRules(xml([mixed]).replace(">65535<", ">65534<"), "deny")?.rules[0]?.lanPorts, "1-65534");
    // A port forward names its ports: the same range stays a range there
    assert.equal(readForward({ name: "Lab", enabled: false, protocol: "tcp", lan: "192.0.2.21", lanPorts: "1-65535", wanPorts: "1-65535" }).lanPorts, "1-65535");
  });

  it("reads the row a real H168-383 sent back for a chosen device: no end address or prefix, a number, and every port", () => {
    const fields = { Protocol: 6, Status: 0, LanStartAddress: "192.0.2.21", LanStartPort: 1, LanEndPort: 65535, WanStartAddress: "198.51.100.10",
      WanStartPort: 443, WanEndPort: 443, SrcStartIPMask: 0, DestStartIPMask: 0, Policy: 1, Flag: 0 };
    const row = Object.entries(fields).map(([key, value]) => `<LanIPFilter${key}>${value}</LanIPFilter${key}>`).join("") +
      `<ID>1</ID><LanIPFilterLanMacAddress>${macAddress}</LanIPFilterLanMacAddress>`;
    assert.deepEqual(parseIpRules(`<response><IPFilters><IPFilter>${row}</IPFilter></IPFilters></response>`, "deny"), { mode: "deny", rules: [
      { enabled: false, protocol: "tcp", lan: "192.0.2.21", wan: "198.51.100.10", lanPorts: "", wanPorts: "443", macAddress },
    ] });
  });

  it("reads strictly typed input, rejects reversed addresses, malformed prefixes, mixed families, wildcards and ambiguous ports", () => {
    for (const patch of [{ lan: "" }, { lan: "0.0.0.0" }, { lan: "10.0.1.1/24" }, { lan: "192.*.2.*" }, { lan: "192.0.2.7-192.0.2.4" },
      { lan: "::/0" }, { lan: "fe80::1" }, { lan: "2001:db8::m/64" }, { lan: "2001:db8::/129" }, { wan: "2001:db8::1" },
      { protcol: "tcp" }, { protocol: "esp" }, { protocol: "icmp" }, { enabled: 1 }, { wanPorts: "0" }, { wanPorts: "1-65536" }, { wanPorts: "10-1" },
      { macAddress: "bad" }, { lan: "192.0.2.*" }, { lan: "192.0.2.1-192.0.2.3" }]) assert.throws(() => change([{ ...input, ...patch }]));
    for (const patch of [{ revision: "" }, { rules: [42] }, { mode: "bad" }, { rules: [rule, rule] }, { rules: Array(33).fill(rule) }]) {
      assert.throws(() => readIpChange({ revision, rules: [], mode: "deny", ...patch }));
    }
    assert.equal(change([{ ...input, wanPorts: "43-43" }]).rules[0]?.wanPorts, "43");
  });

  it("never edits a stale table, invents firmware options or disconnects the daemon and the requester", () => {
    const plan = (patch: Partial<IpRules>, rows: unknown[], mode?: string) => planIpRules({ ...current, ...patch }, change(rows, mode), hosts);
    assert.equal(plan({}, [rule]), true);
    assert.equal(plan({ deny: [rule] }, [rule]), false);
    assert.equal(plan({}, [{ ...rule, enabled: false, lan: "192.0.2.20" }]), true);
    for (const patch of [{ revision: "" }, { limit: 0 }, { oneSide: false }]) assert.throws(() => plan(patch, [rule]));
    const tagged = (lan: string) => ({ ...rule, lan, macAddress: "" });
    for (const lan of ["192.0.2.20", "192.0.2.*", "192.0.2.1-192.0.2.20", "2001:db8:20::/64"]) assert.throws(() => plan({}, [tagged(lan)]), /protect/i);
    assert.throws(() => plan({}, [{ ...rule, macAddress: hosts[0]!.macAddress }]), /protect/i);
    assert.throws(() => plan({}, [{ ...tagged(""), wan: "198.51.100.10" }]), /protect/i);
    assert.throws(() => plan({ ranges: false }, [tagged("192.0.2.25-192.0.2.30")]));
    assert.throws(() => plan({ ipv6: false }, [tagged("2001:db8:21::/64")]));
    assert.throws(() => plan({ allow: null }, [rule], "allow"));
    assert.throws(() => plan({}, [], "allow"));
    assert.throws(() => plan({}, [rule], "allow"));
    const permit = (lan: string) => ({ ...tagged(lan), wanPorts: "1-65535" });
    assert.throws(() => plan({}, [permit("192.0.2.20")], "allow"));
    assert.equal(plan({}, [permit("192.0.2.20"), permit("2001:db8:20::/64")], "allow"), true);
    assert.throws(() => planIpRules(current, change([rule]), []));
  });

  it("honours independent menu flags and advertises a conservative size without a valid limit", () => {
    const flags = "<response><whitelist_display>1</whitelist_display><ipv6_enable>1</ipv6_enable><ipflt_anyone_para_enable>3</ipflt_anyone_para_enable></response>";
    const options = securityOptions(flags, "<config><lanipfilter><number>8</number></lanipfilter></config>");
    assert.deepEqual(options.ipFilter, { allow: true, ipv6: true, oneSide: true, ranges: true, limit: 8 });
    assert.deepEqual(securityOptions("<response/>", "").ipFilter, { allow: false, ipv6: false, oneSide: false, ranges: false, limit: 16 });
    assert.throws(() => securityOptions(flags.replace("<ipv6_enable>", "<ipv6_enable>0</ipv6_enable><ipv6_enable>"), ""));
  });

  it("does not export LAN, WAN or MAC data on masked copies", () => {
    const view = { ...current, deny: [rule], allow: [readIpRule({ ...rule, lan: "2001:db8:20::1", wan: "2001:db8::1" })] };
    assert.equal(lanForOutput(view, false), view);
    const masked = JSON.stringify(lanForOutput(view, true));
    assert.ok(masked.includes(revision), "an opaque version can be passed back");
    for (const value of ["2001:db8:20::1", "2001:db8::1", input.lan, macAddress]) assert.equal(masked.includes(value), false);
  });
});

describe("domain access lists", () => {
  const row = { enabled: true, domain: "media.example.org", macAddresses: [macAddress] };
  const limits = { perDevice: { allow: true, deny: true }, perRule: 16, total: 64, fuzzyAllow: false };
  const before: DomainRules = { section: "domainFilter", mode: "deny", active: true, limit: 32, allow: [], deny: [], ...limits, revision };
  const save = (rules: unknown[], mode = "deny") => readDomainChange({ mode, revision, rules });
  const reply = (rows = [row], scoped = true, allow = false) => jsonToXml("response", { ...(allow ? { currentmode: 1 } : {}), ...buildDomainRules(rows, scoped) });

  it("only accepts host names and bounded, distinct unicast targets", () => {
    assert.deepEqual(readDomainRule({ ...row, domain: "Media.Example.ORG" }), row);
    assert.deepEqual(readDomainRule({ domain: row.domain, enabled: false }).macAddresses, []);
    for (const domain of ["", "http://example.org", "example.org/path", "example.org:443", "127.0.0.1", "localhost", ".example.org",
      "xn--.example", "example..org", "-example.org", "a.3", "*.org", "a\n.example.org", "x".repeat(64) + ".org", "例子.测试"]) {
      assert.throws(() => save([{ ...row, domain }]));
    }
    for (const macAddresses of [null, 1, [macAddress, macAddress], ["bad"], Array(17).fill(macAddress), [4]]) assert.throws(() => save([{ ...row, macAddresses }]));
    assert.throws(() => save([row, { ...row, domain: "MEDIA.example.org" }]));
    assert.throws(() => save([], "allow"));
    assert.throws(() => save([{ ...row, enabled: false }], "allow"));
    assert.throws(() => save([{ ...row, devices: [] }]));
  });

  it("writes the device container only when that list supports it and tolerates an empty container", () => {
    const all = { ...row, macAddresses: [] };
    const disabled = { ...row, domain: "quiet.example.org", enabled: false };
    const xml = reply([row, disabled]);
    assert.match(xml, /<value>media.example.org<\/value><status>1<\/status><devicemacs><devicemac>/);
    assert.deepEqual(parseDomainRules(xml, "deny", true), { mode: "deny", rules: [row, disabled] });
    assert.deepEqual(parseDomainRules(reply([all], true, true), "allow", true), { mode: "allow", rules: [all] });
    assert.doesNotMatch(reply([all], false), /devicemacs/);
    assert.deepEqual(parseDomainRules(reply([all], false), "deny", false)?.rules, [all]);
    assert.throws(() => buildDomainRules([row], false));
    assert.deepEqual(parseDomainRules("<response><urlfilters/></response>", "deny", false)?.rules, []);
    for (const bad of [xml.replace("media.", "https://"), xml.replace("<status>1", "<status>2"), xml.replace("<urlfilter>", "<urlfilter><x/>"),
      xml.replace("<devicemac>", "<unknown/>"), xml.replace("<devicemac>", "<devicemac><id/>"), xml.replace("<devicemac>", "<devicemac>x")]) {
      assert.equal(parseDomainRules(bad, "deny", true), null);
    }
    assert.equal(parseDomainRules(xml, "deny", false), null);
  });

  it("reads past the number the router gives each row, on either list, and never sends it", () => {
    const number = (xml: string, id = "<ID>1</ID>") => xml.replace("<value>", id + "<value>");
    assert.deepEqual(parseDomainRules(number(reply()), "deny", true), { mode: "deny", rules: [row] });
    assert.deepEqual(parseDomainRules(number(reply([row], true, true)), "allow", true), { mode: "allow", rules: [row] });
    // The order a real H168-383 used
    const real = `<response><urlfilters><urlfilter><devicemacs><devicemac>${macAddress}</devicemac></devicemacs><status>0</status><ID>1</ID><value>${row.domain}</value></urlfilter></urlfilters></response>`;
    assert.deepEqual(parseDomainRules(real, "deny", true)?.rules, [{ ...row, enabled: false }]);
    for (const id of ["<ID><x/></ID>", "<ID>1</ID><ID>2</ID>", "<id>1</id>"]) assert.equal(parseDomainRules(number(reply(), id), "deny", true), null, id);
    assert.doesNotMatch(reply(), /<ID>/);
  });

  it("reads a rule as covering every device only when it lists none: an empty device field, or no field at all", () => {
    const all = { ...row, macAddresses: [] };
    const real = `<response><urlfilters><urlfilter><status>0</status><ID>1</ID><value>${row.domain}</value></urlfilter></urlfilters></response>`;
    assert.deepEqual(parseDomainRules(real, "deny", true), { mode: "deny", rules: [{ ...all, enabled: false }] }, "as a real H168-383 keeps it");
    assert.deepEqual(buildDomainRules([all], true), { urlfilters: { urlfilter: [{ value: row.domain, status: "1" }] } }, "sent as its own page sends it");
    const empty = reply([all]);
    for (const field of ["", "<devicemacs></devicemacs>", "<devicemacs/>"]) {
      const text = empty.replace("</urlfilter>", field + "</urlfilter>");
      assert.deepEqual(parseDomainRules(text, "deny", true)?.rules, [all]);
    }
  });

  it("reads the mode before or after the rows: the real router's order changes from read to read", () => {
    const mode = "<currentmode>1</currentmode>";
    for (const [table, parse] of [
      [reply([row], true, true), (text: string) => parseDomainRules(text, "allow", true)],
      [xml([rule], true), (text: string) => parseIpRules(text, "allow")],
    ] as const) {
      const moved = table.replace(mode, "").replace("</response>", mode + "</response>");
      assert.notEqual(moved, table);
      assert.ok(parse(table)?.rules.length === 1 && parse(table)?.mode === "allow");
      assert.deepEqual(parse(moved), parse(table));
    }
  });

  it("keeps a hidden list marked on masked copies", () => {
    const view = lanForOutput({ ...before, active: false, allow: null, hidden: true }, true);
    assert.ok(view?.section === "domainFilter" && view.hidden === true && view.allow === null);
  });

  it("applies separate firmware settings per list and checks device counts, protected devices and stale revisions", () => {
    const features = "<response><url_whitelist_display>1</url_whitelist_display><url_devmac_enable>1</url_devmac_enable></response>";
    const options = securityOptions(features, "<config><urlfilter><number>24</number><device_number>8</device_number><max_device_number>20</max_device_number></urlfilter></config>");
    assert.deepEqual(options.domainFilter, { allow: true, limit: 24, perDevice: { allow: false, deny: true }, perRule: 8, total: 20, fuzzyAllow: false });
    const check = (patch: Partial<DomainRules>, rules = [row], mode = "deny") => planDomainRules({ ...before, ...patch }, save(rules, mode), hosts);
    assert.equal(check({}), true);
    assert.equal(check({ deny: [row] }), false);
    assert.equal(check({}, [{ ...row, macAddresses: [] }], "allow"), true);
    for (const patch of [{ limit: 0 }, { revision: "" }, { perRule: 0 }, { total: 0 }, { perDevice: { deny: false, allow: true } }]) assert.throws(() => check(patch));
    const own = { ...row, macAddresses: [hosts[0]!.macAddress] };
    assert.throws(() => check({}, [own]), /protected/i);
    assert.equal(check({}, [{ ...own, enabled: false }]), true);
    assert.throws(() => checkDomainAccess(before, "allow", [], hosts));
    assert.throws(() => checkDomainAccess(before, "deny", [row], []));
    const masked = JSON.stringify(lanForOutput({ ...before, deny: [row], allow: [row] }, true));
    assert.ok(!masked.includes(row.domain) && !masked.includes(macAddress));
  });
});

describe("port forwarding", () => {
  const input = { name: "Study & desk", protocol: "tcp", lan: "192.0.2.21", lanPorts: "8080-8082", wanPorts: "8081-8083",
    remote: "198.51.100.10", macAddress, enabled: true };
  const entry = readForward(input);
  const excluded = ["8000", "8700-8800"];
  const before: PortForwards = { section: "portForward", limit: 32, privateWan: true, revision, rules: [], excluded };
  const save = (rules: unknown[]) => readForwardChange({ revision, rules });
  const reply = (rows = [entry]) => jsonToXml("response", { Servers: buildForwards(rows, false).Servers,
    virtualserverexcludeports: { excludeport: { virtual_server_special_ports: "8000", virtual_server_special_portintervals: "8700-8800" } } });

  it("uses the router's unavailable WAN ports and checks UPnP on additions, edits and enabling, never forcing a conflict", () => {
    const off = { ...entry, enabled: false };
    const plan = (patch: Partial<PortForwards>, rows: unknown[]) => planForwards({ ...before, ...patch }, save(rows));
    assert.equal(plan({}, []), "unchanged");
    assert.equal(plan({}, [entry]), "check");
    assert.equal(plan({ rules: [off] }, [entry]), "check");
    assert.equal(plan({ rules: [entry] }, []), "remove");
    assert.equal(plan({ rules: [off] }, [entry]), "check");
    assert.equal(plan({ rules: [entry] }, [off]), "check");
    assert.equal(plan({ rules: [entry, { ...entry, name: "Other", wanPorts: "8100-8102" }] }, [entry]), "remove");
    for (const patch of [{ limit: 0 }, { revision: "" }, { excluded: null }]) assert.throws(() => plan(patch, [entry]));
    for (const wanPorts of ["7999-8001", "8698-8700", "8799-8801", "8751-8753"]) assert.throws(() => plan({}, [{ ...entry, wanPorts }]), /unavailable/i);
    assert.equal(plan({}, [{ ...entry, lanPorts: "7998-8000" }]), "check");
    assert.equal(buildForwards([entry], true).virtual_server_check_upnp, 1);
    assert.equal("virtual_server_check_upnp" in buildForwards([], false), false);
    assert.equal(jsonToXml("request", buildForwards([], false)), "<request><Servers></Servers></request>");
  });

  it("reads only complete server tables, keeps explicit empty exclusions distinct and normalizes port ranges", () => {
    const single = readForward({ ...input, enabled: false, name: "Lab", protocol: "both", lanPorts: "443", wanPorts: "9443", remote: "", macAddress: "" });
    const text = reply([entry, single]);
    assert.deepEqual(parseForwards(text), { rules: [entry, single], excluded });
    assert.deepEqual(parseForwards("<response><Servers/></response>"), { rules: [], excluded: null });
    assert.deepEqual(parseForwards(reply([]).replace("8000", "8000, 9000"))?.excluded, ["8000", "9000", "8700-8800"]);
    assert.deepEqual(parseForwards(reply([]).replace("8000", "").replace("8700-8800", ""))?.excluded, []);
    for (const body of ["", "<response/>", text.replace("8000", "0"), text.replace("8700-8800", "8800-120"),
      text.replace("<Server>", "<Server><New/>"), text.replace("<Servers>", "<Servers><Row/>"),
      text.replace("<VirtualServerProtocol>6", "<VirtualServerProtocol>1"), text.replace("<VirtualServerStatus>1", "<VirtualServerStatus>2"),
      text.replace("<VirtualServerLanEndPort>", "<VirtualServerLanEndPort>1"), text.replace("excludeport>", "excludeport><New/>"),
      text.replace("VirtualServerRemoteIP", "Other"), reply([entry, entry])]) assert.equal(parseForwards(body), null);
  });

  it("requires matching ranges, unambiguous addresses, names and nonoverlapping protocols", () => {
    for (const patch of [{ name: "" }, { name: "test\n" }, { name: "x".repeat(129) }, { protocol: "icmp" }, { lan: "127.0.0.1" },
      { lan: "" }, { wanPorts: "" }, { lanPorts: "" }, { wanPorts: "443" }, { macAddress: "bad" }, { enabled: 0 }, { remote: "host.invalid" }, { raw: "1" }]) {
      assert.throws(() => save([{ ...input, ...patch }]));
    }
    const second = { ...entry, name: "Other", wanPorts: "8083-8085" };
    assert.throws(() => save([entry, second]));
    assert.throws(() => save([entry, { ...second, protocol: "both" }]));
    assert.equal(save([entry, { ...second, protocol: "udp" }]).rules.length, 2);
    assert.throws(() => save([entry, { ...entry, wanPorts: "9000-9002" }]));
    assert.throws(() => save(Array(33).fill(entry)));
    const masked = JSON.stringify(lanForOutput({ ...before, rules: [entry] }, true));
    for (const value of [entry.name, entry.macAddress, entry.remote, entry.lan]) assert.equal(masked.includes(value), false);
  });

  it("warns about private and shared carrier addresses, without treating a missing address as public", () => {
    for (const wan of ["10.0.0.1", "100.64.0.1", "100.127.255.254", "172.20.1.2", "192.168.10.1"]) assert.equal(privateWan(wan), true);
    for (const wan of ["100.63.255.255", "100.128.0.1", "172.32.0.1", "198.51.100.21"]) assert.equal(privateWan(wan), false);
    for (const wan of ["", "invalid", "0.0.0.0"]) assert.equal(privateWan(wan), null);
  });
});
