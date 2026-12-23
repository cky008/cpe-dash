import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { EphemeralCpeSession } from "../../src/protocols/hilink/client.ts";
import { CpeApiError } from "../../src/session-errors.ts";
import { PHONE, closeDialogs, isOpen, literal, sidewaysOverflow, signIn, world } from "./console-helpers.ts";
import { setup, step, teardown } from "./hooks.ts";

const LIST = "/api/system/HostInfo";
const RENAME = "/api/lan/changedevicename";
const EDIT = "#topologyCard [data-action=nickname]";

describe("where a device nickname is kept, said in a browser", () => {
  let chrome: ChromeHandle | null = null;
  let page: Page;

  setup(async () => {
    const launched = await step("headless Chrome", () => launchChrome());
    chrome = launched;
    page = await step("a browser tab", () => openPage(launched));
  });

  teardown(async () => {
    const running = chrome;
    if (running) await step("closing Chrome", () => closeChrome(running));
  });

  const text = (selector: string): Promise<string> => page.evaluate<string>(`document.querySelector(${literal(selector)}).textContent`);
  const openEditor = async (): Promise<string> => {
    await page.waitUntil(`document.querySelector(${literal(EDIT)}) !== null`, "a device to rename");
    await page.click(EDIT);
    await page.waitUntil("document.querySelector('#nicknameDialog[open]') !== null", "the nickname editor");
    return await text("#nicknameDialog");
  };
  const submit = async (name: string): Promise<string> => {
    await page.evaluate(`(() => { const el = document.querySelector('#nicknameDialog input'); el.value = ${literal(name)}; el.dispatchEvent(new Event('input')); return true; })()`);
    await page.click("#nicknameDialog [data-name=save]");
    await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
    return await text("#confirmDialog");
  };

  it("says the router refused the name for good, and that FengSui alone keeps it", async (t) => {
    const d = await world({ scenario: "security" });
    try {
      let refused = 0;
      const postRaw = EphemeralCpeSession.prototype.postRaw;
      t.mock.method(EphemeralCpeSession.prototype, "postRaw", async function (this: EphemeralCpeSession, ...args: Parameters<typeof postRaw>) {
        if (args[0] !== RENAME) return await postRaw.apply(this, args);
        refused++;
        throw new CpeApiError("100002");
      });
      await d.stack.monitor.refreshTopology({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      assert.match(await openEditor(), /can write this name to the router/);
      assert.doesNotMatch(await submit("Studio tablet"), /only in FengSui/, "the router is asked first");
      await page.click("#confirmOk");
      await page.waitUntil("document.getElementById('toasts').textContent.includes('The router replied that renaming is unsupported')", "the fallback notice");
      assert.match(await text("#toasts"), /saved only in FengSui, and the name on the router is unchanged/);
      assert.equal(refused, 1, "asked once");
      await page.waitUntil("document.getElementById('topologyCard').textContent.includes('Studio tablet')", "the nickname in the list");
      assert.deepEqual(page.exceptions, []);
    } finally { await closeDialogs(page); await d.close(); }
  });

  it("says why names cannot be edited once their owner turned the write off", async () => {
    const d = await world({ scenario: "security" });
    try {
      const { monitor, scheduler } = d.stack;
      scheduler.device.setDisabledWrites([{ model: scheduler.device.current!.model, feature: "deviceNickname" }]);
      await monitor.refreshTopology({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      await page.waitUntil("document.querySelector('#topologyCard [data-role=rename-off]') !== null", "the reason");
      assert.match(await text("#topologyCard [data-role=rename-off]"), /Device nickname writes are turned off.*does not save them locally instead.*FengSui settings → Device/);
      assert.equal(await page.evaluate(`document.querySelector(${literal(EDIT)}) === null`), true, "no editor to open");
      assert.equal(await sidewaysOverflow(page), 0);
      assert.deepEqual(page.exceptions, []);
    } finally { await closeDialogs(page); await d.close(); }
  });

  it("says before typing and again before saving that a device it could not single out is named only in FengSui", async (t) => {
    const d = await world({ scenario: "security" });
    try {
      // The same list without the record IDs a rename needs
      const get = EphemeralCpeSession.prototype.get;
      t.mock.method(EphemeralCpeSession.prototype, "get", async function (this: EphemeralCpeSession, ...args: Parameters<typeof get>) {
        const body = await get.apply(this, args);
        if (args[0] !== LIST) return body;
        return JSON.stringify((JSON.parse(body) as Array<Record<string, unknown>>).map(({ ID: _id, ...row }) => row));
      });
      await d.stack.monitor.refreshTopology({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      const note = /did not read enough[\s\S]*the router may not provide it[\s\S]*appears only in FengSui/;
      assert.match(await openEditor(), note);
      assert.match(await submit("Studio tablet"), note);
      await page.click("#confirmCancel");
      await page.waitUntil("!" + isOpen("confirmDialog"), "the confirmation closed");
      assert.deepEqual(d.stack.scheduler.stateStore.getState().localNicknames, [], "nothing is kept without the second yes");
      assert.equal(d.router.cpe!.count(RENAME, "POST"), 0);
      assert.equal(await sidewaysOverflow(page), 0);
      assert.deepEqual(page.exceptions, []);
    } finally { await closeDialogs(page); await d.close(); }
  });
});
