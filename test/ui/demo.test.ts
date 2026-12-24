import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import type http from "node:http";
import { serveDemoAssets } from "../../scripts/demo-assets.ts";
import path from "node:path";
import { describe, it } from "node:test";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { setup, step, teardown } from "./hooks.ts";

/**
 * The live demo as visitors get it: `build-web.ts --demo` (its size limit included), served as static
 * files, opened in a headless Chrome. The page runs FengSui's own services in front of a demo router;
 * the Node built-ins those use are the demo's stand-ins (web/src/demo/node/), which only a browser
 * runs, so this is where they are tested together. Nothing leaves the page.
 */

const ROOT = path.resolve(import.meta.dirname, "..", "..");
/** A call to the page's own back end (what the console's `fetch` reaches), answered as JSON. */
function api(method: "GET" | "POST", route: string, body?: unknown): string {
  const init = method === "POST" ? `{ method: "POST", body: ${JSON.stringify(JSON.stringify(body ?? {}))} }` : "{}";
  return `window.__fengsuiDemo.fetch(${JSON.stringify(route)}, ${init}).then(async (r) => ({ status: r.status, json: await r.json() }))`;
}

interface Answer {
  status: number;
  json: Record<string, unknown> & { ok?: boolean; errorCode?: string };
}

describe("the live demo in a browser", () => {
  let server: http.Server | null = null;
  let base = "";
  let chrome: ChromeHandle | null = null;

  setup(async () => {
    const build = spawnSync(process.execPath, ["--experimental-strip-types", path.join(ROOT, "scripts", "build-web.ts"), "--demo"], { cwd: ROOT, encoding: "utf8", timeout: 180_000 });
    assert.equal(build.status, 0, `the demo build failed:\n${build.stdout}\n${build.stderr}`);
    server = await step("the demo's static server", serveDemoAssets);
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    chrome = await step("headless Chrome", () => launchChrome());
  });

  teardown(async () => {
    try {
      const runningChrome = chrome;
      if (runningChrome) await step("closing Chrome", () => closeChrome(runningChrome));
    } finally {
      server?.close();
    }
  });

  it("ships the HTML template's notices intact", async () => {
    const template = fs.readFileSync(path.join(ROOT, "web", "index.html"), "utf8");
    const notices = template.match(/<!--[\s\S]*?-->/g) ?? [];
    assert.ok(notices.some((notice) => notice.includes("Lucide")), "the icon attribution is present");
    const response = await fetch(base);
    assert.equal(response.status, 200);
    const html = await response.text();
    for (const notice of notices) assert.ok(html.includes(notice), notice);
  });

  async function open(query: string): Promise<Page> {
    assert.ok(chrome, "Chrome is running");
    const page = await openPage(chrome);
    await page.goto(`${base}/${query}`);
    await page.evaluate(`localStorage.setItem("fengsui.locale", "en"); true`);
    await page.goto(`${base}/${query}`);
    await page.waitUntil("document.querySelector('#operatorCard')?.textContent?.length > 40", "the router's telemetry", 30_000);
    return page;
  }

  it("opens on each demo router with live readings, nothing to sign in to and no script error", async () => {
    for (const [query, model] of [["", "H168-383"], ["?router=security", "HiLink Lab"], ["?router=other", "B535-232"], ["?router=zte", "MU5001"], ["?router=dlink", "DWR-961"]] as const) {
      const page = await open(query);
      const profile = await page.evaluate<Answer>(api("GET", "/api/device/profile"));
      assert.equal((profile.json["profile"] as { identity: { model: string } }).identity.model, model, query || "the H168-383");
      assert.match(await page.evaluate<string>("document.body.textContent"), /Demo mode/);
      assert.deepEqual(page.exceptions, [], `${query || "the H168-383"}: no script error`);
    }
  });

  it("keeps the demo links clear of the close button and the analysis shortcut compact on a narrow phone", async () => {
    const page = await open("?router=security");
    await page.viewport({ width: 320, height: 740, mobile: true, scale: 1 });
    const good = await page.evaluate<boolean>(`(() => {
      const close = document.querySelector('#demoNotice button').getBoundingClientRect();
      const links = [...document.querySelectorAll('#demoNotice a')];
      const hint = document.querySelector('#analysisCard [data-i18n="nav.analysis_hint"]');
      return links.length > 1 && links.every(a => a.getBoundingClientRect().right <= close.left) &&
        hint.offsetHeight <= 2 * parseFloat(getComputedStyle(hint).lineHeight);
    })()`);
    assert.ok(good);
  });

  it("reads the illustrated 2026 cards vertically and links to the correct day in both languages", async () => {
    assert.ok(chrome);
    const page = await openPage(chrome);
    await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `
      const clock = Date.now, offset = new Date(2026, 11, 21, 12).getTime() - clock();
      Date.now = () => clock() + offset;
      localStorage.setItem("fengsui.locale","zh-CN");` });
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await page.viewport({ width: 390, height: 844, mobile: true, scale: 1 });
    await page.goto(`${base}/?router=security#year`);
    await page.waitUntil(`document.querySelector("#yearView [data-year=create]:enabled")`, "December edition", 30_000);
    assert.deepEqual((await page.evaluate<Answer>(api("GET", "/api/year-reports"))).json["reports"], []);
    assert.ok(!await page.evaluate<boolean>("!!document.querySelector('#confirmDialog[open]')"));
    await page.click("#yearView .yr-menu summary");
    await page.click("#yearView [data-year=create]");
    await page.waitUntil(`document.querySelector("#confirmDialog[open]")`, "confirmed only");
    await page.click("#confirmOk");
    await page.waitUntil(`!!document.querySelector("#yearView [data-year=copies]")?.value`, "saved a copy");
    await page.waitUntil(`document.querySelectorAll(".yr-card .yr-land").length === 7`, "seven illustrated chapters");
    assert.ok(await page.evaluate<boolean>(String.raw`(() => {
      const first = document.querySelector('.yr-card[data-scene=usage]');
      const unit = first.querySelector('.yr-big small');
      const count = document.querySelector('.yr-card[data-scene=devices] .yr-big small');
      return first.querySelector('h2').textContent === "这一年，\n家里的网络传输了" &&
        getComputedStyle(first.querySelector('h2')).fontFamily.startsWith('"Songti SC"') &&
        [...document.querySelectorAll('.yr-card .yr-big')].every(n => getComputedStyle(n).fontFamily.startsWith("Georgia") && getComputedStyle(n).fontVariantNumeric.includes("oldstyle-nums")) &&
        getComputedStyle(unit).fontStyle === "italic" && getComputedStyle(count).fontStyle === "normal";
    })()`), "keep the vertical edition's copy with the almanac type and upright Chinese counters");
    const speed = await page.evaluate<string>('document.querySelector("#yearView [data-scene=speed]").textContent');
    const closing = await page.evaluate<string>('document.querySelector("#yearView [data-scene=end]").textContent');
    assert.ok(closing.includes("二〇二六 · 卷末") && closing.includes("这就是你家网络的 2026 年。"));
    assert.ok(closing.includes("这一年的故事") && closing.includes("查看详细数据分析"));
    assert.ok(await page.evaluate<boolean>(`(() => {
      const art = document.querySelector('.yr-card[data-scene=end] .yr-art');
      const box = art.getBoundingClientRect(), svg = art.firstElementChild.getBoundingClientRect();
      return svg.left + .915 * svg.width < box.right;
    })()`), "keep the lighthouse inside the phone crop");
    for (const word of ["下载", "上传", "峰值", "平均", "Mbps"]) assert.ok(speed.includes(word), word);
    assert.match(await page.evaluate<string>('document.querySelector("#yearView [data-scene=night]").textContent'), /\d+ 天/);
    const refs = `[...document.querySelectorAll('#yearView use')].every(u => !!document.getElementById(u.getAttribute('href').slice(1)))`;
    assert.ok(await page.evaluate<boolean>(refs), "all icons including the menu and the official logo exist");
    const layout = `(() => {
      const track = document.querySelector(".yr-track"), cards = [...track.querySelectorAll(".yr-card")];
      const frame = track.getBoundingClientRect();
      const visible = cards.map(c => c.getBoundingClientRect()).filter(r => r.bottom > frame.top + 1 && r.top < frame.bottom - 1);
      const only = visible[0];
      return visible.length === 1 && only.top - frame.top >= (innerHeight < 500 ? 8 : 14) &&
        cards.every(c => c.clientHeight <= frame.height - (innerHeight < 500 ? 16 : 28)) &&
        Math.abs(only.top - frame.top - (frame.bottom - only.bottom)) <= 2 &&
        track.scrollWidth === track.clientWidth && cards.every((c,i) =>
        c.scrollWidth <= c.clientWidth + 1 && c.scrollHeight <= c.clientHeight + 1 && (!i || c.offsetTop >= cards[i-1].offsetTop + cards[i-1].offsetHeight));
    })()`;
    assert.ok(await page.evaluate<boolean>(layout));
    assert.equal(await page.evaluate<number>('document.querySelectorAll("#yearView [data-chart]").length'), 0);
    for (const [width, height] of [[320, 568], [740, 360], [844, 390], [390, 844]] as const) {
      await page.viewport({ width, height, mobile: true, scale: 1 });
      await page.waitUntil(layout, `one card in ${width}×${height}`, 2000);
    }
    await page.click(".yr-next");
    await page.waitUntil('document.querySelector(".yr-active")?.dataset.scene === "day" && document.querySelector(".yr-track").scrollTop > 100', "second card");
    assert.ok(await page.evaluate<boolean>(layout), "only the second card is visible and vertically centered");
    await page.click("#yearView [data-year=read-day]");
    await page.waitUntil('document.querySelector("#analysisView .yr-picker input[type=text]")', "analysis date");
    assert.equal(await page.evaluate<string>('document.querySelector(".yr-picker input[type=text]").value'), "2026-12-16");
    await page.evaluate(`(() => {
      const field = document.querySelector('.yr-picker input[type=text]');
      field.value = '12月13日';
      field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
      return true;
    })()`);
    assert.equal(await page.evaluate<string>('document.querySelector(".yr-picker input[type=date]").value'), "2026-12-13");
    assert.ok(await page.evaluate('document.querySelector(".yr-hours-detail summary").textContent.startsWith("2026-12-13")'));

    assert.equal(await page.evaluate<number>('document.querySelectorAll("[data-chart=hours] button:enabled").length'), 24);
    assert.ok(await page.evaluate<boolean>(`(() => {
      const ticks = [...document.querySelectorAll('[data-chart=hours] .yr-tick')].filter(el => el.textContent);
      return ticks.length === 8 && ticks.every(el => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getClientRects().length === 1;
      });
    })()`), "an hour label stays on one line on a phone");
    await page.click("#analysisView a[href='#year']");
    await page.waitUntil('document.querySelector(".yr-active")?.dataset.scene === "day"', "return to same chapter");
    await page.viewport({ width: 1440, height: 900, mobile: false, scale: 1 });
    await page.click(".yr-locale");
    await page.waitUntil('document.documentElement.lang === "en" && !!document.querySelector(".yr-next")', "English edition");
    assert.ok(await page.evaluate<boolean>(layout));
    await page.evaluate(`document.querySelector(".yr-track").dispatchEvent(new KeyboardEvent("keydown",{key:"End",bubbles:true}))`);
    await page.waitUntil('document.querySelector(".yr-active")?.dataset.scene === "end"', "last card");
    assert.ok(await page.evaluate<boolean>(layout), "the last card has the same margins");
    await page.click("#yearView [data-year=details]");
    await page.waitUntil('document.querySelector("#analysisView .yr-kpis")', "analysis page");
    assert.ok(await page.evaluate<boolean>(`(() => {
      const hero = document.querySelector('#analysisView .yr-hero'), art = hero.querySelector('.yr-land');
      return art.getBoundingClientRect().top >= hero.getBoundingClientRect().top - 1 &&
        [...document.querySelectorAll('#analysisView .yr-kpi strong')].every(n =>
          getComputedStyle(n).fontVariantNumeric.includes("oldstyle-nums") && n.firstElementChild &&
          parseFloat(getComputedStyle(n.firstElementChild).fontSize) < parseFloat(getComputedStyle(n).fontSize));
    })()`), "keep the tower visible and separate the book figures from their units");
    assert.equal(await page.evaluate<number>('document.querySelectorAll("[data-chart=months] button:enabled").length'), 12);
    assert.deepEqual(await page.evaluate<string[]>(`(() => {
      const bar = document.querySelector("#analysisView .yr-stack");
      document.documentElement.style.setProperty("--dl","#113355");
      return [bar, bar.firstElementChild].map(el => getComputedStyle(el).backgroundColor);
    })()`), ["rgb(40, 87, 176)", "rgb(232, 99, 48)"], "the standalone page keeps the report palette");
    assert.deepEqual(page.exceptions, []);
  });

  it("warns when this browser refuses to forget a saved choice to show all", async () => {
    const page = await open("?router=security");
    try {
      await page.evaluate('document.querySelector("header [data-action=open-appearance]").click();true');
      await page.waitUntil('document.querySelector("#appearanceDialog[open] [data-mask-on-open]")', "loaded preferences");
      await page.click('#appearanceDialog [data-mask-on-open="0"]');
      await page.evaluate(`window.restoreStore = Storage.prototype.removeItem;
        Storage.prototype.removeItem = function (key) {
          if (key === "fengsui.maskOnOpen") throw new DOMException("blocked", "SecurityError");
          return window.restoreStore.call(this, key);
        };true`);
      await page.click('#appearanceDialog [data-mask-on-open="1"]');
      assert.equal(await page.evaluate('document.querySelector("#privacyBtn").classList.contains("text-primary")'), false);
      assert.equal(await page.evaluate('localStorage.getItem("fengsui.maskOnOpen")'), "0");
      assert.ok(await page.evaluate('document.querySelector("#appearanceDialog [data-privacy-error]")?.textContent.length > 10'));
      assert.ok(await page.evaluate('!document.querySelector("#appearanceDialog [data-mask-on-open][aria-pressed=true]")'));
      await page.evaluate("Storage.prototype.removeItem = window.restoreStore;true");
      await page.click('#appearanceDialog [data-mask-on-open="1"]');
      assert.equal(await page.evaluate('localStorage.getItem("fengsui.maskOnOpen")'), null);
      assert.ok(await page.evaluate('!document.querySelector("#appearanceDialog [data-privacy-error]")?.textContent'));
      assert.deepEqual(page.exceptions, []);
    } finally {
      await page.evaluate('if (window.restoreStore) Storage.prototype.removeItem = window.restoreStore;localStorage.removeItem("fengsui.maskOnOpen");true');
    }
  });

  it("remembers the default visibility but not a temporary eye toggle across reloads", async () => {
    const page = await open("?router=security");
    const selection = "document.querySelector('#appearanceDialog [data-mask-on-open][aria-pressed=true]')";
    const masked = () => page.evaluate<boolean>('!document.querySelector("#privacyBtn").classList.contains("text-primary")');
    const choose = async (option: number) => {
      await page.evaluate('document.querySelector("header [data-action=open-appearance]").click();true');
      await page.waitUntil('document.querySelector("#appearanceDialog[open] [data-shortcuts-toggle]")', "loaded preferences");
      assert.equal(await page.evaluate(`${selection}?.dataset.maskOnOpen`), String(1 - option));
      await page.click(`#appearanceDialog [data-mask-on-open="${option}"]`);
      assert.equal(await page.evaluate(`${selection}?.dataset.maskOnOpen`), String(option));
      await page.evaluate('document.getElementById("appearanceDialog").close();true');
      assert.equal(await masked(), !!option);
    };
    const reload = async () => {
      await page.goto(`${base}/?router=security`);
      await page.waitUntil("document.querySelector('#operatorCard')?.textContent?.length > 40", "connected");
    };
    try {
      await page.viewport({ width: 360, height: 800, mobile: true, scale: 1 });
      assert.equal(await masked(), true);
      await choose(0);
      await page.click("#privacyBtn");
      assert.equal(await masked(), true);
      await reload();
      assert.equal(await masked(), false);
      await page.click('#analysisCard [data-action="open-year"]');
      await page.waitUntil('document.querySelector("#yearDialog [data-year=devices]")', "analysis");
      await page.click("#yearDialog [data-year=devices]");
      assert.ok(await page.evaluate('document.querySelector("#yearDialog .yr-ranks").textContent.includes("studio-mac")'));
      await page.evaluate('document.getElementById("yearDialog").close();true');
      await choose(1);
      await page.click("#privacyBtn");
      assert.equal(await masked(), false);
      await reload();
      assert.equal(await masked(), true);
      assert.deepEqual(page.exceptions, []);
    } finally { await page.evaluate('localStorage.removeItem("fengsui.maskOnOpen");true'); }
  });

  it("names devices in the analysis dialog whatever the privacy control says, follows it for cells there and for both on the full page, and resets only the local reveal on exit", async () => {
    const page = await open("?router=security");
    const globalEye = async () => { await page.evaluate('document.getElementById("privacyBtn").click();true'); };
    const check = async (target: string, shown: boolean) => {
      const area = `document.querySelector("#${target}")`;
      const text = await page.evaluate<string>(`${area}.querySelector(".yr-split:has(.yr-ranks)").innerText`);
      // The dialog names devices as the home page does. The annual report's page keeps them behind the switch
      assert.equal(text.includes("studio-mac"), shown || target === "yearDialog", "device names");
      assert.equal(text.includes("N78@"), shown, "serving cells");
      assert.equal(await page.evaluate(`${area}.querySelector('[data-year="reveal"]').getAttribute("aria-pressed")`), String(shown));
    };
    const dialog = async (shown: boolean) => {
      await page.click('#analysisCard [data-action="open-year"]');
      await page.waitUntil('document.querySelector("#yearDialog [data-year=devices]")', "analysis");
      await page.click("#yearDialog [data-year=devices]");
      await check("yearDialog", shown);
    };
    const exit = async () => { await page.evaluate('document.getElementById("yearDialog").close();true'); };
    await dialog(false);
    await page.click("#yearDialog [data-year=reveal]");
    await check("yearDialog", true);
    await exit();
    await dialog(false);
    await exit();
    await globalEye();
    await dialog(true);
    await page.click("#yearDialog [data-year=reveal]");
    await check("yearDialog", false);
    await exit();
    await dialog(true);
    await exit();
    await page.evaluate('location.hash = "analysis"');
    await page.waitUntil('document.querySelector("#analysisView [data-year=devices]")', "full page");
    await page.click("#analysisView [data-year=devices]");
    await check("analysisView", true);
    await globalEye();
    await check("analysisView", false);
    await globalEye();
    await check("analysisView", true);
    await page.click("#analysisView [data-year=reveal]");
    await check("analysisView", false);
    await page.click("#analysisView .yr-locale");
    await page.waitUntil('document.querySelector("#analysisView .yr-locale")?.textContent === "EN"', "switched language");
    await check("analysisView", false);
    await page.evaluate('location.hash = ""');
    await page.waitUntil('!document.querySelector("#analysisView .yr-locale")', "went back to console");
    await dialog(true);
    assert.deepEqual(page.exceptions, []);
  });

  it("defaults January analysis to last year, reads this year on request and keeps multiple copies separate", async () => {
    assert.ok(chrome);
    const page = await openPage(chrome);
    await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `
      const clock = Date.now, offset = new Date(2027, 0, 5, 12).getTime() - clock();
      Date.now = () => clock() + offset;
      localStorage.setItem("fengsui.locale","zh-CN");` });
    await page.viewport({ width: 390, height: 844, mobile: true, scale: 1 });
    await page.goto(`${base}/?router=security`);
    await page.waitUntil("document.querySelector('#operatorCard')?.textContent?.length > 40", "live", 30000);
    await page.click('#analysisCard [data-action="open-year"]');
    const chosen = "document.querySelector('#yearDialog [data-year=year]')";
    const read = () => page.evaluate<string>("document.getElementById('yearDialog').innerText");
    await page.waitUntil(`${chosen}?.value === "2026"`, "last year");
    assert.match(await read(), /查看 2026 年度报告/);
    assert.match(await read(), /2026-01-01 至 2026-12-31/);
    const choices = () => page.evaluate(`[...${chosen}.options].map(o => o.value)`);
    assert.deepEqual(await choices(), ["2027", "2026"]);
    assert.deepEqual((await page.evaluate<Answer>(api("GET", "/api/year-reports"))).json["reports"], []);
    for (const n of [1, 2]) {
      await page.click('#yearDialog [data-year=create]');
      await page.waitUntil("document.querySelector('#confirmDialog[open]')", "confirm saving this year");
      assert.match(await page.evaluate<string>("document.getElementById('confirmBody').innerText"), /2026/);
      await page.click("#confirmOk");
      await page.waitUntil(`document.querySelector('#yearDialog [data-year=copies]')?.options.length === ${n + 1}`, "saved copy");
      assert.deepEqual(await choices(), ["2027", "2026"]);
      await page.click('#yearDialog [data-year=refresh]');
      await page.waitUntil("!!document.querySelector('#yearDialog [data-year=create]')", "live view again");
    }
    await page.evaluate(`${chosen}.value = "2027"; ${chosen}.dispatchEvent(new Event("change")); true`);
    await page.waitUntil(`${chosen}?.value === "2027" && !!document.querySelector('#yearDialog [data-year=create]')`, "current year");
    assert.match(await read(), /2027-01-01 至 2027-01-05/);
    assert.equal(await page.evaluate("!!document.querySelector('#yearDialog [data-year=copies]')"), false);
    assert.deepEqual(page.exceptions, []);
  });

  it("uses the demo's own calendar history for a report and removes the saved copy", async () => {
    const page = await open("");
    const route = "/api/console/year-reports";
    const saved = await page.evaluate<Answer>(api("POST", route, { action: "create", confirm: true }));
    assert.equal(saved.status, 200);
    const { id } = saved.json["saved"] as { id: string };
    const result = await page.evaluate<Answer>(api("GET", `/api/year-reports?id=${id}`));
    assert.equal(result.json["limit"], 5);
    const report = result.json["report"] as import("../../src/year-report.ts").YearReport;
    // A tab opened in the very first minutes of January can legitimately lack a completed interval.
    if (!report.through.endsWith("-01-01")) {
      assert.ok(report.traffic?.days.some(d => d.hours.some(slot => (slot.bytes ?? 0) > 0)));
    }
    assert.equal((await page.evaluate<Answer>(api("POST", route, { action: "delete", id, confirm: true }))).status, 200);
    assert.deepEqual((await page.evaluate<Answer>(api("GET", "/api/year-reports"))).json["reports"], []);
    assert.deepEqual(page.exceptions, []);
  });

  it("keeps the smaller history limits in the demo service even on a direct save", async () => {
    const page = await open("");
    const current = await page.evaluate<Answer>(api("GET", "/api/console"));
    const { policy, demo } = current.json["history"] as { policy: { hourMonths: number; minuteHours: number }; demo: boolean };
    assert.ok(demo);
    assert.equal(policy.hourMonths, 1);
    const save = (minuteHours: number) => api("POST", "/api/console/history", { original: policy, policy: { ...policy, minuteHours }, forget: [], confirm: true });
    assert.equal((await page.evaluate<Answer>(save(49))).status, 400);
    assert.equal((await page.evaluate<Answer>(save(policy.minuteHours))).status, 200);
    assert.deepEqual(page.exceptions, []);
  });

  it("reads a simulated router log through the same on-demand operation", async () => {
    const page = await open("?router=security");
    const result = await page.evaluate<Answer>(api("POST", "/api/lan-settings/refresh", { section: "routerLog" }));
    const log = result.json["settings"] as { lines: string[]; redacted: boolean };
    assert.equal(log.redacted, false);
    assert.ok(log.lines.some(line => line.includes("Lab entry")));
    assert.deepEqual(page.exceptions, []);
  });

  it("changes the SIP ALG port and reads it back in the lab", async () => {
    const page = await open("?router=security");
    const result = await page.evaluate<Answer>(api("POST", "/api/lan-settings/refresh", { section: "sipAlg" }));
    const settings = result.json["settings"] as { revision: string };
    const save = await page.evaluate<Answer>(api("POST", "/api/control/sip-alg", {
      revision: settings.revision, enabled: true, port: 65535, confirm: true,
    }));
    assert.equal(save.json["verified"], true);
    assert.equal((save.json["settings"] as { port: number }).port, 65535);
    assert.deepEqual(page.exceptions, []);
  });

  it("stops showing automatic mappings when UPnP is off in the lab", async () => {
    const page = await open("?router=security");
    const get = () => page.evaluate<Answer>(api("POST", "/api/lan-settings/refresh", { section: "upnpMappings" }));
    const first = await get();
    assert.match(JSON.stringify(first.json["settings"]), /9443/);
    const off = await page.evaluate<Answer>(api("POST", "/api/control/security", { upnpEnabled: false, confirm: true }));
    assert.equal(off.status, 200);
    assert.deepEqual((await get()).json["settings"], { section: "upnpMappings", enabled: false, entries: [] });
    assert.deepEqual(page.exceptions, []);
  });

  it("checks ports on the lab router without overriding UPnP conflicts", async () => {
    const page = await open("?router=security");
    const result = await page.evaluate<Answer>(api("POST", "/api/lan-settings/refresh", { section: "portForward" }));
    const settings = result.json["settings"] as { revision: string; privateWan: boolean };
    assert.equal(settings.privateWan, true);
    const save = await page.evaluate<Answer>(api("POST", "/api/control/port-forwarding", {
      revision: settings.revision, rules: [{ enabled: false, name: "Lab", protocol: "tcp", lan: "192.168.8.21", wanPorts: "9443", lanPorts: "443" }], confirm: true,
    }));
    assert.equal(save.json["verified"], true);
    assert.deepEqual(page.exceptions, []);
  });

  it("scopes a domain to one device in the lab and reads it back through the normal route", async () => {
    const page = await open("?router=security");
    const read = await page.evaluate<Answer>(api("POST", "/api/lan-settings/refresh", { section: "domainFilter" }));
    const settings = read.json["settings"] as { revision: string };
    const result = await page.evaluate<Answer>(api("POST", "/api/control/domain-filter", {
      mode: "deny", revision: settings.revision, rules: [{ enabled: false, domain: "media.example.org", macAddresses: ["02:00:5E:10:00:02"] }], confirm: true,
    }));
    assert.equal(result.json["verified"], true);
    assert.deepEqual(page.exceptions, []);
  });

  it("uses the same versioned IP tables on the offline security router", async () => {
    const page = await open("?router=security");
    const read = await page.evaluate<Answer>(api("POST", "/api/lan-settings/refresh", { section: "ipFilter" }));
    const settings = read.json["settings"] as { revision: string };
    const result = await page.evaluate<Answer>(api("POST", "/api/control/ip-filter", {
      mode: "deny", revision: settings.revision, rules: [{ enabled: false, protocol: "tcp", lan: "192.0.2.21", wanPorts: "443" }], confirm: true,
    }));
    assert.equal(result.json["verified"], true);
    assert.deepEqual(page.exceptions, []);
  });

  it("edits a device nickname on a phone, carries it into access control, and restores the reported name", async () => {
    const page = await open("?router=security");
    await page.viewport({ width: 360, height: 800, scale: 1, mobile: true });
    const edit = "#topologyCard [data-action=nickname]";
    const form = "#nicknameDialog[open]";
    const table = "document.querySelector('#topologyCard').textContent";
    await page.waitUntil(`document.querySelector('${edit}')`, "editable device");
    await page.click(edit);
    await page.waitUntil(`document.querySelector('${form}')`, "nickname editor");
    const old = await page.evaluate<string>("document.querySelector('#topologyCard tbody tr td .truncate').textContent");
    const set = (name: string) => page.evaluate<boolean>(`(() => {
      const field = document.querySelector('#nicknameDialog input');
      field.value = ${JSON.stringify(name)};
      field.dispatchEvent(new Event('input'));
      return document.querySelector('#nicknameDialog [data-name=save]').disabled;
    })()`);
    assert.equal(await set("字".repeat(11)), true);
    assert.equal(await set("Studio & Desk"), false);
    assert.equal(await page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth && document.getElementById('nicknameDialog').scrollWidth <= document.documentElement.clientWidth"), true);
    await page.click("#nicknameDialog [data-name=save]");
    await page.waitUntil("document.querySelector('#confirmDialog[open]')", "rename confirmation");
    assert.match(await page.evaluate<string>("document.querySelector('#confirmDialog').textContent"), /Studio & Desk/);
    await page.click("#confirmCancel");
    assert.equal(await page.evaluate(`${table}.includes('Studio & Desk')`), false);
    await page.click("#nicknameDialog [data-name=save]");
    await page.waitUntil("document.querySelector('#confirmDialog[open]')", "rename confirmation again");
    await page.click("#confirmOk");
    await page.waitUntil(`${table}.includes('Studio & Desk') && !document.querySelector('${form}')`, "fresh nickname");
    await page.waitUntil("document.querySelector('#toasts .toast-item')", "rename result");
    assert.equal(await page.evaluate("document.querySelectorAll('#toasts .toast-item[data-tone=success]').length"), 1, "one confirmation, even with live updates");
    await page.clickText("#topologyCard button", "Device access");
    await page.waitUntil("document.querySelector('#controlsDialog[open] [data-section=access]')?.textContent.includes('Studio & Desk')", "access control uses this name");
    await page.evaluate("document.getElementById('controlsDialog').close()");
    await page.waitUntil("!document.getElementById('controlsDialog').open", "the router settings closed");
    // The row may have moved when sorted by its new name.
    await page.click(edit + '[aria-label*="Studio & Desk"]');
    await page.waitUntil("document.querySelector('#nicknameDialog [data-name=restore]')", "name restore");
    await page.click("#nicknameDialog [data-name=restore]");
    await page.waitUntil("document.querySelector('#confirmDialog[open]')", "name restore confirmation");
    await page.click("#confirmOk");
    await page.waitUntil(`!${table}.includes('Studio & Desk') && ${table}.includes(${JSON.stringify(old)}) && !document.querySelector('${form}')`, "original name");
    assert.deepEqual(page.exceptions, []);
  });

  it("renames a device on the simulated H168's own list, as a write verified on it, and restores the name", async () => {
    const page = await open("");
    await page.viewport({ width: 320, height: 700, scale: 1, mobile: true });
    const button = "#topologyCard [data-action=nickname]";
    const form = "document.querySelector('#nicknameDialog[open]')";
    await page.waitUntil("document.querySelector('#topologyCard tbody tr')", "devices");
    assert.ok(await page.evaluate(`document.querySelector('${button}') !== null`));
    await page.click(button);
    await page.waitUntil(form, "the nickname editor");
    assert.doesNotMatch(await page.evaluate<string>(form + ".innerText"), /only in FengSui/, "the name goes to the router");
    await page.evaluate(`const field = document.querySelector('#nicknameDialog input');field.value = 'Studio tablet';
      field.dispatchEvent(new Event('input'));true`);
    await page.click("#nicknameDialog [data-name=save]");
    await page.waitUntil("document.querySelector('#confirmDialog[open]')", "the rename confirmation");
    assert.doesNotMatch(await page.evaluate<string>("document.querySelector('#confirmDialog').innerText"), /never checked on a real router/);
    await page.click("#confirmOk");
    await page.waitUntil("document.querySelector('#topologyCard').textContent.includes('Studio tablet')", "saved nickname");
    assert.ok(await page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth"));
    await page.click(button + '[aria-label*="Studio tablet"]');
    await page.waitUntil("document.querySelector('#nicknameDialog [data-name=restore]')", "the way back");
    await page.click("#nicknameDialog [data-name=restore]");
    await page.waitUntil("document.querySelector('#confirmDialog[open]')", "restore");
    await page.click("#confirmOk");
    await page.waitUntil("!document.querySelector('#topologyCard').textContent.includes('Studio tablet')", "restored name");
    assert.deepEqual(page.exceptions, []);
  });

  it("reserves a connected device in the lab and reads it back through the normal DHCP route", async () => {
    const page = await open("?router=security");
    const macAddress = "02:00:5E:10:00:02";
    const result = await page.evaluate<Answer>(api("POST", "/api/control/dhcp-reservation", { action: "reserve", macAddress, ipAddress: "192.168.8.21", confirm: true }));
    assert.equal(result.json["verified"], true);
    const read = await page.evaluate<Answer>(api("POST", "/api/lan-settings/refresh", { section: "dhcp" }));
    const settings = read.json["settings"] as { reservations: { macAddress: string }[] };
    assert.equal(settings.reservations[0]?.macAddress, macAddress);
    assert.deepEqual(page.exceptions, []);
  });

  it("respects the lab list switch, owner opt-out and manual restore of a timed exception", async () => {
    const page = await open("?router=security");
    const route = "/api/console/access-schedules";
    const macAddress = "02:00:5E:10:00:02";
    const create = { action: "create", layer: "firewall", macAddress, policy: "deny", kind: "pause", minutes: 60, confirm: true };
    const send = (body: object) => page.evaluate<Answer>(api("POST", route, body));
    assert.equal((await send(create)).status, 400, "never enable the firewall for a schedule");
    const activate = await page.evaluate<Answer>(api("POST", "/api/control/security", { firewall: { macFilterSwitch: true }, confirm: true }));
    assert.equal(activate.status, 200);
    const started = await send(create);
    assert.equal(started.status, 200);
    const first = (r: Answer) => (r.json["jobs"] as import("../../src/access-timer-state.ts").AccessTimerView[])[0];
    const job = first(started)!;
    assert.equal(job.applied, true);
    assert.equal(job.issue, null);
    const change = (enabled: boolean) => page.evaluate<Answer>(api("POST", "/api/console/experimental", { feature: "firewallMacFilter", enabled }));
    assert.equal((await change(false)).status, 200);
    const end = { action: "cancel", id: job.id, confirm: true };
    assert.equal(first(await send(end))?.issue, "disabled");
    assert.equal((await change(true)).status, 200);
    assert.equal(first(await send(end)), undefined);
    const after = await page.evaluate<Answer>(api("GET", "/api/access-control"));
    const access = after.json["accessControl"] as import("../../src/access-control.ts").AccessControlSnapshot;
    assert.deepEqual(access.firewallMacFilter?.entries, []);
    assert.deepEqual(page.exceptions, []);
  });

  it("edits a wired device on the security demo without touching Wi-Fi", async () => {
    const page = await open("?router=security");
    const result = await page.evaluate<Answer>(api("POST", "/api/control/firewall-device-access", { action: "block", macAddress: "02:00:5E:10:00:02", confirm: true }));
    assert.equal(result.status, 200);
    assert.equal(result.json["verified"], true);
    assert.deepEqual(page.exceptions, []);
  });

  it("writes through the daemon's own gate, the radio follows the lock, and the audit log names the web console", async () => {
    const page = await open("");
    const lock = await page.evaluate<Answer>(api("POST", "/api/control/band-lock", { lteBands: [3], nrBands: [78], confirm: true }));
    assert.equal(lock.status, 200, JSON.stringify(lock.json));
    await page.evaluate<Answer>(api("POST", "/api/telemetry/refresh", { confirm: true }));
    const telemetry = await page.evaluate<Answer>(api("GET", "/api/telemetry"));
    assert.deepEqual((telemetry.json["lockVerification"] as { status: string; issues: string[] }).issues, []);
    assert.equal((telemetry.json["telemetry"] as { rf: { pccBand: string } }).rf.pccBand, "B3");
    // A write without confirm is refused before anything reaches the router, as on the daemon
    const unconfirmed = await page.evaluate<Answer>(api("POST", "/api/control/unlock", {}));
    assert.equal(unconfirmed.json.errorCode, "VALIDATION_ERROR");
    const audit = await page.evaluate<Answer>(api("GET", "/api/audit?limit=5"));
    const entries = audit.json["entries"] as Array<{ action: string; channel: string }>;
    assert.equal(entries[0]?.action, "lock_band");
    assert.equal(entries[0]?.channel, "web", "the caller is read before the first await, which a page's AsyncLocalStorage stand-in keeps");
    assert.deepEqual(page.exceptions, []);
  });

  it("sends an SMS over the router's encrypted channel and changes the console password with any current one", async () => {
    const page = await open("");
    const sent = await page.evaluate<Answer>(api("POST", "/api/sms/send", { phone: "+353830000001", content: "See you at 7", confirm: true }));
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    const password = await page.evaluate<Answer>(api("POST", "/api/console/password", { current: "anything", next: "a-new-demo-password-1" }));
    assert.equal(password.status, 200, JSON.stringify(password.json));
    const audit = (await page.evaluate<Answer>(api("GET", "/api/audit?limit=5"))).json["entries"] as Array<{ action: string; channel: string }>;
    assert.deepEqual(
      audit.filter((entry) => entry.action === "settings.password" || entry.action === "sms_send").map((entry) => `${entry.action} ${entry.channel}`).sort(),
      ["settings.password web", "sms_send web"]
    );
    const chats = await page.evaluate<Answer>(api("GET", "/api/console/telegram/chats"));
    assert.deepEqual((chats.json["chats"] as Array<{ chatId: string }>).map((chat) => chat.chatId).sort(), ["-1002", "1001", "1003"]);
    assert.deepEqual(page.exceptions, []);
  });

  it("takes another model's implemented writes, each with a switch, and refuses one switched off", async () => {
    const page = await open("?router=other");
    const view = await page.evaluate<Answer>(api("GET", "/api/console/experimental"));
    assert.equal((view.json["device"] as { features: Record<string, string> }).features["mobileData"], "enabled");
    const off = await page.evaluate<Answer>(api("POST", "/api/console/experimental", { feature: "mobileData", enabled: false }));
    assert.equal(off.status, 200, JSON.stringify(off.json));
    const refused = await page.evaluate<Answer>(api("POST", "/api/control/mobile-data", { enabled: false, confirm: true }));
    assert.equal(refused.json.errorCode, "DEVICE_WRITE_DISABLED");
    assert.deepEqual(page.exceptions, []);
  });

  it("signs out, and any password signs back in", async () => {
    const page = await open("?router=zte");
    assert.equal((await page.evaluate<Answer>(api("POST", "/api/auth/logout"))).status, 200);
    assert.equal((await page.evaluate<Answer>(api("GET", "/api/telemetry"))).status, 401);
    assert.equal((await page.evaluate<Answer>(api("POST", "/api/auth/login", { password: "whatever" }))).status, 200);
    assert.equal((await page.evaluate<Answer>(api("GET", "/api/telemetry"))).status, 200);
    assert.deepEqual(page.exceptions, []);
  });

  /** A tab on 28 December at noon, saved on the dark Polar Night with a vermilion accent. */
  async function inSeason(seasonal: boolean): Promise<Page> {
    assert.ok(chrome, "Chrome is running");
    const page = await openPage(chrome, { seasonal });
    await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "const real = Date.now, ahead = new Date(2026, 11, 28, 12).getTime() - real(); Date.now = () => real() + ahead;",
    });
    await page.goto(`${base}/`);
    // The other tabs share this storage and left the setting that keeps seasonal themes away
    await page.evaluate(`localStorage.clear(); for (const [key, value] of Object.entries({ locale: "en", followSystem: "0", theme: "fengsui-jiye", accent: "cinnabar" })) localStorage.setItem("fengsui." + key, value); true`);
    await page.goto(`${base}/`);
    await page.waitUntil("document.querySelector('#operatorCard')?.textContent?.length > 40", "the router's telemetry", 30_000);
    return page;
  }
  const LOOK = "[document.documentElement.dataset.theme, document.documentElement.dataset.accent, localStorage['fengsui.theme'], localStorage['fengsui.accent']].join()";
  const OWN = "fengsui-jiye,cinnabar,fengsui-jiye,cinnabar";

  it("puts the seasonal theme over the saved one, and one click brings the saved one back for good", async () => {
    const page = await inSeason(true);
    assert.equal(await page.evaluate(LOOK), "fengsui-dongqing,default,fengsui-jiye,cinnabar", "the saved theme and accent are not touched");
    await page.waitUntil("document.querySelector('.xmas')", "the decorations");
    const decorations = await page.evaluate<{ clickable: number; spoken: number }>(`(() => {
      const all = [...document.querySelectorAll(".xmas, .xmas *")];
      return {
        clickable: all.filter((el) => getComputedStyle(el).pointerEvents !== "none").length,
        spoken: [...document.querySelectorAll(".xmas")].filter((el) => !el.closest("[aria-hidden=true]")).length,
      };
    })()`);
    assert.deepEqual(decorations, { clickable: 0, spoken: 0 });
    assert.equal(await page.evaluate("getComputedStyle(document.querySelector('.xmas-fall')).zIndex + getComputedStyle(document.body).isolation"), "-1isolate", "the snow falls behind the page but over its background");
    await page.waitUntil("document.querySelector('#toasts .btn')", "the notice with its button");
    await page.click("#toasts .btn");
    await page.waitUntil(`${LOOK} === ${JSON.stringify(OWN)}`, "the saved look");
    await page.waitUntil("!document.querySelector('.xmas')", "the decorations to go");
    await page.goto(`${base}/`);
    await page.waitUntil("document.querySelector('#operatorCard')?.textContent?.length > 40", "the router's telemetry", 30_000);
    assert.equal(await page.evaluate(LOOK), OWN, "still the saved look after a reload");
    assert.deepEqual(page.exceptions, []);
  });

  it("keeps the pair with the first egg, adds the bonus pair with the last, and takes the main decorations off under it", async () => {
    const page = await inSeason(true);
    await page.waitUntil("document.querySelector('.fs-header .fs-mark .xmas')", "the decorated mark");
    const toast = (text: string) => page.waitUntil(`document.querySelector('#toasts').textContent.includes(${JSON.stringify(text)})`, text);
    const offered = () => page.evaluate<string[]>("[...document.querySelectorAll('#appearanceDialog [data-theme-option]')].map((el) => el.dataset.themeOption).filter((id) => /jiangbing|lubian/.test(id))");
    const found = "localStorage['fengsui.foundEggs']";

    await page.evaluate("for (let i = 0; i < 5; i++) document.querySelector('.fs-header .fs-mark').dispatchEvent(new MouseEvent('click', { bubbles: true })); true");
    await toast("Holly and Snow Letter are now in your themes for good. 1 more hidden.");
    assert.equal(await page.evaluate(found), "christmas-2026:snow");
    await page.click('[data-action="open-appearance"]');
    await page.waitUntil("document.querySelector('#appearanceDialog').open", "the appearance dialog");
    assert.deepEqual(await offered(), [], "not before every egg is found");
    await page.evaluate("document.querySelector('#appearanceDialog').close(); document.activeElement?.blur(); true");

    await page.evaluate("for (const key of 'hohoho') document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); true");
    await toast("Fireside and Gingerbread are now in your themes too");
    assert.equal(await page.evaluate(found), "christmas-2026:snow,christmas-2026:sleigh");
    await page.clickText("#toasts .btn", "Show me");
    await page.waitUntil("document.querySelector('#appearanceDialog').open", "the appearance dialog");
    assert.deepEqual(await offered(), ["fengsui-jiangbing", "fengsui-lubian"]);

    await page.click('[data-theme-option="fengsui-lubian"]');
    await page.waitUntil("document.documentElement.dataset.theme === 'fengsui-lubian' && !document.querySelector('.fs-eggs, .xmas-mark, .xmas-hang')", "the bonus theme without the main pair's decorations");
    assert.ok(await page.evaluate("document.querySelector('[data-festive-motion-toggle]') !== null"), "the switch for moving decorations stays");
    assert.equal(await page.evaluate("document.documentElement.dataset.festiveMotion"), "on");
    await page.click('[data-theme-option="fengsui-jiye"]');
    await page.waitUntil("document.documentElement.dataset.theme === 'fengsui-jiye' && !document.querySelector('[data-festive-motion-toggle]')", "an ordinary theme without the switch");
    assert.deepEqual(page.exceptions, []);
  });

  it("finds the sleigh by a click on the one in the footer or from a search box, and leaves a festive theme of one's own alone", async () => {
    const page = await inSeason(true);
    await page.waitUntil("document.querySelector('.fs-header .fs-mark .xmas')", "the decorated mark");
    // The sleigh that waits in the footer takes no click itself: the click falls on the footer, where it is drawn
    const clickFooter = (dx: number) =>
      page.evaluate<string>(`(() => {
        const box = [...document.querySelectorAll("#appFooter .fs-sleigh")].map((el) => el.getBoundingClientRect()).find((r) => r.width > 0);
        document.querySelector("#appFooter").dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: box.left + box.width / 2 + ${dx}, clientY: box.top + box.height / 2 }));
        return localStorage["fengsui.foundEggs"] ?? "";
      })()`);
    assert.equal(await clickFooter(-400), "", "not anywhere in the footer");
    assert.equal(await clickFooter(0), "christmas-2026:sleigh");
    assert.ok(await page.evaluate("document.documentElement.classList.contains('fs-flown') && document.querySelector('.fs-eggs .fs-sleigh') !== null"), "it leaves the footer and crosses the page");
    await page.evaluate("localStorage.removeItem('fengsui.foundEggs'); true");
    await page.click('[data-view="sms"]');
    await page.waitUntil("document.querySelector('input[type=search]')", "the search box");
    const typed = (text: string) =>
      page.evaluate<string>(`(() => { const box = document.querySelector("input[type=search]"); box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event("input", { bubbles: true })); return localStorage["fengsui.foundEggs"] ?? ""; })()`);
    assert.equal(await typed("say hohoho"), "", "only the word by itself");
    assert.equal(await typed(" HoHoHo "), "christmas-2026:sleigh");
    // Fireside as the saved theme, with every egg found: the season does not put Holly over it
    await page.evaluate(`localStorage.setItem("fengsui.foundEggs", "christmas-2026:snow,christmas-2026:sleigh"); localStorage.setItem("fengsui.theme", "fengsui-lubian"); localStorage.removeItem("fengsui.season"); true`);
    await page.goto(`${base}/`);
    await page.waitUntil("document.querySelector('#operatorCard')?.textContent?.length > 40", "the router's telemetry", 30_000);
    assert.equal(await page.evaluate("document.documentElement.dataset.theme"), "fengsui-lubian");
    await page.waitUntil("document.querySelector('.sweet-fire') && !document.querySelector('.xmas-hang')", "Fireside's own decoration, and none of Holly's");
    assert.deepEqual(page.exceptions, []);
  });

  it("never shows a seasonal theme to tests and pictures, even during the season", async () => {
    const page = await inSeason(false);
    assert.equal(await page.evaluate(LOOK), OWN);
    assert.equal(await page.evaluate("document.querySelectorAll('.xmas, .fs-eggs').length"), 0);
    assert.deepEqual(page.exceptions, []);
  });
});
