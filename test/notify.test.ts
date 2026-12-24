import assert from "node:assert/strict";
import { TELEGRAM_COMMANDS } from "../src/operations/registry.ts";
import { type FengSuiCore, createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import crypto from "node:crypto";
import path from "node:path";
import { describe, it } from "node:test";
import type { GlobalTelemetrySnapshot } from "../src/cpe-domain.ts";
import { StorageCipher } from "../src/encrypted-file.ts";
import { NotificationHub, type NotificationChannel, isAlertSeverity } from "../src/notify/hub.ts";
import { TelegramApi, TelegramApiError, normalizeTelegramApiBase } from "../src/notify/telegram-api.ts";
import { BOT_MENU, TelegramBot, type TelegramBotOptions, TelegramStateStore, type TelegramUpdate, escapeTelegramHtml, truncateTelegramHtml } from "../src/notify/telegram-bot.ts";
import { WebhookNotifier, normalizeWebhookUrl, signWebhookPayload, webhookSigningWarnings } from "../src/notify/webhook.ts";
import { ContactBook } from "../src/sms/contacts.ts";
import { SmsMirrorStore } from "../src/sms/mirror.ts";
import { SmsService } from "../src/sms/service.ts";
import type { EnrichedSmsMessage } from "../src/sms/types.ts";
import { type AlertEventRecord, EncryptedStateStore } from "../src/state-store.ts";
import { BrowserSessionYieldedError, DeviceNotIdentifiedError, SchedulerStoppedError } from "../src/scheduler.ts";
import { CpeApiError } from "../src/session-errors.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { daemonOn } from "./helpers/driver-daemon.ts";
import { createMockSmsCpe } from "./helpers/mock-sms-cpe.ts";
import { Nros2 } from "./helpers/nradio-nros2.ts";
import { NRADIO_PASSWORD, NRADIO_URL, NradioPages, nradioRouter } from "./helpers/nradio-router.ts";
import { OPENWRT_PASSWORD, openwrtRouter } from "./helpers/openwrt-router.ts";
import { createBrandSmsFixture } from "./helpers/sms-brand-fixture.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";
import { ZTE_PASSWORD, zteRouter } from "./helpers/zte-goform-router.ts";
import { mockConnection } from "./helpers/connection.ts";

const TOKEN = "123456:TEST_TOKEN_abcdefghijklmnopqrstuv";
const HUMAN_LOGGED_IN = "<response><State>0</State><lockstatus>0</lockstatus><remainwaittime>0</remainwaittime></response>";

interface TgCall {
  method: string;
  payload: Record<string, unknown>;
  /** The ID Telegram gave a message the call sent. */
  messageId?: number;
}

/** How Telegram answers an edit: a Bot API error, or no answer at all. */
type EditFailure = { code: number; description: string; retryAfter?: number } | "network";

function createFakeTelegram(opts: { updates?: TelegramUpdate[][]; vcf?: string; failPolls?: boolean; sendDelayMs?: number; rateLimitPolls?: number } = {}) {
  const calls: TgCall[] = [];
  /** Switch at run time: `"network"` fails every sendMessage like an unreachable host, a number is a Telegram error code. */
  /** `sendIf`: only the messages it picks fail: `"network"` as an unreachable host, a number as Telegram refusing it. */
  const failures: {
    send?: "network" | number;
    sendIf?: (payload: Record<string, unknown>) => "network" | number | false;
    /** Holds a message's answer until the promise it gives settles. */
    sendWait?: (payload: Record<string, unknown>) => Promise<void> | undefined;
  } = {};
  /** Forum topics deleted or closed since: a sendMessage into one is refused the way Telegram does. */
  const goneTopics = new Set<number>();
  /** Answers for the next editMessageText calls, in order (then they succeed). */
  const editFailures: EditFailure[] = [];
  let completedSends = 0;
  let messageSeq = 100;
  const batches = [...(opts.updates ?? [])];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.includes("/file/")) return new Response(opts.vcf ?? "", { status: 200 });
    const method = url.pathname.split("/").pop() ?? "";
    const call: TgCall = { method, payload: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> };
    calls.push(call);
    const ok = (result: unknown): Response => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    if (method === "editMessageText") {
      const failure = editFailures.shift();
      if (failure === "network") throw new TypeError("fetch failed");
      if (failure) {
        const parameters = failure.retryAfter !== undefined ? { parameters: { retry_after: failure.retryAfter } } : {};
        return new Response(JSON.stringify({ ok: false, error_code: failure.code, description: failure.description, ...parameters }), { status: failure.code });
      }
      return ok(true);
    }
    if (method === "sendMessage") {
      const forced = failures.sendIf?.(call.payload) ?? false;
      if (failures.send === "network" || forced === "network") throw new TypeError("fetch failed");
      if (forced !== false) {
        return new Response(JSON.stringify({ ok: false, error_code: forced, description: "Bad Request: message to be replied not found" }), { status: forced });
      }
      const thread = call.payload["message_thread_id"];
      if (typeof thread === "number" && goneTopics.has(thread)) {
        return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: message thread not found" }), { status: 400 });
      }
      if (failures.send === 429) {
        return new Response(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests: retry after 30", parameters: { retry_after: 30 } }), { status: 429 });
      }
      if (typeof failures.send === "number") {
        return new Response(JSON.stringify({ ok: false, error_code: failures.send, description: "Forbidden: bot was blocked by the user" }), { status: failures.send });
      }
      if (opts.sendDelayMs) await new Promise((resolve) => setTimeout(resolve, opts.sendDelayMs));
      await failures.sendWait?.(call.payload);
      completedSends += 1;
      call.messageId = ++messageSeq;
      return ok({ message_id: call.messageId });
    }
    if (method === "getFile") return ok({ file_path: "documents/contacts.vcf", file_size: (opts.vcf ?? "").length });
    if (method === "getMe") return ok({ id: 42, is_bot: true, username: "FengSuiBot" });
    if (method === "getUpdates") {
      if (opts.failPolls) throw new TypeError("fetch failed");
      if (opts.rateLimitPolls) {
        const retryAfter = opts.rateLimitPolls;
        return new Response(JSON.stringify({ ok: false, error_code: 429, description: `Too Many Requests: retry after ${retryAfter}`, parameters: { retry_after: retryAfter } }), { status: 429 });
      }
      const batch = batches.shift();
      if (batch) return ok(batch);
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
  const sends = (chatId?: string) =>
    calls.filter((c) => c.method === "sendMessage" && (chatId === undefined || c.payload["chat_id"] === chatId));
  const lastText = (chatId: string) => String(sends(chatId).at(-1)?.payload["text"] ?? "");
  const buttons = (call: TgCall | undefined) =>
    ((call?.payload["reply_markup"] as { inline_keyboard?: Array<Array<{ callback_data: string }>> } | undefined)?.inline_keyboard ?? [])
      .flat()
      .map((b) => b.callback_data);
  /** What a chat shows last: a message sent or edited (text and buttons). */
  const shown = (chatId: string) =>
    calls.filter((c) => (c.method === "sendMessage" || c.method === "editMessageText") && c.payload["chat_id"] === chatId);
  const latestText = (chatId: string) => String(shown(chatId).at(-1)?.payload["text"] ?? "");
  /** The card of the SMS draft shown last in a chat: its text, buttons and message ID. */
  const draftCard = (chatId: string) => {
    // The newest message sent with a draft's buttons, as its latest send or edit shows it
    const idOf = (c: TgCall): number | undefined => (c.method === "sendMessage" ? c.messageId : Number(c.payload["message_id"]));
    const newest = shown(chatId).findLast((c) => c.method === "sendMessage" && buttons(c).some((data) => data.startsWith("cs:")));
    const call = newest ? shown(chatId).findLast((c) => idOf(c) === newest.messageId) : undefined;
    return { text: String(call?.payload["text"] ?? ""), buttons: buttons(call), messageId: (call && idOf(call)) ?? -1 };
  };
  /** The callback data of a draft card's button for `op` ("send", "x", "txt"…), as the card shows it last. */
  const draftButton = (chatId: string, op: string) => draftCard(chatId).buttons.find((data) => new RegExp(`^cs:[^:]+:${op}(?::|$)`).test(data)) ?? "cs:missing";
  return {
    fetchImpl,
    calls,
    failures,
    goneTopics,
    editFailures,
    sends,
    lastText,
    latestText,
    draftCard,
    draftButton,
    buttons,
    completedSends: () => completedSends,
    of: (method: string) => calls.filter((c) => c.method === method),
  };
}

function createBotFixture(
  opts: {
    smsEnabled?: boolean;
    vcf?: string;
    updates?: TelegramUpdate[][];
    failPolls?: boolean;
    sendDelayMs?: number;
    rateLimitPolls?: number;
    linkSecret?: TelegramBotOptions["linkSecret"];
    allowedChatIds?: string[];
    envGroupMembers?: Record<string, string[]>;
    /** Where the bot reads the default country (the daemon passes the SIM's once it is known). */
    country?: () => string;
    /** "Got it" under the AI agent test's reminder. */
    acknowledgeAgentTest?: () => boolean;
    locale?: "en" | "zh-CN";
  } = {}
) {
  const mock = createMockSmsCpe({
    messages: [
      { index: 40001, phone: "DemoBank", content: "Your verification code is 482913", date: "2026-10-29 09:00:00", smstat: "0", box: 1 },
      { index: 40002, phone: "+353830000001", content: "Dinner at 7?", date: "2026-10-29 18:00:00", smstat: "0", box: 1 },
      { index: 40003, phone: "+353830000001", content: "Sure", date: "2026-10-29 18:05:00", smstat: "3", box: 2 },
    ],
  });
  const tmpDir = tempDir("fengsui-notify-");
  const stateStore = new EncryptedStateStore({ filePath: path.join(tmpDir, "state.json"), encryptionKey: "bot_key" });
  const connection = mockConnection(mock);
  const core = createFengSuiCore({
    connection,
    stateStore,
    timeseries: new TimeSeriesRingBuffer({ retentionHours: 24 }),
    pollIntervalMs: 60_000,
    smsCountersEnabled: true,
  });
  const scheduler = core.scheduler;
  core.monitor.init();
  const cipher = StorageCipher.fromSecret("bot_key");
  const contacts = new ContactBook({ filePath: path.join(tmpDir, "contacts.json"), cipher, defaultCountryCode: "+353" });
  const mirror = new SmsMirrorStore({ filePath: path.join(tmpDir, "sms.json"), cipher, defaultCountryCode: "+353", contacts });
  const service = new SmsService({ scheduler, monitor: core.monitor, mirror, contacts, defaultCountryCode: "+353", sleep: async () => undefined, seedExistingOnStart: false });
  const tg = createFakeTelegram({ vcf: opts.vcf, updates: opts.updates, failPolls: opts.failPolls, sendDelayMs: opts.sendDelayMs, rateLimitPolls: opts.rateLimitPolls });
  const api = new TelegramApi({ token: TOKEN, fetchImpl: tg.fetchImpl });
  let clock = Date.parse("2026-10-30T10:00:00Z");
  const state = new TelegramStateStore({ filePath: path.join(tmpDir, "telegram.json"), cipher, now: () => clock });
  const logs: string[] = [];
  const bot = new TelegramBot({
    api,
    core,
    state,
    sms: opts.smsEnabled === false ? null : service,
    authToken: "dashboard_api_token",
    ...(opts.linkSecret ? { linkSecret: opts.linkSecret } : {}),
    ...(opts.acknowledgeAgentTest ? { acknowledgeAgentTest: opts.acknowledgeAgentTest } : {}),
    allowedChatIds: opts.allowedChatIds ?? ["1001"],
    ...(opts.envGroupMembers ? { envGroupMembers: opts.envGroupMembers } : {}),
    defaultCountryCode: opts.country ?? "+353",
    locale: opts.locale ?? "en",
    now: () => clock,
    log: (line) => logs.push(line),
  });
  let updateId = 0;
  const message = (chatId: number, text: string, extra: Partial<NonNullable<TelegramUpdate["message"]>> = {}) =>
    // Telegram gives private chats positive IDs and groups negative ones
    bot.handleUpdate({ update_id: ++updateId, message: { message_id: 500 + updateId, chat: { id: chatId, type: chatId > 0 ? "private" : "group" }, text, ...extra } });
  /** `topic`: the forum topic of the card the button is on. */
  const callback = (chatId: number, data: string, messageId = 777, fromId?: number, topic?: number) =>
    bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: `cb${updateId}`,
        data,
        message: { message_id: messageId, chat: { id: chatId }, ...(topic !== undefined ? { message_thread_id: topic, is_topic_message: true } : {}) },
        ...(fromId !== undefined ? { from: { id: fromId } } : {}),
      },
    });
  /** Tap the button `op` of the SMS draft card a chat shows last (`fromId`, `topic`: who taps, and where). */
  const tap = (chatId: number, op: string, fromId?: number, topic?: number) => {
    const card = tg.draftCard(String(chatId));
    return callback(chatId, tg.draftButton(String(chatId), op), card.messageId, fromId, topic);
  };
  return {
    mock,
    core,
    scheduler,
    service,
    contacts,
    state,
    bot,
    tg,
    logs,
    message,
    callback,
    tap,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
    cipher,
    stateFile: path.join(tmpDir, "telegram.json"),
    cleanup: async () => {
      await bot.stop();
      await service.stop();
      await stopFengSuiCore(core);
      // Linking and unlinking save telegram.json in the background: removing the dir under it fails with ENOTEMPTY
      await state.flush();
      removeTempDir(tmpDir);
    },
  };
}

describe("TelegramApi transport", () => {
  it("keeps the bot token out of its errors, whatever the network or Telegram says (audit 3.9)", async () => {
    const failing = new TelegramApi({ token: TOKEN, fetchImpl: async (url) => Promise.reject(new TypeError(`fetch failed for ${String(url)}`)) });
    await assert.rejects(failing.call("getMe", {}), (err: unknown) => err instanceof TelegramApiError && !err.message.includes(TOKEN) && err.message.includes("/bot<token>/getMe"));
    const echoing = new TelegramApi({ token: TOKEN, fetchImpl: async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: `bad bot ${TOKEN}` }), { status: 400 }) });
    await assert.rejects(echoing.call("getMe", {}), (err: unknown) => err instanceof TelegramApiError && !err.message.includes(TOKEN) && !err.description.includes(TOKEN));
    const download = new TelegramApi({
      token: TOKEN,
      fetchImpl: async (url) => (String(url).includes("/file/") ? Promise.reject(new TypeError(`fetch failed for ${String(url)}`)) : new Response(JSON.stringify({ ok: true, result: { file_path: "documents/a.vcf", file_size: 10 } }))),
    });
    await assert.rejects(download.downloadFileText("f1", 100), (err: unknown) => err instanceof TelegramApiError && !err.message.includes(TOKEN));
  });

  it("validates the token format and normalizes the Bot API base URL", () => {
    assert.throws(() => new TelegramApi({ token: "not-a-token" }), /invalid format/);
    assert.throws(() => new TelegramApi({ token: "123:short" }), /invalid format/);
    assert.equal(normalizeTelegramApiBase("https://tg.example.com/bot-api/"), "https://tg.example.com/bot-api");
    assert.throws(() => normalizeTelegramApiBase("ftp://tg.example.com"), /http\(s\)/);
    assert.throws(() => normalizeTelegramApiBase("https://user:pw@tg.example.com"), /credentials/);
    assert.throws(() => normalizeTelegramApiBase("https://tg.example.com/?x=1"), /query/);
    // The bot token travels in the URL path: plain http is only acceptable to a LAN Bot API server
    assert.throws(() => normalizeTelegramApiBase("http://tg.example.com"), /https/);
    assert.equal(normalizeTelegramApiBase("http://192.168.8.10:8081"), "http://192.168.8.10:8081");
  });

  it("maps API failures without ever leaking the token and bounds file downloads", async () => {
    const responses: Array<() => Response | Promise<Response>> = [
      () => new Response(JSON.stringify({ ok: true, result: { id: 1 } })),
      () => new Response(JSON.stringify({ ok: false, error_code: 403, description: "Forbidden: bot was blocked" }), { status: 403 }),
      () => {
        throw new TypeError("fetch failed");
      },
      () => new Response("<html>gateway</html>", { status: 502 }),
      () => new Response(JSON.stringify({ ok: true, result: { file_path: "../../etc/passwd" } })),
      () => new Response(JSON.stringify({ ok: true, result: { file_path: "docs/big.vcf", file_size: 10_000 } })),
      () => new Response(JSON.stringify({ ok: true, result: { file_path: "docs/a.vcf" } })),
      () => new Response("x".repeat(50), { status: 200 }),
      () => new Response(JSON.stringify({ ok: true, result: { file_path: "docs/a.vcf" } })),
      () => new Response("missing", { status: 404 }),
    ];
    const urls: string[] = [];
    const api = new TelegramApi({
      token: TOKEN,
      apiBase: "https://tg.example.com",
      fetchImpl: async (input) => {
        urls.push(String(input));
        return await responses.shift()!();
      },
    });
    assert.equal((await api.call<{ id: number }>("getMe")).id, 1);
    assert.equal(urls[0], `https://tg.example.com/bot${TOKEN}/getMe`);
    for (const pattern of [/\(403\): Forbidden: bot was blocked/, /fetch failed/, /invalid JSON response/]) {
      await assert.rejects(
        () => api.call("sendMessage", { chat_id: 1 }),
        (err: unknown) => err instanceof TelegramApiError && pattern.test(err.message) && !err.message.includes(TOKEN)
      );
    }
    await assert.rejects(() => api.call("bad method!"), /Invalid Telegram method/);
    await assert.rejects(() => api.downloadFileText("f1", 1000), /missing file path/);
    await assert.rejects(() => api.downloadFileText("f2", 1000), /exceeds 1000 bytes/);
    await assert.rejects(() => api.downloadFileText("f3", 10), /exceeds 10 bytes/);
    await assert.rejects(() => api.downloadFileText("f4", 1000), /\(404\): download failed/);
  });
});

describe("WebhookNotifier", () => {
  it("posts timestamp-signed JSON and retries once on network errors and 5xx", async () => {
    const seen: Array<{ headers: Headers; body: string }> = [];
    const statuses = [503, 200];
    const notifier = new WebhookNotifier({
      url: "https://hooks.example.com/fengsui",
      secret: "hook_secret",
      now: () => Date.parse("2026-10-30T10:00:00Z"),
      sleep: async () => undefined,
      fetchImpl: async (_input, init) => {
        seen.push({ headers: new Headers(init?.headers), body: String(init?.body) });
        return new Response(null, { status: statuses.shift() ?? 200 });
      },
    });
    await notifier.notifyAlert({ id: "a1", tsIso: "2026-10-30T10:00:00Z", severity: "warning", code: "WAN_DOWN", messageZh: "zh", messageEn: "en" });
    assert.equal(seen.length, 2);
    const first = seen[0]!;
    const timestamp = first.headers.get("x-fengsui-timestamp") ?? "";
    assert.equal(timestamp, String(Date.parse("2026-10-30T10:00:00Z") / 1000));
    assert.equal(first.headers.get("x-fengsui-signature"), signWebhookPayload("hook_secret", timestamp, first.body));
    assert.equal(
      first.headers.get("x-fengsui-signature"),
      `sha256=${crypto.createHmac("sha256", "hook_secret").update(`${timestamp}.${first.body}`).digest("hex")}`
    );
    assert.equal(first.headers.get("x-fengsui-event"), "alert");
    const body = JSON.parse(first.body) as { event: string; data: { alert: { code: string } } };
    assert.equal(body.event, "alert");
    assert.equal(body.data.alert.code, "WAN_DOWN");
    // One delivery id per event, in the signed body and its header, the same on the retry (audit 3.8)
    const deliveryId = first.headers.get("x-fengsui-delivery") ?? "";
    assert.match(deliveryId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal((JSON.parse(first.body) as { deliveryId: string }).deliveryId, deliveryId);
    assert.equal(seen[1]?.headers.get("x-fengsui-delivery"), deliveryId);
    assert.equal(seen[1]?.body, first.body);

    let attempts = 0;
    const flaky = new WebhookNotifier({
      url: "http://192.168.8.10:9000/hook",
      sleep: async () => undefined,
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) throw new TypeError("fetch failed");
        return new Response("ok", { status: 200 });
      },
    });
    await flaky.notifySms({ uid: "u1" } as unknown as EnrichedSmsMessage);
    assert.equal(attempts, 2);
  });

  it("warns at start of an unsigned webhook outside the LAN and of a short secret (audit 3.8)", () => {
    assert.equal(webhookSigningWarnings("https://hooks.example.com/fengsui", "").length, 1);
    assert.match(webhookSigningWarnings("https://hooks.example.com/fengsui", "")[0] ?? "", /WEBHOOK_SECRET is empty/);
    assert.deepEqual(webhookSigningWarnings("http://192.168.8.10:9000/hook", ""), [], "inside the LAN, unsigned is a choice");
    assert.match(webhookSigningWarnings("https://hooks.example.com/fengsui", "short")[0] ?? "", /shorter than 32 bytes/);
    assert.deepEqual(webhookSigningWarnings("https://hooks.example.com/fengsui", "x".repeat(32)), []);
  });

  it("does not retry client errors, omits the signature without a secret, and validates the URL", async () => {
    let calls = 0;
    let headers = new Headers();
    const notifier = new WebhookNotifier({
      url: "https://hooks.example.com/x",
      sleep: async () => undefined,
      fetchImpl: async (_input, init) => {
        calls += 1;
        headers = new Headers(init?.headers);
        return new Response(null, { status: 400 });
      },
    });
    await assert.rejects(() => notifier.deliver("alert", {}), /responded 400/);
    assert.equal(calls, 1);
    assert.equal(headers.get("x-fengsui-signature"), null);
    assert.throws(() => normalizeWebhookUrl("file:///etc/passwd"), /http\(s\)/);
    assert.throws(() => normalizeWebhookUrl("https://u:p@hooks.example.com"), /credentials/);
    assert.equal(normalizeWebhookUrl(" https://hooks.example.com/a?b=1 "), "https://hooks.example.com/a?b=1");
    // SMS bodies and one-time codes must not cross the internet in clear text
    assert.throws(() => normalizeWebhookUrl("http://hooks.example.com/x"), /https/);
    assert.throws(() => normalizeWebhookUrl("http://203.0.113.10/x"), /https/);
    assert.equal(normalizeWebhookUrl("http://192.168.8.10:8123/api/webhook/x"), "http://192.168.8.10:8123/api/webhook/x");
    assert.equal(normalizeWebhookUrl("http://homeassistant.local:8123/x"), "http://homeassistant.local:8123/x");
  });
});

describe("NotificationHub", () => {
  it("announces a recovery wherever its problem was announced, and a dropped carrier as a warning", async () => {
    const fx = createBotFixture();
    try {
      for (const minSeverity of ["warning", "critical"] as const) {
        const received: string[] = [];
        const channel: NotificationChannel = {
          name: "tg",
          notifyAlert: async (a) => {
            received.push(a.code);
          },
        };
        const hub = new NotificationHub({ scheduler: fx.scheduler, channels: [channel], alertMinSeverity: minSeverity });
        for (const code of ["WAN_UP", "SIGNAL_RECOVERED", "LOCK_REALIGNED", "CA_DROPPED", "CPE_RECOVERED", "DUPLICATE_DAEMON_CLEARED", "TEST_NOTE"]) {
          await hub.dispatchAlert({ id: code, tsIso: "2026-11-02T08:00:00.000Z", severity: "info", code, messageZh: code, messageEn: code });
        }
        assert.deepEqual(
          received,
          minSeverity === "warning"
            ? ["WAN_UP", "SIGNAL_RECOVERED", "LOCK_REALIGNED", "CA_DROPPED", "CPE_RECOVERED", "DUPLICATE_DAEMON_CLEARED"]
            : ["CPE_RECOVERED", "DUPLICATE_DAEMON_CLEARED"],
          minSeverity
        );
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("filters alerts by severity, fans SMS out to every channel and isolates channel failures", async () => {
    const fx = createBotFixture();
    const received: string[] = [];
    const good: NotificationChannel = {
      name: "good",
      notifySms: async (m) => {
        received.push(`sms:${m.uid}`);
      },
      notifyAlert: async (a) => {
        received.push(`alert:${a.code}`);
      },
    };
    const broken: NotificationChannel = {
      name: "broken",
      notifySms: async () => {
        throw new Error("down");
      },
    };
    const logs: string[] = [];
    const hub = new NotificationHub({ scheduler: fx.scheduler, sms: fx.service, channels: [good, broken], alertMinSeverity: "warning", log: (l) => logs.push(l) });
    hub.start();
    hub.start();
    fx.scheduler.raiseAlert({ severity: "info", code: "TEST_NOTE", messageZh: "z", messageEn: "e" });
    fx.scheduler.raiseAlert({ severity: "critical", code: "CPE_UNREACHABLE", messageZh: "z", messageEn: "e" });
    fx.service.emit("sms:new", { uid: "m1" });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(received.sort(), ["alert:CPE_UNREACHABLE", "sms:m1"]);
    assert.deepEqual(hub.getStats()["broken"], { delivered: 0, failed: 1, lastError: "down" });
    assert.equal(hub.getStats()["good"]?.delivered, 2);
    assert.match(logs[0] ?? "", /broken failed to deliver sms\.received: down/);
    hub.stop();
    hub.stop();
    fx.service.emit("sms:new", { uid: "m2" });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(received.length, 2);
    assert.equal(isAlertSeverity("warning"), true);
    assert.equal(isAlertSeverity("loud"), false);
    await fx.cleanup();
  });
});

describe("Telegram HTML truncation", () => {
  /** Tags left open (Telegram rejects unbalanced HTML with 400 "can't parse entities"). */
  const unbalanced = (html: string): string[] => {
    const open: string[] = [];
    for (const m of html.matchAll(/<(\/?)([a-z-]+)[^>]*>/g)) {
      if (m[1]) open.splice(open.lastIndexOf(m[2] ?? ""), 1);
      else open.push(m[2] ?? "");
    }
    return open;
  };

  it("cuts long HTML without splitting a tag or an entity and closes what it left open", () => {
    const html = `<b>Title</b>\n<blockquote>${"a &amp; b &lt;c&gt; ".repeat(400)}</blockquote>\n<i>tail</i>`;
    for (const max of [100, 101, 102, 103, 104, 1000, 3900]) {
      const cut = truncateTelegramHtml(html, max);
      assert.ok(cut.length <= max, `${cut.length} > ${max}`);
      assert.deepEqual(unbalanced(cut), [], `balanced at ${max}`);
      assert.doesNotMatch(cut, /&[a-z#0-9]*(?![a-z#0-9;])(?=…|<|$)/i, `no dangling entity at ${max}`);
      assert.doesNotMatch(cut, /<[^>]*$/, `no dangling tag at ${max}`);
      assert.match(cut, /…/);
    }
    assert.equal(truncateTelegramHtml("<b>short</b>", 3900), "<b>short</b>");
  });

  it("never cuts a character in two: an emoji at the cut goes whole or not at all", () => {
    // Every emoji is two UTF-16 units: one cut lands between them, whatever the reserve is
    const html = `<blockquote>${"🙂".repeat(200)}</blockquote>`;
    for (const max of [120, 121, 122, 123]) {
      const cut = truncateTelegramHtml(html, max);
      assert.ok(cut.length <= max);
      assert.doesNotMatch(cut, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, `a whole character at the cut (max ${max})`);
    }
  });

  it("keeps /chat on a thread of long messages within Telegram's limit and valid", async () => {
    const fx = createBotFixture();
    for (let i = 0; i < 10; i++) fx.service.mirror.addPending("+353830000001", `${"Long <reply> & more ".repeat(30)}${i}`, `2026-10-30 10:0${i}:00`);
    await fx.message(1001, "/chat 0830000001");
    const text = fx.tg.lastText("1001");
    assert.ok(text.length <= 4096, `${text.length} characters`);
    assert.deepEqual(unbalanced(text), []);
    await fx.cleanup();
  });
});

describe("TelegramBot", () => {
  it("authorizes chats with the API token, deletes the token message and rate-limits guesses", async () => {
    const fx = createBotFixture();
    await fx.message(2002, "/inbox");
    assert.match(fx.tg.lastText("2002"), /not authorized[\s\S]*<code>2002<\/code>/);
    await fx.message(2002, "/auth");
    assert.match(fx.tg.lastText("2002"), /Usage: <code>\/auth/);
    for (let i = 0; i < 5; i++) await fx.message(2002, "/auth wrong-token");
    assert.match(fx.tg.lastText("2002"), /Wrong code or token/);
    await fx.message(2002, "/auth dashboard_api_token");
    assert.match(fx.tg.lastText("2002"), /Verification paused/);
    assert.ok(fx.tg.of("deleteMessage").length >= 7);

    fx.advance(11 * 60_000);
    await fx.message(2002, "/auth dashboard_api_token");
    assert.match(fx.tg.lastText("2002"), /Linked/);
    assert.equal(fx.state.isAuthorized("2002", []), true);
    await fx.message(2002, "/auth@FengSuiBot dashboard_api_token");
    assert.match(fx.tg.lastText("2002"), /already authorized/);
    await fx.state.flush();
    await fx.cleanup();
  });

  it("forgets failed /auth attempts once their window has passed, however many chats tried", async () => {
    const fx = createBotFixture();
    try {
      for (let chat = 3000; chat < 3015; chat++) await fx.message(chat, "/auth wrong-token");
      assert.equal(fx.bot.authFailureChats, 15);
      fx.advance(11 * 60_000);
      await fx.message(3100, "/auth wrong-token");
      assert.equal(fx.bot.authFailureChats, 1, "only the chat whose failure is inside the window is kept");
      await fx.message(3200, "/auth");
      assert.equal(fx.bot.authFailureChats, 1, "asking for the usage leaves nothing behind");
    } finally {
      await fx.cleanup();
    }
  });

  it("refuses tokens and private codes in groups, voiding the code, and stays quiet there until linked", async () => {
    const outcomes: Array<[string, string]> = [];
    const fx = createBotFixture({
      linkSecret: (secret, where) => {
        outcomes.push([secret, where]);
        return secret === "PRIV-CODE" ? (where === "private" ? "linked" : "private-only") : "invalid";
      },
    });
    const deletesBefore = fx.tg.of("deleteMessage").length;
    await fx.message(-1003, "/auth PRIV-CODE", { from: { id: 7001 } });
    assert.match(fx.tg.lastText("-1003"), /Not a group pairing code[\s\S]*now void/);
    assert.equal(fx.state.isAuthorized("-1003", []), false);
    assert.equal(fx.tg.of("deleteMessage").length, deletesBefore + 1, "still tries to take the message down");
    assert.deepEqual(outcomes, [["PRIV-CODE", "group"]]);

    // Sent anonymously (as the group) nobody can be named its owner: refused before the code is spent
    await fx.message(-1003, "/auth GRP-CODE", { sender_chat: { id: -1003 } });
    assert.match(fx.tg.lastText("-1003"), /Cannot tell who sent/);
    assert.equal(outcomes.length, 1);

    // Unlinked group: commands get the card, chatter gets nothing
    const sendsBefore = fx.tg.sends("-1003").length;
    await fx.message(-1003, "good morning", { from: { id: 7001 } });
    assert.equal(fx.tg.sends("-1003").length, sendsBefore);
    await fx.message(-1003, "/inbox", { from: { id: 7001 } });
    assert.match(fx.tg.lastText("-1003"), /not authorized/);

    // The default secret (a full token) links private chats only
    const plain = createBotFixture();
    await plain.message(-1005, "/auth dashboard_api_token", { from: { id: 7001 } });
    assert.match(plain.tg.lastText("-1005"), /Not a group pairing code/);
    assert.equal(plain.state.isAuthorized("-1005", []), false);
    await plain.message(2002, "/auth dashboard_api_token");
    assert.equal(plain.state.isAuthorized("2002", []), true);
    await plain.cleanup();
    await fx.cleanup();
  });

  it("refuses a group pairing code in a private chat without counting it as a guess", async () => {
    const fx = createBotFixture({
      linkSecret: (secret, where) => (secret === "GRP-CODE" ? (where === "group" ? "linked" : "group-only") : "invalid"),
    });
    try {
      for (let i = 0; i < 6; i++) await fx.message(2002, "/auth GRP-CODE");
      assert.match(fx.tg.lastText("2002"), /This is a group pairing code[\s\S]*links a group only/);
      assert.equal(fx.state.isAuthorized("2002", []), false, "the private chat is not linked");
      await fx.message(2002, "/auth WRONG");
      assert.match(fx.tg.lastText("2002"), /Wrong code or token/, "not rate-limited by the refused group code");
      await fx.message(-1003, "/auth GRP-CODE", { from: { id: 7001 } });
      assert.equal(fx.state.isAuthorized("-1003", []), true, "the code still links its group");
    } finally {
      await fx.cleanup();
    }
  });

  it("lets only the members TELEGRAM_CHAT_IDS names act in its groups, and a group it names no one for only receives notifications", async () => {
    const fx = createBotFixture({ allowedChatIds: ["1001", "-1004", "-1005"], envGroupMembers: { "-1005": ["7001"] } });
    try {
      await fx.bot.start();
      await fx.bot.stop();
      assert.ok(fx.logs.some((line) => /WARN group -1004 in TELEGRAM_CHAT_IDS names no one who may act in it/.test(line)), "warned at start");
      assert.ok(!fx.logs.some((line) => /group -1005/.test(line)), "a group with a member is not warned about");

      // Named no one: notifications still arrive, but no command, reply or button is taken
      await fx.bot.notifyAlert({ id: "a1", tsIso: "2026-10-30T10:00:00.000Z", severity: "warning", code: "SIGNAL_WEAK", messageZh: "信号弱", messageEn: "Signal weak" });
      assert.match(fx.tg.lastText("-1004"), /SIGNAL_WEAK/);
      await fx.message(-1004, "/status", { from: { id: 7001 } });
      assert.match(fx.tg.lastText("-1004"), /this group only receives notifications[\s\S]*-1004:YOUR_USER_ID/);
      const sends = fx.tg.sends("-1004").length;
      await fx.message(-1004, "chatter", { from: { id: 7001 } });
      await fx.message(-1004, "/send +353830000001 hi", { from: { id: 7001 }, sender_chat: { id: -1004 } } as Partial<NonNullable<TelegramUpdate["message"]>>);
      assert.equal(fx.tg.sends("-1004").length, sends + 1, "chatter gets no answer, a command only the notice");
      assert.match(fx.tg.lastText("-1004"), /this group only receives notifications/);
      await fx.callback(-1004, "status:1", 777, 7001);
      assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /Only someone allowed to act in this group/);

      // Named a member: only they act there
      const toMember = fx.tg.sends("-1005").length;
      await fx.message(-1005, "/status", { from: { id: 7002 } });
      assert.equal(fx.tg.sends("-1005").length, toMember, "another member is not answered");
      await fx.callback(-1005, "status:1", 777, 7002);
      assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /Only someone allowed to act in this group/);
      await fx.message(-1005, "/status", { from: { id: 7001 } });
      assert.match(fx.tg.lastText("-1005"), /SMS: unread/);
      // A private chat in TELEGRAM_CHAT_IDS acts as before
      await fx.message(1001, "/status");
      assert.match(fx.tg.lastText("1001"), /SMS: unread/);
      assert.deepEqual(fx.mock.sentRequests, []);
    } finally {
      await fx.cleanup();
    }
  });

  it("answers in the forum topic a command, a reply or a button came from in a TELEGRAM_CHAT_IDS group", async () => {
    const fx = createBotFixture({ allowedChatIds: ["1001", "-1004"], envGroupMembers: { "-1004": ["1001"] } });
    try {
      const topic = { message_thread_id: 77, is_topic_message: true, from: { id: 1001 } };
      const lastTopic = () => fx.tg.sends("-1004").at(-1)?.payload["message_thread_id"];
      for (const command of ["/status", "/help", "/alerts", "/unread", "/inbox", "/contacts", "/mute 1h", "/mute off", "/reset", "/chat", "/nope", "/cancel"]) {
        const before = fx.tg.sends("-1004").length;
        await fx.message(-1004, command, topic);
        assert.equal(fx.tg.sends("-1004").length, before + 1, `${command} answered`);
        assert.equal(lastTopic(), 77, command);
      }
      // A draft's card, its prompts and its confirmation stay in the topic, step by step
      await fx.message(-1004, "/new", topic);
      assert.equal(lastTopic(), 77, "/new");
      await fx.message(-1004, "+353830000001", { ...topic, reply_to_message: { message_id: fx.tg.sends("-1004").at(-1)!.messageId! } });
      assert.match(fx.tg.draftCard("-1004").text, /^<b>To \+353830000001<\/b>/);
      assert.equal(lastTopic(), 77, "the text's prompt");
      await fx.message(-1004, "See you there", { ...topic, reply_to_message: { message_id: fx.tg.sends("-1004").at(-1)!.messageId! } });
      assert.match(fx.tg.draftCard("-1004").text, /Send to \+353830000001\?/);
      // A button on a card in the topic answers there too
      await fx.callback(-1004, "status:1", 778, 1001, 77);
      assert.equal(lastTopic(), 77, "status button");
      await fx.callback(-1004, "inbox:1", 779, 1001, 77);
      assert.equal(lastTopic(), 77, "inbox button");

      // The General topic and the group's notifications have no topic to answer in
      await fx.message(-1004, "/status", { from: { id: 1001 } });
      assert.equal(lastTopic(), undefined, "General");
      await fx.callback(-1004, "status:1", 777, 1001);
      assert.equal(lastTopic(), undefined, "a button in General");
      await fx.bot.notifyAlert({ id: "a1", tsIso: "2026-10-30T10:00:00.000Z", severity: "warning", code: "SIGNAL_WEAK", messageZh: "信号弱", messageEn: "Signal weak" });
      assert.equal(lastTopic(), undefined, "notifications");
      assert.equal(fx.tg.sends("1001").at(-1)?.payload["message_thread_id"], undefined, "a private chat never gets a topic");
    } finally {
      await fx.cleanup();
    }
  });

  it("lists every chat with how and when it was linked, unlinks one at a time, and keeps that across restarts", async () => {
    const fx = createBotFixture({
      allowedChatIds: ["1001", "-1004"],
      linkSecret: (secret, where) => {
        if (secret === "TOKEN-A") return where === "private" ? { outcome: "linked", tokenId: "tok-a" } : { outcome: "private-only", tokenId: null };
        if (secret === "PAIR-CODE") return where === "private" ? "linked" : "private-only";
        return secret === "GRP-CODE" ? "linked" : "invalid";
      },
    });
    try {
      const t0 = fx.now();
      const iso = (ms: number) => new Date(ms).toISOString();
      await fx.message(2002, "/auth TOKEN-A");
      fx.advance(60_000);
      await fx.message(2003, "/auth PAIR-CODE");
      fx.advance(60_000);
      await fx.message(-1003, "/auth GRP-CODE", { from: { id: 7001 }, message_thread_id: 55, is_topic_message: true });
      const records = fx.bot.chatRecords((tokenId) => (tokenId === "tok-a" ? "Phone" : null));
      assert.deepEqual(records, [
        { chatId: "-1003", kind: "group", fromEnv: false, linkedWith: "group-code", tokenName: null, linkedBy: "7001", topic: 55, linkedAtIso: iso(t0 + 120_000) },
        { chatId: "2003", kind: "private", fromEnv: false, linkedWith: "code", tokenName: null, linkedBy: null, topic: null, linkedAtIso: iso(t0 + 60_000) },
        { chatId: "2002", kind: "private", fromEnv: false, linkedWith: "token", tokenName: "Phone", linkedBy: null, topic: null, linkedAtIso: iso(t0) },
        { chatId: "1001", kind: "private", fromEnv: true, linkedWith: null, tokenName: null, linkedBy: null, topic: null, linkedAtIso: null },
        { chatId: "-1004", kind: "group", fromEnv: true, linkedWith: null, tokenName: null, linkedBy: null, topic: null, linkedAtIso: null },
      ]);
      assert.equal(fx.bot.chatRecords()[2]?.tokenName, null, "no token names without a lookup");

      // One chat goes, with the send it had started; the others and .env stay
      await fx.message(2003, "/new");
      assert.equal(fx.bot.unlinkChat("2003"), true);
      assert.equal(fx.state.isAuthorized("2003", fx.bot.allowedChatIds), false);
      assert.equal(fx.bot.unlinkChat("2003"), false, "not linked any more");
      assert.equal(fx.bot.unlinkChat("1001"), false, "only .env authorizes it");
      assert.equal(fx.state.isAuthorized("1001", fx.bot.allowedChatIds), true);
      assert.ok(fx.logs.some((line) => line.includes("unlinked a chat from the console")));
      fx.advance(60_000);
      await fx.message(2003, "/auth PAIR-CODE");
      await fx.message(2003, "+353830000001");
      assert.doesNotMatch(fx.tg.latestText("2003"), /<b>To \+353830000001<\/b>/, "the old draft did not come back with the new link");
      assert.equal(fx.bot.chatRecords().find((chat) => chat.chatId === "2003")?.linkedAtIso, iso(t0 + 180_000));

      // A supergroup migration keeps how and when the group was linked; a restart reads it all back
      await fx.message(-1003, "", { migrate_to_chat_id: -100555 });
      await fx.state.flush();
      const reloaded = new TelegramStateStore({ filePath: fx.stateFile, cipher: fx.cipher });
      reloaded.load();
      assert.deepEqual(reloaded.linkedChats().sort((a, b) => a.chatId.localeCompare(b.chatId)), [
        { chatId: "-100555", group: { userId: "7001", threadId: 55 }, viaTokenId: null, linkedAtMs: t0 + 120_000 },
        { chatId: "2002", group: null, viaTokenId: "tok-a", linkedAtMs: t0 },
        { chatId: "2003", group: null, viaTokenId: null, linkedAtMs: t0 + 180_000 },
      ]);
      reloaded.revokeAll();
      assert.deepEqual(reloaded.linkedChats(), []);
      await reloaded.flush();
    } finally {
      await fx.cleanup();
    }
  });

  it("links a group with a group code: it posts to that topic, and only the member who linked it acts there", async () => {
    const fx = createBotFixture({ linkSecret: (secret) => (secret === "GRP-CODE" ? "linked" : "invalid") });
    const owner = { from: { id: 7001 } };
    const member = { from: { id: 7002 } };
    await fx.message(-1003, "/auth GRP-CODE", { ...owner, message_thread_id: 55, is_topic_message: true });
    assert.match(fx.tg.lastText("-1003"), /Group linked[\s\S]*every member can read them/);
    assert.equal(fx.state.isAuthorized("-1003", []), true);
    assert.deepEqual(fx.state.groupLink("-1003"), { userId: "7001", threadId: 55 });
    assert.equal(fx.tg.sends("-1003").at(-1)?.payload["message_thread_id"], 55);

    const announced: EnrichedSmsMessage[] = [];
    fx.service.on("sms:new", (m: EnrichedSmsMessage) => announced.push(m));
    await fx.service.sync("full");
    await fx.bot.notifySms(announced.find((m) => m.phone === "DemoBank")!);
    assert.equal(fx.tg.sends("-1003").at(-1)?.payload["message_thread_id"], 55, "notifications go to the linked topic");
    assert.equal(fx.tg.sends("1001").at(-1)?.payload["message_thread_id"], undefined, "private chats have no topic");

    // Another member can read the group but not act in it
    const sendsBefore = fx.tg.sends("-1003").length;
    await fx.message(-1003, "/status", member);
    await fx.message(-1003, "/new", member);
    assert.equal(fx.tg.sends("-1003").length, sendsBefore);
    const uid = fx.service.getThread("alpha:demobank").messages[0]!.uid;
    await fx.callback(-1003, `del:${uid}`, 777, 7002);
    assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /Only someone allowed to act in this group/);
    await fx.callback(-1003, `del:${uid}`, 777);
    assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /Only someone allowed to act in this group/);

    await fx.message(-1003, "/status", owner);
    assert.match(fx.tg.lastText("-1003"), /SMS: unread/);
    await fx.callback(-1003, `del:${uid}`, 777, 7001);
    assert.ok(fx.tg.buttons(fx.tg.of("editMessageReplyMarkup").at(-1)).some((data) => data.startsWith("delok:")));
    // Chatter in the group is not answered with the help text, and /reset stays private
    const quiet = fx.tg.sends("-1003").length;
    await fx.message(-1003, "lunch?", owner);
    assert.equal(fx.tg.sends("-1003").length, quiet);
    await fx.message(-1003, "/reset", owner);
    assert.match(fx.tg.lastText("-1003"), /private chat/);

    // The group becomes a supergroup: the link follows it to the new ID
    await fx.message(-1003, "", { migrate_to_chat_id: -1009 });
    assert.equal(fx.state.isAuthorized("-1003", []), false);
    assert.deepEqual(fx.state.groupLink("-1009"), { userId: "7001", threadId: 55 });
    await fx.message(-1009, "", { migrate_from_chat_id: -1003 });
    assert.equal(fx.state.isAuthorized("-1009", []), true);

    // The link survives a restart, and unlinking all forgets it
    await fx.state.flush();
    const reloaded = new TelegramStateStore({ filePath: fx.state.filePath, cipher: StorageCipher.fromSecret("bot_key") });
    reloaded.load();
    assert.deepEqual(reloaded.groupLink("-1009"), { userId: "7001", threadId: 55 });
    fx.bot.unlinkAllChats();
    assert.equal(fx.state.groupLink("-1009"), null);
    await fx.cleanup();
  });

  it("unlinks the chats a token linked when that token is revoked, and only those", async () => {
    const fx = createBotFixture({
      linkSecret: (secret, where) =>
        secret === "fsk_phone_token"
          ? { outcome: where === "private" ? "linked" : "private-only", tokenId: "tok-phone" }
          : secret === "PAIR-CODE"
            ? "linked"
            : "invalid",
    });
    await fx.message(2001, "/auth fsk_phone_token");
    await fx.message(2002, "/auth PAIR-CODE");
    assert.equal(fx.state.isAuthorized("2001", []), true);
    assert.equal(fx.state.isAuthorized("2002", []), true);

    // Which token linked a chat survives a restart
    await fx.state.flush();
    const reloaded = new TelegramStateStore({ filePath: fx.state.filePath, cipher: StorageCipher.fromSecret("bot_key") });
    reloaded.load();
    assert.equal(reloaded.revokeLinkedVia("tok-phone"), 1);
    assert.equal(reloaded.isAuthorized("2001", []), false);
    assert.equal(reloaded.isAuthorized("2002", []), true);
    // Its own background save must land before the fixture removes the directory
    await reloaded.flush();

    assert.equal(fx.bot.unlinkChatsLinkedBy("tok-other"), 0);
    assert.equal(fx.bot.unlinkChatsLinkedBy("tok-phone"), 1);
    assert.equal(fx.state.isAuthorized("2001", []), false, "the chat the revoked token linked");
    assert.equal(fx.state.isAuthorized("2002", []), true, "a chat linked with a pairing code stays");
    assert.equal(fx.state.isAuthorized("1001", fx.bot.allowedChatIds), true, "TELEGRAM_CHAT_IDS stay");
    assert.equal(fx.bot.unlinkChatsLinkedBy("tok-phone"), 0);
    // Linked again with a pairing code, the chat no longer follows the token
    await fx.message(2001, "/auth PAIR-CODE");
    assert.equal(fx.bot.unlinkChatsLinkedBy("tok-phone"), 0);
    assert.equal(fx.state.isAuthorized("2001", []), true);
    await fx.cleanup();
  });

  it("ignores commands addressed to another bot once it knows its own name", async () => {
    const fx = createBotFixture();
    await fx.bot.start();
    assert.equal(fx.bot.username, "FengSuiBot");
    await fx.message(1001, "/help@OtherBot");
    await fx.message(1001, "/auth@OtherBot dashboard_api_token");
    assert.equal(fx.tg.sends("1001").length, 0);
    assert.equal(fx.tg.of("deleteMessage").length, 0, "another bot's /auth is not ours to delete");
    await fx.message(1001, "/help@fengsuibot");
    assert.match(fx.tg.lastText("1001"), /assistant/);
    await fx.cleanup();
  });

  it("shows a brand a number's text names as that number's claim, never in the sender's place (audit 3.7)", async () => {
    const fx = createBotFixture();
    const announced: EnrichedSmsMessage[] = [];
    fx.service.on("sms:new", (m: EnrichedSmsMessage) => announced.push(m));
    await fx.service.sync("full");
    const personal = announced.find((m) => m.phone === "+353830000001")!;
    await fx.bot.notifySms({ ...personal, contact: null, sender: { ...personal.sender, brandHint: "Revolut" } });
    const text = String(fx.tg.sends("1001")[0]?.payload["text"]);
    assert.equal(text, "Dinner at 7?\n<i>+353830000001 · says “Revolut” · 10-29 18:00</i>");
    await fx.cleanup();
  });

  it("puts a code and who sent it first, else the text first, with who and when last; buttons Conversation and More", async () => {
    const fx = createBotFixture();
    fx.state.authorize("1002");
    const announced: EnrichedSmsMessage[] = [];
    fx.service.on("sms:new", (m: EnrichedSmsMessage) => announced.push(m));
    await fx.service.sync("full");
    const otp = announced.find((m) => m.phone === "DemoBank")!;
    const personal = announced.find((m) => m.phone === "+353830000001")!;
    await fx.bot.notifySms(otp);
    await fx.bot.notifySms(personal);
    await fx.bot.notifySms({ ...personal, contact: { name: "Aoife <3", phones: ["+353830000001"] } as unknown as EnrichedSmsMessage["contact"] });

    const [otpCard, personalCard, contactCard] = fx.tg.sends("1001");
    // One message per SMS, to every linked chat; no header, country, emoji or reply hint
    assert.equal(fx.tg.sends("1002").length, 3);
    assert.equal(otpCard?.payload["text"], "<code>482913</code> · DemoBank\nYour verification code is 482913\n<i>10-29 09:00</i>");
    assert.equal(personalCard?.payload["text"], "Dinner at 7?\n<i>+353830000001 · 10-29 18:00</i>");
    assert.equal(contactCard?.payload["text"], "Dinner at 7?\n<i>Aoife &lt;3 · 10-29 18:00</i>");
    for (const card of [otpCard, personalCard]) {
      assert.deepEqual(card?.payload["link_preview_options"], { is_disabled: true });
      assert.equal(card?.payload["parse_mode"], "HTML");
    }
    assert.deepEqual(fx.tg.buttons(otpCard), ["chat:alpha:demobank", `more:${otp.uid}`]);

    // More holds Mark as read and Delete; Less puts the two buttons back
    await fx.callback(1001, `more:${otp.uid}`, otpCard?.messageId);
    const expanded = fx.tg.of("editMessageReplyMarkup").at(-1)?.payload["reply_markup"] as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    assert.deepEqual(expanded.inline_keyboard.map((row) => row.map((b) => b.callback_data)), [[`nr:${otp.uid}`, `del:${otp.uid}`], ["chat:alpha:demobank", `less:${otp.uid}`]]);
    await fx.callback(1001, `less:${otp.uid}`, otpCard?.messageId);
    assert.deepEqual(fx.tg.buttons(fx.tg.of("editMessageReplyMarkup").at(-1)), ["chat:alpha:demobank", `more:${otp.uid}`]);
    // Marked read: the conversation stays, and More keeps Delete
    await fx.callback(1001, `nr:${otp.uid}`, otpCard?.messageId);
    assert.deepEqual(fx.mock.setReadBatches, [[40001]]);
    assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /Marked as read/);
    assert.deepEqual(fx.tg.buttons(fx.tg.of("editMessageReplyMarkup").at(-1)), ["chat:alpha:demobank", `more:${otp.uid}`]);
    await fx.callback(1001, `more:${otp.uid}`, otpCard?.messageId);
    assert.deepEqual(fx.tg.buttons(fx.tg.of("editMessageReplyMarkup").at(-1)), [`del:${otp.uid}`, "chat:alpha:demobank", `less:${otp.uid}`]);

    // A reply to a notification opens a confirmation, and only Send sends it
    await fx.message(1001, "Thanks, see you!", { reply_to_message: { message_id: personalCard!.messageId! } });
    assert.match(fx.tg.draftCard("1001").text, /Send to \+353830000001\?[\s\S]*Thanks, see you!/);
    assert.deepEqual(fx.mock.sentRequests, []);
    await fx.tap(1001, "send");
    assert.match(fx.mock.sentRequests[0] ?? "", /Thanks, see you!/);
    assert.match(fx.tg.draftCard("1001").text, /Sent to \+353830000001/);
    // An edited card shows no preview of a link in it, as a sent one does not (its text can come from third parties)
    for (const edit of fx.tg.of("editMessageText")) assert.deepEqual(edit.payload["link_preview_options"], { is_disabled: true });

    // Replies to unbound messages fall through to the help text
    await fx.message(1001, "random chatter", { reply_to_message: { message_id: 9999 } });
    assert.match(fx.tg.lastText("1001"), /FengSui · 5G CPE assistant/);
    assert.equal(escapeTelegramHtml("<b>&"), "&lt;b&gt;&amp;");
    await fx.cleanup();
  });

  it("delivers a new notification for every SMS while a draft is open, and never touches the draft's card", async () => {
    const fx = createBotFixture();
    const announced: EnrichedSmsMessage[] = [];
    fx.service.on("sms:new", (m: EnrichedSmsMessage) => announced.push(m));
    await fx.service.sync("full");
    await fx.message(1001, "/new 0830000002 Draft text");
    const card = fx.tg.draftCard("1001");
    const otp = announced.find((m) => m.phone === "DemoBank")!;
    await fx.bot.notifySms(otp);
    await fx.bot.notifySms({ ...otp, uid: "second-code", content: "Your verification code is 739104", verificationCode: "739104" });
    const notes = fx.tg.sends("1001").slice(-2);
    assert.deepEqual(notes.map((c) => String(c.payload["text"]).split("\n")[0]), ["<code>482913</code> · DemoBank", "<code>739104</code> · DemoBank"]);
    assert.equal(fx.tg.of("editMessageText").length, 0, "no notification edits another message");
    assert.deepEqual(fx.tg.draftCard("1001"), card, "the draft's card is as it was");
    await fx.tap(1001, "send");
    assert.match(fx.mock.sentRequests.at(-1) ?? "", /Draft text/);
    await fx.cleanup();
  });

  it("offers no reply or delete a router's SMS interface has no way to do", async () => {
    const fx = createBotFixture();
    const announced: EnrichedSmsMessage[] = [];
    fx.service.on("sms:new", (m: EnrichedSmsMessage) => announced.push(m));
    await fx.service.sync("full");
    const personal = announced.find((m) => m.phone === "+353830000001")!;
    // As a router that cannot send and deletes whole conversations only would have listed
    Object.defineProperty(fx.service, "abilities", { get: () => ({ send: false, delete: "conversation", markRead: "router" }) });
    await fx.bot.notifySms(personal);
    const card = fx.tg.sends("1001").at(-1)!;
    assert.deepEqual(fx.tg.buttons(card), ["chat:+353830000001", `more:${personal.uid}`]);
    await fx.callback(1001, `more:${personal.uid}`, card.messageId);
    assert.deepEqual(fx.tg.buttons(fx.tg.of("editMessageReplyMarkup").at(-1)), [`nr:${personal.uid}`, "chat:+353830000001", `less:${personal.uid}`]);
    // No reply is taken, and the conversation view offers none either
    await fx.message(1001, "a reply", { reply_to_message: { message_id: card.messageId! } });
    assert.doesNotMatch(fx.tg.latestText("1001"), /Send to/);
    await fx.message(1001, "/chat +353830000001");
    assert.doesNotMatch(fx.tg.lastText("1001"), /Reply to this message/);
    await fx.cleanup();
  });

  it("writes an SMS on one card: the country on one line, a contact pick, the text, one confirmation and one send", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    fx.service.upsertContact({ phone: "0830000001", name: "Aoife" });
    fx.service.upsertContact({ phone: "0830000005", name: "Aoife Work" });

    await fx.message(1001, "/new");
    let card = fx.tg.draftCard("1001");
    assert.equal(card.text, "<b>New SMS</b>\nSend a number or a contact's name.\nLocal numbers go to Ireland (+353).");
    assert.deepEqual(card.buttons.map((data) => data.split(":").slice(2).join(":")), ["cc", "x"], "Change country code and Cancel, not five countries");
    await fx.tap(1001, "cc");
    card = fx.tg.draftCard("1001");
    assert.match(card.text, /Pick a country code/);
    assert.ok(card.buttons.some((data) => data.endsWith(":ccs:+44")));
    await fx.callback(1001, card.buttons.find((data) => data.endsWith(":ccs:+44"))!, card.messageId);
    assert.match(fx.tg.draftCard("1001").text, /Local numbers go to United Kingdom \(\+44\)/);
    assert.deepEqual(fx.tg.draftCard("1001").buttons.map((data) => data.split(":")[2]), ["cc", "x"], "the list closes once picked");

    await fx.message(1001, "Aoife");
    card = fx.tg.draftCard("1001");
    assert.match(card.text, /Pick a recipient/);
    const picks = (fx.tg.of("editMessageText").at(-1)?.payload["reply_markup"] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard.flat();
    assert.deepEqual(picks.map((b) => b.text).sort(), ["Aoife Work · +353830000005", "Aoife · +353830000001", "Cancel"]);
    await fx.callback(1001, picks.find((b) => b.text === "Aoife · +353830000001")!.callback_data, card.messageId);
    assert.match(fx.tg.draftCard("1001").text, /^<b>To Aoife · \+353830000001<\/b>/);
    await fx.message(1001, "x".repeat(700));
    assert.match(fx.tg.draftCard("1001").text, /Too long: it needs 5 segments and the router sends at most 4/);
    await fx.message(1001, "Hello from the card <3");
    card = fx.tg.draftCard("1001");
    assert.equal(card.text, "<b>Send to Aoife · +353830000001?</b>\n<blockquote>Hello from the card &lt;3</blockquote>");
    assert.deepEqual(card.buttons.map((data) => data.split(":")[2]), ["send", "txt", "num", "info", "x"]);
    await fx.tap(1001, "info");
    assert.match(fx.tg.draftCard("1001").text, /7BIT · 22 characters · 1 segment/);
    // Typing never sends; Edit text keeps the text to read and takes a new one
    await fx.message(1001, "typing instead of tapping");
    assert.match(fx.tg.draftCard("1001").text, /To change the text, tap Edit text first/);
    assert.equal(fx.mock.sentRequests.length, 0);
    await fx.tap(1001, "txt");
    assert.match(fx.tg.draftCard("1001").text, /^<b>To Aoife · \+353830000001<\/b>[\s\S]*The text so far:\n<blockquote>Hello from the card &lt;3<\/blockquote>/);
    await fx.message(1001, "Hello again");
    const send = fx.tg.draftButton("1001", "send");
    const cardId = fx.tg.draftCard("1001").messageId;
    await fx.callback(1001, send, cardId);
    await fx.callback(1001, send, cardId);
    assert.equal(fx.mock.sentRequests.length, 1, "sent once");
    assert.match(fx.mock.sentRequests[0] ?? "", /Hello again/);
    assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /Draft updated/);
    card = fx.tg.draftCard("1001");
    assert.equal(card.text, "<b>Sent to Aoife · +353830000001</b>");
    assert.deepEqual(card.buttons, ["chat:+353830000001", "wizstart:1"]);
    // Everything happened on one card, and the private chat got no prompts
    assert.equal(fx.tg.sends("1001").length, 1);
    await fx.cleanup();
  });

  it("starts /new and /send where their arguments take it, and refuses what it cannot tell apart", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    await fx.message(1001, "/new 0830000002");
    assert.match(fx.tg.draftCard("1001").text, /^<b>To \+353830000002<\/b>\nSend the SMS text\./);
    await fx.message(1001, "/new 0830000002 Hi there\nsecond line");
    assert.match(fx.tg.draftCard("1001").text, /^<b>Send to \+353830000002\?<\/b>\n<blockquote>Hi there\nsecond line<\/blockquote>$/);
    await fx.message(1001, "/new@FengSuiBot +447700900123 Hello");
    assert.match(fx.tg.draftCard("1001").text, /Send to \+447700900123\?/, "an international number keeps its +");
    await fx.message(1001, "/send 50000 STOP");
    assert.match(fx.tg.draftCard("1001").text, /Send to 50000\?/, "a short code stays short");
    const current = fx.tg.draftCard("1001");

    // Never a number's tail as the text, nor a name as a number: a hint, and the draft stays as it was
    await fx.message(1001, "/new 083 000 0001 see you");
    assert.match(fx.tg.lastText("1001"), /Write the number without spaces/);
    await fx.message(1001, "/new 0830000001 5 pm then");
    assert.match(fx.tg.lastText("1001"), /Write the number without spaces/);
    await fx.message(1001, "/new Aoife hello");
    assert.match(fx.tg.lastText("1001"), /The shortcut takes a number only/);
    await fx.message(1001, "/new 12 hello");
    assert.match(fx.tg.lastText("1001"), /“12” is not a number an SMS can go to/);
    assert.deepEqual(fx.tg.draftCard("1001"), current);
    await fx.tap(1001, "send");
    assert.equal(fx.mock.sentRequests.length, 1);
    assert.match(fx.mock.sentRequests[0] ?? "", /<Phone>50000<\/Phone>[\s\S]*STOP/);
    await fx.cleanup();
  });

  it("keeps a draft through other commands, takes it back with /new, and replaces it only with new arguments", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    await fx.message(1001, "/new 0830000001");
    const first = fx.tg.draftCard("1001");
    await fx.message(1001, "/status");
    await fx.message(1001, "/help");
    assert.equal(fx.tg.buttons(fx.tg.sends("1001").at(-1))[0], "wizstart:1");
    assert.match(JSON.stringify(fx.tg.sends("1001").at(-1)?.payload["reply_markup"]), /Back to draft/);
    // Back to the draft: a card at the bottom, the old one says so and acts no more
    await fx.message(1001, "/new");
    const moved = fx.tg.of("editMessageText").find((c) => c.payload["message_id"] === first.messageId);
    assert.match(String(moved?.payload["text"]), /The draft moved down/);
    assert.deepEqual(moved?.payload["reply_markup"], { inline_keyboard: [] });
    assert.match(fx.tg.draftCard("1001").text, /^<b>To \+353830000001<\/b>/);
    await fx.callback(1001, first.buttons[0]!, first.messageId);
    assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /Draft updated/);
    await fx.message(1001, "First draft");
    const firstConfirm = fx.tg.draftCard("1001");

    // New arguments: a new draft, and the old card says it was replaced; its Send sends nothing
    await fx.message(1001, "/send 0830000002 Second draft");
    const replaced = fx.tg.of("editMessageText").filter((c) => c.payload["message_id"] === firstConfirm.messageId).at(-1);
    assert.match(String(replaced?.payload["text"]), /A newer draft replaced this one/);
    await fx.callback(1001, firstConfirm.buttons[0]!, firstConfirm.messageId);
    assert.equal(fx.mock.sentRequests.length, 0, "the replaced card sends nothing");
    await fx.tap(1001, "send");
    assert.equal(fx.mock.sentRequests.length, 1);
    assert.match(fx.mock.sentRequests[0] ?? "", /Second draft/);

    // /cancel ends the draft and its card; with none it says so
    await fx.message(1001, "/new 0830000003");
    const cancelled = fx.tg.draftCard("1001");
    await fx.message(1001, "/cancel");
    assert.match(fx.tg.lastText("1001"), /Draft cancelled/);
    assert.match(fx.tg.of("editMessageText").filter((c) => c.payload["message_id"] === cancelled.messageId).at(-1)?.payload["text"] as string, /Draft cancelled/);
    await fx.message(1001, "/cancel");
    assert.match(fx.tg.lastText("1001"), /You are not writing an SMS/);
    await fx.cleanup();
  });

  it("ends a draft left 15 minutes, and gives each confirmation two minutes before it needs a new tap", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    await fx.message(1001, "/new");
    const card = fx.tg.draftCard("1001");
    fx.advance(16 * 60_000);
    await fx.message(1001, "0830000002");
    assert.match(fx.tg.lastText("1001"), /Draft expired\. Start again: \/new/);
    assert.match(String(fx.tg.of("editMessageText").at(-1)?.payload["text"]), /Draft expired/);
    await fx.callback(1001, card.buttons[0]!, card.messageId);
    assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /Draft (expired|updated)/);
    // /cancel finds a draft past its time ended, and its card says so
    await fx.message(1001, "/new");
    const left = fx.tg.draftCard("1001");
    fx.advance(16 * 60_000);
    await fx.message(1001, "/cancel");
    assert.match(fx.tg.lastText("1001"), /You are not writing an SMS/);
    assert.match(String(fx.tg.of("editMessageText").filter((c) => c.payload["message_id"] === left.messageId).at(-1)?.payload["text"]), /Draft expired/);

    await fx.message(1001, "/send 0830000001 Late hello");
    const late = fx.tg.draftButton("1001", "send");
    fx.advance(90_000);
    await fx.message(1001, "just chatting");
    fx.advance(31_000);
    await fx.callback(1001, late, fx.tg.draftCard("1001").messageId);
    assert.equal(fx.mock.sentRequests.length, 0, "a confirmation past its two minutes sends nothing");
    assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /The confirmation expired/);
    assert.match(fx.tg.draftCard("1001").text, /The confirmation expired[\s\S]*Late hello/);
    // The card shows a new Send button, which works for two minutes, once
    fx.advance(119_000);
    await fx.tap(1001, "send");
    await fx.callback(1001, late, fx.tg.draftCard("1001").messageId);
    assert.equal(fx.mock.sentRequests.length, 1);
    assert.match(fx.mock.sentRequests[0] ?? "", /Late hello/);
    await fx.cleanup();
  });

  it("sends once however often Send arrives at the same time, and /cancel or /new cannot touch a send under way", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    await fx.message(1001, "/send 0830000001 Only once");
    const send = fx.tg.draftButton("1001", "send");
    const cardId = fx.tg.draftCard("1001").messageId;
    // Two taps (or one update Telegram delivers twice) handled side by side, as the poll loop handles a batch
    const taps = [fx.callback(1001, send, cardId), fx.callback(1001, send, cardId)];
    await fx.message(1001, "/cancel");
    assert.match(fx.tg.lastText("1001"), /It is being sent and cannot be taken back/);
    await fx.message(1001, "/new 0830000002 Another");
    assert.match(fx.tg.lastText("1001"), /The last SMS is still being sent/);
    await fx.message(1001, "/new");
    assert.match(fx.tg.lastText("1001"), /The last SMS is still being sent/);
    await Promise.all(taps);
    assert.equal(fx.mock.sentRequests.length, 1);
    assert.match(String(fx.tg.of("answerCallbackQuery").map((c) => c.payload["text"]).join("|")), /It is being sent and cannot be taken back/);
    assert.match(fx.tg.draftCard("1001").text, /Sent to \+353830000001/);
    await fx.cleanup();
  });

  it("says a send whose result never came was submitted and unconfirmed, and never sends it again", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    fx.mock.control.sendOutcome = "stuck";
    await fx.message(1001, "/send 0830000001 Did it go?");
    await fx.tap(1001, "send");
    const card = fx.tg.draftCard("1001");
    assert.match(card.text, /^<b>Submitted; result unconfirmed<\/b>\nTo \+353830000001\./);
    assert.doesNotMatch(card.text, /Sent to|Could not send/);
    assert.deepEqual(card.buttons, ["chat:+353830000001"], "a way to check, no way to send it again");
    assert.equal(fx.mock.sentRequests.length, 1);
    // A reply to that card writes again only behind a new confirmation
    await fx.message(1001, "Checking", { reply_to_message: { message_id: card.messageId } });
    assert.match(fx.tg.draftCard("1001").text, /Send to \+353830000001\?[\s\S]*Checking/);
    assert.equal(fx.mock.sentRequests.length, 1);
    await fx.cleanup();
  });

  it("puts a send that failed for sure back on its confirmation, and sends again only on a new tap", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    fx.mock.control.sendOutcome = "fail";
    await fx.message(1001, "/send 0830000001 Try me");
    await fx.tap(1001, "send");
    let card = fx.tg.draftCard("1001");
    assert.match(card.text, /^<b>Send to \+353830000001\?<\/b>\n<i>Could not send: the router reported error 113018<\/i>\n<blockquote>Try me<\/blockquote>/);
    assert.equal(fx.mock.sentRequests.length, 1);
    fx.mock.control.sendOutcome = "success";
    await fx.tap(1001, "send");
    assert.equal(fx.mock.sentRequests.length, 2);
    card = fx.tg.draftCard("1001");
    assert.match(card.text, /Sent to \+353830000001/);
    await fx.cleanup();
  });

  it("keeps a draft's card right when an edit fails: unchanged is fine, a gone card comes back once, a busy Telegram is retried a bounded number of times", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    await fx.message(1001, "/new");
    const first = fx.tg.draftCard("1001");
    fx.tg.editFailures.push({ code: 400, description: "Bad Request: message is not modified: specified new message content and reply markup are exactly the same" });
    await fx.tap(1001, "cc");
    assert.equal(fx.tg.sends("1001").length, 1, "nothing sent for an unchanged card");

    // The card was deleted: one new card, and the draft follows it
    fx.tg.editFailures.push({ code: 400, description: "Bad Request: message to edit not found" });
    await fx.message(1001, "0830000001");
    assert.equal(fx.tg.sends("1001").length, 2);
    const rebuilt = fx.tg.draftCard("1001");
    assert.notEqual(rebuilt.messageId, first.messageId);
    assert.match(rebuilt.text, /^<b>To \+353830000001<\/b>/);
    await fx.message(1001, "After the rebuild");
    await fx.tap(1001, "send");
    assert.match(fx.mock.sentRequests.at(-1) ?? "", /After the rebuild/);

    // Rate-limited, then fine: tried again; down for good: three tries, then left (no new card)
    await fx.message(1001, "/new");
    const sendsBefore = fx.tg.sends("1001").length;
    const editsBefore = fx.tg.of("editMessageText").length;
    fx.tg.editFailures.push({ code: 429, description: "Too Many Requests: retry after 1", retryAfter: 1 });
    await fx.tap(1001, "cc");
    assert.equal(fx.tg.of("editMessageText").length, editsBefore + 2);
    fx.tg.editFailures.push({ code: 502, description: "Bad Gateway" }, "network", { code: 500, description: "Internal Server Error" });
    await fx.tap(1001, "cc");
    assert.equal(fx.tg.of("editMessageText").length, editsBefore + 5);
    assert.equal(fx.tg.sends("1001").length, sendsBefore, "no card sent again for a busy Telegram");
    assert.ok(fx.logs.some((line) => line.includes("could not update an SMS draft's card")));
    // Another kind of refusal is logged, never taken for a gone card
    fx.tg.editFailures.push({ code: 400, description: "Bad Request: can't parse entities" });
    await fx.tap(1001, "x");
    assert.equal(fx.tg.sends("1001").length, sendsBefore);
    await fx.cleanup();
  });

  it("reads a local number in the country learnt after the draft opened, and in none before", async () => {
    let country = "";
    const fx = createBotFixture({ country: () => country });
    await fx.service.sync("full");
    await fx.message(1001, "/new");
    assert.match(fx.tg.draftCard("1001").text, /No default country code is known yet/);
    await fx.message(1001, "0830000002");
    assert.match(fx.tg.draftCard("1001").text, /No default country code is known yet: send the full number with \+, or tap Change country code/);
    // The first poll read the SIM while the draft was open
    country = "+353";
    await fx.message(1001, "0830000002");
    assert.match(fx.tg.draftCard("1001").text, /^<b>To \+353830000002<\/b>/);
    await fx.cleanup();
  });

  it("puts the country numbers are read in first on the country list, marked, beside the quick picks", async () => {
    const fx = createBotFixture({ country: () => "+49" });
    await fx.service.sync("full");
    await fx.message(1001, "/new");
    assert.match(fx.tg.draftCard("1001").text, /Germany \(\+49\)/);
    await fx.tap(1001, "cc");
    const card = fx.tg.draftCard("1001");
    assert.deepEqual(card.buttons.slice(0, 6).map((data) => data.split(":").slice(3).join(":")), ["+49", "+353", "+86", "+44", "+1", "+852"]);
    assert.ok(JSON.stringify(fx.tg.of("editMessageText").at(-1)?.payload).includes("+49 ✓"), "the country in use is marked");
    await fx.cleanup();
  });

  it("in a group takes a draft's input only from its writer's reply to its prompt, in its topic; other members and topics keep their own", async () => {
    const fx = createBotFixture({ allowedChatIds: ["1001", "-1004"], envGroupMembers: { "-1004": ["1001", "1002"] } });
    try {
      await fx.service.sync("full");
      const as = (user: number, topic?: number, replyTo?: number) => ({
        from: { id: user },
        ...(topic !== undefined ? { message_thread_id: topic, is_topic_message: true } : {}),
        ...(replyTo !== undefined ? { reply_to_message: { message_id: replyTo } } : {}),
      });
      const prompts = () => fx.tg.sends("-1004").filter((c) => (c.payload["reply_markup"] as { force_reply?: boolean } | undefined)?.force_reply === true);
      await fx.message(-1004, "/new", as(1001, 77));
      const command = 500 + 1;
      let prompt = prompts().at(-1)!;
      assert.equal(prompt.payload["text"], `<a href="tg://user?id=1001">Reply to this message</a> with the recipient's number or a contact's name.`);
      assert.deepEqual(prompt.payload["reply_markup"], { force_reply: true, selective: true, input_field_placeholder: "Number or contact" });
      assert.deepEqual(prompt.payload["reply_parameters"], { message_id: command, allow_sending_without_reply: true });
      assert.equal(prompt.payload["message_thread_id"], 77);
      assert.match(fx.tg.draftCard("-1004").text, /Reply to the prompt below with a number/);

      // Chatter, a reply to the prompt from another member or in another topic: none of it is the draft's
      const before = fx.tg.calls.length;
      await fx.message(-1004, "0830000009", as(1001, 77));
      await fx.message(-1004, "0830000008", as(1002, 77, prompt.messageId));
      await fx.message(-1004, "0830000007", as(1001, 78, prompt.messageId));
      assert.equal(fx.tg.calls.length, before, "nothing answered, nothing changed");

      await fx.message(-1004, "0830000001", as(1001, 77, prompt.messageId));
      assert.match(fx.tg.draftCard("-1004").text, /^<b>To \+353830000001<\/b>\nReply to the prompt below with the SMS text\./);
      const old = prompt;
      prompt = prompts().at(-1)!;
      assert.notEqual(prompt.messageId, old.messageId);
      assert.match(String(prompt.payload["text"]), /with the SMS text for \+353830000001/);
      // The first prompt took its input: a reply to it now is nobody's
      await fx.message(-1004, "late text", as(1001, 77, old.messageId));
      assert.match(fx.tg.draftCard("-1004").text, /^<b>To \+353830000001<\/b>/);

      // The other member writes a draft of their own beside it, and cannot tap the first one's card
      await fx.message(-1004, "/new 0830000002 From the second", as(1002, 77));
      const second = fx.tg.draftCard("-1004");
      const firstCard = fx.tg.sends("-1004").find((c) => fx.tg.buttons(c).some((d) => d.startsWith("cs:")))!;
      const firstCancel = fx.tg.of("editMessageText").filter((c) => c.payload["message_id"] === firstCard.messageId).at(-1)!;
      await fx.callback(-1004, fx.tg.buttons(firstCancel).find((d) => d.endsWith(":x"))!, firstCard.messageId, 1002, 77);
      assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /someone else's draft/);
      await fx.message(-1004, "From the first", as(1001, 77, prompt.messageId));
      // Each Send sends its own draft
      await fx.callback(-1004, second.buttons.find((d) => d.endsWith(":send"))!, second.messageId, 1002, 77);
      const firstConfirm = fx.tg.of("editMessageText").filter((c) => c.payload["message_id"] === firstCard.messageId).at(-1)!;
      assert.match(String(firstConfirm.payload["text"]), /Send to \+353830000001\?[\s\S]*From the first/);
      await fx.callback(-1004, fx.tg.buttons(firstConfirm).find((d) => d.endsWith(":send"))!, firstCard.messageId, 1001, 77);
      assert.deepEqual(
        fx.mock.sentRequests.map((r) => /<Content>([^<]*)<\/Content>/.exec(r)?.[1]),
        ["From the second", "From the first"]
      );
      // A draft in another topic is another draft
      await fx.message(-1004, "/cancel", as(1001, 78));
      assert.match(fx.tg.lastText("-1004"), /You are not writing an SMS/);
    } finally {
      await fx.cleanup();
    }
  });

  it("finds a contact by name: one match goes on, none says so, and a new number keeps the text for the confirmation", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    fx.service.upsertContact({ phone: "0830000005", name: "Aoife Work" });
    await fx.message(1001, "/new");
    await fx.message(1001, "Nobody");
    assert.match(fx.tg.draftCard("1001").text, /No contact is called “Nobody”; send the number instead/);
    await fx.message(1001, "Work");
    assert.match(fx.tg.draftCard("1001").text, /^<b>To Aoife Work · \+353830000005<\/b>/);
    await fx.message(1001, "Hello");
    // Change number: back to the recipient with the text kept, and a new number goes straight to the confirmation
    await fx.tap(1001, "num");
    assert.match(fx.tg.draftCard("1001").text, /^<b>New SMS<\/b>[\s\S]*The text so far:\n<blockquote>Hello<\/blockquote>/);
    await fx.message(1001, "Work");
    assert.match(fx.tg.draftCard("1001").text, /^<b>Send to Aoife Work · \+353830000005\?<\/b>\n<blockquote>Hello<\/blockquote>/);
    await fx.tap(1001, "num");
    await fx.message(1001, "+447700900123");
    assert.match(fx.tg.draftCard("1001").text, /^<b>Send to \+447700900123\?<\/b>\n<blockquote>Hello<\/blockquote>/);
    await fx.message(1001, "/new 0830000001 " + "y".repeat(700));
    assert.match(fx.tg.draftCard("1001").text, /^<b>To \+353830000001<\/b>\n<i>Too long: it needs 5 segments/);
    // A long text in several segments says so before it goes, and after
    await fx.message(1001, "z".repeat(200));
    assert.match(fx.tg.draftCard("1001").text, /<\/blockquote>\n2 segments$/);
    await fx.tap(1001, "send");
    assert.equal(fx.tg.draftCard("1001").text, "<b>Sent to +353830000001</b>\n2 segments");
    await fx.cleanup();
  });

  it("does nothing for a button its card does not show, or one that is not a draft's", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    await fx.message(1001, "/new");
    const card = () => fx.tg.draftCard("1001");
    const crafted = (op: string) => card().buttons[0]!.replace(/:[a-z]+(?::[+0-9]+)?$/, `:${op}`);
    for (const op of ["txt", "ccs:+999", "ccs", "pk:3", "pk"]) {
      await fx.callback(1001, crafted(op), card().messageId);
      assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /Draft updated/, op);
    }
    await fx.message(1001, "0830000001");
    await fx.message(1001, "Hi");
    for (const op of ["cc", "ccs:+44", "pk:0"]) {
      await fx.callback(1001, crafted(op), card().messageId);
      assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /Draft updated/, op);
    }
    assert.match(card().text, /Send to \+353830000001\?/, "the confirmation is as it was");
    const answers = fx.tg.of("answerCallbackQuery").length;
    await fx.callback(1001, "cs:not-a-draft-button", card().messageId);
    assert.equal(fx.tg.of("answerCallbackQuery").length, answers + 1);
    assert.equal(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"], undefined);
    // A tap on a card whose draft ran out of time says so, and the card does too
    fx.advance(16 * 60_000);
    await fx.tap(1001, "send");
    assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /Draft expired/);
    assert.match(card().text, /Draft expired/);
    assert.equal(fx.mock.sentRequests.length, 0);
    await fx.cleanup();
  });

  it("shows the latest state when taps arrive while the card is being edited, one edit at a time", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    await fx.message(1001, "/new");
    const edits = fx.tg.of("editMessageText").length;
    const cc = fx.tg.draftButton("1001", "cc");
    const cardId = fx.tg.draftCard("1001").messageId;
    await Promise.all([fx.callback(1001, cc, cardId), fx.callback(1001, cc, cardId), fx.callback(1001, cc, cardId)]);
    // Open, closed, open: the card ends open, in no more edits than taps
    assert.match(fx.tg.draftCard("1001").text, /Pick a country code/);
    assert.ok(fx.tg.of("editMessageText").length - edits <= 3);
    // A change while the card is still being sent shows on it once it is there
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    fx.tg.failures.sendWait = (payload) => (String(payload["text"]).startsWith("<b>To +353830000002") ? held : undefined);
    const sends = fx.tg.calls.length;
    const starting = fx.message(1001, "/new 0830000002");
    while (!fx.tg.calls.slice(sends).some((c) => c.method === "sendMessage")) await new Promise((resolve) => setImmediate(resolve));
    await fx.message(1001, "Typed at once");
    release();
    await starting;
    assert.match(fx.tg.draftCard("1001").text, /Send to \+353830000002\?[\s\S]*Typed at once/);
    await fx.cleanup();
  });

  it("tells a send apart by what is known of it: failed for sure, refused before it went, or ended without a result", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    const send = fx.service.send.bind(fx.service);
    const outcomes: Array<() => Promise<never> | ReturnType<typeof send>> = [
      async () => ({ result: { ok: false, submitted: true, timedOutWaitingStatus: false, sentPhones: [], failedPhones: ["+353830000001"], failCode: null, encoding: "7BIT", segments: 1 } }) as unknown as ReturnType<typeof send>,
      async () => {
        throw new BrowserSessionYieldedError();
      },
      async () => {
        throw new CpeApiError("113018");
      },
      async () => {
        throw new SchedulerStoppedError(true);
      },
      async () => {
        throw new TypeError("socket hang up");
      },
    ];
    const cards: string[] = [];
    fx.service.send = (() => outcomes.shift()!()) as typeof fx.service.send;
    await fx.message(1001, "/send 0830000001 Test");
    for (let i = 0; i < 3; i += 1) {
      await fx.tap(1001, "send");
      cards.push(fx.tg.draftCard("1001").text);
    }
    assert.match(cards[0] ?? "", /Could not send: the router reported error \?/);
    assert.match(cards[1] ?? "", /Could not send: ⏸ Someone is using the CPE web admin/);
    assert.match(cards[2] ?? "", /Could not send: /);
    for (const card of cards) assert.match(card, /^<b>Send to \+353830000001\?<\/b>/, "back on its confirmation");
    await fx.tap(1001, "send");
    assert.match(fx.tg.draftCard("1001").text, /^<b>Submitted; result unconfirmed<\/b>/, "a stop cut it short");
    await fx.message(1001, "/send 0830000001 Again");
    await fx.tap(1001, "send");
    assert.match(fx.tg.draftCard("1001").text, /^<b>Submitted; result unconfirmed<\/b>/);
    assert.ok(fx.logs.some((line) => line.includes("an SMS send ended without a result: TypeError")));
    assert.ok(!fx.logs.some((line) => line.includes("Test") || line.includes("Again")), "no text in the log");
    await fx.cleanup();
  });

  it("starts again after a card it could not post, and asks in a group without a mention when no one sent the command", async () => {
    const fx = createBotFixture({ allowedChatIds: ["1001"] });
    await fx.service.sync("full");
    fx.tg.failures.sendIf = (payload) => (JSON.stringify(payload["reply_markup"] ?? {}).includes('"cs:') ? "network" : false);
    await fx.message(1001, "/new 0830000001");
    assert.ok(fx.logs.some((line) => line.includes("update handler error")));
    fx.tg.failures.sendIf = undefined;
    await fx.message(1001, "/new");
    assert.match(fx.tg.draftCard("1001").text, /^<b>New SMS<\/b>/, "the draft without a card went");

    // A group linked before group codes: anyone may act, even a message sent as the group itself
    fx.state.authorize("-1005");
    await fx.message(-1005, "/new", { sender_chat: { id: -1005 } } as Partial<NonNullable<TelegramUpdate["message"]>>);
    const prompt = fx.tg.sends("-1005").at(-1);
    assert.equal(prompt?.payload["text"], "Reply to this message with the recipient's number or a contact's name.");
    // A prompt Telegram would not post as a reply goes on its own; one it would not post at all leaves the card to reply to
    fx.tg.failures.sendIf = (payload) => (payload["reply_parameters"] !== undefined ? 400 : false);
    await fx.message(-1005, "/new 0830000001", { from: { id: 1001 } });
    assert.equal(fx.tg.sends("-1005").at(-1)?.payload["reply_parameters"], undefined);
    assert.match(String(fx.tg.sends("-1005").at(-1)?.payload["text"]), /with the SMS text for \+353830000001/);
    fx.tg.failures.sendIf = (payload) => ((payload["reply_markup"] as { force_reply?: boolean } | undefined)?.force_reply ? "network" : false);
    await fx.message(-1005, "/new 0830000002", { from: { id: 1001 } });
    assert.ok(fx.logs.some((line) => line.includes("could not post an SMS draft's prompt")));
    const card = fx.tg.draftCard("-1005");
    await fx.message(-1005, "Through the card", { from: { id: 1001 }, reply_to_message: { message_id: card.messageId } });
    assert.match(fx.tg.draftCard("-1005").text, /Send to \+353830000002\?[\s\S]*Through the card/);
    await fx.cleanup();
  });

  it("does not bring back the card of a draft that is over, and gives up on a card Telegram asks to leave for long", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    await fx.message(1001, "/new");
    const sends = fx.tg.sends("1001").length;
    fx.tg.editFailures.push({ code: 400, description: "Bad Request: message to edit not found" });
    await fx.tap(1001, "x");
    assert.equal(fx.tg.sends("1001").length, sends, "a cancelled draft's card stays gone");

    await fx.message(1001, "/new");
    const edits = fx.tg.of("editMessageText").length;
    fx.tg.editFailures.push({ code: 429, description: "Too Many Requests: retry after 30", retryAfter: 30 });
    await fx.tap(1001, "cc");
    assert.equal(fx.tg.of("editMessageText").length, edits + 1, "not tried again inside the 30 s");
    assert.ok(fx.logs.some((line) => line.includes("could not update an SMS draft's card: Telegram editMessageText failed (429)")));

    // A gone card that cannot be sent again either: logged, and the draft goes on
    fx.tg.editFailures.push({ code: 400, description: "Bad Request: MESSAGE_ID_INVALID" });
    fx.tg.failures.sendIf = () => "network";
    await fx.tap(1001, "cc");
    fx.tg.failures.sendIf = undefined;
    assert.ok(fx.logs.some((line) => line.includes("could not send an SMS draft's card again")));
    await fx.message(1001, "/new");
    assert.match(fx.tg.draftCard("1001").text, /^<b>New SMS<\/b>/);
    await fx.cleanup();
  });

  it("writes an SMS in Chinese the same way, with the code first in a Chinese notification", async () => {
    const fx = createBotFixture({ locale: "zh-CN" });
    const announced: EnrichedSmsMessage[] = [];
    fx.service.on("sms:new", (m: EnrichedSmsMessage) => announced.push(m));
    await fx.service.sync("full");
    await fx.bot.notifySms(announced.find((m) => m.phone === "DemoBank")!);
    assert.equal(fx.tg.sends("1001").at(-1)?.payload["text"], "<code>482913</code> · DemoBank\nYour verification code is 482913\n<i>10-29 09:00</i>");
    assert.match(JSON.stringify(fx.tg.sends("1001").at(-1)?.payload["reply_markup"]), /"对话"[\s\S]*"更多"/);
    await fx.message(1001, "/new");
    assert.equal(fx.tg.draftCard("1001").text, "<b>发短信</b>\n输入号码或联系人姓名。\n本地号码按爱尔兰（+353）发送。");
    await fx.message(1001, "0830000001");
    await fx.message(1001, "你好");
    assert.equal(fx.tg.draftCard("1001").text, "<b>确认发送给 +353830000001</b>\n<blockquote>你好</blockquote>");
    await fx.tap(1001, "send");
    assert.equal(fx.tg.draftCard("1001").text, "<b>已发送给 +353830000001</b>");
    await fx.cleanup();
  });

  it("pages the inbox on its own message, restores a notification's buttons when a delete is called off, and explains a card it no longer knows", async () => {
    const fx = createBotFixture();
    for (let i = 0; i < 9; i += 1) fx.mock.pushIncoming({ phone: `+3538300000${10 + i}`, content: `Note ${i}`, date: `2026-10-29 1${i}:00:00` });
    const announced: EnrichedSmsMessage[] = [];
    fx.service.on("sms:new", (m: EnrichedSmsMessage) => announced.push(m));
    await fx.service.sync("full");
    await fx.message(1001, "/inbox");
    const list = fx.tg.sends("1001").at(-1)!;
    assert.match(String(list.payload["text"]), /Conversations<\/b> · page 1\/2 · 11 total/);
    assert.ok(fx.tg.buttons(list).includes("page:2"));
    await fx.callback(1001, "page:2", list.messageId);
    const turned = fx.tg.of("editMessageText").at(-1)!;
    assert.equal(turned.payload["message_id"], list.messageId);
    assert.match(String(turned.payload["text"]), /page 2\/2/);
    assert.ok(fx.tg.buttons(turned).includes("page:1"));
    assert.equal(fx.tg.sends("1001").length, 1, "no second list");

    const personal = announced.find((m) => m.phone === "+353830000001")!;
    await fx.bot.notifySms(personal);
    const card = fx.tg.sends("1001").at(-1)!;
    await fx.callback(1001, `more:${personal.uid}`, card.messageId);
    await fx.callback(1001, `del:${personal.uid}`, card.messageId);
    const confirmCall = fx.tg.calls.filter((c) => c.method === "editMessageReplyMarkup").at(-1);
    const cancelData = fx.tg.buttons(confirmCall).find((data) => data.startsWith("delno:"))!;
    await fx.callback(1001, cancelData, card.messageId);
    assert.deepEqual(fx.tg.buttons(fx.tg.of("editMessageReplyMarkup").at(-1)), ["chat:+353830000001", `more:${personal.uid}`]);
    assert.deepEqual(fx.mock.deleteBatches, []);
    // A card for a message no longer here gets no buttons to act on it
    await fx.callback(1001, "more:gone-uid", card.messageId);
    assert.deepEqual(fx.tg.of("editMessageReplyMarkup").at(-1)?.payload["reply_markup"], { inline_keyboard: [] });
    await fx.cleanup();
  });

  it("requires a confirmation tap for /send and serves read commands from caches", async () => {
    const fx = createBotFixture();
    await fx.service.sync("full");
    await fx.message(1001, "/send 0830000001 Quick hi");
    assert.match(fx.tg.lastText("1001"), /Send to \+353830000001\?[\s\S]*Quick hi/);
    assert.equal(fx.mock.sentRequests.length, 0);
    await fx.tap(1001, "send");
    assert.equal(fx.mock.sentRequests.length, 1);
    await fx.message(1001, "/send nope text");
    assert.match(fx.tg.lastText("1001"), /The shortcut takes a number only/);
    await fx.message(1001, "/send");
    assert.match(fx.tg.lastText("1001"), /<b>New SMS<\/b>/);

    const logins = fx.mock.getLoginCount();
    await fx.message(1001, "/inbox 99");
    assert.match(fx.tg.lastText("1001"), /Conversations<\/b> · page 1\/1 · 2 total/);
    await fx.message(1001, "/unread");
    assert.match(fx.tg.lastText("1001"), /Unread<\/b> · 2 conversation\(s\)[\s\S]*· <code>482913<\/code>/);
    await fx.message(1001, "/chat 0830000001");
    assert.match(fx.tg.lastText("1001"), /\+353830000001<\/b> · 3 message\(s\)/);
    await fx.message(1001, "/chat");
    assert.match(fx.tg.lastText("1001"), /Usage: <code>\/chat/);
    await fx.message(1001, "/chat +353830000099");
    assert.match(fx.tg.lastText("1001"), /No messages with/);
    await fx.message(1001, "/contact 0830000009 Brian <script>");
    assert.match(fx.tg.lastText("1001"), /Contact saved[\s\S]*Brian &lt;script&gt;/);
    await fx.message(1001, "/contact bad");
    assert.match(fx.tg.lastText("1001"), /Usage: <code>\/contact/);
    await fx.message(1001, "/contact 12 X");
    assert.match(fx.tg.lastText("1001"), /Failed: Invalid recipient/);
    await fx.message(1001, "/contacts brian");
    assert.match(fx.tg.lastText("1001"), /Contacts<\/b> · 1\/1/);
    await fx.message(1001, "/contacts zzz");
    assert.match(fx.tg.lastText("1001"), /empty or nothing matched/);
    await fx.message(1001, "/alerts");
    assert.match(fx.tg.lastText("1001"), /No alerts/);
    fx.scheduler.raiseAlert({ severity: "critical", code: "CPE_UNREACHABLE", messageZh: "离线", messageEn: "offline" });
    await fx.message(1001, "/alerts");
    assert.match(fx.tg.lastText("1001"), /🚨 <b>CPE_UNREACHABLE<\/b>[\s\S]*offline/);
    await fx.message(1001, "/status");
    assert.match(fx.tg.lastText("1001"), /No telemetry yet[\s\S]*SMS: unread 2[\s\S]*Session: idle/);
    assert.equal(fx.mock.getLoginCount(), logins);

    await fx.core.monitor.refreshTelemetry();
    await fx.message(1001, "/status");
    assert.match(fx.tg.lastText("1001"), /📡 <b>/);
    await fx.message(1001, "/sync");
    assert.match(fx.tg.lastText("1001"), /Synced/);
    await fx.message(1001, "/frobnicate");
    assert.match(fx.tg.lastText("1001"), /Unknown command <code>\/frobnicate<\/code>/);
    // Every command an operation's record names is one the bot answers
    for (const { command } of TELEGRAM_COMMANDS) {
      await fx.message(1001, `/${command}`);
      assert.doesNotMatch(fx.tg.lastText("1001"), /Unknown command/, command);
    }
    await fx.message(1001, "/help");
    assert.deepEqual(fx.tg.buttons(fx.tg.sends("1001").at(-1)), ["wizstart:1", "inbox:1", "unread:1", "status:1"]);
    await fx.cleanup();
  });

  it("counts unread in /status as the console's badge does, on a router whose read state FengSui keeps", async () => {
    const at = (text: string): number => Math.floor(new Date(text).getTime() / 1000);
    const web = new Nros2();
    web.sms = [
      { index: 0, contact: "DemoBank", at: at("2026-11-09T08:00:00"), text: "Statement ready", fresh: true },
      { index: 1, contact: "Three", at: at("2026-11-10T08:00:00"), text: "Welcome", fresh: true },
    ];
    const { mock } = nradioRouter({ pages: new NradioPages(), nros2: web, bridge: false });
    const fx = createBrandSmsFixture({ family: "nradio", cpeUrl: NRADIO_URL, username: "root", password: NRADIO_PASSWORD, fetchImpl: mock.fetchImpl });
    const tg = cellularBot(fx.core, "en", fx.service);
    try {
      await fx.core.monitor.refreshTelemetry();
      await fx.service.sync("full");
      // Such a router reports no unread count of its own: the count is FengSui's
      assert.equal(fx.service.getStatus().unreadOnCpe, 0);
      await tg.message("/status");
      assert.match(tg.card().text, /SMS: unread 2 · /);
      assert.equal((await fx.service.markRead({ threadKey: "Three" })).count, 1);
      await tg.message("/status");
      assert.match(tg.card().text, /SMS: unread 1 · /);
    } finally {
      await tg.close();
      await fx.cleanup();
    }
  });

  it("keeps the last update it took across a restart, so an update is never handled twice", async () => {
    // A status request, and one update Telegram (or a proxy in front of it) wrote wrong
    const fx = createBotFixture({ updates: [[{ update_id: "x" as never, message: { message_id: 1, chat: { id: 1001 }, text: "/status" } }, { update_id: 41, message: { message_id: 2, chat: { id: 1001 }, text: "/status" } }]] });
    try {
      await fx.bot.start();
      for (let i = 0; i < 400 && fx.tg.of("getUpdates").length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      const polls = fx.tg.of("getUpdates");
      assert.equal(polls[1]?.payload["offset"], 42, "the next poll asks for what follows the update it took");
      for (let i = 0; i < 400 && fx.tg.sends("1001").length < 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(fx.tg.sends("1001").length, 1, "the update without a number was left alone");
      await fx.bot.stop();
      await fx.state.flush();
      // The daemon restarts: the bot asks Telegram for what follows that update, not for everything it has not been told was taken
      const reloaded = new TelegramStateStore({ filePath: fx.state.filePath, cipher: StorageCipher.fromSecret("bot_key") });
      reloaded.load();
      assert.equal(reloaded.updateOffset, 42);
      const again = new TelegramBot({ api: fx.bot.api, core: fx.core, state: reloaded, sms: fx.service, authToken: "dashboard_api_token", allowedChatIds: ["1001"], defaultCountryCode: "+353", locale: "en" });
      const before = fx.tg.of("getUpdates").length;
      await again.start();
      for (let i = 0; i < 400 && fx.tg.of("getUpdates").length <= before; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(fx.tg.of("getUpdates")[before]?.payload["offset"], 42);
      await again.stop();
      await reloaded.flush();
    } finally {
      await fx.cleanup();
    }
  });

  it("handles read, read-all and delete-with-confirmation callbacks plus vCard imports", async () => {
    // A second chat the owner allowed, to try this chat's confirmation from
    const fx = createBotFixture({ vcf: "BEGIN:VCARD\nFN:Cara\nTEL:0830000003\nEND:VCARD", allowedChatIds: ["1001", "1002"] });
    await fx.service.sync("full");
    const unread = fx.service.getThread("+353830000001").messages.find((m) => m.isUnread)!;
    await fx.callback(1001, `read:${unread.uid}`);
    assert.deepEqual(fx.mock.setReadBatches, [[40002]]);
    assert.equal(fx.tg.of("editMessageReplyMarkup").length, 1);

    const otp = fx.service.getThread("alpha:demobank").messages[0]!;
    const confirmButtons = (): string[] =>
      ((fx.tg.of("editMessageReplyMarkup").at(-1)?.payload["reply_markup"] as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard[0] ?? []).map((b) => b.callback_data);
    const lastAnswer = () => fx.tg.of("answerCallbackQuery").at(-1)?.payload;
    // The confirmation carries a one-time token of this chat, not the message's id
    await fx.callback(1001, `del:${otp.uid}`);
    const [ok, no] = confirmButtons();
    assert.match(ok ?? "", /^delok:[0-9a-f]{16}$/);
    assert.match(no ?? "", /^delno:[0-9a-f]{16}$/);
    assert.equal(fx.mock.deleteBatches.length, 0);
    // A button made from the message's id, as the bot used to send, deletes nothing
    await fx.callback(1001, `delok:${otp.uid}`);
    assert.deepEqual([fx.mock.deleteBatches.length, /expired/.test(String(lastAnswer()?.["text"])), lastAnswer()?.["show_alert"]], [0, true, true]);
    // Cancelled: that token is spent
    await fx.callback(1001, `del:${otp.uid}`);
    const [cancelledOk, cancel] = confirmButtons();
    await fx.callback(1001, cancel ?? "");
    await fx.callback(1001, cancelledOk ?? "");
    assert.equal(fx.mock.deleteBatches.length, 0, "a cancelled confirmation deletes nothing");
    // Two minutes later the confirmation has expired
    await fx.callback(1001, `del:${otp.uid}`);
    const [stale] = confirmButtons();
    fx.advance(2 * 60_000 + 1);
    await fx.callback(1001, stale ?? "");
    assert.equal(fx.mock.deleteBatches.length, 0, "an expired confirmation deletes nothing");
    // Another chat cannot use this chat's token: trying spends it, and the owner confirms again
    await fx.callback(1001, `del:${otp.uid}`);
    const [elsewhere] = confirmButtons();
    await fx.callback(1002, elsewhere ?? "");
    assert.equal(fx.mock.deleteBatches.length, 0);
    await fx.callback(1001, elsewhere ?? "");
    assert.equal(fx.mock.deleteBatches.length, 0, "nothing is deleted on a token another chat tried");
    await fx.callback(1001, `del:${otp.uid}`);
    const [mine] = confirmButtons();
    await fx.callback(1001, mine ?? "");
    assert.deepEqual(fx.mock.deleteBatches, [[40001]]);
    // It says where the message went: the owner's Recently deleted
    assert.match(String(lastAnswer()?.["text"]), /Recently deleted for 30 days/);
    // The same button again: spent, nothing more is sent
    await fx.callback(1001, mine ?? "");
    assert.deepEqual([/expired/.test(String(lastAnswer()?.["text"])), lastAnswer()?.["show_alert"]], [true, true]);
    assert.deepEqual(fx.mock.deleteBatches, [[40001]]);

    fx.mock.store.find((m) => m.index === 40003)!.smstat = "3";
    fx.mock.pushIncoming({ phone: "+353830000004", content: "New one", date: "2026-10-30 08:00:00" });
    await fx.service.sync("full");
    await fx.callback(1001, "readall:1");
    assert.equal(fx.service.getStatus().mirror.unreadTotal, 0);
    for (const data of ["inbox:1", "unread:1", "chat:+353830000001", "status:1", "noop:1"]) await fx.callback(1001, data);
    assert.match(fx.tg.lastText("1001"), /Session: idle/);

    await fx.bot.handleUpdate({
      update_id: 900,
      message: { message_id: 901, chat: { id: 1001 }, document: { file_id: "f1", file_name: "contacts.vcf", file_size: 40 } },
    });
    assert.match(fx.tg.lastText("1001"), /Contacts imported[\s\S]*added 1/);
    await fx.bot.handleUpdate({
      update_id: 902,
      message: { message_id: 903, chat: { id: 1001 }, document: { file_id: "f2", file_name: "big.vcf", file_size: 5 * 1024 * 1024 } },
    });
    assert.match(fx.tg.lastText("1001"), /Contact import failed: vCard file exceeds/);
    await fx.callback(4040, "read:x");
    assert.equal(fx.tg.of("answerCallbackQuery").at(-1)?.payload["show_alert"], true);
    await fx.cleanup();
  });

  it("answers every SMS write with an explanation where the gate refuses it on an unverified model, and the router gets no write", async () => {
    const fx = createBotFixture();
    try {
      // A model nobody verified, whose identification showed no sign of SMS writes: SMS stays readable,
      // nothing is written on a guess
      fx.scheduler.noteRouterModel("B535-232", null);
      fx.scheduler.device.noteEvidence("B535-232", {}, null);
      assert.ok(await fx.service.sync("full"));
      const unread = fx.service.getThread("+353830000001").messages.find((m) => m.isUnread)!;
      const readOnly = /FengSui cannot change SMS on this router[\s\S]*B535-232/;

      await fx.message(1001, "/new");
      assert.match(fx.tg.lastText("1001"), readOnly);
      await fx.message(1001, "/send +353830000001 hello");
      assert.match(fx.tg.lastText("1001"), readOnly);
      fx.state.bindReply("1001", 999, "+353830000001");
      await fx.message(1001, "on my way", { reply_to_message: { message_id: 999 } });
      assert.match(fx.tg.lastText("1001"), readOnly, "reply-to-send");

      for (const data of ["wizstart:1", `read:${unread.uid}`, `nr:${unread.uid}`, "readall:1", `del:${unread.uid}`, `delok:${unread.uid}`, "cs:AAAAAAAAAAAAAAAA.1:send"]) {
        await fx.callback(1001, data);
        const answer = fx.tg.of("answerCallbackQuery").at(-1)?.payload;
        assert.deepEqual([String(answer?.["text"]).includes("FengSui cannot change SMS on this router (B535-232)"), answer?.["show_alert"]], [true, true], data);
      }
      assert.deepEqual([fx.mock.sentRequests.length, fx.mock.setReadBatches, fx.mock.deleteBatches], [0, [], []], "no SMS write reached the router");

      // Cards come without write buttons or reply routing; the help keyboard offers no new SMS
      await fx.bot.notifySms(fx.service.mirror.enrich(fx.service.mirror.get(unread.uid)!));
      const card = fx.tg.sends("1001").at(-1);
      assert.deepEqual(fx.tg.buttons(card).map((data) => data.split(":")[0]), ["chat"]);
      assert.doesNotMatch(String(card?.payload["text"]), /Reply to this/);
      await fx.message(1001, "/help");
      assert.ok(!fx.tg.buttons(fx.tg.sends("1001").at(-1)).some((data) => data.startsWith("wizstart")));
      assert.equal(fx.service.getStatus().mirror.unreadTotal > 0, true, "nothing was marked read");
    } finally {
      await fx.cleanup();
    }
  });

  it("offers no write card on a known model that is not identified yet, in either language, and keeps the buttons for later", async () => {
    for (const [locale, wait] of [["en", /has not finished identifying this router \(B535-232\)/], ["zh-CN", /还没识别完这台路由器（B535-232）/]] as const) {
      const fx = createBotFixture({ locale });
      try {
        fx.scheduler.noteRouterModel("B535-232", null);
        assert.ok(await fx.service.sync("full"));
        const unread = fx.service.getThread("+353830000001").messages.find((m) => m.isUnread)!;
        const sessions = fx.mock.requests.length;
        for (const text of ["/new", "/send +353830000001 hello", "/netmode", "/ussd *100#"]) {
          await fx.message(1001, text);
          assert.match(fx.tg.lastText("1001"), wait, text);
          assert.equal(fx.tg.buttons(fx.tg.sends("1001").at(-1)).length, 0, text);
        }
        const edits = fx.tg.of("editMessageReplyMarkup").length;
        await fx.callback(1001, `read:${unread.uid}`, 77);
        assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), wait);
        assert.equal(fx.tg.of("editMessageReplyMarkup").length, edits, "the card keeps its buttons");
        assert.equal(fx.mock.requests.length, sessions, "nothing was asked of the router");
      } finally {
        await fx.cleanup();
      }
    }
  });

  it("has SMS writes open on an unverified model that shows what they read back, the plaintext way, until its owner turns them off", async () => {
    const fx = createBotFixture();
    try {
      fx.scheduler.noteRouterModel("B535-232", null);
      // What the identification found: the SMS counts the generic writes read back
      fx.scheduler.device.noteProbe({
        identity: { model: "B535-232", marketingName: null, softwareVersion: null, webUiVersion: null, passwordType: "4", loginScheme: "sha256", ecc: false, tokenFlow: "webserver-token", detectedAtIso: "2026-10-30T10:00:00.000Z" },
        endpoints: [{ path: "/api/sms/sms-count", state: "supported", code: null }],
        lteBands: null,
        probedAtIso: "2026-10-30T10:00:00.000Z",
        origin: "startup",
        observations: [{ path: "/api/sms/sms-count", format: "xml", truncated: false, fields: [{ tag: "LocalUnread", shape: "int", count: 1 }, { tag: "LocalInbox", shape: "int", count: 1 }] }],
      });
      assert.ok(await fx.service.sync("full"));
      const unread = fx.service.getThread("+353830000001").messages.find((m) => m.isUnread)!;
      const readOnly = /cannot change SMS/i;

      await fx.message(1001, "/new");
      assert.doesNotMatch(fx.tg.lastText("1001"), readOnly);
      await fx.bot.notifySms(fx.service.mirror.enrich(fx.service.mirror.get(unread.uid)!));
      const card = fx.tg.sends("1001").at(-1);
      assert.deepEqual(fx.tg.buttons(card).map((data) => data.split(":")[0]), ["chat", "more"]);
      await fx.callback(1001, `more:${unread.uid}`, card?.messageId);
      assert.deepEqual(fx.tg.buttons(fx.tg.of("editMessageReplyMarkup").at(-1)).map((data) => data.split(":")[0]), ["nr", "del", "chat", "less"]);
      await fx.callback(1001, `nr:${unread.uid}`, card?.messageId);
      assert.deepEqual(fx.mock.setReadBatches, [[unread.index]], "one message per request");
      await fx.message(1001, "/send +353830000001 on my way");
      await fx.tap(1001, "send");
      const sends = fx.mock.requests.filter((r) => r.path === "/api/sms/send-sms");
      assert.deepEqual(sends.map((r) => [r.method, r.encType]), [["POST", null]], "plaintext send-sms, not the H168-383's encrypted one");
      assert.ok(fx.scheduler.genericWrites.some((w) => w.action === "sms_send"));

      // Turned off under FengSui settings → Device: the explanation at once, naming where to turn it back on
      fx.scheduler.device.setDisabledWrites([{ model: "B535-232", feature: "smsWrite" }]);
      await fx.message(1001, "/new");
      assert.match(fx.tg.lastText("1001"), /FengSui cannot change SMS on this router[\s\S]*B535-232[\s\S]*turned off under FengSui settings → Device/);
    } finally {
      await fx.cleanup();
    }
  });

  it("mutes alert delivery, explains yielding, and hides SMS commands when SMS is disabled", async () => {
    const fx = createBotFixture();
    const alert: AlertEventRecord = { id: "a", tsIso: "2026-10-30T10:00:00Z", severity: "warning", code: "WAN_DOWN", messageZh: "断开", messageEn: "down" };
    await fx.message(1001, "/mute 2h");
    assert.match(fx.tg.lastText("1001"), /muted until 2026-10-30T12:00:00\.000Z/);
    const before = fx.tg.sends().length;
    await fx.bot.notifyAlert(alert);
    assert.equal(fx.tg.sends().length, before);
    fx.advance(3 * 3_600_000);
    await fx.bot.notifyAlert(alert);
    assert.match(fx.tg.lastText("1001"), /⚠️ <b>WAN_DOWN<\/b>\ndown/);
    await fx.message(1001, "/mute 1d");
    await fx.message(1001, "/mute off");
    assert.match(fx.tg.lastText("1001"), /resumed/);
    await fx.message(1001, "/mute forever");
    assert.match(fx.tg.lastText("1001"), /Usage: <code>\/mute 30m/);

    await fx.service.sync("full");
    fx.mock.control.stateLoginXml = () => HUMAN_LOGGED_IN;
    await fx.message(1001, "/send 0830000001 hi");
    await fx.tap(1001, "send");
    // Nothing went out: the draft is back on its confirmation, saying why
    assert.match(String(fx.tg.of("editMessageText").at(-1)?.payload["text"]), /Could not send: ⏸ Someone is using the CPE web admin; FengSui is yielding politely/);
    assert.ok(fx.tg.draftButton("1001", "send").startsWith("cs:"));
    await fx.callback(1001, `read:${fx.service.getThread("alpha:demobank").messages[0]!.uid}`);
    assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /yielding politely/);
    await fx.cleanup();

    const off = createBotFixture({ smsEnabled: false });
    await off.message(1001, "/inbox");
    assert.match(off.tg.lastText("1001"), /SMS is disabled/);
    await off.message(1001, "/status");
    assert.doesNotMatch(off.tg.lastText("1001"), /SMS: unread/);
    await off.callback(1001, "wizstart:1");
    assert.match(String(off.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /SMS is disabled/);
    await off.message(1001, "/help");
    assert.equal(off.tg.sends("1001").at(-1)?.payload["reply_markup"], undefined);
    await off.bot.notifySms({ uid: "u", threadKey: "+1", sender: { dialable: false, flag: "", countryZh: "", countryEn: "", type: "other" }, phone: "x", content: "c", date: "d", isUnread: false } as unknown as EnrichedSmsMessage);
    await off.cleanup();
  });

  it("long-polls getUpdates, dispatches updates, backs off on errors and stops cleanly", async () => {
    const fx = createBotFixture({ updates: [[{ update_id: 41, message: { message_id: 1, chat: { id: 1001 }, text: "/help" } }]] });
    await fx.bot.start();
    await fx.bot.start();
    const started = Date.now();
    while (!fx.tg.sends("1001").length && Date.now() - started < 2000) await new Promise((r) => setTimeout(r, 5));
    assert.match(fx.tg.lastText("1001"), /assistant/);
    assert.equal(fx.tg.of("setMyCommands").length, 1);
    const commands = fx.tg.of("setMyCommands")[0]?.payload["commands"] as Array<{ command: string; description: string }>;
    // The menu comes from the operations' records, grouped as /help groups them, with the bot's /mute and /help
    assert.deepEqual(commands.map((c) => c.command), ["inbox", "unread", "contacts", "sync", "new", "status", "alerts", "mute", "netmode", "airplane", "ussd", "help"]);
    assert.deepEqual(commands.map((c) => c.command), [...BOT_MENU]);
    for (const c of commands) assert.ok(c.description && !c.description.startsWith("cmd_"), c.command);
    await fx.bot.stop();
    const polls = fx.tg.of("getUpdates");
    assert.equal(polls.at(-1)?.payload["offset"], 42);
    await fx.cleanup();
  });

  it("stops at once while backing off after poll errors (shutdown must fit the container stop grace)", async () => {
    const fx = createBotFixture({ failPolls: true });
    await fx.bot.start();
    while (fx.tg.of("getUpdates").length < 1) await new Promise((r) => setTimeout(r, 2));
    await new Promise((r) => setTimeout(r, 20));
    const stoppingAt = performance.now();
    await fx.bot.stop();
    assert.ok(performance.now() - stoppingAt < 200, "the 1.5 s (up to 30 s) backoff is cut short");
    assert.equal(fx.tg.of("getUpdates").length, 1, "no poll after stop()");
    assert.ok(fx.logs.some((line) => line.includes("poll error")));
    await fx.cleanup();
  });

  it("waits as long as Telegram asks after a 429 instead of polling again in 1.5 s", async () => {
    const fx = createBotFixture({ rateLimitPolls: 37 });
    await fx.bot.start();
    while (!fx.logs.some((line) => line.includes("poll error"))) await new Promise((r) => setTimeout(r, 2));
    await fx.bot.stop();
    assert.ok(fx.logs.some((line) => /poll error, retrying in 37000 ms[\s\S]*429/.test(line)), fx.logs.join("\n"));
    assert.equal(fx.tg.of("getUpdates").length, 1);
    const err = await new TelegramApi({ token: TOKEN, fetchImpl: fx.tg.fetchImpl }).call("getUpdates").catch((e: unknown) => e);
    assert.ok(err instanceof TelegramApiError);
    assert.equal(err.retryAfterSec, 37);
    await fx.cleanup();
  });

  it("stops polling without waiting for in-flight replies, and drain() waits for them (bounded)", async () => {
    const fx = createBotFixture({ sendDelayMs: 150, updates: [[{ update_id: 7, message: { message_id: 1, chat: { id: 1001 }, text: "/help" } }]] });
    await fx.bot.start();
    while (fx.tg.of("sendMessage").length < 1) await new Promise((r) => setTimeout(r, 2));
    const stoppingAt = performance.now();
    await fx.bot.stop();
    assert.ok(performance.now() - stoppingAt < 100, "stop() only ends polling");
    assert.equal(fx.tg.completedSends(), 0, "the /help reply is still in flight");
    await fx.bot.drain(2000);
    assert.equal(fx.tg.completedSends(), 1, "drain() let the reply finish");
    const drainedAt = performance.now();
    await fx.bot.drain(2000);
    assert.ok(performance.now() - drainedAt < 20, "nothing left to wait for");
    await fx.cleanup();
  });
});

describe("TelegramBot notification outbox", () => {
  let alertSeq = 0;
  const alert = (code: string, severity: AlertEventRecord["severity"] = "warning"): AlertEventRecord => ({
    id: `a${++alertSeq}`,
    tsIso: "2026-10-30T10:00:00.000Z",
    severity,
    code,
    messageZh: code,
    messageEn: code,
  });

  it("waits out Telegram's retry_after before sending notifications again", async () => {
    const fx = createBotFixture();
    try {
      fx.tg.failures.send = 429;
      await fx.bot.notifyAlert(alert("WAN_DOWN"));
      assert.equal(fx.bot.pendingNotifications, 1);
      const tried = fx.tg.sends("1001").length;

      // Telegram would answer again, but it asked for 30 s: nothing is sent before then
      fx.tg.failures.send = undefined;
      await fx.bot.flushOutbox();
      await fx.bot.notifyAlert(alert("LOCK_ROLLED_BACK"));
      assert.equal(fx.tg.sends("1001").length, tried, "no request inside the window");
      assert.equal(fx.bot.pendingNotifications, 2, "a new one queues behind");

      fx.advance(30_001);
      await fx.bot.flushOutbox();
      assert.equal(fx.bot.pendingNotifications, 0);
      assert.deepEqual(
        fx.tg.sends("1001").slice(-2).map((c) => String(c.payload["text"]).split("\n")[0]),
        ["⚠️ <b>WAN_DOWN</b>", "⚠️ <b>LOCK_ROLLED_BACK</b>"]
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps notifications while Telegram is unreachable and delivers them in order, replies still routed", async () => {
    const fx = createBotFixture();
    try {
      const announced: EnrichedSmsMessage[] = [];
      fx.service.on("sms:new", (m: EnrichedSmsMessage) => announced.push(m));
      await fx.service.sync("full");
      const personal = announced.find((m) => m.phone === "+353830000001");
      assert.ok(personal);
      fx.tg.failures.send = "network";
      await fx.bot.notifyAlert(alert("WAN_DOWN"));
      await fx.bot.notifyAlert(alert("LOCK_ROLLED_BACK"));
      await fx.bot.notifySms(personal);
      assert.equal(fx.bot.pendingNotifications, 3);
      assert.equal(fx.logs.filter((l) => l.includes("queueing notifications")).length, 1, "one log line per outage");
      assert.equal(fx.tg.completedSends(), 0);

      fx.tg.failures.send = undefined;
      await fx.bot.notifyAlert(alert("WAN_UP", "info"));
      assert.equal(fx.bot.pendingNotifications, 0);
      assert.deepEqual(
        fx.tg.sends("1001").filter((_, i, all) => i >= all.length - 4).map((c) => String(c.payload["text"]).split("\n")[0]),
        ["⚠️ <b>WAN_DOWN</b>", "⚠️ <b>LOCK_ROLLED_BACK</b>", "Dinner at 7?", "ℹ️ <b>WAN_UP</b>"],
        "the queued ones first, in order, then the new one"
      );

      // The delayed SMS card still routes a reply to its sender
      const cardId = 100 + 3;
      await fx.message(1001, "Delayed reply", { reply_to_message: { message_id: cardId } });
      await fx.tap(1001, "send");
      assert.match(fx.mock.sentRequests.at(-1) ?? "", /Delayed reply/);
    } finally {
      await fx.cleanup();
    }
  });

  it("moves a group-code group to General when its forum topic is gone, says so once, and posts there from then on", async () => {
    const fx = createBotFixture();
    try {
      fx.state.authorize("-1002", { userId: "1001", threadId: 7 });
      fx.tg.goneTopics.add(7);
      await fx.bot.notifyAlert(alert("WAN_DOWN"));
      const toGroup = (): Array<[unknown, string]> => fx.tg.sends("-1002").map((c) => [c.payload["message_thread_id"], String(c.payload["text"]).split("\n")[0] ?? ""]);
      assert.deepEqual(toGroup(), [
        [7, "⚠️ <b>WAN_DOWN</b>"],
        [undefined, "⚠️ <b>WAN_DOWN</b>"],
        [undefined, "<b>The topic is gone</b>"],
      ]);
      assert.deepEqual(fx.state.groupLink("-1002"), { userId: "1001", threadId: null }, "the link now posts to General");
      assert.equal(fx.logs.filter((l) => l.includes("forum topic a linked group posts to")).length, 1);
      assert.equal(fx.bot.pendingNotifications, 0);
      await fx.bot.notifyAlert(alert("WAN_UP", "info"));
      assert.deepEqual(toGroup().slice(3), [[undefined, "ℹ️ <b>WAN_UP</b>"]], "straight to General, no failed attempt");
      await fx.state.flush();
      const reread = new TelegramStateStore({ filePath: fx.stateFile, cipher: fx.cipher });
      reread.load();
      assert.deepEqual(reread.groupLink("-1002"), { userId: "1001", threadId: null }, "kept across a restart");
    } finally {
      await fx.cleanup();
    }
  });

  it("answers in General when the topic a command came from is gone, changing nothing stored", async () => {
    const fx = createBotFixture({ allowedChatIds: ["1001", "-1003"] });
    try {
      fx.tg.goneTopics.add(9);
      await fx.message(-1003, "/help", { message_thread_id: 9, is_topic_message: true });
      assert.deepEqual(fx.tg.sends("-1003").map((c) => c.payload["message_thread_id"]), [9, undefined]);
      assert.match(fx.tg.lastText("-1003"), /FengSui/);
      assert.equal(fx.state.groupLink("-1003"), null);
      // Any other refusal is not a gone topic: no second try
      fx.tg.goneTopics.clear();
      fx.tg.failures.send = 403;
      await fx.message(-1003, "/help", { message_thread_id: 9, is_topic_message: true });
      assert.deepEqual(fx.tg.sends("-1003").map((c) => c.payload["message_thread_id"]), [9, undefined, 9]);
    } finally {
      await fx.cleanup();
    }
  });

  it("holds notifications for the wait a rate-limited poll was given, too", async () => {
    const fx = createBotFixture({ rateLimitPolls: 37 });
    try {
      await fx.bot.start();
      while (!fx.logs.some((line) => line.includes("poll error"))) await new Promise((r) => setTimeout(r, 2));
      await fx.bot.notifyAlert(alert("WAN_DOWN"));
      assert.equal(fx.tg.sends("1001").length, 0, "nothing sent inside the window Telegram named");
      assert.equal(fx.bot.pendingNotifications, 1);
      fx.advance(37_001);
      await fx.bot.flushOutbox();
      assert.equal(fx.bot.pendingNotifications, 0);
      assert.match(fx.tg.lastText("1001"), /WAN_DOWN/);
    } finally {
      await fx.cleanup();
    }
  });

  it("never delivers a queued notification to a chat that was unlinked while it waited", async () => {
    const fx = createBotFixture();
    try {
      fx.state.authorize("2003");
      fx.state.authorize("2004", undefined, "tok-phone");
      fx.state.authorize("2005");
      fx.tg.failures.send = "network";
      await fx.bot.notifyAlert(alert("WAN_DOWN"));
      assert.equal(fx.bot.pendingNotifications, 4);

      // The owner unlinks a chat and revokes a token while Telegram is unreachable
      assert.equal(fx.bot.unlinkChat("2003"), true);
      assert.equal(fx.bot.unlinkChatsLinkedBy("tok-phone"), 1);
      const tried = (chatId: string): number => fx.tg.sends(chatId).length;
      const before = { c2003: tried("2003"), c2004: tried("2004") };
      fx.tg.failures.send = undefined;
      await fx.bot.flushOutbox();
      assert.equal(fx.bot.pendingNotifications, 0);
      assert.equal(tried("2003"), before.c2003, "an unlinked chat gets nothing that was queued for it");
      assert.equal(tried("2004"), before.c2004, "nor does a chat whose token was revoked");
      assert.match(fx.tg.lastText("2005"), /WAN_DOWN/);
      assert.match(fx.tg.lastText("1001"), /WAN_DOWN/);

      // "Unlink all" drops what waits for the linked chats; a chat .env authorizes still gets its own
      fx.tg.failures.send = "network";
      await fx.bot.notifyAlert(alert("LOCK_ROLLED_BACK"));
      assert.equal(fx.bot.unlinkAllChats(), 1);
      const c2005 = tried("2005");
      fx.tg.failures.send = undefined;
      await fx.bot.flushOutbox();
      assert.equal(tried("2005"), c2005);
      assert.match(fx.tg.lastText("1001"), /LOCK_ROLLED_BACK/);
      assert.equal(fx.bot.pendingNotifications, 0);
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps the next queued notification when a new one pushes the oldest out while it is being sent", async () => {
    const fx = createBotFixture({ sendDelayMs: 20 });
    try {
      fx.tg.failures.send = "network";
      for (let i = 0; i < 50; i++) await fx.bot.notifyAlert(alert(`Q${i}`));
      assert.equal(fx.bot.pendingNotifications, 50, "a full queue");
      fx.tg.failures.send = undefined;
      const start = fx.tg.calls.length;
      const flushing = fx.bot.flushOutbox();
      // While the oldest is on its way, one more arrives and the full queue lets the oldest go
      await new Promise((resolve) => setTimeout(resolve, 5));
      await fx.bot.notifyAlert(alert("NEW"));
      await flushing;
      const sent = fx.tg.calls.slice(start).filter((c) => c.method === "sendMessage").map((c) => String(c.payload["text"]).split("\n")[0]);
      assert.ok(sent.includes("⚠️ <b>Q1</b>"), `the one behind the oldest was sent: ${sent.slice(0, 3).join(" | ")}`);
      assert.equal(sent.at(-1), "⚠️ <b>NEW</b>");
      assert.equal(fx.bot.pendingNotifications, 0);
    } finally {
      await fx.cleanup();
    }
  });

  it("carries a linked group's queued notifications over when it becomes a supergroup", async () => {
    const fx = createBotFixture();
    try {
      fx.state.authorize("-1003", { userId: "7001", threadId: null });
      fx.tg.failures.send = "network";
      await fx.bot.notifyAlert(alert("WHILE_OFFLINE"));
      assert.ok(fx.bot.pendingNotifications >= 1);
      fx.tg.failures.send = undefined;
      await fx.message(-1003, "", { migrate_to_chat_id: -100777 });
      await fx.bot.flushOutbox();
      assert.ok(fx.tg.sends("-100777").some((c) => String(c.payload["text"]).includes("WHILE_OFFLINE")), "delivered to the supergroup");
      assert.equal(fx.bot.pendingNotifications, 0);
    } finally {
      await fx.cleanup();
    }
  });

  it("drops what Telegram refuses for good, bounds the queue and forgets notifications older than a day", async () => {
    const fx = createBotFixture();
    try {
      fx.tg.failures.send = 403;
      await fx.bot.notifyAlert(alert("WAN_DOWN"));
      assert.equal(fx.bot.pendingNotifications, 0, "a blocked bot is not retried");
      assert.ok(fx.logs.some((l) => l.includes("notification to a chat failed")));

      fx.tg.failures.send = "network";
      for (let i = 0; i < 55; i++) await fx.bot.notifyAlert(alert(`A${i}`));
      assert.equal(fx.bot.pendingNotifications, 50, "the oldest go first when the queue is full");
      fx.tg.failures.send = 403;
      await fx.bot.flushOutbox();
      assert.equal(fx.bot.pendingNotifications, 0);
      assert.ok(fx.logs.some((l) => l.includes("queued notification dropped")));

      fx.tg.failures.send = "network";
      await fx.bot.notifyAlert(alert("OLD"));
      fx.advance(25 * 60 * 60_000);
      fx.tg.failures.send = undefined;
      const before = fx.tg.completedSends();
      await fx.bot.flushOutbox();
      assert.equal(fx.bot.pendingNotifications, 0);
      assert.equal(fx.tg.completedSends(), before, "a day-old alert is not news any more");
    } finally {
      await fx.cleanup();
    }
  });

  it("follows an unverified-firmware alert with a copyable review prompt for a coding agent", async () => {
    const fx = createBotFixture();
    try {
      fx.core.stateStore.update({
        latestTelemetry: {
          device: { deviceName: "H168-383", softwareVersion: "4.4.0.2(H1006SP2C00)", webUiVersion: "WEBUI 4.4.0.2(W2SP1C00)" },
        } as unknown as GlobalTelemetrySnapshot,
      });
      await fx.bot.notifyAlert(alert("FIRMWARE_UNVERIFIED"));
      const [card, prompt] = fx.tg.sends("1001").slice(-2).map((c) => String(c.payload["text"]));
      assert.match(card ?? "", /FIRMWARE_UNVERIFIED/);
      assert.match(prompt ?? "", /^🤖 Hand this prompt to Claude Code/);
      assert.match(prompt ?? "", /<pre>FengSui \(cpe-dash\) reports a router build it was never verified on: H168-383, firmware 4\.4\.0\.2\(H1006SP2C00\), WebUI WEBUI4\.4\.0\.2\(W2SP1C00\)/);
      assert.ok((prompt ?? "").endsWith("</pre>"));

      const before = fx.tg.sends("1001").length;
      await fx.bot.notifyAlert(alert("WAN_DOWN"));
      assert.equal(fx.tg.sends("1001").length, before + 1, "other alerts carry no prompt");
      fx.core.stateStore.update({ latestTelemetry: null });
      await fx.bot.notifyAlert(alert("FIRMWARE_UNVERIFIED"));
      assert.equal(fx.tg.sends("1001").length, before + 2, "no telemetry, nothing to describe");
    } finally {
      await fx.cleanup();
    }
  });

  it("puts a Got it button under the AI agent test's reminder, which reads it once", async () => {
    let waiting = true;
    const reads: string[] = [];
    const fx = createBotFixture({
      allowedChatIds: ["1001", "-1004"],
      acknowledgeAgentTest: () => {
        reads.push("read");
        const was = waiting;
        waiting = false;
        return was;
      },
    });
    try {
      await fx.bot.notifyAlert(alert("AGENT_TEST_STILL_ON"));
      assert.deepEqual(fx.tg.buttons(fx.tg.sends("1001").at(-1)), ["testok:1"]);
      assert.equal(fx.tg.buttons(fx.tg.sends("1001").at(-1)).length, 1);
      await fx.bot.notifyAlert(alert("WAN_DOWN"));
      assert.deepEqual(fx.tg.buttons(fx.tg.sends("1001").at(-1)), [], "other alerts have no button");

      await fx.callback(1001, "testok:1", 901);
      const answer = fx.tg.of("answerCallbackQuery").at(-1)?.payload;
      assert.match(String(answer?.["text"]), /^OK, no more reminders for this test/);
      assert.equal(answer?.["show_alert"], true);
      assert.deepEqual(fx.tg.of("editMessageReplyMarkup").at(-1)?.payload["message_id"], 901, "the button goes");
      await fx.callback(1001, "testok:1", 902);
      assert.match(String(fx.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /^No test reminder is waiting/);
      assert.equal(reads.length, 2);

      // A chat FengSui does not know reads nothing
      await fx.callback(5555, "testok:1");
      assert.equal(reads.length, 2);
    } finally {
      await fx.cleanup();
    }

    const plain = createBotFixture();
    try {
      await plain.bot.notifyAlert(alert("AGENT_TEST_STILL_ON"));
      assert.deepEqual(plain.tg.buttons(plain.tg.sends("1001").at(-1)), [], "no button without a test to read");
      await plain.callback(1001, "testok:1");
      assert.match(String(plain.tg.of("answerCallbackQuery").at(-1)?.payload["text"]), /^No test reminder is waiting/);
    } finally {
      await plain.cleanup();
    }
  });

  it("flushes the queue as soon as long-polling gets an answer again", async () => {
    const fx = createBotFixture();
    try {
      fx.tg.failures.send = "network";
      await fx.bot.notifyAlert(alert("WAN_DOWN"));
      await fx.bot.start();
      fx.tg.failures.send = undefined;
      for (let i = 0; i < 100 && fx.bot.pendingNotifications > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(fx.bot.pendingNotifications, 0);
      assert.match(fx.tg.lastText("1001"), /WAN_DOWN/);
    } finally {
      await fx.cleanup();
    }
  });
});

/** A bot on a daemon core of any brand, in private chat 1001, English; with that daemon's SMS where a test gives it. */
function cellularBot(core: FengSuiCore, locale: "en" | "zh-CN" = "en", sms: SmsService | null = null) {
  const dir = tempDir("fengsui-tg-cell-");
  const tg = createFakeTelegram();
  const api = new TelegramApi({ token: TOKEN, fetchImpl: tg.fetchImpl });
  const state = new TelegramStateStore({ filePath: path.join(dir, "telegram.json"), cipher: StorageCipher.fromSecret("bot_key") });
  const logs: string[] = [];
  const bot = new TelegramBot({ api, core, state, sms, authToken: "dashboard_api_token", allowedChatIds: ["1001"], defaultCountryCode: "+353", locale, log: (line) => logs.push(line) });
  let updateId = 0;
  const message = (text: string, extra: Partial<NonNullable<TelegramUpdate["message"]>> = {}) =>
    bot.handleUpdate({ update_id: ++updateId, message: { message_id: 500 + updateId, chat: { id: 1001, type: "private" }, text, ...extra } });
  const callback = (data: string, messageId = 777) =>
    bot.handleUpdate({ update_id: ++updateId, callback_query: { id: `cb${updateId}`, data, message: { message_id: messageId, chat: { id: 1001 } } } });
  /** The text and buttons of the card last sent or edited. */
  const card = (): { text: string; buttons: string[] } => {
    const last = tg.calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText").at(-1);
    return { text: String(last?.payload["text"] ?? ""), buttons: tg.buttons(last) };
  };
  const alerts = (): string[] => tg.of("answerCallbackQuery").filter((c) => c.payload["show_alert"] === true).map((c) => String(c.payload["text"] ?? ""));
  return {
    tg,
    logs,
    message,
    callback,
    card,
    alerts,
    close: async () => {
      await bot.stop();
      await state.flush();
      removeTempDir(dir);
    },
  };
}

describe("Telegram: cellular settings behind a confirm card", () => {
  it("switches the network mode on a ZTE router: the router's modes as buttons, a confirmation, one write, the token used once", async () => {
    const router = zteRouter({ sim: true, simSlot: "0" });
    const daemon = daemonOn("zte-goform", router.mock.fetchImpl, "http://192.168.0.1", ZTE_PASSWORD);
    const tg = cellularBot(daemon.core);
    try {
      await daemon.core.monitor.refreshTelemetry();
      await tg.message("/netmode");
      assert.match(tg.card().text, /Now: Automatic/);
      assert.ok(tg.card().buttons.includes("nm:lte"), "the router's own modes, not the one in use");
      assert.ok(!tg.card().buttons.includes("nm:auto"));
      const before = router.state.posts.length;
      await tg.callback("nm:lte");
      assert.match(tg.card().text, /Switch to "4G only"\?/);
      assert.equal(router.state.posts.length, before, "a pick writes nothing");
      const confirm = tg.card().buttons.find((data) => data.startsWith("nmok:")) ?? "nmok:missing";
      await tg.callback(confirm);
      assert.match(tg.card().text, /now "4G only"/);
      assert.deepEqual(daemon.audits.filter((a) => a.action === "set_network_mode").map((a) => [a.outcome, a.actor.channel]), [["applied", "telegram"]]);
      // The same button again: the token is spent, nothing is sent
      const writes = (): number => daemon.audits.filter((a) => a.action === "set_network_mode").length;
      const sent = router.state.posts.length;
      await tg.callback(confirm);
      assert.deepEqual(tg.alerts(), ["This card has expired; send the command again."]);
      assert.equal(router.state.posts.length, sent);
      // Cancelled: nothing written either (the /netmode read opens a session of its own)
      await tg.message("/netmode");
      await tg.callback("nm:wcdma");
      const token = (tg.card().buttons.find((data) => data.startsWith("opno:")) ?? "").slice("opno:".length);
      await tg.callback(`opno:${token}`);
      await tg.callback(`nmok:${token}`);
      assert.equal(writes(), 1, "a cancelled card's token is gone too");
    } finally {
      await tg.close();
      await daemon.cleanup();
    }
  });

  it("says the network mode changed only where it was read back, and in both languages what is known otherwise", async () => {
    for (const [locale, readback, said] of [
      ["en", "mismatch", /does not report "4G only"/],
      ["en", "unknown", /has not confirmed it yet/],
      ["zh-CN", "mismatch", /读回来的不是「仅 4G」/],
      ["zh-CN", "unknown", /还没核对到路由器已经改过来/],
    ] as const) {
      const router = zteRouter({ sim: true, simSlot: "0" });
      const daemon = daemonOn("zte-goform", router.mock.fetchImpl, "http://192.168.0.1", ZTE_PASSWORD);
      const tg = cellularBot(daemon.core, locale);
      try {
        await daemon.core.monitor.refreshTelemetry();
        let writes = 0;
        daemon.core.controls.setNetworkMode = async (mode) => {
          writes += 1;
          return { networkMode: mode, readback, cellular: null };
        };
        await tg.message("/netmode");
        await tg.callback("nm:lte");
        await tg.callback(tg.card().buttons.find((data) => data.startsWith("nmok:")) ?? "nmok:missing");
        assert.match(tg.card().text, said);
        assert.doesNotMatch(tg.card().text, /✅/);
        assert.equal(writes, 1, "sent once, whatever was read back");
      } finally {
        await tg.close();
        await daemon.cleanup();
      }
    }
  });

  it("sends a USSD code once after its confirmation and shows the operator's answer, never logging the code or the answer", async () => {
    const router = zteRouter({ sim: true, simSlot: "0", ussd: { text: "Balance: 5.00 EUR. 1 Top up", awaitsReply: true } });
    const daemon = daemonOn("zte-goform", router.mock.fetchImpl, "http://192.168.0.1", ZTE_PASSWORD);
    const tg = cellularBot(daemon.core);
    try {
      await daemon.core.monitor.refreshTelemetry();
      await tg.message("/ussd hello");
      assert.match(tg.card().text, /Usage: \/ussd/);
      await tg.message("/ussd *100#");
      assert.match(tg.card().text, /Send the USSD code <code>\*100#<\/code>\?/);
      const before = router.state.posts.length;
      const send = tg.card().buttons.find((data) => data.startsWith("ussdok:")) ?? "ussdok:missing";
      await tg.callback(send, 900);
      assert.match(tg.card().text, /The operator's answer[\s\S]*Balance: 5\.00 EUR\. 1 Top up/);
      assert.ok(tg.card().buttons.includes("ussdend:0"), "the operator awaits a reply: an End button");
      assert.equal(router.state.posts.filter((p) => p.goformId === "USSD_PROCESS").length - router.state.posts.slice(0, before).filter((p) => p.goformId === "USSD_PROCESS").length, 1, "sent once");
      // A reply to the answer is a code of its own, confirmed the same way
      await tg.message("1", { reply_to_message: { message_id: 900, chat: { id: 1001 } } } as Partial<NonNullable<TelegramUpdate["message"]>>);
      assert.match(tg.card().text, /Send the USSD code <code>1<\/code>\?/);
      for (const secret of ["*100#", "Balance"]) {
        assert.ok(!tg.logs.join("\n").includes(secret), `the bot's log has no ${secret}`);
        assert.ok(!daemon.trail().includes(secret), `no record of the daemon has ${secret}`);
      }
    } finally {
      await tg.close();
      await daemon.cleanup();
    }
  });

  it("says in whole that the connection is paused when a confirmed write meets a pause, and writes nothing", async () => {
    const router = zteRouter({ sim: true, simSlot: "0" });
    const daemon = daemonOn("zte-goform", router.mock.fetchImpl, "http://192.168.0.1", ZTE_PASSWORD);
    const tg = cellularBot(daemon.core);
    try {
      await daemon.core.monitor.refreshTelemetry();
      await tg.message("/netmode");
      await tg.callback("nm:lte");
      // The owner pauses the connection in the console before pressing the card's confirmation
      daemon.core.scheduler.pauseConnection(15);
      const before = router.mock.requests.length;
      await tg.callback(tg.card().buttons.find((data) => data.startsWith("nmok:")) ?? "nmok:missing");
      assert.match(tg.card().text, /The connection to the router is paused.*nothing was sent to the router.*Resume under FengSui settings → Router/s, "the whole sentence, not its first 180 characters");
      assert.equal(router.mock.requests.length, before, "nothing reached the router");
    } finally {
      await tg.close();
      await daemon.cleanup();
    }
  });

  it("gives any other refusal of the scheduler whole and in the chat's language, as REST and MCP give it", async () => {
    const router = zteRouter({ sim: true, simSlot: "0" });
    const daemon = daemonOn("zte-goform", router.mock.fetchImpl, "http://192.168.0.1", ZTE_PASSWORD);
    const tg = cellularBot(daemon.core, "zh-CN");
    try {
      await daemon.core.monitor.refreshTelemetry();
      const refusal = new DeviceNotIdentifiedError();
      // The write's own session found no model it could read: the scheduler refuses it before anything is written
      daemon.core.controls.setNetworkMode = async () => {
        throw refusal;
      };
      await tg.message("/netmode");
      await tg.callback("nm:lte");
      await tg.callback(tg.card().buttons.find((data) => data.startsWith("nmok:")) ?? "nmok:missing");
      assert.ok(tg.card().text.includes(refusal.messageZh), "the Chinese sentence in a Chinese chat");
      assert.ok(!tg.card().text.includes(refusal.messageEn.slice(0, 40)), "not the English one");
    } finally {
      await tg.close();
      await daemon.cleanup();
    }
  });

  it("switches airplane mode on an OpenWrt router, and says before it goes on that only the console can turn it off", async () => {
    const router = openwrtRouter();
    const daemon = daemonOn("openwrt", router.mock.fetchImpl, "http://192.168.1.1", OPENWRT_PASSWORD, "root");
    const tg = cellularBot(daemon.core);
    try {
      await daemon.core.monitor.refreshTelemetry();
      await tg.message("/airplane");
      assert.match(tg.card().text, /Now: off/);
      assert.deepEqual(tg.card().buttons, ["ap:1"]);
      await tg.callback("ap:1");
      assert.match(tg.card().text, /only FengSui's console can turn it off/);
      await tg.callback(tg.card().buttons.find((data) => data.startsWith("apok:")) ?? "apok:missing");
      assert.match(tg.card().text, /Sent the request to turn airplane mode on/);
      assert.ok(router.calls.some((c) => JSON.stringify(c.args).includes("AT+CFUN=4")), "the radio went off");
    } finally {
      await tg.close();
      await daemon.cleanup();
    }
  });

  it("says why on a router that cannot, and when its owner turned the write off, before any card", async () => {
    const fx = createBotFixture();
    try {
      await fx.core.monitor.refreshTelemetry();
      await fx.message(1001, "/airplane");
      assert.match(fx.tg.lastText("1001"), /Airplane mode: FengSui cannot do this on this router \(H168-383\)/);
      // The poll named the model, and nothing yet says whether the router has USSD: no card either
      await fx.message(1001, "/ussd *100#");
      assert.match(fx.tg.lastText("1001"), /USSD: FengSui has not finished identifying this router \(H168-383\)[\s\S]*Try again/);
      assert.equal(fx.tg.buttons(fx.tg.sends("1001").at(-1)).length, 0, "no card before the identification");
      // Identified, with no sign of it
      fx.scheduler.device.noteEvidence("H168-383", {}, null);
      await fx.message(1001, "/ussd *100#");
      assert.match(fx.tg.lastText("1001"), /USSD: FengSui cannot do this on this router/);
      assert.equal(fx.tg.buttons(fx.tg.sends("1001").at(-1)).length, 0, "no card to confirm");
    } finally {
      await fx.cleanup();
    }
    const router = zteRouter({ sim: true, simSlot: "0" });
    const daemon = daemonOn("zte-goform", router.mock.fetchImpl, "http://192.168.0.1", ZTE_PASSWORD);
    const tg = cellularBot(daemon.core);
    try {
      await daemon.core.monitor.refreshTelemetry();
      const model = daemon.core.scheduler.device.snapshot().model ?? "";
      await tg.message("/netmode");
      assert.ok(tg.card().buttons.includes("nm:lte"));
      daemon.core.scheduler.device.setDisabledWrites([{ model, feature: "networkMode" }]);
      await tg.callback("nm:lte");
      assert.match(tg.card().text, /Network mode: You turned this off under FengSui settings → Device/, "turned off after the choice was offered");
      assert.deepEqual(tg.card().buttons, []);
      await tg.message("/netmode");
      assert.match(tg.card().text, /Network mode: You turned this off under FengSui settings → Device/);
      assert.deepEqual(tg.card().buttons, []);
    } finally {
      await tg.close();
      await daemon.cleanup();
    }
  });
});
