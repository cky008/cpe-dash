import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { ON_DEMAND_REFRESH_MIN_GAP_MS } from "../src/cpe-monitor.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { mockConnection } from "./helpers/connection.ts";
import { createMockSmsCpe } from "./helpers/mock-sms-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

describe("a telemetry refresh someone asks for", () => {
  it("answers with the snapshot just read when one was read under 2 s ago, and reads anew after that or after a write", async () => {
    let logins = 0;
    const mock = createMockSmsCpe({
      intercept: (p) => {
        if (p === "/api/user/state-login") logins++;
        return undefined;
      },
    });
    const dir = tempDir("fengsui-on-demand-");
    let mono = 0;
    const core = createFengSuiCore({
      connection: mockConnection(mock),
      stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "on_demand_key" }),
      timeseries: new TimeSeriesRingBuffer({ retentionHours: 24 }),
      pollIntervalMs: 60_000,
      monotonicNow: () => mono,
    });
    const asked = { reuseWithinMs: ON_DEMAND_REFRESH_MIN_GAP_MS };
    try {
      core.monitor.init();
      const first = await core.monitor.refreshTelemetry(asked);
      assert.ok(first);
      assert.equal(logins, 1);

      // An agent calling in a loop: the same snapshot, no new session
      mono += 1500;
      assert.equal(await core.monitor.refreshTelemetry(asked), core.monitor.getCachedTelemetry());
      assert.equal(logins, 1);

      // Two seconds on, a new one
      mono += 600;
      const second = await core.monitor.refreshTelemetry(asked);
      assert.equal(logins, 2);
      assert.notEqual(second, first);

      // A write in between: the next refresh reads what it changed, however soon
      await core.controls.reconnectCellular();
      const loginsAfterWrite = logins;
      mono += 100;
      await core.monitor.refreshTelemetry(asked);
      assert.equal(logins, loginsAfterWrite + 1);

      // The background poll and the reads after a write never reuse
      mono += 100;
      await core.monitor.refreshTelemetry();
      assert.equal(logins, loginsAfterWrite + 2);
    } finally {
      await stopFengSuiCore(core);
      removeTempDir(dir);
    }
  });
});
