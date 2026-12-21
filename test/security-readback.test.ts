import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { buildForwards } from "../src/protocols/hilink/port-forwarding.ts";
import { buildIpRules } from "../src/protocols/hilink/network-rules.ts";
import { jsonToXml } from "../src/protocols/hilink/xml.ts";
import { reviewSecurityCapture } from "../scripts/check-security-readback.ts";

const address = "02:00:5E:10:00:03";
const empty = "<response><policy>2</policy><macfilters/></response>";
const added = empty.replace("<macfilters/>", "<macfilters><macfilter><value>" + address + "</value><status>1</status></macfilter></macfilters>");
const get = (text: string, url = "https://router.invalid/api/security/mac-filter") => ({
  request: { url, method: "GET" }, response: { status: 200, content: { text } },
});
const post = { ...get("<response>OK</response>"), request: { url: "https://router.invalid/api/security/mac-filter", method: "POST" } };
const capture = (...entries: unknown[]) => ({ log: { entries } });

describe("offline read-back review for one attended change", () => {
  it("requires a real difference followed by a full restoration, even if GETs repeat", () => {
    const encoded = { ...get(added), response: { status: 200, content: { encoding: "base64", text: Buffer.from(added).toString("base64") } } };
    assert.deepEqual(reviewSecurityCapture("firewall-mac", capture(get(empty), get(empty), post, encoded, get(added), post, get(empty))), {
      changed: true, restored: true,
    });
    assert.deepEqual(reviewSecurityCapture("firewall-mac", capture(get(empty), post, get(empty), post, get(empty))), { changed: false, restored: true });
    assert.deepEqual(reviewSecurityCapture("firewall-mac", capture(get(empty), post, encoded, post, get(added))), { changed: true, restored: false });
  });
  it("checks both the restored SIP switch and port", () => {
    const url = "https://router.invalid/api/security/sip";
    const submit = { ...post, request: { url, method: "POST" } };
    const before = get("<response><SipStatus>1</SipStatus><SipPort>5060</SipPort></response>", url);
    const row = get("<response><SipPort>6080</SipPort><SipStatus>1</SipStatus></response>", url);
    const off = get("<response><SipStatus>0</SipStatus><SipPort>5060</SipPort></response>", url);
    assert.deepEqual(reviewSecurityCapture("sip", capture(before, submit, row, submit, before)), { changed: true, restored: true });
    assert.deepEqual(reviewSecurityCapture("sip", capture(before, submit, row, submit, off)), { changed: true, restored: false });
  });
  it("checks restoration of virtual servers and reserved ports", () => {
    const url = "https://router.invalid/api/security/virtual-servers";
    const submit = { ...post, request: { url, method: "POST" } };
    const before = get("<response><Servers/></response>", url);
    const row = get(jsonToXml("response", buildForwards([
      { enabled: false, name: "Lab", protocol: "tcp", lan: "192.0.2.21", remote: "", lanPorts: "443", wanPorts: "9443", macAddress: "" },
    ], false)), url);
    assert.deepEqual(reviewSecurityCapture("port-forward", capture(before, submit, row, submit, before)), { changed: true, restored: true });
  });
  it("checks restoration of domain rules and their device assignments", () => {
    const url = "https://router.invalid/api/security/url-filter";
    const submit = { ...post, request: { url, method: "POST" } };
    const before = get("<response><urlfilters/></response>", url);
    const row = get("<response><urlfilters><urlfilter><value>media.example.org</value><status>0</status><devicemacs><devicemac>" + address + "</devicemac></devicemacs></urlfilter></urlfilters></response>", url);
    assert.deepEqual(reviewSecurityCapture("domain-deny", capture(before, submit, row, submit, before)), { changed: true, restored: true });
  });
  it("requires a restored IP deny list and will not treat an interrupted check as a restoration", () => {
    const url = "https://router.invalid/api/security/lan-ip-filter";
    const submit = { ...post, request: { url, method: "POST" } };
    const before = get("<response><IPFilters/></response>", url);
    const row = get(jsonToXml("response", buildIpRules("deny", [
      { enabled: false, protocol: "tcp", lan: "192.0.2.21", wan: "", lanPorts: "", wanPorts: "443", macAddress: "" },
    ])), url);
    assert.deepEqual(reviewSecurityCapture("ip-deny", capture(before, submit, row, submit, before)), { changed: true, restored: true });
    assert.equal(reviewSecurityCapture("ip-deny", capture(before, submit, row)), null);
  });
  it("checks a single nickname across two endpoints, allowing unrelated lease values to change", () => {
    const read = (...names: string[]) => get(JSON.stringify(names.map((name, i) => ({
      MACAddress: "02:00:5E:10:01:0" + i, ID: "unit." + i, HostName: "Reported " + i, ActualName: name,
    }))), "https://router.invalid/api/system/HostInfo");
    const submit = { ...post, request: { url: "https://router.invalid/api/lan/changedevicename", method: "POST" } };
    const before = read("Desk", "Guest");
    const withLease = get(before.response.content.text.replace('{"MACAddress"', '{"LeaseTime":1,"MACAddress"'), before.request.url);
    const changed = read("Office", "Guest");
    const check = (entries: unknown[]) => reviewSecurityCapture("nickname", capture(...entries));
    const entries = [before, withLease, submit, changed, submit, before];
    assert.deepEqual(check(entries), { changed: true, restored: true });
    assert.deepEqual(check([before, submit, changed, submit, changed]), { changed: true, restored: false });
    for (const other of [read("Office", "Other"), read("Office"), get("[]", before.request.url),
      get(changed.response.content.text.replace("unit.0", "unit.1"), before.request.url),
      get(changed.response.content.text.replace("unit.0", "unit.3"), before.request.url),
      get(changed.response.content.text.replace("Reported 0", "New"), before.request.url)]) {
      assert.equal(check([before, submit, other, submit, before]), null);
    }
    assert.equal(check([before, submit, changed, submit]), null);
    assert.equal(check([before, post, changed, post, before]), null);
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/check-security-readback.ts", "nickname"],
      { input: JSON.stringify(capture(...entries)), encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), '{"changed":true,"restored":true}');
    assert.doesNotMatch(result.stderr, /Office|Guest|Desk|Reported|unit\.|02:00:5E|router\.invalid/);
  });
  it("compares enabled reservations by MAC, IP and label across a change and restoration", () => {
    const url = "https://router.invalid/api/dhcp/static-addr-info";
    const submit = { ...post, request: { url, method: "POST" } };
    const before = get("<response><Hosts/></response>", url);
    const row = get("<response><Hosts><Host><HostEnabled>1</HostEnabled><HostHw>" + address + "</HostHw><HostIp>192.0.2.16</HostIp><hostname/></Host></Hosts></response>", url);
    assert.deepEqual(reviewSecurityCapture("dhcp", capture(before, submit, row, submit, before)), { changed: true, restored: true });
    assert.equal(reviewSecurityCapture("dhcp", capture(before, submit, row, submit, get("<response/>", url))), null);
  });
  it("rejects partial, mixed or interrupted sequences and never prints addresses, labels or input on errors", () => {
    for (const bad of [capture(), capture(get(empty), post, get(added)), capture(get(empty), post, post, get(empty)),
      capture(get(empty), post, get(added, "http://other.invalid/api/security/mac-filter"), post, get(empty)),
      capture(get(empty), post, get("", "https://router.invalid/api/user/logout"), get(added), post, get(empty)),
      capture(get(empty), post, get(added), post, get("bad data")),
      capture(get(empty), post, get(added), post, get(empty), post)]) {
      assert.equal(reviewSecurityCapture("firewall-mac", bad), null);
    }
    for (const input of ["Example label " + address, JSON.stringify(capture(get(empty), post, get(added), post, get(added)))]) {
      const result = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/check-security-readback.ts", "firewall-mac"], { input, encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.doesNotMatch(result.stdout + result.stderr, /Example label|02:00:5E|router\.invalid|<response>/);
    }
  });
});
