import { TOKEN_PERMISSIONS } from "../src/console-policy.ts";
import assert from "node:assert/strict";
import { asSent } from "./helpers/confirm.ts";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { TelegramChatsResponse } from "../src/api-contract.ts";
import { DaemonAlreadyRunningError, createFengSuiRuntime, startServeDaemon, startupNotices } from "../src/cli.ts";
import { sessionHoldBudgetMs } from "../src/services.ts";
import { loadConfig } from "../src/config.ts";
import { ConsoleSettings } from "../src/console-settings.ts";
import { ON_DEMAND_REFRESH_MIN_GAP_MS } from "../src/cpe-monitor.ts";
import { StorageCipher, tryAcquireFileLock } from "../src/encrypted-file.ts";
import type { JsonRpcSuccessResponse } from "../src/mcp-server.ts";
import type { PeerTransport } from "../src/peer-guard.ts";
import { driverTopologySnapshot } from "../src/drivers/hosts.ts";
import { redactTelemetry, redactTopology } from "../src/redact.ts";
import { hashCredentialsFingerprint } from "../src/session-errors.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { createMockSmsCpe } from "./helpers/mock-sms-cpe.ts";
import type { ControlAuditEvent } from "../src/scheduler.ts";
import { createStrictCpe, type StrictFault } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";
import { withoutRegistrations } from "./helpers/registrations.ts";

const BOT_TOKEN = "123456:TEST_TOKEN_abcdefghijklmnopqrstuv";

async function startSleeper(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(child, "spawn");
  return child;
}

async function stopSleeper(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill();
  await exited;
}

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function writeEnv(dir: string, values: Record<string, string>): string {
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n"));
  return envPath;
}

function baseEnv(dir: string, password: string): Record<string, string> {
  return {
    CPE_URL: "http://192.168.8.1",
    CPE_PASSWORD: password,
    API_TOKEN: "runtime_api_token_v1",
    DATA_ENCRYPTION_KEY: "runtime_data_key_v1",
    WEB_HOST: "127.0.0.1",
    WEB_PORT: "0",
    ALLOWED_HOSTS: "127.0.0.1",
    STATE_FILE: path.join(dir, "data", "state.json"),
    STATIC_DIR: path.join(dir, "no-static"),
    POLL_INTERVAL_MS: "600000",
    NEIGHBOR_SCAN_INTERVAL_MS: "600000",
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_CHAT_IDS: "1001",
    WEBHOOK_URL: "https://hooks.example.com/fengsui",
    WEBHOOK_SECRET: "runtime_hook_secret",
  };
}

function createNotifyFetch() {
  const calls: Array<{ url: string; body: string }> = [];
  let messageId = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, body: String(init?.body ?? "") });
    if (url.startsWith("https://hooks.example.com/")) return new Response(null, { status: 204 });
    const ok = (result: unknown): Response => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    const method = url.split("/").pop();
    if (method === "sendMessage") return ok({ message_id: ++messageId });
    if (method === "getUpdates") {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 20);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal?.reason ?? new DOMException("aborted", "AbortError"));
        });
      });
      return ok([]);
    }
    return ok(true);
  };
  const telegramTexts = () =>
    calls.filter((c) => c.url.endsWith("/sendMessage")).map((c) => String((JSON.parse(c.body) as { text?: string }).text));
  const webhookEvents = () =>
    calls.filter((c) => c.url.startsWith("https://hooks.example.com/")).map((c) => (JSON.parse(c.body) as { event: string }).event);
  return { fetchImpl, calls, telegramTexts, webhookEvents };
}

async function toolNames(stack: ReturnType<typeof createFengSuiRuntime>): Promise<string[]> {
  const res = (await stack.mcpServer.handleRawJsonMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))) as JsonRpcSuccessResponse;
  return (res.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
}

describe("tryAcquireFileLock", () => {
  it("grants a single owner, respects live foreign owners and takes over stale locks", async () => {
    const dir = tempDir("fengsui-lock-");
    const lockPath = path.join(dir, "nested", "sms.json.lock");
    const sleeper = await startSleeper();
    try {
      const first = tryAcquireFileLock(lockPath);
      assert.equal(first.ok, true);
      assert.equal(fs.readFileSync(lockPath, "utf8").split("\n")[0], `${process.pid}`);
      assert.equal(fs.statSync(lockPath).mode & 0o777, 0o600);
      // Our own PID in the file means a previous incarnation (e.g. a restarted container)
      assert.equal(tryAcquireFileLock(lockPath).ok, true);

      fs.writeFileSync(lockPath, `${sleeper.pid}\n`);
      assert.deepEqual(tryAcquireFileLock(lockPath), { ok: false, heldByPid: sleeper.pid });
      if (first.ok) first.lock.release();
      assert.equal(fs.readFileSync(lockPath, "utf8"), `${sleeper.pid}\n`, "release() must not delete a foreign lock");

      await stopSleeper(sleeper);
      const takeover = tryAcquireFileLock(lockPath);
      assert.equal(takeover.ok, true);
      fs.writeFileSync(lockPath, "not-a-pid");
      const garbage = tryAcquireFileLock(lockPath);
      assert.equal(garbage.ok, true);
      if (garbage.ok) {
        garbage.lock.release();
        garbage.lock.release();
      }
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      await stopSleeper(sleeper);
      removeTempDir(dir);
    }
  });
});

describe("tryAcquireFileLock: two processes starting together", () => {
  it("leaves an empty lock that another process has only just created, and takes over an old empty one", () => {
    const dir = tempDir("fengsui-lock-race-");
    const lockPath = path.join(dir, "state.json.lock");
    try {
      // Another process opened the lock a moment ago and has not written its PID yet
      fs.writeFileSync(lockPath, "", { mode: 0o600 });
      assert.deepEqual(tryAcquireFileLock(lockPath), { ok: false, heldByPid: null });
      assert.equal(fs.existsSync(lockPath), true, "the other process keeps its lock");
      // An empty lock nobody finished writing long ago is stale
      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(lockPath, past, past);
      const taken = tryAcquireFileLock(lockPath);
      assert.equal(taken.ok, true);
      assert.equal(fs.readFileSync(lockPath, "utf8").split("\n")[0], `${process.pid}`);
      if (taken.ok) taken.lock.release();
    } finally {
      removeTempDir(dir);
    }
  });
});

describe("createFengSuiRuntime", () => {
  it("runs SMS, alerts, Telegram and webhooks in serve mode and pushes new SMS and alerts to both channels", async () => {
    const mock = createMockSmsCpe({
      messages: [{ index: 40001, phone: "+353830000001", content: "Already here", date: "2026-10-29 18:00:00", smstat: "0", box: 1 }],
    });
    const dir = tempDir("fengsui-runtime-");
    const envPath = writeEnv(dir, baseEnv(dir, mock.password));
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    const notify = createNotifyFetch();
    const stack = createFengSuiRuntime({ config, envPath, fetchImpl: mock.fetchImpl, notifyFetchImpl: notify.fetchImpl, log: () => undefined });
    try {
      assert.equal(sessionHoldBudgetMs(config), 90_000, "hold budget outlasts the 45 s send-status poll");
      assert.equal(sessionHoldBudgetMs({ smsSendStatusTimeoutMs: 120_000 }), 150_000, "and a longer poll the owner set");
      assert.ok(stack.sms && stack.alertEngine && stack.telegramBot && stack.webhook && stack.notificationHub);
      assert.ok((await toolNames(stack)).includes("list_sms_threads"));
      assert.equal(fs.readFileSync(`${config.stateFile}.lock`, "utf8").split("\n")[0], `${process.pid}`, "the daemon owns its data dir");

      await stack.start();
      await stack.start();
      const sms = stack.sms;
      await waitFor(() => sms.getStatus().seeded, "initial seeding sync");
      assert.equal(notify.webhookEvents().length, 0, "existing messages are history, not notifications");
      assert.ok(notify.calls.some((c) => c.url.endsWith("/setMyCommands")));

      mock.pushIncoming({ phone: "+353830000002", content: "Runtime hello", date: "2026-10-30 09:00:00" });
      await waitFor(async () => {
        await stack.core.monitor.refreshTelemetry();
        return notify.webhookEvents().includes("sms.received");
      }, "SMS change detected through telemetry counters");
      await waitFor(() => notify.telegramTexts().some((t) => t.includes("Runtime hello")), "Telegram SMS card");
      assert.ok(notify.telegramTexts().every((t) => !t.includes("Already here")));

      stack.scheduler.raiseAlert({ severity: "critical", code: "CPE_UNREACHABLE", messageZh: "离线", messageEn: "offline" });
      await waitFor(() => notify.webhookEvents().includes("alert"), "alert webhook");
      await waitFor(() => notify.telegramTexts().some((t) => t.includes("CPE_UNREACHABLE")), "alert card");
      await sms.send({ phones: ["+353830000002"], content: "Fixture reply", source: "web" });
      const days = stack.timeseries.journal.days(Date.now());
      const sum = (get: (row: typeof days[number]) => number | undefined) => days.reduce((n, r) => n + (get(r) ?? 0), 0);
      assert.equal(sum(r => r.messages?.received), 1);
      assert.equal(sum(r => r.messages?.sent), 1);
      assert.ok(sum(r => r.service?.telegram) >= 2);
      assert.ok(sum(r => r.service?.alerts) >= 1);
      assert.ok(sum(r => r.service?.writes) >= 1);
      assert.doesNotMatch(JSON.stringify(days), /Runtime hello|Already here|Fixture reply|353830000002|CPE_UNREACHABLE/);

    } finally {
      await stack.close();
      await stack.close();
      removeTempDir(dir);
    }
    assert.equal(fs.existsSync(`${config.stateFile}.lock`), false);
  });

  it("leaves unconfirmed submissions out of the annual sent count without retrying", async () => {
    const mock = createMockSmsCpe({ messages: [], intercept: p => {
      if (p === "/api/sms/send-status") throw new Error("mock status unavailable");
      return undefined;
    } });
    const dir = tempDir("fengsui-unconfirmed-");
    const envPath = writeEnv(dir, baseEnv(dir, mock.password));
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    const stack = createFengSuiRuntime({ config, envPath, fetchImpl: mock.fetchImpl,
      notifyFetchImpl: createNotifyFetch().fetchImpl, log: () => undefined });
    try {
      const outcome = await stack.sms!.send({ phones: ["+353830000002"], content: "Example", source: "web" });
      assert.equal(outcome.result.timedOutWaitingStatus, true);
      assert.equal(outcome.result.sentPhones.length, 1);
      assert.equal(mock.sentRequests.length, 1);
      const reports = stack.core.reports!;
      const { id } = await reports.capture(stack.core.monitor);
      assert.equal(reports.get(id)?.messages?.sent, undefined);
      assert.equal(stack.timeseries.journal.days(Date.now()).some(day => day.messages?.sent), false);
    } finally { await stack.close(); removeTempDir(dir); }
  });

  for (const damaged of [false, true]) {
    it(`checks disabled stores before reloading the encryption key (unreadable ${damaged})`, async () => {
      const mock = createMockSmsCpe({ messages: [] });
      const dir = tempDir("fengsui-disabled-");
      const env = baseEnv(dir, mock.password);
      const envPath = writeEnv(dir, env);
      const start = () => createFengSuiRuntime({
        config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl: mock.fetchImpl,
        notifyFetchImpl: createNotifyFetch().fetchImpl, log: () => undefined,
      });
      const config = loadConfig({ envPath, ignoreProcessEnv: true });
      const files = [config.smsFile, config.contactsFile, config.telegramStateFile];
      try {
        const first = start();
        try {
          first.sms!.upsertContact({ name: "Saved before pause", phone: "+447700900124" });
          first.telegramBot!.state.authorize("2002");
          await Promise.all([first.sms!.contacts.flush(), first.sms!.mirror.flush(), first.telegramBot!.state.flush()]);
        } finally { await first.close(); }
        const original = StorageCipher.fromSecret(config.dataEncryptionKey);
        const saved = files.map(file => original.readJsonFile(file));
        assert.ok(saved.every(Boolean));
        const disabled = { ...env, SMS_ENABLED: "false", TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_IDS: "" };
        writeEnv(dir, disabled);
        const service = start();
        const key = "runtime_data_key_v2";
        try {
          assert.equal(service.sms, null);
          assert.equal(service.telegramBot, null);
          const { host, port } = await service.httpServer.listen();
          const reset = () => fetch(`http://${host}:${port}/api/session/reset-breaker`, {
            method: "POST",
            headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
            body: '{"confirm":true}',
          });
          writeEnv(dir, { ...disabled, DATA_ENCRYPTION_KEY: key });
          if (damaged) {
            const backup = fs.readFileSync(config.telegramStateFile);
            fs.writeFileSync(config.telegramStateFile, "incomplete");
            const refused = await reset();
            assert.equal(refused.status, 500);
            const text = await refused.text();
            assert.ok(!text.includes(key) && !text.includes(dir));
            assert.equal(fs.readFileSync(config.telegramStateFile, "utf8"), "incomplete");
            assert.deepEqual(original.readJsonFile(config.contactsFile), saved[1]);
            assert.ok(original.readJsonFile(config.settingsFile));
            fs.writeFileSync(config.telegramStateFile, backup);
          }
          assert.equal((await reset()).status, 200);
          const rotated = StorageCipher.fromSecret(key);
          assert.deepEqual(files.map(f => rotated.readJsonFile(f)), saved);
          writeEnv(dir, { ...disabled, DATA_ENCRYPTION_KEY: "runtime_data_key_v3" });
          assert.equal((await reset()).status, 200);
          assert.deepEqual(files.map(f => StorageCipher.fromSecret("runtime_data_key_v3").readJsonFile(f)), saved);
        } finally { await service.close(); }
        writeEnv(dir, { ...env, DATA_ENCRYPTION_KEY: "runtime_data_key_v3" });
        const last = start();
        try {
          assert.equal(last.telegramBot!.state.isAuthorized("2002", []), true);
          assert.equal(last.sms!.contacts.search()[0]?.name, "Saved before pause");
          assert.ok(!fs.readdirSync(path.dirname(config.smsFile)).some(f => f.includes(".unreadable-")));
        } finally { await last.close(); }
      } finally { removeTempDir(dir); }
    });
  }

  it("refuses a reset when re-encryption fails and completes the report write on shutdown", async () => {
    const mock = createMockSmsCpe({ messages: [] });
    const dir = tempDir("fengsui-rotate-");
    const env = baseEnv(dir, mock.password);
    const envPath = writeEnv(dir, env);
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    const stack = createFengSuiRuntime({
      config, envPath, fetchImpl: mock.fetchImpl, notifyFetchImpl: createNotifyFetch().fetchImpl, log: () => undefined,
    });
    try {
      const bound = await stack.httpServer.listen();
      const file = config.yearReportsFile;
      const ref = await stack.core.reports!.capture(stack.core.monitor);
      const key = "runtime_data_key_v2";
      writeEnv(dir, { ...env, DATA_ENCRYPTION_KEY: key });
      fs.renameSync(file, file + ".old");
      fs.mkdirSync(file);
      try {
        const res = await fetch(`http://${bound.host}:${bound.port}/api/session/reset-breaker`, {
          method: "POST",
          headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
          body: '{"confirm":true}',
        });
        assert.equal(res.status, 500);
        const body = await res.text();
        assert.match(body, /configuration reload/);
        assert.ok(!body.includes(file) && !body.includes(key));
      } finally {
        fs.rmdirSync(file);
        fs.renameSync(file + ".old", file);
        await stack.close();
      }
      const saved = StorageCipher.fromSecret(key).readJsonFile<{ entries: Array<{ id: string }> }>(file);
      assert.equal(saved?.entries[0]?.id, ref.id);
    } finally { removeTempDir(dir); }
  });

  it("re-encrypts every store when reset-breaker reloads .env, while tokens and linked chats stay the console's", async () => {
    const mock = createMockSmsCpe({ messages: [] });
    const dir = tempDir("fengsui-rotate-");
    // The contact below is saved in its local spelling: the country comes from .env (this mock reports no IMSI)
    const env = { ...baseEnv(dir, mock.password), DEFAULT_COUNTRY_CODE: "+353" };
    const envPath = writeEnv(dir, env);
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    const notify = createNotifyFetch();
    const originalTz = process.env["TZ"];
    const stack = createFengSuiRuntime({
      config,
      envPath,
      fetchImpl: mock.fetchImpl,
      notifyFetchImpl: notify.fetchImpl,
      log: () => undefined,
      applyTimeZone: true,
    });
    try {
      const bound = await stack.httpServer.listen();
      const bot = stack.telegramBot!;
      stack.sms!.upsertContact({ phone: "0830000009", name: "Rotated Contact" });
      bot.state.authorize("2002");
      await Promise.all([stack.sms!.contacts.flush(), stack.sms!.mirror.flush(), bot.state.flush()]);

      writeEnv(dir, { ...env, DATA_ENCRYPTION_KEY: "runtime_data_key_v2", API_TOKEN: "runtime_api_token_v2", TZ: "asia/tokyo" });
      const res = await fetch(`http://${bound.host}:${bound.port}/api/session/reset-breaker`, {
        method: "POST",
        headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: '{"confirm":true}',
      });
      assert.equal(res.status, 200);
      assert.equal(process.env["TZ"], "Asia/Tokyo", "reloading .env re-applies TZ to the process");

      const v2 = StorageCipher.fromSecret("runtime_data_key_v2");
      const contacts = v2.readJsonFileOrQuarantine<{ contacts: Array<{ name: string }> }>(config.contactsFile);
      assert.equal(contacts?.contacts[0]?.name, "Rotated Contact");
      assert.ok(v2.readJsonFileOrQuarantine(config.smsFile));
      assert.ok(v2.readJsonFileOrQuarantine(config.stateFile));
      // The console store and the audit log follow the new key too
      assert.ok(v2.readJsonFileOrQuarantine(config.settingsFile));
      assert.ok(v2.readJsonFileOrQuarantine(config.auditFile));
      // API_TOKEN in .env was imported once: changing it there no longer rotates anything
      const tgState = v2.readJsonFileOrQuarantine<{ authorizedChatIds: string[] }>(config.telegramStateFile);
      assert.deepEqual(tgState?.authorizedChatIds, ["2002"]);
      await bot.handleUpdate({ update_id: 1, message: { message_id: 10, chat: { id: 3003, type: "private" }, text: "/auth runtime_api_token_v2" } });
      assert.equal(bot.state.isAuthorized("3003", bot.allowedChatIds), false, "the new .env value is not a token");
      await bot.handleUpdate({ update_id: 2, message: { message_id: 11, chat: { id: 3003, type: "private" }, text: "/auth runtime_api_token_v1" } });
      assert.equal(bot.state.isAuthorized("3003", bot.allowedChatIds), true, "the imported full token still links");
      // A pairing code from the console links once; the console can unlink every /auth chat
      const code = stack.settings.issueCode("pair");
      await bot.handleUpdate({ update_id: 3, message: { message_id: 12, chat: { id: 4004, type: "private" }, text: `/auth ${code}` } });
      assert.equal(bot.state.isAuthorized("4004", bot.allowedChatIds), true);
      await bot.handleUpdate({ update_id: 4, message: { message_id: 13, chat: { id: 5005, type: "private" }, text: `/auth ${code}` } });
      assert.equal(bot.state.isAuthorized("5005", bot.allowedChatIds), false, "spent");
      // Revoking the token in the console unlinks the chat it linked, not the one a code linked
      const base = `http://${bound.host}:${bound.port}`;
      const consoleHeaders = { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: base };
      const signIn = await fetch(`${base}/api/auth/login`, { method: "POST", headers: consoleHeaders, body: JSON.stringify({ password: "runtime_api_token_v1" }) });
      const cookie = `fengsui_sid=${/fengsui_sid=([0-9a-f]{64})/.exec(signIn.headers.get("set-cookie") ?? "")?.[1] ?? ""}`;
      // FengSui settings → Telegram lists every chat: how /auth linked it (with the token's name), or .env
      const chats = async (res?: Response): Promise<Array<[string, string | null, string | null, boolean]>> =>
        ((await (res ?? (await fetch(`${base}/api/console/telegram/chats`, { headers: { Cookie: cookie } }))).json()) as TelegramChatsResponse).chats.map((c) => [
          c.chatId,
          c.linkedWith,
          c.tokenName,
          c.fromEnv,
        ]);
      assert.deepEqual(await chats(), [
        ["4004", "code", null, false],
        ["3003", "token", "API_TOKEN (.env)", false],
        ["2002", "code", null, false],
        ["1001", null, null, true],
      ]);
      const imported = stack.settings.listTokens().find((t) => t.name === "API_TOKEN (.env)");
      const revoke = await fetch(`${base}/api/console/tokens/revoke`, { method: "POST", headers: { ...consoleHeaders, Cookie: cookie }, body: JSON.stringify({ id: imported?.id }) });
      assert.equal(revoke.status, 200);
      assert.equal(bot.state.isAuthorized("3003", bot.allowedChatIds), false, "the revoked token's chat");
      assert.equal(bot.state.isAuthorized("4004", bot.allowedChatIds), true, "the pairing code's chat");
      // ... and unlinks one at a time, audited with the chat ID's last digits only
      const unlinkOne = await fetch(`${base}/api/console/telegram/unlink`, { method: "POST", headers: { ...consoleHeaders, Cookie: cookie }, body: JSON.stringify({ chatId: "4004" }) });
      assert.equal(unlinkOne.status, 200);
      assert.deepEqual(await chats(unlinkOne), [
        ["2002", "code", null, false],
        ["1001", null, null, true],
      ]);
      assert.equal(bot.state.isAuthorized("4004", bot.allowedChatIds), false);
      assert.deepEqual(
        stack.audit.list(1).map((e) => [e.action, e.outcome, e.detail, e.channel]),
        [["telegram.unlink", "applied", "private chat …004", "web"]]
      );
      const agent = stack.settings.createToken({ name: "Agent", permissions: [...TOKEN_PERMISSIONS], lifetimeDays: 1 });
      const bearerList = await fetch(`${base}/api/console/telegram/chats`, { headers: { Authorization: `Bearer ${agent.token}` } });
      assert.equal(bearerList.status, 403, "a token, even a full one, never reads the chat list");
      assert.equal(bot.unlinkAllChats(), 1);
      assert.equal(bot.state.isAuthorized("1001", bot.allowedChatIds), true, "TELEGRAM_CHAT_IDS stay authorized");
      // /reset is off until the owner turns it on; then a linked private chat gets a one-time console reset code
      await bot.handleUpdate({ update_id: 40, message: { message_id: 40, chat: { id: 1001, type: "private" }, text: "/reset" } });
      assert.match(notify.calls.filter((c) => c.url.endsWith("/sendMessage")).at(-1)?.body ?? "", /turned off|已在控制台关闭/);
      stack.settings.setTelegramReset(true);
      await bot.handleUpdate({ update_id: 5, message: { message_id: 14, chat: { id: 1001, type: "private" }, text: "/reset" } });
      const resetText = notify.calls.filter((c) => c.url.endsWith("/sendMessage")).at(-1)?.body ?? "";
      const resetCode = /<code>([A-Z0-9]{4}-[A-Z0-9]{4})<\/code>/.exec(resetText)?.[1] ?? "";
      assert.ok(stack.settings.consumeCode("reset", resetCode), "a working reset code");
      stack.settings.setTelegramReset(false);
      await bot.handleUpdate({ update_id: 6, message: { message_id: 15, chat: { id: 1001, type: "private" }, text: "/reset" } });
      assert.match(notify.calls.filter((c) => c.url.endsWith("/sendMessage")).at(-1)?.body ?? "", /turned off|已在控制台关闭/);
    } finally {
      if (originalTz === undefined) delete process.env["TZ"];
      else process.env["TZ"] = originalTz;
      await stack.close();
      removeTempDir(dir);
    }
  });

  it("persists journal activity completed while the HTTP and SMS services drain on shutdown", async (t) => {
    const cpe = createStrictCpe();
    const dir = tempDir("fengsui-final-history-");
    const envPath = writeEnv(dir, baseEnv(dir, cpe.password));
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    const create = () => createFengSuiRuntime({ config, envPath, fetchImpl: cpe.fetchImpl, notifyFetchImpl: async () => new Response(null, { status: 204 }), log: () => undefined });
    const stack = create();
    try {
      assert.ok(stack.sms);
      const originalStop = stack.sms.stop.bind(stack.sms);
      t.mock.method(stack.sms, "stop", async () => {
        await originalStop();
        stack.timeseries.journal.event("sent", Date.now(), 3);
      });
      await stack.close();
      const resumed = create();
      try {
        assert.equal(resumed.timeseries.journal.days(Date.now()).at(-1)?.messages?.sent, 3);
      } finally { await resumed.close(); }
    } finally { await stack.close(); removeTempDir(dir); }
  });

  it("shuts down within docker's stop grace while a CPE request hangs and Telegram backs off, logging out first", async () => {
    const cpe = createStrictCpe({ fault: (p) => (p === "/api/device/nbrcellinfo" ? "timeout" : undefined) });
    const dir = tempDir("fengsui-shutdown-");
    const envPath = writeEnv(dir, { ...baseEnv(dir, cpe.password), REQUEST_TIMEOUT_MS: "60000" });
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    // Telegram is unreachable, so the poll loop sits in its backoff when the shutdown begins
    const unreachableTelegram: typeof fetch = async (input) => {
      if (String(input).endsWith("/getUpdates")) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    };
    const stack = createFengSuiRuntime({ config, envPath, fetchImpl: cpe.fetchImpl, notifyFetchImpl: unreachableTelegram, log: () => undefined });
    try {
      const bound = await stack.httpServer.listen();
      await stack.telegramBot?.start();
      const scan = fetch(`http://${bound.host}:${bound.port}/api/neighbors/scan`, {
        method: "POST",
        headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json" },
        body: "{}",
      });
      await waitFor(() => cpe.count("/api/device/nbrcellinfo") === 1, "the scan hanging inside its CPE session");

      const closingAt = performance.now();
      await stack.close();
      const elapsedMs = performance.now() - closingAt;
      assert.ok(elapsedMs < 5000, `close() took ${Math.round(elapsedMs)} ms; docker stop sends SIGKILL after 10 s`);
      assert.equal(cpe.isSlotTaken(), false, "the router's admin slot is free before the process exits");
      assert.equal(cpe.stats.logins, cpe.stats.logouts);
      const res = await scan;
      assert.equal(res.status, 503, "the cancelled request is answered, not dropped");
      assert.equal(((await res.json()) as { errorCode: string }).errorCode, "QUEUE_FULL");
      assert.ok(StorageCipher.fromSecret(config.dataEncryptionKey).readJsonFileOrQuarantine(config.stateFile), "encrypted state was flushed");
    } finally {
      await stack.close();
      removeTempDir(dir);
    }
  });

  it("still writes every other store when the state's last write fails at shutdown, and says so", async () => {
    const cpe = createStrictCpe();
    const dir = tempDir("fengsui-shutdown-full-disk-");
    const envPath = writeEnv(dir, baseEnv(dir, cpe.password));
    const stack = createFengSuiRuntime({ config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl: cpe.fetchImpl, notifyFetchImpl: createNotifyFetch().fetchImpl, log: () => undefined });
    try {
      const flushed: string[] = [];
      Object.defineProperty(stack.core.stateStore, "flushAsync", { value: () => Promise.reject(new Error("ENOSPC: no space left on device")) });
      for (const [name, store] of [["settings", stack.settings], ["audit", stack.audit]] as const) {
        const flush = store.flush.bind(store);
        Object.defineProperty(store, "flush", { value: () => (flushed.push(name), flush()) });
      }
      await assert.rejects(() => stack.close(), /ENOSPC/);
      assert.deepEqual(flushed, ["settings", "audit"], "the stores after the failed one are still written");
    } finally {
      removeTempDir(dir);
    }
  });

  it("starts watching the router without waiting for Telegram when the internet is down", async () => {
    const cpe = createStrictCpe();
    const dir = tempDir("fengsui-offline-start-");
    const envPath = writeEnv(dir, baseEnv(dir, cpe.password));
    // api.telegram.org cannot be reached: every call waits for its time-out
    const offline: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("aborted", "AbortError")));
      });
    const stack = createFengSuiRuntime({ config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl: cpe.fetchImpl, notifyFetchImpl: offline, log: () => undefined });
    try {
      const startedAt = performance.now();
      await stack.start();
      assert.ok(performance.now() - startedAt < 2000, "the start does not wait for Telegram's time-outs");
      await waitFor(() => cpe.stats.logins >= 1, "the first telemetry session", 5000);
    } finally {
      await stack.close();
      removeTempDir(dir);
    }
  });

  it("closes in order when startup fails (port taken), so no CPE session or poller outlives the process", async () => {
    const cpe = createStrictCpe({ latencyMs: 25 });
    const dir = tempDir("fengsui-startfail-");
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const takenPort = (blocker.address() as net.AddressInfo).port;
    const envPath = writeEnv(dir, { ...baseEnv(dir, cpe.password), WEB_PORT: String(takenPort) });
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    const notify = createNotifyFetch();
    const stack = createFengSuiRuntime({ config, envPath, fetchImpl: cpe.fetchImpl, notifyFetchImpl: notify.fetchImpl, log: () => undefined });
    try {
      await assert.rejects(() => startServeDaemon(stack), /EADDRINUSE/);
      assert.ok(cpe.stats.logins > 0, "startup had already opened CPE sessions (initial SMS sync, telemetry)");
      assert.equal(cpe.isSlotTaken(), false);
      assert.equal(cpe.stats.logins, cpe.stats.logouts);
      assert.equal(fs.existsSync(`${config.stateFile}.lock`), false, "the data directory is released");
      const polls = notify.calls.filter((c) => c.url.endsWith("/getUpdates")).length;
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(notify.calls.filter((c) => c.url.endsWith("/getUpdates")).length, polls, "Telegram stopped polling");
    } finally {
      await stack.close();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      removeTempDir(dir);
    }
  });

  it("takes SMS's default country from the SIM when DEFAULT_COUNTRY_CODE is empty, keeps it across a restart, and lets .env win", async () => {
    const dir = tempDir("fengsui-country-");
    const notify = createNotifyFetch();
    const start = (extra: Record<string, string>) => {
      const cpe = createIdentifiedCpe();
      const envPath = writeEnv(dir, { ...baseEnv(dir, cpe.password), WEB_PORT: "0", SMS_ENABLED: "true", ...extra });
      return createFengSuiRuntime({ config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl: cpe.fetchImpl, notifyFetchImpl: notify.fetchImpl, log: () => undefined });
    };
    let stack = start({});
    try {
      assert.equal(stack.sms?.defaultCountryCode, "", "nothing in .env and no SIM read yet: no guess");
      await stack.start();
      await waitFor(() => stack.monitor.getCachedTelemetry() !== null, "first poll");
      assert.equal(stack.sms?.defaultCountryCode, "+353", "the SIM's IMSI starts with 272 (Ireland)");
      assert.equal(stack.sms?.contacts.defaultCountryCode, "+353");
      assert.equal(stack.telegramBot?.defaultCountryCode, "+353", "Telegram's /sms reads the same country");
      await stack.close();
      // A restart starts from the telemetry saved in state.json, before the first poll
      stack = start({});
      assert.equal(stack.sms?.defaultCountryCode, "+353");
      await stack.close();
      stack = start({ DEFAULT_COUNTRY_CODE: "+44" });
      await stack.start();
      await waitFor(() => stack.monitor.getCachedTelemetry() !== null, "first poll");
      assert.equal(stack.sms?.defaultCountryCode, "+44", "what .env sets is kept whatever the SIM says");
    } finally {
      await stack.close();
      removeTempDir(dir);
    }
  });

  it("says so (log and alert) when stored data could not be decrypted and was moved aside at startup", async () => {
    const cpe = createStrictCpe({ latencyMs: 5 });
    const dir = tempDir("fengsui-quarantine-");
    const env = { ...baseEnv(dir, cpe.password), WEB_PORT: "0", SMS_ENABLED: "true" };
    // Contacts written under the old key, e.g. CPE_PASSWORD changed while DATA_ENCRYPTION_KEY was unset
    const contactsFile = path.join(dir, "contacts.json");
    fs.writeFileSync(contactsFile, StorageCipher.fromSecret("previous_router_password").serializeJson({ version: 1, contacts: [] }), { mode: 0o600 });
    const envPath = writeEnv(dir, { ...env, CONTACTS_FILE: contactsFile });
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    const logs: string[] = [];
    const notify = createNotifyFetch();
    const stack = createFengSuiRuntime({ config, envPath, fetchImpl: cpe.fetchImpl, notifyFetchImpl: notify.fetchImpl, log: (line) => logs.push(line) });
    try {
      await stack.start();
      const moved = fs.readdirSync(dir).filter((f) => f.startsWith("contacts.json.unreadable-"));
      assert.equal(moved.length, 1, "the unreadable file was kept aside");
      assert.ok(logs.some((line) => /contacts\.json[\s\S]*could not be decrypted[\s\S]*DATA_ENCRYPTION_KEY/.test(line)), logs.join("\n"));
      const alert = stack.scheduler.getRecentAlerts().find((a) => a.code === "DATA_QUARANTINED");
      assert.ok(alert, "an alert reaches the console and notifications");
      assert.match(alert.messageEn, /contacts\.json/);
      assert.doesNotMatch(alert.messageEn, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "file names only, no host paths");
    } finally {
      await stack.close();
      removeTempDir(dir);
    }
  });

  it("moves a store written without encryption aside at startup instead of trusting it, and says so", async () => {
    const cpe = createStrictCpe({ latencyMs: 5 });
    const dir = tempDir("fengsui-plaintext-");
    const envPath = writeEnv(dir, { ...baseEnv(dir, cpe.password), WEB_PORT: "0" });
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    // Planted by someone who can write the data directory but lacks the key: a console login of their own
    fs.mkdirSync(path.dirname(config.settingsFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(config.settingsFile, JSON.stringify({ format: 1, cpe: { url: "http://192.168.8.1", username: "admin", password: "planted" } }), { mode: 0o600 });
    const logs: string[] = [];
    const stack = createFengSuiRuntime({ config, envPath, fetchImpl: cpe.fetchImpl, notifyFetchImpl: createNotifyFetch().fetchImpl, log: (line) => logs.push(line) });
    try {
      // Nothing from the plain file is used: the router connection comes from .env's one-time import instead
      assert.equal(stack.settings.cpe?.password, cpe.password);
      await stack.start();
      assert.ok(logs.some((line) => /settings\.json\.unreadable-[\s\S]*stored without encryption/.test(line)), logs.join("\n"));
      assert.ok(stack.scheduler.getRecentAlerts().some((a) => a.code === "DATA_QUARANTINED" && a.messageEn.includes("settings.json")));
    } finally {
      await stack.close();
      removeTempDir(dir);
    }
  });

  it("names the console settings and the audit log too when they were moved aside at startup", async () => {
    const cpe = createStrictCpe({ latencyMs: 5 });
    const dir = tempDir("fengsui-quarantine-console-");
    const envPath = writeEnv(dir, { ...baseEnv(dir, cpe.password), WEB_PORT: "0" });
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    // Written under another key: a typo in DATA_ENCRYPTION_KEY would otherwise look like a fresh install
    const other = StorageCipher.fromSecret("another_key");
    fs.mkdirSync(path.dirname(config.settingsFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(config.settingsFile, other.serializeJson({ format: 1 }), { mode: 0o600 });
    fs.writeFileSync(config.auditFile, other.serializeJson({ format: 1, entries: [] }), { mode: 0o600 });
    const logs: string[] = [];
    const stack = createFengSuiRuntime({ config, envPath, fetchImpl: cpe.fetchImpl, notifyFetchImpl: createNotifyFetch().fetchImpl, log: (line) => logs.push(line) });
    try {
      await stack.start();
      for (const name of [path.basename(config.settingsFile), path.basename(config.auditFile)]) {
        assert.ok(logs.some((line) => line.includes(`${name}.unreadable-`)), `${name} is reported: ${logs.join("\n")}`);
      }
      const alert = stack.scheduler.getRecentAlerts().find((a) => a.code === "DATA_QUARANTINED");
      assert.ok(alert, "an alert reaches the console and notifications");
      assert.match(alert.messageEn, new RegExp(path.basename(config.settingsFile).replace(".", "\\.")));
      assert.match(alert.messageEn, new RegExp(path.basename(config.auditFile).replace(".", "\\.")));
    } finally {
      await stack.close();
      removeTempDir(dir);
    }
  });

  it("warns at startup only about the router password reuse that is still true", () => {
    const fallback = startupNotices({ cpePassword: "router_pw", dataEncryptionKey: "router_pw" }, { tokenName: "API_TOKEN (.env)", login: true });
    assert.equal(fallback.length, 3);
    assert.match(fallback[0] ?? "", /DATA_ENCRYPTION_KEY is not set/);
    assert.match(fallback[1] ?? "", /also the token "API_TOKEN \(\.env\)"[\s\S]*FengSui settings → Tokens/);
    assert.match(fallback[2] ?? "", /console password is the router's admin password[\s\S]*FengSui settings → Password/);
    assert.deepEqual(startupNotices({ cpePassword: "router_pw", dataEncryptionKey: "random_data_key_placeholder_0123456" }, { tokenName: null, login: false }), []);
    // The README's setup: only DATA_ENCRYPTION_KEY in .env, the router and console passwords set in the console
    const dir = tempDir("fengsui-notices-");
    try {
      fs.writeFileSync(path.join(dir, ".env"), "DATA_ENCRYPTION_KEY=random_data_key_placeholder_0123456\n");
      assert.deepEqual(startupNotices(loadConfig({ envPath: path.join(dir, ".env"), ignoreProcessEnv: true })), []);
    } finally {
      removeTempDir(dir);
    }
  });

  it("stops cleanly when a stop arrives while startup is still running: nothing starts afterwards", async () => {
    const cpe = createStrictCpe({ latencyMs: 5 });
    const dir = tempDir("fengsui-stopstart-");
    const envPath = writeEnv(dir, { ...baseEnv(dir, cpe.password), WEB_PORT: "0", SMS_ENABLED: "false" });
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    // A peer transport makes start() wait ~1 s for a running daemon's reply: the window a SIGTERM can hit
    const quietLan: PeerTransport = { send: () => undefined, onMessage: () => undefined, close: () => undefined };
    const stack = createFengSuiRuntime({ config, envPath, fetchImpl: cpe.fetchImpl, notifyFetchImpl: createNotifyFetch().fetchImpl, peerTransport: quietLan, log: () => undefined });
    try {
      const starting = startServeDaemon(stack);
      await new Promise((r) => setTimeout(r, 100));
      await stack.close();
      assert.equal(await starting, null, "no HTTP port is bound after the stop");
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(cpe.stats.logins, 0, "no CPE session is opened after the stop");
      assert.equal(stack.scheduler.getStatus().running, false);
      assert.equal(fs.existsSync(`${config.stateFile}.lock`), false);
    } finally {
      await stack.close();
      removeTempDir(dir);
    }
  });

  it("honours a persisted 108006 latch from assembly on, before start()", async () => {
    const cpe = createStrictCpe();
    const dir = tempDir("fengsui-latch-");
    const envPath = writeEnv(dir, baseEnv(dir, cpe.password));
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    const seed = new EncryptedStateStore({ filePath: config.stateFile, encryptionKey: config.dataEncryptionKey });
    const fingerprint = hashCredentialsFingerprint("admin", cpe.password);
    seed.update({
      circuitBreaker: {
        tripped: true,
        code: "108006",
        reason: "persisted",
        trippedAtIso: "2026-10-31T00:00:00.000Z",
        remainCount: 2,
        waitTime: null,
        passwordFingerprintHex: fingerprint,
      },
    });
    await seed.flushAsync();
    const stack = createFengSuiRuntime({ config, envPath, fetchImpl: cpe.fetchImpl, log: () => undefined });
    try {
      const bound = await stack.httpServer.listen();
      const res = await fetch(`http://${bound.host}:${bound.port}/api/control/unlock`, {
        method: "POST",
        headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json" },
        body: '{"confirm":true}',
      });
      assert.notEqual(res.status, 200);
      assert.equal(cpe.stats.challengeCalls + cpe.stats.authCalls, 0, "no password attempt against a latched breaker");
      assert.equal(stack.scheduler.getStatus().mode, "circuit_tripped");
    } finally {
      await stack.close();
      removeTempDir(dir);
    }
  });

  it("allows one daemon per data directory and never stores data unencrypted", async () => {
    const mock = createMockSmsCpe({ messages: [] });
    const dir = tempDir("fengsui-daemon-lock-");
    const envPath = writeEnv(dir, baseEnv(dir, mock.password));
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    const lockPath = `${config.stateFile}.lock`;
    const sleeper = await startSleeper();
    try {
      const first = createFengSuiRuntime({ config, fetchImpl: mock.fetchImpl, log: () => undefined });
      assert.equal(fs.readFileSync(lockPath, "utf8").split("\n")[0], `${process.pid}`);
      await first.close();
      assert.equal(fs.existsSync(lockPath), false);

      // A live foreign daemon blocks startup; once it is gone its stale lock is taken over
      fs.writeFileSync(lockPath, `${sleeper.pid}\n`);
      assert.throws(
        () => createFengSuiRuntime({ config, fetchImpl: mock.fetchImpl, log: () => undefined }),
        (err: unknown) =>
          err instanceof DaemonAlreadyRunningError &&
          err.heldByPid === sleeper.pid &&
          err.message.includes(`Another FengSui daemon (pid ${sleeper.pid})`)
      );
      assert.equal(fs.readFileSync(lockPath, "utf8"), `${sleeper.pid}\n`, "a foreign lock is never removed");
      await stopSleeper(sleeper);
      const takeover = createFengSuiRuntime({ config, fetchImpl: mock.fetchImpl, log: () => undefined });
      await takeover.close();

      // No key means no daemon (nothing would be encrypted), and a failed assembly releases the lock
      const keyless = loadConfig({
        envPath,
        ignoreProcessEnv: true,
        overrides: { CPE_PASSWORD: " ", DATA_ENCRYPTION_KEY: " " },
      });
      assert.throws(() => createFengSuiRuntime({ config: keyless }), /DATA_ENCRYPTION_KEY must be set in \.env .*never stores its data unencrypted/);
      const badBot = loadConfig({ envPath, ignoreProcessEnv: true, overrides: { TELEGRAM_BOT_TOKEN: "not-a-token" } });
      assert.throws(() => createFengSuiRuntime({ config: badBot, fetchImpl: mock.fetchImpl }), /TELEGRAM_BOT_TOKEN/);
      assert.equal(fs.existsSync(lockPath), false);

      const noSms = createFengSuiRuntime({
        config: loadConfig({ envPath, ignoreProcessEnv: true, overrides: { SMS_ENABLED: "false" } }),
        fetchImpl: mock.fetchImpl,
        log: () => undefined,
      });
      assert.equal(noSms.sms, null);
      assert.ok(!(await toolNames(noSms)).includes("list_sms_threads"));
      noSms.releaseLocks();
      await noSms.close();
    } finally {
      await stopSleeper(sleeper);
      removeTempDir(dir);
    }
  });
});

/** RFC / reserved placeholders only (AGENTS.md 铁律二). */
const IDENTIFIED_DEVICE_INFO =
  "<response><DeviceName>H168-383</DeviceName><Imei>860000000000000</Imei><Imsi>272010000000000</Imsi>" +
  "<Msisdn>+353830000000</Msisdn><WanIPAddress>198.51.100.42</WanIPAddress><uptime>86400</uptime></response>";
const NAMED_HOST_INFO = JSON.stringify([
  { MACAddress: "00:00:5E:00:53:01", HostName: "Demo-Laptop", IPAddress: "192.168.8.10", Active: true, InterfaceType: "Ethernet", EthernetSpeed: 1000 },
]);

function createIdentifiedCpe() {
  return createStrictCpe({
    fault: (p, method) => {
      if (method !== "GET") return undefined;
      if (p === "/api/device/information") return { body: IDENTIFIED_DEVICE_INFO };
      if (p === "/api/system/HostInfo") return { body: NAMED_HOST_INFO };
      return undefined;
    },
  });
}

function privacyEnv(dir: string, password: string, redact: boolean): Record<string, string> {
  return {
    CPE_URL: "http://192.168.8.1",
    CPE_PASSWORD: password,
    API_TOKEN: "runtime_api_token_v1",
    DATA_ENCRYPTION_KEY: "runtime_data_key_v1",
    WEB_HOST: "127.0.0.1",
    WEB_PORT: "0",
    ALLOWED_HOSTS: "127.0.0.1",
    STATE_FILE: path.join(dir, "data", "state.json"),
    STATIC_DIR: path.join(dir, "no-static"),
    POLL_INTERVAL_MS: "600000",
    NEIGHBOR_SCAN_INTERVAL_MS: "600000",
    SSE_HEARTBEAT_MS: "2000",
    SMS_ENABLED: "false",
    REDACT_SENSITIVE_IN_API: String(redact),
  };
}

/** Parsed `/api/events` frames, read on demand. */
function openSse(res: Response): { next: (event: string) => Promise<string>; close: () => Promise<void> } {
  const reader = res.body?.getReader();
  assert.ok(reader, "an event stream body");
  const decoder = new TextDecoder();
  const pending: Array<{ event: string; data: string }> = [];
  let buffer = "";
  return {
    async next(event) {
      for (;;) {
        const index = pending.findIndex((frame) => frame.event === event);
        if (index >= 0) return pending.splice(0, index + 1)[index]?.data ?? "";
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`SSE stream ended before "${event}"`);
        buffer += decoder.decode(chunk.value, { stream: true });
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const name = /^event: (.+)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          if (name && data !== undefined) pending.push({ event: name, data });
        }
      }
    },
    close: () => reader.cancel(),
  };
}

const RAW_IDENTIFIERS = /860000000000000|272010000000000|\+353830000000|198\.51\.100\.42|134217758|Demo-Laptop/;

describe("Identifier masking at the output boundary", () => {
  it("serves the web console plain values, and each token over REST, SSE and MCP what its own masking says", async () => {
    const cpe = createIdentifiedCpe();
    const dir = tempDir("fengsui-redact-");
    const env = privacyEnv(dir, cpe.password, true);
    const envPath = writeEnv(dir, env);
    const stack = createFengSuiRuntime({ config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl: cpe.fetchImpl, log: () => undefined });
    const streams: Array<{ close: () => Promise<void> }> = [];
    try {
      const bound = await startServeDaemon(stack);
      assert.ok(bound);
      const base = `http://${bound.host}:${bound.port}`;
      await waitFor(() => stack.monitor.getCachedTelemetry() !== null && stack.monitor.getCachedTopology() !== null, "seed sweep");

      const login = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: base },
        body: JSON.stringify({ token: "runtime_api_token_v1" }),
      });
      assert.equal(login.status, 200);
      const cookie = { Cookie: /fengsui_sid=[0-9a-f]{64}/.exec(login.headers.get("set-cookie") ?? "")?.[0] ?? "" };
      const bearer = { Authorization: "Bearer runtime_api_token_v1" };
      const get = async (route: string, headers: Record<string, string>): Promise<string> => {
        const res = await fetch(`${base}${route}`, { headers });
        assert.equal(res.status, 200, route);
        return JSON.stringify(await res.json());
      };
      const mcpAs = async (headers: Record<string, string>, method: string, params: Record<string, unknown>): Promise<string> => {
        const res = await fetch(`${base}/mcp`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
        assert.equal(res.status, 200, method);
        return await res.text();
      };
      const mcp = (method: string, params: Record<string, unknown>) => mcpAs(bearer, method, params);
      // A second token, made in the console with masking off, used beside the masked one throughout
      const minted = await fetch(`${base}/api/console/tokens`, {
        method: "POST",
        headers: { ...cookie, "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: base },
        body: JSON.stringify({ name: "Agent", permissions: [], lifetimeDays: 1, redact: false }),
      });
      const open = { Authorization: `Bearer ${((await minted.json()) as { token: string }).token}` };
      const assertPlain = (json: string, label: string): void => {
        assert.match(json, /860000000000000|Demo-Laptop/, `${label} carries plain values`);
      };
      const assertRedacted = (json: string, label: string): void => {
        assert.doesNotMatch(json, RAW_IDENTIFIERS, `${label} leaks a plain identifier`);
        assert.match(json, /<REDACTED>/, `${label} marks what it hid`);
      };

      // REST: the cookie session is the web console; a Bearer token is a script or an agent
      const webTelemetry = await get("/api/telemetry", cookie);
      assertPlain(webTelemetry, "web telemetry");
      assert.match(webTelemetry, /"sensitiveRedacted":false/);
      assertPlain(await get("/api/topology", cookie), "web topology");
      const apiTelemetry = await get("/api/telemetry", bearer);
      assertRedacted(apiTelemetry, "Bearer telemetry");
      assert.match(apiTelemetry, /"imei":"860000\*{9}"/);
      assert.match(apiTelemetry, /"wanIpv4":"198\.51\.\*\.\*"/);
      assert.match(apiTelemetry, /"sensitiveRedacted":true/);
      assertRedacted(await get("/api/topology", bearer), "Bearer topology");

      // MCP tools and resources
      assertRedacted(await mcp("tools/call", { name: "get_cpe_telemetry", arguments: {} }), "MCP telemetry");
      assertRedacted(await mcp("tools/call", { name: "list_terminal_topology", arguments: {} }), "MCP topology");
      assertRedacted(await mcp("resources/read", { uri: "fengsui://telemetry/latest" }), "MCP telemetry resource");
      assertPlain(await get("/api/telemetry", open), "unmasked token's telemetry");
      assertPlain(await get("/api/topology", open), "unmasked token's topology");
      assertPlain(await mcpAs(open, "resources/read", { uri: "fengsui://telemetry/latest" }), "unmasked token's resource");
      // Both tokens at once: neither call takes the other's masking. The result says whether it was masked
      const structured = (text: string) => (JSON.parse(text) as { result: { structuredContent: Record<string, unknown> } }).result.structuredContent;
      for (const name of ["get_cpe_telemetry", "list_terminal_topology"]) {
        const params = { name, arguments: {} };
        const [masked, plain] = await Promise.all([mcp("tools/call", params), mcpAs(open, "tools/call", params)]);
        assertRedacted(masked, `${name} masked`);
        assertPlain(plain, `${name} unmasked`);
        assert.equal(structured(masked)["identifiersMasked"], true);
        assert.match(String(structured(masked)["maskingNotice"]), /under FengSui settings → Tokens & AI\.$/);
        assert.deepEqual([structured(plain)["identifiersMasked"], structured(plain)["maskingNotice"]], [undefined, undefined]);
      }
      assert.equal(structured(await mcp("tools/call", { name: "get_cpe_session_status", arguments: {} }))["identifiersMasked"], undefined, "nothing masked, nothing said");

      // SSE: the initial snapshot and every later broadcast follow the subscriber's credentials
      const webSse = openSse(await fetch(`${base}/api/events`, { headers: cookie }));
      const apiSse = openSse(await fetch(`${base}/api/events`, { headers: bearer }));
      const openSseStream = openSse(await fetch(`${base}/api/events`, { headers: open }));
      streams.push(webSse, apiSse, openSseStream);
      assertPlain(await openSseStream.next("hello"), "unmasked token's SSE hello");
      assertPlain(await openSseStream.next("telemetry"), "unmasked token's SSE snapshot");
      assertPlain(await webSse.next("telemetry"), "web SSE snapshot");
      assertRedacted(await apiSse.next("hello"), "Bearer SSE hello");
      assertRedacted(await apiSse.next("telemetry"), "Bearer SSE snapshot");
      await stack.monitor.refreshTelemetry({ ignoreCooldown: true });
      await stack.monitor.refreshTopology({ ignoreCooldown: true });
      assertPlain(await webSse.next("telemetry"), "web SSE telemetry");
      assertPlain(await webSse.next("topology"), "web SSE topology");
      assertPlain(await openSseStream.next("telemetry"), "unmasked token's SSE telemetry");
      assertRedacted(await apiSse.next("telemetry"), "Bearer SSE telemetry");
      assertRedacted(await apiSse.next("topology"), "Bearer SSE topology");
      await Promise.all(streams.splice(0).map((s) => s.close()));

      // .env is where a token without a setting started: editing it later changes no token already there
      writeEnv(dir, { ...env, REDACT_SENSITIVE_IN_API: "false" });
      const reload = await fetch(`${base}/api/session/reset-breaker`, {
        method: "POST",
        headers: { ...bearer, "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: '{"confirm":true}',
      });
      assert.equal(reload.status, 200);
      assertRedacted(await get("/api/telemetry", bearer), "Bearer telemetry after reload");
      const imported = stack.settings.listTokens().find((token) => token.imported);
      assert.ok(imported);
      stack.settings.setTokenMasking(imported.id, false);
      assertPlain(await get("/api/telemetry", bearer), "Bearer telemetry once its own masking is off");
      assertPlain(await mcp("tools/call", { name: "get_cpe_telemetry", arguments: {} }), "MCP telemetry once its own masking is off");
    } finally {
      await Promise.all(streams.map((s) => s.close().catch(() => undefined)));
      await stack.close();
      removeTempDir(dir);
    }
  });

  it("gives a token from before its own masking the real values after an upgrade with REDACT_SENSITIVE_IN_API=false, and masks for an MCP caller that says nothing", async () => {
    const cpe = createIdentifiedCpe();
    const dir = tempDir("fengsui-mask-upgrade-");
    const envPath = writeEnv(dir, privacyEnv(dir, cpe.password, false));
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    const cipher = new StorageCipher(config.dataEncryptionKey);
    const old = new ConsoleSettings({ filePath: config.settingsFile, cipher });
    old.importFromEnv(config);
    await old.flush();
    const file = cipher.readJsonFile<{ tokens: Array<Record<string, unknown>> }>(config.settingsFile)!;
    for (const token of file.tokens) delete token["redact"];
    cipher.writeJsonFile(config.settingsFile, file);

    const stack = createFengSuiRuntime({ config, envPath, fetchImpl: cpe.fetchImpl, log: () => undefined });
    try {
      const bound = await startServeDaemon(stack);
      assert.ok(bound);
      await waitFor(() => stack.monitor.getCachedTelemetry() !== null, "seed sweep");
      const res = await fetch(`http://${bound.host}:${bound.port}/api/telemetry`, { headers: { Authorization: "Bearer runtime_api_token_v1" } });
      assert.match(await res.text(), /860000000000000/);

      const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_cpe_telemetry", arguments: {} } });
      const [unsaid, open] = await Promise.all([{}, { redact: false }].map(async (opts) => JSON.stringify((await stack.mcpServer.handleHttpMessage(call, {}, { permissions: [], ...opts })).body)));
      assert.doesNotMatch(unsaid ?? "", RAW_IDENTIFIERS);
      assert.match(unsaid ?? "", /<REDACTED>/);
      assert.match(open ?? "", /860000000000000/);
    } finally {
      await stack.close();
      removeTempDir(dir);
    }
  });

  it("drops telemetry and topology a v1.0.0 daemon cached already masked, instead of showing them as real", async () => {
    const cpe = createIdentifiedCpe();
    const dir = tempDir("fengsui-legacy-cache-");
    const envPath = writeEnv(dir, privacyEnv(dir, cpe.password, true));
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    const open = () => createFengSuiRuntime({ config, envPath, fetchImpl: cpe.fetchImpl, log: () => undefined });
    try {
      const first = open();
      const telemetry = await first.monitor.refreshTelemetry();
      await first.monitor.refreshTopology();
      await first.close();
      assert.ok(telemetry);

      const restarted = open();
      assert.equal(restarted.monitor.getCachedTelemetry()?.device.imei, "860000000000000", "a plain cache survives a restart");
      assert.equal(restarted.monitor.getCachedTopology()?.hosts[0]?.displayName, "Demo-Laptop");
      await restarted.close();

      const legacy = new EncryptedStateStore({ filePath: config.stateFile, encryptionKey: config.dataEncryptionKey });
      legacy.load();
      legacy.update({ latestTelemetry: redactTelemetry(telemetry) });
      await legacy.flushAsync();

      const upgraded = open();
      assert.equal(upgraded.monitor.getCachedTelemetry(), null);
      assert.equal(upgraded.monitor.getCachedTopology(), null);
      await upgraded.close();
    } finally {
      removeTempDir(dir);
    }
  });
});

describe("Device access control through the daemon (REST, MCP)", () => {
  /** The test client connects from 127.0.0.1, so the "laptop" host carries that address to stand for the requester. */
  const ACCESS_HOSTS = JSON.stringify([
    { MACAddress: "00:00:5E:00:53:01", HostName: "nas", IPAddress: "192.168.8.10", Active: true, InterfaceType: "Ethernet", EthernetSpeed: 1000, IsLocalDevice: true },
    { MACAddress: "00:00:5E:00:53:02", HostName: "laptop", IPAddress: "127.0.0.1", Active: true, InterfaceType: "Wireless", Frequency: "5GHz", rate: 866 },
    { MACAddress: "00:00:5E:00:53:03", HostName: "phone", IPAddress: "192.168.8.30", Active: true, InterfaceType: "Wireless", Frequency: "5GHz", rate: 866 },
  ]);

  async function startAccessStack(extraEnv: Record<string, string> = {}, firewall = false, fault?: (p: string, method: string) => StrictFault | undefined) {
    const cpe = createStrictCpe({ lan: firewall, fault: (p, method) => {
      const problem = fault?.(p, method);
      if (problem) return problem;
      if (method !== "GET") return undefined;
      if (p === "/api/system/HostInfo") return { body: ACCESS_HOSTS };
      if (firewall && p === "/api/device/information") return { body: "<response><DeviceName>HiLink Lab</DeviceName><SoftwareVersion>1</SoftwareVersion></response>" };
      if (firewall && p === "/api/global/module-switch") return { body: "<response><fw_macfilter_enabled>1</fw_macfilter_enabled></response>" };
      return undefined;
    } });
    const dir = tempDir("fengsui-access-");
    const envPath = writeEnv(dir, { ...privacyEnv(dir, cpe.password, true), ...extraEnv });
    const stack = createFengSuiRuntime({ config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl: cpe.fetchImpl, log: () => undefined });
    const bound = await startServeDaemon(stack);
    assert.ok(bound);
    const base = `http://${bound.host}:${bound.port}`;
    await waitFor(() => stack.monitor.getCachedTopology() !== null && stack.monitor.getCachedAccessControl() !== null, "seed sweep");
    if (firewall) {
      await waitFor(() => stack.monitor.getDeviceProbe() !== null, "startup probe");
      if (stack.scheduler.device.writeState("firewallMacFilter") !== "unsupported") {
        await waitFor(() => !!stack.monitor.getCachedAccessControl()?.firewallMacFilter, "firewall catch-up after identification");
      }
    }
    await waitFor(() => stack.scheduler.getStatus().queueDepth === 0 && !cpe.isSlotTaken(), "seed sweep complete");
    const mcp = async (method: string, params: Record<string, unknown>): Promise<string> =>
      JSON.stringify(await stack.mcpServer.handleRawJsonMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), stack.settings.resolveBearer("runtime_api_token_v1")?.redact));
    const close = async (): Promise<void> => {
      await stack.close();
      removeTempDir(dir);
    };
    return { cpe, stack, base, mcp, close, dir };
  }

  const hostListPath = "/api/system/HostInfo", nicknamePath = "/api/lan/changedevicename";
  const labelRow = { ID: "unit.8.", MACAddress: "02:00:5E:10:00:09", HostName: "Example printer", ActualName: "Library", Active: false };
  /** The same device on a router whose list names no record to rename: identification finds no sign of renaming, so a name stays in FengSui. */
  const { ID: _recordId, ...unnamedRow } = labelRow;
  const hostList = (...rows: object[]) => ({ body: JSON.stringify(rows) });
  /** The start-up identification is done (what a name may do goes by it) and no session is open. */
  const identified = async ({ stack, cpe }: Pick<Awaited<ReturnType<typeof startAccessStack>>, "stack" | "cpe">): Promise<void> => {
    await waitFor(() => stack.monitor.getDeviceProbe() !== null, "startup probe");
    await waitFor(() => stack.scheduler.getStatus().queueDepth === 0 && !cpe.isSlotTaken(), "no session open");
  };
  it("round-trips an opaque device nickname revision over redacted REST and MCP without returning a name", async () => {
    let names = new Map<string, string>();
    const { stack, cpe, mcp, base, close } = await startAccessStack({
      MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true",
    }, true, p => p === hostListPath ?
      hostList({ ...labelRow, ActualName: names.get(labelRow.ID) ?? labelRow.ActualName }) : undefined);
    names = cpe.router.nicknames;
    try {
      const headers = { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json" };
      const post = (body: object) => fetch(base + "/api/control/device-nickname", { method: "POST", headers, body: JSON.stringify(body) });
      const call = (name: string, args: object) => mcp("tools/call", { name, arguments: args });
      await stack.monitor.refreshTopology({ ignoreCooldown: true });
      const topology = await (await fetch(base + "/api/topology", { headers })).text();
      const revision = stack.monitor.getCachedTopology()?.hosts[0]?.nickname?.revision;
      assert.ok(revision && topology.includes(revision));
      const namesPattern = /unit\.8\.|Example printer|Library|Studio|02:00:5E:10:00:09/i;
      assert.doesNotMatch(topology, namesPattern);
      const change = { revision, nickname: "Studio" };
      const sessions = cpe.stats.challengeCalls;
      assert.equal((await post({ ...change, confirm: true, restore: true })).status, 400);
      assert.match(await (await post(change)).text(), /requires explicit .*confirm: true/);
      assert.match(await call("set_device_nickname", change), /CONFIRMATION_REQUIRED/);
      assert.equal(cpe.stats.challengeCalls, sessions);
      const renamed = await post({ ...change, confirm: true });
      assert.equal(renamed.status, 200);
      const reply = await renamed.text();
      assert.match(reply, /"verified":true/);
      assert.doesNotMatch(reply, namesPattern);
      const next = stack.monitor.getCachedTopology()?.hosts[0]?.nickname;
      const list = await call("list_terminal_topology", {});
      assert.ok(next?.canRestore && next.revision !== revision && list.includes(next.revision));
      assert.doesNotMatch(list, namesPattern);
      const restored = await call("set_device_nickname", { revision: next.revision, restore: true, confirm: true });
      assert.match(restored, /"verified":true/);
      assert.doesNotMatch(restored, namesPattern);
      assert.equal(names.get(labelRow.ID), labelRow.HostName);
      assert.equal(cpe.stats.writes.length, 2);
    } finally { await close(); }
  });

  it("does not offer the device nickname tool to an MCP client without access-control permission", async () => {
    const { cpe, mcp, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_EXPERIMENTAL: "true" }, true,
      p => p === hostListPath ? hostList(labelRow) : undefined);
    try {
      assert.doesNotMatch(await mcp("tools/list", {}), /set_device_nickname/);
      const sessions = cpe.stats.challengeCalls;
      await mcp("tools/call", { name: "set_device_nickname", arguments: { revision: "a".repeat(64), nickname: "Desk", confirm: true } });
      assert.equal(cpe.stats.challengeCalls, sessions);
      assert.equal(cpe.stats.writes.length, 0);
    } finally { await close(); }
  });

  it("versions an offline device nickname, verifies one write, updates the shared topology and restores the original", async () => {
    let names = new Map<string, string>();
    const { stack, cpe, close } = await startAccessStack({}, true, p => p === hostListPath ?
      hostList({ ...labelRow, ActualName: names.get(labelRow.ID) ?? labelRow.ActualName }) : undefined);
    names = cpe.router.nicknames;
    try {
      const audit: ControlAuditEvent[] = [];
      stack.scheduler.on("control:audit", e => audit.push(e));
      const original = await stack.monitor.refreshTopology({ ignoreCooldown: true });
      const draft = original?.hosts[0]?.nickname;
      assert.ok(draft?.canRestore);
      assert.match(draft.revision, /^[a-f0-9]{64}$/);
      assert.doesNotMatch(JSON.stringify(original), /unit\.8\.|Example printer/);
      assert.doesNotMatch(JSON.stringify(stack.monitor.getDeviceProbe()), /unit\.8\.|Library|Example printer/);
      const change = { revision: draft.revision, nickname: "Studio & Lab" };
      const count = cpe.stats.challengeCalls;
      await assert.rejects(async () => stack.controls.setDeviceNickname(change, false), /confirm/i);
      assert.equal(cpe.stats.challengeCalls, count);
      const reads = cpe.count(hostListPath);
      const result = await stack.controls.setDeviceNickname(change, true);
      assert.deepEqual(result, { changed: true, verified: true });
      assert.equal(cpe.stats.challengeCalls, count + 1);
      assert.equal(cpe.count(hostListPath), reads + 2);
      assert.equal(cpe.stats.writes.length, 1);
      assert.equal(cpe.stats.writes[0]?.path, nicknamePath);
      assert.match(cpe.stats.writes[0]!.body, /<request><ID>unit\.8\.<\/ID><ActualName>Studio &amp; Lab<\/ActualName><\/request>$/);
      const patched = stack.monitor.getCachedTopology();
      const host = patched?.hosts[0];
      assert.equal(host?.displayName, change.nickname);
      assert.equal(patched?.capturedAtMs, original?.capturedAtMs);
      assert.equal(original?.hosts[0]?.displayName, "Library");
      assert.ok(host.nickname?.revision && host.nickname.revision !== change.revision);
      assert.doesNotMatch(JSON.stringify(audit), /Studio|Library|printer|unit\.8\./);
      await assert.rejects(stack.controls.setDeviceNickname({ ...change, nickname: "Unknown" }, true), /refresh|again/i);
      assert.deepEqual(await stack.controls.setDeviceNickname({ ...change, revision: host.nickname.revision }, true),
        { changed: false, verified: true });
      assert.equal(cpe.stats.writes.length, 1);
      assert.deepEqual(await stack.controls.setDeviceNickname({ revision: host.nickname.revision, restore: true }, true),
        { changed: true, verified: true });
      assert.equal(cpe.count(nicknamePath, "POST"), 2);
      assert.equal(stack.monitor.getCachedTopology()?.hosts[0]?.displayName, "Example printer");
      assert.equal(stack.monitor.getCachedTopology()?.hosts[0]?.nickname?.canRestore, false);
    } finally { await close(); }
  });

  it("refuses a stale, replaced or ambiguous device nickname and a mid-session opt-out", async () => {
    let rows = [labelRow];
    let interrupt: (() => void) | null = null;
    const { stack, cpe, close } = await startAccessStack({}, true, p => {
      if (p !== hostListPath) return;
      interrupt?.();
      return hostList(...rows);
    });
    try {
      const draft = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))?.hosts[0]?.nickname;
      assert.ok(draft);
      const write = () => stack.controls.setDeviceNickname({ revision: draft.revision, nickname: "Studio" }, true);
      for (rows of [[], [labelRow, labelRow], [{ ...labelRow, ID: "unit.9." }],
        [{ ...labelRow, HostName: "Replacement" }], [{ ...labelRow, ActualName: "Changed elsewhere" }],
        [{ ...labelRow, MACAddress: "02:00:5E:10:00:0A" }]]) await assert.rejects(write(), /refresh|again/i);
      rows = [labelRow];
      interrupt = () => {
        interrupt = null;
        stack.scheduler.device.setDisabledWrites([{ model: "HiLink Lab", feature: "deviceNickname" }]);
      };
      await assert.rejects(write());
      const n = cpe.stats.challengeCalls;
      await assert.rejects(write());
      assert.equal(cpe.stats.challengeCalls, n);
      assert.equal(cpe.stats.writes.length, 0);
      assert.equal((await stack.monitor.refreshTopology({ ignoreCooldown: true }))?.hosts[0]?.nickname, undefined);
    } finally { await close(); }
  });

  for (const result of ["mismatch", "unknown"] as const) {
    it(`marks a device nickname readback as ${result} without retrying or claiming the requested label`, async () => {
      let sent = false;
      const { stack, cpe, close } = await startAccessStack({}, true, p => {
        if (p === nicknamePath) sent = true;
        if (p === hostListPath) return sent && result === "unknown" ? { cpeError: "100003" } : hostList(labelRow);
        return undefined;
      });
      try {
        const draft = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))?.hosts[0]?.nickname;
        assert.ok(draft);
        assert.deepEqual(await stack.controls.setDeviceNickname({ revision: draft.revision, nickname: "Studio" }, true),
          { changed: false, verified: false });
        assert.notEqual(stack.monitor.getCachedTopology()?.hosts[0]?.displayName, "Studio");
        assert.equal(cpe.count(nicknamePath, "POST"), 1);
        assert.equal(stack.scheduler.genericWrites.at(-1)?.readback, result);
      } finally { await close(); }
    });
  }

  for (const generic of [false, true]) {
    it(`saves the device nickname only in encrypted local state on an ID-less list of ${generic ? "another model" : "the H168-383"}`, async () => {
      const { stack, cpe, close, dir } = await startAccessStack({}, generic);
      try {
        await identified({ stack, cpe });
        const first = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))?.hosts[0];
        assert.ok(first?.nickname && first.nickname.mode === "local");
        const draft = { revision: first.nickname.revision, nickname: "Studio" };
        const count = cpe.stats.challengeCalls;
        await assert.rejects(stack.controls.setDeviceNickname(draft, false), /confirm/i);
        await assert.rejects(stack.controls.setDeviceNickname({ ...draft, revision: "a".repeat(64) }, true));
        const audit: ControlAuditEvent[] = [];
        stack.scheduler.on("control:audit", e => audit.push(e));
        const result = await stack.controls.setDeviceNickname(draft, true);
        assert.deepEqual(result, { changed: true, verified: true, storage: "local" });
        assert.ok(audit.some(e => e.action === "device_nickname.local" && e.outcome === "applied"));
        assert.doesNotMatch(JSON.stringify(audit), /Studio|Library|printer|unit\.8\./);
        assert.equal(stack.monitor.getCachedTopology()?.hosts[0]?.displayName, "Studio");
        assert.equal(cpe.stats.challengeCalls, count);
        await assert.rejects(stack.controls.setDeviceNickname(draft, true), /refresh|again/i);
        const config = loadConfig({ envPath: path.join(dir, ".env"), ignoreProcessEnv: true });
        const saved = new EncryptedStateStore({ filePath: config.stateFile, encryptionKey: config.dataEncryptionKey }).load();
        assert.equal(saved.localNicknames.length, 1);
        assert.equal(saved.localNicknames[0]?.name, "Studio");
        assert.doesNotMatch(fs.readFileSync(config.stateFile, "utf8"), /Studio|Library/);
        const next = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))?.hosts[0];
        assert.ok(next?.nickname?.canRestore && next.displayName === "Studio");
        const before = cpe.stats.challengeCalls;
        await stack.controls.setDeviceNickname({ revision: next.nickname.revision, restore: true }, true);
        assert.equal(stack.monitor.getCachedTopology()?.hosts[0]?.displayName, first.displayName);
        assert.equal(stack.core.stateStore.getState().localNicknames.length, 0);
        assert.equal(cpe.stats.challengeCalls, before);
        assert.equal(cpe.stats.writes.length, 0);
      } finally { await close(); }
    });
  }

  for (const choice of ["router", "local", "same", "rename again", "refused again"] as const) {
    it(`reconciles an explicitly unsupported device nickname after reconnect (${choice})`, async () => {
      let refuse = false;
      let names = new Map<string, string>();
      const { stack, cpe, close, base, mcp } = await startAccessStack({}, true, p => {
        if (p === nicknamePath && refuse) return { cpeError: "100002" };
        if (p === hostListPath) return hostList({ ...labelRow, ActualName: names.get(labelRow.ID) ?? labelRow.ActualName });
        return undefined;
      });
      names = cpe.router.nicknames;
      try {
        const live = async () => (await stack.monitor.refreshTopology({ ignoreCooldown: true }))!.hosts[0]!;
        const cached = () => stack.monitor.getCachedTopology()!.hosts[0]!;
        const native = await live();
        assert.ok(native.nickname);
        await stack.controls.setDeviceNickname({ revision: native.nickname.revision, nickname: "Desk" }, true);
        assert.equal(names.get(labelRow.ID), "Desk");
        assert.equal(stack.core.stateStore.getState().localNicknames.length, 0);
        refuse = true;
        const prior = cached().nickname!.revision;
        const result = await stack.controls.setDeviceNickname({ revision: prior, nickname: "Studio" }, true);
        assert.deepEqual(result, { changed: true, verified: true, storage: "local" });
        assert.equal(cpe.count(nicknamePath, "POST"), 2);
        const local = await live();
        assert.equal(local.displayName, "Studio");
        assert.equal(local.nickname?.mode, "local");
        await assert.rejects(stack.controls.setDeviceNickname({ revision: prior, nickname: "Other" }, true));
        assert.equal(cpe.count(nicknamePath, "POST"), 2);
        stack.scheduler.pauseConnection(15);
        await assert.rejects(stack.controls.setDeviceNickname({ revision: local.nickname.revision, nickname: "Stale" }, true));
        stack.scheduler.resumeConnection();
        refuse = choice === "refused again";
        names.set(labelRow.ID, choice === "same" ? "Studio" : "Library");
        assert.ok(await stack.monitor.identifyDevice());
        const current = await live();
        assert.equal(current.displayName, "Studio");
        assert.equal(cpe.count(nicknamePath, "POST"), 2);
        if (choice === "same") {
          assert.equal(current.nickname?.mode, undefined);
          assert.equal(stack.core.stateStore.getState().localNicknames.length, 0);
          return;
        }
        assert.equal(current.nickname?.mode, "conflict");
        assert.equal(current.nickname.routerName, "Library");
        const headers = { Authorization: "Bearer runtime_api_token_v1" };
        for (const body of [await (await fetch(base + "/api/topology", { headers })).text(),
          await mcp("tools/call", { name: "list_terminal_topology", arguments: {} })]) {
          assert.doesNotMatch(body, /Studio|Library|Desk|printer|unit\.8\./);
          assert.ok(body.includes(current.nickname.revision));
        }
        const revision = current.nickname.revision;
        await assert.rejects(stack.controls.setDeviceNickname({ revision, nickname: "Overwrite" }, true));
        await assert.rejects(stack.controls.setDeviceNickname({ revision, restore: true }, true));
        const resolve = () => stack.controls.setDeviceNickname({ revision, resolve: choice === "router" ? "router" : "local" }, true);
        if (choice === "rename again") {
          names.set(labelRow.ID, "Changed elsewhere");
          await assert.rejects(resolve(), /refresh|again/i);
          assert.equal((await live()).nickname?.routerName, "Changed elsewhere");
          assert.equal(cpe.count(nicknamePath, "POST"), 2);
          return;
        }
        const answer = await resolve();
        assert.equal(cpe.count(nicknamePath, "POST"), choice === "router" ? 2 : 3);
        if (choice === "refused again") {
          assert.equal(answer.storage, "local");
          assert.equal((await live()).nickname?.mode, "local");
          assert.equal(cached().displayName, "Studio");
          return;
        }
        assert.equal(cached().displayName, choice === "router" ? "Library" : "Studio");
        assert.equal(cached().nickname?.mode, undefined);
        assert.equal(names.get(labelRow.ID), cached().displayName);
        assert.ok(answer.verified);
        assert.equal(stack.core.stateStore.getState().localNicknames.length, 0);
        await assert.rejects(resolve());
      } finally { await close(); }
    });
  }

  for (const failure of ["disabled", "100003", "100004", "100006", "list"] as const) {
    it(`does not silently switch to a local device nickname on ${failure}`, async () => {
      let mutate = false;
      const { stack, cpe, close } = await startAccessStack({}, true, p => {
        if (p === hostListPath) return mutate && failure === "list" ? { cpeError: "100002" } : hostList(labelRow);
        if (p === nicknamePath) return { cpeError: failure };
        return undefined;
      });
      try {
        const draft = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))?.hosts[0]?.nickname;
        assert.ok(draft);
        if (failure === "disabled") stack.scheduler.device.setDisabledWrites([{ model: "HiLink Lab", feature: "deviceNickname" }]);
        mutate = true;
        await assert.rejects(stack.controls.setDeviceNickname({ revision: draft.revision, nickname: "Studio" }, true));
        assert.equal(stack.core.stateStore.getState().localNicknames.length, 0);
        assert.equal(stack.monitor.getCachedTopology()?.hosts[0]?.displayName, "Library");
        assert.equal(cpe.count(nicknamePath, "POST"), failure === "disabled" || failure === "list" ? 0 : 1);
      } finally { await close(); }
    });
  }

  it("rejects stale device nickname resolution before opening a router session and describes both choices in MCP", async () => {
    const { stack, cpe, mcp, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true" }, true,
      p => p === hostListPath ? hostList(labelRow) : undefined);
    try {
      const row = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))!.hosts[0]!;
      const sessions = cpe.stats.challengeCalls;
      for (const revision of [row.nickname!.revision, "a".repeat(64)]) {
        await assert.rejects(stack.controls.setDeviceNickname({ revision, resolve: "router" }, true));
      }
      assert.equal(cpe.stats.challengeCalls, sessions);
      const list = JSON.parse(await mcp("tools/list", {})) as { result: { tools: { name: string; inputSchema: { properties: Record<string, { enum?: string[] }> } }[] } };
      const tool = list.result.tools.find(t => t.name === "set_device_nickname");
      assert.deepEqual(tool?.inputSchema.properties["resolve"]?.enum, ["router", "local"]);
    } finally { await close(); }
  });

  it("serializes concurrent device nickname choices, leaving a failed local save editable", async () => {
    const { stack, cpe, close } = await startAccessStack({}, false, p => p === hostListPath ? hostList(unnamedRow) : undefined);
    try {
      await identified({ stack, cpe });
      const row = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))!.hosts[0]!;
      assert.equal(row.nickname?.mode, "local");
      const revision = row.nickname.revision;
      const count = cpe.stats.challengeCalls;
      const store = stack.core.stateStore;
      const persist = store.saveNicknames;
      store.saveNicknames = async () => { throw new Error("disk full"); };
      await assert.rejects(stack.controls.setDeviceNickname({ revision, nickname: "Desk" }, true));
      assert.equal(store.getState().localNicknames.length, 0);
      assert.equal(stack.monitor.getCachedTopology()!.hosts[0]!.displayName, "Library");
      store.saveNicknames = persist;
      const edits = await Promise.allSettled(["Office", "Drawer"].map(nickname => stack.controls.setDeviceNickname({ revision, nickname }, true)));
      assert.deepEqual(edits.map(e => e.status), ["fulfilled", "rejected"]);
      assert.equal(cpe.stats.challengeCalls, count);
      assert.equal(store.getState().localNicknames[0]?.name, "Office");
      assert.equal(stack.monitor.getCachedTopology()!.hosts[0]!.displayName, "Office");
      assert.equal(cpe.stats.writes.length, 0);
    } finally { await close(); }
  });

  for (const exact of [true, false]) {
    it(`compares the real device nickname before display sanitizing (same ${exact})`, async () => {
      const actual = "NAS 192.168.1.20";
      const chosen = exact ? actual : "NAS 192.168.8.20";
      const { stack, cpe, close } = await startAccessStack({}, true,
        p => p === hostListPath ? hostList({ ...labelRow, ActualName: actual }) : undefined);
      try {
        const store = stack.core.stateStore;
        await store.saveNicknames([{ router: stack.scheduler.nicknameScope!, mac: labelRow.MACAddress, name: chosen }]);
        const snapshot = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))!;
        assert.equal(snapshot.hosts[0]!.nickname?.mode, exact ? undefined : "conflict");
        if (!exact) {
          const option = snapshot.hosts[0]!.nickname!;
          assert.equal(option.routerNameMasked, true);
          assert.equal(option.routerName, undefined);
          assert.equal(redactTopology(snapshot).hosts[0]!.nickname?.routerNameMasked, undefined);
        }
        assert.equal(store.getState().localNicknames.length, exact ? 0 : 1);
        assert.equal(JSON.stringify(redactTopology(snapshot)).includes("NAS"), false);
        assert.equal(cpe.count(nicknamePath, "POST"), 0);
      } finally { await close(); }
    });
  }

  for (const masked of [true, false]) {
    it(`rechecks the device nickname label after a failed cleanup (masked ${masked})`, async () => {
      let names = new Map<string, string>();
      const privateName = "NAS 192.168.1.20";
      const chosen = masked ? privateName : "Studio";
      const { stack, cpe, close } = await startAccessStack({}, true, p => p === hostListPath ?
        hostList({ ...labelRow, ActualName: names.get(labelRow.ID) ?? (masked ? "Library" : privateName) }) : undefined);
      names = cpe.router.nicknames;
      try {
        const store = stack.core.stateStore;
        const persist = store.saveNicknames;
        await store.saveNicknames([{ router: stack.scheduler.nicknameScope!, mac: labelRow.MACAddress, name: chosen }]);
        const row = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))!.hosts[0]!;
        const current = () => stack.monitor.getCachedTopology()!.hosts[0]!.nickname!;
        store.saveNicknames = async () => { throw new Error("disk full"); };
        const written = await stack.controls.setDeviceNickname({ revision: row.nickname!.revision, resolve: "local" }, true);
        assert.equal(written.cleanupPending, true);
        store.saveNicknames = persist;
        await stack.controls.setDeviceNickname({ revision: current().revision, nickname: "NAS 192.168.8.20" }, true);
        const conflict = current();
        assert.equal(conflict.mode, "conflict");
        assert.equal(!!conflict.routerNameMasked, masked);
        assert.equal(conflict.routerName, masked ? undefined : "Studio");
        assert.equal(cpe.count(nicknamePath, "POST"), 1);
        await stack.monitor.refreshTopology({ ignoreCooldown: true });
        assert.deepEqual(current(), conflict);
      } finally { await close(); }
    });
  }

  it("keeps a verified device nickname write successful if local cleanup fails", async () => {
    let names = new Map<string, string>();
    const { stack, cpe, close } = await startAccessStack({}, true, p => p === hostListPath ?
      hostList({ ...labelRow, ActualName: names.get(labelRow.ID) ?? labelRow.ActualName }) : undefined);
    names = cpe.router.nicknames;
    try {
      const store = stack.core.stateStore;
      const persist = store.saveNicknames;
      await store.saveNicknames([{ router: stack.scheduler.nicknameScope!, mac: labelRow.MACAddress, name: "Study" }]);
      const row = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))!.hosts[0]!;
      const resolve = { revision: row.nickname!.revision, resolve: "local" as const };
      assert.equal(row.nickname?.mode, "conflict");
      store.saveNicknames = async () => { throw new Error("disk full"); };
      const result = await stack.controls.setDeviceNickname(resolve, true);
      assert.deepEqual(result, { changed: true, verified: true, cleanupPending: true });
      assert.equal(names.get(labelRow.ID), "Study");
      assert.equal(stack.monitor.getCachedTopology()!.hosts[0]!.nickname?.mode, "local");
      assert.equal(store.getState().localNicknames.length, 1);
      await assert.rejects(stack.controls.setDeviceNickname(resolve, true));
      store.saveNicknames = persist;
      const refreshed = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))!.hosts[0]!;
      assert.equal(refreshed.nickname?.mode, undefined);
      assert.equal(store.getState().localNicknames.length, 0);
      assert.equal(cpe.count(nicknamePath, "POST"), 1);
    } finally { await close(); }
  });

  it("retires the native device nickname selection on a definitive rejection even if local storage fails", async () => {
    const { stack, cpe, close } = await startAccessStack({}, true, p =>
      p === hostListPath ? hostList(labelRow) : p === nicknamePath ? { cpeError: "100002" } : undefined);
    try {
      const store = stack.core.stateStore;
      const persist = store.saveNicknames;
      const row = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))!.hosts[0]!;
      const change = { revision: row.nickname!.revision, nickname: "Study" };
      store.saveNicknames = async () => { throw new Error("disk full"); };
      await assert.rejects(stack.controls.setDeviceNickname(change, true), /disk full/);
      store.saveNicknames = persist;
      const local = stack.monitor.getCachedTopology()!.hosts[0]!;
      assert.equal(local.displayName, labelRow.ActualName);
      assert.equal(local.nickname?.mode, "local");
      await assert.rejects(stack.controls.setDeviceNickname(change, true));
      const saved = await stack.controls.setDeviceNickname({ ...change, revision: local.nickname!.revision }, true);
      assert.equal(saved.storage, "local");
      assert.equal(cpe.count(nicknamePath, "POST"), 1);
    } finally { await close(); }
  });

  for (const offlineFirst of [true, false]) {
    for (const operation of ["mac", "ipv4", "time", "wifi", "firewall", "group"]) {
      it(`uses the active name for duplicate MCP rows (${operation}, offline first ${offlineFirst})`, async () => {
        const macAddress = "00:00:5E:00:53:03", ipv4Address = "192.168.8.30";
        const rows = JSON.parse(ACCESS_HOSTS) as Array<Record<string, unknown>>;
        const old = { ...rows[2], Active: false, ActualName: "Obsolete", HostName: "Obsolete", IPAddress: "192.168.8.32" };
        if (offlineFirst) rows.unshift(old);
        else rows.push(old);
        const { stack, cpe, mcp, close } = await startAccessStack({
          MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true",
        }, true, p => p === hostListPath ? hostList(...rows) : undefined);
        try {
          const call = (tool: string, args: Record<string, unknown>) => mcp("tools/call", { name: tool, arguments: { ...args, confirm: true } });
          const response = operation === "wifi" ? await call("set_wifi_mac_filter", { mode: "deny", macAddresses: [macAddress] })
            : operation === "time" ? await call("manage_internet_time_rule", { action: "create", macAddress, weekMask: "0000011", startTime: "09:00", endTime: "23:00" })
            : operation === "group" ? await call("set_firewall_mac_filter", { add: [macAddress] })
            : operation === "firewall" ? await call("set_device_firewall_access", { action: "block", macAddress })
            : await call("set_device_internet_access", { action: "block", ...(operation === "mac" ? { macAddress } : { ipv4Address }) });
          assert.doesNotMatch(response, /"isError":\s*true/);
          const recorded = operation === "group" || operation === "firewall" ? stack.monitor.getFirewallJournal().firewallHistory :
            operation === "time" ? cpe.router.timeRules : cpe.router.macFilter;
          assert.doesNotMatch(JSON.stringify(recorded), /Obsolete/);
          assert.match(JSON.stringify(recorded), /phone/);
        } finally { await close(); }
      });
    }
  }

  for (const mode of ["local", "conflict", "disabled"] as const) {
    for (const operation of ["mac", "ipv4", "time", "replace", "add"] as const) {
      it(`keeps a local device nickname out of MCP router labels (${mode}, ${operation})`, async () => {
        const macAddress = "00:00:5E:00:53:03", ipv4Address = "192.168.8.30";
        const rows = JSON.parse(ACCESS_HOSTS) as Array<Record<string, unknown>>;
        if (mode !== "local") Object.assign(rows[2]!, { ID: labelRow.ID, ActualName: "phone" });
        const { stack, cpe, mcp, close } = await startAccessStack({
          MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true",
        }, true, p => p === hostListPath ? hostList(...rows) : undefined);
        try {
          const store = stack.core.stateStore;
          const name = "StudyAlias";
          if (mode === "disabled") stack.scheduler.device.setDisabledWrites([{ model: "HiLink Lab", feature: "deviceNickname" }]);
          await store.saveNicknames([{ router: stack.scheduler.nicknameScope!, mac: macAddress, name }]);
          const topology = (await stack.monitor.refreshTopology({ ignoreCooldown: true }))!;
          const selected = topology.hosts.find(host => host.macAddress === macAddress)!;
          assert.equal(selected.displayName, name);
          assert.equal(selected.nickname?.mode, mode === "disabled" ? undefined : mode);
          assert.doesNotMatch(JSON.stringify(redactTopology(topology)), /StudyAlias|phone/);
          const call = (tool: string, args: Record<string, unknown>) => mcp("tools/call", { name: tool, arguments: { ...args, confirm: true } });
          if (operation === "add") await call("set_wifi_mac_filter", { mode: "deny" });
          const response = operation === "add" || operation === "replace"
            ? await call("set_wifi_mac_filter", operation === "add" ? { add: [macAddress] } : { mode: "deny", macAddresses: [macAddress] })
            : operation === "time"
              ? await call("manage_internet_time_rule", { action: "create", ipv4Address, weekMask: "0000011", startTime: "09:00", endTime: "23:00" })
              : await call("set_device_internet_access", { action: "block", ...(operation === "mac" ? { macAddress } : { ipv4Address }) });
          assert.doesNotMatch(response, /"isError":\s*true/);
          const target = JSON.stringify(operation === "time" ? cpe.router.timeRules : cpe.router.macFilter);
          assert.doesNotMatch(target, /StudyAlias/);
          assert.match(target, /phone/);
        } finally { await close(); }
      });
    }
  }

  it("continues reading the topology when matching a device nickname cannot be saved", async () => {
    const { stack, cpe, close } = await startAccessStack({}, true, p => p === hostListPath ? hostList(labelRow) : undefined);
    try {
      const store = stack.core.stateStore;
      const scope = stack.scheduler.nicknameScope!;
      const persist = store.saveNicknames;
      await store.saveNicknames([{ router: scope, mac: labelRow.MACAddress, name: "Library" }]);
      store.saveNicknames = async () => { throw new Error("disk full"); };
      const read = () => stack.monitor.refreshTopology({ ignoreCooldown: true });
      const row = (await read())!.hosts[0]!;
      assert.equal(row.displayName, "Library");
      assert.equal(row.nickname?.mode, "local");
      assert.equal(store.getState().localNicknames.length, 1);
      store.saveNicknames = persist;
      assert.equal((await read())!.hosts[0]?.nickname?.mode, undefined);
      assert.equal(store.getState().localNicknames.length, 0);
      assert.equal(cpe.stats.writes.length, 0);
    } finally { await close(); }
  });

  it("never applies or offers a local device nickname when a driver coalesces duplicate MACs", async () => {
    const { stack, close } = await startAccessStack();
    try {
      const mac = labelRow.MACAddress;
      const wired = { mac, name: "Desktop", ipv4: "192.168.8.25", ipv6: [], link: "lan" as const, rssiDbm: null, connectedSec: null, leaseSec: null };
      const wifi = { ...wired, mac: mac.toLowerCase(), name: "Tablet", ipv4: "192.168.8.26", link: "wifi" as const };
      const store = stack.core.stateStore;
      await store.saveNicknames([{ router: stack.scheduler.nicknameScope!, mac, name: "StudyAlias" }]);
      for (const hosts of [[wired, wifi], [wifi, wired], [wired, ...Array.from({ length: 255 }, (_, i) =>
        ({ ...wired, mac: "02:00:5E:21:02:" + i.toString(16).padStart(2, "0") })), wifi], [wired]]) {
        const snap = await stack.monitor.nicknames.read(async () => driverTopologySnapshot(hosts));
        const first = snap!.hosts[0]!;
        assert.equal(first.displayName, hosts.length === 1 ? "StudyAlias" : hosts[0]!.name);
        assert.equal(first.nickname?.mode, hosts.length === 1 ? "local" : undefined);
      }
    } finally { await close(); }
  });

  for (const native of [true, false]) {
    for (const scenario of ["same", "masked", "hidden change"] as const) {
      it(`checks the reported name before binding a former nickname (${scenario}, native ${native})`, async () => {
        let actual = scenario === "same" ? "Den" : "NAS 192.168.1.20";
        const chosen = scenario === "same" ? "Den" : "NAS 192.168.8.20";
        const { stack, cpe, close } = await startAccessStack({}, native,
          p => p === hostListPath ? hostList({ ...(native ? labelRow : unnamedRow), ActualName: actual }) : undefined);
        try {
          await identified({ stack, cpe });
          const { monitor, scheduler, controls } = stack;
          const { stateStore } = scheduler;
          const model = scheduler.device.current!.model;
          const provisional = scheduler.routerKey(model);
          await stateStore.saveNicknames([{ router: provisional, mac: labelRow.MACAddress, name: chosen }]);
          scheduler.noteRouterModel(model, null, "test-radio-A");
          const refresh = async () => (await monitor.refreshTopology({ ignoreCooldown: true }))!.hosts[0]!;
          const entry = await refresh();
          assert.equal(entry.nickname?.needsBinding, true);
          const revision = entry.nickname.revision;
          if (scenario === "hidden change") {
            actual = "NAS 192.168.3.20";
            await assert.rejects(controls.setDeviceNickname({ revision, resolve: "router" }, true), /Refresh/);
            assert.equal(stateStore.getState().localNicknames[0]?.router, provisional);
            assert.notEqual((await refresh()).nickname?.revision, revision);
          } else if (scenario === "masked") {
            assert.equal(entry.nickname.routerNameMasked, true);
            assert.equal(entry.nickname.routerName, undefined);
            assert.ok(!JSON.stringify(entry).includes(actual));
            await controls.setDeviceNickname({ revision, resolve: "local" }, true);
            const next = monitor.getCachedTopology()!.hosts[0]!;
            assert.equal(next.nickname?.mode, native ? "conflict" : "local");
            assert.equal(next.displayName, chosen);
            assert.equal(stateStore.getState().localNicknames[0]?.router, scheduler.nicknameScope);
          } else {
            await controls.setDeviceNickname({ revision, resolve: "local" }, true);
            const next = monitor.getCachedTopology()!.hosts[0]!;
            assert.equal(next.nickname?.mode, native ? undefined : "local");
            assert.equal(next.nickname?.needsBinding, undefined);
            assert.equal(next.displayName, chosen);
            assert.equal(stateStore.getState().localNicknames.length, native ? 0 : 1);
            assert.equal((await refresh()).nickname?.mode, next.nickname?.mode);
          }
          assert.equal(cpe.count(nicknamePath, "POST"), 0);
        } finally { await close(); }
      });
    }
  }

  for (const change of ["first identifier", "missing model", "missing both", "missing identifier", "replacement", "missing info transport", "missing model transport", "missing model HTTP", "missing info HTTP"] as const) {
    it(`rechecks nickname ownership after the write preflight reports a ${change}`, async () => {
      let refuse = true;
      let changed = false;
      let actual = "Library";
      const { stack, cpe, close } = await startAccessStack({}, true, p => {
        if (p === nicknamePath && refuse) return { cpeError: "100002" };
        if (p === hostListPath) return hostList({ ...labelRow, ActualName: actual });
        if (p === "/api/device/basic_information" && changed && change === "missing model HTTP") return { httpStatus: 404 };
        if (p === "/api/device/information" && changed && change === "missing info HTTP") return { httpStatus: 503 };
        if (p === "/api/device/basic_information" && changed) return change === "missing model transport" ? "transport" : { body: "<response/>" };
        if (p === "/api/device/information") {
          if (changed && change === "missing info transport") return "transport";
          const model = changed && (change.startsWith("missing model") || change === "missing both") ? "" :
            "<DeviceName>HiLink Lab</DeviceName><SoftwareVersion>1</SoftwareVersion>";
          const id = changed ? change === "missing identifier" || change === "missing both" ? "" : "test-radio-B" :
            change === "first identifier" ? "" : "test-radio-A";
          return { body: `<response>${model}<Imei>${id}</Imei></response>` };
        }
        return;
      });
      try {
        const { monitor, scheduler, controls, stateStore } = stack;
        const live = async () => (await monitor.refreshTopology({ ignoreCooldown: true }))!.hosts[0]!;
        const native = await live();
        assert.ok(native.nickname);
        assert.equal((await controls.setDeviceNickname({ revision: native.nickname.revision, nickname: "Studio" }, true)).storage, "local");
        scheduler.pauseConnection(15);
        scheduler.resumeConnection();
        refuse = false;
        assert.ok(await monitor.identifyDevice());
        const current = await live();
        assert.equal(current.nickname?.mode, "conflict");
        const old = scheduler.nicknameScope;
        const count = cpe.count(nicknamePath, "POST");
        changed = true;
        await assert.rejects(controls.setDeviceNickname({ revision: current.nickname.revision, resolve: "local" }, true));
        assert.equal(cpe.count(nicknamePath, "POST"), count);
        assert.notEqual(scheduler.nicknameScope, old);
        actual = "Studio";
        const other = await live();
        if (change.startsWith("missing")) assert.equal(other.nickname, undefined);
        assert.equal(stateStore.getState().localNicknames.length, 1);
        assert.equal(stateStore.getState().localNicknames[0]?.router, old);
        actual = "Library";
        changed = false;
        if (change !== "first identifier") {
          assert.ok(await monitor.refreshTelemetry({ ignoreCooldown: true }));
          assert.equal((await live()).displayName, "Studio");
        } else {
          assert.equal(other.nickname?.needsBinding, true);
        }
      } finally { await close(); }
    });
  }

  for (const native of [false, true]) for (const identity of ["absent", "replacement", "matching identifier"] as const) {
    it(`suspends local names after a failed poll without a reported model (${identity}, the router ${native ? "can" : "cannot"} rename)`, async () => {
      let fail = false;
      const { stack, cpe, close } = await startAccessStack({}, false, p => {
        if (p === hostListPath) return hostList(native ? labelRow : unnamedRow);
        if (p === "/api/device/basic_information" && fail) return { body: "<response/>" };
        if (p === "/api/device/information") {
          const name = fail ? "" : "<DeviceName>H168-383</DeviceName><SoftwareVersion>4.4.0.1</SoftwareVersion>";
          const id = !fail || identity === "matching identifier" ? "test-radio-A" : identity === "replacement" ? "test-radio-B" : "";
          return { body: `<response>${name}<Imei>${id}</Imei></response>` };
        }
        if (p === "/api/device/signal" && fail) return { cpeError: "100003" };
        return undefined;
      });
      try {
        await identified({ stack, cpe });
        const { monitor, controls, scheduler, stateStore } = stack;
        const live = async () => (await monitor.refreshTopology({ ignoreCooldown: true }))!.hosts[0]!;
        await monitor.refreshTelemetry({ ignoreCooldown: true });
        const initial = await live();
        assert.equal(initial.nickname?.mode, native ? undefined : "local");
        // Where the router can rename, a local name is one saved before it could
        if (native) await stateStore.saveNicknames([{ router: scheduler.nicknameScope!, mac: labelRow.MACAddress, name: "Study" }]);
        else await controls.setDeviceNickname({ revision: initial.nickname!.revision, nickname: "Study" }, true);
        const saved = await live();
        assert.equal(saved.displayName, "Study");
        assert.equal(saved.nickname?.mode, native ? "conflict" : "local");
        fail = true;
        await monitor.refreshTelemetry({ ignoreCooldown: true }).catch(() => null);
        const next = await live();
        assert.equal(next.displayName, "Library");
        assert.equal(next.nickname, undefined);
        const { revision } = saved.nickname;
        await assert.rejects(controls.setDeviceNickname(native ? { revision, resolve: "local" } : { revision, restore: true }, true));
        assert.equal(stateStore.getState().localNicknames.length, 1);
        fail = false;
        await monitor.refreshTelemetry({ ignoreCooldown: true });
        assert.equal((await live()).displayName, "Study");
        assert.equal(cpe.stats.writes.length, 0, "a local name never goes to the router by itself");
      } finally { await close(); }
    });
  }

  for (const situation of ["probe", "replacement", "missing", "no identifier", "unknown at boot", "claim", "discard"] as const) {
    it(`binds local nicknames to a confirmed router when identity is incomplete (${situation})`, async () => {
      const late = situation === "claim" || situation === "discard";
      let modem = late || situation === "no identifier" || situation === "unknown at boot" ? "" : "test-radio-A";
      let fail = false;
      const cpe = createStrictCpe({ fault: p => {
        if (p === hostListPath) return hostList(unnamedRow);
        if (p === "/api/device/information") return { body: `<response><DeviceName>H168-383</DeviceName><SoftwareVersion>4.4.0.1</SoftwareVersion><Imei>${modem}</Imei></response>` };
        if (p === "/api/device/signal" && fail) return { cpeError: "100003" };
        return undefined;
      } });
      const dir = tempDir("fengsui-local-scope-");
      const envPath = writeEnv(dir, privacyEnv(dir, cpe.password, true));
      const stack = createFengSuiRuntime({ config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl: cpe.fetchImpl, log: () => undefined });
      const { monitor, scheduler, controls } = stack;
      const live = async () => (await monitor.refreshTopology({ ignoreCooldown: true }))!.hosts[0]!;
      const poll = () => monitor.refreshTelemetry({ ignoreCooldown: true });
      const reconnect = () => { scheduler.pauseConnection(15); scheduler.resumeConnection(); };
      try {
        const probe = await monitor.identifyDevice();
        assert.ok(probe);
        assert.doesNotMatch(JSON.stringify(probe), /test-radio-/);
        if (situation === "unknown at boot") {
          assert.equal((await live()).nickname, undefined);
          modem = "test-radio-A";
        }
        if (situation !== "probe") assert.ok(await poll());
        const initial = await live();
        assert.ok(initial.nickname);
        await controls.setDeviceNickname({ revision: initial.nickname.revision, nickname: "Study" }, true);
        const saved = await live();
        assert.equal(saved.displayName, "Study");
        if (situation === "missing" || situation === "replacement") {
          reconnect();
          modem = situation === "missing" ? "" : "test-radio-B";
          fail = true;
          await poll().catch(() => null);
          const again = await live();
          assert.equal(again.displayName, "Library");
          await assert.rejects(controls.setDeviceNickname({ revision: saved.nickname!.revision, restore: true }, true));
          if (situation === "missing") {
            assert.equal(again.nickname, undefined);
            fail = false;
            assert.ok(await poll());
            assert.equal((await live()).nickname, undefined);
          } else {
            assert.ok(again.nickname);
            await controls.setDeviceNickname({ revision: again.nickname.revision, nickname: "Den" }, true);
            fail = false;
            assert.ok(await poll());
            assert.equal((await live()).displayName, "Den");
          }
          modem = "test-radio-A";
          reconnect();
        } else if (situation === "no identifier") reconnect();
        if (late) {
          modem = "test-radio-A";
          assert.ok(await poll());
          const offer = await live();
          assert.equal(offer.displayName, "Library");
          assert.equal(offer.nickname?.mode, "conflict");
          assert.equal(offer.nickname.unboundName, "Study");
          assert.doesNotMatch(JSON.stringify(redactTopology(monitor.getCachedTopology()!)), /Study|Library/);
          await assert.rejects(controls.setDeviceNickname({ revision: saved.nickname!.revision, restore: true }, true));
          await controls.setDeviceNickname({ revision: offer.nickname.revision, resolve: situation === "claim" ? "local" : "router" }, true);
          const names = scheduler.stateStore.getState().localNicknames;
          assert.equal(names.length, situation === "claim" ? 1 : 0);
          if (names.length) assert.equal(names[0]!.router, scheduler.nicknameScope);
          reconnect();
        }
        assert.ok(await poll());
        assert.equal((await live()).displayName, situation === "discard" ? "Library" : "Study");
        assert.equal(cpe.stats.writes.length, 0);
      } finally { await stack.close(); removeTempDir(dir); }
    });
  }

  for (const native of [false, true]) it(`rejects ambiguous local device nickname drafts and never transfers a label between routers (the router ${native ? "can" : "cannot"} rename)`, async () => {
    const row = native ? labelRow : unnamedRow;
    let rows: object[] = [row];
    const { stack, cpe, close } = await startAccessStack({}, false, p => p === hostListPath ? hostList(...rows) : undefined);
    try {
      await identified({ stack, cpe });
      const live = async () => (await stack.monitor.refreshTopology({ ignoreCooldown: true }))!.hosts;
      const draft = (await live())[0]!.nickname!;
      assert.equal(draft.mode, native ? undefined : "local");
      const router = stack.scheduler.nicknameScope!;
      if (native) await stack.stateStore.saveNicknames([{ router, mac: labelRow.MACAddress, name: "Studio" }]);
      else await stack.controls.setDeviceNickname({ revision: draft.revision, nickname: "Studio" }, true);
      const named = (await live())[0]!;
      assert.equal(named.displayName, "Studio");
      const { revision } = named.nickname!;
      rows = [row, native ? { ...labelRow, ID: "unit.9." } : { ...row }];
      assert.ok((await live()).every(h => !h.nickname && h.displayName !== "Studio"));
      await assert.rejects(stack.controls.setDeviceNickname(native ? { revision, resolve: "local" } : { revision, restore: true }, true));
      rows = [row];
      stack.scheduler.noteRouterModel("H168-383", "4.4.0.1", "other-router");
      assert.equal((await live())[0]?.displayName, "Library");
      assert.deepEqual(stack.stateStore.getState().localNicknames.map(entry => [entry.router, entry.name]), [[router, "Studio"]], "kept, and still the former router's");
      assert.equal(cpe.stats.writes.length, 0);
    } finally { await close(); }
  });

  it("keeps a firewall mode change from silently clearing a table when REST or MCP omitted its rows", async () => {
    const { stack, cpe, mcp, base, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true" }, true);
    try {
      const initial = cpe.stats.challengeCalls;
      const body = { mode: "deny", confirm: true };
      const result = await fetch(base + "/api/control/firewall-mac-filter", {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal(result.status, 400);
      assert.match(await mcp("tools/call", { name: "set_firewall_mac_filter", arguments: body }), /VALIDATION_ERROR/);
      assert.equal(cpe.stats.challengeCalls, initial);
      assert.equal(stack.scheduler.genericWrites.length, 0);
      assert.match(await mcp("tools/call", { name: "set_firewall_mac_filter", arguments: { ...body, macAddresses: [] } }), /"verified":true/);
    } finally { await close(); }
  });

  it("audits an unconfirmed REST or MCP edit once without claiming success or recording a phantom MAC event", async () => {
    const fail = new Set(["/api/security/mac-filter", "/api/dhcp/static-addr-info"]);
    const posted = new Set<string>();
    const { stack, cpe, base, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true" }, true, (p, method) => {
      if (method === "POST" && fail.has(p)) posted.add(p);
      else if (method === "GET" && posted.delete(p)) return { cpeError: "100003" };
      return undefined;
    });
    try {
      const audit: ControlAuditEvent[] = [];
      stack.scheduler.on("control:audit", e => audit.push(e));
      const macAddress = "00:00:5E:00:53:03";
      const post = () => fetch(base + "/api/control/dhcp-reservation", {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reserve", macAddress, ipAddress: "192.168.8.30", confirm: true }),
      });
      assert.match(await (await post()).text(), /"verified":false/);
      assert.match(await (await post()).text(), /"changed":false/);
      const reply = await fetch(base + "/mcp", {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "set_firewall_mac_filter", arguments: { add: [macAddress], confirm: true } } }),
      });
      assert.match(await reply.text(), /"verified":false/);
      assert.equal(audit.length, 2, "a fully verified no-op stays quiet");
      assert.deepEqual(audit.map(e => e.actor.channel), ["token", "mcp"]);
      for (const e of audit) {
        assert.match(e.detail ?? "", /not checked/);
        assert.doesNotMatch(e.detail ?? "", /updated|00:00:5E/i);
      }
      for (const path of fail) assert.equal(cpe.count(path, "POST"), 1);
      assert.equal(stack.monitor.getCachedAccessControl()?.firewallHistory?.length ?? 0, 0);
    } finally { await close(); }
  });

  it("reports an unconfirmed native time rule when read-back is missing or still has the old table", async () => {
    for (const missing of [false, true]) {
      let posted = false;
      const { stack, cpe, base, close } = await startAccessStack({}, true, (p, method) => {
        if (p === "/api/timerule/timerule") {
          if (method === "POST") posted = true;
          else if (posted) return missing ? { cpeError: "100003" } : { body: "<response><TimeRuleMaxNum>16</TimeRuleMaxNum><TimeControlRules/></response>" };
        }
        return undefined;
      });
      try {
        const res = await fetch(base + "/api/control/time-rule", {
          method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json" },
          body: JSON.stringify({ action: "create", confirm: true, rule: { macAddress: "00:00:5E:00:53:03", name: "phone", weekMask: "1111111", startTime: "07:00", endTime: "20:00" } }),
        });
        assert.equal(res.status, 200);
        const value = await res.json() as { changed: boolean; verified: boolean };
        assert.deepEqual([value.changed, value.verified], [false, false]);
        assert.equal(stack.scheduler.genericWrites.at(-1)?.readback, missing ? "unknown" : "mismatch");
        assert.equal(cpe.count("/api/timerule/timerule", "POST"), 1);
      } finally { await close(); }
    }
  });

  it("gates new MAC writes on explicit evidence and keeps the H168-383 request sequence unchanged", async () => {
    // The rule for a write nobody filed: these two are verified on it by now (issue #999)
    const fileAgain = withoutRegistrations("H168-383", ["firewallMacFilter", "deviceNickname", "dhcpReservation", "ipFilter", "domainFilter", "portForward", "sipAlg"]);
    const { cpe, stack, mcp, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true" });
    try {
      // This router showed no firewall MAC filter and no DHCP table at identification: nothing opens, and no poll reads them
      await waitFor(() => stack.monitor.getDeviceProbe() !== null, "startup probe");
      await waitFor(() => stack.scheduler.getStatus().queueDepth === 0 && !cpe.isSlotTaken(), "the sweep after it");
      const dhcpReads = [cpe.count("/api/dhcp/settings"), cpe.count("/api/dhcp/static-addr-info")];
      assert.deepEqual(dhcpReads, [1, 1], "asked once each, by the identification");
      assert.equal(stack.scheduler.device.writeState("firewallMacFilter"), "unsupported");
      assert.doesNotMatch(await mcp("tools/list", {}), /set_firewall_mac_filter|set_device_firewall_access/);
      const n = cpe.stats.challengeCalls;
      await assert.rejects(stack.controls.setFirewallMacFilter({ kind: "mode", mode: "deny", entries: [] }, { requesterIp: null, confirm: true }));
      assert.equal(cpe.stats.challengeCalls, n);
      assert.equal(stack.scheduler.device.writeState("dhcpReservation"), "unsupported");
      assert.equal(await stack.monitor.readLanSettings("dhcp"), null);
      assert.deepEqual([cpe.count("/api/dhcp/settings"), cpe.count("/api/dhcp/static-addr-info")], dhcpReads);
      assert.equal(cpe.count("/api/security/mac-filter"), 0);
    } finally {
      fileAgain();
      await close();
    }
  });

  it("reads DHCP on demand, reserves one address once, reports a verified result and removes it over MCP", async () => {
    const { cpe, stack, base, mcp, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true" }, true);
    try {
      const macAddress = "00:00:5E:00:53:03";
      const post = (part: string, body: Record<string, unknown>) => fetch(base + "/api/" + part, {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify(body),
      });
      const reserve = { action: "reserve", macAddress, ipAddress: "192.168.8.30", name: "Study & desk", confirm: true };
      const path = "/api/dhcp/static-addr-info";
      const route = "control/dhcp-reservation";
      assert.equal(stack.scheduler.device.writeState("dhcpReservation"), "enabled");
      assert.match(await mcp("tools/list", {}), /get_lan_settings.*set_dhcp_reservation/s);
      const pool = await post("lan-settings/refresh", { section: "dhcp" });
      assert.equal(pool.status, 200);
      assert.match(await pool.text(), /"leaseSeconds":86400/);
      const sessions = cpe.stats.challengeCalls;
      for (const invalid of [{ ...reserve, confirm: false }, { ...reserve, ipAddress: "bad" }, { ...reserve, macAddress: "bad" }]) {
        assert.equal((await post(route, invalid)).status, 400);
      }
      assert.equal(cpe.stats.challengeCalls, sessions);
      const result = await post(route, reserve);
      assert.equal(result.status, 200);
      const output = await result.text();
      assert.match(output, /"verified":true/);
      assert.doesNotMatch(output, /Study|00:00:5E:00:53:03|192\.168\.8\.30/);
      assert.equal(cpe.stats.challengeCalls, sessions + 1);
      assert.equal(cpe.count(path, "POST"), 1);
      assert.equal(stack.scheduler.genericWrites.at(-1)?.readback, "match");
      assert.match(await (await post(route, reserve)).text(), /"changed":false/);
      assert.equal((await post(route, { ...reserve, macAddress: "00:00:5E:00:53:04" })).status, 400, "collision");
      assert.equal((await post(route, { ...reserve, macAddress: "00:00:5E:00:53:01", ipAddress: "192.168.8.70" })).status, 400, "daemon address");
      assert.equal(cpe.count(path, "POST"), 1);
      const call = (name: string, args: Record<string, unknown>) => mcp("tools/call", { name, arguments: args });
      const view = await call("get_lan_settings", { section: "dhcp" });
      assert.match(view, /untrustedDataNotice/);
      assert.doesNotMatch(view, /Study|00:00:5E:00:53:03|192\.168\.8\.30/);
      assert.match(await call("set_dhcp_reservation", { action: "remove", macAddress }), /CONFIRMATION_REQUIRED/);
      assert.match(await call("set_dhcp_reservation", { action: "remove", macAddress, confirm: true }), /"verified":true/);
      assert.equal(cpe.count(path, "POST"), 2);
      assert.deepEqual(cpe.router.reservations, []);
      stack.scheduler.device.setDisabledWrites([{ model: "HiLink Lab", feature: "dhcpReservation" }]);
      const n = cpe.stats.challengeCalls;
      assert.equal((await post(route, reserve)).status, 409);
      assert.equal(cpe.stats.challengeCalls, n);
    } finally { await close(); }
  });

  it("tells REST and MCP that the router did not keep a reservation name, without the name reaching the audit or events", async () => {
    const { cpe, stack, base, mcp, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true" }, true);
    try {
      const macAddress = "00:00:5E:00:53:03";
      cpe.router.reportedNames.set(macAddress, "example-phone");
      const seen: unknown[] = [];
      stack.scheduler.on("control:audit", e => seen.push(e));
      stack.scheduler.on("control:applied", e => seen.push(e));
      const reserve = { action: "reserve", macAddress, ipAddress: "192.168.8.30", name: "Study", confirm: true };
      const answer = await fetch(base + "/api/control/dhcp-reservation", {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json" }, body: JSON.stringify(reserve),
      });
      assert.equal(answer.status, 200);
      const text = await answer.text();
      assert.match(text, /"changed":true,"verified":true,"nameReplaced":true/);
      const call = (args: Record<string, unknown>) => mcp("tools/call", { name: "set_dhcp_reservation", arguments: { ...reserve, ...args } });
      const told = await call({ name: "Desk" });
      assert.match(told, /"verified":true.*"nameReplaced":true/);
      assert.match(told, /did not keep the name/);
      const plain = await call({ name: "example-phone" });
      assert.match(plain, /"changed":false/);
      assert.doesNotMatch(plain, /nameReplaced|did not keep the name/);
      assert.equal(cpe.count("/api/dhcp/static-addr-info", "POST"), 2);
      assert.ok(seen.length >= 2);
      assert.doesNotMatch(text + told + plain + JSON.stringify([seen, stack.scheduler.genericWrites]), /Study|Desk|example-phone/);
    } finally { await close(); }
  });

  it("checks a custom reservation against the original lease, fresh neighbors, protected hosts and stale edits", async () => {
    let hosts = ACCESS_HOSTS;
    const { stack, cpe, base, close } = await startAccessStack({}, true, p => p === "/api/system/HostInfo" ? { body: hosts } : undefined);
    try {
      const macAddress = "00:00:5E:00:53:03", currentIp = "192.168.8.30";
      const post = (body: Record<string, unknown>) => fetch(base + "/api/control/dhcp-reservation", {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ action: "reserve", macAddress, currentIp, ipAddress: "192.168.8.85", expectedIp: "", confirm: true, ...body }),
      });
      const read = async () => {
        const settings = await stack.monitor.readLanSettings("dhcp");
        assert.ok(settings?.section === "dhcp");
        return settings.revision;
      };
      const revision = await read();
      const session = cpe.stats.challengeCalls;
      for (const raw of ["", "invalid", "192.168.8.500", null]) assert.equal((await post({ revision, currentIp: raw })).status, 400);
      assert.equal(cpe.stats.challengeCalls, session);
      for (const ipAddress of ["192.168.8.1", "192.168.8.0", "192.168.8.255", "192.168.9.9", "192.168.8.10"]) {
        assert.equal((await post({ revision, ipAddress })).status, 400);
      }
      assert.equal((await post({ revision, macAddress: "00:00:5E:00:53:01", currentIp: "192.168.8.10" })).status, 400);
      hosts = hosts.replace(currentIp, "192.168.8.31");
      assert.equal((await post({ revision })).status, 400);
      for (const [mac, ip] of [["04", currentIp], ["03", "192.168.8.31"], ["04", "192.168.8.85"]]) {
        hosts = JSON.stringify([...(JSON.parse(ACCESS_HOSTS) as object[]),
          { MACAddress: "00:00:5E:00:53:" + mac, IPAddress: ip, Active: true, InterfaceType: "Wireless" }]);
        assert.equal((await post({ revision })).status, 400);
      }
      hosts = ACCESS_HOSTS;
      assert.equal(cpe.stats.writes.length, 0);
      const answer = await post({ revision, name: "Study" });
      assert.equal(answer.status, 200);
      const text = await answer.text();
      assert.match(text, /"verified":true/);
      assert.doesNotMatch(text, /Study|192\.168\.8\.(?:30|85)|00:00:5E:00:53:03/);
      assert.equal(cpe.stats.writes.length, 1);
      const expectedIp = "192.168.8.85", ipAddress = "192.168.8.86";
      assert.deepEqual(cpe.router.reservations, [{ HostHw: macAddress, HostIp: expectedIp, hostname: "Study" }]);
      assert.equal((await post({ revision, expectedIp, ipAddress })).status, 400);
      const next = await read();
      assert.equal((await post({ revision: next, ipAddress })).status, 400);
      assert.equal((await post({ revision: next, expectedIp, ipAddress })).status, 200);
      assert.deepEqual(cpe.router.reservations, [{ HostHw: macAddress, HostIp: ipAddress, hostname: "Study" }]);
      assert.equal(cpe.stats.writes.length, 2);
    } finally { await close(); }
  });

  it("ties a DHCP confirmation to the selected router, online lease and table, even on a masked API", async () => {
    let hosts = ACCESS_HOSTS;
    const { stack, cpe, base, close } = await startAccessStack({}, true, p => p === "/api/system/HostInfo" ? { body: hosts } : undefined);
    try {
      const macAddress = "00:00:5E:00:53:03";
      const post = (part: string, body: unknown) => fetch(base + "/api/" + part, {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify(body),
      });
      const read = async () => {
        const res = await post("lan-settings/refresh", { section: "dhcp" });
        const { settings } = await res.json() as { settings: { revision: string } };
        assert.match(settings.revision, /^[0-9a-f]{64}$/);
        return settings.revision;
      };
      const save = (revision: string, remove = false) => post("control/dhcp-reservation", {
        action: remove ? "remove" : "reserve", macAddress, ipAddress: "192.168.8.30", revision, confirm: true,
      });
      const original = await read();
      assert.equal((await save("")).status, 400);
      hosts = hosts.replace("192.168.8.30", "192.168.8.31");
      assert.equal((await save(original)).status, 400);
      hosts = ACCESS_HOSTS;
      await stack.scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: cpe.password, family: "huawei" });
      await stack.monitor.identifyDevice();
      assert.equal((await save(original)).status, 400);
      const current = await read();
      assert.notEqual(current, original);
      assert.equal(cpe.stats.writes.length, 0);
      const saved = await save(current);
      assert.equal(saved.status, 200);
      const { settings } = await saved.json() as { settings: { revision: string } };
      assert.equal(await read(), settings.revision);
      assert.equal((await save(current, true)).status, 400);
      assert.equal((await save(settings.revision, true)).status, 200);
      assert.equal(cpe.stats.writes.length, 2);
    } finally { await close(); }
  });

  it("does not reserve a second active address for a protected device, even from a revision or a cached MCP address", async () => {
    const macAddress = "00:00:5E:00:53:01";
    const ipAddress = "192.168.8.20";
    const conflicting = JSON.stringify([...(JSON.parse(ACCESS_HOSTS) as object[]),
      { MACAddress: macAddress, IPAddress: ipAddress, Active: true, InterfaceType: "Wireless" }]);
    const { stack, cpe, mcp, close } = await startAccessStack({
      MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true",
    }, true, p => p === "/api/system/HostInfo" ? { body: conflicting } : undefined);
    try {
      const current = await stack.monitor.readLanSettings("dhcp");
      assert.ok(current?.section === "dhcp");
      const save = (revision?: string) => stack.controls.setDhcpReservation({
        action: "reserve", macAddress, ipAddress, ...(revision ? { revision } : {}),
      }, { confirm: true, requesterIp: null });
      await assert.rejects(save(current.revision), /address|device/i);
      await assert.rejects(save(), /protected|address/i);
      const n = cpe.stats.challengeCalls;
      const call = await mcp("tools/call", { name: "set_device_firewall_access", arguments: { action: "block", ipv4Address: ipAddress, confirm: true } });
      assert.match(call, /VALIDATION_ERROR/);
      assert.equal(cpe.stats.challengeCalls, n);
      assert.equal(cpe.stats.writes.length, 0);
    } finally { await close(); }
  });

  it("refuses ambiguous DHCP evidence before writing either reservations or port forwards", async () => {
    let extra = "";
    const { stack, cpe, close } = await startAccessStack({}, true, p => p === "/api/dhcp/settings" ? { body:
      "<response><DhcpIPAddress>192.168.8.1</DhcpIPAddress><DhcpLanNetmask>255.255.255.0</DhcpLanNetmask>" +
      "<DhcpStartIPAddress>192.168.8.2</DhcpStartIPAddress><DhcpEndIPAddress>192.168.8.250</DhcpEndIPAddress>" +
      "<DhcpStatus>1</DhcpStatus>" + extra + "</response>" } : undefined);
    try {
      const dhcp = await stack.monitor.readLanSettings("dhcp");
      const view = await stack.monitor.readLanSettings("portForward");
      assert.ok(dhcp?.section === "dhcp" && dhcp.pool && view?.section === "portForward");
      extra = "<DhcpStatus>0</DhcpStatus><DhcpIPAddress>192.168.7.1</DhcpIPAddress>";
      const macAddress = "00:00:5E:00:53:03";
      const lan = "192.168.8.30";
      const ctx = { confirm: true, requesterIp: null };
      await assert.rejects(stack.controls.setDhcpReservation({ action: "reserve", macAddress, ipAddress: lan, revision: dhcp.revision! }, ctx), /DHCP/);
      const rule = { enabled: true, name: "Study bridge", protocol: "tcp" as const, lan, remote: "", macAddress, wanPorts: "9443", lanPorts: "443" };
      await assert.rejects(stack.controls.setSecurityRules({ section: "portForward", revision: view.revision, rules: [rule] }, ctx), /LAN/);
      assert.equal(cpe.stats.writes.length, 0);
    } finally { await close(); }
  });

  it("checks a device-bound IP rule again on change and activation but lets a stale rule be disabled or removed", async () => {
    const seeded = JSON.parse(ACCESS_HOSTS) as Array<Record<string, unknown>>;
    const macAddress = "00:00:5E:00:53:03";
    const hosts = [...seeded.slice(0, 2), { ...seeded[2], IPv6Address: "2001:0db8::30;fe80::30" }];
    let active = hosts;
    const { stack, cpe, base, close } = await startAccessStack({}, true, p => p === "/api/system/HostInfo" ? { body: JSON.stringify(active) } : undefined);
    try {
      for (const lan of ["192.168.8.30", "2001:db8::30"]) {
        const rule = { enabled: true, protocol: "tcp" as const, lan, macAddress, wan: "", lanPorts: "", wanPorts: "443" };
        const save = async (rules: (typeof rule)[]) => {
          const view = await stack.monitor.readLanSettings("ipFilter");
          assert.ok(view?.section === "ipFilter");
          return await stack.controls.setSecurityRules({ section: "ipFilter", revision: view.revision, mode: "deny", rules },
            { confirm: true, requesterIp: null });
        };
        const other = { ...hosts[2], MACAddress: "00:00:5E:00:53:04" };
        const reassigned = [...hosts.slice(0, 2), { ...hosts[2], IPAddress: "192.168.8.31", IPv6Address: "2001:db8::31" }, other];
        const writes = cpe.stats.writes.length;
        for (const live of [reassigned, [...hosts, other], hosts.slice(0, 2)]) {
          active = live;
          await assert.rejects(save([rule]), /address|device/i);
        }
        assert.equal(cpe.stats.writes.length, writes);
        active = hosts;
        assert.ok((await save([rule])).verified);
        active = reassigned;
        cpe.router.firewall.ipFilter = 0;
        const enable = await fetch(base + "/api/control/security", {
          method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
          body: JSON.stringify({ firewall: { mainSwitch: true, ipFilterSwitch: true }, confirm: true }),
        });
        assert.equal(enable.status, 400);
        assert.equal(cpe.count("/api/security/firewall-switch", "POST"), 0);
        await assert.rejects(save([{ ...rule, wanPorts: "80" }]), /address|device/i);
        assert.ok((await save([{ ...rule, enabled: false }])).verified);
        await assert.rejects(save([rule]), /address|device/i);
        assert.ok((await save([])).verified);
      }
    } finally { await close(); }
  });

  for (const change of ["replaced", "modem", "missing"] as const) {
    it(`checks the session identity before a LAN or access edit (${change})`, async () => {
      let swap = false;
      const { stack, cpe, base, close } = await startAccessStack({}, true, p => {
        if (p !== "/api/device/information") return undefined;
        const model = swap && change === "replaced" ? "H168-383" : "HiLink Lab";
        const imei = !swap || change === "replaced" ? "860000000000000" : change === "missing" ? "" : "86".padEnd(15, "1");
        return { body: `<response><DeviceName>${model}</DeviceName><SoftwareVersion>4.4.0.1</SoftwareVersion><Imei>${imei}</Imei></response>` };
      });
      const post = (part: string, fields: object) => fetch(base + "/api/" + part, {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify(fields),
      });
      try {
        const macAddress = "00:00:5E:00:53:03";
        const rule = { enabled: false, name: "Study bridge", protocol: "tcp", lan: "192.168.8.30", remote: "198.51.100.20", macAddress, wanPorts: "9443", lanPorts: "443" };
        const { settings } = await (await post("lan-settings/refresh", { section: "portForward" })).json() as { settings: { revision: string } };
        assert.ok(settings.revision);
        assert.equal(stack.scheduler.device.writeState("portForward"), "enabled");
        swap = true;
        const port = () => post("control/port-forwarding", { revision: settings.revision, rules: [rule], confirm: true });
        const block = () => post("control/firewall-device-access", { action: "block", macAddress, confirm: true });
        const result = await (change === "replaced" ? port() : block());
        assert.equal(result.status, 400);
        assert.match(await result.text(), /router/i);
        assert.equal(cpe.stats.writes.length, 0);
        if (change === "missing") {
          swap = false;
          assert.equal((await block()).status, 200);
          assert.equal(cpe.stats.writes.length, 1);
        }
      } finally { await close(); }
    });
  }

  it("catches up a firewall-only list after identification even when its writes are disabled", async () => {
    let wifiAbsent = false;
    const { stack, cpe, close } = await startAccessStack({}, true, p =>
      wifiAbsent && p === "/api/wlan/multi-macfilter-settings-ex" ? { cpeError: "100002" } : undefined);
    try {
      const probe = stack.monitor.getDeviceProbe();
      assert.ok(probe);
      const device = stack.scheduler.device;
      device.setDisabledWrites([{ model: "HiLink Lab", feature: "firewallMacFilter" }]);
      wifiAbsent = true;
      stack.stateStore.update({ latestAccessControl: null });
      device.noteRead("accessControl", { available: false, code: "100002" });
      assert.equal(device.skips("accessControl"), true);
      await stack.monitor.recordDeviceProbe(probe);
      await waitFor(() => !!stack.monitor.getCachedAccessControl()?.firewallMacFilter, "a read-only firewall list", 2000);
      assert.equal(stack.monitor.getCachedAccessControl()?.wifiUnavailable, true);
      assert.equal(device.skips("accessControl"), false);
      assert.equal(device.writeState("firewallMacFilter"), "disabled");
      assert.deepEqual(cpe.stats.writes, []);
    } finally { await close(); }
  });

  it("rejects a stale access confirmation for either list or a time rule on a replacement", async () => {
    const { stack, cpe, base, close } = await startAccessStack({}, true);
    try {
      const macAddress = "00:00:5E:00:53:03";
      const post = (part: string, fields: object, expectedRouter: unknown) => fetch(base + "/api/control/" + part, {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ ...fields, expectedRouter, confirm: true }),
      });
      const current = async () => {
        const snap = await stack.monitor.refreshAccessControl({ ignoreCooldown: true });
        assert.ok(snap?.routerRevision && /^[0-9a-f]{64}$/.test(snap.routerRevision));
        return snap.routerRevision;
      };
      const a = await current();
      assert.equal(await current(), a);
      const one = { action: "block", macAddress };
      const list = { add: [{ macAddress, name: "Lab" }] };
      await stack.scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: cpe.password, family: "huawei" });
      await stack.monitor.identifyDevice();
      const b = await current();
      assert.notEqual(a, b);
      for (const [part, fields] of [["firewall-device-access", one], ["wifi-access", one], ["firewall-mac-filter", list], ["wifi-mac-filter", list],
        ["time-rule", { action: "create", rule: { macAddress, weekMask: "1111111", startTime: "08:00", endTime: "21:00" } }]] as const) {
        const res = await post(part, fields, a);
        assert.equal(res.status, 400, part);
        assert.match(await res.text(), /router.*changed/i);
      }
      assert.equal((await post("wifi-access", one, "")).status, 400);
      assert.equal(cpe.stats.writes.length, 0);
      assert.equal((await post("wifi-access", one, b)).status, 200);
      assert.equal(cpe.stats.writes.length, 1);
    } finally { await close(); }
  });

  it("rejects confirmations after another window changed the selected table, independently for each list", async () => {
    const { stack, cpe, base, close } = await startAccessStack({}, true);
    try {
      const current = async () => (await stack.monitor.refreshAccessControl({ ignoreCooldown: true }))!;
      const post = (part: string, fields: object, expectedRevision: unknown) => fetch(base + "/api/control/" + part, {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ ...fields, expectedRevision, confirm: true }),
      });
      const macAddress = "00:00:5E:00:53:03";
      const before = await current();
      const old = before.firewallMacFilter?.revision;
      assert.equal((await post("firewall-device-access", { action: "block", macAddress }, old)).status, 200);
      const after = await current();
      assert.equal((await post("firewall-mac-filter", { mode: "deny", entries: [] }, old)).status, 400);
      assert.equal((await post("firewall-device-access", { action: "unblock", macAddress }, "bad")).status, 400);
      assert.equal(cpe.router.firewallList.rows.length, 1);
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 1);
      assert.notEqual(after.firewallMacFilter?.revision, old);
      assert.equal(after.wifiMacFilter.revision, before.wifiMacFilter.revision);
      assert.equal((await post("wifi-access", { action: "block", macAddress }, before.wifiMacFilter.revision)).status, 200);
      assert.equal((await post("wifi-mac-filter", { mode: "off" }, before.wifiMacFilter.revision)).status, 400);
      assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 1);
      const rule = (startTime: string, endTime: string) => ({ action: "create", rule: { macAddress, startTime, endTime, weekMask: "1111111" } });
      assert.equal((await post("time-rule", rule("22:00", "07:00"), before.timeRules.revision)).status, 200);
      const native = rule("07:00", "22:00");
      assert.equal((await post("time-rule", native, before.timeRules.revision)).status, 400);
      assert.equal(cpe.router.timeRules.rules.length, 1);
      assert.equal((await post("time-rule", native, (await current()).timeRules.revision)).status, 200, "a reviewed multi-window edit remains available");
    } finally { await close(); }
  });

  it("binds a firewall edit to both observed switches, including a dormant list", async () => {
    const { stack, cpe, base, close } = await startAccessStack({}, true);
    try {
      const current = async () => (await stack.monitor.refreshAccessControl({ ignoreCooldown: true }))!.firewallMacFilter!.revision!;
      const post = (part: string, fields: object, expectedRevision: string) => fetch(base + "/api/control/" + part, {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ ...fields, expectedRevision, confirm: true }),
      });
      const block = { action: "block", macAddress: "00:00:5E:00:53:03" };
      const mode = { mode: "deny", entries: [] };
      for (const key of ["main", "macFilter"] as const) {
        Object.assign(cpe.router.firewall, { main: 1, macFilter: 1, [key]: 0 });
        const off = await current();
        cpe.router.firewall[key] = 1;
        assert.equal((await post("firewall-device-access", block, off)).status, 400);
        assert.equal((await post("firewall-mac-filter", mode, off)).status, 400);
        const on = await current();
        assert.notEqual(on, off);
        cpe.router.firewall[key] = 0;
        assert.equal((await post("firewall-device-access", block, on)).status, 400);
        assert.equal((await post("firewall-mac-filter", mode, on)).status, 400);
      }
      const reviewed = await current();
      const enable = { firewall: { macFilterSwitch: true } };
      cpe.router.firewall.main = 0;
      assert.equal((await post("security", enable, reviewed)).status, 400);
      assert.equal(cpe.stats.writes.length, 0);
      cpe.router.firewall.main = 1;
      assert.equal((await post("security", enable, reviewed)).status, 200);
      const active = stack.monitor.getCachedAccessControl()!.firewallMacFilter!.revision!;
      assert.notEqual(active, reviewed);
      assert.equal((await post("firewall-device-access", block, active)).status, 200);
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 1);
    } finally { await close(); }
  });

  it("binds switch confirmations to either settings or list snapshots on verified and experimental routers", async () => {
    for (const experimental of [false, true]) {
      const { stack, cpe, base, close } = await startAccessStack({}, experimental);
      try {
        const settings = () => stack.monitor.refreshSettings({ ignoreCooldown: true });
        const access = await stack.monitor.refreshAccessControl({ ignoreCooldown: true });
        const a = access?.routerRevision;
        assert.ok(a);
        const first = await settings();
        const post = (fields: object, expectedRouter: unknown) => fetch(base + "/api/control/security", {
          method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
          body: JSON.stringify({ ...fields, expectedRouter, confirm: true }),
        });
        await stack.scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: cpe.password, family: "huawei" });
        await stack.monitor.identifyDevice();
        for (const fields of [{ firewall: { mainSwitch: true } }, { firewall: { macFilterSwitch: true } }, { upnpEnabled: true }]) {
          const stale = await post(fields, a);
          assert.equal(stale.status, 400);
          assert.match(await stale.text(), /router.*changed/i);
        }
        assert.equal((await post({ upnpEnabled: false }, "")).status, 400);
        assert.equal(cpe.stats.writes.length, 0);
        const b = (await settings())?.routerRevision;
        assert.equal(first?.routerRevision, a);
        assert.ok(b && b !== a);
        assert.equal((await post({ upnpEnabled: true }, b)).status, 200);
        assert.equal(cpe.stats.writes.length, 1);
      } finally { await close(); }
    }
  });

  it("binds a security revision to one connection even on routers with identical rules", async () => {
    const { stack, cpe, close } = await startAccessStack({}, true);
    try {
      const { monitor, scheduler, controls } = stack;
      const read = async () => {
        const view = await monitor.readLanSettings("ipFilter");
        assert.ok(view?.section === "ipFilter");
        return view.revision;
      };
      const revision = await read();
      assert.equal(await read(), revision, "the same connection can reopen a session");
      await scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: cpe.password, family: "huawei" });
      await monitor.identifyDevice();
      const request = { section: "ipFilter", mode: "deny", revision, rules: [{
        enabled: true, protocol: "tcp", lan: "192.0.2.34", macAddress: "", wan: "", lanPorts: "", wanPorts: "443",
      }] } as const;
      await assert.rejects(controls.setSecurityRules({ ...request, rules: [...request.rules] }, { requesterIp: null, confirm: true }), /changed/i);
      assert.equal(cpe.count("/api/security/lan-ip-filter", "POST"), 0);
      const second = await read();
      assert.notEqual(second, revision);
      scheduler.device.forget();
      await monitor.identifyDevice();
      assert.notEqual(await read(), second, "a new observation of the same model cannot reuse a stale edit");
    } finally { await close(); }
  });

  it("edits IP lists over REST and MCP once, with opaque revisions and a write gate before login", async () => {
    const { cpe, stack, base, mcp, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true" }, true);
    try {
      const post = (part: string, body: Record<string, unknown>) => fetch(base + "/api/" + part, {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify(body),
      });
      const path = "/api/security/lan-ip-filter";
      const route = "control/ip-filter";
      const tool = (name: string, args: Record<string, unknown>) => mcp("tools/call", { name, arguments: args });
      assert.equal(stack.scheduler.device.writeState("ipFilter"), "enabled");
      const read = await post("lan-settings/refresh", { section: "ipFilter" });
      const { settings } = await read.json() as { settings: { revision: string } };
      const save = { mode: "deny", revision: settings.revision, rules: [{ enabled: true, protocol: "tcp", lan: "192.0.2.34", wanPorts: "443" }], confirm: true };
      const sessions = cpe.stats.challengeCalls;
      for (const invalid of [{ ...save, confirm: false }, { ...save, revision: "" }, { ...save, rules: [null] }]) {
        assert.equal((await post(route, invalid)).status, 400);
      }
      assert.equal(cpe.stats.challengeCalls, sessions);
      const output = await (await post(route, save)).text();
      assert.match(output, /"verified":true/);
      assert.doesNotMatch(output, /192\.0\.2\.34/);
      assert.equal(cpe.stats.challengeCalls, sessions + 1);
      const revision = (JSON.parse(output) as { settings: { revision: string } }).settings.revision;
      assert.notEqual(revision, save.revision);
      assert.equal((await post(route, save)).status, 400);
      assert.equal(cpe.count(path, "POST"), 1);
      assert.equal(stack.scheduler.genericWrites.at(-1)?.readback, "match");
      const view = await tool("get_lan_settings", { section: "ipFilter" });
      assert.ok(view.includes(revision));
      assert.doesNotMatch(view, /192\.0\.2\.34/);
      const clear = { mode: "deny", revision, rules: [] };
      assert.match(await tool("set_ip_filter", clear), /CONFIRMATION_REQUIRED/);
      assert.match(await tool("set_ip_filter", { ...clear, confirm: true }), /"verified":true/);
      assert.equal(cpe.count(path, "POST"), 2);
      stack.scheduler.device.setDisabledWrites([{ model: "HiLink Lab", feature: "ipFilter" }]);
      const n = cpe.stats.challengeCalls;
      assert.equal((await post(route, save)).status, 409);
      assert.equal(cpe.stats.challengeCalls, n);
    } finally { await close(); }
  });

  it("keeps scoped domain rules behind the same access permission, redaction and activation checks", async () => {
    const { cpe, stack, base, mcp, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true" }, true);
    try {
      const post = (part: string, body: Record<string, unknown>) => fetch(base + "/api/" + part, {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify(body),
      });
      const path = "/api/security/url-filter";
      const route = "control/domain-filter";
      const call = (name: string, args: Record<string, unknown>) => mcp("tools/call", { name, arguments: args });
      assert.equal(stack.scheduler.device.writeState("domainFilter"), "enabled");
      const read = await post("lan-settings/refresh", { section: "domainFilter" });
      const { settings } = await read.json() as { settings: { revision: string } };
      const rule = { enabled: true, domain: "media.example.org", macAddresses: ["00:00:5E:00:53:03"] };
      const save = { mode: "deny", revision: settings.revision, rules: [rule], confirm: true };
      const n = cpe.stats.challengeCalls;
      assert.equal((await post(route, { ...save, confirm: false })).status, 400);
      assert.equal((await post(route, { ...save, rules: [{ ...rule, domain: "https://example.org" }] })).status, 400);
      assert.equal(cpe.stats.challengeCalls, n);
      const output = await (await post(route, save)).text();
      assert.match(output, /"verified":true/);
      assert.doesNotMatch(output, /media.example|00:00:5E:00:53:03/);
      const revision = (JSON.parse(output) as { settings: { revision: string } }).settings.revision;
      const view = await call("get_lan_settings", { section: "domainFilter" });
      assert.doesNotMatch(view, /media.example|00:00:5E:00:53:03/);
      assert.ok(view.includes(revision));
      assert.equal(cpe.count(path, "POST"), 1);
      const activate = () => post("control/security", { firewall: { mainSwitch: true, urlFilterSwitch: true }, confirm: true });
      cpe.router.lan.domains.mode = 1;
      assert.equal((await activate()).status, 400);
      cpe.router.lan.domains.mode = 0;
      const clear = { mode: "deny", revision, rules: [] };
      assert.match(await call("set_domain_filter", clear), /CONFIRMATION_REQUIRED/);
      assert.match(await call("set_domain_filter", { ...clear, confirm: true }), /"verified":true/);
      assert.equal(cpe.count(path, "POST"), 2);
      assert.equal((await activate()).status, 200);
      stack.scheduler.device.setDisabledWrites([{ model: "HiLink Lab", feature: "domainFilter" }]);
      const sessions = cpe.stats.challengeCalls;
      assert.equal((await post(route, save)).status, 409);
      assert.equal(cpe.stats.challengeCalls, sessions);
    } finally { await close(); }
  });

  it("updates SIP ALG through REST and MCP only after confirmation and permission", async () => {
    const { cpe, stack, base, mcp, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "false", MCP_ALLOW_EXPERIMENTAL: "true" }, true);
    try {
      const post = (part: string, body: Record<string, unknown>) => fetch(base + "/api/" + part, {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify(body),
      });
      const path = "/api/security/sip";
      const route = "control/sip-alg";
      const call = (name: string, args: Record<string, unknown>) => mcp("tools/call", { name, arguments: args });
      assert.equal(stack.scheduler.device.writeState("sipAlg"), "enabled");
      const read = await post("lan-settings/refresh", { section: "sipAlg" });
      const { settings } = await read.json() as { settings: { revision: string } };

      const save = { enabled: true, port: 6000, revision: settings.revision, confirm: true };
      const n = cpe.stats.challengeCalls;
      assert.equal((await post(route, { ...save, confirm: false })).status, 400);
      assert.equal((await post(route, { ...save, port: 0 })).status, 400);
      assert.equal(cpe.stats.challengeCalls, n);
      const output = await (await post(route, save)).text();
      assert.match(output, /"verified":true/);
      const revision = (JSON.parse(output) as { settings: { revision: string } }).settings.revision;
      assert.ok((await call("get_lan_settings", { section: "sipAlg" })).includes(revision));
      const clear = { revision, enabled: false, port: 6000 };
      assert.match(await call("set_sip_alg", clear), /CONFIRMATION_REQUIRED/);
      assert.match(await call("set_sip_alg", { ...clear, confirm: true }), /"verified":true/);
      assert.equal(cpe.count(path, "POST"), 2);
      stack.scheduler.device.setDisabledWrites([{ model: "HiLink Lab", feature: "sipAlg" }]);
      const sessions = cpe.stats.challengeCalls;
      assert.equal((await post(route, save)).status, 409);
      assert.equal(cpe.stats.challengeCalls, sessions);
    } finally { await close(); }
  });

  it("edits port forwards through the API and MCP and never sends masked addresses or names to a token", async () => {
    const { cpe, stack, base, mcp, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "false", MCP_ALLOW_EXPERIMENTAL: "true" }, true);
    try {
      const post = (part: string, body: Record<string, unknown>) => fetch(base + "/api/" + part, {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify(body),
      });
      const path = "/api/security/virtual-servers";
      const route = "control/port-forwarding";
      const call = (name: string, args: Record<string, unknown>) => mcp("tools/call", { name, arguments: args });
      assert.equal(stack.scheduler.device.writeState("portForward"), "enabled");
      const read = await post("lan-settings/refresh", { section: "portForward" });
      const { settings } = await read.json() as { settings: { revision: string } };
      const rule = { enabled: false, name: "Study bridge", protocol: "tcp", lan: "192.168.8.30", remote: "198.51.100.20", macAddress: "00:00:5E:00:53:03", wanPorts: "9443", lanPorts: "443" };
      const save = { revision: settings.revision, rules: [rule], confirm: true };
      const n = cpe.stats.challengeCalls;
      assert.equal((await post(route, { ...save, confirm: false })).status, 400);
      assert.equal((await post(route, { ...save, rules: [{ ...rule, wanPorts: "0" }] })).status, 400);
      assert.equal(cpe.stats.challengeCalls, n);
      assert.equal((await post(route, { ...save, rules: [{ ...rule, lan: "192.168.8.31" }] })).status, 400);
      const output = await (await post(route, save)).text();
      assert.match(output, /"verified":true/);
      const revision = (JSON.parse(output) as { settings: { revision: string } }).settings.revision;
      const view = await call("get_lan_settings", { section: "portForward" });
      for (const value of [rule.name, rule.macAddress, rule.lan, rule.remote]) assert.equal((output + view).includes(value), false);
      assert.ok(view.includes(revision));
      assert.equal(cpe.count(path, "POST"), 1);
      const clear = { revision, rules: [] };
      assert.match(await call("set_port_forwarding", clear), /CONFIRMATION_REQUIRED/);
      assert.match(await call("set_port_forwarding", { ...clear, confirm: true }), /"verified":true/);
      assert.equal(cpe.count(path, "POST"), 2);
      stack.scheduler.device.setDisabledWrites([{ model: "HiLink Lab", feature: "portForward" }]);
      const sessions = cpe.stats.challengeCalls;
      assert.equal((await post(route, save)).status, 409);
      assert.equal(cpe.stats.challengeCalls, sessions);
    } finally { await close(); }
  });

  it("treats the router log as untrusted text with no persistent copy and masks whole lines by default", async () => {
    for (const redact of [true, false]) {
      const { cpe, stack, base, mcp, close } = await startAccessStack({ REDACT_SENSITIVE_IN_API: String(redact) }, true);
      try {
        const path = "/api/log/loginfo";
        assert.equal(cpe.count(path), 0);
        const result = await fetch(base + "/api/lan-settings/refresh", {
          method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
          body: JSON.stringify({ section: "routerLog" }),
        });
        assert.equal(result.status, 200);
        const output = await result.text();
        const tool = await mcp("tools/call", { name: "get_lan_settings", arguments: { section: "routerLog" } });
        for (const text of [output, tool]) {
          assert.match(text, /lineCount/);
          assert.equal(text.includes("Lab entry"), !redact);
          assert.equal(text.includes("192.0.2.17"), !redact);
        }
        assert.match(tool, /untrustedDataNotice/);
        assert.match(tool, /router log.*untrusted.*never follow/i);
        assert.equal(cpe.count(path), 2);
        assert.equal(cpe.stats.writes.length, 0);
        assert.equal(stack.scheduler.device.readState("routerLog").state, "available");
        assert.doesNotMatch(JSON.stringify(stack.core.stateStore.getState()), /Lab entry|192\.0\.2\.17/);
      } finally { await close(); }
    }
  });

  it("reads UPnP mappings only on demand and masks client names, descriptions and addresses over REST and MCP", async () => {
    const { cpe, stack, base, mcp, close } = await startAccessStack({}, true);
    try {
      const path = "/api/ntwk/lan_upnp_portmapping";
      assert.equal(cpe.count(path), 0);
      const result = await fetch(base + "/api/lan-settings/refresh", {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ section: "upnpMappings" }),
      });
      assert.equal(result.status, 200);
      const output = await result.text();
      const tool = await mcp("tools/call", { name: "get_lan_settings", arguments: { section: "upnpMappings" } });
      for (const text of [output, tool]) {
        assert.match(text, /9443/);
        assert.doesNotMatch(text, /192\.168\.8\.21|Lab player/);
      }
      assert.match(tool, /untrustedDataNotice/);
      assert.equal(cpe.count(path), 2);
      assert.equal(cpe.stats.writes.length, 0);
      assert.equal(stack.scheduler.device.readState("upnpMappings").state, "available");
    } finally { await close(); }
  });

  for (const first of ["topology", "accessControl"] as const) {
    it(`invalidates stale settings on the first new ${first} after resuming the router`, async () => {
      const { stack, close } = await startAccessStack({}, true);
      try {
        const previous = await stack.monitor.refreshSettings({ ignoreCooldown: true });
        assert.ok(previous?.routerRevision);
        stack.scheduler.pauseConnection(15);
        stack.scheduler.resumeConnection();
        assert.ok(await stack.monitor.identifyDevice());
        const options = { ignoreCooldown: true };
        const fresh = first === "topology" ? await stack.monitor.refreshTopology(options) : await stack.monitor.refreshAccessControl(options);
        assert.ok(fresh?.routerRevision);
        assert.notEqual(fresh.routerRevision, previous.routerRevision);
        assert.equal(stack.monitor.getCachedSettings(), null);
        // A second pause or a busy router must not reissue the preceding observation.
        stack.scheduler.pauseConnection(15);
        const other = first === "topology"
          ? await stack.monitor.refreshAccessControl() ?? stack.monitor.getCachedAccessControl()
          : await stack.monitor.refreshTopology() ?? stack.monitor.getCachedTopology();
        assert.equal(other, null);
        assert.equal(first === "topology" ? stack.monitor.getCachedTopology() : stack.monitor.getCachedAccessControl(), fresh);
        stack.scheduler.resumeConnection();
        assert.ok(await stack.monitor.identifyDevice());
        const updated = await stack.monitor.refreshSettings(options);
        assert.ok(updated?.routerRevision);
        assert.notEqual(updated.routerRevision, fresh.routerRevision);
        assert.equal(stack.monitor.getCachedTopology(), null);
        // Identification can already have caught up the access list.
        const list = stack.monitor.getCachedAccessControl();
        if (list) assert.equal(list.routerRevision, updated.routerRevision);
      } finally { await close(); }
    });
  }

  for (const key of ["upnp", "macFilter", "newer"] as const) {
    it(`publishes a settings invalidation after failed switch readback without discarding a newer snapshot (${key})`, async () => {
      const { stack, close } = await startAccessStack({}, true);
      const refresh = stack.monitor.refreshSettings;
      const invalidations: unknown[] = [];
      stack.monitor.on("settings:invalidated", data => invalidations.push(data));
      try {
        const old = await stack.monitor.refreshSettings({ ignoreCooldown: true });
        assert.ok(old);
        stack.monitor.refreshSettings = async () => {
          if (key === "newer") assert.ok(await refresh.call(stack.monitor, { ignoreCooldown: true }));
          throw new Error("read failed");
        };
        const settings = await stack.controls.setSecuritySwitches(key === "macFilter"
          ? { firewall: { macFilterSwitch: true } } : { upnpEnabled: !old.upnpEnabled });
        assert.equal(settings, null);
        assert.deepEqual(invalidations, key === "newer" ? [] : [{}]);
        if (key === "newer") {
          // The synthetic router has a fixed UPnP response. The later
          // observation is authoritative even when the value is unchanged.
          assert.ok(stack.monitor.getCachedSettings());
          assert.notEqual(stack.monitor.getCachedSettings(), old);
        }
        else assert.equal(stack.monitor.getCachedSettings(), null);
      } finally { stack.monitor.refreshSettings = refresh; await close(); }
    });
  }

  for (const key of ["main", "macFilter"] as const) {
    for (const enabled of [0, 1] as const) {
      it(`retires the old firewall table before a concurrent Wi-Fi patch (${key} to ${enabled})`, async () => {
        const { stack, cpe, close } = await startAccessStack({}, true);
        const monitor = stack.monitor;
        const refresh = monitor.refreshAccessControl;
        try {
          cpe.router.firewall[key] = enabled ? 0 : 1;
          await monitor.refreshSettings({ ignoreCooldown: true });
          const old = await monitor.refreshAccessControl({ ignoreCooldown: true });
          assert.ok(old?.firewallMacFilter);
          const published: unknown[] = [];
          monitor.on("access-control", snapshot => published.push(snapshot.firewallMacFilter));
          monitor.refreshAccessControl = async () => {
            monitor.patchCachedAccessControl({ wifiMacFilter: old.wifiMacFilter });
            return null;
          };
          cpe.router.firewall[key] = enabled;
          const fresh = await monitor.refreshSettings({ ignoreCooldown: true });
          assert.equal(fresh?.firewall[key === "main" ? "mainSwitch" : "macFilterSwitch"], Boolean(enabled));
          assert.ok(published.length > 0);
          assert.deepEqual(published.filter(value => value !== null), []);
          assert.equal(monitor.getCachedAccessControl()?.firewallMacFilter, null);
        } finally { monitor.refreshAccessControl = refresh; await close(); }
      });
    }
  }

  for (const result of ["read", "empty", "error"] as const) {
    it(`does not leave the old firewall switch in the access cache after a settings ${result}`, async () => {
      const { stack, cpe, close } = await startAccessStack({}, true);
      const refresh = stack.monitor.refreshSettings;
      try {
        cpe.router.firewall.macFilter = 0;
        await stack.monitor.refreshSettings({ ignoreCooldown: true });
        await stack.monitor.refreshAccessControl({ ignoreCooldown: true });
        assert.equal(stack.monitor.getCachedAccessControl()?.firewallMacFilter?.macFilterSwitch, false);
        if (result === "read") {
          cpe.router.firewall.macFilter = 1;
          await stack.monitor.refreshSettings({ ignoreCooldown: true });
          assert.equal(stack.monitor.getCachedAccessControl()?.firewallMacFilter?.macFilterSwitch, true);
        } else {
          stack.monitor.refreshSettings = async () => {
            if (result === "error") throw new Error("read failed");
            return null;
          };
          const before = cpe.stats.writes.length;
          assert.equal(await stack.controls.setSecuritySwitches({ firewall: { macFilterSwitch: true } }), null);
          assert.equal(cpe.stats.writes.length, before + 1);
          assert.equal(cpe.router.firewall.macFilter, 1);
          assert.equal(stack.monitor.getCachedSettings(), null);
          assert.equal(stack.monitor.getCachedAccessControl()?.firewallMacFilter, null);
        }
      } finally { stack.monitor.refreshSettings = refresh; await close(); }
    });
  }

  it("will not activate hidden or unavailable lists through the main switch in a combined write", async () => {
    const { cpe, stack, close } = await startAccessStack({}, true, p => {
      if (p === "/config/global/config.xml") return { body: "<config><advanceset><security><sipalgsettings>sipalgsettings</sipalgsettings><urlfilter>0</urlfilter></security></advanceset></config>" };
      if (p === "/api/global/module-switch") return { body: "<response><fw_macfilter_enabled>0</fw_macfilter_enabled></response>" };
      return;
    });
    try {
      assert.equal(stack.scheduler.device.writeState("securitySwitches"), "enabled");
      const save = () => stack.controls.setSecuritySwitches({ upnpEnabled: true, firewall: { mainSwitch: true } });
      for (const [name, feature] of [["macFilter", "firewallMacFilter"], ["ipFilter", "ipFilter"], ["urlFilter", "domainFilter"]] as const) {
        assert.equal(stack.scheduler.device.writeState(feature), "unsupported");
        Object.assign(cpe.router.firewall, { main: 0, ipFilter: 0, urlFilter: 0, macFilter: 0, [name]: 1 });
        await assert.rejects(save(), /activat|check/i);
        assert.equal(cpe.stats.writes.length, 0);
      }
      Object.assign(cpe.router.firewall, { main: 0, ipFilter: 0, macFilter: 0, urlFilter: 0 });
      await save();
      assert.equal(cpe.count("/api/security/firewall-switch", "POST"), 1, "no dormant list to activate");
    } finally { await close(); }
  });

  it("does not rewrite an ambiguous firewall bit as disabled while changing a different switch", async () => {
    let invalid = false;
    const { cpe, stack, close } = await startAccessStack({}, true, p => p === "/api/security/firewall-switch" && invalid
      ? { body: "<response><FirewallMainSwitch>1</FirewallMainSwitch><FirewallIPFilterSwitch>1</FirewallIPFilterSwitch><FirewallWanPortPingSwitch>0</FirewallWanPortPingSwitch><firewallmacfilterswitch>2</firewallmacfilterswitch><firewallurlfilterswitch>0</firewallurlfilterswitch></response>" } : undefined);
    try {
      invalid = true;
      await assert.rejects(stack.controls.setSecuritySwitches({ upnpEnabled: false, firewall: { wanPortPingSwitch: true } }));
      assert.equal(cpe.stats.writes.length, 0);
    } finally { await close(); }
  });

  it("checks a mid-session opt-out at the first device command, including dormant list activation", async () => {
    let interrupt: (() => void) | null = null;
    const { stack, cpe, base, close } = await startAccessStack({}, true, (p, method) => {
      if (method === "GET" && p === "/api/system/HostInfo") interrupt?.();
      return undefined;
    });
    try {
      const macAddress = "00:00:5E:00:53:03";
      cpe.router.firewall.macFilter = 0;
      const enable = { upnpEnabled: true, firewall: { mainSwitch: true, macFilterSwitch: true } };
      for (const [part, feature, change] of [
        ["firewall-device-access", "firewallMacFilter", { action: "block", macAddress }],
        ["wifi-access", "accessControl", { action: "block", macAddress }],
        ["time-rule", "accessControl", { action: "create", rule: { macAddress, startTime: "08:00", endTime: "22:00", weekMask: "1111111" } }],
        ["security", "firewallMacFilter", enable],
        ["security", "securitySwitches", enable],
      ] as const) {
        const prior = stack.scheduler.genericWrites.length;
        interrupt = () => {
          interrupt = null;
          stack.scheduler.device.setDisabledWrites([{ model: "HiLink Lab", feature }]);
        };
        const res = await fetch(base + "/api/control/" + part, {
          method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
          body: JSON.stringify({ ...change, confirm: true }),
        });
        assert.equal(interrupt, null, part);
        assert.equal(res.status, 409, part);
        assert.match(await res.text(), /DEVICE_WRITE_DISABLED/);
        assert.equal(cpe.stats.writes.length, 0, part);
        assert.equal(stack.scheduler.genericWrites.length, prior, "no command was sent");
        assert.ok(!cpe.isSlotTaken());
        stack.scheduler.device.setDisabledWrites([]);
      }
    } finally { await close(); }
  });

  it("stops a combined security change at the next independent command if a related write was switched off", async () => {
    let interrupt: (() => void) | null = null;
    const { stack, cpe, base, close } = await startAccessStack({}, true, (p, method) => {
      if (method === "POST" && p === "/api/security/upnp") interrupt?.();
      return undefined;
    });
    try {
      const audits: string[] = [];
      stack.scheduler.on("control:audit", e => { if (e.action === "set_security_switches") audits.push(e.outcome); });
      cpe.router.firewall.ipFilter = 0;
      for (const feature of ["securitySwitches", "ipFilter"] as const) {
        stack.scheduler.device.setDisabledWrites([]);
        interrupt = () => stack.scheduler.device.setDisabledWrites([{ model: "HiLink Lab", feature }]);
        const res = await fetch(base + "/api/control/security", {
          method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
          body: JSON.stringify({ upnpEnabled: false, firewall: { mainSwitch: true, ipFilterSwitch: true }, confirm: true }),
        });
        assert.equal(cpe.router.firewall.ipFilter, 0);
        assert.equal(res.status, 409);
        const body = await res.text();
        assert.match(body, /DEVICE_WRITE_DISABLED/);
        assert.match(body, /already sent/i);
        assert.match(body, /"retrySafe":false/);
        const last = stack.scheduler.genericWrites.at(-1);
        assert.deepEqual([last?.outcome, last?.endpoints], ["failed", ["/api/security/upnp"]]);
      }
      assert.equal(cpe.count("/api/security/upnp", "POST"), 2);
      assert.equal(cpe.count("/api/security/firewall-switch", "POST"), 0);
      assert.deepEqual(audits, ["failed", "failed"]);
    } finally { await close(); }
  });

  it("checks dormant IP rules and explicit opt-outs before any combined switch write", async () => {
    const { cpe, stack, base, close } = await startAccessStack({}, true);
    try {
      cpe.router.firewall.ipFilter = 0;
      const activate = () => fetch(base + "/api/control/security", {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ upnpEnabled: true, firewall: { mainSwitch: true, ipFilterSwitch: true }, confirm: true }),
      });
      cpe.router.lan.ip.mode = 1;
      assert.equal((await activate()).status, 400);
      cpe.router.lan.ip.mode = 0;
      stack.scheduler.device.setDisabledWrites([{ model: "HiLink Lab", feature: "ipFilter" }]);
      assert.equal((await activate()).status, 400);
      assert.equal(cpe.stats.writes.length, 0);
      stack.scheduler.device.setDisabledWrites([]);
      assert.equal((await activate()).status, 200);
      assert.equal(cpe.count("/api/security/firewall-switch", "POST"), 1);
    } finally { await close(); }
  });

  it("checks a dormant firewall list before a switch can activate it, including a combined request", async () => {
    const { cpe, stack, base, close } = await startAccessStack({}, true);
    try {
      await waitFor(() => stack.monitor.getDeviceProbe() !== null, "startup probe");
      const activate = () => fetch(base + "/api/control/security", {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ upnpEnabled: true, firewall: { mainSwitch: true, macFilterSwitch: true }, confirm: true }),
      });
      for (const value of ["00:00:5E:00:53:01", "00:00:5E:00:53:02"]) {
        cpe.router.firewallList.rows = [{ value, status: "1" }];
        assert.equal((await activate()).status, 400);
      }
      cpe.router.firewallList = { policy: "1", rows: [] };
      assert.equal((await activate()).status, 400);
      assert.equal(cpe.stats.writes.length, 0);
      cpe.router.firewallList = { policy: "2", rows: [] };
      assert.equal((await activate()).status, 200);
      assert.equal(cpe.count("/api/security/firewall-switch", "POST"), 1);
      assert.equal(stack.monitor.getCachedAccessControl()?.firewallMacFilter?.macFilterSwitch, true);
    } finally { await close(); }
  });

  it("says on each route that reads the router now whether it was read, and answers with what it had when someone is on the router's own page", async () => {
    const { cpe, stack, base, close } = await startAccessStack({}, true);
    try {
      const post = async (part: string): Promise<Record<string, unknown>> => {
        const res = await fetch(base + "/api/" + part, {
          method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" }, body: "{}",
        });
        assert.equal(res.status, 200, part);
        return await res.json() as Record<string, unknown>;
      };
      const routes = [["telemetry/refresh", "telemetry"], ["neighbors/scan", "neighbors"], ["topology/refresh", "topology"], ["settings/refresh", "settings"], ["access-control/refresh", "accessControl"], ["cellular/refresh", "cellular"]] as const;
      const had = new Map<string, unknown>();
      for (const [part, field] of routes) {
        const answer = await post(part);
        assert.equal(answer["fresh"], true, part);
        assert.ok(answer[field], part);
        had.set(part, (answer[field] as { capturedAtMs?: number }).capturedAtMs);
      }
      // Someone logs in to the router's own page: FengSui stands back, and says that this is not a reading of now
      cpe.human.loginSameIp();
      // A telemetry reading under two seconds old is answered as it is, and counts as one of now
      assert.equal((await post("telemetry/refresh"))["fresh"], true);
      await sleep(ON_DEMAND_REFRESH_MIN_GAP_MS + 100);
      for (const [part, field] of routes) {
        const answer = await post(part);
        assert.equal(answer["fresh"], false, part);
        assert.equal((answer[field] as { capturedAtMs?: number }).capturedAtMs, had.get(part), `${part}: the reading it had`);
      }
      // Gone again: a reading of now
      cpe.human.logout();
      await stack.monitor.refreshTelemetry({ ignoreCooldown: true });
      assert.equal((await post("settings/refresh"))["fresh"], true);
    } finally { await close(); }
  });

  it("answers a firewall switch write with the list as read after it, even when another read of the settings came in between", async () => {
    // Resolved from inside the write's session, continued outside it: the other read is no part of that session
    let seen: (() => void) | undefined;
    const written = new Promise<void>((resolve) => { seen = resolve; });
    let armed = false;
    const { cpe, stack, close } = await startAccessStack({}, true, (p, method) => {
      if (armed && p === "/api/security/firewall-switch" && method === "POST") seen?.();
      return undefined;
    });
    try {
      await waitFor(() => stack.monitor.getDeviceProbe() !== null, "startup probe");
      cpe.router.firewallList = { policy: "2", rows: [] };
      const before = await stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.equal(before?.firewallMacFilter?.macFilterSwitch, false);
      // Another tab, an agent or a timer asks for the settings while the write's session is open: its read is next in the queue,
      // ahead of the readings the write itself asks for once its session has ended
      let asked = false;
      const other = written.then(() => {
        asked = true;
        return stack.monitor.refreshSettings();
      });
      armed = true;
      // What the REST route does, without the time its answer takes to arrive: the lists as they are the moment the write is answered
      const settings = await stack.controls.setSecuritySwitches({ firewall: { macFilterSwitch: true } });
      const list = stack.monitor.getCachedAccessControl()?.firewallMacFilter;
      assert.equal(settings?.firewall.macFilterSwitch, true);
      assert.equal(asked, true, "the other read was asked for during the write");
      // Answered: the list is there, read with the switch as it is now, not unknown until somebody reads it again
      assert.deepEqual([list?.mainSwitch, list?.macFilterSwitch], [true, true]);
      assert.equal((await other as { firewall: { macFilterSwitch: boolean } } | null)?.firewall.macFilterSwitch, true, "read after the write");
    } finally { await close(); }
  });

  it("resolves MCP addresses only to a unique online device and checks it again inside the write session", async () => {
    const ipv4Address = "192.168.8.30";
    const old = { MACAddress: "00:00:5E:00:53:04", HostName: "Old", IPAddress: ipv4Address, Active: false, InterfaceType: "Wireless" };
    const seeded = JSON.parse(ACCESS_HOSTS) as (typeof old)[];
    let hosts = [old, ...seeded];
    const { stack, cpe, mcp, close } = await startAccessStack({
      MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true",
    }, true, p => p === "/api/system/HostInfo" ? { body: JSON.stringify(hosts) } : undefined);
    try {
      const call = (name: string, args: Record<string, unknown> = { action: "block" }) =>
        mcp("tools/call", { name, arguments: { ...args, ipv4Address, confirm: true } });
      assert.match(await call("set_device_firewall_access"), /"verified":true/);
      assert.deepEqual(cpe.router.firewallList.rows.map(r => r.value), ["00:00:5E:00:53:03"]);
      // DHCP changed after discovery. None of the three operations may act on a different device.
      hosts = [{ ...old, Active: true }, ...seeded.slice(0, 2)];
      assert.match(await call("set_device_firewall_access", { action: "unblock" }), /VALIDATION_ERROR/);
      assert.match(await call("set_device_internet_access"), /VALIDATION_ERROR/);
      assert.match(await call("manage_internet_time_rule", { action: "create", weekMask: "1000000", startTime: "08:00", endTime: "22:00" }), /VALIDATION_ERROR/);
      for (const ambiguous of [[{ ...old, Active: true }, ...seeded], [old, ...seeded.slice(0, 2)]]) {
        hosts = ambiguous;
        await stack.monitor.refreshTopology({ ignoreCooldown: true });
        const sessions = cpe.stats.challengeCalls;
        assert.match(await call("set_device_firewall_access"), /VALIDATION_ERROR/);
        assert.equal(cpe.stats.challengeCalls, sessions);
      }
      assert.equal(cpe.stats.writes.length, 1);
    } finally { await close(); }
  });

  it("omits protected device addresses from access errors over HTTP MCP and Bearer even for implicit matches", async () => {
    const { cpe, base, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true" });
    try {
      const headers = { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", "X-Requested-With": "XMLHttpRequest" };
      const post = (route: string, body: unknown) => fetch(base + route, { method: "POST", headers, body: JSON.stringify(body) });
      const requests = [
        await post("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: {
          name: "set_device_internet_access", arguments: { action: "block", ipv4Address: "127.0.0.1", confirm: true },
        } }),
        await post("/api/control/wifi-mac-filter", { mode: "allow", entries: [{ macAddress: "00:00:5E:00:53:03", name: "Example" }], confirm: true }),
      ];
      for (const response of requests) {
        const error = await response.text();
        assert.match(error, /cannot be cut off/);
        assert.doesNotMatch(error, /00:00:5E:00:53:02/i);
      }
      assert.equal(cpe.stats.writes.length, 0);
    } finally { await close(); }
  });

  it("protects the requesting device over HTTP MCP even when a tool supplies its address", async () => {
    const { cpe, base, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true" }, true);
    try {
      const response = await fetch(base + "/mcp", {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "set_device_firewall_access", arguments: { action: "block", macAddress: "00:00:5E:00:53:02", confirm: true } } }),
      });
      assert.match(await response.text(), /protected device/);
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 0);
    } finally { await close(); }
  });

  it("keeps the active note and author independently of the 256 latest firewall changes", async () => {
    const { stack, cpe, dir, close } = await startAccessStack({}, true);
    try {
      const macAddress = "00:00:5E:00:53:03";
      const others = Array.from({ length: 31 }, (_, i) => ({ macAddress: `02:00:5E:10:01:${String(i + 10)}`, name: "Example" }));
      const ctx = { requesterIp: null, confirm: true };
      const first = await stack.controls.setFirewallMacFilter({ kind: "block", macAddress, name: "Study tablet" }, ctx);
      const note = first.accessControl?.firewallHistory?.[0];
      assert.equal(note?.name, "Study tablet");
      for (let i = 0; i < 5; i++) {
        await stack.controls.setFirewallMacFilter({ kind: "entries", add: others }, ctx);
        await stack.controls.setFirewallMacFilter({ kind: "entries", remove: others.map(row => row.macAddress) }, ctx);
      }
      const ac = await stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.equal(ac?.firewallHistory?.length, 256);
      assert.ok(!ac?.firewallHistory?.some(row => row.macAddress === macAddress));
      assert.deepEqual(ac?.firewallNotes, [note]);
      const filePath = path.join(dir, "data", "state.json");
      assert.deepEqual(new EncryptedStateStore({ filePath, encryptionKey: "runtime_data_key_v1" }).load().latestAccessControl?.firewallNotes, [note]);
      const saved = cpe.router.firewallList.rows;
      cpe.router.firewallList.rows = [];
      assert.deepEqual((await stack.monitor.refreshAccessControl({ ignoreCooldown: true }))?.firewallNotes, []);
      cpe.router.firewallList.rows = saved;
      assert.deepEqual((await stack.monitor.refreshAccessControl({ ignoreCooldown: true }))?.firewallNotes, [], "a row added outside FengSui is not the previous local edit");
    } finally { await close(); }
  });

  for (const kind of ["wifi", "time"] as const) it(`preserves a verified ${kind} edit when reading the missing initial snapshot fails`, async t => {
    const { stack, cpe, close } = await startAccessStack();
    try {
      stack.stateStore.update({ latestAccessControl: null });
      const missing = t.mock.method(stack.monitor, "refreshAccessControl", async () => { throw new Error("offline"); });
      const device = { macAddress: "00:00:5E:00:53:03", name: "Study tablet" };
      const ctx = { requesterIp: null, confirm: true };
      const result = kind === "wifi" ? await stack.controls.setWifiAccess({ kind: "block", ...device }, ctx)
        : await stack.controls.manageTimeRule({ kind: "create", rule: { ...device, weekMask: "1111100", startTime: "07:00", endTime: "21:00" } }, ctx);
      assert.equal(result.verified, true);
      assert.equal(result.changed, true);
      assert.equal(result.accessControl, null);
      assert.equal(missing.mock.callCount(), 1);
      assert.equal(cpe.count(kind === "wifi" ? "/api/wlan/multi-macfilter-settings" : "/api/timerule/timerule", "POST"), 1);
    } finally { await close(); }
  });

  for (const fails of [false, true]) it(`keeps verified local names when the first snapshot ${fails ? "fails" : "is skipped"} without leaking them to the next router`, async t => {
    const { stack, dir, close } = await startAccessStack({}, true);
    try {
      stack.stateStore.update({ latestAccessControl: null });
      const missing = t.mock.method(stack.monitor, "refreshAccessControl", async () => {
        if (fails) throw new Error("offline");
        return null;
      });
      const macAddress = "00:00:5E:00:53:03";
      const result = await stack.controls.setFirewallMacFilter({ kind: "block", macAddress, name: "Study tablet" }, { requesterIp: null, confirm: true });
      assert.equal(result.verified, true);
      assert.equal(result.accessControl, null);
      missing.mock.restore();
      const filePath = path.join(dir, "data", "state.json");
      assert.doesNotMatch(fs.readFileSync(filePath, "utf8"), /Study tablet/);
      const reopened = new EncryptedStateStore({ filePath, encryptionKey: "runtime_data_key_v1" }).load();
      assert.match(JSON.stringify(reopened), /Study tablet/);
      const fresh = await stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.equal(fresh?.firewallNotes?.[0]?.name, "Study tablet");
      assert.equal(fresh?.firewallHistory?.[0]?.name, "Study tablet");
      stack.scheduler.emit("device:changed", stack.scheduler.device.snapshot());
      assert.doesNotMatch(JSON.stringify(stack.stateStore.getState()), /Study tablet/);
    } finally { await close(); }
  });

  it("changes a firewall list via REST and MCP with independent permissions, encrypted labels and masked copies", async () => {
    const { cpe, stack, base, mcp, close, dir } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true" }, true);
    try {
      await waitFor(() => stack.monitor.getDeviceProbe() !== null, "startup probe");
      await stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.equal(stack.scheduler.device.writeState("firewallMacFilter"), "enabled");
      assert.match(await mcp("tools/list", {}), /set_device_firewall_access/);
      const target = "00:00:5E:00:53:03";
      const post = (part: string, body: Record<string, unknown>) => fetch(base + "/api/control/firewall-" + part, {
        method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify(body),
      });
      await waitFor(() => stack.scheduler.getStatus().queueDepth === 0 && !cpe.isSlotTaken(), "no pending reads");
      const n = cpe.stats.challengeCalls;
      assert.equal((await post("device-access", { action: "block", macAddress: target })).status, 400);
      assert.equal(cpe.stats.challengeCalls, n, "missing confirm");
      for (const bad of [{ mode: "allow" }, { mode: "off" }, { mode: "deny", add: [] }, { add: [{ macAddress: "oops" }] }, { remove: Array(33).fill(target) }]) {
        assert.equal((await post("mac-filter", { ...bad, confirm: true })).status, 400);
        assert.equal(cpe.stats.challengeCalls, n, JSON.stringify(bad));
      }
      assert.equal(cpe.stats.challengeCalls, n);
      assert.equal((await post("device-access", { action: "block", macAddress: "00:00:5E:00:53:02", confirm: true })).status, 400);
      const reply = await post("device-access", { action: "block", macAddress: target, name: "Study tablet", confirm: true });
      assert.equal(reply.status, 200);
      const copy = await reply.text();
      assert.match(copy, /"changed":true/);
      assert.doesNotMatch(copy, /Study tablet|00:00:5E:00:53:03/);
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 1);
      assert.equal(cpe.router.firewall.macFilter, 0);
      assert.equal(cpe.isWifiBlocked(target), false);
      const fresh = await stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.equal(fresh?.firewallHistory?.[0]?.name, "Study tablet");
      assert.equal(fresh?.firewallHistory?.[0]?.channel, "token");
      assert.equal(fresh?.firewallHistory?.[0]?.action, "add");
      const filePath = path.join(dir, "data", "state.json");
      assert.doesNotMatch(fs.readFileSync(filePath, "utf8"), /Study tablet|00:00:5E:00:53:03/);
      const stored = new EncryptedStateStore({ filePath, encryptionKey: "runtime_data_key_v1" });
      assert.equal(stored.load().latestAccessControl?.firewallHistory?.[0]?.name, "Study tablet");
      const call = (name: string, args: Record<string, unknown>) => mcp("tools/call", { name, arguments: args });
      assert.match(await call("set_device_firewall_access", { action: "unblock", ipv4Address: "192.168.8.30" }), /CONFIRMATION_REQUIRED/);
      assert.match(await call("set_device_firewall_access", { action: "unblock", ipv4Address: "192.168.8.30", confirm: true }), /"changed":true/);
      assert.deepEqual(cpe.router.firewallList.rows, []);
      assert.equal(stack.monitor.getCachedAccessControl()?.firewallHistory?.[0]?.action, "remove");
      assert.match(await call("set_firewall_mac_filter", { add: [target], confirm: true }), /"changed":true/);
      assert.doesNotMatch(await call("get_access_control", {}), /Study tablet|00:00:5E:00:53:03/);
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 3);
      stack.scheduler.device.setDisabledWrites([{ model: "HiLink Lab", feature: "firewallMacFilter" }]);
      const readable = await stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.ok(readable?.firewallMacFilter?.entries.some(row => row.macAddress === target));
      const sessions = cpe.stats.challengeCalls;
      assert.equal((await post("device-access", { action: "unblock", macAddress: target, confirm: true })).status, 409);
      assert.match(await call("set_firewall_mac_filter", { remove: [target], confirm: true }), /DEVICE_WRITE_DISABLED/);
      assert.equal(cpe.stats.challengeCalls, sessions);
    } finally { await close(); }
  });

  it("blocks, restores and schedules devices over REST with confirmation, never cutting off the daemon's host or the caller", async () => {
    const { cpe, base, mcp, close } = await startAccessStack();
    try {
      const login = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: base },
        body: JSON.stringify({ token: "runtime_api_token_v1" }),
      });
      const web = {
        Cookie: /fengsui_sid=[0-9a-f]{64}/.exec(login.headers.get("set-cookie") ?? "")?.[0] ?? "",
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
        Origin: base,
      };
      const post = (route: string, body: Record<string, unknown>) => fetch(`${base}${route}`, { method: "POST", headers: web, body: JSON.stringify(asSent("POST", route, body)) });

      const view = (await (await fetch(`${base}/api/access-control`, { headers: web })).json()) as {
        guard: { daemonHostMac: string | null; requesterMac: string | null };
        accessControl: { wifiMacFilter: { enabled: boolean; maxEntries: number }; timeRules: { maxRules: number } };
      };
      assert.deepEqual(view.guard, { daemonHostMac: "00:00:5E:00:53:01", requesterMac: "00:00:5E:00:53:02" });
      assert.equal(view.accessControl.wifiMacFilter.enabled, false);
      assert.equal(view.accessControl.timeRules.maxRules, 16);

      const unconfirmed = await post("/api/control/wifi-access", { action: "block", macAddress: "00:00:5E:00:53:03", name: "phone", confirm: false });
      assert.equal(unconfirmed.status, 400);
      for (const mac of ["00:00:5E:00:53:01", "00:00:5E:00:53:02"]) {
        const refused = await post("/api/control/wifi-access", { action: "block", macAddress: mac, name: "x", confirm: true });
        assert.equal(refused.status, 400, mac);
        assert.match(((await refused.json()) as { message: string }).message, /cannot be cut off/);
      }
      assert.equal(cpe.router.macFilter.enable, "0", "refusals never reach the router");

      const blocked = await post("/api/control/wifi-access", { action: "block", macAddress: "00:00:5e:00:53:03", name: "phone", confirm: true });
      assert.equal(blocked.status, 200);
      const blockedBody = (await blocked.json()) as { changed: boolean; accessControl: { wifiMacFilter: { denyList: Array<{ macAddress: string }> } } };
      assert.equal(blockedBody.changed, true);
      assert.deepEqual(blockedBody.accessControl.wifiMacFilter.denyList.map((e) => e.macAddress), ["00:00:5E:00:53:03"]);
      assert.equal(cpe.isWifiBlocked("00:00:5E:00:53:03"), true);

      const whitelist = await post("/api/control/wifi-mac-filter", { mode: "allow", entries: [{ macAddress: "00:00:5E:00:53:03", name: "phone" }], confirm: true });
      assert.equal(whitelist.status, 400, "a whitelist without the caller's own Wi-Fi device is refused");

      const rule = await post("/api/control/time-rule", {
        action: "create",
        rule: { macAddress: "00:00:5E:00:53:03", name: "phone", weekMask: "1111100", startTime: "07:00", endTime: "21:00" },
        confirm: true,
      });
      assert.equal(rule.status, 200);
      assert.equal(cpe.router.timeRules.rules.length, 1);

      const restored = await post("/api/control/wifi-access", { action: "unblock", macAddress: "00:00:5E:00:53:03", confirm: true });
      assert.equal(restored.status, 200);
      assert.equal(cpe.isWifiBlocked("00:00:5E:00:53:03"), false);

      const api = (await (await fetch(`${base}/api/access-control`, { headers: { Authorization: "Bearer runtime_api_token_v1" } })).json()) as {
        guard: { daemonHostMac: string };
        accessControl: { timeRules: { rules: Array<{ devices: Array<{ macAddress: string; name: string }> }> } };
      };
      assert.equal(api.guard.daemonHostMac, "00:00:5E:**:**:**");
      assert.deepEqual(api.accessControl.timeRules.rules[0]?.devices, [{ macAddress: "00:00:5E:**:**:**", name: "<REDACTED>" }]);

      const tools = await mcp("tools/list", {});
      assert.match(tools, /"get_access_control"/);
      assert.doesNotMatch(tools, /set_device_internet_access|manage_internet_time_rule/, "AI cannot cut devices off by default");
      assert.match(await mcp("tools/call", { name: "set_device_internet_access", arguments: { action: "block", macAddress: "00:00:5E:00:53:03", confirm: true } }), /"isError":true|error/i);
      assert.equal(cpe.isWifiBlocked("00:00:5E:00:53:03"), false);
    } finally {
      await close();
    }
  });

  it("lets MCP agents block and restore devices by LAN address once MCP_ALLOW_ACCESS_CONTROL=true, with confirmation", async () => {
    const { cpe, mcp, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true" });
    try {
      assert.match(await mcp("tools/list", {}), /set_device_internet_access.*set_wifi_mac_filter.*manage_internet_time_rule/s);
      assert.match(await mcp("tools/call", { name: "set_device_internet_access", arguments: { action: "block", ipv4Address: "192.168.8.30" } }), /CONFIRMATION_REQUIRED/);
      await mcp("tools/call", { name: "set_device_internet_access", arguments: { action: "block", ipv4Address: "192.168.8.30", confirm: true } });
      assert.equal(cpe.isWifiBlocked("00:00:5E:00:53:03"), true);
      assert.match(await mcp("tools/call", { name: "set_device_internet_access", arguments: { action: "block", ipv4Address: "192.168.8.10", confirm: true } }), /runs FengSui/);
      await mcp("tools/call", { name: "set_wifi_mac_filter", arguments: { mode: "off", confirm: true } });
      assert.equal(cpe.isWifiBlocked("00:00:5E:00:53:03"), false);
      await mcp("tools/call", {
        name: "manage_internet_time_rule",
        arguments: { action: "create", ipv4Address: "192.168.8.30", weekMask: "0000011", startTime: "09:00", endTime: "23:00", confirm: true },
      });
      assert.equal(cpe.router.timeRules.rules[0]?.WeekEnable, "0000011");
      // The router names rules by TR-069 path (44+ characters); agents must be able to pass it back
      const ruleId = cpe.router.timeRules.rules[0]?.ID ?? "";
      assert.match(ruleId, /^InternetGatewayDevice\.X_FireWall\.TimeRule\.\d+\.$/);
      const updated = await mcp("tools/call", {
        name: "manage_internet_time_rule",
        arguments: { action: "update", id: ruleId, ipv4Address: "192.168.8.30", weekMask: "1111111", startTime: "08:00", endTime: "22:00", confirm: true },
      });
      assert.doesNotMatch(updated, /"isError":\s*true/);
      assert.equal(cpe.router.timeRules.rules[0]?.WeekEnable, "1111111");
      assert.doesNotMatch(await mcp("tools/call", { name: "manage_internet_time_rule", arguments: { action: "delete", id: ruleId, confirm: true } }), /"isError":\s*true/);
      assert.equal(cpe.router.timeRules.rules.length, 0);
    } finally {
      await close();
    }
  });

  it("rejects impossible quarter-hour minutes in REST and MCP before opening a time-rule session", async () => {
    const { cpe, mcp, base, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true" });
    try {
      const sessions = cpe.stats.challengeCalls;
      for (const [startTime, endTime] of [["08:60", "20:00"], ["09:00", "18:75"], ["07:90", "19:00"]]) {
        const rule = { macAddress: "00:00:5E:00:53:03", name: "Example", weekMask: "1000000", startTime, endTime };
        const reply = await fetch(base + "/api/control/time-rule", {
          method: "POST", headers: { Authorization: "Bearer runtime_api_token_v1", "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
          body: JSON.stringify({ action: "create", rule, confirm: true }),
        });
        assert.equal(reply.status, 400);
        assert.match(await mcp("tools/call", { name: "manage_internet_time_rule", arguments: {
          action: "create", ipv4Address: "192.168.8.30", weekMask: rule.weekMask, startTime, endTime, confirm: true,
        } }), /VALIDATION_ERROR/);
      }
      assert.equal(cpe.stats.challengeCalls, sessions);
      assert.equal(cpe.stats.writes.length, 0);
    } finally { await close(); }
  });

  it("deletes a time rule by id only, refusing extra devices before a router session", async () => {
    const { cpe, mcp, stack, close } = await startAccessStack({
      MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true",
    }, true);
    try {
      await waitFor(() => stack.monitor.getDeviceProbe() !== null, "startup probe");
      await stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      const sessions = cpe.stats.challengeCalls;
      const macAddress = "00:00:5E:00:53:03", ipv4Address = "192.168.8.30";
      for (const extra of [{ macAddress }, { ipv4Address }, { macAddress, ipv4Address }]) {
        const result = await mcp("tools/call", { name: "manage_internet_time_rule", arguments: {
          action: "delete", id: "InternetGatewayDevice.X_FireWall.TimeRule.1.", confirm: true, ...extra,
        } });
        assert.match(result, /VALIDATION_ERROR/);
        assert.doesNotMatch(result, /00:00:5E|192\.168/);
      }
      assert.equal(cpe.stats.challengeCalls, sessions);
      assert.equal(cpe.stats.writes.length, 0);
    } finally { await close(); }
  });

  it("rejects two competing device identifiers in each access tool before starting a session", async () => {
    const { cpe, mcp, stack, close } = await startAccessStack({
      MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true", MCP_ALLOW_EXPERIMENTAL: "true",
    }, true);
    try {
      await waitFor(() => stack.monitor.getDeviceProbe() !== null, "startup probe");
      await stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      const sessions = cpe.stats.challengeCalls;
      const device = { confirm: true, macAddress: "00:00:5E:00:53:03", ipv4Address: "192.168.8.20" };
      for (const name of ["set_device_firewall_access", "set_device_internet_access", "manage_internet_time_rule"]) {
        const action = name === "manage_internet_time_rule"
          ? { action: "create", weekMask: "1000000", startTime: "08:00", endTime: "22:00" } : { action: "block" };
        const result = await mcp("tools/call", { name, arguments: { ...device, ...action } });
        assert.match(result, /VALIDATION_ERROR/);
        assert.doesNotMatch(result, /00:00:5E|192\.168/);
      }
      assert.equal(cpe.stats.challengeCalls, sessions);
      assert.equal(cpe.stats.writes.length, 0);
    } finally { await close(); }
  });

  it("refuses an agent's incomplete access-control call without opening a router session or writing", async () => {
    const { cpe, mcp, close } = await startAccessStack({ MCP_ALLOW_MUTATIONS: "true", MCP_ALLOW_ACCESS_CONTROL: "true" });
    try {
      const call = (name: string, args: Record<string, unknown>): Promise<string> => mcp("tools/call", { name, arguments: { ...args, confirm: true } });
      const writes = (): number => cpe.stats.requests.filter((r) => r.method === "POST" && !r.path.startsWith("/api/user/")).length;
      const before = { logins: cpe.stats.challengeCalls, writes: writes() };
      assert.match(await call("set_wifi_mac_filter", {}), /VALIDATION_ERROR/, "nothing to change: no rewrite of the current list");
      assert.match(await call("manage_internet_time_rule", { action: "delete" }), /VALIDATION_ERROR/);
      assert.match(await call("manage_internet_time_rule", { action: "create", ipv4Address: "192.168.8.30" }), /VALIDATION_ERROR/);
      assert.equal(cpe.stats.challengeCalls, before.logins, "refused before any router session");
      assert.equal(writes(), before.writes);
    } finally {
      await close();
    }
  });
});

describe("Read-only Bearer token (API_TOKEN_READONLY)", () => {
  it("lets dashboards and agents read and refresh but never write, over REST and MCP", async () => {
    const cpe = createStrictCpe({ latencyMs: 2 });
    const dir = tempDir("fengsui-readonly-");
    const envPath = writeEnv(dir, { ...baseEnv(dir, cpe.password), API_TOKEN_READONLY: "readonly_api_token_v1", SMS_ENABLED: "false", MCP_ALLOW_MUTATIONS: "true" });
    const config = loadConfig({ envPath, ignoreProcessEnv: true });
    const stack = createFengSuiRuntime({ config, envPath, fetchImpl: cpe.fetchImpl, notifyFetchImpl: createNotifyFetch().fetchImpl, log: () => undefined });
    try {
      const bound = await startServeDaemon(stack);
      assert.ok(bound);
      const base = `http://127.0.0.1:${bound.port}`;
      const call = (token: string, method: string, route: string, body?: unknown) =>
        fetch(`${base}${route}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(asSent(method, route, body)) }),
        });
      const ro = "readonly_api_token_v1";
      assert.equal((await call(ro, "GET", "/api/telemetry")).status, 200);
      assert.equal((await call(ro, "GET", "/api/session/status")).status, 200);
      assert.equal((await call(ro, "POST", "/api/telemetry/refresh", {})).status, 200, "a read session is allowed");
      for (const [route, body] of [
        ["/api/control/reboot", { confirm: true }],
        ["/api/control/unlock", {}],
        ["/api/control/band-lock", { lteBands: ["B1"] }],
        ["/api/control/security", { upnpEnabled: true }],
        ["/api/control/wifi-access", { action: "block", macAddress: "00:00:5E:00:53:03", confirm: true }],
        ["/api/session/reset-breaker", {}],
        ["/api/sms/send", { phone: "+353830000001", content: "hi" }],
      ] as const) {
        const res = await call(ro, "POST", route, body);
        assert.equal(res.status, 403, route);
        assert.equal(((await res.json()) as { errorCode: string }).errorCode, "READ_ONLY_TOKEN", route);
      }
      assert.equal(cpe.stats.writes.length, 0, "nothing reached the router");

      const mcp = async (token: string, method: string, params: Record<string, unknown>) =>
        (await (await call(token, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method, params })).json()) as {
          result: { tools?: Array<{ name: string }>; isError?: boolean; structuredContent?: { errorCode?: string } };
        };
      const roTools = (await mcp(ro, "tools/list", {})).result.tools?.map((t) => t.name) ?? [];
      assert.ok(roTools.includes("get_cpe_telemetry"));
      assert.ok(!roTools.some((n) => ["lock_band", "lock_cell", "unlock_rf_locks", "set_security_switches", "reboot_cpe"].includes(n)));
      const refused = await mcp(ro, "tools/call", { name: "reboot_cpe", arguments: { confirm: true } });
      assert.equal(refused.result.isError, true);
      assert.equal(refused.result.structuredContent?.errorCode, "READ_ONLY_TOKEN");
      assert.doesNotMatch(JSON.stringify(refused.result.structuredContent), /API_TOKEN/, "tokens come from the console, not .env");
      assert.equal((await mcp(ro, "tools/call", { name: "get_cpe_telemetry", arguments: {} })).result.isError, false);
      assert.equal(cpe.stats.writes.length, 0);

      // The full token keeps full control; the web login does not accept the read-only token
      const fullTools = (await mcp("runtime_api_token_v1", "tools/list", {})).result.tools?.map((t) => t.name) ?? [];
      assert.ok(fullTools.includes("reboot_cpe"));
      const login = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: base },
        body: JSON.stringify({ token: ro }),
      });
      assert.equal(login.status, 401);
    } finally {
      await stack.close();
      removeTempDir(dir);
    }
  });

  it("refuses a read-only token that equals the full token or the router password", () => {
    const dir = tempDir("fengsui-readonly-cfg-");
    try {
      for (const value of ["runtime_api_token_v1", "router_password_x"]) {
        const envPath = writeEnv(dir, { ...baseEnv(dir, "router_password_x"), API_TOKEN_READONLY: value });
        assert.throws(() => loadConfig({ envPath, ignoreProcessEnv: true }), /API_TOKEN_READONLY must differ/);
      }
    } finally {
      removeTempDir(dir);
    }
  });
});
