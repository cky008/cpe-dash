import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { observeFields, valueShape } from "../src/device-profile.ts";
import { AnswerShapes, MAX_ANSWERS, answerShape, safeKey } from "../src/answer-shapes.ts";
import { LanHttp } from "../src/protocols/transport.ts";
import { LanRouterMock } from "./helpers/lan-router.ts";
import { daemonOn } from "./helpers/driver-daemon.ts";
import { assertNoLeak, fieldsOf, readEverything, reportOf } from "./helpers/answer-shapes.ts";
import { FIBERHOME_PASSWORD, FIBERHOME_URL, fiberhomeRouter } from "./helpers/fiberhome-router.ts";
import { PINSU_PASSWORD, PINSU_URL, pinsuRouter } from "./helpers/pinsu-router.ts";

/** The structure of the router's answers in the device report: what a shape says, and what never gets in. */

const noted = (answer: unknown) => {
  const answers = new AnswerShapes();
  answers.note("read", answer);
  return answers.snapshot()[0];
};
const fields = (answer: unknown): string[] => fieldsOf([noted(answer) ?? assert.fail()])["read"] ?? [];

describe("answer shapes: a value", () => {
  it("tells a number's sign and digits, its unit and its base apart", () => {
    const shapes = { "-95": "int(-2)", "-950": "int(-3)", "95": "int(2)", "-95.5": "decimal(-2.1)", "-95 dBm": "int(-2)+unit", "11.5dB": "decimal(2.1)+unit", "20MHz": "int(2)+unit", "0x1A2B": "0x(4)", "1A2B": "hex(4)", FDD: "text(3)" };
    for (const [value, shape] of Object.entries(shapes)) assert.equal(answerShape(value), shape, value);
    assert.deepEqual(["", "null", "true", "false", '"NR5G-SA"', "02:00:5E:10:00:01", "192.0.2.1", "2001:db8::42", "+353830000000"].map(answerShape), ["empty", "null", "bool", "bool", "text(7)", "mac", "ipv4", "ipv6", "text(13)"]);
  });

  it("describes a list item by item, so its layout shows", () => {
    assert.equal(answerShape("lte,300,211;nr5g,650000,142,78,30"), "text(3),int(3),int(3);text(4),int(6),int(3),int(2),int(2)");
    assert.equal(answerShape('"a, b",-95,'), "text(4),int(-2),empty");
    assert.equal(answerShape("1,".repeat(500)), `${"int(1),".repeat(32)}…`);
  });

  it("leaves the shapes of the endpoint records as they were", () => {
    assert.equal(valueShape("-95"), "int");
    assert.deepEqual(observeFields([{ path: "a", raw: "-95" }]), [{ tag: "a", shape: "int", count: 1 }]);
  });
});

describe("answer shapes: a key", () => {
  it("keeps a plain field name and nothing that could be data", () => {
    for (const key of ["mnet_sysmode", "Z5g_rsrp", "rx-bytes", "lte.pci", "deadbeef"]) assert.equal(safeKey(key), key);
    for (const key of ["", "7", "211", "_x", "My Phone", "手机", "aabbccddeeff", "aa-bb-cc-dd-ee-ff", "dev_aabbccddeeff", "imei860000000000000", "n_1234_5678", "192.0.2.1", "fe80::1", `a${"b".repeat(48)}`]) assert.equal(safeKey(key), "*", key);
  });

  it("masks them in JSON and in XML, and collapses lists", () => {
    assert.deepEqual(fields({ hosts: { "aabbccddeeff": { rssi: -50 }, "02:00:5e:10:00:01": { rssi: -61 } }, cells: [{ pci: 211 }, { pci: 142 }, { pci: "" }], none: [], bare: {} }), [
      "hosts.*.rssi int(-2)",
      "cells[].pci int(3)|empty",
      "none[] empty",
      "bare empty",
    ]);
    assert.deepEqual(fields("<response><aabbccddeeff>1</aabbccddeeff><cell><pci>211</pci></cell></response>"), ["* int(1)", "cell.pci int(3)"]);
  });
});

describe("answer shapes: a private field", () => {
  it("says that it is there, not even how long it is", () => {
    const secrets = { wifi_password: "test-password", SSID1: "Example Wi-Fi", apn: { username: "someone", authPwd: "a,b" }, sessionid: "s0001", rsrp: "-95" };
    assert.deepEqual(fields(secrets), ["wifi_password private", "SSID1 private", "apn.username private", "apn.authPwd private", "sessionid private", "rsrp int(-2)"]);
    assert.deepEqual(fields("<response><WifiSsid>Example Wi-Fi</WifiSsid></response>"), ["WifiSsid private"]);
  });
});

describe("answer shapes: an answer", () => {
  it("reads JSON from its text or parsed, and says how often a path came", () => {
    const expected = { request: "read", format: "json", truncated: false, fields: [{ tag: "data.on", shape: "bool", count: 1 }, { tag: "data.rows[]", shape: "int(1)|text(1)", count: 3 }] };
    assert.deepEqual(noted({ data: { on: true, rows: [1, 2, "x"] } }), expected);
    assert.deepEqual(noted('{"data":{"on":true,"rows":[1,2,"x"]}}'), expected);
  });

  it("shows an answer without a field as one", () => {
    assert.deepEqual([fields("{}"), fields("[]"), fields("")], [[], ["[] empty"], []]);
  });

  it("tells a list of bands from an address, and keeps a module's answer over a later error", () => {
    const answers = new AnswerShapes();
    answers.note("bands", '+QNWPREFCFG: "nr5g_band",1:28:41:78\r\nOK');
    answers.note("bands", "ERROR");
    answers.note("absent", "+CME ERROR: 100");
    answers.note("mac", "+XMAC: 02:00:50:10:00:01");
    assert.deepEqual(fieldsOf(answers.snapshot()), { bands: ["+QNWPREFCFG text(9),list(4)", "OK empty"], absent: ["+CME ERROR int(3)"], mac: ["+XMAC mac"] });
  });

  it("looks into JSON written as text, and says that it was", () => {
    const fields = noted({ info: '{"pci":211,"cells":[{"rsrp":"-95"}]}', list: "[]", plain: "{no json", "5g_rx0_rsrp": "-95" })?.fields ?? [];
    assert.deepEqual(fields.map(({ tag, shape }) => `${tag} ${shape}`), ["info{}.pci int(3)", "info{}.cells[].rsrp int(-2)", "list{}[] empty", "plain text(8)", "5g_rx0_rsrp int(-2)"]);
  });

  it("takes no web page for an answer, and keeps the last answer over a refusal", () => {
    assert.deepEqual(noted("<!DOCTYPE html><html><body><p>1</p></body></html>"), { request: "read", format: "text", truncated: false, fields: [] });
    const answers = new AnswerShapes();
    answers.note("read", "<response><a>1</a></response>");
    answers.note("read", '<?xml version="1.0"?><error><code>100002</code></error>');
    assert.deepEqual(fieldsOf(answers.snapshot()), { read: ["a int(1)"] });
  });

  it("reads AT lines by prefix and position, each layout on its own", () => {
    const text = '\r\n+QENG: "servingcell","NOCONN"\r\n+QENG: "LTE","FDD",272,01,8000001,211,300\r\n+QENG: "NR5G-NSA",272,01,142\r\n+QENG: "NR5G-NSA",272,02,211\r\n\r\nOK\r\n';
    assert.deepEqual(noted(text)?.fields, [
      { tag: "+QENG", shape: "text(11),text(6)", count: 1 },
      { tag: "+QENG", shape: "text(3),text(3),int(3),int(2),int(7),int(3),int(3)", count: 1 },
      { tag: "+QENG", shape: "text(8),int(3),int(2),int(3)", count: 2 },
      { tag: "OK", shape: "empty", count: 1 },
    ]);
    assert.deepEqual(fields("Quectel\nRM520N\n+CME ERROR: 10"), ["(line) text(7)", "(line) text(6)", "+CME ERROR int(2)"]);
  });

  it("is bounded in leaves, depth, lines and records, and never throws", () => {
    const many = noted({ rows: Array.from({ length: 1000 }, (_, i) => ({ v: i })) });
    assert.deepEqual([many?.truncated, many?.fields.reduce((sum, field) => sum + field.count, 0)], [true, 400]);
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i++) deep = { a: deep };
    assert.deepEqual([noted(deep)?.truncated, noted(deep)?.fields], [true, []]);
    assert.deepEqual(noted({ a: { b: { c: { d: { e: { f: { g: { h: 1, i: { j: 1 } } } } } } } } }), { request: "read", format: "json", truncated: true, fields: [{ tag: "a.b.c.d.e.f.g.h", shape: "int(1)", count: 1 }] });
    assert.deepEqual([noted("x\n".repeat(500))?.truncated, noted("x\n".repeat(500))?.fields[0]?.count], [true, 64]);
    for (const odd of ["{broken", "", "<", undefined, null, 7]) assert.doesNotThrow(() => noted(odd));
    const answers = new AnswerShapes();
    for (let i = 0; i < 100; i++) answers.note(`read ${i}`, { a: 1 });
    answers.note("read 0", { b: 1 });
    assert.equal(answers.snapshot().length, MAX_ANSWERS);
    assert.deepEqual(answers.snapshot()[0]?.fields[0]?.tag, "b", "the latest answer of a read is the one kept");
  });
});

describe("answer shapes: the transport", () => {
  it("notes a named read that was answered, and nothing else", async () => {
    const answers = new AnswerShapes();
    const mock = new LanRouterMock((req) => (req.path === "/gone" ? { status: 404, json: { error: 1 } } : { json: { a: 1 } }));
    const http = new LanHttp({ baseUrl: "http://192.168.0.1", fetchImpl: mock.fetchImpl, timeoutMs: 1000, signal: new AbortController().signal, answers });
    await http.getJson("/a", { shown: "a" });
    await http.getJson("/b");
    await http.request({ method: "GET", path: "/gone", shown: "gone" });
    assert.deepEqual(fieldsOf(answers.snapshot()), { a: ["a int(1)"] });
    assert.deepEqual(mock.requests.map(({ headers }) => Object.keys(headers)), [["accept"], ["accept"], ["accept"]], "the name goes nowhere");
  });
});

describe("answer shapes: the leak check of the brand tests", () => {
  it("sees a value in a path or a shape", () => {
    const record = (tag: string, shape = "int(3)") => [{ request: "read", format: "json" as const, truncated: false, fields: [{ tag, shape, count: 1 }] }];
    assert.doesNotThrow(() => assertNoLeak(record("cells[].pci"), ['{"cells":[{"pci":211,"name":"Test Operator"}]}']));
    assert.throws(() => assertNoLeak(record("cells.cell_211"), ['{"cells":[{"pci":211}]}']), /"211"/);
    assert.throws(() => assertNoLeak(record("hosts.Phone.rssi"), ['{"hosts":[{"name":"Phone"}]}']), /"phone"/);
    assert.throws(() => assertNoLeak(record("hosts.02:00:5e:10:00:01"), ["<r><b>02:00:5e:10:00:01</b></r>"]), /"02:00:5e:10:00:01"/);
    assert.throws(() => assertNoLeak(record("model.model-1"), [], ["MODEL-1"]), /"model-1"/);
    assert.throws(() => assertNoLeak(record("a", "LTE"), []), /must match|match the regular expression/i);
  });
});

describe("answer shapes: one router at a time", () => {
  const start = () => {
    const router = pinsuRouter({ wrapped: true });
    return { router, ...daemonOn("pinsu", router.mock.fetchImpl, PINSU_URL, PINSU_PASSWORD, "admin") };
  };

  it("drops the records when the connection points at another address or brand, not with new credentials", async () => {
    const { core, cleanup } = start();
    try {
      await readEverything(core);
      assert.notEqual(reportOf(core).answers.length, 0);
      await core.scheduler.applyConnection({ url: PINSU_URL, username: "admin", password: PINSU_PASSWORD, family: "pinsu" });
      assert.notEqual(reportOf(core).answers.length, 0, "the same router");
      await core.scheduler.applyConnection({ url: "http://192.168.0.2", username: "admin", password: PINSU_PASSWORD, family: "pinsu" });
      assert.deepEqual(reportOf(core).answers, []);
      await readEverything(core);
      assert.notEqual(reportOf(core).answers.length, 0, "the next router's own");
      await core.scheduler.applyConnection({ url: "http://192.168.0.2", username: "admin", password: PINSU_PASSWORD, family: "tozed" });
      assert.deepEqual(reportOf(core).answers, []);
    } finally {
      await cleanup();
    }
  });

  it("drops them when another router turns up at the same address", async () => {
    const { core, cleanup } = start();
    try {
      core.scheduler.noteRouterModel("MODEL-1", "1.0");
      core.answers.note("read", { a: 1 });
      core.scheduler.noteRouterModel("MODEL-1", "1.0");
      assert.equal(reportOf(core).answers.length, 1);
      core.scheduler.noteRouterModel("MODEL-2", "1.0");
      assert.deepEqual(reportOf(core).answers, []);
    } finally {
      await cleanup();
    }
  });

  it("keeps nothing of a connection test: it may be another router's", async () => {
    // A brand whose identification is itself a read the report shows
    const { core, cleanup } = daemonOn("fiberhome", fiberhomeRouter().mock.fetchImpl, FIBERHOME_URL, FIBERHOME_PASSWORD, "admin");
    try {
      const { result } = await core.scheduler.testConnectionDetailed({ url: FIBERHOME_URL, username: "admin", password: FIBERHOME_PASSWORD, family: "fiberhome" });
      assert.equal(result.ok, true);
      assert.deepEqual(reportOf(core).answers, []);
    } finally {
      await cleanup();
    }
  });
});
