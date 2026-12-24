import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { buildDocsSite } from "../../scripts/build-docs.ts";
import { type ChromeHandle, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { removeTempDir, tempDir } from "../helpers/temp-dir.ts";
import { setup, step, teardown } from "./hooks.ts";

describe("the illustrated documentation tour", () => {
  let chrome: ChromeHandle | null = null;
  let dir = "";
  let site = "";

  setup(async () => {
    dir = tempDir("fengsui-docs-tour-");
    site = (await step("the static site", () => buildDocsSite({ out: path.join(dir, "site") }))).out;
    chrome = await step("headless Chrome", () => launchChrome());
  });

  teardown(async () => {
    try {
      if (chrome) await closeChrome(chrome);
    } finally {
      if (dir) removeTempDir(dir);
    }
  });

  for (const [locale, width, height] of [["zh", 390, 844], ["en", 1440, 900]] as const) {
    it(`opens, reads and links every step in ${locale} at ${width}px`, async () => {
      assert.ok(chrome);
      const page = await openPage(chrome);
      await page.viewport({ width, height, mobile: width < 600, scale: 1 });
      const url = pathToFileURL(path.join(site, locale === "en" ? "en" : "", "docs", "tour", "index.html")).href;
      await page.goto(url);
      const read = <T>(expression: string) => page.evaluate<T>(`(() => {
        const tour = document.querySelector("[data-tour]"), picker = tour.querySelector("select");
        return ${expression};
      })()`);
      assert.equal(await read("picker?.options.length"), 45);
      assert.ok(await read("tour.querySelector('figure:not([hidden]) img').getBoundingClientRect().top < innerHeight - 80"), "the first screen includes the illustration");
      assert.equal(await read("picker.querySelectorAll('optgroup').length"), 8);
      assert.equal(await read("tour.querySelector('[data-prev]').disabled"), true);
      assert.equal(await read("tour.querySelector('[data-next]').textContent.includes(" + JSON.stringify(locale === "zh" ? "下一步" : "Next") + ")"), true);
      const current = (position: number) => page.waitUntil(`document.querySelector('[data-tour] progress')?.value === ${position}`, `step ${position}`);
      const set = (index: number) => read(`(picker.selectedIndex = ${index}, picker.dispatchEvent(new Event('change')))`);
      await page.click("[data-tour] [data-next]");
      await current(2);
      const hash = await read<string>("location.hash");
      assert.ok(hash.length > 1);
      await page.click("[data-tour] [data-prev]");
      await current(1);
      await read("history.back()");
      await current(2);
      assert.equal(await read("location.hash"), hash);
      const other = await read<string>("document.querySelector('header a[hreflang]').hash");
      assert.ok(other.length > 1, "the language switch targets this step");
      const translated = pathToFileURL(path.join(site, locale === "zh" ? "en" : "", "docs", "tour", "index.html")).href;
      await page.goto(translated + other);
      await current(2);
      assert.ok(await read("tour.querySelector('figure:not([hidden]) img').src.includes('-device.webp')"));

      await page.goto(`${url}?direct${hash}`);
      await current(2);
      await read("document.querySelector('a[href=\"#main\"]').click()");
      await page.waitUntil("location.hash === '#main'", "skip to content");
      assert.equal(await read("tour.querySelector('progress').value"), 2);
      assert.equal(await read("document.querySelector('header a[hreflang]').hash"), "#step-2");
      await page.click("[data-tour] figure:not([hidden]) [data-zoom]");
      assert.equal(await read("tour.querySelector('dialog button') === document.activeElement"), true);
      assert.ok(await read("tour.querySelector('dialog[open] img')?.src === tour.querySelector('figure:not([hidden]) img').src"));
      await page.click("[data-tour] dialog button");
      assert.equal(await read("tour.querySelector('dialog').open"), false);
      assert.equal(await read("document.activeElement?.hasAttribute('data-zoom')"), true);
      await page.click("[data-toc] a:last-child");
      await page.waitUntil(`document.querySelector('[data-tour] h2:not([hidden])')?.id === decodeURIComponent(document.querySelector('[data-toc] a:last-child').hash.slice(1))`, "last chapter");
      if (locale === "zh") {
        await page.viewport({ width: 320, height: 640, mobile: true, scale: 1 });
        await page.click("[data-theme-toggle]");
      }
      for (let index = 0; index < 45; index++) {
        await set(index);
        await current(index + 1);
        await page.waitUntil(`document.querySelector('[data-tour] figure:not([hidden]) img')?.naturalWidth > 0`, "visible screenshot");
        assert.deepEqual(await read(`[
          ...["h2", "h3", "figure"].map(tag => [...tour.querySelectorAll(tag)].filter(node => node.getClientRects().length).length),
          picker.value === tour.querySelector("h3:not([hidden])").id,
          tour.querySelector("figure:not([hidden]) img").src.includes("/tour-${locale}-"),
          document.documentElement.scrollWidth <= document.documentElement.clientWidth,
          tour.scrollWidth <= tour.clientWidth + 1
        ]`), [1, 1, 1, true, true, true, true], `${locale} step ${index + 1}`);
      }
      assert.equal(await read("tour.querySelector('[data-next]').disabled"), true);
      assert.deepEqual(page.exceptions, []);
    });
  }
});
