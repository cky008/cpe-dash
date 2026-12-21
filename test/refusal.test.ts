import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CpeControlValidationError, HttpPayloadError } from "../src/control-error.ts";
import { FengSuiMcpServer, type JsonRpcSuccessResponse } from "../src/mcp-server.ts";
import { refusalOf, restEnvelopeOf } from "../src/refusal.ts";
import {
  type AvoidanceBroadcastPayload,
  BrowserSessionYieldedError,
  CircuitBreakerOpenError,
  ConnectionChangedError,
  ConnectionPausedError,
  CpeNotConfiguredError,
  DeviceNotIdentifiedError,
  DeviceReadOnlyError,
  DeviceWriteDisabledError,
  PeerDaemonStandbyError,
  SchedulerQueueFullError,
  SchedulerStoppedError,
} from "../src/scheduler.ts";
import { TimeSeriesValidationError } from "../src/timeseries.ts";
import { createFengSuiCore } from "../src/core.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { mockConnection } from "./helpers/connection.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";
import path from "node:path";

/**
 * One table of refusals for every entrance: REST, MCP and Telegram read `refusal.ts`, so the same
 * error gets the same code, status and sentences everywhere (an MCP agent used to get
 * `CPE_EXECUTION_ERROR` for a daemon with no router connection, where REST said `CPE_NOT_CONFIGURED`).
 */

const PAUSE = { active: true, sinceIso: "2026-11-28T08:00:00.000Z", untilIso: "2026-11-28T08:30:00.000Z", blocked: null };
const BREAKER = { tripped: true, code: "108006", reason: "wrong password", trippedAtIso: "2026-11-28T08:00:00.000Z" };
const AVOIDANCE = { active: true } as unknown as AvoidanceBroadcastPayload;

const CASES: ReadonlyArray<[Error, string, number]> = [
  [new HttpPayloadError(413, "too large"), "BAD_PAYLOAD", 413],
  [new CpeControlValidationError("bad band"), "VALIDATION_ERROR", 400],
  [new TimeSeriesValidationError("bad range"), "VALIDATION_ERROR", 400],
  [new BrowserSessionYieldedError(), "BROWSER_SESSION_YIELDED", 409],
  [new CpeNotConfiguredError(), "CPE_NOT_CONFIGURED", 409],
  [new DeviceReadOnlyError("E5576-320", "bandLock"), "DEVICE_UNVERIFIED_READ_ONLY", 409],
  [new DeviceWriteDisabledError("E5576-320", "reboot"), "DEVICE_WRITE_DISABLED", 409],
  [new DeviceNotIdentifiedError(), "DEVICE_NOT_IDENTIFIED", 409],
  [new PeerDaemonStandbyError("192.168.8.44"), "PEER_DAEMON_ACTIVE", 409],
  [new ConnectionPausedError(PAUSE), "ROUTER_PAUSED", 409],
  [new ConnectionChangedError(), "CONNECTION_CHANGED", 409],
  [new CircuitBreakerOpenError(BREAKER), "CIRCUIT_BREAKER_OPEN", 423],
  [new SchedulerStoppedError(true), "WRITE_OUTCOME_UNKNOWN", 503],
  [new SchedulerStoppedError(), "QUEUE_FULL", 503],
  [new SchedulerQueueFullError(32), "QUEUE_FULL", 503],
];

describe("the shared refusal table", () => {
  it("reports storage failures without including native file names in the response", () => {
    const err = Object.assign(new Error("EACCES rename /private/example/store"), { path: "/private/example/store", syscall: "rename" });
    const refusal = refusalOf(err);
    assert.equal(refusal?.status, 500);
    assert.equal(refusal?.errorCode, "INTERNAL_ERROR");
    assert.doesNotMatch(JSON.stringify(restEnvelopeOf(refusal!)), /private|example|rename/);
  });

  it("gives each refusal its code and status, with its own English and Chinese sentences", () => {
    for (const [err, code, status] of CASES) {
      const refusal = refusalOf(err, { avoidance: () => AVOIDANCE });
      assert.ok(refusal, code);
      assert.equal(refusal.errorCode, code);
      assert.equal(refusal.status, status, code);
      const own = err as Error & { messageEn?: string; messageZh?: string };
      assert.equal(refusal.messageEn, own.messageEn ?? own.message, `${code}: the error's own English sentence`);
      assert.equal(refusal.messageZh, own.messageZh ?? null, `${code}: its Chinese one, when it has one`);
      if (refusal.messageZh !== null) assert.match(refusal.messageZh, /[一-鿿]/, `${code}: messageZh is Chinese`);
    }
    assert.deepEqual(refusalOf(new BrowserSessionYieldedError(), { avoidance: () => AVOIDANCE })?.details, { avoidance: AVOIDANCE });
    assert.deepEqual(refusalOf(new BrowserSessionYieldedError())?.details, {}, "no avoidance where nobody reads it");
  });

  it("leaves a router failure or a bug to the entrance", () => {
    assert.equal(refusalOf(new Error("CPE returned error 125003")), null);
    assert.equal(refusalOf(new TypeError("x is undefined")), null);
    assert.equal(refusalOf("thrown string"), null);
  });

  it("keeps the REST envelope of a yield as it has been, and every other one English first", () => {
    const yielded = refusalOf(new BrowserSessionYieldedError(), { avoidance: () => AVOIDANCE });
    assert.ok(yielded);
    const rest = restEnvelopeOf(yielded);
    assert.equal(rest.message, yielded.messageZh);
    assert.equal(rest.messageEn, yielded.messageEn);
    const paused = refusalOf(new ConnectionPausedError(PAUSE));
    assert.ok(paused);
    assert.deepEqual(restEnvelopeOf(paused), { ok: false, errorCode: "ROUTER_PAUSED", message: paused.messageEn, messageZh: paused.messageZh, pause: PAUSE });
    const disabled = refusalOf(new DeviceWriteDisabledError("E5576-320", "reboot"));
    assert.ok(disabled);
    assert.deepEqual(
      { ...restEnvelopeOf(disabled), message: "", messageZh: "" },
      { ok: false, errorCode: "DEVICE_WRITE_DISABLED", message: "", messageZh: "", model: "E5576-320", feature: "reboot" }
    );
  });

  it("answers an MCP tool with the same code REST gives, including a daemon with no router connection", async () => {
    const dir = tempDir("fengsui-refusal-");
    const stateStore = new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "refusal_test_password" });
    // No request reaches this router: every tool call below throws before any session
    const fetchImpl: typeof fetch = async () => {
      throw new Error("no router in this test");
    };
    const core = createFengSuiCore({
      connection: mockConnection({ password: "refusal_test_password", fetchImpl }),
      stateStore,
      timeseries: new TimeSeriesRingBuffer(),
      pollIntervalMs: 60_000,
      neighborScanIntervalMs: 120_000,
    });
    try {
      const server = new FengSuiMcpServer({ core, allowMutations: true });
      let id = 0;
      for (const [err, code] of CASES) {
        core.controls.lockBands = async () => {
          throw err;
        };
        id += 1;
        const res = (await server.handleRawJsonMessage(
          JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "lock_band", arguments: { lteBands: ["B1"], confirm: true } } })
        )) as JsonRpcSuccessResponse;
        const payload = res.result as { isError: boolean; structuredContent: Record<string, unknown> };
        assert.equal(payload.isError, true, code);
        assert.equal(payload.structuredContent["errorCode"], code);
        const refusal = refusalOf(err);
        assert.equal(payload.structuredContent["message"], refusal?.messageEn, `${code}: message is English on MCP`);
        if (refusal?.messageZh) assert.equal(payload.structuredContent["messageZh"], refusal.messageZh);
      }
    } finally {
      await core.scheduler.stop();
      removeTempDir(dir);
    }
  });
});
