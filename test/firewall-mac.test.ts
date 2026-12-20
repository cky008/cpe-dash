import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseFirewallMacFilter, buildFirewallMacFilterRequest } from "../src/protocols/hilink/access-control.ts";
import { jsonToXml } from "../src/protocols/hilink/xml.ts";
import { planFirewallChange, type AccessGuard } from "../src/access-plan.ts";
import { firewallDenies, type FirewallTable } from "../src/access-state.ts";

const mac = "02:00:5E:10:00:01";
const other = "00:00:5E:00:53:01";
const row = `<macfilter><value>${mac.toLowerCase()}</value><status>0</status></macfilter>`;
const wrap = (rows = row, policy = "2") => `<response><macfilters>${rows}</macfilters><policy>${policy}</policy></response>`;

describe("the firewall MAC table", () => {
  it("reads either field order, preserves disabled rows and never sends local labels", () => {
    const table = parseFirewallMacFilter(`<?xml version="1.0"?>\n${wrap(row + `<macfilter><status>1</status><value>${other}</value></macfilter>`)}`,
      "<config><lanmacfilter><number>8</number></lanmacfilter></config>");
    assert.deepEqual(table, { policy: "deny", maxEntries: 8, entries: [{ macAddress: mac, active: false }, { macAddress: other, active: true }] });
    assert.ok(table);
    const entries = table.entries.map(e => ({ ...e, name: "Example" }));
    assert.equal(jsonToXml("request", buildFirewallMacFilterRequest({ ...table, entries })),
      `<request><policy>2</policy><macfilters><macfilter><status>0</status><value>${mac}</value></macfilter><macfilter><status>1</status><value>${other}</value></macfilter></macfilters></request>`);
  });
  it("uses an explicit empty container to clear a deny list and caps the limit at 32", () => {
    for (const config of ["", "<lanmacfilter><number>99</number></lanmacfilter>"]) {
      const table = parseFirewallMacFilter(wrap(""), config);
      assert.deepEqual(table, { policy: "deny", maxEntries: 32, entries: [] });
      assert.ok(table);
      assert.equal(jsonToXml("request", buildFirewallMacFilterRequest(table)), "<request><policy>2</policy><macfilters></macfilters></request>");
    }
    assert.equal(parseFirewallMacFilter("<response><policy>1</policy><macfilters/></response>")?.policy, "allow");
  });
  it("refuses partial, ambiguous, malformed or extended reads before a whole-table rewrite", () => {
    for (const bad of ["", "<response/>", wrap(row,"3"), wrap(row + row), wrap(row + "<extra/>"), wrap(row.replace("0</status>", "2</status>")),
      wrap(row.replace(mac.toLowerCase(), "invalid")), wrap(row.replace("<value>", "<value/><value>")), wrap().replace("<policy>", "<new/><policy>"),
      wrap().replace("<policy>", "<policy>1</policy><policy>"), wrap().replace("</macfilters>", ""), wrap("<macfilter/>"),
      wrap(row.replace("<value>", "<constructor/><value>")), wrap().replace("<macfilter>", "<macfilter id='1'>"), wrap("garbage"), wrap() + "<extra/>"]) {
      assert.equal(parseFirewallMacFilter(bad), null, bad);
    }
  });
});


const guard: AccessGuard = {
  protectedDevices: [{ macAddress: mac, reason: "daemon-host", wireless: false }, { macAddress: other, reason: "requester", wireless: true }],
  onlineWifiMacs: [other],
};
const target = "00:00:5E:00:53:03";
const empty: FirewallTable = { policy: "deny", entries: [], maxEntries: 32 };
const name = "Example";
describe("firewall access planning", () => {
  it("stops a list edit if another administrator changed policy during confirmation", () => {
    assert.throws(() => planFirewallChange(empty, { kind: "entries", expectedPolicy: "allow", add: [{ macAddress: target, name }] }, guard), { code: "WRONG_POLICY" });
  });
  it("edits only the requested rows and recognizes an idempotent change", () => {
    const before = { ...empty, entries: [{ macAddress: target, active: false }] };
    assert.equal(firewallDenies(before, target), false);
    const add = { kind: "block", macAddress: target, name } as const;
    const table = planFirewallChange(before, add, guard);
    assert.ok(table);
    assert.equal(firewallDenies(table, target), true);
    assert.equal(planFirewallChange(table, add, guard), null);
    assert.equal(before.entries[0]?.active, false);
    assert.deepEqual(planFirewallChange(table, { kind: "unblock", macAddress: target }, guard), empty);
    assert.equal(planFirewallChange(empty, { kind: "unblock", macAddress: target }, guard), null);
    assert.throws(() => planFirewallChange({ ...before, maxEntries: 1 }, { ...add, macAddress: "00:00:5E:00:53:04" }, guard), { code: "LIST_FULL" });
  });
  it("protects the wired host and requester in both modes, even if a stored row is inactive", () => {
    const entries = [mac, other].map(macAddress => ({ macAddress, name }));
    const allow = planFirewallChange(empty, { kind: "mode", mode: "allow", entries }, guard);
    assert.ok(allow);
    assert.equal(firewallDenies(allow, other), false);
    assert.equal(firewallDenies(allow, target), true);
    for (const macAddress of [mac, other]) {
      assert.throws(() => planFirewallChange(empty, { kind: "block", macAddress, name }, guard), { code: "PROTECTED_DEVICE" });
      assert.throws(() => planFirewallChange(allow, { kind: "entries", remove: [macAddress] }, guard), { code: "PROTECTED_DEVICE" });
      assert.throws(() => planFirewallChange({ ...allow, entries: allow.entries.map(e => ({ ...e, active: e.macAddress !== macAddress })) }, { kind: "entries", add: [{ macAddress: target, name }] }, guard), { code: "PROTECTED_DEVICE" });
    }
    assert.throws(() => planFirewallChange(allow, { kind: "unblock", macAddress: target, expectedMode: "deny" }, guard), { code: "WRONG_POLICY" });
    assert.throws(() => planFirewallChange(empty, { kind: "mode", mode: "allow", entries: [] }, guard), { code: "EMPTY_ALLOW_LIST" });
    assert.deepEqual(planFirewallChange(allow, { kind: "mode", mode: "deny", entries: [] }, guard), empty);
  });
  it("removes one device to block in allow mode and adds it back without flipping the policy", () => {
    const allow = planFirewallChange(empty, { kind: "mode", mode: "allow", entries: [mac, other, target].map(macAddress => ({ macAddress, name })) }, guard);
    assert.ok(allow);
    const block = { kind: "block", macAddress: target, expectedMode: "allow", name } as const;
    const reduced = planFirewallChange(allow, block, guard);
    assert.ok(reduced);
    assert.deepEqual(reduced.entries.map(e => e.macAddress), [mac, other]);
    assert.equal(reduced.policy, "allow");
    assert.equal(planFirewallChange(reduced, block, guard), null);
    assert.deepEqual(planFirewallChange(reduced, { kind: "unblock", macAddress: target }, guard), allow);
    assert.throws(() => planFirewallChange(allow, { ...block, macAddress: mac }, guard), { code: "PROTECTED_DEVICE" });
    assert.throws(() => planFirewallChange(empty, block, guard), { code: "WRONG_POLICY" });
  });
  it("hard limits the size even if a router claims a larger table", () => {
    const add = Array.from({ length: 33 }, (_, i) => ({ macAddress: "00:00:5E:00:53:" + (i + 5).toString(16).padStart(2, "0"), name }));
    assert.throws(() => planFirewallChange({ ...empty, maxEntries: 64 }, { kind: "entries", add }, guard), { code: "LIST_FULL" });
    assert.throws(() => planFirewallChange(empty, { kind: "entries", remove: ["bad"] }, guard), { code: "INVALID_MAC" });
  });
});
