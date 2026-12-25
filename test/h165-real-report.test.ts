import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import type { DeviceReportResponse } from "../src/api-contract.ts";
import { createFengSuiRuntime, startServeDaemon } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import type { DeviceReport } from "../src/device-profile.ts";
import { SHOWN_ANSWERS } from "../src/drivers/huawei/requests.ts";
import type { ReadbackOutcome, ReadbackReason, WriteFeatureState, WriteFormResult, WriteReason } from "../src/device-states.ts";
import { FEATURES, WRITE_FEATURES, type WriteFeature } from "../src/features.ts";
import type { LanSection } from "../src/lan-settings.ts";
import { MCP_TOOLS, toolDefinition } from "../src/operations/registry.ts";
import { type StrictFault, createStrictCpe } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

/**
 * The issue 71 tools against reports this version of FengSui really makes: its daemon, a simulated
 * H165-383 with the LAN pages, writes over REST and the console's own export. Synthetic router only.
 */

const TOKEN = "h165_full_token_v1";
const PHONE = "00:00:5E:00:53:03";
const PHONE_IP = "192.168.8.30";
const exec = promisify(execFile);
const TOOLS = [
  [process.execPath, "--experimental-strip-types", "issue-tests/71/retest-h165.ts"],
  ["python3", "issue-tests/71/retest-h165.py"],
] as const;

async function waitFor(what: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!what()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function h165(fault: (p: string, method: string) => StrictFault | undefined = () => undefined) {
  let names: ReadonlyMap<string, string> = new Map();
  const host = (n: number, name: string, ip: string, rest: object) => ({
    ID: `unit.${n}.`, MACAddress: `00:00:5E:00:53:0${n}`, HostName: name, ActualName: names.get(`unit.${n}.`) ?? name, IPAddress: ip, Active: true, ...rest,
  });
  const cpe = createStrictCpe({
    lan: true,
    fault: (p, method) => {
      const problem = fault(p, method);
      if (problem || method !== "GET") return problem;
      if (p === "/api/device/information") return { body: "<response><DeviceName>H165-383</DeviceName><SoftwareVersion>4.4.0.1(H1600SP1C983)</SoftwareVersion><WebUIVersion>WEBUI 4.4.0.1</WebUIVersion></response>" };
      if (p === "/api/device/basic_information") return { body: "<response><devicename>H165-383</devicename></response>" };
      if (p === "/api/global/module-switch") return { body: "<response><fw_macfilter_enabled>1</fw_macfilter_enabled><ussd_enabled>0</ussd_enabled></response>" };
      if (p === "/api/system/HostInfo") {
        return { body: JSON.stringify([
          host(1, "nas", "192.168.8.10", { InterfaceType: "Ethernet", EthernetSpeed: 1000, IsLocalDevice: true }),
          host(2, "laptop", "127.0.0.1", { InterfaceType: "Wireless", Frequency: "5GHz", rate: 866 }),
          host(3, "phone", PHONE_IP, { InterfaceType: "Wireless", Frequency: "5GHz", rate: 866 }),
        ]) };
      }
      return undefined;
    },
  });
  names = cpe.router.nicknames;
  return cpe;
}

type Summary = {
  reads: Record<string, string>; actions: Record<string, string>; features: Record<string, string>; writeSequence: Record<string, string[]>;
  routerReview: Record<string, string>; writeAccess: Record<string, string>; whyUnavailable: Record<string, string>; readTimes: Record<string, string>;
  writeDetails: Array<{ action: string; result: string; reason?: string; code?: string }>;
  exportedBy: string; wifi7Writes: unknown; answerStructure: { fieldsPerRead: Record<string, number>; otherReads: number; content: string };
};

async function withH165(cpe: ReturnType<typeof h165>, fn: (fx: Awaited<ReturnType<typeof daemon>>) => Promise<void>): Promise<void> {
  const dir = tempDir("fengsui-h165-report-");
  const fx = await daemon(cpe, dir);
  try {
    await fn(fx);
  } finally {
    await fx.stack.close();
    removeTempDir(dir);
  }
}

async function daemon(cpe: ReturnType<typeof h165>, dir: string) {
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(envPath, Object.entries({
    CPE_URL: "http://192.168.8.1", CPE_PASSWORD: cpe.password, API_TOKEN: TOKEN, DATA_ENCRYPTION_KEY: "h165_report_key",
    WEB_HOST: "127.0.0.1", WEB_PORT: "0", ALLOWED_HOSTS: "127.0.0.1", STATE_FILE: path.join(dir, "data", "state.json"),
    STATIC_DIR: path.join(dir, "no-static"), POLL_INTERVAL_MS: "600000", NEIGHBOR_SCAN_INTERVAL_MS: "600000", SMS_ENABLED: "false",
  }).map(([k, v]) => `${k}=${v}`).join("\n"));
  const stack = createFengSuiRuntime({ config: loadConfig({ envPath, ignoreProcessEnv: true }), envPath, fetchImpl: cpe.fetchImpl, log: () => undefined });
  const bound = await startServeDaemon(stack);
  assert.ok(bound);
  const base = `http://${bound.host}:${bound.port}`;
  const headers = { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest", Origin: base };
  const post = (p: string, body: object, auth: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) =>
    fetch(base + p, { method: "POST", headers: { ...headers, ...auth }, body: JSON.stringify(body) });
  const login = await post("/api/auth/login", { password: TOKEN }, {});
  const cookie = { Cookie: `fengsui_sid=${/fengsui_sid=([0-9a-f]{64})/.exec(login.headers.get("set-cookie") ?? "")?.[1] ?? ""}` };
  return {
    stack,
    identified: async () => {
      await waitFor(() => stack.scheduler.device.writeState("sipAlg") === "enabled", "the H165-383 identified");
      await waitFor(() => stack.scheduler.getStatus().queueDepth === 0 && !cpe.isSlotTaken(), "no session open");
    },
    turnOff: async (feature: WriteFeature) => assert.equal((await post("/api/console/experimental", { feature, enabled: false }, cookie)).status, 200),
    /** One write over REST; the answer. */
    write: async (route: string, body: object) => await post(`/api/control/${route}`, { ...body, confirm: true }),
    read: async (section: LanSection) => await post("/api/lan-settings/refresh", { section }),
    revision: async (section: LanSection): Promise<string> => {
      const res = await post("/api/lan-settings/refresh", { section });
      const text = await res.text();
      assert.equal(res.status, 200, text);
      return (JSON.parse(text) as { settings: { revision: string } }).settings.revision;
    },
    /** What FengSui settings → Device saves, on disk. */
    exportReport: async (): Promise<{ file: string; report: DeviceReport }> => {
      // Whole milliseconds: the export and a write next to it never share one
      await new Promise((resolve) => setTimeout(resolve, 5));
      const res = await fetch(`${base}/api/console/device-report`, { headers: cookie });
      assert.equal(res.status, 200);
      const { report } = (await res.json()) as DeviceReportResponse;
      const file = path.join(dir, `report-${report.generatedAtIso.replaceAll(":", "")}.json`);
      fs.writeFileSync(file, JSON.stringify(report, null, 2));
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { file, report };
    },
  };
}

/** Both tools on the same files: the same answer, in English as data and in Chinese as text. */
async function retest(...files: string[]): Promise<{ summary: Summary; en: string; zh: string }> {
  const run = async (lang: string) => {
    const [node, python] = await Promise.all(TOOLS.map(async ([command, ...args]) => (await exec(command, [...args, "--lang", lang, ...files])).stdout));
    assert.deepEqual(JSON.parse(python ?? ""), JSON.parse(node ?? ""));
    return node ?? "";
  };
  const [en, zh] = await Promise.all([run("en"), run("zh")]);
  return { summary: JSON.parse(en) as Summary, en, zh };
}

/** Nothing that names a device, an address or a rule may be in what a reporter posts. */
const PRIVATE = /00:00:5E|192\.168\.|192\.0\.2|198\.51\.|127\.0\.0|phone|laptop|\bnas\b|Desk|example\.org|9443|H1600/i;

/** Every value the types let a report carry: a new one fails the type check here, then the tools. */
const READBACKS = { match: "回读一致", mismatch: "回读不一致", unknown: "未知", pending: "等待回读", accepted: "请求已接受", none: "无回读" } as const satisfies Record<ReadbackOutcome, string>;
const READBACK_REASONS = {
  differs: "读回来的不一样", unreadable: "没能读回来", send_failed: "路由器报告发送失败", send_unconfirmed: "没等到发送结果",
  no_change: "短信条数没变", unclear_change: "短信条数变化对不上", no_restart: "没看到断线重连或重启", no_evidence: "没有读数能判断",
} as const satisfies Record<ReadbackReason, string>;
const FORM_RESULTS = { applied: "生效", refused: "被拒", no_effect: "没生效", differs: "读回来的不一样", unknown: "未知" } as const satisfies Record<WriteFormResult, string>;
const STATES = { verified: "已验证", enabled: "已开启", disabled: "已关闭", unsupported: "不支持", not_implemented: "未实现", unknown: "未知" } as const satisfies Record<WriteFeatureState, string>;
const WHY = {
  unsupported: ["the router does not support it", "路由器不支持"],
  not_implemented: ["FengSui has not built it for this router", "烽燧还没做"],
  disabled: ["turned off in FengSui", "在烽燧里关掉了"],
  insufficient: ["too little was read to tell", "读到的不够，还不能判断"],
  unknown: ["not identified yet, export again later", "还没识别到，稍后重新导出"],
} as const satisfies Record<Exclude<WriteReason, "open">, readonly [string, string]>;

describe("the issue 71 tools on reports this version makes", () => {
  it("find each new write in the export after it, read back as written, and nothing that was written", async () => {
    // It has no DMZ, which one of the writes no report confirmed as a whole needs
    const cpe = h165((p) => (p === "/api/security/dmz" ? { cpeError: "100002" } : undefined));
    await withH165(cpe, async (fx) => {
      await fx.identified();
      const before = await fx.exportReport();
      const saved = async (route: string, body: object) => {
        const res = await fx.write(route, body);
        const text = await res.text();
        assert.equal(res.status, 200, text);
        assert.match(text, /"verified":true/, route);
        return text;
      };
      cpe.router.reportedNames.set(PHONE, "phone");
      const phone = (await fx.stack.monitor.refreshTopology({ ignoreCooldown: true }))?.hosts.find((host) => host.macAddress.toUpperCase() === PHONE);
      assert.ok(phone?.nickname);
      await saved("device-nickname", { revision: phone.nickname.revision, nickname: "Desk" });
      // The router keeps the device's own hostname: saved all the same
      assert.match(await saved("dhcp-reservation", { action: "reserve", macAddress: PHONE, ipAddress: PHONE_IP, name: "Desk" }), /"nameReplaced":true/);
      await saved("dhcp-reservation", { action: "remove", macAddress: PHONE });
      await saved("ip-filter", { mode: "deny", revision: await fx.revision("ipFilter"), rules: [{ enabled: false, protocol: "tcp", lan: "192.0.2.34" }] });
      assert.match(cpe.router.lan.ip.deny, /StartPort>1<.*EndPort>65535</, "both ports left blank");
      await saved("domain-filter", { mode: "deny", revision: await fx.revision("domainFilter"), rules: [{ enabled: false, domain: "media.example.org" }] });
      assert.doesNotMatch(cpe.router.lan.domains.deny, /devicemac/, "no device named");
      await saved("port-forwarding", { revision: await fx.revision("portForward"),
        rules: [{ enabled: false, name: "Desk", protocol: "tcp", lan: PHONE_IP, remote: "198.51.100.20", macAddress: PHONE, wanPorts: "9443", lanPorts: "443" }] });
      await fx.turnOff("wifi");
      const after = await fx.exportReport();

      const { summary, en, zh } = await retest(after.file, before.file);
      const written = { deviceNickname: ["match"], dhcpReservation: ["match", "match"], domainFilter: ["match"], ipFilter: ["match"], portForward: ["match"] };
      assert.deepEqual(summary.writeSequence, written);
      for (const [feature, sequence] of Object.entries(written)) {
        assert.equal(summary.actions[FEATURES[feature as keyof typeof written].actions[0]], "match", feature);
        assert.equal(summary.routerReview[feature], sequence.length > 1 ? "multiple matches, check restoration manually" : "one matching readback", feature);
      }
      assert.deepEqual(summary.writeDetails, [], "nothing to explain about a match");
      const access = after.report.access;
      assert.ok(access?.features && access.writeReasons);
      for (const [feature, state] of Object.entries(summary.writeAccess)) assert.equal(state, access.features[feature as WriteFeature], feature);
      for (const check of after.report.checks) if (check.access === "read") assert.equal(summary.reads[check.feature], check.result, check.feature);
      assert.deepEqual([summary.whyUnavailable.securitySwitches, summary.whyUnavailable.wifi, summary.whyUnavailable.apn], [WHY.unsupported[0], WHY.disabled[0], WHY.not_implemented[0]]);
      assert.deepEqual(Object.keys(summary.whyUnavailable).toSorted(), WRITE_FEATURES.filter((feature) => access.writeReasons?.[feature] !== "open").toSorted());
      for (const out of [en, zh]) assert.doesNotMatch(out, PRIVATE);
      assert.equal((await retest(before.file)).summary.routerReview.ipFilter, "baseline needed");
    });
  });

  it("say why a write did not read back as written and which code the router gave, and tell a router that lacks a write from one that was not read enough", async () => {
    let saved = false;
    const cpe = h165((p, method) => {
      if (p === "/api/security/dmz") return { httpStatus: 500 };
      if (p === "/api/security/lan-ip-filter" && method === "POST") return { cpeError: "9003" };
      if (p === "/api/security/sip" && method === "POST") return { body: "<response>OK</response>" };
      if (p === "/api/security/url-filter" && method === "POST") saved = true;
      return saved && method === "GET" && p === "/api/security/url-filter" ? { body: "<response><surprise>1</surprise></response>" } : undefined;
    });
    await withH165(cpe, async (fx) => {
      await fx.identified();
      const before = await fx.exportReport();
      const refused = await fx.write("ip-filter", { mode: "deny", revision: await fx.revision("ipFilter"), rules: [{ enabled: false, protocol: "tcp", lan: "192.0.2.34" }] });
      assert.notEqual(refused.status, 200);
      const unread = await fx.write("domain-filter", { mode: "deny", revision: await fx.revision("domainFilter"), rules: [{ enabled: false, domain: "media.example.org" }] });
      assert.match(await unread.text(), /"verified":false/);
      const again = await fx.read("domainFilter");
      assert.deepEqual([again.status, /Cannot read the complete domain lists/.test(await again.text())], [400, true], "as the prompt tells the reporter");
      assert.match(await (await fx.write("sip-alg", { revision: await fx.revision("sipAlg"), enabled: true, port: 6000 })).text(), /"verified":false/);
      const after = await fx.exportReport();
      const { summary, en, zh } = await retest(after.file, before.file);
      assert.deepEqual(summary.writeDetails, [
        { action: "set_ip_filter", result: "failed", code: "9003" },
        { action: "set_domain_filter", result: "unknown", reason: "unreadable" },
        { action: "set_sip_alg", result: "mismatch", reason: "differs" },
      ]);
      for (const feature of ["ipFilter", "domainFilter", "sipAlg"]) assert.equal(summary.routerReview[feature], "inspect all results", feature);
      assert.deepEqual([summary.writeAccess.securitySwitches, summary.whyUnavailable.securitySwitches], ["unsupported", WHY.insufficient[0]]);
      assert.match(zh, /"错误码": "9003"/);
      for (const out of [en, zh]) assert.doesNotMatch(out, PRIVATE);
    });
  });

  it("ask for a new export while the router, or one of its writes, is not identified yet", async () => {
    let offline = true;
    const dir = tempDir("fengsui-h165-report-");
    const cpe = h165((p) => (offline ? "transport" : p === "/api/system/HostInfo" ? { body: "[]" } : undefined));
    const fx = await daemon(cpe, dir);
    try {
      const nothing = await fx.exportReport();
      assert.equal(nothing.report.identity, null);
      for (const [command, ...args] of TOOLS) {
        for (const [lang, message] of [["en", /has not identified the router yet/], ["zh", /还没识别出路由器/]] as const) {
          await assert.rejects(exec(command, [...args, "--lang", lang, nothing.file]), (err: { stderr?: string }) => message.test(err.stderr ?? ""));
        }
      }
      offline = false;
      // What the prompt tells the reporter to wait for
      const early = await fx.write("sip-alg", { revision: "a".repeat(64), enabled: true, port: 6000 });
      assert.equal(early.status, 409);
      assert.match(await early.text(), /"errorCode":"DEVICE_NOT_IDENTIFIED"/);
      assert.equal(cpe.stats.writes.length, 0);
      assert.ok(await fx.stack.monitor.identifyDevice());
      // Renaming is verified on this model by now, so an empty device list no longer leaves it open; a report from before that says it is not known
      const { file, report } = await fx.exportReport();
      assert.equal(report.access?.features?.deviceNickname, "verified");
      const access = { ...report.access, features: { ...report.access?.features, deviceNickname: "unknown" }, writeReasons: { ...report.access?.writeReasons, deviceNickname: "unknown" } };
      fs.writeFileSync(file, JSON.stringify({ ...report, access }));
      const { summary, zh } = await retest(file);
      assert.deepEqual([summary.writeAccess.deviceNickname, summary.whyUnavailable.deviceNickname], ["unknown", WHY.unknown[0]]);
      assert.ok(zh.includes(WHY.unknown[1]));
    } finally {
      await fx.stack.close();
      removeTempDir(dir);
    }
  });

  it("tell a read made this time from one FengSui remembers from before it was restarted", async () => {
    const dir = tempDir("fengsui-h165-report-");
    const cpe = h165();
    let fx = await daemon(cpe, dir);
    try {
      await fx.identified();
      assert.equal((await fx.read("routerLog")).status, 200);
      const before = await fx.exportReport();
      assert.deepEqual((await retest(before.file)).summary.readTimes, {
        telemetry: "since FengSui started", neighbors: "not since FengSui started", topology: "since FengSui started",
        smsRead: "not since FengSui started", routerLog: "since FengSui started", upnpMappings: "not since FengSui started",
      });
      assert.equal((await fx.read("upnpMappings")).status, 200);
      const { readTimes } = (await retest((await fx.exportReport()).file, before.file)).summary;
      assert.deepEqual([readTimes.routerLog, readTimes.upnpMappings], ["before the baseline", "after the baseline"]);
      await fx.stack.close();
      fx = await daemon(cpe, dir);
      await fx.identified();
      const { summary } = await retest((await fx.exportReport()).file, before.file);
      assert.deepEqual([summary.reads.routerLog, summary.readTimes.routerLog], ["works", "not since FengSui started"]);
    } finally {
      await fx.stack.close();
      removeTempDir(dir);
    }
  });

  it("know every state, read-back and reason a report can carry", async () => {
    await withH165(h165(), async (fx) => {
      await fx.identified();
      const { file, report } = await fx.exportReport();
      const access = report.access;
      assert.ok(access?.features && access.writeReasons);
      const row = (readback: ReadbackOutcome, reason: ReadbackReason | null): DeviceReport["writes"][number] => ({
        atIso: report.generatedAtIso, action: "set_sip_alg", feature: "sipAlg", model: "H165-383", endpoints: ["/api/security/sip"], outcome: "applied", code: null, readback, reason,
      });
      const save = (part: Partial<DeviceReport>) => fs.writeFileSync(file, JSON.stringify({ ...report, ...part }));
      const readbacks = Object.keys(READBACKS) as ReadbackOutcome[];
      const reasons = Object.keys(READBACK_REASONS) as ReadbackReason[];
      save({ writes: [...readbacks.map((readback) => row(readback, null)), ...reasons.map((reason) => row("unknown", reason))] });
      const written = await retest(file);
      assert.deepEqual(written.summary.writeSequence.sipAlg, [...readbacks, ...reasons.map(() => "unknown")]);
      assert.deepEqual(written.summary.writeDetails.flatMap((detail) => detail.reason ?? []), reasons);
      for (const label of [...Object.values(READBACKS), ...Object.values(READBACK_REASONS)]) assert.ok(written.zh.includes(`"${label}"`), label);

      const rounds = ["bandLock", "cellLock", "securitySwitches", "wifi", "antenna", "accessControl"] as const;
      const states = Object.keys(STATES) as WriteFeatureState[];
      const why = Object.keys(WHY) as Array<keyof typeof WHY>;
      save({ access: { ...access, features: { ...access.features, ...Object.fromEntries(rounds.map((feature, i) => [feature, states[i]])) } } });
      const stated = await retest(file);
      assert.deepEqual(rounds.map((feature) => stated.summary.writeAccess[feature]), states);
      for (const label of Object.values(STATES)) assert.ok(stated.zh.includes(`"${label}"`), label);
      save({ access: { ...access, features: { ...access.features, ...Object.fromEntries(rounds.map((feature) => [feature, "unsupported"])) },
        writeReasons: { ...access.writeReasons, ...Object.fromEntries(rounds.map((feature, i) => [feature, why[i] ?? "private-data"])) } } as DeviceReport["access"] });
      const explained = await retest(file);
      assert.deepEqual(rounds.map((feature) => explained.summary.whyUnavailable[feature]), [...why.map((reason) => WHY[reason][0]), "not reported"]);
      for (const reason of why) assert.ok(explained.zh.includes(WHY[reason][1]), reason);
    });
  });

  it("find the answers' structure and both Wi-Fi 7 switches in the export, with every read known by name and no value", async () => {
    await withH165(h165(), async (fx) => {
      await fx.identified();
      const before = await fx.exportReport();
      for (const body of [{ dbhoEnable: false }, { dbhoEnable: true }, { mloEnable: false }]) assert.equal((await fx.write("wifi7", body)).status, 200);
      const { file, report } = await fx.exportReport();
      const { summary, en, zh } = await retest(file, before.file);
      assert.equal(summary.exportedBy, "a version with written forms and answer structure");
      assert.deepEqual(summary.wifi7Writes, [{ result: "match" }, { result: "match" }, { result: "match" }]);
      assert.ok(report.answers?.length);
      assert.deepEqual(summary.answerStructure, {
        fieldsPerRead: Object.fromEntries(report.answers.map((answer) => [answer.request, answer.fields.length])), otherReads: 0, content: "names and shapes only",
      });
      for (const out of [en, zh]) assert.doesNotMatch(out, PRIVATE);
      // Each read a HiLink router's answers are shown for is known to both tools
      const answers = [...SHOWN_ANSWERS].map((request) => ({ request, format: "xml", truncated: false, fields: [] }));
      fs.writeFileSync(file, JSON.stringify({ ...report, answers }));
      assert.deepEqual(Object.keys((await retest(file)).summary.answerStructure.fieldsPerRead).toSorted(), [...SHOWN_ANSWERS].toSorted());
    });
  });

  it("know every written form's result a report can carry", async () => {
    await withH165(h165(), async (fx) => {
      await fx.identified();
      const { file, report } = await fx.exportReport();
      const results = Object.keys(FORM_RESULTS) as WriteFormResult[];
      const forms = [...results.map((result) => ({ endpoint: "/api/net/lock-freq", form: "mask", result, code: null })), { endpoint: "/api/net/lock-freq", form: "restore", result: "applied" as const, code: null }];
      const writes: DeviceReport["writes"] = [{ atIso: report.generatedAtIso, action: "lock_band", feature: "bandLock", model: "H165-383", endpoints: ["/api/net/lock-freq"], outcome: "applied", code: null, readback: "match", reason: null, forms }];
      fs.writeFileSync(file, JSON.stringify({ ...report, writes }));
      const { zh } = await retest(file);
      for (const label of [...Object.values(FORM_RESULTS), "写回原设置"]) assert.ok(zh.includes(`"${label}"`), label);
    });
  });
});

describe("the issue 71 prompts", () => {
  it("name only tools, sections and arguments FengSui has, the same in both languages", () => {
    const tools = new Map(Object.values(MCP_TOOLS).flat().map((op) => {
      const { name, inputSchema } = toolDefinition(op);
      return [name, inputSchema.properties as Record<string, { enum?: readonly string[] }>];
    }));
    const facts = (["zh", "en"] as const).map((lang) => {
      const text = fs.readFileSync(`issue-tests/71/prompt.${lang}.md`, "utf8");
      const named = [...new Set(text.match(/\b(?:get|set|list|lock|unlock)_[a-z0-9_]+/g))].toSorted();
      for (const name of named) assert.ok(tools.has(name), `${lang}: ${name}`);
      return { text, named };
    });
    assert.deepEqual(facts[0]?.named, facts[1]?.named);
    const takes = (tool: string, ...args: string[]) => {
      for (const arg of args) {
        assert.ok(tools.get(tool)?.[arg], `${tool} takes ${arg}`);
        for (const { text } of facts) assert.ok(text.includes(arg), arg);
      }
    };
    for (const fact of ["DEVICE_NOT_IDENTIFIED", "hidden=true", "nameReplaced=true", "storage=local", "1-65535", "Cannot read the complete", "whyUnavailable", "writeDetails", "readTimes",
      "exportedBy", "lockAndModeWrites", "formThatTook", "wifi7Writes", "rollbacks", "answerStructure", "identifiersMasked"]) {
      for (const { text } of facts) assert.ok(text.includes(fact), fact);
    }
    takes("get_lan_settings", "section");
    for (const section of ["dhcp", "upnpMappings", "routerLog"]) assert.ok(tools.get("get_lan_settings")?.section?.enum?.includes(section), section);
    takes("set_dhcp_reservation", "expectedIp", "currentIp", "ipAddress", "revision");
    takes("set_device_firewall_access", "expectedMode");
    takes("set_device_internet_access", "expectedMode");
    takes("set_network_mode", "mode", "fiveGMode");
    for (const tool of ["get_cellular_settings", "get_access_control", "get_router_settings"]) takes(tool, "refresh");
    takes("lock_band", "nrBands");
    takes("lock_cell", "rat", "band", "arfcn", "pci");
    takes("set_wifi_and_antenna", "mloEnable", "dbhoEnable", "antennaMode");
    takes("set_security_switches", "dmzEnabled", "dmzIpAddress", "firewallMainSwitch");
    takes("set_domain_filter", "revision", "mode", "rules");
  });
});
