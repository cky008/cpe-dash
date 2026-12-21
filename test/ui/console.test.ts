import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type ChromeHandle, type Page, type Viewport, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { OPENWRT_PASSWORD } from "../helpers/openwrt-router.ts";
import { BRAND_SCENARIOS, DEMO_CERT_FINGERPRINT, type DemoDaemon, type DemoDaemonOptions, startDemoDaemon } from "../../scripts/demo-router.ts";
import { calendarDate, dayStart, hourStart, track } from "../../src/history-period.ts";
import { FEATURE_COLUMNS } from "../../src/features.ts";
import { THEME_META, type ThemeId } from "../../web/src/core/prefs.ts";
import { setup, step, teardown } from "./hooks.ts";

/**
 * The console in a real browser: a headless Chrome (scripts/cdp.ts) against the real daemon and the
 * in-process demo router (no `.env`, no network; the bot talks to an in-process stand-in). Run by
 * `npm run test:ui`, which builds the console first; `npm run check` runs without a browser.
 */

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const TOKEN = "fengsui-ui-test";
const DESKTOP: Viewport = { width: 1280, height: 900, scale: 1, mobile: false };
const PHONE: Viewport = { width: 390, height: 844, scale: 2, mobile: true };
const SETTINGS_TABS = ["Router", "Device", "General", "History", "Sign-in", "Tokens & AI", "Telegram", "Security", "Audit"] as const;
/** Roles a person operates, which a screen reader must be able to name. */
const CONTROL_ROLES: ReadonlySet<string> = new Set(["button", "checkbox", "switch", "textbox", "searchbox", "combobox", "listbox", "slider", "spinbutton", "radio", "link", "menuitem", "tab"]);

const visible = (id: string): string => `!document.getElementById(${JSON.stringify(id)}).classList.contains('hidden')`;
const isOpen = (id: string): string => `document.getElementById(${JSON.stringify(id)}).open === true`;

const UNSAFE_IN_CODE: Readonly<Record<string, string>> = { "<": "\\u003C", ">": "\\u003E", "/": "\\u002F", "\u2028": "\\u2028", "\u2029": "\\u2029" };
/** A string as a JS literal inside a page expression: JSON, plus escapes for what JSON leaves raw (CodeQL js/bad-code-sanitization). */
const literal = (value: string): string => JSON.stringify(value).replace(/[<>/\u2028\u2029]/g, (c) => UNSAFE_IN_CODE[c] ?? c);

async function world(opts: { scenario?: "unverified" | "security"; telegram?: boolean } = {}): Promise<DemoDaemon> {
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
async function until(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

async function signIn(page: Page, demo: DemoDaemon, viewport: Viewport = DESKTOP): Promise<void> {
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

async function openSettings(page: Page, tab: (typeof SETTINGS_TABS)[number]): Promise<void> {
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

async function closeDialogs(page: Page): Promise<void> {
  await page.evaluate("for (const d of document.querySelectorAll('dialog[open]')) d.close(); true");
}

/** Contrast ratios of text in `classes` on a card in theme `id` (each colour composited over the element's own fill, if any, then the card, then the page). */
async function cardContrast(page: Page, id: ThemeId, scheme: "light" | "dark", classes: ReadonlyArray<string>, accent?: string): Promise<Record<string, number>> {
  return await page.evaluate<Record<string, number>>(`(() => {
    const root = document.documentElement;
    const was = { theme: root.dataset.theme, scheme: root.dataset.scheme, accent: root.dataset.accent };
    root.dataset.theme = ${JSON.stringify(id)};
    root.dataset.scheme = ${JSON.stringify(scheme)};
    const accent = ${JSON.stringify(accent ?? null)};
    if (accent === null) delete root.dataset.accent; else root.dataset.accent = accent;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const g = canvas.getContext('2d', { willReadFrequently: true });
    const card = document.createElement('div');
    card.className = 'fs-card';
    document.body.append(card);
    const style = getComputedStyle(root);
    const paint = (...layers) => { g.clearRect(0, 0, 1, 1); for (const fill of layers) { g.fillStyle = fill; g.fillRect(0, 0, 1, 1); } return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3); };
    const lum = ([r, gg, b]) => { const f = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(gg) + 0.0722 * f(b); };
    const page = style.getPropertyValue('--page-bg').trim() || getComputedStyle(document.body).backgroundColor;
    const surface = getComputedStyle(card).backgroundColor;
    const out = {};
    for (const cls of ${JSON.stringify(classes)}) {
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = 'x';
      card.append(span);
      const fill = getComputedStyle(span).backgroundColor;
      const under = lum(paint(page, surface, fill));
      const fore = lum(paint(page, surface, fill, getComputedStyle(span).color));
      out[cls] = Math.round(((Math.max(fore, under) + 0.05) / (Math.min(fore, under) + 0.05)) * 100) / 100;
    }
    card.remove();
    for (const [k, v] of Object.entries(was)) { if (v === undefined) delete root.dataset[k]; else root.dataset[k] = v; }
    return out;
  })()`);
}

/** Controls on screen that have no accessible name, with their markup for the failure message. */
async function namelessControls(page: Page): Promise<string[]> {
  type AxNode = { ignored?: boolean; role?: { value?: unknown }; name?: { value?: unknown }; backendDOMNodeId?: number };
  const { nodes } = await page.send<{ nodes: AxNode[] }>("Accessibility.getFullAXTree");
  const found: string[] = [];
  for (const node of nodes) {
    const role = String(node.role?.value ?? "");
    if (node.ignored || !CONTROL_ROLES.has(role) || String(node.name?.value ?? "").trim()) continue;
    const markup =
      node.backendDOMNodeId === undefined
        ? ""
        : (await page.send<{ outerHTML: string }>("DOM.getOuterHTML", { backendNodeId: node.backendDOMNodeId }).catch(() => ({ outerHTML: "" }))).outerHTML;
    found.push(`${role} ${markup.slice(0, 160)}`);
  }
  return found;
}

/** How far the page, or an open dialog, scrolls sideways (0: it fits). */
async function sidewaysOverflow(page: Page): Promise<number> {
  return await page.evaluate<number>(
    "Math.max(document.scrollingElement.scrollWidth - window.innerWidth, ...[...document.querySelectorAll('dialog[open] .modal-box')].map((box) => box.scrollWidth - box.clientWidth))"
  );
}

describe("the console in a browser", () => {
  let chrome: ChromeHandle | null = null;
  let page: Page;
  let demo: DemoDaemon | null = null;

  setup(async () => {
    assert.ok(fs.existsSync(path.join(ROOT, "dist", "web", "public", "index.html")), "build the console first: npm run build:web");
    demo = await step("the demo daemon", () => world({ telegram: true }));
    const launched = await step("headless Chrome", () => launchChrome());
    chrome = launched;
    page = await step("a browser tab", () => openPage(launched));
    await page.send("DOM.enable");
    await page.send("Accessibility.enable");
  });

  teardown(async () => {
    // The daemon is stopped whatever Chrome does: one left running keeps the test process alive
    try {
      const runningChrome = chrome;
      if (runningChrome) await step("closing Chrome", () => closeChrome(runningChrome));
    } finally {
      const runningDemo = demo;
      if (runningDemo) await step("stopping the demo daemon", () => runningDemo.close());
    }
  });

  const live = (): DemoDaemon => {
    assert.ok(demo, "the demo daemon is running");
    return demo;
  };

  it("signs in and shows the router's live telemetry without a script error", async () => {
    await signIn(page, live());
    assert.match(await page.evaluate<string>("document.getElementById('operatorCard').textContent"), /Carrier-Lab/);
    // The transmit powers the router's <txpower> reports: SRS and PRACH as well as PUSCH and PUCCH
    const rf = await page.evaluate<string>("document.getElementById('rfCard').textContent");
    assert.match(rf, /PUSCH[\s\S]*PUCCH[\s\S]*SRS[\s\S]*PRACH/);
    assert.deepEqual(page.exceptions, []);
  });

  it("keeps the keyboard focus and a busy button across the live updates that redraw a card", async () => {
    await signIn(page, live());
    // The signal card's refresh button keeps the focus while a new frame redraws the card
    await page.evaluate(`document.querySelector('#rfCard [data-focus-key="rf-refresh"]').focus(); document.querySelector('#rfCard .fs-card-head').dataset.old = "1"; true`);
    await page.waitUntil("!document.querySelector('#rfCard .fs-card-head[data-old]')", "the signal card redrawn by a new frame", 30_000);
    assert.equal(await page.evaluate<string>("document.activeElement?.dataset?.focusKey ?? ''"), "rf-refresh");
    // A scan redraws the card with its button busy: the focus stays on it, and it is not disabled (which would drop the focus)
    const scan = `document.querySelector('#neighborsCard [data-focus-key="nb-scan"]')`;
    const pressed = await page.evaluate<[string | null, boolean, boolean]>(
      `(() => { ${scan}.focus(); ${scan}.click(); const now = ${scan}; return [now.getAttribute('aria-busy'), document.activeElement === now, now.disabled]; })()`
    );
    assert.deepEqual(pressed, ["true", true, false]);
    // A second press while it scans starts no second scan
    await page.evaluate(`${scan}.click(); true`);
    await page.waitUntil(`${scan}?.getAttribute('aria-busy') !== 'true'`, "the scan to end");
    assert.equal(await page.evaluate<string>("document.activeElement?.dataset?.focusKey ?? ''"), "nb-scan");
    // The filter in use is said to be pressed, not only drawn in its colour
    assert.deepEqual(
      await page.evaluate<string[]>(`[...document.querySelectorAll('#neighborsCard [aria-pressed="true"]')].map((b) => b.dataset.focusKey)`),
      ["nb-filter-all"]
    );
    assert.deepEqual(page.exceptions, []);
  });

  it("keeps status text readable on every palette: warning, success, info and error at 4.5:1 or more on a card", async () => {
    await signIn(page, live());
    const low: string[] = [];
    for (const [id, meta] of Object.entries(THEME_META) as Array<[ThemeId, (typeof THEME_META)[ThemeId]]>) {
      if (meta.scheme === null) continue;
      const ratios = await cardContrast(page, id, meta.scheme, ["text-warning", "text-success", "text-info", "text-error"]);
      for (const [cls, ratio] of Object.entries(ratios)) if (ratio < 4.5) low.push(`${id} ${cls} ${ratio}:1`);
    }
    assert.deepEqual(low, []);
  });

  it("keeps quiet text readable on every palette: muted and label text at 4.5:1 or more on a card, faint at 3:1 or more", async () => {
    await signIn(page, live());
    const low: string[] = [];
    for (const [id, meta] of Object.entries(THEME_META) as Array<[ThemeId, (typeof THEME_META)[ThemeId]]>) {
      if (meta.scheme === null) continue;
      const ratios = await cardContrast(page, id, meta.scheme, ["muted", "fs-label", "faint"]);
      for (const [cls, ratio] of Object.entries(ratios)) if (ratio < (cls === "faint" ? 3 : 4.5)) low.push(`${id} ${cls} ${ratio}:1`);
    }
    assert.deepEqual(low, []);
  });

  it("keeps danger buttons and accent-coloured text readable: 4.5:1 or more on every palette and on dark ones with the cinnabar accent", async () => {
    await signIn(page, live());
    const low: string[] = [];
    for (const [id, meta] of Object.entries(THEME_META) as Array<[ThemeId, (typeof THEME_META)[ThemeId]]>) {
      if (meta.scheme === null) continue;
      const classes = meta.scheme === "dark" ? ["btn btn-error", "text-primary", "text-secondary"] : ["btn btn-error"];
      for (const [cls, ratio] of Object.entries(await cardContrast(page, id, meta.scheme, classes))) if (ratio < 4.5) low.push(`${id} ${cls} ${ratio}:1`);
      if (meta.scheme === "dark") {
        for (const [cls, ratio] of Object.entries(await cardContrast(page, id, "dark", ["text-primary", "btn btn-primary"], "cinnabar"))) if (ratio < 4.5) low.push(`${id} cinnabar ${cls} ${ratio}:1`);
      }
    }
    assert.deepEqual(low, []);
  });

  it("fits the signal gauges in their panel at phone, tablet and laptop widths, without a sideways scroll", async () => {
    const d = live();
    const widths: Viewport[] = [
      { width: 360, height: 780, scale: 2, mobile: true },
      PHONE,
      { width: 768, height: 1024, scale: 1, mobile: false },
      DESKTOP,
      { width: 1366, height: 768, scale: 1, mobile: false },
    ];
    const problems: string[] = [];
    for (const viewport of widths) {
      await signIn(page, d, viewport);
      await page.waitUntil("document.querySelectorAll('#rfCard .fs-gauge').length >= 3", "the signal gauges");
      problems.push(
        ...(await page.evaluate<string[]>(`(() => {
          const out = [];
          const w = ${viewport.width};
          if (document.documentElement.scrollWidth > innerWidth) out.push(w + ": the page scrolls sideways (" + document.documentElement.scrollWidth + " > " + innerWidth + ")");
          for (const panel of document.querySelectorAll('#rfCard section')) {
            const box = panel.getBoundingClientRect();
            const rings = [...panel.querySelectorAll('.fs-gauge')].map((g) => g.getBoundingClientRect());
            rings.forEach((r, i) => {
              if (r.left < box.left - 0.5 || r.right > box.right + 0.5) out.push(w + ": gauge " + i + " sticks out of its panel");
              if (r.width < 60) out.push(w + ": gauge " + i + " is only " + Math.round(r.width) + "px wide");
              const next = rings[i + 1];
              if (next && next.top < r.bottom && next.left < r.right - 0.5) out.push(w + ": gauges " + i + " and " + (i + 1) + " overlap");
            });
          }
          return out;
        })()`))
      );
    }
    await page.viewport(DESKTOP);
    assert.deepEqual(problems, []);
  });

  it("makes every field at least 16px on a touch screen, so iOS does not zoom in on focus, and keeps the small fields with a mouse", async () => {
    await signIn(page, live(), PHONE);
    const sizes = `(() => {
      // Built element by element: the console's CSP (Trusted Types) refuses a string put into innerHTML
      const probe = document.createElement('div');
      const add = (parent, tag, cls) => { const el = document.createElement(tag); if (cls) el.className = cls; parent.append(el); return el; };
      add(probe, 'input', 'input input-sm');
      add(probe, 'input', 'input input-xs');
      add(add(probe, 'select', 'select select-sm'), 'option').textContent = 'x';
      add(probe, 'textarea', 'textarea textarea-sm');
      add(add(probe, 'label', 'field-soft'), 'input');
      add(add(probe, 'div', 'composer'), 'textarea');
      document.body.append(probe);
      const out = [...probe.querySelectorAll('input, select, textarea')].map((el) => parseFloat(getComputedStyle(el).fontSize));
      probe.remove();
      return out;
    })()`;
    try {
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      assert.equal(await page.evaluate<boolean>("matchMedia('(pointer: coarse)').matches"), true, "the touch screen is emulated");
      const touch = await page.evaluate<number[]>(sizes);
      assert.deepEqual(touch.filter((px) => px < 16), [], `field sizes on touch: ${touch.join(", ")}`);
    } finally {
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    }
    assert.equal(await page.evaluate<boolean>("matchMedia('(pointer: coarse)').matches"), false);
    const mouse = await page.evaluate<number[]>(sizes);
    assert.ok(mouse[0] !== undefined && mouse[0] < 16, `a small field stays small with a mouse: ${mouse.join(", ")}`);
  });

  it("keeps the header, the page, the toasts and the SMS buttons out of the notch and off the home indicator", async () => {
    await signIn(page, live(), PHONE);
    const insets = { top: 47, bottom: 34, left: 44, right: 44 };
    const applied = await page.send("Emulation.setSafeAreaInsetsOverride", { insets }).then(
      () => true,
      () => false
    );
    try {
      if (!applied) {
        // A Chrome without the override: the rules must still be there
        const rules = await page.evaluate<string>("[...document.styleSheets].flatMap((s) => [...s.cssRules].map((r) => r.cssText)).join('\\n')");
        for (const side of ["top", "bottom", "left", "right"]) assert.match(rules, new RegExp(`env\\(safe-area-inset-${side}\\)`));
        return;
      }
      await page.waitUntil("parseFloat(getComputedStyle(document.querySelector('.fs-header > div')).paddingLeft) >= 44", "the header clear of the notch");
      const at = await page.evaluate<Record<string, number>>(`(() => {
        const px = (sel, prop) => parseFloat(getComputedStyle(document.querySelector(sel))[prop]);
        return {
          headerLeft: px('.fs-header > div', 'paddingLeft'),
          headerRight: px('.fs-header > div', 'paddingRight'),
          pageLeft: px('#dashboardView', 'paddingLeft'),
          pageBottom: px('#dashboardView', 'paddingBottom'),
          toastsTop: px('.fs-toasts', 'top'),
        };
      })()`);
      assert.ok(at["headerLeft"]! >= 44 && at["headerRight"]! >= 44, `header ${JSON.stringify(at)}`);
      assert.ok(at["pageLeft"]! >= 44 && at["pageBottom"]! >= 34, `page ${JSON.stringify(at)}`);
      assert.ok(at["toastsTop"]! >= 47, `toasts ${JSON.stringify(at)}`);
      await page.click('[data-view="sms"]');
      await page.waitUntil("document.querySelector('.fab-compose')?.getClientRects().length > 0", "the compose button");
      const fab = await page.evaluate<number>("innerHeight - document.querySelector('.fab-compose').getBoundingClientRect().bottom");
      assert.ok(fab >= 34, `the compose button is ${fab}px above the bottom edge`);
    } finally {
      if (applied) await page.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
    }
  });

  it("fits the SMS view in what the header and banners leave, so a banner does not push it off a phone's screen", async () => {
    await signIn(page, live(), PHONE);
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane')?.innerText.trim().length > 0", "the SMS page");
    const fits = `(() => {
      const card = document.querySelector('#smsView > .fs-card').getBoundingClientRect();
      return { pageScrolls: document.scrollingElement.scrollHeight > innerHeight + 1, cardBottom: Math.round(card.bottom), height: innerHeight, cardHeight: Math.round(card.height) };
    })()`;
    type Fit = { pageScrolls: boolean; cardBottom: number; height: number; cardHeight: number };
    const plain = await page.evaluate<Fit>(fits);
    assert.ok(!plain.pageScrolls && plain.cardBottom <= plain.height, `without a banner: ${JSON.stringify(plain)}`);
    // A banner the size of the reconnect one
    await page.evaluate("const b = document.createElement('div'); b.id = 'testBanner'; b.style.height = '88px'; document.getElementById('bannerArea').append(b); true");
    try {
      const banner = await page.evaluate<Fit>(fits);
      assert.ok(!banner.pageScrolls && banner.cardBottom <= banner.height, `with a banner: ${JSON.stringify(banner)}`);
      assert.ok(banner.cardHeight < plain.cardHeight, "the card gave the banner its room");
    } finally {
      await page.evaluate("document.getElementById('testBanner')?.remove(); true");
      await page.click('[data-view="dashboard"]');
    }
  });

  it("keeps a custom theme's cards as readable as its colours, and offers the matching mode when the background is dark in light mode", async () => {
    const d = live();
    await page.goto(`${d.baseUrl}/`);
    await page.evaluate(`localStorage.setItem("fengsui.theme", "fengsui-custom"); localStorage.setItem("fengsui.customTheme", ${JSON.stringify(JSON.stringify({ scheme: "light", background: "#202020", text: "#f0f0f0", primary: "#5b9cf5" }))}); true`);
    try {
      await signIn(page, d);
      const card = await cardContrast(page, "fengsui-custom", "light", ["text-base-content"]);
      assert.ok(card["text-base-content"]! >= 12, `card text ${card["text-base-content"]}:1`);
      await page.click('[data-action="open-appearance"]');
      await page.waitUntil(isOpen("appearanceDialog"), "the appearance dialog");
      const note = "document.querySelector('[data-contrast-note]')";
      await page.waitUntil(`${note}?.textContent.includes('the mode is light')`, "the mode hint");
      await page.click('[data-contrast-note] [data-custom-scheme="dark"]');
      await page.waitUntil(`document.documentElement.dataset.scheme === 'dark' && !${note}?.textContent.includes('the mode is')`, "the dark mode, and no hint");
      assert.equal(await page.evaluate<string>(`${note}.textContent`), "");
    } finally {
      await closeDialogs(page);
      await page.evaluate('localStorage.removeItem("fengsui.theme"); localStorage.removeItem("fengsui.customTheme"); true');
    }
  });

  it("tells the signal quality levels apart by lightness as well as hue, readable as text on every palette, and names the level where only a colour showed it", async () => {
    await signIn(page, live());
    const problems: string[] = [];
    const levels = ["q-0", "q-1", "q-2", "q-3", "q-4"];
    for (const [id, meta] of Object.entries(THEME_META) as Array<[ThemeId, (typeof THEME_META)[ThemeId]]>) {
      if (meta.scheme === null) continue;
      const ratios = await cardContrast(page, id, meta.scheme, levels);
      levels.forEach((level, i) => {
        const ratio = ratios[level]!;
        if (ratio < 4.5) problems.push(`${id} ${level} ${ratio}:1`);
        const worse = i > 0 ? ratios[levels[i - 1]!]! : null;
        // Poor to excellent: each level stands further from the card than the one before
        if (worse !== null && ratio < worse * 1.08) problems.push(`${id} ${levels[i - 1]} ${worse}:1 and ${level} ${ratio}:1 are too close`);
      });
    }
    assert.deepEqual(problems, []);
    await page.waitUntil("document.querySelectorAll('#neighborsCard tbody tr').length > 0", "the nearby cells");
    const named = await page.evaluate<string[]>("[...document.querySelectorAll('#neighborsCard tbody td span[title]')].slice(0, 2).map((el) => el.title + '|' + el.querySelector('.sr-only')?.textContent)");
    assert.ok(named.length > 0 && named.every((pair) => /^[^|]+\| \(.+\)$/.test(pair)), `named levels: ${named.join(", ")}`);
  });

  it("reads the signal bars out and shows how old the nearby cells and devices are on a phone", async () => {
    await signIn(page, live(), PHONE);
    // The card has its labels before the first reading; the bars come with it
    await page.waitUntil(`document.querySelector('#operatorCard [role="img"]') !== null`, "the signal bars");
    const bars = await page.evaluate<{ role: string | null; label: string | null }>("(() => { const el = document.querySelector('#operatorCard [role=\"img\"]'); return { role: el?.getAttribute('role') ?? null, label: el?.getAttribute('aria-label') ?? null }; })()");
    assert.match(bars.label ?? "", /^Signal [0-4] of 4 bars$/);
    for (const card of ["neighborsCard", "topologyCard"]) {
      await page.waitUntil(`/Scanned|Refreshed/.test(document.querySelector('#${card} .fs-card-head')?.innerText ?? '')`, `how old ${card} is, on a phone`);
    }
    await page.viewport(DESKTOP);
  });

  it("offers week, month and year history on a phone without crowding the plot", async () => {
    await signIn(page, live(), PHONE);
    for (const range of ["7d", "30d", "1y", "1h"]) {
      await page.clickText("#chartsCard button", range);
      await page.waitUntil(`[...document.querySelectorAll('#chartsCard button[aria-pressed=true]')].some(b=>b.textContent === ${literal(range)})`, "history " + range);
      assert.equal(await sidewaysOverflow(page), 0);
    }
    await page.viewport(DESKTOP);
  });

  it("labels the history chart's lines, and gives the signal view colours of its own instead of download blue and upload orange", async () => {
    await signIn(page, live());
    const legend = "[...document.querySelectorAll('#chartsCard .fs-legend li')].map((li) => li.textContent)";
    await page.waitUntil(`${legend}.length === 4`, "the throughput legend");
    assert.deepEqual(await page.evaluate<string[]>(legend), ["Down (average)", "Down peak", "Up (average)", "Up peak"]);
    const dl = await page.evaluate<string>("getComputedStyle(document.querySelector('#chartsCard .fs-legend .is-dl')).color");
    await page.clickText("#chartsCard button", "Signal");
    await page.waitUntil(`${legend}.join() === 'NR RSRP,LTE RSRP'`, "the signal legend");
    const colours = await page.evaluate<string[]>("[...document.querySelectorAll('#chartsCard .fs-legend .fs-legend-swatch')].map((el) => getComputedStyle(el).color)");
    assert.equal(new Set([...colours, dl]).size, 3, `NR, LTE and download colours: ${colours.join(" / ")} / ${dl}`);
    await page.clickText("#chartsCard button", "Throughput");
  });

  it("keeps a chart's tooltip up after a finger lifts, puts it away on a tap elsewhere, and leaves sideways drags to the charts", async () => {
    await signIn(page, live(), PHONE);
    const chart = "document.querySelector('#chartsCard .fs-chart.h-56')"; // the history chart
    await page.waitUntil(`${chart}?.querySelector('path.line')?.getAttribute('d')?.length > 0`, "a drawn chart");
    const tap = (type: string, where: string): string =>
      `(() => { const el = ${where}; const r = el.getBoundingClientRect(); el.dispatchEvent(new PointerEvent(${literal(type)}, { bubbles: true, pointerType: 'touch', pointerId: 7, clientX: r.left + r.width * 0.6, clientY: r.top + r.height / 2 })); return true; })()`;
    const tooltipShown = `!${chart}.querySelector('.fs-tooltip').classList.contains('hidden')`;
    await page.evaluate(tap("pointerdown", chart));
    await page.evaluate(tap("pointerup", chart));
    await page.evaluate(tap("pointerleave", chart));
    assert.equal(await page.evaluate<boolean>(tooltipShown), true, "the tooltip stays after the finger lifts");
    await page.evaluate(tap("pointerdown", "document.getElementById('operatorCard')"));
    assert.equal(await page.evaluate<boolean>(tooltipShown), false, "a tap elsewhere puts it away");
    const styles = await page.evaluate<{ chart: string; track: string; handle: number }>(
      "(() => { const handle = document.querySelector('.fs-brush .handle'); return { chart: getComputedStyle(document.querySelector('.fs-chart')).touchAction, track: getComputedStyle(document.querySelector('.fs-brush-track')).touchAction, handle: parseFloat(getComputedStyle(handle, '::before').width) || handle.getBoundingClientRect().width + 24 }; })()"
    );
    assert.equal(styles.chart, "pan-y");
    assert.equal(styles.track, "pan-y");
    assert.ok(styles.handle >= 24, `the brush handle's target is ${styles.handle}px wide`);
    await page.viewport(DESKTOP);
  });

  it("charts recorded mean and maximum temperatures without fabricating a sensor", async () => {
    const d = await world();
    try {
      const now = Math.floor(Date.now() / 60_000) * 60_000;
      for (let i = 12; i >= 2; i--) {
        for (const [at, temp] of [[0, 32], [1000, 47]] as const) {
          d.stack.timeseries.push({ tsMs: now - i * 60_000 + at, downloadBps: null, uploadBps: null, lteRsrpDbm: null,
            lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: temp });
        }
      }
      await signIn(page, d, PHONE);
      await page.waitUntil("[...document.querySelectorAll('#chartsCard button')].some(b=>b.textContent === 'Temperature' && b.offsetWidth)", "temperature history", 3000);
      await page.clickText("#chartsCard button", "Temperature");
      const history = "document.querySelector('#chartsCard .fs-chart.h-56')";
      await page.waitUntil(`${history}.getAttribute('aria-label')?.includes('Temperature (average): now 39.5 °C') && ${history}.getAttribute('aria-label')?.includes('Temperature peak: now 47 °C')`, "both averages and maxima");
      assert.deepEqual(await page.evaluate("[...document.querySelectorAll('#chartsCard .fs-legend li')].map(e=>e.textContent)"), ["Temperature (average)", "Temperature peak"]);
      await page.clickText("#chartsCard button", "1y");
      await page.waitUntil(`${history}?.textContent?.includes("°C")`, "Celsius unit");
      assert.equal(await sidewaysOverflow(page), 0);
      await d.stack.monitor.changeHistory({ ...d.stack.timeseries.policy, categories: { ...d.stack.timeseries.policy.categories, router: false } }, ["router"]);
      await page.waitUntil(`${history}.getAttribute('aria-label') === 'No samples in this range'`, "empty temperature range");
      await page.clickText("#chartsCard button", "Signal");
      await page.waitUntil("![...document.querySelectorAll('#chartsCard button')].some(b=>b.textContent==='Temperature' && b.offsetWidth)", "no sensor to show");
    } finally { await d.close(); }
  });

  it("writes the history chart's y axis once with its unit, without trailing zeros, on a plate over the plot", async () => {
    await signIn(page, live());
    const labels = "[...document.querySelectorAll('#chartsCard .fs-chart.h-56 .fs-axis.is-y')].map((el) => el.textContent)";
    await page.waitUntil(`${labels}.length >= 2`, "the y axis");
    const ticks = await page.evaluate<string[]>(labels);
    assert.equal(ticks.filter((t) => t.includes("Mbps")).length, 1, ticks.join(" | "));
    assert.deepEqual(ticks.filter((t) => /\.0\b/.test(t)), []);
  });

  it("wraps a long key/value instead of cutting it off, and lists each DNS server on its own line", async () => {
    await signIn(page, live(), PHONE);
    await page.waitUntil("document.querySelectorAll('#networkCard .fs-kv').length >= 3", "the network card");
    const toggle = (card: string) => page.evaluate(`document.querySelector('#${card} button[aria-pressed]').click(); true`);
    // Revealed, so the full addresses are the ones that have to fit
    await toggle("networkCard");
    await toggle("identityCard");
    await page.waitUntil("document.getElementById('networkCard').textContent.includes('2001:db8::53')", "the revealed DNS servers");
    const clipped = await page.evaluate<string[]>(
      "[...document.querySelectorAll('#identityCard .fs-kv > :last-child, #networkCard .fs-kv > :last-child')].filter((el) => el.scrollWidth > el.clientWidth + 1 || getComputedStyle(el).textOverflow === 'ellipsis').map((el) => el.textContent)"
    );
    assert.deepEqual(clipped, []);
    const dns = await page.evaluate<{ servers: number; lines: number }>(
      "(() => { const row = [...document.querySelectorAll('#networkCard .fs-kv')].find((r) => r.firstElementChild.textContent.includes('DNS')); const list = row.lastElementChild.firstElementChild; return { servers: list ? list.children.length : 0, lines: list ? new Set([...list.children].map((c) => Math.round(c.getBoundingClientRect().top))).size : 0 }; })()"
    );
    assert.ok(dns.servers >= 1, "the DNS row lists its servers");
    assert.equal(dns.lines, dns.servers, "one server per line");
    await toggle("networkCard");
    await toggle("identityCard");
  });

  it("keeps an offline device's addresses and actions at full strength and only quiets its name", async () => {
    await signIn(page, live());
    const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find((tr) => tr.textContent.includes('e-reader'))";
    // Offline devices are listed once "Show offline" is on
    await page.waitUntil("Boolean(document.querySelector('#topologyCard input.toggle'))", "the device list");
    await page.evaluate("document.querySelector('#topologyCard input.toggle').click(); true");
    await page.waitUntil(`Boolean(${row})`, "the offline e-reader");
    const seen = await page.evaluate<{ offline: boolean; faded: string[]; name: string; online: string }>(
      `(() => { const tr = ${row}; const other = [...document.querySelectorAll('#topologyCard tbody tr')].find((r) => !r.classList.contains('is-offline')); return { offline: tr.classList.contains('is-offline'), faded: [tr, ...tr.children].map((el) => getComputedStyle(el).opacity).filter((o) => o !== '1'), name: getComputedStyle(tr.querySelector('.font-medium')).color, online: getComputedStyle(other.querySelector('.font-medium')).color }; })()`
    );
    assert.ok(seen.offline, "the row is marked offline");
    assert.deepEqual(seen.faded, [], "nothing in the row is faded");
    assert.notEqual(seen.name, seen.online, "the name is quieter than an online device's");
    await page.evaluate("document.querySelector('#topologyCard input.toggle').click(); true");
  });

  it("distinguishes a one-way live speed from zero on the traffic card and the chart", async () => {
    const d = await world();
    try {
      await signIn(page, d);
      const ms = Date.now() + 60_000;
      const send = (tsMs: number, direction: string) => d.stack.monitor.emit("speed", {
        tsMs, tsIso: new Date(tsMs).toISOString(), downloadBps: 0, uploadBps: 0,
        downloadRateFormatted: "", uploadRateFormatted: "", unreportedRates: [direction],
      });
      const dl = "document.querySelector('#chartsCard b.is-dl')?.textContent";
      const ul = "document.querySelector('#chartsCard b.is-ul')?.textContent";
      const missing = "document.querySelector('#trafficCard .num.faint')?.parentElement.textContent";
      await page.waitUntil(`${dl} && ${ul}`, "live rate labels");
      send(ms, "upload");
      await page.waitUntil(`Number(${dl}) === 0 && ${ul} === '—' && ${missing}?.includes('Upload')`, "missing upload", 3500);
      send(ms + 5000, "download");
      await page.waitUntil(`Number(${ul}) === 0 && ${dl} === '—' && ${missing}?.includes('Download')`, "missing download", 3500);
      const snapshot = d.stack.monitor.getCachedTelemetry();
      assert.ok(snapshot);
      d.stack.monitor.emit("telemetry", { ...snapshot, capturedAtMs: ms + 10000,
        traffic: { ...snapshot.traffic, unreportedRates: ["download", "upload"] } });
      await page.waitUntil(`${ul} === '—' && ${dl} === '—'`, "no stale rate when both directions are missing", 3500);
      send(ms + 15000, "upload");
      await page.waitUntil(`Number(${dl}) === 0 && ${ul} === '—'`, "measured zero after a missing interval", 3500);
      await d.stack.scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: d.router.cpe!.password, family: "huawei" });
      await page.waitUntil(`${ul} === '—' && ${dl} === '—' && document.querySelectorAll('#trafficCard .num.faint').length >= 2`, "old live rates retired", 2500);
    } finally { await d.close(); }
  });

  it("leaves a missing daily usage blank next to a measured monthly total", async () => {
    const d = await world();
    try {
      await signIn(page, d);
      const snapshot = d.stack.monitor.getCachedTelemetry();
      assert.ok(snapshot);
      const send = (ms: number, blank: boolean) => d.stack.monitor.emit("telemetry", { ...snapshot, capturedAtMs: ms,
        traffic: { ...snapshot.traffic, todayUsedBytes: 0, monthTotalBytes: 1048576, unreportedUsage: blank ? ["today"] : [] } });
      const now = Date.now() + 60_000;
      const labels = "[...document.querySelectorAll('#trafficCard .readout')].map(r=>r.textContent)";
      send(now, true);
      await page.waitUntil(`${labels}[0] === '—' && ${labels}[1]?.includes('1')`, "only the daily total is absent", 3500);
      send(now + 5000, false);
      await page.waitUntil(`${labels}[0]?.startsWith('0')`, "the day reports an explicit zero", 3500);
    } finally { await d.close(); }
  });

  it("keeps the router log hidden until revealed and shows it as inert text on a phone", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const path = "/api/log/loginfo";
      await page.waitUntil("document.querySelector('#topologyCard [data-action=lan]')", "LAN button", 4000);
      await page.click("#topologyCard [data-action=lan]");
      await page.waitUntil("document.querySelector('#lanDialog [data-action=routerLog]')?.disabled === false", "log panel", 4000);
      assert.equal(cpe.count(path), 0);
      await page.click("#lanDialog [data-action=routerLog]");
      const text = () => page.evaluate<string>("document.querySelector('#lanDialog').textContent");
      await page.waitUntil("document.querySelector('#lanDialog').textContent.includes('5 seconds')", "login note");
      assert.doesNotMatch(await text(), /Lab entry|192\.0\.2\.17/);
      const eye = "#lanDialog button[aria-pressed][aria-label]";
      await page.click(eye);
      assert.match(await text(), /Lab entry.*<em>/);
      assert.equal(await page.evaluate<boolean>("!!document.querySelector('#lanDialog em')"), false);
      assert.equal(await sidewaysOverflow(page), 0);
      await page.click(eye);
      assert.doesNotMatch(await text(), /Lab entry/);
      assert.equal(cpe.count(path), 1);
      assert.equal(cpe.count(path, "POST"), 0);
    } finally { await d.close(); }
  });

  it("shows the read-only UPnP port list at the switch and resolves the LAN device on a phone", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const path = "/api/ntwk/lan_upnp_portmapping";
      await page.click('[data-action="open-controls"]');
      const list = "#controlsDialog [data-action=upnpMappings]";
      await page.waitUntil(`document.querySelector('${list}')?.disabled === false`, "UPnP mappings button", 5000);
      assert.equal(cpe.count(path), 0);
      await page.click(list);
      await page.waitUntil("document.querySelector('#lanDialog')?.textContent.includes('9443')", "UPnP mapping");
      const text = await page.evaluate<string>("document.querySelector('#lanDialog').textContent");
      assert.match(text, /studio-mac/);
      assert.match(text, /TCP/);
      assert.doesNotMatch(text, /192\.168\.8\.21|Lab player/);
      assert.equal(await sidewaysOverflow(page), 0);
      assert.equal(cpe.count(path), 1);
      assert.equal(cpe.count(path, "POST"), 0);
    } finally { await d.close(); }
  });

  it("keeps read-only UPnP mappings in the LAN panel when switch writes are disabled", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const device = d.stack.scheduler.device;
      device.setDisabledWrites([{ model: device.current!.model, feature: "securitySwitches" }]);
      assert.equal(device.writeState("securitySwitches"), "disabled");
      const writes = cpe.stats.writes.length;
      await signIn(page, d, PHONE);
      const path = "/api/ntwk/lan_upnp_portmapping";
      await page.waitUntil("document.querySelector('#topologyCard [data-action=lan]')", "LAN button");
      await page.click("#topologyCard [data-action=lan]");
      await page.waitUntil("document.querySelector('#lanDialog [data-action=refresh]')?.disabled === false", "LAN panel");
      assert.equal(cpe.count(path), 0);
      assert.equal(await page.evaluate<boolean>("!!document.querySelector('#lanDialog [data-action=upnpMappings]')"), true);
      await page.click("#lanDialog [data-action=upnpMappings]");
      await page.waitUntil("document.querySelector('#lanDialog')?.textContent.includes('9443')", "UPnP list");
      assert.equal(cpe.count(path), 1);
      assert.equal(cpe.count(path, "POST"), 0);
      assert.deepEqual(cpe.stats.writes.slice(writes).map(w => w.path), []);
      assert.equal(await sidewaysOverflow(page), 0);
    } finally { await d.close(); }
  });

  it("confirms the SIP ALG port and can disable the helper on a phone", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const btn = (id: string) => "#lanDialog [data-action=" + id + "]";
      const act = async (id: string) => {
        await page.waitUntil(`document.querySelector('${btn(id)}')?.disabled === false`, "action " + id, 4000);
        await page.click(btn(id));
      };
      await page.waitUntil("document.querySelector('#topologyCard [data-action=lan]')", "LAN button", 4000);
      await page.click("#topologyCard [data-action=lan]");

      await act("sipAlg");
      const port = "#lanDialog input[name=port]";
      await page.waitUntil("document.querySelector('" + port + "')?.value === '5060'", "SIP settings");
      await page.evaluate("(() => { const el = document.querySelector('" + port + "'); el.value = '6080'; el.dispatchEvent(new Event('input')); return true; })()");
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "change SIP port");
      assert.match(await page.evaluate<string>("document.querySelector('#confirmDialog').textContent"), /6080/);
      await page.click("#confirmOk");
      await page.waitUntil("document.querySelector('#lanDialog [data-action=save]')?.disabled && document.querySelector('" + port + "')?.value === '6080'", "new SIP port");
      await page.click("#lanDialog input[name=enabled]");
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "turn SIP off");
      await page.click("#confirmOk");
      await until(() => cpe.count("/api/security/sip", "POST") === 2, "SIP ALG off");
      assert.equal(await sidewaysOverflow(page), 0);
    } finally { await d.close(); }
  });

  it("keeps the same masked device number through LAN selection, staging and confirmation", async () => {
    const d = await world({ scenario: "security" });
    try {
      const current = await d.stack.monitor.refreshTopology({ ignoreCooldown: true });
      const addresses = ["02:00:5E:10:00:03", "02:00:5E:10:00:04"];
      assert.ok(current);
      const hosts = current.hosts.filter(h => addresses.includes(h.macAddress));
      assert.equal(hosts.length, 2);
      for (const host of hosts) { host.displayName = "Studio"; host.ipv6Addresses = []; }
      await signIn(page, d, PHONE);
      const act = async (id: string) => {
        const selector = "#lanDialog [data-action=" + id + "]";
        await page.waitUntil(`document.querySelector('${selector}')?.disabled === false`, id, 4000);
        await page.click(selector);
      };
      await page.waitUntil("document.querySelector('#topologyCard').textContent.includes('Studio')", "matching hosts");
      await page.click("#topologyCard [data-action=lan]");
      let selected = "";
      for (const section of ["ipFilter", "domainFilter", "portForward"]) {
        await act(section);
        await act("add");
        const domain = section === "domainFilter";
        const selector = domain ? "#lanDialog fieldset label" : "#lanDialog select[name=host] option";
        const choices = `[...document.querySelectorAll('${selector}')].filter(o=>o.textContent.includes('Studio'))`;
        const labels = await page.evaluate<string[]>(choices + ".map(o=>o.textContent)");
        assert.equal(labels.length, 2);
        assert.equal(new Set(labels).size, 2, section);
        const first = labels[0]!.match(/Studio · #\d+ · 02:00:5E:\*\*:\*\*:\*\*/)?.[0];
        assert.ok(first);
        selected ||= first;
        assert.equal(first, selected);
        if (domain) {
          await page.evaluate(choices + "[0].querySelector('input').click(); document.querySelector('#lanDialog input[name=domain]').value = 'library.example.org'; true");
        } else {
          await page.evaluate(`(() => {
            const option = ${choices}[0];
            option.selected = true;
            option.parentElement.dispatchEvent(new Event('change'));
            if (${section === "portForward"}) for (const [key, val] of Object.entries({name:'Lab',wanPorts:'8443',lanPorts:'443'}))
              document.querySelector('#lanDialog input[name=' + key + ']').value = val;
            return true;
          })()`);
        }
        await act("stage");
        const staged = await page.evaluate<string>("document.querySelector('#lanDialog').textContent");
        assert.ok(staged.includes(selected), section);
        assert.equal(await sidewaysOverflow(page), 0);
        await act("save");
        await page.waitUntil(isOpen("confirmDialog"), "check " + section);
        const confirmation = await page.evaluate<string>("document.querySelector('#confirmDialog').textContent");
        assert.ok(confirmation.includes(selected), section);
        for (const host of hosts) for (const address of [host.ipv4Address, host.macAddress]) {
          assert.ok(address && ![...labels, staged, confirmation].some(text => text.includes(address)));
        }
        await page.click("#confirmCancel");
        await act("reset");
      }
    } finally { await d.close(); }
  });

  it("offers only identifiable online devices when binding an address for forwarding or filtering", async () => {
    const d = await world({ scenario: "security" });
    try {
      const current = await d.stack.monitor.refreshTopology({ ignoreCooldown: true });
      const host = current?.hosts.find(h => h.active && h.ipv4Address && h.macAddress);
      assert.ok(current && host);
      current.hosts.push(
        { ...host, displayName: "no-address", ipv4Address: "0.0.0.0", ipv6Addresses: ["2001:invalid"], macAddress: "02:00:5E:10:01:01" },
        { ...host, displayName: "no-id", ipv4Address: "192.168.8.89", ipv6Addresses: ["2001:db8::89"], macAddress: "" },
        { ...host, displayName: "invalid-id", ipv4Address: "192.168.8.90", macAddress: "00:00:00:00:00:00" });
      await signIn(page, d, PHONE);
      const act = async (id: string) => {
        const button = "#lanDialog [data-action=" + id + "]";
        await page.waitUntil(`document.querySelector('${button}')?.disabled === false`, "action " + id, 4000);
        await page.click(button);
      };
      await page.waitUntil("document.querySelector('#topologyCard').textContent.includes('no-id')", "incomplete host is visible", 4000);
      await page.click("#topologyCard [data-action=lan]");
      for (const section of ["ipFilter", "portForward"]) {
        await act(section);
        await act("add");
        const choices = await page.evaluate<string>("document.querySelector('#lanDialog select[name=host]').textContent");
        assert.match(choices, /studio-mac/);
        assert.doesNotMatch(choices, /no-id|invalid-id|no-address/);
      }
      await closeDialogs(page);
    } finally { await d.close(); }
  });

  it("shows a private WAN and reserved ports, starts a new forward disabled and confirms enabling it", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const btn = (id: string) => "#lanDialog [data-action=" + id + "]";
      const act = async (id: string) => {
        await page.waitUntil(`document.querySelector('${btn(id)}')?.disabled === false`, "action " + id, 4000);
        await page.click(btn(id));
      };
      await page.waitUntil("document.querySelector('#topologyCard [data-action=lan]')", "LAN button", 4000);
      await page.click("#topologyCard [data-action=lan]");
      await act("portForward");
      await page.waitUntil("document.querySelector('#lanDialog')?.textContent.includes('9910-9915')", "reserved range");
      assert.match(await page.evaluate<string>("document.querySelector('#lanDialog').textContent"), /private|carrier/i);
      await act("add");
      await page.evaluate(`(() => {
        for (const [key, val] of Object.entries({ name: "Lab", lan: "192.168.8.21", wanPorts: "8443", lanPorts: "443", remote: "198.51.100.10" }))
          document.querySelector('#lanDialog input[name=' + key + ']').value = val;
        return true;
      })()`);
      await act("stage");
      const eye = "#lanDialog button[aria-pressed][aria-label]";
      await page.click(eye);
      assert.match(await page.evaluate<string>("document.querySelector('#lanDialog').textContent"), /Lab · TCP/);
      await page.click(eye);
      assert.doesNotMatch(await page.evaluate<string>("document.querySelector('#lanDialog').textContent"), /Lab · TCP/);
      assert.equal(await sidewaysOverflow(page), 0);
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "add forwarding rule");
      await page.click("#confirmOk");
      await until(() => cpe.router.lan.forwards.includes("<VirtualServerStatus>0"), "disabled forward");
      await page.waitUntil("document.querySelector('#lanDialog [data-action=save]')?.disabled === true", "verified table");
      await act("toggle");
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "enable forwarding rule");
      assert.match(await page.evaluate<string>("document.querySelector('#confirmDialog').textContent"), /8443/);
      await page.click("#confirmOk");
      await until(() => cpe.router.lan.forwards.includes("<VirtualServerStatus>1"), "enabled forward");
      assert.equal(cpe.count("/api/security/virtual-servers", "POST"), 2);
    } finally { await d.close(); }
  });

  it("edits domain lists by device without expanding a scoped rule to the entire household", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const btn = (id: string) => "#lanDialog [data-action=" + id + "]";
      const act = async (id: string) => {
        await page.waitUntil(`document.querySelector('${btn(id)}')?.disabled === false`, "action " + id, 4000);
        await page.click(btn(id));
      };
      await page.waitUntil("document.querySelector('#topologyCard [data-action=lan]')", "LAN button", 4000);
      await page.click("#topologyCard [data-action=lan]");
      await act("domainFilter");
      await act("add");
      await page.evaluate("document.querySelector('#lanDialog input[name=domain]').value = 'library.example.org'; true");
      await page.evaluate("[...document.querySelectorAll('#lanDialog label')].find(l => l.textContent.includes('studio-mac')).querySelector('input').click();true");
      await act("stage");
      assert.doesNotMatch(await page.evaluate<string>("document.querySelector('#lanDialog').textContent"), /library\.example\.org/);
      const eye = "#lanDialog button[aria-pressed][aria-label]";
      await page.click(eye);
      assert.match(await page.evaluate<string>("document.querySelector('#lanDialog').textContent"), /library\.example\.org/);
      await page.click(eye);
      assert.doesNotMatch(await page.evaluate<string>("document.querySelector('#lanDialog').textContent"), /library\.example\.org/);
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "domain confirmation");
      assert.equal(await sidewaysOverflow(page), 0);
      await page.click("#confirmOk");
      await until(() => /<value>library\.example\.org<\/value>/.test(cpe.router.lan.domains.deny), "submitted domain");
      assert.ok(cpe.router.lan.domains.deny.includes("<devicemac>"));
      assert.equal(cpe.router.firewall.urlFilter, 0);
      await page.waitUntil("document.querySelector('#lanDialog [data-action=save]')?.disabled === true", "domain list verified");
      await act("allow");
      await page.click(eye);
      assert.equal(await page.evaluate<string>("document.querySelector('#lanDialog [data-action=allow]').getAttribute('aria-pressed')"), "true");
      await page.click(eye);
      await act("add");
      await page.evaluate("document.querySelector('#lanDialog input[name=domain]').value = 'other.example.org'; true");
      await act("stage");
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "allow-list confirmation");
      await page.click("#confirmCancel");
      assert.equal(cpe.count("/api/security/white-url-filter", "POST"), 0);
      assert.equal(cpe.router.lan.domains.mode, 0);
    } finally { await d.close(); }
  });

  it("edits IP rules on a phone, keeps mode selection local and confirms each replacement", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const path = "/api/security/lan-ip-filter";
      const btn = (id: string) => "#lanDialog [data-action=" + id + "]";
      const act = async (id: string) => {
        await page.waitUntil(`document.querySelector('${btn(id)}')?.disabled === false`, "action " + id, 4000);
        await page.click(btn(id));
      };
      await page.waitUntil("document.querySelector('#topologyCard [data-action=lan]')", "LAN button", 4000);
      await page.click("#topologyCard [data-action=lan]");
      await act("ipFilter");
      await act("allow");
      await act("deny");
      assert.equal(cpe.count("/api/security/white-lan-ip-filter", "POST"), 0);
      await act("add");
      await page.evaluate("document.querySelector('#lanDialog input[name=lan]').value = '192.0.2.35'; true");
      await act("stage");
      assert.equal(await sidewaysOverflow(page), 0);
      assert.doesNotMatch(await page.evaluate<string>("document.querySelector('#lanDialog').textContent"), /192\.0\.2\.35/);
      const eye = "#lanDialog button[aria-pressed][aria-label]";
      await page.click(eye);
      assert.match(await page.evaluate<string>("document.querySelector('#lanDialog').textContent"), /192\.0\.2\.35/);
      for (const language of ["zh-CN", "en"]) {
        await page.evaluate("document.querySelector('[data-action=toggle-locale]').click(); true");
        await page.waitUntil(`document.documentElement.lang === '${language}'`, "change language");
        assert.match(await page.evaluate<string>("document.querySelector('#lanDialog').textContent"), /192\.0\.2\.35/);
        assert.equal(await page.evaluate<boolean>("document.querySelector('#lanDialog [data-action=save]').disabled"), false);
      }
      await page.click(eye);
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "IP filter confirmation");
      await page.click("#confirmCancel");
      assert.equal(cpe.count(path, "POST"), 0);
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "IP filter confirmation again");
      await page.click("#confirmOk");
      await until(() => cpe.count(path, "POST") === 1, "submitted IP rules");
      await page.waitUntil("document.querySelector('#lanDialog [data-action=save]')?.disabled === true", "verified table");
      await act("toggle");
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "disable IP filter");
      await page.click("#confirmOk");
      await until(() => cpe.router.lan.ip.deny.includes("<LanIPFilterStatus>0"), "disabled IP rule");
      await page.waitUntil("document.querySelector('#lanDialog [data-action=save]')?.disabled === true", "verified change");
      await act("remove");
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "clear IP filter");
      await page.click("#confirmOk");
      await until(() => !cpe.router.lan.ip.deny, "removed IP rule");
      assert.equal(cpe.count(path, "POST"), 3);
    } finally { await d.close(); }
  });

  it("checks the DHCP revision before applying a confirmation left open across a router change", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe!;
      const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(t => t.textContent.includes('studio-mac'))";
      await page.waitUntil(row + "?.querySelector('[data-action=reserve-ip]')", "reserve control");
      await page.evaluate(row + ".querySelector('[data-action=reserve-ip]').click(); true");
      await page.waitUntil("document.querySelector('#lanDialog [data-action=reserve]')", "reserve address");
      await page.click("#lanDialog [data-action=reserve]");
      await page.waitUntil(isOpen("confirmDialog"), "reservation confirmation");
      d.stack.scheduler.device.forget();
      await d.stack.monitor.identifyDevice();
      const path = "/api/dhcp/static-addr-info";
      const reads = cpe.count(path, "GET");
      await page.click("#confirmOk");
      await until(() => cpe.count(path, "GET") > reads && !cpe.isSlotTaken(), "confirmation finished");
      assert.equal(cpe.count(path, "POST"), 0);
    } finally { await d.close(); }
  });

  it("reserves the address of a connected device, shows its lease and releases it after confirmation", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('studio-mac'))";
      await page.waitUntil(row + "?.querySelector('[data-action=reserve-ip]')", "reserve control", 4000);
      await page.evaluate(row + ".querySelector('[data-action=reserve-ip]').click(); true");
      await page.waitUntil("document.querySelector('#lanDialog')?.textContent.includes('DNS')", "DHCP details");
      assert.match(await page.evaluate<string>("document.querySelector('#lanDialog').textContent"), /24 h|86400/);
      assert.equal(await sidewaysOverflow(page), 0);
      await page.click("#lanDialog [data-action=reserve]");
      await page.waitUntil(isOpen("confirmDialog"), "reservation confirmation");
      await page.click("#confirmCancel");
      assert.equal(cpe.count("/api/dhcp/static-addr-info", "POST"), 0);
      await page.click("#lanDialog [data-action=reserve]");
      await page.waitUntil(isOpen("confirmDialog"), "reservation confirmation again");
      await page.click("#confirmOk");
      await page.waitUntil("document.querySelector('#lanDialog [data-action=release]') !== null", "reservation saved");
      assert.equal(cpe.router.reservations.length, 1);
      await page.click("#lanDialog [data-action=release]");
      await page.waitUntil(isOpen("confirmDialog"), "confirm removal");
      await page.click("#confirmOk");
      await until(() => cpe.router.reservations.length === 0, "reservation removed");
      assert.equal(cpe.count("/api/dhcp/static-addr-info", "POST"), 2);
    } finally { await d.close(); }
  });

  it("leaves a retired schedule visible while allowing the same device on the new router", async () => {
    const d = await world({ scenario: "security" });
    try {
      const macAddress = "02:00:5E:10:00:03";
      d.stack.stateStore.update({ accessTimers: { starts: [], jobs: [{
        macAddress, layer: "wifi", policy: "deny", timing: { kind: "pause", minutes: 45 },
        id: "a".repeat(32), name: "Retired device", createdAt: Date.now(), applied: true, pending: false,
        ending: false, issue: "connection", connection: "b".repeat(64), requesterIp: "192.168.8.20", entryName: "",
      }] } });
      await signIn(page, d, PHONE);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Access control')).click(); true");
      await page.waitUntil(isOpen("accessDialog"), "access panel");
      await page.click("#accessDialog [data-action=open-schedules]");
      const get = (k: string) => `document.querySelector('#scheduleDialog [data-schedule="${k}"]')`;
      await page.waitUntil(get("device"), "current device picker");
      assert.match(await page.evaluate<string>("document.getElementById('scheduleDialog').textContent"), /Retired device/);
      const retired = await page.evaluate<string>("document.querySelector('#scheduleDialog article').textContent");
      assert.match(retired, /Originally scheduled to end/i);
      assert.doesNotMatch(retired, /Restore the original entry at/i);
      for (const [k,v] of [["device", macAddress], ["kind", "bedtime"]] as const) {
        await page.evaluate(`(() => {const e=${get(k)};e.value=${literal(v)};e.dispatchEvent(new Event('change'));return true;})()`);
        assert.equal(await page.evaluate<boolean>(get("save") + ".disabled"), false, v);
      }
    } finally { await d.close(); }
  });

  it("disables native bedtime when the router has no free time windows", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe!;
      cpe.router.timeRules.max = cpe.router.timeRules.rules.length;
      await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Access control')).click(); true");
      await page.waitUntil(isOpen("accessDialog"), "access panel");
      await page.click("#accessDialog [data-action=open-schedules]");
      const get = (k: string) => `document.querySelector('#scheduleDialog [data-schedule="${k}"]')`;
      await page.waitUntil(get("device"), "current device picker");
      for (const [k,v] of [["device", "02:00:5E:10:00:03"], ["kind", "bedtime"]] as const) {
        await page.evaluate(`(() => {const e=${get(k)};e.value=${literal(v)};e.dispatchEvent(new Event('change'));return true;})()`);
      }
      assert.equal(await page.evaluate<boolean>(get("save") + ".disabled"), true);
      assert.match(await page.evaluate<string>("document.getElementById('scheduleDialog').textContent"), /time table is full/);
      assert.deepEqual(page.exceptions, []);
    } finally { await closeDialogs(page); await d.close(); }
  });

  it("previews a Wi-Fi pause on a phone, restores it, and sends a daily bedtime to the router", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const target = "02:00:5E:10:00:03";
      const field = (key: string) => `#scheduleDialog [data-schedule="${key}"]`;
      const change = async (key: string, value: string) => {
        await page.evaluate(`(() => { const el=document.querySelector(${literal(field(key))}); el.value=${literal(value)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      };
      const confirm = async (message: RegExp, ok = true) => {
        await page.waitUntil(isOpen("confirmDialog"), "schedule confirmation");
        assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), message);
        await page.click(ok ? "#confirmOk" : "#confirmCancel");
        await page.waitUntil("!" + isOpen("confirmDialog"), "confirmation closed");
      };
      await page.waitUntil("document.querySelector('#topologyCard tbody tr') !== null", "the device table");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Access control')).click(); true");
      await page.waitUntil(isOpen("accessDialog"), "access panel");
      await page.click("#accessDialog [data-action=open-schedules]");
      await page.waitUntil(`!!document.querySelector(${literal(field("device"))})`, "device picker");
      const offered = await page.evaluate<string[]>(`[...document.querySelector(${literal(field("device"))}).options].map(o=>o.value)`);
      assert.ok(!offered.includes("02:00:5E:10:00:01"), "host protected");
      await change("device", target);
      assert.equal(await page.evaluate<string>(`document.querySelector(${literal(field("layer"))}).value`), "wifi");
      assert.equal(await page.evaluate<string>(`document.querySelector(${literal(field("minutes"))}).value`), "60");
      assert.equal(await sidewaysOverflow(page), 0);
      await page.click(field("save"));
      await confirm(/FengSui.*running/i, false);
      assert.equal(cpe.isWifiBlocked(target), false);
      await page.click(field("save"));
      await confirm(/60 min/);
      await page.waitUntil(`!!document.querySelector(${literal(field("cancel"))})`, "active schedule");
      assert.equal(cpe.isWifiBlocked(target), true);
      assert.match(await page.evaluate<string>("document.getElementById('scheduleDialog').innerText"), /Wi-Fi.*deny list/i);
      await page.click(field("cancel"));
      await confirm(/restore/i);
      await page.waitUntil(`!document.querySelector(${literal(field("cancel"))})`, "timer removed");
      assert.equal(cpe.isWifiBlocked(target), false);
      await change("device", target);
      await change("kind", "bedtime");
      assert.equal(await sidewaysOverflow(page), 0);
      assert.ok(await page.evaluate<boolean>(`!!document.querySelector(${literal(field("native"))})`));
      await page.click(field("save"));
      await confirm(/router.*07:00.*22:00/i);
      const rule = () => cpe.router.timeRules.rules.find(entry => entry.macs.includes(target));
      await until(() => !!rule(), "native time rule");
      assert.equal(rule()?.StartTime, "07:00");
      assert.equal(rule()?.EndTime, "22:00");
      assert.equal(cpe.router.timeRules.rules.length, 2, "keeps the existing rule on a different device");
      assert.equal(d.stack.stateStore.getState().accessTimers.jobs.length, 0);
      assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 2);
      assert.deepEqual(page.exceptions, []);
    } finally { await closeDialogs(page); await d.close(); }
  });

  it("shows restrictions without directing users to a hidden editor when both list writes are disabled", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      cpe.router.firewall.macFilter = 1;
      cpe.router.firewallList.rows = [{ value: "02:00:5E:10:00:05", status: "1" }];
      const device = d.stack.scheduler.device;
      const model = device.current!.model;
      device.setDisabledWrites([{ model, feature: "firewallMacFilter" }, { model, feature: "accessControl" }]);
      const ac = await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.equal(ac?.firewallMacFilter?.macFilterSwitch, true);
      await signIn(page, d, PHONE);
      await page.waitUntil("document.querySelector('#topologyCard').textContent.includes('Internet blocked by firewall')", "firewall status");
      assert.doesNotMatch(await page.evaluate<string>("document.querySelector('#topologyCard').textContent"), /Access control/);
      await page.click('[data-action="open-controls"]');
      const fw = "[...document.querySelectorAll('#controlsDialog label')].find(label => label.textContent.trim().startsWith('Firewall MAC filter'))";
      await page.waitUntil(`Boolean(${fw})`, "MAC switch");
      const hint = await page.evaluate<string>(`${fw}.textContent`);
      assert.match(hint, /editing.*disabled.*Settings → Device/i);
      assert.doesNotMatch(hint, /Connected devices → Access control/);
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 0);
    } finally { await closeDialogs(page); await d.close(); }
  });

  it("keeps both active restrictions visible and rejects a conflicting Wi-Fi grant after a firewall write opt-out", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const target = "02:00:5E:10:00:05";
      cpe.router.firewall.macFilter = 1;
      cpe.router.firewallList.rows = [{ value: target, status: "1" }];
      const device = d.stack.scheduler.device;
      device.setDisabledWrites([{ model: device.current!.model, feature: "firewallMacFilter" }]);
      const ac = await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.equal(ac?.firewallMacFilter?.macFilterSwitch, true);
      assert.equal(device.writeAccess("firewallMacFilter"), "disabled");
      await signIn(page, d, PHONE);
      const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('smart-plug'))";
      await page.waitUntil(row + "?.textContent.includes('Internet blocked by firewall')", "firewall effect");
      assert.match(await page.evaluate<string>(row + ".textContent"), /Wi-Fi blocked/);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Access control')).click();true");
      await page.waitUntil(isOpen("accessDialog"), "access panel");
      await page.click("#accessDialog [data-action=open-schedules]");
      const get = (k: string) => `document.querySelector('#scheduleDialog [data-schedule="${k}"]')`;
      await page.waitUntil(get("device"), "device picker");
      for (const [k,v] of [["device", target], ["kind", "grant"]] as const) {
        await page.evaluate(`(() => {const e=${get(k)};e.value=${literal(v)};e.dispatchEvent(new Event('change'));return true;})()`);
      }
      assert.equal(await page.evaluate<boolean>(get("save") + ".disabled"), true);
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 0);
    } finally { await d.close(); }
  });

  it("previews a temporary Wi-Fi grant, reports conflicts, and forgets only on a second decision", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const read = (key: string) => `document.querySelector('#scheduleDialog [data-schedule="${key}"]')`;
      const change = async (key: string, value: string) => {
        await page.evaluate(`(() => { const el=${read(key)}; el.value=${literal(value)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      };
      const target = "02:00:5E:10:00:05";
      await page.waitUntil("document.querySelector('#topologyCard tbody tr') !== null", "the device table");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Access control')).click(); true");
      await page.waitUntil(isOpen("accessDialog"), "access panel");
      await page.click("#accessDialog [data-action=open-schedules]");
      await page.waitUntil(`!!${read("device")}`, "device picker");
      await change("device", "02:00:5E:10:00:04");
      assert.ok(await page.evaluate<boolean>(`${read("save")}.disabled`), "router hours take priority");
      await change("kind", "bedtime");
      assert.match(await page.evaluate<string>("document.getElementById('scheduleDialog').textContent"), /Overlaps.*07:00–21:30/);
      assert.ok(await page.evaluate<boolean>(`${read("save")}.disabled`));
      await change("kind", "pause");
      await change("device", target);
      assert.ok(await page.evaluate<boolean>(`${read("save")}.disabled`), "already blocked");
      await change("kind", "grant");
      await change("minutes", "1441");
      assert.ok(await page.evaluate<boolean>(`${read("save")}.disabled`));
      await change("minutes", "30");
      assert.match(await page.evaluate<string>(`${read("local")}.textContent`), /remove from the deny list/i);
      await page.click("#scheduleDialog [data-schedule=save]");
      await page.waitUntil(isOpen("confirmDialog"), "confirm grant");
      await page.click("#confirmOk");
      await page.waitUntil(`!!${read("forget")}`, "grant saved");
      assert.equal(cpe.isWifiBlocked(target), false);
      for (const decision of ["Cancel", "Ok"]) {
        await page.click("#scheduleDialog [data-schedule=forget]");
        await page.waitUntil(isOpen("confirmDialog"), "forget confirmation");
        assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /leave the router as it is/i);
        assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /restrict access again manually/i);
        await page.click("#confirm" + decision);
        await page.waitUntil("!" + isOpen("confirmDialog"), "confirmation closed");
        if (decision === "Cancel") await page.waitUntil(`${read("forget")}?.disabled === false`, "grant still listed");
      }
      await page.waitUntil(`!${read("forget")}`, "grant forgotten");
      assert.equal(cpe.isWifiBlocked(target), false);
      assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 1);
      assert.deepEqual(page.exceptions, []);
    } finally { await closeDialogs(page); await d.close(); }
  });

  it("keeps the complete device action and access state inside a narrow card", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      await page.waitUntil("document.querySelector('#topologyCard tbody tr td:last-child button')", "device actions");
      const checkWidths = async () => {
        for (const width of [320, 390, 640, 768, 1536, 1660]) {
          await page.viewport({ width, height: 844, mobile: width < 600, scale: 1 });
          const overflow = await page.evaluate<number>(`(() => {
            const table = document.querySelector('#topologyCard table');
            const area = table.parentElement;
            const cells = [...table.querySelectorAll('tbody td:last-child, tbody td:nth-child(2)')];
            return Math.max(area.scrollWidth - area.clientWidth, ...cells.map(el => el.scrollWidth - el.clientWidth));
          })()`);
          assert.ok(overflow <= 1, `${width}px, ${overflow}px clipped from the device table`);
        }
      };
      await checkWidths();
      const cpe = d.router.cpe!;
      cpe.router.firewall.macFilter = 1;
      await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      await page.viewport(PHONE);
      const scroll = "document.querySelector('#topologyCard table').parentElement.scrollTop";
      await page.evaluate(scroll + " = 160");
      assert.ok(await page.evaluate<boolean>(scroll + " > 0"));
      await page.evaluate("document.querySelector('#topologyCard input.toggle').click();true");
      assert.ok(await page.evaluate<boolean>(scroll + " > 0"), "device list stays scrolled on refresh");
      await page.evaluate("[...document.querySelectorAll('#topologyCard tbody tr')].find(t => t.textContent.includes('tablet-upstairs')).lastElementChild.querySelector('button').click();true");
      await page.waitUntil(isOpen("confirmDialog"), "block both");
      await page.click("#confirmCheckInput");
      await page.click("#confirmOk");
      await page.waitUntil("document.querySelector('#topologyCard').textContent.includes('Wi-Fi blocked')", "both badges");
      assert.ok(await page.evaluate<boolean>(scroll + " > 0"), "device list stays scrolled to the chosen row");
      await checkWidths();
    } finally { await d.close(); }
  });

  it("keeps confirmed internet restrictions visible without guessing the state of an incomplete Wi-Fi list", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe!;
      cpe.router.firewall.macFilter = 1;
      cpe.router.firewallList.rows = [{ value: "02:00:5E:10:00:03", status: "1" }];
      const ac = await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.ok(ac);
      ac.wifiUnavailable = true;
      ac.wifiMacFilter = { ...ac.wifiMacFilter, enabled: true, policy: "allow", allowList: [] };
      await signIn(page, d, PHONE);
      const badges = (name: string) => `[...document.querySelectorAll('#topologyCard tbody tr')].find(t=>t.textContent.includes('${name}'))?.querySelectorAll('.fs-badge.text-error').length`;
      await page.waitUntil(badges("living-room-tv") + " > 0", "the firewall restriction");
      assert.equal(await page.evaluate<number>(badges("living-room-tv")), 1);
      assert.equal(await page.evaluate<number>(badges("phone-wifi7")), 0);
    } finally { await d.close(); }
  });

  it("distinguishes two devices with the same name and MAC prefix before confirming a list or time window", async () => {
    const d = await world({ scenario: "security" });
    try {
      const current = await d.stack.monitor.refreshTopology({ ignoreCooldown: true });
      const addresses = ["02:00:5E:10:00:03", "02:00:5E:10:00:04"];
      assert.ok(current);
      for (const host of current.hosts) if (addresses.includes(host.macAddress)) host.displayName = "Studio";
      await signIn(page, d, PHONE);
      await page.waitUntil("document.querySelector('#topologyCard').textContent.includes('Studio')", "matching devices");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Access control')).click();true");
      await page.waitUntil(isOpen("accessDialog"), "device lists");
      const choose = (text: string) => page.evaluate(`[...document.querySelectorAll('#accessDialog button')].find(b=>b.textContent.trim()===${literal(text)}).click();true`);
      await choose("Add window");
      const pairs = (selector: string) => page.evaluate<string[][]>(`[...document.querySelectorAll(${literal(selector)})].map(select =>
        [...select.options].filter(o=>o.textContent.includes("Studio")).map(o=>o.textContent)).filter(a=>a.length)`);
      const choices = await pairs("#accessDialog select");
      assert.equal(choices.length, 3, "both lists and the time rule");
      const labels = choices[0]!;
      assert.equal(new Set(labels).size, 2);
      for (const pair of choices) {
        assert.deepEqual(pair, labels);
        assert.ok(pair.every(s => s.includes("*") && !addresses.some(m => s.includes(m))));
      }
      await page.click("#accessDialog [data-action=open-schedules]");
      await page.waitUntil("document.querySelector('#scheduleDialog [data-schedule=device]')", "schedule choices");
      assert.deepEqual(await pairs("#scheduleDialog select"), [labels]);
      await page.evaluate("document.getElementById('scheduleDialog').close(); true");
      await choose("Whitelist");
      await page.click("#accessDialog [data-policy=allow]");
      for (const kind of ["wifi", "allow"]) {
        const apply = `#accessDialog [data-apply=${kind}]`;
        const boxes = `[...document.querySelector('${apply}').closest('section').querySelectorAll('label')].filter(l=>l.textContent.includes('Studio'))`;
        const rows = await page.evaluate<string[]>(boxes + ".map(l=>l.textContent)");
        assert.equal(rows.length, 2);
        for (const label of labels) assert.ok(rows.some(row => row.includes(label)));
        await page.evaluate(`${boxes}.find(l=>l.textContent.includes(${literal(labels[0]!)})).querySelector('input').click();true`);
        await page.click(apply);
        await page.waitUntil(isOpen("confirmDialog"), "preview allowed devices");
        const preview = await page.evaluate<string>("document.getElementById('confirmBody').textContent");
        assert.ok(preview.includes(labels[0]!));
        assert.ok(!addresses.some(mac => preview.includes(mac)));
        await page.click("#confirmCancel");
        await page.waitUntil("!" + isOpen("confirmDialog"), "cancelled");
      }
      await page.click("#accessDialog button[aria-pressed][aria-label]");
      for (const pair of await pairs("#accessDialog select")) {
        assert.ok(addresses.every(mac => pair.some(s => s.includes(mac))));
      }
      assert.equal(await sidewaysOverflow(page), 0);
      assert.deepEqual(page.exceptions, []);
    } finally { await d.close(); }
  });

  for (const enabled of [true, false]) {
    it(`explains how a ${enabled ? "second" : "paused"} time window affects the device in the confirmation`, async () => {
      const d = await world({ scenario: "security" });
      try {
        const rule = d.router.cpe!.router.timeRules.rules[0]!;
        rule.macs = ["02:00:5E:10:00:03"];
        rule.Enable = enabled ? "1" : "0";
        rule.StartTime = "07:00";
        rule.EndTime = "09:00";
        await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
        await signIn(page, d, PHONE);
        await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Access control')).click();true");
        const edit = '#accessDialog button[aria-label="Edit"]';
        await page.waitUntil(`document.querySelector(${literal(edit)})`, "router schedule");
        if (enabled) {
          await page.evaluate("[...document.querySelectorAll('#accessDialog button')].find(b=>b.textContent.trim()==='Add window').click();true");
          await page.evaluate(`(() => {
            for (const [i, value] of ["02:00:5E:10:00:03", "18:00", "19:00"].entries()) {
              const el = document.querySelector('#accessDialog select[aria-label="Choose a device…"]').closest('section').querySelectorAll('select')[i];
              el.value = value;
              el.dispatchEvent(new Event('change'));
            }
            return true;
          })()`);
        } else await page.click(edit);
        await page.evaluate("[...document.querySelectorAll('#accessDialog button')].find(b=>b.textContent.trim()==='Save').click();true");
        await page.waitUntil(isOpen("confirmDialog"), "time window confirmation", 3000);
        const body = await page.evaluate<string>("document.getElementById('confirmBody').textContent");
        assert.match(body, enabled ? /18:00–19:00.*Enabled/ : /07:00–09:00.*Paused/);
        assert.match(body, /all enabled windows/i);
        assert.doesNotMatch(body, /cut off at all other times/);
        await page.click("#confirmCancel");
        assert.equal(d.router.cpe!.count("/api/timerule/timerule", "POST"), 0);
      } finally { await d.close(); }
    });
  }

  it("keeps the name and masked identity of an offline window owner in the editor and confirmation", async () => {
    const d = await world({ scenario: "security" });
    try {
      const rule = d.router.cpe!.router.timeRules.rules[0]!;
      const mac = "02:00:5E:10:00:27";
      rule.macs = [mac];
      rule.names = ["Workshop"];
      rule.StartTime = "7:00";
      await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Access control')).click();true");
      const button = '#accessDialog button[aria-label="Edit"]';
      await page.waitUntil(`document.querySelector(${literal(button)})`, "edit saved time rule");
      await page.click(button);
      const selected = await page.evaluate<string>(`document.querySelector('#accessDialog select[aria-label="Choose a device…"]').selectedOptions[0]?.textContent || ""`);
      assert.match(selected, /Workshop.*[*]/);
      assert.ok(await page.evaluate<boolean>("document.getElementById('accessDialog').textContent.includes('07:00–21:30')"));
      assert.ok(await page.evaluate<boolean>("[...document.querySelectorAll('#accessDialog select')].some(s=>s.value==='07:00')"));
      assert.ok(!selected.includes(mac));
      await page.evaluate("[...document.querySelectorAll('#accessDialog button')].find(b=>b.textContent.trim()==='Save').click();true");
      await page.waitUntil(isOpen("confirmDialog"), "device confirmation");
      assert.ok((await page.evaluate<string>("document.getElementById('confirmBody').textContent")).includes(selected));
      await page.click("#confirmCancel");
    } finally { await d.close(); }
  });

  it("masks selected device addresses in both lists without changing the address sent to the router", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      await page.waitUntil("[...document.querySelectorAll('#topologyCard button')].some(b=>b.textContent.includes('Access control'))", "access button");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Access control')).click();true");
      await page.waitUntil(isOpen("accessDialog"), "access panel");
      const inputs = "[...document.querySelectorAll('#accessDialog input[aria-label=\"MAC address\"]')]";
      const macs = () => page.evaluate<string[]>(inputs + ".map(m=>m.value||m.placeholder)");
      const select = (i: number) => page.evaluate<string>(`(() => {
        const select = ${inputs}[${i}].parentElement.querySelector('select');
        const mac = [...select.options].find(o => o.textContent.includes("tablet-upstairs")).value;
        select.value = mac; select.dispatchEvent(new Event('change', {bubbles:true})); return mac;
      })()`);
      const address = await select(0);
      assert.equal(await select(1), address);
      assert.ok(address);
      assert.ok((await macs()).every(m => m.includes("*") && !m.includes(address)), "both MACs are hidden");
      const eye = "#accessDialog button[aria-pressed][aria-label]";
      await page.click(eye);
      assert.deepEqual(await macs(), [address, address]);
      await page.evaluate(`${inputs}[1].focus();document.querySelector('${eye}').click();true`);
      assert.ok((await macs()).every(m => m.includes("*") && !m.includes(address)), "focused input is masked again");
      await page.evaluate(`${inputs}[0].parentElement.querySelector("button").click();true`);
      await page.waitUntil(isOpen("confirmDialog"), "add masked device");
      await page.click("#confirmOk");
      await until(() => d.router.cpe!.router.firewallList.rows.some(r => r.value === address), "original address");
    } finally { await d.close(); }
  });

  it("discards only superseded access drafts before saving, including a focused address after changing routers", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const { monitor, scheduler } = d.stack;
      await signIn(page, d);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Access control')).click();true");
      const button = "#accessDialog [data-policy=allow]";
      const editor = "document.querySelector('#accessDialog select[aria-label=\"Choose a device…\"]')";
      const inputs = "[...document.querySelectorAll('#accessDialog input[aria-label=\"MAC address\"]')]";
      await page.waitUntil(`document.querySelector('${button}')`, "firewall list");
      await page.click(button);
      await page.click('#accessDialog button[aria-label="Edit"]');
      await page.waitUntil(editor, "edit existing time window");
      await page.evaluate(`for (const el of ${inputs}) { el.value = '02:00:5E:21'; el.dispatchEvent(new Event('input')); } ${inputs}[1].focus(); true`);
      const rule = cpe.router.timeRules.rules[0]!;
      rule.EndTime = "22:30";
      rule.macs = ["02:00:5E:10:00:03"];
      rule.names = ["TV"];
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      const range = (time: string) => `[...document.querySelectorAll('#accessDialog li')].some(li=>li.textContent.includes('${time}'))`;
      await page.waitUntil(range("22:30"), "replaced rule arrived");
      assert.equal(await page.evaluate<boolean>("!!" + editor), false, "same id, changed devices");
      const picker = "document.querySelector('#accessDialog [data-apply=allow]')";
      assert.ok(await page.evaluate<boolean>("!!" + picker), "unrelated list is intact");
      cpe.router.firewallList.rows.push({ value: "02:00:5E:10:00:04", status: "1" });
      rule.EndTime = "22:45";
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      await page.waitUntil(range("22:45"), "replaced list arrived");
      assert.equal(await page.evaluate<boolean>("!!" + picker), false);
      assert.deepEqual(await page.evaluate<string[]>(inputs + ".map(m=>m.value)"), ["", "02:00:5E:21"]);
      await page.click(button);
      await page.evaluate(inputs + "[1].focus(); true");
      await scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: cpe.password, family: "huawei" });
      await monitor.identifyDevice();
      rule.EndTime = "23:00";
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      await page.waitUntil(range("23:00"), "new router arrived");
      assert.equal(await page.evaluate<boolean>("!!" + picker), false);
      assert.deepEqual(await page.evaluate<string[]>(inputs + ".map(m=>m.value)"), ["", ""]);
      assert.equal(cpe.count("/api/security/mac-filter", "POST") + cpe.count("/api/timerule/timerule", "POST"), 0);
    } finally { await d.close(); }
  });

  it("shows stored offline Wi-Fi whitelist choices, lets them be unchecked and keeps the original labels", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const list = cpe.router.macFilter.ssids[0]!;
      list.allow = [["02:00:5E:10:00:21", "Workshop"], ["02:00:5E:10:00:22", "Old tablet"]];
      await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Access control')).click();true");
      const choose = "[...document.querySelectorAll('#accessDialog button')].find(b=>b.textContent.trim()==='Whitelist')";
      await page.waitUntil(choose, "Wi-Fi whitelist");
      await page.evaluate(choose + ".click();true");
      const pick = (name: string) => `[...document.querySelectorAll('#accessDialog label')].find(l=>l.textContent.includes('${name}'))?.querySelector('input')`;
      assert.equal(await page.evaluate<boolean>(pick("Workshop") + "?.checked"), true);
      assert.equal(await page.evaluate<boolean>(pick("Old tablet") + "?.checked"), true);
      await page.evaluate(pick("Old tablet") + ".click();true");
      await page.click("#accessDialog [data-apply=wifi]");
      await page.waitUntil(isOpen("confirmDialog"), "whitelist choices");
      await page.click("#confirmOk");
      await until(() => cpe.router.macFilter.status === "1", "whitelist saved");
      assert.deepEqual(cpe.router.macFilter.ssids[0]?.allow, [["02:00:5E:10:00:21", "Workshop"]]);
    } finally { await d.close(); }
  });

  it("lists everyone in a shared time rule and identifies everyone before deleting the whole rule", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const rule = cpe.router.timeRules.rules[0]!;
      rule.macs.push("02:00:5E:10:00:03");
      rule.names.push("TV");
      await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Access control')).click();true");
      const section = "[...document.querySelectorAll('#accessDialog section')].find(s=>s.querySelector('h4')?.textContent.includes('Internet time'))";
      await page.waitUntil(section + "?.textContent.includes('21:30')", "shared rule arrived");
      const text = await page.evaluate<string>(section + ".textContent");
      assert.match(text, /multiple devices/i);
      assert.match(text, /living-room-tv/);
      assert.match(text, /phone-wifi7/);
      assert.equal(await page.evaluate<number>(section + ".querySelectorAll('button[aria-label=Edit], input[role=switch]').length"), 0);
      await page.evaluate(section + ".querySelector('button[aria-label=Delete]').click(); true");
      await page.waitUntil(isOpen("confirmDialog"), "delete shared schedule");
      const confirmation = await page.evaluate<string>("document.querySelector('#confirmDialog').textContent");
      assert.match(confirmation, /living-room-tv/);
      assert.match(confirmation, /phone-wifi7/);
      await page.click("#confirmCancel");
      assert.equal(cpe.count("/api/timerule/timerule", "POST"), 0);
      assert.equal(await sidewaysOverflow(page), 0);
    } finally { await d.close(); }
  });

  it("keeps typed addresses in their original list across a redraw", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      await page.waitUntil("[...document.querySelectorAll('#topologyCard button')].some(b=>b.textContent.includes('Access control'))", "access button");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Access control')).click();true");
      await page.waitUntil(isOpen("accessDialog"), "access panel");
      const inputs = "[...document.querySelectorAll('#accessDialog input[aria-label=\"MAC address\"]')]";
      const result = await page.evaluate<string[]>(`(() => {
        const [internet, wifi] = ${inputs};
        wifi.focus();
        wifi.value = "02:00:5E:21";
        wifi.dispatchEvent(new Event('input'));
        internet.parentElement.querySelector("select").dispatchEvent(new Event("change"));
        return [String(document.activeElement === ${inputs}[1]), ...${inputs}.map(m => m.value)];
      })()`);
      assert.deepEqual(result, ["true", "", "02:00:5E:21"]);
    } finally { await d.close(); }
  });

  it("confirms the edited address, clears stale device names and keeps bare addresses private", async () => {
    const d = await world({ scenario: "security" });
    try {
      const mac = "02:00:5E:21:00:35";
      const legacy = "02:00:5E:21:00:36";
      const list = () => d.router.cpe!.router.macFilter.ssids[0]!.deny;
      list().push([legacy, legacy]);
      await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      await page.waitUntil("[...document.querySelectorAll('#topologyCard button')].some(b=>b.textContent.includes('Access control'))", "access button");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Access control')).click();true");
      await page.waitUntil(isOpen("accessDialog"), "access panel");
      const inputs = "[...document.querySelectorAll('#accessDialog input[aria-label=\"MAC address\"]')]";
      const eye = "#accessDialog button[aria-pressed][aria-label]";
      await page.click(eye);
      for (const index of [0, 1]) {
        const name = await page.evaluate<string>(`(() => {
          const select = ${inputs}[${index}].parentElement.querySelector("select");
          select.value = [...select.options].find(o => o.textContent.includes("tablet-upstairs")).value;
          select.dispatchEvent(new Event("change", { bubbles:true }));
          const input = ${inputs}[${index}];
          input.value = "${mac}"; input.dispatchEvent(new Event("input"));
          const box = input.parentElement;
          box.querySelector("button").click();
          return box.querySelectorAll("input")[1].value;
        })()`);
        assert.equal(name, "");
        await page.waitUntil(isOpen("confirmDialog"), "confirm edited target");
        const title = await page.evaluate<string>("document.getElementById('confirmDialog').textContent");
        assert.ok(title.includes(mac) && !title.includes("tablet-upstairs"));
        await page.click(index ? "#confirmOk" : "#confirmCancel");
        await page.waitUntil("!" + isOpen("confirmDialog"), "confirmation closed");
      }
      await until(() => list().some(([address]) => address === mac), "manual Wi-Fi entry");
      assert.deepEqual(list().find(([address]) => address === mac), [mac, ""]);
      await page.waitUntil(`document.getElementById('accessDialog').textContent.includes('${mac}')`, "new entry visible");
      await page.click(eye);
      const masked = await page.evaluate<string>("document.getElementById('accessDialog').textContent");
      assert.ok(!masked.includes(mac) && !masked.includes(legacy));
    } finally { await d.close(); }
  });

  it("controls internet access separately for wired and wireless devices, with a second decision for the firewall switch", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const row = (name: string) => "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes(" + literal(name) + "))";
      const clickRow = async (name: string) => page.evaluate(row(name) + ".lastElementChild.querySelector('button').click(); true");
      const confirm = async (text: RegExp) => {
        await page.waitUntil(isOpen("confirmDialog"), "a confirmation");
        assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), text);
        await page.click("#confirmOk");
        await page.waitUntil("!" + isOpen("confirmDialog"), "confirmation closed");
      };
      const panel = "#accessDialog [data-section=firewall]";
      await page.waitUntil(row("studio-mac") + "?.lastElementChild.textContent.includes('Block internet')", "wired internet control", 4000);
      assert.equal(await page.evaluate<boolean>(row("nas-ds923") + ".lastElementChild.querySelector('button').disabled"), true);
      await clickRow("studio-mac");
      await confirm(/not in effect/i);
      await until(() => cpe.router.firewallList.rows.length === 1, "one firewall entry");
      assert.equal(cpe.router.firewall.macFilter, 0, "editing a list never flips the switch");
      await page.waitUntil("document.querySelector('#toasts').textContent.includes('not in effect')", "saved but still off");
      await page.waitUntil(row("studio-mac") + "?.textContent.includes('List inactive')", "entry visible");
      const inactive = await page.evaluate<string>(row("studio-mac") + ".textContent");
      assert.match(inactive, /On the deny list/i);
      assert.doesNotMatch(inactive, /Restricted by the firewall list/);
      assert.doesNotMatch(await page.evaluate<string>("document.querySelector('#toasts').textContent"), /15 s/);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Access control')).click(); true");
      await page.waitUntil("document.querySelector('" + panel + "')?.textContent.includes('studio-mac')", "firewall list");
      const note = d.stack.monitor.getCachedAccessControl()?.firewallNotes?.[0];
      assert.ok(note);
      d.stack.monitor.patchCachedAccessControl({ firewallHistory: [], firewallNotes: [{ ...note, name: "Study tablet", actor: "Example author" }] });
      await page.waitUntil("document.querySelector('" + panel + "')?.textContent.includes('Study tablet') && document.querySelector('" + panel + "')?.textContent.includes('Example author')", "original local note after history rolled over", 2500);
      const content = await page.evaluate<string>("document.getElementById('accessDialog').textContent");
      assert.ok(content.indexOf("Block internet") < content.indexOf("Wi-Fi access list"), content);
      await page.click(panel + " [data-enable=macFilterSwitch]");
      await confirm(/firewall/i);
      await until(() => cpe.router.firewall.macFilter === 1, "enforcement on");
      await page.waitUntil(row("studio-mac") + ".textContent.includes('Internet blocked')", "firewall badge");
      await closeDialogs(page);
      await clickRow("studio-mac");
      await confirm(/restore/i);
      await until(() => cpe.router.firewallList.rows.length === 0, "restored");
      await page.waitUntil(row("studio-mac") + ".lastElementChild.textContent.includes('Block internet')", "restored list in the console");
      await clickRow("tablet-upstairs");
      await confirm(/reconnect/i);
      await until(() => cpe.router.firewallList.rows.length === 1, "wireless firewall entry");
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 3);
      assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 0);
      await page.viewport(PHONE);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Access control')).click(); true");
      await page.waitUntil("document.querySelector('" + panel + " details') !== null", "local access history");
      await page.click(panel + " details summary");
      assert.match(await page.evaluate<string>("document.querySelector('" + panel + " details').textContent"), /studio-mac/);
      assert.equal(await sidewaysOverflow(page), 0);
      await page.click(panel + " [data-policy=allow]");
      await page.click(panel + " [data-apply=allow]");
      await confirm(/only|unlisted/i);
      await until(() => cpe.router.firewallList.policy === "1", "allow mode");
      await page.waitUntil("document.querySelector('" + panel + " [data-policy=allow]')?.getAttribute('aria-pressed') === 'true'", "allow-list read-back in the drawer");
      await closeDialogs(page);
      await page.waitUntil(row("studio-mac") + ".lastElementChild.querySelector('button') !== null", "can edit one device in allow mode");
      await clickRow("studio-mac");
      await page.waitUntil(isOpen("confirmDialog"), "editing a wired device");
      assert.equal(await page.evaluate<number>("document.querySelector('#confirmCheckRow').offsetHeight"), 0);
      await confirm(/allow list/i);
      await until(() => cpe.count("/api/security/mac-filter", "POST") === 5, "one allow-list edit");
      assert.equal(cpe.router.firewallList.policy, "1");
    } finally { await d.close(); }
  });

  for (const locale of ["zh-CN", "en"] as const) {
    it(`explains which Wi-Fi restriction remains on a firewall-only change in ${locale}`, async () => {
      const d = await world({ scenario: "security" });
      try {
        const cpe = d.router.cpe;
        assert.ok(cpe);
        cpe.router.firewall.macFilter = 1;
        cpe.router.firewallList.rows = [{ value: "02:00:5E:10:00:05", status: "1" }];
        await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
        await signIn(page, d, PHONE);
        if (locale === "zh-CN") {
          await page.evaluate('localStorage.setItem("fengsui.locale","zh-CN");true');
          await page.goto(`${d.baseUrl}/`);
        }
        const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('smart-plug'))";
        const open = async () => {
          await page.waitUntil(row + "?.lastElementChild.querySelector('button')", "device button", 5000);
          await page.evaluate(row + ".lastElementChild.querySelector('button').click();true");
          await page.waitUntil(isOpen("confirmDialog"), "firewall confirmation");
          const text = await page.evaluate<string>("document.querySelector('#confirmDialog').innerText");
          assert.doesNotMatch(text, /仍可连接 Wi-Fi|Restore internet for/i);
          assert.match(text, locale === "zh-CN" ? /Wi-Fi 名单仍会拦截/ : /Wi-Fi list still blocks/i);
          assert.equal(await sidewaysOverflow(page), 0);
          return text;
        };
        assert.match(await open(), locale === "zh-CN" ? /不勾选/ : /unchecked/i);
        await page.click("#confirmOk");
        await page.waitUntil(row + ".lastElementChild.querySelector('button').textContent.includes(" + literal(locale === "zh-CN" ? "断外网" : "Block internet") + ")", "firewall cleared");
        assert.doesNotMatch(await open(), /不勾选|unchecked/i);
        await page.click("#confirmCancel");
        assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 0);
      } finally { await d.close(); }
    });
  }

  it("offers a second Wi-Fi block only on request, labels both causes and lets either one stand", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      cpe.router.firewall.macFilter = 1;
      await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('tablet-upstairs'))";
      const open = async () => {
        await page.waitUntil(row + "?.lastElementChild.querySelector('button')", "device button", 5000);
        await page.evaluate(row + ".lastElementChild.querySelector('button').click(); true");
        await page.waitUntil(isOpen("confirmDialog"), "one confirmation");
        assert.ok(await page.evaluate<boolean>("document.querySelector('#confirmCheckRow').offsetHeight > 0"));
        assert.equal(await page.evaluate<boolean>("document.querySelector('#confirmCheckInput').checked"), false);
        return page.evaluate<string>("document.querySelector('#confirmDialog').textContent");
      };
      assert.match(await open(), /also block Wi-Fi.*|also prevent.*Wi-Fi/i);
      await page.click("#confirmCheckInput");
      await page.click("#confirmCancel");
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 0);
      assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 0);
      assert.match(await open(), /Mesh/);
      await page.click("#confirmCheckInput");
      await page.click("#confirmOk");
      await page.waitUntil(row + ".textContent.includes('Wi-Fi blocked')", "both lists are shown", 5000);
      assert.match(await page.evaluate<string>(row + ".textContent"), /Internet blocked by firewall/);
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 1);
      assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 1);
      assert.match(await open(), /also restore Wi-Fi/i);
      await page.click("#confirmOk");
      await page.waitUntil("!" + row + ".textContent.includes('Internet blocked by firewall')", "only Wi-Fi remains");
      assert.match(await page.evaluate<string>(row + ".textContent"), /Wi-Fi blocked/);
      assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 1);
      assert.equal(await sidewaysOverflow(page), 0);
    } finally { await d.close(); }
  });

  it("keeps a firewall list another window replaced while the owner was confirming a mode switch", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      cpe.router.firewallList.policy = "1";
      cpe.router.firewallList.rows = ["02:00:5E:10:00:01", "02:00:5E:10:00:03"].map(value => ({ value, status: "1" }));
      await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Access control')).click(); true");
      const button = "#accessDialog [data-section=firewall] [data-policy=deny]";
      await page.waitUntil(`document.querySelector('${button}')`, "change to deny list");
      await page.click(button);
      await page.waitUntil(isOpen("confirmDialog"), "replace the list");
      cpe.router.firewallList.policy = "2";
      cpe.router.firewallList.rows = [{ value: "02:00:5E:10:00:04", status: "1" }];
      await page.click("#confirmOk");
      await page.waitUntil("document.querySelector('.toast-item') !== null", "confirmation result", 5000);
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 0);
      assert.equal(cpe.router.firewallList.rows.length, 1);
    } finally { await d.close(); }
  });

  for (const [action, path] of Object.entries({
    firewall: "/api/control/firewall-device-access", dual: "/api/control/wifi-access",
    access: "/api/access-control/refresh", topology: "/api/topology/refresh",
    native: "/api/control/time-rule", lan: "/api/lan-settings/refresh", security: "/api/control/security",
  })) {
    it(`ignores a delayed ${action} reply after a replacement router has supplied its own devices`, async () => {
      const d = await world({ scenario: "security" });
      try {
        const cpe = d.router.cpe!;
        cpe.router.firewall.macFilter = 1;
        const { monitor, scheduler } = d.stack;
        await monitor.refreshAccessControl({ ignoreCooldown: true });
        await signIn(page, d);
        const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('tablet-upstairs'))";
        await page.waitUntil(row + "?.lastElementChild.querySelector('button')", "first device list", 5000);
        await page.evaluate(`(() => {
          const send = window.fetch;
          window.fetch = async (...request) => {
            const res = await send(...request);
            if (new URL(res.url).pathname === ${literal(path)}) {
              window.fetch = send;
              await new Promise(resolve => { window.releaseReply = resolve; });
            }
            return res;
          };
          return true;
        })()`);
        const press = async (id: string, label: string) => {
          const button = `[...document.querySelectorAll('#${id} button')].find(b => b.textContent.trim() === '${label}')`;
          await page.waitUntil(button, label);
          await page.evaluate(button + ".click(); true");
        };
        if (action === "topology") await press("topologyCard", "Refresh");
        else if (action === "lan") await page.click("#topologyCard [data-action=reserve-ip]");
        else if (action === "security") {
          await page.click('[data-action="open-controls"]');
          const input = "[...document.querySelectorAll('#controlsDialog label')].find(l => l.textContent.trim().startsWith('UPnP'))?.querySelector('input')";
          await page.waitUntil(`${input} && !${input}.disabled`, "UPnP available");
          await page.evaluate(input + ".click(); true");
        } else if (action === "access" || action === "native") {
          await press("topologyCard", "Access control");
          await page.waitUntil(isOpen("accessDialog"), "access panel");
          if (action === "access") await press("accessDialog", "Refresh");
          else {
            await page.click("#accessDialog [data-action=open-schedules]");
            await page.waitUntil("document.querySelector('#scheduleDialog [data-schedule=device]')", "schedule device");
            await page.evaluate(`(() => {
              for (const [field, value] of [["device", "02:00:5E:10:00:03"], ["kind", "bedtime"]]) {
                const el = document.querySelector('#scheduleDialog [data-schedule=' + field + ']');
                el.value = value;
                el.dispatchEvent(new Event('change', { bubbles: true }));
              }
              return true;
            })()`);
            await page.click("#scheduleDialog [data-schedule=save]");
          }
        } else await page.evaluate(row + ".lastElementChild.querySelector('button').click(); true");
        if (["firewall", "dual", "native", "security"].includes(action)) {
          await page.waitUntil(isOpen("confirmDialog"), "action confirmation");
          if (action === "dual") await page.click("#confirmCheckInput");
          await page.click("#confirmOk");
        }
        await page.waitUntil("typeof window.releaseReply === 'function'", "first reply held");
        await scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: cpe.password, family: "huawei" });
        await page.waitUntil("!(" + row + ")", "old devices gone");
        await monitor.identifyDevice();
        await monitor.refreshTelemetry();
        await monitor.refreshAccessControl({ ignoreCooldown: true });
        await monitor.refreshTopology({ ignoreCooldown: true });
        await page.waitUntil(row + "?.lastElementChild.querySelector('button')", "replacement device list");
        await page.evaluate("window.releaseReply(); true");
        await sleep(250);
        assert.ok(await page.evaluate<boolean>("!!" + row + "?.lastElementChild.querySelector('button')"), "keeps current devices and actions");
        if (action === "lan") assert.ok(!await page.evaluate<boolean>("document.getElementById('lanDialog')?.open === true"));
        else assert.match(await page.evaluate<string>("[...document.querySelectorAll('.toast-item')].map(n => n.textContent).join(' ')"), /router changed/i);
        assert.equal(await page.evaluate("document.querySelector('.toast-item[data-tone=success]') === null"), true);
        assert.deepEqual(page.exceptions, []);
      } finally { await closeDialogs(page); await d.close(); }
    });
  }

  it("retires the old client rows on a router change before the new client list arrives", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe!;
      const { scheduler, monitor } = d.stack;
      await signIn(page, d);
      const rows = "document.querySelectorAll('#topologyCard tbody tr').length";
      await page.waitUntil(rows + "> 1", "visible devices before switching");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Access control')).click(); true");
      await page.waitUntil(isOpen("accessDialog"), "access panel");
      await page.click("#accessDialog [data-action=open-schedules]");
      const picker = "document.querySelector('#scheduleDialog [data-schedule=device]')";
      await page.waitUntil(picker + "?.options.length > 1", "devices available before switching");
      // A tab returning from the background can have a snapshot of the old
      // router in flight even as it sees the new router's events.
      await page.evaluate(`(() => {
        const send = window.fetch;
        window.fetch = async (...request) => {
          const res = await send(...request);
          if (new URL(res.url).pathname === '/api/topology') {
            window.fetch = send;
            await new Promise(resolve => { window.releaseOld = resolve; });
          }
          return res;
        };
        const clock = Date.now;
        Date.now = () => clock() - 3_600_000;
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        Date.now = clock;
        delete document.hidden;
        document.dispatchEvent(new Event('visibilitychange'));
        return true;
      })()`);
      await page.waitUntil("typeof window.releaseOld === 'function'", "old snapshot held");
      await scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: cpe.password, family: "huawei" });
      await page.waitUntil(rows + "===0", "previous devices retired", 2500);
      await page.evaluate("window.releaseOld(); true");
      await sleep(350);
      assert.equal(await page.evaluate<number>(rows), 0);
      await page.waitUntil("!" + picker, "previous schedule targets retired", 2000);
      await monitor.identifyDevice();
      await monitor.refreshTelemetry();
      const access = await monitor.refreshAccessControl({ ignoreCooldown: true });
      assert.ok(access?.routerRevision);
      await sleep(150);
      assert.equal(await page.evaluate<number>(rows), 0);
      const topology = await monitor.refreshTopology({ ignoreCooldown: true });
      assert.equal(topology?.routerRevision, access.routerRevision);
      await page.waitUntil(rows + ">1", "current devices");
      assert.deepEqual(page.exceptions, []);
    } finally { await d.close(); }
  });

  it("does not enable the replacement router's firewall list after confirming on the previous router", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const { scheduler, monitor } = d.stack;
      await signIn(page, d);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Access control')).click(); true");
      const button = "#accessDialog [data-section=firewall] [data-enable=macFilterSwitch]";
      await page.waitUntil(`document.querySelector('${button}')`, "dormant firewall list");
      await page.click(button);
      await page.waitUntil(isOpen("confirmDialog"), "firewall switch");
      await scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: cpe.password, family: "huawei" });
      await monitor.identifyDevice();
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      await page.click("#confirmOk");
      await page.waitUntil("document.querySelector('.toast-item') !== null", "switch result", 5000);
      assert.equal(cpe.count("/api/security/firewall-switch", "POST"), 0);
      assert.equal(cpe.router.firewall.macFilter, 0);
      assert.match(await page.evaluate<string>("document.querySelector('.toast-item').textContent"), /router.*changed/i);
    } finally { await d.close(); }
  });

  it("says Wi-Fi was not sent if the firewall write fails or cannot be verified", async () => {
    for (const stale of [false, true]) {
      const d = await world({ scenario: "security" });
      try {
        const cpe = d.router.cpe;
        assert.ok(cpe);
        cpe.router.firewall.macFilter = 1;
        await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
        await signIn(page, d);
        if (!stale) {
          await page.click('[data-action="toggle-locale"]');
          await page.waitUntil("document.documentElement.lang === 'zh-CN'", "Chinese notices");
        }
        const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('tablet-upstairs'))";
        await page.waitUntil(row + "?.lastElementChild.querySelector('button')", "device action", 5000);
        await page.evaluate(row + ".lastElementChild.querySelector('button').click(); true");
        await page.waitUntil(isOpen("confirmDialog"), "combined block");
        await page.click("#confirmCheckInput");
        if (stale) cpe.router.firewallList.rows.push({ value: "02:00:5E:10:00:04", status: "1" });
        else {
          const previous = cpe.router.firewallList;
          Object.defineProperty(cpe.router, "firewallList", { get: () => previous, set: () => { /* Ignore the write. */ } });
        }
        await page.click("#confirmOk");
        await page.waitUntil("document.querySelector('#toasts').textContent.includes('Wi-Fi')", "first-list result");
        const message = await page.evaluate<string>("document.querySelector('#toasts').textContent");
        assert.equal(cpe.count("/api/security/mac-filter", "POST"), stale ? 0 : 1);
        assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 0);
        assert.match(message, stale ? /firewall.*Wi-Fi.*not sent.*changed/i : /防火墙.*未.*Wi-Fi/);
      } finally { await d.close(); }
    }
  });

  it("stops a combined block between lists after a switch to an identical router", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      cpe.router.firewall.macFilter = 1;
      const { monitor, controls, scheduler } = d.stack;
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      const first = controls.setFirewallMacFilter.bind(controls);
      let switched = false;
      controls.setFirewallMacFilter = async (...args) => {
        const result = await first(...args);
        await scheduler.applyConnection({ url: "http://192.168.8.2", username: "admin", password: cpe.password, family: "huawei" });
        await monitor.identifyDevice();
        await monitor.refreshAccessControl({ ignoreCooldown: true });
        switched = true;
        return result;
      };
      await signIn(page, d, PHONE);
      const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('tablet-upstairs'))";
      await page.waitUntil(row + "?.lastElementChild.querySelector('button')", "device action", 5000);
      await page.evaluate(row + ".lastElementChild.querySelector('button').click(); true");
      await page.waitUntil(isOpen("confirmDialog"), "combined block");
      await page.click("#confirmCheckInput");
      await page.click("#confirmOk");
      await until(() => switched, "connection changed after firewall write");
      await page.waitUntil("document.querySelector('#toasts').textContent.includes('Firewall list updated')", "partial result", 5000);
      assert.match(await page.evaluate<string>("document.querySelector('#toasts').textContent"), /router changed.*Wi-Fi.*not sent/i);
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 1);
      assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 0);
    } finally { await d.close(); }
  });

  it("edits two allow lists in place and tells the owner when Wi-Fi changed during confirmation", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const target = "02:00:5E:10:00:03";
      cpe.router.firewall.macFilter = 1;
      cpe.router.firewallList.policy = "1";
      cpe.router.firewallList.rows = ["02:00:5E:10:00:01", target].map(value => ({ value, status: "1" }));
      cpe.router.macFilter.status = "1";
      cpe.router.macFilter.ssids[0]!.allow = [[target, "TV"], ["02:00:5E:10:00:04", "Phone"]];
      await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d);
      const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('living-room-tv'))";
      const chooseBoth = async () => {
        await page.waitUntil(row + "?.lastElementChild.querySelector('button')", "a device action", 5000);
        await page.evaluate(row + ".lastElementChild.querySelector('button').click(); true");
        await page.waitUntil(isOpen("confirmDialog"), "edit two lists");
        const text = await page.evaluate<string>("document.querySelector('#confirmDialog').textContent");
        assert.match(text, /firewall allow list/i);
        assert.match(text, /Wi-Fi allow list/i);
        await page.click("#confirmCheckInput");
      };
      await chooseBoth();
      await page.click("#confirmOk");
      await page.waitUntil(row + ".textContent.includes('Wi-Fi blocked')", "blocked");
      assert.equal(cpe.router.firewallList.rows.length, 1);
      assert.equal(cpe.isWifiBlocked(target), true);
      assert.equal(cpe.router.macFilter.status, "1");
      assert.equal(cpe.router.firewallList.policy, "1");
      await chooseBoth();
      await page.click("#confirmOk");
      await page.waitUntil("!" + row + ".textContent.includes('Wi-Fi blocked')", "restored");
      assert.equal(cpe.isWifiBlocked(target), false);
      assert.equal(cpe.router.firewallList.rows.length, 2);
      await chooseBoth();
      cpe.router.macFilter.status = "2";
      await page.click("#confirmOk");
      await page.waitUntil("document.querySelector('#toasts').textContent.includes('Firewall list updated')", "partial result");
      assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 2);
      assert.equal(cpe.router.firewallList.rows.length, 1);
    } finally { await d.close(); }
  });

  it("aborts a Wi-Fi-only block when the confirmed allow list becomes inactive", async () => {
    const d = await world({});
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      cpe.router.macFilter.status = "1";
      cpe.router.macFilter.enable = "1";
      cpe.router.macFilter.ssids[0]!.allow = [["02:00:5E:10:00:03", "TV"], ["02:00:5E:10:00:04", "Phone"]];
      await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d);
      const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('living-room-tv'))";
      await page.waitUntil(row + "?.lastElementChild.querySelector('button')", "a Wi-Fi action");
      await page.evaluate(row + ".lastElementChild.querySelector('button').click(); true");
      await page.waitUntil(isOpen("confirmDialog"), "the allow list confirmation");
      assert.match(await page.evaluate<string>("document.querySelector('#confirmDialog').textContent"), /allow list/i);
      cpe.router.macFilter.enable = "0";
      await page.click("#confirmOk");
      await page.waitUntil("document.querySelector('#toasts').textContent.length > 0", "the result");
      assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 0);
      assert.equal(cpe.router.macFilter.enable, "0");
    } finally { await d.close(); }
  });

  it("tells wired devices, Wi-Fi devices and devices on a Mesh node's Wi-Fi apart for the Wi-Fi list", async () => {
    const d = live();
    await signIn(page, d);
    const row = (name: string): string => `[...document.querySelectorAll('#topologyCard tbody tr')].find((tr) => tr.textContent.includes(${literal(name)}))`;
    await page.waitUntil(`Boolean(${row("tablet-upstairs")}) && ${row("tablet-upstairs")}.querySelector('button') !== null`, "the device list with its actions");
    // A wired device's action cell says why there is no button; a Wi-Fi device behind the Mesh node keeps its button
    const wired = await page.evaluate<{ text: string; buttons: number }>(`(() => { const cell = ${row("studio-mac")}.lastElementChild; return { text: cell.textContent, buttons: cell.querySelectorAll('button').length }; })()`);
    assert.match(wired.text, /Wired: the Wi-Fi list can't block it/);
    assert.equal(wired.buttons, 0);
    assert.equal(await page.evaluate<string>(`${row("tablet-upstairs")}.lastElementChild.textContent.trim()`), "Block");

    // The Mesh device's Block asks with the caveat, and a cancel sends nothing
    const writes = (): number => (d.router.cpe?.stats.writes ?? []).length;
    const before = writes();
    await page.evaluate(`${row("tablet-upstairs")}.lastElementChild.querySelector('button').click(); true`);
    await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
    assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /on a Mesh node's Wi-Fi\. Whether this list reaches it has not been checked yet/);
    await page.click("#confirmCancel");
    await page.waitUntil(`!${isOpen("confirmDialog")}`, "the confirmation to close");

    await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find((b) => b.textContent.includes('Access control')).click(); true");
    await page.waitUntil("document.getElementById('accessDialog').open && document.querySelector('#accessDialog select') !== null", "the access control panel");
    // The picker lists Wi-Fi devices only, the Mesh one marked
    const options = await page.evaluate<string[]>("[...document.querySelector('#accessDialog select').options].map((o) => o.textContent)");
    assert.ok(options.some(o => /^tablet-upstairs · #\d+ · 02:00:5E:\*\*:\*\*:\*\* \(via a Mesh node\)$/.test(o)), options.join(" | "));
    assert.ok(options.some(o => /^living-room-tv · #\d+ · 02:00:5E:\*\*:\*\*:\*\*$/.test(o)), options.join(" | "));
    for (const name of ["studio-mac", "nas-ds923", "mesh-node"]) assert.ok(!options.some((o) => o.startsWith(name)), `${name} is wired: ${options.join(" | ")}`);
    assert.ok(!options.some((o) => o.startsWith("smart-plug")), "already on the list");

    // A typed MAC of a wired device is not added: the hint says where to go instead
    const mac = "document.querySelector('#accessDialog input[aria-label=\"MAC address\"]')";
    const addButton = "[...document.querySelectorAll('#accessDialog button')].find((b) => b.textContent.trim() === 'Add')";
    await page.evaluate(`(() => { const input = ${mac}; input.value = '02-00-5e-10-00-02'; input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const hint = "document.querySelector('#accessDialog [data-list-note=\"wired\"][role=status]')";
    await page.waitUntil(`${hint} !== null && !${hint}.hidden`, "the wired-device hint");
    assert.match(await page.evaluate<string>(`${hint}.textContent`), /“studio-mac · #\d+ · 02:00:5E:\*\*:\*\*:\*\*” is wired, so the Wi-Fi list cannot keep it out\. .*Security → MAC address filter/);
    assert.equal(await page.evaluate<boolean>(`${addButton}.disabled`), true);
    // A Wi-Fi device's MAC clears it again
    await page.evaluate(`(() => { const input = ${mac}; input.value = '02:00:5E:10:00:03'; input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await page.waitUntil(`document.querySelector('#accessDialog [role=status]').hidden`, "the hint to go");
    assert.equal(await page.evaluate<boolean>(`${addButton}.disabled`), false);
    await closeDialogs(page);
    assert.equal(writes(), before, "nothing reached the router");

    // The firewall's own MAC switch says what it is and where its list lives
    await page.click('[data-action="open-controls"]');
    await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
    const fw = "[...document.querySelectorAll('#controlsDialog label')].find((label) => label.textContent.trim().startsWith('Firewall MAC filter'))";
    await page.waitUntil(`Boolean(${fw})`, "the firewall MAC switch");
    assert.match(await page.evaluate<string>(`${fw}.textContent`), /wired and wireless devices may reach the internet.*Security → MAC address filter/);
    await closeDialogs(page);
  });

  it("gives the small buttons and the term help a finger-sized hit area on a touch screen only", async () => {
    await signIn(page, live(), PHONE);
    // The element a press lands on at the given offset from a target's centre, as the target or not
    const reach = (selector: string, dy: number) =>
      page.evaluate<boolean>(`(() => {
        const el = [...document.querySelectorAll('${selector}')].find((e) => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().top > 60);
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        const box = el.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2 + ${dy});
        return Boolean(hit && (hit === el || el.contains(hit)));
      })()`);
    await page.waitUntil("document.querySelectorAll('.fs-help').length > 0 && document.querySelectorAll('main .btn-xs').length > 0", "the small controls");
    try {
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      for (const dy of [-20, 20]) assert.equal(await reach("main .btn-xs", dy), true, `a small button answers ${dy}px from its centre`);
      for (const dy of [-12, 12]) assert.equal(await reach(".fs-help", dy), true, `the term help answers ${dy}px from its centre`);
    } finally {
      await page.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    }
    assert.equal(await reach(".fs-help", 12), false, "with a mouse the help keeps its own size");
  });

  it("sets no text on the dashboard smaller than 11px (the badge counters aside)", async () => {
    await signIn(page, live());
    await page.waitUntil("document.querySelectorAll('#rfCard .fs-gauge').length >= 3 && document.querySelectorAll('#chartsCard .fs-axis').length > 0", "the gauges and the chart");
    const small = await page.evaluate<string[]>(`[...document.querySelectorAll('body *')]
      .filter((el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && el.getClientRects().length > 0 && !el.closest('.badge'))
      .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 11)
      .map((el) => el.className + ' ' + getComputedStyle(el).fontSize + ' ' + el.textContent.trim().slice(0, 20))`);
    assert.deepEqual(small, []);
  });

  it("sets card titles in a Latin serif before the Song faces, without SimSun or a faux bold", async () => {
    await signIn(page, live());
    const title = await page.evaluate<{ family: string; synthesis: string }>(
      "(() => { const s = getComputedStyle(document.querySelector('.fs-card-title')); return { family: s.fontFamily, synthesis: s.fontSynthesisWeight }; })()"
    );
    const faces = title.family.split(",").map((f) => f.trim().replace(/"/g, ""));
    assert.ok(faces.indexOf("Georgia") >= 0 && faces.indexOf("Georgia") < faces.indexOf("Songti SC"), title.family);
    assert.ok(!faces.includes("SimSun"), title.family);
    assert.equal(title.synthesis, "none");
  });

  it("draws a text field's edge at 3:1 or more against the card on every palette", async () => {
    await signIn(page, live());
    const low: string[] = [];
    for (const [id, meta] of Object.entries(THEME_META) as Array<[ThemeId, (typeof THEME_META)[ThemeId]]>) {
      if (meta.scheme === null) continue;
      const ratio = await page.evaluate<number>(`(() => {
        const root = document.documentElement;
        const was = { theme: root.dataset.theme, scheme: root.dataset.scheme };
        root.dataset.theme = ${JSON.stringify(id)};
        root.dataset.scheme = ${JSON.stringify(meta.scheme)};
        const card = document.createElement('div');
        card.className = 'fs-card';
        const field = document.createElement('label');
        field.className = 'field-soft';
        const probe = document.createElement('span');
        probe.style.color = 'var(--field-edge)';
        field.append(probe);
        card.append(field);
        document.body.append(card);
        const g = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        const paint = (...layers) => { g.clearRect(0, 0, 1, 1); for (const fill of layers) { g.fillStyle = fill; g.fillRect(0, 0, 1, 1); } return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3); };
        const lum = ([r, gg, b]) => { const f = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(gg) + 0.0722 * f(b); };
        const pageBg = getComputedStyle(root).getPropertyValue('--page-bg').trim() || getComputedStyle(document.body).backgroundColor;
        const surface = getComputedStyle(card).backgroundColor;
        const under = lum(paint(pageBg, surface));
        const edge = lum(paint(pageBg, surface, getComputedStyle(probe).color));
        card.remove();
        for (const [k, v] of Object.entries(was)) { if (v === undefined) delete root.dataset[k]; else root.dataset[k] = v; }
        return Math.round(((Math.max(edge, under) + 0.05) / (Math.min(edge, under) + 0.05)) * 100) / 100;
      })()`);
      if (ratio < 3) low.push(`${id} ${ratio}:1`);
    }
    assert.deepEqual(low, []);
    assert.match(await page.evaluate<string>("getComputedStyle(document.querySelector('.field-soft')).boxShadow"), /inset/);
  });

  it("switches the theme without a transition when the reader asks for reduced motion", async () => {
    await signIn(page, live());
    const during = "(() => { const root = document.documentElement; root.classList.add('theme-transition'); const t = getComputedStyle(document.querySelector('.fs-card')).transitionDuration; root.classList.remove('theme-transition'); return t; })()";
    assert.match(await page.evaluate<string>(during), /0\.32s/, "the theme fades with motion allowed");
    try {
      await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      assert.deepEqual((await page.evaluate<string>(during)).split(", ").filter((d) => d !== "0s"), []);
    } finally {
      await page.send("Emulation.setEmulatedMedia", { features: [] });
    }
  });

  it("says a missing temperature sensor the same way as the other firmware gaps, with the detail on hover", async () => {
    await signIn(page, live());
    await page.waitUntil("document.getElementById('healthCard').textContent.includes('Temperature')", "the status card");
    const rows = await page.evaluate<Record<string, { text: string; title: string }>>(
      "Object.fromEntries([...document.querySelectorAll('#healthCard .fs-kv')].map((r) => { const v = r.lastElementChild.querySelector('[title]') ?? r.lastElementChild; return [r.firstElementChild.textContent.trim(), { text: r.lastElementChild.textContent.trim(), title: v.getAttribute('title') ?? '' }]; }))"
    );
    const temperature = rows["Temperature"];
    const conntrack = Object.entries(rows).find(([label]) => label.startsWith("Connections"))?.[1];
    assert.ok(temperature && conntrack, Object.keys(rows).join(", "));
    assert.equal(temperature.text, conntrack.text);
    assert.match(temperature.title, /temperature sensor/);
  });

  it("gives each signal gauge its own scale and its reading in words for a screen reader", async () => {
    await signIn(page, live());
    await page.waitUntil("document.querySelectorAll('#rfCard [role=meter]').length >= 3", "the signal gauges");
    const meters = await page.evaluate<Array<Record<string, string | null>>>(
      "[...document.querySelectorAll('#rfCard [role=meter]')].map((m) => Object.fromEntries(['aria-label', 'aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext'].map((a) => [a, m.getAttribute(a)])))"
    );
    const rsrp = meters.find((m) => m["aria-label"] === "RSRP");
    assert.ok(rsrp, JSON.stringify(meters));
    assert.ok(Number(rsrp["aria-valuemin"]) < 0 && Number(rsrp["aria-valuemax"]) < 0, "RSRP has a dBm scale, not 0 to 100");
    for (const m of meters) {
      assert.ok(m["aria-valuemin"] !== null && m["aria-valuemax"] !== null, JSON.stringify(m));
      if (m["aria-valuenow"] !== null) assert.match(m["aria-valuetext"] ?? "", /^-?[\d.]+ dBm?, \S/, JSON.stringify(m));
    }
  });

  it("puts the four top cards in one row from 1280px, and keeps both tables inside their cards", async () => {
    const problems: string[] = [];
    for (const viewport of [DESKTOP, { width: 1440, height: 900, scale: 1, mobile: false }] as Viewport[]) {
      await signIn(page, live(), viewport);
      await page.waitUntil("document.querySelectorAll('#neighborsCard tbody tr').length > 0 && document.querySelectorAll('#topologyCard tbody tr').length > 0", "both tables");
      problems.push(
        ...(await page.evaluate<string[]>(`(() => {
          const out = [];
          const top = (id) => Math.round(document.getElementById(id).getBoundingClientRect().top);
          if (new Set(['operatorCard', 'caCard', 'identityCard', 'networkCard'].map(top)).size !== 1) out.push('${viewport.width}: the top cards take more than one row');
          for (const id of ['neighborsCard', 'topologyCard']) {
            const box = document.querySelector('#' + id + ' .overflow-x-auto');
            if (box.scrollWidth > box.clientWidth + 1) out.push('${viewport.width}: ' + id + ' scrolls sideways (' + box.scrollWidth + ' > ' + box.clientWidth + ')');
          }
          return out;
        })()`))
      );
    }
    await page.viewport(DESKTOP);
    assert.deepEqual(problems, []);
  });

  it("blurs only the header, not each of the cards, so a phone scrolls without compositing a dozen blurs", async () => {
    await signIn(page, live());
    const blurred = await page.evaluate<string[]>("[...document.querySelectorAll('.fs-card')].filter((el) => getComputedStyle(el).backdropFilter !== 'none').map((el) => el.id)");
    assert.deepEqual(blurred, []);
    assert.match(await page.evaluate<string>("getComputedStyle(document.querySelector('.fs-header')).backdropFilter"), /blur/);
  });

  it("brings Language up in the appearance dialog on a phone, where the header has no language switch", async () => {
    const order = "(() => { const box = document.querySelector('#appearanceDialog .modal-box'); return [...box.children].filter((el) => el.querySelector('h4')).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map((el) => el.querySelector('h4').textContent.trim()); })()";
    for (const [viewport, first] of [[PHONE, "Language"], [DESKTOP, "Theme"]] as Array<[Viewport, string]>) {
      await signIn(page, live(), viewport);
      await page.click('[data-action="open-appearance"]');
      await page.waitUntil(isOpen("appearanceDialog"), "the appearance dialog");
      const sections = await page.evaluate<string[]>(order);
      assert.ok(sections[0]?.startsWith(first), `${viewport.width}px: ${sections.join(" | ")}`);
      await page.evaluate("document.getElementById('appearanceDialog').close(); true");
    }
    await page.viewport(DESKTOP);
  });

  it("asks before a router write: a cancel leaves the router alone, a confirmation writes", async () => {
    const d = live();
    await signIn(page, d);
    await page.click('[data-action="open-controls"]');
    const upnp = "[...document.querySelectorAll('#controlsDialog label')].find((label) => label.textContent.trim().startsWith('UPnP'))?.querySelector('input')";
    await page.waitUntil(`${upnp} && !${upnp}.disabled`, "the UPnP switch");
    const wasOn = await page.evaluate<boolean>(`${upnp}.checked`);
    // What reached the router (the strict model logs every write, decrypted)
    const upnpWrites = (): string[] => (d.router.cpe?.stats.writes ?? []).filter((write) => write.path === "/api/security/upnp").map((write) => write.body);
    const before = upnpWrites().length;

    await page.evaluate(`${upnp}.click(); true`);
    await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
    // Its button says what it does to which switch, not a bare On or Off
    assert.equal(await page.evaluate<string>("document.getElementById('confirmOk').textContent.trim()"), `Turn ${wasOn ? "off" : "on"} UPnP`);
    await page.click("#confirmCancel");
    await page.waitUntil(`!${isOpen("confirmDialog")}`, "the confirmation to close");
    assert.equal(await page.evaluate<boolean>(`${upnp}.checked`), wasOn, "the switch went back");
    await sleep(300);
    assert.equal(upnpWrites().length, before, "nothing reached the router");

    await page.evaluate(`${upnp}.click(); true`);
    await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
    await page.click("#confirmOk");
    await until(() => upnpWrites().length === before + 1, "the write at the router");
    assert.match(upnpWrites().at(-1) ?? "", new RegExp(`<UpnpStatus>${wasOn ? 0 : 1}</UpnpStatus>`));
    // The audit entry follows once the control session has ended
    const audited = () => d.stack.audit.list(500).find((e) => e.action === "set_security_switches");
    await until(() => audited() !== undefined, "the audit entry");
    assert.deepEqual([audited()?.outcome, audited()?.channel], ["applied", "web"]);
    // The write's notice shows in the drawer, the dialog on top: on the page it would sit under the drawer, inert
    await page.waitUntil("document.querySelector('#controlsDialog > .fs-toasts .toast-item') !== null", "the write's notice in the drawer");
    assert.equal(await page.evaluate<number>("document.getElementById('toasts').querySelectorAll('.toast-item').length"), 0);
    // It can be closed by hand
    await page.evaluate("document.querySelector('#controlsDialog > .fs-toasts .toast-close').click(); true");
    await page.waitUntil("document.querySelector('#controlsDialog > .fs-toasts .toast-item') === null", "the notice to close");
    // The drawer then shows what the router reports again (this model answers the same either way)
    await page.waitUntil(`!${upnp}.disabled`, "the switch to settle");
    await closeDialogs(page);
  });

  it("offers the H168-383 the cellular settings checked on it in person, and no other", async () => {
    const d = live();
    await signIn(page, d);
    await page.click('[data-action="open-controls"]');
    await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
    const rows = `[...document.querySelectorAll('#controlsDialog [data-section="cellular"] [data-cellular]')].map((el) => el.dataset.cellular)`;
    await page.waitUntil(`document.querySelector('#controlsDialog [data-section="cellular"][data-loaded="1"] [data-cellular="roaming"]') !== null`, "the cellular settings, once they are read");
    // Roaming, the network mode, the operator and clearing the counters (VERIFIED_FEATURES); USSD is switched off on it
    assert.deepEqual(await page.evaluate<string[]>(rows), ["networkMode", "operatorSelect", "roaming", "trafficReset"]);
    // Read from the router, not drawn empty: the mode it is in now
    const section = await page.evaluate<string>(`document.querySelector('#controlsDialog [data-section="cellular"]').textContent`);
    assert.match(section, /Now: /);
    assert.doesNotMatch(section, /have not been read yet/);

    // The antenna mode the router reports is the pressed one, not only the coloured one
    assert.equal(await page.evaluate<number>(`document.querySelectorAll('#controlsDialog button[aria-pressed="true"]').length`), 1);

    const roamingWrites = (): number => (d.router.cpe?.stats.writes ?? []).filter((write) => write.path === "/api/dialup/connection").length;
    const before = roamingWrites();
    // The row's text toggles the switch (a hidden button comes first in the row), and the switch takes no other tap meanwhile
    await page.click('[data-cellular="roaming"] > span > span');
    await page.waitUntil(isOpen("confirmDialog"), "the roaming confirmation");
    assert.equal(await page.evaluate<boolean>(`document.querySelector('[data-cellular="roaming"] input[type="checkbox"]').disabled`), true);
    // A verified write: its confirmation does not call it unchecked
    assert.doesNotMatch(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /never checked on a real router/);
    await page.click("#confirmOk");
    await until(() => roamingWrites() === before + 1, "the roaming write at the router");
    const audited = () => d.stack.audit.list(500).find((e) => e.action === "set_roaming");
    await until(() => audited() !== undefined, "the audit entry");
    assert.deepEqual([audited()?.outcome, audited()?.channel], ["applied", "web"]);
    assert.deepEqual(page.exceptions, []);
    await closeDialogs(page);
  });

  it("says what self-healing will do, before a lock and in the drawer, and shows the window a lock opens on the dashboard, with a way to undo it", async () => {
    const d = live();
    await signIn(page, d);
    await page.click('[data-action="open-controls"]');
    const drawer = "document.getElementById('controlsDialog').textContent";
    await page.waitUntil(`${drawer}.includes('Lock rollback') && ${drawer}.includes('after 10 min')`, "the self-healing section");
    assert.match(await page.evaluate<string>(drawer), /Redials after 3 min down; 0\/4 in 24 h/);

    // The lock confirmation says the lock would be rolled back; a cancel writes nothing
    const lockWrites = (): number => (d.router.cpe?.stats.writes ?? []).filter((write) => write.path === "/api/net/net-mode" || write.path === "/api/net/lock-freq").length;
    const before = lockWrites();
    await page.evaluate("[...document.querySelectorAll('#controlsDialog button')].find((b) => b.textContent.trim() === 'Lock the selected bands').click(); true");
    await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
    assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /Lock rollback is on[\s\S]*HTTPS/);
    await page.click("#confirmCancel");
    await sleep(300);
    assert.equal(lockWrites(), before, "a cancel writes nothing");

    // A lock opens the window, shown at once; the unlock closes it
    const post = (route: string, body: string): string =>
      `fetch(${JSON.stringify(route)}, { method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/json' }, body: ${JSON.stringify(body)} }).then((res) => res.status)`;
    assert.equal(await page.evaluate<number>(post("/api/control/band-lock", '{"lteBands":[3],"confirm":true}')), 200);
    await page.waitUntil(`/If still offline by|Online since/.test(${drawer})`, "the lock window in the drawer");
    // The dashboard says it too, with the time left, once the drawer is closed
    await closeDialogs(page);
    const watch = "document.querySelector('#progressArea [data-progress=lock-watch]')";
    await page.waitUntil(`/tries to undo the lock \\(in \\d\\d:\\d\\d:\\d\\d\\)|the lock is kept \\(in /.test(${watch}?.textContent ?? '')`, "the lock window on the dashboard");
    // Taken off from there, after a confirmation
    await page.evaluate(`${watch}.querySelector('[data-action=unlock-now]').click(); true`);
    await page.waitUntil(isOpen("confirmDialog"), "the unlock confirmation");
    await page.click("#confirmOk");
    await until(() => d.stack.stateStore.getState().lockState.mode === "unlocked", "the unlock");
    await page.waitUntil(`${watch} === null`, "the window closed again");
    await page.click('[data-action="open-controls"]');
    await page.waitUntil(`${drawer}.includes('after 10 min')`, "the drawer's window closed again");
    assert.deepEqual(page.exceptions, []);
    await closeDialogs(page);
  });

  it("closes every dialog, the token it just showed included, when the session ends elsewhere", async () => {
    await signIn(page, live());
    await openSettings(page, "Tokens & AI");
    const name = "[...document.querySelectorAll('#settingsDialog input')].find((input) => input.getAttribute('aria-label') === 'Name (who uses it)')";
    await page.evaluate(`${name}.value = 'UI test'; true`);
    await page.clickText("#settingsDialog button", "Create token");
    await page.waitUntil("document.querySelector('#settingsDialog code')?.textContent?.startsWith('fsk_')", "the new token on screen");
    // Signed out in another tab: the next request finds no session
    await page.evaluate("fetch('/api/auth/logout', { method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/json' }, body: '{}' }).then((res) => res.status)");
    await page.waitUntil(visible("loginView"), "the sign-in page", 30_000);
    assert.equal(await page.evaluate<number>("document.querySelectorAll('dialog[open]').length"), 0);
  });

  it("pauses the connection under Settings → Router and resumes it from the banner", async () => {
    const d = live();
    await signIn(page, d);
    await openSettings(page, "Router");
    const pauseButton = '[data-role="pause"] [data-action="pause"]';
    await page.waitUntil(`Boolean(document.querySelector(${literal(pauseButton)}))`, "the pause control");
    const selectState = await page.evaluate<{ options: string[]; value: string }>(
      `(() => { const el = document.querySelector(${literal('[data-field="pause-minutes"]')}); return { options: [...el.options].map((o) => o.value), value: el.value }; })()`
    );
    assert.deepEqual(selectState, { options: ["15", "30", "60", "120"], value: "30" });
    // The password field says that a test and a save each log in once; with attempts to spare the test button is a plain one
    assert.match(await page.evaluate<string>("document.querySelector('#settingsDialog [data-role=attempt-note]')?.textContent ?? ''"), /Testing and saving each log in to the router once/);
    assert.equal(await page.evaluate<boolean>("[...document.querySelectorAll('#settingsDialog button')].find((b) => b.textContent.trim() === 'Test connection')?.classList.contains('btn-warning') ?? null"), false);

    // The connection form is marked: a status update must switch the pause control in place, not rebuild the form under the owner's hands
    await page.evaluate(`document.querySelector(${literal('#settingsDialog [data-field="brand"]')}).dataset.kept = "yes"; true`);
    await page.click(pauseButton);
    await until(() => d.stack.scheduler.getStatus().pause.active, "the daemon to pause");
    const resumeInSettings = '[data-role="pause"] [data-action="resume"]';
    await page.waitUntil(`Boolean(document.querySelector(${literal(resumeInSettings)}))`, "the pause control to switch to paused");
    assert.equal(await page.evaluate<string>(`document.querySelector(${literal('#settingsDialog [data-field="brand"]')})?.dataset.kept ?? ""`), "yes", "the form is the one that was there");

    await closeDialogs(page);
    const resumeBanner = '#bannerArea [data-action="resume-connection"]';
    await page.waitUntil(`Boolean(document.querySelector(${literal(resumeBanner)}))`, "the pause banner");
    assert.match(await page.evaluate<string>(`document.getElementById(${literal("sessionPill")})?.textContent ?? ""`), /Paused/);
    // Nothing is read while paused: the dashboard says its readings are old, on a phone too
    await page.waitUntil(`document.getElementById('dashboardView').dataset.freshness === 'stale' && ${visible("staleNote")}`, "the readings marked as old");
    // The banner's title is announced from a region that was there before it, and the banner itself is no live region
    assert.equal(await page.evaluate<string>("document.getElementById('bannerLive').textContent"), "The connection to the router is paused");
    assert.equal(await page.evaluate<number>("document.querySelectorAll('#bannerArea [role]').length"), 0);

    await page.click(resumeBanner);
    await until(() => !d.stack.scheduler.getStatus().pause.active, "the daemon to resume");
    await page.waitUntil(`!document.querySelector(${literal(resumeBanner)})`, "the pause banner to go");
    await page.waitUntil(`document.getElementById('dashboardView').dataset.freshness === 'live' && !${visible("staleNote")}`, "the readings live again", 30_000);
    assert.deepEqual(page.exceptions, []);
  });

  it("turns the controls off while the connection is paused, says why, and resumes it from the drawer", async () => {
    const d = live();
    await signIn(page, d);
    await openSettings(page, "Router");
    const pauseButton = '[data-role="pause"] [data-action="pause"]';
    await page.waitUntil(`Boolean(document.querySelector(${literal(pauseButton)}))`, "the pause control");
    await page.click(pauseButton);
    await until(() => d.stack.scheduler.getStatus().pause.active, "the daemon to pause");
    await closeDialogs(page);
    await page.waitUntil(`Boolean(document.querySelector('#bannerArea [data-action="resume-connection"]'))`, "the pause banner");

    await page.click('[data-action="open-controls"]');
    await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
    const notice = "document.querySelector('#controlsDialog [data-block=paused]')";
    await page.waitUntil(`${notice} !== null`, "the paused notice");
    assert.match(await page.evaluate<string>(`${notice}.textContent`), /nothing here can be sent until it resumes/);
    const upnp = "[...document.querySelectorAll('#controlsDialog label')].find((label) => label.textContent.trim().startsWith('UPnP'))?.querySelector('input')";
    assert.equal(await page.evaluate<boolean>(`${upnp}.disabled`), true, "a write the daemon would refuse is not offered");
    assert.equal(await page.evaluate<boolean>("[...document.querySelectorAll('#controlsDialog button')].find((b) => b.textContent.includes('Reboot router'))?.disabled ?? null"), true);
    const resume = `${notice}.querySelector('[data-action="resume-connection"]')`;
    assert.equal(await page.evaluate<boolean>(`${resume}.disabled`), false, "the way out stays on");

    await page.evaluate(`${resume}.click(); true`);
    await until(() => !d.stack.scheduler.getStatus().pause.active, "the daemon to resume");
    await page.waitUntil(`document.querySelector('#controlsDialog [data-block]') === null && ${upnp} && !${upnp}.disabled`, "the controls on again");
    assert.deepEqual(page.exceptions, []);
    await closeDialogs(page);
  });

  it("takes a token it just showed off the page when the settings close, not only off the screen", async () => {
    await signIn(page, live());
    await openSettings(page, "Tokens & AI");
    const name = "[...document.querySelectorAll('#settingsDialog input')].find((input) => input.getAttribute('aria-label') === 'Name (who uses it)')";
    await page.evaluate(`${name}.value = 'UI test, closed'; true`);
    await page.clickText("#settingsDialog button", "Create token");
    await page.waitUntil("document.querySelector('#settingsDialog code')?.textContent?.startsWith('fsk_')", "the new token on screen");
    const token = await page.evaluate<string>("document.querySelector('#settingsDialog code').textContent");
    await closeDialogs(page);
    // The close event comes a task later; the token must then be gone from the page, not just hidden
    await page.waitUntil(`!document.body.textContent.includes(${JSON.stringify(token)})`, "the token gone from the page", 3000);
  });

  it("does not draw the closed settings over the ones opened again before the close was handled", async () => {
    await signIn(page, live());
    await openSettings(page, "Sign-in");
    // The close event comes up to a frame after close(). The settings are held until it has, so what is on
    // screen then is the loading box; this listener runs right after the console's own
    const onScreen = await page.evaluate<string>(`new Promise((resolve) => {
      const dialog = document.getElementById('settingsDialog');
      const send = window.fetch;
      const closed = new Promise((done) => dialog.addEventListener('close', () => {
        resolve(dialog.open + ' ' + (dialog.querySelector('nav') ? 'tabs' : dialog.querySelector('[data-loading]') ? 'loading' : 'empty'));
        window.fetch = send;
        done();
      }, { once: true }));
      window.fetch = (...request) => closed.then(() => send(...request));
      dialog.close();
      document.querySelector('[data-action="open-settings"]').click();
    })`);
    assert.equal(onScreen, "true loading");
    await page.waitUntil("document.querySelector('#settingsDialog nav button[aria-current=\"true\"]')?.getAttribute('aria-label') === 'Router'", "the settings loaded");
    await closeDialogs(page);
  });

  it("asks before the settings close on a token shown once or a password being typed, and keeps them on a no", async () => {
    await signIn(page, live());
    await openSettings(page, "Tokens & AI");
    const name = "[...document.querySelectorAll('#settingsDialog input')].find((input) => input.getAttribute('aria-label') === 'Name (who uses it)')";
    await page.evaluate(`${name}.value = 'UI test, kept'; true`);
    await page.clickText("#settingsDialog button", "Create token");
    await page.waitUntil("document.querySelector('#settingsDialog code')?.textContent?.startsWith('fsk_')", "the new token on screen");
    // The close button asks first: the token is never shown again
    await page.click('#settingsDialog button[aria-label="Close"]');
    await page.waitUntil(isOpen("confirmDialog"), "the question before closing");
    assert.match(await page.evaluate<string>("document.getElementById('confirmBody').textContent"), /never shown again/);
    await page.click("#confirmCancel");
    await page.waitUntil(`!${isOpen("confirmDialog")}`, "the question answered");
    assert.equal(await page.evaluate<boolean>(`${isOpen("settingsDialog")} && document.querySelector('#settingsDialog code')?.textContent?.startsWith('fsk_') === true`), true, "the token is still there");
    // Once its copy is confirmed the dialog closes without a word, from outside it too
    await page.clickText("#settingsDialog button", "I have copied it");
    await page.waitUntil("!document.querySelector('#settingsDialog code')", "the token taken off");
    await page.click("#settingsDialog .modal-backdrop button");
    await page.waitUntil(`!${isOpen("settingsDialog")}`, "the settings closed");
    assert.equal(await page.evaluate<boolean>(isOpen("confirmDialog")), false);
    // Escape asks about a password being typed; discarding it clears the form
    await openSettings(page, "Sign-in");
    await page.waitUntil("document.querySelector('[data-signin=\"row-open\"]') !== null", "the ways to sign in");
    await page.click('#settingsDialog [data-signin="row-password"] > summary');
    await page.evaluate(`(() => { const box = document.querySelector('#settingsDialog input[autocomplete="current-password"]'); box.value = 'typed'; box.dispatchEvent(new Event('input')); box.focus(); return true; })()`);
    for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.waitUntil(isOpen("confirmDialog"), "the question on Escape");
    assert.equal(await page.evaluate<boolean>(isOpen("settingsDialog")), true, "the settings wait for the answer");
    await page.click("#confirmOk");
    await page.waitUntil(`!${isOpen("settingsDialog")}`, "the settings closed on the answer");
    await openSettings(page, "Sign-in");
    assert.equal(await page.evaluate<string>(`document.querySelector('#settingsDialog input[autocomplete="current-password"]').value`), "");
    await closeDialogs(page);
  });

  it("lists every way to sign in as a row with its state, and keeps an opened one open through a change", async () => {
    const d = live();
    d.stack.settings.setGithubProvider({ clientId: "Iv23liDEMOCONSOLE001", clientSecret: "x".repeat(40) });
    d.stack.settings.linkIdentity("github", "1001", "@octo-owner");
    d.stack.settings.setOidcProvider({ name: "Cloudflare", issuer: "https://id.example.com/app", clientId: "client-1", clientSecret: "y".repeat(40) });
    await signIn(page, d, PHONE);
    await openSettings(page, "Sign-in");
    await page.waitUntil("document.querySelector('[data-signin=\"row-open\"]') !== null", "the ways to sign in");
    const rows = (): Promise<Array<[string, string, boolean]>> =>
      page.evaluate(`[...document.querySelectorAll('#settingsDialog .fs-row')].map((row) => [row.dataset.signin, row.querySelector('.fs-row-state').textContent, row.open])`);
    assert.deepEqual(await rows(), [
      ["row-password", "on", false],
      ["row-github", "1 linked", false],
      ["row-oidc", "no account yet", false],
      ["row-access", "not set up", false],
      ["row-open", "off", false],
    ]);
    assert.match(await page.evaluate<string>("document.querySelector('[data-signin=\"row-github\"] summary').textContent"), /@octo-owner/, "who signs in through it is on the row");
    // Opened from the keyboard, as a button is
    await page.evaluate("document.querySelector('[data-signin=\"row-open\"] > summary').focus(); true");
    for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : "" });
    await page.waitUntil("document.querySelector('[data-signin=\"row-open\"]').open === true", "the row opened");
    await page.clickText('[data-signin="row-open"] button', "Save networks");
    await page.waitUntil("document.querySelector('[data-signin=\"row-open\"]')?.open === true && !document.querySelector('[data-signin=\"row-open\"] button').disabled", "the row still open after the change");
    assert.equal(await page.evaluate<boolean>("document.querySelector('[data-signin=\"row-github\"]').open"), false);
    const overflow = "(() => { const box = document.querySelector('#settingsDialog .modal-box') ?? document.querySelector('#settingsDialog'); return box.scrollWidth - box.clientWidth; })()";
    for (const name of ["password", "github", "oidc", "access"]) await page.evaluate(`document.querySelector('[data-signin="row-${name}"] > summary').click(); true`);
    assert.ok((await page.evaluate<number>(overflow)) <= 1, "no sideways scrolling on a phone with every row open");
    await closeDialogs(page);
    d.stack.settings.unlinkIdentity(d.stack.settings.signIn.identities[0]?.id ?? "");
    d.stack.settings.setGithubProvider(null);
    d.stack.settings.setOidcProvider(null);
  });

  it("keeps what was typed when a sign-in setup is not saved, and says why under the form", async () => {
    const d = live();
    await signIn(page, d);
    await openSettings(page, "Sign-in");
    const at = (name: string): string => `document.querySelector(${literal(`#settingsDialog [data-signin="${name}"]`)})`;
    const type = (name: string, value: string): string => `(() => { const box = ${at(name)}; box.value = ${literal(value)}; box.dispatchEvent(new Event('input')); return true; })()`;
    await page.waitUntil(`${at("oidc-save")} !== null`, "the sign-in panel");

    // Another sign-in service, with an issuer that is no HTTPS address: refused before anything is asked of it
    const typed = { "oidc-name": "Authentik", "oidc-issuer": "http://id.example.com", "oidc-clientId": "fengsui-console", "oidc-clientSecret": "a secret typed once" };
    for (const [name, value] of Object.entries(typed)) await page.evaluate(type(name, value));
    await page.evaluate(`${at("oidc-save")}.click(); true`);
    await page.waitUntil(`${at("oidc-error")} !== null`, "the reason under the form");
    assert.match(await page.evaluate<string>(`${at("oidc-error")}.textContent`), /Wrong Issuer/);
    for (const [name, value] of Object.entries(typed)) assert.equal(await page.evaluate<string>(`${at(name)}.value`), value, name);
    assert.equal(d.stack.settings.signIn.oidc, null, "nothing was saved");

    // GitHub by hand is folded away under the one click; a save that is refused leaves it open, as typed
    assert.equal(await page.evaluate<boolean>(`${at("github-auto")} !== null && ${at("github-manual")}.open === false`), true);
    await page.evaluate(`${at("github-manual")}.querySelector('summary').click(); true`);
    await page.waitUntil(`${at("github-manual")}.open === true`, "the by-hand form");
    await page.evaluate(type("github-client-id", "x"));
    await page.evaluate(type("github-client-secret", "a client secret typed once"));
    await page.evaluate(`${at("github-save")}.click(); true`);
    await page.waitUntil(`${at("github-error")} !== null`, "the reason under the GitHub form");
    assert.match(await page.evaluate<string>(`${at("github-error")}.textContent`), /Wrong Client ID/);
    assert.equal(await page.evaluate<boolean>(`${at("github-manual")}.open`), true);
    assert.deepEqual(await page.evaluate<string[]>(`[${at("github-client-id")}.value, ${at("github-client-secret")}.value]`), ["x", "a client secret typed once"]);
    // What was typed for the other service is still there too
    assert.equal(await page.evaluate<string>(`${at("oidc-issuer")}.value`), "http://id.example.com");
    assert.equal(d.stack.settings.signIn.github, null, "nothing was saved");
    await closeDialogs(page);
  });

  it("creates a token with its permissions, edits them, and sets the agents' switch and a self-healing window", async () => {
    const d = live();
    await signIn(page, d);
    await openSettings(page, "Tokens & AI");
    const name = "[...document.querySelectorAll('#settingsDialog input')].find((input) => input.getAttribute('aria-label') === 'Name (who uses it)')";
    await page.evaluate(`${name}.value = 'Dashboard'; true`);
    // Untick reading SMS: a dashboard reads the router only
    await page.evaluate("document.querySelector('#settingsDialog [data-new-token] input[data-permission=\"sms-read\"]').click(); true");
    await page.clickText("#settingsDialog button", "Create token");
    await page.waitUntil("document.querySelector('#settingsDialog code')?.textContent?.startsWith('fsk_')", "the new token on screen");
    const row = "[...document.querySelectorAll('#settingsDialog li')].find((li) => li.textContent.includes('Dashboard'))";
    await page.waitUntil(`${row}?.textContent.includes('Data only')`, "its badge");
    assert.deepEqual(d.stack.settings.listTokens().find((t) => t.name === "Dashboard")?.permissions, []);

    await page.evaluate(`[...${row}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Permissions').click(); true`);
    await page.waitUntil(`${row}?.querySelector('[data-editing] input[data-permission="control"]') !== null`, "the editor");
    await page.evaluate(`${row}.querySelector('[data-editing] input[data-permission="control"]').click(); [...${row}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save').click(); true`);
    await page.waitUntil(`${row}?.textContent.includes('Router') && !${row}?.querySelector('[data-editing]')`, "the new badge");
    assert.deepEqual(d.stack.settings.listTokens().find((t) => t.name === "Dashboard")?.permissions, ["control"]);

    // The agents' master switch, then a window typed on the General tab
    const pick = (key: string, value: string): string =>
      `(() => { const s = document.querySelector(${literal(`#settingsDialog select[data-setting="${key}"]`)}); s.value = ${literal(value)}; s.dispatchEvent(new Event('change')); return true; })()`;
    // Letting agents change the router is asked about first, by what it allows
    await page.evaluate(pick("agentWrites", "0"));
    await page.waitUntil(isOpen("confirmDialog"), "the agents' writes confirmation");
    assert.equal(await page.evaluate<string>("document.getElementById('confirmOk').textContent.trim()"), "Allow router changes");
    await page.click("#confirmOk");
    await page.waitUntil(`document.querySelector('#settingsDialog select[data-setting="agentWrites"]')?.value === '0' && !document.querySelector('#settingsDialog select[data-setting="agentWrites"]').disabled`, "the switch saved");
    assert.equal(d.stack.settings.behaviourOverrides.agentWrites, true);
    await openSettings(page, "General");
    await page.evaluate(`(() => { const box = document.querySelector('#settingsDialog input[data-setting="lockRollbackAfterMin"]'); box.value = '15'; box.dispatchEvent(new Event('change')); return true; })()`);
    await page.waitUntil(`document.querySelector('#settingsDialog input[data-setting="lockRollbackAfterMin"]')?.value === '15' && document.querySelector('#settingsDialog')?.textContent.includes('Follow .env again')`, "the window saved");
    assert.equal(d.stack.settings.behaviourOverrides.lockRollbackAfterMin, 15);
    assert.equal(d.stack.selfHeal?.lockRollbackAfterMs, 15 * 60_000, "the running watchdog follows at once");
    // A shorter trash clears what is older: a "no" keeps the days and the messages
    const days = await page.evaluate<string>(`document.querySelector('#settingsDialog input[data-setting="smsTrashDays"]').value`);
    await page.evaluate(`(() => { const box = document.querySelector('#settingsDialog input[data-setting="smsTrashDays"]'); box.value = '1'; box.dispatchEvent(new Event('change')); return true; })()`);
    await page.waitUntil(isOpen("confirmDialog"), "the shorter trash confirmation");
    assert.match(await page.evaluate<string>("document.getElementById('confirmBody').textContent"), /deleted for good at once/);
    await page.click("#confirmCancel");
    await page.waitUntil(`document.querySelector('#settingsDialog input[data-setting="smsTrashDays"]')?.value === ${literal(days)}`, "the days shown again");
    assert.equal(d.stack.settings.behaviourOverrides.smsTrashDays, undefined);
    await closeDialogs(page);
  });

  it("opens the year in review on a phone, inspects an hour, hides identities on reopen and deletes only after confirmation", async () => {
    const d = live();
    await signIn(page, d, PHONE);
    const { journal, policy } = d.stack.timeseries;
    const at = Date.now(), time = new Date(at);
    const previous = journal.snapshot(at);
    const period = { first: at, last: at, date: calendarDate(time),
      traffic: { bytes: 33554432, down: 31457280, up: 2097152, measuredMs: 300000, resets: 0, dl: track(undefined, 14000000, at) },
      signal: { lte: track(undefined, -92, at), modeMs: { LTE: 5000 } } };
    journal.restore({ usageHour: [{ ...period, epochMs: hourStart(time), hour: time.getHours() }],
      usageDay: [{ ...period, epochMs: dayStart(time), hour: 0, clients: [{ mac: "02:00:5E:10:00:01", name: "Example printer", first: at, last: at, onlineMs: 15000, medium: "wired" }],
        devices: { peak: 2, at, samples: 1, sum: 2 },
        cells: { combinations: [{ key: "B1@300#211", samples: 2, ms: 5000 }], neighbors: [], switches: 1 } }] }, policy, at);
    const click = (key: string) => page.click(`#yearDialog [data-year="${key}"]`);
    const open = async () => {
      await page.click('[data-action="open-year"]');
      await page.waitUntil(`${isOpen("yearDialog")} && !!document.querySelector('#yearDialog [data-year="create"]:enabled')`, "year archive ready");
    };
    const body = () => page.evaluate<string>("document.getElementById('yearDialog').innerText");
    try {
      await page.send("Emulation.setTimezoneOverride", { timezoneId: time.getTimezoneOffset() === -840 ? "Pacific/Honolulu" : "Pacific/Kiritimati" });
      await open();
      assert.match(await body(), /year in review/i);
      await click("create");
      await page.waitUntil(isOpen("confirmDialog"), "new annual snapshot prompt");
      await page.click("#confirmOk");
      await page.waitUntil(`!!document.querySelector('#yearDialog [data-year="usage"]')`, "review generated");
      const archive = d.stack.core.reports!;
      const end = archive.get(archive.list()[0]!.id)!.through;
      assert.ok((await body()).includes(`${end.slice(0, 4)}-01-01 to ${end}`), "use the report's local dates for both ends");
      assert.match(await body(), /32\.00 MiB/);
      assert.equal(await sidewaysOverflow(page), 0);
      for (const part of ["usage", "radio", "devices", "activity"]) {
        await click(part);
        assert.equal(await sidewaysOverflow(page), 0, part);
        assert.doesNotMatch(await page.evaluate<string>("document.getElementById('yearDialog').textContent"), /Example printer|B1@300/);
        if (part === "usage") {
          assert.ok(await page.evaluate<boolean>(`!!document.querySelector('[data-year="hours"]')`));
          assert.match(await body(), /30\.00 MiB/);
          const stamp = `${period.date} ${String(time.getHours()).padStart(2, "0")}:00 (UTC`;
          assert.equal((await body()).split(stamp).length - 1, 2, "both summaries use the daemon's hour even in another zone");
          assert.ok((await page.evaluate<string>("document.querySelector('[data-year=hours] tbody th').title")).startsWith(stamp));
        }
      }
      await click("devices");
      assert.match(await body(), /only identified devices/i);
      await click("reveal");
      assert.match(await body(), /Example printer/);
      assert.match(await body(), /B1@300#211/);
      await closeDialogs(page);
      await open();
      await page.waitUntil(`!!document.querySelector('#yearDialog [data-year="devices"]')`, "stored report");
      await click("devices");
      assert.doesNotMatch(await body(), /Example printer|B1@300/);
      await click("delete");
      await page.waitUntil(isOpen("confirmDialog"), "delete confirmation");
      await page.click("#confirmCancel");
      assert.equal(d.stack.core.reports?.list().length, 1);
      await click("delete");
      await page.waitUntil(isOpen("confirmDialog"), "second confirmation");
      await page.click("#confirmOk");
      await page.waitUntil(`!!document.querySelector('[data-year="empty"]')`, "report removed");
      assert.equal(d.stack.core.reports?.list().length, 0);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await page.send("Emulation.setTimezoneOverride", { timezoneId: "" });
      journal.restore(previous, policy, Date.now());
      await closeDialogs(page);
    }
  });

  it("validates custom history durations alongside the estimate while editing", async () => {
    const d = live();
    await signIn(page, d);
    await openSettings(page, "History");
    await page.click('[data-history-preset="custom"]');
    const box = `document.querySelector('[data-history-duration="fineHours"]')`;
    const type = (n: number) => page.evaluate(`(() => { const el=${box}; el.value="${n}"; el.dispatchEvent(new Event('input')); })()`);
    await type(25);
    assert.ok(await page.evaluate<boolean>(`document.querySelector('[data-history="save"]').disabled`));
    assert.match(await page.evaluate<string>(`document.getElementById(${box}.getAttribute('aria-describedby')).innerText`), /3 to 24/);
    await type(20);
    assert.equal(await page.evaluate<string | null>(`${box}.getAttribute("aria-invalid")`), null);
    assert.match(await page.evaluate<string>("document.querySelector('#settingsDialog').innerText"), /cannot recover detail/);
    await page.click('[data-history="save"]');
    await until(() => d.stack.timeseries.policy.fineHours === 20, "custom history saved");
    await closeDialogs(page);
  });

  for (const range of ["custom", "brush", "reconnect"] as const) {
    it(`drops an erased signal series from the ${range} view even while periodic refresh is suspended`, async () => {
      const d = await world();
      try {
        const { timeseries, monitor } = d.stack;
        const now = Date.now();
        for (let i = 12; i >= 2; i--) {
          timeseries.push({ tsMs: now - i * 60_000, downloadBps: 1e6, uploadBps: 0, lteRsrpDbm: -89,
            lteSinrDb: 20, nrRsrpDbm: -73, nrSinrDb: 25, temperatureCelsius: 40 });
        }
        await signIn(page, d);
        const label = "document.querySelector('#chartsCard .fs-chart.h-56')?.getAttribute('aria-label')";
        await page.waitUntil(`${label}?.includes("Down: now")`, "recorded throughput");
        await page.clickText("#chartsCard button", "Signal");
        if (range === "custom") {
          await page.clickText("#chartsCard button", "Custom");
          await page.clickText("#chartsCard button", "Apply");
        } else {
          await page.evaluate("document.querySelector('#chartsCard .handle[data-edge=start]').dispatchEvent(new KeyboardEvent('keydown', {key:'PageUp', bubbles:true}));true");
          await page.waitUntil("/Zoomed /.test(document.getElementById('chartsCard').textContent)", "the zoomed history");
        }
        await page.waitUntil(`${label}?.includes('RSRP: now')`, "a signal measurement");
        if (range === "custom") {
          await openSettings(page, "History");
          await page.click('[data-history-category="signal"]');
          await page.click('[data-history-forget="signal"]');
          await page.click('[data-history="save"]');
          await page.waitUntil(isOpen("confirmDialog"), "history removal confirmation");
          await page.click("#confirmOk");
          await until(() => !timeseries.policy.categories.signal, "signal erased");
          await closeDialogs(page);
        } else {
          // A second console changes the same history, sometimes while this one is offline.
          if (range === "reconnect") assert.equal(d.stack.sseBus.disconnectAll(), 1);
          const policy = timeseries.policy;
          await monitor.changeHistory({ ...policy, categories: { ...policy.categories, signal: false } }, ["signal"]);
          if (range === "reconnect") await until(() => d.stack.sseBus.getClientCount() === 1, "stream reconnected");
        }
        await page.waitUntil(`${label} === 'No samples in this range' && !document.getElementById('chartsCard').textContent.includes('Zoomed ')`, "signal and zoom cleared", 3000);
        await page.clickText("#chartsCard button", "Throughput");
        await page.waitUntil(`${label}?.includes('Down: now')`, "a fresh query keeps recorded throughput");
        await page.clickText("#chartsCard button", "Signal");
        assert.equal(await page.evaluate(label), "No samples in this range");
      } finally { await d.close(); }
    });
  }

  it("previews history reductions, keeps unsaved edits and only clears a category when asked", async () => {
    const d = live();
    await signIn(page, d);
    await openSettings(page, "History");
    const estimate = `document.querySelector('[data-history="estimate"]').textContent`;
    const before = await page.evaluate<string>(estimate);
    const original = d.stack.timeseries.policy;
    assert.equal(original.categories.devices, true);
    await page.click('[data-history-preset="compact"]');
    assert.notEqual(await page.evaluate<string>(estimate), before);
    assert.match(await page.evaluate<string>("document.querySelector('#settingsDialog').innerText"), /year in review/i);
    await page.click('[data-history-category="devices"]');
    await page.click('[data-history-forget="devices"]');
    await openSettings(page, "General");
    await openSettings(page, "History");
    await page.click('[data-history="save"]');
    await page.waitUntil(isOpen("confirmDialog"), "history removal confirmation");
    assert.match(await page.evaluate<string>("document.getElementById('confirmBody').textContent"), /devices/i);
    await page.click("#confirmCancel");
    assert.deepEqual(d.stack.timeseries.policy, original);
    await page.click('#settingsDialog button[aria-label="Close"]');
    await page.waitUntil(isOpen("confirmDialog"), "unsaved history warning");
    await page.click("#confirmCancel");
    await page.click('[data-history="save"]');
    await page.waitUntil(isOpen("confirmDialog"), "new preview");
    await page.click("#confirmOk");
    await until(() => !d.stack.timeseries.policy.categories.devices, "recording switched off");
    await page.waitUntil(`document.querySelector('[data-history="save"]')?.disabled && !document.querySelector('[data-history-forget="devices"]')?.checked`, "the saved history form");
    assert.equal(d.stack.timeseries.policy.hourMonths, 1);
    await page.click('[data-history-preset="standard"]');
    assert.equal(await page.evaluate<boolean>(`document.querySelector('[data-history-category="devices"]').checked`), false);
    await page.click('[data-history="save"]');
    await until(() => d.stack.timeseries.policy.hourMonths === 13, "longer history saved");
    assert.equal(d.stack.timeseries.policy.categories.devices, false);
    await closeDialogs(page);
  });

  it("saves two settings changed one after the other, the second while the first is on its way", async () => {
    const d = live();
    await signIn(page, d);
    await openSettings(page, "General");
    const type = (key: string, value: string): string =>
      `(() => { const box = document.querySelector(${literal(`#settingsDialog input[data-setting="${key}"]`)}); box.value = ${literal(value)}; box.dispatchEvent(new Event('change')); return true; })()`;
    // One task: the second change comes before the first save has answered
    await page.evaluate(`${type("alertRsrpThresholdDbm", "-111")} && ${type("alertSinrThresholdDb", "-3")}`);
    await until(() => d.stack.settings.behaviourOverrides.alertSinrThresholdDb === -3, "the second change saved");
    assert.equal(d.stack.settings.behaviourOverrides.alertRsrpThresholdDbm, -111);
    await page.waitUntil(`document.querySelector('#settingsDialog input[data-setting="alertSinrThresholdDb"]')?.value === '-3' && !document.querySelector('#settingsDialog input[data-setting="alertSinrThresholdDb"]').disabled`, "both shown as saved");
    assert.equal(await page.evaluate<string>(`document.querySelector('#settingsDialog input[data-setting="alertRsrpThresholdDbm"]').value`), "-111");
    await closeDialogs(page);
  });

  it("says a wrong value beside its field and keeps what was typed there to correct", async () => {
    const d = live();
    await signIn(page, d);
    await openSettings(page, "General");
    const box = `document.querySelector('#settingsDialog input[data-setting="wanReconnectAfterMin"]')`;
    await page.evaluate(`(() => { const box = ${box}; box.value = '99999'; box.dispatchEvent(new Event('change')); return true; })()`);
    await page.waitUntil(`${box}.getAttribute('aria-invalid') === 'true'`, "the box marked wrong");
    assert.equal(await page.evaluate<string>(`${box}.value`), "99999", "what was typed stays");
    assert.match(await page.evaluate<string>(`document.getElementById(${box}.getAttribute('aria-describedby')).textContent`), /whole number from 1 to 1440, or 0 for off/);
    assert.notEqual(d.stack.settings.behaviourOverrides.wanReconnectAfterMin, 99999);
    await openSettings(page, "Sign-in");
    await page.waitUntil("document.querySelector('[data-signin=\"row-open\"]') !== null", "the ways to sign in");
    await page.click('#settingsDialog [data-signin="row-password"] > summary');
    await page.evaluate(`(() => { for (const [i, v] of [[1, 'short'], [2, 'short']]) { const box = document.querySelectorAll('#settingsDialog input[type="password"]')[i]; box.value = v; box.dispatchEvent(new Event('input')); } document.querySelector('#settingsDialog form').requestSubmit(); return true; })()`);
    const next = `document.querySelectorAll('#settingsDialog input[type="password"]')[1]`;
    await page.waitUntil(`${next}.getAttribute('aria-invalid') === 'true'`, "the new password marked too short");
    assert.match(await page.evaluate<string>(`document.getElementById(${next}.getAttribute('aria-describedby')).textContent`), /at least 10 characters/);
    await closeDialogs(page);
  });

  it("lists the Telegram chats with how they were linked and unlinks one", async () => {
    const d = live();
    const bot = d.stack.telegramBot;
    assert.ok(bot, "the demo daemon runs its bot against the stand-in");
    let update = 0;
    const auth = (chat: { id: number; type: string }, code: string, topic?: number): Promise<void> =>
      bot.handleUpdate({ update_id: ++update, message: { message_id: update, chat, from: { id: 2002 }, text: `/auth ${code}`, ...(topic ? { message_thread_id: topic, is_topic_message: true } : {}) } });
    await auth({ id: 2002, type: "private" }, d.stack.settings.issueCode("pair"));
    await auth({ id: -1004, type: "supergroup" }, d.stack.settings.issueCode("pair-group"), 9);

    await signIn(page, d);
    await openSettings(page, "Telegram");
    const rows = "[...document.querySelectorAll('#settingsDialog section li')]";
    await page.waitUntil(`${rows}.length === 3`, "the three chats");
    const texts = await page.evaluate<string[]>(`${rows}.map((li) => li.innerText.replace(/\\s+/g, ' ').trim())`);
    // Privacy mode (on by default) leaves a long ID's last three digits
    assert.match(texts[0] ?? "", /^Group …004 linked with a group pairing code · posts to topic #9 · only member 2002 can act · linked just now Unlink$/);
    assert.match(texts[1] ?? "", /^Private chat 2002 linked with a pairing code · linked just now Unlink$/);
    assert.match(texts[2] ?? "", /^Private chat 1003 \.env listed in TELEGRAM_CHAT_IDS \(\.env\): remove it there$/);

    await page.click('#settingsDialog button[aria-label="Unlink Private chat 2002"]');
    await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
    assert.match(await page.evaluate<string>("document.getElementById('confirmBody').textContent"), /Private chat 2002/);
    await page.click("#confirmOk");
    await page.waitUntil(`${rows}.length === 2`, "the list without the chat");
    assert.equal(bot.state.isAuthorized("2002", bot.allowedChatIds), false);
    assert.equal(bot.state.isAuthorized("-1004", bot.allowedChatIds), true);
    await closeDialogs(page);
  });

  it("shows a term's help fully on screen, even for a '?' at a card's edge or inside a drawer", async () => {
    await signIn(page, live());
    /** Hover the leftmost visible "?" under `scope` and return where its tip landed. */
    const hoverLeftmost = (scope: string): Promise<{ text: string; left: number; right: number; top: number; bottom: number; vw: number; vh: number; inDialog: boolean } | null> =>
      page.evaluate(`(() => {
        const marks = [...document.querySelectorAll(${JSON.stringify(scope + " .fs-help")})].filter((m) => m.getBoundingClientRect().width > 0);
        marks.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
        const mark = marks[0];
        if (!mark) return null;
        mark.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        const tip = document.querySelector(".fs-help-tip");
        if (!tip || tip.hidden) return null;
        const r = tip.getBoundingClientRect();
        return { text: tip.textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: innerWidth, vh: innerHeight, inDialog: Boolean(tip.closest("dialog")) };
      })()`);
    const onScreen = (t: NonNullable<Awaited<ReturnType<typeof hoverLeftmost>>>): boolean => t.left >= 0 && t.top >= 0 && t.right <= t.vw && t.bottom <= t.vh;

    const card = await hoverLeftmost("#operatorCard");
    assert.ok(card, "a tip appears on hover");
    assert.match(card.text, /NSA/);
    assert.ok(onScreen(card), `tip off screen: ${JSON.stringify(card)}`);
    await page.evaluate(`document.querySelector("#operatorCard .fs-help").dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); true`);
    assert.equal(await page.evaluate<boolean>(`document.querySelector(".fs-help-tip").hidden`), true, "it goes away");

    // Inside a modal drawer the tip must sit in the drawer's top layer, not behind it
    await page.click('[data-action="open-controls"]');
    await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
    await page.waitUntil(`document.querySelectorAll("#controlsDialog .fs-help").length > 3`, "help marks in the drawer");
    const drawer = await hoverLeftmost("#controlsDialog");
    assert.ok(drawer && drawer.inDialog && onScreen(drawer), `drawer tip: ${JSON.stringify(drawer)}`);
    await closeDialogs(page);
  });

  it("lets a term's help go: Escape hides it first, a redrawn card leaves none behind, one mark points at it", async () => {
    await signIn(page, live());
    const state = (): Promise<{ hidden: boolean; described: number }> =>
      page.evaluate(`(() => ({ hidden: document.querySelector(".fs-help-tip")?.hidden ?? true, described: document.querySelectorAll("[aria-describedby='fsHelpTip']").length }))()`);
    const marks = (scope: string): string => `[...document.querySelectorAll(${JSON.stringify(scope + " .fs-help")})].filter((m) => m.getBoundingClientRect().width > 0)`;
    const hover = (scope: string, i: number): string => `${marks(scope)}[${i}].dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))`;
    const escape = async (): Promise<void> => {
      for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    };
    // Two marks in turn: only the one explained points at the tip, and none once it is hidden. Read in the same
    // task as the hovers: the dashboard redraws its cards from the event stream, which would take the mark away
    const turn = await page.evaluate<{ hidden: boolean; described: number }>(
      `(() => { ${hover("#dashboardView", 0)}; ${hover("#dashboardView", 1)}; return { hidden: document.querySelector(".fs-help-tip").hidden, described: document.querySelectorAll("[aria-describedby='fsHelpTip']").length }; })()`
    );
    assert.deepEqual(turn, { hidden: false, described: 1 });
    // Escape dismisses it without moving the pointer or the focus (WCAG 2.2, 1.4.13 Content on Hover or Focus)
    await escape();
    assert.deepEqual(await state(), { hidden: true, described: 0 });
    // A card redrawn under the pointer takes its mark away without a mouseout: the next move hides the tip
    await page.evaluate(`(() => { const m = ${marks("#dashboardView")}[0]; m.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); m.remove(); document.getElementById("dashboardView").dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); return true; })()`);
    assert.deepEqual(await state(), { hidden: true, described: 0 });
    // In a drawer the first Escape takes the tip away and leaves the drawer open; the next one closes it
    await page.click('[data-action="open-controls"]');
    await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
    await page.waitUntil(`${marks("#controlsDialog")}.length > 3`, "help marks in the drawer");
    await page.evaluate(`${hover("#controlsDialog", 0)}; true`);
    assert.equal((await state()).hidden, false);
    await escape();
    assert.equal((await state()).hidden, true);
    assert.equal(await page.evaluate<boolean>(isOpen("controlsDialog")), true, "the drawer stays open");
    await escape();
    await page.waitUntil(`!${isOpen("controlsDialog")}`, "the drawer to close on the second Escape");
  });

  it("gives every control in the dashboard, the settings tabs and the drawers a name", async () => {
    await signIn(page, live());
    const problems: string[] = [];
    const scan = async (where: string): Promise<void> => {
      for (const problem of await namelessControls(page)) problems.push(`${where}: ${problem}`);
    };
    // The scan must catch an icon-only button nobody named
    await page.evaluate("(() => { const b = document.createElement('button'); b.id = 'namelessCanary'; const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('class', 'ico'); b.append(s); document.getElementById('appView').append(b); return true; })()");
    const canary = await namelessControls(page);
    await page.evaluate("document.getElementById('namelessCanary').remove(); true");
    assert.ok(canary.length === 1 && canary[0]?.includes("namelessCanary"), JSON.stringify(canary));
    await scan("dashboard");
    for (const tab of SETTINGS_TABS) {
      await openSettings(page, tab);
      await scan(`settings → ${tab}`);
    }
    await closeDialogs(page);
    for (const [action, dialog] of [
      ["open-controls", "controlsDialog"],
      ["open-appearance", "appearanceDialog"],
      ["open-alerts", "alertsDialog"],
    ] as const) {
      await page.click(`[data-action="${action}"]`);
      await page.waitUntil(isOpen(dialog), dialog);
      await scan(dialog);
      await closeDialogs(page);
    }
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-thread-key]') !== null", "the SMS threads");
    await page.click("#smsListPane [data-thread-key]");
    await page.waitUntil(
      "document.querySelectorAll('#smsChatPane .fs-bubble, #smsChatPane [data-uid]').length > 0 || document.querySelector('#smsChatPane')?.textContent?.length > 40",
      "a conversation"
    );
    await scan("SMS");
    assert.deepEqual(problems, []);
  });

  it("loads only the active language of Settings, including forwarding, and switches without reloading", async () => {
    await signIn(page, live());
    await openSettings(page, "General");
    const assets = path.join(ROOT, "dist", "web", "public", "assets");
    const loaded = async (): Promise<string> => {
      const urls = await page.evaluate<string[]>("performance.getEntriesByType('resource').map(e => new URL(e.name).pathname).filter(p => p.startsWith('/assets/') && p.endsWith('.js'))");
      return urls.map((url) => fs.readFileSync(path.join(assets, path.basename(url)), "utf8")).join("\n");
    };
    const english = await loaded();
    assert.match(english, /tab_general:"General"/);
    assert.doesNotMatch(english, /tab_general:"常规"/);
    assert.match(english, /fw_block:"Block internet"/);
    assert.doesNotMatch(english, /fw_block:"断外网"/, "inactive panel language stays off the network");
    await closeDialogs(page);
    await page.click('[data-action="toggle-locale"]');
    await page.waitUntil("document.documentElement.lang === 'zh-CN'", "Chinese");
    await page.click('[data-action="open-settings"]');
    await page.waitUntil(`document.querySelector('#settingsDialog nav button[aria-label="常规"]') !== null`, "translated Settings");
    await page.click('#settingsDialog nav button[aria-label="常规"]');
    await page.waitUntil(`document.querySelector('[data-sms-forwarding="general"]')?.textContent.includes("短信转发")`, "translated forwarding");
    assert.match(await loaded(), /tab_general:"常规"/);
    assert.match(await loaded(), /fw_block:"断外网"/);
    await closeDialogs(page);
  });

  it("manages automatic SMS forwarding from Messages and General, on desktop and a phone", async () => {
    const d = live();
    const cpe = d.router.cpe;
    assert.ok(cpe);
    await signIn(page, d);
    await page.click('[data-view="sms"]');
    const selector = "#smsForwardingDialog";
    const show = async (via: string): Promise<void> => {
      await page.waitUntil(`document.querySelector('[data-sms-forwarding="${via}"]')?.offsetWidth > 0`, "forwarding button");
      await page.click(`[data-sms-forwarding="${via}"]`);
      await page.waitUntil(`${isOpen("smsForwardingDialog")} && document.querySelector('${selector} [data-revision]') !== null`, "forwarding settings");
    };
    const change = async (action: string, revision: number): Promise<void> => {
      await page.click(`${selector} [data-forward="${action}"]`);
      await page.waitUntil(isOpen("confirmDialog"), "explicit confirmation");
      if (action === "enable") assert.match(await page.evaluate<string>("document.querySelector('#confirmBody').textContent"), /codes.*charg/i);
      await page.click("#confirmOk");
      await page.waitUntil(`document.querySelector('${selector} [data-revision="${revision}"]') !== null`, "forwarding change saved");
    };
    const type = (number: string) => page.evaluate(`(() => { const el = document.querySelector("${selector} input[type=tel]"); el.value = ${literal(number)}; el.dispatchEvent(new Event('input')); return true; })()`);
    const first = "+353830000008";
    const second = "+447700900001";
    await show("nav");
    await type("123");
    await page.click(`${selector} [data-forward=add]`);
    await page.waitUntil(`document.querySelector('${selector} [role=alert]')?.textContent?.length > 0`, "short code rejected");
    await type(first);
    await change("add", 1);
    await type(second);
    await change("add", 2);
    assert.equal(d.stack.settings.smsForwarding.enabled, false);
    assert.ok(!(await page.evaluate<string>(`document.querySelector('${selector}').textContent`)).includes(first), "privacy masks the saved number");
    await page.click(`${selector} [data-forward=enable]`);
    await page.waitUntil(isOpen("confirmDialog"), "confirm enabling");
    await page.click("#confirmCancel");
    assert.equal(d.stack.settings.smsForwarding.enabled, false);
    await change("enable", 3);
    await change("pause", 4);
    assert.ok(d.stack.settings.smsForwarding.recipients[0]?.paused);
    cpe.pushIncoming({ phone: "DemoBank", content: "Demo confirmation", date: "2026-12-12 08:15:00" });
    await d.stack.sms?.sync();
    await d.stack.sms?.forwarding.drain();
    assert.equal(d.stack.sms?.forwarding.status().last?.outcome, "sent");
    await change("pauseAll", 5);
    assert.ok((d.stack.settings.smsForwarding.pausedUntil ?? 0) > Date.now());
    await closeDialogs(page);
    await page.waitUntil(`document.querySelector('#smsListPane [data-thread-key="${second}"]') !== null`, "the forwarded copy");
    await page.click(`#smsListPane [data-thread-key="${second}"]`);
    await page.waitUntil("document.querySelector('#smsChatPane .bubble-out') !== null", "sent bubble");
    assert.doesNotMatch(await page.evaluate<string>("document.querySelector('#smsChatPane .bubble-out').textContent"), /Demo confirmation|DemoBank/);
    await page.viewport(PHONE);
    await page.click('#smsChatPane button[aria-label="Back"]');
    await show("header");
    assert.equal(await sidewaysOverflow(page), 0);
    await change("enable", 6);
    await change("resume", 7);
    await change("disable", 8);
    assert.equal(d.stack.settings.smsForwarding.recipients.length, 2);
    await closeDialogs(page);
    await page.viewport(DESKTOP);
    await openSettings(page, "General");
    await show("general");
    await change("remove", 9);
    await change("remove", 10);
    assert.deepEqual(d.stack.settings.smsForwarding.recipients, []);
    await closeDialogs(page);
  });

  it("says who wrote each message and when to a screen reader, and reads out one that arrives in the open conversation", async () => {
    const d = live();
    const cpe = d.router.cpe;
    assert.ok(cpe, "the H168-383 world");
    await signIn(page, d);
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-thread-key=\"+353830000001\"]') !== null", "the SMS threads");
    await page.click('#smsListPane [data-thread-key="+353830000001"]');
    await page.waitUntil("document.querySelectorAll('#smsChatPane .bubble').length >= 2", "the conversation");
    const said = await page.evaluate<string[]>("[...document.querySelectorAll('#smsChatPane .bubble')].map((b) => b.closest('.group').querySelector('.sr-only').textContent)");
    assert.ok(said.some((t) => /^Me, \d{4}-\d\d-\d\d \d\d:\d\d/.test(t)), said.join(" | "));
    assert.ok(said.some((t) => !t.startsWith("Me, ") && /, \d{4}-\d\d-\d\d /.test(t)), said.join(" | "));
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    cpe.pushIncoming({ phone: "+353830000001", content: "Running ten minutes late", date });
    await page.waitUntil("document.querySelector('#smsChatPane [data-sms-arrivals]')?.textContent.includes('Running ten minutes late')", "the arrival read out");
    assert.match(await page.evaluate<string>("document.querySelector('#smsChatPane [data-sms-arrivals]').textContent"), /^New message from .+: Running ten minutes late$/);
  });

  it("lists each conversation as one button, with its code chip beside it, unread in words and the open one marked", async () => {
    const d = live();
    const cpe = d.router.cpe;
    assert.ok(cpe, "the H168-383 world");
    await signIn(page, d);
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-copy-otp]') !== null", "a thread with a code");
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    cpe.pushIncoming({ phone: "+353830000001", content: "Tickets at https://example.com/t/42 tonight", date });
    const row = `document.querySelector('#smsListPane [data-thread-key="+353830000001"] .thread-row')`;
    await page.waitUntil(`/, \\d+ unread, /.test(${row}?.getAttribute('aria-label') ?? '')`, "the thread unread, in words");
    const shape = await page.evaluate<{ rows: number; buttons: number; nested: number; items: number; heads: number; chipsInside: number; chipsBeside: number; anchors: number; described: number }>(`(() => {
      const rows = [...document.querySelectorAll('#smsListPane .thread-row')];
      return {
        rows: rows.length,
        buttons: rows.filter((r) => r.tagName === 'BUTTON' && r.type === 'button').length,
        nested: rows.filter((r) => r.querySelector('a, button, input, [tabindex], [role=button]')).length,
        items: [...document.querySelectorAll('#smsListPane [data-thread-key]')].filter((li) => li.tagName === 'LI' && li.parentElement.matches('ul[role=list]')).length,
        heads: [...document.querySelectorAll('#smsListPane .section-head')].filter((x) => x.tagName === 'H3').length,
        chipsInside: document.querySelectorAll('#smsListPane .thread-row [data-copy-otp]').length,
        chipsBeside: document.querySelectorAll('#smsListPane [data-thread-key] > [data-copy-otp]').length,
        anchors: document.querySelectorAll('#smsListPane .thread-row a').length,
        described: rows.filter((r) => document.getElementById(r.getAttribute('aria-describedby'))?.closest('.thread-row') === r).length,
      };
    })()`);
    assert.ok(shape.rows > 1, "several conversations");
    assert.equal(shape.buttons, shape.rows, "every row is a button");
    assert.equal(shape.nested, 0, "nothing interactive inside a row");
    assert.equal(shape.items, shape.rows, "every row is an item of a list");
    assert.ok(shape.heads >= 1, "the day groups are headings");
    assert.equal(shape.chipsInside, 0);
    assert.ok(shape.chipsBeside >= 1, "the code chip sits beside its row");
    assert.equal(shape.anchors, 0, "a link in a preview is plain text");
    assert.equal(shape.described, shape.rows, "each row is described by its own preview");
    // The chip is laid over its row's bottom, below the preview, not over it
    const layout = await page.evaluate<{ inside: boolean; below: boolean }>(`(() => {
      const chip = document.querySelector('#smsListPane [data-thread-key] > [data-copy-otp]');
      const r = chip.parentElement.querySelector('.thread-row').getBoundingClientRect();
      const p = chip.parentElement.querySelector('.thread-row p').getBoundingClientRect();
      const c = chip.getBoundingClientRect();
      return { inside: c.left >= r.left && c.right <= r.right && c.top >= r.top && c.bottom <= r.bottom + 0.5, below: c.top >= p.bottom - 0.5 };
    })()`);
    assert.deepEqual(layout, { inside: true, below: true });
    await page.click('#smsListPane [data-thread-key="+353830000001"] .thread-row');
    await page.waitUntil("document.querySelectorAll('#smsChatPane .bubble').length > 0", "the conversation");
    const current = await page.evaluate<string[]>("[...document.querySelectorAll('#smsListPane [aria-current=true]')].map((r) => r.closest('[data-thread-key]').dataset.threadKey)");
    assert.deepEqual(current, ["+353830000001"]);
    // Opening another moves the mark rather than adding one
    await page.evaluate("[...document.querySelectorAll('#smsListPane .thread-row')].find((r) => !r.hasAttribute('aria-current')).click(); true");
    await page.waitUntil("document.querySelectorAll('#smsListPane [aria-current=true]').length === 1 && !document.querySelector('#smsListPane [data-thread-key=\"+353830000001\"] .thread-row').hasAttribute('aria-current')", "the mark moved");
  });

  it("imports a vCard from the keyboard, and shows a contact's buttons while one of them has focus", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    await page.click('[data-view="sms"]');
    await page.waitUntil("[...document.querySelectorAll('#smsView .nav-item')].some((b) => b.textContent.includes('Contacts'))", "the contacts button");
    await page.evaluate("[...document.querySelectorAll('#smsView .nav-item')].find((b) => b.textContent.includes('Contacts')).click(); true");
    await page.waitUntil("document.getElementById('contactsDialog').open", "the contacts");
    // One contact of our own, so a row with its buttons exists
    await page.evaluate(`(() => {
      const dialog = document.getElementById('contactsDialog');
      dialog.querySelector('[aria-label="New contact"]').click();
      const form = dialog.querySelector('form:not([method=dialog])');
      const [name, phone] = form.querySelectorAll('input');
      name.value = 'Aoife Test'; phone.value = '+353830000079';
      form.requestSubmit();
      return true;
    })()`);
    await page.waitUntil("document.querySelector('#contactsDialog .reveal-on-hover') !== null", "the contact with its buttons");
    // The import control is a real button that takes focus; Enter on it opens the file picker
    const btn = "document.querySelector('#contactsDialog [data-contacts-import]')";
    assert.deepEqual(await page.evaluate<[string, number]>(`[${btn}.tagName, ${btn}.tabIndex]`), ["BUTTON", 0]);
    await page.evaluate(`(() => { const input = document.querySelector('#contactsDialog input[type=file]'); window.__picker = 0; input.click = () => { window.__picker++; }; ${btn}.focus(); return true; })()`);
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.waitUntil("window.__picker === 1", "the file picker opened from the keyboard");
    // The hidden input itself is not a second tab stop
    assert.equal(await page.evaluate<number>("document.querySelector('#contactsDialog input[type=file]').tabIndex"), -1);
    // A contact's buttons hide only with a mouse, which headless Chrome cannot pretend to have: read the
    // rule itself. Where they hide, focus on a button inside the wrapper shows them too
    const rule = await page.evaluate<{ media: string; opacity: string } | null>(`(() => {
      for (const sheet of document.styleSheets) {
        const walk = (rules, media) => {
          for (const r of rules) {
            if (r.selectorText && r.selectorText.split(',').map((x) => x.trim()).includes('.reveal-on-hover:focus-within')) return { media, opacity: r.style.opacity };
            if (r.cssRules?.length) { const got = walk(r.cssRules, r.media ? r.media.mediaText : media); if (got) return got; }
          }
          return null;
        };
        try { const got = walk(sheet.cssRules, ''); if (got) return got; } catch {}
      }
      return null;
    })()`);
    assert.deepEqual(rule, { media: "(hover: hover) and (pointer: fine)", opacity: "1" });
    await closeDialogs(page);
  });

  it("says which view, range, filter and option is the chosen one, not only by colour", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    const current = "[...document.querySelectorAll('[data-view][aria-current=page]')].map((b) => b.dataset.view)";
    assert.deepEqual(await page.evaluate<string[]>(current), ["dashboard"]);
    // The chart's range and metric: exactly one of each pressed, and a click moves it
    await page.waitUntil("document.querySelectorAll('#chartsCard button[aria-pressed]').length >= 4", "the chart's controls");
    const pressed = "[...document.querySelectorAll('#chartsCard button[aria-pressed=true]')].map((b) => b.textContent.trim())";
    const before = await page.evaluate<string[]>(pressed);
    assert.equal(before.length, 2, before.join(" | "));
    await page.evaluate("[...document.querySelectorAll('#chartsCard button[aria-pressed=false]')].find((b) => b.textContent.trim() === 'Signal').click(); true");
    await page.waitUntil(`${pressed}.includes('Signal')`, "Signal pressed");
    assert.equal((await page.evaluate<string[]>(pressed)).length, 2);
    // Appearance: the language, the follow-system choice and the accent swatch
    await page.click('[data-action="open-appearance"]');
    await page.waitUntil(isOpen("appearanceDialog"), "appearance");
    const opts = await page.evaluate<{ locale: string[]; follow: number; accent: number }>(`({
      locale: [...document.querySelectorAll('#appearanceDialog [data-locale-option][aria-pressed=true]')].map((b) => b.dataset.localeOption),
      follow: document.querySelectorAll('#appearanceDialog [data-follow-option][aria-pressed=true]').length,
      accent: document.querySelectorAll('#appearanceDialog button[data-accent-option][aria-pressed=true]').length,
    })`);
    assert.deepEqual(opts, { locale: ["en"], follow: 1, accent: 1 });
    await page.evaluate("document.querySelector('#appearanceDialog button[data-accent-option][aria-pressed=false]').click(); true");
    await page.waitUntil("document.querySelectorAll('#appearanceDialog button[data-accent-option][aria-pressed=true]').length === 1 && document.querySelector('#appearanceDialog button[data-accent-option][aria-pressed=true]').classList.contains('is-selected')", "the swatch moved");
    // The day/night choice is a pressed-button group like the others, not a tab list without panels
    const groups = await page.evaluate<{ tabs: number; follows: boolean; slots: string[]; names: string[] }>(`({
      tabs: document.querySelectorAll('#appearanceDialog [role=tab], #appearanceDialog [role=tablist]').length,
      follows: document.querySelector('#appearanceDialog [data-follow-option="1"]').getAttribute('aria-pressed') === 'true',
      slots: [...document.querySelectorAll('#appearanceDialog [data-slot-option]')].map((b) => b.getAttribute('aria-pressed')),
      names: [...document.querySelectorAll('#appearanceDialog [role=group]')].map((g) => g.getAttribute('aria-label')),
    })`);
    assert.equal(groups.tabs, 0);
    for (const name of ["Theme", "Accent", ...(groups.follows ? ["Theme to set"] : [])]) assert.ok(groups.names.includes(name), `the ${name} group in ${groups.names.join(", ")}`);
    if (groups.follows) assert.deepEqual([...groups.slots].sort(), ["false", "true"], "one of day and night pressed");
    await closeDialogs(page);
    // The SMS view becomes the current page, and its list filter says which one is on
    await page.click('[data-view="sms"]');
    assert.deepEqual(await page.evaluate<string[]>(current), ["sms"]);
    await page.waitUntil("document.querySelectorAll('#smsView .nav-item[aria-pressed=true]').length === 1", "one filter pressed");
    await page.evaluate("document.querySelector('#smsView .nav-item[aria-pressed=false]').click(); true");
    await page.waitUntil("document.querySelectorAll('#smsView .nav-item[aria-pressed=true]').length === 1 && document.querySelector('#smsView .nav-item[aria-pressed=true]').classList.contains('is-active')", "the filter moved");
  });

  it("puts the unread and new-alert counts in the header buttons' names, in either language", async () => {
    const d = live();
    const cpe = d.router.cpe;
    assert.ok(cpe, "the H168-383 world");
    await signIn(page, d, DESKTOP);
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    cpe.pushIncoming({ phone: "+353830000001", content: "Are you home?", date });
    const sms = "document.querySelector('[data-view=sms]')";
    await page.waitUntil(`/^Messages, \\d+ unread$/.test(${sms}.getAttribute('aria-label'))`, "the unread count in the name");
    const [label, badge] = await page.evaluate<[string, string]>(`[${sms}.getAttribute('aria-label'), document.getElementById('smsUnreadBadge').textContent]`);
    assert.equal(label, `Messages, ${badge} unread`);
    // The alerts button says its count only while the badge shows one
    const alerts = await page.evaluate<[string, boolean, string]>("[document.getElementById('alertsBtn').getAttribute('aria-label'), document.getElementById('alertsBadge').classList.contains('hidden'), document.getElementById('alertsBadge').textContent]");
    if (alerts[1]) assert.equal(alerts[0], "Alerts");
    else assert.match(alerts[0], new RegExp(`^Alerts, ${alerts[2] === "9+" ? "\\d+" : alerts[2]} new$`));
    // A language switch keeps the count rather than putting the bare name back
    await page.click('[data-action="open-appearance"]');
    await page.waitUntil(isOpen("appearanceDialog"), "appearance");
    await page.evaluate("document.querySelector('#appearanceDialog [data-locale-option=\"zh-CN\"]').click(); true");
    await page.waitUntil(`/^短信中心，\\d+ 条未读$/.test(${sms}.getAttribute('aria-label'))`, "the count in Chinese");
    await page.evaluate("document.querySelector('#appearanceDialog [data-locale-option=\"en\"]').click(); true");
    await closeDialogs(page);
  });

  it("names every text field and list by more than its placeholder", async () => {
    const d = live();
    // A field's own name: aria-label, aria-labelledby or the text of a label around it, never the placeholder alone
    const unnamed = (scope: string) =>
      page.evaluate<string[]>(`[...document.querySelectorAll(${JSON.stringify(scope)})].filter((el) => el.type !== 'hidden' && el.type !== 'file' && el.getClientRects().length > 0).filter((el) => {
        const by = (el.getAttribute('aria-labelledby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent.trim() ?? '').join('');
        const labels = [...(el.labels ?? [])].map((l) => l.textContent.trim()).join('');
        return !(el.getAttribute('aria-label') ?? '').trim() && !by && !labels;
      }).map((el) => el.outerHTML.slice(0, 120))`);
    await page.viewport(DESKTOP);
    // Signed out, so the sign-in form shows
    await page.send("Network.clearBrowserCookies");
    await page.goto(`${d.baseUrl}/`);
    await page.evaluate(`localStorage.setItem("fengsui.locale", "en"); true`);
    await page.goto(`${d.baseUrl}/`);
    await page.waitUntil("document.getElementById('loginToken')?.getClientRects().length > 0", "the sign-in form");
    assert.deepEqual(await unnamed("#loginView input, #loginView select"), []);
    assert.equal(await page.evaluate<string>("document.getElementById('loginToken').getAttribute('aria-label')"), await page.evaluate<string>("document.getElementById('loginToken').placeholder"));
    await signIn(page, d, DESKTOP);
    await page.click('[data-view="sms"]');
    await page.waitUntil(`document.querySelector('#smsListPane [data-thread-key^="+"]') !== null`, "the conversations");
    await page.click('#smsListPane [data-thread-key^="+"] .thread-row');
    await page.waitUntil("document.querySelector('#smsChatPane form textarea[placeholder]')?.placeholder.length > 0", "the reply box");
    assert.deepEqual(await unnamed("#smsView input, #smsView textarea, #smsView select"), []);
    await page.evaluate("document.querySelector('.fab-compose').click(); true");
    await page.waitUntil(isOpen("newSmsDialog"), "the new message panel");
    assert.deepEqual(await unnamed("#newSmsDialog input, #newSmsDialog textarea, #newSmsDialog select"), []);
    await closeDialogs(page);
    await page.evaluate("[...document.querySelectorAll('#smsView .nav-item')].find((b) => b.textContent.includes('Contacts')).click(); true");
    await page.waitUntil("document.getElementById('contactsDialog').open", "the contacts");
    await page.evaluate("document.querySelector('#contactsDialog [aria-label=\"New contact\"]').click(); true");
    await page.waitUntil("document.querySelector('#contactsDialog form:not([method=dialog]):not(.hidden)') !== null", "the contact form");
    assert.deepEqual(await unnamed("#contactsDialog input, #contactsDialog textarea, #contactsDialog select"), []);
    await closeDialogs(page);
    // Wi-Fi access control: the device pickers and the MAC and label fields
    await page.click('[data-view="dashboard"]');
    await page.waitUntil("[...document.querySelectorAll('#topologyCard button')].some((b) => b.textContent.includes('Access control'))", "the access control button");
    await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find((b) => b.textContent.includes('Access control')).click(); true");
    await page.waitUntil("document.getElementById('accessDialog').open && document.querySelector('#accessDialog select, #accessDialog input') !== null", "the access control panel");
    assert.deepEqual(await unnamed("#accessDialog input, #accessDialog textarea, #accessDialog select"), []);
    await closeDialogs(page);
  });

  it("ties a usage cap or chart range error to its field, so it is read with it", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    // Usage caps: a cap that is no size marks that field, says why beside it, and puts focus there
    await page.waitUntil("[...document.querySelectorAll('#trafficCard button')].some((b) => b.textContent.includes('Usage caps'))", "the caps button");
    await page.evaluate("[...document.querySelectorAll('#trafficCard button')].find((b) => b.textContent.includes('Usage caps')).click(); true");
    await page.waitUntil(isOpen("capsDialog"), "the caps dialog");
    await page.evaluate(`(() => { const [daily, monthly] = document.querySelectorAll('#capsDialog input'); daily.value = ''; monthly.value = 'lots'; document.querySelector('#capsDialog form').requestSubmit(); return true; })()`);
    await page.waitUntil("document.getElementById('capsError').textContent.length > 0", "the caps error");
    const caps = await page.evaluate<[string | null, string | null, string | null, boolean, string | null]>(`(() => {
      const [daily, monthly] = document.querySelectorAll('#capsDialog input');
      return [monthly.getAttribute('aria-invalid'), monthly.getAttribute('aria-describedby'), daily.getAttribute('aria-invalid'), document.activeElement === monthly, document.getElementById('capsError').getAttribute('aria-live')];
    })()`);
    assert.deepEqual(caps, ["true", "capsError", null, true, "polite"]);
    await closeDialogs(page);
    // The chart's own range: an end before its start marks both fields
    await page.waitUntil("[...document.querySelectorAll('#chartsCard button')].some((b) => b.textContent.trim() === 'Custom')", "the custom range button");
    await page.evaluate("[...document.querySelectorAll('#chartsCard button')].find((b) => b.textContent.trim() === 'Custom').click(); true");
    await page.evaluate(`(() => {
      const [from, to] = document.querySelectorAll('#chartsCard input[type=datetime-local]');
      const at = (h) => { const t = new Date(Date.now() - h * 3600000); t.setSeconds(0, 0); return new Date(t.getTime() - t.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
      from.value = at(1); to.value = at(3);
      from.form.requestSubmit();
      return true;
    })()`);
    await page.waitUntil("document.getElementById('chartRangeError').textContent.length > 0", "the range error");
    assert.deepEqual(
      await page.evaluate<Array<[string | null, string | null]>>("[...document.querySelectorAll('#chartsCard input[type=datetime-local]')].map((i) => [i.getAttribute('aria-invalid'), i.getAttribute('aria-describedby')])"),
      [["true", "chartRangeError"], ["true", "chartRangeError"]]
    );
  });

  it("names each dialog by its title, and keeps the name while live data rebuilds it", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    // The name a dialog gets: the text of the element its aria-labelledby points at, inside it
    const named = (id: string) =>
      page.evaluate<string>(`(() => { const d = document.getElementById(${literal(id)}); const by = d.getAttribute('aria-labelledby'); const el = by ? d.querySelector('[id="' + by + '"]') : null; return el ? el.textContent.trim() : ''; })()`);
    const seen: Record<string, string> = {};
    for (const [action, dialog] of [
      ["open-controls", "controlsDialog"],
      ["open-appearance", "appearanceDialog"],
      ["open-alerts", "alertsDialog"],
      ["open-settings", "settingsDialog"],
    ] as const) {
      await page.click(`[data-action="${action}"]`);
      await page.waitUntil(isOpen(dialog), dialog);
      await page.waitUntil(`document.getElementById(${JSON.stringify(dialog)}).hasAttribute('aria-labelledby')`, `${dialog} named`);
      seen[dialog] = await named(dialog);
      assert.ok(seen[dialog], `${dialog} has a name`);
      if (dialog === "controlsDialog") {
        // The drawer redraws from live data: its name still points at its title afterwards
        await sleep(6000);
        assert.equal(await named(dialog), seen[dialog]);
      }
      await closeDialogs(page);
    }
    assert.equal(seen["appearanceDialog"], "Appearance");
    assert.equal(seen["settingsDialog"], "Settings");
    await page.click('[data-view="sms"]');
    await page.waitUntil("[...document.querySelectorAll('#smsView .nav-item')].some((b) => b.textContent.includes('Contacts'))", "the contacts button");
    await page.evaluate("[...document.querySelectorAll('#smsView .nav-item')].find((b) => b.textContent.includes('Contacts')).click(); true");
    await page.waitUntil("document.getElementById('contactsDialog').open", "the contacts");
    assert.equal(await named("contactsDialog"), "Contacts");
    await closeDialogs(page);
  });

  it("says each chart in words and hides its tick labels and tooltip from a screen reader", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    const charts = "[...document.querySelectorAll('#chartsCard .fs-chart[role=img]')]";
    // The live chart and the history: each an image named by its lines' latest and highest value
    await page.waitUntil(`${charts}.length === 2 && ${charts}.every((c) => /^Down: now .+, highest .+; Up: now .+, highest .+$/.test(c.getAttribute('aria-label') ?? ''))`, "both charts in words");
    const shape = await page.evaluate<{ labelsHidden: boolean; tipsHidden: boolean; overview: string | null; status: string | null }>(`({
      labelsHidden: ${charts}.every((c) => c.querySelector('.fs-axis')?.parentElement.getAttribute('aria-hidden') === 'true'),
      tipsHidden: ${charts}.every((c) => c.querySelector('.fs-tooltip').getAttribute('aria-hidden') === 'true'),
      // The overview is the chart beside the brush (the live figures above also carry .fs-chart, for their colours)
      overview: document.querySelector('#chartsCard .fs-brush')?.parentElement.querySelector('.fs-chart')?.getAttribute('aria-hidden') ?? null,
      status: [...document.querySelectorAll('#chartsCard [aria-live]')].some((el) => el.textContent.includes('buckets')) ? 'polite' : null,
    })`);
    assert.deepEqual(shape, { labelsHidden: true, tipsHidden: true, overview: "true", status: "polite" });
    // The signal view words its own lines
    await page.evaluate("[...document.querySelectorAll('#chartsCard button')].find((b) => b.textContent.trim() === 'Signal').click(); true");
    await page.waitUntil(`/RSRP: now .+ dBm/.test(${charts}[1].getAttribute('aria-label') ?? '')`, "the signal chart in words");
  });

  it("zooms the history from the keyboard with the brush's two slider handles", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    const handle = (edge: string): string => `document.querySelector('#chartsCard .fs-brush .handle[data-edge=${edge}]')`;
    await page.waitUntil(`${handle("start")} !== null && /\\d/.test(${handle("start")}.getAttribute('aria-valuetext') ?? '')`, "the brush handles");
    // With no zoom the handles still take focus: sliders named and placed at the two ends
    const before = await page.evaluate<{ role: string | null; tab: number; label: string | null; now: string | null; endNow: string | null; full: boolean }>(`(() => {
      const start = ${handle("start")};
      start.focus();
      return { role: start.getAttribute('role'), tab: start.tabIndex, label: start.getAttribute('aria-label'), now: start.getAttribute('aria-valuenow'), endNow: ${handle("end")}.getAttribute('aria-valuenow'), full: start.parentElement.classList.contains('is-full') };
    })()`);
    assert.deepEqual(before, { role: "slider", tab: 0, label: "Zoom start", now: "0", endNow: "100", full: true });
    const key = async (name: string, code: number): Promise<void> => {
      for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: name, code: name, windowsVirtualKeyCode: code });
    };
    // Page Up moves the start a tenth along; the window shows and the history zooms to it
    await key("PageUp", 33);
    await page.waitUntil(`${handle("start")}.getAttribute('aria-valuenow') === '10' && !${handle("start")}.parentElement.classList.contains('is-full')`, "the start moved");
    await page.waitUntil("/Zoomed /.test(document.getElementById('chartsCard').textContent)", "the zoomed history");
    // Home puts it back at the start, which is no zoom at all
    await key("Home", 36);
    await page.waitUntil(`${handle("start")}.getAttribute('aria-valuenow') === '0' && ${handle("start")}.parentElement.classList.contains('is-full') && document.activeElement === ${handle("start")}`, "the zoom undone, focus kept");
  });

  it("keeps each signal gauge's help link and quality word beside its meter, not inside it", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    await page.waitUntil("document.querySelectorAll('#rfCard [role=meter]').length >= 3", "the signal gauges");
    const shape = await page.evaluate<{ inside: number; beside: number; meters: number }>(`(() => {
      const meters = [...document.querySelectorAll('#rfCard [role=meter]')];
      return {
        meters: meters.length,
        // Nothing focusable, and no text but the reading, inside a meter
        inside: meters.filter((m) => m.querySelector('a, button, .fs-help') !== null).length,
        beside: meters.filter((m) => m.parentElement.querySelector(':scope > * .fs-help, :scope > .fs-help') !== null).length,
      };
    })()`);
    assert.ok(shape.meters >= 3, `${shape.meters} meters`);
    assert.deepEqual({ inside: shape.inside, beside: shape.beside }, { inside: 0, beside: shape.meters });
  });

  it("moves focus with a view switch, and between the SMS list and chat on a phone", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    // A switch takes focus to the new view's heading, not left on a button in a view that hid
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.activeElement?.tagName === 'H1' && document.getElementById('smsView').contains(document.activeElement)", "focus on the SMS heading");
    await page.click('[data-view="dashboard"]');
    await page.waitUntil("document.getElementById('dashboardView').contains(document.activeElement)", "focus in the dashboard");
    // On a phone: opening a thread focuses the chat's title; Esc goes back and focuses the thread's row
    await signIn(page, d, PHONE);
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane .thread-row') !== null", "the threads");
    const key = await page.evaluate<string>("(() => { const row = document.querySelector('#smsListPane .thread-row'); row.click(); return row.closest('[data-thread-key]').dataset.threadKey; })()");
    await page.waitUntil("document.activeElement?.tagName === 'H2' && document.getElementById('smsChatPane').contains(document.activeElement)", "focus on the chat's title");
    for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.waitUntil(`document.getElementById('smsView').dataset.mobileView === 'list' && document.activeElement?.closest('[data-thread-key]')?.dataset.threadKey === ${literal(key)}`, "focus back on the thread's row");
  });

  it("lets the one-key SMS shortcuts be turned off in Appearance", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane .thread-row') !== null", "the threads");
    const slash = async (): Promise<void> => {
      await page.evaluate("document.activeElement?.blur(); true");
      for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "/", code: "Slash", windowsVirtualKeyCode: 191, ...(type === "keyDown" ? { text: "/" } : {}) });
    };
    const searchFocused = "document.activeElement?.type === 'search' || document.activeElement?.closest('#smsListPane .field-soft') !== null";
    await slash();
    await page.waitUntil(searchFocused, "/ focuses the search");
    await page.click('[data-action="open-appearance"]');
    await page.waitUntil(isOpen("appearanceDialog"), "appearance");
    await page.evaluate("(() => { const t = document.querySelector('#appearanceDialog [data-shortcuts-toggle]'); t.click(); return t.checked; })()");
    await closeDialogs(page);
    assert.deepEqual(await page.evaluate<[string | undefined, string | null]>("[document.documentElement.dataset.shortcuts, localStorage.getItem('fengsui.singleKeyShortcuts')]"), ["off", "0"]);
    // Off: / and N do nothing, and the search field no longer offers "/"
    await slash();
    await sleep(300);
    assert.equal(await page.evaluate<boolean>(searchFocused), false, "/ left the focus where it was");
    for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "n", code: "KeyN", windowsVirtualKeyCode: 78, ...(type === "keyDown" ? { text: "n" } : {}) });
    await sleep(300);
    assert.equal(await page.evaluate<boolean>("document.querySelector('dialog[open]') !== null"), false, "N opened nothing");
    assert.equal(await page.evaluate<string>("getComputedStyle(document.querySelector('#smsListPane .field-soft > kbd')).display"), "none");
    await page.evaluate("localStorage.removeItem('fengsui.singleKeyShortcuts'); true");
  });

  it("offers a new message's contact suggestions as a combobox: arrows move, Enter picks, Tab leaves", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    await page.click('[data-view="sms"]');
    await page.waitUntil("[...document.querySelectorAll('#smsView .nav-item')].some((b) => b.textContent.includes('Contacts'))", "the contacts button");
    await page.evaluate("[...document.querySelectorAll('#smsView .nav-item')].find((b) => b.textContent.includes('Contacts')).click(); true");
    await page.waitUntil("document.getElementById('contactsDialog').open", "the contacts");
    const rows = "document.querySelectorAll('#contactsDialog .reveal-on-hover').length";
    await sleep(300);
    const base = await page.evaluate<number>(rows);
    for (const [i, [name, number]] of ([["Saoirse One", "+353830000077"], ["Saoirse Two", "+353830000078"]] as const).entries()) {
      await page.evaluate(`(() => {
        const dialog = document.getElementById('contactsDialog');
        dialog.querySelector('[aria-label="New contact"]').click();
        const form = dialog.querySelector('form:not([method=dialog])');
        const [name, phone] = form.querySelectorAll('input');
        name.value = ${literal(name)}; phone.value = ${literal(number)};
        form.requestSubmit();
        return true;
      })()`);
      await page.waitUntil(`${rows} === ${base + i + 1}`, `the contact ${name}`);
    }
    await closeDialogs(page);
    await page.evaluate(`(() => { document.activeElement?.blur?.(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true })); return true; })()`);
    await page.waitUntil(isOpen("newSmsDialog"), "the new message");
    const phone = "document.querySelector('#newSmsDialog [role=combobox]')";
    // The sheet moves the focus itself a moment after it opens; typing before that would send it to the text
    await page.waitUntil(`document.activeElement === ${phone}`, "the focus in the number field");
    await page.evaluate(`(() => { const p = ${phone}; p.focus(); p.value = 'Saoirse'; p.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await page.waitUntil(`${phone}.getAttribute('aria-expanded') === 'true' && ${phone}.getAttribute('aria-activedescendant') === document.querySelector('#smsSuggest [role=option]').id`, "the suggestions, the first one active");
    const shape = await page.evaluate<{ list: string | null; controls: string | null; options: number; tabbable: number; live: string | null }>(`({
      list: document.getElementById('smsSuggest').getAttribute('role'),
      controls: ${phone}.getAttribute('aria-controls'),
      options: document.querySelectorAll('#smsSuggest [role=option]').length,
      tabbable: [...document.querySelectorAll('#smsSuggest [role=option]')].filter((o) => o.tabIndex >= 0).length,
      live: ${phone}.closest('div.px-5').querySelector('[aria-live]')?.getAttribute('aria-live') ?? null,
    })`);
    assert.deepEqual(shape, { list: "listbox", controls: "smsSuggest", options: 2, tabbable: 0, live: "polite" }, "the two Saoirses, each one option");
    const key = async (name: string, code: number): Promise<void> => {
      for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: name, code: name, windowsVirtualKeyCode: code });
    };
    // Tab leaves the field with what was typed, instead of swapping in the first suggestion
    await key("Tab", 9);
    assert.deepEqual(await page.evaluate<[string, boolean]>(`[${phone}.value, document.activeElement === ${phone}]`), ["Saoirse", false]);
    // The arrows move the active suggestion; Enter picks it
    await page.evaluate(`${phone}.focus(); true`);
    await key("ArrowDown", 40);
    const [second, secondName] = await page.evaluate<[string, string]>("(() => { const o = document.querySelectorAll('#smsSuggest [role=option]')[1]; return [o.id, o.querySelector('.font-medium').textContent]; })()");
    await page.waitUntil(`${phone}.getAttribute('aria-activedescendant') === ${literal(second)} && document.getElementById(${literal(second)}).getAttribute('aria-selected') === 'true'`, "the second suggestion active");
    await key("Enter", 13);
    const expected = secondName === "Saoirse One" ? "+353830000077" : "+353830000078";
    await page.waitUntil(`${phone}.getAttribute('aria-expanded') === 'false' && ${phone}.value === ${literal(expected)}`, "the second suggestion picked");
    await closeDialogs(page);
  });

  it("outlines the chosen item and the focused field in Windows high contrast", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    // Read from the style sheets: a headless browser can't be put in forced-colours mode reliably
    const rules = await page.evaluate<Array<{ selector: string; outline: string; adjust: string }>>(`(() => {
      const found = [];
      const walk = (list, inForced) => {
        for (const r of list) {
          const forced = inForced || (r.media && r.media.mediaText.includes('forced-colors: active'));
          if (forced && r.selectorText) found.push({ selector: r.selectorText, outline: r.style.outline, adjust: r.style.forcedColorAdjust });
          if (r.cssRules?.length) walk(r.cssRules, forced);
        }
      };
      for (const sheet of document.styleSheets) { try { walk(sheet.cssRules, false); } catch {} }
      return found;
    })()`);
    const outlined = (selector: string): boolean => rules.some((r) => r.selector.split(/,\s*/).includes(selector) && /Highlight/i.test(r.outline));
    for (const selector of [".fs-seg button.is-active", ".nav-item.is-active", ".thread-row.is-active", ".swatch.is-selected", '[aria-pressed="true"]', ".field-soft:focus-within", ".composer:focus-within"]) {
      assert.ok(outlined(selector), `${selector} is outlined in forced colours`);
    }
    assert.ok(rules.some((r) => r.selector.includes(".unread-dot") && r.adjust === "none"), "the unread dot keeps its colour");
  });

  it("has one shown main with a heading, a page footer, a skip link first and a filter nav", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    const shape = (): Promise<{ shownMains: number; h1: string | null; footerTop: boolean; firstTab: string | null }> =>
      page.evaluate(`(() => {
        const mains = [...document.querySelectorAll('#appView main')];
        const shown = mains.filter((m) => !m.hidden);
        return {
          shownMains: shown.length,
          h1: shown[0]?.querySelector('h1')?.textContent ?? null,
          footerTop: document.querySelector('#appView > footer') !== null && document.querySelector('main footer') === null,
          firstTab: document.querySelector('#appView a[href], #appView button')?.textContent?.trim() ?? null,
        };
      })()`);
    assert.deepEqual(await shape(), { shownMains: 1, h1: "Dashboard", footerTop: true, firstTab: "Skip to main content" });
    // The skip link takes focus past the header to the shown view's heading
    await page.click("[data-skip-link]");
    await page.waitUntil("document.activeElement?.tagName === 'H1' && document.getElementById('dashboardView').contains(document.activeElement)", "the dashboard heading focused");
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.getElementById('smsSidebar').getAttribute('role') === 'navigation'", "the SMS filters");
    const sms = await shape();
    assert.deepEqual({ shownMains: sms.shownMains, footerShown: await page.evaluate<boolean>("!document.getElementById('appFooter').classList.contains('hidden')") }, { shownMains: 1, footerShown: false });
    assert.equal(await page.evaluate<string | null>("document.getElementById('smsSidebar').getAttribute('aria-label')"), "Message filters");
  });

  it("names its icon buttons themselves, not by a tooltip, and says why a lock cannot be done", async () => {
    const d = live();
    await signIn(page, d, DESKTOP);
    const header = await page.evaluate<Record<string, string | null>>(`(() => {
      const locale = [...document.querySelectorAll('[data-action="toggle-locale"]')];
      return {
        controls: document.getElementById('controlsBtn').getAttribute('aria-label'),
        views: document.querySelector('#appView header nav').getAttribute('aria-label'),
        locales: locale.map((b) => b.getAttribute('aria-label') + ' @' + b.getAttribute('lang')).join(' | '),
      };
    })()`);
    // The language button is named in the language it switches to, and spoken in it
    assert.deepEqual(header, { controls: "Controls", views: "Views", locales: "切换到中文 @zh-CN | 切换到中文 @zh-CN" });
    await page.waitUntil("document.querySelectorAll('#neighborsCard tbody button').length > 0", "the nearby cells' lock buttons");
    const locks = await page.evaluate<{ names: string[]; disabled: number; unexplained: number }>(`(() => {
      const buttons = [...document.querySelectorAll('#neighborsCard tbody button')];
      return {
        names: [...new Set(buttons.map((b) => b.getAttribute('aria-label')))],
        disabled: buttons.filter((b) => b.disabled).length,
        // One that cannot lock says why, in a description a keyboard user reaches
        unexplained: buttons.filter((b) => b.getAttribute('aria-disabled') === 'true' && !document.getElementById(b.getAttribute('aria-describedby') ?? '')?.textContent?.trim()).length,
      };
    })()`);
    assert.deepEqual(locks, { names: ["Lock to this cell"], disabled: 0, unexplained: 0 });
    // The SMS centre's round buttons are named before any conversation has been drawn
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('.fab-compose') !== null", "the SMS centre");
    assert.deepEqual(
      await page.evaluate<(string | null)[]>("[document.querySelector('.fab-compose').getAttribute('aria-label'), document.querySelector('#smsChatPane form button[type=submit]').getAttribute('aria-label')]"),
      ["New message", "Send (⌘/Ctrl + Enter)"]
    );
  });

  it("reads the carrier aggregation chips as a named list", async () => {
    await signIn(page, live(), DESKTOP);
    await page.waitUntil("document.querySelector('#caCard .fs-ca') !== null", "the carrier chips");
    const ca = await page.evaluate<{ role: string | null; name: string | null; chips: number; items: number }>(`(() => {
      const list = document.querySelector('#caCard .fs-ca');
      return { role: list.getAttribute('role'), name: list.getAttribute('aria-label'), chips: list.children.length, items: list.querySelectorAll(':scope > [role=listitem]').length };
    })()`);
    assert.ok(ca.chips > 0, "the demo router aggregates carriers");
    assert.deepEqual(ca, { role: "list", name: "Carrier aggregation", chips: ca.chips, items: ca.chips });
  });

  it("names each card's eye button by what it reveals, and keeps the name when it is pressed", async () => {
    await signIn(page, live(), DESKTOP);
    const eyes = `[...document.querySelectorAll('#dashboardView button[aria-label^="Show "][aria-pressed]')]`;
    await page.waitUntil(`${eyes}.length === 3`, "the three eye buttons");
    const read = (): Promise<string[]> => page.evaluate<string[]>(`${eyes}.map((b) => b.getAttribute('aria-label') + ': ' + b.getAttribute('aria-pressed'))`);
    const before = await read();
    assert.deepEqual(before.map((line) => line.replace(/: .*/, "")).sort(), ["Show cell details in full", "Show device details in full", "Show network details in full"]);
    const first = before[0]?.replace(/: .*/, "") ?? "";
    const pressed = before[0]?.endsWith("true") ?? false;
    await page.evaluate(`${eyes}.find((b) => b.getAttribute('aria-label') === ${literal(first)}).click(); true`);
    await page.waitUntil(`${eyes}.some((b) => b.getAttribute('aria-label') === ${literal(first)} && b.getAttribute('aria-pressed') === ${literal(String(!pressed))})`, "the toggle flipped, its name kept");
    // Put it back for the tests after this one
    await page.evaluate(`${eyes}.find((b) => b.getAttribute('aria-label') === ${literal(first)}).click(); true`);
    await page.waitUntil(`${eyes}.some((b) => b.getAttribute('aria-label') === ${literal(first)} && b.getAttribute('aria-pressed') === ${literal(String(pressed))})`, "back as it was");
  });

  it("makes its on/off toggles switches named by their words alone", async () => {
    await signIn(page, live(), DESKTOP);
    await page.click('[data-action="open-controls"]');
    const upnp = "[...document.querySelectorAll('#controlsDialog label')].find((label) => label.textContent.trim().startsWith('UPnP'))?.querySelector('input')";
    await page.waitUntil(`${upnp} && !${upnp}.disabled`, "the UPnP switch");
    const shape = await page.evaluate<{ notSwitch: string[]; upnp: string | null; helpInLabel: boolean; hintless: number }>(`(() => {
      const toggles = [...document.querySelectorAll('input.toggle')];
      return {
        notSwitch: toggles.filter((t) => t.getAttribute('role') !== 'switch').map((t) => t.outerHTML.slice(0, 120)),
        upnp: ${upnp}.getAttribute('aria-label'),
        // The "?" link stays beside the words, out of the name
        helpInLabel: ${upnp}.closest('label').querySelector('.fs-help') !== null,
        // A switch's hint is its description, and the id it points at is there
        hintless: [...document.querySelectorAll('#controlsDialog input.toggle[aria-describedby]')].filter((t) => !document.getElementById(t.getAttribute('aria-describedby'))?.textContent.trim()).length,
      };
    })()`);
    assert.deepEqual(shape, { notSwitch: [], upnp: "UPnP", helpInLabel: true, hintless: 0 });
    await closeDialogs(page);
  });

  it("opens the cell lock on its first field, with each field's range as its description", async () => {
    await signIn(page, live(), DESKTOP);
    const field = (i: number): string => `document.querySelectorAll('#cellLockDialog form > label input[type=number]')[${i}]`;
    const shape = (): Promise<{ focus: string; names: (string | null)[]; descriptions: (string | null)[] }> =>
      page.evaluate(`(() => {
        const el = document.activeElement;
        return {
          focus: el.tagName + (el.type === 'number' ? ':' + el.getAttribute('aria-label') : ''),
          names: [${field(0)}.getAttribute('aria-label'), ${field(1)}.getAttribute('aria-label')],
          descriptions: [${field(0)}.getAttribute('aria-describedby'), ${field(1)}.getAttribute('aria-describedby')],
        };
      })()`);
    await page.waitUntil(`[...document.querySelectorAll('#neighborsCard button')].some((b) => b.textContent.includes('Manual lock'))`, "the manual lock button");
    await page.evaluate(`[...document.querySelectorAll('#neighborsCard button')].find((b) => b.textContent.includes('Manual lock')).click(); true`);
    await page.waitUntil(isOpen("cellLockDialog"), "the cell lock dialog");
    // Named by the label's words, not with the range hint under them, which is the description
    assert.deepEqual(await shape(), { focus: "SELECT", names: ["Downlink ARFCN", "Physical cell ID (PCI)"], descriptions: ["clArfcnHint", "clPciHint"] });
    await closeDialogs(page);
    // From a nearby cell's row the cell is filled in, so the focus goes to its channel
    const lockable = "document.querySelector('#neighborsCard tbody button:not([aria-disabled=true])')";
    if (await page.evaluate<boolean>(`${lockable} !== null`)) {
      await page.evaluate(`${lockable}.click(); true`);
      await page.waitUntil(isOpen("cellLockDialog"), "the cell lock dialog for a nearby cell");
      assert.equal((await shape()).focus, "INPUT:Downlink ARFCN");
      await closeDialogs(page);
    }
  });

  it("names its tables and leaves no header cell empty", async () => {
    await signIn(page, live(), DESKTOP);
    await page.waitUntil("document.querySelectorAll('#neighborsCard table, #topologyCard table').length === 2", "both tables");
    const tables = await page.evaluate<{ card: string; caption: string | null; emptyHeaders: number }[]>(`[...document.querySelectorAll('#dashboardView table')].map((t) => ({
      card: t.closest('[id$=Card]').id,
      caption: t.caption?.textContent ?? null,
      emptyHeaders: [...t.querySelectorAll('th')].filter((th) => !th.textContent.trim()).length,
    }))`);
    assert.deepEqual([...tables].sort((a, b) => a.card.localeCompare(b.card)), [
      { card: "neighborsCard", caption: "Nearby cells", emptyHeaders: 0 },
      { card: "topologyCard", caption: "Connected devices", emptyHeaders: 0 },
    ]);
  });

  it("hides every icon from a screen reader, the page's own markup included", async () => {
    await signIn(page, live(), DESKTOP);
    assert.deepEqual(await page.evaluate<string[]>("[...document.querySelectorAll('svg.ico:not([aria-hidden=true])')].map((el) => el.parentElement.outerHTML.slice(0, 120))"), []);
  });

  it("keeps the SMS avatars' initials out of what a screen reader reads", async () => {
    await signIn(page, live(), DESKTOP);
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelectorAll('#smsListPane .avatar-ph').length > 0", "the conversations' avatars");
    assert.equal(await page.evaluate<number>("document.querySelectorAll('.avatar-ph:not([aria-hidden=true])').length"), 0);
  });

  it("shows the settings' loading dots without a live region that would say so on every render", async () => {
    await signIn(page, live(), DESKTOP);
    // Every spinner the dialog draws, caught as it is added (they go as soon as the data is there); the dots beside
    // the words that say the settings are loading are hidden from a screen reader
    await page.evaluate(`(() => {
      window.__spinners = [];
      new MutationObserver((records) => {
        for (const record of records) for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          for (const el of [node, ...node.querySelectorAll('.loading')]) if (el.classList.contains('loading') && el.getAttribute('aria-hidden') !== 'true') window.__spinners.push(el.getAttribute('role') + ':' + el.getAttribute('aria-label'));
        }
      }).observe(document.getElementById('settingsDialog'), { childList: true, subtree: true });
      return true;
    })()`);
    await openSettings(page, "Tokens & AI");
    await openSettings(page, "Audit");
    const seen = await page.evaluate<string[]>("window.__spinners");
    assert.ok(seen.length > 0, "the tabs drew their loading dots");
    assert.deepEqual([...new Set(seen)], ["img:Loading…"]);
    await closeDialogs(page);
  });

  it("wraps the sign-in page's recovery command rather than scrolling it, which a keyboard cannot", async () => {
    await signIn(page, live(), PHONE);
    const style = await page.evaluate<{ whiteSpace: string; overflowX: string }>("(() => { const s = getComputedStyle(document.getElementById('loginModeCommand')); return { whiteSpace: s.whiteSpace, overflowX: s.overflowX }; })()");
    assert.deepEqual(style, { whiteSpace: "pre-wrap", overflowX: "visible" });
  });

  it("draws an opaque focus ring, and full-strength text when more contrast is asked for", async () => {
    await signIn(page, live(), DESKTOP);
    const rules = await page.evaluate<{ ring: string[]; more: string[] }>(`(() => {
      const ring = [];
      const more = [];
      const walk = (list, inMore) => {
        for (const r of list) {
          // A style rule has cssRules too (nesting), so tell it apart by its selector first
          if (r.selectorText !== undefined) {
            if (r.selectorText === ':focus-visible') ring.push(r.style.outlineColor || r.style.outline);
            else if (inMore && r.style.color === 'var(--color-base-content)') more.push(r.selectorText);
          } else if (r.cssRules) walk(r.cssRules, inMore || Boolean(r.media && r.media.mediaText.includes('prefers-contrast: more')));
        }
      };
      for (const sheet of document.styleSheets) walk(sheet.cssRules, false);
      return { ring, more };
    })()`);
    assert.ok(rules.ring.length > 0 && rules.ring.every((value) => !value.includes("transparent")), `the ring: ${rules.ring.join(" | ")}`);
    for (const cls of [".muted", ".faint", ".fs-label"]) assert.ok(rules.more.some((sel) => sel.includes(cls)), `${cls} at full strength in ${rules.more.join(" | ")}`);
  });

  it("sends a reply once, however often Cmd+Enter is pressed while it goes out", async () => {
    const d = live();
    const cpe = d.router.cpe;
    assert.ok(cpe, "the H168-383 world");
    await signIn(page, d);
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-thread-key]') !== null", "the SMS threads");
    // A conversation with a number (a sender name such as a bank's cannot be answered)
    await page.click('#smsListPane [data-thread-key^="+"]');
    // The conversation itself, not just the reply box (which exists before a thread has loaded)
    await page.waitUntil("document.querySelectorAll('#smsChatPane .bubble').length > 0 && document.querySelector('#smsChatPane form textarea') !== null", "the conversation");
    const text = "One reply, sent once";
    const sent = (): number => cpe.outbox.filter((m) => m.content === text).length;
    // Three presses in one task: the first starts the send, a held-key repeat and a second press find it in flight
    await page.evaluate(`(() => {
      const area = document.querySelector('#smsChatPane form textarea');
      area.value = ${JSON.stringify(text)};
      area.dispatchEvent(new Event('input', { bubbles: true }));
      for (let i = 0; i < 3; i++) area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, ctrlKey: true, repeat: i === 1, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await until(() => sent() > 0, "the reply");
    // Typing while it is in flight does not re-arm the button either (an emptied box means it already finished)
    assert.equal(
      await page.evaluate<boolean>(`(() => { const area = document.querySelector('#smsChatPane form textarea'); area.dispatchEvent(new Event('input', { bubbles: true })); return area.form.querySelector('button[type="submit"]').disabled || area.value === ''; })()`),
      true
    );
    // Each send holds the router while it polls send-status, so a second one would land seconds later
    for (const deadline = Date.now() + 8000; Date.now() < deadline && sent() < 2; ) await sleep(200);
    assert.equal(sent(), 1);
    assert.deepEqual(page.exceptions, []);
  });

  it("copies a code from the thread list with Enter on its chip, without opening that thread", async () => {
    const d = live();
    await signIn(page, d);
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-copy-otp]') !== null", "a thread with a code");
    await page.click('#smsListPane [data-thread-key^="+"]');
    await page.waitUntil("document.querySelectorAll('#smsChatPane .bubble').length > 0", "the conversation");
    const active = "document.querySelector('#smsListPane .thread-row.is-active')?.closest('[data-thread-key]')?.dataset.threadKey ?? ''";
    const before = await page.evaluate<string>(active);
    const toasts = await page.evaluate<number>("document.getElementById('toasts').childElementCount");
    await page.evaluate("document.querySelector('#smsListPane [data-copy-otp]').focus(); true");
    // A real key press (trusted), so the chip's own Enter activation can run
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await page.waitUntil(`document.getElementById('toasts').childElementCount > ${toasts}`, "the copy's toast (copied or not allowed)", 5000);
    assert.equal(await page.evaluate<string>(active), before, "the thread with the code did not open");
    assert.deepEqual(page.exceptions, []);
  });

  it("keeps a deleted message in Recently deleted, says so, and restores it into its conversation", async () => {
    const d = live();
    await signIn(page, d);
    await page.click('[data-view="sms"]');
    await page.waitUntil(`document.querySelector('#smsListPane [data-thread-key^="+"]') !== null`, "the conversations");
    await page.click('#smsListPane [data-thread-key^="+"]');
    await page.waitUntil("document.querySelectorAll('#smsChatPane .bubble').length > 0", "the conversation");
    const bubbles = await page.evaluate<number>("document.querySelectorAll('#smsChatPane .bubble').length");
    await page.evaluate(`document.querySelector('#smsChatPane button[aria-label="Delete"]').click(); true`);
    await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
    assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /Recently deleted for 30 days/);
    await page.click("#confirmOk");
    await page.waitUntil(`document.querySelectorAll('#smsChatPane .bubble').length === ${bubbles - 1}`, "the message gone from the conversation");
    await page.waitUntil("document.querySelector('#smsSidebar [data-sms-trash=nav] .count')?.textContent === '1'", "the bin's count");
    assert.equal(d.stack.sms?.listTrash().length, 1);

    await page.click("#smsSidebar [data-sms-trash=nav]");
    await page.waitUntil(`${isOpen("smsTrashDialog")} && document.querySelector('#smsTrashDialog [data-trash=restore]') !== null`, "Recently deleted with the message");
    assert.match(await page.evaluate<string>("document.getElementById('smsTrashDialog').textContent"), /Deleted for good in 29 days|Deleted for good in 30 days/);
    // Emptying the bin loses messages for good, so it asks for a typed word first
    await page.click("#smsTrashDialog [data-trash=purge-all]");
    await page.waitUntil(isOpen("confirmDialog"), "the empty-the-bin confirmation");
    assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /Delete 1 for good/);
    assert.equal(await page.evaluate<boolean>("document.getElementById('confirmOk').disabled"), true, "nothing is deleted before the word is typed");
    await page.click("#confirmCancel");
    await page.waitUntil(`!(${isOpen("confirmDialog")})`, "the confirmation closed");
    assert.equal(d.stack.sms?.listTrash().length, 1, "still in the bin");
    await page.click("#smsTrashDialog [data-trash=restore]");
    await page.waitUntil("document.querySelector('#smsTrashDialog')?.textContent.includes('Nothing deleted recently')", "the bin empty again");
    await page.waitUntil(`document.querySelectorAll('#smsChatPane .bubble').length === ${bubbles}`, "the message back in its conversation");
    assert.ok(await page.evaluate<boolean>("document.getElementById('smsChatPane').textContent.includes('Kept only in FengSui')"), "marked as FengSui's own copy");
    assert.deepEqual(page.exceptions, []);
    await closeDialogs(page);
  });

  it("offers only what the router's SMS interface can do: no send, one delete per conversation", async () => {
    const d = live();
    const sms = d.stack.sms;
    assert.ok(sms, "SMS is on");
    await signIn(page, d);
    await page.click('[data-view="sms"]');
    await page.waitUntil(`document.querySelector('#smsListPane [data-thread-key^="+"]') !== null`, "the conversations");
    await page.click('#smsListPane [data-thread-key^="+"]');
    await page.waitUntil("document.querySelectorAll('#smsChatPane .bubble').length > 0", "the conversation");
    // The demo router is a HiLink one: as a router that cannot send and deletes whole conversations would have listed
    const original = sms.getStatus.bind(sms);
    sms.getStatus = () => ({ ...original(), abilities: { send: false, delete: "conversation", markRead: "router" } });
    try {
      sms.emit("sms:status", sms.getStatus());
      await page.waitUntil("document.querySelector('#smsChatPane [data-sms-delete-thread]') !== null", "the conversation's delete");
      assert.ok(await page.evaluate<boolean>(`[...document.querySelectorAll('#smsChatPane button[aria-label="Delete"]')].every((b) => b.classList.contains('hidden'))`), "no delete on single messages");
      assert.ok(await page.evaluate<boolean>("document.querySelector('#smsChatPane form').classList.contains('hidden')"), "no reply box");
      assert.match(await page.evaluate<string>("document.getElementById('smsChatPane').textContent"), /offers no way to send/);
      assert.ok(await page.evaluate<boolean>("document.querySelector('.fab-compose').classList.contains('hidden')"), "no new message button");

      const bubbles = await page.evaluate<number>("document.querySelectorAll('#smsChatPane .bubble').length");
      const trashed = sms.listTrash().length;
      await page.click("#smsChatPane [data-sms-delete-thread]");
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
      assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), new RegExp(`deletes a whole conversation at a time: all ${bubbles} messages`));
      await page.click("#confirmOk");
      // One request named every message of the conversation
      await until(() => sms.listTrash().length === trashed + bubbles, "the whole conversation in Recently deleted");
      // The conversation is closed, not left open with no messages and a reply box
      await page.waitUntil("[...document.querySelectorAll('#smsChatPane .bubble')].every((b) => b.offsetParent === null)", "the conversation closed");
      assert.match(await page.evaluate<string>("document.getElementById('smsChatPane').textContent"), /No conversation selected/);
      assert.equal(await page.evaluate<number>("document.querySelectorAll('#smsListPane .thread-row.is-active').length"), 0);
      // Put the conversation back for the tests after this one (FengSui's own copies)
      await sms.restoreMessages({ uids: sms.listTrash().slice(0, bubbles).map((m) => m.uid) });
    } finally {
      sms.getStatus = original;
    }
    sms.emit("sms:status", sms.getStatus());
    // The closed conversation's header stays in its hidden pane: what counts is that no delete of a whole conversation is shown
    await page.waitUntil("![...document.querySelectorAll('#smsChatPane [data-sms-delete-thread]')].some((b) => b.offsetParent !== null) && !document.querySelector('.fab-compose').classList.contains('hidden')", "the HiLink router's buttons back");
    assert.deepEqual(page.exceptions, []);
    await closeDialogs(page);
  });

  it("puts a code chip's label back after two quick copies", async () => {
    const d = live();
    assert.ok(chrome, "Chrome is running");
    await chrome.cdp.send("Browser.grantPermissions", { origin: d.baseUrl, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await signIn(page, d);
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-copy-otp]') !== null", "a thread with a code");
    await page.evaluate("document.querySelector('#smsListPane [data-copy-otp]').closest('[data-thread-key]').click(); true");
    const hint = "document.querySelector('#smsChatPane [data-copy-otp] [data-copy-hint]')";
    await page.waitUntil(`${hint} !== null`, "the code in the conversation");
    const label = await page.evaluate<string>(`${hint}.textContent`);
    await page.evaluate(`(() => { const chip = document.querySelector('#smsChatPane [data-copy-otp]'); chip.click(); chip.click(); return true; })()`);
    // Both copies worked (the clipboard is allowed here), so the label said so...
    await page.waitUntil(`${hint}.textContent !== ${JSON.stringify(label)}`, "the copied label", 3000);
    // ...and comes back once the pause is over, not stuck on what the second click read
    await page.waitUntil(`${hint}.textContent === ${JSON.stringify(label)}`, "the label back", 5000);
    await sleep(600);
    assert.equal(await page.evaluate<string>(`${hint}.textContent`), label);
  });

  it("sends a new message once, however often Cmd+Enter is pressed while it goes out", async () => {
    const d = live();
    const cpe = d.router.cpe;
    assert.ok(cpe, "the H168-383 world");
    await signIn(page, d);
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-thread-key]') !== null", "the SMS threads");
    // "N" opens a new message while nothing that takes typing has the focus
    await page.evaluate(`(() => { document.activeElement?.blur?.(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true })); return true; })()`);
    await page.waitUntil(isOpen("newSmsDialog"), "the new message");
    const text = "One new message, sent once";
    const sent = (): number => cpe.outbox.filter((m) => m.content === text).length;
    await page.evaluate(`(() => {
      const dialog = document.getElementById('newSmsDialog');
      const phone = dialog.querySelector('input[type="text"]');
      const content = dialog.querySelector('textarea');
      phone.value = "+447700900123";
      phone.dispatchEvent(new Event('input', { bubbles: true }));
      content.value = ${JSON.stringify(text)};
      content.dispatchEvent(new Event('input', { bubbles: true }));
      for (let i = 0; i < 3; i++) content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, ctrlKey: true, repeat: i === 1, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await until(() => sent() > 0, "the message");
    for (const deadline = Date.now() + 8000; Date.now() < deadline && sent() < 2; ) await sleep(200);
    assert.equal(sent(), 1);
    await closeDialogs(page);
    assert.deepEqual(page.exceptions, []);
  });

  it("shows the SMS list as loading, not empty, until the first listing arrives", async () => {
    await signIn(page, live());
    // A slow daemon: the first listing takes a moment
    await page.evaluate(`(() => {
      const real = window.fetch.bind(window);
      window.fetch = (input, init) => (String(input).includes('/api/sms/threads') ? new Promise((done) => setTimeout(done, 1500)).then(() => real(input, init)) : real(input, init));
      return true;
    })()`);
    await page.click('[data-view="sms"]');
    // The view draws on the next frame, well inside the 1.5 s the listing takes
    await page.waitUntil("document.querySelector('#smsListPane [data-loading][aria-busy=true]') !== null", "the SMS list loading", 1000);
    const text = await page.evaluate<string>("document.getElementById('smsListPane').textContent");
    assert.ok(!text.includes("No conversations yet"), text);
    await page.waitUntil("document.querySelector('#smsListPane [data-thread-key]') !== null", "the SMS threads");
    assert.equal(await page.evaluate<boolean>("document.querySelector('#smsListPane [data-loading]') === null"), true);
    assert.deepEqual(page.exceptions, []);
  });

  it("shows Recently deleted as loading, not empty, until the daemon answers", async () => {
    await signIn(page, live());
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-thread-key]') !== null", "the SMS threads");
    await page.evaluate(`(() => {
      const real = window.fetch.bind(window);
      window.fetch = (input, init) => (String(input).includes('/api/sms/trash') ? new Promise((done) => setTimeout(done, 1500)).then(() => real(input, init)) : real(input, init));
      return true;
    })()`);
    await page.click("#smsSidebar [data-sms-trash=nav]");
    await page.waitUntil(isOpen("smsTrashDialog"), "Recently deleted");
    const state = await page.evaluate<{ loading: boolean; purgeOff: boolean; text: string }>(
      "(() => { const d = document.getElementById('smsTrashDialog'); return { loading: d.querySelector('[data-loading][aria-busy=true]') !== null, purgeOff: d.querySelector('[data-trash=purge-all]').disabled, text: d.textContent }; })()"
    );
    assert.deepEqual([state.loading, state.purgeOff], [true, true]);
    assert.ok(!state.text.includes("Nothing deleted recently"), state.text);
    await page.waitUntil("document.querySelector('#smsTrashDialog [data-loading]') === null", "the list");
    await closeDialogs(page);
    assert.deepEqual(page.exceptions, []);
  });

  it("says the device list is still to come, not that no device is online, before the first read", async () => {
    // No device list yet: the first read fails and no live update brings one
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const real = window.fetch.bind(window);
        window.fetch = (input, init) => (/\\/api\\/topology(\\?|$)/.test(String(input)) ? Promise.reject(new TypeError("offline")) : real(input, init));
        const add = EventSource.prototype.addEventListener;
        EventSource.prototype.addEventListener = function (type, listener, options) { if (type !== "topology") add.call(this, type, listener, options); };
      })();`,
    });
    try {
      await signIn(page, live());
      const text = await page.evaluate<string>("document.getElementById('topologyCard').textContent");
      assert.match(text, /Waiting for the first device list/);
      assert.ok(!text.includes("No devices online"), text);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
    assert.deepEqual(page.exceptions, []);
  });

  it("opens the settings at once, loading, and says in the dialog when they cannot be read", async () => {
    await signIn(page, live());
    // The first read fails after a pause, the second gets through
    await page.evaluate(`(() => {
      const real = window.fetch.bind(window);
      let calls = 0;
      window.fetch = (input, init) => {
        if (!/\\/api\\/console(\\?|$)/.test(String(input))) return real(input, init);
        calls += 1;
        return new Promise((done) => setTimeout(done, 800)).then(() => (calls === 1 ? Promise.reject(new TypeError("offline")) : real(input, init)));
      };
      return true;
    })()`);
    await page.click('[data-action="open-settings"]');
    // Open well before the 800 ms read answers, and loading in the meantime
    await page.waitUntil("document.getElementById('settingsDialog').open", "the settings dialog", 600);
    assert.equal(await page.evaluate<boolean>("document.querySelector('#settingsDialog [data-loading][role=status]') !== null"), true, "loading while the read is out");
    await page.waitUntil("document.querySelector('#settingsDialog [data-settings-retry]') !== null", "the failure in the dialog");
    assert.match(await page.evaluate<string>("document.querySelector('#settingsDialog [role=alert]').textContent"), /The settings could not be loaded/);
    assert.equal(await page.evaluate<boolean>("document.activeElement === document.querySelector('#settingsDialog [data-settings-retry]')"), true, "the retry has the focus");
    await page.click("#settingsDialog [data-settings-retry]");
    await page.waitUntil("document.querySelector('#settingsDialog nav') !== null", "the settings");
    await closeDialogs(page);
    assert.deepEqual(page.exceptions, []);
  });

  it("clears the open conversation while another loads, and goes back to the list when it cannot open", async () => {
    await signIn(page, live());
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelectorAll('#smsListPane [data-thread-key]').length >= 3", "three conversations");
    const keys = await page.evaluate<string[]>("[...document.querySelectorAll('#smsListPane [data-thread-key]')].map((row) => row.dataset.threadKey)");
    const row = (key: string): string => `#smsListPane [data-thread-key=${literal(key)}]`;
    const [first, second, third] = keys;
    assert.ok(first && second && third);
    await page.click(row(first));
    await page.waitUntil("document.querySelectorAll('#smsChatPane .bubble').length > 0", "the first conversation");
    // The next one takes a moment, and the one after that cannot be read at all
    await page.evaluate(`(() => {
      const real = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = String(input);
        if (!url.includes('/api/sms/thread?')) return real(input, init);
        const key = new URLSearchParams(url.split('?')[1]).get('key');
        if (key === ${literal(third)}) return Promise.reject(new TypeError("offline"));
        return new Promise((done) => setTimeout(done, 1500)).then(() => real(input, init));
      };
      return true;
    })()`);
    await page.click(row(second));
    const loading = await page.evaluate<{ bubbles: number; reply: boolean; loading: boolean }>(
      "({ bubbles: [...document.querySelectorAll('#smsChatPane .bubble')].filter((b) => b.offsetParent !== null).length, reply: [...document.querySelectorAll('#smsChatPane form')].some((f) => f.offsetParent !== null), loading: document.querySelector('#smsChatPane [data-loading]')?.offsetParent != null })"
    );
    assert.deepEqual(loading, { bubbles: 0, reply: false, loading: true });
    // The first conversation's bubbles stay in the hidden pane until the next one is drawn: count the shown ones
    await page.waitUntil("[...document.querySelectorAll('#smsChatPane .bubble')].some((b) => b.offsetParent !== null)", "the second conversation");
    assert.equal(await page.evaluate<boolean>("document.querySelector('#smsChatPane [data-loading]') === null"), true, "no loader left behind once it opened");
    await page.click(row(third));
    await page.waitUntil("document.querySelector('#smsChatPane [data-loading]') === null", "the failed open settled");
    const after = await page.evaluate<{ active: number; reply: boolean; view: string | undefined }>(
      "({ active: document.querySelectorAll('#smsListPane .thread-row.is-active').length, reply: [...document.querySelectorAll('#smsChatPane form')].some((f) => f.offsetParent !== null), view: document.getElementById('smsView').dataset.mobileView })"
    );
    assert.deepEqual(after, { active: 0, reply: false, view: "list" });
    assert.deepEqual(page.exceptions, []);
  });

  it("says in a toast when the router refuses a new message, not only in the dialog", async () => {
    await signIn(page, live());
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-thread-key]') !== null", "the SMS threads");
    // The router turns the message down
    await page.evaluate(`(() => {
      const real = window.fetch.bind(window);
      const refused = { ok: false, errorCode: "SMS_SEND_FAILED", message: "send failed", resolvedPhones: ["+447700900123"], result: { ok: false, submitted: false, timedOutWaitingStatus: false, sentPhones: [], failedPhones: ["+447700900123"], failCode: "113018", encoding: "7BIT", segments: 1 } };
      window.fetch = (input, init) => (String(input).includes('/api/sms/send') ? Promise.resolve(new Response(JSON.stringify(refused), { status: 502, headers: { "Content-Type": "application/json" } })) : real(input, init));
      return true;
    })()`);
    await page.click(".fab-compose");
    await page.waitUntil(isOpen("newSmsDialog"), "the new message");
    await page.evaluate(`(() => {
      const dialog = document.getElementById('newSmsDialog');
      const phone = dialog.querySelector('input[type="text"]');
      const content = dialog.querySelector('textarea');
      phone.value = "+447700900123";
      phone.dispatchEvent(new Event('input', { bubbles: true }));
      content.value = "Refused by the router";
      content.dispatchEvent(new Event('input', { bubbles: true }));
      dialog.querySelector('form').requestSubmit();
      return true;
    })()`);
    await page.waitUntil("document.querySelector('#newSmsDialog > .fs-toasts')?.textContent.includes('send failure (code 113018)') === true", "the failure's toast, in the dialog on top");
    assert.equal(await page.evaluate<boolean>(isOpen("newSmsDialog")), true, "the message is kept to send again");
    await closeDialogs(page);
    assert.deepEqual(page.exceptions, []);
  });

  it("asks before a new message loses what was typed, and keeps it open while it sends", async () => {
    const d = live();
    await signIn(page, d);
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-thread-key]') !== null", "the SMS threads");
    const compose = async (text: string): Promise<void> => {
      await page.evaluate(`(() => { document.activeElement?.blur?.(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true })); return true; })()`);
      await page.waitUntil(isOpen("newSmsDialog"), "the new message");
      await page.evaluate(`(() => {
        const dialog = document.getElementById('newSmsDialog');
        const phone = dialog.querySelector('input[type="text"]');
        const content = dialog.querySelector('textarea');
        phone.value = "+447700900123";
        phone.dispatchEvent(new Event('input', { bubbles: true }));
        content.value = ${literal(text)};
        content.dispatchEvent(new Event('input', { bubbles: true }));
        content.focus();
        return true;
      })()`);
    };
    const press = (label: string): Promise<boolean> =>
      page.evaluate<boolean>(`(() => { const b = [...document.querySelectorAll('#newSmsDialog button')].find((x) => x.textContent.trim() === ${literal(label)} || x.getAttribute('aria-label') === ${literal(label)}); b?.click(); return Boolean(b); })()`);
    const escape = async (): Promise<void> => {
      for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    };
    const keep = async (what: string): Promise<void> => {
      await page.waitUntil(isOpen("confirmDialog"), `the question before ${what}`);
      await page.click("#confirmCancel");
      await page.waitUntil(`!${isOpen("confirmDialog")}`, "the question to close");
      assert.equal(await page.evaluate<boolean>(isOpen("newSmsDialog")), true, `${what} keeps the message`);
      assert.equal(await page.evaluate<string>("document.querySelector('#newSmsDialog textarea').value"), "Half a thought");
    };

    await compose("Half a thought");
    assert.equal(await press("Cancel"), true);
    await keep("Cancel");
    assert.equal(await press("Close"), true);
    await keep("the close button");
    await page.evaluate("document.querySelector('#newSmsDialog .modal-backdrop button').click(); true");
    await keep("a click beside the sheet");
    // Escape twice: the browser may close a dialog on the second Escape after a refused one
    await page.evaluate("document.querySelector('#newSmsDialog textarea').focus(); true");
    await escape();
    await keep("Escape");
    await page.evaluate("document.querySelector('#newSmsDialog textarea').focus(); true");
    await escape();
    await keep("a second Escape");
    await press("Cancel");
    await page.waitUntil(isOpen("confirmDialog"), "the question");
    await page.click("#confirmOk");
    await page.waitUntil(`!${isOpen("newSmsDialog")}`, "the message to be dropped");

    // Nothing typed: it closes at once
    await compose("");
    await press("Cancel");
    await page.waitUntil(`!${isOpen("newSmsDialog")}`, "the empty message to close");
    assert.equal(await page.evaluate<boolean>(isOpen("confirmDialog")), false);

    // On its way: closing waits, so the outcome is not lost
    await page.evaluate(`(() => {
      const real = window.fetch;
      window.__release = null;
      window.fetch = (input, init) => String(input).includes('/api/sms/send') ? new Promise((resolve) => { window.__release = () => resolve(real(input, init)); }) : real(input, init);
      return true;
    })()`);
    await compose("Held at the router");
    await page.evaluate("document.querySelector('#newSmsDialog form').requestSubmit(); true");
    await page.waitUntil("typeof window.__release === 'function'", "the send to start");
    await press("Cancel");
    await escape();
    await sleep(300);
    assert.equal(await page.evaluate<boolean>(isOpen("newSmsDialog")), true, "the message stays open while it sends");
    assert.equal(await page.evaluate<boolean>(isOpen("confirmDialog")), false);
    await page.evaluate("window.__release(); true");
    await page.waitUntil(`!${isOpen("newSmsDialog")}`, "the sent message to close");
    assert.deepEqual(page.exceptions, []);
  });

  it("warns that a new message to another country is billed as an international SMS", async () => {
    await signIn(page, live());
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-thread-key]') !== null", "the SMS threads");
    const home = await page.evaluate<string>("fetch('/api/sms/countries').then((r) => r.json()).then((b) => b.defaultCountryCode)");
    const numbers: Record<string, string> = { "+353": "+353830000001", "+44": "+447700900123", "+86": "+8613000000000" };
    const local = numbers[home];
    const abroad = Object.entries(numbers).find(([code]) => code !== home)?.[1];
    assert.ok(local && abroad, `a reserved test number for the SIM's country ${home} and one abroad`);
    await page.evaluate(`(() => { document.activeElement?.blur?.(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true })); return true; })()`);
    await page.waitUntil(isOpen("newSmsDialog"), "the new message");
    const type = (number: string): Promise<boolean> =>
      page.evaluate<boolean>(`(() => { const phone = document.querySelector('#newSmsDialog input[type="text"]'); phone.value = ${literal(number)}; phone.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await type(abroad);
    await page.waitUntil("document.querySelector('#newSmsDialog [data-sms-abroad]') !== null", "the international note");
    assert.match(await page.evaluate<string>("document.querySelector('#newSmsDialog [data-sms-abroad]').textContent"), /International SMS/);
    await type(local);
    await page.waitUntil(`document.querySelector('#newSmsDialog .ico.text-success') !== null`, "the home number's preview");
    assert.equal(await page.evaluate<boolean>("document.querySelector('#newSmsDialog [data-sms-abroad]') === null"), true, "no note for a number at home");
    await closeDialogs(page);
    assert.deepEqual(page.exceptions, []);
  });

  it("holds the reply box while a reply sends, so nothing typed meanwhile is cleared with it", async () => {
    await signIn(page, live());
    await page.click('[data-view="sms"]');
    await page.waitUntil(`document.querySelector('#smsListPane [data-thread-key^="+"]') !== null`, "the conversations");
    await page.click('#smsListPane [data-thread-key^="+"]');
    await page.waitUntil("[...document.querySelectorAll('#smsChatPane form')].some((f) => f.offsetParent !== null)", "the reply box");
    await page.evaluate(`(() => {
      const real = window.fetch;
      window.__release = null;
      window.fetch = (input, init) => String(input).includes('/api/sms/send') ? new Promise((resolve) => { window.__release = () => resolve(real(input, init)); }) : real(input, init);
      const area = document.querySelector('#smsChatPane form textarea');
      area.value = "On my way";
      area.dispatchEvent(new Event('input', { bubbles: true }));
      area.focus();
      area.form.requestSubmit();
      return true;
    })()`);
    await page.waitUntil("typeof window.__release === 'function'", "the reply to start");
    assert.equal(await page.evaluate<boolean>("document.querySelector('#smsChatPane form textarea').readOnly"), true, "the box waits while it sends");
    await page.send("Input.insertText", { text: " and late" });
    assert.equal(await page.evaluate<string>("document.querySelector('#smsChatPane form textarea').value"), "On my way", "nothing is typed into a reply on its way");
    await page.evaluate("window.__release(); true");
    await page.waitUntil("!document.querySelector('#smsChatPane form textarea').readOnly", "the reply to settle");
    assert.equal(await page.evaluate<string>("document.querySelector('#smsChatPane form textarea').value"), "", "the sent reply is cleared");
    assert.deepEqual(page.exceptions, []);
  });

  it("on a phone, the system Back goes from a conversation to the list, not out of the console", async () => {
    await signIn(page, live(), PHONE);
    await page.click('[data-view="sms"]');
    await page.waitUntil(`document.querySelector('#smsListPane [data-thread-key^="+"]') !== null`, "the conversations");
    const mobileView = (): Promise<string | undefined> => page.evaluate<string | undefined>("document.getElementById('smsView').dataset.mobileView");
    const open = async (): Promise<void> => {
      await page.click('#smsListPane [data-thread-key^="+"]');
      await page.waitUntil("document.getElementById('smsView').dataset.mobileView === 'chat' && history.state?.smsChat === true", "the conversation as a step in the history");
    };
    await open();
    // The browser's Back, as the Android key or the iOS edge swipe sends it
    await page.evaluate("history.back(); true");
    await page.waitUntil("document.getElementById('smsView').dataset.mobileView === 'list'", "the list after Back");
    assert.equal(await page.evaluate<string>("location.hash"), "#sms", "still in the console's SMS view");
    assert.equal(await page.evaluate<boolean>(visible("appView")), true);
    // The in-app back button takes the history step off too, so the next Back does not reopen the conversation
    await open();
    const depth = await page.evaluate<number>("history.length");
    await page.click('#smsChatPane button[aria-label="Back"]');
    await page.waitUntil("history.state?.smsChat !== true", "the step taken off");
    assert.equal(await mobileView(), "list");
    assert.equal(await page.evaluate<number>("history.length"), depth, "no step added by going back");
    assert.deepEqual(page.exceptions, []);
  });

  it("says, on a verification code hidden in privacy mode, that copying it copies the whole code", async () => {
    await signIn(page, live());
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-copy-otp]') !== null", "a thread with a code");
    const chip = (): Promise<{ shown: string; title: string }> =>
      page.evaluate<{ shown: string; title: string }>("(() => { const c = document.querySelector('#smsListPane [data-copy-otp]'); return { shown: c.querySelector('.code').textContent, title: c.title }; })()");
    const toggle = async (): Promise<void> => {
      const before = (await chip()).shown;
      await page.evaluate("document.querySelector('#smsListPane button[aria-pressed]').click(); true");
      await page.waitUntil(`document.querySelector('#smsListPane [data-copy-otp] .code')?.textContent !== ${literal(before)}`, "the codes shown the other way");
    };
    if (!(await chip()).shown.includes("•")) await toggle();
    const hidden = await chip();
    assert.match(hidden.shown, /•/);
    assert.equal(hidden.title, "Click to copy: the clipboard gets the full code");
    await toggle();
    const plain = await chip();
    assert.doesNotMatch(plain.shown, /•/);
    assert.equal(plain.title, "Click to copy the code");
    assert.deepEqual(page.exceptions, []);
  });

  it("asks before a new contact takes a number another contact has, and saves once", async () => {
    await signIn(page, live());
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-thread-key]') !== null", "the SMS threads");
    await page.evaluate("[...document.querySelectorAll('#smsSidebar button')].find((b) => b.textContent.trim().startsWith('Contacts')).click(); true");
    await page.waitUntil(isOpen("contactsDialog"), "the contacts");
    const number = "+353830000099";
    const add = async (name: string): Promise<void> => {
      await page.evaluate(`(() => {
        const dialog = document.getElementById('contactsDialog');
        const form = dialog.querySelector('form.space-y-2');
        if (form.classList.contains('hidden')) dialog.querySelector('button[aria-label="New contact"]').click();
        const [nameBox, phoneBox] = form.querySelectorAll('input');
        nameBox.value = ${literal(name)};
        phoneBox.value = ${literal(number)};
        form.requestSubmit();
        return true;
      })()`);
    };
    const named = (name: string): string => `[...document.querySelectorAll('#contactsDialog .font-medium')].some((n) => n.firstChild?.textContent === ${literal(name)})`;
    await add("Test Owner");
    await page.waitUntil(named("Test Owner"), "the first contact saved");
    // The same number as a new contact: asked, and kept as it was on Cancel
    await add("Someone Else");
    await page.waitUntil(isOpen("confirmDialog"), "the question before replacing");
    assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /already belongs to “Test Owner”/);
    await page.click("#confirmCancel");
    await page.waitUntil(isOpen("contactsDialog"), "the contacts again");
    await sleep(300);
    assert.equal(await page.evaluate<boolean>(named("Test Owner")), true, "not replaced");
    // Replace it, with the save held at the daemon: the button waits, so a second press sends nothing more
    await page.evaluate(`(() => {
      const real = window.fetch;
      window.__saves = 0;
      window.__release = null;
      window.fetch = (input, init) => {
        if (!String(input).includes('/api/sms/contacts/upsert')) return real(input, init);
        window.__saves += 1;
        return new Promise((resolve) => { window.__release = () => resolve(real(input, init)); });
      };
      return true;
    })()`);
    await add("Someone Else");
    await page.waitUntil(isOpen("confirmDialog"), "the question before replacing");
    await page.click("#confirmOk");
    await page.waitUntil("typeof window.__release === 'function'", "the save to start");
    assert.equal(await page.evaluate<boolean>("document.querySelector('#contactsDialog form.space-y-2 button[type=\"submit\"]').disabled"), true, "Save waits for the answer");
    await page.evaluate("document.querySelector('#contactsDialog form.space-y-2').requestSubmit(); true");
    await page.evaluate("window.__release(); true");
    await page.waitUntil(named("Someone Else"), "the contact renamed");
    assert.equal(await page.evaluate<number>("window.__saves"), 1);
    // Leave the book as it was for the tests after this one
    await page.evaluate(`(() => { const row = [...document.querySelectorAll('#contactsDialog .group')].find((r) => r.textContent.includes('Someone Else')); row.querySelector('button[aria-label="Delete contact"]').click(); return true; })()`);
    await page.waitUntil(isOpen("confirmDialog"), "the delete question");
    await page.click("#confirmOk");
    await page.waitUntil(`!(${named("Someone Else")})`, "the test contact deleted");
    await closeDialogs(page);
    assert.deepEqual(page.exceptions, []);
  });

  it("says what a vCard import would add before it changes the contacts", async () => {
    await signIn(page, live());
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-thread-key]') !== null", "the SMS threads");
    await page.evaluate("[...document.querySelectorAll('#smsSidebar button')].find((b) => b.textContent.trim().startsWith('Contacts')).click(); true");
    await page.waitUntil(isOpen("contactsDialog"), "the contacts");
    const vcf = ["BEGIN:VCARD", "VERSION:3.0", "FN:Imported Test", "TEL:+353830000098", "END:VCARD"].join("\r\n");
    const choose = (): Promise<boolean> =>
      page.evaluate<boolean>(`(() => {
        const input = document.querySelector('#contactsDialog input[type="file"]');
        const files = new DataTransfer();
        files.items.add(new File([${literal(vcf)}], "phone.vcf", { type: "text/vcard" }));
        input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
    const listed = "[...document.querySelectorAll('#contactsDialog .font-medium')].some((n) => n.firstChild?.textContent === 'Imported Test')";
    await choose();
    await page.waitUntil(isOpen("confirmDialog"), "the question before the import");
    assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /phone\.vcf: 1 new, and 0 with a number already saved/);
    await page.click("#confirmCancel");
    await page.waitUntil(isOpen("contactsDialog"), "the contacts again");
    await sleep(300);
    assert.equal(await page.evaluate<boolean>(listed), false, "nothing imported on Cancel");
    await choose();
    await page.waitUntil(isOpen("confirmDialog"), "the question before the import");
    await page.click("#confirmOk");
    await page.waitUntil(listed, "the imported contact");
    await page.evaluate(`(() => { const row = [...document.querySelectorAll('#contactsDialog .group')].find((r) => r.textContent.includes('Imported Test')); row.querySelector('button[aria-label="Delete contact"]').click(); return true; })()`);
    await page.waitUntil(isOpen("confirmDialog"), "the delete question");
    await page.click("#confirmOk");
    await page.waitUntil(`!(${listed})`, "the test contact deleted");
    await closeDialogs(page);
    assert.deepEqual(page.exceptions, []);
  });

  it("keeps the page still behind a modal dialog: the drawer and the settings contain their scroll", async () => {
    const d = live();
    await signIn(page, d);
    // overflow: hidden makes the dialog a scroll container (daisyUI's clip makes none), so its overscroll-behavior applies
    const contained = (id: string) =>
      page.evaluate<string[]>(
        `(() => { const dialog = document.getElementById(${literal(id)}); const box = dialog.querySelector('.modal-box'); const own = getComputedStyle(dialog); const backdrop = getComputedStyle(dialog, '::backdrop'); return [own.overflowY, own.overscrollBehaviorY, box ? getComputedStyle(box).overscrollBehaviorY : 'no box', backdrop.overflowY, backdrop.overscrollBehaviorY]; })()`
      );
    await page.click('[data-action="open-controls"]');
    await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
    assert.deepEqual(await contained("controlsDialog"), ["hidden", "contain", "contain", "hidden", "contain"]);
    await closeDialogs(page);
    await openSettings(page, "Device");
    assert.deepEqual(await contained("settingsDialog"), ["hidden", "contain", "contain", "hidden", "contain"]);
    await closeDialogs(page);
    assert.deepEqual(page.exceptions, []);
  });

  it("fits a phone screen without scrolling sideways", async () => {
    await signIn(page, live(), PHONE);
    const overflow: string[] = [];
    const measure = async (where: string): Promise<void> => {
      const px = await sidewaysOverflow(page);
      if (px > 0) overflow.push(`${where}: ${px}px`);
    };
    await measure("dashboard");
    for (const tab of SETTINGS_TABS) {
      await openSettings(page, tab);
      await measure(`settings → ${tab}`);
    }
    await closeDialogs(page);
    await page.click('[data-action="open-controls"]');
    await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
    await measure("controls");
    await closeDialogs(page);
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('#smsListPane [data-thread-key]') !== null", "the SMS threads");
    await measure("SMS");
    assert.deepEqual(overflow, []);
  });

  it("shows another model's writes on by default, turns one off with a click, and asks once before turning it back on", async () => {
    const other = await world({ scenario: "unverified" });
    try {
      await signIn(page, other);
      // The header names the model as not verified, and no longer as read-only
      await page.waitUntil("document.getElementById('readOnlyBadge').title.includes('B535-232')", "the model badge");
      assert.equal(await page.evaluate<string>("document.querySelector('#readOnlyBadge [data-role=text]').textContent"), "Unverified model");
      assert.doesNotMatch(await page.evaluate<string>("document.getElementById('readOnlyBadge').title"), /read-only|locked/i);
      await openSettings(page, "Device");
      const row = (feature: string, rest = ""): string => `document.querySelector('#settingsDialog li[data-feature=${feature}]${rest}')`;
      await page.waitUntil(`${row("bandLock", " input")} !== null`, "the experimental writes");
      assert.equal(await page.evaluate<boolean>(`${row("bandLock", " input")}.checked`), true, "on by default");
      assert.match(await page.evaluate<string>(`${row("bandLock")}.textContent`), /never checked on a real router/, "said at the switch");
      assert.equal(await page.evaluate<boolean>(`${row("cellLock", " input")} === null`), true, "no switch for a write FengSui has nothing for on this model");
      assert.match(await page.evaluate<string>("document.querySelector('#settingsDialog [data-role=writes]').textContent"), /^Writes: 8 available \(never checked on a real router\)$/);
      // Its row of Supported devices, worked out by the daemon, with a link to the brand's section
      const support = "document.querySelector('#settingsDialog [data-support=huawei]')";
      assert.match(await page.evaluate<string>(`${support}.textContent`), /The row of “B535-232”/);
      assert.equal(await page.evaluate<number>(`${support}.querySelectorAll('li[data-mark]').length`), FEATURE_COLUMNS.length, "a mark per console module");
      assert.equal(await page.evaluate<string>(`${support}.querySelector('li[data-mark="△"]').title`), "partly, or with a condition");
      assert.equal(await page.evaluate<string>(`${support}.querySelector('a[href*="supported-devices"]').getAttribute('href')`), "https://fengsui.iocky.com/en/docs/supported-devices/#brand-huawei");
      // The device report, with what it found per feature summed up above it
      await page.clickText("#settingsDialog button", "Create device report");
      await page.waitUntil("document.querySelector('#settingsDialog [data-role=report-summary]') !== null", "the report's summary");
      assert.match(await page.evaluate<string>("document.querySelector('#settingsDialog [data-role=report-summary] [data-result=works]').textContent"), /^\d+ work: Signal/);

      await page.click("#settingsDialog li[data-feature=bandLock] input");
      await until(() => other.stack.settings.disabledWrites.some((entry) => entry.feature === "bandLock"), "turned off");
      await page.waitUntil(`${row("bandLock", "[data-state=disabled] input")}?.checked === false && !${row("bandLock", " input")}.disabled`, "shown as off");
      assert.equal(await page.evaluate<boolean>(isOpen("confirmDialog")), false, "no dialog: nothing to type, nothing to consent to");
      assert.equal(other.stack.scheduler.device.writeAccess("bandLock"), "disabled", "the gate refuses it from now on");
      assert.match(await page.evaluate<string>("document.querySelector('#settingsDialog [data-role=writes]').textContent"), /^Writes: 7 available/);

      // Back on opens the write again on a model nobody verified: asked once, and a "no" leaves it off
      await page.click("#settingsDialog li[data-feature=bandLock] input");
      await page.waitUntil(isOpen("confirmDialog"), "the turn-back-on confirmation");
      assert.match(await page.evaluate<string>("document.getElementById('confirmDialog').textContent"), /Check the status of this write on the B535-232.*FengSui and AI agents can make this write again/);
      await page.click("#confirmCancel");
      await page.waitUntil(`!(${isOpen("confirmDialog")}) && ${row("bandLock", " input")}.checked === false`, "left off");
      assert.equal(other.stack.scheduler.device.writeAccess("bandLock"), "disabled");
      await page.click("#settingsDialog li[data-feature=bandLock] input");
      await page.waitUntil(isOpen("confirmDialog"), "the turn-back-on confirmation");
      await page.click("#confirmOk");
      await until(() => other.stack.settings.disabledWrites.length === 0, "turned back on");
      await page.waitUntil(`${row("bandLock", "[data-state=enabled] input")}?.checked === true`, "shown as on");
      assert.equal(other.stack.scheduler.device.writeAccess("bandLock"), "experimental");
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      await other.close();
    }
  });

  it("lets the owner allow AI agents to test the router: the switch on every model, the prompt where there are writes to test", async () => {
    // The verified model: the switch (the read-only endpoint probe), no write test to walk an agent through
    const d = live();
    await signIn(page, d);
    await openSettings(page, "Device");
    await page.waitUntil(`document.querySelector('#settingsDialog [data-agent-test=section] select[data-setting="agentExperimental"]') !== null`, "the switch");
    assert.equal(await page.evaluate<boolean>("document.querySelector('#settingsDialog [data-agent-test=prompt]') === null"), true);
    await closeDialogs(page);

    const other = await world({ scenario: "unverified" });
    try {
      await signIn(page, other);
      await openSettings(page, "Device");
      const pre = "document.querySelector('#settingsDialog [data-agent-test=prompt] pre')";
      await page.waitUntil(`${pre}?.textContent.includes('B535-232')`, "the prompt for this model");
      const prompt = await page.evaluate<string>(`${pre}.textContent`);
      assert.match(prompt, /probe_router_endpoints/);
      assert.match(prompt, /github\.com\/cky008\/cpe-dash\/issues\/new/);
      await page.evaluate(`(() => { const s = document.querySelector('#settingsDialog select[data-setting="agentExperimental"]'); s.value = '0'; s.dispatchEvent(new Event('change')); return true; })()`);
      await until(() => other.stack.settings.behaviourOverrides.agentExperimental === true, "the switch saved");
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      await other.close();
    }
  });

  it("refuses an older agent confirmation if another tab enables access writes", async () => {
    const other = await world({ scenario: "security" });
    try {
      assert.ok(chrome);
      await chrome.cdp.send("Browser.grantPermissions", { origin: other.baseUrl, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
      await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      const { settings, scheduler, agentTest } = other.stack;
      const agent = settings.createToken({ name: "Example agent", permissions: ["sms-read"], lifetimeDays: 1 }).record;
      agentTest.noteAgentCall(agent.id);
      for (const feature of ["firewallMacFilter", "ipFilter", "domainFilter", "dhcpReservation"] as const) {
        settings.disableWrite("HiLink Lab", feature);
      }
      scheduler.device.setDisabledWrites(settings.disabledWrites);
      await signIn(page, other);
      await openSettings(page, "Device");
      await page.click("#settingsDialog [data-agent-test=prompt] .btn-primary");
      await page.waitUntil(isOpen("confirmDialog"), "pending agent confirmation");
      assert.ok(!agentTest.status().plan.settings.includes("agentAccessControl"));
      const previous = settings.behaviourOverrides;
      settings.enableWrite("HiLink Lab", "firewallMacFilter");
      scheduler.device.setDisabledWrites(settings.disabledWrites);
      assert.ok(agentTest.status().plan.settings.includes("agentAccessControl"));
      await page.click("#confirmOk");
      await page.waitUntil("!document.getElementById('confirmDialog').open && document.querySelector('#settingsDialog [data-agent-test=prompt] .btn-primary:not(:disabled)') && document.body.textContent.includes('permissions changed')", "review new grants", 3500);
      assert.equal(settings.agentTest, null);
      assert.deepEqual(settings.behaviourOverrides, previous);
      assert.deepEqual(settings.listTokens().find(t => t.id === agent.id)?.permissions, ["sms-read"]);
    } finally { await page.send("Emulation.setFocusEmulationEnabled", { enabled: false }); await other.close(); }
  });

  it("starts an agent's test with one confirmation, SMS and the agent's token included, copies the prompt, and ends it with one click", async () => {
    const other = await world({ scenario: "unverified" });
    try {
      assert.ok(chrome, "Chrome is running");
      await chrome.cdp.send("Browser.grantPermissions", { origin: other.baseUrl, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
      await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      // The agent is connected with the read-only token of the connection guide
      const agent = other.stack.settings.createToken({ name: "Claude", permissions: ["sms-read"], lifetimeDays: 1 }).record;
      other.stack.agentTest.noteAgentCall(agent.id);
      await signIn(page, other);
      await openSettings(page, "Device");
      const start = "#settingsDialog [data-agent-test=prompt] .btn-primary";
      await page.waitUntil(`document.querySelector(${JSON.stringify(start)})?.textContent.includes('Copy prompt and start test')`, "the one-click start");
      assert.equal(await page.evaluate<string>("document.querySelector('#settingsDialog [data-agent-test=token]').value"), agent.id, "the agent's token is chosen");
      await page.click(start);
      await page.waitUntil(isOpen("confirmDialog"), "one confirmation");
      const body = await page.evaluate<string>("document.getElementById('confirmBody').textContent");
      for (const item of ["Let AI agents test this router", "Let agents change the router", "The token “Claude”: may change the router", "never checked on a real one", "End test"]) {
        assert.ok(body.includes(item), item);
      }
      assert.doesNotMatch(body, /Experimental writes:/, "the test turns no write on: they are on already");
      // SMS is in unless the owner unticks it
      assert.equal(await page.evaluate<boolean>("!document.getElementById('confirmCheckRow').classList.contains('hidden') && document.getElementById('confirmCheckInput').checked"), true, "SMS ticked");
      assert.match(await page.evaluate<string>("document.getElementById('confirmCheckLabel').textContent"), /^Also test SMS: .*at most 10 an hour/);
      await page.click("#confirmOk");
      await until(() => other.stack.settings.agentTest !== null, "the test started");
      assert.deepEqual(other.stack.settings.behaviourOverrides, { agentExperimental: true, agentWrites: true, agentSms: "full", agentSmsSendPolicy: "any" });
      assert.equal(other.stack.settings.disabledWrites.length, 0, "no write's switch was touched");
      assert.deepEqual(other.stack.settings.listTokens().find((t) => t.id === agent.id)?.permissions, ["sms-read", "control", "sms-write"]);
      assert.match(await page.evaluate<string>("navigator.clipboard.readText()"), /^Please test how FengSui works with this router[\s\S]*\nThe router: Huawei \(HiLink[^)]*\), model B535-232, firmware /, "the prompt for this router is copied");
      await page.waitUntil("document.querySelector('#settingsDialog [data-agent-test=status]')?.textContent.includes('Ending the test puts back')", "the test in progress");
      assert.equal(await page.evaluate<boolean>("document.querySelector('#settingsDialog [data-agent-test=token]') === null"), true, "nothing left to choose");

      await page.clickText("#settingsDialog [data-agent-test=prompt] button", "End test");
      await until(() => other.stack.settings.agentTest === null, "the test ended");
      assert.deepEqual([other.stack.settings.behaviourOverrides, other.stack.settings.disabledWrites], [{}, []]);
      assert.equal(other.stack.scheduler.device.writeAccess("bandLock"), "experimental", "ending the test leaves the writes on");
      assert.deepEqual(other.stack.settings.listTokens().find((t) => t.id === agent.id)?.permissions, ["sms-read"]);
      await page.waitUntil(`document.querySelector(${JSON.stringify(start)})?.textContent.includes('Copy prompt and start test')`, "ready to start again");

      // Unticked, SMS stays out: the rest goes on
      await page.click(start);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation again");
      await page.evaluate("(() => { const box = document.getElementById('confirmCheckInput'); box.click(); return box.checked; })()");
      await page.click("#confirmOk");
      await until(() => other.stack.settings.agentTest !== null, "the test started without SMS");
      assert.deepEqual(other.stack.settings.behaviourOverrides, { agentExperimental: true, agentWrites: true });
      assert.deepEqual(other.stack.settings.listTokens().find((t) => t.id === agent.id)?.permissions, ["sms-read", "control"]);
      assert.equal(other.stack.settings.agentTest?.sms, false);
      // The daemon has the test before the page shows its answer: wait for the button, not just the daemon
      await page.waitUntil("[...document.querySelectorAll('#settingsDialog [data-agent-test=prompt] button')].some((b) => b.textContent.includes('End test'))", "the test in progress again");
      await page.clickText("#settingsDialog [data-agent-test=prompt] button", "End test");
      await until(() => other.stack.settings.agentTest === null, "ended again");
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      await other.close();
    }
  });

  it("puts the reminder in a system notification while the console is in a background tab, and a click on it reads the reminder", async () => {
    const other = await world({ scenario: "unverified" });
    try {
      other.stack.agentTest.begin({ model: "B535-232", revision: other.stack.agentTest.status().plan.revision });
      await signIn(page, other);
      // A tab in the background whose notifications are allowed: stand-ins record what the page shows
      await page.evaluate(`(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        window.__notices = [];
        window.Notification = class {
          static permission = 'granted';
          static requestPermission() { return Promise.resolve('granted'); }
          constructor(title, options) { this.title = title; this.options = options; this.listeners = {}; window.__notices.push(this); }
          addEventListener(name, fn) { this.listeners[name] = fn; }
          close() { this.closed = true; }
        };
        return true;
      })()`);
      const record = other.stack.settings.agentTest;
      assert.ok(record);
      other.stack.settings.setAgentTest({ ...record, lastActivityAtIso: new Date(Date.now() - 4 * 3_600_000).toISOString() });
      other.stack.agentTest.check();
      await page.waitUntil("window.__notices.length === 1", "the system notification");
      assert.equal(await page.evaluate<string>("window.__notices[0].title"), "FengSui · Settings from the AI agent test are still on");
      assert.match(await page.evaluate<string>("window.__notices[0].options.body"), /^What the AI agent test turned on is still on \(B535-232\)/);
      assert.equal(other.stack.settings.agentTest?.acknowledgedAtIso, null, "a notification is not a read");
      await page.evaluate("window.__notices[0].listeners.click(); true");
      await page.waitUntil(isOpen("alertsDialog"), "the alerts it opens");
      await until(() => other.stack.settings.agentTest?.acknowledgedAtIso !== null, "the reminder read");
      assert.deepEqual(page.exceptions, []);
      await closeDialogs(page);
    } finally {
      await other.close();
    }
  });

  it("names the page's live updates in words where there is room, and draws no bare dot where there is not", async () => {
    const d = live();
    const pill = (): Promise<{ display: string; text: string; labelWidth: number; title: string }> =>
      page.evaluate(
        `(() => { const el = document.getElementById('ssePill'); const label = el.querySelector('[data-role=text]'); return { display: getComputedStyle(el).display, text: label.textContent, labelWidth: Math.round(label.getBoundingClientRect().width), title: el.title }; })()`
      );
    // A wide screen: the pill with its label
    await signIn(page, d, { width: 1600, height: 900, scale: 1, mobile: false });
    await page.waitUntil("document.querySelector('#ssePill [data-role=text]').textContent === 'Live updates'", "the live stream");
    const wide = await pill();
    assert.notEqual(wide.display, "none");
    assert.deepEqual([wide.text, wide.title], ["Live updates", "Live updates · The page updates by itself; no need to reload"]);
    assert.ok(wide.labelWidth > 40, `the label is drawn (${wide.labelWidth}px)`);
    // A medium screen has no room for the label: while the page is live, no pill at all (it used to be a dot alone)
    await signIn(page, d, { width: 1280, height: 800, scale: 1, mobile: false });
    await page.waitUntil("document.querySelector('#ssePill [data-role=text]').textContent === 'Live updates'", "the live stream");
    assert.equal((await pill()).display, "none");
    // Not receiving updates is said there, in words
    await page.evaluate("(() => { const el = document.getElementById('ssePill'); el.classList.remove('2xl:inline-flex'); el.classList.add('lg:inline-flex'); el.querySelector('[data-role=text]').textContent = 'Live updates: reconnecting'; return true; })()");
    const stale = await pill();
    assert.notEqual(stale.display, "none");
    assert.ok(stale.labelWidth > 40, `the label is drawn (${stale.labelWidth}px)`);
    assert.deepEqual(page.exceptions, []);
  });

  it("offers every brand under Settings → Router, and says what FengSui reads and changes on the one chosen", async () => {
    await signIn(page, live());
    await openSettings(page, "Router");
    const brand = "document.querySelector('#settingsDialog select[data-field=brand]')";
    const options = await page.evaluate<Array<[string, string]>>(`[...${brand}.options].map((o) => [o.value, o.textContent])`);
    assert.deepEqual(options.map(([value]) => value), ["auto", "huawei", "zte-goform", "zte-zwrt", "pinsu", "tozed", "fiberhome", "nradio", "dlink", "tplink", "openwrt"]);
    assert.deepEqual(options.filter(([value]) => value === "dlink" || value === "tplink").map(([, label]) => label), ["D-Link (DWR series 4G routers)", "TP-Link (Archer MR and NX series, Deco 5G)"]);
    const choose = async (value: string): Promise<{ note: string; users: number; address: string }> => {
      await page.evaluate(`(() => { const el = ${brand}; el.value = ${literal(value)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      await page.waitUntil(`${brand}.value === ${literal(value)}`, `the ${value} brand`);
      return page.evaluate(
        `(() => { const d = document.getElementById('settingsDialog'); return { note: d.querySelector('[data-note]')?.textContent ?? '', users: d.querySelectorAll('input[autocomplete=username]').length, address: d.querySelector('input[autocomplete=off]')?.placeholder ?? '' }; })()`
      );
    };
    // The verified router's brand needs no note
    const stored = await page.evaluate<string>(`${brand}.value`);
    assert.equal((await choose("huawei")).note, "");
    // D-Link: what its interface has, and neither a lock nor nearby cells
    const dlink = await choose("dlink");
    assert.match(dlink.note, /you can see: Signal and traffic, Connected devices, Read SMS, SIM card\. It can change: .*Reboot.*Access point \(APN\), USSD\./);
    assert.doesNotMatch(dlink.note, /Band lock|Cell lock|Nearby cells|off by default/);
    assert.match(dlink.note, /on by default, each is sent once and read back/);
    assert.deepEqual([dlink.users, dlink.address], [1, "http://192.168.0.1"]);
    // TP-Link: its page asks for a password only, so the form has no user name
    const tplink = await choose("tplink");
    assert.match(tplink.note, /It can change: Send and manage SMS, Band lock, Cell lock, Reboot.*Data limit.*USSD\./);
    assert.deepEqual([tplink.users, tplink.address], [0, "http://192.168.1.1"]);
    // A brand with locks still names them
    assert.match((await choose("openwrt")).note, /Band lock, Cell lock/);
    await choose(stored);
    await closeDialogs(page);
    assert.deepEqual(page.exceptions, []);
  });

  it("keeps every header button on screen at any width, in both languages, however long the status pills get", async () => {
    // The longest header: a model nobody verified whose owner turned every write off (the badge says both)
    const other = await world({ scenario: "unverified" });
    const offscreen: string[] = [];
    try {
      const deadline = Date.now() + 8000;
      while (other.stack.scheduler.device.writeState("bandLock") !== "enabled") {
        assert.ok(Date.now() < deadline, "the router is identified");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      for (const feature of ["bandLock", "reboot", "reconnect", "mobileData", "smsWrite"] as const) other.stack.settings.disableWrite("B535-232", feature);
      other.stack.scheduler.device.setDisabledWrites(other.stack.settings.disabledWrites);
      for (const locale of ["en", "zh-CN"]) {
        for (const width of [640, 768, 1024, 1180, 1280, 1366]) {
          await signIn(page, other, { width, height: 800, scale: 1, mobile: false });
          await page.evaluate(`localStorage.setItem("fengsui.locale", ${JSON.stringify(locale)}); true`);
          await page.goto(`${other.baseUrl}/`);
          await page.waitUntil(visible("appView"), "the console");
          await page.waitUntil("document.getElementById('readOnlyBadge').offsetWidth > 0 && document.querySelector('#readOnlyBadge [data-role=text]').textContent !== ''", "the model badge");
          const over = await page.evaluate<number>("Math.round(Math.max(0, ...[...document.querySelectorAll('.fs-header button, .fs-header a')].map((el) => el.getBoundingClientRect().right - window.innerWidth)))");
          if (over > 0) offscreen.push(`${locale} ${width}px: ${over}px`);
        }
      }
      assert.deepEqual(offscreen, []);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await page.evaluate(`localStorage.setItem("fengsui.locale", "en"); true`).catch(() => undefined);
      await other.close();
    }
  });
});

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
      assert.match(drawer, /Reboot router/);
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
      assert.match(text, /never checked on a real router/);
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
      // What ZTE's goform pages have: no airplane switch, no counters to clear
      assert.deepEqual(await page.evaluate<string[]>(cellularRows), ["networkMode", "operatorSelect", "simSlot", "simPin", "roaming", "apn", "dataLimit", "ussd"]);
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
      await page.click('[data-action="open-controls"]');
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
    const drawer = async (): Promise<{ titles: string[]; nrField: boolean; text: string }> => {
      await page.click('[data-action="open-controls"]');
      await page.waitUntil(isOpen("controlsDialog"), "the controls drawer");
      await page.waitUntil("!document.querySelector('#controlsDialog .loading')", "the drawer's sections");
      return await page.evaluate<{ titles: string[]; nrField: boolean; text: string }>(
        `({ titles: [...document.querySelectorAll('#controlsDialog section > h4')].map((h) => h.textContent.trim().replace(/\\?$/, "")), nrField: document.querySelector('#controlsDialog input[data-bands="nr"]') !== null, text: document.getElementById('controlsDialog').textContent })`
      );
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
      await page.waitUntil(`[...document.querySelectorAll('#controlsDialog section')].find((s) => s.querySelector('h4')?.textContent.trim().startsWith('Security'))?.querySelector('input[type=checkbox]:not([disabled])') !== null`, "a switch to use");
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
