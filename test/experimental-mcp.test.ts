import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { WRITE_FEATURES, type WriteFeature } from "../src/features.ts";
import { DeviceAccess } from "../src/device-access.ts";
import { VERIFIED_FEATURES } from "../src/firmware.ts";
import type { TokenPermission } from "../src/console-policy.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { AccessControlMcpTools } from "../src/mcp-access-tools.ts";
import { FengSuiMcpServer, type JsonRpcSuccessResponse } from "../src/mcp-server.ts";
import type { McpToolDefinition } from "../src/mcp-tool-provider.ts";
import { toolDefinition } from "../src/operations/registry.ts";
import { ContactBook } from "../src/sms/contacts.ts";
import { SmsMcpTools } from "../src/sms/mcp-tools.ts";
import { SmsMirrorStore } from "../src/sms/mirror.ts";
import { SmsService } from "../src/sms/service.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { type FamilySms, blockNetwork, createCpeFamily } from "./helpers/cpe-family.ts";
import { createStrictCpe } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";
import { mockConnection } from "./helpers/connection.ts";

/**
 * Experimental writes on MCP: on a model nobody verified, a tool that writes to the router shows
 * for the writes FengSui implements there, marked experimental and asking for `confirm: true` every
 * time; the experimental band lock offers LTE bands only. A tool whose write its owner turned off,
 * or FengSui has nothing for, is hidden, and called by name it is refused before anything else, each
 * with its own code. The H168-383's tools stay as they were. Mocks and placeholders only, no network.
 */

const MODEL = "B535-232";
const ENDPOINTS: Readonly<Record<string, string>> = {
  "/api/net/net-mode-list": "<response><LTEBandList><LTEBand><Name>LTE</Name><Value>800800C5</Value></LTEBand></LTEBandList></response>",
  "/api/net/net-mode": "<response><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>800800C5</LTEBand></response>",
};
const MAILBOX: ReadonlyArray<FamilySms> = [{ index: 40001, phone: "+353830000001", content: "Dinner at 7?", date: "2026-11-02 18:00:00", smstat: "0", box: 1 }];
const ROUTER_WRITES = [
  "lock_band",
  "lock_cell",
  "unlock_rf_locks",
  "set_security_switches",
  "set_wifi_and_antenna",
  "reconnect_cellular",
  "reboot_cpe",
  "set_device_internet_access",
  "set_wifi_mac_filter",
  "manage_internet_time_rule",
  "send_sms",
  "mark_sms_read",
  "delete_sms",
];

function fixture(cpe: { fetchImpl: typeof fetch; password: string }) {
  const dir = tempDir("fengsui-xmcp-");
  const core = createFengSuiCore({
    connection: mockConnection(cpe, { requestTimeoutMs: 2000 }),
    stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "xmcp_key" }),
    timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }),
    pollIntervalMs: 600_000,
    neighborScanIntervalMs: 600_000,
  });
  core.monitor.init();
  const cipher = StorageCipher.fromSecret("xmcp_key");
  const contacts = new ContactBook({ filePath: path.join(dir, "contacts.json"), cipher, defaultCountryCode: "+353" });
  const mirror = new SmsMirrorStore({ filePath: path.join(dir, "sms.json"), cipher, defaultCountryCode: "+353", contacts });
  const sms = new SmsService({ scheduler: core.scheduler, monitor: core.monitor, mirror, contacts, defaultCountryCode: "+353", sleep: async () => undefined });
  contacts.upsert({ phone: "+353830000001", name: "Friend" });
  const server = new FengSuiMcpServer({
    core,
    toolProviders: [
      new AccessControlMcpTools({ core }),
      new SmsMcpTools({ sms, sendPolicy: "known", sendLimitPerHour: 10 }),
    ],
  });
  let id = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
    ((await server.handleHttpMessage(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), {}, { readOnly: false, redact: false })).body as JsonRpcSuccessResponse).result as Record<string, unknown>;
  const tools = async (): Promise<McpToolDefinition[]> => (await rpc("tools/list"))["tools"] as McpToolDefinition[];
  const call = async (name: string, args: Record<string, unknown>) => (await rpc("tools/call", { name, arguments: args }))["structuredContent"] as Record<string, unknown>;
  return {
    core,
    sms,
    rpc,
    /** The connection instructions a token with these permissions gets. */
    instructionsFor: async (permissions: ReadonlyArray<TokenPermission>): Promise<string> =>
      (((await server.handleHttpMessage(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "initialize", params: { protocolVersion: "2025-06-18" } }), {}, { permissions })).body as JsonRpcSuccessResponse).result as { instructions: string }).instructions,
    tools,
    call,
    /** Leave only these writes on: every other one is turned off for this model, as its owner would in FengSui settings → Device. */
    only: (...features: WriteFeature[]) => core.scheduler.device.setDisabledWrites(WRITE_FEATURES.filter((feature) => !features.includes(feature)).map((feature) => ({ model: MODEL, feature }))),
    cleanup: async () => {
      await sms.stop();
      await stopFengSuiCore(core);
      removeTempDir(dir);
    },
  };
}

let restore: () => void;
before(() => {
  restore = blockNetwork();
});
after(() => restore());

describe("MCP and experimental writes", () => {
  it("marks the H165-383 tools verified by users, and tells them from writes awaiting a test (#71)", async () => {
    const fx = fixture(createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", endpoints: ENDPOINTS, sms: MAILBOX, writes: {} }));
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      const instructions = async (): Promise<string> => (await fx.rpc("initialize", { protocolVersion: "2025-06-18" }))["instructions"] as string;
      const testing = new FengSuiMcpServer({ core: fx.core, experimental: { allowed: () => true, change: () => assert.fail("listing cannot change a switch") } });
      // Its reports confirm what it was tested with: each of those write tools says it was verified by users
      let tools = await fx.tools();
      const toggle = testing.getToolDefinitions(false).find(tool => tool.name === "set_experimental_write");
      assert.equal(tools.find(t => t.name === "lock_band")?.title, "Lock 4G LTE Bands");
      const unlock = tools.find(t => t.name === "unlock_rf_locks");
      assert.equal(unlock?.title, "Clear the LTE Band Lock");
      assert.match(unlock?.description ?? "", /^VERIFIED BY USERS.*LTE bands only/);
      assert.doesNotMatch(unlock?.description ?? "", /Remove every 4G and 5G|undo lock_band or lock_cell/);
      assert.ok(toggle);
      assert.match(toggle.description, /\bverified\b/);
      assert.doesNotMatch(toggle.title + toggle.description, /Unverified Model|FengSui was not verified on/i);
      // This router showed none of the H168-383's lock and switch endpoints: nothing experimental is left to name
      const settled = await instructions();
      assert.match(settled, /confirm individual features/);
      assert.match(settled, /verified by users[^.]*bandLock[^.]*reconnect/i);
      assert.doesNotMatch(settled, /Experimental writes|a model FengSui was not verified on/);
      for (const name of ["reboot_cpe", "reconnect_cellular", "send_sms"]) assert.match(tools.find(t => t.name === name)?.description ?? "", /^VERIFIED BY USERS/, name);
      for (const tool of tools) assert.doesNotMatch(tool.description, /a model FengSui was not verified on/);
      // UPnP was switched on one, so that much is offered; the DMZ and the firewall wait for an identification that finds them
      const switches = tools.find(t => t.name === "set_security_switches")?.description ?? "";
      assert.match(switches, /^UPnP is VERIFIED BY USERS on this router; the DMZ and the firewall are not open on it/);
      assert.match(settled, /verified by users[^.]*securitySwitches \[upnp\]/i);

      // As after the first report only (FengSui 1.9.6): the writes it did not confirm stay experimental
      const firstReport = VERIFIED_FEATURES.filter(entry => entry.issue !== 71 || ["telemetry", "neighbors", "topology", "smsRead", "bandLock", "reboot", "operatorSelect", "trafficReset"].includes(entry.feature));
      const access = new DeviceAccess({ family: "huawei", verifiedFeatures: firstReport });
      access.see("H165-383", "4.4.0.1(H1600SP1C983)");
      access.noteProbe(fx.core.monitor.getDeviceProbe());
      Object.defineProperty(fx.core.scheduler, "device", { value: access });
      tools = await fx.tools();
      const partly = await instructions();
      assert.match(partly, /confirm individual features/);
      assert.match(partly, /verified by users[^.]*bandLock/i);
      assert.match(partly, /experimental[^.]*reconnect/i);
      assert.match(tools.find(t => t.name === "reboot_cpe")?.description ?? "", /^VERIFIED BY USERS/);
      assert.match(tools.find(t => t.name === "reconnect_cellular")?.description ?? "", /^EXPERIMENTAL/);
    } finally { await fx.cleanup(); }
  });

  it("lists the H168-383's lock, switch and access tools on an H165-383 that has their endpoints, verified where a report confirmed them (#71)", async () => {
    const endpoints = {
      ...ENDPOINTS,
      "/api/wlan/multi-macfilter-settings-ex": "<response><Ssids><Ssid><Index>0</Index></Ssid></Ssids><wifimacfilterstatus>2</wifimacfilterstatus><enable>0</enable></response>",
      "/api/system/HostInfo": "[]",
    };
    const fx = fixture(createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", firmware: "4.4.0.1(H1600SP1C983)", endpoints, sms: MAILBOX, writes: { shared: {} } }));
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      const tools = await fx.tools();
      const tool = (name: string) => tools.find((t) => t.name === name);
      for (const name of ["set_wifi_mac_filter", "manage_internet_time_rule"]) {
        assert.match(tool(name)?.description ?? "", /^VERIFIED BY USERS on this router/, name);
      }
      // The cell lock and Wi-Fi 7 had no effect in its retest and stay experimental; the antenna, in one tool with Wi-Fi 7, is verified
      for (const name of ["lock_cell", "set_wifi_and_antenna"]) assert.match(tool(name)?.description ?? "", /^EXPERIMENTAL on this router/, name);
      // Of the security switches it only switched UPnP: the tool says which is which, and never calls itself verified as a whole
      const switches = tool("set_security_switches");
      assert.match(switches?.description ?? "", /^UPnP is VERIFIED BY USERS on this router; the DMZ and the firewall are EXPERIMENTAL on it \(model "H165-383" as the router reports it[^)]*sends this write once[^)]*reads every result back\)\. A call with the DMZ or the firewall in it is an experimental write as a whole\. /);
      assert.doesNotMatch(switches?.description ?? "", /^VERIFIED|^EXPERIMENTAL/);
      assert.deepEqual(switches?.inputSchema, toolDefinition("securitySwitches").inputSchema, "the arguments stay as they are");
      // Its lock-freq has a 5G part: the band lock takes 5G bands, and the unlock takes every lock off
      const lock = tool("lock_band");
      assert.match(lock?.description ?? "", /^VERIFIED BY USERS[\s\S]*5G NR bands/);
      assert.ok(lock?.inputSchema.properties["nrBands"], "nrBands offered");
      assert.equal(tool("unlock_rf_locks")?.title, "Clear Band and Cell Locks");
      const instructions = (await fx.rpc("initialize", { protocolVersion: "2025-06-18" }))["instructions"] as string;
      assert.match(instructions, /Experimental writes \([^)]*cellLock[^)]*securitySwitches \[dmz, firewall\][^)]*wifi[^)]*\)/);
      assert.match(instructions, /verified by users \([^)]*securitySwitches \[upnp\][^)]*\)/);
      assert.doesNotMatch(instructions, /Experimental writes \([^)]*(?:antenna|accessControl)/);
      // The gate judges the call, not the tool: UPnP goes out as verified, with the DMZ it is an experimental write
      const said: string[] = [];
      fx.core.scheduler.on("control:applied", (event: { summaryEn: string }) => said.push(event.summaryEn));
      assert.equal((await fx.call("set_security_switches", { upnpEnabled: false, confirm: true }))["ok"], true);
      assert.equal((await fx.call("set_security_switches", { upnpEnabled: true, dmzEnabled: true, dmzIpAddress: "192.168.8.100", confirm: true }))["ok"], true);
      assert.deepEqual(said.map((text) => /Experimental write/i.test(text)), [false, true], said.join(" | "));
      // Turned off, the tool goes with all three
      fx.core.scheduler.device.setDisabledWrites([{ model: "H165-383", feature: "securitySwitches" }]);
      assert.equal((await fx.tools()).some((t) => t.name === "set_security_switches"), false);
      for (const args of [{ upnpEnabled: false }, { dmzEnabled: false }]) assert.equal((await fx.call("set_security_switches", { ...args, confirm: true }))["errorCode"], "DEVICE_WRITE_DISABLED");
    } finally {
      await fx.cleanup();
    }
  });

  it("lists by default the tools of every write FengSui implements for the model, and none of the rest", async () => {
    const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: MODEL, endpoints: ENDPOINTS, sms: MAILBOX, writes: {} });
    const fx = fixture(cpe);
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      const listed = await fx.tools();
      const names = listed.map((t) => t.name).filter((name) => ROUTER_WRITES.includes(name));
      assert.deepEqual(names, ["lock_band", "unlock_rf_locks", "reconnect_cellular", "reboot_cpe", "send_sms", "mark_sms_read", "delete_sms"]);
      for (const tool of listed.filter((t) => names.includes(t.name))) {
        assert.match(tool.description, new RegExp(`^EXPERIMENTAL on this router \\(model "${MODEL}" as the router reports it, a model FengSui was not verified on; FengSui sends this write once`), tool.name);
        assert.doesNotMatch(tool.description, /its owner turned this write on/, tool.name);
      }
      assert.ok(listed.some((t) => t.name === "upsert_contact"));
      const instructions = (await fx.rpc("initialize", { protocolVersion: "2025-06-18" }))["instructions"] as string;
      assert.match(instructions, /open as experimental writes \(smsWrite, bandLock, reboot, reconnect, mobileData, networkMode, operatorSelect, roaming\)[\s\S]*its owner can turn each off[\s\S]*confirm: true/);
      // A token that may write nothing is not told of them, nor of a tool it does not have
      for (const permissions of [[], ["sms-read"]] as const) assert.doesNotMatch(await fx.instructionsFor(permissions), /experimental writes|bandLock|send_sms/);
      assert.match(await fx.instructionsFor(["control"]), /open as experimental writes/);
      // A write FengSui has no implementation of for this model: hidden, and refused by name as such
      const refusal = await fx.call("lock_cell", { rat: "LTE", band: "B1", arfcn: 300, pci: 211, confirm: true });
      assert.deepEqual([refusal["errorCode"], refusal["model"], refusal["feature"]], ["DEVICE_UNVERIFIED_READ_ONLY", MODEL, "cellLock"]);
      assert.deepEqual(cpe.stats.writes, []);
    } finally {
      await fx.cleanup();
    }
  });

  it("lists no router write once its owner turned them all off, and refuses one called by name before it reaches the router", async () => {
    const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: MODEL, endpoints: ENDPOINTS, sms: MAILBOX, writes: {} });
    const fx = fixture(cpe);
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      fx.only();
      const listed = (await fx.tools()).map((t) => t.name);
      assert.deepEqual(listed.filter((name) => ROUTER_WRITES.includes(name)), []);
      assert.ok(listed.includes("upsert_contact"));
      const refusal = await fx.call("lock_band", { lteBands: ["B1"], confirm: true });
      assert.deepEqual([refusal["errorCode"], refusal["model"], refusal["feature"]], ["DEVICE_WRITE_DISABLED", MODEL, "bandLock"]);
      assert.match(refusal["message"] as string, /turned off for this router/);
      const unlock = await fx.call("unlock_rf_locks", { confirm: true });
      assert.deepEqual([unlock["errorCode"], unlock["feature"]], ["DEVICE_WRITE_DISABLED", "bandLock"]);
      assert.match((await fx.rpc("initialize", { protocolVersion: "2025-06-18" }))["instructions"] as string, /no write is open on it[\s\S]*no tool can change it/);
      assert.deepEqual(cpe.stats.writes, []);
    } finally {
      await fx.cleanup();
    }
  });

  it("lists the tools of the writes left on as experimental, asking for confirm every time, and only those", async () => {
    const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: MODEL, endpoints: ENDPOINTS, sms: MAILBOX, writes: {} });
    const fx = fixture(cpe);
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      assert.ok(await fx.sms.sync("full"));
      fx.only("bandLock", "reboot", "smsWrite");
      const listed = await fx.tools();
      const names = listed.map((t) => t.name).filter((name) => ROUTER_WRITES.includes(name));
      assert.deepEqual(names, ["lock_band", "unlock_rf_locks", "reboot_cpe", "send_sms", "mark_sms_read", "delete_sms"]);
      for (const tool of listed.filter((t) => names.includes(t.name))) {
        assert.match(tool.description, new RegExp(`^EXPERIMENTAL on this router \\(model "${MODEL}"`), tool.name);
        assert.ok(tool.inputSchema.required?.includes("confirm") && tool.inputSchema.properties["confirm"] !== undefined, `${tool.name} asks for confirm`);
      }
      const lockBand = listed.find((t) => t.name === "lock_band");
      assert.equal(lockBand?.inputSchema.properties["nrBands"], undefined, "LTE only");
      assert.match(lockBand?.description ?? "", /B1, B3, B7, B8, B20, B32/);
      assert.match((await fx.rpc("initialize", { protocolVersion: "2025-06-18" }))["instructions"] as string, /experimental[\s\S]*smsWrite, bandLock, reboot[\s\S]*confirm: true/);

      assert.equal((await fx.call("lock_band", { lteBands: ["B1", "B3"] }))["errorCode"], "CONFIRMATION_REQUIRED");
      assert.equal((await fx.call("lock_band", { lteBands: ["B1"], nrBands: ["N78"], confirm: true }))["errorCode"], "VALIDATION_ERROR");
      assert.equal((await fx.call("lock_band", { lteBands: ["B28"], confirm: true }))["errorCode"], "VALIDATION_ERROR", "a band the router does not advertise");
      assert.equal((await fx.call("mark_sms_read", { threadKey: "+353830000001" }))["errorCode"], "CONFIRMATION_REQUIRED");
      assert.equal(cpe.stats.writes.length, 0, "nothing written yet");

      assert.equal((await fx.call("lock_band", { lteBands: ["B1", "B3"], confirm: true }))["ok"], true);
      assert.equal((await fx.call("reboot_cpe", { confirm: true }))["ok"], true);
      assert.deepEqual(cpe.stats.writes.map((w) => w.path), ["/api/net/net-mode", "/api/device/control"]);
      const refusal = await fx.call("reconnect_cellular", { confirm: true });
      assert.deepEqual([refusal["errorCode"], refusal["feature"]], ["DEVICE_WRITE_DISABLED", "reconnect"]);

      fx.only();
      assert.deepEqual((await fx.tools()).map((t) => t.name).filter((name) => ROUTER_WRITES.includes(name)), [], "gone once turned off");
      assert.equal((await fx.call("reboot_cpe", { confirm: true }))["errorCode"], "DEVICE_WRITE_DISABLED");
      assert.equal(cpe.stats.writes.length, 2);
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps the H168-383's tools as verified: NR bands offered, nothing experimental, confirm as on every write", async () => {
    const fx = fixture(createStrictCpe());
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      const lockBand = (await fx.tools()).find((t) => t.name === "lock_band");
      assert.ok(lockBand?.inputSchema.properties["nrBands"]);
      assert.deepEqual(lockBand?.inputSchema.required, ["confirm"]);
      assert.doesNotMatch(lockBand?.description ?? "", /EXPERIMENTAL/);
    } finally {
      await fx.cleanup();
    }
  });
});
