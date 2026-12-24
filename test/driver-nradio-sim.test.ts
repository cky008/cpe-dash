import assert from "node:assert/strict";
import { type TestContext, describe, it } from "node:test";
import type { SimSlotRef } from "../src/cellular.ts";
import { CpeControlValidationError } from "../src/control-error.ts";
import { LanHttp } from "../src/protocols/transport.ts";
import { DeviceReadOnlyError, DeviceWriteDisabledError } from "../src/scheduler.ts";
import { CpeApiError } from "../src/session-errors.ts";
import { cellularOf, daemonOn, newCheck } from "./helpers/driver-daemon.ts";
import { Nros2, SIM_PAGE, SWITCH_PAGE } from "./helpers/nradio-nros2.ts";
import { NRADIO_PASSWORD, NRADIO_URL, NradioPages, nradioRouter } from "./helpers/nradio-router.ts";

/**
 * The SIM switch of NRadio's NROS 2 web interface, in both forms on public record: the SIM page's own
 * request and the cellular settings' switch form. Mock routers only.
 */

const CARD: SimSlotRef = { kind: "physical", index: 1 };
const BUILT_IN: SimSlotRef = { kind: "embedded", index: 1 };

function nros2(simForm: Nros2["simForm"]): Nros2 {
  const web = new Nros2();
  web.simForm = simForm;
  return web;
}

const router = (web: Nros2) => nradioRouter({ pages: new NradioPages(), nros2: web });

/** The waits of a switch, counted and not waited. */
function waits(t: TestContext): number[] {
  const slept: number[] = [];
  t.mock.method(LanHttp.prototype, "sleep", (ms: number) => {
    slept.push(ms);
    return Promise.resolve();
  });
  return slept;
}

describe("NRadio SIM switch (NROS 2)", () => {
  it("lists the cards in the router's order and shows the one in use, from either page", async () => {
    for (const form of ["mode", "switch"] as const) {
      const web = nros2(form);
      web.simTypes = ["0", "4", "4"];
      web.simInUse = web.simSet.cur = "3";
      const state = await router(web).client.withSession((s) => cellularOf(s).read());
      assert.deepEqual([state?.simSlots, state?.simSlot], [[CARD, BUILT_IN, { kind: "embedded", index: 2 }], { kind: "embedded", index: 2 }], form);
      assert.equal(state?.networkMode, "auto", "beside the network mode");
    }
    // One card, or neither page: nothing to choose
    for (const change of [(web: Nros2) => (web.simTypes = ["0"]), (web: Nros2) => (web.simForm = null)]) {
      const web = nros2("mode");
      change(web);
      const { client } = router(web);
      assert.deepEqual((await client.withSession((s) => cellularOf(s).read()))?.simSlots, undefined);
      await assert.rejects(client.withSession((s) => cellularOf(s).setSimSlot?.(BUILT_IN, newCheck()) ?? Promise.resolve()), CpeControlValidationError);
      assert.deepEqual(web.simWrites, []);
    }
  });

  it("switches by the SIM page's own request where the page has it, and waits for the module to name the card", async (t) => {
    const slept = waits(t);
    const web = nros2("mode");
    const check = newCheck();
    await router(web).client.withSession((s) => cellularOf(s).setSimSlot?.(BUILT_IN, check) ?? Promise.resolve());
    assert.deepEqual(web.simWrites, [{ path: `${SIM_PAGE}/mode`, fields: { token: "a8f5f167f44f4964e6c998dee827110c", mode: "1", cpe_section: "cpe", sim_section: "sim", sim: "2" } }]);
    assert.deepEqual(check, { endpoints: [`nradio:${SIM_PAGE}/mode`], readback: "match", reason: null });
    assert.ok(slept.length > 0 && slept.every((ms) => ms === 3_000));
  });

  it("switches by the settings form where there is no such page, with only the fields that go with the card", async (t) => {
    waits(t);
    const web = nros2("switch");
    const { client } = router(web);
    const check = newCheck();
    await client.withSession((s) => cellularOf(s).setSimSlot?.(BUILT_IN, check) ?? Promise.resolve());
    const f = "cbid.cpecfg.config.";
    const head = { token: "a8f5f167f44f4964e6c998dee827110c", "cbi.submit": "1", "cbi.apply": "1", [`${f}dail_mode`]: "1" };
    assert.deepEqual(web.simWrites, [{ path: SWITCH_PAGE, fields: { ...head, [`${f}cur`]: "2", "cbi.cbe.cpecfg.config.threshold_enabled2": "1" } }]);
    assert.equal(check.readback, "match");
    // The first card's data monitoring is on: left out, the router would switch it off
    web.simDelay = 0;
    await client.withSession((s) => cellularOf(s).setSimSlot?.(CARD, newCheck()) ?? Promise.resolve());
    assert.deepEqual(web.simWrites[1]?.fields, { ...head, [`${f}cur`]: "1", "cbi.cbe.cpecfg.config.threshold_enabled1": "1", [`${f}threshold_enabled1`]: "1", [`${f}threshold_type1`]: "0", [`${f}threshold_date1`]: "9", [`${f}threshold_data1`]: "50" });
  });

  it("sends one switch whatever comes of it, and says what the router shows afterwards", async (t) => {
    const slept = waits(t);
    const slow = nros2("mode");
    slow.simDelay = null;
    const deaf = nros2("switch");
    deaf.simKeeps = true;
    for (const [web, verdict, reason] of [[slow, "unknown", "unclear_change"], [deaf, "mismatch", "no_change"]] as const) {
      slept.length = 0;
      const check = newCheck();
      await router(web).client.withSession((s) => cellularOf(s).setSimSlot?.(BUILT_IN, check) ?? Promise.resolve());
      assert.deepEqual([check.readback, check.reason, web.simWrites.length], [verdict, reason, 1]);
      // Well inside the 90 seconds a session may last
      assert.equal(slept.reduce((sum, ms) => sum + ms, 0), 45_000);
    }
    // The answer is lost while the connection restarts: the module still says which card it uses
    const web = nros2("mode");
    const { client, mock } = router(web);
    const answer = mock.handler;
    mock.handler = async (req) => {
      const reply = await answer(req);
      if (req.path === `${SIM_PAGE}/mode`) throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
      return reply;
    };
    const check = newCheck();
    await client.withSession((s) => cellularOf(s).setSimSlot?.(BUILT_IN, check) ?? Promise.resolve());
    assert.deepEqual([check.readback, web.simWrites.length], ["match", 1]);
  });

  it("reports a router that refuses, and sends nothing for a card it does not list", async () => {
    for (const [reply, code] of [[{ json: { result: { code: -1 } } }, "-1"], [{ status: 403, text: "" }, "http403"]] as const) {
      const web = nros2("mode");
      const { client, mock } = router(web);
      const answer = mock.handler;
      mock.handler = (req) => (req.path === `${SIM_PAGE}/mode` ? reply : answer(req));
      await assert.rejects(client.withSession((s) => cellularOf(s).setSimSlot?.(BUILT_IN, newCheck()) ?? Promise.resolve()), (err: unknown) => err instanceof CpeApiError && err.code === code);
    }
    const web = nros2("mode");
    await assert.rejects(router(web).client.withSession((s) => cellularOf(s).setSimSlot?.({ kind: "embedded", index: 2 }, newCheck()) ?? Promise.resolve()), CpeControlValidationError);
    assert.deepEqual(web.simWrites, []);
  });

  it("through the daemon: hands self-healing the card from before, and is refused before any session once switched off, or on the first generation", async (t) => {
    waits(t);
    const web = nros2("mode");
    const { mock } = router(web);
    const fx = daemonOn("nradio", mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    try {
      await fx.core.controls.setSimSlot(BUILT_IN, { confirm: true });
      assert.deepEqual(fx.linkChanges.at(-1)?.change, { kind: "sim_slot", previous: CARD });
      const { device } = fx.core.scheduler;
      assert.equal(device.writeState("simSlot"), "enabled");
      device.setDisabledWrites([{ model: device.current?.model ?? "", feature: "simSlot" }]);
      const before = mock.requests.length;
      await assert.rejects(fx.core.controls.setSimSlot(CARD, { confirm: true }), DeviceWriteDisabledError);
      assert.deepEqual([mock.requests.length, web.simWrites.length], [before, 1]);
    } finally {
      await fx.cleanup();
    }
    const first = nradioRouter({ pages: new NradioPages() });
    assert.equal((await first.client.withSession((s) => cellularOf(s).read()))?.simSlots, undefined);
    const old = daemonOn("nradio", first.mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    try {
      await assert.rejects(old.core.controls.setSimSlot(BUILT_IN, { confirm: true }), DeviceReadOnlyError);
      assert.equal(first.state.posts.length, 0);
      assert.ok(!first.mock.requests.some((req) => req.path.includes("/sim") || req.path.includes("/switch")));
    } finally {
      await old.cleanup();
    }
  });
});
