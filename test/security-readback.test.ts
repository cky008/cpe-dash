import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { buildForwards } from "../src/protocols/hilink/port-forwarding.ts";
import { buildIpRules } from "../src/protocols/hilink/network-rules.ts";
import { jsonToXml } from "../src/protocols/hilink/xml.ts";
import { diagnoseSecurityCapture, explainSecurityCapture, reviewSecurityCapture, textDifferences } from "../scripts/check-security-readback.ts";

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
  it("says which part is missing in fixed words, and never takes a kept or read-only record for a restoration", () => {
    const why = (...entries: unknown[]) => diagnoseSecurityCapture("firewall-mac", capture(...entries));
    const logout = get("", "https://router.invalid/api/user/logout");
    assert.deepEqual(why(get(empty), get(empty)), { unconfirmed: "reads-only" });
    assert.deepEqual(why(get("<response/>")), { unconfirmed: "unsupported-fields" });
    assert.deepEqual(why(get(empty), post, get(added)), { unconfirmed: "missing-restoration", changed: true });
    assert.deepEqual(why(), { unconfirmed: "no-record" });
    assert.deepEqual(why(post, get(added)), { unconfirmed: "missing-before" });
    assert.deepEqual(why(get(empty), post, post, get(empty)), { unconfirmed: "missing-after" });
    assert.deepEqual(why(get(empty), post, get(added), post), { unconfirmed: "missing-restored-reading" });
    assert.deepEqual(why(get(empty), post, get(added), post, get(empty), post), { unconfirmed: "extra-write" });
    assert.deepEqual(why(get(empty), post, logout, get(added)), { unconfirmed: "session-changed" });
    assert.deepEqual(why(get(empty), get(added)), { unconfirmed: "conflicting-readings" });
    assert.deepEqual(why(get("ab".repeat(64))), { unconfirmed: "encrypted-body" });
    assert.deepEqual(why(get(empty), post, get("ab".repeat(64)), post, get(empty)), { unconfirmed: "encrypted-body" });
    assert.deepEqual(diagnoseSecurityCapture("other", capture()), { unconfirmed: "unknown-item" });
  });
  it("checks one radio lock and leaves the other side out of it", () => {
    const side = (tag: string, mode: number, cell = "") =>
      "<" + tag + "><lock_mode>" + mode + "</lock_mode><freq_infos>" + cell + "</freq_infos><all_bands></all_bands></" + tag + ">";
    const read = (lte: string, nr: string) => get("<response>" + lte + nr + "</response>", "https://router.invalid/api/net/lock-freq");
    const submit = { ...post, request: { url: "https://router.invalid/api/net/lock-freq", method: "POST" } };
    const cell = "<freq_info><band>1</band><freq>300</freq><pci>211</pci></freq_info>";
    const free = read(side("lte_info", 0), side("nr_info", 0));
    const locked = read(side("lte_info", 2, cell), side("nr_info", 0));
    const both = read(side("lte_info", 2, cell), side("nr_info", 3, "<freq_info><band>78</band></freq_info>"));
    const check = (item: string, ...entries: unknown[]) => diagnoseSecurityCapture(item, capture(...entries));
    assert.deepEqual(check("lte-cell", free, submit, locked, submit, free), { changed: true, restored: true });
    assert.deepEqual(check("lte-cell", free, submit, locked, submit, locked), { changed: true, restored: false });
    assert.deepEqual(check("lte-cell", free, submit, both, submit, free), { unconfirmed: "other-setting-changed" });
    assert.deepEqual(check("lte-band", free, submit, locked, submit, free), { unconfirmed: "unexpected-lock" });
    assert.deepEqual(check("lte-cell", free, submit, free, submit, free), { changed: false, restored: true });
    const refused = get("<error><code>100003</code></error>", free.request.url);
    assert.deepEqual(check("nr-cell", refused, submit, refused, submit, refused), { unconfirmed: "unsupported-fields" });
  });
  it("checks a 4G mask that got narrower, with the network mode, the other mask and the 5G lock unchanged", () => {
    const url = "https://router.invalid/api/net/net-mode";
    const read = (mask: string, band = "3fffffff") => get("<response><NetworkMode>00</NetworkMode><NetworkBand>" + band + "</NetworkBand><LTEBand>" + mask + "</LTEBand></response>", url);
    const submit = { ...post, request: { url, method: "POST" } };
    const none = "<lock_mode>0</lock_mode><freq_infos></freq_infos><all_bands></all_bands>";
    const nr = (inside = none) => get("<response><lte_info>" + none + "</lte_info><nr_info>" + inside + "</nr_info></response>", "https://router.invalid/api/net/lock-freq");
    const locked = nr("<lock_mode>3</lock_mode><freq_infos><freq_info><band>78</band></freq_info></freq_infos><all_bands></all_bands>");
    const check = (...entries: unknown[]) => diagnoseSecurityCapture("lte-band", capture(...entries));
    const around = (from: string, to: string, middle: unknown = nr()) => check(nr(), read(from), submit, read(to), middle, submit, read(from), nr());
    assert.deepEqual(around("5", "1"), { changed: true, restored: true });
    for (const [from, to] of [["1", "5"], ["5", "2"], ["5", "0"]] as const) assert.deepEqual(around(from, to), { unconfirmed: "unexpected-lock" });
    assert.deepEqual(around("5", "5"), { changed: false, restored: true });
    assert.deepEqual(around("5", "1", locked), { unconfirmed: "other-setting-changed", detail: "other-side" });
    for (const middle of [get("<error><code>100003</code></error>", nr().request.url), get("<response/>", "https://router.invalid/api/system/other")]) assert.deepEqual(around("5", "1", middle), { unconfirmed: "other-side-not-read" });
    assert.deepEqual(check(read("5"), submit, read("1"), submit, read("5")), { unconfirmed: "other-side-not-read" });
    assert.deepEqual(check(read("5"), submit, read("1", "1"), submit, read("5")), { unconfirmed: "other-setting-changed" });
    assert.deepEqual(diagnoseSecurityCapture("nr-band", capture(read("5"), submit, read("1"), submit, read("5"))), { unconfirmed: "extra-write" });
  });
  it("counts what a change did to the rows, and leaves the verdict alone", () => {
    const shape = (item: string, path: string, before: string, after: string) => {
      const url = "https://router.invalid" + path;
      const submit = { ...post, request: { url, method: "POST" } };
      const har = capture(get(before, url), submit, get(after, url), submit, get(before, url));
      const explained = explainSecurityCapture(item, har);
      assert.deepEqual([reviewSecurityCapture(item, har), "changed" in explained && explained.changed], [{ changed: true, restored: true }, true]);
      assert.doesNotMatch(JSON.stringify(explained), /02:00:5E|192\.0\.2|Lab|example|5060|6080|9443/);
      return explained.changeShape;
    };
    const bound = (...rows: Array<[number, number]>) => "<response><Hosts>" + rows.map(([n, ip]) => "<Host><HostEnabled>1</HostEnabled><HostHw>02:00:5E:10:00:0" + n +
      "</HostHw><HostIp>192.0.2." + ip + "</HostIp><hostname/></Host>").join("") + "</Hosts></response>";
    assert.deepEqual(shape("dhcp", "/api/dhcp/static-addr-info", bound([1, 11], [2, 12]), bound([1, 21], [3, 13], [4, 14])), { added: 2, removed: 1, edited: 1 });
    const rule = { enabled: false, name: "Lab", protocol: "tcp" as const, lan: "192.0.2.21", remote: "", lanPorts: "443", wanPorts: "9443", macAddress: "" };
    const forwards = (...rules: Array<typeof rule>) => jsonToXml("response", buildForwards(rules, false));
    assert.deepEqual(shape("port-forward", "/api/security/virtual-servers", forwards(rule), forwards({ ...rule, enabled: true })), { added: 0, removed: 0, edited: 1 });
    const domains = (...names: string[]) => "<response><urlfilters>" + names.map(n => "<urlfilter><value>" + n + ".example.org</value><status>0</status></urlfilter>").join("") + "</urlfilters></response>";
    const domain = shape("domain-deny", "/api/security/url-filter", domains("a"), domains("a", "b"));
    assert.deepEqual(domain, { added: 1, removed: 0, edited: 0, modeChanged: false });
    const sip = (on: number, port: number) => "<response><SipStatus>" + on + "</SipStatus><SipPort>" + port + "</SipPort></response>";
    assert.deepEqual(shape("sip", "/api/security/sip", sip(1, 5060), sip(0, 6080)), { switchChanged: true, portChanged: true });
  });
  it("tells the order of fields from the order of rows, and leaves a real difference alone", () => {
    const rows = (...entries: string[]) => "<response><policy>2</policy><macfilters>" + entries.map(e => "<macfilter>" + e + "</macfilter>").join("") + "</macfilters></response>";
    const a = "<value>02:00:5E:10:00:03</value><status>1</status>";
    const b = "<value>02:00:5E:10:00:04</value><status>1</status>";
    const flipped = "<status>1</status><value>02:00:5E:10:00:03</value>";
    const alike = () => true;
    const cases = [[rows(b, a), "row-order"], [rows(flipped, b), "field-order"], [rows(b, flipped), "field-and-row-order"], [rows(a, b).replace("><", ">\n<"), "spacing"],
      [rows(a, b).replaceAll("5E", "5e"), "letter-case"], [rows(a), "other"]] as const;
    for (const [text, kind] of cases) assert.deepEqual(textDifferences([rows(a, b), text], alike), [kind]);
    assert.deepEqual(textDifferences([rows(a, b), rows(a)], () => false), []);
  });
  it("explains without changing the verdict, the exit code or what stdout carried before", () => {
    const two = empty.replace("<macfilters/>", "<macfilters><macfilter><value>" + address + "</value><status>1</status></macfilter><macfilter><value>02:00:5E:10:00:04</value><status>1</status></macfilter></macfilters>");
    const turned = empty.replace("<macfilters/>", "<macfilters><macfilter><value>02:00:5E:10:00:04</value><status>1</status></macfilter><macfilter><value>" + address + "</value><status>1</status></macfilter></macfilters>");
    const har = capture(get(empty), post, get(two), get(turned), post, get(empty));
    assert.equal(reviewSecurityCapture("firewall-mac", har), null);
    const explained = explainSecurityCapture("firewall-mac", har);
    assert.equal("unconfirmed" in explained && explained.unconfirmed, "conflicting-readings");
    assert.deepEqual(explained.byMeaning, { note: "additional-only", basis: "parsed-fields", textDifferences: ["row-order"], changed: true, restored: true });
    const run = (...flags: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", "scripts/check-security-readback.ts", "firewall-mac", ...flags], { input: JSON.stringify(har), encoding: "utf8" });
    assert.deepEqual([run().status, run().stdout], [1, ""]);
    const long = run("--explain");
    assert.equal(long.status, 1);
    assert.doesNotMatch(long.stdout + long.stderr, /02:00:5E|router\.invalid|<response>/);
    assert.equal((JSON.parse(long.stdout) as { unconfirmed: string }).unconfirmed, "conflicting-readings");
  });
  it("gives read-only records, refusals and unchanged readings their own words", () => {
    const refusal = "<error><code>100003</code></error>";
    const explain = (...entries: unknown[]) => explainSecurityCapture("firewall-mac", capture(...entries));
    const extra = (path: string) => get("<response><Value>1</Value></response>", "https://router.invalid" + path);
    assert.deepEqual(explain(extra("/api/system/HostInfo"), extra("/api/security/firewall-switch"), get(empty), get(empty)), {
      unconfirmed: "reads-only", readings: { count: 2, readable: 2, consistent: true, missing: [], complete: true },
    });
    assert.deepEqual(explain(get(empty), get(empty)).readings?.missing, ["firewall-switch", "host-list"]);
    assert.equal(explain(get(empty), post, get(refusal), post, get(empty)).detail, "read-refused");
    const refused = { ...post, response: { status: 200, content: { text: refusal } } };
    assert.equal(explain(get(empty), refused, get(added)).detail, "write-refused");
    assert.equal(explain(get(empty), post, get(empty), post, get(empty)).detail, "no-visible-effect");
    assert.equal(explain(get(empty), post, post, get(empty)).detail, "ends-as-started");
    const other = { ...post, request: { url: "https://router.invalid/api/security/sip", method: "POST" } };
    assert.deepEqual(explain(get(empty), other, post, get(added), post, get(empty)).reminders, ["other-settings-written-in-window"]);
  });
  it("accepts one added device only, with the list mode and every earlier row as they were", () => {
    const list = (rows: Array<[number, number]>, policy = 2) => get("<response><policy>" + policy + "</policy><macfilters>" + rows.map(([n, status]) =>
      "<macfilter><value>02:00:5E:10:00:0" + n + "</value><status>" + status + "</status></macfilter>").join("") + "</macfilters></response>");
    const before = list([[4, 1]]);
    const why = (after: ReturnType<typeof get>) => explainSecurityCapture("firewall-mac", capture(before, post, after, post, before));
    const verdict = (after: ReturnType<typeof get>) => reviewSecurityCapture("firewall-mac", capture(before, post, after, post, before));
    for (const after of [list([[4, 1], [3, 1]]), list([[3, 1], [4, 1]])]) assert.deepEqual(verdict(after), { changed: true, restored: true });
    for (const [after, detail] of [[list([[4, 1], [3, 1]], 1), "list-mode-changed"], [list([[3, 1], [5, 1]]), "earlier-row-changed"],
      [list([[4, 0], [3, 1]]), "earlier-row-changed"], [list([[4, 1], [3, 1], [5, 1]]), "not-one-row-added"]] as const) {
      assert.equal(verdict(after), null);
      const explained = why(after);
      assert.deepEqual(["unconfirmed" in explained && explained.unconfirmed, explained.detail], ["other-setting-changed", detail]);
      assert.doesNotMatch(JSON.stringify(explained), /02:00:5E/);
    }
  });
});
