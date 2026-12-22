import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newWriteCheck } from "../src/device-access.ts";
import { fetchLanSettings } from "../src/drivers/huawei/lan-settings.ts";
import { applySecurityRules } from "../src/drivers/huawei/security-rules.ts";
import { type SecurityChange, readDomainChange, readForwardChange, readIpChange } from "../src/network-rules.ts";
import { type EphemeralCpeSession, HuaweiCpeClient } from "../src/protocols/hilink/client.ts";
import { parseDomainRules, parseIpRules } from "../src/protocols/hilink/network-rules.ts";
import { parseForwards } from "../src/protocols/hilink/port-forwarding.ts";
import { getXmlBlocks } from "../src/protocols/hilink/xml.ts";
import { narrowsAllowList, openToAll, reviewRules } from "../web/src/core/rule-review.ts";
import { en } from "../web/src/i18n/en.ts";
import { zhCN } from "../web/src/i18n/zh-CN.ts";
import { createStrictCpe } from "./helpers/strict-cpe.ts";

/** What each rule table really sends and shows: its state, whom it covers, and the rows nobody edited. */

const NAS = "00:00:5E:00:53:01";
const PHONE = "00:00:5E:00:53:03";
const HOSTS = JSON.stringify([
  { MACAddress: NAS, HostName: "nas", IPAddress: "192.168.8.10", Active: true, InterfaceType: "Ethernet", EthernetSpeed: 1000, IsLocalDevice: true },
  { MACAddress: PHONE, HostName: "phone", IPAddress: "192.168.8.30", Active: true, InterfaceType: "Wireless", Frequency: "5GHz", rate: 866 },
]);

type Section = "ipFilter" | "domainFilter" | "portForward";
interface Table {
  section: Section;
  path: string;
  row: string;
  status: string;
  rule: Record<string, unknown>;
  other: Record<string, unknown>;
  blanks: string[];
}

const TABLES: Table[] = [
  {
    section: "ipFilter", path: "/api/security/lan-ip-filter", row: "IPFilter", status: "LanIPFilterStatus",
    rule: { protocol: "tcp", lan: "192.168.8.30", wan: "198.51.100.10", lanPorts: "8443", wanPorts: "443", macAddress: "" },
    other: { protocol: "udp", lan: "192.168.8.40", wan: "", lanPorts: "", wanPorts: "8000-8010", macAddress: "" },
    blanks: ["<IPFilter/>", "<IPFilter></IPFilter>"],
  },
  {
    section: "domainFilter", path: "/api/security/url-filter", row: "urlfilter", status: "status",
    rule: { domain: "media.example.org", macAddresses: [PHONE] },
    other: { domain: "books.example.org", macAddresses: [] },
    blanks: ["<urlfilter/>", "<urlfilter><value></value><status>0</status></urlfilter>",
      // An empty device must never be taken for "no devices chosen", which means every device.
      "<urlfilter><value>media.example.org</value><status>1</status><devicemacs><devicemac></devicemac></devicemacs></urlfilter>"],
  },
  {
    section: "portForward", path: "/api/security/virtual-servers", row: "Server", status: "VirtualServerStatus",
    rule: { name: "Lab", protocol: "tcp", lan: "192.168.8.30", remote: "198.51.100.10", wanPorts: "9443", lanPorts: "443", macAddress: "" },
    other: { name: "Other", protocol: "udp", lan: "192.168.8.40", remote: "", wanPorts: "9500-9502", lanPorts: "9500-9502", macAddress: "" },
    blanks: ["<Server/>", "<Server></Server>"],
  },
];

function lab(onRead: (path: string) => void = () => undefined) {
  const cpe = createStrictCpe({
    lan: true,
    fault: (path, method) => {
      if (method !== "GET") return undefined;
      onRead(path);
      return path === "/api/system/HostInfo" ? { body: HOSTS } : undefined;
    },
  });
  const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl: cpe.fetchImpl });
  const run = async <T>(fn: (session: EphemeralCpeSession) => Promise<T>): Promise<T> => {
    const outcome = await client.withSessionDetailed(fn);
    if (outcome.status !== "ok") throw new Error(`session ${outcome.status}`);
    return outcome.value;
  };
  const writes = (path: string) => cpe.stats.writes.filter(w => w.path === path).map(w => w.body);
  const stored = (section: Section, edit?: (xml: string) => string): string => {
    const router = cpe.router.lan;
    if (section === "portForward") return edit ? router.forwards = edit(router.forwards) : router.forwards;
    const table = section === "ipFilter" ? router.ip : router.domains;
    return edit ? table.deny = edit(table.deny) : table.deny;
  };
  const read = async (section: Section) => {
    const settings = await run(s => fetchLanSettings(s, section));
    assert.ok(settings && settings.section === section && "revision" in settings);
    return settings;
  };
  const save = async (section: Section, revision: string, rules: unknown[]) => {
    const args = { revision, rules, mode: "deny" };
    const change: SecurityChange = section === "ipFilter" ? readIpChange(args) : section === "domainFilter" ? readDomainChange(args) : readForwardChange(args);
    const check = newWriteCheck();
    const result = await run(s => applySecurityRules(s, check, change, { requesterIp: null }));
    return { result, check };
  };
  return { writes, stored, read, save };
}

const rowsOf = (settings: unknown) => {
  const table = settings as { rules?: Array<{ enabled: boolean }>; deny?: Array<{ enabled: boolean }> };
  return table.rules ?? table.deny ?? [];
};

describe("security rules: what a save sends and reports", () => {
  for (const { section, path, row, status, rule, other, blanks } of TABLES) {
    it(`${section}: a rule added disabled is one request, never enabled first and disabled afterwards`, async () => {
      const { read, save, writes } = lab();
      const { result } = await save(section, (await read(section)).revision, [{ ...rule, enabled: false }]);
      assert.equal(result.verified, true);
      assert.deepEqual(rowsOf(result.settings).map(r => r.enabled), [false]);
      assert.equal(writes(path).length, 1);
      assert.ok(writes(path)[0]!.includes(`<${status}>0</${status}>`));
      assert.equal(writes(path)[0]!.includes(`<${status}>1</${status}>`), false);
    });

    it(`${section}: a router that turns a disabled addition on is reported as it is, without a second write`, async () => {
      let armed = false;
      const router = lab(p => {
        if (armed && p === path && router.writes(path).length) router.stored(section, xml => xml.replace(`<${status}>0<`, `<${status}>1<`));
      });
      const { revision } = await router.read(section);
      armed = true;
      const { result, check } = await router.save(section, revision, [{ ...rule, enabled: false }]);
      assert.equal(result.verified, false);
      assert.equal(check.readback, "mismatch");
      assert.deepEqual(rowsOf(result.settings).map(r => r.enabled), [true], "the panel shows the state the router reports");
      assert.equal(router.writes(path).length, 1);
    });

    it(`${section}: an edit sends the other rows back unchanged and notices if the router alters them`, async () => {
      for (const altered of [false, true]) {
        let armed = false;
        const router = lab(p => {
          if (armed && p === path && router.writes(path).length > 1) router.stored(section, xml => xml.replace(`<${status}>1<`, `<${status}>0<`));
        });
        const first = await router.save(section, (await router.read(section)).revision, [{ ...other, enabled: true }]);
        assert.equal(first.result.verified, true);
        const kept = getXmlBlocks(router.stored(section), row)[0]!.replace(/<ID>\d+<\/ID>/, "");
        armed = altered;
        const second = await router.save(section, (await router.read(section)).revision, [{ ...other, enabled: true }, { ...rule, enabled: false }]);
        assert.equal(getXmlBlocks(router.writes(path)[1]!, row)[0], kept);
        assert.equal(second.result.verified, !altered);
      }
    });

    it(`${section}: a blank placeholder row is neither read as a rule nor written back`, async () => {
      for (const blank of blanks) {
        const wrap = { ipFilter: ["<IPFilters>", "</IPFilters>"], domainFilter: ["<urlfilters>", "</urlfilters>"], portForward: ["<Servers>", "</Servers>"] }[section];
        const xml = "<response>" + wrap[0] + blank + wrap[1] + "</response>";
        assert.equal(section === "ipFilter" ? parseIpRules(xml, "deny") : section === "domainFilter" ? parseDomainRules(xml, "deny", true) : parseForwards(xml), null);
        const { read, save, stored, writes } = lab();
        const { revision } = await read(section);
        stored(section, () => blank);
        await assert.rejects(read(section));
        await assert.rejects(save(section, revision, [{ ...rule, enabled: true }]));
        assert.equal(writes(path).length, 0);
      }
    });
  }

  it("a domain without devices covers every device, and a limited source leaves a port forward enabled", async () => {
    const { read, save, writes } = lab();
    const everyone = await save("domainFilter", (await read("domainFilter")).revision, [{ domain: "media.example.org", enabled: true, macAddresses: [] }]);
    assert.ok(everyone.result.verified && everyone.result.settings?.section === "domainFilter");
    assert.deepEqual(everyone.result.settings.deny, [{ domain: "media.example.org", enabled: true, macAddresses: [] }]);
    assert.match(writes("/api/security/url-filter")[0]!, /<devicemacs><\/devicemacs>/);

    const forward = { ...TABLES[2]!.rule, enabled: true };
    const limited = await save("portForward", (await read("portForward")).revision, [forward]);
    assert.ok(limited.result.verified && limited.result.settings?.section === "portForward");
    assert.deepEqual(limited.result.settings.rules, [forward]);
    assert.match(writes("/api/security/virtual-servers")[0]!, /<VirtualServerStatus>1<\/VirtualServerStatus><VirtualServerRemoteIP>198\.51\.100\.10</);
  });
});

describe("security rules: what the confirmation says", () => {
  const row = (domain: string, enabled = true, macAddresses: string[] = [PHONE]) => ({ domain, enabled, macAddresses });
  const kept = row("books.example.org");

  it("tells an added or edited rule from the ones sent back as they were", () => {
    const added = row("media.example.org");
    assert.deepEqual(reviewRules([kept], [kept, added], false),
      { removed: [], rows: [{ row: kept, changed: false }, { row: added, changed: true }], startsNow: true });
    const wider = { ...kept, macAddresses: [] };
    assert.deepEqual(reviewRules([kept], [wider], false), { removed: [kept], rows: [{ row: wider, changed: true }], startsNow: true });
    assert.deepEqual(reviewRules([kept, added], [kept], false), { removed: [added], rows: [{ row: kept, changed: false }], startsNow: false });
    const reordered = { macAddresses: [PHONE], enabled: true, domain: kept.domain };
    assert.equal(reviewRules([kept], [reordered], false).rows[0]?.changed, false, "field order is not an edit");
  });

  it("announces an immediate effect only for rules this save turns on or activates", () => {
    const off = row("media.example.org", false);
    assert.equal(reviewRules([kept], [kept, off], false).startsNow, false);
    assert.equal(reviewRules([off], [{ ...off, enabled: true }], false).startsNow, true);
    assert.equal(reviewRules([kept], [kept], true).startsNow, true, "switching lists activates stored rules");
    assert.equal(reviewRules([off], [off], true).startsNow, false);
  });

  it("warns that taking an enabled rule off the allow list in use can cut traffic at once", () => {
    const other = row("media.example.org");
    const off = row("quiet.example.org", false);
    const cuts = (before: Array<typeof kept>, after: Array<typeof kept>, mode: "allow" | "deny" = "allow", switching = false) =>
      narrowsAllowList(mode, reviewRules(before, after, switching).removed, switching);
    assert.equal(cuts([kept, other], [kept]), true, "removed");
    assert.equal(cuts([kept, other], [kept, { ...other, enabled: false }]), true, "disabled");
    assert.equal(cuts([kept, other], [kept, { ...other, domain: "news.example.org" }]), true, "edited");
    assert.equal(cuts([kept], [kept, other]), false, "an addition only lets more through");
    assert.equal(cuts([kept, off], [kept]), false, "a disabled rule let nothing through");
    assert.equal(cuts([kept, off], [kept, { ...off, enabled: true }]), false);
    assert.equal(cuts([kept, other], [kept], "deny"), false, "a shorter block list blocks less");
    assert.equal(cuts([kept, other], [kept], "allow", true), false, "the stored list was not in use yet");
  });

  it("warns about an enabled forward without a source, and a source limit does not read as disabled", () => {
    const forward = { name: "Lab", enabled: true, protocol: "tcp" as const, lan: "192.168.8.30", remote: "", wanPorts: "9443", lanPorts: "443", macAddress: "" };
    assert.equal(openToAll([forward]), true);
    assert.equal(openToAll([{ ...forward, enabled: false }]), false);
    const limited = { ...forward, remote: "198.51.100.10" };
    assert.equal(openToAll([limited]), false);
    assert.equal(reviewRules([], [limited], false).startsNow, true);
  });

  it("names everyone a domain rule without devices reaches, in both languages", () => {
    assert.match(zhCN["lan.global"], /所有设备.*运行烽燧的设备.*这台/);
    assert.match(en["lan.global"], /every device.*FengSui host.*you are using/);
    assert.match(zhCN["lan.forwardHint"], /可能不接受停用/);
    assert.match(en["lan.forwardHint"], /may not accept/);
  });
});
