import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChunkLoadError, TOAST_DURATION_MS, TOAST_LIMIT, lazyLoad, loaded, onFailedLoad, serialQueue, toastDuration, toastToEvict } from "../web/src/core/feedback.ts";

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

describe("a lazily loaded panel", () => {
  it("loads once and hands out the same module after that", async () => {
    let loads = 0;
    const load = lazyLoad(async () => ({ id: ++loads }), () => assert.fail("no error"));
    const [a, b] = await Promise.all([load(), load()]);
    assert.equal(a, b);
    assert.equal((await load()).id, 1);
    assert.equal(loads, 1);
  });

  it("says when it could not load, and tries again on the next call", async () => {
    let attempts = 0;
    const errors: unknown[] = [];
    const load = lazyLoad(async () => {
      attempts++;
      if (attempts === 1) throw new Error("chunk 404");
      return "panel";
    }, (error) => errors.push(error));
    await assert.rejects(load(), /chunk 404/);
    assert.equal(errors.length, 1);
    assert.equal(await load(), "panel");
    assert.equal(attempts, 2);
  });

  it("names a part of the console that did not arrive, whatever the browser called the failure, and keeps the cause", async () => {
    assert.equal(await loaded(Promise.resolve("panel")), "panel");
    // Chrome, Firefox and Safari each word a failed import in their own way: none of it is shown
    for (const cause of [new TypeError("Failed to fetch dynamically imported module: https://cpe.example.com/assets/chunk.OLD.js"), new TypeError("error loading dynamically imported module"), new TypeError("Importing a module script failed."), "offline"]) {
      const error = await loaded(Promise.reject(cause)).then(() => assert.fail("loaded"), (e: unknown) => e);
      assert.ok(error instanceof ChunkLoadError);
      assert.equal(error.cause, cause);
      assert.equal(error.name, "ChunkLoadError");
      assert.doesNotMatch(error.message, /chunk\.OLD|example\.com/);
    }
    // Wrapped once: a panel that loads its words through the same door stays one error
    const inner = new ChunkLoadError(new Error("404"));
    assert.equal(await loaded(Promise.reject(inner)).catch((e: unknown) => e), inner);
  });

  it("tells whoever listens of each part that did not load, once, and no longer after they stop listening", async () => {
    let heard = 0;
    const stop = onFailedLoad(() => {
      heard++;
    });
    await loaded(Promise.resolve("panel"));
    assert.equal(heard, 0, "a part that loaded is nothing to tell");
    const first = await loaded(Promise.reject(new TypeError("Failed to fetch dynamically imported module"))).catch((e: unknown) => e);
    assert.equal(heard, 1);
    // The same failure passing a second door (a panel and its words) is told once
    await loaded(Promise.reject(first)).catch(() => undefined);
    assert.equal(heard, 1);
    stop();
    await loaded(Promise.reject(new Error("404"))).catch(() => undefined);
    assert.equal(heard, 1);
  });
});
