import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type PageTransition, closeStreamsForBackForwardCache } from "../web/src/core/page-lifecycle.ts";

function fakeWindow(): { on: (type: "pagehide" | "pageshow", listener: (event: PageTransition) => void) => void; fire: (type: "pagehide" | "pageshow", persisted: boolean) => void } {
  const listeners = new Map<string, Array<(event: PageTransition) => void>>();
  return {
    on: (type, listener) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    fire: (type, persisted) => {
      for (const listener of listeners.get(type) ?? []) listener({ persisted });
    },
  };
}

describe("the event stream and the back/forward cache", () => {
  it("closes the stream when the page goes into the cache and reopens it when the page comes back", () => {
    const page = fakeWindow();
    const calls: string[] = [];
    closeStreamsForBackForwardCache(page.on, { stop: () => calls.push("stop"), restart: () => calls.push("restart"), running: () => true });
    page.fire("pagehide", true);
    page.fire("pageshow", true);
    assert.deepEqual(calls, ["stop", "restart"]);
  });

  it("leaves an ordinary load or unload alone, and does not open a stream for the sign-in page", () => {
    const page = fakeWindow();
    const calls: string[] = [];
    let signedIn = true;
    closeStreamsForBackForwardCache(page.on, { stop: () => calls.push("stop"), restart: () => calls.push("restart"), running: () => signedIn });
    // Not going into the cache: the page is being thrown away and the browser closes the stream itself
    page.fire("pagehide", false);
    // The first load of a page, not a restore
    page.fire("pageshow", false);
    assert.deepEqual(calls, []);
    signedIn = false;
    page.fire("pagehide", true);
    page.fire("pageshow", true);
    assert.deepEqual(calls, ["stop"], "restored on the sign-in page: nothing to reopen");
  });
});
