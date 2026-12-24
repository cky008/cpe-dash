import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { SectionUnavailableError } from "../src/cpe-domain.ts";
import type { DriverSmsSendOptions } from "../src/drivers/types.ts";
import { FengSuiMcpServer } from "../src/mcp-server.ts";
import { familyImplements } from "../src/router-family.ts";
import { DeviceWriteDisabledError } from "../src/scheduler.ts";
import { SmsMcpTools } from "../src/sms/mcp-tools.ts";
import type { SmsServiceOptions } from "../src/sms/service.ts";
import { SseEventBus } from "../src/sse-bus.ts";
import { isNros2, parseNradioOverview } from "../src/drivers/nradio.ts";
import { parseNradioSms, parseNradioUnread } from "../src/drivers/nradio-sms.ts";
import { CpeApiError } from "../src/session-errors.ts";
import { asSent } from "./helpers/confirm.ts";
import { newCheck } from "./helpers/driver-daemon.ts";
import { testHttpServer } from "./helpers/http-server.ts";
import type { LanRouterMock } from "./helpers/lan-router.ts";
import { Nros2, SMS, type StoredNradioSms, statusPage } from "./helpers/nradio-nros2.ts";
import { NRADIO_PASSWORD, NRADIO_URL, NradioPages, nradioRouter } from "./helpers/nradio-router.ts";
import { createBrandSmsFixture, deleteOf, sendOf, smsOf } from "./helpers/sms-brand-fixture.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

/**
 * SMS on NRadio's NROS 2 (`nradio/cellular/sms/*`). Mock routers only; reserved test numbers,
 * invented senders.
 */

const FRIEND = "+353830000001";
const seconds = (text: string): number => Math.floor(new Date(text).getTime() / 1000);

function inbox(): StoredNradioSms[] {
  return [
    // Off the list of new messages without its `stat` having moved
    { index: 0, contact: "DemoBank", at: seconds("2026-11-09T08:00:00"), text: "Your code is 482913" },
    // Listed out of order, as the parts arrived
    { index: 4, contact: FRIEND, at: seconds("2026-11-10T18:00:05"), text: "七点", fresh: true, multi: { id: 7, part: 2 } },
    { index: 3, contact: FRIEND, at: seconds("2026-11-10T18:00:00"), text: "晚上", fresh: true, multi: { id: 7, part: 1 } },
    { index: 5, contact: FRIEND, at: seconds("2026-11-10T18:05:00"), text: "ok", sent: true, done: true },
  ];
}

function nros2(sms: StoredNradioSms[] | null = inbox()): Nros2 {
  const web = new Nros2();
  web.sms = sms;
  return web;
}

const router = (web: Nros2): ReturnType<typeof nradioRouter> => nradioRouter({ pages: new NradioPages(), nros2: web, bridge: false });

function fixtureOn(web: Nros2, service: Partial<SmsServiceOptions> = {}) {
  const { mock } = router(web);
  return { mock, ...createBrandSmsFixture({ family: "nradio", cpeUrl: NRADIO_URL, username: "root", password: NRADIO_PASSWORD, fetchImpl: mock.fetchImpl, service }) };
}

/** No request went to the endpoint that deletes, whatever it carried, and none was turned away there. */
function nothingDeleted(mock: LanRouterMock, web: Nros2): void {
  assert.deepEqual(mock.requests.filter((req) => req.path === `${SMS}/del`).map((req) => req.body), []);
  assert.deepEqual(web.smsWrites, []);
}

const TOKEN = "nradio_sms_test_token";
type Json = Record<string, unknown>;

/** The daemon's HTTP server on a fixture: a signed-in console, a token's REST call and an agent's tool. */
async function served(fx: ReturnType<typeof fixtureOn>) {
  const dir = tempDir("fengsui-nradio-http-");
  const config = loadConfig({
    envPath: path.join(dir, "none.env"),
    ignoreProcessEnv: true,
    overrides: { CPE_URL: NRADIO_URL, CPE_PASSWORD: NRADIO_PASSWORD, API_TOKEN: TOKEN, WEB_HOST: "127.0.0.1", WEB_PORT: "0", ALLOWED_HOSTS: "127.0.0.1", STATE_FILE: path.join(dir, "state.json"), STATIC_DIR: path.join(dir, "no-static") },
  });
  const sseBus = new SseEventBus({ heartbeatMs: 2000 });
  const tools = new SmsMcpTools({ sms: fx.service, sendPolicy: "known", sendLimitPerHour: 10 });
  const server = testHttpServer({ config, core: fx.core, sseBus, mcpServer: new FengSuiMcpServer({ core: fx.core, toolProviders: [tools] }), sms: fx.service });
  const { host, port } = await server.listen();
  const base = `http://${host}:${port}`;
  const call = async (method: string, route: string, headers: Record<string, string>, body?: Json): Promise<Json> => {
    const res = await fetch(`${base}${route}`, { method, headers: { "Content-Type": "application/json", ...headers }, ...(body && { body: JSON.stringify(asSent(method, route, body)) }) });
    return { ...((await res.json()) as Json), status: res.status, cookie: res.headers.get("set-cookie") };
  };
  const page = { "X-Requested-With": "XMLHttpRequest", Origin: base };
  const login = await call("POST", "/api/auth/login", page, { password: TOKEN });
  const cookie = /fengsui_sid=[0-9a-f]{64}/.exec(String(login["cookie"]))?.[0] ?? "";
  const bearer = { Authorization: `Bearer ${TOKEN}` };
  return {
    console: (method: string, route: string, body?: Json) => call(method, route, { ...page, Cookie: cookie }, body),
    token: (route: string, body: Json) => call("POST", route, bearer, body),
    tool: async (name: string, args: Json): Promise<Json> => {
      const answer = await call("POST", "/mcp", { ...bearer, Accept: "application/json, text/event-stream" }, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { ...args, confirm: true } } });
      return (answer["result"] as { structuredContent: Json }).structuredContent;
    },
    close: async (): Promise<void> => {
      sseBus.stop();
      await server.close();
      removeTempDir(dir);
    },
  };
}

function sendOptions(): DriverSmsSendOptions & { accepted: number } {
  const options = {
    accepted: 0,
    statusTimeoutMs: 3000,
    sleep: async (): Promise<void> => undefined,
    onAccepted: (): void => {
      options.accepted += 1;
    },
  };
  return options;
}

describe("NRadio SMS (NROS 2)", () => {
  it("knows an NROS 2 router by the version on its status page, which carries no label of the first generation", async () => {
    assert.deepEqual(parseNradioOverview(statusPage("C2000 Pro", "NROS-2.2.5.0.1")), { model: "C2000 Pro", version: "NROS-2.2.5.0.1", token: "a8f5f167f44f4964e6c998dee827110c" });
    assert.deepEqual(["2.1.7.n0.c1", "NROS-2.2.5.0.1", "1.9.2.n6", "NROS-1.12.5", null].map(isNros2), [true, true, false, false, false]);
    assert.equal((await router(nros2()).client.withSession((s) => s.identify()))?.variant, undefined, "the family's own form");
    assert.equal((await nradioRouter().client.withSession((s) => s.identify()))?.variant, "nros1");
  });

  it("lists both directions with long messages joined, and takes as unread what the router counts as new", async () => {
    const { client, mock } = router(nros2());
    const messages = await client.withSession((s) => smsOf(s).list());
    assert.deepEqual(messages, [
      { index: 1, phone: "DemoBank", content: "Your code is 482913", date: "2026-11-09 08:00:00", smstat: "1", isUnread: false, direction: "in" },
      { index: 4, phone: FRIEND, content: "晚上七点", date: "2026-11-10 18:00:00", smstat: "0", isUnread: true, direction: "in" },
      { index: 6, phone: FRIEND, content: "ok", date: "2026-11-10 18:05:00", smstat: "3", isUnread: false, direction: "out" },
    ]);
    const asked = mock.requests.filter((req) => req.path.startsWith(SMS));
    assert.deepEqual(asked.map((req) => [req.method, req.path, req.body]), [
      ["POST", `${SMS}/list`, "channel=cpe"],
      ["POST", `${SMS}/list`, "channel=cpe&type=new"],
    ]);
    // Without that list, by what the messages say of themselves
    const answer = mock.handler;
    mock.handler = (req) => (req.body.includes("type=new") ? { status: 500, text: "" } : answer(req));
    assert.deepEqual((await client.withSession((s) => smsOf(s).list()))?.map((m) => m.isUnread), [true, true, false]);
  });

  it("reports no unread count, and carries the router's count of new messages so that one more starts a sync", async () => {
    const web = nros2();
    const { client, mock } = router(web);
    assert.deepEqual(await client.withSession((s) => smsOf(s).counters()), { localUnread: 0, localInbox: 0, localOutbox: 0, localDraft: 0, localMax: 0, newest: 1 });
    assert.equal(mock.requests.filter((req) => req.path === `${SMS}/list`).length, 0);
    // An answer that leaves the module out: the listing is counted, by one request
    web.iface = "cpe1";
    const counted = { localUnread: 0, localInbox: 2, localOutbox: 1, localDraft: 0, localMax: 0, newest: 6 };
    assert.deepEqual(await client.withSession((s) => smsOf(s).counters()), counted);
    assert.deepEqual(mock.requests.filter((req) => req.path === `${SMS}/list`).map((req) => req.body), ["channel=cpe"]);
    // The same after a sync's own listing
    assert.deepEqual(await client.withSession(async (s) => smsOf(s).counters(await smsOf(s).list())), counted);
    assert.deepEqual(parseNradioUnread([{ iface: "cpe", count: 2, max: 100, used: 40 }], "cpe"), { localUnread: 0, localInbox: 40, localOutbox: 0, localDraft: 0, localMax: 100, newest: 2 });
    assert.equal(parseNradioUnread([{ iface: "cpe" }], "cpe"), null);
  });

  it("reads a firmware without SMS as not offered and never as an empty inbox, and goes by `ready` alone as the page does", async () => {
    await assert.rejects(router(nros2(null)).client.withSession((s) => smsOf(s).list()), SectionUnavailableError);
    // `on` is the SIM card's IMS choice, 0 unless somebody set it: the messages are there all the same
    const plain = nros2();
    plain.on = "0";
    assert.equal((await router(plain).client.withSession((s) => smsOf(s).list()))?.length, 3);
    // The first generation is asked nothing, with the settings pages or without
    for (const first of [nradioRouter(), nradioRouter({ pages: new NradioPages() })]) {
      await assert.rejects(first.client.withSession((s) => smsOf(s).list()), SectionUnavailableError);
      assert.deepEqual(first.mock.requests.map((req) => req.path.split("/").at(-1)), ["luci", "overview", "logout"]);
    }
  });

  it("fails on a service that is not ready or a router that refuses, so that nothing looks deleted", async () => {
    const waiting = nros2();
    waiting.ready = 0;
    await assert.rejects(router(waiting).client.withSession((s) => smsOf(s).list()), (err: unknown) => err instanceof CpeApiError && err.code === "not-ready");
    const refusing = nros2();
    refusing.status.set(`${SMS}/list`, 500);
    await assert.rejects(router(refusing).client.withSession((s) => smsOf(s).list()), (err: unknown) => err instanceof CpeApiError && err.code === "http500" && !err.message.includes(FRIEND));
    assert.deepEqual(await router(nros2([])).client.withSession((s) => smsOf(s).list()), []);
  });

  it("keeps messages apart whose sender used one number twice, and skips what is no message", () => {
    const part = (index: number, id: number, n: number, content: string): Record<string, unknown> => ({ role: "0", index: String(index), timestamp: "2026/11/09 08:00:00\n", content, stat: "1", multi_sms_id: id, multi_sms_index: n });
    const segments = parseNradioSms({ smslist: [{}, { contact: "DemoBank", list: [part(1, 7, 1, "a"), part(2, 7, 2, "b"), part(3, 7, 1, "c"), { role: "0", content: "no index" }, "x"] }] });
    assert.deepEqual(segments.map((s) => [s.index, s.date, s.text, s.concat?.reference, s.concat?.sequence]), [
      [2, "2026-11-09 08:00:00", "a", 7, 1],
      [3, "2026-11-09 08:00:00", "b", 7, 2],
      [4, "2026-11-09 08:00:00", "c", 7 + 0x1_0000, 1],
    ]);
    assert.deepEqual(parseNradioSms({ smslist: {} }), []);
    assert.throws(() => parseNradioSms({}), /no message list/);
  });

  it("syncs into FengSui, which keeps the read state, and shows a router with SMS off as not offering it", async () => {
    const fx = fixtureOn(nros2());
    try {
      // The first poll tells which router it is; from then on the counts ride on it
      await fx.core.monitor.refreshTelemetry();
      const polled = await fx.core.monitor.refreshTelemetry();
      assert.deepEqual([polled?.sms?.localUnread, polled?.sms?.newest], [0, 1]);
      assert.equal(fx.core.scheduler.device.variant, null);
      await fx.service.sync("full");
      assert.equal(fx.service.getStatus().abilities?.markRead, "fengsui");
      assert.deepEqual(fx.service.getThread(FRIEND).messages.map((m) => [m.direction, m.content, m.isUnread]), [["in", "晚上七点", true], ["out", "ok", false]]);
      // The next poll counts the same way: nothing new to sync
      const again = await fx.core.monitor.refreshTelemetry();
      assert.deepEqual(again?.sms, polled?.sms);
      assert.equal(fx.core.scheduler.device.readState("sms").state, "available");
    } finally {
      await fx.cleanup();
    }
    const off = fixtureOn(nros2(null));
    try {
      await off.core.monitor.refreshTelemetry();
      assert.equal(await off.service.sync("full"), null);
      assert.equal(off.core.scheduler.device.readState("sms").state, "unavailable");
    } finally {
      await off.cleanup();
    }
  });

  it("sends the text as it is, once, and calls it sent when the router's list says so", async () => {
    const web = nros2([]);
    const { client, mock } = router(web);
    const [check, options] = [newCheck(), sendOptions()];
    assert.deepEqual(await client.withSession((s) => sendOf(s)(FRIEND, "七点 a+b & c", check, options)), { state: "sent", code: null });
    const sends = mock.requests.filter((req) => req.path === `${SMS}/send`);
    // UTF-8 and %20, as the router's page encodes it
    assert.deepEqual(sends.map((req) => [req.method, req.body, req.headers["content-type"]?.split(";")[0]]), [["POST", "msg=%E4%B8%83%E7%82%B9%20a%2Bb%20%26%20c&phone_num=%2B353830000001&channel=cpe", "application/x-www-form-urlencoded"]]);
    assert.equal(options.accepted, 1);
    assert.deepEqual(check.endpoints, [`nradio:${SMS}/send`]);
    // Every part of a long one
    assert.deepEqual(await client.withSession((s) => sendOf(s)(FRIEND, "七".repeat(150), newCheck(), sendOptions())), { state: "sent", code: null });
    assert.equal(web.smsWrites.length, 2);
  });

  it("leaves a message unconfirmed that the router took without saying it went out, and never sends it again", async () => {
    const quiet = nros2([]);
    quiet.goesOut = false;
    const options = sendOptions();
    assert.deepEqual(await router(quiet).client.withSession((s) => sendOf(s)(FRIEND, "hello", newCheck(), options)), { state: "unconfirmed", code: null });
    assert.deepEqual([quiet.smsWrites.length, options.accepted], [1, 1]);
    // One part of two went out, no word from its SMS service, no list of parts: all may have gone out
    for (const answer of [{ code: -1, item: [{ code: 0, index: "1" }, { code: -1, index: "2" }] }, { code: -1, item: [{ code: -1, index: "" }] }, { code: 0, item: [{}] }, { code: -1, item: [{}] }, {}]) {
      const web = nros2([]);
      web.sendAnswer = answer;
      const taken = sendOptions();
      assert.deepEqual(await router(web).client.withSession((s) => sendOf(s)(FRIEND, "hello", newCheck(), taken)), { state: "unconfirmed", code: null }, JSON.stringify(answer));
      assert.deepEqual([web.smsWrites.length, taken.accepted], [1, 1]);
    }
    // The answer is lost, or a page instead of one
    for (const lost of [() => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) })), () => ({ status: 502, text: "" }), () => ({ text: "<html></html>" })]) {
      const { client, mock } = router(nros2([]));
      const answer = mock.handler;
      mock.handler = (req) => (req.path === `${SMS}/send` ? lost() : answer(req));
      const taken = sendOptions();
      assert.deepEqual(await client.withSession((s) => sendOf(s)(FRIEND, "hello", newCheck(), taken)), { state: "unconfirmed", code: null });
      assert.deepEqual([mock.requests.filter((req) => req.path === `${SMS}/send`).length, taken.accepted], [1, 1]);
    }
  });

  it("fails a send the router refused, and one that never reached it", async () => {
    for (const [answer, code] of [[{ code: -4, item: [] }, "sms-4"], [{ code: -1, item: [] }, "sms-1"], [{ code: -4, item: [{ code: -4, index: "" }] }, "sms-4"], [{ code: -1, item: [{ code: -1, index: "7" }] }, "sms-1"]] as const) {
      const web = nros2([]);
      web.sendAnswer = answer;
      const options = sendOptions();
      assert.deepEqual(await router(web).client.withSession((s) => sendOf(s)(FRIEND, "hello", newCheck(), options)), { state: "failed", code });
      assert.deepEqual([web.smsWrites.length, options.accepted], [1, 0]);
    }
    const { client, mock } = router(nros2([]));
    const answer = mock.handler;
    for (const refused of [() => ({ status: 403, text: "" }), () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) }))]) {
      mock.handler = (req) => (req.path === `${SMS}/send` ? refused() : answer(req));
      const options = sendOptions();
      await assert.rejects(client.withSession((s) => sendOf(s)(FRIEND, "secret words", newCheck(), options)), (err: unknown) => err instanceof Error && !/secret|353830/.test(err.message));
      assert.equal(options.accepted, 0);
    }
  });

  it("opens no session for SMS on a first-generation router once it is known", async () => {
    const first = nradioRouter();
    const fx = createBrandSmsFixture({ family: "nradio", cpeUrl: NRADIO_URL, username: "root", password: NRADIO_PASSWORD, fetchImpl: first.mock.fetchImpl });
    try {
      // As when the daemon starts: the router says which generation it is
      await fx.core.monitor.identifyDevice();
      assert.equal(fx.core.scheduler.device.variant, "nros1");
      const asked = first.mock.requests.length;
      assert.equal(await fx.service.sync("full"), null);
      assert.equal(first.mock.requests.length, asked, "no login for a read this router does not have");
    } finally {
      await fx.cleanup();
    }
  });

  it("sends nothing where the SMS service is not ready, and sends with `on` at 0", async () => {
    const waiting = nros2([]);
    waiting.ready = 0;
    await assert.rejects(router(waiting).client.withSession((s) => sendOf(s)(FRIEND, "hello", newCheck(), sendOptions())));
    assert.deepEqual(waiting.smsWrites, []);
    const plain = nros2([]);
    plain.on = "0";
    await router(plain).client.withSession((s) => sendOf(s)(FRIEND, "hello", newCheck(), sendOptions()));
    assert.equal(plain.smsWrites.length, 1);
  });

  it("deletes every part of a message by its handles, and reads the list again", async () => {
    const web = nros2();
    const { client } = router(web);
    const check = newCheck();
    await client.withSession((s) => deleteOf(s)([4], check));
    assert.deepEqual(web.smsWrites, [{ route: "del", fields: { channel: "cpe", ids: "3,4" } }]);
    assert.deepEqual([check.readback, check.endpoints], ["match", [`nradio:${SMS}/del`]]);
    assert.deepEqual(web.sms?.map((sms) => sms.index), [0, 5]);
    // Gone already: nothing is sent, least of all an empty list
    await client.withSession((s) => deleteOf(s)([4], newCheck()));
    assert.equal(web.smsWrites.length, 1);
    // Told it is done, and still there
    web.keepsAll = true;
    const kept = newCheck();
    await client.withSession((s) => deleteOf(s)([1], kept));
    assert.equal(kept.readback, "mismatch");
    // Its handle belongs to another message by the time the list is read
    const reused = newCheck();
    const [bank] = web.sms ?? [];
    assert.ok(bank);
    const { client: other, mock } = router(web);
    const answer = mock.handler;
    mock.handler = async (req) => {
      const reply = await answer(req);
      if (req.path === `${SMS}/del`) Object.assign(bank, { contact: "Three", at: bank.at + 60 });
      return reply;
    };
    await other.withSession((s) => deleteOf(s)([1], reused));
    assert.equal(reused.readback, "match");
  });

  it("has no way to mark a message read: the router's own shares its endpoint with deleting", async () => {
    await router(nros2()).client.withSession(async (s) => assert.equal(smsOf(s).markRead, undefined));
  });

  it("opens a conversation and marks it read from the console, by REST and with the agents' tool, without a request to the router", async () => {
    const web = nros2();
    web.sms?.push({ index: 7, contact: "Three", at: seconds("2026-11-11T09:00:00"), text: "Welcome", fresh: true }, { index: 8, contact: FRIEND, at: seconds("2026-11-11T10:00:00"), text: "Here", fresh: true });
    const fx = fixtureOn(web);
    const daemon = await served(fx);
    try {
      await fx.core.monitor.refreshTelemetry();
      await fx.service.sync("full");
      const unread = (): string[] => fx.service.listThreads({ filter: "unread" }).map((thread) => thread.latestMessage.content).sort();
      assert.deepEqual(unread(), ["Here", "Welcome"]);
      const asked = fx.mock.requests.length;
      // The console: the conversation is fetched, then its button names the conversation
      const key = encodeURIComponent(FRIEND);
      assert.equal((await daemon.console("GET", `/api/sms/thread?key=${key}`)).status, 200);
      assert.deepEqual((await daemon.console("POST", "/api/sms/read", { threadKey: FRIEND }))["count"], 2);
      assert.deepEqual(unread(), ["Welcome"]);
      // A token, by message; then the agents' tool on what is left
      web.sms?.push({ index: 9, contact: "Three", at: seconds("2026-11-11T11:00:00"), text: "Top up", fresh: true });
      const [first] = fx.service.getThread("Three").messages;
      assert.equal((await daemon.token("/api/sms/read", { uids: [first?.uid] }))["count"], 1);
      assert.deepEqual(unread(), []);
      assert.equal(fx.mock.requests.length, asked, "not even a session");
      await fx.service.sync("full");
      assert.deepEqual(unread(), ["Top up"]);
      const before = fx.mock.requests.length;
      assert.equal((await daemon.tool("mark_sms_read", { threadKey: "Three" }))["count"], 1);
      assert.equal(fx.mock.requests.length, before);
      // Read here and still new on the router, sync after sync
      await fx.service.sync("full");
      await fx.core.monitor.refreshTelemetry();
      assert.deepEqual(unread(), []);
      assert.equal(fx.service.getStatus().unreadOnCpe, 0, "nothing left for the badge");
      assert.equal(fx.service.getStatus().syncPending, false);
      assert.deepEqual(web.sms?.filter((sms) => sms.fresh).map((sms) => sms.index), [4, 3, 7, 8, 9]);
      nothingDeleted(fx.mock, web);
      assert.deepEqual(fx.core.scheduler.genericWrites, []);
    } finally {
      await daemon.close();
      await fx.cleanup();
    }
  });

  it("notices a new message by the router's count, tells it once, and marks it read in FengSui alone where that is automatic", async () => {
    const web = nros2();
    const fx = fixtureOn(web, { autoMarkRead: true });
    try {
      await fx.core.monitor.refreshTelemetry();
      await fx.service.sync("full");
      web.sms?.push({ index: 7, contact: "Three", at: seconds("2026-11-11T09:00:00"), text: "Welcome", fresh: true });
      const polled = await fx.core.monitor.refreshTelemetry();
      assert.ok(polled?.sms);
      fx.service.observeCounters(polled.sms);
      assert.equal(fx.service.getStatus().syncInProgress, true, "the count moved");
      await fx.service.sync("full");
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual((fx.named("sms:new") as Array<{ content: string }>).map((m) => m.content), ["Welcome"]);
      assert.deepEqual(fx.named("sms:updated").map((event) => (event as { action: string }).action), ["read"]);
      assert.equal(fx.service.getThread("Three").messages[0]?.isUnread, false);
      await fx.service.sync("full");
      assert.equal(fx.service.getThread("Three").messages[0]?.isUnread, false);
      assert.equal(web.sms?.find((sms) => sms.index === 7)?.fresh, true);
      assert.equal(fx.named("sms:new").length, 1);
      nothingDeleted(fx.mock, web);
    } finally {
      await fx.cleanup();
    }
  });

  it("deletes a message from FengSui with one request that carries no `type`, read before or not", async () => {
    const web = nros2();
    const fx = fixtureOn(web);
    try {
      await fx.core.monitor.refreshTelemetry();
      await fx.service.sync("full");
      await fx.service.markRead({ threadKey: FRIEND });
      const target = fx.service.getThread(FRIEND).messages.find((m) => m.direction === "in");
      await fx.service.deleteMessages({ uids: [target?.uid ?? ""] });
      assert.deepEqual(fx.mock.requests.filter((req) => req.path === `${SMS}/del`).map((req) => [req.method, req.body]), [["POST", "channel=cpe&ids=3%2C4"]]);
      assert.deepEqual(web.sms?.map((sms) => sms.index), [0, 5]);
      assert.deepEqual(fx.core.scheduler.genericWrites.map((r) => [r.action, r.readback]), [["sms_delete", "match"]]);
    } finally {
      await fx.cleanup();
    }
  });

  it("reports a delete the router refused", async () => {
    const web = nros2();
    const { client, mock } = router(web);
    const answer = mock.handler;
    mock.handler = (req) => (req.path === `${SMS}/del` ? { json: { result: { code: -2 } } } : answer(req));
    await assert.rejects(client.withSession((s) => deleteOf(s)([1], newCheck())), (err: unknown) => err instanceof CpeApiError && err.code === "-2");
    assert.equal(web.sms?.length, 4);
  });

  it("offers sending and deleting as experimental writes on NROS 2, keeps the text out of its records, and refuses them before any session once their owner turned them off", async () => {
    const web = nros2();
    const fx = fixtureOn(web);
    try {
      await fx.core.monitor.refreshTelemetry();
      await fx.service.sync("full");
      assert.equal(fx.core.scheduler.device.writeState("smsWrite"), "enabled");
      assert.deepEqual(fx.service.getStatus().abilities, { send: true, delete: "message", markRead: "fengsui" });
      const sent = await fx.service.send({ phones: [FRIEND], content: "On my way", source: "web" });
      assert.equal(sent.result.timedOutWaitingStatus, false);
      web.goesOut = false;
      const quiet = await fx.service.send({ phones: [FRIEND], content: "Still coming", source: "web" });
      assert.equal(quiet.result.timedOutWaitingStatus, true);
      assert.equal(web.smsWrites.filter((write) => write.route === "send").length, 2);
      assert.doesNotMatch(JSON.stringify([fx.controls, fx.core.scheduler.genericWrites]), /On my way|Still coming|353830000001/);
      const model = fx.core.scheduler.device.current?.model ?? "";
      fx.core.scheduler.device.setDisabledWrites([{ model, feature: "smsWrite" }]);
      const before = fx.mock.requests.length;
      await assert.rejects(fx.service.send({ phones: [FRIEND], content: "no", source: "web" }), DeviceWriteDisabledError);
      assert.equal(fx.mock.requests.length, before);
      // The first generation has neither
      assert.equal(familyImplements("nradio", "smsWrite", "nros1"), false);
    } finally {
      await fx.cleanup();
    }
  });
});
