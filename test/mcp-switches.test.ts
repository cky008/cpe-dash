import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { FIXTURE_DATA_KEY } from "../scripts/data-fixture.ts";
import { type DemoDaemon, startDemoDaemon } from "../scripts/demo-router.ts";
import type { AgentTestRecord } from "../src/agent-test.ts";
import type { AuditResponse, TokenPermissionsResponse } from "../src/api-contract.ts";
import { TOKEN_PERMISSIONS, type TokenPermission, type TokenScope } from "../src/console-policy.ts";
import { ConsoleSettings, type PublicTokenRecord } from "../src/console-settings.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

/**
 * FengSui 1.12.0 and earlier had three switches over every token's MCP calls (change the router at
 * all, change devices' internet access, SMS: none, read or full). A token's own permissions alone
 * decide now, the same through REST and MCP. What an upgrade then changes is worked out once, and
 * told on the tokens it widened; the old switches stay in the file for a return to 1.12.0.
 *
 * The old rule below is written from 1.12.0's source, tool by tool, and calls nothing of this version.
 */

const cipher = StorageCipher.fromSecret(FIXTURE_DATA_KEY);
const RELEASE = path.join(import.meta.dirname, "fixtures", "data", "1.12.0", "settings.json");
const sha256 = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

type Sms = "none" | "read" | "full";
interface Old {
  writes: boolean;
  access: boolean;
  sms: Sms;
}

/** Every way the three switches could stand: 2 × 2 × 3. */
const OLD_SWITCHES: ReadonlyArray<Old> = [false, true].flatMap((writes) => [false, true].flatMap((access) => (["none", "read", "full"] as const).map((sms) => ({ writes, access, sms }))));
/** Every set of permissions a token can have: 2⁴. */
const SUBSETS: ReadonlyArray<TokenPermission[]> = Array.from({ length: 16 }, (_, bits) => TOKEN_PERMISSIONS.filter((_permission, n) => (bits >> n) & 1));

/**
 * 1.12.0's MCP tools by the provider that served them, whether they write, and the permission they take
 * (src/operations/{reads,router,cellular-settings,access,lan,sms,daemon}.ts). `set_experimental_write`
 * and `probe_router_endpoints` were, and are, offered only while agents may test the router.
 */
const OLD_TOOLS: ReadonlyArray<{ part: "core" | "access" | "sms"; write: boolean; needs: TokenPermission | null; names: ReadonlyArray<string> }> = [
  { part: "core", write: false, needs: null, names: ["get_cpe_telemetry", "query_telemetry_history", "get_year_report", "list_neighbor_cells", "get_cpe_session_status", "list_terminal_topology", "get_router_settings", "get_device_report", "get_cellular_settings"] },
  { part: "core", write: true, needs: "control", names: ["lock_band", "lock_cell", "unlock_rf_locks", "set_security_switches", "set_wifi_and_antenna", "reconnect_cellular", "set_mobile_data", "reboot_cpe"] },
  { part: "core", write: true, needs: "control", names: ["set_network_mode", "scan_operators", "select_operator", "set_sim_slot", "sim_pin", "set_airplane_mode", "set_data_roaming", "set_apn", "set_data_limit", "reset_traffic_counters", "send_ussd"] },
  { part: "access", write: false, needs: null, names: ["get_access_control", "get_lan_settings"] },
  { part: "access", write: true, needs: "access", names: ["set_device_internet_access", "set_wifi_mac_filter", "set_device_firewall_access", "set_firewall_mac_filter", "manage_internet_time_rule", "set_ip_filter", "set_domain_filter", "set_device_nickname", "set_dhcp_reservation"] },
  { part: "access", write: true, needs: "control", names: ["set_port_forwarding", "set_sip_alg"] },
  { part: "sms", write: false, needs: "sms-read", names: ["list_sms_threads", "get_sms_thread", "get_sms_status", "search_contacts", "preview_sms", "sync_sms"] },
  { part: "sms", write: true, needs: "sms-write", names: ["send_sms", "mark_sms_read", "delete_sms", "upsert_contact"] },
];
const EVERY_OLD_TOOL = OLD_TOOLS.flatMap((row) => row.names);
/** What the simulated H168-383 has no verified interface for: neither version offers these on it, whatever the token. */
const NOT_ON_THIS_ROUTER = new Set(["set_sim_slot", "sim_pin", "set_airplane_mode", "set_apn", "set_data_limit", "send_ussd"]);
const onThisRouter = (names: ReadonlyArray<string>): string[] => names.filter((name) => !NOT_ON_THIS_ROUTER.has(name));
const WRITES = new Set(OLD_TOOLS.flatMap((row) => (row.write ? row.names : [])));

/** What a token could use through MCP in 1.12.0, on a router that has everything. */
function oldTools(permissions: ReadonlyArray<TokenPermission>, old: Old): string[] {
  return OLD_TOOLS.filter((row) => {
    // src/mcp-server.ts 148–151 (mayUse) and 556: the token's own permission, asked first
    if (row.needs !== null && !permissions.includes(row.needs)) return false;
    // src/mcp-server.ts 230 and 563: no tool that writes while MCP_ALLOW_MUTATIONS was off, those of SMS included
    if (row.write && !old.writes) return false;
    // src/mcp-access-tools.ts 38–45: changing devices' internet access also took MCP_ALLOW_ACCESS_CONTROL
    if (row.part === "access" && row.needs === "access" && !old.access) return false;
    // src/sms/mcp-tools.ts 112–115 and 147: MCP_SMS_ACCESS: nothing, the reading tools, or all of them
    if (row.part === "sms" && (old.sms === "none" || (row.write && old.sms !== "full"))) return false;
    return true;
  })
    .flatMap((row) => row.names)
    .sort();
}

/** What a set of permissions covers, read off the same table: a column of the notice, as tools. */
const covered = (permissions: ReadonlyArray<TokenPermission>): string[] =>
  OLD_TOOLS.filter((row) => row.needs === null || permissions.includes(row.needs))
    .flatMap((row) => row.names)
    .sort();

/** 1.12.0's REST routes that take a permission (src/operations/*.ts); no switch was ever looked at for them (src/http-server.ts 639–662). */
const OLD_ROUTES: Readonly<Record<TokenPermission | "any" | "console", ReadonlyArray<string>>> = {
  any: [
    ...["telemetry", "timeseries", "year-reports", "neighbors", "topology", "settings", "access-control", "cellular", "session/status", "device/profile", "alerts", "audit", "health"].map((name) => `GET /api/${name}`),
    ...["telemetry", "topology", "settings", "access-control", "cellular", "lan-settings"].map((name) => `POST /api/${name}/refresh`),
    "POST /api/neighbors/scan",
  ],
  control: [
    ...["band-lock", "cell-lock", "unlock", "reboot", "reconnect", "security", "wifi7", "antenna", "mobile-data", "network-mode", "operator-scan", "operator", "sim-slot", "sim-pin", "airplane-mode", "roaming", "apn", "data-limit", "traffic-reset", "ussd", "port-forwarding", "sip-alg"].map((name) => `POST /api/control/${name}`),
    ...["reset-breaker", "pause", "resume"].map((name) => `POST /api/session/${name}`),
  ],
  access: ["wifi-access", "wifi-mac-filter", "firewall-device-access", "firewall-mac-filter", "time-rule", "ip-filter", "domain-filter", "device-nickname", "dhcp-reservation"].map((name) => `POST /api/control/${name}`),
  "sms-read": [...["status", "countries", "threads", "thread", "contacts", "trash"].map((name) => `GET /api/sms/${name}`), "POST /api/sms/preview", "POST /api/sms/sync"],
  "sms-write": ["send", "read", "delete", "trash/restore", "contacts/upsert", "contacts/delete", "contacts/import-vcf"].map((name) => `POST /api/sms/${name}`),
  console: ["GET /api/sms/forwarding", "POST /api/sms/forwarding", "POST /api/sms/trash/purge", "GET /api/console", "POST /api/console/tokens/permissions", "POST /api/console/tokens/notice"],
};

const secretOf = (name: string): string => `placeholder-token-${name.replaceAll(" ", "-")}`;
interface OldToken {
  name: string;
  permissions: ReadonlyArray<TokenPermission>;
  expiresAtIso?: string;
}

function oldToken({ name, permissions, expiresAtIso }: OldToken): Record<string, unknown> {
  const scope: TokenScope = permissions.length === TOKEN_PERMISSIONS.length ? "full" : "read";
  return { id: `id-${name}`, name, scope, permissions, redact: true, hash: sha256(secretOf(name)), hint: "0000", createdAtIso: "2026-12-01T00:00:00.000Z", expiresAtIso: expiresAtIso ?? null, lastUsedAtIso: null };
}

type Raw = Record<string, unknown> & { behaviour: Record<string, unknown>; tokens: Array<Record<string, unknown>> };

/** The settings file 1.12.0 wrote (its fixture), with these tokens and settings in it. */
function writeOld(file: string, tokens: ReadonlyArray<OldToken>, behaviour: Record<string, unknown>, extra: Record<string, unknown> = {}): void {
  const release = cipher.readJsonFile<Raw>(RELEASE);
  assert.ok(release && !("mcpSwitches" in release), "the release knew nothing of the comparison");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, cipher.serializeJson({ ...release, tokens: tokens.map(oldToken), behaviour, ...extra }));
}

const rawOf = (file: string): Raw => {
  const raw = cipher.readJsonFile<Raw>(file);
  assert.ok(raw);
  return raw;
};

/** `.env`'s three keys as the configuration reads them, and the console's. */
const envOf = (old: Old) => ({ mcpAllowMutations: old.writes, mcpAllowAccessControl: old.access, mcpSmsAccess: old.sms });
const storedOf = (old: Old) => ({ agentWrites: old.writes, agentAccessControl: old.access, agentSms: old.sms });
const EVERYTHING_OFF: Old = { writes: false, access: false, sms: "read" };
const EVERYTHING_ON: Old = { writes: true, access: true, sms: "full" };

const open = (file: string, env: Old = EVERYTHING_OFF, now?: () => number): ConsoleSettings => {
  const settings = new ConsoleSettings({ filePath: file, cipher, scryptCost: { N: 2 ** 10, r: 8, p: 1 }, ...(now ? { now } : {}) });
  assert.equal(settings.load(envOf(env)), true);
  return settings;
};
/** Save, and open the file again as a restart does. */
async function restart(settings: ConsoleSettings, env: Old = EVERYTHING_OFF): Promise<ConsoleSettings> {
  await settings.flush();
  return open(settings.filePath, env);
}
const notices = (settings: ConsoleSettings): Record<string, TokenPermission[]> =>
  Object.fromEntries(settings.listTokens().flatMap((token) => (token.mcpWidened ? [[token.name, token.mcpWidened]] : [])));

async function withFile(run: (file: string) => Promise<void> | void): Promise<void> {
  const dir = tempDir("fengsui-mcp-switches-");
  try {
    await run(path.join(dir, "settings.json"));
  } finally {
    removeTempDir(dir);
  }
}

/** The real daemon over HTTP on the data in `dir`, in front of the simulated H168-383. */
async function daemonOn(dir: string, env: Record<string, string>): Promise<DemoDaemon> {
  const daemon = await startDemoDaemon({
    port: 0,
    token: "placeholder-token-imported",
    env: { DATA_ENCRYPTION_KEY: FIXTURE_DATA_KEY, STATE_FILE: path.join(dir, "state.json"), NEIGHBOR_SCAN_INTERVAL_MS: "600000", POLL_INTERVAL_MS: "600000", ...env },
  });
  // Until the router is identified its tools are not settled
  const expected = onThisRouter(EVERY_OLD_TOOL).sort();
  for (let i = 0; ; i++) {
    const offered = daemon.stack.mcpServer.getToolDefinitions().map((tool) => tool.name).sort();
    if (offered.join() === expected.join()) break;
    if (i >= 300) assert.deepEqual(offered, expected, "a tool newer than 1.12.0 belongs to no notice: leave it out of this comparison");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return daemon;
}

async function mcp(base: string, token: string, method: string, params: Record<string, unknown> = {}): Promise<{ tools?: Array<{ name: string }>; structuredContent?: { errorCode?: string } }> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as { result: { tools?: Array<{ name: string }>; structuredContent?: { errorCode?: string } } }).result;
}

const listedTools = async (base: string, token: string): Promise<string[]> => ((await mcp(base, token, "tools/list")).tools ?? []).map((tool) => tool.name).sort();

/**
 * The tools a call by name gets past the token's permission. Each call stops right after that check,
 * before any session: a write lacks its confirmation, a read has an argument no tool knows.
 */
async function callableTools(base: string, token: string): Promise<string[]> {
  const passed: string[] = [];
  for (const name of EVERY_OLD_TOOL) {
    const code = (await mcp(base, token, "tools/call", { name, arguments: { unknownArgument: 1 } })).structuredContent?.errorCode;
    if (code === "READ_ONLY_TOKEN" || code === "TOKEN_NOT_PERMITTED") continue;
    // Past the permission, a tool this router has no interface for is refused by the write gate
    if (NOT_ON_THIS_ROUTER.has(name)) assert.match(code ?? "", /^DEVICE_/, name);
    else assert.equal(code, WRITES.has(name) ? "CONFIRMATION_REQUIRED" : "VALIDATION_ERROR", name);
    passed.push(name);
  }
  return passed.sort();
}

/** The routes a token gets past the permission check of; a body that is no JSON keeps every POST from doing anything. */
async function reachableRoutes(base: string, token: string): Promise<string[]> {
  const passed: string[] = [];
  for (const route of Object.values(OLD_ROUTES).flat()) {
    const [method = "", pathname = ""] = route.split(" ");
    const res = await fetch(`${base}${pathname}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(method === "POST" ? { body: "{" } : {}) });
    await res.arrayBuffer();
    if (res.status !== 403) passed.push(route);
  }
  return passed.sort();
}

describe("upgrading from the switches over MCP: all 192 combinations of switches and permissions", () => {
  for (const old of OLD_SWITCHES) {
    it(`tells each token exactly what it gained, and holds it to its permissions (writes ${old.writes}, devices ${old.access}, SMS ${old.sms})`, async () => {
      const dir = tempDir("fengsui-mcp-upgrade-");
      const tokens = SUBSETS.map((permissions) => ({ name: `t ${permissions.join(" ")}`, permissions }));
      writeOld(path.join(dir, "settings.json"), tokens, storedOf(old));
      // `.env` says the opposite throughout: the console's own switches counted before it
      const daemon = await daemonOn(dir, { MCP_ALLOW_MUTATIONS: String(!old.writes), MCP_ALLOW_ACCESS_CONTROL: String(!old.access), MCP_SMS_ACCESS: old.sms === "full" ? "none" : "full" });
      try {
        const records = daemon.stack.settings.listTokens();
        assert.equal(records.length, 16);
        for (const { name, permissions } of tokens) {
          const secret = secretOf(name);
          const record = records.find((entry) => entry.name === name);
          assert.ok(record);
          const before = oldTools(permissions, old);
          const now = await listedTools(daemon.baseUrl, secret);
          const callable = await callableTools(daemon.baseUrl, secret);
          assert.deepEqual(onThisRouter(callable), now, `${name}: what is listed is what can be called`);
          // The notice, column by column; and it is there only when the two differ
          const widened = record.mcpWidened ?? [];
          assert.deepEqual(covered(record.mcpBefore ?? permissions), before, `${name}: the "before" column`);
          assert.deepEqual(covered([...(record.mcpBefore ?? permissions), ...widened]), callable, `${name}: the "now" column`);
          assert.equal(record.mcpWidened !== undefined, callable.length > before.length, `${name}: a notice exactly when it gained something`);
          // Never more than the token's own permissions, and through REST exactly what it always was
          assert.deepEqual(record.permissions, permissions);
          assert.deepEqual(await reachableRoutes(daemon.baseUrl, secret), [...OLD_ROUTES.any, ...permissions.flatMap((permission) => OLD_ROUTES[permission])].sort(), `${name}: REST`);
        }
      } finally {
        await daemon.close();
        removeTempDir(dir);
      }
    });
  }

  it("goes by .env where the console had set nothing, switch by switch", async () => {
    const tokens = SUBSETS.map((permissions) => ({ name: `t ${permissions.join(" ")}`, permissions }));
    for (const old of OLD_SWITCHES) {
      // All from .env, then one of the three from the console over a .env that says otherwise
      const cases: Array<[Record<string, unknown>, Old]> = [
        [{}, old],
        [{ agentWrites: old.writes }, { ...old, writes: !old.writes }],
        [{ agentAccessControl: old.access }, { ...old, access: !old.access }],
        [{ agentSms: old.sms }, { ...old, sms: old.sms === "none" ? "full" : "none" }],
      ];
      for (const [stored, env] of cases) {
        await withFile((file) => {
          writeOld(file, tokens, stored);
          for (const record of open(file, env).listTokens()) {
            assert.deepEqual(covered(record.permissions.filter((permission) => !record.mcpWidened?.includes(permission))), oldTools(record.permissions, old), `${record.name} ${JSON.stringify(stored)}`);
          }
        });
      }
    }
  });
});

const AGENT: OldToken = { name: "Agent", permissions: ["sms-read", "control", "access"] };
const READER: OldToken = { name: "Reader", permissions: ["sms-read"] };

/** A one-click test as the settings file keeps it, which gave a token `added` for its own time. */
const testLending = (id: string, added: TokenPermission[]): AgentTestRecord => ({
  model: "B535-232",
  startedAtIso: "2026-12-24T08:00:00.000Z",
  sms: false,
  settings: [],
  tokens: [{ id, name: "Lent to", added }],
  lastActivityAtIso: "2026-12-24T08:00:00.000Z",
  remindedAtIso: null,
  reminderAlertId: null,
  acknowledgedAtIso: null,
});

describe("the notice on a token that can do more through MCP", () => {
  it("stays through restarts until its owner has read it, and then for good", () =>
    withFile(async (file) => {
      writeOld(file, [AGENT, READER], {});
      let settings = await restart(open(file));
      settings = await restart(settings);
      assert.deepEqual(notices(settings), { Agent: ["control", "access"] }, "unread, it is still there");
      assert.equal(rawOf(file)["format"], 1, "the format is 1.12.0's own");
      assert.equal(settings.acknowledgeTokenNotice("id-nobody", "mcp"), null);
      assert.equal(settings.acknowledgeTokenNotice("id-Agent", "mcp")?.mcpWidened, undefined);
      settings = await restart(settings);
      assert.deepEqual(notices(settings), {});
      assert.deepEqual(settings.listTokens().map((token) => token.permissions), [AGENT.permissions, READER.permissions], "reading it changes no permission");
    }));

  it("says what it could do before the upgrade, whatever is ticked or lent before it is read", () =>
    withFile(async (file) => {
      writeOld(file, [AGENT], {});
      let settings = open(file);
      const told = (): unknown => settings.listTokens().map(({ mcpBefore, mcpWidened }) => [mcpBefore, mcpWidened])[0];
      assert.deepEqual(told(), [["sms-read"], ["control", "access"]]);
      settings.setTokenPermissions("id-Agent", [...TOKEN_PERMISSIONS]);
      assert.deepEqual(told(), [["sms-read"], ["control", "access"]], "what its owner ticks here is in neither");
      settings = await restart(settings);
      assert.deepEqual(told(), [["sms-read"], ["control", "access"]]);
      settings.setTokenPermissions("id-Agent", ["control", "sms-write"]);
      assert.deepEqual(told(), [[], ["control"]], "nor is what it no longer has");
      settings.acknowledgeTokenNotice("id-Agent", "mcp");
      await settings.flush();
      assert.deepEqual(["mcpBefore", "mcpWidened"].filter((key) => key in (rawOf(file).tokens[0] ?? {})), [], "kept only with a notice");

      // The one-click test lends it a permission: it comes and goes without a word
      writeOld(file, [{ ...AGENT, permissions: ["sms-read", "control"] }], {});
      settings = open(file);
      settings.setTokenPermissions("id-Agent", ["sms-read", "control", "access"]);
      settings.setAgentTest(testLending("id-Agent", ["access"]));
      settings = await restart(settings);
      assert.deepEqual(told(), [["sms-read"], ["control"]]);
    }));

  it("is saved with the .env values it went by before anything else is", () =>
    withFile(async (file) => {
      writeOld(file, [AGENT], {});
      open(file, EVERYTHING_ON);
      for (let i = 0; i < 250 && !("mcpSwitches" in rawOf(file)); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(notices(open(file, EVERYTHING_OFF)), {}, "an edit of .env right after the upgrade tells nothing");
    }));

  it("goes when the token does, and when what it gained is unticked; a permission ticked again is no news", () =>
    withFile(async (file) => {
      writeOld(file, [AGENT, { ...AGENT, name: "Other" }], {});
      let settings = open(file);
      settings.revokeToken("id-Other");
      assert.deepEqual(notices(settings), { Agent: ["control", "access"] });
      // Unticking one of two leaves the other to be read
      settings.setTokenPermissions("id-Agent", ["sms-read", "access"]);
      settings = await restart(settings);
      assert.deepEqual(notices(settings), { Agent: ["access"] });
      settings.setTokenPermissions("id-Agent", ["sms-read"]);
      assert.deepEqual(notices(settings), {});
      settings.setTokenPermissions("id-Agent", ["sms-read", "control"]);
      settings = await restart(settings);
      assert.deepEqual(notices(settings), {}, "its owner chose that here");
      settings.createToken({ name: "New", permissions: [...TOKEN_PERMISSIONS], lifetimeDays: null });
      assert.deepEqual(notices(await restart(settings)), {}, "and a token made here is one its owner chose too");
    }));

  it("marks a token that has expired too: its owner can renew it, and is told then", () =>
    withFile((file) => {
      writeOld(file, [{ ...AGENT, expiresAtIso: "2026-12-10T00:00:00.000Z" }, { ...AGENT, name: "Later", expiresAtIso: "2027-12-10T00:00:00.000Z" }], {});
      assert.deepEqual(notices(open(file, EVERYTHING_OFF, () => Date.parse("2026-12-24T00:00:00.000Z"))), { Agent: ["control", "access"], Later: ["control", "access"] });
    }));

  it("is read in the console only, never with a token, and the audit log has it", async () => {
    const dir = tempDir("fengsui-mcp-notice-");
    writeOld(path.join(dir, "settings.json"), [AGENT], {});
    const daemon = await daemonOn(dir, {});
    try {
      const post = (body: unknown, headers: Record<string, string>) =>
        fetch(`${daemon.baseUrl}/api/console/tokens/notice`, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: daemon.baseUrl, ...headers }, body: JSON.stringify(body) });
      assert.equal((await post({ id: "id-Agent", notice: "mcp" }, { Authorization: `Bearer ${secretOf("Agent")}` })).status, 403);
      assert.deepEqual(notices(daemon.stack.settings), { Agent: ["control", "access"] });
      // The release's fixture signed in with the token it imported (scripts/data-fixture.ts)
      const signedIn = await fetch(`${daemon.baseUrl}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: daemon.baseUrl }, body: JSON.stringify({ password: "fixture-token-0123456789abcdef0123" }) });
      assert.equal(signedIn.status, 200);
      const cookie = { Cookie: (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "" };
      const listed = (await (await fetch(`${daemon.baseUrl}/api/console/tokens`, { headers: cookie })).json()) as { tokens: PublicTokenRecord[] };
      assert.deepEqual(listed.tokens.map((token) => [token.mcpWidened, Object.hasOwn(token, "mcpSettled")]), [[["control", "access"], false]]);
      assert.equal((await post({ id: "nobody", notice: "mcp" }, cookie)).status, 404);
      assert.equal((await post({ id: "id-Agent", notice: "other" }, cookie)).status, 400);
      const read = await post({ id: "id-Agent", notice: "mcp" }, cookie);
      assert.equal(read.status, 200);
      assert.equal(((await read.json()) as TokenPermissionsResponse).record.mcpWidened, undefined);
      assert.deepEqual(notices(daemon.stack.settings), {});
      const audit = (await (await fetch(`${daemon.baseUrl}/api/audit?limit=5`, { headers: cookie })).json()) as AuditResponse;
      assert.equal(audit.entries.filter((entry) => entry.action === "token.permissions" && entry.detail?.startsWith("Agent: ")).length, 1);
    } finally {
      await daemon.close();
      removeTempDir(dir);
    }
  });
});

describe("going back to 1.12.0 and returning", () => {
  it("keeps the old switches in the file as they were, and an unset one unset, whatever this version saves", async () => {
    const cases: ReadonlyArray<Record<string, unknown>> = [
      {},
      { agentWrites: false },
      { agentWrites: true, agentAccessControl: false, agentSms: "none" },
      { agentWrites: false, agentAccessControl: true, agentSms: "full", lockRollbackAfterMin: 5 },
    ];
    for (const behaviour of cases) {
      await withFile(async (file) => {
        writeOld(file, [AGENT, READER], behaviour);
        const before = rawOf(file);
        const settings = open(file, EVERYTHING_ON);
        assert.equal(Object.keys(settings.behaviourOverrides).some((key) => ["agentWrites", "agentAccessControl", "agentSms"].includes(key)), false, "nothing in this version reads them as settings");
        settings.setBehaviour({ alertsEnabled: false });
        settings.setTokenPermissions("id-Agent", ["control"]);
        settings.acknowledgeTokenNotice("id-Agent", "mcp");
        await settings.flush();
        const after = rawOf(file);
        assert.deepEqual(after.behaviour, { ...behaviour, alertsEnabled: false });
        // Everything 1.12.0 wrote is there under its own name, and the additions are fields it passes over
        assert.deepEqual(Object.keys(before).filter((key) => !(key in after)), []);
        assert.deepEqual(Object.keys(after).filter((key) => !(key in before)), ["mcpSwitches"]);
        assert.equal(after["format"], before["format"]);
        assert.deepEqual(after.tokens.map((token) => token["permissions"]), [["control"], READER.permissions]);
      });
    }
  });

  it("opens the release's own data the same way: its one token is told, and the unset switches stay unset", () =>
    withFile(async (file) => {
      fs.copyFileSync(RELEASE, file);
      const settings = open(file);
      assert.deepEqual(notices(settings), { "API_TOKEN (.env)": ["control", "access", "sms-write"] });
      settings.setMetricsEnabled(true);
      await settings.flush();
      assert.deepEqual(rawOf(file).behaviour, {});
      assert.equal(rawOf(file)["metricsEnabled"], true);
    }));

  it("compares again when a switch was changed there, but not when .env was edited", () =>
    withFile(async (file) => {
      writeOld(file, [AGENT], { agentWrites: true, agentAccessControl: true });
      let settings = open(file);
      assert.deepEqual(notices(settings), {}, "nothing was kept from it");
      // `.env` was read once: turning its keys off later takes nothing away and tells nothing
      settings = await restart(settings, { writes: false, access: false, sms: "none" });
      assert.deepEqual(notices(settings), {});
      await settings.flush();

      // Back on 1.12.0 its owner turned the switch off, then upgraded again
      const edit = (behaviour: Record<string, unknown>): void => fs.writeFileSync(file, cipher.serializeJson({ ...rawOf(file), behaviour }));
      edit({ agentWrites: false, agentAccessControl: true });
      settings = open(file);
      assert.deepEqual(notices(settings), { Agent: ["control", "access"] });
      settings.acknowledgeTokenNotice("id-Agent", "mcp");
      settings = await restart(settings);
      assert.deepEqual(notices(settings), {}, "read, it does not come back");
      await settings.flush();
      edit({ agentWrites: true, agentAccessControl: false });
      assert.deepEqual(notices(open(file)), { Agent: ["access"] });
      // A switch no longer set there falls back to the `.env` values of the first upgrade
      edit({});
      assert.deepEqual(notices(open(file, EVERYTHING_ON)), { Agent: ["control", "access"] });
    }));

  it("tells of a permission ticked, or a token made, there while the switches kept it from MCP", () =>
    withFile(async (file) => {
      writeOld(file, [AGENT, READER], {});
      const settings = open(file);
      settings.acknowledgeTokenNotice("id-Agent", "mcp");
      await settings.flush();
      const raw = rawOf(file);
      const tokens = [...raw.tokens.map((token) => (token["name"] === "Reader" ? { ...token, permissions: ["sms-read", "control"] } : token)), oldToken({ name: "Made there", permissions: ["access"] })];
      fs.writeFileSync(file, cipher.serializeJson({ ...raw, tokens }));
      assert.deepEqual(notices(open(file)), { Reader: ["control"], "Made there": ["access"] });
    }));

  it("keeps an unread notice when more is ticked there, and compares again when only the SMS switch changed there", () =>
    withFile(async (file) => {
      writeOld(file, [{ ...AGENT, permissions: ["sms-read", "control"] }], {});
      let settings = open(file);
      settings.setTokenPermissions("id-Agent", ["sms-read", "control", "sms-write"]);
      await settings.flush();
      const raw = rawOf(file);
      fs.writeFileSync(file, cipher.serializeJson({ ...raw, tokens: raw.tokens.map((token) => ({ ...token, permissions: TOKEN_PERMISSIONS })) }));
      settings = open(file);
      const [both] = settings.listTokens();
      assert.deepEqual([both?.mcpBefore, both?.mcpWidened], [["sms-read"], ["control", "access"]], "SMS sending was ticked here, so it is in neither");
      await settings.flush();

      writeOld(file, [{ ...AGENT, permissions: [...TOKEN_PERMISSIONS] }], storedOf(EVERYTHING_ON));
      settings = open(file);
      assert.deepEqual(notices(settings), {});
      await settings.flush();
      fs.writeFileSync(file, cipher.serializeJson({ ...rawOf(file), behaviour: { ...storedOf(EVERYTHING_ON), agentSms: "read" } }));
      assert.deepEqual(notices(open(file)), { Agent: ["sms-write"] });
    }));

  it("tells of a permission its owner ticks there after a test had lent it, whichever version the test began in", async () => {
    for (const began of ["there", "here"]) {
      await withFile(async (file) => {
        const test = testLending("id-Reader", ["control"]);
        const lent: OldToken = { ...READER, permissions: ["sms-read", "control"] };
        writeOld(file, [began === "there" ? lent : READER], {}, began === "there" ? { agentTest: test } : {});
        let settings = open(file);
        if (began === "here") {
          // The order the test service does it in: the permission first, then the record
          settings.setTokenPermissions("id-Reader", ["sms-read", "control"]);
          settings.setAgentTest(test);
        }
        settings = await restart(settings);
        assert.deepEqual(notices(settings), {}, began);
        await settings.flush();
        // 1.12.0 ends the test and takes the permission back; its owner then ticks it, and its switch keeps it from MCP
        const raw = rawOf(file);
        fs.writeFileSync(file, cipher.serializeJson({ ...raw, agentTest: null, tokens: raw.tokens.map((token) => ({ ...token, permissions: ["sms-read", "control"] })) }));
        const back = open(file);
        assert.deepEqual(notices(back), { Reader: ["control"] }, began);
        await back.flush();

        // Ended here with the permission left on the token: its owner's from then on
        settings.setAgentTest(null);
        assert.deepEqual(notices(await restart(settings)), {}, began);
      });
    }
  });

  it("goes by the switches from before a test that was running during the upgrade, and ends that test as 1.12.0 would", () =>
    withFile(async (file) => {
      const test = {
        model: "B535-232",
        startedAtIso: "2026-12-24T08:00:00.000Z",
        sms: true,
        settings: [{ key: "agentExperimental", before: null }, { key: "agentWrites", before: null }, { key: "agentAccessControl", before: false }, { key: "agentSms", before: "read" }],
        tokens: [{ id: "id-Tester", name: "Tester", added: ["control", "sms-write"] }],
        lastActivityAtIso: "2026-12-24T08:00:00.000Z",
        remindedAtIso: null,
        reminderAlertId: null,
        acknowledgedAtIso: null,
      };
      const during = { agentExperimental: true, agentWrites: true, agentAccessControl: true, agentSms: "full" };
      writeOld(file, [AGENT, { name: "Tester", permissions: ["sms-read", "control", "sms-write"] }], during, { agentTest: test });
      let settings = open(file);
      assert.deepEqual(notices(settings), { Agent: ["control", "access"] }, "the switches the test had set do not count, nor does what it lent its token");
      await settings.flush();
      assert.deepEqual(rawOf(file).behaviour, during, "a return in the middle of the test finds it as it was");
      settings.setAgentTest(null);
      settings = await restart(settings);
      assert.deepEqual(rawOf(file).behaviour, { agentExperimental: true, agentAccessControl: false, agentSms: "read" }, "the unset switch is unset again");
      assert.deepEqual(notices(settings), { Agent: ["control", "access"] });

      // One its owner changed during the test is the owner's
      writeOld(file, [AGENT], { ...during, agentWrites: false }, { agentTest: { ...test, settings: [{ key: "agentWrites", before: true }] } });
      settings = open(file);
      assert.deepEqual(notices(settings), { Agent: ["control", "access"] });
      settings.setAgentTest(null);
      await settings.flush();
      assert.equal(rawOf(file).behaviour["agentWrites"], false);
    }));
});

describe("a new install", () => {
  it("gives the API_TOKEN it imports the same through MCP as through REST, and shows no notice, also after a restart", async () => {
    const dir = tempDir("fengsui-mcp-fresh-");
    try {
      const daemon = await daemonOn(dir, { MCP_ALLOW_MUTATIONS: "false", MCP_ALLOW_ACCESS_CONTROL: "false", MCP_SMS_ACCESS: "none" });
      try {
        const [token] = daemon.stack.settings.listTokens();
        assert.deepEqual([token?.permissions, token?.mcpWidened], [[...TOKEN_PERMISSIONS], undefined]);
        assert.deepEqual(await listedTools(daemon.baseUrl, "placeholder-token-imported"), onThisRouter(EVERY_OLD_TOOL).sort());
      } finally {
        await daemon.close();
      }
      assert.deepEqual(notices(open(path.join(dir, "settings.json"), { writes: false, access: false, sms: "none" })), {});
    } finally {
      removeTempDir(dir);
    }
  });
});
