import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { PHONE, accessShown, closeDialogs, isOpen, literal, showGroup, sidewaysOverflow, signIn, until, world } from "./console-helpers.ts";
import { setup, step, teardown } from "./hooks.ts";
import { withoutRegistrations } from "../helpers/registrations.ts";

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
    await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
    await page.waitUntil(accessShown, "access panel");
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
      await page.click("#controlsDialog [data-section=access] [data-action=open-schedules]");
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
      const pick = `[...document.querySelectorAll('#controlsDialog [data-section=access] section:not([data-section=firewall]) select')].find(el => el.parentElement.querySelector('input[aria-label="MAC address"]'))`;
      await page.waitUntil(`!!(${pick})`, "Wi-Fi picker");
      const text = "document.querySelector('#controlsDialog [data-section=access]').textContent";
      // One read of all the lists, timed in the drawer's head: they are told apart only once a write has read one of them back
      assert.doesNotMatch(await page.evaluate<string>(text), /Wi-Fi list: read at/);
      assert.equal(await page.evaluate("document.querySelector('#controlsDialog [data-section=access] [data-section=changes]') === null"), true);
      await page.evaluate(`(() => { const el=${pick}; el.value=${literal(target)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      await page.evaluate(`[...(${pick}).parentElement.querySelectorAll('button')].find(b => b.textContent.trim() === 'Add').click(); true`);
      await confirm();
      const card = "document.querySelector('#controlsDialog [data-section=access] [data-change=wifi]')";
      await page.waitUntil(`!!${card}`, "the change");
      assert.match(await page.evaluate<string>(card + ".textContent"), /Wi-Fi list: restriction added, router read back the same/);
      assert.match(await page.evaluate<string>(text), /Wi-Fi list: read at .*Firewall list: read at .*Internet time: read at .*Device list: read at/);
      await d.stack.monitor.refreshTopology({ ignoreCooldown: true });
      await page.waitUntil(`!['waiting', undefined].includes(${card}?.querySelector('[data-evidence]')?.dataset.evidence)`, "a later device list");
      assert.match(await page.evaluate<string>(card + ".textContent"), /Internet: FengSui has not tested this device/);

      const row = "[...document.querySelectorAll('#controlsDialog [data-section=access] [data-section=wifi] li')].find(li => li.textContent.includes('living-room-tv') && li.textContent.includes('Remove'))";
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
      const note = "document.querySelector('#controlsDialog [data-section=access] [data-firewall-readonly]')";
      await page.waitUntil(`!!${note}`, "the read-only note");
      assert.match(await page.evaluate<string>(note + ".textContent"), /Firewall list \(Deny list\): 1 saved, 1 active.*Existing rules may still apply/);
      assert.equal(await page.evaluate("document.querySelector('#controlsDialog [data-section=access] [data-section=firewall]') === null"), true, "nothing to edit");
      assert.equal(await sidewaysOverflow(page), 0);
      assert.deepEqual(page.exceptions, []);
    } finally { await closeDialogs(page); await d.close(); }
  });

  it("offers the firewall list on an H168-383 by default, and only shows it once turned off", async () => {
    // Verified on it by now (issue #109): the panel for a list nobody filed, or one turned off, is tested without the entry
    const fileAgain = withoutRegistrations("H168-383", ["firewallMacFilter"]);
    const d = await world();
    try {
      const { monitor, scheduler } = d.stack;
      await until(() => scheduler.device.writeState("firewallMacFilter") === "enabled", "the identification to find the list");
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      await openAccess();
      await page.waitUntil("document.querySelector('#controlsDialog [data-section=access] [data-section=firewall]')", "the list, open to edits");
      assert.equal(await page.evaluate("document.querySelector('#controlsDialog [data-section=access] [data-firewall-unread], #controlsDialog [data-section=access] [data-firewall-readonly]') === null"), true);
      assert.equal(await sidewaysOverflow(page), 0);
      await closeDialogs(page);

      scheduler.device.setDisabledWrites([{ model: "H168-383", feature: "firewallMacFilter" }]);
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      await openAccess();
      await page.waitUntil("document.querySelector('#controlsDialog [data-section=access] [data-firewall-readonly]')", "the read-only note");
      assert.equal(await page.evaluate("document.querySelector('#controlsDialog [data-section=access] [data-section=firewall]') === null"), true, "nothing to edit");
    } finally { fileAgain(); await closeDialogs(page); await d.close(); }
  });

  it("says that a firewall list the router did not offer is not read, instead of leaving it out", async () => {
    // Verified on it by now (issue #109): the panel for a list nobody filed, or one turned off, is tested without the entry
    const fileAgain = withoutRegistrations("H168-383", ["firewallMacFilter"]);
    const d = await world();
    try {
      const { monitor, scheduler } = d.stack;
      await until(() => monitor.getDeviceProbe() !== null, "model identification");
      scheduler.device.noteEvidence("H168-383", {}, null);
      const asked = d.router.cpe!.count("/api/security/mac-filter");
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      await openAccess();
      await page.waitUntil("document.querySelector('#controlsDialog [data-section=access] [data-firewall-unread]')", "the unread list");
      assert.equal(d.router.cpe!.count("/api/security/mac-filter"), asked, "and no request is added for it");
      assert.match(await page.evaluate<string>("document.querySelector('#controlsDialog [data-section=access]').textContent"), /does not read the firewall MAC list on this router.*Security → MAC address filter/);
      assert.equal(await sidewaysOverflow(page), 0);
      await closeDialogs(page);
      // Without the firewall list a wired device has no button, and the switch says where the list is edited
      assert.match(await page.evaluate<string>("[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('studio-mac')).textContent"), /Wired: the Wi-Fi list can't block it/);
      await showGroup(page, "firewall");
      const fw = "[...document.querySelectorAll('#controlsDialog label')].find(label => label.textContent.trim().startsWith('Firewall MAC filter'))";
      await page.waitUntil(`Boolean(${fw})`, "the firewall MAC switch");
      assert.match(await page.evaluate<string>(`${fw}.textContent`), /wired and wireless devices may reach the internet.*Security → MAC address filter/);
      await closeDialogs(page);

      // The router says it has no such list: its own page is not pointed at
      scheduler.device.noteEvidence("H168-383", { firewallMacFilter: false }, null, [], [], { firewallMacFilter: "unsupported" });
      await signIn(page, d, PHONE);
      await openAccess();
      await page.waitUntil("document.querySelector('#controlsDialog [data-section=access]')?.textContent.includes('Wi-Fi access list')", "the panel");
      assert.equal(await page.evaluate("document.querySelector('#controlsDialog [data-section=access] [data-firewall-unread]') === null"), true);
    } finally { fileAgain(); await closeDialogs(page); await d.close(); }
  });
});
