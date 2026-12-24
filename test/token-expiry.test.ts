import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { DEMO_CPE_PASSWORD, createDemoRouter } from "../web/src/demo/worlds.ts";
import { type DemoDaemon, startDemoDaemon } from "../scripts/demo-router.ts";
import type { AuditResponse, TokenPermissionsResponse, TokensResponse } from "../src/api-contract.ts";
import { type FengSuiRuntimeStack, createFengSuiRuntime, startServeDaemon } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { TOKEN_PERMISSIONS } from "../src/console-policy.ts";
import { ConsoleSettings, type PublicTokenRecord } from "../src/console-settings.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { isFreshInstall } from "../src/fresh-install.ts";
import { McpStdioBridge } from "../src/mcp-stdio-bridge.ts";
import { TokenAlerts } from "../src/token-alerts.ts";
import { type ExpiryAlert, IMPORTED_TOKEN_LIFETIME_DAYS } from "../src/token-expiry.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

/**
 * The API_TOKEN a new install imports from `.env` may do everything, for a short time: its owner is told,
 * can renew it or make it permanent, and a client that comes too late is told why. Whoever had FengSui
 * before keeps a permanent one.
 */

const KEY = "token-expiry-test-key";
const TOKEN = "expiring-api-token-0123456789";
const DAY = 86_400_000;
const START = Date.parse("2026-12-24T10:00:00.000Z");
const ENV = { cpeUrl: "http://192.168.8.1", cpeUsername: "admin", cpePassword: "router_pw", apiToken: TOKEN, apiTokenReadonly: "" };

async function inDir<T>(run: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = tempDir("fengsui-token-expiry-");
  try {
    return await run(dir);
  } finally {
    removeTempDir(dir);
  }
}

/** The console settings in `dir` with a clock the test moves; `reopen` is a restart. */
function clocked(dir: string) {
  const clock = { now: START };
  const make = () => new ConsoleSettings({ filePath: path.join(dir, "settings.json"), cipher: StorageCipher.fromSecret(KEY), now: () => clock.now });
  return {
    clock,
    make,
    reopen: async (settings: ConsoleSettings): Promise<ConsoleSettings> => {
      await settings.flush();
      const again = make();
      assert.equal(again.load(), true);
      return again;
    },
  };
}

function only(settings: ConsoleSettings): PublicTokenRecord {
  const [token, ...others] = settings.listTokens();
  assert.ok(token);
  assert.equal(others.length, 0);
  return token;
}

const stagesOf = (settings: ConsoleSettings): string[] => settings.takeExpiryAlerts().map((due) => due.stage);

function runtimeIn(dir: string, overrides: Record<string, string> = {}): FengSuiRuntimeStack {
  const config = loadConfig({
    envPath: path.join(dir, ".env"),
    ignoreProcessEnv: true,
    overrides: { CPE_URL: "http://192.168.8.1", CPE_PASSWORD: DEMO_CPE_PASSWORD, DATA_ENCRYPTION_KEY: KEY, API_TOKEN: TOKEN, WEB_HOST: "127.0.0.1", WEB_PORT: "0", STATE_FILE: path.join(dir, "state.json"), PEER_DISCOVERY_ENABLED: "false", ...overrides },
  });
  return createFengSuiRuntime({ config, envPath: path.join(dir, ".env"), fetchImpl: createDemoRouter().fetchImpl, log: () => undefined });
}

describe("the API_TOKEN imported from .env, on a new install", () => {
  it("may do everything for 7 days, and the router password standing in for it as well", async () => {
    for (const overrides of [{ API_TOKEN: TOKEN }, { API_TOKEN: "" }]) {
      await inDir(async (dir) => {
        const before = Date.now();
        const stack = runtimeIn(dir, overrides);
        try {
          const token = only(stack.settings);
          assert.deepEqual(token.permissions, [...TOKEN_PERMISSIONS]);
          const lifetime = Date.parse(token.expiresAtIso ?? "") - before;
          assert.ok(Math.abs(lifetime - 7 * DAY) < 60_000, `7 days, not ${lifetime / DAY}`);
          assert.equal(IMPORTED_TOKEN_LIFETIME_DAYS, 7);
          assert.equal(token.expiryNotice, "imported");
          assert.equal(Object.hasOwn(token, "expiryTold"), false, "what the console need not know stays out");
        } finally {
          await stack.close();
        }
      });
    }
  });

  it("gives the read-only token no date", () =>
    inDir(async (dir) => {
      const stack = runtimeIn(dir, { API_TOKEN_READONLY: "read-only-token-0123456789" });
      try {
        const reader = stack.settings.listTokens().find((token) => token.name.startsWith("API_TOKEN_READONLY"));
        assert.deepEqual([reader?.expiresAtIso, reader?.expiryNotice], [null, undefined]);
      } finally {
        await stack.close();
      }
    }));

  it("stays permanent for whoever had FengSui before, also from before there was a settings.json", async () => {
    // Any file the older version kept, one it could not read and moved aside, or a backup next to them
    for (const left of ["state.json", "sms.json", "audit.json", "settings.json.unreadable-1790000000000", "backup"]) {
      await inDir(async (dir) => {
        fs.writeFileSync(path.join(dir, left), "{}");
        const stack = runtimeIn(dir);
        try {
          const token = only(stack.settings);
          assert.deepEqual([token.expiresAtIso, token.expiryNotice], [null, undefined], left);
          assert.deepEqual(stack.settings.takeExpiryAlerts(), [], left);
        } finally {
          await stack.close();
        }
      });
    }
  });

  it("knows a new install by its data folder: missing, or empty but for the lock and what systems add", () =>
    inDir((dir) => {
      const data = path.join(dir, "data");
      const at = (name: string) => path.join(data, name);
      const stores = { stateFile: at("state.json"), smsFile: at("sms.json"), contactsFile: at("contacts.json"), telegramStateFile: at("telegram.json"), settingsFile: at("settings.json"), auditFile: at("audit.json"), yearReportsFile: at("year-reports.json"), timeseriesFile: at("timeseries.json") };
      assert.equal(isFreshInstall(stores), true, "no folder yet");
      fs.mkdirSync(data);
      for (const name of ["state.json.lock", ".DS_Store", "@eaDir"]) fs.writeFileSync(at(name), "");
      assert.equal(isFreshInstall(stores), true);
      for (const name of ["lost+found", "#recycle", "Thumbs.db", "desktop.ini"]) fs.writeFileSync(at(name), "");
      // Killed while the first start was writing its files: only the writer's own temporary files are left
      const cutShort = ["settings.json.4321.0a1b2c3d.tmp", "timeseries.json.part-0a1b2c3d.17.deadbeef.tmp"];
      for (const name of cutShort) fs.writeFileSync(at(name), "");
      assert.equal(isFreshInstall(stores), true, "what systems and a first start cut short leave");
      for (const name of ["notes.4321.0a1b2c3d.tmp", "settings.json.tmp", "settings.json.4321.0a1b2c3d.tmp.bak", "settings.json.unreadable-1790000000000", "settings.json.bak", "backups", "cert.pem"]) {
        fs.writeFileSync(at(name), "");
        assert.equal(isFreshInstall(stores), false, name);
        fs.rmSync(at(name));
      }
      const elsewhere = path.join(dir, "history");
      fs.mkdirSync(elsewhere);
      const split = { ...stores, timeseriesFile: path.join(elsewhere, "timeseries.json") };
      assert.equal(isFreshInstall(split), true);
      fs.writeFileSync(path.join(elsewhere, "timeseries.json"), "{}");
      assert.equal(isFreshInstall(split), false, "a store kept in a folder of its own");
      assert.equal(isFreshInstall({ ...stores, auditFile: path.join(at("state.json.lock"), "audit.json") }), false, "a folder that cannot be read: not sure, so not new");
    }));

  it("is told in the console's alerts on the first start, with the name and the date and never the value, once", () =>
    inDir(async (dir) => {
      const alerts = (stack: FengSuiRuntimeStack) => stack.scheduler.getRecentAlerts().filter((alert) => alert.code === "TOKEN_EXPIRY");
      const first = runtimeIn(dir);
      try {
        await startServeDaemon(first);
        const [alert, ...more] = alerts(first);
        assert.ok(alert);
        assert.equal(more.length, 0);
        assert.equal(alert.severity, "info");
        const expires = new Date(only(first.settings).expiresAtIso ?? "");
        const day = `${expires.getFullYear()}-${String(expires.getMonth() + 1).padStart(2, "0")}-${String(expires.getDate()).padStart(2, "0")}`;
        for (const message of [alert.messageZh, alert.messageEn]) {
          assert.ok(message.includes("API_TOKEN (.env)") && message.includes(day), message);
          assert.ok(!message.includes(TOKEN));
        }
      } finally {
        await first.close();
      }
      const second = runtimeIn(dir);
      try {
        await startServeDaemon(second);
        assert.equal(alerts(second).length, 1, "the one of the first start, kept in the history");
      } finally {
        await second.close();
      }
    }));

  it("tells each stage once over restarts, a day before and when it has expired", () =>
    inDir(async (dir) => {
      const { clock, make, reopen } = clocked(dir);
      let settings = make();
      settings.importFromEnv(ENV, { install: "new" });
      assert.deepEqual(stagesOf(settings), ["imported"]);
      settings = await reopen(settings);
      assert.deepEqual(stagesOf(settings), []);
      clock.now = START + 6 * DAY - 1;
      assert.deepEqual([stagesOf(settings), only(settings).expiryNotice], [[], "imported"]);
      settings.acknowledgeTokenNotice(only(settings).id, "expiry");
      settings = await reopen(settings);
      assert.equal(only(settings).expiryNotice, undefined, "read, also after a restart");
      clock.now = START + 6 * DAY;
      assert.deepEqual([stagesOf(settings), only(settings).expiryNotice], [["soon"], "soon"]);
      settings = await reopen(settings);
      assert.deepEqual([stagesOf(settings), only(settings).expiryNotice], [[], "soon"], "not read yet: still there, not sent again");
      clock.now = START + 7 * DAY;
      assert.deepEqual([stagesOf(settings), only(settings).expiryNotice], [["expired"], "expired"]);
      settings.acknowledgeTokenNotice(only(settings).id, "expiry");
      settings = await reopen(settings);
      assert.deepEqual([stagesOf(settings), only(settings).expiryNotice], [[], undefined]);
    }));

  it("has each alert on disk at once, so a crash right after does not send it again; a clock set back tells nothing", () =>
    inDir(async (dir) => {
      const { clock, make } = clocked(dir);
      const settings = make();
      settings.importFromEnv(ENV, { install: "earlier" });
      await settings.flush();
      const saved = async (key: "expiryTold" | "mcpAlerted", wanted: unknown): Promise<void> => {
        const read = () => StorageCipher.fromSecret(KEY).readJsonFile<{ tokens: Array<Record<string, unknown>> }>(path.join(dir, "settings.json"))?.tokens[0]?.[key];
        for (let i = 0; i < 250 && JSON.stringify(read()) !== JSON.stringify(wanted); i++) await new Promise((resolve) => setTimeout(resolve, 20));
        assert.deepEqual(read(), wanted);
      };
      assert.equal(settings.takeWidenedAlerts().length, 1);
      await saved("mcpAlerted", ["control", "access", "sms-write"]);

      settings.importFromEnv(ENV, { install: "new" });
      await settings.flush();
      clock.now = START + 6 * DAY;
      assert.deepEqual(stagesOf(settings), ["soon"]);
      await saved("expiryTold", { alerted: "soon", read: null });
      clock.now = START;
      assert.deepEqual(stagesOf(settings), []);
    }));

  it("is looked at every minute while FengSui runs, not only when it starts", (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const due: ExpiryAlert[] = [];
    const raised: string[] = [];
    const alerts = new TokenAlerts({ takeExpiryAlerts: () => due.splice(0), takeWidenedAlerts: () => [] }, { raiseAlert: (alert) => raised.push(alert.messageEn) });
    alerts.start();
    const expired: ExpiryAlert = { name: "Agent", expiresAtIso: new Date(START).toISOString(), stage: "expired" };
    due.push(expired);
    assert.equal(raised.length, 0);
    t.mock.timers.tick(60_000);
    assert.equal(raised.length, 1);
    assert.match(raised[0] ?? "", /“Agent” expired/);
    alerts.stop();
    due.push(expired);
    t.mock.timers.tick(180_000);
    assert.equal(raised.length, 1, "stopped");
  });

  it("says only that it expired when FengSui was off the day before", () =>
    inDir(async (dir) => {
      const { clock, make, reopen } = clocked(dir);
      const settings = make();
      settings.importFromEnv(ENV, { install: "new" });
      stagesOf(settings);
      clock.now = START + 30 * DAY;
      assert.deepEqual(stagesOf(await reopen(settings)), ["expired"]);
    }));

  it("is not imported again once it expired or was revoked", () =>
    inDir(async (dir) => {
      const { clock, make, reopen } = clocked(dir);
      let settings = make();
      settings.importFromEnv(ENV, { install: "new" });
      clock.now = START + 8 * DAY;
      settings = await reopen(settings);
      assert.equal(settings.resolveBearer(TOKEN), null);
      assert.equal(await settings.verifyLogin(TOKEN), true, "as the console password it does not expire");
      settings.revokeToken(only(settings).id);
      await settings.flush();
      const stack = runtimeIn(dir);
      try {
        assert.deepEqual(stack.settings.listTokens(), []);
      } finally {
        await stack.close();
      }
    }));
});

describe("a token's lifetime", () => {
  it("counts from now, keeps the value, brings an expired one back, and ends what was told", () =>
    inDir(async (dir) => {
      const { clock, make, reopen } = clocked(dir);
      let settings = make();
      settings.importFromEnv(ENV, { install: "new" });
      const { id } = only(settings);
      clock.now = START + 8 * DAY;
      stagesOf(settings);
      assert.deepEqual([settings.resolveBearer(TOKEN), settings.bearerExpired(TOKEN), settings.bearerExpired("another"), settings.bearerExpired("")], [null, true, false, false]);

      assert.equal(settings.setTokenLifetime(id, 30)?.expiresAtIso, new Date(clock.now + 30 * DAY).toISOString());
      settings = await reopen(settings);
      assert.equal(settings.resolveBearer(TOKEN)?.tokenId, id);
      assert.deepEqual([stagesOf(settings), only(settings).expiryNotice, settings.bearerExpired(TOKEN)], [[], undefined, false]);
      // The new date is told as the first one was
      clock.now += 29 * DAY;
      assert.deepEqual([stagesOf(settings), only(settings).expiryNotice], [["soon"], "soon"]);
      // Chosen for a day: that it ends within a day is no news
      settings.setTokenLifetime(id, 1);
      assert.deepEqual([stagesOf(settings), only(settings).expiryNotice], [[], undefined]);
      clock.now += DAY;
      assert.deepEqual(stagesOf(settings), ["expired"]);
      assert.deepEqual([settings.setTokenLifetime(id, null)?.expiresAtIso, only(settings).expiryNotice], [null, undefined]);
      clock.now += 1000 * DAY;
      assert.deepEqual([stagesOf(settings), settings.resolveBearer(TOKEN)?.tokenId], [[], id]);

      settings.revokeToken(id);
      assert.equal(settings.setTokenLifetime(id, 30), null, "a revoked one is gone");
      assert.equal(settings.bearerExpired(TOKEN), false, "and is no longer known at all");
    }));

  it("links no Telegram chat once a group has seen the token, expired at the time or not", () =>
    inDir(async (dir) => {
      const { clock, make, reopen } = clocked(dir);
      let settings = make();
      settings.importFromEnv(ENV, { install: "new" });
      const { id } = only(settings);
      clock.now = START + 8 * DAY;
      assert.equal(settings.linkTelegramChat(TOKEN, "private"), "invalid", "expired");
      assert.equal(only(settings).telegramExposedAtIso, undefined, "a private chat shows it to nobody");
      assert.equal(settings.linkTelegramChat(TOKEN, "group"), "private-only", "answered as a live one is");
      assert.equal(only(settings).telegramExposedAtIso, new Date(clock.now).toISOString());
      settings = await reopen(settings);
      settings.setTokenLifetime(id, 30);
      assert.equal(settings.resolveBearer(TOKEN)?.tokenId, id, "renewed, its clients go on");
      assert.equal(settings.linkTelegramChat(TOKEN, "private"), "invalid", "but whoever read it in the group gets nothing");
      // A revoked one is not known any more, and never comes back: nothing to mark
      settings.revokeToken(id);
      assert.deepEqual([settings.linkTelegramChat(TOKEN, "group"), settings.listTokens()], ["invalid", []]);
    }));

  it("can be changed on every token; only the imported one is watched", () =>
    inDir((dir) => {
      const { clock, make } = clocked(dir);
      const settings = make();
      const { record, token } = settings.createToken({ name: "Grafana", permissions: [], lifetimeDays: 1 });
      clock.now += 2 * DAY;
      assert.deepEqual([stagesOf(settings), only(settings).expiryNotice, settings.resolveBearer(token)], [[], undefined, null]);
      settings.setTokenLifetime(record.id, 7);
      assert.equal(settings.resolveBearer(token)?.name, "Grafana");
    }));
});

describe("an expired token over HTTP", () => {
  /** A daemon whose imported token expired a day ago, and whose log and alerts never hold its value. */
  async function expired(run: (daemon: DemoDaemon) => Promise<void>): Promise<void> {
    await inDir(async (dir) => {
      const past = new ConsoleSettings({ filePath: path.join(dir, "settings.json"), cipher: new StorageCipher(KEY), now: () => Date.now() - 8 * DAY });
      past.importFromEnv({ ...ENV, cpePassword: DEMO_CPE_PASSWORD }, { install: "new" });
      await past.flush();
      const logged: string[] = [];
      const daemon = await startDemoDaemon({ port: 0, token: TOKEN, log: (line) => logged.push(line), env: { DATA_ENCRYPTION_KEY: KEY, STATE_FILE: path.join(dir, "state.json"), RATE_LIMIT_MAX_AUTH_FAILURES: "5", METRICS_ENABLED: "true" } });
      try {
        await run(daemon);
        assert.ok(!JSON.stringify([logged, daemon.stack.scheduler.getRecentAlerts()]).includes(TOKEN));
      } finally {
        await daemon.close();
      }
    });
  }
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
  const answer = async (res: Response) => {
    const body = (await res.json()) as { errorCode?: string; message?: string };
    return { status: res.status, errorCode: body.errorCode, message: body.message ?? "" };
  };

  it("says over REST, the event stream, the metrics and MCP that it expired and where to renew it", () =>
    expired(async ({ baseUrl }) => {
      for (const route of ["/api/alerts", "/api/events", "/metrics"]) {
        const got = await answer(await fetch(`${baseUrl}${route}`, { headers: { ...bearer(TOKEN), "Accept-Language": "en" } }));
        assert.deepEqual([got.status, got.errorCode], [401, "TOKEN_EXPIRED"], route);
        assert.match(got.message, /has expired\. Renew it in the console under FengSui settings → Tokens & AI/);
      }
      const bridgeLog: string[] = [];
      const bridge = new McpStdioBridge({ daemonUrl: `${baseUrl}/mcp`, apiToken: TOKEN, log: (line) => bridgeLog.push(line), hints: { unreachable: "", unauthorized: "Create one." } });
      const line = JSON.parse((await bridge.forward(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))) ?? "null") as { error: { message: string } };
      assert.match(line.error.message, /HTTP 401 TOKEN_EXPIRED\): This token has expired\. Renew it/);
      assert.doesNotMatch(line.error.message, /Create one/, "a new token is not what it needs");
      assert.match(bridgeLog.join("\n"), /TOKEN_EXPIRED/);
      assert.ok(![line.error.message, ...bridgeLog].some((text) => text.includes(TOKEN)));
    }));

  /** How a token is answered on every way in, and whether that answer keeps its value to itself. */
  const everywhere = async (baseUrl: string, token: string) => {
    const got: Array<Awaited<ReturnType<typeof answer>>> = [];
    for (const [route, init] of [["/api/alerts", {}], ["/api/events", {}], ["/metrics", {}], ["/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }]] as const) {
      const one = await answer(await fetch(`${baseUrl}${route}`, { ...init, headers: bearer(token) }));
      assert.ok(!JSON.stringify(one).includes(token), route);
      got.push(one);
    }
    return got;
  };

  it("is no failed sign-in, however often it is sent: its address can still sign in and use another token", () =>
    expired(async ({ baseUrl, stack }) => {
      const other = stack.settings.createToken({ name: "Other", permissions: [], lifetimeDays: null });
      // The limit is 5 failures; the ceiling for all addresses together is 40
      for (let round = 0; round < 12; round++) {
        for (const got of await everywhere(baseUrl, TOKEN)) assert.deepEqual([got.status, got.errorCode], [401, "TOKEN_EXPIRED"], `round ${round + 1}`);
      }
      const web = { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: baseUrl };
      assert.equal((await fetch(`${baseUrl}/api/auth/login`, { method: "POST", headers: web, body: JSON.stringify({ password: TOKEN }) })).status, 200);
      assert.equal((await fetch(`${baseUrl}/api/alerts`, { headers: bearer(other.token) })).status, 200);
    }));

  it("is forgotten once revoked: then it counts like any wrong token", () =>
    expired(async ({ baseUrl, stack }) => {
      const status = async () => await answer(await fetch(`${baseUrl}/api/alerts`, { headers: bearer(TOKEN) }));
      stack.settings.revokeToken(only(stack.settings).id);
      for (let i = 0; i < 5; i++) assert.equal((await status()).errorCode, "UNAUTHORIZED");
      assert.equal((await status()).status, 429);
    }));

  it("neither adds to the wrong tokens of its address nor gets past the lockout they cause", () =>
    expired(async ({ baseUrl }) => {
      const status = async (token: string) => await answer(await fetch(`${baseUrl}/api/alerts`, { headers: bearer(token) }));
      for (let i = 0; i < 5; i++) {
        assert.equal((await status(TOKEN)).errorCode, "TOKEN_EXPIRED");
        assert.equal((await status("a-wrong-token")).errorCode, "UNAUTHORIZED");
      }
      assert.equal((await status("a-wrong-token")).status, 429);
      assert.equal((await status(TOKEN)).status, 429);
    }));

  it("is renewed from a signed-in console only; its client goes on with the value it has", () =>
    expired(async ({ baseUrl, stack }) => {
      const { id, name } = only(stack.settings);
      const web = { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: baseUrl };
      const renew = async (body: unknown, headers: Record<string, string>) => await fetch(`${baseUrl}/api/console/tokens/lifetime`, { method: "POST", headers: { ...web, ...headers }, body: JSON.stringify(body) });
      const other = stack.settings.createToken({ name: "Everything", permissions: [...TOKEN_PERMISSIONS], lifetimeDays: null });
      assert.equal((await answer(await renew({ id, lifetimeDays: 30 }, bearer(TOKEN)))).errorCode, "TOKEN_EXPIRED", "not itself");
      assert.equal((await answer(await renew({ id, lifetimeDays: 30 }, bearer(other.token)))).errorCode, "CONSOLE_ONLY", "nor by another token");
      assert.equal((await answer(await renew({ id, lifetimeDays: 30 }, {}))).errorCode, "UNAUTHORIZED");

      const signedIn = await fetch(`${baseUrl}/api/auth/login`, { method: "POST", headers: web, body: JSON.stringify({ password: TOKEN }) });
      assert.equal(signedIn.status, 200, "the console password is the same text and does not expire");
      const cookie = { Cookie: (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "" };
      const listed = (await (await fetch(`${baseUrl}/api/console/tokens`, { headers: cookie })).json()) as TokensResponse;
      assert.equal(listed.tokens.find((token) => token.id === id)?.expiryNotice, "expired");
      for (const lifetimeDays of [2, "30", undefined, 0]) assert.equal((await renew({ id, lifetimeDays }, cookie)).status, 400, String(lifetimeDays));
      assert.equal((await renew({ id: "nobody", lifetimeDays: 30 }, cookie)).status, 404);

      const renewed = (await (await renew({ id, lifetimeDays: 30 }, cookie)).json()) as TokenPermissionsResponse;
      assert.ok(Math.abs(Date.parse(renewed.record.expiresAtIso ?? "") - Date.now() - 30 * DAY) < 60_000);
      assert.equal(renewed.record.expiryNotice, undefined);
      assert.equal((await fetch(`${baseUrl}/api/alerts`, { headers: bearer(TOKEN) })).status, 200);
      const { entries } = (await (await fetch(`${baseUrl}/api/audit`, { headers: cookie })).json()) as AuditResponse;
      const entry = entries.find((one) => one.action === "token.lifetime");
      assert.deepEqual([entry?.detail, entry?.channel], [`${name}: 30 d`, "web"]);
      assert.ok(!JSON.stringify(entries).includes(TOKEN));
    }));

  it("starts over for an event stream already open: it is closed, and its client comes back under the new date", () =>
    expired(async ({ baseUrl, stack }) => {
      const web = { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: baseUrl };
      const signedIn = await fetch(`${baseUrl}/api/auth/login`, { method: "POST", headers: web, body: JSON.stringify({ password: TOKEN }) });
      const cookie = { Cookie: (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "" };
      const renew = async (id: string) => await fetch(`${baseUrl}/api/console/tokens/lifetime`, { method: "POST", headers: { ...web, ...cookie }, body: JSON.stringify({ id, lifetimeDays: 1 }) });
      const mine = stack.settings.createToken({ name: "Mine", permissions: [], lifetimeDays: 30 });
      const other = stack.settings.createToken({ name: "Other", permissions: [], lifetimeDays: 30 });
      const stream = await fetch(`${baseUrl}/api/events`, { headers: bearer(mine.token), signal: AbortSignal.timeout(10_000) });
      assert.equal(stream.status, 200);
      let closed = false;
      const end = (async () => {
        const reader = stream.body?.getReader();
        while (reader && !(await reader.read()).done);
        closed = true;
      })();
      assert.equal((await renew(other.record.id)).status, 200);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(closed, false, "another token's lifetime is nothing to it");
      assert.equal((await renew(mine.record.id)).status, 200);
      await end;
    }));

  it("never happens to a demo: its token has no date", async () => {
    const daemon = await startDemoDaemon({ port: 0, token: TOKEN });
    try {
      assert.deepEqual([only(daemon.stack.settings).expiresAtIso, only(daemon.stack.settings).expiryNotice], [null, undefined]);
    } finally {
      await daemon.close();
    }
  });
});

describe("the alert that tokens can do more through MCP", () => {
  /** What 1.12.0 left: its switches off, and tokens of its own. */
  const old = (dir: string, tokens: Array<Record<string, unknown>>): void => {
    const base = { scope: "full", permissions: [...TOKEN_PERMISSIONS], redact: true, hint: "test", createdAtIso: "2026-11-01T00:00:00.000Z", expiresAtIso: null, lastUsedAtIso: null };
    fs.writeFileSync(path.join(dir, "settings.json"), StorageCipher.fromSecret(KEY).serializeJson({ format: 1, cpe: null, loginHash: null, reviewPending: false, behaviour: {}, tokens: tokens.map((token, n) => ({ ...base, id: `id-${n}`, hash: `${n}`.padStart(64, "0"), ...token })) }));
  };
  const OFF = { mcpAllowMutations: false, mcpAllowAccessControl: false, mcpSmsAccess: "read" } as const;

  it("reaches the console's alerts once, with names and permissions, and says how many more there are", () =>
    inDir(async (dir) => {
      old(dir, [{ name: "Reader", scope: "read", permissions: ["sms-read"] }, ...Array.from({ length: 12 }, (_, n) => ({ name: `Agent ${n + 1}`, permissions: ["control", "access"] }))]);
      for (const start of ["the upgrade", "a restart"]) {
        const stack = runtimeIn(dir);
        try {
          await startServeDaemon(stack);
          const [alert, ...more] = stack.scheduler.getRecentAlerts().filter((entry) => entry.code === "TOKEN_MCP_WIDENED");
          assert.ok(alert, start);
          assert.equal(more.length, 0, start);
          assert.equal(alert.severity, "warning");
          assert.match(alert.messageZh, /令牌「Agent 1」：改动路由器、管理设备上网；.*「Agent 10」.*；另有 2 个。/);
          assert.match(alert.messageEn, /the token “Agent 1”: change the router, manage internet access; .*“Agent 10”.*; 2 more\./);
          assert.doesNotMatch(alert.messageZh, /Reader|Agent 11/);
        } finally {
          await stack.close();
        }
      }
    }));

  it("goes by .env for an earlier install without a settings.json it can read, and says nothing on a new one", async () => {
    const READER = "read-only-token-0123456789";
    const told = async (left: string | null, env: Record<string, string>) =>
      await inDir(async (dir) => {
        if (left) fs.writeFileSync(path.join(dir, left), "not a store this key opens");
        const stack = runtimeIn(dir, { API_TOKEN_READONLY: READER, ...env });
        try {
          await startServeDaemon(stack);
          const alerts = stack.scheduler.getRecentAlerts().filter((entry) => entry.code === "TOKEN_MCP_WIDENED").length;
          return [stack.settings.listTokens().map((token) => [token.mcpBefore, token.mcpWidened]), alerts];
        } finally {
          await stack.close();
        }
      });
    const nothing = [undefined, undefined];
    // From before 1.5.0 (other stores only), and one set aside at this very start
    for (const left of ["sms.json.bak", "settings.json"]) {
      assert.deepEqual(await told(left, {}), [[[["sms-read"], ["control", "access", "sms-write"]], nothing], 1], left);
      assert.deepEqual(await told(left, { MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_SMS_ACCESS: "full" }), [[nothing, nothing], 0], left);
    }
    assert.deepEqual(await told("sms.json.bak", { MCP_SMS_ACCESS: "none" }), [[[[], [...TOKEN_PERMISSIONS]], [[], ["sms-read"]]], 1]);
    assert.deepEqual(await told(null, {}), [[nothing, nothing], 0]);
  });

  it("waits for an expired token to be renewed, and is not sent for one already read", () =>
    inDir(async (dir) => {
      old(dir, [{ name: "Expired", permissions: ["control"], expiresAtIso: new Date(START - DAY).toISOString() }, { name: "Read", permissions: ["control"] }]);
      const { make, reopen } = clocked(dir);
      let settings = make();
      settings.load(OFF);
      settings.acknowledgeTokenNotice("id-1", "mcp");
      assert.deepEqual(settings.takeWidenedAlerts(), []);
      settings = await reopen(settings);
      assert.deepEqual(settings.setTokenLifetime("id-0", 30)?.mcpWidened, ["control"], "its row says so at once");
      assert.deepEqual(settings.takeWidenedAlerts(), [{ name: "Expired", widened: ["control"] }]);
      settings = await reopen(settings);
      assert.deepEqual(settings.takeWidenedAlerts(), []);
      assert.deepEqual(settings.listTokens().map((token) => [token.name, token.mcpWidened, Object.hasOwn(token, "mcpAlerted")]), [["Expired", ["control"], false], ["Read", undefined, false]]);
    }));
});
