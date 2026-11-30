import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ListenerFailureLog } from "../src/listener-failures.ts";

describe("ListenerFailureLog", () => {
  it("logs each event's first failure, then once a minute with how many it left out", () => {
    let now = 0;
    const lines: string[] = [];
    const failures = new ListenerFailureLog("monitor", (line) => lines.push(line), { now: () => now });
    failures.report("telemetry", new Error("boom"));
    now = 1_000;
    failures.report("telemetry", new Error("boom"));
    failures.report("speed", "not an Error");
    now = 30_000;
    failures.report("telemetry", new Error("boom"));
    now = 61_000;
    failures.report("telemetry", new Error("boom again"));
    now = 200_000;
    failures.report("telemetry", new Error("once more"));
    assert.deepEqual(lines, [
      '[fengsui] A listener of the monitor\'s "telemetry" event failed: boom',
      '[fengsui] A listener of the monitor\'s "speed" event failed: not an Error',
      '[fengsui] A listener of the monitor\'s "telemetry" event failed: boom again (it failed 2 more times since the last line about it)',
      '[fengsui] A listener of the monitor\'s "telemetry" event failed: once more',
    ]);
  });

  it("says one left-out failure in the singular, and survives a log that throws", () => {
    let now = 0;
    const lines: string[] = [];
    const failures = new ListenerFailureLog("scheduler", (line) => lines.push(line), { now: () => now, intervalMs: 10 });
    failures.report("alert", new Error("a"));
    now = 5;
    failures.report("alert", new Error("b"));
    now = 20;
    failures.report("alert", new Error("c"));
    assert.equal(lines[1], '[fengsui] A listener of the scheduler\'s "alert" event failed: c (it failed 1 more time since the last line about it)');

    const broken = new ListenerFailureLog("scheduler", () => {
      throw new Error("stderr is gone");
    });
    assert.doesNotThrow(() => broken.report("alert", new Error("x")));
  });
});
