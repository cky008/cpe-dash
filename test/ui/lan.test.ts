import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { LAN_SECTIONS, type LanSection } from "../../src/lan-settings.ts";
import { readIpRule } from "../../src/network-rules.ts";
import { buildIpRules } from "../../src/protocols/hilink/network-rules.ts";
import { jsonToXml } from "../../src/protocols/hilink/xml.ts";
import { PHONE, accessShown, closeDialogs, isOpen, literal, readGroup, showGroup, showLan, sidewaysOverflow, signIn, until, world } from "./console-helpers.ts";
import { setup, step, teardown } from "./hooks.ts";

// Each test owns a fresh simulated router. Keep this group within the same
// per-file time limit as the rest of the console on the oldest supported Node.
describe("local network and access control in a browser", () => {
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

  /** Where a device's "reserve an address" button lands. */
  const DHCP = "#controlsDialog [data-section=dhcp]";
  /** The card of the LAN panel a test works in: the router's settings show a group's cards together. */
  let card = "#controlsDialog";
  /**
   * Show a LAN panel by its name (its group, its card), or read the group again for "refresh".
   * False for anything else: a button inside the card.
   */
  const turnTo = async (id: string): Promise<boolean> => {
    if (id === "refresh") {
      await readGroup(page);
      return true;
    }
    if (!(LAN_SECTIONS as ReadonlyArray<string>).includes(id)) return false;
    card = await showLan(page, id as LanSection);
    return true;
  };

  it("shows a duplicate device once using the same representative as access control", async () => {
    const d = await world({ scenario: "security" });
    try {
      const snap = (await d.stack.monitor.refreshTopology({ ignoreCooldown: true }))!;
      const chosen = snap.hosts.find(host => host.active)!;
      chosen.displayName = "FirstPrinter";
      snap.hosts.push({ ...chosen, displayName: "DuplicatePrinter" });
      await signIn(page, d, PHONE);
      await page.waitUntil(`document.querySelector("#topologyCard tbody")?.textContent.includes("FirstPrinter")`, "device list");
      const labels = await page.evaluate<string>(`document.querySelector("#topologyCard tbody").textContent`);
      assert.doesNotMatch(labels, /DuplicatePrinter/);
    } finally { await d.close(); }
  });

  it("labels a sanitized router name instead of presenting two identical conflict options", async () => {
    const d = await world({ scenario: "security" });
    try {
      const { scheduler, monitor } = d.stack;
      const host = (await monitor.refreshTopology({ ignoreCooldown: true }))!.hosts.find(h => h.nickname)!;
      const alias = "Desk 192.168.8.20";
      await scheduler.stateStore.saveNicknames([{ router: scheduler.nicknameScope!, mac: host.macAddress.toUpperCase(), name: alias }]);
      const snap = (await monitor.refreshTopology({ ignoreCooldown: true }))!;
      const chosen = snap.hosts.find(h => h.nickname?.mode === "conflict")!;
      Object.assign(chosen.nickname!, { routerName: undefined, routerNameMasked: true });
      await signIn(page, d, PHONE);
      await page.waitUntil("document.querySelector('#topologyCard [data-name-conflict]')", "conflict");
      await page.click("#topologyCard [data-name-conflict]");
      await page.waitUntil("document.querySelector('#nicknameDialog [data-name=reveal]')", "hidden names");
      await page.click("#nicknameDialog [data-name=reveal]");
      const text = await page.evaluate<string>("document.querySelector('#nicknameDialog').innerText");
      assert.match(text, /check.*router.*page/i);
      assert.equal(text.split(alias).length, 2);
      assert.equal(await sidewaysOverflow(page), 0);
    } finally { await closeDialogs(page); await d.close(); }
  });

  it("keeps the nickname source visible after disabling edits with a cached conflict", async () => {
    const d = await world({ scenario: "security" });
    try {
      const { monitor, scheduler } = d.stack;
      const first = (await monitor.refreshTopology({ ignoreCooldown: true }))!.hosts.find(h => h.nickname)!;
      await scheduler.stateStore.saveNicknames([{ router: scheduler.nicknameScope!, mac: first.macAddress.toUpperCase(), name: "StudyAlias" }]);
      const cached = await monitor.refreshTopology({ ignoreCooldown: true });
      assert.ok(cached?.hosts.some(h => h.nickname?.mode === "conflict"));
      scheduler.device.setDisabledWrites([{ model: scheduler.device.current!.model, feature: "deviceNickname" }]);
      await signIn(page, d, PHONE);
      await page.waitUntil("document.querySelector('#topologyCard tbody tr')", "devices");
      const label = await page.evaluate<string>(`[...document.querySelectorAll('#topologyCard tbody tr')].find(row => row.textContent.includes("StudyAlias"))?.textContent ?? ""`);
      assert.match(label, /FengSui nickname/);
      assert.doesNotMatch(label, /Names differ/);
    } finally { await d.close(); }
  });

  it("offers a nickname from before identification without applying it to the router", async () => {
    const d = await world({ scenario: "security" });
    try {
      const { monitor, scheduler } = d.stack;
      const first = (await monitor.refreshTopology({ ignoreCooldown: true }))!.hosts.find(h => h.nickname)!;
      const router = scheduler.routerKey(scheduler.device.current!.model);
      scheduler.noteRouterModel(scheduler.device.current!.model, null, "demo-radio-a");
      const mac = first.macAddress.toUpperCase();
      assert.notEqual(router, scheduler.nicknameScope);
      await scheduler.stateStore.saveNicknames([{ router, mac, name: "PreviousAlias" }]);
      await monitor.refreshTopology({ ignoreCooldown: true });
      await signIn(page, d, { ...PHONE, width: 320 });
      await page.waitUntil("document.querySelector('#topologyCard tbody tr')", "devices");
      const edit = "#topologyCard [data-name-conflict]";
      assert.equal(await page.evaluate("document.getElementById('topologyCard').textContent.includes('PreviousAlias')"), false);
      assert.ok(await page.evaluate(`document.querySelector('${edit}') !== null`));
      await page.click(edit);
      const dialog = "document.querySelector('#nicknameDialog[open]')";
      await page.waitUntil(dialog, "nickname confirmation");
      const text = () => page.evaluate<string>(dialog + ".textContent");
      assert.match(await text(), /before FengSui could identify this router/);
      assert.doesNotMatch(await text(), /PreviousAlias/);
      await page.click("#nicknameDialog [data-name=reveal]");
      assert.match(await text(), /PreviousAlias/);
      assert.equal(await sidewaysOverflow(page), 0);
      await page.click("#nicknameDialog [data-name=local]");
      await page.waitUntil("document.querySelector('#confirmDialog[open]')", "confirm assignment");
      await page.click("#confirmOk");
      await page.waitUntil(`!${dialog} && document.getElementById('topologyCard').textContent.includes('PreviousAlias')`, "nickname assigned");
      assert.equal(d.router.cpe!.count("/api/lan/changedevicename", "POST"), 0);
      assert.deepEqual(scheduler.stateStore.getState().localNicknames, [{ router: scheduler.nicknameScope, mac, name: "PreviousAlias" }]);
      assert.deepEqual(page.exceptions, []);
    } finally { await d.close(); }
  });

  for (const choice of ["local", "router"]) {
    it(`requires an explicit choice on nickname conflicts, accepting ${choice} on a phone`, async () => {
      const d = await world({ scenario: "security" });
      try {
        const { monitor, scheduler } = d.stack;
        const cpe = d.router.cpe;
        assert.ok(cpe);
        const first = (await monitor.refreshTopology({ ignoreCooldown: true }))?.hosts.find(h => h.nickname);
        const router = scheduler.nicknameScope;
        assert.ok(first && router);
        const name = "Studio & Desk";
        await scheduler.stateStore.saveNicknames([{ router, mac: first.macAddress.toUpperCase(), name }]);
        const second = (await monitor.refreshTopology({ ignoreCooldown: true }))?.hosts.find(h => h.nickname?.mode === "conflict");
        assert.ok(second);
        await signIn(page, d, { ...PHONE, width: 320 });
        const edit = "#topologyCard [data-name-conflict]";
        const dialog = "document.querySelector('#nicknameDialog[open]')";
        await page.waitUntil("document.querySelector('#topologyCard tbody tr')", "device list");
        assert.ok(await page.evaluate(`document.querySelector('${edit}') !== null`));
        await page.click(edit);
        await page.waitUntil(dialog, "conflict panel");
        const text = () => page.evaluate<string>(dialog + ".textContent");
        assert.ok(!(await text()).includes(name) && !(await text()).includes(first.displayName));
        await page.click("#nicknameDialog [data-name=reveal]");
        assert.ok((await text()).includes(name) && (await text()).includes(first.displayName));
        assert.ok(await page.evaluate(`${dialog}.scrollWidth <= document.documentElement.clientWidth && document.documentElement.scrollWidth <= document.documentElement.clientWidth`));
        const count = () => cpe.count("/api/lan/changedevicename", "POST");
        await page.click(`#nicknameDialog [data-name=${choice}]`);
        await page.waitUntil("document.querySelector('#confirmDialog[open]')", "resolve choice");
        await page.click("#confirmCancel");
        assert.equal(count(), 0);
        assert.equal(scheduler.stateStore.getState().localNicknames.length, 1);
        await page.click(`#nicknameDialog [data-name=${choice}]`);
        await page.waitUntil("document.querySelector('#confirmDialog[open]')", "confirm choice again");
        await page.click("#confirmOk");
        await page.waitUntil(`!${dialog} && !document.querySelector('${edit}')`, "conflict resolved");
        assert.equal(count(), choice === "local" ? 1 : 0);
        assert.equal(scheduler.stateStore.getState().localNicknames.length, 0);
        assert.deepEqual(page.exceptions, []);
      } finally { await d.close(); }
    });
  }

  it("keeps the router log hidden until revealed and shows it as inert text on a phone", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const path = "/api/log/loginfo";
      card = await showLan(page, "routerLog");
      // The log is read when it is asked for, not by opening its group
      assert.equal(cpe.count(path), 0);
      await page.click(card + " [data-action=read]");
      const text = () => page.evaluate<string>(`document.querySelector('${card}').textContent`);
      await page.waitUntil(`document.querySelector('${card}').textContent.includes('5 seconds')`, "login note");
      assert.doesNotMatch(await text(), /Lab entry|192\.0\.2\.17/);
      const eye = "#controlsDialog button[aria-pressed][aria-label]";
      await page.click(eye);
      assert.match(await text(), /Lab entry.*<em>/);
      assert.equal(await page.evaluate<boolean>(`!!document.querySelector('${card} em')`), false);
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
      assert.equal(cpe.count(path), 0);
      // The list is a card of its own under the switch, read as its group opens
      card = await showLan(page, "upnpMappings");
      assert.equal(await page.evaluate("document.querySelector('#controlsDialog [data-upnp-unlisted]') === null"), true, "the list is there, so nothing about a missing one");
      await page.waitUntil(`document.querySelector('${card}')?.textContent.includes('9443')`, "UPnP mapping");
      const text = await page.evaluate<string>(`document.querySelector('${card}').textContent`);
      assert.match(text, /studio-mac/);
      assert.match(text, /TCP/);
      assert.doesNotMatch(text, /192\.168\.8\.21|Lab player/);
      assert.equal(await sidewaysOverflow(page), 0);
      assert.equal(cpe.count(path), 1);
      assert.equal(cpe.count(path, "POST"), 0);
    } finally { await d.close(); }
  });

  it("tells an unread UPnP list from an empty one and from a feature the model lacks", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      card = await showLan(page, "upnpMappings");
      const answer = (settings: unknown) => page.evaluate(`(() => {
        const send = window.fetch;
        window.fetch = async (...request) => {
          if (!String(request[0]).endsWith('/api/lan-settings/refresh') || !String(request[1]?.body).includes('upnpMappings')) return send(...request);
          window.fetch = send;
          return Response.json({ ok: true, settings: JSON.parse(${literal(JSON.stringify(settings))}) });
        };
        return true;
      })()`);
      const text = () => page.evaluate<string>(`document.querySelector('${card} fieldset').textContent`);
      const shows = (expected: string) => page.waitUntil(`document.querySelector('${card} fieldset')?.textContent.includes(${literal(expected)})`, expected);
      const none = "No devices have requested ports";
      await answer(null);
      await readGroup(page);
      await shows("Could not read the port mapping list");
      assert.ok(!(await text()).includes(none));
      assert.doesNotMatch(await text(), /does not provide|UPnP is off/);
      await answer({ section: "upnpMappings", enabled: true, entries: [] });
      await readGroup(page);
      await shows(none);
      assert.doesNotMatch(await text(), /Could not read/);
      await answer({ section: "upnpMappings", enabled: false, entries: [] });
      await readGroup(page);
      await shows("UPnP is off");
      assert.ok(!(await text()).includes(none));
    } finally { await d.close(); }
  });

  it("keeps read-only UPnP mappings in the router's settings when switch writes are disabled", async () => {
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
      assert.equal(cpe.count(path), 0);
      card = await showLan(page, "upnpMappings");
      await page.waitUntil(`document.querySelector('${card}')?.textContent.includes('9443')`, "UPnP list");
      assert.equal(cpe.count(path), 1);
      assert.equal(cpe.count(path, "POST"), 0);
      assert.deepEqual(cpe.stats.writes.slice(writes).map(w => w.path), []);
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
        if (await turnTo(id)) return;
        const selector = `${card} [data-action=` + id + "]";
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
        const selector = domain ? `${card} fieldset label` : `${card} select[name=host] option`;
        const choices = `[...document.querySelectorAll('${selector}')].filter(o=>o.textContent.includes('Studio'))`;
        const labels = await page.evaluate<string[]>(choices + ".map(o=>o.textContent)");
        assert.equal(labels.length, 2);
        assert.equal(new Set(labels).size, 2, section);
        const first = labels[0]!.match(/Studio · #\d+ · 02:00:5E:\*\*:\*\*:\*\*/)?.[0];
        assert.ok(first);
        selected ||= first;
        assert.equal(first, selected);
        if (domain) {
          await page.evaluate(choices + `[0].querySelector('input').click(); document.querySelector('${card} input[name=domain]').value = 'library.example.org'; true`);
        } else {
          await page.evaluate(`(() => {
            const option = ${choices}[0];
            option.selected = true;
            option.parentElement.dispatchEvent(new Event('change'));
            if (${section === "portForward"}) for (const [key, val] of Object.entries({name:'Lab',wanPorts:'8443',lanPorts:'443'}))
              document.querySelector('${card} input[name=' + key + ']').value = val;
            return true;
          })()`);
        }
        await act("stage");
        const staged = await page.evaluate<string>(`document.querySelector('${card}').textContent`);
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
        if (await turnTo(id)) return;
        const button = `${card} [data-action=` + id + "]";
        await page.waitUntil(`document.querySelector('${button}')?.disabled === false`, "action " + id, 4000);
        await page.click(button);
      };
      await page.waitUntil("document.querySelector('#topologyCard').textContent.includes('no-id')", "incomplete host is visible", 4000);
      await page.click("#topologyCard [data-action=lan]");
      for (const section of ["ipFilter", "portForward"]) {
        await act(section);
        await act("add");
        const choices = await page.evaluate<string>(`document.querySelector('${card} select[name=host]').textContent`);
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
      const btn = (id: string) => `${card} [data-action=` + id + "]";
      const act = async (id: string) => {
        if (await turnTo(id)) return;
        await page.waitUntil(`document.querySelector('${btn(id)}')?.disabled === false`, "action " + id, 4000);
        await page.click(btn(id));
      };
      await page.waitUntil("document.querySelector('#topologyCard [data-action=lan]')", "LAN button", 4000);
      await page.click("#topologyCard [data-action=lan]");
      await act("portForward");
      await page.waitUntil(`document.querySelector('${card}')?.textContent.includes('9910-9915')`, "reserved range");
      assert.match(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /private|carrier/i);
      const confirmation = () => page.evaluate<string>("document.querySelector('#confirmBody').textContent");
      await act("add");
      assert.match(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /New rules default to disabled.*Check the result after saving/);
      await page.evaluate(`(() => {
        for (const [key, val] of Object.entries({ name: "Lab", lan: "192.168.8.21", wanPorts: "8443", lanPorts: "443", remote: "198.51.100.10" }))
          document.querySelector('${card} input[name=' + key + ']').value = val;
        return true;
      })()`);
      await act("stage");
      const eye = "#controlsDialog button[aria-pressed][aria-label]";
      await page.click(eye);
      assert.match(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /Lab · TCP/);
      await page.click(eye);
      assert.doesNotMatch(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /Lab · TCP/);
      assert.equal(await sidewaysOverflow(page), 0);
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "add forwarding rule");
      assert.match(await confirmation(), /Added or changed · Disabled/);
      assert.doesNotMatch(await confirmation(), /take effect once saved|no source limit/);
      await page.click("#confirmOk");
      await until(() => cpe.router.lan.forwards.includes("<VirtualServerStatus>0"), "disabled forward");
      await page.waitUntil(`document.querySelector('${card} [data-action=save]')?.disabled === true`, "verified table");
      await act("toggle");
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "enable forwarding rule");
      assert.match(await page.evaluate<string>("document.querySelector('#confirmDialog').textContent"), /8443/);
      assert.match(await confirmation(), /Added or changed · Enabled/);
      assert.match(await confirmation(), /take effect once saved/);
      assert.doesNotMatch(await confirmation(), /no source limit/);
      await page.click("#confirmOk");
      await until(() => cpe.router.lan.forwards.includes("<VirtualServerStatus>1"), "enabled forward");
      assert.equal(cpe.count("/api/security/virtual-servers", "POST"), 2);
    } finally { await d.close(); }
  });

  it("warns about a forward open to every source and reports a rule the router enabled by itself", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const { lan } = cpe.router;
      const post = lan.post.bind(lan);
      lan.post = (path, xml) => {
        const reply = post(path, xml);
        lan.forwards = lan.forwards.replace("<VirtualServerStatus>0", "<VirtualServerStatus>1");
        return reply;
      };
      await signIn(page, d, PHONE);
      const act = async (id: string) => {
        if (await turnTo(id)) return;
        const button = `${card} [data-action=` + id + "]";
        await page.waitUntil(`document.querySelector('${button}')?.disabled === false`, "action " + id, 4000);
        await page.click(button);
      };
      const review = async () => {
        await act("save");
        await page.waitUntil(isOpen("confirmDialog"), "review forwarding");
        return page.evaluate<string>("document.querySelector('#confirmBody').textContent");
      };
      await page.waitUntil("document.querySelector('#topologyCard [data-action=lan]')", "LAN button", 4000);
      await page.click("#topologyCard [data-action=lan]");
      await act("portForward");
      await act("add");
      await page.evaluate(`(() => {
        for (const [key, val] of Object.entries({ name: "Lab", lan: "192.168.8.21", wanPorts: "8443", lanPorts: "443" }))
          document.querySelector('${card} input[name=' + key + ']').value = val;
        return true;
      })()`);
      await act("stage");
      const off = await review();
      assert.match(off, /Added or changed · Disabled/);
      assert.doesNotMatch(off, /take effect once saved|no source limit/);
      await page.click("#confirmCancel");
      await act("toggle");
      const on = await review();
      assert.match(on, /no source limit/);
      assert.match(on, /take effect once saved/);
      await page.click("#confirmCancel");
      await act("toggle");
      await review();
      await page.click("#confirmOk");
      await page.waitUntil("[...document.querySelectorAll('.toast-item')].some(e => e.textContent.includes('differ from what you saved'))", "mismatch reported");
      await page.waitUntil(`document.querySelector('${card} [data-action=toggle]')?.textContent === 'Disable'`, "the rule is shown as enabled");
      assert.equal(cpe.count("/api/security/virtual-servers", "POST"), 1);
    } finally { await d.close(); }
  });

  it("marks stored rules unchanged when switching the active IP list and says they apply at once", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const rule = readIpRule({ enabled: true, protocol: "both", lan: "192.0.2.35", wan: "" });
      cpe.router.lan.ip.allow = jsonToXml("response", buildIpRules("allow", [rule])).match(/<IPFilters>(.*)<\/IPFilters>/s)?.[1] ?? "";
      assert.ok(cpe.router.lan.ip.allow);
      await signIn(page, d, PHONE);
      const act = async (id: string) => {
        if (await turnTo(id)) return;
        const button = `${card} [data-action=` + id + "]";
        await page.waitUntil(`document.querySelector('${button}')?.disabled === false`, "action " + id, 4000);
        await page.click(button);
      };
      await page.waitUntil("document.querySelector('#topologyCard [data-action=lan]')", "LAN button", 4000);
      await page.click("#topologyCard [data-action=lan]");
      await act("ipFilter");
      await act("allow");
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "switch the active list");
      const text = await page.evaluate<string>("document.querySelector('#confirmBody').textContent");
      for (const expected of [/Unchanged · Enabled/, /leaves the other one stored but inactive/, /take effect once saved/]) assert.match(text, expected);
      assert.doesNotMatch(text, /Added or changed/);
      await page.click("#confirmCancel");
      assert.equal(cpe.count("/api/security/white-lan-ip-filter", "POST"), 0);
    } finally { await d.close(); }
  });

  it("edits domain lists by device without expanding a scoped rule to the entire household", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const btn = (id: string) => `${card} [data-action=` + id + "]";
      const act = async (id: string) => {
        if (await turnTo(id)) return;
        await page.waitUntil(`document.querySelector('${btn(id)}')?.disabled === false`, "action " + id, 4000);
        await page.click(btn(id));
      };
      await page.waitUntil("document.querySelector('#topologyCard [data-action=lan]')", "LAN button", 4000);
      await page.click("#topologyCard [data-action=lan]");
      await act("domainFilter");
      await act("add");
      await page.evaluate(`document.querySelector('${card} input[name=domain]').value = 'library.example.org'; true`);
      await page.evaluate(`[...document.querySelectorAll('${card} label')].find(l => l.textContent.includes('studio-mac')).querySelector('input').click();true`);
      await act("stage");
      assert.doesNotMatch(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /library\.example\.org/);
      const eye = "#controlsDialog button[aria-pressed][aria-label]";
      await page.click(eye);
      assert.match(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /library\.example\.org/);
      await page.click(eye);
      assert.doesNotMatch(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /library\.example\.org/);
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "domain confirmation");
      const confirmation = () => page.evaluate<string>("document.querySelector('#confirmBody').textContent");
      assert.match(await confirmation(), /Added or changed · Enabled/);
      assert.match(await confirmation(), /This list is not in force/);
      assert.doesNotMatch(await confirmation(), /take effect once saved|names no device/);
      assert.equal(await sidewaysOverflow(page), 0);
      await page.click("#confirmOk");
      await until(() => /<value>library\.example\.org<\/value>/.test(cpe.router.lan.domains.deny), "submitted domain");
      assert.ok(cpe.router.lan.domains.deny.includes("<devicemac>"));
      assert.equal(cpe.router.firewall.urlFilter, 0);
      await page.waitUntil(`document.querySelector('${card} [data-action=save]')?.disabled === true`, "domain list verified");
      // With the filter on, a second rule without a device reaches everyone at once.
      cpe.router.firewall.urlFilter = 1;
      await act("refresh");
      await act("add");
      await page.evaluate(`document.querySelector('${card} input[name=domain]').value = 'everyone.example.org'; true`);
      await act("stage");
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "rule for every device");
      for (const expected of [/Unchanged · Enabled/, /Added or changed · Enabled/, /names no device.*every device, including the FengSui host/, /take effect once saved/]) {
        assert.match(await confirmation(), expected);
      }
      assert.doesNotMatch(await confirmation(), /This list is not in force/);
      await page.click("#confirmCancel");
      await act("reset");
      assert.equal(cpe.count("/api/security/url-filter", "POST"), 1);
      await act("allow");
      await page.click(eye);
      assert.equal(await page.evaluate<string>(`document.querySelector('${card} [data-action=allow]').getAttribute('aria-pressed')`), "true");
      await page.click(eye);
      await act("add");
      await page.evaluate(`document.querySelector('${card} input[name=domain]').value = 'other.example.org'; true`);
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
      const btn = (id: string) => `${card} [data-action=` + id + "]";
      const act = async (id: string) => {
        if (await turnTo(id)) return;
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
      await page.evaluate(`document.querySelector('${card} input[name=lan]').value = '192.0.2.35'; true`);
      await act("stage");
      assert.equal(await sidewaysOverflow(page), 0);
      assert.doesNotMatch(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /192\.0\.2\.35/);
      const eye = "#controlsDialog button[aria-pressed][aria-label]";
      await page.click(eye);
      assert.match(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /192\.0\.2\.35/);
      for (const language of ["zh-CN", "en"]) {
        await page.evaluate("document.querySelector('[data-action=toggle-locale]').click(); true");
        await page.waitUntil(`document.documentElement.lang === '${language}'`, "change language");
        assert.match(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /192\.0\.2\.35/);
        assert.equal(await page.evaluate<boolean>(`document.querySelector('${card} [data-action=save]').disabled`), false);
      }
      await page.click(eye);
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "IP filter confirmation");
      const confirmation = await page.evaluate<string>("document.querySelector('#confirmBody').textContent");
      assert.match(confirmation, /Added or changed · Enabled/);
      assert.match(confirmation, /take effect once saved/);
      await page.click("#confirmCancel");
      assert.equal(cpe.count(path, "POST"), 0);
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "IP filter confirmation again");
      await page.click("#confirmOk");
      await until(() => cpe.count(path, "POST") === 1, "submitted IP rules");
      await page.waitUntil(`document.querySelector('${card} [data-action=save]')?.disabled === true`, "verified table");
      await act("toggle");
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "disable IP filter");
      await page.click("#confirmOk");
      await until(() => cpe.router.lan.ip.deny.includes("<LanIPFilterStatus>0"), "disabled IP rule");
      await page.waitUntil(`document.querySelector('${card} [data-action=save]')?.disabled === true`, "verified change");
      await act("remove");
      await act("save");
      await page.waitUntil(isOpen("confirmDialog"), "clear IP filter");
      await page.click("#confirmOk");
      await until(() => !cpe.router.lan.ip.deny, "removed IP rule");
      assert.equal(cpe.count(path, "POST"), 3);
    } finally { await d.close(); }
  });

  it("does not apply a confirmation left open across a router change: the page refuses once it has heard, and until then the daemon checks the DHCP revision", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      const cpe = d.router.cpe!;
      const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(t => t.textContent.includes('studio-mac'))";
      await page.waitUntil(row + "?.querySelector('[data-action=reserve-ip]')", "reserve control");
      await page.evaluate(row + ".querySelector('[data-action=reserve-ip]').click(); true");
      card = DHCP;
      await page.waitUntil(`document.querySelector('${card} [data-action=reserve]')`, "reserve address");
      await page.click(`${card} [data-action=reserve]`);
      await page.waitUntil(isOpen("confirmDialog"), "reservation confirmation");
      d.stack.scheduler.device.forget();
      await d.stack.monitor.identifyDevice();
      const path = "/api/dhcp/static-addr-info";
      const reads = cpe.count(path, "GET");
      await page.click("#confirmOk");
      // Whoever hears of the other router first stops the change. The panel reads its group as it is shown and
      // again when the daemon drops what it knew, so the page may know by now: it then says the router changed
      // and sends nothing. Until it knows, the daemon reads the reservations in the write's own session and
      // finds them another router's. Which of the two comes first is a matter of milliseconds.
      const refused = "[...document.querySelectorAll('#toasts .toast-item')].some((el) => /The router changed/.test(el.textContent))";
      const deadline = Date.now() + 10_000;
      let byPage = false;
      while (!(byPage = await page.evaluate<boolean>(refused)) && cpe.count(path, "GET") === reads) {
        assert.ok(Date.now() < deadline, "the confirmation was neither refused by the page nor checked by the daemon");
        await sleep(100);
      }
      // Either way the confirmation is over, and nothing follows it to the router
      await page.waitUntil(`!(${isOpen("confirmDialog")})`, "the confirmation closing");
      if (byPage) await sleep(300);
      await until(() => !cpe.isSlotTaken(), "the router's session ended");
      assert.equal(cpe.count(path, "POST"), 0);
    } finally { await d.close(); }
  });

  it("enters a different DHCP address, masks it on blur and edits the pending reservation before renewal", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, { ...PHONE, width: 320, height: 720 });
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('studio-mac'))";
      await page.waitUntil(row + "?.querySelector('[data-action=reserve-ip]')", "reserve control");
      await page.evaluate(row + ".querySelector('[data-action=reserve-ip]').click(); true");
      card = DHCP;
      const field = `document.querySelector('${card} input[name=reservedIp]')`;
      const button = `${card} [data-action=reserve]`;
      const eye = "#controlsDialog button[aria-pressed][aria-label]";
      await page.waitUntil(field, "editable IPv4 address", 4000);
      assert.equal(await page.evaluate(field + ".value"), "");
      assert.match(await page.evaluate<string>(field + ".placeholder"), /\*/);
      const enter = (value: string) => page.evaluate(`(() => {
        const input = ${field}; input.focus(); input.value = ${literal(value)};
        input.dispatchEvent(new Event('input')); input.blur(); return true;
      })()`);
      for (const bad of ["", "invalid", "192.168.8.1", "192.168.8.255", "192.168.7.44", "192.168.8.33"]) {
        await enter(bad);
        assert.equal(await page.evaluate(`document.querySelector('${button}').disabled`), true, bad);
        assert.equal(await page.evaluate(field + ".getAttribute('aria-invalid')"), "true");
      }
      await enter("192.168.8.85");
      assert.equal(await page.evaluate(field + ".value"), "");
      assert.equal(await sidewaysOverflow(page), 0);
      await page.click(eye);
      assert.equal(await page.evaluate(field + ".value"), "192.168.8.85");
      await page.click(button);
      await page.waitUntil(isOpen("confirmDialog"), "reservation confirmation");
      const message = () => page.evaluate<string>("document.getElementById('confirmBody').innerText");
      for (const address of ["192.168.8.21", "192.168.8.85"]) assert.ok((await message()).includes(address));
      await page.click("#confirmCancel");
      assert.equal(cpe.router.reservations.length, 0);
      await page.click(eye);
      await page.click(button);
      await page.waitUntil(isOpen("confirmDialog"), "masked confirmation");
      assert.doesNotMatch(await message(), /192\.168\.8\.(?:21|85)/);
      await page.click("#confirmOk");
      await page.waitUntil(`document.querySelector('${card} [data-action=release]')`, "reserved");
      assert.equal(cpe.router.reservations[0]?.HostIp, "192.168.8.85");
      await closeDialogs(page);
      await page.waitUntil("!document.getElementById('controlsDialog').open", "previous drawer closed");
      card = await showLan(page, "dhcp");
      const edit = `${card} [data-action=edit-reservation]`;
      await page.waitUntil(`document.querySelector('${edit}')`, "change the still pending address");
      // Saved in the router's table, but the device still uses its old lease. Both are shown.
      const pending = `document.querySelector('${card} [data-lease-pending]')?.textContent`;
      assert.match(await page.evaluate<string>(pending), /IP in the device list.*not have renewed or reconnected.*out of date/);
      assert.doesNotMatch(await page.evaluate<string>(pending), /192\.168\.8\.21/);
      await page.click(edit);
      await page.click(eye);
      assert.match(await page.evaluate<string>(pending), /192\.168\.8\.21/);
      assert.equal(await page.evaluate(field + ".value"), "192.168.8.85");
      assert.equal(await page.evaluate(`document.querySelector('${button}').disabled`), true);
      await page.evaluate(field + ".focus(); true");
      await page.click(eye);
      assert.equal(await page.evaluate(field + ".value"), "");
      await page.click(eye);
      await enter("192.168.8.87");
      await page.click(button);
      await page.waitUntil(isOpen("confirmDialog"), "replacement");
      for (const address of ["192.168.8.21", "192.168.8.85", "192.168.8.87"]) assert.ok((await message()).includes(address));
      await page.click("#confirmOk");
      await until(() => cpe.router.reservations[0]?.HostIp === "192.168.8.87", "reservation updated before renewing");
      await page.waitUntil(`document.querySelector('${card} fieldset')?.textContent.includes('192.168.8.87')`, "new reservation listed");
      await page.click(`${card} [data-action=release]`);
      await page.waitUntil(isOpen("confirmDialog"), "release a reservation the device does not use yet");
      assert.match(await message(), /Reserved IPv4 192\.168\.8\.87/);
      assert.match(await message(), /IP in the device list 192\.168\.8\.21/);
      await page.click("#confirmCancel");
      assert.equal(cpe.count("/api/dhcp/static-addr-info", "POST"), 2);
      assert.equal(await sidewaysOverflow(page), 0);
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
      card = DHCP;
      await page.waitUntil(`document.querySelector('${card}')?.textContent.includes('DNS')`, "DHCP details");
      assert.match(await page.evaluate<string>(`document.querySelector('${card}').textContent`), /24 h|86400/);
      assert.equal(await sidewaysOverflow(page), 0);
      await page.click(`${card} [data-action=reserve]`);
      await page.waitUntil(isOpen("confirmDialog"), "reservation confirmation");
      const badge = (await page.evaluate<string>(row + ".textContent")).match(/#\d+ · [0-9A-F:]+:\*\*:\*\*:\*\*/i)?.[0];
      assert.ok(badge);
      const confirmation = () => page.evaluate<string>("document.getElementById('confirmBody').innerText");
      assert.ok((await confirmation()).includes(badge), "the same masked device number follows the selected row");
      await page.click("#confirmCancel");
      assert.equal(cpe.count("/api/dhcp/static-addr-info", "POST"), 0);
      await page.click(`${card} [data-action=reserve]`);
      await page.waitUntil(isOpen("confirmDialog"), "reservation confirmation again");
      await page.click("#confirmOk");
      await page.waitUntil(`document.querySelector('${card} [data-action=release]') !== null`, "reservation saved");
      await page.waitUntil("document.querySelector('#controlsDialog > .fs-toasts .toast-item')", "reservation result in the open drawer", 2000);
      assert.equal(await page.evaluate("document.querySelectorAll('.toast-item[data-tone=success]').length"), 1);
      assert.equal(cpe.router.reservations.length, 1);
      assert.equal(await page.evaluate(`document.querySelector('${card} [data-lease-pending]') === null`), true, "the device already uses the reserved address");
      await page.click(`${card} [data-action=release]`);
      await page.waitUntil(isOpen("confirmDialog"), "confirm removal");
      assert.ok((await confirmation()).includes(badge));
      assert.match(await confirmation(), /may keep its current address, even after reconnecting/);
      assert.match(await confirmation(), /Reserved IPv4/);
      assert.doesNotMatch(await confirmation(), /IP in the device list/);
      await page.click("#confirmOk");
      await until(() => cpe.router.reservations.length === 0, "reservation removed");
      assert.equal(cpe.count("/api/dhcp/static-addr-info", "POST"), 2);
    } finally { await d.close(); }
  });

  for (const readable of [true, false]) {
    it(`says the reservation ${readable ? "differs from" : "was not read back after"} the confirmed save`, async () => {
      const d = await world({ scenario: "security" });
      try {
        await signIn(page, d, PHONE);
        const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('studio-mac'))";
        await page.waitUntil(row + "?.querySelector('[data-action=reserve-ip]')", "reserve control");
        await page.evaluate(row + ".querySelector('[data-action=reserve-ip]').click(); true");
        card = DHCP;
        await page.waitUntil(`document.querySelector('${card} [data-action=reserve]')`, "reserve address");
        await page.evaluate(`(() => {
          const send = window.fetch;
          window.fetch = async (...request) => {
            const res = await send(...request);
            if (!String(request[0]).endsWith('/api/control/dhcp-reservation')) return res;
            window.fetch = send;
            const body = await res.json();
            return Response.json({ ...body, changed: false, verified: false, settings: ${readable} ? { ...body.settings, reservations: [] } : null });
          };
          return true;
        })()`);
        await page.click(`${card} [data-action=reserve]`);
        await page.waitUntil(isOpen("confirmDialog"), "reservation confirmation");
        await page.click("#confirmOk");
        const toasts = "[...document.querySelectorAll('.toast-item')].map(e => e.textContent).join(' ')";
        const expected = readable ? "differ from what you saved" : "couldn't read it back";
        await page.waitUntil(`(${toasts}).includes(${literal(expected)})`, expected);
        const other = readable ? "couldn't read it back" : "differ from what you saved";
        assert.ok(!(await page.evaluate<string>(toasts)).includes(other));
        const panel = await page.evaluate<string>(`document.querySelector('${card} fieldset').textContent`);
        assert.match(panel, readable ? /No entries/ : /Could not read all settings/);
        assert.equal(d.router.cpe!.count("/api/dhcp/static-addr-info", "POST"), 1);
      } finally { await d.close(); }
    });
  }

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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      await page.waitUntil(accessShown, "access panel");
      await page.click("#controlsDialog [data-section=access] [data-action=open-schedules]");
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

  it("distinguishes a missing time rule feature from an incomplete read", async () => {
    const d = await world({ scenario: "security" });
    try {
      const { monitor } = d.stack;
      const missing = { supported: false, maxRules: 0, rules: [] };
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      monitor.patchCachedAccessControl({ timeRules: missing });
      await signIn(page, d, PHONE);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      await page.waitUntil(accessShown, "access panel");
      const content = "document.querySelector('#controlsDialog [data-section=access]').textContent";
      await page.waitUntil(content + ".includes('Internet time')", "time section");
      assert.match(await page.evaluate<string>(content), /could not read internet time/i);
      monitor.patchCachedAccessControl({ timeRules: { ...missing, knownAbsent: true } });
      await page.waitUntil(content + ".includes('This firmware has no internet time rules')", "confirmed missing feature");
      assert.doesNotMatch(await page.evaluate<string>(content), /could not read internet time/i);
    } finally { await d.close(); }
  });

  it("disables native bedtime when the router has no free time windows", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe!;
      cpe.router.timeRules.max = cpe.router.timeRules.rules.length;
      await d.stack.monitor.refreshAccessControl({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      await page.waitUntil(accessShown, "access panel");
      await page.click("#controlsDialog [data-section=access] [data-action=open-schedules]");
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

  for (const disabled of [true, false]) {
    it(`confirms both schedule types using the chosen local nickname (editing disabled ${disabled})`, async () => {
      const d = await world({ scenario: "security" });
      try {
        const { scheduler, monitor } = d.stack;
        const mac = "02:00:5E:10:00:03";
        const router = scheduler.nicknameScope!;
        const host = (await monitor.refreshTopology({ ignoreCooldown: true }))!.hosts.find(h => h.macAddress === mac)!;
        if (disabled) scheduler.device.setDisabledWrites([{ model: scheduler.device.current!.model, feature: "deviceNickname" }]);
        await scheduler.stateStore.saveNicknames([{ router, mac, name: "StudyAlias" }]);
        const selected = (await monitor.refreshTopology({ ignoreCooldown: true }))!.hosts.find(h => h.macAddress === mac)!;
        assert.equal(selected.nickname?.mode, disabled ? undefined : "conflict");
        await signIn(page, d, PHONE);
        await page.waitUntil("document.querySelector('#topologyCard tbody tr')", "devices");
        if (disabled) {
          const label = await page.evaluate<string>(`[...document.querySelectorAll('#topologyCard tbody tr')].find(row => row.textContent.includes("StudyAlias"))?.textContent ?? ""`);
          assert.match(label, /FengSui nickname/);
        }
        await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
        await page.waitUntil(accessShown, "access panel");
        const pick = `[...document.querySelectorAll('#controlsDialog [data-section=access] section:not([data-section=firewall]) select')].find(el => el.textContent.includes("StudyAlias") && el.parentElement.querySelector('input[aria-label="MAC address"]'))`;
        await page.waitUntil(`!!(${pick})`, "Wi-Fi picker");
        await page.evaluate(`(() => { const el=${pick}; el.value=${literal(mac)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
        await page.evaluate(`(${pick}).parentElement.querySelector('button').click();true`);
        await page.waitUntil(isOpen("confirmDialog"), "add to Wi-Fi list");
        const add = await page.evaluate<string>("document.getElementById('confirmDialog').textContent");
        assert.match(add, /StudyAlias/);
        assert.ok(!add.includes(host.displayName));
        await page.click("#confirmCancel");
        await page.waitUntil("!" + isOpen("confirmDialog"), "confirmation closed");
        await page.click("#controlsDialog [data-section=access] [data-action=open-schedules]");
        const field = (key: string) => `#scheduleDialog [data-schedule="${key}"]`;
        await page.waitUntil(`document.querySelector(${literal(field("device"))})?.textContent.includes('StudyAlias')`, "device picker");
        for (const [key, value] of [["device", mac], ["kind", "bedtime"]] as const) {
          await page.evaluate(`(() => { const el=document.querySelector(${literal(field(key))}); el.value=${literal(value)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
          await page.click(field("save"));
          await page.waitUntil(isOpen("confirmDialog"), "confirmation");
          const text = await page.evaluate<string>("document.getElementById('confirmDialog').textContent");
          assert.match(text, /StudyAlias/);
          assert.ok(!text.includes(host.displayName));
          await page.click("#confirmCancel");
          await page.waitUntil("!" + isOpen("confirmDialog"), "confirmation closed");
        }
      } finally { await closeDialogs(page); await d.close(); }
    });
  }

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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      await page.waitUntil(accessShown, "access panel");
      await page.click("#controlsDialog [data-section=access] [data-action=open-schedules]");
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
      assert.doesNotMatch(await page.evaluate<string>("document.querySelector('#topologyCard').textContent"), /Device access/);
      await showGroup(page, "firewall");
      const fw = "[...document.querySelectorAll('#controlsDialog label')].find(label => label.textContent.trim().startsWith('Firewall MAC filter'))";
      await page.waitUntil(`Boolean(${fw})`, "MAC switch");
      const hint = await page.evaluate<string>(`${fw}.textContent`);
      assert.match(hint, /editing.*disabled.*FengSui settings → Device/i);
      assert.doesNotMatch(hint, /under Devices/);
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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click();true");
      await page.waitUntil(accessShown, "access panel");
      await page.click("#controlsDialog [data-section=access] [data-action=open-schedules]");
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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      await page.waitUntil(accessShown, "access panel");
      await page.click("#controlsDialog [data-section=access] [data-action=open-schedules]");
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
        for (const width of [320, 390, 600, 640, 768, 1024, 1440, 1536, 1660, 1920]) {
          await page.viewport({ width, height: 844, mobile: width < 600, scale: 1 });
          const overflow = await page.evaluate<number>(`(() => {
            const table = document.querySelector('#topologyCard table');
            const area = table.parentElement;
            const cells = [...table.querySelectorAll('tbody td:last-child, tbody td:nth-child(2)')];
            return Math.max(area.scrollWidth - area.clientWidth, ...cells.map(el => el.scrollWidth - el.clientWidth));
          })()`);
          assert.ok(overflow <= 1, `${width}px, ${overflow}px clipped from the device table`);
          const stacked = await page.evaluate<boolean>(`(() => {
            const nearby = document.querySelector('#neighborsCard').getBoundingClientRect();
            const devices = document.querySelector('#topologyCard').getBoundingClientRect();
            return devices.top >= nearby.bottom && Math.abs(nearby.width - devices.width) < 1;
          })()`);
          assert.ok(stacked, `${width}px, device inventory should have its own full row`);
          if (width >= 640) {
            assert.ok(await page.evaluate<boolean>(`(() => {
              const row = document.querySelector('#topologyCard tbody tr');
              const singleLine = el => !el.clientHeight || el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1;
              const ip = row.children[2].firstElementChild;
              const lease = row.children[4].firstElementChild;
              return singleLine(ip) && singleLine(lease) && ip.scrollWidth <= ip.clientWidth + 1;
            })()`), `${width}px, IPv4 and the lease should be readable`);
          }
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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Device access')).click();true");
      await page.waitUntil(accessShown, "device lists");
      const choose = (text: string) => page.evaluate(`[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b=>b.textContent.trim()===${literal(text)}).click();true`);
      await choose("Add window");
      const pairs = (selector: string) => page.evaluate<string[][]>(`[...document.querySelectorAll(${literal(selector)})].map(select =>
        [...select.options].filter(o=>o.textContent.includes("Studio")).map(o=>o.textContent)).filter(a=>a.length)`);
      const choices = await pairs("#controlsDialog [data-section=access] select");
      assert.equal(choices.length, 3, "both lists and the time rule");
      const labels = choices[0]!;
      assert.equal(new Set(labels).size, 2);
      for (const pair of choices) {
        assert.deepEqual(pair, labels);
        assert.ok(pair.every(s => s.includes("*") && !addresses.some(m => s.includes(m))));
      }
      await page.click("#controlsDialog [data-section=access] [data-action=open-schedules]");
      await page.waitUntil("document.querySelector('#scheduleDialog [data-schedule=device]')", "schedule choices");
      assert.deepEqual(await pairs("#scheduleDialog select"), [labels]);
      await page.evaluate("document.getElementById('scheduleDialog').close(); true");
      await choose("Whitelist");
      await page.click("#controlsDialog [data-section=access] [data-policy=allow]");
      for (const kind of ["wifi", "allow"]) {
        const apply = `#controlsDialog [data-section=access] [data-apply=${kind}]`;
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
      await page.click("#controlsDialog button[aria-pressed][aria-label]");
      for (const pair of await pairs("#controlsDialog [data-section=access] select")) {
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
        await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Device access')).click();true");
        const edit = '#controlsDialog [data-section=access] button[aria-label="Edit"]';
        await page.waitUntil(`document.querySelector(${literal(edit)})`, "router schedule");
        if (enabled) {
          await page.evaluate("[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b=>b.textContent.trim()==='Add window').click();true");
          await page.evaluate(`(() => {
            for (const [i, value] of ["02:00:5E:10:00:03", "18:00", "19:00"].entries()) {
              const el = document.querySelector('#controlsDialog [data-section=access] select[aria-label="Choose a device…"]').closest('section').querySelectorAll('select')[i];
              el.value = value;
              el.dispatchEvent(new Event('change'));
            }
            return true;
          })()`);
        } else await page.click(edit);
        await page.evaluate("[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b=>b.textContent.trim()==='Save').click();true");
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

  for (const confirming of [false, true]) {
    it(`drops a missing target from a new time window ${confirming ? "during" : "before"} confirmation`, async () => {
      const d = await world({ scenario: "security" });
      try {
        const { monitor } = d.stack;
        const snap = (await monitor.refreshTopology({ ignoreCooldown: true }))!;
        const temporary = "02:00:5E:10:00:FC";
        snap.hosts.push({ ...snap.hosts[0]!, macAddress: temporary, isLocalDevice: false, displayName: "VisitingTablet" });
        snap.hosts.push({ ...snap.hosts[0]!, macAddress: "02:00:5E:10:00:FB", isLocalDevice: true, displayName: "LocalAdmin" });
        await signIn(page, d, PHONE);
        await page.waitUntil("document.querySelector('#topologyCard').textContent.includes('VisitingTablet')", "extra device");
        await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Device access')).click();true");
        await page.waitUntil(accessShown, "device lists");
        const button = (text: string) => `[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b=>b.textContent.trim()===${literal(text)})`;
        await page.evaluate(button("Add window") + ".click(); true");
        const pick = `document.querySelector('#controlsDialog [data-section=access] select[aria-label="Choose a device…"]')`;
        const save = button("Save");
        assert.equal(await page.evaluate(pick + ".textContent.includes('LocalAdmin')"), false);
        await page.evaluate(`(() => {
          const field = ${pick};
          field.value = ${literal(temporary)};
          field.dispatchEvent(new Event('change'));
          window.timeWrites = 0;
          const send = window.fetch;
          window.fetch = (...request) => {
            if (new URL(request[0], location.href).pathname === '/api/control/time-rule') window.timeWrites++;
            return send(...request);
          };
          return true;
        })()`);
        assert.equal(await page.evaluate(pick + ".value"), temporary);
        assert.equal(await page.evaluate(save + ".disabled"), false);
        if (confirming) {
          await page.evaluate(save + ".click(); true");
          await page.waitUntil(isOpen("confirmDialog"), "review the new window");
        }
        await monitor.refreshTopology({ ignoreCooldown: true });
        await page.waitUntil(`${pick} && !${pick}.textContent.includes('VisitingTablet')`, "device no longer offered");
        if (confirming) {
          await page.click("#confirmOk");
          await page.waitUntil("!" + isOpen("confirmDialog"), "dialog closed");
          assert.equal(await page.evaluate("window.timeWrites"), 0);
        }
        assert.equal(await page.evaluate(save + ".disabled"), true);
        assert.equal(await page.evaluate(pick + ".selectedIndex"), 0);
        await page.evaluate(`${save}.click(); true`);
        assert.equal(await page.evaluate(isOpen("confirmDialog")), false);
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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Device access')).click();true");
      const button = '#controlsDialog [data-section=access] button[aria-label="Edit"]';
      await page.waitUntil(`document.querySelector(${literal(button)})`, "edit saved time rule");
      await page.click(button);
      const selected = await page.evaluate<string>(`document.querySelector('#controlsDialog [data-section=access] select[aria-label="Choose a device…"]').selectedOptions[0]?.textContent || ""`);
      assert.match(selected, /Workshop.*[*]/);
      assert.ok(await page.evaluate<boolean>("document.querySelector('#controlsDialog [data-section=access]').textContent.includes('07:00–21:30')"));
      assert.ok(await page.evaluate<boolean>("[...document.querySelectorAll('#controlsDialog [data-section=access] select')].some(s=>s.value==='07:00')"));
      assert.ok(!selected.includes(mac));
      await page.evaluate("[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b=>b.textContent.trim()==='Save').click();true");
      await page.waitUntil(isOpen("confirmDialog"), "device confirmation");
      assert.ok((await page.evaluate<string>("document.getElementById('confirmBody').textContent")).includes(selected));
      await page.click("#confirmCancel");
    } finally { await d.close(); }
  });

  it("masks selected device addresses in both lists without changing the address sent to the router", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      await page.waitUntil("[...document.querySelectorAll('#topologyCard button')].some(b=>b.textContent.includes('Device access'))", "access button");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Device access')).click();true");
      await page.waitUntil(accessShown, "access panel");
      const inputs = "[...document.querySelectorAll('#controlsDialog [data-section=access] input[aria-label=\"MAC address\"]')]";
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
      const eye = "#controlsDialog button[aria-pressed][aria-label]";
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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Device access')).click();true");
      const button = "#controlsDialog [data-section=access] [data-policy=allow]";
      const editor = "document.querySelector('#controlsDialog [data-section=access] select[aria-label=\"Choose a device…\"]')";
      const inputs = "[...document.querySelectorAll('#controlsDialog [data-section=access] input[aria-label=\"MAC address\"]')]";
      await page.waitUntil(`document.querySelector('${button}')`, "firewall list");
      await page.click(button);
      await page.click('#controlsDialog [data-section=access] button[aria-label="Edit"]');
      await page.waitUntil(editor, "edit existing time window");
      await page.evaluate(`for (const el of ${inputs}) { el.value = '02:00:5E:21'; el.dispatchEvent(new Event('input')); } ${inputs}[1].focus(); true`);
      const rule = cpe.router.timeRules.rules[0]!;
      rule.EndTime = "22:30";
      rule.macs = ["02:00:5E:10:00:03"];
      rule.names = ["TV"];
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      const range = (time: string) => `[...document.querySelectorAll('#controlsDialog [data-section=access] li')].some(li=>li.textContent.includes('${time}'))`;
      await page.waitUntil(range("22:30"), "replaced rule arrived");
      assert.equal(await page.evaluate<boolean>("!!" + editor), false, "same id, changed devices");
      const picker = "document.querySelector('#controlsDialog [data-section=access] [data-apply=allow]')";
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
      // The drawer showed the router that is gone, so it is closed; opened again it is the new router's, with nothing typed left over
      await page.waitUntil("!document.getElementById('controlsDialog').open", "the drawer of the router that is gone, closed");
      await showGroup(page, "devices");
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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Device access')).click();true");
      const choose = "[...document.querySelectorAll('#controlsDialog [data-section=access] button')].find(b=>b.textContent.trim()==='Whitelist')";
      await page.waitUntil(choose, "Wi-Fi whitelist");
      await page.evaluate(choose + ".click();true");
      const pick = (name: string) => `[...document.querySelectorAll('#controlsDialog [data-section=access] label')].find(l=>l.textContent.includes('${name}'))?.querySelector('input')`;
      assert.equal(await page.evaluate<boolean>(pick("Workshop") + "?.checked"), true);
      assert.equal(await page.evaluate<boolean>(pick("Old tablet") + "?.checked"), true);
      await page.evaluate(pick("Old tablet") + ".click();true");
      await page.click("#controlsDialog [data-section=access] [data-apply=wifi]");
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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Device access')).click();true");
      const section = "document.querySelector('#controlsDialog [data-section=access] [data-role=rules]')";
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
      await page.waitUntil("[...document.querySelectorAll('#topologyCard button')].some(b=>b.textContent.includes('Device access'))", "access button");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Device access')).click();true");
      await page.waitUntil(accessShown, "access panel");
      const inputs = "[...document.querySelectorAll('#controlsDialog [data-section=access] input[aria-label=\"MAC address\"]')]";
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
      await page.waitUntil("[...document.querySelectorAll('#topologyCard button')].some(b=>b.textContent.includes('Device access'))", "access button");
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b=>b.textContent.includes('Device access')).click();true");
      await page.waitUntil(accessShown, "access panel");
      const inputs = "[...document.querySelectorAll('#controlsDialog [data-section=access] input[aria-label=\"MAC address\"]')]";
      const eye = "#controlsDialog button[aria-pressed][aria-label]";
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
      await page.waitUntil(`document.querySelector('#controlsDialog [data-section=access]').textContent.includes('${mac}')`, "new entry visible");
      await page.click(eye);
      const masked = await page.evaluate<string>("document.querySelector('#controlsDialog [data-section=access]').textContent");
      assert.ok(!masked.includes(mac) && !masked.includes(legacy));
    } finally { await d.close(); }
  });

  it("updates device enforcement from the controls drawer without a push stream", async () => {
    const d = await world({ scenario: "security" });
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: "window.EventSource = class extends EventTarget { close() {} };",
    });
    try {
      await signIn(page, d);
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const status = "document.querySelector('#topologyCard [data-firewall-status]')";
      await page.waitUntil(`${status}?.textContent.includes("MAC filter is off")`, "device enforcement");
      await showGroup(page, "firewall");
      const toggle = "[...document.querySelectorAll('#controlsDialog label')].find(label => label.textContent.trim().startsWith('Firewall MAC filter'))?.querySelector('input')";
      await page.waitUntil(`${toggle} && !${toggle}.disabled`, "MAC switch");
      for (const active of [true, false]) {
        await page.evaluate(toggle + ".click(); true");
        await page.waitUntil(isOpen("confirmDialog"), "confirm MAC filter");
        await page.click("#confirmOk");
        await until(() => cpe.router.firewall.macFilter === Number(active), "MAC filter changed");
        await page.waitUntil(active ? "!" + status : status + "?.textContent.includes('MAC filter is off')", "list and settings agree", 2500);
        await page.waitUntil(`${toggle}.checked === ${active} && !${toggle}.disabled`, "confirmed value");
      }
      assert.equal(cpe.count("/api/security/firewall-switch", "POST"), 2);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await d.close();
    }
  });

  it("says in the H168-383's controls drawer that a saved list takes effect with the switch, and refuses one that would cut off a protected device", async () => {
    const d = await world();
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      const { monitor, scheduler } = d.stack;
      await until(() => scheduler.device.writeState("firewallMacFilter") === "verified" && d.stack.monitor.getDeviceProbe() !== null, "the identification");
      const toggle = "[...document.querySelectorAll('#controlsDialog label')].find(label => label.textContent.trim().startsWith('Firewall MAC filter'))?.querySelector('input')";
      const posts = () => cpe.count("/api/security/firewall-switch", "POST");
      // The list as the router's own page left it, dormant while its switch is off; then the click on that switch
      const ask = async (mac: string): Promise<string> => {
        cpe.router.firewallList.rows = [{ value: mac, status: "1" }];
        await monitor.refreshAccessControl({ ignoreCooldown: true });
        await signIn(page, d);
        await page.waitUntil("document.querySelector('#topologyCard [data-firewall-status]') !== null", "the list, read");
        await showGroup(page, "firewall");
        await page.waitUntil(`${toggle}?.disabled === false`, "MAC switch");
        await page.evaluate(toggle + ".click(); true");
        await page.waitUntil(isOpen("confirmDialog"), "confirm MAC filter");
        return page.evaluate<string>("document.getElementById('confirmDialog').textContent");
      };

      // The machine FengSui runs on: checked by the daemon before anything is written
      const said = await ask("02:00:5E:10:00:01");
      assert.match(said, /already on the router's MAC list: 1\. They take effect at once/);
      assert.doesNotMatch(said, /nas-ds923|02:00:5E/, "no device is named");
      await page.click("#confirmOk");
      // Docked beside the dashboard the drawer is no modal: the page is not inert, and its notices show on the page
      await page.waitUntil("document.querySelector('#toasts .toast-item') !== null", "the refusal");
      await page.waitUntil(`${toggle}?.disabled === false && !${toggle}.checked`, "the switch back where it was");
      assert.deepEqual([posts(), cpe.router.firewall.macFilter], [0, 0], "nothing written");
      await closeDialogs(page);

      // Another device: the same words, and the switch goes on
      assert.match(await ask("02:00:5E:10:00:03"), /MAC list: 1\./);
      await page.click("#confirmOk");
      await until(() => cpe.router.firewall.macFilter === 1, "MAC filter on");
      assert.equal(posts(), 1);
      assert.deepEqual(page.exceptions, []);
    } finally { await closeDialogs(page); await d.close(); }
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
      const panel = "#controlsDialog [data-section=access] [data-section=firewall]";
      await page.waitUntil(row("studio-mac") + "?.lastElementChild.textContent.includes('Block internet')", "wired internet control", 4000);
      assert.equal(await page.evaluate<boolean>(row("nas-ds923") + ".lastElementChild.querySelector('button').disabled"), true);
      const status = "document.querySelector('#topologyCard [data-firewall-status]')";
      assert.match(await page.evaluate<string>(status + "?.textContent ?? ''"), /MAC filter is off/);
      assert.doesNotMatch(await page.evaluate<string>(row("studio-mac") + ".textContent"), /List inactive/);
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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      await page.waitUntil("document.querySelector('" + panel + "')?.textContent.includes('studio-mac')", "firewall list");
      const note = d.stack.monitor.getCachedAccessControl()?.firewallNotes?.[0];
      assert.ok(note);
      d.stack.monitor.patchCachedAccessControl({ firewallHistory: [], firewallNotes: [{ ...note, name: "Study tablet", actor: "Example author" }] });
      await page.waitUntil("document.querySelector('" + panel + "')?.textContent.includes('Study tablet') && document.querySelector('" + panel + "')?.textContent.includes('Example author')", "original local note after history rolled over", 2500);
      const content = await page.evaluate<string>("document.querySelector('#controlsDialog [data-section=access]').textContent");
      assert.ok(content.indexOf("Block internet") < content.indexOf("Wi-Fi access list"), content);
      await page.click(panel + " [data-enable=macFilterSwitch]");
      await confirm(/firewall/i);
      await until(() => cpe.router.firewall.macFilter === 1, "enforcement on");
      await page.waitUntil("!" + status, "enforcement state is shared with the device list");
      await page.waitUntil(row("studio-mac") + ".textContent.includes('Internet blocked')", "firewall badge");
      await closeDialogs(page);
      await clickRow("studio-mac");
      await confirm(/restore/i);
      await until(() => cpe.router.firewallList.rows.length === 0, "restored");
      await page.waitUntil(row("studio-mac") + ".lastElementChild.textContent.includes('Block internet')", "restored list in the console");
      await clickRow("tablet-upstairs");
      await confirm(/came back on the main router/i);
      await until(() => cpe.router.firewallList.rows.length === 1, "wireless firewall entry");
      assert.equal(cpe.count("/api/security/mac-filter", "POST"), 3);
      assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 0);
      await page.viewport(PHONE);
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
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

  it("masks addresses inside device names, action labels and confirmations without changing saved names", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe!;
      const { monitor } = d.stack;
      const snap = (await monitor.refreshTopology({ ignoreCooldown: true }))!;
      const device = snap.hosts.find(h => h.displayName === "tablet-upstairs")!;
      const digits = device.macAddress.replaceAll(":", "");
      const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('BRW'))";
      const full = device.displayName = "BRW" + digits.toLowerCase();
      const others = snap.hosts.filter(h => h !== device && h.active);
      for (const [index, format] of [[0, [4, 8]], [1, [3, 10]]] as const) {
        const host = others[index]!;
        const ref = host.macAddress.replaceAll(":", "");
        host.displayName = "Printer-" + [ref.slice(0, format[0]), ref.slice(format[0], format[1]), ref.slice(format[1])].join(".");
      }
      await signIn(page, d, PHONE);
      await page.waitUntil(row + "?.querySelector('[data-action=nickname]')", "named device");
      const content = "document.querySelector('#topologyCard tbody').textContent";
      assert.match(await page.evaluate<string>(content), /BRW…/);
      assert.equal((await page.evaluate<string>(content)).match(/Printer-…/g)?.length, 2);
      const label = row + ".querySelector('[data-action=nickname]').getAttribute('aria-label')";
      assert.match(await page.evaluate<string>(label), /BRW…$/);
      await page.click("#privacyBtn");
      await page.waitUntil(content + ".includes(" + literal(full) + ")", "actual name is visible");
      assert.equal(await page.evaluate<boolean>(label + ".endsWith(" + literal(full) + ")"), true);
      await page.click("#privacyBtn");
      await page.waitUntil(content + ".includes('BRW…')", "name masked again");
      // The action column shows a dash until its part of the console has loaded
      await page.waitUntil(row + "?.lastElementChild.querySelector('button')", "the device's action");
      await page.evaluate(row + ".lastElementChild.querySelector('button').click();true");
      await page.waitUntil(isOpen("confirmDialog"), "device confirmation");
      const confirmation = await page.evaluate<string>("document.querySelector('#confirmDialog').textContent");
      assert.match(confirmation, /BRW…/);
      assert.doesNotMatch(confirmation, /BRW[\da-f]{12}/i);
      await page.click("#confirmCheckInput");
      await page.click("#confirmOk");
      await until(() => cpe.router.macFilter.ssids[0]!.deny.some(([addr]) => addr === device.macAddress), "blocked on Wi-Fi");
      assert.deepEqual(cpe.router.macFilter.ssids[0]!.deny.find(([addr]) => addr === device.macAddress), [device.macAddress, full]);
    } finally { await d.close(); }
  });

  it("keeps a local device nickname on screen and off the combined Wi-Fi list", async () => {
    const d = await world({ scenario: "security" });
    try {
      const cpe = d.router.cpe;
      assert.ok(cpe);
      cpe.router.firewall.macFilter = 1;
      const { monitor, scheduler } = d.stack;
      await monitor.refreshAccessControl({ ignoreCooldown: true });
      const host = (await monitor.refreshTopology({ ignoreCooldown: true }))!.hosts.find(h => h.displayName === "tablet-upstairs")!;
      const router = scheduler.nicknameScope!;
      await scheduler.stateStore.saveNicknames([{ router, mac: host.macAddress.toUpperCase(), name: "StudyAlias" }]);
      await monitor.refreshTopology({ ignoreCooldown: true });
      await signIn(page, d, PHONE);
      const row = "[...document.querySelectorAll('#topologyCard tbody tr')].find(tr => tr.textContent.includes('StudyAlias'))";
      await page.waitUntil(row + "?.lastElementChild.querySelector('button')", "named device");
      await page.evaluate(row + ".lastElementChild.querySelector('button').click(); true");
      await page.waitUntil(isOpen("confirmDialog"), "choose two lists");
      await page.click("#confirmCheckInput");
      await page.click("#confirmOk");
      await page.waitUntil(row + ".textContent.includes('Wi-Fi blocked')", "both lists are shown", 5000);
      assert.equal(cpe.count("/api/wlan/multi-macfilter-settings", "POST"), 1);
      const wifi = JSON.stringify(cpe.router.macFilter);
      assert.doesNotMatch(wifi, /StudyAlias/);
      assert.match(wifi, /tablet-upstairs/);
    } finally { await d.close(); }
  });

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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      const button = "#controlsDialog [data-section=access] [data-section=firewall] [data-policy=deny]";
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
          await showGroup(page, "lan");
          const input = "[...document.querySelectorAll('#controlsDialog label')].find(l => l.textContent.trim().startsWith('UPnP'))?.querySelector('input')";
          await page.waitUntil(`${input} && !${input}.disabled`, "UPnP available");
          await page.evaluate(input + ".click(); true");
        } else if (action === "access" || action === "native") {
          await press("topologyCard", "Device access");
          await page.waitUntil(accessShown, "access panel");
          // The lists are read as their group opens; the drawer's one read asks again where that reply is already in
          if (action === "access") await page.evaluate("typeof window.releaseReply === 'function' || document.querySelector('#controlsDialog [data-action=read-group]').click(); true");
          else {
            await page.click("#controlsDialog [data-section=access] [data-action=open-schedules]");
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
        // The drawer showed the router that is gone: it is closed, not filled with the reply that came late
        if (action === "lan") assert.equal(await page.evaluate<boolean>("document.getElementById('controlsDialog').open"), false);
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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      await page.waitUntil(accessShown, "access panel");
      await page.click("#controlsDialog [data-section=access] [data-action=open-schedules]");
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
      await page.evaluate("[...document.querySelectorAll('#topologyCard button')].find(b => b.textContent.includes('Device access')).click(); true");
      const button = "#controlsDialog [data-section=access] [data-section=firewall] [data-enable=macFilterSwitch]";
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
});
