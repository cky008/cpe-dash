import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_MAC_FILTER_ENTRIES, readWifiMacFilterChange, readWifiMacFilterTool, readTimeRuleTool, readWifiAccessTool } from "../src/control-input.ts";
import { CpeControlValidationError } from "../src/control-error.ts";
import { numberLimit, oneOf, optionalString, queryLimit, requiredString, stringArray } from "../src/input/fields.ts";
import { MCP_TOOLS, OPERATION_NAMES, type McpOperation, mcpBinding, operationInput, operationRecord, toolInput } from "../src/operations/registry.ts";
import { SMS_LIMITS } from "../src/sms/limits.ts";

/**
 * One set of field checks for every entrance (src/input/fields.ts), one place for the SMS limits
 * (src/sms/limits.ts), and no agent tool that hands its raw arguments to its handler: an agent's
 * input goes through a reader of its own, as REST's does, with the same words for the same mistake.
 */

const MCP_OPERATIONS = OPERATION_NAMES.filter((op): op is McpOperation => operationRecord(op).mcp !== undefined);
const macs = (n: number) => Array.from({ length: n }, (_, i) => `02:00:5E:10:${String(Math.floor(i / 100)).padStart(2, "0")}:${String(i % 100).padStart(2, "0")}`);
const uids = (n: number) => Array.from({ length: n }, (_, i) => `u${i}`);

describe("the shared field checks", () => {
  it("refuse a mistake in one wording, and take null as left out", () => {
    assert.equal(optionalString({ a: null }, "a", 5), undefined);
    assert.equal(optionalString({}, "a", 5), undefined);
    assert.throws(() => optionalString({ a: 1 }, "a", 5), /^CpeControlValidationError: Field "a" must be a string$/);
    assert.throws(() => optionalString({ a: "abcdef" }, "a", 5), /Field "a" exceeds 5 characters/);
    assert.throws(() => requiredString({ a: "  " }, "a", 5), /Field "a" is required/);
    assert.equal(requiredString({ a: "ab" }, "a", 5), "ab");
    assert.deepEqual(stringArray({ a: ["x"] }, "a", { maxItems: 1 }), ["x"]);
    assert.throws(() => stringArray({ a: ["x", "y"] }, "a", { maxItems: 1 }), /Field "a" accepts at most 1 items/);
    assert.throws(() => stringArray({ a: [1] }, "a", { maxItems: 1 }), /Field "a" must be an array of strings/);
    assert.throws(() => stringArray({ a: ["x".repeat(129)] }, "a", { maxItems: 1 }), /must be an array of strings/, "an item longer than a uid or a MAC");
    assert.equal(oneOf({}, "m", ["x", "y"], "x"), "x");
    assert.throws(() => oneOf({}, "m", ["x", "y"]), /Field "m" is required/);
    assert.throws(() => oneOf({ m: "z" }, "m", ["x", "y"], "x"), /Field "m" must be one of x, y/);
    assert.equal(numberLimit({ limit: 7.9 }, "limit", { fallback: 3, max: 5 }), 5);
    assert.equal(numberLimit({ limit: 0 }, "limit", { fallback: 3, max: 5 }), 1);
    assert.equal(numberLimit({}, "limit", { fallback: 3, max: 5 }), 3);
    assert.throws(() => numberLimit({ limit: "4" }, "limit", { fallback: 3, max: 5 }), /Field "limit" must be a number/);
    assert.equal(queryLimit("9", { fallback: 3, max: 5 }), 5);
    assert.throws(() => queryLimit("4x", { fallback: 3, max: 5 }), /Invalid limit "4x"/);
  });
});

describe("an agent's tool reads its arguments through a reader, never as sent", () => {
  it("gives no handler the raw arguments", () => {
    for (const op of MCP_OPERATIONS) {
      const args = { confirm: true };
      let input: unknown;
      try {
        input = toolInput(op, args);
      } catch (err) {
        assert.ok(err instanceof CpeControlValidationError, `${op}: a refusal, not a crash`);
        continue;
      }
      assert.notEqual(input, args, `${op} hands its handler the arguments as sent`);
    }
  });

  it("refuses an access tool's list item that is no string, instead of sending it as an empty MAC", () => {
    assert.throws(() => toolInput("wifiMacFilter", { add: [1] }), /Field "add" must be an array of strings/);
    assert.throws(() => toolInput("wifiMacFilter", { mode: "allow", macAddresses: ["02:00:5E:10:00:01", null] }), /Field "macAddresses" must be an array of strings/);
    assert.throws(() => toolInput("wifiMacFilter", { mode: "sometimes" }), /Field "mode" must be one of off, allow, deny/);
    assert.throws(() => toolInput("wifiMacFilter", {}), /Specify "mode", or "add" \/ "remove" entries/);
    assert.deepEqual(readWifiMacFilterTool({ remove: ["02:00:5E:10:00:01"] }), { kind: "entries", add: [], remove: ["02:00:5E:10:00:01"] });
  });

  it("checks the optional confirmed mode for both device controls on REST and MCP", () => {
    const args = { action: "block", macAddress: "02:00:5E:10:00:01", expectedMode: "allow" };
    for (const op of ["firewallDeviceAccess", "wifiAccess"] as const) {
      const change = operationInput(op, args);
      assert.ok("expectedMode" in change && change.expectedMode === "allow");
      assert.equal(toolInput(op, args).expectedMode, "allow");
      assert.throws(() => toolInput(op, { ...args, expectedMode: "unknown" }));
    }
    assert.throws(() => operationInput("firewallDeviceAccess", { ...args, expectedMode: "off" }));
    assert.equal(toolInput("wifiAccess", { ...args, expectedMode: "off" }).expectedMode, "off");
  });

  it("requires one device identifier for blocking and for a time rule", () => {
    assert.throws(() => readWifiAccessTool({ action: "block", macAddress: "02:00:5E:10:00:01", ipv4Address: "192.168.8.20" }), /only one/);
    assert.deepEqual(readWifiAccessTool({ action: "block", macAddress: "02:00:5E:10:00:01" }), { action: "block", device: { macAddress: "02:00:5E:10:00:01" } });
    assert.deepEqual(readWifiAccessTool({ action: "unblock", macAddress: " ", ipv4Address: " 192.168.8.20 " }), { action: "unblock", device: { ipv4Address: "192.168.8.20" } });
    assert.throws(() => readWifiAccessTool({ action: "block" }), /Specify "macAddress" or "ipv4Address"/);
    assert.throws(() => readWifiAccessTool({ action: "kick", macAddress: "02:00:5E:10:00:01" }), /Field "action" must be one of block, unblock/);
    assert.deepEqual(readTimeRuleTool({ action: "delete", id: "r1" }), { kind: "delete", id: "r1" });
    assert.deepEqual(readTimeRuleTool({ action: "update", id: "r1", ipv4Address: "192.168.8.20", weekMask: "1111100", startTime: "08:00", endTime: "18:00" }), {
      kind: "update",
      id: "r1",
      device: { ipv4Address: "192.168.8.20" },
      rule: { weekMask: "1111100", startTime: "08:00", endTime: "18:00", enabled: true },
    });
    assert.throws(() => readTimeRuleTool({ action: "create", macAddress: "02:00:5E:10:00:01", weekMask: "1111100", startTime: "08:00" }), /Field "endTime" is required/);
    assert.throws(() => readTimeRuleTool({ action: "rename" }), /Field "action" must be one of create, update, delete/);
  });
});

describe("one limit for the same list, whichever way it comes in", () => {
  it("takes as many devices for the Wi-Fi MAC filter from an agent as from REST", () => {
    for (const key of ["macAddresses", "add", "remove"]) {
      assert.equal(mcpBinding("wifiMacFilter").properties[key]?.maxItems, MAX_MAC_FILTER_ENTRIES, key);
    }
    const entries = macs(MAX_MAC_FILTER_ENTRIES).map((macAddress) => ({ macAddress, name: "" }));
    const rest = readWifiMacFilterChange({ mode: "allow", entries });
    assert.ok(rest.kind === "mode");
    assert.equal(rest.entries?.length, MAX_MAC_FILTER_ENTRIES);
    assert.throws(() => readWifiMacFilterChange({ mode: "allow", entries: [...entries, entries[0]] }), new RegExp(`at most ${MAX_MAC_FILTER_ENTRIES}`));
    const agent = readWifiMacFilterTool({ mode: "allow", macAddresses: macs(MAX_MAC_FILTER_ENTRIES) });
    assert.ok(agent.kind === "mode");
    assert.equal(agent.macAddresses?.length, MAX_MAC_FILTER_ENTRIES);
    assert.throws(() => readWifiMacFilterTool({ mode: "allow", macAddresses: macs(MAX_MAC_FILTER_ENTRIES + 1) }), new RegExp(`accepts at most ${MAX_MAC_FILTER_ENTRIES} items`));
    assert.throws(() => readWifiMacFilterChange({ remove: macs(MAX_MAC_FILTER_ENTRIES + 1) }), /Field "remove" accepts at most/);
  });

  it("refuses a REST delete of more messages than the service deletes, at the first check", () => {
    assert.deepEqual(operationInput("smsDelete", { uids: uids(SMS_LIMITS.deletePerRequest) }), { uids: uids(SMS_LIMITS.deletePerRequest) });
    assert.throws(() => operationInput("smsDelete", { uids: uids(SMS_LIMITS.deletePerRequest + 1) }), /Field "uids" accepts at most 50 items/);
    // Restoring and deleting for good still take the larger batch
    assert.equal(operationInput("smsRestore", { uids: uids(SMS_LIMITS.uidsPerRequest) }).uids.length, SMS_LIMITS.uidsPerRequest);
    assert.throws(() => operationInput("smsRestore", { uids: uids(SMS_LIMITS.uidsPerRequest + 1) }), /accepts at most 200 items/);
  });

  it("gives an agent's SMS tools the agents' own limits, from the same table as their schemas", () => {
    assert.equal(mcpBinding("smsDelete").properties["uids"]?.maxItems, SMS_LIMITS.mcpDeletePerCall);
    assert.equal(mcpBinding("smsMarkRead").properties["uids"]?.maxItems, SMS_LIMITS.mcpReadPerCall);
    assert.throws(() => toolInput("smsDelete", { uids: uids(SMS_LIMITS.mcpDeletePerCall + 1) }), /Field "uids" accepts at most 20 items/);
    assert.throws(() => toolInput("smsDelete", { uids: ["u1"], includeUnread: "yes" }), /Field "includeUnread" must be a boolean/);
    assert.deepEqual(toolInput("smsDelete", { uids: ["u1"] }), { uids: ["u1"], includeUnread: false });
    assert.throws(() => toolInput("smsMarkRead", { uids: uids(SMS_LIMITS.mcpReadPerCall + 1) }), /accepts at most 50 items/);
    assert.deepEqual(toolInput("smsThreads", { limit: 500 }), { filter: "all", search: undefined, limit: SMS_LIMITS.mcpThreads.max });
    assert.deepEqual(toolInput("smsThread", { threadKey: "t1" }), { threadKey: "t1", limit: SMS_LIMITS.mcpThreadMessages.fallback });
    assert.throws(() => toolInput("smsSend", { phone: "+353830000001", content: "  " }), /Field "content" is required/);
    assert.throws(() => toolInput("smsSync", { mode: "half" }), /Field "mode" must be one of full, incremental/);
    assert.ok(MCP_TOOLS.sms.length > 0);
  });
});
