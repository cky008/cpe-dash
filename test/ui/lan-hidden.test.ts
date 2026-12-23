import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { PHONE, isOpen, readGroup, showLan, sidewaysOverflow, signIn, world } from "./console-helpers.ts";
import { setup, step, teardown } from "./hooks.ts";

/** A real H168-383 refuses to show its domain list while the filter is off: the panel says so, it does not call the list empty. */
describe("a filter list the router hides, in a browser", () => {
  let chrome: ChromeHandle | null = null;
  let page: Page;

  setup(async () => {
    const launched = await step("headless Chrome", () => launchChrome());
    chrome = launched;
    page = await step("a browser tab", () => openPage(launched));
  });

  teardown(async () => {
    if (chrome) await closeChrome(chrome);
  });

  it("says a saved list could not be read back when the router hides it by then, not that it differs", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      cpe.router.lan.hidesDormant = ["domains"];
      Object.assign(cpe.router.firewall, { main: 1, urlFilter: 1 });
      await signIn(page, d, PHONE);
      const card = await showLan(page, "domainFilter");
      const act = async (id: string) => {
        const button = `${card} [data-action=${id}]`;
        await page.waitUntil(`document.querySelector('${button}')?.disabled === false`, "action " + id, 4000);
        await page.click(button);
      };
      await act("add");
      await page.evaluate(`document.querySelector('${card} input[name=domain]').value = 'media.example.org'; true`);
      await act("stage");
      const post = cpe.router.lan.post.bind(cpe.router.lan);
      cpe.router.lan.post = (path, xml) => {
        if (path === "/api/security/url-filter") cpe.router.firewall.urlFilter = 0;
        return post(path, xml);
      };
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation", 4000);
      await page.click("#confirmOk");
      const toasts = "[...document.querySelectorAll('.toast-item')].map(e => e.textContent).join(' ')";
      await page.waitUntil(`${toasts}.includes("couldn't read it back")`, "the unconfirmed notice", 4000);
      assert.doesNotMatch(await page.evaluate<string>(toasts), /differ from what you saved/);
      assert.equal(cpe.count("/api/security/url-filter", "POST"), 1);
    } finally {
      await d.close();
    }
  });

  it("explains the hidden domain list without an editor, and shows the list once the filter is on", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      cpe.router.lan.hidesDormant = ["domains"];
      Object.assign(cpe.router.firewall, { main: 1, urlFilter: 0 });
      await signIn(page, d, PHONE);
      const card = await showLan(page, "domainFilter");
      await page.waitUntil(`document.querySelector('${card}').textContent.includes('does not show this list')`, "the explanation", 4000);
      assert.equal(await page.evaluate<number>(`document.querySelectorAll('${card} [data-action=add], ${card} [data-action=save], ${card} [data-action=allow]').length`), 0);
      assert.equal(await sidewaysOverflow(page), 0);

      cpe.router.firewall.urlFilter = 1;
      // The one read of the group: the switches and both lists
      await readGroup(page);
      await page.waitUntil(`document.querySelector('${card} [data-action=add]')?.disabled === false`, "the editor", 4000);
      assert.doesNotMatch(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /does not show this list/);
    } finally {
      await d.close();
    }
  });
});
