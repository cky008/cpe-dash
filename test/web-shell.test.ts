import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "node:fs";
import path from "node:path";
import type { SmsStatusSnapshot } from "../src/api-contract.ts";
import { CONTROL_HOLD_MS } from "../src/scheduler.ts";
import { historyPreset } from "../src/history-retention.ts";
import { ApiClient, ApiError, classifyApiError, isApiErrorEnvelope } from "../web/src/core/api.ts";
import { createEndpoints, writing } from "../web/src/core/endpoints.ts";
import {
  DASH,
  formatAgo,
  formatBitRate,
  formatBytes,
  formatClock,
  formatCountdown,
  formatDuration,
  formatSigned,
  joinScaled,
  parseDateTimeLocalValue,
  toDateTimeLocalValue,
  toMbps,
} from "../web/src/core/format.ts";
import {
  ALERTS_SEEN_KEY,
  DEFAULT_PREFERENCES,
  type KeyValueStorage,
  PREF_KEYS,
  effectiveTheme,
  isAccentId,
  isThemeId,
  loadAlertsSeen,
  loadPreferences,
  saveAlertsSeen,
  savePreference,
} from "../web/src/core/prefs.ts";
import { type EventSourceLike, SSE_EVENT_NAMES, SseClient, type SseEvent, type SseStatus, backoffDelayMs, liveStreamPill } from "../web/src/core/sse.ts";
import { accessErrors as enErrors } from "../web/src/i18n/panels-en.ts";
import { accessErrors as zhErrors } from "../web/src/i18n/panels-zh-CN.ts";
import { type AppContext, sameRouter } from "../web/src/ui/context.ts";
import { finishFirewallChange, finishNickname, settingsReply } from "../web/src/ui/access-result.ts";
import { LIVE_CAPACITY, MAX_ALERTS, Store, appendLive, initialState, mergeAlerts, reduceSseEvent, seedLive, unreadBadgeCount, unseenAlertCount } from "../web/src/core/store.ts";
import { en } from "../web/src/i18n/en.ts";
import { zhCN } from "../web/src/i18n/zh-CN.ts";

const NOW = new Date(2026, 9, 31, 12, 0, 0); // local time, Saturday 2026-10-31 12:00

interface RecordedRequest {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(respond: (url: string, init: RequestInit | undefined) => Promise<Response> | Response): {
  fetchImpl: typeof fetch;
  calls: RecordedRequest[];
} {
  const calls: RecordedRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return respond(url, init);
  };
  return { fetchImpl, calls };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("web core: API client", () => {
  it("classifies error envelopes into UI states (a breaker is never 'offline')", () => {
    assert.equal(classifyApiError(423, "CIRCUIT_BREAKER_OPEN"), "breaker");
    assert.equal(classifyApiError(423, null), "breaker");
    assert.equal(classifyApiError(409, "BROWSER_SESSION_YIELDED"), "yielded");
    assert.equal(classifyApiError(409, "PEER_DAEMON_ACTIVE"), "peer_standby");
    assert.equal(classifyApiError(409, "CONNECTION_CHANGED"), "connection_changed");
    assert.equal(classifyApiError(409, "ROUTER_PAUSED"), "router_paused");
    assert.equal(classifyApiError(503, "QUEUE_FULL"), "unavailable");
    // A write cut short in its session is never "try again shortly"
    assert.equal(classifyApiError(503, "WRITE_OUTCOME_UNKNOWN"), "outcome_unknown");
    assert.equal(classifyApiError(503, null), "unavailable");
    assert.equal(classifyApiError(502, "SMS_SEND_FAILED"), "sms_send_failed");
    assert.equal(classifyApiError(502, "CPE_UPSTREAM_ERROR"), "upstream");
    assert.equal(classifyApiError(504, null), "upstream");
    assert.equal(classifyApiError(400, "BAD_PAYLOAD"), "validation");
    assert.equal(classifyApiError(401, null), "unauthorized");
    assert.equal(classifyApiError(429, "SSE_LIMIT_REACHED"), "rate_limited");
    assert.equal(classifyApiError(404, null), "not_found");
    assert.equal(classifyApiError(0, null), "network");
    assert.equal(classifyApiError(500, "INTERNAL_ERROR"), "unknown");
    assert.equal(isApiErrorEnvelope({ ok: false, errorCode: "X", message: "m" }), true);
    assert.equal(isApiErrorEnvelope({ ok: true }), false);
    assert.equal(isApiErrorEnvelope(null), false);
  });

  it("sends the CSRF trio on POST and parses JSON", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(200, { ok: true, value: 7 }));
    const api = new ApiClient({ fetchImpl });
    assert.deepEqual(await api.post<{ ok: true; value: number }>("/api/x", { a: 1 }), { ok: true, value: 7 });
    assert.deepEqual(await api.get("/api/y"), { ok: true, value: 7 });
    const post = calls[0]?.init;
    const headers = new Headers(post?.headers);
    assert.equal(post?.method, "POST");
    assert.equal(post?.credentials, "same-origin");
    assert.equal(headers.get("x-requested-with"), "XMLHttpRequest");
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(post?.body, '{"a":1}');
    assert.equal(calls[1]?.init?.method, "GET");
  });

  it("turns failures into typed ApiErrors and reports a 401 once per request", async () => {
    let unauthorized = 0;
    const { fetchImpl } = fakeFetch((url) => {
      if (url === "/api/breaker") {
        return json(423, { ok: false, errorCode: "CIRCUIT_BREAKER_OPEN", message: "tripped", circuitBreaker: { tripped: true } });
      }
      if (url === "/api/auth") return json(401, { ok: false, errorCode: "UNAUTHORIZED", message: "login" });
      if (url === "/api/html") return new Response("<html>bad gateway</html>", { status: 502 });
      throw new TypeError("fetch failed");
    });
    const api = new ApiClient({ fetchImpl, onUnauthorized: () => (unauthorized += 1) });
    await assert.rejects(api.get("/api/breaker"), (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.kind, "breaker");
      assert.equal(err.status, 423);
      assert.equal(err.envelope?.circuitBreaker?.tripped, true);
      assert.equal(err.message, "tripped");
      return true;
    });
    await assert.rejects(api.get("/api/auth"), (err: unknown) => err instanceof ApiError && err.kind === "unauthorized");
    assert.equal(unauthorized, 1);
    await assert.rejects(api.get("/api/html"), (err: unknown) => err instanceof ApiError && err.kind === "upstream" && err.envelope === null);
    await assert.rejects(api.get("/api/down"), (err: unknown) => err instanceof ApiError && err.kind === "network" && err.status === 0);
  });

  it("aborts a request that outlives its timeout", async () => {
    const { fetchImpl } = fakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        })
    );
    const api = new ApiClient({ fetchImpl, defaultTimeoutMs: 20 });
    await assert.rejects(api.get("/api/slow"), (err: unknown) => err instanceof ApiError && err.kind === "timeout");
  });

  it("never resolves a 2xx whose JSON body did not arrive intact", async () => {
    const { fetchImpl } = fakeFetch((url, init) => {
      if (url === "/api/truncated") return new Response('{"ok":tr', { status: 200, headers: { "Content-Type": "application/json" } });
      // Headers arrive, then the body stalls until the client's timeout aborts it
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"ok":'));
          init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const api = new ApiClient({ fetchImpl, defaultTimeoutMs: 20 });
    await assert.rejects(api.get("/api/stalled"), (err: unknown) => err instanceof ApiError && err.kind === "timeout" && err.status === 200);
    await assert.rejects(api.get("/api/truncated"), (err: unknown) => err instanceof ApiError && err.kind === "network" && err.status === 200);
  });

  it("maps every endpoint to its contract path, method and body", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(200, { ok: true }));
    const ep = createEndpoints(new ApiClient({ fetchImpl }));
    await ep.cellLock({ rat: "NR", band: "N78", arfcn: 650000, pci: 211 });
    await ep.reboot();
    await ep.smsThreads("otp", "Demo&Bank", 50);
    await ep.smsThread("+353830000001");
    await ep.timeseries("preset=6h&maxPoints=360");
    await ep.antenna("external");
    await ep.smsSend({ phone: "+353830000001", content: "hi", countryCode: "+353" });
    assert.deepEqual(
      calls.map((c) => [c.init?.method, c.url]),
      [
        ["POST", "/api/control/cell-lock"],
        ["POST", "/api/control/reboot"],
        ["GET", "/api/sms/threads?filter=otp&search=Demo%26Bank&limit=50"],
        ["GET", "/api/sms/thread?key=%2B353830000001"],
        ["GET", "/api/timeseries?preset=6h&maxPoints=360"],
        ["POST", "/api/control/antenna"],
        ["POST", "/api/sms/send"],
      ]
    );
    assert.equal(calls[1]?.init?.body, '{"confirm":true}');
    // A write carries confirm: true, as every write on REST must
    assert.equal(calls[5]?.init?.body, '{"mode":"external","confirm":true}');
  });
});

describe("web core: writes on their way", () => {
  it("says a write is on its way until the daemon has answered, whatever the answer, and never for a read or a refresh", async () => {
    const waiting: Array<(res: Response) => void> = [];
    const { fetchImpl } = fakeFetch(() => new Promise<Response>((resolve) => waiting.push(resolve)));
    const ep = createEndpoints(new ApiClient({ fetchImpl }));
    const answer = async (res: Response): Promise<void> => {
      // The request has reached the fake by the next turn of the loop
      await new Promise((resolve) => setImmediate(resolve));
      waiting.shift()?.(res);
    };
    assert.equal(writing(), false);

    // Reading, and asking the router again, change nothing: they may go on beside each other
    const read = ep.settings();
    const refresh = ep.refreshSettings();
    assert.equal(writing(), false);
    await answer(json(200, { ok: true }));
    await answer(json(200, { ok: true }));
    await Promise.all([read, refresh]);

    // Two writes at once: on their way until the second one is answered
    const first = ep.antenna("external");
    const second = ep.reboot();
    assert.equal(writing(), true);
    await answer(json(200, { ok: true }));
    await first;
    assert.equal(writing(), true);
    // Refused is answered too
    await answer(json(409, { error: { code: "ROUTER_PAUSED", message: "paused" } }));
    await assert.rejects(second);
    assert.equal(writing(), false);

    // A plan made in the console is carried out on the router at once: a write like the others
    const plan = ep.changeAccessSchedule({ action: "cancel", id: "job-1" });
    assert.equal(writing(), true);
    await answer(json(200, { ok: true, jobs: [] }));
    await plan;
    assert.equal(writing(), false);
  });
});

describe("web core: endpoint table", () => {
  it("waits for the router's own cell scan longer than its session may take", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let signal: AbortSignal | null | undefined;
    const ep = createEndpoints(new ApiClient({ fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      signal = init?.signal;
      signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }) }));
    const scan = assert.rejects(ep.routerCellScan(), (err: unknown) => err instanceof ApiError && err.kind === "timeout");
    t.mock.timers.tick((CONTROL_HOLD_MS.scan_neighbors ?? Number.NaN) + 30_000);
    assert.equal(signal?.aborted, false, "the session's own limit and half a minute later it still waits");
    t.mock.timers.tick(120_000);
    await scan;
  });

  it("calls every REST route of the contract with its method, path and body", async () => {
    const { fetchImpl, calls } = fakeFetch(() => json(200, { ok: true }));
    const ep = createEndpoints(new ApiClient({ fetchImpl }));
    const change = { original: historyPreset("standard"), policy: historyPreset("compact"), forget: [] };
    const expected: Record<keyof typeof ep, [method: string, url: string, body?: unknown]> = {
      health: ["GET", "/api/health"],
      authStatus: ["GET", "/api/auth/status"],
      login: ["POST", "/api/auth/login", { password: "t" }],
      logout: ["POST", "/api/auth/logout", {}],
      setupLogin: ["POST", "/api/setup/login", { code: "ABCD-2345", password: "a long passphrase" }],
      resetLogin: ["POST", "/api/auth/reset", { code: "ABCD-2345", password: "a long passphrase" }],
      accessSignIn: ["POST", "/api/auth/access", {}],
      openSignIn: ["POST", "/api/auth/open", {}],
      signInSettings: ["GET", "/api/console/sign-in"],
      signInChange: ["POST", "/api/console/sign-in/identities/remove", { id: "idn_1" }],
      signInLinkGithub: ["POST", "/api/console/sign-in/github/link", {}],
      signInLinkOidc: ["POST", "/api/console/sign-in/oidc/link", {}],
      signInCreateGithub: ["POST", "/api/console/sign-in/github/create", {}],
      consoleSettings: ["GET", "/api/console"],
      testConnection: ["POST", "/api/console/cpe/test", { url: "http://192.168.8.1" }],
      saveConnection: ["POST", "/api/console/cpe", { url: "http://192.168.8.1", username: "admin", password: "pw", lastAttempt: true }],
      confirmReview: ["POST", "/api/console/review", {}],
      changePassword: ["POST", "/api/console/password", { current: "old", next: "a long passphrase" }],
      tokens: ["GET", "/api/console/tokens"],
      createToken: ["POST", "/api/console/tokens", { name: "Grafana", permissions: [], lifetimeDays: null, redact: true }],
      setTokenPermissions: ["POST", "/api/console/tokens/permissions", { id: "t1", permissions: ["sms-read", "control"] }],
      setTokenMasking: ["POST", "/api/console/tokens/masking", { id: "t1", redact: false }],
      setTokenLifetime: ["POST", "/api/console/tokens/lifetime", { id: "t1", lifetimeDays: 30 }],
      readTokenNotice: ["POST", "/api/console/tokens/notice", { id: "t1", notice: "mcp" }],
      revokeToken: ["POST", "/api/console/tokens/revoke", { id: "t1" }],
      pairingCode: ["POST", "/api/console/telegram/pairing-code", { group: true }],
      unlinkTelegram: ["POST", "/api/console/telegram/unlink-all", {}],
      telegramChats: ["GET", "/api/console/telegram/chats"],
      unlinkTelegramChat: ["POST", "/api/console/telegram/unlink", { chatId: "-1003" }],
      consoleSwitches: ["POST", "/api/console/switches", { metricsEnabled: null }],
      consoleHistoryPreview: ["POST", "/api/console/history", { ...change, preview: true }],
      consoleHistory: ["POST", "/api/console/history", { ...change, confirm: true, reviewId: "review", confirmRemoval: true }],
      consoleBehaviour: ["POST", "/api/console/behaviour", { agentExperimental: true, lockRollbackAfterMin: null }],
      audit: ["GET", "/api/audit?limit=200"],
      deviceProfile: ["GET", "/api/device/profile"],
      deviceReport: ["GET", "/api/console/device-report"],
      experimental: ["GET", "/api/console/experimental"],
      setExperimental: ["POST", "/api/console/experimental", { feature: "reboot", enabled: false }],
      agentTest: ["POST", "/api/console/agent-test", { action: "start", revision: "example", model: "B535-232", tokenId: "t1" }],
      telemetry: ["GET", "/api/telemetry"],
      refreshTelemetry: ["POST", "/api/telemetry/refresh", {}],
      sessionStatus: ["GET", "/api/session/status"],
      accessSchedules: ["GET", "/api/console/access-schedules"],
      changeAccessSchedule: ["POST", "/api/console/access-schedules", { action: "create", layer: "wifi", macAddress: "00:00:5E:00:53:03", policy: "deny", kind: "pause", minutes: 60, confirm: true }],
      yearReports: ["GET", "/api/year-reports?id=old"],
      createYearReport: ["POST", "/api/console/year-reports", { action: "create", confirm: true }],
      deleteYearReport: ["POST", "/api/console/year-reports", { action: "delete", id: "old", confirm: true }],
      timeseries: ["GET", "/api/timeseries?preset=1h"],
      neighbors: ["GET", "/api/neighbors"],
      scanNeighbors: ["POST", "/api/neighbors/scan", {}],
      topology: ["GET", "/api/topology"],
      refreshTopology: ["POST", "/api/topology/refresh", {}],
      settings: ["GET", "/api/settings"],
      refreshSettings: ["POST", "/api/settings/refresh", {}],
      alerts: ["GET", "/api/alerts"],
      bandLock: ["POST", "/api/control/band-lock", { lteBands: ["B3"], confirm: true }],
      cellLock: ["POST", "/api/control/cell-lock", { rat: "LTE", band: 3, arfcn: 1850, pci: null, confirm: true }],
      unlock: ["POST", "/api/control/unlock", { confirm: true }],
      reboot: ["POST", "/api/control/reboot", { confirm: true }],
      reconnect: ["POST", "/api/control/reconnect", { confirm: true }],
      security: ["POST", "/api/control/security", { upnpEnabled: false, confirm: true }],
      wifi7: ["POST", "/api/control/wifi7", { mloEnable: true, confirm: true }],
      antenna: ["POST", "/api/control/antenna", { mode: "auto", confirm: true }],
      mobileData: ["POST", "/api/control/mobile-data", { enabled: false, confirm: true }],
      resetBreaker: ["POST", "/api/session/reset-breaker", { confirm: true }],
      pauseConnection: ["POST", "/api/session/pause", { minutes: 30, confirm: true }],
      resumeConnection: ["POST", "/api/session/resume", { confirm: true }],
      cellular: ["GET", "/api/cellular"],
      refreshCellular: ["POST", "/api/cellular/refresh", {}],
      networkMode: ["POST", "/api/control/network-mode", { mode: "lte", confirm: true }],
      operatorScan: ["POST", "/api/control/operator-scan", { confirm: true }],
      routerCellScan: ["POST", "/api/neighbors/router-scan", { confirm: true }],
      operator: ["POST", "/api/control/operator", { mode: "manual", plmn: "27202", rat: "4G", confirm: true }],
      simSlot: ["POST", "/api/control/sim-slot", { kind: "embedded", index: 1, confirm: true }],
      simPin: ["POST", "/api/control/sim-pin", { action: "enter", pin: "0000", confirm: true }],
      airplaneMode: ["POST", "/api/control/airplane-mode", { enabled: true, confirm: true }],
      roaming: ["POST", "/api/control/roaming", { enabled: false, confirm: true }],
      apn: ["POST", "/api/control/apn", { mode: "manual", apn: "example.apn", ipType: "ipv4v6", auth: "none", confirm: true }],
      dataLimit: ["POST", "/api/control/data-limit", { enabled: true, bytes: 1073741824, alertPercent: 80, confirm: true }],
      trafficReset: ["POST", "/api/control/traffic-reset", { confirm: true }],
      ussd: ["POST", "/api/control/ussd", { action: "send", code: "*100#", confirm: true }],
      accessControl: ["GET", "/api/access-control"],
      refreshAccessControl: ["POST", "/api/access-control/refresh", {}],
      lanSettings: ["POST", "/api/lan-settings/refresh", { section: "dhcp" }],
      ipFilter: ["POST", "/api/control/ip-filter", { revision: "f".repeat(64), mode: "deny", rules: [], confirm: true }],
      domainFilter: ["POST", "/api/control/domain-filter", { revision: "f".repeat(64), mode: "deny", rules: [], confirm: true }],
      portForward: ["POST", "/api/control/port-forwarding", { revision: "f".repeat(64), rules: [], confirm: true }],
      sipAlg: ["POST", "/api/control/sip-alg", { revision: "f".repeat(64), enabled: false, port: 5060, confirm: true }],
      deviceNickname: ["POST", "/api/control/device-nickname", { revision: "a".repeat(64), nickname: "Desk", confirm: true }],
      dhcpReservation: ["POST", "/api/control/dhcp-reservation", { action: "remove", macAddress: "00:00:5E:00:53:03", confirm: true }],
      firewallDeviceAccess: ["POST", "/api/control/firewall-device-access", { action: "block", macAddress: "00:00:5E:00:53:03", confirm: true }],
      firewallMacFilter: ["POST", "/api/control/firewall-mac-filter", { mode: "deny", entries: [], confirm: true }],
      wifiAccess: ["POST", "/api/control/wifi-access", { action: "block", macAddress: "00:00:5E:00:53:03", confirm: true }],
      wifiMacFilter: ["POST", "/api/control/wifi-mac-filter", { mode: "off", confirm: true }],
      timeRule: ["POST", "/api/control/time-rule", { action: "delete", id: "1", confirm: true }],
      smsStatus: ["GET", "/api/sms/status"],
      smsForwarding: ["GET", "/api/sms/forwarding"],
      changeSmsForwarding: ["POST", "/api/sms/forwarding", { action: "disable", revision: 3, confirm: true }],
      smsCountries: ["GET", "/api/sms/countries"],
      smsThreads: ["GET", "/api/sms/threads?filter=all&search=&limit=500"],
      smsThread: ["GET", "/api/sms/thread?key=alpha%3Ademobank"],
      smsContacts: ["GET", "/api/sms/contacts?search=&limit=5000"],
      smsPreview: ["POST", "/api/sms/preview", { content: "hi" }],
      smsSend: ["POST", "/api/sms/send", { phone: "+353830000001", content: "hi", confirm: true }],
      smsRead: ["POST", "/api/sms/read", { threadKey: "alpha:demobank", confirm: true }],
      smsDelete: ["POST", "/api/sms/delete", { uids: ["u1"], confirm: true }],
      smsTrash: ["GET", "/api/sms/trash"],
      smsRestore: ["POST", "/api/sms/trash/restore", { uids: ["u1"], confirm: true }],
      smsPurge: ["POST", "/api/sms/trash/purge", { all: true, confirm: true }],
      smsSync: ["POST", "/api/sms/sync", { mode: "full" }],
      contactUpsert: ["POST", "/api/sms/contacts/upsert", { phone: "+353830000001", name: "Demo", confirm: true }],
      contactDelete: ["POST", "/api/sms/contacts/delete", { id: "c1", confirm: true }],
      importVcf: ["POST", "/api/sms/contacts/import-vcf", { vcf: "BEGIN:VCARD", confirm: true }],
    };
    await ep.health();
    await ep.authStatus();
    await ep.login("t");
    await ep.logout();
    await ep.setupLogin("ABCD-2345", "a long passphrase");
    await ep.resetLogin("ABCD-2345", "a long passphrase");
    // Without a password the reset code only signs in
    await ep.resetLogin("ABCD-2345");
    assert.equal(calls.at(-1)?.init?.body, '{"code":"ABCD-2345"}');
    calls.pop();
    await ep.accessSignIn();
    await ep.openSignIn();
    await ep.signInSettings();
    await ep.signInChange("identities/remove", { id: "idn_1" });
    await ep.signInLinkGithub();
    await ep.signInLinkOidc();
    await ep.signInCreateGithub();
    await ep.consoleSettings();
    await ep.testConnection({ url: "http://192.168.8.1" });
    await ep.saveConnection({ url: "http://192.168.8.1", username: "admin", password: "pw", lastAttempt: true });
    await ep.confirmReview();
    await ep.changePassword("old", "a long passphrase");
    await ep.tokens();
    await ep.createToken({ name: "Grafana", permissions: [], lifetimeDays: null, redact: true });
    await ep.setTokenPermissions("t1", ["sms-read", "control"]);
    await ep.setTokenMasking("t1", false);
    await ep.setTokenLifetime("t1", 30);
    await ep.readTokenNotice("t1", "mcp");
    await ep.revokeToken("t1");
    await ep.pairingCode(true);
    await ep.unlinkTelegram();
    await ep.telegramChats();
    await ep.unlinkTelegramChat("-1003");
    await ep.consoleSwitches({ metricsEnabled: null });
    await ep.consoleHistoryPreview(change);
    await ep.consoleHistory(change, "review");
    await ep.consoleBehaviour({ agentExperimental: true, lockRollbackAfterMin: null });
    await ep.audit();
    await ep.deviceProfile();
    await ep.deviceReport();
    await ep.experimental();
    await ep.setExperimental({ feature: "reboot", enabled: false });
    await ep.agentTest({ action: "start", revision: "example", model: "B535-232", tokenId: "t1" });
    await ep.telemetry();
    await ep.refreshTelemetry();
    await ep.sessionStatus();
    await ep.accessSchedules();
    await ep.changeAccessSchedule({ action: "create", layer: "wifi", macAddress: "00:00:5E:00:53:03", policy: "deny", timing: { kind: "pause", minutes: 60 } });
    await ep.yearReports("old");
    await ep.createYearReport();
    await ep.deleteYearReport("old");
    await ep.timeseries("preset=1h");
    await ep.neighbors();
    await ep.scanNeighbors();
    await ep.topology();
    await ep.refreshTopology();
    await ep.settings();
    await ep.refreshSettings();
    await ep.alerts();
    await ep.bandLock({ lteBands: ["B3"] });
    await ep.cellLock({ rat: "LTE", band: 3, arfcn: 1850, pci: null });
    await ep.unlock();
    await ep.reboot();
    await ep.reconnect();
    await ep.security({ upnpEnabled: false });
    await ep.wifi7({ mloEnable: true });
    await ep.antenna("auto");
    await ep.mobileData(false);
    await ep.resetBreaker();
    await ep.pauseConnection(30);
    await ep.resumeConnection();
    await ep.cellular();
    await ep.refreshCellular();
    await ep.networkMode("lte");
    await ep.operatorScan();
    await ep.routerCellScan();
    await ep.operator({ mode: "manual", plmn: "27202", rat: "4G" });
    await ep.simSlot({ kind: "embedded", index: 1 });
    await ep.simPin("enter", "0000");
    await ep.airplaneMode(true);
    await ep.roaming(false);
    await ep.apn({ mode: "manual", apn: "example.apn", ipType: "ipv4v6", auth: "none" });
    await ep.dataLimit({ enabled: true, bytes: 1073741824, alertPercent: 80 });
    await ep.trafficReset();
    await ep.ussd({ action: "send", code: "*100#" });
    await ep.accessControl();
    await ep.refreshAccessControl();
    await ep.lanSettings("dhcp");
    await ep.ipFilter({ revision: "f".repeat(64), mode: "deny", rules: [], confirm: true });
    await ep.domainFilter({ revision: "f".repeat(64), mode: "deny", rules: [], confirm: true });
    await ep.portForward({ revision: "f".repeat(64), rules: [], confirm: true });
    await ep.sipAlg({ revision: "f".repeat(64), enabled: false, port: 5060, confirm: true });
    await ep.deviceNickname({ revision: "a".repeat(64), nickname: "Desk", confirm: true });
    await ep.dhcpReservation({ action: "remove", macAddress: "00:00:5E:00:53:03", confirm: true });
    await ep.firewallDeviceAccess({ action: "block", macAddress: "00:00:5E:00:53:03", confirm: true });
    await ep.firewallMacFilter({ mode: "deny", entries: [], confirm: true });
    await ep.wifiAccess({ action: "block", macAddress: "00:00:5E:00:53:03", confirm: true });
    await ep.wifiMacFilter({ mode: "off", confirm: true });
    await ep.timeRule({ action: "delete", id: "1", confirm: true });
    await ep.smsStatus();
    await ep.smsForwarding();
    await ep.changeSmsForwarding({ action: "disable", revision: 3 });
    await ep.smsCountries();
    await ep.smsThreads("all", "");
    await ep.smsThread("alpha:demobank");
    await ep.smsContacts();
    await ep.smsPreview({ content: "hi" });
    await ep.smsSend({ phone: "+353830000001", content: "hi" });
    await ep.smsRead({ threadKey: "alpha:demobank" });
    await ep.smsDelete(["u1"]);
    await ep.smsTrash();
    await ep.smsRestore(["u1"]);
    await ep.smsPurge({ all: true });
    await ep.smsSync();
    await ep.contactUpsert({ phone: "+353830000001", name: "Demo" });
    await ep.contactDelete("c1");
    await ep.importVcf("BEGIN:VCARD");
    const seen = calls.map((c) => [c.init?.method ?? "", c.url, typeof c.init?.body === "string" ? JSON.parse(c.init.body) : undefined]);
    assert.deepEqual(
      seen,
      Object.values(expected).map(([method, url, body]) => [method, url, body])
    );
  });
});

class FakeEventSource implements EventSourceLike {
  readonly url: string;
  readonly listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
  closed = false;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data });
  }
}

function sseHarness(authenticated: () => Promise<boolean>) {
  const sources: FakeEventSource[] = [];
  const events: SseEvent[] = [];
  const statuses: SseStatus[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimer = 1;
  const client = new SseClient({
    url: "/api/events",
    createEventSource: (url) => {
      const es = new FakeEventSource(url);
      sources.push(es);
      return es;
    },
    onEvent: (event) => events.push(event),
    onStatus: (status) => statuses.push(status),
    isAuthenticated: authenticated,
    setTimer: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    now: () => 1_000,
    random: () => 0.5,
  });
  const flushTimers = (): void => {
    for (const [id, timer] of [...timers]) {
      timers.delete(id);
      timer.fn();
    }
  };
  return { client, sources, events, statuses, timers, flushTimers };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("web core: SSE reconnect state machine", () => {
  it("lists the 18 contract events and backs off with capped jitter", () => {
    assert.equal(SSE_EVENT_NAMES.length, 20);
    assert.ok(SSE_EVENT_NAMES.includes("settings:invalidated"));
    assert.ok(SSE_EVENT_NAMES.includes("history:changed"));
    assert.ok(SSE_EVENT_NAMES.includes("router:changed"));
    assert.equal(backoffDelayMs(0, () => 0), 500);
    assert.equal(backoffDelayMs(0, () => 1), 1000);
    assert.equal(backoffDelayMs(3, () => 1), 8000);
    assert.equal(backoffDelayMs(20, () => 1), 30_000);
    assert.equal(backoffDelayMs(-5, () => 0.5), 750);
  });

  it("goes live on hello, dispatches parsed frames and ignores malformed ones", () => {
    const h = sseHarness(async () => true);
    h.client.start();
    assert.equal(h.client.state, "connecting");
    const es = h.sources[0];
    assert.ok(es);
    es.emit("hello", JSON.stringify({ clientId: "c1" }));
    assert.equal(h.client.state, "live");
    es.emit("speed", JSON.stringify({ tsMs: 1, downloadBps: 8, uploadBps: 4 }));
    es.emit("telemetry", "{not json");
    es.emit("telemetry", JSON.stringify(42));
    es.emit("telemetry");
    assert.deepEqual(
      h.events.map((e) => e.name),
      ["hello", "speed"]
    );
    h.client.start(); // already running: no second EventSource
    assert.equal(h.sources.length, 1);
  });

  it("closes the stream on error and reconnects after a backoff while the session is valid", async () => {
    const h = sseHarness(async () => true);
    h.client.start();
    h.sources[0]?.emit("error");
    assert.equal(h.sources[0]?.closed, true);
    await tick();
    assert.equal(h.client.state, "reconnecting");
    assert.equal(h.statuses.at(-1)?.nextRetryAtMs, 1_000 + 750);
    assert.equal(h.timers.size, 1);
    h.sources[0]?.emit("hello", "{}"); // stale stream: ignored
    assert.equal(h.client.state, "reconnecting");
    h.flushTimers();
    assert.equal(h.sources.length, 2);
    h.sources[1]?.emit("error");
    await tick();
    assert.equal(h.statuses.at(-1)?.attempt, 2);
    h.client.reconnectNow();
    assert.equal(h.timers.size, 0);
    assert.equal(h.sources.length, 3);
    h.sources[2]?.emit("hello", "{}");
    assert.equal(h.statuses.at(-1)?.attempt, 0);
  });

  it("remembers when the live connection was lost, across attempts, until it is live again", async () => {
    const h = sseHarness(async () => true);
    h.client.start();
    assert.equal(h.statuses.at(-1)?.downSinceMs, null, "a first connection was never lost");
    h.sources[0]?.emit("hello", "{}");
    h.sources[0]?.emit("error");
    assert.equal(h.statuses.at(-1)?.downSinceMs, 1_000, "set when it drops");
    assert.equal(h.statuses.at(-1)?.nextRetryAtMs, null, "no next try while the session is checked");
    await tick();
    h.flushTimers();
    h.sources[1]?.emit("error");
    await tick();
    assert.equal(h.statuses.at(-1)?.downSinceMs, 1_000, "kept by a later attempt");
    h.flushTimers();
    h.sources[2]?.emit("hello", "{}");
    assert.equal(h.statuses.at(-1)?.downSinceMs, null, "cleared once live");
    h.client.stop();
    assert.equal(h.statuses.at(-1)?.downSinceMs, null);
  });

  it("stops for good when the session is gone, and stop() clears pending retries", async () => {
    const gone = sseHarness(async () => false);
    gone.client.start();
    gone.sources[0]?.emit("error");
    await tick();
    assert.equal(gone.client.state, "unauthorized");
    assert.equal(gone.timers.size, 0);
    gone.client.start(); // a fresh login restarts it
    assert.equal(gone.sources.length, 2);

    const flaky = sseHarness(async () => {
      throw new Error("daemon down");
    });
    flaky.client.start();
    flaky.sources[0]?.emit("error");
    await tick();
    assert.equal(flaky.client.state, "reconnecting");
    flaky.client.stop();
    assert.equal(flaky.client.state, "stopped");
    assert.equal(flaky.timers.size, 0);
    flaky.client.reconnectNow(); // not reconnecting: no-op
    assert.equal(flaky.sources.length, 1);
  });
});

describe("web core: the live-updates pill in the header", () => {
  it("says the state in words, and takes room on a medium screen only when the page is not live", () => {
    assert.deepEqual(liveStreamPill("live"), { tone: "ok", key: "sse.live", hint: "sse.hint_live", pulsing: true, wideOnly: true });
    assert.deepEqual(liveStreamPill("connecting"), { tone: "busy", key: "sse.connecting", hint: "sse.hint_stale", pulsing: false, wideOnly: false });
    assert.deepEqual(liveStreamPill("reconnecting"), { tone: "warn", key: "sse.reconnecting", hint: "sse.hint_stale", pulsing: false, wideOnly: false });
    for (const gone of ["unauthorized", "stopped"] as const) assert.deepEqual(liveStreamPill(gone), { tone: "danger", key: "sse.offline", hint: "sse.hint_stale", pulsing: false, wideOnly: false }, gone);
  });

  it("never draws the pill as a bare dot: its label shows whenever the pill does, and names what is live", () => {
    const html = fs.readFileSync("web/index.html", "utf8");
    const pill = /<span id="ssePill"[^>]*>(.*?)<\/span>\s*\n/.exec(html)?.[0] ?? "";
    assert.match(pill, /<span data-role="text"><\/span>/, "the label carries no class that hides it at some width");
    assert.doesNotMatch(pill, /2xl:inline"|lg:inline-flex/, "which widths show the pill is decided with its state, in header.ts");
    const header = fs.readFileSync("web/src/ui/header.ts", "utf8");
    assert.match(header, /liveStreamPill\(/);
    for (const key of ["sse.live", "sse.connecting", "sse.reconnecting", "sse.offline"] as const) {
      assert.match(zhCN[key], /实时更新/, `zh-CN ${key} says what the dot is about`);
      assert.match(en[key], /Live updates/, `en ${key} says what the dot is about`);
    }
    assert.ok(zhCN["sse.hint_live"].trim() && zhCN["sse.hint_stale"].trim() && en["sse.hint_live"].trim() && en["sse.hint_stale"].trim());
  });
});

describe("web core: formatting", () => {
  it("scales rates in decimal steps and sizes in binary ones, each named for its steps", () => {
    assert.deepEqual(formatBitRate(512), { value: "512", unit: "bps" });
    // Mbps as a speed test counts it: 10^6 bits, not 2^20
    assert.deepEqual(formatBitRate(100_000_000), { value: "100", unit: "Mbps" });
    assert.deepEqual(formatBitRate(12_340_000), { value: "12.3", unit: "Mbps" });
    assert.deepEqual(formatBitRate(1_500_000_000), { value: "1.50", unit: "Gbps" });
    assert.deepEqual(formatBitRate(1000), { value: "1.00", unit: "Kbps" });
    assert.deepEqual(formatBitRate(Number.NaN), { value: "0", unit: "bps" });
    assert.equal(joinScaled(formatBytes(3221225472)), "3.00 GiB");
    assert.equal(joinScaled(formatBytes(1024 ** 5 * 3)), "3072.0 TiB");
    assert.equal(toMbps(1_000_000), 1);
  });

  it("formats signed readings, durations, countdowns and relative times", () => {
    assert.equal(formatSigned(-87, "dBm"), "-87 dBm");
    assert.equal(formatSigned(13.5, "dB", 1), "13.5 dB");
    assert.equal(formatSigned(null, "dB"), DASH);
    // Chinese writes a number and its unit apart, as the "x ago" labels do
    assert.equal(formatDuration(3 * 86_400 + 4 * 3600 + 5, "zh-CN"), "3 天 4 小时");
    assert.equal(formatDuration(3600 + 120, "zh-CN"), "1 小时 2 分钟");
    assert.equal(formatDuration(3600 + 120, "en"), "1h 2m");
    assert.equal(formatDuration(3600, "en"), "1h");
    assert.equal(formatDuration(0, "zh-CN"), "0 秒");
    assert.equal(formatDuration(42, "en"), "42s");
    assert.equal(formatCountdown(72302, "en"), "20:05:02");
    assert.equal(formatCountdown(2 * 86_400 + 61, "en"), "2d 00:01:01");
    assert.equal(formatCountdown(2 * 86_400 + 61, "zh-CN"), "2 天 00:01:01", "no English unit in Chinese");
    assert.equal(formatAgo(0, 2_000, "en"), "just now");
    assert.equal(formatAgo(0, 30_000, "zh-CN"), "30 秒前");
    assert.equal(formatAgo(0, 5 * 60_000, "en"), "5m ago");
    assert.equal(formatAgo(0, 3 * 3_600_000, "zh-CN"), "3 小时前");
    assert.equal(formatAgo(0, 72 * 3_600_000, "en"), "3d ago");
  });

  it("round-trips datetime-local values in local time", () => {
    const ms = NOW.getTime();
    assert.equal(toDateTimeLocalValue(ms), "2026-10-31T12:00");
    assert.equal(parseDateTimeLocalValue("2026-10-31T12:00"), ms);
    assert.equal(parseDateTimeLocalValue("yesterday"), null);
    assert.equal(formatClock(ms, false), "12:00");
    assert.equal(formatClock(ms, true), "10-31 12:00");
  });
});

class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, string>();
  failing = false;

  getItem(key: string): string | null {
    if (this.failing) throw new Error("denied");
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.failing) throw new Error("quota");
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }
}

describe("web core: preferences", () => {
  it("validates stored values and falls back to defaults", () => {
    const storage = new MemoryStorage();
    assert.deepEqual(loadPreferences(storage), DEFAULT_PREFERENCES);
    storage.data.set(PREF_KEYS.theme, "fengsui-ziming");
    storage.data.set(PREF_KEYS.accent, "jade");
    storage.data.set(PREF_KEYS.followSystem, "0");
    storage.data.set(PREF_KEYS.locale, "en");
    storage.data.set(PREF_KEYS.monthlyCapBytes, "107374182400");
    storage.data.set(PREF_KEYS.dailyCapBytes, "-5");
    assert.deepEqual(loadPreferences(storage), {
      ...DEFAULT_PREFERENCES,
      theme: "fengsui-ziming",
      accent: "jade",
      followSystem: false,
      locale: "en",
      dailyCapBytes: null,
      monthlyCapBytes: 107374182400,
    });
    storage.data.set(PREF_KEYS.theme, "<script>");
    storage.data.set(PREF_KEYS.dailyCapBytes, "0");
    assert.equal(loadPreferences(storage).theme, "fengsui-sujian");
    assert.equal(loadPreferences(storage).dailyCapBytes, null);
    storage.failing = true;
    assert.deepEqual(loadPreferences(storage), DEFAULT_PREFERENCES);
  });

  it("persists single fields and survives a throwing storage", () => {
    const storage = new MemoryStorage();
    savePreference(storage, "followSystem", false);
    savePreference(storage, "theme", "fengsui-jiye");
    savePreference(storage, "monthlyCapBytes", 42);
    assert.equal(storage.data.get(PREF_KEYS.followSystem), "0");
    assert.equal(storage.data.get(PREF_KEYS.theme), "fengsui-jiye");
    savePreference(storage, "monthlyCapBytes", null);
    assert.equal(storage.data.has(PREF_KEYS.monthlyCapBytes), false);
    storage.failing = true;
    savePreference(storage, "locale", "en");
    assert.equal(isThemeId("fengsui-chenxi"), true);
    assert.equal(isAccentId("neon"), false);
    const pair = { theme: "fengsui-chenxi", dayTheme: "fengsui-yuebai", nightTheme: "fengsui-konruri" } as const;
    assert.equal(effectiveTheme({ ...pair, followSystem: true }, true), "fengsui-konruri");
    assert.equal(effectiveTheme({ ...pair, followSystem: true }, false), "fengsui-yuebai");
    assert.equal(effectiveTheme({ ...pair, followSystem: false }, true), "fengsui-chenxi");
  });

  it("remembers when this browser last looked at the alerts, so a reload shows nothing it saw as new", () => {
    const storage = new MemoryStorage();
    assert.equal(loadAlertsSeen(storage), "");
    saveAlertsSeen(storage, "2026-11-03T09:30:00.000Z");
    assert.equal(storage.data.get(ALERTS_SEEN_KEY), "2026-11-03T09:30:00.000Z");
    assert.equal(loadAlertsSeen(storage), "2026-11-03T09:30:00.000Z");
    storage.data.set(ALERTS_SEEN_KEY, "<script>");
    assert.equal(loadAlertsSeen(storage), "", "only a timestamp counts");
    storage.failing = true;
    assert.equal(loadAlertsSeen(storage), "");
    saveAlertsSeen(storage, "2026-11-03T09:31:00.000Z");
  });
});

const SMS_STATUS: SmsStatusSnapshot = {
  counters: { localUnread: 2, localInbox: 10, localOutbox: 3, localDraft: 0, localMax: 500 },
  unreadOnCpe: 3,
  storageFull: false,
  storageUsedPercent: 2.6,
  mirror: { messagesTotal: 13, unreadTotal: 2, threadsTotal: 4, trashTotal: 1 },
  contactsTotal: 5,
  seeded: true,
  lastSyncAt: null,
  lastFullSyncAt: null,
  via: "sms-list",
  syncInProgress: false,
  syncPending: true,
  defaultCountryCode: "+353",
  trashDays: 30,
  abilities: { send: true, delete: "message", markRead: "router" },
};

describe("web core: state store and SSE reducer", () => {
  it("keeps the live ring ordered and bounded", () => {
    let live = appendLive([], { tsMs: 1, downloadBps: 1, uploadBps: 1 }, 3);
    live = appendLive(live, { tsMs: 2, downloadBps: 2, uploadBps: 2 }, 3);
    live = appendLive(live, { tsMs: 2, downloadBps: 9, uploadBps: 9 }, 3);
    live = appendLive(live, { tsMs: 3, downloadBps: 3, uploadBps: 3 }, 3);
    live = appendLive(live, { tsMs: 4, downloadBps: 4, uploadBps: 4 }, 3);
    assert.deepEqual(
      live.map((s) => s.tsMs),
      [2, 3, 4]
    );
    assert.equal(LIVE_CAPACITY, 720);
  });

  it("keeps measured zeroes and single directions in the live history and the event stream", () => {
    const history = seedLive([], [
      { tsMs: 1, dlAvgBps: 9872, ulAvgBps: null },
      { tsMs: 2, dlAvgBps: null, ulAvgBps: 0 },
      { tsMs: 3, dlAvgBps: null, ulAvgBps: null },
    ], 1);
    assert.deepEqual(history, [
      { tsMs: 1, downloadBps: 9872, uploadBps: null },
      { tsMs: 2, downloadBps: null, uploadBps: 0 },
      { tsMs: 3, downloadBps: null, uploadBps: null },
    ]);
    const state = initialState();
    for (const [i, direction] of ["upload", "download"].entries()) {
      const data = { tsMs: i + 1, tsIso: "", downloadBps: 9872, uploadBps: 0, downloadRateFormatted: "", uploadRateFormatted: "",
        unreportedRates: direction === "upload" ? ["upload" as const] : ["download" as const] };
      assert.deepEqual(reduceSseEvent(state, { name: "speed", data }).patch.live, [history[i]]);
    }
  });

  it("discards live and historical samples when a disconnected console missed a history change", () => {
    const s = initialState();
    const reconnect = (historyRevision: string) => {
      const result = reduceSseEvent(s, { name: "hello", data: { historyRevision, telemetry: null } as never });
      Object.assign(s, result.patch);
      return result.topics;
    };
    reconnect("v1");
    s.live = [{ tsMs: 10, downloadBps: null, uploadBps: 80 }];
    assert.ok(!reconnect("v1").includes("history"));
    assert.equal(s.live.length, 1);
    assert.ok(reconnect("v2").includes("history"));
    assert.deepEqual(s.live, []);
    Object.assign(s, reduceSseEvent(s, { name: "history:changed", data: { clearLive: false, historyRevision: "v3" } }).patch);
    assert.ok(!reconnect("v3").includes("history"));
  });

  for (const omitted of ["upload", "download", "none"]) {
    it(`advances live rates on reconnect with ${omitted} unreported without resurrecting cleared data`, () => {
      const s = initialState();
      s.historyRevision = "a";
      s.live = [{ tsMs: 1, downloadBps: 8_000, uploadBps: null }];
      const traffic = { downloadBps: 0, uploadBps: 1_000_000, unreportedRates: omitted === "none" ? [] : [omitted] };
      const tick = (capturedAtMs: number, version: string) => {
        const telemetry = { capturedAtMs, traffic } as never;
        Object.assign(s, reduceSseEvent(s, { name: "hello", data: { historyRevision: version, telemetry } as never }).patch);
        Object.assign(s, reduceSseEvent(s, { name: "telemetry", data: telemetry }).patch);
      };
      const value = { downloadBps: omitted === "download" ? null : 0, uploadBps: omitted === "upload" ? null : 1_000_000 };
      tick(1_200_001, "a");
      tick(1_200_001, "a");
      assert.deepEqual(s.live.at(-1), { ...value, tsMs: 1_200_001 });
      assert.equal(s.live.length, 2);
      Object.assign(s, reduceSseEvent(s, { name: "history:changed", data: { clearLive: true, historyRevision: "b" } }).patch);
      tick(1_200_001, "b");
      assert.deepEqual(s.live, []);
      tick(1_205_001, "b");
      assert.deepEqual(s.live, [{ ...value, tsMs: 1_205_001 }]);
      tick(1_205_001, "c");
      assert.deepEqual(s.live, []);
      tick(1_210_001, "c");
      assert.deepEqual(s.live, [{ ...value, tsMs: 1_210_001 }]);
    });
  }

  it("advances the chart through telemetry gaps, including the first frame after reconnect", () => {
    const s = initialState();
    s.live = [{ tsMs: 10, downloadBps: null, uploadBps: 80 }];
    for (const capturedAtMs of [5010, 1_000_010]) {
      const telemetry = { capturedAtMs, traffic: { unreportedRates: ["upload", "download"] } } as never;
      const frame = reduceSseEvent(s, { name: "telemetry", data: telemetry });
      const hello = reduceSseEvent(s, { name: "hello", data: { telemetry } as never });
      for (const { topics, patch } of [frame, hello]) {
        assert.ok(topics.includes("live"));
        assert.deepEqual(patch.live?.at(-1), { tsMs: capturedAtMs, downloadBps: null, uploadBps: null });
      }
      Object.assign(s, frame.patch);
    }
    const good = reduceSseEvent(s, { name: "speed", data: { tsMs: 1_005_010, uploadBps: 16, downloadBps: 0 } as never });
    assert.deepEqual(good.patch.live?.at(-1), { tsMs: 1_005_010, downloadBps: 0, uploadBps: 16 });
  });

  it("seeds the live ring with history buckets that ended before the first live sample", () => {
    assert.deepEqual(seedLive([], [{ tsMs: 50, dlAvgBps: null, ulAvgBps: null }], 1000), [], "unrecorded traffic is never a zero sample");
    const bucket = (tsMs: number, dl: number) => ({ tsMs, dlAvgBps: dl, ulAvgBps: dl / 10 });
    // A fresh page: everything the 5 s tier holds, in order, without duplicate buckets
    assert.deepEqual(seedLive([], [bucket(10_000, 8), bucket(0, 1), bucket(5_000, 4), bucket(5_000, 4)], 5_000), [
      { tsMs: 0, downloadBps: 1, uploadBps: 0.1 },
      { tsMs: 5_000, downloadBps: 4, uploadBps: 0.4 },
      { tsMs: 10_000, downloadBps: 8, uploadBps: 0.8 },
    ]);
    // SSE frames arrived first: only buckets that closed before them, never one covering the same slot
    const live = [{ tsMs: 13_400, downloadBps: 9, uploadBps: 1 }];
    assert.deepEqual(
      seedLive(live, [bucket(0, 1), bucket(5_000, 4), bucket(10_000, 8)], 5_000).map((s) => s.tsMs),
      [0, 5_000, 13_400]
    );
    assert.deepEqual(seedLive(live, [], 5_000), live);
    // Still bounded by the ring capacity, keeping the newest samples
    assert.deepEqual(
      seedLive(live, [bucket(0, 1), bucket(5_000, 4)], 5_000, 2).map((s) => s.tsMs),
      [5_000, 13_400]
    );
  });

  it("deduplicates, orders and caps alerts", () => {
    const mk = (id: string, ts: string) => ({ id, tsIso: ts, severity: "info" as const, code: "WAN_UP", messageZh: "", messageEn: "" });
    const merged = mergeAlerts([mk("a", "2026-10-31T10:00:00Z")], [mk("b", "2026-10-31T09:00:00Z"), mk("a", "2026-10-31T10:00:00Z")]);
    assert.deepEqual(
      merged.map((a) => a.id),
      ["b", "a"]
    );
    const many = Array.from({ length: MAX_ALERTS + 5 }, (_, i) => mk(`x${i}`, new Date(i * 1000).toISOString()));
    assert.equal(mergeAlerts([], many).length, MAX_ALERTS);
  });

  it("counts on the bell the warnings and criticals newer than the last look, never info", () => {
    const mk = (id: string, ts: string, severity: "info" | "warning" | "critical") => ({ id, tsIso: ts, severity, code: "WAN_DOWN", messageZh: "", messageEn: "" });
    const alerts = [mk("a", "2026-10-31T09:00:00.000Z", "warning"), mk("b", "2026-10-31T10:00:00.000Z", "info"), mk("c", "2026-10-31T11:00:00.000Z", "critical")];
    assert.equal(unseenAlertCount(alerts, ""), 2, "never looked: every warning and critical");
    assert.equal(unseenAlertCount(alerts, "2026-10-31T09:00:00.000Z"), 1);
    assert.equal(unseenAlertCount(alerts, "2026-10-31T11:00:00.000Z"), 0);
  });

  it("clears a drift warning as soon as the lock it describes is replaced", () => {
    const store = new Store();
    store.update({ lockVerification: { status: "drift", issues: ["outside N41"], checkedAtIso: null, routerLteBands: null } }, ["locks"]);
    const lockState = { mode: "unlocked", updatedAtIso: "", lteBands: "all", nrBands: [], cellLock: null } as const;
    store.apply(reduceSseEvent(store.state, { name: "control:applied", data: {
      action: "unlock_rf_locks", tsIso: "", summaryZh: "", summaryEn: "", lockState: { ...lockState, nrBands: [] },
    } }));
    assert.equal(store.state.lockVerification, null);
  });

  it("adopts a cached lock and its matching verification together, including changes under the same watch", () => {
    const store = new Store();
    let draws = 0;
    store.subscribe(["locks"], () => { draws++; });
    const check = (lte: number) => ({
      lockState: { mode: "band_lock" as const, updatedAtIso: "same", lteBands: [lte], nrBands: [], cellLock: null },
      lockVerification: { status: "consistent" as const, issues: [], checkedAtIso: null, routerLteBands: [lte] },
    });
    const before = store.state;
    store.syncLocks(before, check(3));
    const prior = store.state;
    store.syncLocks(prior, check(7));
    assert.deepEqual(store.state.lockState, check(7).lockState);
    assert.deepEqual(store.state.lockVerification, check(7).lockVerification);
    store.syncLocks(prior, check(1));
    assert.deepEqual(store.state.lockState, check(7).lockState, "a late poll cannot undo a new setting");
    store.syncLocks(store.state, check(7));
    assert.equal(draws, 2, "an unchanged poll keeps the controls in place");
    const updated = { ...check(7), lockVerification: { ...check(7).lockVerification, status: "drift" as const, issues: ["B3"] } };
    store.syncLocks(store.state, updated);
    assert.equal(store.state.lockVerification?.status, "drift");
    const current = store.state;
    store.apply(reduceSseEvent(current, { name: "router:changed", data: {} }));
    store.syncLocks(current, check(7));
    assert.equal(store.state.lockState, null);
    assert.equal(store.state.lockVerification, null);
  });

  it("folds every SSE event into state and the right topics", () => {
    const state = initialState();
    const hello = reduceSseEvent(state, {
      name: "hello",
      data: {
        clientId: "c",
        connectedAtIso: "",
        heartbeatMs: 15000,
        schedulerStatus: { mode: "idle" } as never,
        avoidance: { active: false } as never,
        telemetry: null,
        lockState: { mode: "unlocked" } as never,
        lockVerification: { status: "unknown" } as never,
        sms: null,
      },
    });
    assert.equal(hello.patch.smsEnabled, false);
    assert.deepEqual(hello.topics, ["scheduler", "telemetry", "locks", "sms", "smsMessages"]);
    const avoidance = { active: true, layer: 1, stateCode: "0", sinceIso: null, cooldownUntilMs: null, messageZh: "", messageEn: "" } as const;
    const withScheduler = { ...state, scheduler: { mode: "idle" } as never };
    const av = reduceSseEvent(withScheduler, { name: "session:avoidance", data: avoidance });
    assert.equal(av.patch.scheduler?.avoidance.active, true);
    assert.equal(reduceSseEvent(state, { name: "session:avoidance", data: avoidance }).patch.scheduler, null);
    const speed = reduceSseEvent(state, { name: "speed", data: { tsMs: 5, tsIso: "", downloadBps: 8, uploadBps: 4, downloadRateFormatted: "", uploadRateFormatted: "" } });
    assert.deepEqual(speed.patch.live, [{ tsMs: 5, downloadBps: 8, uploadBps: 4 }]);
    assert.deepEqual(reduceSseEvent(state, { name: "control:applied", data: { action: "reboot_cpe", tsIso: "", summaryZh: "", summaryEn: "" } }).topics, []);
    assert.deepEqual(
      reduceSseEvent(state, { name: "control:applied", data: { action: "lock_band", tsIso: "", summaryZh: "", summaryEn: "", lockState: { mode: "band_lock" } as never } }).topics,
      ["locks"]
    );
    assert.deepEqual(reduceSseEvent(state, { name: "sms:status", data: SMS_STATUS }).patch, { sms: SMS_STATUS, smsEnabled: true });
    assert.deepEqual(reduceSseEvent(state, { name: "sms:updated", data: { action: "read", uids: [] } }).patch, { smsRevision: 1 });
    assert.deepEqual(reduceSseEvent(state, { name: "contacts:updated", data: { total: 3 } }).topics, ["contacts", "smsMessages"]);
    for (const name of ["telemetry", "neighbors", "topology", "settings"] as const) {
      const r = reduceSseEvent(state, { name, data: {} as never });
      assert.deepEqual(r.topics, [name]);
    }
    assert.equal(reduceSseEvent(state, { name: "alert", data: { id: "1", tsIso: "t", severity: "warning", code: "WAN_DOWN", messageZh: "", messageEn: "" } }).patch.alerts?.length, 1);
    for (const name of ["sms:new", "sms:sent", "sms:sync"] as const) {
      assert.deepEqual(reduceSseEvent(state, { name, data: {} as never }).topics, ["smsMessages"]);
    }
  });

  it("explains the empty allow list guard for both wired internet and Wi-Fi devices", () => {
    assert.match(zhErrors.EMPTY_ALLOW_LIST, /至少.*设备/);
    assert.match(enErrors.EMPTY_ALLOW_LIST, /at least one/i);
    for (const copy of [zhErrors, enErrors]) assert.doesNotMatch(copy.EMPTY_ALLOW_LIST, /Wi.Fi/i);
  });

  for (const section of ["topology", "accessControl", "settings"] as const) it(`accepts a new ${section} observation after resuming without accepting stale writes or replies`, () => {
    const store = new Store();
    const messages: string[] = [];
    const ctx = { store, t: () => "changed", toast: (s: string) => messages.push(s) } as unknown as AppContext;
    const token = (routerRevision: string, capturedAtMs = 10) => ({ routerRevision, capturedAtMs });
    const set = (id: string, time?: number) => store.update({ [section]: token(id, time) }, [section]);
    set("old");
    const write = sameRouter(ctx);
    const refresh = sameRouter(ctx, section);
    const next = token("resumed", 20);
    assert.ok(refresh(next), "the current REST refresh can advance a stale observation when SSE is down");
    assert.ok(!write(next), "a write still requires the exact original observation");
    set("resumed", 20);
    assert.ok(refresh(next), "the matching new SSE snapshot can arrive first");
    assert.ok(!write());
    assert.ok(!refresh(token("old")), "do not replace the new snapshot");
    const older = sameRouter(ctx, section);
    set("resumed", 30);
    assert.ok(!older(next), "a newer snapshot wins on the same connection");
    const delayed = sameRouter(ctx, section);
    store.apply(reduceSseEvent(store.state, { name: "router:changed", data: {} }));
    set("resumed", 20);
    assert.ok(!delayed(next));
    assert.equal(messages.at(-1), "changed");
  });

  for (const mode of ["startup", "reconnect", "topology push", "settings push", "cleared"] as const) {
    it(`applies compatible cached router snapshots together on ${mode}`, () => {
      const store = new Store();
      const stamp = (routerRevision: string, capturedAtMs: number) => ({ routerRevision, capturedAtMs }) as never;
      const old = stamp("a", 10), fresh = stamp("b", 20);
      if (mode === "reconnect") store.update({ topology: old, settings: old, accessControl: old }, ["topology"]);
      const before = store.state;
      const push = stamp("c", 30);
      if (mode === "topology push") store.update({ topology: push }, ["topology"]);
      if (mode === "settings push") store.update({ settings: push }, ["settings"]);
      if (mode === "cleared") store.apply(reduceSseEvent(store.state, { name: "settings:invalidated", data: {} }));
      store.loadSnapshots(before, {
        topology: fresh, settings: mode === "cleared" ? fresh : old, accessControl: fresh, accessGuard: {} as never,
      });
      const pushed = mode.endsWith("push");
      assert.equal(store.state.topology, mode === "topology push" ? push : pushed ? null : fresh);
      assert.equal(store.state.accessControl, pushed ? null : fresh);
      assert.equal(store.state.settings, mode === "settings push" ? push : null);
      assert.equal(store.state.accessGuard === null, pushed);
    });
  }

  for (const mode of ["upnp", "dmz", "ip", "url", "ping", "read"] as const) {
    it(`warns after a switch was submitted but settings could not be verified (${mode})`, async () => {
      const store = new Store();
      const messages: string[] = [];
      const ctx = { store, words: { access: {} }, t: (key: string) => key,
        tr: { template: (_: unknown, key: string) => key }, toast: (s: string) => messages.push(s),
      } as unknown as AppContext;
      const initial = { capturedAtMs: 99, routerRevision: "same" } as never;
      store.update({ settings: initial }, ["settings"]);
      const check = sameRouter(ctx, "settingsReply");
      const accept = settingsReply(ctx, mode === "read");
      assert.ok(SSE_EVENT_NAMES.includes("settings:invalidated"));
      if (mode !== "read") store.apply(reduceSseEvent(store.state, { name: "settings:invalidated", data: {} }));
      if (mode !== "read") assert.equal(store.state.settings, null);
      await accept(null, mode === "ip" ? "ipFilterSwitch" : mode === "url" ? "urlFilterSwitch" : mode === "ping" ? "wanPortPingSwitch" : undefined);
      assert.deepEqual(messages, mode === "read" ? [] : ["fw_unverified"]);
      if (mode !== "read") assert.equal(check(initial), false);
    });
  }

  it("uses newly read firewall switches without dropping unrelated controls on the same router", () => {
    const store = new Store();
    const settings = { routerRevision: "same", capturedAtMs: 1, upnpEnabled: true,
      firewall: { mainSwitch: true, macFilterSwitch: false, ipFilterSwitch: false } };
    const accessControl = { routerRevision: "same", capturedAtMs: 2, firewallMacFilter: { mainSwitch: true, macFilterSwitch: true } };
    store.loadSnapshots(store.state, { settings: settings as never, accessControl: accessControl as never });
    assert.equal(store.state.settings?.upnpEnabled, true);
    assert.deepEqual(store.state.settings?.firewall, { mainSwitch: true, macFilterSwitch: true, ipFilterSwitch: false });
    assert.equal(store.state.accessControl, accessControl);
    assert.equal(store.state.settings?.capturedAtMs, 1);
    store.update({ accessControl: { ...accessControl, capturedAtMs: 3, firewallMacFilter: { mainSwitch: null, macFilterSwitch: null } } as never }, ["accessControl"]);
    assert.equal(store.state.settings, null);
  });

  for (const mode of ["missing list", "no settings", "different", "stale", "newer", "same time", "newer list", "read"] as const) {
    it(`keeps the firewall switch and enforcement consistent on a delayed settings reply (${mode})`, async () => {
      const store = new Store();
      const messages: string[] = [];
      const stamp = (capturedAtMs: number) => ({ routerRevision: "same", capturedAtMs });
      const toggles = (active: boolean) => ({ mainSwitch: true, macFilterSwitch: active });
      const settings = (t: number, active: boolean) => ({ ...stamp(t), firewall: toggles(active) }) as never;
      const access = (t: number, active: boolean) => ({ ...stamp(t), firewallMacFilter: toggles(active) }) as never;
      const publish = (t: number, active: boolean) => {
        store.update({ settings: settings(t, active) }, ["settings"]);
        store.update({ accessControl: access(t, active) }, ["accessControl"]);
      };
      publish(10, false);
      const ctx = { store, words: { access: {} }, t: (key: string) => key,
        tr: { template: (_: unknown, key: string) => key },
        toast: (s: string) => messages.push(s),
        api: { accessControl: async () => {
          if (mode === "missing list") throw new Error("read failed");
          if (mode === "newer list") publish(30, false);
          return { accessControl: access(mode === "stale" ? 10 : 20, mode !== "different" && mode !== "stale") };
        } },
      } as unknown as AppContext;
      const accept = settingsReply(ctx, mode === "read");
      if (mode === "newer" || mode === "same time") publish(mode === "newer" ? 30 : 20, false);
      await accept(mode === "no settings" ? null : settings(20, true), mode === "read" ? undefined : "macFilterSwitch");
      const unavailable = ["missing list", "no settings", "different", "stale"].includes(mode);
      assert.equal(store.state.settings?.firewall.macFilterSwitch, mode === "no settings" ? undefined : unavailable || mode === "read");
      assert.equal(store.state.accessControl?.firewallMacFilter?.macFilterSwitch, unavailable ? undefined : mode === "read");
      if (unavailable) assert.ok(messages.length > 0);
    });
  }

  for (const live of [false, true]) it(`does not suggest retrying a verified nickname when the list cannot refresh (live ${live})`, async () => {
    const store = new Store();
    if (live) store.update({ sse: { ...store.state.sse, state: "live" } }, ["sse"]);
    let reads = 0;
    const messages: string[] = [];
    const ctx = { store, t: (key: string) => key, toast: (message: string) => messages.push(message),
      api: { topology: async () => { reads++; throw new Error("offline"); } },
    } as unknown as AppContext;
    await finishNickname(ctx, sameRouter(ctx), { verified: true, changed: true }, () => true);
    assert.equal(reads, 1);
    assert.deepEqual(messages, ["topo.name_reload"]);
  });

  it("keeps a pushed nickname over an earlier topology refresh with the same timestamp", () => {
    const store = new Store();
    const ctx = { store, t: () => "changed", toast: () => {} } as unknown as AppContext;
    const frame = (revision: string) => ({ routerRevision: "same", capturedAtMs: 40, hosts: [{ nickname: { revision } }] });
    const check = sameRouter(ctx, "topology");
    const push = (id: string) => store.apply(reduceSseEvent(store.state, { name: "topology", data: frame(id) as never }));
    push("original");
    assert.ok(check(frame("original")));
    push("renamed");
    assert.ok(!check(frame("original")));
    assert.ok(check(frame("renamed")));
  });

  for (const race of ["first", "single", "second", "same time", "readback", "none", "identical first", "identical second", "wifi changed", "missing"]) it(`honors later list changes during a device block (race ${race})`, async () => {
    const store = new Store();
    const macAddress = "02:00:5E:10:00:01";
    const routerRevision = "same";
    const frame = (ms: number, blocked: boolean, wifi = false): NonNullable<typeof store.state.accessControl> => ({
      capturedAtIso: new Date(ms).toISOString(), capturedAtMs: ms, routerRevision,
      wifiMacFilter: { enabled: true, policy: "deny", maxEntries: 8, allowList: [], denyList: wifi ? [{ macAddress, name: "" }] : [] },
      firewallMacFilter: { policy: "deny", entries: blocked ? [{ macAddress, active: true }] : [], revision: blocked ? "f1" : "f0", maxEntries: 8, mainSwitch: true, macFilterSwitch: true },
      timeRules: { supported: true, maxRules: 8, rules: [] },
    });
    const push = (value: ReturnType<typeof frame>) => store.apply(reduceSseEvent(store.state, { name: "access-control", data: value }));
    push(frame(10, false));
    let calls = 0;
    const messages: string[] = [];
    const ctx = {
      store, words: { access: {} }, t: (key: string) => key,
      tr: { template: (_: unknown, key: string) => key },
      toast: (message: string) => messages.push(message),
    } as unknown as AppContext;
    const current = sameRouter(ctx, "accessReply");
    const result = (accessControl: ReturnType<typeof frame>) => ({ ok: true as const, changed: true, verified: true, accessControl, alsoBlocked: [] });
    push(frame(20, true));
    if (race === "first" || race === "single" || race === "same time") push(frame(race === "same time" ? 20 : 30, false));
    if (race === "identical first") push(frame(30, true));
    if (race === "wifi changed") push(frame(30, true, true));
    if (race === "missing") push({ ...frame(30, true), wifiUnavailable: true });
    const successful = race === "none" || race.startsWith("identical");
    await finishFirewallChange(ctx, current, result(frame(20, true)), race === "single" ? undefined : {
      expectedRouter: routerRevision, policy: "deny", macAddress, block: true,
      send: async () => {
        calls++;
        if (race === "identical first") assert.equal(store.state.accessControl?.capturedAtMs, 30);
        const accessControl = frame(40, race !== "readback", true);
        push(accessControl);
        if (race === "second") push(frame(50, false, true));
        if (race === "identical second") push(frame(50, true, true));
        return result(accessControl);
      },
    });
    assert.equal(calls, successful || race === "second" || race === "readback" ? 1 : 0);
    if (race === "identical second") assert.equal(store.state.accessControl?.capturedAtMs, 50);
    assert.equal(store.state.accessControl?.firewallMacFilter?.revision, successful || race === "wifi changed" || race === "missing" ? "f1" : "f0");
    assert.equal(messages.includes("fw_dual_done"), successful);
    assert.ok(messages.length > 0);
  });

  for (const name of ["access-control", "topology", "settings"] as const) {
    it(`ignores an older ${name} event already overtaken by a read from the same router`, () => {
      const field = name === "access-control" ? "accessControl" : name;
      const frame = (routerRevision: string, capturedAtMs: number) => ({ routerRevision, capturedAtMs }) as never;
      const store = new Store();
      const push = (data: never) => store.apply(reduceSseEvent(store.state, { name, data }));
      let updates = 0;
      store.subscribe(field, () => { updates++; });
      const read = frame("current", 30);
      store.update({ [field]: read }, [field]);
      push(frame("current", 20));
      assert.equal(store.state[field], read);
      assert.equal(updates, 1, "an older frame cannot disturb a draft");
      for (const next of [frame("current", 30), frame("current", 40), frame("replacement", 10)]) {
        push(next);
        assert.equal(store.state[field], next, "a tie, a newer sample or a router change still applies");
      }
    });
  }

  it("merges a late initial list independently from the caller seen before a topology push", () => {
    const initialGuard = { requesterMac: null, daemonHostMac: null };
    const recent = { requesterMac: "02:00:5E:10:00:03", daemonHostMac: null };
    const onRouter = (capturedAtMs: number) => ({ routerRevision: "same", capturedAtMs }) as never;
    for (const reconnect of [false, true]) for (const guardFirst of [true, false]) {
      const store = new Store();
      if (reconnect) store.update({ topology: onRouter(1), accessControl: onRouter(1), accessGuard: initialGuard }, ["topology", "accessControl"]);
      const before = store.state;
      const latest = onRouter(3);
      store.apply(reduceSseEvent(store.state, { name: "topology", data: latest }));
      if (guardFirst) store.update({ accessGuard: recent }, ["accessControl"]);
      const control = onRouter(2);
      store.loadSnapshots(before, { topology: onRouter(2), accessControl: control, accessGuard: { ...initialGuard } });
      assert.equal(store.state.topology, latest);
      assert.equal(store.state.accessControl, control);
      assert.equal(store.state.accessGuard, guardFirst ? recent : before.accessGuard);
    }
  });

  it("keeps nearby cells that arrived while an earlier list was on its way", () => {
    const store = new Store();
    const [older, found] = [{ totalCount: 2 }, { totalCount: 3 }] as never[];
    const topics: string[] = [];
    store.subscribe("neighbors", () => topics.push("neighbors"));
    let before = store.state;
    store.loadSnapshots(before, { neighbors: older });
    assert.equal(store.state.neighbors, older, "nothing newer: the loaded list");
    assert.deepEqual(topics, ["neighbors"]);
    before = store.state;
    store.update({ neighbors: found }, ["neighbors"]);
    store.loadSnapshots(before, { neighbors: older, topology: { routerRevision: "a", capturedAtMs: 1 } as never });
    assert.equal(store.state.neighbors, found, "a scan's answer is newer than a request sent before it");
  });

  it("clears the old router's devices and guards even when the new list arrives first", () => {
    const store = new Store();
    const guard = { requesterMac: "02:00:5E:10:00:01", daemonHostMac: null };
    const a = { routerRevision: "a" } as never;
    const b = { routerRevision: "b" } as never;
    const seed = () => store.update({ topology: a, accessControl: a, accessGuard: guard, settings: a }, ["topology", "accessControl", "settings"]);
    seed();
    store.apply(reduceSseEvent(store.state, { name: "speed", data: { tsMs: 100, downloadBps: 80_000, uploadBps: 12_000 } as never }));
    let changed = 0;
    store.subscribe("live", () => { changed++; });
    store.apply(reduceSseEvent(store.state, { name: "router:changed", data: {} }));
    assert.equal(changed, 1);
    assert.deepEqual(store.state.live, []);
    assert.deepEqual([store.state.topology, store.state.accessGuard, store.state.accessControl, store.state.settings], [null, null, null, null]);
    // The change itself may have been missed while the browser was offline.
    seed();
    store.apply(reduceSseEvent(store.state, { name: "access-control", data: b }));
    assert.deepEqual([store.state.topology, store.state.accessGuard, store.state.accessControl], [null, null, b]);
    store.update({ accessControl: b, accessGuard: guard }, ["accessControl"]);
    store.apply(reduceSseEvent(store.state, { name: "topology", data: b }));
    assert.deepEqual([store.state.topology, store.state.accessGuard, store.state.accessControl], [b, guard, b]);
    store.update({ topology: a }, ["topology"]);
    assert.deepEqual([store.state.accessControl, store.state.accessGuard], [null, null]);
  });

  it("notifies each subscriber once per update and stops after unsubscribe", () => {
    const store = new Store();
    let calls = 0;
    const off = store.subscribe(["telemetry", "live"], () => (calls += 1));
    store.update({ telemetry: null }, ["telemetry", "live"]);
    store.apply({ patch: {}, topics: [] });
    store.subscribe("sms", () => undefined);
    off();
    store.update({}, ["telemetry"]);
    assert.equal(calls, 1);
    assert.equal(unreadBadgeCount(SMS_STATUS), 3);
    assert.equal(unreadBadgeCount(null), 0);
    assert.equal(unreadBadgeCount({ ...SMS_STATUS, unreadOnCpe: null }), 2);
  });
});

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
    const full = path.join(dir, ent.name);
    return ent.isDirectory() ? sourceFiles(full) : ent.name.endsWith(".ts") ? [full] : [];
  });
}

describe("web shell: markup and source guards", () => {
  it("translates every data-i18n key used in index.html", () => {
    const html = fs.readFileSync("web/index.html", "utf8");
    const keys = [...html.matchAll(/data-i18n(?:-placeholder|-title|-aria)?="([^"]+)"/g)].map((m) => m[1] ?? "");
    assert.ok(keys.length > 10);
    for (const key of keys) assert.ok(Object.hasOwn(zhCN, key), `index.html uses unknown key ${key}`);
  });

  it("keeps index.html free of inline scripts and external origins (CSP script-src 'self', offline)", () => {
    const html = fs.readFileSync("web/index.html", "utf8");
    for (const tag of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
      assert.match(tag[0], /\ssrc="\{\{[A-Z_]+\}\}"/, "every script must be an external same-origin file");
      assert.equal((tag[1] ?? "").trim(), "", "inline script body");
    }
    // Only links out (opened on click): the repository, its GitHub Sponsors page and the author's site
    assert.doesNotMatch(html, /(?:src|href)="(?:https?:)?\/\/(?!github\.com\/(?:sponsors\/)?cky008|iocky\.com\/")/i, "no CDN or remote asset");
  });

  it("builds every dialog's click-outside layer with the shared helper (translated, out of the tab order)", () => {
    const dom = fs.readFileSync("web/src/ui/dom.ts", "utf8");
    assert.match(dom, /export function modalBackdrop\(label: string\)/);
    assert.match(dom, /tabindex: "-1"/);
    for (const file of sourceFiles("web/src/ui")) {
      if (file.endsWith(path.join("ui", "dom.ts"))) continue;
      assert.doesNotMatch(fs.readFileSync(file, "utf8"), /"modal-backdrop"/, `${file}: use modalBackdrop(ctx.t("common.close"))`);
    }
  });

  it("never writes HTML from strings and never imports Node built-ins in browser code", () => {
    for (const file of sourceFiles("web/src")) {
      const text = fs.readFileSync(file, "utf8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "");
      assert.doesNotMatch(text, /\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write\(|new Function\(|\beval\(/, file);
      assert.doesNotMatch(text, /from\s+"node:/, file);
    }
  });
});
