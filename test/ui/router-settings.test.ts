import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { ON_DEMAND_REFRESH_MIN_GAP_MS } from "../../src/cpe-monitor.ts";
import { CUSTOM_THEME, THEMES } from "../../web/src/core/prefs.ts";
import { AUTO_READ_MS, FRESH_READ_MS } from "../../web/src/core/router-groups.ts";
import { DESKTOP, PHONE, closeDialogs, isOpen, literal, readGroup, showGroup, showLan, sidewaysOverflow, signIn, until, world } from "./console-helpers.ts";
import { setup, step, teardown } from "./hooks.ts";

/**
 * The router's settings as one drawer: one read for the group on screen, the same read again by itself
 * while the drawer is open, and a change checked against the router when what is shown is not fresh.
 */
describe("the router's settings, in a browser", () => {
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

  const DRAWER = "document.getElementById('controlsDialog')";
  const READ = `${DRAWER}.querySelector('[data-action=read-group]')`;
  const STAMP = `${DRAWER}.querySelector('[data-role=group-read]').textContent`;
  const setting = (key: string): string => `${DRAWER}.querySelector('[data-setting="${key}"]')`;
  const PING = setting("firewall.wanPortPingSwitch");
  const MAIN = setting("firewall.mainSwitch");
  /** Older than a change may rest on, younger than the next read by itself. */
  const STALE = FRESH_READ_MS + 2000;

  /** From here on the page notes each request it sends: the method, the path, and which LAN panel a read asked for. */
  const watch = () =>
    page.evaluate(`(() => {
      window.sent = [];
      window.unanswered = 0;
      const send = window.fetch;
      window.fetch = (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href);
        const body = typeof init?.body === 'string' ? init.body : '';
        window.sent.push((init?.method ?? 'GET') + ' ' + url.pathname + (url.pathname === '/api/lan-settings/refresh' ? ' ' + (JSON.parse(body).section ?? '') : ''));
        window.unanswered++;
        return send(input, init).finally(() => { window.unanswered--; });
      };
      return true;
    })()`);
  /**
   * Watched since before the drawer opened: wait until nothing the page asked for is unanswered, and stays
   * so (one answer may send the next request), then forget what was sent so far.
   */
  const settle = async (): Promise<void> => {
    for (;;) {
      await page.waitUntil("window.unanswered === 0", "the page's requests to be answered");
      await sleep(250);
      if (await page.evaluate<boolean>("window.unanswered === 0")) break;
    }
    await page.evaluate("window.sent.length = 0; true");
  };
  const posts = (): Promise<string[]> => page.evaluate<string[]>("window.sent.filter((line) => line.startsWith('POST'))");
  /**
   * The page's clock moved ahead, what it sent so far forgotten, and `then` done, in one step: no reading
   * pushed by the daemon comes in between.
   */
  const ahead = (ms: number, then = "") =>
    page.evaluate(`(() => {
      const real = window.realNow ?? (window.realNow = Date.now.bind(Date));
      window.movedBy = (window.movedBy ?? 0) + ${ms};
      const by = window.movedBy;
      Date.now = () => real() + by;
      window.sent.length = 0;
      ${then};
      return true;
    })()`);
  /** A request the page sent since the clock was last moved, answered, and the page given a moment to draw what came back. */
  const answered = async (line: string, what: string): Promise<void> => {
    await page.waitUntil(`window.sent.includes(${literal(line)}) && window.unanswered === 0`, what);
    await sleep(300);
  };
  const said = (words: string): string => `[...document.querySelectorAll('.toast-item')].some((item) => item.textContent.includes(${literal(words)}))`;
  const warned = (): Promise<boolean> => page.evaluate<boolean>("[...document.querySelectorAll('.toast-item')].some((item) => item.textContent.includes('differs from what was shown'))");

  it("has one Read in its head for the group on screen, says when the group was read, and docks beside the dashboard on a wide screen", async () => {
    const d = await world();
    try {
      await signIn(page, d, DESKTOP);
      await watch();
      await showGroup(page, "firewall");
      await page.waitUntil(`${PING} !== null && !${DRAWER}.querySelector('.loading')`, "the firewall's switches and lists");
      // Docked, nothing is dimmed and the dashboard stays live beside it
      assert.deepEqual(await page.evaluate<boolean[]>(`[${DRAWER}.matches(':modal'), document.documentElement.classList.contains('fs-docked')]`), [false, true]);
      assert.equal(await page.evaluate<number>(`${DRAWER}.querySelectorAll('[data-action=read-group]').length`), 1);
      assert.equal(await page.evaluate<number>(`[...${DRAWER}.querySelectorAll('[data-scroll] button')].filter((b) => /^(Read|Refresh)$/.test(b.textContent.trim())).length`), 0, "no card has a read of its own");
      assert.match(await page.evaluate<string>(STAMP), /^Updated \d\d:\d\d:\d\d$/);

      await settle();
      await page.click("#controlsDialog [data-action=read-group]");
      assert.deepEqual(await page.evaluate<[boolean, string]>(`[${READ}.disabled, ${STAMP}]`), [true, "Reading…"]);
      await page.waitUntil(`${READ}.disabled === false`, "the read to end");
      // One press: the switches, and each list of the group
      assert.deepEqual((await posts()).sort(), ["POST /api/lan-settings/refresh domainFilter", "POST /api/lan-settings/refresh ipFilter", "POST /api/settings/refresh"]);
      assert.match(await page.evaluate<string>(STAMP), /^Updated \d\d:\d\d:\d\d$/);
      await closeDialogs(page);

      // Below that width it is a sheet over the page
      await page.viewport({ ...DESKTOP, width: 1100 });
      await showGroup(page, "firewall");
      assert.deepEqual(await page.evaluate<boolean[]>(`[${DRAWER}.matches(':modal'), document.documentElement.classList.contains('fs-docked')]`), [true, false]);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });

  it("reads the open group again a quarter of a minute on without drawing it anew, and not behind a confirmation or a closed drawer", async () => {
    const d = await world();
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      await signIn(page, d, DESKTOP);
      await watch();
      await showGroup(page, "firewall");
      await page.waitUntil(`${PING} !== null && !${DRAWER}.querySelector('.loading')`, "the firewall's switches and lists");
      await settle();
      await readGroup(page);
      const before = await page.evaluate<string>(STAMP);
      // Something half typed, with the cursor in it
      await page.evaluate(`(() => {
        window.kept = [${MAIN}, ${setting("dmzIp")}];
        const field = window.kept[1];
        field.value = '192.168.8.7';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.focus();
        return true;
      })()`);
      // The seconds in the head must have moved on by the time the group is read again
      await sleep(1100);
      await ahead(AUTO_READ_MS - 6000);
      await sleep(2200);
      assert.deepEqual(await posts(), [], "not yet");
      await ahead(7000);
      await page.waitUntil("window.sent.filter((line) => line.startsWith('POST')).length >= 3", "the read by itself");
      await page.waitUntil(`${STAMP} !== ${literal(before)}`, "the time in the head");
      assert.deepEqual((await posts()).sort(), ["POST /api/lan-settings/refresh domainFilter", "POST /api/lan-settings/refresh ipFilter", "POST /api/settings/refresh"], "once each");
      assert.match(await page.evaluate<string>(STAMP), /^Updated \d\d:\d\d:\d\d$/);
      assert.deepEqual(
        await page.evaluate<[boolean, boolean, string, boolean]>("[window.kept[0].isConnected, window.kept[1].isConnected, window.kept[1].value, document.activeElement === window.kept[1]]"),
        [true, true, "192.168.8.7", true],
        "the same switch, and the address being typed still in its field"
      );
      assert.equal(await warned(), false);
      await page.evaluate("(() => { const field = window.kept[1]; field.value = ''; field.dispatchEvent(new Event('input', { bubbles: true })); field.blur(); return true; })()");

      // Changed on the router's own page meanwhile: the next read by itself shows it, and says nothing, as nobody was changing anything
      await readGroup(page);
      assert.equal(await page.evaluate<boolean>(`${PING}.checked`), false);
      cpe.router.firewall.wanPing = 1;
      await ahead(AUTO_READ_MS + 1000);
      await page.waitUntil(`${PING}.checked === true`, "the switch to follow the router");
      assert.equal(await warned(), false);

      // Behind a confirmation nothing is read: what it asks about stays as it was asked
      await readGroup(page);
      await page.evaluate(`${PING}.click(); true`);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
      await ahead(AUTO_READ_MS + 1000);
      await sleep(2500);
      assert.deepEqual(await posts(), []);
      await page.click("#confirmCancel");
      await page.waitUntil(`!${isOpen("confirmDialog")}`, "the confirmation to close");

      // Nor while a write is on its way: a reading asked for right behind it reaches the router before the write's own readings do
      await readGroup(page);
      await page.evaluate(`(() => {
        const send = window.fetch;
        window.fetch = async (input, init) => {
          const res = await send(input, init);
          if (String(input).endsWith('/api/control/security')) {
            window.fetch = send;
            await new Promise((resolve) => { window.releaseWrite = resolve; });
          }
          return res;
        };
        return true;
      })()`);
      await page.evaluate(`${PING}.click(); true`);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation of a write");
      await page.click("#confirmOk");
      await page.waitUntil("typeof window.releaseWrite === 'function'", "the write, answered but held back from the page");
      await ahead(AUTO_READ_MS + 1000);
      await sleep(2500);
      assert.deepEqual(await posts(), []);
      await page.evaluate("window.releaseWrite(); true");
      await page.waitUntil(`${PING}.disabled === false && ${PING}.checked === false`, "the switch where the write put it");
      // With the write answered, the group is read by itself again: its lists, as the write itself has just read the switches back
      await page.waitUntil("window.sent.some((line) => line.startsWith('POST /api/lan-settings/refresh'))", "the next read by itself");

      // Nor with the drawer closed
      await closeDialogs(page);
      await ahead(AUTO_READ_MS + 1000);
      await sleep(2500);
      assert.deepEqual(await posts(), []);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });

  it("checks a change against the router first when what is shown is older than three seconds, and stops when the router differs", async () => {
    const d = await world();
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const writes = (): number => cpe.stats.writes.length;
      await signIn(page, d, DESKTOP);
      await watch();
      await showGroup(page, "firewall");
      await page.waitUntil(`${PING} !== null && !${DRAWER}.querySelector('.loading')`, "the firewall's switches and lists");
      await settle();

      // Just read: straight to the confirmation
      await readGroup(page);
      await ahead(0, `${PING}.click()`);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
      assert.deepEqual(await posts(), []);
      await page.click("#confirmCancel");
      await page.waitUntil(`!${isOpen("confirmDialog")} && ${PING}.checked === false`, "the switch as it was");

      // Older than that: read once more, the same, so the confirmation follows
      await readGroup(page);
      await ahead(STALE, `${PING}.click()`);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation after the check");
      assert.deepEqual(await posts(), ["POST /api/settings/refresh"]);
      await page.click("#confirmCancel");
      await page.waitUntil(`!${isOpen("confirmDialog")} && ${PING}.checked === false`, "the switch as it was");

      // Changed on the router's own page meanwhile: the owner is told to look again, and nothing is asked or sent
      await readGroup(page);
      cpe.router.firewall.wanPing = 1;
      const sentBefore = writes();
      await ahead(STALE, `${MAIN}.click()`);
      await page.waitUntil("[...document.querySelectorAll('.toast-item')].some((item) => item.textContent.includes('differs from what was shown'))", "the warning");
      assert.equal(await page.evaluate<boolean>(isOpen("confirmDialog")), false);
      assert.deepEqual(await posts(), ["POST /api/settings/refresh"]);
      assert.equal(writes(), sentBefore, "nothing reached the router");
      // The drawer shows the router as it is now, ready for the next try
      await page.waitUntil(`${PING}.checked === true && ${MAIN}.checked === true && ${MAIN}.disabled === false`, "the router as it is");
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });

  it("changes nothing, and says why, when the router cannot be read first because someone is on its own page", async () => {
    const d = await world();
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      await signIn(page, d, DESKTOP);
      await watch();
      await showGroup(page, "firewall");
      await page.waitUntil(`${PING} !== null && !${DRAWER}.querySelector('.loading')`, "the firewall's switches and lists");
      await settle();
      await readGroup(page);
      const sentBefore = cpe.stats.writes.length;
      // Someone logs in to the router's own page as the switch is pressed: FengSui stands back, and answers the read with the settings it had
      const pressed = ahead(STALE, `${PING}.click()`);
      cpe.human.loginSameIp();
      await pressed;
      await page.waitUntil(said("Someone is using the router's admin page"), "why nothing was changed");
      assert.deepEqual(await posts(), ["POST /api/settings/refresh"]);
      assert.equal(await page.evaluate<boolean>(isOpen("confirmDialog")), false, "nothing is asked on a reading that is not the router's of now");
      assert.equal(cpe.stats.writes.length, sentBefore, "nothing reached the router");
      await page.waitUntil(`${PING}.checked === false`, "the switch as it was");
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });

  it("does not judge a lock by the reading FengSui had when the router cannot be read", async () => {
    const d = await world();
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      await signIn(page, d, DESKTOP);
      await watch();
      await showGroup(page, "cellular");
      const unlock = `[...${DRAWER}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Remove all locks')`;
      await page.waitUntil(`${unlock} !== undefined && !${unlock}.disabled`, "the unlock");
      await settle();
      // A reading under two seconds old is answered as it is: wait for one older than that, with time left before the next
      await until(() => {
        const age = Date.now() - (d.stack.monitor.getCachedTelemetry()?.capturedAtMs ?? 0);
        return age > ON_DEMAND_REFRESH_MIN_GAP_MS + 300 && age < d.stack.monitor.pollIntervalMs - 800;
      }, "a reading neither fresh nor about to be replaced");
      const pressed = ahead(STALE, `${unlock}.click()`);
      cpe.human.loginSameIp();
      await pressed;
      await page.waitUntil(said("Someone is using the router's admin page"), "why nothing was changed");
      assert.equal(await page.evaluate<boolean>(isOpen("confirmDialog")), false);
      assert.deepEqual(await page.evaluate<string[]>("window.sent.filter((line) => line.includes('/api/telemetry'))"), ["POST /api/telemetry/refresh"], "the lock is not fetched for a reading that is not of now");
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });

  it("keeps what is staged in a list across another group, the list's own switch and the reads by itself, and says so only when a read takes it away", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      await signIn(page, d, DESKTOP);
      await watch();
      const card = await showLan(page, "domainFilter");
      const press = async (id: string): Promise<void> => {
        await page.waitUntil(`document.querySelector('${card} [data-action=${id}]')?.disabled === false`, `the ${id} button`);
        await page.click(`${card} [data-action=${id}]`);
      };
      const stage = async (domain: string): Promise<void> => {
        await press("add");
        await page.evaluate(`document.querySelector('${card} input[name=domain]').value = ${literal(domain)}; true`);
        await press("stage");
      };
      const shows = (domain: string): Promise<boolean> => page.evaluate<boolean>(`document.querySelector('${card}')?.textContent.includes(${literal(domain)}) === true`);
      // The one switch in the head shows names and addresses, and says that it does
      const eye = "#controlsDialog button[aria-pressed][aria-label]";
      await page.click(eye);
      await page.waitUntil(`document.querySelector('${eye}')?.getAttribute('aria-pressed') === 'true'`, "the switch in the head, on");
      await stage("library.example.org");
      assert.equal(await shows("library.example.org"), true);

      // A look at another group and back: the card as it was left
      await showGroup(page, "cellular");
      await showGroup(page, "firewall");
      await page.waitUntil(`document.querySelector('${card} [data-lan]')?.childElementCount > 0`, "the card again");
      assert.equal(await shows("library.example.org"), true, "what was staged is still there");

      // The list is not in force: its own switch, turned on from the card
      await settle();
      assert.equal(cpe.router.firewall.urlFilter, 0);
      await page.click(`${card} [data-enable=urlFilterSwitch]`);
      await page.waitUntil(isOpen("confirmDialog"), "the switch's confirmation");
      await page.click("#confirmOk");
      await until(() => cpe.router.firewall.urlFilter === 1, "the filter on");
      await page.waitUntil(`document.querySelector('${card} [data-role=list-off]') === null && window.unanswered === 0`, "the list in force");
      assert.equal(await shows("library.example.org"), true);
      // The read by itself reads the list as in force. Its rows are what they were, so what is staged stays, and nothing is said
      await ahead(AUTO_READ_MS + 1000);
      await answered("POST /api/lan-settings/refresh domainFilter", "the list, read by itself");
      assert.equal(await shows("library.example.org"), true, "still staged after the read");
      assert.equal(await warned(), false);
      // And it is saved against that reading
      await press("save");
      await page.waitUntil(isOpen("confirmDialog"), "the list's confirmation");
      await page.click("#confirmOk");
      await until(() => /<value>library\.example\.org<\/value>/.test(cpe.router.lan.domains.deny), "the rule on the router");
      await page.waitUntil(`document.querySelector('${card} [data-action=save]')?.disabled === true && window.unanswered === 0`, "the list as saved");

      // Emptied on the router's own page with nothing staged here: the next read by itself shows it, without a word
      const saved = cpe.router.lan.domains.deny;
      cpe.router.lan.domains.deny = "";
      await ahead(AUTO_READ_MS + 1000);
      await answered("POST /api/lan-settings/refresh domainFilter", "the emptied list, read by itself");
      assert.equal(await shows("library.example.org"), false);
      assert.equal(await warned(), false, "nobody was changing anything");

      // With a rule staged, a read that brings other rows takes it away, and says so
      await stage("museum.example.org");
      assert.equal(await shows("museum.example.org"), true);
      cpe.router.lan.domains.deny = saved;
      await ahead(AUTO_READ_MS + 1000);
      await page.waitUntil(said("differs from what was shown"), "the warning");
      assert.deepEqual([await shows("museum.example.org"), await shows("library.example.org")], [false, true]);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });

  it("leaves the device lists as they are drawn when a read by itself shows the same", async () => {
    const d = await world();
    try {
      await signIn(page, d, DESKTOP);
      await watch();
      await showGroup(page, "devices");
      const lists = `${DRAWER}.querySelector('[data-section=access]')`;
      await page.waitUntil(`${lists}?.childElementCount > 0 && /^Updated/.test(${STAMP})`, "the device lists");
      await settle();
      await readGroup(page);
      await page.evaluate(`(() => { window.kept = [...${lists}.children]; return true; })()`);
      await ahead(AUTO_READ_MS + 1000);
      await answered("POST /api/access-control/refresh", "the lists, read by itself");
      assert.equal(await page.evaluate<boolean>("window.kept.length > 0 && window.kept.every((part) => part.isConnected)"), true, "the same elements: nothing unfolded was folded, nothing typed was lost");
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });

  it("follows a write turned on or off elsewhere while it is open: the cards that came with it are drawn, and the ones that stay say what they may do", async () => {
    const d = await world({ scenario: "security" });
    try {
      const { device } = d.stack.scheduler;
      const model = device.current?.model;
      assert.ok(model);
      device.setDisabledWrites([{ model, feature: "accessControl" }, { model, feature: "firewallMacFilter" }]);
      await signIn(page, d, DESKTOP);
      await showGroup(page, "devices");
      await page.waitUntil(`${DRAWER}.querySelector('[data-section=schedules]') !== null`, "the way to the plans");
      assert.equal(await page.evaluate<boolean>(`${DRAWER}.querySelector('[data-section=access]') === null`), true, "no lists while their writes are off");
      // Turned on again in FengSui's settings: the page hears of it with the daemon's next status
      device.setDisabledWrites([]);
      await page.waitUntil(`${DRAWER}.querySelector('[data-section=access]')?.childElementCount > 0`, "the lists, drawn in the card that came back", 20_000);

      const card = await showLan(page, "sipAlg");
      await page.waitUntil(`document.querySelector('${card} [data-action=save]') !== null`, "the SIP ALG card, with its save");
      device.setDisabledWrites([{ model, feature: "sipAlg" }]);
      await page.waitUntil(`document.querySelector('${card} [data-role=write-off]') !== null`, "the card saying why it cannot be changed", 20_000);
      assert.equal(await page.evaluate<boolean>(`document.querySelector('${card} [data-action=save]') === null`), true);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });

  it("waits for a read by itself that is still unanswered, and reads a card again by itself whose first read failed", async () => {
    const d = await world();
    try {
      await signIn(page, d, DESKTOP);
      await watch();
      // The first read of one list fails on its way
      await page.evaluate(`(() => {
        const send = window.fetch;
        window.fetch = (input, init) => {
          if (String(typeof input === 'string' ? input : input.url).endsWith('/api/lan-settings/refresh') && JSON.parse(init.body).section === 'ipFilter') {
            window.fetch = send;
            return Promise.reject(new TypeError('Failed to fetch'));
          }
          return send(input, init);
        };
        return true;
      })()`);
      await showGroup(page, "firewall");
      const card = "#controlsDialog [data-section=ipFilter]";
      await page.waitUntil(`${PING} !== null && !${DRAWER}.querySelector('.loading')`, "the firewall's switches and lists");
      assert.equal(await page.evaluate<boolean>(`document.querySelector('${card} [data-action=add]') === null`), true, "the list was not read");
      await settle();
      // A quarter of a minute on it is read again, unasked
      await ahead(AUTO_READ_MS + 1000);
      await page.waitUntil(`document.querySelector('${card} [data-action=add]') !== null`, "the list, read by itself after all");

      // A read by itself that the daemon has not answered yet is not asked for a second time
      await page.waitUntil("window.unanswered === 0", "the reads to end");
      await page.evaluate(`(() => {
        const send = window.fetch;
        const held = new Promise((resolve) => { window.releaseReads = () => { window.fetch = send; resolve(); }; });
        window.fetch = async (input, init) => {
          const res = await send(input, init);
          if (String(typeof input === 'string' ? input : input.url).endsWith('/api/lan-settings/refresh')) await held;
          return res;
        };
        return true;
      })()`);
      await ahead(AUTO_READ_MS + 1000);
      await page.waitUntil("window.sent.filter((line) => line.startsWith('POST /api/lan-settings/refresh')).length === 2", "the lists, asked for by the read by itself");
      await ahead(AUTO_READ_MS + 1000);
      await sleep(2500);
      assert.deepEqual(await posts(), [], "nothing more is asked while that read is unanswered");
      await page.evaluate("window.releaseReads(); true");
      await page.waitUntil("window.sent.filter((line) => line.startsWith('POST /api/lan-settings/refresh')).length === 2", "the next read by itself, once the first was answered");
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });

  it("takes the frame its width calls for once a question that was open is answered", async () => {
    const d = await world();
    try {
      await signIn(page, d, DESKTOP);
      await showGroup(page, "firewall");
      await page.waitUntil(`${PING} !== null && !${DRAWER}.querySelector('.loading')`, "the firewall's switches and lists");
      await readGroup(page);
      await page.evaluate(`${PING}.click(); true`);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
      // Narrower than the dock needs, under the question: it stays as it is
      await page.viewport({ ...DESKTOP, width: 1100 });
      await sleep(1500);
      assert.equal(await page.evaluate<boolean>(`${DRAWER}.matches(':modal')`), false);
      await page.click("#confirmCancel");
      await page.waitUntil(`${DRAWER}.open && ${DRAWER}.matches(':modal') && !document.documentElement.classList.contains('fs-docked')`, "a sheet over the page, as this width calls for");
      assert.equal(await page.evaluate<boolean>(`${PING} !== null`), true, "the same group");
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await page.viewport(DESKTOP);
      await d.close();
    }
  });

  it("is whole when it is opened again before the close of a moment ago was handled", async () => {
    const d = await world();
    try {
      await signIn(page, d, DESKTOP);
      await showGroup(page, "devices");
      const lists = `${DRAWER}.querySelector('[data-section=access]')`;
      await page.waitUntil(`${lists}?.childElementCount > 0`, "the device lists");
      // Closed, and opened by a card's button in the same breath: the close event comes after both
      await page.evaluate(`(() => {
        ${DRAWER}.close();
        [...document.querySelectorAll('#topologyCard button')].find((b) => b.textContent.trim() === 'Device access').click();
        return true;
      })()`);
      await page.waitUntil(`${DRAWER}.open`, "the drawer, open again");
      await sleep(400);
      assert.deepEqual(
        await page.evaluate<boolean[]>(`[${DRAWER}.open, ${lists}?.childElementCount > 0, document.documentElement.classList.contains('fs-docked'), document.querySelector('[data-action="open-controls"]').getAttribute('aria-expanded') === 'true']`),
        [true, true, true, true],
        "the lists are drawn, the dashboard stands beside it, and its button says it is open"
      );
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });

  it("settles a write the router only accepted at its next read by itself, with no click", async () => {
    const d = await world();
    try {
      await signIn(page, d, DESKTOP);
      await watch();
      await showGroup(page, "cellular");
      const mode = (name: string): string => `${DRAWER}.querySelector('[data-setting="antenna.${name}"]')`;
      const pressed = (name: string): Promise<boolean> => page.evaluate<boolean>(`${mode(name)}.getAttribute('aria-pressed') === 'true'`);
      const status = `${DRAWER}.querySelector('[data-write="antennaMode"]')`;
      await page.waitUntil(`${mode("internal")}?.disabled === false && /^Updated/.test(${STAMP})`, "the antenna choice, the group read");
      assert.equal(await pressed("auto"), true);
      await settle();
      await page.evaluate(`${mode("internal")}.click(); true`);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
      await page.click("#confirmOk");
      // Accepted is not checked: the mode stays the one read last, and a read is offered
      await page.waitUntil(`${status}?.dataset.state === 'unread'`, "the write, submitted and not checked");
      assert.equal(await pressed("auto"), true);
      assert.equal(await page.evaluate<boolean>(`${status}.querySelector('[data-action=check-write]') !== null`), true);
      // The drawer's own read a quarter of a minute on says what became of it
      await ahead(AUTO_READ_MS + 1000);
      await page.waitUntil(`${status}?.dataset.state === 'confirmed'`, "the write, settled by the read nobody asked for");
      assert.equal(await pressed("internal"), true);
      // The group's own read and nothing else: the settings and, in this group, the mobile network's
      assert.deepEqual((await posts()).sort(), ["POST /api/cellular/refresh", "POST /api/settings/refresh"]);
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      await d.close();
    }
  });

  it("reads the lock state once more before an unlock that rests on an older reading", async () => {
    const d = await world();
    try {
      await signIn(page, d, DESKTOP);
      await watch();
      await showGroup(page, "cellular");
      const unlock = `[...${DRAWER}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Remove all locks')`;
      await page.waitUntil(`${unlock} !== undefined && !${unlock}.disabled`, "the unlock");
      await settle();
      await ahead(STALE, `${unlock}.click()`);
      await page.waitUntil(isOpen("confirmDialog"), "the unlock's confirmation");
      const sent = await page.evaluate<string[]>("window.sent.slice()");
      assert.deepEqual(sent.filter((line) => line.includes("/api/telemetry")), ["POST /api/telemetry/refresh", "GET /api/telemetry"], sent.join(" | "));
      await page.click("#confirmCancel");
      await page.waitUntil(`!${isOpen("confirmDialog")}`, "the confirmation to close");
      // At once again: what is shown was read a moment ago
      await ahead(0, `${unlock}.click()`);
      await page.waitUntil(isOpen("confirmDialog"), "the unlock's confirmation, again");
      assert.deepEqual(await page.evaluate<string[]>("window.sent.filter((line) => line.includes('/api/telemetry'))"), []);
      await page.click("#confirmCancel");
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });

  it("has the page's own backdrop in every theme, so on a phone the dashboard does not show through it", async () => {
    const d = await world();
    try {
      await signIn(page, d, PHONE);
      await showGroup(page, "cellular");
      const colours = (): Promise<[string, string]> =>
        page.evaluate<[string, string]>(`[getComputedStyle(document.querySelector("#controlsDialog > .modal-box")).backgroundColor, getComputedStyle(document.body).backgroundColor]`);
      // The custom theme takes its colours from what the user picked, which this page has not
      const themes = THEMES.filter((theme) => theme !== CUSTOM_THEME);
      assert.equal(themes.length, THEMES.length - 1);
      for (const theme of themes) {
        await page.evaluate(`document.documentElement.dataset.theme = ${literal(theme)}; true`);
        // A colour may ease over to the new theme (0.2 s at most): it counts once two readings agree
        let [box, body] = await colours();
        for (let reading = 0; reading < 20; reading += 1) {
          await sleep(250);
          const [nextBox, nextBody] = await colours();
          const settled = nextBox === box && nextBody === body;
          [box, body] = [nextBox, nextBody];
          if (settled) break;
        }
        assert.doesNotMatch(box, /^(?:transparent|rgba\(.*,\s*0\))$/, `${theme}: the drawer has no backdrop of its own`);
        assert.equal(box, body, theme);
      }
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });

  it("keeps everything timed in one card on a phone: the plans FengSui carries out, then the windows the router enforces itself", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const target = "02:00:5E:10:00:03";
      await signIn(page, d, PHONE);
      await showGroup(page, "devices");
      const card = "#controlsDialog [data-section=access] [data-section=schedules]";
      const text = (part: string): Promise<string> => page.evaluate<string>(`document.querySelector('${card} [data-role=${part}]').textContent`);
      await page.waitUntil(`document.querySelector('${card} [data-role=plans]') !== null && document.querySelector('${card} [data-role=rules] li') !== null`, "the plans and the router's windows");
      // Who runs which, said beside each list; the router's own window is listed, not behind a button
      assert.match(await text("plans"), /Run by FengSui/);
      assert.match(await text("rules"), /Run by the router/);
      assert.match(await text("rules"), /21:30/);
      assert.equal(await page.evaluate<number>(`document.querySelectorAll('${card} [data-role=plans] li').length`), 0);
      assert.equal(await page.evaluate<boolean>(`document.querySelector('${card} [data-role=plans]').compareDocumentPosition(document.querySelector('${card} [data-role=rules]')) === Node.DOCUMENT_POSITION_FOLLOWING`), true);
      assert.equal(await sidewaysOverflow(page), 0);

      // A plan made now is listed in the card, with what it does and until when
      await page.click(`${card} [data-action=open-schedules]`);
      const field = (key: string): string => `#scheduleDialog [data-schedule="${key}"]`;
      await page.waitUntil(`document.querySelector(${literal(field("device"))}) !== null`, "the device picker");
      await page.evaluate(`(() => { const el = document.querySelector(${literal(field("device"))}); el.value = ${literal(target)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      await page.click(field("save"));
      await page.waitUntil(isOpen("confirmDialog"), "the plan's confirmation");
      await page.click("#confirmOk");
      await until(() => cpe.isWifiBlocked(target), "the pause at the router");
      await page.evaluate("document.getElementById('scheduleDialog').close(); true");
      await page.waitUntil(`document.querySelectorAll('${card} [data-role=plans] li[data-plan]').length === 1`, "the plan in the card", 25000);
      assert.match(await text("plans"), /60 min/);
      assert.equal(await sidewaysOverflow(page), 0);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await closeDialogs(page);
      await d.close();
    }
  });
});
