import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TOKEN_PERMISSIONS } from "../src/console-policy.ts";
import { demoTokenPermissions, startDemoDaemon } from "../scripts/demo-router.ts";

/**
 * `npm run demo` (scripts/demo-server.ts): the real daemon against the simulated router. Its token
 * reads only, so the AI agent tools that change the router stay off, unless `DEMO_MCP_WRITES=true` gives it every permission;
 * a directory's check (Glama) then sees the full set, and every write still reaches the simulated router
 * only.
 */

const TOKEN = "demo-server-test-token";

async function rpc<T>(baseUrl: string, method: string, params?: Record<string, unknown>): Promise<T | undefined> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as { result?: T }).result;
}

describe("npm run demo", () => {
  it("turns the agent tools that change the router on only with DEMO_MCP_WRITES=true", () => {
    for (const env of [{}, { DEMO_MCP_WRITES: "false" }, { DEMO_MCP_WRITES: "yes" }]) assert.deepEqual(demoTokenPermissions(env), ["sms-read"]);
    assert.deepEqual(demoTokenPermissions({ DEMO_MCP_WRITES: "true" }), [...TOKEN_PERMISSIONS]);
  });

  it("lists the read tools by default, and the write tools too with DEMO_MCP_WRITES=true", async () => {
    for (const [processEnv, writes] of [[{}, false], [{ DEMO_MCP_WRITES: "true" }, true]] as const) {
      const demo = await startDemoDaemon({ port: 0, token: TOKEN, tokenPermissions: demoTokenPermissions(processEnv) });
      try {
        const names = ((await rpc<{ tools: Array<{ name: string }> }>(demo.baseUrl, "tools/list"))?.tools ?? []).map((tool) => tool.name);
        assert.ok(names.includes("get_cpe_telemetry"), "the read tools either way");
        for (const tool of ["lock_band", "lock_cell", "reboot_cpe", "set_wifi_mac_filter", "send_sms", "set_network_mode"]) {
          assert.equal(names.includes(tool), writes, `${tool} with DEMO_MCP_WRITES=${writes}`);
          // Without its confirmation, so that nothing is written even where it may be: refused for the token, or for that
          const called = await rpc<{ structuredContent: { errorCode?: string } }>(demo.baseUrl, "tools/call", { name: tool, arguments: {} });
          assert.equal(called?.structuredContent.errorCode, writes ? "CONFIRMATION_REQUIRED" : "READ_ONLY_TOKEN", tool);
        }
      } finally {
        await demo.close();
      }
    }
  });
});
