import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApnChoice, ApnRestore } from "../src/cellular.ts";
import { CpeControlValidationError } from "../src/control-error.ts";
import type { WriteCheck } from "../src/device-access.ts";
import { bindWriteGate } from "../src/drivers/write-forms.ts";
import { DeviceReadOnlyError, DeviceWriteDisabledError } from "../src/scheduler.ts";
import { CpeApiError } from "../src/session-errors.ts";
import { cellularOf, daemonOn, newCheck, noWait } from "./helpers/driver-daemon.ts";
import { APN_PAGE, Nros2 } from "./helpers/nradio-nros2.ts";
import { NRADIO_PASSWORD, NRADIO_URL, NradioPages, nradioRouter } from "./helpers/nradio-router.ts";

/** Access points on NRadio's NROS 2 web interface, as its public record describes them. Mock routers only. */

const WORK = { name: "work", auth: "2", apn: "example.apn", username: "placeholder_user", password: "placeholder_password", pdptype: "ip", custom_apn: "1" };
const TOKEN = "a8f5f167f44f4964e6c998dee827110c";
const NOTHING = { apn: null, ipType: null, auth: null, hasUsername: null };

function nros2(chosen = ""): Nros2 {
  const web = new Nros2();
  web.apns = [WORK, { ...WORK, name: "spare", custom_apn: "" }];
  web.apnChosen = chosen;
  return web;
}

const router = (web: Nros2) => nradioRouter({ pages: new NradioPages(), nros2: web });
const manual = (over: Partial<Extract<ApnChoice, { mode: "manual" }>> = {}): ApnChoice => ({ mode: "manual", apn: "internet", ipType: "ipv4v6", auth: "none", username: "", password: "", ...over });

async function set(web: Nros2, choice: ApnChoice, check: WriteCheck = newCheck()): Promise<WriteCheck> {
  await router(web).client.withSession((s) => cellularOf(s).setApn(choice, check, noWait));
  return check;
}

async function restore(web: Nros2, to: ApnRestore, check: WriteCheck = newCheck()): Promise<WriteCheck> {
  await router(web).client.withSession((s) => cellularOf(s).restoreApn(to, check, noWait));
  return check;
}

describe("NRadio access points (NROS 2)", () => {
  it("shows the profile the card in use takes, never its credentials, and how to get back to it", async () => {
    const shown = async (web: Nros2) => {
      const state = await router(web).client.withSession((s) => cellularOf(s).read());
      assert.doesNotMatch(JSON.stringify(state), /placeholder/);
      return [state?.apn, state?.apnRestore];
    };
    assert.deepEqual(await shown(nros2()), [{ mode: "auto", ...NOTHING }, { mode: "auto" }]);
    assert.deepEqual(await shown(nros2("work")), [{ mode: "manual", apn: "example.apn", ipType: "ipv4", auth: "chap", hasUsername: true }, { mode: "profile", id: "work" }]);
    // A profile that is switched off leaves the choice to the router
    assert.deepEqual(await shown(nros2("spare")), [{ mode: "auto", ...NOTHING }, { mode: "profile", id: "spare" }]);
    // The list cannot be read: what is chosen is known, not what it holds
    const { client, mock } = router(nros2("work"));
    const answer = mock.handler;
    mock.handler = (req) => (req.path === `${APN_PAGE}/list` ? { status: 500, text: "" } : answer(req));
    assert.deepEqual((await client.withSession((s) => cellularOf(s).read()))?.apn, { mode: null, ...NOTHING });
    // FengSui's own profile is written over by the next one
    const own = nros2("FengSui");
    own.apns?.push({ ...WORK, name: "FengSui" });
    assert.deepEqual((await shown(own))[1], null);
    // No such page: nothing is shown, and nothing is sent
    const none = new Nros2();
    assert.deepEqual(await shown(none), [undefined, undefined]);
    await assert.rejects(set(none, manual()), CpeControlValidationError);
  });

  it("writes one profile of its own, then has the card use it, and leaves the others as they are", async () => {
    const web = nros2("work");
    const check = await set(web, manual({ auth: "pap", username: "placeholder_user", password: "placeholder_password", ipType: "ipv4" }));
    assert.deepEqual(web.apnWrites, [
      { route: "save", fields: { modelname: "cpe", name: "FengSui", custom_apn: "1", auth: "1", apn: "internet", username: "placeholder_user", password: "placeholder_password", pdptype: "ip" } },
      { route: "save_sim", fields: { token: TOKEN, cpe_1_apn_cfg: "FengSui" } },
    ]);
    assert.deepEqual(check, { endpoints: [`nradio:${APN_PAGE}/save`, `nradio:${APN_PAGE}/save_sim`], readback: "match", reason: null });
    assert.deepEqual(web.apns?.slice(0, 2), nros2().apns);
    // In use already: saving it is all it takes
    web.apnWrites.length = 0;
    assert.equal((await set(web, manual({ apn: "example.apn" }))).readback, "match");
    assert.deepEqual(web.apnWrites.map(({ route, fields }) => [route, fields["auth"], fields["pdptype"], fields["username"]]), [["save", "0", "ipv4v6", ""]]);
  });

  it("goes back to the router's own choice, or to the profile from before, by naming it", async () => {
    const web = nros2("FengSui");
    web.apns?.push({ ...WORK, name: "FengSui" });
    assert.equal((await restore(web, { mode: "profile", id: "work" })).readback, "match");
    assert.equal((await set(web, { mode: "auto" })).readback, "match");
    assert.deepEqual(web.apnWrites, [{ route: "save_sim", fields: { token: TOKEN, cpe_1_apn_cfg: "work" } }, { route: "save_sim", fields: { token: TOKEN, cpe_1_apn_cfg: "" } }]);
    // Automatic already: nothing to send
    await restore(web, { mode: "auto" });
    assert.equal(web.apnWrites.length, 2);
    // Gone, FengSui's own, or of a kind this router does not have
    for (const to of [{ mode: "profile", id: "gone" }, { mode: "profile", id: "FengSui" }, { mode: "context", apn: "internet", ipType: "ipv4" }] as const) await assert.rejects(restore(web, to), CpeControlValidationError);
    assert.equal(web.apnWrites.length, 2);
  });

  it("does not switch to a profile the router did not keep, and says when the card stays where it was", async () => {
    const forgets = nros2();
    forgets.apnForgets = true;
    await assert.rejects(set(forgets, manual()), (err: unknown) => err instanceof CpeApiError && err.code === "unsaved");
    assert.deepEqual(forgets.apnWrites.map(({ route }) => route), ["save"]);
    const stays = nros2();
    stays.apnStays = true;
    assert.equal((await set(stays, manual())).readback, "mismatch");
    assert.equal(stays.apnWrites.length, 2);
    // Switched off by its owner between the two requests: the card is left alone
    const off = nros2();
    const check = newCheck();
    bindWriteGate(check, () => {
      throw new Error("switched off");
    });
    await assert.rejects(set(off, manual(), check), /switched off/);
    assert.deepEqual([off.apnWrites.length, off.apnChosen], [1, ""]);
  });

  it("reports a router that refuses without a word of what was typed, and reads back where the answer was lost", async () => {
    const secret = manual({ apn: "example.apn", auth: "chap", username: "placeholder_user", password: "placeholder_password" });
    for (const [reply, code] of [[{ status: 403, text: "" }, "http403"], [{ json: { result: { code: -1 } } }, "-1"]] as const) {
      const { client, mock } = router(nros2());
      const answer = mock.handler;
      mock.handler = (req) => (req.path === `${APN_PAGE}/save` ? reply : answer(req));
      await assert.rejects(client.withSession((s) => cellularOf(s).setApn(secret, newCheck(), noWait)), (err: unknown) => err instanceof CpeApiError && err.code === code && !/placeholder|example/.test(err.message));
    }
    const web = nros2();
    const { client, mock } = router(web);
    const answer = mock.handler;
    mock.handler = async (req) => {
      const reply = await answer(req);
      if (req.path === `${APN_PAGE}/save_sim`) throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
      return reply;
    };
    const check = newCheck();
    await client.withSession((s) => cellularOf(s).setApn(secret, check, noWait));
    assert.deepEqual([check.readback, web.apnWrites.length], ["match", 2]);
    // Longer than the router's page takes
    await assert.rejects(set(nros2(), manual({ apn: "a".repeat(33) })), (err: unknown) => err instanceof CpeControlValidationError && !err.message.includes("aaa"));
  });

  it("through the daemon: hands self-healing the profile from before, keeps the credentials out of every record, and is refused before any session once switched off, or on the first generation", async () => {
    const web = nros2("work");
    const { mock } = router(web);
    const fx = daemonOn("nradio", mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    try {
      await fx.core.controls.setApn({ mode: "manual", apn: "internet", ipType: "ipv4", auth: "chap", username: "typed_user", password: "typed_secret" }, { confirm: true });
      assert.deepEqual(fx.linkChanges.at(-1)?.change, { kind: "apn", previous: { mode: "profile", id: "work" } });
      const { device } = fx.core.scheduler;
      assert.doesNotMatch(JSON.stringify([fx.audits, fx.applied, fx.linkChanges, fx.trail(), fx.core.scheduler.genericWrites]), /typed_|placeholder/);
      assert.equal(device.writeState("apn"), "enabled");
      device.setDisabledWrites([{ model: device.current?.model ?? "", feature: "apn" }]);
      const before = mock.requests.length;
      await assert.rejects(fx.core.controls.setApn({ mode: "auto" }, { confirm: true }), DeviceWriteDisabledError);
      assert.deepEqual([mock.requests.length, web.apnWrites.length], [before, 2]);
    } finally {
      await fx.cleanup();
    }
    const first = nradioRouter({ pages: new NradioPages() });
    const old = daemonOn("nradio", first.mock.fetchImpl, NRADIO_URL, NRADIO_PASSWORD, "root");
    try {
      await assert.rejects(old.core.controls.setApn({ mode: "auto" }, { confirm: true }), DeviceReadOnlyError);
      assert.ok(!first.mock.requests.some((req) => req.path.startsWith(APN_PAGE)));
    } finally {
      await old.cleanup();
    }
  });
});
