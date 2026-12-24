import assert from "node:assert/strict";
import { AccessTimers } from "../src/access-timers.ts";
import { calendarDate, dayStart, hourStart } from "../src/history-period.ts";
import type { YearReportResponse } from "../src/api-contract.ts";
import { historyPreset, HOUR, DAY, type HistoryReview } from "../src/history-retention.ts";
import { asSent } from "./helpers/confirm.ts";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { AuditResponse, ConsoleSettingsResponse, CreateTokenResponse, TokensResponse } from "../src/api-contract.ts";
import { type FengSuiRuntimeStack, createFengSuiRuntime, runCli, runResetLogin } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { ConsoleSettings, resetLoginProof } from "../src/console-settings.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { createStrictCpe } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

const PASSPHRASE = "a long console passphrase";

async function startRuntime(extraEnv: Record<string, string>, router: Parameters<typeof createStrictCpe>[0] = {}) {
  const cpe = createStrictCpe(router);
  const dir = tempDir("fengsui-console-");
  const env: Record<string, string> = {
    CPE_URL: "http://192.168.8.1",
    DATA_ENCRYPTION_KEY: "console_data_key",
    WEB_HOST: "127.0.0.1",
    WEB_PORT: "0",
    ALLOWED_HOSTS: "127.0.0.1",
    STATE_FILE: path.join(dir, "data", "state.json"),
    POLL_INTERVAL_MS: "600000",
    NEIGHBOR_SCAN_INTERVAL_MS: "600000",
    SMS_ENABLED: "false",
    ...Object.fromEntries(Object.entries(extraEnv).map(([k, v]) => [k, v.replace("{ROUTER}", cpe.password)])),
  };
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n"));
  const logs: string[] = [];
  const stack: FengSuiRuntimeStack = createFengSuiRuntime({ config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl: cpe.fetchImpl, log: (line) => logs.push(line) });
  const bound = await stack.httpServer.listen();
  const base = `http://${bound.host}:${bound.port}`;
  const headers = (cookie = ""): Record<string, string> => ({ "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: base, ...(cookie ? { Cookie: cookie } : {}) });
  const post = (p: string, body: unknown, cookie = "") => fetch(`${base}${p}`, { method: "POST", headers: headers(cookie), body: JSON.stringify(asSent("POST", p, body)) });
  const get = (p: string, auth: { cookie?: string; token?: string } = {}) =>
    fetch(`${base}${p}`, { headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : auth.cookie ? { Cookie: auth.cookie } : {} });
  const cookieOf = (res: Response): string => `fengsui_sid=${/fengsui_sid=([0-9a-f]{64})/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? ""}`;
  return {
    cpe,
    stack,
    logs,
    envPath,
    base,
    post,
    get,
    cookieOf,
    cleanup: async () => {
      await stack.close();
      removeTempDir(dir);
    },
  };
}

describe("console setup on a fresh install", () => {
  it("sets the password with the logged setup code, then proves and saves the router before anything logs in", async () => {
    const fx = await startRuntime({});
    try {
      await fx.stack.start();
      assert.equal(fx.stack.awaitingSetup(), true);
      assert.deepEqual(fx.cpe.stats.requests, [], "no router contact before the setup");
      const status = (await (await fx.get("/api/auth/status")).json()) as { authenticated: boolean; setupRequired: boolean };
      assert.deepEqual([status.authenticated, status.setupRequired], [false, true]);
      const code = /setup code ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(fx.logs.join("\n"))?.[1] ?? "";
      assert.ok(code, "the setup code is in the daemon log");

      assert.equal((await fx.post("/api/setup/login", { code: "AAAA-AAAA", password: PASSPHRASE })).status, 401);
      const short = await fx.post("/api/setup/login", { code, password: "short" });
      assert.equal(short.status, 400);
      const setup = await fx.post("/api/setup/login", { code, password: PASSPHRASE });
      assert.equal(setup.status, 200);
      const cookie = fx.cookieOf(setup);
      assert.equal((await fx.post("/api/setup/login", { code, password: PASSPHRASE })).status, 409, "only once");

      const summary = (await (await fx.get("/api/console", { cookie })).json()) as ConsoleSettingsResponse;
      assert.deepEqual([summary.cpe, summary.reviewPending, summary.login.fromEnv], [null, false, false]);
      const early = await fx.post("/api/control/unlock", {}, cookie);
      assert.equal(early.status, 409);
      assert.equal(((await early.json()) as { errorCode: string }).errorCode, "CPE_NOT_CONFIGURED");

      const wrong = await fx.post("/api/console/cpe", { url: "http://192.168.8.1", password: "not it" }, cookie);
      assert.equal(wrong.status, 400);
      const wrongBody = (await wrong.json()) as { errorCode: string; connectionTest: { reason: string; remainCount: number } };
      assert.deepEqual([wrongBody.errorCode, wrongBody.connectionTest.reason, wrongBody.connectionTest.remainCount], ["CPE_TEST_FAILED", "wrong_password", 2]);
      assert.equal(fx.stack.settings.cpe, null, "nothing saved");
      const publicHost = (await (await fx.post("/api/console/cpe/test", { url: "http://203.0.113.10", password: "x" }, cookie)).json()) as { result: { reason: string } };
      assert.equal(publicHost.result.reason, "invalid_url");

      const saved = await fx.post("/api/console/cpe", { url: "http://192.168.8.1", username: "admin", password: fx.cpe.password }, cookie);
      assert.equal(saved.status, 200);
      assert.equal(((await saved.json()) as { result: { ok: boolean; model: string } }).result.model, "H168-383");
      assert.equal(fx.stack.awaitingSetup(), false);
      for (let i = 0; i < 100 && fx.cpe.stats.logins < 2; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(fx.cpe.stats.logins >= 2, "polling started once the connection was saved");

      const audit = (await (await fx.get("/api/audit", { cookie })).json()) as AuditResponse;
      assert.deepEqual(
        audit.entries.slice(0, 4).map((e) => [e.action, e.outcome]).reverse(),
        [
          ["setup", "applied"],
          ["unlock_rf_locks", "refused"],
          ["settings.cpe", "refused"],
          ["settings.cpe", "applied"],
        ]
      );
    } finally {
      await fx.cleanup();
    }
  });
});

describe("console settings after an upgrade (.env imported)", () => {
  it("keeps the old token working, then manages tokens, switches, metrics and the password from the console", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token" });
    try {
      const login = await fx.post("/api/auth/login", { password: "legacy_full_token" });
      assert.equal(login.status, 200, "the imported API_TOKEN is the console password");
      const cookie = fx.cookieOf(login);
      let summary = (await (await fx.get("/api/console", { cookie })).json()) as ConsoleSettingsResponse;
      assert.deepEqual([summary.reviewPending, summary.login.fromEnv, summary.cpe?.passwordSet], [true, true, true]);
      assert.equal(JSON.stringify(summary).includes(fx.cpe.password), false, "the router password never comes back");
      assert.equal(((await (await fx.post("/api/console/cpe/test", {}, cookie)).json()) as { result: { ok: boolean } }).result.ok, true, "tests the stored connection");
      summary = (await (await fx.post("/api/console/review", {}, cookie)).json()) as ConsoleSettingsResponse;
      assert.equal(summary.reviewPending, false);

      // Tokens
      assert.equal((await fx.post("/api/console/tokens", { name: "", scope: "read", lifetimeDays: 7 }, cookie)).status, 400);
      assert.equal((await fx.post("/api/console/tokens", { name: "x", scope: "admin", lifetimeDays: 7 }, cookie)).status, 400);
      assert.equal((await fx.post("/api/console/tokens", { name: "x", scope: "read", lifetimeDays: 2 }, cookie)).status, 400);
      const minted = (await (await fx.post("/api/console/tokens", { name: "Grafana", scope: "read", lifetimeDays: 90 }, cookie)).json()) as CreateTokenResponse;
      const list = (await (await fx.get("/api/console/tokens", { cookie })).json()) as TokensResponse;
      assert.deepEqual(list.tokens.map((t) => t.name), ["API_TOKEN (.env)", "Grafana"]);
      assert.equal((await fx.get("/api/telemetry", { token: minted.token })).status, 200);
      const denied = await fetch(`${new URL((await fx.get("/api/health")).url).origin}/api/control/unlock`, { method: "POST", headers: { Authorization: `Bearer ${minted.token}`, "Content-Type": "application/json" }, body: '{"confirm":true}' });
      assert.equal(denied.status, 403);
      assert.equal((await fx.get("/api/console", { token: "legacy_full_token" })).status, 403, "tokens never reach the console settings");

      // A write through the imported full token is audited under its name
      const unlock = await fetch(denied.url, { method: "POST", headers: { Authorization: "Bearer legacy_full_token", "Content-Type": "application/json" }, body: '{"confirm":true}' });
      assert.equal(unlock.status, 200);

      // Metrics: off by default, on from the console, any token, no identifiers
      assert.equal((await fx.get("/metrics", { token: minted.token })).status, 404);
      summary = (await (await fx.post("/api/console/switches", { metricsEnabled: true }, cookie)).json()) as ConsoleSettingsResponse;
      assert.deepEqual(summary.metrics, { enabled: true, source: "console", envEnabled: false });
      assert.equal((await fx.get("/metrics")).status, 401);
      // A scraper set up without its token is told so every time, and holds no one back: no failure is counted
      for (let i = 0; i < 12; i += 1) assert.equal((await fx.get("/metrics")).status, 401);
      assert.equal((await fx.get("/api/telemetry", { token: minted.token })).status, 200, "the same address still signs in");
      const scraped = await fx.get("/metrics", { token: minted.token });
      assert.equal(scraped.status, 200);
      assert.match(scraped.headers.get("content-type") ?? "", /text\/plain; version=0\.0\.4/);
      const text = await scraped.text();
      assert.match(text, /^fengsui_info\{version="\d+\.\d+\.\d+"\} 1$/m);
      assert.match(text, /^fengsui_scheduler_mode\{mode="idle"\} [01]$/m);
      assert.match(text, /^process_resident_memory_bytes \d+$/m, "the daemon's own memory, to watch it over weeks");
      assert.match(text, /^fengsui_sse_clients \d+$/m);
      for (const identifier of ["860000000000000", "272010000000000", "198.51.100.42", "134217758"]) assert.equal(text.includes(identifier), false, identifier);
      summary = (await (await fx.post("/api/console/switches", { metricsEnabled: null, telegramReset: false }, cookie)).json()) as ConsoleSettingsResponse;
      assert.deepEqual([summary.metrics, summary.telegram.resetEnabled], [{ enabled: false, source: "env", envEnabled: false }, false]);
      assert.equal((await fx.post("/api/console/switches", {}, cookie)).status, 400);
      assert.equal((await fx.post("/api/console/switches", { telegramReset: "yes" }, cookie)).status, 400);
      assert.equal((await fx.post("/api/console/telegram/pairing-code", {}, cookie)).status, 409, "no bot configured");
      assert.equal(((await (await fx.post("/api/console/telegram/unlink-all", {}, cookie)).json()) as { unlinked: number }).unlinked, 0);

      assert.equal((await fx.post("/api/console/tokens/revoke", { id: minted.record.id }, cookie)).status, 200);
      assert.equal((await fx.post("/api/console/tokens/revoke", { id: minted.record.id }, cookie)).status, 404);
      assert.equal((await fx.get("/api/telemetry", { token: minted.token })).status, 401);

      // Password: the current one is required, then the old login stops working
      assert.equal((await fx.post("/api/console/password", { current: "nope", next: PASSPHRASE }, cookie)).status, 403);
      assert.equal((await fx.post("/api/console/password", { current: "legacy_full_token", next: "short" }, cookie)).status, 400);
      assert.equal((await fx.post("/api/console/password", { current: "legacy_full_token", next: PASSPHRASE }, cookie)).status, 200);
      assert.equal((await fx.post("/api/auth/login", { password: "legacy_full_token" })).status, 401);
      assert.equal((await fx.post("/api/auth/login", { password: PASSPHRASE })).status, 200);

      // Reset with a one-time code (CLI or Telegram hand these out): signs every session out
      assert.equal((await fx.post("/api/auth/reset", { code: "WRNG-CODE", password: "yet another passphrase" })).status, 401);
      const resetCode = fx.stack.settings.issueCode("reset");
      const reset = await fx.post("/api/auth/reset", { code: resetCode, password: "yet another passphrase" });
      assert.equal(reset.status, 200);
      assert.equal((await fx.get("/api/console", { cookie })).status, 401, "the old session is gone");
      const fresh = fx.cookieOf(reset);
      assert.equal((await fx.get("/api/console", { cookie: fresh })).status, 200, "the reset signs this browser in");

      // cpe-dash reset-login on the daemon's host: a key-proven request from loopback gets a code
      const port = Number(new URL((await fx.get("/api/health")).url).port);
      const lines: string[] = [];
      assert.equal(await runResetLogin({ ...fx.stack.config, webPort: port }, { write: (l) => lines.push(l) }), 0);
      const cliCode = /Reset code: ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(lines.join("\n"))?.[1] ?? "";
      assert.equal((await fx.post("/api/auth/reset", { code: cliCode, password: "the cli reset passphrase" })).status, 200);
      assert.equal(await runResetLogin({ ...fx.stack.config, webPort: port, dataEncryptionKey: "not the key" }, { write: (l) => lines.push(l) }), 1);
      assert.match(lines.at(-1) ?? "", /the daemon refused \(HTTP 401\)/);
      assert.equal(await runResetLogin({ ...fx.stack.config, webPort: 1, dataEncryptionKey: "k" }, { write: (l) => lines.push(l) }), 1);
      assert.match(lines.at(-1) ?? "", /no daemon answered/);
      assert.equal(await runResetLogin({ ...fx.stack.config, dataEncryptionKey: "" }, { write: (l) => lines.push(l) }), 1);
      // The same through the real entry point, as `docker exec … cpe-dash reset-login` runs it
      const cliEnv = `${fx.envPath}.cli`;
      fs.writeFileSync(cliEnv, `${fs.readFileSync(fx.envPath, "utf8").replace("WEB_PORT=0", `WEB_PORT=${port}`)}\n`);
      const printed: string[] = [];
      const realWrite = process.stdout.write.bind(process.stdout);
      const savedExit = process.exitCode;
      process.stdout.write = ((chunk: string | Uint8Array) => {
        printed.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
      try {
        await runCli(["node", "cli", "reset-login", "--env", cliEnv]);
      } finally {
        process.stdout.write = realWrite;
      }
      assert.equal(process.exitCode, 0);
      process.exitCode = savedExit;
      assert.match(printed.join(""), /^Reset code: [A-Z0-9]{4}-[A-Z0-9]{4} \(valid 15 minutes, once\)/);
      const after = await fx.post("/api/auth/login", { password: "the cli reset passphrase" });
      const audit = (await (await fx.get("/api/audit?limit=50", { cookie: fx.cookieOf(after) })).json()) as AuditResponse;
      const actions = audit.entries.map((e) => `${e.channel}:${e.label ?? ""}:${e.action}:${e.outcome}`);
      for (const expected of [
        "token:API_TOKEN (.env):unlock_rf_locks:applied",
        "web::token.create:applied",
        "web::token.revoke:applied",
        "web::settings.switches:applied",
        "web::settings.password:refused",
        "web::settings.password:applied",
        "web::login.reset:refused",
        "web::login.reset:applied",
        "web::login:refused",
        "system::login.reset-code:applied",
      ]) {
        assert.ok(actions.includes(expected), expected);
      }
      assert.equal(JSON.stringify(audit).includes(minted.token), false, "no secret in the audit");
    } finally {
      await fx.cleanup();
    }
  });

  it("hands a reset code to the daemon's own host only, not to a client behind a proxy on it", async () => {
    // The NAS runs an HTTPS proxy on 127.0.0.1: every request it forwards reaches the daemon from loopback
    const fx = await startRuntime({ TRUSTED_PROXIES: "127.0.0.1" });
    try {
      const base = new URL((await fx.get("/api/health")).url).origin;
      const ask = (headers: Record<string, string>) =>
        fetch(`${base}/api/setup/reset-code`, { method: "POST", headers: { "X-FengSui-Proof": resetLoginProof(fx.stack.config.dataEncryptionKey, Date.now()), ...headers } });
      assert.equal((await ask({ "X-Forwarded-For": "192.168.8.50" })).status, 401, "a LAN client forwarded by the proxy");
      const direct = await ask({});
      assert.equal(direct.status, 200, "cpe-dash reset-login on the host itself");
      assert.match(String(((await direct.json()) as { code: string }).code), /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
      // A millisecond on, so it is never the proof just answered (both could fall in the same one)
      const proof = resetLoginProof(fx.stack.config.dataEncryptionKey, Date.now() + 1);
      const once = (): Promise<Response> => fetch(`${base}/api/setup/reset-code`, { method: "POST", headers: { "X-FengSui-Proof": proof } });
      assert.equal((await once()).status, 200);
      assert.equal((await once()).status, 401, "the same proof a second time gets no second code");
    } finally {
      await fx.cleanup();
    }
  });
});

describe("one-time codes and the sign-in limit", () => {
  it("counts wrong current passwords in a password change against the sign-in limit", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token", RATE_LIMIT_MAX_AUTH_FAILURES: "3" });
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: "legacy_full_token" }));
      for (const guess of ["guess one", "guess two", "guess three"]) {
        assert.equal((await fx.post("/api/console/password", { current: guess, next: PASSPHRASE }, cookie)).status, 403);
      }
      // Locked out like a sign-in: even the right password waits for the window, and nothing changed
      const locked = await fx.post("/api/console/password", { current: "legacy_full_token", next: PASSPHRASE }, cookie);
      assert.equal(locked.status, 429);
      assert.equal(((await locked.json()) as { errorCode: string }).errorCode, "RATE_LIMITED");
      assert.equal(await fx.stack.settings.verifyLogin("legacy_full_token"), true, "the password is unchanged");
    } finally {
      await fx.cleanup();
    }
  });

  it("tells a scraper without its token to wait, once its address is locked out by wrong tokens", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token", RATE_LIMIT_MAX_AUTH_FAILURES: "3", METRICS_ENABLED: "true" });
    try {
      assert.equal((await fx.get("/metrics")).status, 401);
      for (const guess of ["one", "two", "three"]) assert.equal((await fx.get("/metrics", { token: guess })).status, 401);
      const locked = await fx.get("/metrics");
      assert.equal(locked.status, 429);
      assert.match(locked.headers.get("retry-after") ?? "", /^\d+$/);
    } finally {
      await fx.cleanup();
    }
  });

  it("shares that limit with sign-in across an IPv6 /64, and says when to retry", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token", RATE_LIMIT_MAX_AUTH_FAILURES: "3", TRUSTED_PROXIES: "127.0.0.1" });
    try {
      const base = new URL((await fx.get("/api/health")).url).origin;
      const from = (address: string, p: string, body: unknown, cookie = ""): Promise<Response> =>
        fetch(`${base}${p}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: base, "X-Forwarded-For": address, ...(cookie ? { Cookie: cookie } : {}) },
          body: JSON.stringify(body),
        });
      const cookie = fx.cookieOf(await from("2001:db8:1:2::10", "/api/auth/login", { password: "legacy_full_token" }));
      // Privacy addresses rotate inside the /64 the session is bound to: they share one count
      for (const address of ["2001:db8:1:2::10", "2001:db8:1:2::11", "2001:db8:1:2::12"]) {
        assert.equal((await from(address, "/api/console/password", { current: "a wrong guess", next: PASSPHRASE }, cookie)).status, 403);
      }
      const locked = await from("2001:db8:1:2::13", "/api/console/password", { current: "legacy_full_token", next: PASSPHRASE }, cookie);
      assert.equal(locked.status, 429);
      assert.match(locked.headers.get("retry-after") ?? "", /^\d+$/);
      assert.equal((await from("2001:db8:1:2::14", "/api/auth/login", { password: "legacy_full_token" })).status, 429, "sign-in from that /64 waits too");
    } finally {
      await fx.cleanup();
    }
  });

  it("tells a malformed body (BAD_PAYLOAD) from a password the rules refuse (VALIDATION_ERROR) on a code sign-in", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token" });
    try {
      const base = new URL((await fx.get("/api/health")).url).origin;
      const raw = (body: string): Promise<Response> =>
        fetch(`${base}/api/auth/reset`, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: base }, body });
      const malformed = await raw("{ not json");
      assert.equal(malformed.status, 400);
      assert.equal(((await malformed.json()) as { errorCode: string }).errorCode, "BAD_PAYLOAD");
      const weak = await raw(JSON.stringify({ code: "WRNG-0001", password: "short" }));
      assert.equal(weak.status, 400);
      assert.equal(((await weak.json()) as { errorCode: string }).errorCode, "VALIDATION_ERROR");
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps a valid one-time code that the sign-in limit refused, so it still works", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token", RATE_LIMIT_MAX_AUTH_FAILURES: "3", TRUSTED_PROXIES: "127.0.0.1" });
    try {
      const base = new URL((await fx.get("/api/health")).url).origin;
      const reset = (address: string, code: string): Promise<Response> =>
        fetch(`${base}/api/auth/reset`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: base, "X-Forwarded-For": address },
          body: JSON.stringify({ code, password: "a reset passphrase to keep" }),
        });
      // Typos lock this address out for the window
      for (const typo of ["WRNG-0001", "WRNG-0002", "WRNG-0003"]) assert.equal((await reset("192.168.8.60", typo)).status, 401);
      const code = fx.stack.settings.issueCode("reset");
      assert.equal((await reset("192.168.8.60", code)).status, 429, "refused while locked out");
      // The refusal spent nothing: the same code works (here from an address that is not locked out)
      assert.equal((await reset("192.168.8.61", code)).status, 200);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("console-owned access schedules", () => {
  const route = "/api/console/access-schedules";
  const token = "legacy_full_token";
  const macAddress = "00:00:5E:00:53:03";
  const body = { action: "create", layer: "wifi", macAddress, policy: "deny", kind: "pause", minutes: 60, confirm: true };
  const hostList = JSON.stringify([
    { MACAddress: "00:00:5E:00:53:01", HostName: "Studio", IPAddress: "192.168.8.10", Active: true, InterfaceType: "Ethernet", IsLocalDevice: true },
    { MACAddress: macAddress, HostName: "Test client 03", IPAddress: "192.168.8.30", Active: true, InterfaceType: "Wireless", Frequency: "5GHz" },
    { MACAddress: "00:00:5E:00:53:05", HostName: "Tablet", IPAddress: "192.168.8.50", Active: true, InterfaceType: "Wireless", Frequency: "5GHz" },
    { MACAddress: "00:00:5E:00:53:04", HostName: "Desk", IPAddress: "192.168.8.40", Active: true, InterfaceType: "Ethernet" },
  ]);
  const start = () => startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token, TRUSTED_PROXIES: "127.0.0.1" },
    { fault: (p, method) => p === "/api/system/HostInfo" && method === "GET" ? { body: hostList } : undefined });

  async function scheduleLab(layer: "wifi" | "firewall") {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token }, {
      lan: true, fault: (p, method) => {
        if (method !== "GET") return;
        if (p === "/api/system/HostInfo") return { body: hostList };
        if (p === "/api/device/information") return { body: "<response><DeviceName>HiLink Lab</DeviceName><SoftwareVersion>1</SoftwareVersion></response>" };
        if (p === "/api/global/module-switch") return { body: "<response><fw_macfilter_enabled>1</fw_macfilter_enabled></response>" };
        return;
      },
    });
    const { monitor, controls, stateStore } = fx.stack;
    const router = fx.cpe.router;
    router.macFilter.enable = "1";
    router.firewall.macFilter = 1;
    const restrict = (side: "wifi" | "firewall") => {
      if (side === "wifi") router.macFilter.ssids[0]!.deny = [[macAddress, "Example"]];
      else router.firewallList.rows = [{ value: macAddress, status: "1" }];
    };
    restrict(layer);
    let at = Date.now();
    const ip = "192.168.8.40";
    const grant = async (before?: () => void) => {
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      const timers = new AccessTimers({
        stateStore, now: () => at, connection: () => ({ key: "a".repeat(64), available: true }),
        prepareSchedule: work => controls.prepareAccessSchedule(work),
        readAccess: () => monitor.refreshAccessControl({ ignoreCooldown: true }),
        readHosts: async () => (await monitor.refreshTopology({ ignoreCooldown: true }))?.hosts ?? null,
        apply(side, change, ctx) {
          before?.();
          return side === "wifi" ? controls.setWifiAccess(change, ctx) : controls.setFirewallMacFilter(change, ctx);
        },
        notify: () => {},
      });
      await timers.change({ action: "create", layer, macAddress, policy: "deny", timing: { kind: "grant", minutes: 1 } }, ip);
      return timers;
    };
    const expire = () => { at += 61_000; };
    return { fx, router, grant, expire, restrict, controls, ip };
  }

  for (const layer of ["wifi", "firewall"] as const) {
    for (const late of ["native", "other"] as const) {
      it(`rechecks a late ${late} restriction inside a ${layer} grant before spending a start`, async () => {
        const { fx, grant, router, restrict } = await scheduleLab(layer);
        try {
          const timers = await grant(() => {
            if (late === "native") router.timeRules.rules.push({ ID: "1", Enable: "1", TimeMode: "0", WeekEnable: "1111111",
              StartTime: "08:00", EndTime: "22:00", names: ["Example"], macs: [macAddress] });
            else restrict(layer === "wifi" ? "firewall" : "wifi");
          });
          assert.equal(timers.list()[0]?.issue, "conflict");
          assert.equal(timers.list()[0]?.applied, false);
          assert.deepEqual(fx.cpe.stats.writes, []);
          assert.deepEqual(fx.stack.stateStore.getState().accessTimers.starts, []);
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const layer of ["wifi", "firewall"] as const) {
    for (const mode of ["allow", "deny"] as const) {
      it(`checks the effect of replacing the opposite ${mode} list during a ${layer} grant`, async () => {
        const { fx, grant, router, expire, controls, ip } = await scheduleLab(layer);
        try {
          const timers = await grant();
          assert.equal(timers.list()[0]?.applied, true);
          const change = (include: boolean) => {
            const entries = (mode === "allow" ? ["00:00:5E:00:53:01", "00:00:5E:00:53:04", "00:00:5E:00:53:05"] : [])
              .concat(include ? [macAddress] : []).map(macAddress => ({ macAddress, name: "Example" }));
            const ctx = { requesterIp: ip, confirm: true };
            return layer === "wifi" ? controls.setFirewallMacFilter({ kind: "mode", mode, entries }, ctx)
              : controls.setWifiAccess({ kind: "mode", mode, entries: entries.filter(e => !["01", "04"].includes(e.macAddress.slice(-2))) }, ctx);
          };
          const before = fx.cpe.stats.writes.length;
          await assert.rejects(change(mode === "deny"), /schedule/i);
          assert.equal(fx.cpe.stats.writes.length, before);
          assert.equal((await change(mode === "allow")).verified, true);
          assert.equal(timers.list()[0]?.applied, true);
          expire();
          await timers.tick();
          assert.deepEqual(timers.list(), []);
          if (layer === "wifi") assert.equal(fx.cpe.isWifiBlocked(macAddress), true);
          else assert.equal(router.firewallList.rows[0]?.value, macAddress);
        } finally { await fx.cleanup(); }
      });
    }
  }

  it("does not activate a stored firewall restriction during a Wi-Fi grant", async () => {
    const { fx, router, grant, controls, restrict } = await scheduleLab("wifi");
    try {
      router.firewall.macFilter = 0;
      restrict("firewall");
      const timers = await grant();
      assert.equal(timers.list()[0]?.applied, true);
      const before = fx.cpe.stats.writes.length;
      await assert.rejects(controls.setSecuritySwitches({ firewall: { macFilterSwitch: true } }), /schedule/i);
      assert.equal(fx.cpe.stats.writes.length, before);
      assert.equal(router.firewall.macFilter, 0);
    } finally { await fx.cleanup(); }
  });

  for (const ending of ["expiry", "cancel"] as const) {
    it(`preserves unrelated Wi-Fi labels during a temporary grant and at ${ending}`, async () => {
      const fx = await start();
      try {
        const { monitor, controls, stateStore } = fx.stack;
        await monitor.identifyDevice();
        await monitor.refreshTelemetry();
        const f = fx.cpe.router.macFilter;
        f.enable = "1";
        f.status = "2";
        const peer = "00:00:5E:00:53:05";
        const label = ending === "expiry" ? "  Extra  spaces " : "Tablet";
        f.ssids[0]!.deny = [[macAddress, "Example"], [peer, label]];
        const deny = f.ssids[0]!.deny;
        let now = new Date(2026, 0, 5, 15).getTime();
        const timers = new AccessTimers({
          stateStore, now: () => now, connection: () => ({ key: "a".repeat(64), available: true }),
          prepareSchedule: work => controls.prepareAccessSchedule(work),
          readAccess: () => monitor.refreshAccessControl({ ignoreCooldown: true }),
          readHosts: async () => (await monitor.refreshTopology({ ignoreCooldown: true }))?.hosts ?? null,
          apply: (_, change, ctx) => controls.setWifiAccess(change, ctx),
          notify: () => {},
        });
        const ip = "192.168.8.40";
        await timers.change({ action: "create", layer: "wifi", macAddress, policy: "deny", timing: { kind: "grant", minutes: 1 } }, ip);
        assert.equal(timers.list()[0]?.applied, true);
        assert.deepEqual(deny, [[peer, label]]);
        deny[0] = [peer, "Updated  label"];
        if (ending === "expiry") {
          now += 60_000;
          await timers.tick();
        } else await timers.change({ action: "cancel", id: timers.list()[0]!.id }, ip);
        assert.deepEqual(deny, [[peer, "Updated  label"], [macAddress, "Example"]]);
        assert.equal(timers.list().length, 0);
        assert.equal(fx.cpe.stats.writes.length, 2);
      } finally { await fx.cleanup(); }
    });
  }

  it("reserves the Wi-Fi restore slot against a manual add and another schedule in either mode", async () => {
    const other = "00:00:5E:00:53:05";
    for (const allow of [false, true]) {
      const fx = await start();
      try {
        const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
        await fx.stack.monitor.identifyDevice();
        await fx.stack.monitor.refreshTelemetry();
        const f = fx.cpe.router.macFilter;
        f.enable = "1";
        f.status = allow ? "1" : "2";
        f.maxEntries = allow ? 2 : 1;
        const list = f.ssids[0]!;
        if (allow) list.allow = [[macAddress, "Example"], ["00:00:5E:00:53:04", "Desk"]];
        else list.deny = [[macAddress, "Example"]];
        const policy = allow ? "allow" : "deny";
        assert.equal((await fx.post(route, { ...body, policy, kind: allow ? "pause" : "grant" }, cookie)).status, 200);
        const job = fx.stack.stateStore.getState().accessTimers.jobs[0]!;
        assert.ok(job.applied);
        const add = { add: [{ macAddress: other, name: "Tablet" }], confirm: true };
        assert.equal((await fx.post("/api/control/wifi-mac-filter", add, cookie)).status, 400);
        const timed = { ...body, policy, macAddress: other, kind: allow ? "grant" : "pause" };
        assert.equal((await fx.post(route, timed, cookie)).status, 400);
        assert.equal(fx.cpe.stats.writes.length, 1);
        assert.equal((await fx.post(route, { action: "cancel", id: job.id, confirm: true }, cookie)).status, 200);
        assert.equal(fx.cpe.stats.writes.length, 2);
        assert.equal(fx.cpe.isWifiBlocked(macAddress), !allow);
        assert.equal(fx.stack.stateStore.getState().accessTimers.jobs.length, 0);
      } finally { await fx.cleanup(); }
    }
  });

  it("reserves the restore slot even for a manual add queued while a weekly change is reading hosts", async () => {
    let entered!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    let changing = false;
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token }, {
      fault: (p, method) => {
        if (p === "/api/system/HostInfo" && method === "GET") {
          if (changing) entered();
          return { body: hostList };
        }
      },
    });
    try {
      const { monitor, controls, stateStore } = fx.stack;
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      const f = fx.cpe.router.macFilter;
      f.enable = "1";
      f.status = "1";
      f.maxEntries = 2;
      f.ssids[0]!.allow = [[macAddress, "Example"], ["00:00:5E:00:53:04", "Desk"]];
      let now = new Date(2026, 0, 5, 21).getTime(); // Monday
      const timers = new AccessTimers({
        stateStore, now: () => now, connection: () => ({ key: "a".repeat(64), available: true }),
        prepareSchedule: work => controls.prepareAccessSchedule(work),
        readAccess: () => monitor.refreshAccessControl({ ignoreCooldown: true }),
        readHosts: async () => (await monitor.refreshTopology({ ignoreCooldown: true }))?.hosts ?? null,
        apply: (_, change, ctx) => {
          changing = true;
          return controls.setWifiAccess(change, ctx);
        },
        notify: () => {},
      });
      await timers.change({ action: "create", layer: "wifi", macAddress, policy: "allow",
        timing: { kind: "bedtime", weekMask: "1000000", startTime: "22:30", endTime: "06:00" } }, "192.168.8.40");
      now = new Date(2026, 0, 5, 22, 30).getTime();
      const start = timers.tick();
      await Promise.race([reading, start]);
      assert.equal(stateStore.getState().accessTimers.jobs[0]?.pending, false);
      assert.equal(fx.cpe.stats.writes.length, 0);
      const edit = controls.setWifiAccess({ kind: "entries", add: [{ macAddress: "00:00:5E:00:53:05", name: "Tablet" }] },
        { requesterIp: "192.168.8.40", confirm: true });
      await Promise.all([start, assert.rejects(edit, /restore scheduled entries/)]);
      assert.equal(fx.cpe.isWifiBlocked(macAddress), true);
      now = new Date(2026, 0, 6, 7).getTime();
      await timers.tick();
      assert.equal(fx.cpe.isWifiBlocked(macAddress), false);
      assert.equal(fx.cpe.stats.writes.length, 2);
    } finally { await fx.cleanup(); }
  });

  it("checks restore slots against the capacity returned inside the second timer's write session", async () => {
    const fx = await start();
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
      const { monitor, stateStore } = fx.stack;
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      const f = fx.cpe.router.macFilter;
      f.enable = "1";
      f.maxEntries = 2;
      f.ssids[0]!.deny = [[macAddress, "Example"]];
      assert.equal((await fx.post(route, { ...body, kind: "grant" }, cookie)).status, 200);
      const read = monitor.refreshTopology.bind(monitor);
      monitor.refreshTopology = async (...args) => {
        monitor.refreshTopology = read;
        f.maxEntries = 1;
        return read(...args);
      };
      const peer = "00:00:5E:00:53:05";
      await fx.post(route, { ...body, macAddress: peer }, cookie);
      assert.equal(fx.cpe.stats.writes.length, 1, "the apparently free row is reserved");
      const jobs = stateStore.getState().accessTimers.jobs;
      assert.equal(jobs.find(j => j.macAddress === peer)?.issue, "conflict");
      const id = jobs.find(j => j.macAddress === macAddress)!.id;
      await fx.post(route, { action: "cancel", id, confirm: true }, cookie);
      assert.equal(fx.cpe.isWifiBlocked(macAddress), true);
    } finally { await fx.cleanup(); }
  });

  it("guards the gap between a schedule's rule read and host read against a manual native rule", async () => {
    const fx = await start();
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
      const { monitor, controls } = fx.stack;
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      fx.cpe.router.macFilter.enable = "1";
      const read = monitor.refreshTopology.bind(monitor);
      const manual = () => controls.manageTimeRule({ kind: "create", rule: {
        macAddress, name: "Example", weekMask: "1000000", startTime: "08:00", endTime: "21:00",
      } }, { requesterIp: null, confirm: true });
      let manualResult = "";
      monitor.refreshTopology = async (...args) => {
        monitor.refreshTopology = read;
        manualResult = await manual().then(() => "posted", () => "busy");
        return read(...args);
      };
      assert.equal((await fx.post(route, body, cookie)).status, 200);
      assert.equal(manualResult, "busy");
      assert.deepEqual(fx.cpe.stats.writes.map(w => w.path), ["/api/wlan/multi-macfilter-settings"]);
      const job = fx.stack.stateStore.getState().accessTimers.jobs[0]!;
      await fx.post(route, { action: "cancel", id: job.id, confirm: true }, cookie);
      assert.equal((await manual()).verified, true, "the preparation guard is released");
    } finally { await fx.cleanup(); }
  });

  it("refuses an access schedule confirmed for a different router even when the device is on both", async () => {
    const fx = await start();
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
      const { monitor, scheduler } = fx.stack;
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      fx.cpe.router.macFilter.enable = "1";
      const ac = await monitor.refreshAccessControl({ ignoreCooldown: true });
      const expectedRouter = ac?.routerRevision;
      assert.ok(expectedRouter);
      await scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: fx.cpe.password, family: "huawei" });
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      assert.equal((await fx.post(route, { ...body, expectedRouter }, cookie)).status, 400);
      assert.equal(fx.stack.stateStore.getState().accessTimers.jobs.length, 0);
      assert.equal(fx.cpe.stats.writes.length, 0);
      const latest = await monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.equal((await fx.post(route, { ...body, expectedRouter: latest?.routerRevision }, cookie)).status, 200);
    } finally { await fx.cleanup(); }
  });

  it("disarms access schedules and clears old devices once when a new model is identified before its first poll", async () => {
    const fx = await start();
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
      const { monitor, scheduler, stateStore } = fx.stack;
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      const original = monitor.getDeviceProbe()!;
      fx.cpe.router.macFilter.enable = "1";
      assert.equal((await fx.post(route, body, cookie)).status, 200);
      assert.ok(monitor.getCachedTopology());
      assert.ok(monitor.getCachedAccessControl());
      monitor.patchCachedAccessControl({ firewallHistory: [{ action: "add", policy: "deny", macAddress, channel: "web",
        actor: "", atIso: new Date().toISOString(), name: "Example" }] });
      const changes: string[] = [];
      scheduler.on("device:changed", () => changes.push(scheduler.device.current!.model));
      const replacement = { ...original, identity: { ...original.identity, model: "Another Lab" } };
      await monitor.recordDeviceProbe(replacement);
      scheduler.noteRouterModel(replacement.identity.model, null);
      assert.deepEqual(changes, ["Another Lab"]);
      assert.equal(monitor.getCachedTopology(), null);
      assert.equal(monitor.getCachedTelemetry(), null);
      assert.equal(monitor.getCachedAccessControl()?.firewallHistory, undefined);
      assert.equal(stateStore.getState().accessTimers.jobs[0]?.issue, "connection");
      scheduler.noteRouterModel(original.identity.model, null);
      scheduler.noteRouterModel(original.identity.model, null);
      await monitor.recordDeviceProbe(original);
      assert.deepEqual(changes, ["Another Lab", original.identity.model]);
      await monitor.refreshTelemetry();
      assert.equal(stateStore.getState().accessTimers.jobs[0]?.issue, "connection");
      assert.equal(fx.cpe.stats.writes.length, 1);
    } finally { await fx.cleanup(); }
  });

  it("allows manual edits on a new router while the old firewall schedule is kept for reference", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token }, {
      lan: true,
      fault: (p, method) => {
        if (method !== "GET") return;
        if (p === "/api/system/HostInfo") return { body: hostList };
        if (p === "/api/device/information") return { body: "<response><DeviceName>HiLink Lab</DeviceName><SoftwareVersion>1</SoftwareVersion></response>" };
        if (p === "/api/global/module-switch") return { body: "<response><fw_macfilter_enabled>1</fw_macfilter_enabled></response>" };
        return;
      },
    });
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
      const { monitor, scheduler, stateStore } = fx.stack;
      fx.cpe.router.firewall.macFilter = 1;
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.equal((await fx.post(route, { ...body, layer: "firewall" }, cookie)).status, 200);
      const old = stateStore.getState().accessTimers.jobs[0]!;
      const command = () => fx.post("/api/control/security", { firewall: { macFilterSwitch: false }, confirm: true }, cookie);
      const mode = () => fx.post("/api/control/firewall-mac-filter", { mode: "deny", entries: [], confirm: true }, cookie);
      assert.equal((await mode()).status, 400);
      assert.equal((await command()).status, 400);
      await scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: fx.cpe.password, family: "huawei" });
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.equal(stateStore.getState().accessTimers.jobs[0]?.issue, "connection");
      assert.equal((await command()).status, 200);
      assert.equal((await mode()).status, 200);
      assert.equal(fx.cpe.router.firewall.macFilter, 0);
      assert.equal(fx.cpe.router.firewallList.rows.length, 0);
      const sent = fx.cpe.stats.writes.length;
      assert.equal((await fx.post(route, { action: "cancel", id: old.id, confirm: true }, cookie)).status, 400);
      assert.equal(fx.cpe.stats.writes.length, sent);
      assert.equal(stateStore.getState().accessTimers.jobs[0]?.issue, "connection");
    } finally { await fx.cleanup(); }
  });

  it("latches a real write opt-out for an applied plan even if re-enabled between sweeps", async () => {
    const { fx } = await scheduleLab("firewall");
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
      const { monitor, scheduler, stateStore } = fx.stack;
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      const device = scheduler.device;
      const model = device.current!.model;
      assert.equal((await fx.post(route, { ...body, layer: "firewall", kind: "grant" }, cookie)).status, 200);
      const job = () => stateStore.getState().accessTimers.jobs[0]!;
      assert.equal(job().applied, true);
      device.setDisabledWrites([{ model, feature: "accessControl" }]);
      device.setDisabledWrites([]);
      assert.equal(job().issue, null);
      device.setDisabledWrites([{ model, feature: "firewallMacFilter" }]);
      device.setDisabledWrites([]);
      for (let i = 0; i < 50 && !job().issue; i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(job().issue, "disabled");
      assert.equal(fx.cpe.stats.writes.length, 1);
    } finally { await fx.cleanup(); }
  });

  it("waits for new telemetry after losing sight of a router, even if identification returns the same model", async () => {
    const fx = await start();
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
      const { monitor, scheduler } = fx.stack;
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      fx.cpe.router.macFilter.enable = "1";
      scheduler.device.forget();
      await monitor.identifyDevice();
      assert.equal(scheduler.device.confirmed, true);
      assert.equal((await fx.post(route, body, cookie)).status, 400, "old telemetry cannot sign a new job");
      assert.equal(fx.cpe.stats.writes.length, 0);
      await monitor.refreshTelemetry();
      assert.equal((await fx.post(route, body, cookie)).status, 200);
      const job = fx.stack.stateStore.getState().accessTimers.jobs[0]!;
      scheduler.device.forget();
      await monitor.identifyDevice();
      const cancel = { action: "cancel", id: job.id, confirm: true };
      await fx.post(route, cancel, cookie);
      assert.equal(fx.cpe.stats.writes.length, 1, "an older observation cannot authorize a recovery either");
      await monitor.refreshTelemetry();
      await fx.post(route, cancel, cookie);
      assert.equal(fx.cpe.stats.writes.length, 2, "models that never supply an IMEI can still restore");
    } finally { await fx.cleanup(); }
  });

  for (const layer of ["wifi", "firewall"] as const) {
    it(`waits for the final ${layer} identity check before restoring a grant and never writes to a replacement`, async () => {
      for (const replaced of [false, true]) {
        let identity = "lab-original";
        const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token }, {
          lan: true,
          fault: (p, method) => {
            if (method !== "GET") return;
            if (p === "/api/system/HostInfo") return { body: hostList };
            if (p === "/api/device/information") return {
              body: `<response><DeviceName>HiLink Lab</DeviceName><SoftwareVersion>1</SoftwareVersion><Imei>${identity}</Imei></response>`,
            };
            if (p === "/api/global/module-switch") return { body: "<response><fw_macfilter_enabled>1</fw_macfilter_enabled></response>" };
            return;
          },
        });
        try {
          const { monitor, controls, stateStore, scheduler } = fx.stack;
          const router = fx.cpe.router;
          router.macFilter.enable = "1";
          router.firewall.macFilter = 1;
          if (layer === "wifi") router.macFilter.ssids[0]!.deny = [[macAddress, "Example"]];
          else router.firewallList.rows = [{ value: macAddress, status: "1" }];
          await monitor.identifyDevice();
          await monitor.refreshTelemetry();
          let now = Date.now();
          const timers = new AccessTimers({
            stateStore, now: () => now, connection: () => ({ key: "a".repeat(64), available: true }),
            prepareSchedule: work => controls.prepareAccessSchedule(work),
            readAccess: () => monitor.refreshAccessControl({ ignoreCooldown: true }),
            readHosts: async () => (await monitor.refreshTopology({ ignoreCooldown: true }))?.hosts ?? null,
            apply: (side, change, ctx) => side === "wifi" ? controls.setWifiAccess(change, ctx) : controls.setFirewallMacFilter(change, ctx),
            notify: () => {},
          });
          scheduler.on("device:changed", () => { void timers.disconnect(); });
          await timers.change({ action: "create", layer, macAddress, policy: "deny", timing: { kind: "grant", minutes: 1 } }, "192.168.8.40");
          assert.equal(timers.list()[0]?.applied, true);
          now += 60_000;
          identity = "";
          await timers.tick();
          assert.equal(timers.list()[0]?.issue, null);
          assert.equal(timers.list()[0]?.pending, false);
          assert.equal(timers.list()[0]?.applied, true);
          assert.equal(fx.cpe.stats.writes.length, 1);
          identity = replaced ? "lab-replacement" : "lab-original";
          now += 60_000;
          await timers.tick();
          now += 60_000;
          await timers.tick();
          await timers.stop();
          assert.equal(fx.cpe.stats.writes.length, replaced ? 1 : 2);
          if (replaced) assert.equal(timers.list()[0]?.issue, "connection");
          else assert.equal(timers.list().length, 0);
        } finally { await fx.cleanup(); }
      }
    });
  }

  for (const gap of ["model only", "new identifier only", "neither"] as const) {
    for (const action of ["cancel", "manual"] as const) {
      it(`suspends a ${action} access write after an incomplete failed poll (${gap})`, async () => {
        let partial = false;
        const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token }, {
          fault: (p, method) => {
            if (method !== "GET") return;
            if (p === "/api/system/HostInfo") return { body: hostList };
            if (p === "/api/device/signal" && partial) return { cpeError: "100003" };
            if (p === "/api/device/basic_information" && partial) return { body: "<response/>" };
            if (p === "/api/device/information") {
              const model = !partial || gap === "model only" ? "<DeviceName>H168-383</DeviceName><SoftwareVersion>4.4.0.1</SoftwareVersion>" : "";
              const imei = !partial ? "lab-original" : gap === "new identifier only" ? "lab-replacement" : "";
              return { body: `<response>${model}<Imei>${imei}</Imei></response>` };
            }
            return;
          },
        });
        try {
          const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
          const { monitor, stateStore, controls } = fx.stack;
          await monitor.identifyDevice();
          assert.ok(await monitor.refreshTelemetry());
          fx.cpe.router.macFilter.enable = "1";
          const expectedRouter = (await monitor.refreshAccessControl({ ignoreCooldown: true }))?.routerRevision;
          assert.ok(expectedRouter);
          if (action === "cancel") assert.equal((await fx.post(route, body, cookie)).status, 200);
          const first = stateStore.getState().accessTimers.jobs[0];
          const count = fx.cpe.stats.writes.length;
          partial = true;
          await monitor.refreshTelemetry({ ignoreCooldown: true }).catch(() => null);
          if (action === "manual") {
            await assert.rejects(controls.setWifiAccess({ kind: "block", macAddress, name: "Study" }, { expectedRouter, requesterIp: null, confirm: true }));
          } else {
            assert.ok(first);
            await fx.post(route, { action: "cancel", id: first.id, confirm: true }, cookie);
            assert.equal(stateStore.getState().accessTimers.jobs.length, 1);
          }
          assert.equal(fx.cpe.stats.writes.length, count);
          partial = false;
          assert.ok(await monitor.refreshTelemetry({ ignoreCooldown: true }));
          if (action === "cancel" && gap !== "new identifier only") {
            await fx.post(route, { action: "cancel", id: first!.id, confirm: true }, cookie);
            assert.equal(fx.cpe.stats.writes.length, count + 1);
          }
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const source of ["full poll", "identification", "failed poll", "always known", "always anonymous", "interrupted replacement", "replacement identification", "replacement poll"] as const) {
    for (const task of ["name", "cancel"] as const) {
      it(`preserves a stronger access identity across a restart during an identifier gap (${source}, ${task})`, async () => {
        let identity = source === "always known" ? "test-radio-A" : "";
        let replacement = false;
        let partial = false;
        const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token }, {
          fault: (p, method) => {
            if (method !== "GET") return;
            if (p === "/api/system/HostInfo") return { body: hostList };
            if (p === "/api/device/signal" && partial) return { cpeError: "100003" };
            if (replacement && p === "/api/device/basic_information") return { body: "<response/>" };
            if (replacement && p === "/api/device/information") return { body: "<response><Imei>test-radio-B</Imei></response>" };
            if (p === "/api/device/information") return {
              body: `<response><DeviceName>H168-383</DeviceName><SoftwareVersion>4.4.0.1</SoftwareVersion><Imei>${identity}</Imei></response>`,
            };
            return;
          },
        });
        let restart: FengSuiRuntimeStack | undefined;
        try {
          const { scheduler, monitor, stateStore } = fx.stack;
          await monitor.identifyDevice();
          assert.ok(await monitor.refreshTelemetry({ ignoreCooldown: true }));
          const scope = scheduler.nicknameScope;
          assert.ok(scope);
          await stateStore.saveNicknames([{ router: scope, mac: macAddress, name: "Study" }]);
          if (task === "cancel") {
            fx.cpe.router.macFilter.enable = "1";
            fx.cpe.router.macFilter.ssids[0]!.deny = [[macAddress, "Example"]];
            const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
            // A confirmed change of model permanently disarms old jobs.
            // Verify that a new grant is possible when the old model returns.
            if (!source.includes("replacement")) assert.equal((await fx.post(route, { ...body, kind: "grant" }, cookie)).status, 200);
          }
          const anonymous = source === "always anonymous" || source.includes("replacement");
          if (source.includes("replacement")) {
            replacement = true;
            partial = source === "interrupted replacement";
            if (source === "replacement identification") await monitor.identifyDevice();
            else await monitor.refreshTelemetry({ ignoreCooldown: true }).catch(() => null);
            assert.equal(scheduler.nicknameScope, null);
            scheduler.noteRouterModel("Other lab", "1.0", "test-radio-B");
            partial = replacement = false;
            assert.ok(await monitor.refreshTelemetry({ ignoreCooldown: true }));
          } else if (!anonymous) {
            identity = "test-radio-A";
            partial = source === "failed poll";
            if (source === "identification") assert.ok(await monitor.identifyDevice());
            else await monitor.refreshTelemetry({ ignoreCooldown: true }).catch(() => null);
            partial = false;
            identity = "";
            assert.ok(await monitor.refreshTelemetry({ ignoreCooldown: true }));
            assert.equal(scheduler.nicknameScope, null);
          }
          await stateStore.flushAsync();
          await fx.stack.close();
          const envPath = fx.envPath;
          restart = createFengSuiRuntime({ config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl: fx.cpe.fetchImpl, log: () => undefined });
          await restart.monitor.identifyDevice();
          assert.ok(await restart.monitor.refreshTelemetry({ ignoreCooldown: true }));
          if (task === "cancel") {
            const bound = await restart.httpServer.listen();
            const origin = `http://${bound.host}:${bound.port}`;
            const post = (url: string, value: unknown, cookie = "") => fetch(origin + url, {
              method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: origin, ...(cookie ? { Cookie: cookie } : {}) },
              body: JSON.stringify(asSent("POST", url, value)),
            });
            const auth = await post("/api/auth/login", { password: token });
            assert.equal(auth.status, 200);
            const cookie = fx.cookieOf(auth);
            if (source.includes("replacement")) assert.equal((await post(route, { ...body, kind: "grant" }, cookie)).status, 200);
            const job = restart.stateStore.getState().accessTimers.jobs[0]!;
            const count = fx.cpe.stats.writes.length;
            await post(route, { action: "cancel", id: job.id, confirm: true }, cookie);
            assert.equal(fx.cpe.stats.writes.length, count + Number(anonymous));
            assert.equal(restart.stateStore.getState().accessTimers.jobs.length, anonymous ? 0 : 1);
          } else {
            const snapshot = await restart.monitor.refreshTopology({ ignoreCooldown: true });
            const row = snapshot?.hosts.find(h => h.macAddress === macAddress);
            assert.ok(row);
            assert.equal(row.displayName, anonymous ? "Study" : "Test client 03");
            assert.equal(!!row.nickname, anonymous);
          }
          assert.equal(restart.scheduler.nicknameScope, anonymous ? scope : null);
          if (!anonymous) {
            identity = "test-radio-A";
            assert.ok(await restart.monitor.refreshTelemetry({ ignoreCooldown: true }));
            const row = (await restart.monitor.refreshTopology({ ignoreCooldown: true }))?.hosts.find(h => h.macAddress === macAddress);
            assert.ok(row);
            if (source === "always known") assert.equal(row.displayName, "Study");
            else assert.equal(row.nickname?.needsBinding, true);
          }
        } finally { await restart?.close(); await fx.cleanup(); }
      });
    }
  }

  for (const stage of ["core unavailable", "carrier error", "complete"] as const) {
    for (const scenario of ["same label", "same model", "different model", "unchanged"] as const) {
      it(`consumes the identity before a late poll exit (${stage}, ${scenario})`, async () => {
        let late = false;
        let polling = false;
        let failure = false;
        const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token }, {
          fault: (p, method) => {
            if (method !== "GET") return;
            if (p === "/api/system/HostInfo") return { body: hostList };
            if (p === "/api/device/information") {
              const model = late && scenario === "different model" ? "Other lab" : "HiLink Lab";
              const modem = late && scenario !== "unchanged" ? "test-radio-B" : "test-radio-A";
              return { body: `<response><DeviceName>${model}</DeviceName><SoftwareVersion>4.4.0.1</SoftwareVersion><Imei>${modem}</Imei></response>` };
            }
            if (!polling) return;
            // The login status check precedes the poll and still succeeds.
            if (p === "/api/monitoring/status" && !failure) return;
            if (stage === "core unavailable" && ["/api/device/signal", "/api/monitoring/status", "/api/monitoring/traffic-statistics", "/api/monitoring/month_statistics"].includes(p)) {
              failure = true;
              return { cpeError: "100002" };
            }
            if (stage === "carrier error") {
              if (p === "/api/device/seccellinfo") return { body: "<response/>" };
              if (p === "/api/net/ca-scell-info") {
                failure = true;
                return { httpStatus: 404 };
              }
            }
            return;
          },
        });
        try {
          const { scheduler, stateStore, monitor } = fx.stack;
          await monitor.identifyDevice();
          assert.ok(await monitor.refreshTelemetry({ ignoreCooldown: true }));
          const scope = scheduler.nicknameScope;
          assert.ok(scope);
          fx.cpe.router.macFilter.enable = "1";
          const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
          assert.equal((await fx.post(route, body, cookie)).status, 200);
          const writes = fx.cpe.stats.writes.length;
          const name = scenario === "same label" ? "Test client 03" : "Study";
          await stateStore.saveNicknames([{ router: scope, mac: macAddress, name }]);
          late = polling = true;
          const snap = await monitor.refreshTelemetry({ ignoreCooldown: true }).catch(() => null);
          assert.equal(failure, stage !== "complete");
          assert.equal(!!snap, stage === "complete");
          polling = false;
          const row = (await monitor.refreshTopology({ ignoreCooldown: true }))?.hosts.find(h => h.macAddress === macAddress);
          assert.ok(row);
          const same = scenario === "unchanged";
          assert.equal(row.displayName, same ? "Study" : "Test client 03");
          assert.equal(scheduler.nicknameScope === scope, same);
          assert.equal(stateStore.getState().localNicknames.length, 1);
          late = false;
          assert.ok(await monitor.refreshTelemetry({ ignoreCooldown: true }));
          assert.equal(scheduler.nicknameScope, scope);
          const job = stateStore.getState().accessTimers.jobs[0]!;
          await fx.post(route, { action: "cancel", id: job.id, confirm: true }, cookie);
          assert.equal(fx.cpe.stats.writes.length, writes + Number(same));
          assert.equal(stateStore.getState().accessTimers.jobs.length, same ? 0 : 1);
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const source of ["failed poll", "identification", "write preflight"] as const) {
    for (const task of ["draft", "cancel", "plan"] as const) {
      it(`retires the anonymous access binding before a ${task} when the first identifier comes from ${source}`, async () => {
        let late = false;
        const model = source === "write preflight" ? "HiLink Lab" : "H168-383";
        const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token }, {
          fault: (p, method) => {
            if (method !== "GET") return;
            if (p === "/api/system/HostInfo") return { body: hostList };
            if (p === "/api/device/signal" && late && source === "failed poll") return { cpeError: "100003" };
            if (p === "/api/device/information") return {
              body: `<response><DeviceName>${model}</DeviceName><SoftwareVersion>4.4.0.1</SoftwareVersion><Imei>${late ? "lab-first" : ""}</Imei></response>`,
            };
            return;
          },
        });
        try {
          const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
          const { monitor, stateStore, controls, scheduler } = fx.stack;
          await monitor.identifyDevice();
          assert.ok(await monitor.refreshTelemetry());
          fx.cpe.router.macFilter.enable = "1";
          const expectedRouter = (await monitor.refreshAccessControl({ ignoreCooldown: true }))?.routerRevision;
          assert.ok(expectedRouter);
          assert.equal(monitor.getCachedTelemetry()?.device.imei, "");
          if (task === "cancel") assert.equal((await fx.post(route, body, cookie)).status, 200);
          const first = stateStore.getState().accessTimers.jobs[0];
          const count = fx.cpe.stats.writes.length;
          late = true;
          if (source === "failed poll") await monitor.refreshTelemetry({ ignoreCooldown: true }).catch(() => null);
          if (source === "identification") assert.ok(await monitor.identifyDevice());
          if (task === "draft") {
            await assert.rejects(controls.setWifiAccess({ kind: "block", macAddress, name: "Study" }, { expectedRouter, requesterIp: null, confirm: true }));
          } else if (task === "cancel") {
            assert.ok(first);
            await fx.post(route, { action: "cancel", id: first.id, confirm: true }, cookie);
          } else {
            await fx.post(route, { ...body, minutes: 1 }, cookie);
          }
          assert.equal(fx.cpe.stats.writes.length, count);
          assert.notEqual(scheduler.nicknameScope, scheduler.routerKey(model));
          // A successful full poll can bind the next schedule to the new key.
          late = false;
          if (source !== "failed poll" && task === "draft") {
            late = true;
            assert.ok(await monitor.refreshTelemetry({ ignoreCooldown: true }));
            assert.equal((await fx.post(route, body, cookie)).status, 200);
            assert.equal(stateStore.getState().accessTimers.jobs[0]?.connection, scheduler.routerKey(model, "lab-first"));
          }
        } finally { await fx.cleanup(); }
      });
    }
  }

  for (const sighting of ["identified", "partial"] as const) {
    it(`uses the ${sighting} identity from the gate's in-session model check before another local edit`, async () => {
      let latest = false;
      const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token }, {
        fault: (p, method) => {
          if (method !== "GET") return;
          if (p === "/api/system/HostInfo") return { body: hostList };
          if (p === "/api/device/basic_information") return { body: "<response/>" };
          if (p === "/api/device/information") {
            const model = latest && sighting === "partial" ? "" : "<DeviceName>H168-383</DeviceName>";
            return { body: `<response>${model}<Imei>${latest ? "test-radio-B" : "test-radio-A"}</Imei></response>` };
          }
          return;
        },
      });
      try {
        const { monitor, controls, scheduler } = fx.stack;
        await monitor.identifyDevice();
        assert.ok(await monitor.refreshTelemetry());
        fx.cpe.router.macFilter.enable = "1";
        const expectedRouter = (await monitor.refreshAccessControl({ ignoreCooldown: true }))?.routerRevision;
        assert.ok(expectedRouter);
        const count = fx.cpe.stats.writes.length;
        scheduler.device.forget();
        latest = true;
        await assert.rejects(controls.setWifiAccess({ kind: "block", macAddress, name: "Study" }, { expectedRouter, requesterIp: null, confirm: true }));
        assert.equal(fx.cpe.stats.writes.length, count);
        assert.equal(scheduler.nicknameScope, sighting === "identified" ? scheduler.routerKey("H168-383", "test-radio-B") : null);
        if (sighting === "partial") assert.equal(scheduler.accessObservation, null);
      } finally { await fx.cleanup(); }
    });
  }

  it("defers on a missing router identifier and disarms on a different one at the same address", async () => {
    for (const replaced of [false, true]) {
      let identity = "lab-original";
      const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token }, {
        fault: (p, method) => {
          if (method !== "GET") return;
          if (p === "/api/system/HostInfo") return { body: hostList };
          if (p === "/api/device/information") return {
            body: `<response><DeviceName>H168-383</DeviceName><SoftwareVersion>4.4.0.1</SoftwareVersion><Imei>${identity}</Imei></response>`,
          };
          return;
        },
      });
      try {
        const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
        const { monitor, stateStore } = fx.stack;
        await monitor.identifyDevice();
        await monitor.refreshTelemetry();
        fx.cpe.router.macFilter.enable = "1";
        assert.equal((await fx.post(route, body, cookie)).status, 200);
        const first = () => stateStore.getState().accessTimers.jobs[0];
        const cancel = { action: "cancel", id: first()!.id, confirm: true };
        identity = "";
        await monitor.refreshTelemetry();
        await fx.post(route, cancel, cookie);
        assert.equal(first()?.issue, null, "temporarily unavailable is not a replacement");
        assert.equal(fx.cpe.stats.writes.length, 1);
        assert.ok(monitor.getCachedAccessControl());
        assert.ok(monitor.getCachedTopology());
        identity = replaced ? "lab-replacement" : "lab-original";
        await monitor.refreshTelemetry();
        assert.equal(!!monitor.getCachedTopology(), !replaced);
        assert.equal(!!monitor.getCachedAccessControl(), !replaced);
        await fx.post(route, cancel, cookie);
        assert.equal(fx.cpe.stats.writes.length, replaced ? 1 : 2);
        if (replaced) assert.equal(first()?.issue, "connection");
        else assert.equal(first(), undefined);
      } finally { await fx.cleanup(); }
    }
  });

  it("only lets the signed-in console schedule, uses existing audited operations and protects the initiating device", async () => {
    const fx = await start();
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
      const list = async () => (await (await fx.get(route, { cookie })).json()) as { jobs: import("../src/access-timer-state.ts").AccessTimerView[] };
      assert.equal((await fx.get(route, { token })).status, 403);
      assert.equal((await fetch(fx.base + route, { method: "POST", headers: { Authorization: "Bearer " + token,
        "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify(body) })).status, 403);
      assert.deepEqual((await list()).jobs, []);
      assert.equal((await fx.post(route, { ...body, confirm: false }, cookie)).status, 400);
      assert.equal((await fx.post(route, { ...body, requesterIp: "192.168.8.14" }, cookie)).status, 400);
      assert.deepEqual(fx.cpe.stats.requests, []);
      await fx.stack.monitor.identifyDevice();
      await fx.stack.monitor.refreshTelemetry();
      const request = async (ip: string) => {
        const headers = { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", "X-Forwarded-For": ip, Origin: fx.base };
        const web = fx.cookieOf(await fetch(fx.base + "/api/auth/login", { method: "POST", headers, body: JSON.stringify({ password: token }) }));
        return fetch(fx.base + route, { method: "POST", headers: { ...headers, Cookie: web }, body: JSON.stringify(body) });
      };
      assert.equal((await request("192.168.8.40")).status, 400, "never enable a dormant list");
      fx.cpe.router.macFilter.enable = "1";
      assert.equal((await request("192.168.8.30")).status, 400, "the current browser");
      assert.equal((await fx.post(route, { ...body, layer: "firewall" }, cookie)).status, 400, "an unverified feature on a verified model");
      assert.equal((await fx.post(route, { ...body, kind: "online", weekMask: "1111111", startTime: "08:00", endTime: "22:00", minutes: undefined }, cookie)).status, 400, "use native time rules");
      assert.equal(fx.cpe.stats.writes.length, 0);
      assert.equal((await request("192.168.8.40")).status, 200);
      const { jobs } = await list();
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]!.applied, true);
      assert.doesNotMatch(JSON.stringify(jobs), /requesterIp|192\.168|connection|entryName/);
      assert.equal(fx.cpe.isWifiBlocked(macAddress), true);
      const manual = await fx.post("/api/control/wifi-access", { action: "unblock", macAddress }, cookie);
      assert.equal(manual.status, 400, "a manual edit cannot race a scheduled end");
      await assert.rejects(fx.stack.controls.manageTimeRule({ kind: "create", rule: {
        macAddress, name: "", weekMask: "1111111", startTime: "08:00", endTime: "20:00",
      } }, { requesterIp: null, confirm: true }));
      assert.equal((await fx.post(route, { action: "cancel", id: jobs[0]!.id, confirm: true }, cookie)).status, 200);
      assert.deepEqual((await list()).jobs, []);
      assert.equal(fx.cpe.isWifiBlocked(macAddress), false);
      assert.deepEqual(fx.cpe.stats.writes.map(w => w.path), Array(2).fill("/api/wlan/multi-macfilter-settings"));
      const events = fx.stack.audit.list().filter(e => e.action.startsWith("access-schedule.") || e.action === "set_wifi_access");
      assert.ok(events.some(e => e.action === "access-schedule.create" && e.channel === "web" && e.outcome === "applied"));
      assert.ok(events.some(e => e.action === "access-schedule.cancel" && e.channel === "web"));
      assert.equal(events.filter(e => e.action === "set_wifi_access" && e.channel === "system").length, 2);
      assert.doesNotMatch(JSON.stringify(events), /Test client 03|00:00:5E:00:53:03|192\.168\.8\.40/);
    } finally { await fx.cleanup(); }
  });

  it("keeps an ambiguous change visible, warns once and lets the owner leave the router as it is", async () => {
    const fx = await start();
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
      await fx.stack.monitor.identifyDevice();
      await fx.stack.monitor.refreshTelemetry();
      fx.cpe.router.macFilter.enable = "1";
      assert.equal((await fx.post(route, body, cookie)).status, 200);
      fx.cpe.router.macFilter.enable = "0";
      const job = fx.stack.stateStore.getState().accessTimers.jobs[0]!;
      const end = { action: "cancel", id: job.id, confirm: true };
      const result = await fx.post(route, end, cookie);
      assert.equal(result.status, 200);
      assert.equal(((await result.json()) as { jobs: { issue: string }[] }).jobs[0]?.issue, "conflict");
      assert.ok(fx.stack.scheduler.getRecentAlerts().some(a => a.code === "ACCESS_SCHEDULE_PAUSED"));
      assert.equal((await fx.post(route, { ...end, action: "forget" }, cookie)).status, 200);
      assert.equal(fx.stack.stateStore.getState().accessTimers.jobs.length, 0);
      assert.equal(fx.cpe.stats.writes.length, 1);
    } finally { await fx.cleanup(); }
  });
});

describe("year reports in the console, REST and MCP", () => {
  const write = "/api/console/year-reports", read = "/api/year-reports";
  const token = "legacy_full_token";
  it("reads a calendar year from local history without creating, changing or deleting reports", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token });
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
      const list = async (q: string) => {
        const res = await fx.get(read + q, { cookie });
        assert.equal(res.status, 200);
        return (await res.json()) as YearReportResponse;
      };
      const now = new Date();
      const year = now.getFullYear();
      const previous = await list("?year=" + String(year - 1));
      assert.equal(previous.report?.through, `${year - 1}-12-31`);
      assert.equal(previous.calendar?.currentYear, year);
      assert.equal((await list("?year=auto")).report?.year, now.getMonth() === 0 ? year - 1 : year);
      fx.stack.timeseries.journal.event("received", now.getTime(), 4);
      const current = await list("?year=" + String(year));
      assert.equal(current.report?.through, calendarDate(now));
      assert.equal(current.report?.messages?.received, 4);
      fx.stack.timeseries.journal.event("received", now.getTime(), 3);
      assert.equal((await list("?year=" + String(year))).report?.messages?.received, 7);
      assert.equal(current.report?.messages?.received, 4);
      for (const q of ["?year=", "?year=next", "?year=025", "?year=0", "?year=20.5", "?year=02025",
        "?year=" + String(year + 1), "?year=auto&id=" + "a".repeat(32), "?year=auto&date=bad", "?year=" + year + "&date=2001-03-01"]) {
        assert.equal((await fx.get(read + q, { cookie })).status, 400, q);
      }
      assert.deepEqual((await list("")).reports, []);
      assert.deepEqual(fx.stack.audit.list().filter(row => row.action.startsWith("year-report.")), []);
      assert.deepEqual(fx.cpe.stats.requests, []);
    } finally { await fx.cleanup(); }
  });

  it("accepts a confirmed numeric report year only on creation and keeps the selected calendar year", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token });
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
      const year = new Date().getFullYear() - 1;
      const create = { action: "create", confirm: true, year };
      for (const patch of [{ year: String(year) }, { year: null }, { year: false }, { year: year - 1 },
        { year: year + 2 }, { year: year + 0.1 }, { id: "fake" }, { confirm: false }]) {
        assert.equal((await fx.post(write, { ...create, ...patch }, cookie)).status, 400);
      }
      const res = await fx.post(write, create, cookie);
      assert.equal(res.status, 200);
      const { saved } = await res.json() as { saved: { id: string; year: number } };
      assert.equal(saved.year, year);
      assert.equal((await fx.post(write, { ...create, action: "delete", id: saved.id }, cookie)).status, 400);
      const result = await (await fx.get(read + "?id=" + saved.id, { cookie })).json() as YearReportResponse;
      assert.equal(result.report?.through, `${year}-12-31`);
      assert.equal(result.reports.length, 1);
      assert.deepEqual(fx.cpe.stats.requests, []);
    } finally { await fx.cleanup(); }
  });

  for (const redact of [true, false]) it(`saves and deletes only in the console, reads frozen snapshots without a router session and respects redaction (${redact})`, async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: token, REDACT_SENSITIVE_IN_API: String(redact) });
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: token }));
      const { timeseries: ring } = fx.stack;
      const now = new Date();
      const at = now.getTime();
      const date = calendarDate(now);
      const common = { date, first: at, last: at, traffic: { bytes: 42, up: 22, down: 20, resets: 0, measuredMs: 2000 } };
      ring.journal.restore({
        usageDay: [{ ...common, epochMs: dayStart(now), hour: 0,
          clients: [{ mac: "02:00:5E:10:00:01", name: "Example printer", medium: "wired", first: at, last: at, onlineMs: 5000 }],
          cells: { combinations: [{ key: "B1@300#211", samples: 1, ms: 5000 }], neighbors: [], switches: 0 } }],
        usageHour: [{ ...common, epochMs: hourStart(now), hour: now.getHours() }],
      }, ring.policy, at);
      const list = async (q = "") => (await (await fx.get(read + q, { cookie })).json()) as YearReportResponse;
      assert.deepEqual((await list()).reports, []);
      const create = { action: "create", confirm: true };
      const bearer = await fetch(fx.base + write, { method: "POST", headers: { Authorization: "Bearer " + token,
        "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify(create) });
      assert.equal(bearer.status, 403);
      for (const req of [{ action: "create" }, { ...create, confirm: false }, { ...create, id: "fake" }, { ...create, action: "save" }]) {
        assert.equal((await fx.post(write, req, cookie)).status, 400);
      }
      const result = await fx.post(write, create, cookie);
      assert.equal(result.status, 200);
      const { id } = ((await result.json()) as { saved: { id: string } }).saved;
      assert.equal((await list()).reports.length, 1);
      const selected = "?id=" + id;
      const web = await list(selected);
      assert.equal(web.report?.traffic?.days[0]?.hours[0]?.bytes, 42);
      assert.equal(web.report?.devices?.top[0]?.name, "Example printer");
      assert.equal(web.report?.cells?.top[0]?.key, "B1@300#211");
      assert.equal(web.detail, "full");
      const api = (await (await fx.get(read + selected, { token })).json()) as YearReportResponse;
      assert.equal(api.report?.devices?.top[0]?.name, redact ? "<REDACTED>" : "Example printer");
      assert.equal(api.report?.cells?.top[0]?.key, redact ? "<REDACTED>" : "B1@300#211");
      assert.doesNotMatch(JSON.stringify(api), /02:00:5E/);
      const call = async (args: object) => {
        const response = await fx.stack.mcpServer.handleHttpMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "get_year_report", arguments: args } }), {}, { permissions: [], redact });
        return (response.body as { result: { structuredContent: YearReportResponse & { untrustedDataNotice?: string } } }).result.structuredContent;
      };
      assert.equal((await call({})).reports.length, 1);
      const short = await call({ id });
      assert.equal(short.detail, "summary");
      assert.deepEqual(short.report?.traffic?.days, []);
      const answer = await call({ id, date });
      assert.match(answer.untrustedDataNotice ?? "", /untrusted/);
      assert.equal(answer.detail, "day");
      assert.equal(answer.report?.devices?.top[0]?.name, api.report?.devices?.top[0]?.name);
      assert.equal(answer.report?.cells?.top[0]?.key, api.report?.cells?.top[0]?.key);
      assert.equal(answer.report?.traffic?.days[0]?.hours[0]?.bytes, 42);
      const byYear = await call({ year: String(now.getFullYear()), date });
      assert.equal(byYear.detail, "day");
      assert.equal(byYear.report?.traffic?.days[0]?.hours[0]?.bytes, 42);
      assert.equal(byYear.report?.devices?.top[0]?.name, api.report?.devices?.top[0]?.name);
      assert.equal(byYear.report?.cells?.top[0]?.key, api.report?.cells?.top[0]?.key);
      assert.deepEqual((await call({ year: "auto" })).report?.traffic?.days ?? [], []);
      assert.equal((await list(selected)).report?.devices?.top[0]?.name, "Example printer");
      for (const q of ["?id=bad", "?action=create", "?date=2026-03-04", selected + "&date=2026-02-31", selected + "&date=2000-12-01",
        "?id=" + "a".repeat(32)]) assert.equal((await fx.get(read + q, { cookie })).status, 400, q);
      const remove = { action: "delete", id, confirm: true };
      assert.equal((await fx.post(write, { ...remove, confirm: false }, cookie)).status, 400);
      assert.equal((await fx.post(write, remove, cookie)).status, 200);
      assert.equal((await fx.post(write, remove, cookie)).status, 400);
      assert.deepEqual((await list()).reports, []);
      const audit = fx.stack.audit.list().filter(row => row.action.startsWith("year-report."));
      assert.deepEqual(audit.map(r => r.action), ["year-report.delete", "year-report.create"]);
      assert.doesNotMatch(JSON.stringify(audit), /Example printer|B1@300|02:00:5E/);
      assert.deepEqual(fx.cpe.stats.requests, []);
    } finally { await fx.cleanup(); }
  });
});

describe("history settings from the console", () => {
  const route = "/api/console/history";

  it("reports the initial seed, previews every reduction without changing it and requires a separate, matching confirmation", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token", HISTORY_RETENTION_HOURS: "96" });
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: "legacy_full_token" }));
      const ring = fx.stack.timeseries;
      const now = Date.now();
      for (const age of [2 * DAY, 10 * HOUR, 5000]) {
        ring.push({ tsMs: now - age, downloadBps: 500, uploadBps: 100, lteRsrpDbm: -70, lteSinrDb: 20, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: 30 });
        ring.journal.event("received", now - age);
      }
      const current = async () => ((await (await fx.get("/api/console", { cookie })).json()) as ConsoleSettingsResponse).history!;
      const before = await current();
      assert.equal(before.policy.minuteHours, 96);
      assert.equal(before.demo, false);
      assert.equal(before.counts.minute, 3);
      const policy = historyPreset("compact");
      policy.categories.messages = false;
      const input = { policy, original: before.policy, forget: ["messages"] };
      const save = { ...input, confirm: true };
      const preview = await fx.post(route, { ...input, preview: true }, cookie);
      assert.equal(preview.status, 200);
      const plan = (await preview.json()) as HistoryReview;
      assert.equal(plan.removal.curves.minute, 1);
      assert.equal(plan.removal.curves.fine, 0);
      assert.equal(plan.removal.categories.messages, ring.journal.hours(now).length + ring.journal.days(now).length);
      assert.ok(plan.reviewId);
      assert.equal((await fx.post(route, save, cookie)).status, 400);
      assert.equal((await fx.post(route, { ...save, confirmRemoval: true }, cookie)).status, 400);
      assert.equal((await fx.post(route, { ...save, reviewId: plan.reviewId }, cookie)).status, 400);
      const confirmed = { ...save, confirmRemoval: true, reviewId: plan.reviewId };
      assert.equal((await fx.post(route, { ...confirmed, forget: [] }, cookie)).status, 400);
      assert.equal((await fx.post(route, { ...confirmed, policy: { ...policy, minuteHours: 2 } }, cookie)).status, 400);
      const other = fx.cookieOf(await fx.post("/api/auth/login", { password: "legacy_full_token" }));
      assert.equal((await fx.post(route, confirmed, other)).status, 400, "preview belongs to the first session");
      assert.deepEqual((await current()).policy, before.policy);
      assert.equal(ring.journal.days(now).reduce((n,r) => n + (r.messages?.received ?? 0), 0), 3);
      const applied = await fx.post(route, confirmed, cookie);
      assert.equal(applied.status, 200);
      assert.equal((await current()).counts.minute, 2);
      assert.deepEqual((await current()).policy, policy);
      assert.ok(!ring.journal.days(now).some(row => row.messages));
      assert.ok(fx.stack.audit.list().some(r => r.action === "settings.history" && r.outcome === "applied"));
      assert.equal((await fx.post(route, confirmed, cookie)).status, 400);
      assert.deepEqual(fx.cpe.stats.requests, []);
    } finally { await fx.cleanup(); }
  });

  it("audits an applied history edit and warns about pending cleanup if a retired file is busy", async t => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token" });
    try {
      await fx.stack.start();
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: "legacy_full_token" }));
      fx.stack.timeseries.journal.event("received", Date.now());
      await fx.stack.monitor.flushTimeseries();
      const original = fx.stack.timeseries.policy;
      const policy = historyPreset("compact");
      policy.categories.messages = false;
      const input = { policy, original, forget: ["messages"] };
      const preview = await fx.post(route, { ...input, preview: true }, cookie);
      const plan = (await preview.json()) as HistoryReview;
      const remove = fs.rmSync;
      let busy = false;
      const rm = t.mock.method(fs, "rmSync", (file: string, opts: fs.RmOptions) => {
        if (!busy && file.startsWith(fx.stack.config.timeseriesFile + ".part-")) {
          busy = true;
          throw Object.assign(new Error("locked"), { code: "EBUSY" });
        }
        remove(file, opts);
      });
      const saved = await fx.post(route, { ...input, confirm: true, confirmRemoval: true, reviewId: plan.reviewId }, cookie);
      rm.mock.restore();
      assert.equal(busy, true);
      assert.equal(saved.status, 200);
      assert.deepEqual(fx.stack.timeseries.policy, policy);
      assert.ok(fx.stack.audit.list().some(r => r.action === "settings.history" && r.outcome === "applied"));
      assert.ok(fx.logs.some(line => /cleanup/i.test(line) && !line.includes(".part-")));
      assert.ok(fx.stack.scheduler.stateStore.getState().recentAlerts.some(a => a.code === "HISTORY_CLEANUP_PENDING"));
    } finally { await fx.cleanup(); }
  });

  it("keeps history private, validates all limits and flags, and lets a longer duration preserve disabled categories", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token" });
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: "legacy_full_token" }));
      const original = fx.stack.timeseries.policy;
      const policy = historyPreset("detailed");
      policy.categories.devices = false;
      const input = { policy, original, forget: [], confirm: true };
      const bearer = await fetch(`${fx.base}${route}`, { method: "POST",
        headers: { Authorization: "Bearer legacy_full_token", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify(input) });
      assert.equal(bearer.status, 403);
      for (const bad of [null, {}, { ...input, confirm: false }, { ...input, forget: ["cells"] }, { ...input, forget: ["unknown"] },
        { ...input, policy: { ...policy, dayYears: 500 } }, { ...input, policy: { ...policy, categories: { ...policy.categories, devices: 1 } } },
        { ...input, forget: ["devices", "devices"] }, { ...input, other: 1 }]) {
        assert.equal((await fx.post(route, bad, cookie)).status, 400);
      }
      assert.equal((await fx.post(route, input, cookie)).status, 200);
      assert.deepEqual(fx.stack.timeseries.policy, policy);
      assert.equal((await fx.post(route, input, cookie)).status, 400, "old tab");
      assert.deepEqual(fx.cpe.stats.requests, []);
    } finally { await fx.cleanup(); }
  });
});

describe("behaviour settings from the console", () => {
  it("sets AI switches, self-healing, alerts and SMS behaviour over .env from a console session only, and keeps them", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token", MCP_ALLOW_MUTATIONS: "true", LOCK_ROLLBACK_AFTER_MIN: "10" });
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: "legacy_full_token" }));
      let summary = (await (await fx.get("/api/console", { cookie })).json()) as ConsoleSettingsResponse;
      assert.deepEqual(summary.behaviour.agentWrites, { value: true, source: "env", envValue: true });
      assert.deepEqual(summary.behaviour.lockRollbackAfterMin, { value: 10, source: "env", envValue: 10 });
      assert.deepEqual(summary.behaviour.agentSms, { value: "read", source: "env", envValue: "read" });

      const changed = await fx.post("/api/console/behaviour", { agentWrites: false, lockRollbackAfterMin: 0, agentSms: "full", defaultCountryCode: "353" }, cookie);
      assert.equal(changed.status, 200);
      summary = (await changed.json()) as ConsoleSettingsResponse;
      assert.deepEqual(summary.behaviour.agentWrites, { value: false, source: "console", envValue: true });
      assert.deepEqual(summary.behaviour.lockRollbackAfterMin, { value: 0, source: "console", envValue: 10 });
      assert.deepEqual(summary.behaviour.agentSms, { value: "full", source: "console", envValue: "read" });
      assert.equal(summary.behaviour.defaultCountryCode.value, "+353");

      // A token, even a full one, cannot change them; a refused value changes nothing
      const byToken = await fetch(`${fx.base}/api/console/behaviour`, {
        method: "POST",
        headers: { Authorization: "Bearer legacy_full_token", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ agentWrites: true }),
      });
      assert.deepEqual([byToken.status, ((await byToken.json()) as { errorCode: string }).errorCode], [403, "CONSOLE_ONLY"]);
      assert.equal((await fx.post("/api/console/behaviour", { lockRollbackAfterMin: 2 }, cookie)).status, 400);
      assert.equal((await fx.post("/api/console/behaviour", { pollIntervalMs: 1000 }, cookie)).status, 400);
      assert.equal((await fx.post("/api/console/behaviour", {}, cookie)).status, 400);

      // null goes back to .env
      summary = (await (await fx.post("/api/console/behaviour", { agentWrites: null }, cookie)).json()) as ConsoleSettingsResponse;
      assert.deepEqual(summary.behaviour.agentWrites, { value: true, source: "env", envValue: true });

      const audit = (await (await fx.get("/api/audit", { cookie })).json()) as AuditResponse;
      const changes = audit.entries.filter((e) => e.action === "settings.behaviour").map((e) => e.detail);
      assert.deepEqual(changes.reverse(), ["MCP_ALLOW_MUTATIONS false, LOCK_ROLLBACK_AFTER_MIN 0, MCP_SMS_ACCESS full, DEFAULT_COUNTRY_CODE +353", "MCP_ALLOW_MUTATIONS from .env"]);

      // Kept encrypted in settings.json, read back as set
      await fx.stack.settings.flush();
      const reloaded = new ConsoleSettings({ filePath: fx.stack.settings.filePath, cipher: StorageCipher.fromSecret("console_data_key") });
      assert.equal(reloaded.load(), true);
      assert.deepEqual(reloaded.behaviourOverrides, { lockRollbackAfterMin: 0, agentSms: "full", defaultCountryCode: "+353" });
    } finally {
      await fx.cleanup();
    }
  });

  it("applies a change at once: agents' tools, self-healing and alerts follow without a restart", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token" });
    try {
      await fx.stack.start();
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: "legacy_full_token" }));
      const toolNames = async (): Promise<string[]> => {
        const outcome = await fx.stack.mcpServer.handleHttpMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }), {}, { readOnly: false });
        return ((outcome.body as { result: { tools: Array<{ name: string }> } }).result.tools).map((t) => t.name);
      };
      const status = async () => ((await (await fx.get("/api/session/status", { cookie })).json()) as { selfHeal: { lockRollback: { afterMin: number | null }; reconnect: { afterMin: number | null } } }).selfHeal;
      assert.equal((await toolNames()).includes("lock_band"), false, ".env leaves agent writes off");
      assert.deepEqual([(await status()).lockRollback.afterMin, fx.stack.alertEngine?.enabled], [null, true]);

      await fx.post("/api/console/behaviour", { agentWrites: true, agentAccessControl: true, lockRollbackAfterMin: 10, wanReconnectAfterMin: 3, alertsEnabled: false }, cookie);
      const tools = await toolNames();
      assert.ok(tools.includes("lock_band") && tools.includes("set_wifi_mac_filter"), "the master switch opens the write tools at once");
      const heal = await status();
      assert.deepEqual([heal.lockRollback.afterMin, heal.reconnect.afterMin], [10, 3]);
      assert.equal(fx.stack.alertEngine?.enabled, false);

      await fx.post("/api/console/behaviour", { agentWrites: null, lockRollbackAfterMin: null, wanReconnectAfterMin: null, alertsEnabled: null }, cookie);
      assert.equal((await toolNames()).includes("lock_band"), false, "back to .env: off");
      assert.deepEqual([(await status()).lockRollback.afterMin, fx.stack.alertEngine?.enabled], [null, true]);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("Recently deleted SMS", () => {
  it("keeps deleted SMS for the days set in the console, applies a shorter time at once, and audits restores and permanent deletes", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token", SMS_ENABLED: "true", SMS_TRASH_RETENTION_DAYS: "7" });
    try {
      const sms = fx.stack.sms;
      assert.ok(sms);
      assert.equal(sms.trashDays, 7, "from .env");
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: "legacy_full_token" }));
      const day = 24 * 60 * 60_000;
      const wire = (index: number, content: string) => ({ index, phone: "+353830000001", content, date: "2026-11-02 18:00:00", smstat: "1" as const, isUnread: false, direction: "in" as const });
      sms.mirror.ingest([wire(40001, "Dinner at 7?"), wire(40002, "Parcel at the door"), wire(40003, "See you")], "incremental");
      const [older, newer, kept] = sms.getThread("+353830000001").messages.map((m) => m.uid);
      assert.ok(older && newer && kept);
      sms.mirror.trash([older], new Date(Date.now() - 3 * day).toISOString());
      sms.mirror.trash([newer], new Date(Date.now() - day).toISOString());

      await fx.post("/api/console/behaviour", { smsTrashDays: 2 }, cookie);
      assert.equal(sms.trashDays, 2);
      assert.deepEqual(sms.listTrash().map((m) => m.uid), [newer], "a shorter time applies to what is already there");

      assert.equal((await fx.post("/api/sms/trash/restore", { uids: [newer] }, cookie)).status, 200);
      sms.mirror.trash([kept], new Date().toISOString());
      assert.equal((await fx.post("/api/sms/trash/purge", { uids: [kept] }, cookie)).status, 200);

      const audit = (await (await fx.get("/api/audit", { cookie })).json()) as AuditResponse;
      const entries = audit.entries.filter((e) => e.action.startsWith("sms.")).map((e) => [e.action, e.channel, e.detail]).reverse();
      assert.deepEqual(entries, [
        ["sms.purge", "system", "1 message, kept the set number of days"],
        ["sms.restore", "web", "1 message"],
        ["sms.purge", "web", "1 message"],
      ]);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("token permissions", () => {
  it("lets each token do what its permissions allow over REST and MCP, and an edit applies at once", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token", MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true" });
    try {
      await fx.stack.start();
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: "legacy_full_token" }));
      const mint = async (name: string, permissions: string[]): Promise<CreateTokenResponse> =>
        (await (await fx.post("/api/console/tokens", { name, permissions, lifetimeDays: 7 }, cookie)).json()) as CreateTokenResponse;
      const dashboard = await mint("Dashboard", []);
      const locker = await mint("Locker", ["control"]);
      assert.deepEqual([dashboard.record.permissions, dashboard.record.scope, locker.record.permissions], [[], "read", ["control"]]);
      const tokenPost = (token: string, p: string, body: unknown) =>
        fetch(`${fx.base}${p}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: JSON.stringify(body) });
      const refusal = async (res: Response) => {
        const body = (await res.json()) as { errorCode?: string; permission?: string };
        return [res.status, body.errorCode, body.permission];
      };

      // Every token reads the router; SMS only with sms-read
      assert.equal((await fx.get("/api/telemetry", { token: dashboard.token })).status, 200);
      assert.deepEqual(await refusal(await fx.get("/api/sms/threads", { token: dashboard.token })), [403, "TOKEN_NOT_PERMITTED", "sms-read"]);
      // A token that may change nothing keeps the read-only answer; another one is told what it lacks
      assert.deepEqual(await refusal(await tokenPost(dashboard.token, "/api/control/unlock", {})), [403, "READ_ONLY_TOKEN", undefined]);
      assert.deepEqual(await refusal(await tokenPost(locker.token, "/api/control/wifi-mac-filter", { mode: "off", confirm: true })), [403, "TOKEN_NOT_PERMITTED", "access"]);
      assert.notEqual((await tokenPost(locker.token, "/api/control/unlock", {})).status, 403, "control lets it unlock");

      // MCP: it sees and calls the router's writes, not device access
      const mcp = async (method: string, params: Record<string, unknown>, permissions: ReadonlyArray<string>) =>
        ((await fx.stack.mcpServer.handleHttpMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), {}, { permissions: permissions as never })).body as { result: Record<string, unknown> }).result;
      const tools = ((await mcp("tools/list", {}, locker.record.permissions))["tools"] as Array<{ name: string }>).map((t) => t.name);
      assert.ok(tools.includes("lock_band") && tools.includes("get_access_control"));
      assert.equal(tools.includes("set_wifi_mac_filter"), false);
      const call = await mcp("tools/call", { name: "set_wifi_mac_filter", arguments: { mode: "off", confirm: true } }, locker.record.permissions);
      assert.deepEqual([(call["structuredContent"] as { errorCode: string }).errorCode, (call["structuredContent"] as { permission: string }).permission], ["TOKEN_NOT_PERMITTED", "access"]);

      // An edit in the console applies at once to the same token; a token cannot edit permissions itself
      const edited = await fx.post("/api/console/tokens/permissions", { id: locker.record.id, permissions: ["control", "access"] }, cookie);
      assert.equal(edited.status, 200);
      assert.notEqual((await tokenPost(locker.token, "/api/control/wifi-mac-filter", { mode: "off", confirm: true })).status, 403);
      assert.equal((await tokenPost(locker.token, "/api/console/tokens/permissions", { id: locker.record.id, permissions: [...["sms-read", "control", "access", "sms-write"]] })).status, 403);
      assert.equal((await fx.post("/api/console/tokens/permissions", { id: locker.record.id, permissions: ["root"] }, cookie)).status, 400);
      assert.equal((await fx.post("/api/console/tokens/permissions", { id: "nope", permissions: [] }, cookie)).status, 404);
      const audit = (await (await fx.get("/api/audit", { cookie })).json()) as AuditResponse;
      assert.ok(audit.entries.some((e) => e.action === "token.permissions" && e.detail === "Locker: read + control + access"));
      assert.ok(audit.entries.some((e) => e.action === "token.create" && e.detail === "Dashboard (read, no SMS, 7 d)"));
    } finally {
      await fx.cleanup();
    }
  });
});

describe("each token's own masking", () => {
  it("is stated when a token is made and listed, changes only in the console, and closes the streams the token opened", async () => {
    const fx = await startRuntime({ CPE_PASSWORD: "{ROUTER}", API_TOKEN: "legacy_full_token", REDACT_SENSITIVE_IN_API: "false" });
    try {
      const cookie = fx.cookieOf(await fx.post("/api/auth/login", { password: "legacy_full_token" }));
      const mint = async (body: Record<string, unknown>): Promise<CreateTokenResponse> =>
        (await (await fx.post("/api/console/tokens", { permissions: [], lifetimeDays: 7, ...body }, cookie)).json()) as CreateTokenResponse;
      const listed = async (): Promise<Array<[string, boolean]>> =>
        ((await (await fx.get("/api/console/tokens", { cookie })).json()) as { tokens: Array<{ name: string; redact: boolean }> }).tokens.map((t) => [t.name, t.redact]);
      const dashboard = await mint({ name: "Dashboard" });
      const agent = await mint({ name: "Agent", redact: false });
      assert.deepEqual([dashboard.record.redact, agent.record.redact], [true, false], "masked unless the request says otherwise, whatever .env says");
      assert.deepEqual(await listed(), [["API_TOKEN (.env)", false], ["Dashboard", true], ["Agent", false]]);
      assert.equal((await fx.post("/api/console/tokens", { name: "x", permissions: [], lifetimeDays: 7, redact: "no" }, cookie)).status, 400);

      const change = { id: dashboard.record.id, redact: false };
      const byToken = await fetch(`${fx.base}/api/console/tokens/masking`, {
        method: "POST",
        headers: { Authorization: "Bearer legacy_full_token", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify(change),
      });
      assert.deepEqual([byToken.status, ((await byToken.json()) as { errorCode: string }).errorCode], [403, "CONSOLE_ONLY"]);
      assert.equal((await fx.post("/api/console/tokens/masking", { id: dashboard.record.id }, cookie)).status, 400);
      assert.equal((await fx.post("/api/console/tokens/masking", { id: "nope", redact: true }, cookie)).status, 404);
      assert.equal((await fx.post("/api/console/behaviour", { redactApi: false }, cookie)).status, 400, "the switch for every token is gone");
      assert.equal((await listed())[1]?.[1], true, "nothing of that changed it");

      const stream = await fetch(`${fx.base}/api/events`, { headers: { Authorization: `Bearer ${dashboard.token}` } });
      const reader = stream.body!.getReader();
      await reader.read();
      const edited = await fx.post("/api/console/tokens/masking", change, cookie);
      assert.equal(((await edited.json()) as { record: { redact: boolean } }).record.redact, false);
      while (!(await reader.read()).done);
      assert.equal((await listed())[1]?.[1], false);

      const audit = (await (await fx.get("/api/audit", { cookie })).json()) as AuditResponse;
      const details = audit.entries.filter((e) => e.action === "token.create" || e.action === "token.masking").map((e) => e.detail).reverse();
      assert.deepEqual(details, ["Dashboard (read, no SMS, 7 d)", "Agent (read, no SMS, 7 d, identifiers not masked)", "Dashboard: identifiers not masked"]);
    } finally {
      await fx.cleanup();
    }
  });
});
