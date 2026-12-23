import assert from "node:assert/strict";
import { asSent } from "./helpers/confirm.ts";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { testHttpServer } from "./helpers/http-server.ts";
import { FengSuiMcpServer } from "../src/mcp-server.ts";
import { NotificationHub } from "../src/notify/hub.ts";
import { ContactBook } from "../src/sms/contacts.ts";
import { SmsMirrorStore } from "../src/sms/mirror.ts";
import { SmsService } from "../src/sms/service.ts";
import { SseEventBus } from "../src/sse-bus.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { type MockSmsCpeOptions, createMockSmsCpe } from "./helpers/mock-sms-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";
import { mockConnection } from "./helpers/connection.ts";
import { consoleSettingsFor } from "./helpers/console-settings.ts";

async function createSmsHttpFixture(opts: { smsEnabled?: boolean; mock?: MockSmsCpeOptions; agentSendPolicy?: "known" | "any"; agentSendLimitPerHour?: number; now?: () => number } = {}) {
  const mock = createMockSmsCpe({
    messages: [
      { index: 40001, phone: "DemoBank", content: "Your verification code is 482913", date: "2026-10-29 09:00:00", smstat: "0", box: 1 },
      { index: 40002, phone: "+353830000001", content: "Dinner at 7?", date: "2026-10-29 18:00:00", smstat: "0", box: 1 },
    ],
    ...opts.mock,
  });
  const tmpDir = tempDir("fengsui-sms-http-");
  const envPath = path.join(tmpDir, ".env");
  fs.writeFileSync(
    envPath,
    [
      "CPE_URL=http://192.168.8.1",
      `CPE_PASSWORD=${mock.password}`,
      "API_TOKEN=sms_http_api_token",
      "WEB_HOST=127.0.0.1",
      "WEB_PORT=0",
      "ALLOWED_HOSTS=127.0.0.1",
      `STATE_FILE=${path.join(tmpDir, "state.json")}`,
      `STATIC_DIR=${path.join(tmpDir, "no-static")}`,
    ].join("\n")
  );
  const config = loadConfig({ envPath, ignoreProcessEnv: true });
  const stateStore = new EncryptedStateStore({ filePath: config.stateFile, encryptionKey: config.dataEncryptionKey });
  const connection = mockConnection({ password: config.cpePassword, fetchImpl: mock.fetchImpl }, { cpeUrl: config.cpeUrl });
  const core = createFengSuiCore({
    connection,
    stateStore,
    timeseries: new TimeSeriesRingBuffer({ retentionHours: 24 }),
    pollIntervalMs: 60_000,
    smsCountersEnabled: true,
  });
  const scheduler = core.scheduler;
  core.monitor.init();
  const cipher = StorageCipher.fromSecret(config.dataEncryptionKey);
  const settings = consoleSettingsFor(config);
  const contacts = new ContactBook({ filePath: config.contactsFile, cipher, defaultCountryCode: "+353" });
  const mirror = new SmsMirrorStore({ filePath: config.smsFile, cipher, defaultCountryCode: "+353", contacts });
  // Token sends follow the agents' send policy; most tests here are about the routes, so they lift it
  const sms = new SmsService({
    scheduler,
    monitor: core.monitor,
    mirror,
    contacts,
    forwarding: { settings },
    defaultCountryCode: "+353",
    sleep: async () => undefined,
    agentSendPolicy: opts.agentSendPolicy ?? "any",
    agentSendLimitPerHour: opts.agentSendLimitPerHour ?? 100,
    ...(opts.now ? { now: opts.now } : {}),
  });
  const sseBus = new SseEventBus({ heartbeatMs: 2000 });
  sseBus.attachCore(core);
  sseBus.attachSms(sms);
  const hub = new NotificationHub({ scheduler, sms, channels: [{ name: "test", notifyAlert: async () => undefined }] });
  hub.start();
  const smsEnabled = opts.smsEnabled !== false;
  const server = testHttpServer({
    config,
    settings,
    core,
    sseBus,
    mcpServer: new FengSuiMcpServer({ allowMutations: true, core }),
    sms: smsEnabled ? sms : null,
    notificationHub: hub,
  });
  const bound = await server.listen();
  const baseUrl = `http://${bound.host}:${bound.port}`;
  const headers = { Authorization: "Bearer sms_http_api_token", "Content-Type": "application/json" };
  const get = async (p: string) => {
    const res = await fetch(`${baseUrl}${p}`, { headers });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const post = async (p: string, body: unknown, extraHeaders: Record<string, string> = {}) => {
    const res = await fetch(`${baseUrl}${p}`, { method: "POST", headers: { ...headers, ...extraHeaders }, body: JSON.stringify(asSent("POST", p, body)) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  /** A signed-in console session's POST (the owner, not a token). */
  const consolePost = async (p: string, body: unknown) => {
    const consoleHeaders = (cookie: string) => ({ "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: baseUrl, Cookie: cookie });
    const login = await fetch(`${baseUrl}/api/auth/login`, { method: "POST", headers: consoleHeaders(""), body: JSON.stringify({ password: "sms_http_api_token" }) });
    assert.equal(login.status, 200);
    const cookie = `fengsui_sid=${/fengsui_sid=([0-9a-f]{64})/.exec(login.headers.get("set-cookie") ?? "")?.[1] ?? ""}`;
    const res = await fetch(`${baseUrl}${p}`, { method: "POST", headers: consoleHeaders(cookie), body: JSON.stringify(asSent("POST", p, body)) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return {
    mock,
    scheduler,
    sms,
    consolePost,
    hub,
    sseBus,
    baseUrl,
    headers,
    get,
    post,
    cleanup: async () => {
      hub.stop();
      sseBus.stop();
      await server.close();
      await sms.stop();
      await stopFengSuiCore(core);
      removeTempDir(tmpDir);
    },
  };
}

async function readSseUntil(res: Response, needle: string, timeoutMs = 3000): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (!buffer.includes(needle)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`SSE did not deliver ${needle}`);
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`SSE did not deliver ${needle}`)), remaining)),
      ]);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return buffer;
}

describe("SMS / alert / notification configuration", () => {
  it("parses typed SMS, Telegram, alert and MCP SMS settings with safe fallbacks", () => {
    const tmpDir = tempDir("fengsui-sms-cfg-");
    try {
      const base = { CPE_PASSWORD: "pw_fixture", STATE_FILE: path.join(tmpDir, "data", "state.json") };
      const defaults = loadConfig({ overrides: base, ignoreProcessEnv: true, envPath: path.join(tmpDir, "none.env") });
      assert.equal(defaults.smsEnabled, true);
      assert.equal(defaults.defaultCountryCode, "", "unset: taken from the SIM at runtime");
      assert.equal(defaults.smsFile, path.join(tmpDir, "data", "sms.json"));
      assert.equal(defaults.contactsFile, path.join(tmpDir, "data", "contacts.json"));
      assert.equal(defaults.telegramStateFile, path.join(tmpDir, "data", "telegram.json"));
      assert.equal(defaults.smsFullSyncIntervalMs, 1_800_000);
      assert.equal(defaults.smsSendStatusTimeoutMs, 45_000);
      assert.equal(defaults.alertNotifyMinSeverity, "warning");
      assert.equal(defaults.mcpSmsAccess, "read");
      assert.equal(defaults.mcpSmsSendPolicy, "known");
      assert.equal(defaults.mcpSmsSendLimitPerHour, 10);
      assert.equal(defaults.telegramApiBase, "https://api.telegram.org");
      assert.deepEqual(defaults.telegramChatIds, []);
      assert.deepEqual(defaults.telegramGroupMembers, {});

      const custom = loadConfig({
        overrides: {
          ...base,
          SMS_ENABLED: "false",
          DEFAULT_COUNTRY_CODE: "86",
          SMS_FILE: path.join(tmpDir, "x", "m.json"),
          SMS_FULL_SYNC_INTERVAL_MS: "1000",
          SMS_SEND_STATUS_TIMEOUT_MS: "999999",
          SMS_AUTO_MARK_READ: "yes",
          SMS_SEED_EXISTING_ON_START: "off",
          TELEGRAM_CHAT_IDS: "123, -1001234, bad, , -1001234:42, -1005:7, -1005:8, -1005:7, 9:10",
          ALERT_NOTIFY_MIN_SEVERITY: "CRITICAL",
          ALERTS_ENABLED: "0",
          ALERT_RSRP_THRESHOLD_DBM: "-105",
          MCP_SMS_ACCESS: "Full",
          MCP_SMS_SEND_POLICY: "whatever",
          MCP_SMS_SEND_LIMIT_PER_HOUR: "-3",
          WEBHOOK_URL: "https://hooks.example.com/x",
        },
        ignoreProcessEnv: true,
        envPath: path.join(tmpDir, "none.env"),
      });
      assert.equal(custom.smsEnabled, false);
      assert.equal(custom.defaultCountryCode, "+86");
      assert.equal(custom.smsFile, path.join(tmpDir, "x", "m.json"));
      assert.equal(custom.smsFullSyncIntervalMs, 60_000);
      assert.equal(custom.smsSendStatusTimeoutMs, 120_000);
      assert.equal(custom.smsAutoMarkRead, true);
      assert.equal(custom.smsSeedExistingOnStart, false);
      assert.deepEqual(custom.telegramChatIds, ["123", "-1001234", "-1005", "9"]);
      // A user ID names who may act in a group; on a private chat it means nothing
      assert.deepEqual(custom.telegramGroupMembers, { "-1001234": ["42"], "-1005": ["7", "8"] });
      assert.equal(custom.alertNotifyMinSeverity, "critical");
      assert.equal(custom.alertsEnabled, false);
      assert.equal(custom.alertRsrpThresholdDbm, -105);
      assert.equal(custom.mcpSmsAccess, "full");
      assert.equal(custom.mcpSmsSendPolicy, "known");
      assert.equal(custom.mcpSmsSendLimitPerHour, 0);
      assert.equal(custom.webhookUrl, "https://hooks.example.com/x");
      assert.equal(
        loadConfig({ overrides: { ...base, DEFAULT_COUNTRY_CODE: "abc" }, ignoreProcessEnv: true, envPath: path.join(tmpDir, "none.env") })
          .defaultCountryCode,
        "",
        "an unreadable value is ignored: the SIM decides"
      );
    } finally {
      removeTempDir(tmpDir);
    }
  });
});

describe("/api/sms REST routes, /api/alerts and SMS SSE events", () => {
  it("only lets the owner read or confirm SMS forwarding changes and never sends while setting them up", async () => {
    const fx = await createSmsHttpFixture();
    const route = "/api/sms/forwarding";
    const phone = "+353830000008";
    const add = { action: "add", phone, revision: 0 };
    try {
      assert.equal((await fx.get(route)).body["errorCode"], "CONSOLE_ONLY");
      assert.equal((await fx.post(route, add)).body["errorCode"], "CONSOLE_ONLY");
      const headers = { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: fx.baseUrl };
      const session = await fetch(fx.baseUrl + "/api/auth/login", { method: "POST", headers, body: JSON.stringify({ password: "sms_http_api_token" }) });
      const owner = { ...headers, Cookie: session.headers.get("set-cookie")?.split(";")[0] ?? "" };
      const request = async (body?: object) => {
        const reply = await fetch(fx.baseUrl + route, { headers: owner, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
        return { status: reply.status, data: await reply.json() as { forwarding: { enabled: boolean; recipients: { phone: string }[]; revision: number } } };
      };
      assert.equal((await request()).data.forwarding.enabled, false);
      assert.equal((await request(add)).status, 400, "explicit confirmation");
      const saved = await request({ ...add, confirm: true });
      assert.equal(saved.status, 200);
      assert.equal(saved.data.forwarding.recipients[0]?.phone, phone);
      assert.equal((await request({ ...add, revision: 1, confirm: true })).status, 400, "duplicate");
      assert.equal((await request({ action: "enable", revision: 1, confirm: true })).data.forwarding.enabled, true);
      assert.equal((await request({ action: "disable", revision: 1, confirm: true })).status, 400, "stale edit");
      assert.equal((await request()).data.forwarding.revision, 2);
      assert.equal((await request({ action: "remove", revision: 2, phone, confirm: true })).data.forwarding.enabled, false);
      assert.equal(fx.mock.requests.length, 0);
      assert.ok(!JSON.stringify((await fx.get("/api/sms/status")).body).includes(phone));
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps the original notification but never streams automatic copies or grants send permission to a token", async () => {
    const fx = await createSmsHttpFixture({ agentSendPolicy: "known", mock: { pendingStatusPolls: 0 } });
    const phone = "+447700900001";
    try {
      await fx.sms.sync();
      await fx.sms.forwarding.change({ action: "add", phone, revision: 0 });
      await fx.sms.forwarding.change({ action: "enable", revision: 1 });
      const stream = await fetch(fx.baseUrl + "/api/events", { headers: fx.headers });
      const pending = readSseUntil(stream, "event: contacts:updated");
      fx.mock.pushIncoming({ phone: "DemoBank", content: "Account notice", date: "2026-10-30 10:00:00" });
      await fx.sms.sync();
      await fx.sms.forwarding.drain();
      await fx.sms.sync();
      await fx.post("/api/sms/contacts/upsert", { phone: "0830000009", name: "Sam" });
      const frames = await pending;
      assert.match(frames, /event: sms:new/);
      assert.doesNotMatch(frames, /event: sms:sent|447700900001/);
      assert.equal(fx.mock.sentRequests.length, 1);
      assert.equal((await fx.post("/api/sms/send", { phone, content: "Hello" })).body["errorCode"], "RECIPIENT_NOT_ALLOWED");
    } finally {
      await fx.cleanup();
    }
  });

  it("serves status, countries, threads, thread detail and contacts from the mirror", async () => {
    const fx = await createSmsHttpFixture();
    await fx.sms.sync("full");
    const status = await fx.get("/api/sms/status");
    assert.equal(status.status, 200);
    assert.equal((status.body["status"] as { mirror: { messagesTotal: number } }).mirror.messagesTotal, 2);
    const countries = await fx.get("/api/sms/countries");
    assert.equal(countries.body["defaultCountryCode"], "+353");
    assert.equal((countries.body["countries"] as unknown[]).length, 54);

    // The bank's code was already on the router at the first sync: a token never sees it
    const threads = await fx.get("/api/sms/threads?filter=otp&limit=5");
    assert.deepEqual(threads.body["threads"], []);
    const searched = await fx.get("/api/sms/threads?search=dinner");
    assert.equal((searched.body["threads"] as unknown[]).length, 1);
    for (const bad of ["/api/sms/threads?filter=spam", "/api/sms/threads?limit=-1", "/api/sms/thread", `/api/sms/thread?key=${"x".repeat(65)}`]) {
      const res = await fx.get(bad);
      assert.equal(res.status, 400, bad);
      assert.equal(res.body["errorCode"], "VALIDATION_ERROR");
    }
    const thread = await fx.get("/api/sms/thread?phone=0830000001");
    assert.equal((thread.body["thread"] as { threadKey: string; messages: unknown[] }).threadKey, "+353830000001");
    const contacts = await fx.get("/api/sms/contacts?search=&limit=10");
    assert.deepEqual(contacts.body, { ok: true, total: 0, contacts: [] });
    assert.equal((await fx.get("/api/sms/nope")).status, 404);
    await fx.cleanup();
  });

  it("shows a token a one-time code only for ten minutes after it arrived, and the console every code", async () => {
    let clock = Date.parse("2026-10-30T10:00:00Z");
    const fx = await createSmsHttpFixture({ now: () => clock });
    try {
      await fx.sms.sync("full");
      fx.mock.pushIncoming({ phone: "DemoBank", content: "Your verification code is 731846", date: "2026-10-30 10:00:00" });
      await fx.sms.sync("incremental");
      type Message = { content: string; verificationCode: string | null; codeHidden?: true };
      const bankMessages = async (headers?: Record<string, string>): Promise<Message[]> => {
        const res = await fetch(`${fx.baseUrl}/api/sms/thread?key=alpha:demobank`, headers ? { headers } : { headers: fx.headers });
        return ((await res.json()) as { thread: { messages: Message[] } }).thread.messages;
      };
      const view = (messages: Message[]) => messages.map((m) => [m.content, m.verificationCode, m.codeHidden ?? false]);

      assert.deepEqual(view(await bankMessages()), [
        ["Your verification code is [code hidden]", null, true],
        ["Your verification code is 731846", "731846", false],
      ]);
      const fresh = await fx.get("/api/sms/threads?filter=otp");
      assert.deepEqual((fresh.body["threads"] as Array<{ latestOtp: string }>).map((t) => t.latestOtp), ["731846"]);

      clock += 10 * 60_000;
      assert.deepEqual(view(await bankMessages())[1], ["Your verification code is [code hidden]", null, true]);
      assert.deepEqual((await fx.get("/api/sms/threads?search=731846")).body["threads"], []);
      const uid = fx.sms.getThread("alpha:demobank").messages[1]!.uid;
      await fx.post("/api/sms/delete", { uids: [uid] });
      const trash = (await fx.get("/api/sms/trash")).body["messages"] as Message[];
      assert.deepEqual(view(trash), [["Your verification code is [code hidden]", null, true]]);

      // The signed-in console still reads every code
      const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: fx.baseUrl },
        body: JSON.stringify({ password: "sms_http_api_token" }),
      });
      const cookie = `fengsui_sid=${/fengsui_sid=([0-9a-f]{64})/.exec(login.headers.get("set-cookie") ?? "")?.[1] ?? ""}`;
      assert.deepEqual(view(await bankMessages({ Cookie: cookie })), [["Your verification code is 482913", "482913", false]]);
    } finally {
      await fx.cleanup();
    }
  });

  it("previews, sends, marks read, deletes and syncs through the guarded POST routes", async () => {
    const fx = await createSmsHttpFixture();
    await fx.sms.sync("full");
    const preview = await fx.post("/api/sms/preview", { phone: "0830000001", content: "你好" });
    assert.equal((preview.body["preview"] as { encoding: { encoding: string } }).encoding.encoding, "UCS2");
    assert.equal((await fx.post("/api/sms/preview", { content: 42 })).status, 400);

    const sent = await fx.post("/api/sms/send", { phone: "0830000001", content: "On my way" });
    assert.equal(sent.status, 200);
    assert.deepEqual(sent.body["resolvedPhones"], ["+353830000001"]);
    assert.equal((sent.body["messages"] as Array<{ content: string }>)[0]?.content, "On my way");
    assert.equal((await fx.post("/api/sms/send", { phones: ["0830000001", 5], content: "x" })).status, 400);
    assert.equal((await fx.post("/api/sms/send", { phone: "abc", content: "x" })).status, 400);
    assert.equal((await fx.post("/api/sms/send", { phone: "0830000001" })).status, 400);
    assert.equal((await fx.post("/api/sms/send", { phones: Array(6).fill("0830000001"), content: "x" })).status, 400);

    const read = await fx.post("/api/sms/read", { threadKey: "+353830000001" });
    assert.deepEqual([read.status, read.body["count"]], [200, 1]);
    const otpUid = fx.sms.getThread("alpha:demobank").messages[0]!.uid;
    assert.equal((await fx.post("/api/sms/delete", { uids: ["unknown"] })).status, 400);
    assert.equal((await fx.post("/api/sms/delete", {})).status, 400);
    const deleted = await fx.post("/api/sms/delete", { uids: [otpUid] });
    assert.deepEqual(deleted.body, { ok: true, deleted: 1, uids: [otpUid], trashDays: 30 });
    assert.deepEqual(fx.mock.deleteBatches, [[40001]]);

    assert.equal((await fx.post("/api/sms/sync", { mode: "weekly" })).status, 400);
    const synced = await fx.post("/api/sms/sync", {});
    assert.equal((synced.body["summary"] as { mode: string }).mode, "full");
    const incremental = await fx.post("/api/sms/sync", { mode: "incremental" });
    assert.equal(incremental.status, 200);
    assert.equal((await fx.post("/api/sms/unknown", {})).status, 404);
    const put = await fetch(`${fx.baseUrl}/api/sms/send`, { method: "PUT", headers: fx.headers });
    assert.equal(put.status, 405);
    const anon = await fetch(`${fx.baseUrl}/api/sms/status`);
    assert.equal(anon.status, 401);
    await fx.cleanup();
  });

  it("lists and restores Recently deleted with a token, and deletes for good only from a signed-in console", async () => {
    const fx = await createSmsHttpFixture();
    try {
      await fx.sms.sync("full");
      const otpUid = fx.sms.getThread("alpha:demobank").messages[0]!.uid;
      const dinnerUid = fx.sms.getThread("+353830000001").messages[0]!.uid;
      await fx.post("/api/sms/delete", { uids: [otpUid, dinnerUid] });

      const listed = await fx.get("/api/sms/trash");
      assert.equal(listed.status, 200);
      assert.equal(listed.body["trashDays"], 30);
      const messages = listed.body["messages"] as Array<{ uid: string; deletedAtIso: string; purgeAtIso: string; content: string }>;
      assert.deepEqual(messages.map((m) => m.uid).sort(), [otpUid, dinnerUid].sort());
      assert.ok(messages.every((m) => Date.parse(m.purgeAtIso) - Date.parse(m.deletedAtIso) === 30 * 24 * 60 * 60_000));

      assert.equal((await fx.post("/api/sms/trash/restore", { uids: ["unknown"] })).status, 400);
      assert.equal((await fx.post("/api/sms/trash/restore", {})).status, 400);
      assert.deepEqual((await fx.post("/api/sms/trash/restore", { uids: [dinnerUid] })).body, { ok: true, restored: 1, uids: [dinnerUid] });
      assert.equal(fx.sms.getThread("+353830000001").messages[0]?.localOnly, true);

      // For good: never with a token, however strong
      const refused = await fx.post("/api/sms/trash/purge", { all: true });
      assert.deepEqual([refused.status, refused.body["errorCode"]], [403, "CONSOLE_ONLY"]);
      assert.equal(fx.sms.listTrash().length, 1);

      const origin = fx.baseUrl;
      const console = (cookie: string) => ({ "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: origin, Cookie: cookie });
      const login = await fetch(`${fx.baseUrl}/api/auth/login`, { method: "POST", headers: console(""), body: JSON.stringify({ password: "sms_http_api_token" }) });
      assert.equal(login.status, 200);
      const cookie = `fengsui_sid=${/fengsui_sid=([0-9a-f]{64})/.exec(login.headers.get("set-cookie") ?? "")?.[1] ?? ""}`;
      const purge = async (body: unknown) => {
        const res = await fetch(`${fx.baseUrl}/api/sms/trash/purge`, { method: "POST", headers: console(cookie), body: JSON.stringify(asSent("POST", "/api/sms/trash/purge", body)) });
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      };
      assert.equal((await purge({ uids: ["unknown"] })).status, 400);
      assert.equal((await purge({ all: "yes" })).status, 400);
      assert.equal((await purge({})).status, 400);
      assert.deepEqual((await purge({ uids: [otpUid] })).body, { ok: true, purged: 1, uids: [otpUid] });
      assert.deepEqual((await purge({ all: true })).body, { ok: true, purged: 0, uids: [] });
      assert.equal(fx.sms.listTrash().length, 0);
    } finally {
      await fx.cleanup();
    }
  });

  it("maps router send failures to 502 SMS_SEND_FAILED and a yielding router to 409", async () => {
    const fx = await createSmsHttpFixture({ mock: { sendOutcome: "fail", pendingStatusPolls: 0 } });
    await fx.sms.sync("full");
    const failed = await fx.post("/api/sms/send", { phones: ["+353830000001"], content: "x" });
    assert.equal(failed.status, 502);
    assert.equal(failed.body["errorCode"], "SMS_SEND_FAILED");
    assert.match(String(failed.body["message"]), /code 113018/);
    fx.mock.control.stateLoginXml = () =>
      "<response><State>0</State><lockstatus>0</lockstatus><remainwaittime>0</remainwaittime></response>";
    const yielded = await fx.post("/api/sms/send", { phone: "+353830000001", content: "x" });
    assert.equal(yielded.status, 409);
    assert.equal(yielded.body["errorCode"], "BROWSER_SESSION_YIELDED");
    await fx.cleanup();
  });

  it("answers 423 CIRCUIT_BREAKER_OPEN once a wrong password tripped the breaker, without another login", async () => {
    const fx = await createSmsHttpFixture({
      mock: { intercept: (p) => (p === "/api/user/authentication_login" ? "<error><code>108006</code><remaincount>2</remaincount></error>" : undefined) },
    });
    try {
      const logins = (): number => fx.mock.requests.filter((r) => r.path === "/api/user/authentication_login").length;
      const first = await fx.post("/api/sms/send", { phone: "+353830000001", content: "x" });
      assert.equal(first.status, 423);
      assert.equal(first.body["errorCode"], "CIRCUIT_BREAKER_OPEN");
      const breaker = first.body["circuitBreaker"] as { code: string; remainCount: number };
      assert.deepEqual([breaker.code, breaker.remainCount], ["108006", 2]);
      assert.match(String(first.body["message"]), /FengSui settings → Router/, "the way out: fix the password in the console");
      const retried = await fx.post("/api/sms/send", { phone: "+353830000001", content: "x" });
      assert.equal(retried.status, 423);
      assert.equal(logins(), 1, "the latched breaker spends no second password attempt");
    } finally {
      await fx.cleanup();
    }
  });

  it("holds a token's REST sends to the agents' recipient policy and hourly budget, shared with MCP", async () => {
    const fx = await createSmsHttpFixture({ agentSendPolicy: "known", agentSendLimitPerHour: 2 });
    try {
      // A number that only wrote to us is not known: refused before any session
      const before = fx.mock.sentRequests.length;
      const stranger = await fx.post("/api/sms/send", { phone: "+353830000001", content: "x" });
      assert.deepEqual([stranger.status, stranger.body["errorCode"]], [403, "RECIPIENT_NOT_ALLOWED"]);
      assert.equal(fx.mock.sentRequests.length, before, "nothing reached the router");

      // A contact the token files is agent-made, whether saved one by one or in a vCard
      await fx.post("/api/sms/contacts/upsert", { phone: "+353830000002", name: "Filed by a script" });
      await fx.post("/api/sms/contacts/import-vcf", { vcf: "BEGIN:VCARD\nFN:Card\nTEL:+353830000003\nEND:VCARD" });
      assert.equal(fx.sms.contacts.resolvePhone("+353830000002")?.source, "mcp");
      assert.equal(fx.sms.contacts.resolvePhone("+353830000003")?.source, "mcp");
      for (const phone of ["+353830000002", "+353830000003"]) {
        assert.equal((await fx.post("/api/sms/send", { phone, content: "x" })).body["errorCode"], "RECIPIENT_NOT_ALLOWED");
      }

      // The owner's console is not held to it, and what the owner saves becomes known
      const owner = await fx.consolePost("/api/sms/send", { phone: "+353830000001", content: "From the console" });
      assert.equal(owner.status, 200);
      const saved = await fx.consolePost("/api/sms/contacts/upsert", { phone: "+353830000002", name: "Saved by the owner" });
      assert.equal((saved.body["contact"] as { source: string }).source, "manual");

      // One slot per recipient: two known numbers spend the whole budget of two
      const both = await fx.post("/api/sms/send", { phones: ["+353830000001", "+353830000002"], content: "x" });
      assert.equal(both.status, 200);
      const over = await fx.post("/api/sms/send", { phone: "+353830000001", content: "x" });
      assert.deepEqual([over.status, over.body["errorCode"]], [429, "SMS_RATE_LIMITED"]);
      // MCP draws from the same budget
      assert.throws(() => fx.sms.agentGuard.admit(["+353830000001"]), /send budget exhausted/);
    } finally {
      await fx.cleanup();
    }
  });

  it("refunds a token's budget slot when the router never got the message", async () => {
    const fx = await createSmsHttpFixture({ agentSendPolicy: "any", agentSendLimitPerHour: 1 });
    try {
      // Too long a message is refused before any session: the slot comes back
      const tooLong = await fx.post("/api/sms/send", { phone: "+353830000001", content: "é".repeat(1500) });
      assert.equal(tooLong.status, 400);
      assert.equal((await fx.post("/api/sms/send", { phone: "+353830000001", content: "x" })).status, 200);
      assert.equal((await fx.post("/api/sms/send", { phone: "+353830000001", content: "x" })).status, 429);
    } finally {
      await fx.cleanup();
    }
  });

  it("manages contacts including large vCard imports beyond the default 64 KiB body cap", async () => {
    const fx = await createSmsHttpFixture();
    const saved = await fx.post("/api/sms/contacts/upsert", { phone: "0830000001", name: "Aoife", note: "neighbour" });
    const id = (saved.body["contact"] as { id: string }).id;
    assert.equal((await fx.post("/api/sms/contacts/upsert", { phone: "0830000001" })).status, 400);
    assert.deepEqual((await fx.post("/api/sms/contacts/delete", { id })).body, { ok: true, deleted: true });

    // Numbers in the spare country code 999 (no subscriber anywhere): the reserved test blocks hold too few
    const cards = Array.from({ length: 900 }, (_, i) => `BEGIN:VCARD\nFN:Person ${i}\nNOTE:${"n".repeat(60)}\nTEL:+9992${String(i).padStart(7, "0")}\nEND:VCARD`).join("\n");
    assert.ok(cards.length > 64 * 1024);
    const imported = await fx.post("/api/sms/contacts/import-vcf", { vcf: cards });
    assert.equal(imported.status, 200);
    assert.equal((imported.body["summary"] as { added: number }).added, 900);
    const huge = await fetch(`${fx.baseUrl}/api/sms/contacts/import-vcf`, {
      method: "POST",
      headers: fx.headers,
      body: JSON.stringify({ vcf: "x".repeat(4 * 1024 * 1024 + 10) }),
    }).catch(() => null);
    assert.ok(huge === null || huge.status === 413);
    await fx.cleanup();
  });

  it("streams SMS events and the SMS status snapshot over /api/events, and lists alerts", async () => {
    const fx = await createSmsHttpFixture();
    await fx.sms.sync("full");
    const stream = await fetch(`${fx.baseUrl}/api/events`, { headers: { Authorization: "Bearer sms_http_api_token" } });
    const pending = readSseUntil(stream, "event: contacts:updated");
    await new Promise((r) => setTimeout(r, 30));
    await fx.post("/api/sms/send", { phone: "0830000001", content: "Streamed" });
    await fx.post("/api/sms/contacts/upsert", { phone: "0830000009", name: "Brian" });
    const frames = await pending;
    assert.match(frames, /event: hello\ndata: .*"sms":\{"counters"/);
    assert.match(frames, /event: sms:sent\ndata: .*"source":"token"/, "a Bearer token is not the console");
    assert.match(frames, /event: sms:status/);
    assert.match(frames, /event: contacts:updated\ndata: \{"total":1\}/);

    fx.scheduler.raiseAlert({ severity: "warning", code: "WAN_DOWN", messageZh: "z", messageEn: "e" });
    await new Promise((r) => setTimeout(r, 10));
    const alerts = await fx.get("/api/alerts");
    assert.equal((alerts.body["alerts"] as Array<{ code: string }>).at(-1)?.code, "WAN_DOWN");
    assert.deepEqual(alerts.body["notifications"], { test: { delivered: 1, failed: 0, lastError: null } });
    await fx.cleanup();
  });

  it("answers 404 SMS_DISABLED when SMS is turned off", async () => {
    const fx = await createSmsHttpFixture({ smsEnabled: false });
    const res = await fx.get("/api/sms/status");
    assert.equal(res.status, 404);
    assert.equal(res.body["errorCode"], "SMS_DISABLED");
    await fx.cleanup();
  });
});
