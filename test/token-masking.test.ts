import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { AccessControlSnapshot } from "../src/access-control.ts";
import { ConsoleSettings } from "../src/console-settings.ts";
import type { FengSuiCore } from "../src/core.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { AccessControlMcpTools } from "../src/mcp-access-tools.ts";
import { MASKED_RESULT_NOTICE, McpCall } from "../src/mcp-tool-provider.ts";
import { accessControlForOutput, auditForOutput, lanForOutput, macsForOutput, telemetryForOutput, topologyForOutput, yearForOutput } from "../src/redact.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

const ENV = { cpeUrl: "http://192.168.8.1", cpeUsername: "admin", cpePassword: "router_pw", apiToken: "legacy_api_token_1234", apiTokenReadonly: "" };

function store() {
  const dir = tempDir("fengsui-masking-");
  const cipher = new StorageCipher("masking_key");
  const filePath = path.join(dir, "settings.json");
  const opened: ConsoleSettings[] = [];
  return {
    cipher,
    filePath,
    open: (): ConsoleSettings => {
      const settings = new ConsoleSettings({ filePath, cipher, scryptCost: { N: 2 ** 10, r: 8, p: 1 } });
      opened.push(settings);
      return settings;
    },
    raw: () => cipher.readJsonFile<{ format: number; behaviour: Record<string, unknown>; tokens: Array<Record<string, unknown>> }>(filePath)!,
    cleanup: async () => {
      await Promise.all(opened.map((settings) => settings.flush().catch(() => undefined)));
      removeTempDir(dir);
    },
  };
}

describe("a token's own masking in settings.json", () => {
  it("masks a new token unless told not to, and gives the imported one what REDACT_SENSITIVE_IN_API says", async () => {
    const fx = store();
    try {
      for (const redactSensitiveInApi of [true, false]) {
        const settings = fx.open();
        settings.importFromEnv({ ...ENV, redactSensitiveInApi });
        assert.equal(settings.listTokens()[0]?.redact, redactSensitiveInApi);
        assert.equal(settings.resolveBearer(ENV.apiToken)?.redact, redactSensitiveInApi);
        assert.equal(settings.createToken({ name: "Dashboard", permissions: [], lifetimeDays: 7 }).record.redact, true);
        const agent = settings.createToken({ name: "Agent", permissions: [], lifetimeDays: 7, redact: false });
        assert.deepEqual([agent.record.redact, settings.resolveBearer(agent.token)?.redact], [false, false]);
        assert.equal("hash" in agent.record, false);
      }
    } finally {
      await fx.cleanup();
    }
  });

  for (const { stored, env, expected } of [
    { stored: undefined, env: true, expected: true },
    { stored: undefined, env: false, expected: false },
    { stored: false, env: true, expected: false },
    { stored: true, env: false, expected: true },
  ]) {
    it(`gives a token from before what applied to every token (console ${stored ?? "unset"}, .env ${env}) and keeps it`, async () => {
      const fx = store();
      try {
        const before = fx.open();
        before.importFromEnv(ENV);
        const own = before.createToken({ name: "Has its own", permissions: [], lifetimeDays: null, redact: !expected });
        await before.flush();
        const file = fx.raw();
        delete file.tokens[0]!["redact"];
        if (stored !== undefined) file.behaviour = { redactApi: stored };
        fx.cipher.writeJsonFile(fx.filePath, file);

        const settings = fx.open();
        assert.equal(settings.load({ redactSensitiveInApi: env }), true);
        assert.deepEqual(settings.listTokens().map((t) => t.redact), [expected, !expected]);
        assert.deepEqual([settings.resolveBearer(ENV.apiToken)?.redact, settings.resolveBearer(own.token)?.redact], [expected, !expected]);
        // An unrelated change leaves the old switch in the file for an older version, and out of what the console sets
        settings.setBehaviour({ agentWrites: true });
        assert.deepEqual(settings.behaviourOverrides, { agentWrites: true });
        await settings.flush();
        const saved = fx.raw();
        assert.deepEqual([saved.format, saved.behaviour["redactApi"], saved.tokens[0]?.["redact"]], [1, stored, expected]);

        // Settled: another .env value says nothing about it any more
        const again = fx.open();
        again.load({ redactSensitiveInApi: !env });
        assert.equal(again.listTokens()[0]?.redact, expected);
      } finally {
        await fx.cleanup();
      }
    });
  }

  it("settles a token from before at the first start: nothing used it or changed a setting, and .env was edited before the next", async () => {
    const fx = store();
    try {
      const before = fx.open();
      before.importFromEnv(ENV);
      await before.flush();
      const file = fx.raw();
      delete file.tokens[0]!["redact"];
      fx.cipher.writeJsonFile(fx.filePath, file);

      const first = fx.open();
      first.load({ redactSensitiveInApi: true });
      const saved = (): boolean => fx.raw().tokens[0]?.["redact"] === true;
      for (let i = 0; i < 100 && !saved(); i += 1) await sleep(20);
      assert.ok(saved(), "written without any use of the token");
      const next = fx.open();
      next.load({ redactSensitiveInApi: false });
      assert.equal(next.listTokens()[0]?.redact, true);
    } finally {
      await fx.cleanup();
    }
  });

  it("changes one token and leaves the others", async () => {
    const fx = store();
    try {
      const settings = fx.open();
      settings.importFromEnv(ENV);
      const { record } = settings.createToken({ name: "Agent", permissions: ["control"], lifetimeDays: null });
      assert.deepEqual([settings.setTokenMasking(record.id, false)?.redact, settings.setTokenMasking("no-such-token", false)], [false, null]);
      await settings.flush();
      const again = fx.open();
      again.load();
      assert.deepEqual(again.listTokens().map((t) => [t.redact, t.permissions.includes("control")]), [[true, true], [false, true]]);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("an MCP call's own masking", () => {
  it("masks by default and notes only what really was masked", () => {
    const call = new McpCall();
    assert.deepEqual([call.redact, call.masked], [true, false]);
    const sip = { section: "sipAlg" } as Parameters<typeof lanForOutput>[0];
    assert.equal(call.output(sip, lanForOutput), sip);
    assert.deepEqual(call.output([] as string[], macsForOutput), []);
    assert.equal(call.masked, false, "no identifier in either");
    assert.deepEqual(call.output(["02:00:5E:10:00:01"], macsForOutput), ["02:00:5E:**:**:**"]);
    assert.equal(call.masked, true);

    const open = new McpCall(false);
    assert.deepEqual(open.output(["02:00:5E:10:00:01"], macsForOutput), ["02:00:5E:10:00:01"]);
    assert.equal(open.masked, false);
    assert.match(MASKED_RESULT_NOTICE.maskingNotice, /under FengSui settings → Tokens & AI\.$/);
  });

  it("says nothing of masking where there was nothing to mask: empty lists and tables, no device, a report without those categories", () => {
    const same = <T>(label: string, value: T, forOutput: (value: T, redact: boolean) => T): void => {
      const call = new McpCall();
      assert.equal(call.output(value, forOutput), value, label);
      assert.equal(call.masked, false, label);
    };
    const lan = (section: string, fields: Record<string, unknown>) => ({ section, ...fields }) as unknown as Parameters<typeof lanForOutput>[0];
    const access = { wifiMacFilter: { mode: "off", allowList: [], denyList: [] }, timeRules: { rules: [] }, firewallMacFilter: { entries: [] }, firewallNotes: [] };
    same("no device", { hosts: [], activeHostsCount: 0 } as unknown as Parameters<typeof topologyForOutput>[0], topologyForOutput);
    same("no filter and no rule", access as unknown as AccessControlSnapshot, accessControlForOutput);
    same("no port forward", lan("portForward", { rules: [] }), lanForOutput);
    same("no domain rule", lan("domainFilter", { deny: [], allow: [] }), lanForOutput);
    same("no IP rule, one list", lan("ipFilter", { deny: [], allow: null }), lanForOutput);
    same("no UPnP mapping", lan("upnpMappings", { enabled: true, entries: [] }), lanForOutput);
    same("no pool, no reservation", lan("dhcp", { revision: "r", pool: null, reservations: [] }), lanForOutput);
    same("an empty log", lan("routerLog", { lineCount: 0, lines: [], truncated: false, redacted: false }), lanForOutput);
    same("a year without those categories", { year: 2026, devices: null, cells: null, router: null } as unknown as Parameters<typeof yearForOutput>[0], yearForOutput);
    same("a year with nothing in them", { year: 2026, devices: { top: [] }, cells: { top: [] }, router: { sensors: [] } } as unknown as Parameters<typeof yearForOutput>[0], yearForOutput);
    same("a router that names no identifier", {
      device: { wanIpv4: "", wanDnsV4: [], wanIpv6: "", wanDnsV6: [], imei: "", imsi: "", msisdn: "", macAddress: "", iccid: "", sensitiveRedacted: false },
      rf: { cellIdDisplay: "", eNodeBDisplay: "", tacDisplay: "" },
    } as unknown as Parameters<typeof telemetryForOutput>[0], telemetryForOutput);
    same("audit entries without an address", [{ detail: "Dashboard: identifiers masked" }] as unknown as Parameters<typeof auditForOutput>[0], auditForOutput);

    // One row is enough to say so
    const log = new McpCall();
    assert.deepEqual(log.output(lan("routerLog", { lineCount: 1, lines: ["a line"], truncated: false, redacted: false }), lanForOutput), lan("routerLog", { lineCount: 1, lines: [], truncated: false, redacted: true }));
    const dhcp = new McpCall();
    dhcp.output(lan("dhcp", { revision: "r", pool: null, reservations: [{ macAddress: "02:00:5E:10:00:01", ipAddress: "192.168.8.20", name: "" }] }), lanForOutput);
    assert.deepEqual([log.masked, dhcp.masked], [true, true]);
  });

  it("follows the call, not the provider, in what an access-control write returns", async () => {
    const mac = "02:00:5E:10:00:03";
    const accessControl = {
      wifiMacFilter: { allowList: [], denyList: [{ macAddress: mac, name: "Demo-Tablet" }] },
      timeRules: { rules: [] },
    } as unknown as AccessControlSnapshot;
    const core = {
      controls: { setWifiAccess: async () => ({ changed: true, alsoBlocked: [mac], accessControl }) },
      monitor: { getCachedTopology: () => null },
    } as unknown as FengSuiCore;
    const tools = new AccessControlMcpTools({ core, allowWrites: true });
    const run = async (call?: McpCall): Promise<string> => JSON.stringify(await tools.execute("set_device_internet_access", { action: "block", macAddress: mac, confirm: true }, call));
    const [masked, open] = [new McpCall(true), new McpCall(false)];
    const [a, b, unsaid] = await Promise.all([run(masked), run(open), run()]);
    assert.doesNotMatch(a, /10:00:03|Demo-Tablet/);
    assert.match(b, /02:00:5E:10:00:03.*Demo-Tablet/);
    assert.equal(unsaid, a, "a caller that says nothing gets masked copies");
    assert.deepEqual([masked.masked, open.masked], [true, false]);
  });
});
