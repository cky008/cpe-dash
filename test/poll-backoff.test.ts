import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { mockConnection } from "./helpers/connection.ts";
import { createMockSmsCpe } from "./helpers/mock-sms-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

/** Lets the sessions a tick started run to their end (real timers: only `setInterval` is mocked). */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

describe("the background poll while the router is unreachable", () => {
  it("backs off to one try in 30 s, and polls at the normal interval again once the router answers", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let failing = true;
    let logins = 0;
    const mock = createMockSmsCpe({
      intercept: (p) => {
        if (p !== "/api/user/state-login") return undefined;
        logins++;
        if (failing) throw new TypeError("connect ECONNREFUSED 192.0.2.1:80");
        return undefined;
      },
    });
    const dir = tempDir("fengsui-poll-backoff-");
    let mono = 0;
    const core = createFengSuiCore({
      connection: mockConnection(mock),
      stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "backoff_key" }),
      timeseries: new TimeSeriesRingBuffer({ retentionHours: 24 }),
      pollIntervalMs: 5000,
      neighborScanIntervalMs: 3_600_000,
      monotonicNow: () => mono,
    });
    const tick = async (): Promise<void> => {
      mono += 5000;
      t.mock.timers.tick(5000);
      await settle();
    };
    try {
      core.monitor.start();
      await settle();
      assert.equal(core.scheduler.getStatus().mode, "cpe_unreachable");

      // A minute and five seconds of 5 s ticks: the first lost poll is followed by the next at the normal interval, then the
      // gaps grow (5, 10, 20, then 30 s): tries at 5 s, 10 s, 20 s and 40 s, not 13
      logins = 0;
      const triedAt: number[] = [];
      for (let i = 0; i < 13; i++) {
        const before = logins;
        await tick();
        if (logins > before) triedAt.push(mono / 1000);
        assert.equal(core.scheduler.getStatus().mode, "cpe_unreachable", "the offline alert still sees the router unreachable");
      }
      assert.deepEqual(triedAt, [5, 10, 20, 40]);

      // The router is back: a read someone asks for reaches it, and the next tick polls again
      failing = false;
      await core.monitor.refreshTelemetry();
      assert.equal(core.scheduler.getStatus().mode, "idle");
      logins = 0;
      await tick();
      await tick();
      assert.equal(logins, 2, "every tick polls once the router answers");
    } finally {
      await stopFengSuiCore(core);
      removeTempDir(dir);
    }
  });
});
