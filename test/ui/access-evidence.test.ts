import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { PHONE, closeDialogs, isOpen, literal, sidewaysOverflow, signIn, world } from "./console-helpers.ts";
import { setup, step, teardown } from "./hooks.ts";

describe("what an access change proves, in a browser", () => {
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

  const openAccess = async (): Promise<void> => {
    await page.waitUntil("document.querySelector('#topologyCard tbody tr') !== null", "the device table");
    await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Access control')).click(); true");
    await page.waitUntil(isOpen("accessDialog"), "access panel");
  };
  const confirm = async (): Promise<void> => {
    await page.waitUntil(isOpen("confirmDialog"), "confirmation");
    await page.click("#confirmOk");
    await page.waitUntil("!" + isOpen("confirmDialog"), "confirmation closed");
  };

  it("keeps a finished FengSui schedule in view with its list, its device and its internet apart", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const target = "02:00:5E:10:00:03";
      await openAccess();
      await page.click("#accessDialog [data-action=open-schedules]");
      const field = (key: string) => `#scheduleDialog [data-schedule="${key}"]`;
      await page.waitUntil(`!!document.querySelector(${literal(field("device"))})`, "device picker");
      await page.evaluate(`(() => { const el=document.querySelector(${literal(field("device"))}); el.value=${literal(target)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      assert.match(await page.evaluate<string>(`document.querySelector(${literal(field("local"))}).textContent`), /Restricted during this time, once\. FengSui then restores the list/);
      await page.click(field("save"));
      await confirm();
      await page.waitUntil(`!!document.querySelector(${literal(field("cancel"))})`, "active schedule");
      const running = await page.evaluate<string>("document.querySelector('#scheduleDialog article').textContent");
      assert.match(running, /List changed/);
      assert.match(running, /FengSui has not tested this device/);
      assert.equal(await page.evaluate("document.querySelector('#scheduleDialog article [data-evidence]').dataset.evidence"), "waiting", "the list read before the pause says nothing about it");

      await page.click(field("cancel"));
      await confirm();
      await page.waitUntil("document.querySelector('#scheduleDialog [data-ended=restored]')", "the list was read back as restored");
      const ended = "document.querySelector('#scheduleDialog [data-ended]').textContent";
      assert.match(await page.evaluate<string>(ended), /List: restored, read at/);
      // A device list read after the cleanup is a separate result, and may take a while
      await d.stack.monitor.refreshTopology({ ignoreCooldown: true });
      await page.waitUntil("!['waiting', undefined].includes(document.querySelector('#scheduleDialog [data-ended] [data-evidence]')?.dataset.evidence)", "a later device list");
      assert.match(await page.evaluate<string>(ended), /Device: .*read at/);
      assert.equal(await sidewaysOverflow(page), 0);
      assert.deepEqual(page.exceptions, []);
    } finally { await closeDialogs(page); await d.close(); }
  });

  it("follows one device after a Wi-Fi list edit, by the time of each reading", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const target = "02:00:5E:10:00:03";
      await openAccess();
      const pick = `[...document.querySelectorAll('#accessDialog section:not([data-section=firewall]) select')].find(el => el.parentElement.querySelector('input[aria-label="MAC address"]'))`;
      await page.waitUntil(`!!(${pick})`, "Wi-Fi picker");
      const text = "document.querySelector('#accessDialog').textContent";
      assert.match(await page.evaluate<string>(text), /Wi-Fi list: read at .*Firewall list: read at .*Internet time: read at .*Device list: read at/);
      assert.equal(await page.evaluate("document.querySelector('#accessDialog [data-section=changes]') === null"), true);
      await page.evaluate(`(() => { const el=${pick}; el.value=${literal(target)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      await page.evaluate(`[...(${pick}).parentElement.querySelectorAll('button')].find(b => b.textContent.trim() === 'Add').click(); true`);
      await confirm();
      const card = "document.querySelector('#accessDialog [data-change=wifi]')";
      await page.waitUntil(`!!${card}`, "the change");
      assert.match(await page.evaluate<string>(card + ".textContent"), /Wi-Fi list: restriction added, router read back the same/);
      await d.stack.monitor.refreshTopology({ ignoreCooldown: true });
      await page.waitUntil(`!['waiting', undefined].includes(${card}?.querySelector('[data-evidence]')?.dataset.evidence)`, "a later device list");
      assert.match(await page.evaluate<string>(card + ".textContent"), /Internet: FengSui has not tested this device/);

      const row = "[...document.querySelectorAll('#accessDialog section:not([data-section]) li')].find(li => li.textContent.includes('living-room-tv') && li.textContent.includes('Remove'))";
      await page.waitUntil(`!!(${row})`, "the new entry");
      await page.evaluate(`(${row}).querySelector('button').click(); true`);
      await page.waitUntil(isOpen("confirmDialog"), "removal confirmation");
      assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /usually reconnects\. That can take a few minutes, and it may join a different Mesh node/);
      await confirm();
      await page.waitUntil(`${card}?.textContent.includes('restriction removed')`, "the removal");
      await d.stack.monitor.refreshTopology({ ignoreCooldown: true });
      // On one of the router's SSIDs before and after, which does not prove that it never moved
      await page.waitUntil(`${card}?.textContent.includes('Connected to: needs checking')`, "where the device is now");
      assert.equal(await page.evaluate(`${card}.querySelector('[data-evidence]').dataset.evidence`), "online");
      assert.equal(await sidewaysOverflow(page), 0);
      assert.deepEqual(page.exceptions, []);
    } finally { await closeDialogs(page); await d.close(); }
  });

  it("still shows what the firewall list holds after its editing is turned off in FengSui", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe!;
      cpe.router.firewallList.rows = [{ value: "02:00:5E:10:00:05", status: "1" }];
      const device = d.stack.scheduler.device;
      device.setDisabledWrites([{ model: device.current!.model, feature: "firewallMacFilter" }]);
      await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      await openAccess();
      const note = "document.querySelector('#accessDialog [data-firewall-readonly]')";
      await page.waitUntil(`!!${note}`, "the read-only note");
      assert.match(await page.evaluate<string>(note + ".textContent"), /Firewall list \(Deny list\): 1 saved, 1 active.*Existing rules may still apply/);
      assert.equal(await page.evaluate("document.querySelector('#accessDialog [data-section=firewall]') === null"), true, "nothing to edit");
      assert.equal(await sidewaysOverflow(page), 0);
      assert.deepEqual(page.exceptions, []);
    } finally { await closeDialogs(page); await d.close(); }
  });

  it("says on an H168-383 that the firewall list is not read instead of leaving it out", async () => {
    const d = await world();
    try {
      await signIn(page, d, PHONE);
      await openAccess();
      await page.waitUntil("document.querySelector('#accessDialog [data-firewall-unread]')", "the unread list");
      assert.match(await page.evaluate<string>("document.querySelector('#accessDialog').textContent"), /does not read the firewall MAC list on this router.*Security → MAC address filter/);
      assert.equal(d.router.cpe!.count("/api/security/mac-filter"), 0, "and no request is added for it");
      assert.equal(await sidewaysOverflow(page), 0);
    } finally { await closeDialogs(page); await d.close(); }
  });
});
