import assert from "node:assert/strict";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page, Viewport } from "../../scripts/cdp.ts";
import { type DemoDaemon, startDemoDaemon } from "../../scripts/demo-router.ts";
import type { LanSection } from "../../src/lan-settings.ts";
import { type RouterGroup, lanGroup } from "../../web/src/core/router-groups.ts";

export const ROOT = path.resolve(import.meta.dirname, "..", "..");
export const TOKEN = "fengsui-ui-test";
export const DESKTOP: Viewport = { width: 1280, height: 900, scale: 1, mobile: false };
export const PHONE: Viewport = { width: 390, height: 844, scale: 2, mobile: true };

export const visible = (id: string): string => `!document.getElementById(${JSON.stringify(id)}).classList.contains('hidden')`;
export const isOpen = (id: string): string => `document.getElementById(${JSON.stringify(id)}).open === true`;

const UNSAFE_IN_CODE: Readonly<Record<string, string>> = { "<": "\\u003C", ">": "\\u003E", "/": "\\u002F", "\u2028": "\\u2028", "\u2029": "\\u2029" };
/** A string as a JS literal inside a page expression: JSON, plus escapes for what JSON leaves raw (CodeQL js/bad-code-sanitization). */
export const literal = (value: string): string => JSON.stringify(value).replace(/[<>/\u2028\u2029]/g, (c) => UNSAFE_IN_CODE[c] ?? c);

export async function world(opts: { scenario?: "unverified" | "security"; telegram?: boolean } = {}): Promise<DemoDaemon> {
  const demo = await startDemoDaemon({ port: 0, token: TOKEN, ...opts });
  if (opts.scenario === "unverified") await demo.stack.monitor.identifyDevice();
  if (opts.scenario === "security") {
    await until(() => demo.stack.monitor.getDeviceProbe() !== null, "model identification");
    await demo.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
  }
  // The controls drawer waits for the router's settings; another model may lack some reads
  const reads = [demo.stack.monitor.refreshSettings({ ignoreCooldown: true }), demo.stack.monitor.refreshNeighbors({ ignoreCooldown: true })];
  if (opts.scenario === "unverified") await Promise.allSettled(reads);
  else await Promise.all(reads);
  return demo;
}

/** Wait for something the daemon (not the page) must see. */
export async function until(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

export async function signIn(page: Page, demo: DemoDaemon, viewport: Viewport = DESKTOP): Promise<void> {
  await page.viewport(viewport);
  await page.goto(`${demo.baseUrl}/`);
  await page.evaluate(`localStorage.setItem("fengsui.followSystem", "0"); localStorage.setItem("fengsui.locale", "en"); true`);
  await page.goto(`${demo.baseUrl}/`);
  // Both views start hidden until the auth check answers
  await page.waitUntil(`${visible("loginView")} || ${visible("appView")}`, "the sign-in page or the console");
  if (await page.evaluate<boolean>(visible("loginView"))) {
    await page.evaluate(`document.getElementById('loginToken').value = ${JSON.stringify(TOKEN)}; document.getElementById('loginForm').requestSubmit(); true`);
  }
  await page.waitUntil(visible("appView"), "the console");
  await page.waitUntil("document.querySelector('#operatorCard')?.textContent?.length > 40", "telemetry");
}

export async function closeDialogs(page: Page): Promise<void> {
  await page.evaluate("for (const d of document.querySelectorAll('dialog[open]')) d.close(); true");
}

/** The tabs of FengSui's own settings, by their names. */
export const SETTINGS_TABS = ["Router", "Device", "General", "History", "Sign-in", "Tokens & AI", "Telegram", "Security", "Audit"] as const;

/** Show a tab of FengSui's own settings, opening them when they are closed. */
export async function openSettings(page: Page, tab: (typeof SETTINGS_TABS)[number]): Promise<void> {
  if (!(await page.evaluate<boolean>(isOpen("settingsDialog")))) {
    await page.click('[data-action="open-settings"]');
    // It opens at once and loads in place: the tabs come with the settings
    await page.waitUntil(`${isOpen("settingsDialog")} && document.querySelector('#settingsDialog nav') !== null`, "the settings dialog");
  }
  await page.click(`#settingsDialog nav button[aria-label=${JSON.stringify(tab)}]`);
  // A tab that loads its data shows a spinner until it is there
  await page.waitUntil("!document.querySelector('#settingsDialog .loading')", `the ${tab} tab`);
  // The tab on screen is said to be the current one, not only drawn in its colour; "true", not "page":
  // it is a part of one dialog, not a page of the site
  assert.deepEqual(
    await page.evaluate<string[]>(`[...document.querySelectorAll('#settingsDialog nav button[aria-current="true"]')].map((b) => b.getAttribute('aria-label'))`),
    [tab]
  );
}

/**
 * How far the page, or an open dialog, scrolls sideways (0: it fits). The page is held against the root's
 * `clientWidth`, never `innerWidth`: an emulated phone widens `innerWidth` to what overflows (500 px of
 * content on the 390 px phone: `innerWidth` 501, `scrollWidth` 501, `clientWidth` still 390).
 */
export async function sidewaysOverflow(page: Page): Promise<number> {
  return await page.evaluate<number>(
    "Math.max(document.scrollingElement.scrollWidth - document.documentElement.clientWidth, ...[...document.querySelectorAll('dialog[open] .modal-box')].map((box) => box.scrollWidth - box.clientWidth))"
  );
}

/** The access lists, in the "Devices" group of the router's settings. */
export const ACCESS = "#controlsDialog [data-section=access]";
/** Whether the access lists are on screen. */
export const accessShown = "document.querySelector('#controlsDialog[open] [data-section=access]')?.childElementCount > 0";

/** Show a group of the router's settings, opening them when they are closed. */
export async function showGroup(page: Page, group: RouterGroup): Promise<void> {
  if (!(await page.evaluate<boolean>(isOpen("controlsDialog")))) await page.click('[data-action="open-controls"]');
  const tab = `#controlsDialog .fs-rs-nav [data-group=${group}]`;
  await page.waitUntil(`document.querySelector('${tab}') !== null`, `the ${group} group`);
  await page.click(tab);
  await page.waitUntil(`document.querySelector('${tab}')?.getAttribute('aria-current') === 'true'`, `the ${group} group on screen`);
}

/** Show the card of a LAN panel and wait until it is drawn: read, or offering its read. Gives the card's selector. */
export async function showLan(page: Page, section: LanSection): Promise<string> {
  await showGroup(page, lanGroup(section));
  const card = `#controlsDialog [data-section=${section}]`;
  await page.waitUntil(`document.querySelector('${card} [data-lan]')?.childElementCount > 0 && document.querySelector('${card} .loading') === null`, `the ${section} card`);
  return card;
}

/** Press the one read button of the router's settings and wait for its reads to end. */
export async function readGroup(page: Page): Promise<void> {
  const button = "#controlsDialog [data-action=read-group]";
  await page.waitUntil(`document.querySelector('${button}')?.disabled === false`, "the read button");
  await page.click(button);
  await page.waitUntil(`document.querySelector('${button}')?.disabled === false`, "the read to end");
}
