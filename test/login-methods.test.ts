import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { MIN_DATA_KEY_LENGTH, startupNotices } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { CpeLoginMethodError } from "../src/protocols/hilink/auth.ts";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { HuaweiCpeClient } from "../src/protocols/hilink/client.ts";
import { CpeApiError, CpeTransportError, LOGIN_UNCONFIRMED_CODE, LoginMethodError } from "../src/session-errors.ts";
import type { DeviceProbeResult } from "../src/device-profile.ts";
import { CircuitBreakerOpenError } from "../src/scheduler.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { MAX_XML_BYTES, getXmlTag } from "../src/protocols/hilink/xml.ts";
import { type CpeFamily, FAMILY_LOGINS, FAMILY_TOKEN_FLOWS, type FamilyLogin, type FamilyTokenFlow, blockNetwork, createCpeFamily } from "./helpers/cpe-family.ts";
import { type StrictFault, createStrictCpe } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";
import { mockConnection } from "./helpers/connection.ts";

/**
 * Phase 1 of multi-model support: the client logs in with SCRAM (with or without the ECC channel),
 * legacy SHA-256 or base64, over the webserver/token or SesTokInfo token flow, and decides how
 * BEFORE it sends any password. Every variant runs on the strict mock family; no network.
 */

const realFetch = globalThis.fetch;
/** The real fetch, kept before the suite blocks the network, for a server of this test on 127.0.0.1 only. */
const loopbackFetch: typeof fetch = async (input, init) => {
  assert.equal(new URL(String(input)).hostname, "127.0.0.1", "loopback only");
  return await realFetch(input, init);
};

const SCHEME: Readonly<Record<FamilyLogin, string>> = { scram: "scram", "scram-ecc": "scram", sha256: "sha256", base64: "base64" };
const FLOW: Readonly<Record<FamilyTokenFlow, string>> = { token: "webserver-token", sestokinfo: "sestokinfo" };
const SUBMIT_PATHS = ["/api/user/authentication_login", "/api/user/login"];

/** A client of the mock family; its Base64 routers are reached as with `CPE_ALLOW_PLAINTEXT_LOGIN=true`. */
function clientFor(cpe: { fetchImpl: typeof fetch; password: string }, password = cpe.password, allowPlainLogin = true): HuaweiCpeClient {
  return new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: password, fetchImpl: cpe.fetchImpl, requestTimeoutMs: 2000, allowPlainLogin });
}

/** Swap one answer of the mock (keeps its request log and rules for everything else). */
function answerWith(cpe: CpeFamily, p: string, body: () => string): typeof fetch {
  return async (input, init) => {
    if (new URL(String(input)).pathname !== p) return await cpe.fetchImpl(input, init);
    cpe.stats.requests.push({ path: p, method: init?.method ?? "GET" });
    return new Response(body(), { status: 200 });
  };
}

const submissions = (cpe: CpeFamily): number => SUBMIT_PATHS.reduce((n, p) => n + cpe.count(p, "POST"), 0);

/** A stored identification (what an earlier run found); tests swap the model. */
const unverifiedProbe: DeviceProbeResult = {
  identity: { model: "H122-373", marketingName: null, softwareVersion: "10.0.2.1", webUiVersion: null, passwordType: "4", loginScheme: "scram", ecc: false, tokenFlow: "webserver-token", detectedAtIso: "2026-11-02T10:00:00.000Z" },
  endpoints: [],
  lteBands: null,
  probedAtIso: "2026-11-02T10:00:00.000Z",
  origin: "startup",
  observations: [],
};

function coreFixture(
  cpe: { fetchImpl: typeof fetch; password: string },
  opts: { password?: string; deviceProbe?: DeviceProbeResult; allowLegacyLoginAfterScram?: boolean } = {}
) {
  const dir = tempDir("fengsui-login-");
  const stateStore = new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "login_key" });
  if (opts.deviceProbe) stateStore.update({ deviceProbe: opts.deviceProbe });
  const core = createFengSuiCore({
    connection: mockConnection({ password: opts.password ?? cpe.password, fetchImpl: cpe.fetchImpl }, { requestTimeoutMs: 2000, allowPlainLogin: true }),
    stateStore,
    timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }),
    pollIntervalMs: 600_000,
    neighborScanIntervalMs: 600_000,
    allowLegacyLoginAfterScram: opts.allowLegacyLoginAfterScram,
  });
  core.monitor.init();
  return {
    core,
    good: { url: "http://192.168.8.1", username: "admin", password: cpe.password },
    cleanup: async () => {
      await stopFengSuiCore(core);
      removeTempDir(dir);
    },
  };
}

describe("login methods and token flows (mock family)", () => {
  let restoreNetwork: () => void = () => undefined;
  before(() => {
    restoreNetwork = blockNetwork();
  });
  after(() => restoreNetwork());

  it("logs in with every method and token flow, reads, writes, logs out; a second session is refused meanwhile", async () => {
    for (const login of FAMILY_LOGINS) {
      for (const tokenFlow of FAMILY_TOKEN_FLOWS) {
        for (const rotateTokens of [true, false]) {
          const label = `${login} × ${tokenFlow}${rotateTokens ? "" : " (no token rotation)"}`;
          const cpe = createCpeFamily({ login, tokenFlow, rotateTokens });
          const client = clientFor(cpe);
          const other = clientFor(cpe);
          const outcome = await client.withSessionDetailed(async (session) => {
            const model = getXmlTag(await session.get("/api/device/information"), "DeviceName");
            await session.postXml("/api/net/reconnect", { reconnect_action: 1 });
            await session.postXml("/api/net/reconnect", { reconnect_action: 1 });
            const polite = await other.withSessionDetailed(async () => "never");
            const forced = await other.withSessionDetailed(async () => "never", { respectBrowserSession: false, retriesOnOccupied: 0 }).then(
              () => null,
              (err: unknown) => (err instanceof CpeApiError ? err.code : String(err))
            );
            return { model, facts: [session.loginScheme, session.tokenFlow, session.eccVerified], polite: polite.status, forced };
          });
          assert.equal(outcome.status, "ok", label);
          assert.deepEqual(outcome.status === "ok" ? outcome.value : null, {
            model: "H122-373",
            facts: [SCHEME[login], FLOW[tokenFlow], login === "scram-ecc"],
            polite: "yielded",
            forced: "108003",
          }, label);
          assert.deepEqual([cpe.stats.writes.length, cpe.stats.tokenRejections, cpe.stats.staleSessionRequests], [2, 0, 0], label);
          assert.deepEqual([cpe.stats.logins, cpe.stats.logouts, cpe.isSlotTaken(), cpe.stats.overlapLoginAttempts], [1, 1, false, 1], label);
          assert.equal(cpe.failedLogins(), 0, `${label}: the refused second session spent no attempt`);
        }
      }
    }
  });

  it("submits a wrong password exactly once with one method, then trips the breaker for every method", async () => {
    for (const login of FAMILY_LOGINS) {
      for (const tokenFlow of FAMILY_TOKEN_FLOWS) {
        const label = `${login} × ${tokenFlow}`;
        const cpe = createCpeFamily({ login, tokenFlow });
        const client = clientFor(cpe, "not the password");
        await assert.rejects(client.withSession(async () => "never"), (err: unknown) => err instanceof CpeApiError && err.code === "108006", label);
        const sent = cpe.stats.requests.length;
        await assert.rejects(client.withSession(async () => "never"), CpeApiError, label);
        assert.equal(cpe.stats.requests.length, sent, `${label}: the latched breaker sends nothing`);
        assert.deepEqual([cpe.stats.passwordSubmissions, submissions(cpe), cpe.failedLogins()], [1, 1, 1], `${label}: one submission`);
        const other = login === "sha256" || login === "base64" ? "/api/user/authentication_login" : "/api/user/login";
        assert.equal(cpe.count(other), 0, `${label}: no second method with the same password`);
        assert.deepEqual([client.getCircuitBreakerState().code, client.getCircuitBreakerState().remainCount], ["108006", 2], label);
        assert.equal(cpe.isSlotTaken(), false, label);
      }
    }
  });

  it("falls back to legacy SHA-256 only on a refused SCRAM probe, which costs no attempt", async () => {
    for (const scramProbe of ["100002", "100003", "not-a-challenge"] as const) {
      for (const probeRotatesToken of [false, true]) {
        for (const tokenFlow of FAMILY_TOKEN_FLOWS) {
          const label = `${scramProbe}${probeRotatesToken ? " + token" : ""} × ${tokenFlow}`;
          const cpe = createCpeFamily({ login: "sha256", tokenFlow, scramProbe, probeRotatesToken });
          assert.equal(await clientFor(cpe).withSession(async (session) => session.loginScheme), "sha256", label);
          assert.deepEqual([cpe.stats.scramProbes, cpe.stats.passwordSubmissions, cpe.failedLogins(), cpe.stats.tokenRejections], [1, 1, 0, 0], label);
          const tokenGets = cpe.count(tokenFlow === "token" ? "/api/webserver/token" : "/api/webserver/SesTokInfo");
          assert.equal(tokenGets, probeRotatesToken ? 1 : 2, `${label}: the hash uses the token in the probe's answer, else a fresh one`);

          const wrong = createCpeFamily({ login: "sha256", tokenFlow, scramProbe, probeRotatesToken });
          await assert.rejects(clientFor(wrong, "a wrong guess").withSession(async () => "never"), CpeApiError, label);
          assert.deepEqual([wrong.stats.scramProbes, wrong.stats.passwordSubmissions, wrong.failedLogins()], [1, 1, 1], label);
        }
      }
    }
  });

  it("falls back on a SCRAM probe answered with a redirect as on 100002, and only where 100002 would (R1-12)", async () => {
    // Appendix A.5: some models send an endpoint they lack to their start page; redirect: "error" makes that a failed fetch
    const redirectProbe = (cpe: CpeFamily): typeof fetch => async (input, init) => {
      if (new URL(String(input)).pathname !== "/api/user/challenge_login") return await cpe.fetchImpl(input, init);
      cpe.stats.requests.push({ path: "/api/user/challenge_login", method: init?.method ?? "GET" });
      throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    };
    for (const tokenFlow of FAMILY_TOKEN_FLOWS) {
      const cpe = createCpeFamily({ login: "sha256", tokenFlow });
      const client = clientFor({ fetchImpl: redirectProbe(cpe), password: cpe.password });
      assert.equal(await client.withSession(async (session) => session.loginScheme), "sha256", tokenFlow);
      assert.deepEqual([cpe.stats.passwordSubmissions, cpe.failedLogins(), client.getCircuitBreakerState().tripped], [1, 0, false], tokenFlow);
    }
    // No password_type to fall back on: nothing carrying the password goes out
    const unknown = createCpeFamily({ login: "base64", tokenFlow: "token", passwordType: null });
    const unknownClient = clientFor({ fetchImpl: redirectProbe(unknown), password: unknown.password });
    await assert.rejects(unknownClient.withSession(async () => "never"), (err: unknown) => err instanceof CpeLoginMethodError && err.probeCode === null && !err.scramKnown);
    assert.equal(unknown.stats.passwordSubmissions, 0);
    // A router that logged in with SCRAM before keeps to SCRAM
    const known = createCpeFamily({ login: "sha256", tokenFlow: "token" });
    const pinnedClient = clientFor({ fetchImpl: redirectProbe(known), password: known.password });
    pinnedClient.rememberLoginScheme("scram");
    await assert.rejects(pinnedClient.withSession(async () => "never"), (err: unknown) => err instanceof CpeLoginMethodError && err.scramKnown);
    assert.deepEqual([known.stats.passwordSubmissions, pinnedClient.getCircuitBreakerState().tripped], [0, false]);
  });

  it("never falls back on other probe answers, and sends no password for an unknown password_type", async () => {
    const html = createCpeFamily({ login: "sha256", tokenFlow: "token" });
    const htmlClient = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", allowPlainLogin: true, cpePassword: html.password, fetchImpl: answerWith(html, "/api/user/challenge_login", () => "<!DOCTYPE html><html><body>login</body></html>") });
    await assert.rejects(htmlClient.withSession(async () => "never"), /Invalid SCRAM challenge response/);
    assert.deepEqual([submissions(html), html.isSlotTaken(), htmlClient.getCircuitBreakerState().tripped], [0, false, false], "an HTML page is no router answer");

    const busy = createCpeFamily({ login: "sha256", tokenFlow: "token" });
    const busyClient = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", allowPlainLogin: true, cpePassword: busy.password, fetchImpl: answerWith(busy, "/api/user/challenge_login", () => "<error><code>108003</code></error>") });
    assert.equal(await busyClient.withSession(async () => "never"), null, "108003 on the probe yields, it does not fall back");
    assert.equal(submissions(busy), 0);

    const odd = createCpeFamily({ login: "sha256", tokenFlow: "token" });
    const oddClient = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", allowPlainLogin: true, cpePassword: odd.password, fetchImpl: answerWith(odd, "/api/user/challenge_login", () => "<error><code>108006</code></error>") });
    await assert.rejects(oddClient.withSession(async () => "never"), CpeApiError);
    assert.deepEqual([submissions(odd), oddClient.getCircuitBreakerState().code], [0, "108006"], "a login error on the probe latches without a submission");

    for (const passwordType of [null, "1", "9"]) {
      const cpe = createCpeFamily({ login: "base64", tokenFlow: "sestokinfo", passwordType });
      await assert.rejects(clientFor(cpe).withSession(async () => "never"), (err: unknown) => err instanceof CpeLoginMethodError && err.passwordType === passwordType && err.probeCode === "100002");
      assert.deepEqual([cpe.stats.scramProbes, cpe.stats.passwordSubmissions, cpe.isSlotTaken()], [1, 0, false], String(passwordType));
      const scram = createCpeFamily({ login: "scram", tokenFlow: "token", passwordType });
      assert.equal(await clientFor(scram).withSession(async (session) => session.loginScheme), "scram", `a SCRAM challenge that works settles it (${String(passwordType)})`);
    }
    const typeThree = createCpeFamily({ login: "base64", tokenFlow: "token", passwordType: "3" });
    assert.equal(await clientFor(typeThree).withSession(async (session) => session.loginScheme), "base64");
    assert.deepEqual([typeThree.stats.scramProbes, typeThree.stats.passwordSubmissions], [1, 1], "password_type 3 asks the SCRAM challenge first, then logs in with base64");
  });

  it("sends a Base64 password only with CPE_ALLOW_PLAINTEXT_LOGIN, and asks the SCRAM challenge first whatever password_type says", async () => {
    for (const passwordType of ["0", "3"]) {
      // Off (the default): the challenge is asked, refused, and nothing carrying the password follows
      const plain = createCpeFamily({ login: "base64", tokenFlow: "token", passwordType });
      const off = clientFor(plain, plain.password, false);
      await assert.rejects(off.withSession(async () => "never"), (err: unknown) => err instanceof CpeLoginMethodError && err.passwordType === passwordType && /CPE_ALLOW_PLAINTEXT_LOGIN=true/.test(err.message));
      assert.deepEqual([plain.stats.scramProbes, plain.stats.passwordSubmissions, plain.isSlotTaken(), off.getCircuitBreakerState().tripped], [1, 0, false, false], `password_type ${passwordType}`);
      // A SCRAM router that someone in the middle reports as password_type 0 / 3 still logs in with SCRAM
      const scram = createCpeFamily({ login: "scram", tokenFlow: "token", passwordType });
      const scramClient = clientFor(scram, scram.password, false);
      assert.equal(await scramClient.withSession(async (session) => session.loginScheme), "scram", `password_type ${passwordType} on a SCRAM router`);
      assert.equal(scram.stats.passwordSubmissions, 1);
      // A router that logged in with SHA-256 before gets no Base64, even where it is allowed
      const downgraded = createCpeFamily({ login: "base64", tokenFlow: "token", passwordType });
      const known = clientFor(downgraded);
      known.rememberLoginScheme("sha256");
      await assert.rejects(known.withSession(async () => "never"), (err: unknown) => err instanceof CpeLoginMethodError && /logged in with SHA-256 before and now asks for Base64/.test(err.message));
      assert.deepEqual([downgraded.stats.passwordSubmissions, known.knownLoginScheme], [0, "sha256"]);
    }
  });

  it("sends no SCRAM proof for a challenge of too few or too many rounds, or for a password SCRAM cannot take (audit 2.3, 2.4)", async () => {
    for (const iterations of ["1", "99", "1000001"]) {
      const cpe = createCpeFamily({ login: "scram", tokenFlow: "token" });
      const challenge = `<response><salt>${"ab".repeat(32)}</salt><iterations>${iterations}</iterations><servernonce>${"a".repeat(64)}${"b".repeat(32)}</servernonce><modeselected>1</modeselected></response>`;
      const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl: answerWith(cpe, "/api/user/challenge_login", () => challenge), requestTimeoutMs: 2000 });
      await assert.rejects(client.withSession(async () => "never"), /SCRAM iteration count/, iterations);
      assert.equal(cpe.stats.passwordSubmissions, 0, `${iterations} rounds: no proof went out`);
    }
    // A character beyond Latin-1 would be cut from the proof, and the router would count a wrong password
    const wide = createCpeFamily({ login: "scram", tokenFlow: "token", password: "placeholder\u20ac" });
    await assert.rejects(clientFor(wide).withSession(async () => "never"), (err: unknown) => err instanceof LoginMethodError && /Latin-1/.test(err.message) && /no password was sent/.test(err.message));
    assert.deepEqual([wide.stats.scramProbes, wide.stats.passwordSubmissions], [1, 0]);
    // Latin-1 itself, accents included, logs in as before
    const accented = createCpeFamily({ login: "scram", tokenFlow: "token", password: "caf\u00e9-placeholder" });
    assert.equal(await clientFor(accented).withSession(async () => "in"), "in");
  });

  it("never sends a legacy password to a router that logged in with SCRAM before (the H168-383 stays as it is)", async () => {
    let fault: StrictFault | undefined;
    const cpe = createStrictCpe({ fault: (p) => (p === "/api/user/challenge_login" ? fault : undefined) });
    const client = clientFor(cpe);
    assert.equal(client.knownLoginScheme, null);
    assert.equal(await client.withSession(async (session) => session.loginScheme), "scram");
    assert.equal(client.knownLoginScheme, "scram");
    const pinned = (code: string | null) => (err: unknown) => err instanceof CpeLoginMethodError && err.scramKnown && err.probeCode === code && /CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM/.test(err.message);
    fault = { cpeError: "100002" };
    await assert.rejects(client.withSession(async () => "never"), pinned("100002"));
    fault = { body: "<response>OK</response>" };
    await assert.rejects(client.withSession(async () => "never"), pinned(null));
    fault = { body: "<!DOCTYPE html><html><body>login</body></html>" };
    await assert.rejects(client.withSession(async () => "never"), /Invalid SCRAM challenge response/, "a page is no router answer, as before");
    assert.deepEqual([cpe.count("/api/user/login"), cpe.failedLogins(), client.getCircuitBreakerState().tripped], [0, 0, false]);

    // The pin survives a restart through the stored identification, and is seeded by a saved test
    fault = undefined;
    const first = coreFixture(cpe);
    let probe: DeviceProbeResult | null = null;
    try {
      probe = (await first.core.scheduler.testConnectionDetailed(first.good)).probe;
    } finally {
      await first.cleanup();
    }
    assert.ok(probe);
    const restarted = coreFixture(cpe, { deviceProbe: probe });
    try {
      assert.equal(restarted.core.scheduler.knownLogin.loginScheme, "scram", "read back from the stored identification");
      fault = { cpeError: "100003" };
      await assert.rejects(restarted.core.monitor.refreshTelemetry(), pinned("100003"));
      assert.equal(cpe.count("/api/user/login"), 0);
      // The router no longer lets FengSui in and only the owner can resolve it: shown as unreachable, so it alerts
      assert.deepEqual([restarted.core.scheduler.getStatus().mode, /CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM/.test(restarted.core.scheduler.getStatus().lastError ?? "")], ["cpe_unreachable", true]);
      fault = undefined;
      await restarted.core.scheduler.applyConnection({ url: "http://192.168.8.1", username: "admin", password: cpe.password }, { loginScheme: "sha256" });
      assert.equal(restarted.core.scheduler.knownLogin.loginScheme, "sha256", "a saved connection takes the scheme its test found");
    } finally {
      await restarted.cleanup();
    }
    const odd = coreFixture(cpe, { deviceProbe: { ...probe, identity: { ...probe.identity, loginScheme: "teleport" as never } } });
    assert.equal(odd.core.scheduler.knownLogin.loginScheme, null, "an unreadable stored scheme pins nothing");
    await odd.cleanup();
  });

  it("keeps the known login scheme apart from the identification: only a background login or a save changes it (R1-06, R1-13)", async () => {
    const dir = tempDir("fengsui-scheme-");
    const cpe = createStrictCpe();
    const start = (opts: { allowLegacyLoginAfterScram?: boolean } = {}) => {
      const stateStore = new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "scheme_key" });
      const core = createFengSuiCore({
        connection: mockConnection(cpe, { requestTimeoutMs: 2000 }),
        stateStore,
        timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }),
        pollIntervalMs: 600_000,
        neighborScanIntervalMs: 600_000,
        allowLegacyLoginAfterScram: opts.allowLegacyLoginAfterScram,
      });
      core.monitor.init();
      return { core, stateStore };
    };
    try {
      const first = start({ allowLegacyLoginAfterScram: true });
      assert.ok(await first.core.monitor.refreshTelemetry());
      assert.equal(first.stateStore.getState().knownLoginScheme, "scram", "a background login records how it logged in");
      assert.equal(first.stateStore.getState().eccSigned, true, "and that this router signs its encryption key");
      const probe = (await first.core.scheduler.testConnectionDetailed({ url: "http://192.168.8.1", username: "admin", password: cpe.password })).probe;
      assert.ok(probe);
      // With the flag on, a test of this address that is never saved may find another method (a replaced router)
      await first.core.monitor.recordDeviceProbe({ ...probe, identity: { ...probe.identity, loginScheme: "sha256" } });
      await stopFengSuiCore(first.core);

      const second = start();
      assert.equal(second.core.scheduler.knownLogin.loginScheme, "scram", "the unsaved test's method does not reach the live client after a restart");
      assert.equal(second.core.scheduler.knownLogin.eccSigned, true, "a restart keeps requiring the signature");
      await second.core.scheduler.applyConnection({ url: "http://192.168.8.1", username: "admin", password: cpe.password }, { loginScheme: "sha256" });
      assert.equal(second.stateStore.getState().knownLoginScheme, "sha256", "a saved connection takes the method its test found");
      assert.equal(second.stateStore.getState().eccSigned, false, "a saved connection starts over: the router may be another one");
      await stopFengSuiCore(second.core);

      // State written before the field existed: the stored identification still pins SCRAM
      const legacy = new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "scheme_key" });
      legacy.load();
      legacy.update({ knownLoginScheme: undefined as never, deviceProbe: probe });
      await legacy.flushAsync();
      const third = start();
      assert.equal(third.core.scheduler.knownLogin.loginScheme, "scram");
      await stopFengSuiCore(third.core);
    } finally {
      removeTempDir(dir);
    }
  });

  it("keeps what it learnt of the router's login with a new password, and forgets it with another brand", async () => {
    const cpe = createStrictCpe();
    const fx = coreFixture(cpe);
    try {
      assert.ok(await fx.core.monitor.refreshTelemetry());
      assert.deepEqual(fx.core.scheduler.knownLogin, { loginScheme: "scram", eccSigned: true });
      const sessions = fx.core.scheduler.getStatus().totalSessionsCompleted;
      await fx.core.scheduler.reloadCredentialsAndResetBreaker("another_password");
      assert.deepEqual(fx.core.scheduler.knownLogin, { loginScheme: "scram", eccSigned: true }, "the same router, another password: still never a legacy login");
      assert.equal(fx.core.scheduler.getStatus().totalSessionsCompleted, sessions, "and the same connection: its counters carry on");
      // Another brand is another router: its connection knows nothing of this one's login, and neither does the next HiLink one
      await fx.core.scheduler.reloadCredentialsAndResetBreaker(cpe.password, "admin", "zte-goform");
      assert.deepEqual(fx.core.scheduler.knownLogin, { loginScheme: null, eccSigned: false });
      await fx.core.scheduler.reloadCredentialsAndResetBreaker(cpe.password, "admin", "huawei");
      assert.deepEqual(fx.core.scheduler.knownLogin, { loginScheme: null, eccSigned: false }, "learnt again at its first login");
      assert.ok(await fx.core.monitor.refreshTelemetry());
      assert.deepEqual(fx.core.scheduler.knownLogin, { loginScheme: "scram", eccSigned: true });
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps every probe script on SCRAM: the probes are H168-383 tools whose clients start from nothing (R1-07)", async () => {
    // The pin alone keeps a new client off the legacy login when the H168-383 refuses a challenge
    const cpe = createStrictCpe({ fault: (p) => (p === "/api/user/challenge_login" ? { cpeError: "100003" } : undefined) });
    const fresh = clientFor(cpe);
    fresh.rememberLoginScheme("scram");
    await assert.rejects(fresh.withSession(async () => "never"), (err: unknown) => err instanceof CpeLoginMethodError && err.scramKnown);
    assert.deepEqual([cpe.count("/api/user/login"), cpe.failedLogins()], [0, 0]);

    const dir = path.join(import.meta.dirname, "..", "scripts");
    const probes = fs.readdirSync(dir).filter((name) => /^probe-.+\.ts$/.test(name));
    let clients = 0;
    for (const name of probes) {
      const source = fs.readFileSync(path.join(dir, name), "utf8");
      for (const match of source.matchAll(/const (\w+) = new HuaweiCpeClient\(/g)) {
        clients += 1;
        assert.ok(source.includes(`${match[1]}.rememberLoginScheme("scram");`), `${name}: ${match[1]} is not kept on SCRAM`);
      }
      assert.equal(source.match(/new HuaweiCpeClient\(/g)?.length ?? 0, [...source.matchAll(/const \w+ = new HuaweiCpeClient\(/g)].length, `${name}: every client is named, so its pin can be checked`);
      // A session logging in by itself takes no options: SCRAM only
      assert.deepEqual(source.match(/\.login\([^)]/g), null, `${name}: login() with options`);
    }
    assert.equal(clients, 11, "the probes' clients were all found");
  });

  it("keeps a router known to use SCRAM on SCRAM in a connection test too, unless CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM", async () => {
    let fault: StrictFault | undefined;
    const cpe = createStrictCpe({ fault: (p) => (p === "/api/user/challenge_login" ? fault : undefined) });
    const refusals: ReadonlyArray<[StrictFault, string | null]> = [
      [{ cpeError: "100002" }, "100002"],
      [{ cpeError: "100003" }, "100003"],
      [{ body: "<response>OK</response>" }, null],
    ];
    for (const allow of [false, true]) {
      const fx = coreFixture(cpe, { allowLegacyLoginAfterScram: allow });
      try {
        fault = undefined;
        assert.ok(await fx.core.monitor.refreshTelemetry());
        assert.equal(fx.core.scheduler.knownLogin.loginScheme, "scram");
        for (const [refusal, code] of refusals) {
          fault = refusal;
          const sent = cpe.count("/api/user/login");
          const result = await fx.core.scheduler.testConnection(fx.good);
          if (allow) {
            assert.equal(cpe.count("/api/user/login"), sent + 1, `the owner allowed the test to look for another login method (${String(code)})`);
            continue;
          }
          assert.deepEqual(result.ok ? null : [result.reason, result.code], ["scram_refused", code]);
          assert.match(result.ok ? "" : result.message, /no password was sent/);
          assert.equal(cpe.count("/api/user/login"), sent, `no legacy password from a test either (${String(code)})`);
        }
        // Without a refusal the test logs in with SCRAM as before, and the live client keeps its knowledge
        fault = undefined;
        const ok = await fx.core.scheduler.testConnection(fx.good);
        assert.deepEqual(ok.ok ? ok.loginScheme : ok.reason, "scram");
        assert.equal(fx.core.scheduler.knownLogin.loginScheme, "scram");
      } finally {
        await fx.cleanup();
      }
    }
    // A daemon that has not seen this router log in yet still finds out how it does
    const legacy = createCpeFamily({ login: "sha256", tokenFlow: "token" });
    const fresh = coreFixture(legacy);
    try {
      const result = await fresh.core.scheduler.testConnection(fresh.good);
      assert.deepEqual(result.ok ? result.loginScheme : result.reason, "sha256");
    } finally {
      await fresh.cleanup();
    }
  });

  it("reads CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM from .env (off by default) and reminds the owner while it is on", () => {
    const dir = tempDir("fengsui-login-cfg-");
    try {
      const file = path.join(dir, ".env");
      const cfg = (extra: string) => {
        fs.writeFileSync(file, `CPE_URL=http://192.168.8.1\nDATA_ENCRYPTION_KEY=login_key\nAPI_TOKEN=login_token\n${extra}`);
        return loadConfig({ envPath: file, ignoreProcessEnv: true });
      };
      assert.equal(cfg("").cpeAllowLegacyLoginAfterScram, false);
      assert.equal(cfg("CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM=true\n").cpeAllowLegacyLoginAfterScram, true);
      const keys = { cpePassword: "router_pw", apiToken: "login_token", dataEncryptionKey: "login_key_placeholder_0123456789ab" };
      assert.deepEqual(startupNotices({ ...keys, cpeAllowLegacyLoginAfterScram: false }), []);
      const on = startupNotices({ ...keys, cpeAllowLegacyLoginAfterScram: true });
      assert.equal(on.length, 1);
      assert.match(on[0] ?? "", /CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM=true[\s\S]*back to false/);
      // A short data key: a copy of data/ could be opened by guessing it (audit 5.1)
      const short = startupNotices({ ...keys, dataEncryptionKey: "1234" });
      assert.equal(short.length, 1);
      assert.match(short[0] ?? "", /shorter than 32 characters[\s\S]*openssl rand -hex 32[\s\S]*cpe-dash rekey/);
      assert.deepEqual(startupNotices({ ...keys, dataEncryptionKey: "k".repeat(MIN_DATA_KEY_LENGTH) }), [], "32 characters are enough");
      assert.equal(startupNotices({ ...keys, dataEncryptionKey: "router_pw" }).filter((n) => /shorter than/.test(n)).length, 0, "the CPE_PASSWORD notice says it already");
    } finally {
      removeTempDir(dir);
    }
  });

  it("reads CPE_ALLOW_PLAINTEXT_LOGIN from .env (off by default) and reminds the owner while it is on", () => {
    const dir = tempDir("fengsui-login-cfg-");
    try {
      const file = path.join(dir, ".env");
      const cfg = (extra: string) => {
        fs.writeFileSync(file, `CPE_URL=http://192.168.8.1\nDATA_ENCRYPTION_KEY=login_key\nAPI_TOKEN=login_token\n${extra}`);
        return loadConfig({ envPath: file, ignoreProcessEnv: true });
      };
      assert.equal(cfg("").cpeAllowPlaintextLogin, false);
      assert.equal(cfg("CPE_ALLOW_PLAINTEXT_LOGIN=true\n").cpeAllowPlaintextLogin, true);
      const keys = { cpePassword: "router_pw", apiToken: "login_token", dataEncryptionKey: "login_key_long_enough_for_no_notice" };
      assert.deepEqual(startupNotices({ ...keys, cpeAllowPlaintextLogin: false }), []);
      const on = startupNotices({ ...keys, cpeAllowPlaintextLogin: true });
      assert.equal(on.length, 1);
      assert.match(on[0] ?? "", /CPE_ALLOW_PLAINTEXT_LOGIN=true[\s\S]*network you trust/);
    } finally {
      removeTempDir(dir);
    }
  });

  it("tests a connection with each method: model, login method, token flow and encryption in the result", async () => {
    for (const login of FAMILY_LOGINS) {
      for (const tokenFlow of FAMILY_TOKEN_FLOWS) {
        const label = `${login} × ${tokenFlow}`;
        const cpe = createCpeFamily({ login, tokenFlow });
        const fx = coreFixture(cpe);
        try {
          const { result, probe } = await fx.core.scheduler.testConnectionDetailed(fx.good);
          assert.deepEqual(result.ok ? { ...result, holdMs: 0 } : result, {
            ok: true,
            holdMs: 0,
            model: "H122-373",
            firmware: "10.0.2.1(H195SP3C983)",
            loginScheme: SCHEME[login],
            tokenFlow: FLOW[tokenFlow],
            ecc: login === "scram-ecc",
          }, label);
          assert.deepEqual([probe?.identity.loginScheme, probe?.identity.tokenFlow, probe?.identity.ecc], [SCHEME[login], FLOW[tokenFlow], login === "scram-ecc"], label);
          assert.deepEqual([cpe.stats.passwordSubmissions, cpe.isSlotTaken()], [1, false], label);
        } finally {
          await fx.cleanup();
        }
      }
    }
    const unknown = createCpeFamily({ login: "base64", tokenFlow: "token", passwordType: null });
    const fx = coreFixture(unknown);
    try {
      const result = await fx.core.scheduler.testConnection(fx.good);
      assert.deepEqual(result.ok ? null : [result.reason, result.code], ["unsupported_login", "100002"]);
      assert.match(result.ok ? "" : result.message, /no password was sent/);
      assert.equal(unknown.stats.passwordSubmissions, 0);
    } finally {
      await fx.cleanup();
    }
  });

  it("asks for the last-attempt confirmation and honours lockstatus with every method", async () => {
    for (const login of FAMILY_LOGINS) {
      const tokenFlow: FamilyTokenFlow = login === "base64" || login === "scram" ? "sestokinfo" : "token";
      const cpe = createCpeFamily({ login, tokenFlow });
      const fx = coreFixture(cpe);
      try {
        const first = await fx.core.scheduler.testConnection({ ...fx.good, password: "typo" });
        const second = await fx.core.scheduler.testConnection({ ...fx.good, password: "typo again" });
        assert.deepEqual([first, second].map((r) => (r.ok ? null : [r.reason, r.remainCount])), [["wrong_password", 2], ["wrong_password", 1]], login);
        const guarded = await fx.core.scheduler.testConnection({ ...fx.good, password: "third guess" });
        assert.deepEqual(guarded.ok ? null : [guarded.reason, guarded.remainCount], ["last_attempt", 1], login);
        assert.equal(cpe.stats.passwordSubmissions, 2, `${login}: the last attempt is not spent without a confirmation`);
        const locked = await fx.core.scheduler.testConnection({ ...fx.good, password: "third guess" }, { lastAttempt: true });
        assert.deepEqual(locked.ok ? null : [locked.reason, locked.code, locked.waitTimeSec], ["locked", "108007", 600], login);
        assert.equal(cpe.isLocked(), true);

        // Locked: lockstatus=1 in state-login stops every method before it sends a password
        const sent = cpe.stats.passwordSubmissions;
        const again = await fx.core.scheduler.testConnection(fx.good, { lastAttempt: true });
        assert.deepEqual(again.ok ? null : again.reason, "locked", login);
        await assert.rejects(fx.core.monitor.refreshTelemetry(), CircuitBreakerOpenError);
        assert.equal(await fx.core.monitor.refreshTelemetry(), null, `${login}: latched, the poll is skipped`);
        assert.equal(cpe.stats.passwordSubmissions, sent, `${login}: no submission while locked`);
      } finally {
        await fx.cleanup();
      }
    }
  });

  it("latches on 115002 (the router wants its password changed) and names it", async () => {
    const cpe = createCpeFamily({ login: "base64", tokenFlow: "token" });
    const fetchImpl = answerWith(cpe, "/api/user/login", () => "<error><code>115002</code><message></message></error>");
    const fx = coreFixture({ fetchImpl, password: cpe.password });
    try {
      const result = await fx.core.scheduler.testConnection(fx.good);
      assert.deepEqual(result.ok ? null : [result.reason, result.code], ["password_change_required", "115002"]);
      await assert.rejects(fx.core.monitor.refreshTelemetry(), (err: unknown) => err instanceof CircuitBreakerOpenError && err.code === "115002");
      const sent = cpe.stats.requests.length;
      assert.equal(await fx.core.monitor.refreshTelemetry(), null);
      assert.equal(cpe.stats.requests.length, sent, "no automatic retry");
      assert.equal(new CpeApiError("115002").isPasswordChangeRequired, true);
    } finally {
      await fx.cleanup();
    }
  });

  it("latches on 115002 after a SCRAM proof as well, the H168-383's own login, and sends the password no more", async () => {
    // A legacy login latches any answer it cannot place, so only SCRAM shows that 115002 itself is fatal
    const h168: DeviceProbeResult = { ...unverifiedProbe, identity: { ...unverifiedProbe.identity, model: "H168-383", softwareVersion: "4.4.0.1(H1006SP19C00)" } };
    for (const deviceProbe of [undefined, h168]) {
      const label = deviceProbe ? "identified as the H168-383" : "not identified yet";
      const cpe = createCpeFamily({ login: "scram", tokenFlow: "token" });
      const fx = coreFixture({ fetchImpl: answerWith(cpe, "/api/user/authentication_login", () => "<error><code>115002</code><message></message></error>"), password: cpe.password }, { deviceProbe });
      try {
        await assert.rejects(fx.core.monitor.refreshTelemetry(), (err: unknown) => err instanceof CircuitBreakerOpenError && err.code === "115002", label);
        const sent = cpe.stats.requests.length;
        assert.equal(await fx.core.monitor.refreshTelemetry(), null, `${label}: latched, the poll is skipped`);
        assert.equal(cpe.stats.requests.length, sent, `${label}: no automatic retry`);
        assert.equal(cpe.count("/api/user/authentication_login", "POST"), 1, `${label}: the password went out once`);
        const result = await fx.core.scheduler.testConnection(fx.good);
        assert.deepEqual(result.ok ? null : [result.reason, result.code], ["password_change_required", "115002"], label);
      } finally {
        await fx.cleanup();
      }
    }
  });

  it("stops after an answer to a legacy password it cannot place, and retries only codes refused before the password check", async () => {
    for (const code of ["100001", "108008", "113018"]) {
      const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token" });
      const fx = coreFixture({ fetchImpl: answerWith(cpe, "/api/user/login", () => `<error><code>${code}</code><message></message></error>`), password: cpe.password });
      try {
        await assert.rejects(fx.core.monitor.refreshTelemetry(), (err: unknown) => err instanceof CircuitBreakerOpenError && err.code === code, code);
        const sent = cpe.stats.requests.length;
        assert.equal(await fx.core.monitor.refreshTelemetry(), null, code);
        assert.equal(cpe.stats.requests.length, sent, `${code}: no second submission`);
        assert.equal(cpe.count("/api/user/login"), 1);
        const result = await fx.core.scheduler.testConnection(fx.good);
        assert.deepEqual(result.ok ? null : [result.reason, result.code, result.remainCount], ["unconfirmed_login", code, null], `${code}: not called a wrong password`);
      } finally {
        await fx.cleanup();
      }
    }
    for (const code of ["125001", "125002", "100003", "108010"]) {
      const cpe = createCpeFamily({ login: "base64", tokenFlow: "token" });
      const fx = coreFixture({ fetchImpl: answerWith(cpe, "/api/user/login", () => `<error><code>${code}</code><message></message></error>`), password: cpe.password });
      try {
        await assert.rejects(fx.core.monitor.refreshTelemetry(), (err: unknown) => err instanceof CpeApiError && !(err instanceof CircuitBreakerOpenError), code);
        assert.equal(fx.core.scheduler.isCircuitTripped(), false, `${code} is refused before the password check`);
      } finally {
        await fx.cleanup();
      }
    }
    // SCRAM keeps the H168-383's verified handling: an odd code after the proof is no latch
    const strict = createStrictCpe({ fault: (p) => (p === "/api/user/authentication_login" ? { cpeError: "100001" } : undefined) });
    const scram = clientFor(strict);
    await assert.rejects(scram.withSession(async () => "never"), CpeApiError);
    assert.equal(scram.getCircuitBreakerState().tripped, false);
  });

  it("latches after a legacy answer that is neither OK nor an error code, and not when no password went out (R1-01)", async () => {
    const unplaceable: Readonly<Record<string, () => string>> = {
      "a response that is not OK": () => "<response>error</response>",
      "an HTML page": () => "<!DOCTYPE html><html><body>login</body></html>",
      "an empty body": () => "",
      "a cut-off wrong-password answer": () => "<error><code>1080",
      "an oversized body": () => `<response>${"x".repeat(MAX_XML_BYTES)}</response>`,
    };
    for (const [label, body] of Object.entries(unplaceable)) {
      for (const login of ["sha256", "base64"] as const) {
        const cpe = createCpeFamily({ login, tokenFlow: "token" });
        const fx = coreFixture({ fetchImpl: answerWith(cpe, "/api/user/login", body), password: cpe.password });
        try {
          // The router may have counted it as a wrong attempt: one submission, then nothing
          await assert.rejects(fx.core.monitor.refreshTelemetry(), (err: unknown) => err instanceof CircuitBreakerOpenError && err.code === LOGIN_UNCONFIRMED_CODE, `${label} × ${login}`);
          const sent = cpe.stats.requests.length;
          assert.equal(await fx.core.monitor.refreshTelemetry(), null, `${label} × ${login}`);
          assert.deepEqual([cpe.stats.requests.length, cpe.count("/api/user/login")], [sent, 1], `${label} × ${login}: no second submission`);
          const result = await fx.core.scheduler.testConnection(fx.good);
          assert.deepEqual(result.ok ? null : [result.reason, result.code], ["unconfirmed_login", null], `${label} × ${login}`);
        } finally {
          await fx.cleanup();
        }
      }
    }

    // The token for user/login could not be had, so no password went out: nothing to latch on
    const tokenless = createCpeFamily({ login: "base64", tokenFlow: "token" });
    const fx = coreFixture({ fetchImpl: answerWith(tokenless, "/api/webserver/token", () => "<error><code>100001</code><message></message></error>"), password: tokenless.password });
    try {
      await assert.rejects(fx.core.monitor.refreshTelemetry(), (err: unknown) => err instanceof CpeApiError && !(err instanceof CircuitBreakerOpenError));
      assert.deepEqual([tokenless.count("/api/user/login"), fx.core.scheduler.isCircuitTripped()], [0, false]);
    } finally {
      await fx.cleanup();
    }

    // No answer at all (the connection failed): like a SCRAM login, the next session may try again
    const lost = createCpeFamily({ login: "sha256", tokenFlow: "token" });
    const dropping: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname === "/api/user/login") throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
      return await lost.fetchImpl(input, init);
    };
    const client = clientFor({ fetchImpl: dropping, password: lost.password });
    await assert.rejects(client.withSession(async () => "never"), /\/api\/user\/login/);
    assert.equal(client.getCircuitBreakerState().tripped, false);
  });

  it("latches a SCRAM answer it cannot place on a router identified as an unverified model; the H168-383 keeps its handling (R1-04)", async () => {
    const odd: ReadonlyArray<[string, (cpe: CpeFamily) => typeof fetch]> = [
      ["unknown code", (cpe) => answerWith(cpe, "/api/user/authentication_login", () => "<error><code>100006</code></error>")],
      ["no server signature", (cpe) => answerWith(cpe, "/api/user/authentication_login", () => "<response></response>")],
      [
        "redirect",
        (cpe) => async (input, init) => {
          if (new URL(String(input)).pathname !== "/api/user/authentication_login") return await cpe.fetchImpl(input, init);
          cpe.stats.requests.push({ path: "/api/user/authentication_login", method: "POST" });
          throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
        },
      ],
    ];
    for (const [label, swap] of odd) {
      // Not identified, or identified as a verified model: as before, the next session may try again
      const plain = createCpeFamily({ login: "scram", tokenFlow: "token" });
      const plainClient = clientFor({ fetchImpl: swap(plain), password: plain.password });
      await assert.rejects(plainClient.withSession(async () => "never"));
      assert.equal(plainClient.getCircuitBreakerState().tripped, false, `${label}: not identified`);

      const cpe = createCpeFamily({ login: "scram", tokenFlow: "token" });
      const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", allowPlainLogin: true, cpePassword: cpe.password, fetchImpl: swap(cpe), requestTimeoutMs: 2000, unverifiedModel: () => true });
      await assert.rejects(client.withSession(async () => "never"), (err: unknown) => err instanceof CpeApiError && err.latchesBreaker, label);
      const breaker = client.getCircuitBreakerState();
      assert.deepEqual([breaker.tripped, breaker.code], [true, label === "unknown code" ? "100006" : LOGIN_UNCONFIRMED_CODE], label);
      const sent = cpe.stats.requests.length;
      await assert.rejects(client.withSession(async () => "never"), CpeApiError);
      assert.deepEqual([cpe.stats.requests.length, cpe.count("/api/user/authentication_login")], [sent, 1], `${label}: no second submission`);
    }
    // Codes that refuse before the password is checked still let the next session try
    const token = createCpeFamily({ login: "scram", tokenFlow: "token" });
    const tokenClient = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", allowPlainLogin: true, cpePassword: token.password, fetchImpl: answerWith(token, "/api/user/authentication_login", () => "<error><code>125002</code></error>"), requestTimeoutMs: 2000, unverifiedModel: () => true });
    await assert.rejects(tokenClient.withSession(async () => "never"), CpeApiError);
    assert.equal(tokenClient.getCircuitBreakerState().tripped, false);

    // The connection asks the write gate at each login: a stored identification naming another model applies from the first session
    const cpe = createCpeFamily({ login: "scram", tokenFlow: "token" });
    const fx = coreFixture({ fetchImpl: odd[0]?.[1](cpe) ?? cpe.fetchImpl, password: cpe.password }, { deviceProbe: { ...unverifiedProbe, identity: { ...unverifiedProbe.identity, model: "H122-373" } } });
    try {
      assert.equal(fx.core.scheduler.device.unverifiedModel, true);
      await assert.rejects(fx.core.monitor.refreshTelemetry(), CircuitBreakerOpenError);
      assert.equal(cpe.count("/api/user/authentication_login"), 1);
      // A connection test of it reports that an attempt may be gone, instead of a plain router error
      const result = await fx.core.scheduler.testConnection(fx.good, { lastAttempt: true });
      assert.deepEqual(result.ok ? null : [result.reason, result.code], ["unconfirmed_login", "100006"]);
    } finally {
      await fx.cleanup();
    }
    const h168 = createStrictCpe({ fault: (p) => (p === "/api/user/authentication_login" ? { body: "<response></response>" } : undefined) });
    const fy = coreFixture(h168, { deviceProbe: { ...unverifiedProbe, identity: { ...unverifiedProbe.identity, model: "H168-383" } } });
    try {
      assert.equal(fy.core.scheduler.device.unverifiedModel, false);
      await assert.rejects(fy.core.monitor.refreshTelemetry(), /server signature missing/);
      assert.equal(fy.core.scheduler.isCircuitTripped(), false, "the H168-383 keeps its verified handling");
    } finally {
      await fy.cleanup();
    }
  });

  it("latches after a legacy password answered with a redirect, which redirect: \"error\" turns into a failed request", async () => {
    // How Node's fetch reports a 3xx under redirect: "error" (every CPE request): the router has answered
    const redirectTo = (cpe: CpeFamily, p: string): typeof fetch => async (input, init) => {
      if (new URL(String(input)).pathname !== p) return await cpe.fetchImpl(input, init);
      cpe.stats.requests.push({ path: p, method: init?.method ?? "GET" });
      assert.equal(init?.redirect, "error");
      throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    };
    for (const login of ["sha256", "base64"] as const) {
      const cpe = createCpeFamily({ login, tokenFlow: "token" });
      const fx = coreFixture({ fetchImpl: redirectTo(cpe, "/api/user/login"), password: cpe.password });
      try {
        await assert.rejects(fx.core.monitor.refreshTelemetry(), (err: unknown) => err instanceof CircuitBreakerOpenError && err.code === LOGIN_UNCONFIRMED_CODE, login);
        const sent = cpe.stats.requests.length;
        assert.equal(await fx.core.monitor.refreshTelemetry(), null, login);
        assert.deepEqual([cpe.stats.requests.length, cpe.count("/api/user/login")], [sent, 1], `${login}: no second submission`);
        const result = await fx.core.scheduler.testConnection(fx.good);
        assert.deepEqual(result.ok ? null : [result.reason, result.code], ["unconfirmed_login", null], login);
      } finally {
        await fx.cleanup();
      }
    }

    // A redirect before the password went out (the token for user/login) is no answer to it
    const early = createCpeFamily({ login: "base64", tokenFlow: "token" });
    const client = clientFor({ fetchImpl: redirectTo(early, "/api/webserver/token"), password: early.password });
    await assert.rejects(client.withSession(async () => "never"), (err: unknown) => err instanceof CpeTransportError && err.redirected);
    assert.deepEqual([early.count("/api/user/login"), client.getCircuitBreakerState().tripped], [0, false]);
  });

  it("recognises a redirect the way this Node's fetch reports it, and only a redirect (loopback server)", async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(302, { Location: "/html/index.html" });
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const failure = (url: string): Promise<unknown> =>
      loopbackFetch(url, { method: "POST", body: "<request/>", redirect: "error" }).then(
        () => assert.fail("the request should fail"),
        (err: unknown) => err
      );
    try {
      assert.equal(new CpeTransportError("POST", "/api/user/login", await failure(`http://127.0.0.1:${port}/api/user/login`)).redirected, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // The port is closed now: a refused connection is no answer
    const refused = new CpeTransportError("POST", "/api/user/login", await failure(`http://127.0.0.1:${port}/api/user/login`));
    assert.deepEqual([refused.redirected, refused.causeCode], [false, "ECONNREFUSED"]);
  });

  it("needs the router to confirm a login (SCRAM server signature, legacy OK) and logs out one it did not", async () => {
    const cpe = createStrictCpe();
    const stripped: typeof fetch = async (input, init) => {
      const res = await cpe.fetchImpl(input, init);
      if (!String(input).endsWith("/api/user/authentication_login")) return res;
      const body = (await res.text()).replace(/<serversignature>[^<]*<\/serversignature>/, "");
      return new Response(body, { status: res.status, headers: res.headers });
    };
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", allowPlainLogin: true, cpePassword: cpe.password, fetchImpl: stripped });
    await assert.rejects(client.withSession(async () => "never"), /server signature missing/);
    assert.deepEqual([cpe.stats.logins, cpe.stats.logouts, cpe.isSlotTaken(), client.getCircuitBreakerState().tripped], [1, 1, false, false]);

    // A legacy login answer that is not OK may still have logged in, or may have been a wrong attempt: logged out and latched (R1-01)
    const legacy = createCpeFamily({ login: "base64", tokenFlow: "token" });
    const unsure = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", allowPlainLogin: true, cpePassword: legacy.password, fetchImpl: answerWith(legacy, "/api/user/login", () => "<response>maybe</response>") });
    await assert.rejects(unsure.withSession(async () => "never"), (err: unknown) => err instanceof CpeApiError && err.code === LOGIN_UNCONFIRMED_CODE && /neither OK nor an error code/.test(err.message));
    assert.deepEqual([legacy.count("/api/user/logout", "POST"), unsure.getCircuitBreakerState().tripped], [1, true]);
  });

  it("keeps legacy sessions off the encrypted channel and their cookie off SesInfo rewrites", async () => {
    const legacy = createCpeFamily({ login: "sha256", tokenFlow: "token" });
    await assert.rejects(
      clientFor(legacy).withSession((session) => session.postEncrypted("/api/sms/sms-list-contact", { pageindex: 1 }, 1)),
      /no encrypted channel/
    );
    assert.deepEqual([legacy.count("/api/webserver/publickey"), legacy.stats.writes.length, legacy.isSlotTaken()], [0, 0, false]);

    const ecc = createCpeFamily({ login: "scram-ecc", tokenFlow: "sestokinfo" });
    const echoed = await clientFor(ecc).withSession((session) => session.postEncrypted("/api/net/reconnect", { reconnect_action: 1 }, 1));
    assert.equal(echoed, "<response>OK</response>", "the verified ECC channel of a SCRAM login works");

    // After the login, every SesTokInfo answer names a different SessionID: it must not replace the cookie
    const ses = createCpeFamily({ login: "base64", tokenFlow: "sestokinfo", rotateTokens: false });
    let rewrites = 0;
    const rewriting: typeof fetch = async (input, init) => {
      const res = await ses.fetchImpl(input, init);
      if (!String(input).endsWith("/api/webserver/SesTokInfo") || !new Headers(init?.headers).get("cookie")) return res;
      rewrites += 1;
      return new Response((await res.text()).replace(/SessionID=[0-9a-f]+/, "SessionID=0000"), { status: res.status, headers: res.headers });
    };
    const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", allowPlainLogin: true, cpePassword: ses.password, fetchImpl: rewriting });
    await client.withSession(async (session) => {
      await session.postXml("/api/net/reconnect", { reconnect_action: 1 });
      await session.postXml("/api/net/reconnect", { reconnect_action: 1 });
    });
    assert.ok(rewrites >= 2, "tokens were fetched again after the login");
    assert.deepEqual([ses.stats.writes.length, ses.stats.staleSessionRequests, ses.stats.logouts], [2, 0, 1], "the session cookie stayed the router's");
  });
});
