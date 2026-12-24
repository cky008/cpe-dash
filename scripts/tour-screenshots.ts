import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { closeChrome, launchChrome, openPage, type ChromeHandle } from "./cdp.ts";
import { serveDemoAssets } from "./demo-assets.ts";

/** npm run screenshots:tour. Drive the same local build as test/ui/demo.test.ts,
 * using an isolated Chrome profile and only the fictional demo routers.
 * No daemon URL, credentials, imported snapshots or external media.
 * With names after it (`npm run screenshots:tour -- lan schedule`), only those shots are written,
 * and a language is done once it has them all. */
const only = new Set(process.argv.slice(2));
const out = path.resolve(import.meta.dirname, "..", "docs", "screenshots");
const viewport = { width: 390, height: 844, mobile: true, scale: 1.5 };

async function capture(chrome: ChromeHandle, base: string, lang: "zh" | "en") {
  const page = await openPage(chrome);
  await page.viewport(viewport);
  const en = lang === "en";
  const left = new Set(only);
  const done = () => only.size > 0 && left.size === 0;
  await page.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    const clock = Date.now, month = new URLSearchParams(location.search).has("january") ? 12 : 11;
    const offset = new Date(2026, month, month === 11 ? 21 : 5, 12).getTime() - clock();
    Date.now = () => clock() + offset;
    localStorage.setItem("fengsui.locale", "${en ? "en" : "zh-CN"}");
    localStorage.setItem("fengsui.followSystem", "0");
    localStorage.setItem("fengsui.theme", "fengsui-jiye");
  ` });
  const script = (expression: string) => page.evaluate(`${expression}; true`);
  const wait = (selector: string) => page.waitUntil(`document.querySelector(${JSON.stringify(selector)})`, selector);
  const click = async (selector: string) => { await wait(selector); await page.click(selector); };
  const focus = (expression: string) => script(`${expression}.scrollIntoView({block:'center',behavior:'instant'})`);
  const scroll = (selector: string) => focus(`document.querySelector(${JSON.stringify(selector)})`);
  const reset = async (query = "?router=security") => {
    await page.goto(`${base}/${query}`);
    await page.waitUntil("window.__fengsuiDemo && document.querySelector('#operatorCard')?.textContent?.length > 40", "demo readings");
    await wait("#topologyCard tbody tr:last-child button");
  };
  const close = () => script("for (const d of document.querySelectorAll('dialog[open]')) d.close()");
  const shot = async (name: string) => {
    await script("document.querySelectorAll('.toast-close').forEach(b => b.click())");
    await sleep(420);
    if (page.exceptions.length) throw new Error(`Page error before ${name}: ${page.exceptions[0]}`);
    if (only.size > 0 && !only.has(name)) return;
    const file = path.join(out, `tour-${lang}-${name}.webp`);
    await page.capture(file, false, viewport);
    left.delete(name);
    console.log(path.basename(file));
  };
  const accept = async () => {
    await wait("#confirmDialog[open]");
    await click("#confirmOk");
    await page.waitUntil("!document.querySelector('#confirmDialog[open]')", "confirmed");
  };
  const access = async () => {
    // The router's settings, at the group of the devices: a sheet over the page on a phone
    await page.clickText("#topologyCard button", en ? "Device access" : "设备上网");
    await wait("#controlsDialog[open] [data-section=access]");
  };
  const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(t=>t.textContent.includes('living-room-tv'))";
  const openRow = async () => {
    await script(`${row}.lastElementChild.querySelector('button').click()`);
    await wait("#confirmDialog[open]");
  };
  const badges = async (count: number) => {
    await page.waitUntil(`${row}.querySelectorAll('.fs-badge.text-error').length === ${count}`, "restrictions");
    await focus(row);
  };
  const prepare = async (introduce = false) => {
    await reset();
    await access();
    const filter = "#controlsDialog [data-section=access] [data-section=firewall] [data-enable=macFilterSwitch]";
    await wait(filter);
    if (introduce) {
      await scroll(filter);
      await shot("filter");
    }
    await click(filter);
    await accept();
    await page.waitUntil(`!document.querySelector('#controlsDialog [data-section=access] [data-enable=macFilterSwitch]')`, "filter enabled");
  };

  await prepare(true);
  await close();
  await focus(row);
  await shot("device");
  await openRow();
  await click("#confirmCheckInput");
  await shot("both");
  await accept();
  await badges(2);
  await shot("badges");
  await openRow();
  await shot("separate");
  await accept();
  await badges(1);
  await shot("wifi");

  await prepare();
  for (const [action, list] of [["[data-policy=allow]", "allow"], ["[data-section=wifi] .join button:nth-of-type(3)", "wifi"]] as const) {
    await click("#controlsDialog [data-section=access] " + action);
    const apply = `#controlsDialog [data-section=access] [data-apply=${list}]`;
    await wait(apply);
    await script(`document.querySelector('${apply}').parentElement.parentElement.querySelector('button').click()`);
    // The whole picker, with the button that ticks every online device clear of the group tabs
    await focus(`document.querySelector('${apply}').parentElement.parentElement`);
    await shot(list === "allow" ? "internet-allow" : "wifi-allow");
    await click(apply);
    await accept();
    await page.waitUntil(`!document.querySelector('${apply}')`, "allowlist applied");
  }
  await close();
  for (const [name, count] of [["allow", 2], ["rejoin", 0]] as const) {
    await focus(row);
    await openRow();
    await click("#confirmCheckInput");
    await shot(name);
    await accept();
    await badges(count);
  }
  await shot("restored");

  await reset();
  await scroll("#topologyCard");
  const edit = "#topologyCard [data-action=nickname]";
  const value = en ? "Study mesh node" : "书房节点";
  await click(edit);
  await wait("#nicknameDialog[open] input");
  await script(`{const f=document.querySelector('#nicknameDialog input'); f.value='${value}'; f.dispatchEvent(new Event('input'))}`);
  await shot("nickname");
  await click("#nicknameDialog [data-name=save]");
  await accept();
  await page.waitUntil(`document.querySelector('#topologyCard').textContent.includes('${value}') && !document.querySelector('#nicknameDialog[open]')`, "new nickname");
  await scroll(`${edit}[aria-label*="${value}"]`);
  await shot("renamed");
  await click(`${edit}[aria-label*="${value}"]`);
  await wait("#nicknameDialog [data-name=restore]");
  await shot("original");
  await reset("");
  await click(edit);
  await wait("#nicknameDialog[open] input");
  await shot("local");

  await prepare();
  await click("#controlsDialog [data-section=access] [data-action=open-schedules]");
  await wait("[data-schedule=device]");
  await script(`{const field=document.querySelector('[data-schedule=device]');field.selectedIndex=1;field.dispatchEvent(new Event('change',{bubbles:true}))}`);
  await shot("schedule");
  await close();
  // The address pool and its reservations: a card of the group the devices card opens.
  // Every card of the group is read first, so that none grows and moves the one in view
  const cardsRead = () => page.waitUntil("!document.querySelector('#controlsDialog [data-lan] .loading')", "LAN cards read");
  await click("#topologyCard [data-action=lan]");
  await wait("#controlsDialog[open] [data-section=dhcp] [data-lan]");
  await cardsRead();
  await scroll("#controlsDialog [data-section=dhcp]");
  await shot("lan");
  await close();
  await click("#topologyCard [data-action=reserve-ip]");
  await wait("#controlsDialog[open] [data-section=dhcp] [data-action=reserve]");
  await cardsRead();
  await scroll("#controlsDialog [data-section=dhcp] [data-action=reserve]");
  await shot("reservation");
  await close();
  if (done()) return;
  const tab = async (name: string) => {
    await click('[data-action="open-settings"]');
    await click(`#settingsDialog nav button[aria-label="${name}"]`);
  };
  await tab(en ? "General" : "常规");
  const check = "#settingsDialog [data-setting=lockWanCheck]";
  await wait(check);
  await scroll(check);
  await shot("wan");
  await close();
  await tab(en ? "History" : "历史");
  await sleep(250);
  await shot("history");
  await close();
  await click('header [data-action="open-appearance"]');
  await wait("#appearanceDialog[open] [data-mask-on-open]");
  await scroll("[data-mask-on-open]");
  await shot("privacy");
  await close();
  if (done()) return;

  const analysis = "#analysisCard [data-action=open-year]";
  await reset();
  await wait("#cardAnnualLink:not(.hidden)");
  await scroll("#analysisCard");
  await shot("entry");
  await click(analysis);
  await wait("#yearDialog [data-year=archive]");
  await shot("year-link");
  await click("#yearDialog [data-year=archive]");
  await wait("#yearView .yr-track");
  const scenes = ["usage", "day", "night", "speed", "devices", "radio", "end"];
  for (const [index, scene] of scenes.entries()) {
    await click(`#yearView .yr-list button:nth-child(${index + 1})`);
    await wait(`#yearView .yr-active[data-scene=${scene}]`);
    await shot(scene);
  }
  await click("#yearView [data-year=details]");
  await wait("#analysisView .yr-kpis");
  await shot("details");

  await reset("?router=security&january");
  await click(analysis);
  const year = "#yearDialog [data-year=year]";
  await page.waitUntil(`document.querySelector('${year}')?.value === '2026'`, "last year");
  await shot("january");
  for (let count = 1; count <= 2; count++) {
    await click("#yearDialog [data-year=create]:enabled");
    await wait("#confirmDialog[open]");
    if (count === 1) await shot("save");
    await accept();
    await wait("#yearDialog [data-year=delete]");
    if (count === 2) await shot("copy");
    await click("#yearDialog [data-year=refresh]");
    await wait("#yearDialog [data-year=create]");
  }
  await shot("archive");
  await script(`{const y=document.querySelector('${year}');y.value='2027';y.dispatchEvent(new Event('change'))}`);
  await page.waitUntil(`document.querySelector('${year}')?.value === '2027'`, "new year");
  await shot("new-year");

  await reset();
  await click(analysis);
  await wait("#yearDialog .yr-kpis");
  await shot("overview");
  const panel = async (target: string, name: string) => {
    await wait(`#yearDialog ${target}`);
    await script(`{
      const box = document.querySelector('#yearDialog .yr-box');
      const el = document.querySelector('#yearDialog ${target}').closest('.yr-panel');
      box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top
        - document.querySelector('#yearDialog .yr-dialog-head').getBoundingClientRect().height
        - document.querySelector('#yearDialog .yr-tabs').getBoundingClientRect().height - 13;
    }`);
    await shot(name);
  };
  await panel("[data-chart=months]", "months");
  const select = async (id: string) => {
    await click(`#yearDialog [data-year=${id}]`);
    await script("document.querySelector('#yearDialog .yr-box').scrollTop=0");
  };
  await select("usage");
  await shot("rates");
  await click("#yearDialog [data-month='12']");
  await panel("[data-chart=days]", "days");
  await panel("[data-chart=hours]", "hours");
  await panel("[data-chart=week]", "week");
  await select("radio");
  await panel("[data-chart=modes]", "modes");
  await select("devices");
  await panel("[data-chart=ranking]", "ranking");
  await select("activity");
  await shot("activity");
  if (left.size > 0) throw new Error(`No such shot: ${[...left].join(", ")}`);
}

const server = await serveDemoAssets();
try {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing demo port");
  const chrome = await launchChrome();
  try {
    for (const lang of ["zh", "en"] as const) await capture(chrome, `http://127.0.0.1:${address.port}`, lang);
  } finally { await closeChrome(chrome); }
} finally { server.close(); }
