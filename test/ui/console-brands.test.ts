import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { OPENWRT_PASSWORD } from "../helpers/openwrt-router.ts";
import { FAMILY_WRITE_FEATURES } from "../../src/router-family.ts";
import { BRAND_SCENARIOS, DEMO_CERT_FINGERPRINT, type DemoDaemon, type DemoDaemonOptions, startDemoDaemon } from "../../scripts/demo-router.ts";
import type { RouterGroup } from "../../web/src/core/router-groups.ts";
import { DESKTOP, PHONE, ROOT, TOKEN, closeDialogs, isOpen, literal, openSettings, showGroup, sidewaysOverflow, signIn, until } from "./console-helpers.ts";
import { setup, step, teardown } from "./hooks.ts";

/**
 * The console on routers other than the verified H168-383: other brands, and other Huawei
 * models. Each test starts the real daemon against an in-process mock router of its own (no `.env`,
 * no network) and looks at it in a headless Chrome. console.test.ts holds the rest of the console.
 *
 * It is a file of its own because of time: `--test-timeout` in `npm run test:browser` covers a whole
 * file, and in one file with console.test.ts these tests ran past it on a slow CI machine.
 */

describe("the console on routers of other brands", () => {
  let chrome: ChromeHandle | null = null;
  let page: Page;

  setup(async () => {
    assert.ok(fs.existsSync(path.join(ROOT, "dist", "web", "public", "index.html")), "build the console first: npm run build:web");
    const launched = await step("headless Chrome", () => launchChrome());
    chrome = launched;
    page = await step("a browser tab", () => openPage(launched));
  });

  teardown(async () => {
    const runningChrome = chrome;
    if (runningChrome) await step("closing Chrome", () => closeChrome(runningChrome));
  });

  /** A daemon on another brand's router, identified and with its slow reads done. */
  async function brand(scenario: NonNullable<DemoDaemonOptions["scenario"]>): Promise<DemoDaemon> {
    const demo = await startDemoDaemon({ port: 0, token: TOKEN, scenario });
    await demo.stack.monitor.identifyDevice();
    await Promise.allSettled([
      demo.stack.monitor.refreshTopology({ ignoreCooldown: true }),
      demo.stack.monitor.refreshNeighbors({ ignoreCooldown: true }),
      demo.stack.monitor.refreshSettings({ ignoreCooldown: true }),
    ]);
    return demo;
  }

  /**
   * What is wrong with the text inside `scope` as shown: a value printed that never should be, a card
   * left blank, and on a router of another brand Huawei's own words (the agent test's prompt aside).
   */
  async function textProblems(scope: string, otherBrand: boolean): Promise<string[]> {
    return await page.evaluate<string[]>(`(() => {
      const root = document.querySelector(${literal(scope)});
      if (!root) return ["nothing at " + ${literal(scope)}];
      const out = [];
      const text = root.innerText;
      const bad = /\\bundefined\\b|\\bNaN\\b|\\[object Object\\]|Invalid Date/.exec(text);
      if (bad) out.push(${literal(scope)} + ": " + JSON.stringify(text.slice(Math.max(0, bad.index - 50), bad.index + 30)));
      for (const card of root.querySelectorAll('[id$="Card"]')) if (card.getClientRects().length > 0 && card.innerText.trim().length < 4) out.push(card.id + " is blank");
      if (${otherBrand ? "true" : "false"}) {
        const copy = root.cloneNode(true);
        for (const prompt of copy.querySelectorAll("pre, select")) prompt.remove();
        const huawei = /HiLink|device\\/information|\\/api\\/(?:device|net|user|monitoring|dialup)\\//.exec(copy.textContent);
        if (huawei) out.push(${literal(scope)} + ": Huawei's words " + JSON.stringify(huawei[0]));
      }
      return out;
    })()`);
  }

  function simulateRollbackProgress(demo: DemoDaemon, readFailures: () => number): void {
    const heal = demo.stack.selfHeal!;
    const status = heal.status();
    const now = new Date().toISOString();
    const deadlineIso = new Date(Date.now() + 180_000).toISOString();
    heal.status = () => ({ ...status, lockRollback: { afterMin: null, probeEnabled: true,
      watch: { lockUpdatedAtIso: now, wanUpSinceIso: null, deadlineIso,
        undo: "restore", probe: { checkedAtIso: now, failures: readFailures(), pending: false } } } });
  }

  it("keeps updating rollback progress when a successful poll takes longer than its interval", async () => {
    const demo = await brand("unverified");
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `const schedule = window.setInterval;
        window.setInterval = (fn, delay, ...args) => {
          if (delay === 10000) { (window.polls ??= []).push(fn); return 0; }
          return schedule(fn, delay, ...args);
        };`,
    });
    try {
      let failures = 1;
      simulateRollbackProgress(demo, () => failures);
      await signIn(page, demo, PHONE);
      await page.click('[data-action="open-controls"]');
      const text = "document.querySelector('#controlsDialog').textContent";
      await page.waitUntil(text + ".includes('Consecutive checks without a reply · 1')", "initial progress");
      await page.evaluate(`(() => {
        const send = window.fetch;
        window.waiting = [];
        window.fetch = async (...request) => {
          const result = await send(...request);
          if (new URL(result.url).pathname === '/api/session/status') await new Promise(resolve => window.waiting.push(resolve));
          return result;
        };
        window.tick = () => window.polls.forEach(fn => fn());
        return true;
      })()`);
      for (failures = 2; failures <= 3; failures++) {
        await page.evaluate("window.tick(); true");
        await page.waitUntil("window.waiting.length === 1", "slow reply held");
        await page.evaluate("window.tick(); window.waiting.shift()(); true");
        await page.waitUntil(text + `.includes('Consecutive checks without a reply · ${failures}')`, "progress after an overlapping tick", 2500);
      }
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await demo.close();
    }
  });

  it("keeps the newest rollback observation when a prior status reply arrives last", async () => {
    const demo = await brand("unverified");
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.EventSource = class extends EventTarget { constructor() { super(); window.push = this; } close() {} };`,
    });
    try {
      let failures = 7;
      simulateRollbackProgress(demo, () => failures);
      await signIn(page, demo, PHONE);
      await page.click('[data-action="open-controls"]');
      await page.waitUntil(isOpen("controlsDialog"), "controls");
      await page.evaluate(`(() => {
        const send = window.fetch;
        window.fetch = async (...request) => {
          const result = await send(...request);
          if (new URL(result.url).pathname === '/api/session/status') {
            window.fetch = send;
            await new Promise(resolve => { window.releaseStatus = resolve; });
          }
          return result;
        };
        window.changeLock = () => window.push.dispatchEvent(new MessageEvent('control:applied', { data: JSON.stringify({
          summaryZh: "模拟", summaryEn: "Simulated",
          lockState: { mode: "unlocked", updatedAtIso: new Date().toISOString(), lteBands: "all", nrBands: [], cellLock: null }
        }) }));
        return window.changeLock();
      })()`);
      await page.waitUntil("!!window.releaseStatus", "old status held", 2500);
      failures = 1;
      await page.evaluate("window.changeLock()");
      const text = "document.querySelector('#controlsDialog').textContent";
      await page.waitUntil(text + ".includes('Consecutive checks without a reply · 1')", "latest status", 2500);
      await page.evaluate("window.releaseStatus(); true");
      await sleep(180);
      assert.match(await page.evaluate<string>(text), /Consecutive checks without a reply · 1/);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await demo.close();
    }
  });

  for (const scenario of ["openwrt", "unverified"] as const) {
    it(`shows ongoing lock checks on ${scenario} regardless of enabled controls`, async () => {
      const demo = await brand(scenario);
      try {
        const { selfHeal, settings, scheduler } = demo.stack;
        assert.ok(selfHeal);
        if (scenario === "unverified") {
          for (const feature of FAMILY_WRITE_FEATURES) settings.disableWrite("B535-232", feature);
          scheduler.device.setDisabledWrites(settings.disabledWrites);
        }
        const status = selfHeal.status();
        const now = new Date().toISOString();
        selfHeal.status = () => ({ ...status, lockRollback: { afterMin: null, probeEnabled: true,
          watch: { lockUpdatedAtIso: now, wanUpSinceIso: null, deadlineIso: new Date(Date.now() + 180_000).toISOString(),
            undo: "restore", probe: { checkedAtIso: now, failures: 2, pending: false } } } });
        await signIn(page, demo, PHONE);
        await page.click('[data-action="open-controls"]');
        await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
        const text = await page.evaluate<string>("document.querySelector('#controlsDialog').textContent");
        assert.match(text, /WAN self-healing/);
        assert.match(text, /Consecutive checks without a reply · 2/);
        assert.match(text, /restore the band setting/);
        assert.equal(await sidewaysOverflow(page), 0);
      } finally { await demo.close(); }
    });
  }

  for (const [index, scenario] of (["unverified", ...BRAND_SCENARIOS] as const).entries()) {
    it(`walks the console on ${scenario}: every view shows data or says the router does not provide it, light or dark, and on a phone`, async () => {
      const demo = await brand(scenario);
      const otherBrand = scenario !== "unverified";
      const problems: string[] = [];
      try {
        // Light and dark take turns from world to world
        await page.viewport(DESKTOP);
        await page.goto(`${demo.baseUrl}/`);
        await page.evaluate(`localStorage.setItem("fengsui.theme", ${literal(index % 2 === 0 ? "fengsui-sujian" : "fengsui-sujian-ye")}); true`);
        await signIn(page, demo);
        problems.push(...(await textProblems("#appView", otherBrand)));
        // Nearby cells and connected devices: rows, or a notice that says why there are none
        for (const card of ["neighborsCard", "topologyCard"]) {
          const shown = await page.evaluate<{ rows: number; text: string }>(`({ rows: document.querySelectorAll('#${card} tbody tr').length, text: document.getElementById('${card}').innerText })`);
          if (shown.rows === 0 && shown.text.trim().split("\n").length < 2) problems.push(`${card}: no rows and nothing said`);
        }
        await page.click('[data-view="sms"]');
        await page.waitUntil("document.querySelector('#smsListPane')?.innerText.trim().length > 0", "the SMS page");
        problems.push(...(await textProblems("#appView", otherBrand)));
        await page.click('[data-view="dashboard"]');
        await page.click('[data-action="open-controls"]');
        await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
        await page.waitUntil("!document.querySelector('#controlsDialog .loading')", "the drawer's sections");
        problems.push(...(await textProblems("#controlsDialog", otherBrand)));
        await closeDialogs(page);
        await openSettings(page, "Device");
        problems.push(...(await textProblems("#settingsDialog", otherBrand)));
        await closeDialogs(page);
        // A phone: the dashboard and the drawer fit its width
        await signIn(page, demo, PHONE);
        if ((await sidewaysOverflow(page)) > 0) problems.push("the dashboard scrolls sideways on a phone");
        await page.click('[data-action="open-controls"]');
        await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
        if ((await sidewaysOverflow(page)) > 0) problems.push("the drawer scrolls sideways on a phone");
        await closeDialogs(page);
        assert.deepEqual(problems, []);
        assert.deepEqual(page.exceptions, []);
      } finally {
        page.exceptions.length = 0;
        await demo.close();
      }
    });
  }

  it("shows a ZTE mobile router's battery, SIM card, ICCID and sensors, and fits a phone screen", async () => {
    const demo = await brand("zte");
    try {
      await signIn(page, demo);
      await page.waitUntil("document.getElementById('healthCard').textContent.includes('Battery')", "the battery row");
      const health = await page.evaluate<string>("document.getElementById('healthCard').textContent");
      assert.match(health, /Battery\s*\d+% · on battery/);
      assert.match(health, /4G modem 41 · 5G modem 44 · PA 39 · Wi-Fi 47 · Battery 34 °C/, "each sensor apart");
      assert.match(health, /Router load\s*CPU 18% · memory 46%/);
      assert.match(health, /Firmware update\s*Available/);
      assert.match(health, /Uptime\s*—/, "no uptime of the router's own");
      const operator = await page.evaluate<string>("document.getElementById('operatorCard').textContent");
      assert.match(operator, /SIM\s*Ready/);
      assert.match(operator, /SIM slot\s*\??\s*Physical card/);
      assert.match(operator, /PIN\s*\??\s*Off · PIN 3 · PUK 10 tries left/);
      assert.match(operator, /Roaming\s*\??\s*Not roaming/);
      // The ICCID is masked until the identity card is revealed
      const identity = await page.evaluate<string>("document.getElementById('identityCard').textContent");
      assert.match(identity, /ICCID\s*893530\*{13}/);
      assert.doesNotMatch(identity, /8935301000000000000/);
      await signIn(page, demo, PHONE);
      assert.equal(await sidewaysOverflow(page), 0, "the new rows fit a phone screen");
      assert.deepEqual(page.exceptions, []);
    } finally {
      await demo.close();
    }
  });

  it("offers a driver brand's antenna in the controls drawer, asks first, and writes the router's own code", async () => {
    const demo = await brand("nradio");
    try {
      await signIn(page, demo);
      await page.click('[data-action="open-controls"]');
      await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
      await page.waitUntil(`[...document.querySelectorAll('#controlsDialog button')].some((b) => b.textContent.trim() === 'External')`, "the antenna section");
      await page.evaluate(`[...document.querySelectorAll('#controlsDialog button')].find((b) => b.textContent.trim() === 'External').click(); true`);
      await page.waitUntil(isOpen("confirmDialog"), "the antenna's confirmation");
      assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /never checked on a real router/);
      await page.click("#confirmOk");
      await until(() => demo.stack.scheduler.genericWrites.some((w) => w.feature === "antenna"), "the antenna write");
      const write = demo.stack.scheduler.genericWrites.find((w) => w.feature === "antenna");
      assert.deepEqual([write?.endpoints, write?.readback], [["nradio:/api/device/antenna_set_type"], "match"]);
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      await demo.close();
    }
  });

  // Keep the stream connecting while the normal REST UI receives the retained setting.
  async function withoutLockEvents(demo: DemoDaemon): Promise<void> {
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: "window.EventSource = class extends EventTarget { close() {} };",
    });
    try {
      await signIn(page, demo);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  }

  async function expectSubmission(): Promise<void> {
    const notice = ".toast-item[data-tone=success], .toast-item[data-tone=info]";
    await page.waitUntil(`document.querySelector('${notice}') !== null`, "the notice for a submitted lock change");
    assert.deepEqual(await page.evaluate<string[]>(`[...document.querySelectorAll('${notice}')].map(t => t.dataset.tone)`), ["info"]);
    assert.match(await page.evaluate<string>(`document.querySelector('${notice}').dataset.message`), /submitted.+check.+router/i);
    assert.deepEqual(page.exceptions, []);
  }

  it("shows a verified external band change without a write event or losing a half-typed selection", async (t) => {
    const demo = await brand("pinsu");
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `const schedule = window.setInterval;
        window.setInterval = (fn, delay, ...args) => {
          if (delay === 10000) (window.testPolls ??= []).push(fn);
          return schedule(fn, delay, ...args);
        };`,
    });
    try {
      const first = { ...demo.stack.controls.getPersistedLockState(), mode: "band_lock" as const, lteBands: [3] };
      demo.stack.stateStore.update({ lockState: first });
      const drift = { status: "drift" as const, issues: ["B3 no longer selected"], checkedAtIso: null, routerLteBands: [7] };
      t.mock.method(demo.stack.controls, "getLockVerification", () => demo.stack.controls.getPersistedLockState().lteBands === first.lteBands
        ? drift : { ...drift, status: "consistent", issues: [] });
      await signIn(page, demo);
      await page.waitUntil("document.querySelector('#bannerArea').textContent.includes('B3 no longer selected')", "the old drift warning");
      await page.click('[data-action="open-controls"]');
      await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
      const field = "document.querySelector('#controlsDialog input[data-bands=lte]')";
      const current = "document.getElementById('controlsDialog').textContent";
      await page.waitUntil(`${field} && ${current}.includes('Band lock · B3')`, "the current band");
      await page.evaluate(`(() => { const input = ${field}; input.value = '1,3'; input.dispatchEvent(new Event('input')); input.focus(); return true; })()`);
      // The independent read closed the old watch, with no control:applied.
      demo.stack.stateStore.update({ lockState: { ...first, lteBands: [7] } });
      await page.evaluate("window.testPolls.forEach((poll) => poll()); true");
      await page.waitUntil(`${current}.includes('Band lock · B7')`, "the actual setting on the next poll", 3000);
      await page.waitUntil("!document.querySelector('#bannerArea').textContent.includes('B3 no longer selected')", "the warning to clear");
      assert.deepEqual(await page.evaluate(`[${field}.value, document.activeElement === ${field}]`), ["1,3", true]);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await closeDialogs(page);
      await demo.close();
    }
  });

  it("reports only submission when the stream is connecting and the band reply retains the old choice", async (t) => {
    const demo = await brand("pinsu");
    try {
      const current = demo.stack.stateStore.getState().lockState;
      assert.equal(current.mode, "unlocked");
      const lock = t.mock.method(demo.stack.controls, "lockBands", async () => current);
      await withoutLockEvents(demo);
      await page.click('[data-action="open-controls"]');
      await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
      await page.waitUntil("document.querySelector('#controlsDialog input[data-bands=lte]') !== null", "the LTE field");
      await page.evaluate("(() => { const input = document.querySelector('#controlsDialog input[data-bands=lte]'); input.value = '3'; input.dispatchEvent(new Event('input')); return true; })()");
      await page.evaluate("[...document.querySelectorAll('#controlsDialog button')].find((b) => b.textContent.trim() === 'Lock the selected bands').click(); true");
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
      await page.click("#confirmOk");
      await until(() => lock.mock.callCount() === 1, "the lock request");
      await expectSubmission();
    } finally {
      await closeDialogs(page);
      await demo.close();
    }
  });

  it("reports only submission when the stream is connecting and quick unlock retains a band", async (t) => {
    const demo = await brand("hilink-shared");
    try {
      const current = await demo.stack.controls.lockBands({ lteBands: [3] });
      assert.notEqual(current.mode, "unlocked");
      const unlock = t.mock.method(demo.stack.controls, "unlockAllLocks", async () => current);
      await withoutLockEvents(demo);
      await page.waitUntil("document.querySelector('#progressArea [data-action=unlock-now]') !== null", "the undo button");
      await page.click("#progressArea [data-action=unlock-now]");
      await page.waitUntil(isOpen("confirmDialog"), "the unlock confirmation");
      await page.click("#confirmOk");
      await until(() => unlock.mock.callCount() === 1, "the unlock request");
      await expectSubmission();
    } finally {
      await closeDialogs(page);
      await demo.close();
    }
  });

  it("reports only submission when the stream is connecting and the cell reply retains automatic mode", async (t) => {
    const demo = await brand("hilink-shared");
    try {
      const current = demo.stack.stateStore.getState().lockState;
      assert.equal(current.mode, "unlocked");
      const lock = t.mock.method(demo.stack.controls, "lockCell", async () => current);
      await withoutLockEvents(demo);
      await page.waitUntil("document.querySelector('#neighborsCard')?.textContent.includes('Manual lock')", "the manual lock button");
      await page.evaluate(`[...document.querySelectorAll('#neighborsCard button')].find((b) => b.textContent.includes('Manual lock')).click(); true`);
      await page.waitUntil(isOpen("cellLockDialog"), "the cell lock dialog");
      await page.evaluate(
        `(() => { const [rat, band] = document.querySelectorAll('#cellLockDialog form > div.grid select'); rat.value = 'NR'; rat.dispatchEvent(new Event('change', { bubbles: true })); band.value = '78'; band.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`
      );
      await page.evaluate(`(() => { const inputs = document.querySelectorAll('#cellLockDialog form > label input[type=number]'); inputs[0].value = '650000'; inputs[1].value = '142'; inputs[1].dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await page.waitUntil(`document.querySelector('#cellLockDialog button[type="submit"]').disabled === false`, "the lock allowed");
      await page.click('#cellLockDialog button[type="submit"]');
      await until(() => lock.mock.callCount() === 1, "the cell lock request");
      await page.waitUntil(`!${isOpen("cellLockDialog")}`, "the dialog to close");
      await expectSubmission();
    } finally {
      await closeDialogs(page);
      await demo.close();
    }
  });

  it("explains the lock WAN check on a statusless router and respects a live opt-out", async () => {
    const demo = await brand("pinsu");
    try {
      await signIn(page, demo);
      await page.click('[data-action="open-controls"]');
      await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
      const lock = "[...document.querySelectorAll('#controlsDialog button')].find((b) => b.textContent.trim() === 'Lock the selected bands')";
      await page.waitUntil(`${lock} !== undefined`, "the band lock");
      // Something that is no band first: the field says so, tied to it, and the mark goes once it is a band
      await page.evaluate("(() => { const input = document.querySelector('#controlsDialog input[data-bands=lte]'); input.value = 'B3x'; input.dispatchEvent(new Event('input')); return true; })()");
      const bandsField = "document.querySelector('#controlsDialog input[data-bands=lte]')";
      assert.deepEqual(
        await page.evaluate<[string | null, string]>(`[${bandsField}.getAttribute('aria-invalid'), document.getElementById(${bandsField}.getAttribute('aria-describedby'))?.textContent ?? '']`),
        ["true", "The 4G field holds something that is not a 3GPP band number."]
      );
      // A 4G band typed in (a lock needs one), then the lock
      await page.evaluate("const input = document.querySelector('#controlsDialog input[data-bands=lte]'); input.value = '3'; input.dispatchEvent(new Event('input')); true");
      assert.deepEqual(await page.evaluate<[boolean, boolean]>(`[${bandsField}.hasAttribute('aria-invalid'), ${bandsField}.hasAttribute('aria-describedby')]`), [false, false]);
      await page.evaluate(`${lock}.click(); true`);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
      const text = await page.evaluate<string>("document.getElementById('confirmDialog').textContent");
      assert.match(text, /10 minutes[\s\S]*HTTPS/);
      assert.doesNotMatch(text, /cannot tell and does not undo/);
      await page.click("#confirmCancel");
      await closeDialogs(page);
      await openSettings(page, "General");
      const setting = "document.querySelector('#settingsDialog select[data-setting=lockWanCheck]')";
      await page.waitUntil(`${setting}?.value === 'env'`, "default network check");
      assert.match(await page.evaluate<string>("document.getElementById('settingsDialog').innerText"), /Cloudflare.*Apple.*Google/);
      await page.evaluate(`(() => {const el=${setting};el.value="1";el.dispatchEvent(new Event('change'));return true;})()`);
      await page.waitUntil(`${setting}?.value === "1" && !${setting}.disabled`, "opt-out saved");
      assert.equal(demo.stack.selfHeal?.status().lockRollback.probeEnabled, false);
      await closeDialogs(page);
      await page.click('[data-action="open-controls"]');
      await page.waitUntil(isOpen("controlsDialog"), "reopen controls");
      await page.evaluate("(() => { const el = document.querySelector('#controlsDialog input[data-bands=lte]'); el.value = '3'; el.dispatchEvent(new Event('input')); return true; })()");
      await page.evaluate(`${lock}.click(); true`);
      await page.waitUntil(isOpen("confirmDialog"), "confirmation after opting out");
      const off = await page.evaluate<string>("document.getElementById('confirmDialog').textContent");
      assert.match(off, /does not report whether it is connected[\s\S]*does not undo it/);
      assert.doesNotMatch(off, /HTTPS/);
      await page.click("#confirmCancel");
      await closeDialogs(page);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await demo.close();
    }
  });

  it("offers no lock on a brand whose interface has none: no lock section, no nearby cells, and the brand's own switches", async () => {
    const demo = await brand("dlink");
    try {
      await signIn(page, demo);
      // Nearby cells: the brand's interface has no read for them, and the card says so instead of waiting
      await page.waitUntil(`/This model does not provide this/.test(document.querySelector('#neighborsCard')?.textContent ?? '')`, "the nearby cells card's notice");
      assert.equal(await page.evaluate<number>("document.querySelectorAll('#neighborsCard tbody tr').length"), 0, "no cell to lock");
      assert.equal(await page.evaluate<boolean>("[...document.querySelectorAll('#neighborsCard button')].some((b) => /Scan now|^All$/.test(b.textContent.trim()))"), false, "nothing to scan for or filter");
      await page.click('[data-action="open-controls"]');
      await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
      await page.waitUntil(`/Turn mobile data off/.test(document.getElementById('controlsDialog').textContent)`, "the mobile data switch");
      const drawer = await page.evaluate<string>("document.getElementById('controlsDialog').textContent");
      assert.doesNotMatch(drawer, /Band lock|Unlock all|Cell lock/, "nothing to lock, and nothing to unlock");
      assert.match(drawer, /Turn mobile data on/);
      // The groups this brand has something in: no Wi-Fi switch, no firewall, no ports
      assert.deepEqual(await page.evaluate<string[]>("[...document.querySelectorAll('#controlsDialog .fs-rs-nav [data-group]')].map((b) => b.dataset.group)"), ["cellular", "devices", "system"]);
      await showGroup(page, "system");
      await page.waitUntil(`/Reboot router/.test(document.getElementById('controlsDialog').textContent)`, "the reboot, under System");
      const features = demo.stack.scheduler.getStatus().device.features;
      assert.deepEqual([features.bandLock, features.cellLock, features.mobileData], ["not_implemented", "not_implemented", "enabled"]);
      await closeDialogs(page);
      // The AI agent test's prompt is made for this router: its brand, no lock to test, and the device report instead of the HiLink probe
      await openSettings(page, "Device");
      const pre = "document.querySelector('#settingsDialog [data-agent-test=prompt] pre')";
      await page.waitUntil(`${pre}?.textContent.includes('DWR-961')`, "the prompt for this router");
      const prompt = await page.evaluate<string>(`${pre}.textContent`);
      assert.match(prompt, /The router: D-Link \(DWR series 4G routers\), model DWR-961/);
      assert.doesNotMatch(prompt, /lock_band|lock_cell|unlock_rf_locks/, "no lock to test");
      assert.match(prompt, /probe_router_endpoints reads Huawei HiLink endpoints only and is refused on this router, so do not call it/);
      assert.match(prompt, /Network mode \(set_network_mode\): ask me first/);
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      await demo.close();
    }
  });

  it("shows an HTTPS router's own certificate, sends nothing until its owner trusts it, and keeps the fingerprint with the connection", async () => {
    const demo = await brand("https");
    try {
      await signIn(page, demo);
      await openSettings(page, "Router");
      const dialog = "document.getElementById('settingsDialog')";
      const type = (selector: string, value: string): Promise<boolean> =>
        page.evaluate(`(() => { const el = ${dialog}.querySelector(${literal(selector)}); el.value = ${literal(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      const press = (label: string): Promise<boolean> => page.evaluate(`[...${dialog}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${literal(label)}).click(); true`);
      await type("input[autocomplete=off]", "https://192.168.1.1");
      await type("input[type=password]", OPENWRT_PASSWORD);
      const before = demo.stack.scheduler.getStatus().totalSessionsCompleted;
      await press("Test connection");
      await page.waitUntil(`${dialog}.querySelector('[data-role=certificate]') !== null`, "the certificate to compare");
      const shown = await page.evaluate<string>(`${dialog}.querySelector('[data-role=certificate]').textContent`);
      const pairs = (DEMO_CERT_FINGERPRINT.match(/.{2}/g) ?? []).join(":");
      assert.ok(shown.includes(pairs), "the fingerprint in pairs, as a browser shows it");
      assert.match(shown, /CN=OpenWrt/);
      assert.match(shown, /2036-01-01/);
      assert.match(await page.evaluate<string>(`${dialog}.textContent`), /certificate it signed itself.*The password was not sent/);
      assert.equal(demo.stack.scheduler.getStatus().totalSessionsCompleted, before, "no session with a router nobody trusted yet");
      await press("Trust this certificate");
      await page.waitUntil(`/Connected/.test(${dialog}.querySelector('.fs-notice[data-tone=success]')?.textContent ?? '')`, "the test with the trusted certificate");
      await press("Test and save");
      await page.waitUntil(`${dialog}.querySelector('[data-role=certificate-trusted]') !== null`, "the saved connection's trusted certificate");
      assert.ok((await page.evaluate<string>(`${dialog}.querySelector('[data-role=certificate-trusted]').textContent`)).includes(pairs));
      assert.deepEqual([demo.stack.settings.cpe?.url, demo.stack.settings.cpe?.certFingerprint], ["https://192.168.1.1", DEMO_CERT_FINGERPRINT]);
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      await demo.close();
    }
  });

  /** Open the controls drawer and wait for the cellular settings to be read and drawn. */
  async function openCellular(row: string): Promise<void> {
    await page.click('[data-action="open-controls"]');
    await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
    await page.waitUntil(`document.querySelector('#controlsDialog [data-section="cellular"][data-loaded="1"] [data-cellular="${row}"]') !== null`, `the ${row} row of the cellular settings, once they are read`);
  }
  const cellularRows = `[...document.querySelectorAll('#controlsDialog [data-section="cellular"] [data-cellular]')].map((el) => el.dataset.cellular)`;
  const confirmText = "document.getElementById('confirmDialog').textContent";

  it("says before a ZTE router's unlock that it takes effect once the router restarts", async () => {
    const demo = await brand("zte");
    try {
      await signIn(page, demo);
      await page.click('[data-action="open-controls"]');
      await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
      const unlock = "[...document.querySelectorAll('#controlsDialog button')].find((b) => b.textContent.trim() === 'Remove all locks')";
      await page.waitUntil(`${unlock} !== undefined`, "the unlock");
      await page.evaluate(`${unlock}.click(); true`);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
      assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /On this router a removed cell lock takes effect once it restarts; FengSui does not restart it for you/);
      await page.click("#confirmCancel");
      await closeDialogs(page);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await demo.close();
    }
  });

  it("offers the H165-383's 5G mode beside its network mode, and sends both in one write (#71)", async () => {
    const demo = await brand("hilink-h165");
    try {
      await signIn(page, demo);
      await openCellular("networkMode");
      const row = `document.querySelector('[data-cellular="networkMode"]')`;
      assert.deepEqual(await page.evaluate<string[]>(`[...${row}.querySelectorAll('select[name="fiveGMode"] option')].map((o) => o.value)`), ["sa", "nsa", "sa_nsa"]);
      assert.match(await page.evaluate<string>(`document.querySelector('[data-section="cellular"]').textContent`), /5G mode: SA \+ NSA/);
      // Offered with the automatic mode only, as the router's own page does
      const pick = (mode: string) => page.evaluate(`(() => { const select = ${row}.querySelector('select:not([name])'); select.value = '${mode}'; select.dispatchEvent(new Event('change')); return true; })()`);
      await pick("lte");
      assert.equal(await page.evaluate<boolean>(`${row}.querySelector('select[name="fiveGMode"]').disabled`), true);
      await pick("auto");
      assert.equal(await page.evaluate<boolean>(`${row}.querySelector('select[name="fiveGMode"]').disabled`), false);
      await page.evaluate(`(() => { const select = ${row}.querySelector('select[name="fiveGMode"]'); select.value = 'sa'; select.dispatchEvent(new Event('change')); return true; })()`);
      await page.click('[data-cellular="networkMode"] button');
      await page.waitUntil(isOpen("confirmDialog"), "the mode's confirmation");
      const text = await page.evaluate<string>(confirmText);
      assert.match(text, /Switch to “Automatic”/);
      assert.match(text, /5G mode becomes “SA only \(standalone\)”/);
      assert.match(text, /checked on a real H165-383; SA only was not/);
      await page.click("#confirmOk");
      await until(() => demo.stack.scheduler.genericWrites.some((w) => w.feature === "networkMode"), "the mode write");
      const mode = demo.stack.scheduler.genericWrites.find((w) => w.feature === "networkMode");
      assert.deepEqual([mode?.endpoints, mode?.readback], [["/api/net/net-mode"], "match"]);
      await page.waitUntil(`document.querySelector('[data-section="cellular"]').textContent.includes('5G mode: SA only')`, "the 5G mode the router reads back");
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      page.exceptions.length = 0;
      await demo.close();
    }
  });

  it("shows a ZTE router's cellular settings, asks before each write with what it risks, and sends it once", async () => {
    const demo = await brand("zte");
    try {
      await signIn(page, demo);
      await openCellular("ussd");
      // What ZTE's goform pages have: no airplane switch, no counters to clear; the data limit is in the card of the router's own traffic counters
      assert.deepEqual(await page.evaluate<string[]>(cellularRows), ["networkMode", "operatorSelect", "simSlot", "simPin", "roaming", "apn", "ussd"]);
      assert.deepEqual(await page.evaluate<string[]>(`[...document.querySelectorAll('#controlsDialog [data-section="counters"] [data-cellular]')].map((el) => el.dataset.cellular)`), ["dataLimit"]);
      // The data limit is saved with its button: a tick, not a switch like roaming's, and said so
      assert.deepEqual(
        await page.evaluate<boolean[]>(`[document.querySelector('[data-cellular="dataLimit"] input[type="checkbox"]').classList.contains('checkbox'), document.querySelector('[data-cellular="roaming"] input[type="checkbox"]').classList.contains('toggle')]`),
        [true, true]
      );
      assert.match(await page.evaluate<string>(`document.querySelector('[data-cellular="dataLimit"]').parentElement.textContent`), /written to the router only when you choose Save/);

      // The network mode: the confirmation says the setting is put back if the internet stays down
      await page.evaluate(`(() => { const select = document.querySelector('[data-cellular="networkMode"] select'); select.value = 'lte'; select.dispatchEvent(new Event('change')); return true; })()`);
      await page.click('[data-cellular="networkMode"] button');
      await page.waitUntil(isOpen("confirmDialog"), "the mode's confirmation");
      const modeText = await page.evaluate<string>(confirmText);
      assert.match(modeText, /Switch to “4G only”/);
      assert.match(modeText, /more than 3 minutes after the change, FengSui puts this setting back/);
      assert.match(modeText, /never checked on a real router/);
      await page.click("#confirmOk");
      await until(() => demo.stack.scheduler.genericWrites.some((w) => w.feature === "networkMode"), "the mode write");
      const mode = demo.stack.scheduler.genericWrites.find((w) => w.feature === "networkMode");
      assert.deepEqual([mode?.endpoints, mode?.readback], [["zte-goform:SET_BEARER_PREFERENCE"], "match"]);
      await page.waitUntil(`document.querySelector('[data-section="cellular"]').textContent.includes('Now: 4G only')`, "the mode the router reads back");

      // The PIN: the attempts the router reports are in the confirmation, and a cancel sends nothing
      await page.evaluate(`(() => { const pin = document.querySelector('[data-cellular="simPin"] input'); pin.value = '1234'; return true; })()`);
      await page.click('[data-cellular="simPin"] button');
      await page.waitUntil(isOpen("confirmDialog"), "the PIN's confirmation");
      assert.match(await page.evaluate<string>(confirmText), /The router reports 3 attempts left\. FengSui sends this once and does not try again/);
      await page.click("#confirmCancel");
      await page.waitUntil(`!${isOpen("confirmDialog")}`, "the PIN's confirmation to close");
      assert.equal(demo.stack.scheduler.genericWrites.filter((w) => w.feature === "simPin").length, 0, "nothing sent on a cancel");
      // What was typed is still there after the polls that came in meanwhile: the section is not redrawn under the typist
      assert.equal(await page.evaluate<string>(`document.querySelector('[data-cellular="simPin"] input').value`), "1234");

      // USSD: the operator's answer is shown as text, and neither it nor the code is kept anywhere
      await page.evaluate(`(() => { const code = document.querySelector('[data-cellular="ussd"] input'); code.value = '*100#'; return true; })()`);
      await page.click('[data-cellular="ussd"] button');
      await page.waitUntil(isOpen("confirmDialog"), "the USSD confirmation");
      assert.match(await page.evaluate<string>(confirmText), /Some codes order a service or cost money/);
      await page.click("#confirmOk");
      await page.waitUntil(`document.querySelector('[data-ussd-answer="answered"]') !== null`, "the operator's answer");
      assert.match(await page.evaluate<string>(`document.querySelector('[data-ussd-answer]').textContent`), /^Carrier-Lab: your balance is/);
      const kept = JSON.stringify([demo.stack.scheduler.genericWrites, demo.stack.scheduler.getStatus()]);
      assert.ok(!kept.includes("*100#") && !kept.includes("your balance"), "neither the code nor the answer is in a record");
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
      await signIn(page, demo, PHONE);
      await openCellular("ussd");
      assert.equal(await sidewaysOverflow(page), 0, "the cellular settings fit a phone screen");
      await closeDialogs(page);
    } finally {
      await demo.close();
    }
  });

  it("counts a live client without a valid device address but never offers it as an access target", async () => {
    const demo = await brand("zte");
    try {
      const current = demo.stack.monitor.getCachedTopology();
      assert.ok(current);
      const countsByMedium = { LAN_1000M: 0, LAN_100M: 0, LAN_OTHER: 0, WIFI_2_4G: 0, WIFI_5G: 0, WIFI_OTHER: 1, UNKNOWN: 0 };
      demo.stack.monitor.getCachedTopology = () => ({ ...current, hosts: [], unidentifiedActive: 1, countsByMedium });
      await signIn(page, demo, PHONE);
      const card = "document.querySelector('#topologyCard')";
      await page.waitUntil(card + ".textContent.includes('1 online')", "online count without addresses");
      const text = await page.evaluate<string>(card + ".innerText");
      assert.match(text, /without a valid MAC address/);
      assert.doesNotMatch(text, /No devices online/);
      assert.equal(await page.evaluate("document.querySelector('#topologyCard tbody tr') === null"), true);
      assert.deepEqual(page.exceptions, []);
    } finally { await demo.close(); }
  });

  it("identifies a remaining NSA-only restriction without prefilling the shared 5G field", async () => {
    const demo = await brand("openwrt");
    try {
      demo.stack.stateStore.update({ lockState: {
        mode: "band_lock", updatedAtIso: new Date().toISOString(), lteBands: "all", nrBands: [], cellLock: null,
        bandReadback: { lteBands: "all", nrBands: "all", nrNsaBands: [78], networkMode: "auto" },
      } });
      await signIn(page, demo, PHONE);
      await page.waitUntil("document.querySelector('#healthCard').textContent.includes('Band lock')", "remaining bands");
      assert.match(await page.evaluate<string>("document.querySelector('#healthCard').textContent"), /NSA [Nn]78/);
      await page.click('[data-action="open-controls"]');
      await page.waitUntil("document.querySelector('#controlsDialog [data-bands=nr]')", "5G band selection");
      assert.equal(await page.evaluate<string>("document.querySelector('#controlsDialog [data-bands=nr]').value"), "");
    } finally { await demo.close(); }
  });

  it("shows DHCP leases on OpenWrt without claiming that the clients are online or offline", async () => {
    const demo = await brand("openwrt");
    try {
      await signIn(page, demo, PHONE);
      await page.waitUntil("!!document.querySelector('#topologyCard tbody tr')", "a leased address");
      const text = await page.evaluate<string>("document.querySelector('#topologyCard').innerText");
      assert.match(text, /DHCP leases/);
      assert.match(text, /printer/);
      assert.doesNotMatch(text, /\d+ online|offline/i);
      assert.match(await page.evaluate<string>("document.querySelector('#healthCard').textContent"), /Devices online\s*—/);
      assert.equal(await page.evaluate("document.querySelector('#topologyCard [role=switch]') === null"), true);
      assert.deepEqual(page.exceptions, []);
    } finally { await demo.close(); }
  });

  it("says on the dashboard that the router is restarting once a reboot goes out", async () => {
    const demo = await brand("openwrt");
    try {
      await signIn(page, demo);
      await showGroup(page, "system");
      await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
      const reboot = "[...document.querySelectorAll('#controlsDialog button')].find((b) => b.textContent.includes('Reboot router'))";
      await page.waitUntil(`${reboot} && !${reboot}.disabled`, "the reboot button");
      await page.evaluate(`${reboot}.click(); true`);
      await page.waitUntil(isOpen("confirmDialog"), "the reboot confirmation");
      await page.evaluate("(() => { const box = document.getElementById('confirmTypeInput'); box.value = 'reboot'; box.dispatchEvent(new Event('input')); return true; })()");
      await page.click("#confirmOk");
      await until(() => demo.stack.scheduler.genericWrites.some((w) => w.feature === "reboot"), "the reboot write");
      await closeDialogs(page);
      await page.waitUntil("/The router is restarting/.test(document.querySelector('#progressArea [data-progress=reboot]')?.textContent ?? '')", "the restarting banner");
      assert.match(await page.evaluate<string>("document.querySelector('#progressArea [data-progress=reboot]').textContent"), /The restart went out \d+ s ago/);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await demo.close();
    }
  });

  it("says before airplane mode goes on that only FengSui turns it off again, and offers no PIN without an attempts count", async () => {
    const demo = await brand("openwrt");
    try {
      await signIn(page, demo);
      await openCellular("airplaneSwitch");
      const rows = await page.evaluate<string[]>(cellularRows);
      assert.ok(rows.includes("networkMode") && rows.includes("operatorSelect") && rows.includes("apn") && !rows.includes("ussd"), rows.join(","));
      await page.click('[data-cellular="airplaneSwitch"] input[type="checkbox"]');
      await page.waitUntil(isOpen("confirmDialog"), "the airplane mode confirmation");
      const text = await page.evaluate<string>(confirmText);
      assert.match(text, /disconnects from the mobile network until you come back to FengSui and turn it off/);
      assert.match(text, /only turn airplane mode off from the local network/);
      // Cutting the way back in asks for a typed word, as a reboot does
      assert.equal(await page.evaluate<boolean>("document.getElementById('confirmOk').disabled"), true, "nothing goes on before the word is typed");
      await page.evaluate("(() => { const box = document.getElementById('confirmTypeInput'); box.value = 'airplane'; box.dispatchEvent(new Event('input')); return true; })()");
      assert.equal(await page.evaluate<boolean>("document.getElementById('confirmOk').disabled"), false);
      await page.click("#confirmOk");
      await until(() => demo.stack.scheduler.genericWrites.some((w) => w.feature === "airplaneSwitch"), "the airplane mode write");
      assert.deepEqual(demo.stack.scheduler.genericWrites.find((w) => w.feature === "airplaneSwitch")?.endpoints, ["openwrt:AT+CFUN"]);
      // An access point on OpenWrt takes a name and a type: no user name or password field
      await page.click('[data-cellular="apn"] [data-apn-mode="manual"]');
      await page.waitUntil(`document.querySelector('[data-cellular="apn"] input[type="text"]') !== null`, "the access point form");
      assert.deepEqual(await page.evaluate<Array<string | null>>(`["auto", "manual"].map((m) => document.querySelector('[data-apn-mode="' + m + '"]').getAttribute('aria-pressed'))`), ["false", "true"]);
      assert.equal(await page.evaluate<number>(`document.querySelectorAll('[data-cellular="apn"] input[type="password"]').length`), 0);
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      await demo.close();
    }
  });

  it("locks several candidate cells where the brand can: a row per extra cell, each checked, one write, said as unverified and kept on a click beside it", async () => {
    const demo = await brand("openwrt");
    try {
      await signIn(page, demo);
      await page.waitUntil("/Serving cell.*WAN unconfirmed/.test(document.querySelector('#operatorCard')?.textContent ?? '')", "the radio does not confirm the WAN");
      await page.waitUntil(`[...document.querySelectorAll('#neighborsCard button')].some((b) => b.textContent.includes('Manual lock'))`, "the manual lock button");
      await page.evaluate(`[...document.querySelectorAll('#neighborsCard button')].find((b) => b.textContent.includes('Manual lock')).click(); true`);
      await page.waitUntil(isOpen("cellLockDialog"), "the cell lock dialog");
      // 4G on band 3 (literal page code: nothing is spliced into it)
      await page.evaluate(
        `(() => { const [rat, band] = document.querySelectorAll('#cellLockDialog form > div.grid select'); rat.value = 'LTE'; rat.dispatchEvent(new Event('change', { bubbles: true })); band.value = '3'; band.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`
      );
      // A PCI out of range is marked on the field itself and read with it; the error line is polite, not an alert
      await page.evaluate(`(() => { const inputs = document.querySelectorAll('#cellLockDialog form > label input[type=number]'); inputs[0].value = '1850'; inputs[1].value = '99999'; inputs[1].dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      const pciField = "document.querySelectorAll('#cellLockDialog form > label input[type=number]')[1]";
      assert.deepEqual(await page.evaluate<[string | null, string | null, string | null, string | null]>(`[${pciField}.getAttribute('aria-invalid'), ${pciField}.getAttribute('aria-describedby'), document.getElementById('clFormError').getAttribute('aria-live'), document.getElementById('clFormError').getAttribute('role')]`), ["true", "clFormError clPciHint", "polite", null]);
      await page.evaluate(`(() => { const inputs = document.querySelectorAll('#cellLockDialog form > label input[type=number]'); inputs[0].value = '1850'; inputs[1].value = '211'; inputs[1].dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      assert.equal(await page.evaluate<boolean>(`${pciField}.hasAttribute('aria-invalid')`), false);
      await page.evaluate(`[...document.querySelectorAll('#cellLockDialog button')].find((b) => b.textContent.includes('Add a candidate cell')).click(); true`);
      await page.waitUntil(`document.querySelectorAll('#cellLockDialog [aria-label="Remove this cell"]').length === 1`, "a candidate row");
      // The same cell twice is caught before anything is sent
      await page.evaluate(`(() => { const row = document.querySelector('#cellLockDialog [aria-label="Remove this cell"]').parentElement; const [band, arfcn, pci] = row.querySelectorAll('select, input'); band.value = '3'; arfcn.value = '1850'; pci.value = '211'; pci.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      assert.match(await page.evaluate<string>(`document.getElementById('clFormError').textContent`), /Candidate cell 2: The same cell is named twice/);
      assert.equal(await page.evaluate<boolean>(`document.querySelector('#cellLockDialog button[type="submit"]').disabled`), true);
      await page.evaluate(`(() => { const row = document.querySelector('#cellLockDialog [aria-label="Remove this cell"]').parentElement; const [band, arfcn, pci] = row.querySelectorAll('select, input'); band.value = '1'; arfcn.value = '300'; pci.value = '142'; pci.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await page.waitUntil(`document.querySelector('#cellLockDialog button[type="submit"]').disabled === false`, "the lock allowed");
      // Nobody checked this write on the model, said as the controls drawer says it
      assert.match(await page.evaluate<string>(`document.querySelector('#cellLockDialog [data-role=experimental]')?.textContent ?? ''`), /never checked on a real router of this model/);
      // A click beside the form keeps it open with what was typed
      await page.evaluate(`document.querySelector('#cellLockDialog .modal-backdrop button').click(); true`);
      assert.equal(await page.evaluate<boolean>(isOpen("cellLockDialog")), true, "still open");
      assert.equal(await page.evaluate<string>(`document.querySelectorAll('#cellLockDialog form > label input[type=number]')[1].value`), "211");
      await page.click('#cellLockDialog button[type="submit"]');
      await until(() => demo.stack.scheduler.genericWrites.some((w) => w.feature === "cellLock"), "the cell lock write");
      const write = demo.stack.scheduler.genericWrites.find((w) => w.feature === "cellLock");
      assert.deepEqual([write?.endpoints, write?.readback], [["openwrt:AT+QNWLOCK/4g"], "match"]);
      assert.deepEqual(demo.stack.stateStore.getState().lockState.cellLock?.more, [{ band: 1, arfcn: 300, pci: 142 }]);
      await page.waitUntil("document.getElementById('healthCard').textContent.includes('PCI 211 +1')", "the lock shown with its extra cell");
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      await demo.close();
    }
  });

  it("offers another HiLink model the H168-383's switches, Wi-Fi 7, antenna and 5G bands where it found their endpoints, and locks an NR cell", async () => {
    /** Every group of the drawer this router has, one after the other: the cards' titles, the 5G band field, the words. */
    const drawer = async (): Promise<{ titles: string[]; nrField: boolean; text: string }> => {
      await page.click('[data-action="open-controls"]');
      await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
      const groups = await page.evaluate<RouterGroup[]>("[...document.querySelectorAll('#controlsDialog .fs-rs-nav [data-group]')].map((b) => b.dataset.group)");
      const seen = { titles: [] as string[], nrField: false, text: "" };
      // A router with one group has no tabs to pick from
      for (const group of groups.length > 0 ? groups : [null]) {
        if (group !== null) await showGroup(page, group);
        await page.waitUntil("!document.querySelector('#controlsDialog .loading')", "the group's cards");
        const part = await page.evaluate<{ titles: string[]; nrField: boolean; text: string }>(
          `({ titles: [...document.querySelectorAll('#controlsDialog section > h4')].map((h) => h.textContent.trim().replace(/\\?$/, "")), nrField: document.querySelector('#controlsDialog input[data-bands="nr"]') !== null, text: document.getElementById('controlsDialog').textContent })`
        );
        seen.titles.push(...part.titles);
        seen.nrField ||= part.nrField;
        seen.text += part.text;
      }
      return seen;
    };
    const demo = await brand("hilink-shared");
    try {
      assert.deepEqual(demo.stack.scheduler.getStatus().device.lockRats, ["LTE", "NR"]);
      await signIn(page, demo);
      const shown = await drawer();
      for (const title of ["Security", "Wi-Fi 7", "Antenna"]) assert.ok(shown.titles.includes(title), `the ${title} section: ${shown.titles.join(" | ")}`);
      assert.equal(shown.nrField, true, "the 5G band field");
      assert.match(shown.text, /5G: type the bands/);
      // The switches read the settings this router reports, so they can be used
      await showGroup(page, "firewall");
      await page.waitUntil(`Boolean([...document.querySelectorAll('#controlsDialog section')].find((s) => s.querySelector('h4')?.textContent.trim().startsWith('Security'))?.querySelector('input[type=checkbox]:not([disabled])'))`, "a switch to use");
      await closeDialogs(page);

      // An NR cell, by hand: the dialog offers the 3GPP NR bands and takes a cell on n78
      await page.waitUntil(`[...document.querySelectorAll('#neighborsCard button')].some((b) => b.textContent.includes('Manual lock'))`, "the manual lock button");
      await page.evaluate(`[...document.querySelectorAll('#neighborsCard button')].find((b) => b.textContent.includes('Manual lock')).click(); true`);
      await page.waitUntil(isOpen("cellLockDialog"), "the cell lock dialog");
      await page.evaluate(
        `(() => { const [rat, band] = document.querySelectorAll('#cellLockDialog form > div.grid select'); rat.value = 'NR'; rat.dispatchEvent(new Event('change', { bubbles: true })); band.value = '78'; band.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`
      );
      await page.evaluate(`(() => { const inputs = document.querySelectorAll('#cellLockDialog form > label input[type=number]'); inputs[0].value = '650000'; inputs[1].value = '142'; inputs[1].dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await page.waitUntil(`document.querySelector('#cellLockDialog button[type="submit"]').disabled === false`, "the lock allowed");
      assert.match(await page.evaluate<string>(`document.querySelector('#cellLockDialog [data-role=experimental]')?.textContent ?? ''`), /never checked on a real router of this model/);
      await page.click('#cellLockDialog button[type="submit"]');
      await until(() => demo.stack.scheduler.genericWrites.some((w) => w.feature === "cellLock"), "the cell lock write");
      const write = demo.stack.scheduler.genericWrites.find((w) => w.feature === "cellLock");
      assert.deepEqual([write?.endpoints, write?.outcome, write?.readback], [["/api/net/lock-freq"], "applied", "match"]);
      assert.deepEqual(demo.stack.stateStore.getState().lockState.cellLock, { rat: "NR", band: 78, arfcn: 650000, pci: 142 });
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      page.exceptions.length = 0;
      await demo.close();
    }

    // Its lock-freq with a 4G side only: no 5G band field, and the note says 4G cells still lock
    const lte = await brand("hilink-shared-lte");
    try {
      assert.deepEqual(lte.stack.scheduler.getStatus().device.lockRats, ["LTE"]);
      await signIn(page, lte);
      const shown = await drawer();
      assert.equal(shown.nrField, false, "no 5G band field");
      assert.match(shown.text, /no 5G band lock; lock a 4G cell from Nearby cells/);
      assert.doesNotMatch(shown.text, /no NR band or cell lock/);
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      page.exceptions.length = 0;
      await lte.close();
    }

    // The B535-232 of the live demo found none of those endpoints: no such section, no 5G band field
    const b535 = await brand("unverified");
    try {
      await signIn(page, b535);
      const shown = await drawer();
      for (const title of ["Security", "Wi-Fi 7"]) assert.ok(!shown.titles.includes(title), `no ${title} section: ${shown.titles.join(" | ")}`);
      assert.equal(shown.nrField, false, "no 5G band field");
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      page.exceptions.length = 0;
      await b535.close();
    }
  });

  it("marks a device whose link the router does not say (a DHCP lease) as such, not as wired", async () => {
    const demo = await brand("openwrt");
    try {
      await signIn(page, demo);
      await page.waitUntil("document.getElementById('topologyCard').textContent.includes('printer')", "the device list");
      assert.match(await page.evaluate<string>("document.getElementById('topologyCard').textContent"), /Link not reported/);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await demo.close();
    }
  });
});
