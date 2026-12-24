import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SectionUnavailableError } from "../src/cpe-domain.ts";
import type { DriverSmsSendOptions } from "../src/drivers/types.ts";
import { familyImplements } from "../src/router-family.ts";
import { DeviceWriteDisabledError } from "../src/scheduler.ts";
import { isNros2, parseNradioOverview } from "../src/drivers/nradio.ts";
import { parseNradioSms, parseNradioUnread } from "../src/drivers/nradio-sms.ts";
import { CpeApiError } from "../src/session-errors.ts";
import { newCheck } from "./helpers/driver-daemon.ts";
import { Nros2, SMS, type StoredNradioSms, statusPage } from "./helpers/nradio-nros2.ts";
import { NRADIO_PASSWORD, NRADIO_URL, NradioPages, nradioRouter } from "./helpers/nradio-router.ts";
import { createBrandSmsFixture, deleteOf, sendOf, smsOf, smsWritesOf } from "./helpers/sms-brand-fixture.ts";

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

function fixtureOn(web: Nros2) {
  const { mock } = router(web);
  return { mock, ...createBrandSmsFixture({ family: "nradio", cpeUrl: NRADIO_URL, username: "root", password: NRADIO_PASSWORD, fetchImpl: mock.fetchImpl }) };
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

  it("counts by the router's own unread count, for the module in use", async () => {
    const web = nros2();
    const { client, mock } = router(web);
    assert.deepEqual(await client.withSession((s) => smsOf(s).counters()), { localUnread: 1, localInbox: 0, localOutbox: 0, localDraft: 0, localMax: 0 });
    assert.equal(mock.requests.filter((req) => req.path === `${SMS}/list`).length, 0);
    // An answer that leaves the module out: the listing is counted
    web.iface = "cpe1";
    assert.deepEqual(await client.withSession((s) => smsOf(s).counters()), { localUnread: 1, localInbox: 2, localOutbox: 1, localDraft: 0, localMax: 0 });
    assert.deepEqual(parseNradioUnread([{ iface: "cpe", count: 2, max: 100, used: 40 }], "cpe"), { localUnread: 2, localInbox: 40, localOutbox: 0, localDraft: 0, localMax: 100 });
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

  it("syncs into FengSui, the router keeping the read state, and shows a router with SMS off as not offering it", async () => {
    const fx = fixtureOn(nros2());
    try {
      // The first poll tells which router it is; from then on the counts ride on it
      await fx.core.monitor.refreshTelemetry();
      const polled = await fx.core.monitor.refreshTelemetry();
      assert.equal(polled?.sms?.localUnread, 1);
      assert.equal(fx.core.scheduler.device.variant, null);
      await fx.service.sync("full");
      assert.equal(fx.service.getStatus().abilities?.markRead, "router");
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

  it("marks as read by taking a message off the router's list of new ones, which leaves it stored", async () => {
    const web = nros2();
    const { client } = router(web);
    const check = newCheck();
    await client.withSession((s) => smsWritesOf(s).markRead([1, 4], check));
    // Only what is on that list is named
    assert.deepEqual(web.smsWrites, [{ route: "del", fields: { channel: "cpe", ids: "3,4", type: "new" } }]);
    assert.equal(check.readback, "match");
    assert.equal(web.sms?.length, 4);
    assert.deepEqual((await client.withSession((s) => smsOf(s).list()))?.map((m) => m.isUnread), [false, false, false]);
    // Read already: nothing is sent
    await client.withSession((s) => smsWritesOf(s).markRead([4], newCheck()));
    assert.equal(web.smsWrites.length, 1);
  });

  it("reports a mark as read that did not take, or that deleted the message, and sends none without the list", async () => {
    const kept = nros2();
    kept.keepsAll = true;
    const deaf = nros2();
    deaf.knowsNew = false;
    for (const web of [kept, deaf]) {
      const check = newCheck();
      await router(web).client.withSession((s) => smsWritesOf(s).markRead([4], check));
      assert.equal(check.readback, "mismatch");
      assert.equal(web.smsWrites.length, 1);
    }
    const web = nros2();
    const { client, mock } = router(web);
    const answer = mock.handler;
    mock.handler = (req) => (req.path === `${SMS}/list` && req.body.includes("type=new") ? { status: 500, text: "" } : answer(req));
    await assert.rejects(client.withSession((s) => smsWritesOf(s).markRead([4], newCheck())), CpeApiError);
    assert.deepEqual(web.smsWrites, []);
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
      assert.deepEqual(fx.service.getStatus().abilities, { send: true, delete: "message", markRead: "router" });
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
