import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { type DemoDaemon, startDemoDaemon } from "../../scripts/demo-router.ts";
import { SCAN_PAGE } from "../helpers/nradio-nros2.ts";
import { DESKTOP, PHONE, ROOT, TOKEN, isOpen, sidewaysOverflow, signIn, until, world } from "./console-helpers.ts";
import { setup, step, teardown } from "./hooks.ts";

/** The nearby-cells panel's button for the router's own scan. A file of its own: `--test-timeout` covers a whole file. */

const CARD = "document.getElementById('neighborsCard')";
const ROUTER_SCAN = "#neighborsCard [data-focus-key=nb-router-scan]";
const button = `document.querySelector('${ROUTER_SCAN}')`;
const rows = `document.querySelectorAll('#neighborsCard tbody tr').length`;
const readButton = `document.querySelector('#neighborsCard [data-focus-key=nb-scan]') !== null`;
/** Three placeholder cells, one more than the mock router's usual list. */
const FOUND = [
  { MODE: "NR SA", BAND: "78", EARFCN: "650000", PCI: "211", RSRP: "-88", RSRQ: "-13" },
  { MODE: "LTE", BAND: "1", EARFCN: "300", PCI: "211", RSRP: "-95", RSRQ: "-12" },
  { MODE: "LTE", BAND: "3", EARFCN: "1850", PCI: "142", RSRP: "-101", RSRQ: "-14" },
];

describe("the button for the router's own scan for nearby cells", () => {
  let chrome: ChromeHandle | null = null;
  let page: Page;

  setup(async () => {
    assert.ok(fs.existsSync(path.join(ROOT, "dist", "web", "public", "index.html")), "build the console first: npm run build:web");
    const launched = await step("headless Chrome", () => launchChrome());
    chrome = launched;
    page = await step("a browser tab", () => openPage(launched));
  });

  teardown(async () => {
    const running = chrome;
    if (running) await step("closing Chrome", () => closeChrome(running));
  });

  it("asks first, waits for the router and shows the cells; a scan that finds none keeps the list", async () => {
    type Cells = ReadonlyArray<Record<string, string>>;
    /** The scans that reached the router, each held until the test answers it (`null`: the router refuses). */
    const scans: Array<(cells: Cells | null) => void> = [];
    const requests: string[] = [];
    const demo: DemoDaemon = await startDemoDaemon({
      port: 0,
      token: TOKEN,
      scenario: "nradio-nros2",
      inFront: (router) => async (input, init) => {
        const { pathname } = new URL(input instanceof Request ? input.url : input);
        requests.push(pathname);
        if (pathname !== SCAN_PAGE) return await router(input, init);
        const cells = await new Promise<Cells | null>((resolve) => scans.push(resolve));
        // An empty answer leaves the driver to ask whether the scan is done: the mock router says it is, with none
        return cells === null ? new Response("", { status: 404 }) : Response.json({ result: { code: 0, neighbour: [cells] } });
      },
    });
    const sent = (): number => requests.filter((route) => route === SCAN_PAGE).length;
    try {
      await demo.stack.monitor.identifyDevice();
      await demo.stack.monitor.refreshNeighbors({ ignoreCooldown: true });
      // Without the live event: the cells must come with the answer itself
      demo.stack.monitor.removeAllListeners("neighbors");
      await signIn(page, demo, PHONE);
      await page.waitUntil(`${button} !== null && ${rows} === 2`, "the button and the router's own list");
      assert.equal(await page.evaluate(`${button}.tagName + '|' + ${button}.textContent.trim()`), "BUTTON|Router scan (goes offline)");
      assert.match(await page.evaluate<string>(`${button}.title`), /mobile connection drops for about a minute/);
      assert.match(await page.evaluate<string>(`${CARD}.textContent`), /Scan now/, "the plain read keeps its own button");
      // By the phone's own width: an emulated phone widens `innerWidth` to what overflows
      const fits = `document.scrollingElement.scrollWidth <= ${PHONE.width} && [...${CARD}.querySelectorAll('button')].every((b) => { const { left, right } = b.getBoundingClientRect(); return left >= 0 && right <= ${PHONE.width}; })`;
      assert.equal(await page.evaluate<boolean>(fits), true, "the panel fits a phone");

      // Cancel: nothing is sent
      await page.click(ROUTER_SCAN);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation");
      const asked = await page.evaluate<string>("document.getElementById('confirmDialog').textContent");
      assert.match(asked, /Have the router scan for nearby cells\?/);
      assert.match(asked, /about a minute.*up to two minutes.*sent once.*never starts one on its own/);
      assert.match(asked, /never checked on a real router/);
      assert.equal(await sidewaysOverflow(page), 0, "the confirmation fits a phone");
      await page.click("#confirmCancel");
      await page.waitUntil(`!${isOpen("confirmDialog")}`, "the confirmation closed");
      // A read through the same session queue ends behind whatever a press had sent
      await demo.stack.monitor.refreshNeighbors({ ignoreCooldown: true });
      assert.equal(sent(), 0, "cancel sends nothing");

      // Confirm: one scan, a busy button, no plain read, and the rest of the console at hand
      await page.click(ROUTER_SCAN);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation again");
      await page.click("#confirmOk");
      await until(() => scans.length === 1, "the scan at the router");
      await page.waitUntil(`${button}.getAttribute('aria-busy') === 'true' && /Scanning/.test(${button}.textContent)`, "the waiting state");
      assert.equal(await page.evaluate<boolean>(readButton), false, "no plain read meanwhile");
      assert.equal(await page.evaluate<boolean>(fits), true, "still fits a phone");
      await page.click(ROUTER_SCAN);
      assert.equal(await page.evaluate<boolean>(isOpen("confirmDialog")), false, "a second press asks nothing");
      // Away to the messages and back: still the same scan
      await page.evaluate("location.hash = '#sms'; true");
      await page.waitUntil(`${CARD}.getClientRects().length === 0`, "the messages page");
      await page.evaluate("location.hash = '#dashboard'; true");
      await page.waitUntil(`${CARD}.getClientRects().length > 0`, "the overview again");
      assert.equal(await page.evaluate(`${button}.getAttribute('aria-busy')`), "true");
      assert.equal(sent(), 1);
      scans[0]?.(FOUND);
      await page.waitUntil(`${rows} === 3 && !${button}.hasAttribute('aria-busy') && ${readButton}`, "the cells found");
      await page.waitUntil("/The router found 3 cells/.test(document.body.textContent)", "how many were found");

      // None found: said in the console's words, and the list stays
      await page.click(ROUTER_SCAN);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation a third time");
      await page.click("#confirmOk");
      await until(() => scans.length === 2, "the second scan at the router");
      scans[1]?.([]);
      await page.waitUntil("/The router found no cells or was not done/.test(document.body.textContent)", "that none were found");
      assert.equal(await page.evaluate<number>(rows), 3, "the earlier list was kept");
      assert.equal(sent(), 2, "sent once each");

      // A router that refuses: the console's usual message for a failed write, and the button is back
      await page.click(ROUTER_SCAN);
      await page.waitUntil(isOpen("confirmDialog"), "the confirmation a fourth time");
      await page.click("#confirmOk");
      await until(() => scans.length === 3, "the third scan at the router");
      scans[2]?.(null);
      await page.waitUntil(`document.querySelector('.toast-item[data-tone=error]') !== null && !${button}.hasAttribute('aria-busy')`, "the error");
      assert.equal(await page.evaluate<number>(rows), 3);
      assert.equal(sent(), 3, "not sent again");

      // Switched off by its owner: no button, and the plain read stays
      const model = demo.stack.scheduler.getStatus().device.model ?? "";
      demo.stack.scheduler.device.setDisabledWrites([{ model, feature: "neighborScan" }]);
      await signIn(page, demo, DESKTOP);
      await page.waitUntil(`${readButton} && ${rows} === 3`, "the panel");
      assert.equal(await page.evaluate<boolean>(`${button} === null`), true);
      assert.deepEqual(page.exceptions, []);
    } finally {
      for (const answer of scans) answer(null);
      await demo.close();
    }
  });

  it("is not there on the H168-383, which has no such scan", async () => {
    const demo = await world();
    try {
      await signIn(page, demo, DESKTOP);
      await page.waitUntil(`${rows} > 0 && ${readButton}`, "the panel");
      assert.equal(await page.evaluate<boolean>(`${button} === null`), true);
      assert.deepEqual(page.exceptions, []);
    } finally {
      await demo.close();
    }
  });
});
