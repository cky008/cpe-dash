import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TOAST_DURATION_MS, TOAST_LIMIT, serialQueue, toastDuration, toastToEvict } from "../web/src/core/feedback.ts";

describe("the console's toasts", () => {
  it("keep a warning or an error on screen longer than a success, so a failure can be read to the end", () => {
    assert.ok(TOAST_DURATION_MS.error >= 8000);
    assert.ok(TOAST_DURATION_MS.warning > TOAST_DURATION_MS.info);
    assert.ok(TOAST_DURATION_MS.success <= TOAST_DURATION_MS.info);
    assert.equal(toastDuration("info", "Saved"), TOAST_DURATION_MS.info);
  });

  it("stay longer for a long message, up to twice their tone's time", () => {
    const long = "x".repeat(120);
    assert.ok(toastDuration("error", long) > TOAST_DURATION_MS.error);
    assert.equal(toastDuration("info", "x".repeat(2000)), TOAST_DURATION_MS.info * 2);
    // Characters, not UTF-16 units: an emoji is one character
    assert.equal(toastDuration("info", "📶".repeat(40)), TOAST_DURATION_MS.info);
  });

  it("make room by dropping the oldest notice that is not an error", () => {
    assert.equal(toastToEvict(["info", "error"]), null, "room for more");
    assert.equal(toastToEvict(Array(TOAST_LIMIT).fill("info")), null);
    assert.equal(toastToEvict(["error", "info", "success", "info", "info"]), 1, "the error stays");
    assert.equal(toastToEvict(["error", "error", "error", "error", "error"]), 0, "only errors: the oldest goes");
    assert.equal(toastToEvict(["info", "info", "info"], 2), 0);
  });
});

describe("one confirmation at a time", () => {
  it("runs a second task only once the first has settled, whatever its outcome", async () => {
    const queue = serialQueue();
    const order: string[] = [];
    let releaseFirst = (): void => undefined;
    const first = queue(
      () =>
        new Promise<string>((resolve) => {
          order.push("first starts");
          releaseFirst = () => resolve("first");
        })
    );
    const second = queue(async () => {
      order.push("second starts");
      return "second";
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(order, ["first starts"], "the second waits");
    releaseFirst();
    assert.deepEqual(await Promise.all([first, second]), ["first", "second"]);
    assert.deepEqual(order, ["first starts", "second starts"]);
  });

  it("goes on after a task that failed", async () => {
    const queue = serialQueue();
    const failed = queue(async () => {
      throw new Error("boom");
    });
    const next = queue(async () => 42);
    await assert.rejects(failed, /boom/);
    assert.equal(await next, 42);
  });
});
