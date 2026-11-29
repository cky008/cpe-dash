import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { DEFAULT_USSD_AGENT_POLICY, UssdAgentGuard, parseUssdCodes } from "../src/ussd-agent-guard.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

describe("USSD limits for tokens and agents", () => {
  it("lets a balance check through and refuses supplementary-service codes and phone numbers", () => {
    const guard = new UssdAgentGuard({ codes: [], limitPerHour: 100 });
    for (const code of ["*100#", "*101*1#", "123", "1"]) guard.admit({ kind: "send", code });
    for (const code of ["**21*12#", "*#21#", "##21#", "#21#", "*21*0830000012#"]) assert.throws(() => guard.admit({ kind: "send", code }), code);
    // A reply may start with # (back in a menu) but never carry a phone number
    guard.admit({ kind: "reply", code: "#" });
    assert.throws(() => guard.admit({ kind: "reply", code: "0830000012" }), /phone number/);
    guard.admit({ kind: "cancel" });
  });

  it("starts a session only with a listed code once MCP_USSD_CODES is set, and never with a phone number", () => {
    const guard = new UssdAgentGuard({ codes: ["*100#", "**21*12#"], limitPerHour: 100 });
    guard.admit({ kind: "send", code: "*100#" });
    guard.admit({ kind: "send", code: "**21*12#" });
    assert.throws(() => guard.admit({ kind: "send", code: "*101#" }), /MCP_USSD_CODES/);
    assert.throws(() => new UssdAgentGuard({ codes: ["*21*0830000012#"], limitPerHour: 100 }).admit({ kind: "send", code: "*21*0830000012#" }), /phone number/);
    // Replies in a session are not codes to list
    guard.admit({ kind: "reply", code: "2" });
  });

  it("counts codes and replies over a sliding hour, refuses what goes over without a slot, and never counts a cancel", () => {
    let now = 1_000_000;
    const guard = new UssdAgentGuard({ codes: [], limitPerHour: 2 }, () => now);
    guard.admit({ kind: "send", code: "*100#" });
    now += 10 * 60_000;
    guard.admit({ kind: "reply", code: "1" });
    guard.admit({ kind: "cancel" });
    assert.throws(() => guard.admit({ kind: "send", code: "*100#" }), /at most 2/);
    // A refused code takes no slot
    assert.throws(() => guard.admit({ kind: "send", code: "*#21#" }));
    now += 50 * 60_000;
    guard.admit({ kind: "send", code: "*100#" });
    assert.throws(() => guard.admit({ kind: "send", code: "*100#" }), /at most 2/);
    assert.throws(() => new UssdAgentGuard({ codes: [], limitPerHour: 0 }).admit({ kind: "send", code: "*100#" }), /at most 0/);
    assert.deepEqual(new UssdAgentGuard().policy, DEFAULT_USSD_AGENT_POLICY);
  });

  it("reads MCP_USSD_CODES and MCP_USSD_LIMIT_PER_HOUR from .env", () => {
    assert.deepEqual(parseUssdCodes(undefined), []);
    assert.deepEqual(parseUssdCodes(" *100# , *101#,,hello,*100#"), ["*100#", "*101#"]);
    const dir = tempDir("fengsui-ussd-cfg-");
    try {
      const file = path.join(dir, ".env");
      const cfg = (extra: string) => {
        fs.writeFileSync(file, `CPE_URL=http://192.168.8.1\nDATA_ENCRYPTION_KEY=ussd_key\nAPI_TOKEN=ussd_token\n${extra}`);
        return loadConfig({ envPath: file, ignoreProcessEnv: true });
      };
      assert.deepEqual([cfg("").mcpUssdCodes, cfg("").mcpUssdLimitPerHour], [[], 5]);
      const set = cfg("MCP_USSD_CODES=*100#,*101#\nMCP_USSD_LIMIT_PER_HOUR=0\n");
      assert.deepEqual([set.mcpUssdCodes, set.mcpUssdLimitPerHour], [["*100#", "*101#"], 0]);
      assert.equal(cfg("MCP_USSD_LIMIT_PER_HOUR=-3\n").mcpUssdLimitPerHour, 0);
    } finally {
      removeTempDir(dir);
    }
  });
});
