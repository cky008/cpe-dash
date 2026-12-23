import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { ASK_AGAIN_MS, BUILD_META, NewBuildWatch, type PageUse, RECENT_TYPING_MS, buildNamed, buildOf, buildToReloadFor, mayReloadNow, typedLately } from "../web/src/core/new-build.ts";

const FREE: PageUse = { dialogOpen: false, typing: false, unsaved: false, writing: false };

/** A page with the watch's dependencies, each of them in the test's hands. */
function page(start: { own?: string | null; served?: string | null | Error; remembered?: string | null; use?: Partial<PageUse>; forgetful?: boolean } = {}) {
  const state = {
    own: start.own === undefined ? "aaaaaaaaaa" : start.own,
    served: start.served === undefined ? ("bbbbbbbbbb" as string | null | Error) : start.served,
    remembered: start.remembered ?? null,
    use: { ...FREE, ...start.use } as PageUse,
    now: 1_000_000,
    asked: 0,
    reloads: 0,
    waits: 0,
  };
  const watch = new NewBuildWatch({
    own: () => state.own,
    served: async () => {
      state.asked++;
      await Promise.resolve();
      if (state.served instanceof Error) throw state.served;
      return state.served;
    },
    remembered: () => state.remembered,
    remember: (build) => {
      if (start.forgetful) return false;
      state.remembered = build;
      return true;
    },
    now: () => state.now,
    use: () => state.use,
    reload: () => {
      state.reloads++;
    },
    waits: () => {
      state.waits++;
    },
  });
  return { state, watch };
}

describe("which console a page is", () => {
  it("reads the build a console page says it is, however the tag is written", () => {
    assert.equal(BUILD_META, "fengsui-build");
    assert.equal(buildOf('<head><meta name="fengsui-modulepreload" content="/assets/chunk.A.js" />\n    <meta name="fengsui-build" content="0123456789abcdef" />\n<script src="/assets/boot.ef11abc184.js"></script>'), "0123456789abcdef");
    // Something on the way that rewrites the page: other quotes, none, the attributes the other way round
    assert.equal(buildOf("<meta name='fengsui-build' content='0123456789ABCDEF'>"), "0123456789abcdef");
    assert.equal(buildOf("<meta name=fengsui-build content=0123456789abcdef>"), "0123456789abcdef");
    assert.equal(buildOf('<meta content="0123456789abcdef" name="fengsui-build"/>'), "0123456789abcdef");
  });

  it("names no build for a page that is not the console's: a proxy's sign-in page, an error page, nothing", () => {
    assert.equal(buildOf("<html><body>Sign in to continue</body></html>"), null);
    assert.equal(buildOf('<meta name="fengsui-modulepreload" content="0123456789abcdef" />'), null);
    assert.equal(buildOf('<meta name="fengsui-build-info" content="0123456789abcdef" />'), null);
    assert.equal(buildOf('<meta name="fengsui-build" />'), null);
    assert.equal(buildOf(""), null);
  });

  it("takes only a digest for a build's name", () => {
    assert.equal(buildNamed(" 0123456789ABCDEF "), "0123456789abcdef");
    for (const not of [null, undefined, "", "{{BUILD}}", "1.12.0", "0123", "0123456789abcdefg", "x".repeat(65)]) assert.equal(buildNamed(not), null, String(not));
    assert.equal(buildOf('<meta name="fengsui-build" content="{{BUILD}}" />'), null, "a page the build has not filled in");
  });

  it("is said by the page the build writes", () => {
    // The template leaves the place the build fills with a digest of the page and every hashed file it names
    const template = fs.readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
    assert.equal(template.split('<meta name="fengsui-build" content="{{BUILD}}" />').length, 2, "once, as the build expects it");
    assert.equal(buildOf(template.replace("{{BUILD}}", "0123456789abcdef")), "0123456789abcdef");
    const build = fs.readFileSync(new URL("../scripts/build-web.ts", import.meta.url), "utf8");
    assert.match(build, /html\.replaceAll\(BUILD_MARK, crypto\.createHash\("sha256"\)\.update\(html\)\.digest\("hex"\)\.slice\(0, 16\)\)/);
  });
});

describe("whether to reload for the console the daemon serves now", () => {
  it("reloads for another build than the page's own", () => {
    assert.equal(buildToReloadFor("aaaaaaaaaa", "bbbbbbbbbb", null), "bbbbbbbbbb");
    assert.equal(buildToReloadFor("aaaaaaaaaa", "bbbbbbbbbb", "0000000000"), "bbbbbbbbbb", "an earlier upgrade's reload does not stand in the way");
  });

  it("stays on the same build, and when either side cannot be told", () => {
    assert.equal(buildToReloadFor("aaaaaaaaaa", "aaaaaaaaaa", null), null);
    assert.equal(buildToReloadFor(null, "bbbbbbbbbb", null), null);
    assert.equal(buildToReloadFor("aaaaaaaaaa", null, null), null);
  });

  it("does not reload a second time for a build it already reloaded for: something keeps handing out the old page", () => {
    assert.equal(buildToReloadFor("aaaaaaaaaa", "bbbbbbbbbb", "bbbbbbbbbb"), null);
  });
});

describe("when a reload may happen", () => {
  it("is at once on a page nobody is in the middle of", () => {
    assert.equal(mayReloadNow(FREE), true);
  });

  it("waits for an open dialog, a field being typed in, work not saved yet and a change on its way", () => {
    for (const held of ["dialogOpen", "typing", "unsaved", "writing"] as const) assert.equal(mayReloadNow({ ...FREE, [held]: true }), false, held);
  });

  it("counts text typed in the last two minutes as still being filled in, and nothing typed as nothing", () => {
    assert.equal(RECENT_TYPING_MS, 120_000);
    assert.equal(typedLately(1_000_000, 1_000_000), true);
    assert.equal(typedLately(1_000_000 + RECENT_TYPING_MS - 1, 1_000_000), true);
    assert.equal(typedLately(1_000_000 + RECENT_TYPING_MS, 1_000_000), false);
    assert.equal(typedLately(1_000_000, -Infinity), false, "nothing was typed on this page");
  });
});

describe("a page left open over an upgrade", () => {
  it("reloads by itself once it learns the daemon serves another console, and remembers which", async () => {
    const { state, watch } = page();
    assert.equal(await watch.check(), true);
    assert.equal(state.reloads, 1);
    assert.equal(state.remembered, "bbbbbbbbbb");
    assert.equal(watch.pending, false);
    assert.equal(state.waits, 0, "a reload that happens at once has nothing to say first");
  });

  it("does nothing on the console the daemon serves", async () => {
    const { state, watch } = page({ served: "aaaaaaaaaa" });
    assert.equal(await watch.check(), false);
    assert.equal(state.reloads, 0);
    assert.equal(state.remembered, null);
  });

  it("waits while a dialog is open, a field is typed in or work is unsaved, and reloads when that is over", async () => {
    for (const held of ["dialogOpen", "typing", "unsaved"] as const) {
      const { state, watch } = page({ use: { [held]: true } });
      assert.equal(await watch.check(), true, `${held}: a reload is on its way`);
      assert.equal(state.reloads, 0, `${held}: not yet`);
      assert.equal(watch.pending, true);
      assert.equal(state.remembered, null, "nothing is remembered before the reload itself");
      assert.equal(await watch.settle(), false);
      assert.equal(state.reloads, 0);
      assert.equal(state.asked, 1, "the daemon is not asked while something is in the way");
      // Said once, when it was found out; hearing of it again says nothing new
      assert.equal(state.waits, 1, held);
      assert.equal(await watch.check(), true);
      assert.equal(state.waits, 1, held);
      state.use = FREE;
      assert.equal(await watch.settle(), true);
      assert.equal(state.reloads, 1);
      assert.equal(state.remembered, "bbbbbbbbbb");
      assert.equal(watch.pending, false);
    }
  });

  it("waits for a change on its way to be answered, and has nothing to say of that", async () => {
    const { state, watch } = page({ use: { writing: true } });
    assert.equal(await watch.check(), true);
    assert.equal(state.reloads, 0, "the answer to the change would be lost with the page");
    assert.equal(state.waits, 0, "it ends by itself");
    // A confirmation comes up before the change was answered: now it is the person's to finish, and they are told
    state.use = { ...FREE, dialogOpen: true };
    assert.equal(await watch.settle(), false);
    assert.equal(state.waits, 1);
    assert.equal(await watch.settle(), false);
    assert.equal(state.waits, 1, "once");
    state.use = FREE;
    assert.equal(await watch.settle(), true);
    assert.equal(state.reloads, 1);
  });

  it("asks the daemon again before a reload that waited, and stays on the working page while nothing answers", async () => {
    const { state, watch } = page({ use: { dialogOpen: true } });
    await watch.check();
    // The dialog closes while the daemon is down: a reload now would end on the browser's error page
    state.use = FREE;
    state.served = new Error("offline");
    assert.equal(await watch.settle(), false);
    assert.equal(state.reloads, 0);
    assert.equal(watch.pending, true, "the reload still waits");
    assert.equal(state.asked, 2);
    // Not asked every second meanwhile
    state.now += ASK_AGAIN_MS - 1;
    assert.equal(await watch.settle(), false);
    assert.equal(state.asked, 2);
    state.now += 1;
    state.served = null;
    assert.equal(await watch.settle(), false, "what answers is not the console: a proxy's error page");
    assert.equal(state.asked, 3);
    assert.equal(watch.pending, true);
    state.now += ASK_AGAIN_MS;
    state.served = "bbbbbbbbbb";
    assert.equal(await watch.settle(), true);
    assert.equal(state.reloads, 1);
    assert.equal(ASK_AGAIN_MS, 5_000);
  });

  it("reloads for the console served when the wait is over, not the one it first heard of", async () => {
    const { state, watch } = page({ use: { typing: true } });
    await watch.check();
    state.served = "cccccccccc";
    state.use = FREE;
    assert.equal(await watch.settle(), true);
    assert.equal(state.remembered, "cccccccccc", "so the page that comes of it is the build remembered");
  });

  it("drops a reload that waited once the daemon serves this page's console again", async () => {
    const { state, watch } = page({ use: { unsaved: true } });
    await watch.check();
    state.served = "aaaaaaaaaa";
    state.use = FREE;
    assert.equal(await watch.settle(), false);
    assert.equal(watch.pending, false);
    assert.equal(state.reloads, 0);
    // Upgraded again later, it is found out and said anew
    state.served = "bbbbbbbbbb";
    state.use = { ...FREE, dialogOpen: true };
    assert.equal(await watch.check(), true);
    assert.equal(state.waits, 2);
  });

  it("does not reload by itself in a tab that cannot remember it did: it could not tell a second reload from the first", async () => {
    const { state, watch } = page({ forgetful: true });
    assert.equal(await watch.check(), false, "the message to reload stays the way out");
    assert.equal(state.reloads, 0);
    assert.equal(watch.pending, false);
  });

  it("reloads once, however often it is asked afterwards", async () => {
    const { state, watch } = page();
    await watch.check();
    assert.equal(await watch.check(), true, "the reload it started is still on its way");
    assert.equal(await watch.settle(), false);
    assert.equal(state.reloads, 1);
    assert.equal(state.asked, 1, "and the daemon is not asked again");
  });

  it("asks the daemon once for checks that overlap", async () => {
    const { state, watch } = page({ use: { dialogOpen: true } });
    const [a, b] = await Promise.all([watch.check(), watch.check()]);
    assert.deepEqual([a, b], [true, true]);
    assert.equal(state.asked, 1);
  });

  it("does not reload again for a build it reloaded for and still is not: the message stays the way out", async () => {
    const { state, watch } = page({ remembered: "bbbbbbbbbb" });
    assert.equal(await watch.check(), false);
    assert.equal(state.reloads, 0);
  });

  it("stays when the daemon cannot be asked or what answers is not the console", async () => {
    for (const served of [null, new Error("offline")]) {
      const { state, watch } = page({ served });
      assert.equal(await watch.check(), false);
      assert.equal(state.reloads, 0);
      assert.equal(watch.pending, false);
    }
  });

  it("stays when the page cannot tell its own build", async () => {
    const { state, watch } = page({ own: null });
    assert.equal(await watch.check(), false);
    assert.equal(state.reloads, 0);
    assert.equal(state.asked, 0, "nothing to compare with, nothing to ask");
  });

  it("looks again after a check that found nothing, since the upgrade may come later", async () => {
    const { state, watch } = page({ served: "aaaaaaaaaa" });
    assert.equal(await watch.check(), false);
    state.served = "cccccccccc";
    assert.equal(await watch.check(), true);
    assert.equal(state.reloads, 1);
    assert.equal(state.remembered, "cccccccccc");
  });
});
