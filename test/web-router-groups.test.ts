import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LAN_SECTIONS } from "../src/lan-settings.ts";
import { AUTO_READ_MS, FILTER_SWITCH, FRESH_READ_MS, LAN_ASKED, ROUTER_GROUPS, lanGroup, sameReading } from "../web/src/core/router-groups.ts";

describe("the groups of the router's settings", () => {
  it("puts every LAN panel in exactly one group", () => {
    const placed = ROUTER_GROUPS.flatMap((group) => group.lan);
    assert.deepEqual([...placed].sort(), [...LAN_SECTIONS].sort());
    assert.equal(new Set(placed).size, placed.length);
  });

  it("names the group a panel's own button goes to", () => {
    assert.equal(lanGroup("dhcp"), "lan");
    assert.equal(lanGroup("ipFilter"), "firewall");
    assert.equal(lanGroup("domainFilter"), "firewall");
    assert.equal(lanGroup("routerLog"), "system");
    for (const section of LAN_SECTIONS) assert.ok(ROUTER_GROUPS.find((group) => group.id === lanGroup(section))?.lan.includes(section));
  });

  it("keeps a filter list with the switch that puts it in force, in the firewall's group", () => {
    const firewall = ROUTER_GROUPS.find((group) => group.id === "firewall");
    assert.deepEqual(Object.keys(FILTER_SWITCH).sort(), [...(firewall?.lan ?? [])].sort());
    assert.equal(FILTER_SWITCH.ipFilter, "ipFilterSwitch");
    assert.equal(FILTER_SWITCH.domainFilter, "urlFilterSwitch");
  });

  it("reads the router's log only when asked", () => {
    assert.deepEqual([...LAN_ASKED], ["routerLog"]);
  });

  it("reads an open group again every quarter of a minute, and checks a change against a read older than three seconds", () => {
    assert.equal(AUTO_READ_MS, 15_000);
    assert.equal(FRESH_READ_MS, 3_000);
    // A change made right after the read by itself is never checked twice
    assert.ok(FRESH_READ_MS < AUTO_READ_MS);
  });
});

describe("whether two reads show the same", () => {
  const read = { capturedAtMs: 1, capturedAtIso: "a", upnpEnabled: true, firewall: { mainSwitch: true, wanPortPingSwitch: false }, rules: [{ port: 80, enabled: true }] };

  it("leaves out when a read was made and what was written since", () => {
    const later = { ...read, capturedAtMs: 2, capturedAtIso: "b", writes: [{ setting: "upnpEnabled", state: "checked" }] };
    assert.equal(sameReading(read, later), false);
    assert.equal(sameReading(read, later, ["capturedAtMs", "capturedAtIso", "writes"]), true);
  });

  it("sees a switch that changed, however deep", () => {
    assert.equal(sameReading(read, { ...read, upnpEnabled: false }, ["capturedAtMs"]), false);
    assert.equal(sameReading(read, { ...read, firewall: { ...read.firewall, wanPortPingSwitch: true } }, ["capturedAtMs"]), false);
    assert.equal(sameReading(read, { ...read, rules: [{ port: 80, enabled: false }] }, ["capturedAtMs"]), false);
    assert.equal(sameReading(read, { ...read, rules: [] }, ["capturedAtMs"]), false);
  });

  it("does not go by the order the fields come in", () => {
    const shuffled = { rules: [{ enabled: true, port: 80 }], firewall: { wanPortPingSwitch: false, mainSwitch: true }, upnpEnabled: true, capturedAtIso: "a", capturedAtMs: 1 };
    assert.equal(sameReading(read, shuffled), true);
  });

  it("goes by the order of a list, which is the router's", () => {
    const two = { rules: [{ port: 80 }, { port: 443 }] };
    assert.equal(sameReading(two, { rules: [{ port: 443 }, { port: 80 }] }), false);
  });

  it("leaves a field out only at the top: a rule's own field of that name counts", () => {
    assert.equal(sameReading({ writes: 1, rule: { writes: 1 } }, { writes: 2, rule: { writes: 2 } }, ["writes"]), false);
    assert.equal(sameReading({ writes: 1, rule: { writes: 1 } }, { writes: 2, rule: { writes: 1 } }, ["writes"]), true);
  });

  it("takes a field that is not there and one left undefined for the same, and null for a value", () => {
    assert.equal(sameReading({ a: 1 }, { a: 1, b: undefined }), true);
    assert.equal(sameReading({ a: 1 }, { a: 1, b: null }), false);
  });
});
