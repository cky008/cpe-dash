import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { riskyChange, saveQueue } from "../web/src/core/settings-guard.ts";

/** A request that ends when the test says so. */
function deferred(): { promise: Promise<void>; resolve(): void; reject(err: Error): void } {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("the settings dialog's saves", () => {
  it("sends a change made while a save is on its way with the next request, merged, never dropped", async () => {
    const sent: Array<Record<string, number>> = [];
    const requests: Array<ReturnType<typeof deferred>> = [];
    let settled = 0;
    const queue = saveQueue<Record<string, number>>(
      (body) => {
        sent.push(body);
        const request = deferred();
        requests.push(request);
        return request.promise;
      },
      () => (settled += 1)
    );
    queue.save({ a: 1 });
    assert.equal(queue.busy, true);
    queue.save({ b: 2 });
    queue.save({ b: 3, c: 4 });
    assert.deepEqual(sent, [{ a: 1 }], "one request at a time");
    requests[0]?.resolve();
    await tick();
    assert.deepEqual(sent, [{ a: 1 }, { b: 3, c: 4 }], "the later value of a setting wins");
    assert.equal(settled, 0, "nothing is redrawn while a change still waits");
    requests[1]?.resolve();
    await tick();
    assert.equal(settled, 1);
    assert.equal(queue.busy, false);
  });

  it("goes on with what waits after a refused save", async () => {
    const sent: Array<Record<string, number>> = [];
    let first = true;
    let settled = 0;
    const queue = saveQueue<Record<string, number>>(
      (body) => {
        sent.push(body);
        if (first) {
          first = false;
          return Promise.reject(new Error("refused"));
        }
        return Promise.resolve();
      },
      () => (settled += 1)
    );
    queue.save({ a: 1 });
    queue.save({ b: 2 });
    await tick();
    await tick();
    assert.deepEqual(sent, [{ a: 1 }, { b: 2 }]);
    assert.equal(settled, 1);
  });
});

describe("the behaviour changes asked about first", () => {
  it("asks before a shorter trash clears what is older, and before the trash keeps nothing", () => {
    assert.deepEqual(riskyChange("smsTrashDays", 3, 30), { kind: "trash-shorter", days: 3 });
    assert.deepEqual(riskyChange("smsTrashDays", 0, 30), { kind: "trash-off" });
    assert.equal(riskyChange("smsTrashDays", 60, 30), null, "a longer trash clears nothing");
    assert.equal(riskyChange("smsTrashDays", 30, 30), null);
    assert.equal(riskyChange("smsTrashDays", 7, 0), null, "an empty trash has nothing to clear");
  });

  it("asks before agents and tokens get more, not before they get less", () => {
    assert.deepEqual(riskyChange("agentWrites", true, false), { kind: "agent-writes" });
    assert.equal(riskyChange("agentWrites", false, true), null);
    assert.deepEqual(riskyChange("agentAccessControl", true, false), { kind: "agent-access" });
    assert.equal(riskyChange("agentAccessControl", false, true), null);
    assert.deepEqual(riskyChange("agentSms", "full", "read"), { kind: "agent-sms-full" });
    assert.equal(riskyChange("agentSms", "read", "full"), null);
    assert.deepEqual(riskyChange("agentSmsSendPolicy", "any", "known"), { kind: "send-any" });
    assert.equal(riskyChange("agentSmsSendPolicy", "known", "any"), null);
    assert.deepEqual(riskyChange("redactApi", false, true), { kind: "unmask" });
    assert.equal(riskyChange("redactApi", true, false), null);
    assert.equal(riskyChange("alertsEnabled", false, true), null, "other settings are saved as they are");
  });
});
