import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { saveQueue } from "../web/src/core/settings-guard.ts";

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
