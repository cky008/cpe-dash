import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeMac } from "../src/access-state.ts";
import { type DhcpPool, type Reservation, planReservation, readReservation, sameReservations } from "../src/lan-settings.ts";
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
  it("reads just the pool, lease and DNS and keeps an absent or malformed pool unknown", () => {
    const xml = "<response><DhcpIPAddress>192.0.2.1</DhcpIPAddress><DhcpLanNetmask>255.255.255.0</DhcpLanNetmask>" +
      "<DhcpStatus>1</DhcpStatus><DhcpStartIPAddress>192.0.2.10</DhcpStartIPAddress><DhcpEndIPAddress>192.0.2.99</DhcpEndIPAddress>" +
      "<DhcpLeaseTime>3600</DhcpLeaseTime><PrimaryDns>192.0.2.10</PrimaryDns><SecondaryDns></SecondaryDns><homeurl>example.invalid</homeurl></response>";
    assert.deepEqual(parseDhcpPool(xml), pool);
    for (const bad of ["", xml.replace("255.255.255.0", "255.0.255.0"), xml.replace("192.0.2.99", "192.0.3.11"), xml.replace("192.0.2.99", "192.0.2.9")]) assert.equal(parseDhcpPool(bad), null);
    assert.deepEqual(parseDhcpPool(xml.replace("3600", "?"))?.leaseSeconds, null);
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
