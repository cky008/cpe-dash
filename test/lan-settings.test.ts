import { parseUpnpMappings } from "../src/protocols/hilink/lan-settings.ts";
import { lanForOutput as maskLan } from "../src/redact.ts";
import { parseRouterLog, parseSip } from "../src/protocols/hilink/lan-settings.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeMac } from "../src/access-state.ts";
import { type DhcpPool, type Reservation, planReservation, readReservation, sameBindings, sameReservations } from "../src/lan-settings.ts";
import { buildReservations, parseDhcpPool, parseReservations } from "../src/protocols/hilink/lan-settings.ts";
import { jsonToXml } from "../src/protocols/hilink/xml.ts";

const mac = "02:00:5E:10:00:01";
const second = "02:00:5E:10:00:02";
const ip = "192.0.2.21";
const item: Reservation = { macAddress: mac, ipAddress: ip, name: "Reader & tablet" };
const reserve = { action: "reserve", ...item } as const;
const pool: DhcpPool = { enabled: true, gateway: "192.0.2.1", netmask: "255.255.255.0", start: "192.0.2.10", end: "192.0.2.99", leaseSeconds: 3600, dns: ["192.0.2.10"] };
const row = "<Host><ID>1</ID><HostHw>" + mac.toLowerCase() + "</HostHw><hostname>Reader &amp; tablet</hostname><HostIndex>1</HostIndex><HostEnabled>1</HostEnabled><HostIp>" + ip + "</HostIp></Host>";
const list = (body: string) => "<response><Hosts>" + body + "</Hosts></response>";

describe("DHCP settings and reservations", () => {
  it("keeps a revision-bound device address separate from a chosen DHCP address", () => {
    const macAddress = "02:00:5E:00:00:01", revision = "a".repeat(64);
    const input = { action: "reserve", macAddress, ipAddress: "192.0.2.35", currentIp: "192.0.2.23", revision };
    assert.deepEqual(readReservation(input), input);
    for (const currentIp of ["", "not an address", "192.0.2.256", "2001:db8::1", null, []]) {
      assert.throws(() => readReservation({ ...input, currentIp }));
    }
    assert.throws(() => readReservation({ ...input, revision: undefined }));
    assert.throws(() => readReservation({ ...input, action: "remove" }));
    const legacy = { action: "reserve", macAddress, ipAddress: "192.0.2.35" };
    assert.deepEqual(readReservation(legacy), legacy);
  });

  it("reads just the pool, lease and DNS and keeps an absent or malformed pool unknown", () => {
    const xml = "<response><DhcpIPAddress>192.0.2.1</DhcpIPAddress><DhcpLanNetmask>255.255.255.0</DhcpLanNetmask>" +
      "<DhcpStatus>1</DhcpStatus><DhcpStartIPAddress>192.0.2.10</DhcpStartIPAddress><DhcpEndIPAddress>192.0.2.99</DhcpEndIPAddress>" +
      "<DhcpLeaseTime>3600</DhcpLeaseTime><PrimaryDns>192.0.2.10</PrimaryDns><SecondaryDns></SecondaryDns><homeurl>example.invalid</homeurl></response>";
    assert.deepEqual(parseDhcpPool(xml), pool);
    for (const bad of ["", xml.replace("255.255.255.0", "255.0.255.0"), xml.replace("192.0.2.99", "192.0.3.11"), xml.replace("192.0.2.99", "192.0.2.9")]) assert.equal(parseDhcpPool(bad), null);
    assert.deepEqual(parseDhcpPool(xml.replace("3600", "?"))?.leaseSeconds, null);
  });
  it("requires unambiguous fields for the pool used by static leases and forwarding", () => {
    const fields = ["<DhcpIPAddress>192.0.2.1</DhcpIPAddress>", "<DhcpLanNetmask>255.255.255.0</DhcpLanNetmask>",
      "<DhcpStatus>1</DhcpStatus>", "<DhcpStartIPAddress>192.0.2.10</DhcpStartIPAddress>", "<DhcpEndIPAddress>192.0.2.99</DhcpEndIPAddress>"];
    const xml = "<response>" + fields.join("") + "<Other><Name>ok</Name></Other></response>";
    assert.equal(parseDhcpPool(xml)?.gateway, pool.gateway);
    for (const tag of fields) {
      assert.equal(parseDhcpPool(xml.replace(tag, tag + tag)), null);
      assert.equal(parseDhcpPool(xml.replace(tag, "<Other>" + tag + "</Other>")), null);
      assert.equal(parseDhcpPool(xml.replace(tag, tag + "<Other>" + tag + "</Other>")), null);
    }
  });

  it("re-numbers a complete list, decodes names once and never copies IDs into a request", () => {
    assert.deepEqual(parseReservations(list(row)), [item]);
    assert.deepEqual(parseReservations(list("")), []);
    const extra = { macAddress: second, ipAddress: "192.0.2.24", name: "" };
    const request = jsonToXml("request", buildReservations([item, extra]));
    assert.match(request, /<Hosts><Host><index>1<\/index><hostname>Reader &amp; tablet<\/hostname><HostHw>02:00:5E:10:00:01<\/HostHw>/);
    assert.match(request, /<Host><index>2<\/index><hostname><\/hostname><HostHw>02:00:5E:10:00:02<\/HostHw>/);
    assert.doesNotMatch(request, /ID|HostEnabled|HostIndex/);
    assert.equal(jsonToXml("request", buildReservations([])), "<request><Hosts></Hosts></request>");
    assert.ok(sameReservations([item, extra], [extra, item]));
    assert.ok(!sameReservations([item], [{ ...item, name: "different" }]));
    assert.ok(sameBindings([item, extra], [extra, { ...item, name: "different" }]), "the router may choose the label");
    for (const other of [[], [extra], [item, extra], [{ ...item, ipAddress: "192.0.2.99" }], [{ ...item, macAddress: second }]]) assert.ok(!sameBindings([item], other));
  });
  it("preserves spaces in labels of other reservations and stops an edit if the previous address changed", () => {
    const spaced = list(row.replace("Reader &amp; tablet", " Reader "));
    assert.equal(parseReservations(spaced)?.[0]?.name, " Reader ");
    assert.equal(parseReservations("<response><Hosts>  </Hosts></response>")?.length, 0);
    const change = readReservation({ action: "remove", macAddress: mac, expectedIp: "192.0.2.22" });
    assert.throws(() => planReservation([item], pool, change, []));
    assert.throws(() => planReservation([item], pool, readReservation({ ...reserve, expectedIp: "" }), []));
    assert.throws(() => readReservation({ ...reserve, expectedIp: "invalid" }));
    assert.deepEqual(planReservation([item], pool, readReservation({ ...change, expectedIp: ip }), []), []);
  });
  it("refuses an ambiguous table, including an inactive binding whose flag the page cannot write back", () => {
    for (const body of [row + row, row.replace("Enabled>1", "Enabled>0"), row.replace("HostIp>", "other>"), row.replace(ip, "192.0.2.099"),
      row.replace(mac.toLowerCase(), "bad"), row + "<Extra/>", row.replace("<ID>", "<New/><ID>"), row + row.replace(mac.toLowerCase(), second),
      row.replace("<HostIndex>1", "<HostIndex>1</HostIndex><HostIndex>1"), row.replace("<hostname>", "<hostname><x/>")]) {
      assert.equal(parseReservations(list(body)), null, body);
    }
    assert.equal(parseReservations("<response/>"), null);
    assert.equal(parseReservations(list(row.repeat(33))), null);
  });
  it("checks reserve and remove before a login, keeping an optional label local to the edited row", () => {
    assert.deepEqual(readReservation({ ...reserve, macAddress: mac.toLowerCase() }), reserve);
    assert.deepEqual(readReservation({ action: "remove", macAddress: mac }), { action: "remove", macAddress: mac });
    for (const bad of [{}, { ...reserve, action: "clear" }, { ...reserve, macAddress: "FF:FF:FF:FF:FF:FF" }, { ...reserve, ipAddress: "127.0.0.1" },
      { ...reserve, ipAddress: "256.0.0.1" }, { ...reserve, ipAddress: "0.0.0.0" }, { ...reserve, name: "a".repeat(65) }]) assert.throws(() => readReservation(bad));
  });
  it("edits a single binding, keeping all other rows, and rejects collisions, non-host addresses and a full list", () => {
    const extra = { macAddress: second, ipAddress: "192.0.2.24", name: "Phone" };
    const plan = (rows: Reservation[]) => planReservation(rows, pool, reserve, []);
    assert.deepEqual(plan([extra]), [extra, item]);
    assert.equal(plan([item]), null);
    assert.equal(planReservation([], pool, { action: "remove", macAddress: mac }, []), null);
    assert.deepEqual(planReservation([item, extra], pool, { action: "remove", macAddress: mac }, []), [extra]);
    assert.deepEqual(plan([{ ...item, ipAddress: "192.0.2.15" }, extra]), [item, extra]);
    assert.throws(() => plan([{ ...extra, ipAddress: ip }]));
    assert.throws(() => planReservation([], pool, reserve, [{ macAddress: second, ipv4Address: ip, active: true }]));
    assert.deepEqual(planReservation([], pool, reserve, [{ macAddress: mac, ipv4Address: ip, active: true }]), [item]);
    for (const ipAddress of ["192.0.2.0", "192.0.2.255", "192.0.2.1", "192.0.3.3"]) assert.throws(() => planReservation([], pool, { ...reserve, ipAddress }, []));
    assert.throws(() => planReservation([], { ...pool, enabled: false }, reserve, []));
    assert.throws(() => plan(Array.from({ length: 32 }, (_, i) => ({ macAddress: normalizeMac("02:00:5E:10:10:" + i.toString(16).padStart(2, "0")) ?? "", ipAddress: "192.0.2." + (i + 50), name: "" }))));
  });
});

describe("UPnP port mappings", () => {
  it("reads just the fields shown on the router, including descriptions as inert text", () => {
    const row = "<upnpportmapping><internalclient>192.0.2.21</internalclient><protocol>TCP</protocol><externalport>9443</externalport><internalport>443</internalport><portmappingdesc>&lt;b&gt;Example&lt;/b&gt;</portmappingdesc><ignored>123</ignored></upnpportmapping>";
    const reply = (rows: string) => "<response><upnpportmappings>" + rows + "</upnpportmappings></response>";
    const rows = parseUpnpMappings(reply(row + row.replace("TCP", "UDP")));
    assert.ok(rows && rows.length === 2);
    assert.deepEqual(rows[1], { internalClient: "192.0.2.21", protocol: "UDP", externalPort: 9443, internalPort: 443, description: "<b>Example</b>" });
    assert.deepEqual(parseUpnpMappings(reply("")), []);
    assert.deepEqual(parseUpnpMappings("<response><upnpportmappings/></response>"), []);
    for (const body of ["", "<response/>", reply("<other/>"), reply(row.replace("9443", "0")), reply(row.replace("443</internal", "65536</internal")),
      reply(row.replace("TCP", "SCTP")), reply(row.replace("192.0.2.21", "bad")), reply(row.replace("<protocol>", "<protocol>TCP</protocol><protocol>"))]) {
      assert.equal(parseUpnpMappings(body), null);
    }
    const masked = JSON.stringify(maskLan({ section: "upnpMappings", enabled: true, entries: rows }, true));
    assert.doesNotMatch(masked, /Example|192\.0\.2\.21/);
    assert.match(masked, /9443/);
  });
});

describe("HiLink SIP ALG", () => {
  it("requires a complete and unambiguous switch and port regardless of tag order", () => {
    const parse = (port: string, bit = "0", extra = "") => parseSip("<response><SipPort>" + port + "</SipPort><SipStatus>" + bit + "</SipStatus>" + extra + "</response>");
    assert.deepEqual(parse("1"), { enabled: false, port: 1 });
    assert.deepEqual(parse("65535", "1"), { enabled: true, port: 65535 });
    for (const port of ["", "0", "0123", "65536", "1e2", "<v>2</v>"]) assert.equal(parse(port), null);
    assert.equal(parse("5060", "2"), null);
    assert.equal(parse("5060", "1", "<SipStatus>0</SipStatus>"), null);
    assert.equal(parse("5060", "1", "<Extra/>"), null);
  });
});

describe("HiLink router log", () => {
  const view = (value: string) => parseRouterLog("<response><DisplayType>1</DisplayType><DisplayLevel>notice</DisplayLevel><LogContent>" + value + "</LogContent></response>");
  it("decodes one level of entities, preserves text and hides every free-form line at the output boundary", () => {
    const log = view("Desk&#32;A\\n&lt;strong&gt;&#x41;&lt;/strong&gt;\r\n192.0.2.18&#8238;\n&amp;lt;B&amp;gt;\\n");
    assert.ok(log);
    assert.deepEqual(log.lines, ["Desk A", "<strong>A</strong>", "192.0.2.18", "&lt;B&gt;"]);
    assert.equal(log.truncated, false);
    assert.equal(maskLan(log, false), log);
    assert.deepEqual(maskLan(log, true), { section: "routerLog", lines: [], lineCount: 4, truncated: false, redacted: true });
    assert.equal(log.lines[0], "Desk A");
    assert.deepEqual(view("")?.lines, []);
    for (const bad of ["<response/>", "<html>error</html>", "<response><LogContent>one</LogContent><LogContent>two</LogContent></response>"]) {
      assert.equal(parseRouterLog(bad), null);
    }
  });
  it("bounds the size and number of lines before showing them to a client", () => {
    const long = view(("Test line " + "x".repeat(2200) + "\\n").repeat(450));
    assert.ok(long?.truncated);
    assert.ok(long.lines.length && long.lines.length <= 200);
    assert.ok(long.lines.join("").length <= 32000);
    assert.equal(view("x\\n".repeat(201))?.truncated, true);
    assert.equal(view("x".repeat(1023) + "📶")?.lines[0]?.at(-1), "\ufffd");
  });
});
