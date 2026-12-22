import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { PHONE, isOpen, literal, sidewaysOverflow, signIn, until, world } from "./console-helpers.ts";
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

  const lan = (action: string) => "#lanDialog [data-action=" + action + "]";
  const eye = "#lanDialog button[aria-pressed][aria-label]";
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
  const openSection = async (section: string) => {
    await page.waitUntil("document.querySelector('#topologyCard [data-action=lan]')", "LAN button");
    await page.click("#topologyCard [data-action=lan]");
    await page.waitUntil(`document.querySelector('${lan(section)}')?.disabled === false`, section);
    await page.click(lan(section));
    await page.waitUntil(`document.querySelector('${lan("save")}')`, "read settings");
  };
  for (const section of ["ipFilter", "domainFilter", "portForward"]) {
    it(`preserves an unfinished ${section} form and its target while changing privacy`, async () => {
      const d = await world({ scenario: "security" });
      try {
        await signIn(page, d, PHONE);
        await openSection(section);
        await page.click(lan("add"));
        const domain = section === "domainFilter";
        const field = domain ? "domain" : section === "portForward" ? "name" : "wan";
        const value = domain ? "books.example.org" : section === "portForward" ? "Movie" : "198.51.100.10";
        const get = (name: string) => `document.querySelector('#lanDialog input[name=${name}]')`;
        await page.evaluate(`(() => {
          ${get(field)}.value = ${literal(value)};
          if (${domain}) ${get("target")}.click();
          else {
            const pick = document.querySelector('#lanDialog select[name=host]');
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
        assert.equal(await page.evaluate(`document.querySelector('#lanDialog').innerHTML.includes(${literal(value)}) || !!${get(field)}`), false);
        await page.click(eye);
        assert.equal(await page.evaluate(selected), target);
        assert.equal(await page.evaluate(get(field) + ".value"), value);
        await page.click(lan("stage"));
        const text = () => page.evaluate<string>("document.querySelector('#lanDialog').textContent");
        const matches = () => page.evaluate<number>(`[...document.querySelectorAll('#lanDialog p.num')]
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
        await page.click(lan("refresh"));
        await page.waitUntil(`document.querySelector('${lan("save")}')`, "reset form after refresh");
        assert.equal(await page.evaluate("!!" + get(field)), false);
        assert.equal(await matches(), 0);
        assert.equal(await sidewaysOverflow(page), 0);
      } finally { await d.close(); }
    });
  }

  for (const section of ["sipAlg", "portForward"]) {
    it(`pauses ${section} editing until the confirmed save finishes, even through a redraw`, async () => {
      const d = await world({ scenario: "security" });
      try {
        await signIn(page, d, PHONE);
        await openSection(section);
        const sip = section === "sipAlg";
        const control = sip ? "#lanDialog input[name=port]" : lan("toggle");
        const disabled = `document.querySelector('${control}')?.matches(':disabled')`;
        if (!sip) await page.click(lan("add"));
        await page.evaluate(`(() => {
          const values = ${sip ? "{port:'5061'}" : "{name:'Movie',lan:'192.168.8.21',wanPorts:'38080',lanPorts:'8080'}"};
          for (const [k,v] of Object.entries(values)) {
            const e = document.querySelector('#lanDialog input[name='+k+']');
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
        else assert.match(await page.evaluate<string>("document.querySelector('#lanDialog').textContent"), /Movie/);
      } finally { await d.close(); }
    });
  }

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
      await page.click(eye);
      assert.equal(await page.evaluate("document.querySelector('" + port + "').value"), "6080");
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

  it("keeps an unsuccessful SIP edit available to correct or discard", async () => {
    const d = await world({ scenario: "security" });
    try {
      await signIn(page, d, PHONE);
      await openSection("sipAlg");
      const field = "document.querySelector('#lanDialog input[name=port]')";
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
      await page.click(lan("refresh"));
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
      const field = "document.querySelector('#lanDialog input[name=reservedIp]')";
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
