import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import type { LanSection } from "../../src/lan-settings.ts";
import { PHONE, accessShown, isOpen, literal, readGroup, showLan, sidewaysOverflow, signIn, until, world } from "./console-helpers.ts";
import { setup, step, teardown } from "./hooks.ts";

describe("local network drafts on a phone", () => {
  let chrome: ChromeHandle | null = null;
  let page: Page;

  setup(async () => {
    const launched = await step("headless Chrome", () => launchChrome());
    chrome = launched;
    page = await step("a browser tab", () => openPage(launched));
    await page.send("DOM.enable");
    await page.send("Accessibility.enable");
  });

  teardown(async () => {
    const running = chrome;
    if (running) await step("closing Chrome", () => closeChrome(running));
  });

  /** The card of the LAN panel a test works in: the router's settings show a group's cards together. */
  let card = "#controlsDialog";
  const lan = (action: string) => card + " [data-action=" + action + "]";
  // One eye for the whole drawer, in its head
  const eye = "#controlsDialog button[aria-pressed][aria-label]";
  const holdReply = (path: string) => page.evaluate(`(() => {
    const send = window.fetch;
    window.fetch = async (...request) => {
      const res = await send(...request);
      if (new URL(res.url).pathname === '/api/control/' + ${literal(path)}) {
        window.fetch = send;
        await new Promise(resolve => { window.releaseReply = resolve; });
      }
      return res;
    };
    return true;
  })()`);
  const openSection = async (section: LanSection) => {
    card = await showLan(page, section);
    await page.waitUntil(`document.querySelector('${lan("save")}')`, "read settings");
  };
  it("completes caller protection from cache after a newer list beats the first topology", async () => {
    const d = await world({ scenario: "security" });
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.EventSource = class extends EventTarget { constructor() { super(); window.push = this; } close() {} };
        const send = window.fetch;
        window.listReads = 0;
        window.fetch = async (...request) => {
          const result = await send(...request);
          if (new URL(result.url).pathname !== '/api/access-control') return result;
          const data = await result.json();
          data.guard.requesterMac = '02:00:5E:10:00:03';
          if (++window.listReads === 1) {
            const table = structuredClone(data.accessControl);
            table.timeRules.rules[0].endTime = "23:45";
            table.timeRules.revision = "second";
            table.capturedAtMs += 50;
            window.push.dispatchEvent(new MessageEvent('access-control', { data: JSON.stringify(table) }));
          } else if (!window.ready) await new Promise(resolve => { window.releaseGuard = resolve; });
          return Response.json(data);
        };`,
    });
    try {
      await signIn(page, d, PHONE);
      const target = "[...document.querySelectorAll('#topologyCard tbody tr')].find(row => row.textContent.includes('living-room-tv'))";
      await page.waitUntil(target + "?.lastElementChild.querySelector('button')", "initial topology and access list");
      assert.ok(await page.evaluate(target + ".lastElementChild.querySelector('button').disabled"), "no blocking while protection is unknown");
      await page.evaluate("window.ready = true; window.releaseGuard?.(); true");
      // Out of sight the page has no ticks: the open group's own read would bring the router's lists, without this caller or this window
      await page.evaluate("Object.defineProperty(document, 'hidden', { value: true, configurable: true }); true");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      await page.waitUntil(accessShown, "device lists");
      await page.evaluate("[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b => b.textContent.trim() === 'Add window').click(); true");
      const pick = `document.querySelector('#controlsDialog [data-section=access] select[aria-label="Choose a device…"]')`;
      await page.waitUntil(pick + "?.options.length > 1", "eligible devices without another push", 2500);
      assert.ok(await page.evaluate(target + ".lastElementChild.querySelector('button').disabled"));
      assert.ok(!await page.evaluate(pick + ".textContent.includes('living-room-tv')"));
      assert.ok(await page.evaluate("document.querySelector('#controlsDialog [data-section=access]').textContent.includes('23:45')"), "keeps the newer list");
      assert.ok(await page.evaluate<number>("window.listReads") <= 2);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await d.close();
    }
  });

  for (const [first, newest] of [["list", "list"], ["caller", "list"], ["list", "caller"], ["caller", "caller"]] as const) {
    it(`merges a refreshed list across a caller change (${first} arrives first, ${newest} has the latest window)`, async () => {
      const d = await world({ scenario: "security" });
      const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
        source: `window.EventSource = class extends EventTarget { constructor() { super(); window.push = this; } close() {} };
          const send = window.fetch;
          window.fetch = async (...request) => {
            const result = await send(...request);
            const path = new URL(result.url).pathname;
            if (path === "/api/topology") window.devices = (await result.clone().json()).topology;
            if (path === "/api/access-control/refresh") {
              const data = await result.json();
              data.guard.requesterMac = null;
              data.accessControl.timeRules.rules[0].endTime = "23:46";
              data.accessControl.capturedAtMs += 200;
              await new Promise(resolve => { window.finishList = resolve; });
              return Response.json(data);
            }
            if (path === "/api/access-control" && window.finishList) {
              const data = await result.json();
              data.guard.requesterMac = '02:00:5E:10:00:03';
              data.accessControl.timeRules.rules[0].endTime = "23:47";
              data.accessControl.capturedAtMs += ${newest === "caller" ? 300 : 100};
              if (!window.ready) await new Promise(resolve => { window.finishCaller = resolve; });
              return Response.json(data);
            }
            return result;
          };`,
      });
      try {
        await signIn(page, d, PHONE);
        const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(row => row.textContent.includes('living-room-tv'))?.lastElementChild.querySelector('button')";
        await page.waitUntil(row, "initial guest");
        assert.equal(await page.evaluate(row + ".disabled"), false);
        await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
        await page.waitUntil(accessShown, "lists");
        await page.click("#controlsDialog [data-action=read-group]");
        await page.waitUntil("!!window.finishList", "reading both lists");
        await page.evaluate("window.push.dispatchEvent(new MessageEvent('topology', { data: JSON.stringify(window.devices) }))");
        await page.waitUntil("!!window.finishCaller", "reading new protection");
        const hasWindow = (kind: string) => `document.querySelector('#controlsDialog [data-section=access]').textContent.includes('${kind === "list" ? "23:46" : "23:47"}')`;
        for (const kind of first === "list" ? ["list", "caller"] : ["caller", "list"]) {
          if (kind === "list") {
            await page.evaluate("window.finishList(); true");
            await page.waitUntil(hasWindow(first === "list" ? "list" : newest), "list merged", 2500);
          } else {
            await page.evaluate("window.ready = true; window.finishCaller(); true");
            await page.waitUntil(row + "?.disabled", "caller protected", 2500);
          }
        }
        assert.equal(await page.evaluate(row + ".disabled"), true);
        assert.equal(await page.evaluate(hasWindow(newest)), true);
      } finally {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
        await d.close();
      }
    });
  }

  it("applies delayed caller protection even if a manual refresh echoes the pushed topology", async () => {
    const d = await world({ scenario: "security" });
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.EventSource = class extends EventTarget { constructor() { super(); window.push = this; } close() {} };`,
    });
    try {
      await signIn(page, d, PHONE);
      const target = "[...document.querySelectorAll('#topologyCard tbody tr')].find(row => row.textContent.includes('living-room-tv'))?.lastElementChild.querySelector('button')";
      await page.waitUntil(target, "new caller was originally a guest");
      assert.equal(await page.evaluate(target + ".disabled"), false);
      await page.evaluate(`(() => {
        const send = window.fetch;
        window.callbacks = [];
        window.fetch = async (...request) => {
          const result = await send(...request);
          const path = new URL(result.url).pathname;
          if (path === "/api/topology/refresh") {
            const snap = (await result.clone().json()).topology;
            window.push.dispatchEvent(new MessageEvent('topology', { data: JSON.stringify(snap) }));
          }
          if (path === "/api/access-control") {
            const data = await result.json();
            data.guard.requesterMac = '02:00:5E:10:00:03';
            if (!window.ready) await new Promise(resolve => window.callbacks.push(resolve));
            return Response.json(data);
          }
          return result;
        };
        return true;
      })()`);
      const refresh = "[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.trim() === 'Refresh')";
      await page.evaluate(refresh + ".click(); true");
      await page.waitUntil("window.callbacks.length && !" + refresh + ".hasAttribute('aria-busy')", "refresh response before guard", 3500);
      await page.evaluate("window.ready = true; window.callbacks.forEach(done => done()); true");
      await page.waitUntil(target + "?.disabled", "caller now protected", 2500);
      assert.ok(await page.evaluate<number>("window.callbacks.length") <= 2);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await d.close();
    }
  });

  for (const layer of ["wifi", "allow"]) {
    it(`adds newly protected devices to the ${layer} draft without changing manual choices`, async () => {
      const d = await world({ scenario: "security" });
      try {
        await signIn(page, d, PHONE);
        await page.waitUntil("document.querySelector('#topologyCard tbody tr')", "initial devices");
        await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
        await page.waitUntil(accessShown, "device lists");
        if (layer === "wifi") await page.evaluate("[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b => b.textContent.trim() === 'Whitelist').click(); true");
        else await page.click("#controlsDialog [data-section=access] [data-policy=allow]");
        const apply = `#controlsDialog [data-section=access] [data-apply=${layer}]`;
        const choice = (name: string) => `[...document.querySelector('${apply}').closest('section').querySelectorAll('label')].find(l => l.textContent.includes('${name}'))?.querySelector('input[type=checkbox]')`;
        const manual = choice("phone-wifi7"), guest = choice("living-room-tv");
        await page.waitUntil(manual + " && " + guest, "devices offered");
        await page.evaluate(manual + ".click(); true");
        assert.ok(await page.evaluate(manual + ".checked"));
        assert.equal(await page.evaluate(guest + ".disabled"), false);
        assert.equal(await page.evaluate(guest + ".checked"), false);
        await page.evaluate(`(() => {
          const send = window.fetch;
          window.fetch = async (...request) => {
            const result = await send(...request);
            // The daemon names the same caller in both answers, and the open group asks for the second by itself within a second
            if (!['/api/access-control', '/api/access-control/refresh'].includes(new URL(result.url).pathname)) return result;
            const data = await result.json();
            data.guard.requesterMac = window.moved ? null : '02:00:5E:10:00:03';
            return Response.json(data);
          };
          return true;
        })()`);
        await d.stack.monitor.refreshTopology({ ignoreCooldown: true });
        await page.waitUntil(guest + ".disabled", "caller is protected", 3000);
        assert.ok(await page.evaluate(guest + ".checked"));
        assert.ok(await page.evaluate(manual + ".checked"));
        await page.click(apply);
        await page.waitUntil(isOpen("confirmDialog"), "ready to apply");
        const preview = await page.evaluate<string>("document.querySelector('#confirmBody').textContent");
        assert.match(preview, /living-room-tv/);
        assert.match(preview, /phone-wifi7/);
        await page.click("#confirmCancel");
        await page.evaluate("window.moved = true; true");
        await d.stack.monitor.refreshTopology({ ignoreCooldown: true });
        await page.waitUntil("!" + guest + ".disabled", "previous caller is editable", 3000);
        assert.equal(await page.evaluate(guest + ".checked"), false);
        assert.ok(await page.evaluate(manual + ".checked"));
      } finally { await d.close(); }
    });
  }

  for (const priorDevices of [true, false]) {
    it(`protects the new caller on the first automatic list refresh (cached devices: ${priorDevices})`, async () => {
      const d = await world({ scenario: "security" });
      const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
        source: `window.EventSource = class extends EventTarget { constructor() { super(); window.push = this; } close() {} };
          const send = window.fetch;
          window.fetch = async (...request) => {
            const result = await send(...request);
            const path = new URL(result.url).pathname;
            if (path === "/api/topology") {
              const data = await result.json();
              window.devices = data.topology;
              if (!${priorDevices}) data.topology = null;
              return Response.json(data);
            }
            if (path === "/api/access-control/refresh") {
              const data = await result.json();
              data.guard.requesterMac = null;
              window.table = data.accessControl;
              await new Promise(resolve => { window.complete = resolve; });
              return Response.json(data);
            }
            if (path === "/api/access-control") {
              const data = await result.json();
              if (!window.published) data.accessControl = null;
              if (window.newDevices) {
                data.guard.requesterMac = "02:00:5E:10:00:03";
                window.seen = true;
              }
              return Response.json(data);
            }
            return result;
          };`,
      });
      try {
        await signIn(page, d, PHONE);
        const open = "[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access'))";
        await page.waitUntil("window.devices && " + open, "initial load");
        if (priorDevices) await page.waitUntil("document.querySelector('#topologyCard tbody tr')", "previous device list");
        await page.evaluate(open + ".click(); true");
        await page.waitUntil("!!window.complete", "automatic read for empty list");
        await page.evaluate("window.newDevices = true; window.push.dispatchEvent(new MessageEvent('topology', { data: JSON.stringify(window.devices) }))");
        await page.waitUntil("window.seen", "caller identified before list arrival");
        await page.evaluate("window.published = true; window.push.dispatchEvent(new MessageEvent('access-control', { data: JSON.stringify(window.table) }));window.complete();true");
        const add = "[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b => b.textContent.trim() === 'Add window')";
        await page.waitUntil(add + " && !" + add + ".disabled", "first list");
        await page.evaluate(add + ".click();true");
        const pick = `document.querySelector('#controlsDialog [data-section=access] select[aria-label="Choose a device…"]')`;
        await page.waitUntil(pick + "?.options.length > 1", "other devices are eligible", 2500);
        assert.equal(await page.evaluate(pick + ".textContent.includes('living-room-tv')"), false);
        assert.equal(await page.evaluate("[...document.querySelectorAll('#topologyCard tbody tr')].find(row => row.textContent.includes('living-room-tv')).lastElementChild.querySelector('button').disabled"), true);
      } finally {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
        await d.close();
      }
    });
  }

  it("recovers the protected-device list when topology arrives first after switching routers", async (t) => {
    const d = await world({ scenario: "security" });
    try {
      const { monitor, scheduler } = d.stack;
      const cpe = d.router.cpe!;
      await signIn(page, d, PHONE);
      await page.waitUntil("document.querySelector('#topologyCard tbody tr')", "initial devices");
      await page.evaluate(`(() => {
        const send = window.fetch;
        window.missingLists = false;
        window.haveLists = false;
        window.listRefreshes = 0;
        window.fetch = async (...request) => {
          const result = await send(...request);
          const path = new URL(result.url).pathname;
          if (path === "/api/access-control") {
            // The previous router's lists may still be on their way: only those after the new router's empty answer count
            if ((await result.clone().json()).accessControl) window.haveLists = window.missingLists;
            else window.missingLists = true;
          }
          if (path === "/api/access-control/refresh") window.listRefreshes++;
          return result;
        };
        return true;
      })()`);
      // Model a slow or unavailable list on the first automatic sweep.
      const refresh = monitor.refreshAccessControl.bind(monitor);
      t.mock.method(monitor, "refreshAccessControl", async () => null);
      await scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: cpe.password, family: "huawei" });
      await page.waitUntil("!document.querySelector('#topologyCard tbody tr')", "previous router retired", 2500);
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      const topology = await monitor.refreshTopology({ ignoreCooldown: true });
      assert.ok(topology?.hosts.length);
      assert.equal(!!monitor.getCachedAccessControl(), false);
      await page.waitUntil("window.missingLists", "no access list for new router yet", 3500);
      await refresh({ ignoreCooldown: true });
      // The lists reach the page by the stream, and the page then asks which devices it must not block. Opened before
      // that, the panel would read the lists itself, as it should, and that read is not what this test is about
      await page.waitUntil("window.haveLists", "the new router's lists reaching the page", 3500);
      // Nor is the read an open group makes by itself on the page's next one-second tick, whatever it already shows.
      // A page out of sight has no ticks: held there, any read counted below is one the panel needed to show its lists
      await page.evaluate("Object.defineProperty(document, 'hidden', { value: true, configurable: true }); true");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      await page.waitUntil(accessShown, "device lists");
      const add = "[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b => b.textContent.trim() === 'Add window')";
      await page.waitUntil(add + " && !" + add + ".disabled", "new router has time windows", 3000);
      await page.evaluate(add + ".click(); true");
      const pick = `document.querySelector('#controlsDialog [data-section=access] select[aria-label="Choose a device…"]')`;
      await page.waitUntil(pick + "?.options.length > 1", "eligible devices without another refresh", 2500);
      const choices = await page.evaluate<string[]>(`[...${pick}.options].map(o => o.value)`);
      assert.ok(choices.includes("02:00:5E:10:00:03"));
      assert.ok(!choices.includes("02:00:5E:10:00:01"));
      assert.equal(await page.evaluate("window.listRefreshes"), 0);
      // Back in sight, the open group reads its lists by itself, and the count sees it
      await page.evaluate("delete document.hidden; true");
      await page.waitUntil("window.listRefreshes === 1", "the open group's own read");
    } finally { await d.close(); }
  });

  for (const kind of ["online", "bedtime", "pause", "window"]) {
    it(`requires a new ${kind} choice if the device changes while confirming`, async () => {
      const d = await world({ scenario: "security" });
      try {
        const { monitor } = d.stack;
        const snap = (await monitor.refreshTopology({ ignoreCooldown: true }))!;
        const visit = kind === "online" || kind === "pause";
        const host = snap.hosts.find(h => h.macAddress === "02:00:5E:10:00:03")!;
        const mac = visit ? "02:00:5E:10:00:FC" : host.macAddress;
        if (visit) snap.hosts.push({ ...host, displayName: "VisitingTablet", macAddress: mac });
        else host.displayName = "VisitingTablet";
        await signIn(page, d, PHONE);
        await page.waitUntil("document.querySelector('#topologyCard').textContent.includes('VisitingTablet')", "initial device");
        await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
        await page.waitUntil(accessShown, "device lists");
        const native = kind === "window";
        const select = native ? '#controlsDialog [data-section=access] select[aria-label="Choose a device…"]' : '#scheduleDialog [data-schedule=device]';
        const choose = (key: string, value: string) => page.evaluate(`(() => {
          const field = document.querySelector(${literal(key)});
          field.value = ${literal(value)};
          field.dispatchEvent(new Event('change'));
          return true;
        })()`);
        const click = (key: string) => page.evaluate(`[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b=>b.textContent.trim()===${literal(key)}).click(); true`);
        if (native) await click("Add window");
        else await page.click("#controlsDialog [data-section=access] [data-action=open-schedules]");
        await page.waitUntil(`document.querySelector(${literal(select)})?.textContent.includes('VisitingTablet')`, "device picker populated");
        await choose(select, mac);
        if (!native) await choose("#scheduleDialog [data-schedule=kind]", kind);
        if (native) await click("Save");
        else await page.click("#scheduleDialog [data-schedule=save]");
        await page.waitUntil(isOpen("confirmDialog"), "review before topology refresh");
        assert.match(await page.evaluate<string>("document.querySelector('#confirmDialog').textContent"), /VisitingTablet/);
        await page.evaluate(`(() => {
          window.submitted = false;
          const send = window.fetch;
          window.fetch = (...request) => {
            const path = new URL(request[0], location.href).pathname;
            if (path === '/api/control/time-rule' || path === '/api/console/access-schedules' && request[1]?.method === 'POST') window.submitted = true;
            return send(...request);
          };
          return true;
        })()`);
        await monitor.refreshTopology({ ignoreCooldown: true });
        await page.waitUntil("!document.querySelector('#topologyCard').textContent.includes('VisitingTablet')", "new device list");
        await page.click("#confirmOk");
        await page.waitUntil("!" + isOpen("confirmDialog"), "confirmation closed");
        assert.equal(await page.evaluate("window.submitted"), false);
        assert.equal(await page.evaluate(`document.querySelector(${literal(select)})?.value`), "");
      } finally { await d.close(); }
    });
  }

  it("keeps a new window on a list already read over HTTP when earlier pushes catch up", async () => {
    const d = await world({ scenario: "security" });
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.EventSource = class extends EventTarget { constructor() { super(); window.push = this; } close() {} };
        const send = window.fetch;
        window.fetch = async (...request) => {
          const result = await send(...request);
          if (new URL(result.url).pathname === '/api/access-control') window.list = (await result.clone().json()).accessControl;
          return result;
        };
        window.replay = (delta) => {
          const frame = structuredClone(window.list);
          frame.capturedAtMs += delta;
          if (delta) frame.timeRules.revision = String(delta);
          window.push.dispatchEvent(new MessageEvent('access-control', { data: JSON.stringify(frame) }));
        };`,
    });
    try {
      await signIn(page, d, PHONE);
      await page.waitUntil("window.list && document.querySelector('#topologyCard tbody tr')", "initial list");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      await page.waitUntil(accessShown, "lists");
      await page.evaluate("[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b => b.textContent.trim() === 'Add window').click();true");
      const device = `document.querySelector('#controlsDialog [data-section=access] select[aria-label="Choose a device…"]')`;
      const chosen = "02:00:5E:10:00:03";
      await page.evaluate(`(() => {
        const s = ${device}; s.value = ${literal(chosen)}; s.dispatchEvent(new Event('change'));
        window.replay(-10); window.replay(0); return true;
      })()`);
      assert.equal(await page.evaluate(device + "?.value"), chosen);
      await page.evaluate("window.replay(10); true");
      assert.equal(await page.evaluate(device), null, "an actual newer revision still retires the draft");
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await d.close();
    }
  });

  for (const change of ["create", "edit"]) {
    it(`preserves a newer time window after a delayed ${change} response to the first one`, async () => {
      const d = await world({ scenario: "security" });
      try {
        await signIn(page, d, PHONE);
        await page.waitUntil("document.querySelector('#topologyCard tbody tr')", "device list");
        await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
        await page.waitUntil(accessShown, "device lists");
        const choose = (key: string) => page.evaluate(`[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b=>b.textContent.trim()===${literal(key)}).click(); true`);
        const device = `document.querySelector('#controlsDialog [data-section=access] select[aria-label="Choose a device…"]')`;
        const pick = (mac: string) => page.evaluate(`(() => {
          const s = ${device}; s.value = ${literal(mac)}; s.dispatchEvent(new Event('change'));
          return true;
        })()`);
        if (change === "create") {
          await choose("Add window");
          await pick("02:00:5E:10:00:03");
        } else {
          await page.click('#controlsDialog [data-section=access] button[aria-label="Edit"]');
          await page.evaluate(`(() => {
            const s = ${device}.closest('section').querySelectorAll('select')[1];
            s.selectedIndex = s.selectedIndex === 4 ? 5 : 4;
            s.dispatchEvent(new Event('change'));
            return true;
          })()`);
        }
        await holdReply("time-rule");
        await choose("Save");
        await page.waitUntil(isOpen("confirmDialog"), "review first rule");
        await page.click("#confirmOk");
        await page.waitUntil(`!!window.releaseReply && !${device}`, "new table has already arrived by event", 5000);
        await choose("Add window");
        const next = "02:00:5E:10:00:04";
        await pick(next);
        assert.equal(await page.evaluate(device + "?.value"), next);
        await page.evaluate("window.releaseReply(); true");
        await page.waitUntil(`[...document.querySelectorAll('.toast-item')].some(n => n.textContent.includes('Submitted'))`, "earlier save completed");
        assert.equal(await page.evaluate(device + "?.value"), next);
      } finally { await d.close(); }
    });
  }


  it("holds the pending window still through redraws and allows correction after refusal", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      await page.waitUntil("document.querySelector('#topologyCard tbody tr')", "device list");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      await page.waitUntil(accessShown, "device lists");
      const choose = (key: string) => page.evaluate(`[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b=>b.textContent.trim()===${literal(key)}).click(); true`);
      const device = `document.querySelector('#controlsDialog [data-section=access] select[aria-label="Choose a device…"]')`;
      await choose("Add window");
      await page.evaluate(`(() => {
        const s = ${device};
        s.value = "02:00:5E:10:00:03";
        s.dispatchEvent(new Event('change'));
        const send = window.fetch;
        window.fetch = async (...request) => {
          if (String(request[0]).endsWith('/api/control/time-rule')) {
            window.fetch = send;
            await new Promise(resolve => { window.releaseReply = resolve; });
            return Response.json({ error: 'Test failure' }, { status: 409 });
          }
          return send(...request);
        };
        return true;
      })()`);
      await choose("Save");
      await page.waitUntil(isOpen("confirmDialog"), "review");
      await page.click("#confirmOk");
      await page.waitUntil("!!window.releaseReply", "save in progress");
      const locked = device + ".matches(':disabled')";
      assert.equal(await page.evaluate(locked), true);
      await d.stack.monitor.refreshTopology({ ignoreCooldown: true });
      assert.equal(await page.evaluate(locked), true);
      await page.evaluate("window.releaseReply(); true");
      await page.waitUntil("!" + locked, "refused");
      assert.equal(await page.evaluate(device + ".value"), "02:00:5E:10:00:03");
    } finally { await d.close(); }
  });

  for (const section of ["ipFilter", "domainFilter", "portForward"] as const) {
    it(`preserves an unfinished ${section} form and its target while changing privacy`, async () => {
      const d = await world({ scenario: "security" });
      try {
        await signIn(page, d, PHONE);
        await openSection(section);
        await page.click(lan("add"));
        const domain = section === "domainFilter";
        const field = domain ? "domain" : section === "portForward" ? "name" : "wan";
        const value = domain ? "books.example.org" : section === "portForward" ? "Movie" : "198.51.100.10";
        const get = (name: string) => `document.querySelector('${card} input[name=${name}]')`;
        await page.evaluate(`(() => {
          ${get(field)}.value = ${literal(value)};
          if (${domain}) ${get("target")}.click();
          else {
            const pick = document.querySelector('${card} select[name=host]');
            pick.selectedIndex = 1;
            pick.dispatchEvent(new Event('change'));
            ${get("wanPorts")}.value = '38080';
            ${get("lanPorts")}.value = '8080';
          }
          return true;
        })()`);
        await page.click(eye);
        assert.equal(await page.evaluate(get(field) + "?.value"), value);
        const selected = domain ? get("target") + ".checked" : get("lan") + ".value";
        const target = await page.evaluate<string | boolean>(selected);
        assert.ok(target);
        if (!domain) assert.match(String(target), /^\d+\./);
        await page.click(eye);
        assert.equal(await page.evaluate(`document.querySelector('${card}').innerHTML.includes(${literal(value)}) || !!${get(field)}`), false);
        await page.click(eye);
        assert.equal(await page.evaluate(selected), target);
        assert.equal(await page.evaluate(get(field) + ".value"), value);
        await page.click(lan("stage"));
        const text = () => page.evaluate<string>(`document.querySelector('${card}').textContent`);
        const matches = () => page.evaluate<number>(`[...document.querySelectorAll('${card} p.num')]
          .filter(row => row.textContent.split(/\\s+/).some(word => word === ${literal(value)})).length`);
        assert.equal(await matches(), 1);
        if (!domain) assert.match(await text(), /38080/);
        assert.match(await text(), /02:00:5E/i);
        await page.click(lan("edit"));
        await page.evaluate(get(field) + ".value = 'unfinished'; true");
        await page.click(eye);
        assert.equal(await page.evaluate("!!" + get(field)), false);
        await page.click(eye);
        assert.equal(await page.evaluate(get(field) + ".value"), "unfinished");
        await page.click(lan("cancel"));
        assert.equal(await matches(), 1);
        await page.click(lan("edit"));
        await readGroup(page);
        await page.waitUntil(`document.querySelector('${lan("save")}')`, "reset form after refresh");
        assert.equal(await page.evaluate("!!" + get(field)), false);
        assert.equal(await matches(), 0);
        assert.equal(await sidewaysOverflow(page), 0);
      } finally { await d.close(); }
    });
  }

  for (const section of ["sipAlg", "portForward"] as const) {
    it(`pauses ${section} editing until the confirmed save finishes, even through a redraw`, async () => {
      const d = await world({ scenario: "security" });
      try {
        await signIn(page, d, PHONE);
        await openSection(section);
        const sip = section === "sipAlg";
        const control = sip ? `${card} input[name=port]` : lan("toggle");
        const disabled = `document.querySelector('${control}')?.matches(':disabled')`;
        if (!sip) await page.click(lan("add"));
        await page.evaluate(`(() => {
          const values = ${sip ? "{port:'5061'}" : "{name:'Movie',lan:'192.168.8.21',wanPorts:'38080',lanPorts:'8080'}"};
          for (const [k,v] of Object.entries(values)) {
            const e = document.querySelector('${card} input[name='+k+']');
            e.value = v; e.dispatchEvent(new Event('input'));
          }
          return true;
        })()`);
        await holdReply(sip ? "sip-alg" : "port-forwarding");
        if (!sip) await page.click(lan("stage"));
        assert.equal(await page.evaluate(disabled), false);
        await page.click(lan("save"));
        await page.waitUntil(isOpen("confirmDialog"), "review changes");
        await page.click("#confirmOk");
        await page.waitUntil("!!window.releaseReply", "save in progress");
        assert.equal(await page.evaluate(disabled), true);
        await page.click(eye);
        assert.equal(await page.evaluate(disabled), true);
        await page.evaluate("window.releaseReply(); true");
        await page.waitUntil(disabled + " === false", "editable again");
        if (sip) assert.equal(await page.evaluate("document.querySelector('" + control + "').value"), "5061");
        else assert.match(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /Movie/);
      } finally { await d.close(); }
    });
  }

  it("confirms the SIP ALG port and can disable the helper on a phone", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      card = await showLan(page, "sipAlg");
      const act = async (id: string) => {
        await page.waitUntil(`document.querySelector('${lan(id)}')?.disabled === false`, "action " + id, 4000);
        await page.click(lan(id));
      };
      const port = `${card} input[name=port]`;
      await page.waitUntil("document.querySelector('" + port + "')?.value === '5060'", "SIP settings");
      await page.evaluate("(() => { const el = document.querySelector('" + port + "'); el.value = '6080'; el.dispatchEvent(new Event('input')); return true; })()");
      await page.click(eye);
      assert.equal(await page.evaluate("document.querySelector('" + port + "').value"), "6080");
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "change SIP port");
      assert.match(await page.evaluate<string>("document.querySelector('#confirmDialog').textContent"), /6080/);
      await page.click("#confirmOk");
      await page.waitUntil(`document.querySelector('${card} [data-action=save]')?.disabled && document.querySelector('` + port + "')?.value === '6080'", "new SIP port");
      await page.click(`${card} input[name=enabled]`);
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "turn SIP off");
      await page.click("#confirmOk");
      await until(() => cpe.count("/api/security/sip", "POST") === 2, "SIP ALG off");
      assert.equal(await sidewaysOverflow(page), 0);
    } finally { await d.close(); }
  });

  it("keeps an unsuccessful SIP edit available to correct or discard", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      await openSection("sipAlg");
      const field = `document.querySelector('${card} input[name=port]')`;
      await page.evaluate(`(() => {
        const input = ${field};
        input.value = '5062';
        input.dispatchEvent(new Event('input'));
        const send = window.fetch;
        window.fetch = async (...request) => {
          if (String(request[0]).endsWith('/api/control/sip-alg')) {
            window.fetch = send;
            window.refused = true;
            return Response.json({ error: 'Test failure' }, { status: 409 });
          }
          return send(...request);
        };
        return true;
      })()`);
      await page.click(lan("save"));
      await page.waitUntil(isOpen("confirmDialog"), "review changes");
      await page.click("#confirmOk");
      await page.waitUntil(`window.refused && !${field}.matches(':disabled')`, "change refused");
      await page.click(eye);
      assert.equal(await page.evaluate(field + ".value"), "5062");
      assert.equal(await page.evaluate(`document.querySelector('${lan("save")}').matches(':disabled')`), false);
      await readGroup(page);
      await page.waitUntil(field + "?.value === '5060'", "discard changes explicitly");
    } finally { await d.close(); }
  });

  it("disables the address entry during a pending DHCP reservation", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('studio-mac'))";
      await page.waitUntil(row + "?.querySelector('[data-action=reserve-ip]')", "reserve control");
      await page.evaluate(row + ".querySelector('[data-action=reserve-ip]').click(); true");
      card = "#controlsDialog [data-section=dhcp]";
      const field = `document.querySelector('${card} input[name=reservedIp]')`;
      await page.waitUntil(field, "chosen address");
      await page.click(eye);
      await page.evaluate(`${field}.value = '192.168.8.119'; ${field}.dispatchEvent(new Event('input')); true`);
      await holdReply("dhcp-reservation");
      await page.click(lan("reserve"));
      await page.waitUntil(isOpen("confirmDialog"), "confirm address");
      await page.click("#confirmOk");
      await page.waitUntil("!!window.releaseReply", "save in progress");
      assert.equal(await page.evaluate(field + ".matches(':disabled')"), true);
      await page.click(eye);
      assert.equal(await page.evaluate(field + ".matches(':disabled')"), true);
      assert.equal(await page.evaluate(field + ".value"), "");
      await page.evaluate("window.releaseReply(); true");
      await page.waitUntil(`document.querySelector('${lan("release")}')`, "reservation complete");
      await page.click(eye);
      assert.equal(await page.evaluate(field + ".value"), "192.168.8.119");
      assert.equal(await page.evaluate(field + ".matches(':disabled')"), false);
    } finally { await d.close(); }
  });
});
