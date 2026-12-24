import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { DESKTOP, PHONE, ROOT, sidewaysOverflow, signIn, world } from "./console-helpers.ts";
import { setup, step, teardown } from "./hooks.ts";

/** What the other browser tests measure with must itself see the fault it is there for. */
describe("the browser tests' own helpers", () => {
  let chrome: ChromeHandle | null = null;
  let page: Page;

  setup(async () => {
    assert.ok(fs.existsSync(path.join(ROOT, "dist", "web", "public", "index.html")), "build the console first: npm run build:web");
    const launched = await step("headless Chrome", () => launchChrome());
    chrome = launched;
    page = await step("a browser tab", () => openPage(launched));
  });

  teardown(async () => {
    const running = chrome;
    if (running) await step("closing Chrome", () => closeChrome(running));
  });

  it("sees a page that is wider than the screen, on a phone and on a desktop", async () => {
    const demo = await world();
    try {
      for (const [name, viewport] of Object.entries({ phone: PHONE, desktop: DESKTOP })) {
        await signIn(page, demo, viewport);
        assert.equal(await sidewaysOverflow(page), 0, `${name}: the page fits`);
        await page.evaluate(`(() => {
          const wide = document.createElement("div");
          wide.id = "tooWide";
          wide.textContent = "wide";
          wide.style.width = "${viewport.width + 110}px";
          document.body.append(wide);
          return true;
        })()`);
        const over = await sidewaysOverflow(page);
        assert.ok(over >= 110, `${name}: 110 px too wide, reported as ${over}`);
        await page.evaluate("document.getElementById('tooWide').remove(); true");
        assert.equal(await sidewaysOverflow(page), 0, `${name}: the page fits again`);
      }
      assert.deepEqual(page.exceptions, []);
    } finally {
      await demo.close();
    }
  });
});
