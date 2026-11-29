import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TOAST_DURATION_MS, TOAST_LIMIT, toastDuration, toastToEvict } from "../web/src/core/feedback.ts";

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
