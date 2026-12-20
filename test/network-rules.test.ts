import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
