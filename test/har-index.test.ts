import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildIndex, type HarIndex, parseNotes, renderGroup, renderSummary, reviewWindow } from "../scripts/har-index.ts";
import { type HarRecord, HarStream, type StreamLimits } from "../scripts/har-stream.ts";
import { wantsBody } from "../scripts/har-windows.ts";

const ROUTER = "http://192.168.8.1";
/** The tool as a person starts it. Node 22 adds its own warning about type stripping to stderr: not the tool's words. */
const TOOL = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "scripts/har-index.ts"];
const MAC = "/api/security/mac-filter";
const DHCP = "/api/dhcp/static-addr-info";
const HOSTS = "/api/system/HostInfo";
const LOCK = "/api/net/lock-freq";
const mac = (n: number) => "02:00:5E:10:00:0" + n;

interface Entry { request: Record<string, unknown>; response: Record<string, unknown> }
const entry = (method: string, path: string, text: string | undefined, status = 200, origin = ROUTER): Entry => ({
  request: { method, url: origin + path, headers: [{ name: "Cookie", value: "PRIVATE-COOKIE" }], postData: { text: "PRIVATE-BODY \"\\ é" } },
  response: { status, headers: [], content: text === undefined ? { size: 0 } : { size: text.length, mimeType: "text/xml", text } },
});
const get = (path: string, text: string) => entry("GET", path, text);
const post = (path: string, text = "<response>OK</response>") => entry("POST", path, text);
const login = post("/api/user/authentication_login");
const state = (value: string) => get("/api/user/state-login?t=1", "<response><State>" + value + "</State></response>");
const blocked = (...rows: number[]) => "<response><policy>2</policy><macfilters>" +
  rows.map(n => "<macfilter><value>" + mac(n) + "</value><status>1</status></macfilter>").join("") + "</macfilters></response>";
const bound = (ip = "") => "<response><Hosts>" + (ip ? "<Host><HostEnabled>1</HostEnabled><HostHw>" + mac(2) + "</HostHw><HostIp>" + ip +
  "</HostIp><hostname>Demo</hostname></Host>" : "") + "</Hosts></response>";
const hosts = (name = "Phone", ip = "192.168.8.22") => get(HOSTS, JSON.stringify([
  { MACAddress: mac(1), ID: "a", HostName: "Désk", ActualName: "Desk", IPAddress: "192.168.8.21", InterfaceType: "Ethernet", EthernetSpeed: 1000 },
  { MACAddress: mac(2), ID: "b", HostName: "p", ActualName: name, IPAddress: ip, InterfaceType: "Wireless", Frequency: "5GHz" },
]));
/** One change and its restoration, starting from a reading that is already there when `start` is false. */
const round = (path: string, before: string, after: string, start = true) =>
  [...(start ? [get(path, before)] : []), post(path), get(path, after), post(path), get(path, before)];
const side = (tag: string, mode: number, cell = "") => "<" + tag + "><lock_mode>" + mode + "</lock_mode><freq_infos>" + cell + "</freq_infos><all_bands></all_bands></" + tag + ">";
const locks = (lte: string, nr = side("nr_info", 0)) => "<response>" + lte + nr + "</response>";
const free = locks(side("lte_info", 0));

const bytes = (entries: unknown[]) => Buffer.from(JSON.stringify({ log: { version: "1.2", entries } }));
const feed = (data: Buffer, size = 4096) => (stream: HarStream) => {
  for (let at = 0; at < data.length; at += size) if (!stream.push(data.subarray(at, at + size))) break;
};
const index = (entries: unknown[], limits: Partial<StreamLimits> = {}) => buildIndex(feed(bytes(entries)), limits);
const item = (result: HarIndex, id: string) => result.items.find(i => i.id === id);
const gaps = (result: HarIndex) => result.windows.map(w => w.gap);
function read(data: Buffer, size = 4096, limits: Partial<StreamLimits> = {}) {
  const records: HarRecord[] = [];
  const stream = new HarStream(r => records.push(r), wantsBody, limits);
  feed(data, size)(stream);
  return { records, end: stream.finish() };
}

describe("reading a large capture in order", () => {
  const data = bytes([login, hosts(), ...round(MAC, blocked(3), blocked(3, 1))]);

  it("finds the same records wherever the chunks are cut, inside characters and escapes too", () => {
    const whole = read(data, data.length);
    assert.equal(whole.end, "complete");
    assert.equal(whole.records.length, 7);
    assert.match(whole.records[1]?.text ?? "", /Désk/);
    for (const size of [1, 2, 3, 7, 64]) assert.deepEqual(read(data, size), whole);
    assert.deepEqual(read(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), data]), 1), whole);
  });

  it("keeps the records before a cut or damaged point and says how the file ended", () => {
    const cut = read(data.subarray(0, data.length - 60));
    assert.equal(cut.end, "truncated");
    assert.equal(cut.records.length, 6);
    const text = data.toString();
    assert.equal(read(Buffer.from(text + "}")).end, "malformed");
    assert.equal(read(Buffer.from(text.replace('"version":"1.2",', '"version":oops,'))).end, "malformed");
    assert.equal(read(Buffer.from('{"log":{"entries":[1]}}')).end, "malformed");
    assert.equal(read(Buffer.from('{"log":{}}')).end, "not-a-har");
    assert.equal(read(Buffer.alloc(0)).end, "truncated");
  });

  it("puts a limit on texts, records and the file, and skips what no item needs", () => {
    const long = read(bytes([get(MAC, blocked(3)), get(MAC, "x".repeat(500)), get("/other", "PRIVATE-PAGE")]), 64, { body: 400 });
    assert.deepEqual(long.records.map(r => [r.body, r.text.length > 0]), [["ok", true], ["oversized", false], ["skipped", false]]);
    assert.equal(read(data, 64, { records: 2 }).end, "too-many-records");
    assert.equal(read(data, 64, { bytes: 100 }).end, "too-large");
  });

  it("decodes base64 texts and drops a query before anything else sees it", () => {
    const encoded = get(MAC + "?token=PRIVATE", Buffer.from(blocked(3)).toString("base64"));
    (encoded.response["content"] as Record<string, unknown>)["encoding"] = "base64";
    const broken = structuredClone(encoded);
    (broken.response["content"] as Record<string, unknown>)["text"] = "%%%";
    const { records } = read(bytes([encoded, broken, { response: encoded.response, request: encoded.request }]), 5);
    assert.deepEqual(records.map(r => [r.path, r.text, r.body]), [[MAC, blocked(3), "ok"], [MAC, "", "undecodable"], [MAC, blocked(3), "ok"]]);
  });

  it("marks a record it cannot read as damaged instead of leaving it out", () => {
    const { records } = read(bytes([{ request: { method: "GET" }, response: { status: 200 } }, { request: { url: ROUTER + MAC }, response: {} }]));
    assert.deepEqual(records.map(r => r.damaged), [true, true]);
  });
});

describe("candidate windows", () => {
  it("keeps every round of one list and the extra binding after a move in windows of their own", () => {
    const result = index([login, hosts(), ...round(MAC, blocked(3), blocked(3, 1)), ...round(MAC, blocked(3), blocked(3, 1), false),
      ...round(MAC, blocked(3), blocked(3, 2), false), ...round(DHCP, bound(), bound("192.168.8.22")),
      ...round(DHCP, bound(), bound("192.168.8.50"), false), ...round(DHCP, bound(), bound("192.168.8.22"), false)]);
    assert.deepEqual(item(result, "firewall-wired")?.windows.length, 2);
    assert.deepEqual(item(result, "firewall-wireless")?.windows.length, 1);
    assert.deepEqual(item(result, "binding-current")?.windows.length, 1);
    const eleven = result.windows.filter(w => w.items.includes("binding-new"));
    assert.deepEqual(eleven.map(w => w.auxiliary), [false, true]);
    assert.ok(result.windows.every(w => w.ready && w.writes === 2 && w.itemBasis === "readings"));
    assert.equal(result.windows.reduce((sum, w) => sum + w.writes, 0), 12);
  });

  it("does not call a kept name a restoration", () => {
    const rename = "/api/lan/changedevicename";
    const entries = [login, hosts(), post(rename), hosts("New name")];
    const result = index(entries);
    assert.equal(item(result, "nickname")?.state, "insufficient");
    assert.deepEqual(gaps(result), ["missing-restoration"]);
    assert.deepEqual(reviewWindow(result, "W001", feed(bytes(entries)), "nickname"), { window: "W001", unconfirmed: "missing-restoration", changed: true });
  });

  it("never joins a change with a restoration from another login", () => {
    const [before, change, after, undo, restored] = round(MAC, blocked(3), blocked(3, 1));
    for (const boundary of [[login], [post("/api/user/logout")], [state("0")], [state("-1")]]) {
      const result = index([before, change, after, ...boundary, get(MAC, blocked(3, 1)), undo, restored]);
      assert.deepEqual(gaps(result), ["crosses-login", "crosses-login"]);
      assert.equal(item(result, "firewall-wired")?.reviewable.length, 0);
    }
    const elsewhere = index([before, change, after, entry("GET", MAC, blocked(3), 200, "http://192.168.8.2"), undo, restored]);
    assert.equal(elsewhere.counts.originChanges, 2);
    assert.ok(elsewhere.windows.every(w => !w.ready));
  });

  it("leaves extra writes, conflicting readings and other settings in the window, unconfirmed", () => {
    const [before, change, after, undo, restored] = round(MAC, blocked(3), blocked(3, 1));
    // The first write had no effect. It stays with the change that followed
    assert.deepEqual(gaps(index([before, change, before, change, after, undo, restored])), ["extra-write"]);
    const conflict = index([before, change, after, get(MAC, blocked(3, 2)), undo, restored]);
    assert.deepEqual(gaps(conflict), ["conflicting-readings"]);
    assert.equal(conflict.windows[0]?.pattern, "AWBCWA");
    assert.deepEqual(gaps(index([before, change, after, post("/api/security/firewall-switch"), undo, restored])), ["other-setting-written", "missing-before"]);
    const outside = index([before, post("/api/security/firewall-switch"), before, change, after, undo, restored]).windows.find(w => w.family === "firewall-mac");
    assert.deepEqual([outside?.ready, outside?.otherWritesInside, outside?.otherWritesDuringChange], [true, 1, 0]);
    const unknown = index([before, change, after, post("/api/net/something-else"), undo, restored]);
    assert.equal(unknown.windows[0]?.unknownWritesInside, 1);
  });

  it("explains readings that say the same in another order, and still does not accept them", () => {
    const swapped = blocked(3, 1).replace(/<value>([^<]+)<\/value><status>1<\/status>/g, "<status>1</status><value>$1</value>");
    const [before, change, after, undo, restored] = round(MAC, blocked(3), blocked(3, 1));
    const window = index([before, change, after, get(MAC, swapped), undo, restored]).windows[0];
    assert.deepEqual([window?.gap, window?.pattern, window?.meaning, window?.textDifferences], ["conflicting-readings", "AWBCWA", "AWBBWA", ["field-order"]]);
  });

  it("names what is missing: readings, accepted writes, readable replies, the end of the file", () => {
    const [before, change, after, undo, restored] = round(MAC, blocked(3), blocked(3, 1));
    const hex = "ab".repeat(80);
    const cases: Array<[unknown[], string]> = [
      [[change, after, undo, restored], "missing-before"], [[before, change, undo, restored], "missing-after"],
      [[before, change, after, undo], "missing-restored-reading"], [[before, change, get(MAC, hex), undo, restored], "encrypted-body"],
      [[before, post(MAC, "<error><code>100003</code></error>"), after, undo, restored], "write-not-accepted"],
      [[before, change, get(MAC, "<response><policy>9</policy></response>"), undo, restored], "unsupported-fields"],
      [[before, change, entry("GET", MAC, undefined), undo, restored], "missing-body"],
      [[before, change, entry("GET", MAC, blocked(3), 500), undo, restored], "failed-response"],
      [[before, change, after, { request: {}, response: {} }, undo, restored], "damaged-record"],
    ];
    for (const [entries, gap] of cases) assert.deepEqual(gaps(index(entries)), [gap]);
    const whole = bytes([before, change, after, undo, restored, get("/last", "")]);
    const cut = buildIndex(feed(whole.subarray(0, whole.length - 20)));
    assert.equal(cut.end, "truncated");
    assert.deepEqual(gaps(cut), ["incomplete-file"]);
    assert.deepEqual(gaps(index([before, change, get(MAC, blocked(1, 2, 3, 4, 5, 6, 7)), undo, restored], { body: 450 })), ["oversized-body"]);
  });

  it("tells the four radio items apart by what was read back", () => {
    const cell = "<freq_info><band>1</band><freq>300</freq><pci>211</pci></freq_info>";
    const nrCell = "<freq_info><band>78</band><freq>650000</freq><pci>142</pci></freq_info>";
    const cases: Array<[string, string]> = [
      ["lte-band", locks(side("lte_info", 3, "<freq_info><band>1</band></freq_info>"))], ["lte-cell", locks(side("lte_info", 2, cell))],
      ["nr-band", locks(side("lte_info", 0), side("nr_info", 3, "<freq_info><band>78</band></freq_info>"))], ["nr-cell", locks(side("lte_info", 0), side("nr_info", 2, nrCell))],
    ];
    for (const [id, locked] of cases) {
      const entries = round(LOCK, free, locked);
      const result = index(entries);
      assert.deepEqual(result.windows.map(w => [w.items, w.ready]), [[[id], true]]);
      assert.deepEqual(reviewWindow(result, "W001", feed(bytes(entries)), id), { window: "W001", changed: true, restored: true, reminders: ["network-mode-not-read"] });
    }
  });

  it("hands over one window only, and refuses one that the whole file already spoils", () => {
    const [before, change, after, undo, restored] = round(MAC, blocked(3), blocked(3, 1));
    const entries = [hosts(), ...round(MAC, blocked(3), blocked(3, 1)), ...round(MAC, blocked(3), blocked(3, 2), false), login,
      before, change, after, post("/api/security/firewall-switch"), undo, restored];
    const result = index(entries);
    const review = (id: string, only?: string) => reviewWindow(result, id, feed(bytes(entries)), only);
    assert.deepEqual(review("W002", "firewall-wireless"), { window: "W002", changed: true, restored: true });
    assert.deepEqual(review("W002", "firewall-wired"), { window: "W002", unconfirmed: "not-this-item" });
    const spoiled = result.windows.find(w => w.gap === "other-setting-written");
    assert.deepEqual(review(spoiled?.id ?? ""), { window: spoiled?.id, unconfirmed: "other-setting-written", reminders: ["other-settings-written-in-window"] });
    assert.deepEqual(review("private text"), { window: "", unconfirmed: "no-such-window" });
  });
});

describe("what must not be overlooked", () => {
  const change = round(MAC, blocked(3), blocked(3, 1));

  it("lists records without a write apart, says whether they are complete, and never as a change", () => {
    const toggle = get("/api/security/firewall-switch", "<response><FirewallMainSwitch>1</FirewallMainSwitch></response>");
    const entries = [hosts(), toggle, get(MAC, blocked(3)), get(MAC, blocked(3))];
    const result = index(entries);
    const own = result.readOnly.find(r => r.family === "firewall-mac");
    assert.deepEqual(own?.readings, { count: 2, readable: 2, consistent: true, missing: [], complete: true });
    assert.deepEqual([result.windows.length, item(result, "firewall-wired")?.state, item(result, "firewall-wired")?.readings], [0, "missing", { sessions: 1, complete: 1 }]);
    assert.deepEqual(reviewWindow(result, own?.id ?? "", feed(bytes(entries)), "firewall-wired"), { window: own?.id, unconfirmed: "reads-only", readings: own?.readings });
    const cases: Array<[unknown[], Partial<NonNullable<typeof own>["readings"]>]> = [
      [[get(MAC, blocked(3)), get(MAC, blocked(3))], { missing: ["firewall-switch", "host-list"], complete: false }],
      [[hosts(), toggle, get(MAC, blocked(3))], { consistent: null, complete: false }],
      [[hosts(), toggle, get(MAC, blocked(3)), get(MAC, blocked(3, 1))], { consistent: false, complete: false }],
      [[hosts(), toggle, get(MAC, blocked(3)), get(MAC, "<error><code>100003</code></error>")], { readable: 1, complete: false }],
    ];
    for (const [records, expected] of cases) {
      const found = index(records).readOnly.find(r => r.family === "firewall-mac")?.readings;
      assert.deepEqual({ ...found, ...expected }, found);
    }
    assert.match(renderGroup(result, ["firewall-wired", "firewall-wireless"]), /不算变更，也不算恢复/);
  });

  it("warns about another setting written inside a window that can still be checked", () => {
    const [before, ...rest] = change;
    const entries = [before, post("/api/security/firewall-switch"), before, ...rest];
    const result = index(entries);
    const window = result.windows.find(w => w.family === "firewall-mac");
    assert.deepEqual([window?.ready, window?.reminders], [true, ["other-settings-written-in-window"]]);
    for (const text of [renderSummary(result), renderGroup(result, ["firewall-wired", "firewall-wireless"])]) assert.match(text, /提醒，先看这里[^]*别的设置被写入：firewall-switch，共 1 次，其中改动期间 0 次/);
    const plain = reviewWindow(result, window?.id ?? "", feed(bytes(entries)));
    assert.deepEqual(plain, { window: window?.id, changed: true, restored: true, reminders: ["other-settings-written-in-window"] });
  });

  it("adds a comparison by meaning under --explain and keeps the verdict unconfirmed", () => {
    const swapped = blocked(3, 1).replace(/<value>([^<]+)<\/value><status>1<\/status>/g, "<status>1</status><value>$1</value>");
    const entries = [...change.slice(0, 3), get(MAC, swapped), ...change.slice(3)];
    const result = index(entries);
    const review = reviewWindow(result, "W001", feed(bytes(entries)), "firewall-wired", true);
    assert.equal("unconfirmed" in review && review.unconfirmed, "conflicting-readings");
    assert.deepEqual("byMeaning" in review && review.byMeaning, { note: "additional-only", basis: "parsed-fields", textDifferences: ["field-order"], changed: true, restored: true });
    assert.equal("byMeaning" in reviewWindow(result, "W001", feed(bytes(entries)), "firewall-wired"), false);
  });

  it("does not call a radio lock restored when the masks or the mode came back different", () => {
    const netMode = (mask: string) => get("/api/net/net-mode", "<response><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>" + mask + "</LTEBand></response>");
    const lock = round(LOCK, free, locks(side("lte_info", 3, "<freq_info><band>1</band></freq_info>")));
    const window = (...entries: unknown[]) => index(entries).windows.find(w => w.family === "lock-freq");
    const same = window(netMode("5"), ...lock, netMode("05"));
    assert.deepEqual([same?.networkMode, same?.ready], ["same", true]);
    const moved = window(netMode("5"), ...lock, netMode("1"));
    assert.deepEqual([moved?.networkMode, moved?.ready, moved?.gap], ["different", false, "other-setting-changed"]);
    assert.deepEqual(window(...lock)?.reminders, ["network-mode-not-read"]);
  });
});

describe("what leaves the local index", () => {
  const entries = [login, hosts(), ...round(MAC, blocked(3), blocked(3, 1)), get("/api/private-page/secret-name", "PRIVATE-PAGE"),
    post("/api/private-write/secret-name"), entry("GET", "/tracker", "PRIVATE-PAGE", 200, "https://cpe.example.com")];
  const secret = /02:00:5E|192\.168|PRIVATE|secret-name|private-|tracker|example\.com|Desk|Désk|Phone|<response|https?:/i;

  it("counts unknown addresses without repeating them, and holds no value from the capture", () => {
    const result = index(entries);
    assert.deepEqual([result.counts.unknownReads, result.counts.unknownWrites, result.counts.otherOriginRecords], [1, 1, 1]);
    assert.deepEqual(result.counts.unknownWritesByModule, { "other-api": 1 });
    for (const text of [JSON.stringify(result), renderSummary(result), renderGroup(result, ["firewall-wired", "firewall-wireless"])]) assert.doesNotMatch(text, secret);
  });

  it("reports what was not recorded as missing", () => {
    const result = index(entries);
    assert.deepEqual(["time-rule", "mlo", "ip-rules"].map(id => [item(result, id)?.state, item(result, id)?.source]), Array(3).fill(["missing", "unstated"]));
  });

  it("opens only the named file of the named size, writes private files and never quotes the input", () => {
    const folder = mkdtempSync(join(tmpdir(), "har-index-"));
    try {
      const file = join(folder, "demo-har");
      const out = join(folder, "out");
      const run = (...args: string[]) => spawnSync(process.execPath, [...TOOL, ...args], { encoding: "utf8" });
      writeFileSync(file, bytes(entries));
      const size = String(statSync(file).size);
      const source = ["--file", file, "--name", "demo-har", "--bytes", size];
      const made = run("index", ...source, "--out", out);
      assert.equal(made.status, 0);
      assert.equal(statSync(join(out, "capture-index.json")).mode & 0o777, 0o600);
      assert.ok(readdirSync(join(out, "groups")).includes("firewall-wired.md"));
      assert.doesNotMatch(readFileSync(join(out, "capture-index.json"), "utf8") + made.stdout, secret);
      const checked = run("review", ...source, "--window", "W001", "--item", "firewall-wired");
      assert.equal(checked.status, 0);
      assert.equal(checked.stdout.trim(), '{"window":"W001","changed":true,"restored":true}');
      const other = join(folder, "none");
      for (const args of [["index", "--file", file, "--name", "demo-har", "--bytes", "5", "--out", other], ["index", "--file", file, "--name", "another", "--bytes", size, "--out", other], ["index", ...source]]) {
        const refused = run(...args);
        assert.equal(refused.status, 1);
        assert.match(refused.stderr, /^Index not completed: (?:wrong-size|wrong-file|usage)\n$/);
      }
      assert.equal(existsSync(other), false);
      writeFileSync(file, "PRIVATE-BODY " + mac(1));
      const garbage = run("list", "--file", file, "--name", "demo-har", "--bytes", String(statSync(file).size));
      assert.doesNotMatch(garbage.stdout + garbage.stderr, /PRIVATE|02:00/);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});

describe("what the index says about readings that prove nothing", () => {
  it("counts unknown addresses by module and session, and looks at the topology for its shape only", () => {
    const tree = (kids: number) => get("/api/system/topology", JSON.stringify([{ ConnectedDevices: Array.from({ length: kids }, () => ({ HostName: "PRIVATE-NAME" })) }]));
    const result = index([login, hosts(), tree(1), tree(1), tree(2), get("/api/pin/status", "x"), get("/PRIVATE-DIR/a", "x"), post("/api/PRIVATE/b")]);
    assert.deepEqual(result.sessions, [{ session: 1, unknownReads: { pin: 1, "outside-api": 1 }, unknownWrites: { "other-api": 1 },
      topologyReads: 3, topologyReadable: 3, topologyHasChildren: true, topologyShape: "different" }]);
    assert.deepEqual([result.counts.sessions, result.counts.unknownReads, result.counts.unknownReadsByModule], [1, 2, { pin: 1, "outside-api": 1 }]);
    assert.match(renderGroup(result, ["wifi-list"]), /原厂页面读过拓扑，共 3 次/);
    assert.match(renderGroup(index([login, hosts()]), ["wifi-list"]), /没有读过认识的拓扑接口/);
    assert.doesNotMatch(JSON.stringify(result) + renderSummary(result) + renderGroup(result, ["wifi-list"]), /PRIVATE/);
  });

  it("gives the reason companion readings differ without a value, and compares names between sessions", () => {
    const start = "<DhcpStartIPAddress>192.168.8.100</DhcpStartIPAddress>";
    const lease = "<DhcpLeaseTime>86400</DhcpLeaseTime>";
    const pool = (...fields: string[]) => get("/api/dhcp/settings", "<response>" + fields.join("") + "</response>");
    const cases = [[pool(lease, start), ["field-order"], []], [pool(start, lease.replace("86400", "3600")), ["values-changed"], ["DhcpLeaseTime"]],
      [pool(start), ["fields-added-or-removed"], ["DhcpLeaseTime"]], [pool(start, lease, "<Private>1</Private>"), ["fields-added-or-removed"], ["other-field"]],
      [pool(start, lease), [], []]] as const;
    for (const [second, variation, fields] of cases) {
      const result = index([login, pool(start, lease), second]);
      assert.deepEqual(result.support.map(s => [s.family, s.variation, s.variedFields]), [["dhcp-pool", variation, fields]]);
      const text = renderGroup(result, ["binding-current", "binding-new"]);
      assert.match(text, /不能用这份抓包证明地址池和租期已经恢复/);
      assert.doesNotMatch(JSON.stringify(result) + text, /86400|3600|192\.168|Private/);
    }
    assert.deepEqual(index([login, hosts(), login, hosts(), login, hosts("Other")]).nameChecks, [
      { session: 1, devices: null, names: null }, { session: 2, devices: "same", names: "same" }, { session: 3, devices: "same", names: "different" }]);
  });

  it("does not let the extra binding stand in for the move, names shared readings and tells conflicting from missing ones", () => {
    const back = round(DHCP, bound(), bound("192.168.8.22"), false);
    const good = index([login, hosts(), ...round(DHCP, bound(), bound("192.168.8.50")), ...back]);
    assert.deepEqual([item(good, "binding-new")?.state, good.windows[1]?.auxiliary, good.windows[1]?.sharedReadings], ["reviewable", true, { window: "W001", readings: 1 }]);
    assert.match(renderGroup(good, ["binding-current", "binding-new"]), /W002 改前的前 1 次读数，就是 W001 恢复后的读数/);
    const broken = index([login, hosts(), get(DHCP, bound()), post(DHCP), get(DHCP, bound("192.168.8.50")), post(DHCP), post(DHCP), get(DHCP, bound()), ...back]);
    assert.deepEqual([broken.windows.map(w => w.ready), item(broken, "binding-new")?.state], [[false, true], "insufficient"]);
    const flipped = blocked(3, 1).replace(/<value>(.*?)<\/value><status>1<\/status>/, "<status>1</status><value>$1</value>");
    const conflict = index([login, hosts(), get(MAC, blocked(3)), post(MAC), get(MAC, blocked(3, 1)), get(MAC, flipped), post(MAC), get(MAC, blocked(3))]);
    assert.deepEqual(conflict.windows[0]?.phases, ["agree", "conflict", "agree"]);
    assert.match(renderSummary(conflict), /有 \/ 不一致 \/ 有/);
    const text = renderGroup(conflict, ["ip-rules", "domain-rules"], { items: { "ip-rules": "note-a", "nickname": "note-b" } });
    assert.match(text, /不是索引的结论[^]*- ip-rules：note-a/);
    assert.doesNotMatch(text, /note-b/);
  });
});

describe("a tester's own checklist and notes", () => {
  const plan = { A1: { topics: ["firewall-wired"], source: "router-page" }, A2: { topics: ["wifi-list"], source: "daemon" }, A3: { topics: [] } };

  it("takes numbers, groups and sentences from the notes file only", () => {
    const notes = parseNotes(JSON.stringify({ plan, groups: { lists: ["A1", "A2"] }, summary: "note-s", items: { A1: "note-a" } }));
    const entries = [login, hosts(), ...round(MAC, blocked(3), blocked(3, 1))];
    const result = buildIndex(feed(bytes(entries)), {}, notes.plan);
    assert.deepEqual(result.items.map(i => [i.id, i.state, i.source]), [["A1", "reviewable", "router-page"], ["A2", "missing", "daemon"], ["A3", "missing", "unstated"]]);
    assert.deepEqual(result.windows[0]?.items, ["A1"]);
    assert.match(renderGroup(result, ["A1", "A2"], notes), /不是索引的结论[^]*- A1：note-a[^]*--notes "\$HAR_NOTES" --window W001 --item A1/);
    assert.match(renderSummary(result, notes), /\*\*note-s\*\*/);
    assert.deepEqual(reviewWindow(result, "W001", feed(bytes(entries)), "A1"), { window: "W001", changed: true, restored: true });
  });

  it("refuses a sentence that could hold an address, a page or a long number, and anything it does not know", () => {
    const refused = (value: unknown) => assert.throws(() => parseNotes(JSON.stringify(value)), /bad-notes/);
    for (const text of ["at 02:00:5E:10:00:03 now", "02-00-5E-10-00-03", "02005E100003", "0200.5e10.0003", "192.168.8.22", "2001:db8::42", "https://cpe.example.com/x",
      "cpe.example.com", "860000000000000", "+353 83 000 0000", "１９２.１６８.８.２２", "a|b", "a\nb", "x".repeat(401), 5]) {
      refused({ plan, items: { A1: text } });
      refused({ summary: text });
    }
    for (const value of [[], { other: 1 }, { plan: { A1: { topics: ["nothing"] } } }, { plan: { A1: { topics: ["upnp"], source: "guess" } } }, { plan, items: { B9: "fine" } },
      { plan, groups: { lists: ["B9"] } }, { plan, groups: { "../out": ["A1"] } }, { plan, groups: { "12345678": ["A1"] } }]) refused(value);
    assert.throws(() => parseNotes("{"), /bad-notes/);
    assert.deepEqual(parseNotes('{"summary":"2 writes, 5G lock read once"}'), { summary: "2 writes, 5G lock read once" });
  });

  it("names its files after a neutral prefix, and does not guess what a number means without the checklist", () => {
    const folder = mkdtempSync(join(tmpdir(), "har-notes-"));
    try {
      const file = join(folder, "demo-har");
      writeFileSync(file, bytes([login, hosts(), ...round(MAC, blocked(3), blocked(3, 1))]));
      const notes = join(folder, "notes.json");
      writeFileSync(notes, JSON.stringify({ plan, groups: { lists: ["A1", "A2"] } }));
      const run = (...args: string[]) => spawnSync(process.execPath, [...TOOL, ...args, "--file", file, "--name", "demo-har", "--bytes", String(statSync(file).size)], { encoding: "utf8" });
      const out = join(folder, "out");
      assert.equal(run("index", "--out", out, "--notes", notes, "--prefix", "demo").status, 0);
      assert.deepEqual(readdirSync(out).sort(), ["demo-index.json", "demo-summary.md", "groups"]);
      assert.deepEqual(readdirSync(join(out, "groups")), ["lists.md"]);
      assert.equal(run("review", "--window", "W001", "--item", "A1", "--notes", notes).status, 0);
      const unnamed = run("review", "--window", "W001", "--item", "A1");
      assert.deepEqual([unnamed.status, unnamed.stdout.trim()], [1, '{"unconfirmed":"unknown-item"}']);
      writeFileSync(notes, JSON.stringify({ summary: "at 192.168.8.22" }));
      const refused = run("index", "--out", join(folder, "none"), "--notes", notes);
      assert.deepEqual([refused.status, refused.stdout, refused.stderr], [1, "", "Index not completed: bad-notes\n"]);
      assert.equal(run("index", "--out", join(folder, "none"), "--prefix", "../x").status, 1);
      assert.equal(existsSync(join(folder, "none")), false);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});

describe("the network mode around a radio lock", () => {
  const netMode = (mask: string, mode = "00") => get("/api/net/net-mode", "<response><NetworkMode>" + mode + "</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>" + mask + "</LTEBand></response>");
  const [before, change, after, undo, restored] = round(LOCK, free, locks(side("lte_info", 3, "<freq_info><band>1</band></freq_info>")));
  const window = (entries: unknown[], family = "lock-freq") => index(entries).windows.find(w => w.family === family);
  const look = (...entries: unknown[]) => { const w = window(entries); return [w?.ready, w?.networkMode, w?.reminders, w?.networkModeFields]; };

  it("reminds when it moved between the writes or elsewhere in the session, by field name only", () => {
    assert.deepEqual(look(netMode("5"), before, change, after, netMode("1"), undo, restored, netMode("5")), [true, "same", ["network-mode-varied-between-writes"], ["LTEBand"]]);
    assert.deepEqual(look(netMode("5", "03"), netMode("5"), before, change, after, netMode("5"), undo, restored, netMode("5")), [true, "same", ["network-mode-varied-in-session"], ["NetworkMode"]]);
    assert.deepEqual(look(netMode("5"), before, change, after, netMode("5"), undo, restored, netMode("5")), [true, "same", [], []]);
    const text = renderGroup(index([netMode("5"), before, change, after, netMode("1"), undo, restored, netMode("5")]), ["lte-band"]);
    assert.match(text, /网络制式接口里有字段和写入前不同（LTEBand）/);
    assert.doesNotMatch(text, /3FFFFFFF/);
  });

  it("accepts a 4G mask only with the 5G lock read around it", () => {
    const lock = get(LOCK, free);
    const write = post("/api/net/net-mode");
    const entries = [netMode("5"), lock, write, lock, netMode("1"), write, lock, netMode("5")];
    const result = index(entries);
    assert.deepEqual(result.windows.map(w => [w.items, w.ready, w.gap]), [[["lte-band"], true, null]]);
    assert.deepEqual(reviewWindow(result, "W001", feed(bytes(entries))), { window: "W001", changed: true, restored: true });
    assert.equal(window([netMode("5"), write, netMode("1"), write, netMode("5")], "net-mode")?.gap, "other-side-not-read");
  });
});
