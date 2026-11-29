import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { INTENT_EVENTS, prefetchOnIntent } from "../web/src/core/prefetch.ts";

type Listener = (event: { target: unknown }) => void;

function fakeDocument(): { on: (type: string, listener: Listener) => void; fire: (type: string, target: unknown) => void; types: string[] } {
  const listeners: Array<[string, Listener]> = [];
  return {
    on: (type, listener) => void listeners.push([type, listener]),
    fire: (type, target) => {
      for (const [t, listener] of listeners) if (t === type) listener({ target });
    },
    get types() {
      return listeners.map(([t]) => t);
    },
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("lazy dialogs fetched on intent", () => {
  it("starts a dialog's download when a press looks likely, once", async () => {
    const doc = fakeDocument();
    let loads = 0;
    prefetchOnIntent(doc.on, (target) => (typeof target === "string" ? target : undefined), { "open-settings": async () => void (loads += 1) });
    assert.deepEqual(doc.types, [...INTENT_EVENTS], "pointer over, keyboard focus and the start of a touch");
    doc.fire("pointerover", "open-settings");
    doc.fire("focusin", "open-settings");
    doc.fire("touchstart", "open-settings");
    await settle();
    assert.equal(loads, 1);
  });

  it("ignores everything that is not a lazy dialog's button, and tries again after a failed download", async () => {
    const doc = fakeDocument();
    let attempts = 0;
    prefetchOnIntent(doc.on, (target) => (typeof target === "string" ? target : undefined), {
      "open-controls": async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("offline");
      },
    });
    doc.fire("pointerover", "toggle-privacy");
    doc.fire("pointerover", null);
    assert.equal(attempts, 0);
    doc.fire("pointerover", "open-controls");
    await settle();
    doc.fire("pointerover", "open-controls");
    await settle();
    doc.fire("pointerover", "open-controls");
    await settle();
    assert.equal(attempts, 2, "a failed fetch is tried again on the next hint, a good one is not");
  });
});
