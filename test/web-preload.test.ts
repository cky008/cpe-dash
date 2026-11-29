import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type KeyValueStorage } from "../web/src/core/prefs.ts";
import { PRELOAD_META, SIGNED_IN_KEY, type PreloadDocument, preloadSignedInChunks, preloadUrls, rememberSignedIn } from "../web/src/core/preload.ts";

function memoryStorage(entries: Record<string, string> = {}): KeyValueStorage & { map: Map<string, string> } {
  const map = new Map(Object.entries(entries));
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
}

const BLOCKED: KeyValueStorage = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("SecurityError");
  },
  removeItem: () => {
    throw new Error("SecurityError");
  },
};

/** The little of a document the boot script touches: the build's meta tag and appending links to <head>. */
function fakeDocument(content: string | null): PreloadDocument & { links: Array<{ rel: string; href: string }> } {
  const links: Array<{ rel: string; href: string }> = [];
  return {
    links,
    querySelector: (selector) => (selector === `meta[name="${PRELOAD_META}"]` && content !== null ? { content } : null),
    createElement: () => ({ rel: "", href: "" }),
    head: { appendChild: (link) => void links.push({ rel: link.rel, href: link.href }) },
  };
}

describe("module preloads for a signed-in console", () => {
  it("reads only the build's own chunk addresses from the meta tag", () => {
    assert.deepEqual(preloadUrls("/assets/chunk.ABCDEFGH.js /assets/chunk.IJKLMNOP.js"), ["/assets/chunk.ABCDEFGH.js", "/assets/chunk.IJKLMNOP.js"]);
    // The static demo's build uses relative addresses
    assert.deepEqual(preloadUrls("assets/chunk.ABCDEFGH.js"), ["assets/chunk.ABCDEFGH.js"]);
    assert.deepEqual(preloadUrls(""), []);
    // Anything that is not a script under assets/ is ignored: another origin, a path out of assets/, a stylesheet
    assert.deepEqual(preloadUrls("https://example.com/x.js //evil/x.js /assets/../x.js /assets/app.css /other/chunk.js /assets/chunk.ABCDEFGH.js"), ["/assets/chunk.ABCDEFGH.js"]);
  });

  it("asks for the console's chunks only when the last visit ended signed in", () => {
    const meta = "/assets/chunk.ABCDEFGH.js /assets/chunk.IJKLMNOP.js";
    const signedOut = fakeDocument(meta);
    assert.equal(preloadSignedInChunks(signedOut, memoryStorage()), 0);
    assert.deepEqual(signedOut.links, []);

    const signedIn = fakeDocument(meta);
    assert.equal(preloadSignedInChunks(signedIn, memoryStorage({ [SIGNED_IN_KEY]: "1" })), 2);
    assert.deepEqual(signedIn.links, [
      { rel: "modulepreload", href: "/assets/chunk.ABCDEFGH.js" },
      { rel: "modulepreload", href: "/assets/chunk.IJKLMNOP.js" },
    ]);
  });

  it("does nothing without the meta tag, with a stray value, or with storage blocked", () => {
    assert.equal(preloadSignedInChunks(fakeDocument(null), memoryStorage({ [SIGNED_IN_KEY]: "1" })), 0);
    assert.equal(preloadSignedInChunks(fakeDocument("/assets/chunk.ABCDEFGH.js"), memoryStorage({ [SIGNED_IN_KEY]: "yes" })), 0);
    assert.equal(preloadSignedInChunks(fakeDocument("/assets/chunk.ABCDEFGH.js"), BLOCKED), 0);
  });

  it("remembers signing in and out, and never throws when storage is blocked", () => {
    const storage = memoryStorage();
    rememberSignedIn(storage, true);
    assert.equal(storage.map.get(SIGNED_IN_KEY), "1");
    rememberSignedIn(storage, false);
    assert.equal(storage.map.has(SIGNED_IN_KEY), false);
    assert.doesNotThrow(() => rememberSignedIn(BLOCKED, true));
  });
});
