import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { DEVICE_FEATURES, FEATURES } from "../src/features.ts";

const exec = promisify(execFile);
const tools = [
  { command: process.execPath, args: ["--experimental-strip-types", "issue-tests/71/retest-h165.ts"] },
  { command: "python3", args: ["issue-tests/71/retest-h165.py"] },
];
async function outputs(args: string[], token?: string): Promise<string[]> {
  const values = await Promise.all(tools.map(async tool => {
    const { stdout } = await exec(tool.command, [...tool.args, ...args], { env: { ...process.env, FENGSUI_TEST_TOKEN: token ?? "" } });
    return stdout;
  }));
  assert.deepEqual(JSON.parse(values[0] ?? ""), JSON.parse(values[1] ?? ""));
  return values;
}

describe("the standalone Python and Node tools for issue 71", () => {
  it("agrees on the baseline boundaries and ignores writes without an unambiguous date (#71)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "h165-dates-"));
    try {
      const fixture = { identity: { model: "H165-383", softwareVersion: "test" }, checks: [], writes: [] };
      const before = join(dir, "before.json"), after = join(dir, "after.json");
      await writeFile(before, JSON.stringify({ ...fixture, generatedAtIso: "2026-02-28T10:00:00Z" }));
      const write = { model: "H165-383", feature: "networkMode", action: "set_network_mode", outcome: "applied", readback: "match" };
      await writeFile(after, JSON.stringify({ ...fixture, generatedAtIso: "2026-03-03T11:00:00Z", writes: [
        { ...write, atIso: "2026-02-28T11:00:00+01:00" }, { ...write, atIso: "2026-03-01T10:30:00" },
        { ...write, atIso: "2026-02-28T10:00:00.000001Z", readback: "unknown" }, { ...write, atIso: "2026-02-28T10:01:00.12Z" },
        { ...write, atIso: "2026-03-01T11:30:00+00:60" }, { ...write, atIso: "2026-03-01T11:30:00+24:00" },
        { ...write, atIso: "2026-02-30T10:30:00Z" }, { ...write, atIso: "2026-03-03T12:00:00+01:00", readback: "mismatch" },
      ] }));
      const [out] = await outputs([after, before]);
      assert.deepEqual((JSON.parse(out ?? "") as { writeSequence: object }).writeSequence, { networkMode: ["match", "mismatch"] });
      await writeFile(before, JSON.stringify({ ...fixture, generatedAtIso: "2026-02-28T10:00:00" }));
      for (const tool of tools) await assert.rejects(exec(tool.command, [...tool.args, after, before]));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("agree on all device checks and fresh writes, in either language", async () => {
    const dir = await mkdtemp(join(tmpdir(), "h165-reports-"));
    try {
      const fixture = { identity: {model:"H165-383", softwareVersion:"test"}, fengsuiVersion:"1.11.1",
        checks: DEVICE_FEATURES.map(feature => ({feature,access:FEATURES[feature].access,result:"works"})), writes: [] };
      const before = join(dir, "before.json"), after = join(dir, "after.json");
      await writeFile(before, JSON.stringify({...fixture, generatedAtIso:"2026-01-01T10:00:00Z"}));
      await writeFile(after, JSON.stringify({...fixture, generatedAtIso:"2026-01-01T10:30:00Z", writes: [
        { atIso:"2026-01-01T10:10:00Z",model:"H165-383",action:"set_network_mode",feature:"networkMode",outcome:"applied",readback:"mismatch" },
        { atIso:"2026-01-01T10:15:00Z",model:"H165-383",action:"set_network_mode",feature:"networkMode",outcome:"applied",readback:"match" },
      ]}));
      for (const language of ["en", "zh"]) {
        const [out] = await outputs(["--lang", language, after, before]);
        assert.ok(out?.includes(language === "zh" ? "回读不一致" : "mismatch"));
      }
    } finally { await rm(dir, {recursive:true,force:true}); }
  });
  it("reports the SMS outcome without asking for the number or confusing acceptance with confirmation", async () => {
    const dir = await mkdtemp(join(tmpdir(),"h165-sms-"));
    try {
      const file = join(dir,"report.json");
      for (const [outcome, readback, reason, expected] of [
        ["applied", "unknown", "send_unconfirmed", "submitted, recipient unconfirmed"],
        ["applied", "mismatch", "send_failed", "router reported send failure"],
        ["applied", "match", null, "router confirmed the send"],
        ["failed", "match", null, "send operation failed"],
        [undefined, "match", null, "no confirmed result"],
        [undefined, "accepted", "send_unconfirmed", "no confirmed result"],
      ]) {
        const fixture = { identity:{model:"H165-383",softwareVersion:"test"}, generatedAtIso:"2026-01-01T10:30:00Z",
          fengsuiVersion:"1.11.1", checks:[], writes:[{model:"H165-383",atIso:"2026-01-01T10:05:00Z",action:"sms_send",
            feature:"smsWrite",outcome,readback,reason}] };
        await writeFile(file,JSON.stringify(fixture));
        const [out] = await outputs([file]);
        assert.equal((JSON.parse(out ?? "{}") as {smsSendStatus?:string}).smsSendStatus,expected);
      }
    } finally { await rm(dir,{recursive:true,force:true}); }
  });
  it("show which newer writes the router offers, their read-backs, and how lock-freq names its bands, never the bands (#71)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "h165-round-"));
    try {
      const file = join(dir, "report.json");
      const lockFreq = (lte: string, nr: string) => ({ path: "/api/net/lock-freq", state: "supported", code: null, format: "xml", truncated: false,
        fields: [{ tag: "lte_info.lock_mode", shape: "int", count: 1 }, { tag: "lte_info.all_bands", shape: lte, count: 1 }, { tag: "nr_info.all_bands", shape: nr, count: 1 }] });
      const base = { identity: { model: "H165-383", softwareVersion: "test" }, generatedAtIso: "2026-01-01T10:30:00Z", fengsuiVersion: "1.11.6", checks: [],
        access: { writes: "experimental", features: { bandLock: "verified", cellLock: "enabled", securitySwitches: "disabled", wifi: "unsupported", antenna: "enabled", accessControl: "private-data", networkMode: "verified", apn: "not_implemented" } },
        writes: [
          { model: "H165-383", atIso: "2026-01-01T10:05:00Z", action: "lock_cell", feature: "cellLock", outcome: "applied", readback: "match" },
          { model: "H165-383", atIso: "2026-01-01T10:06:00Z", action: "unlock_rf_locks", feature: "bandLock", outcome: "applied", readback: "match" },
          { model: "H165-383", atIso: "2026-01-01T10:07:00Z", action: "set_antenna_mode", feature: "antenna", outcome: "applied", readback: "mismatch" },
        ] };
      for (const [lte, nr, expected] of [
        ["empty", "text(5)", { "4G": "no lock to read", "5G": "list or prefixed mask" }],
        ["text(3)", "text(3)|hex(5)", { "4G": "list or prefixed mask", "5G": "list or prefixed mask" }],
        ["hex(19)", "empty|int", { "4G": "hex mask", "5G": "digits only: a mask if two bands were locked" }],
      ] as const) {
        await writeFile(file, JSON.stringify({ ...base, endpoints: [lockFreq(lte, nr)] }));
        const [out] = await outputs([file]);
        const result = JSON.parse(out ?? "{}") as { lockFreqAllBands: unknown; writeAccess: unknown; actions: Record<string, string> };
        assert.deepEqual(result.lockFreqAllBands, expected);
        assert.deepEqual(result.writeAccess, { bandLock: "verified", cellLock: "enabled", securitySwitches: "disabled", wifi: "unsupported", antenna: "enabled", accessControl: "not reported", networkMode: "verified",
          firewallMacFilter: "not reported", deviceNickname: "not reported", dhcpReservation: "not reported", ipFilter: "not reported", domainFilter: "not reported", portForward: "not reported", sipAlg: "not reported" });
        assert.deepEqual([result.actions.lock_cell, result.actions.unlock_rf_locks, result.actions.set_antenna_mode, result.actions.set_wifi7_mlo], ["match", "match", "mismatch", "not tested in this interval"]);
        assert.doesNotMatch(out ?? "", /private-data/);
      }
      await writeFile(file, JSON.stringify({ ...base, endpoints: [] }));
      const [zh] = await outputs(["--lang", "zh", file]);
      assert.match(zh ?? "", /锁频的频段写法/); assert.match(zh ?? "", /"5G": "未报告"/); assert.match(zh ?? "", /"切换天线": "回读不一致"/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("reports all added LAN actions and separates a final match from the entire retest interval", async () => {
    const dir = await mkdtemp(join(tmpdir(), "h165-lan-"));
    try {
      const fixture = { identity: { model: "H165-383", softwareVersion: "test" }, checks: [], writes: [] };
      const before = join(dir, "before.json"), after = join(dir, "after.json");
      const extra = ["firewallMacFilter", "deviceNickname", "dhcpReservation", "ipFilter", "domainFilter", "portForward", "sipAlg"] as const;
      const access = { features: Object.fromEntries(extra.map(feature => [feature, "enabled"])) };
      const entry = (feature: typeof extra[number], n: number, readback: string) => ({
        atIso: `2026-01-01T10:0${n}:00Z`, feature, action: FEATURES[feature].actions[0], model: "H165-383", outcome: "applied", readback, name: "private-name",
      });
      const writes: unknown[] = extra.flatMap(feature => [entry(feature, 3, "match"), entry(feature, 2, feature === "ipFilter" ? "mismatch" : "match")]);
      writes.push({ ...entry("domainFilter", 1, "match"), outcome: "failed" },
        entry("portForward", 1, "private-value"), entry("deviceNickname", 0, "mismatch"),
        { ...entry("sipAlg", 1, "mismatch"), model: "other" }, { ...entry("sipAlg", 2, "unknown"), action: "private-action", feature: "private-value" });
      await writeFile(before, JSON.stringify({ ...fixture, generatedAtIso: "2026-01-01T10:00:00Z" }));
      const save = async (rows: unknown[]) => writeFile(after, JSON.stringify({ ...fixture, access, generatedAtIso: "2026-01-01T10:10:00Z", writes: rows }));
      await save(writes);
      const [out] = await outputs([after, before]);
      const summary = JSON.parse(out ?? "{}") as { writeAccess: Record<string, string>; actions: Record<string, string>; routerReview: Record<string, string> };
      for (const feature of extra) {
        assert.equal(summary.writeAccess[feature], "enabled");
        assert.equal(summary.actions[FEATURES[feature].actions[0]], "match");
        assert.equal(summary.routerReview[feature], ["ipFilter", "domainFilter", "portForward"].includes(feature)
          ? "inspect all results" : "multiple matches, check restoration manually");
      }
      assert.doesNotMatch(out ?? "", /private-/);
      const [zh] = await outputs(["--lang", "zh", after, before]);
      assert.match(zh ?? "", /手动核对是否已恢复/);
      assert.match(zh ?? "", /请逐条核对/);
      assert.doesNotMatch(zh ?? "", /private-|set_device_nickname|set_sip_alg|set_firewall_mac_filter/);
      const [noBaseline] = await outputs([after]);
      assert.match(noBaseline ?? "", /baseline needed/);
      await save([entry("sipAlg", 2, "match")]);
      const [single] = await outputs([after, before]);
      assert.match(single ?? "", /"sipAlg":\s*"one matching readback"/);
      assert.match(single ?? "", /"deviceNickname":\s*"no router write in report"/);
      await save(Array.from({ length: 20 }, () => entry("ipFilter", 3, "match")));
      const [full] = await outputs([after, before]);
      assert.match(full ?? "", /history may be incomplete/);
      await save([...Array.from({ length: 19 }, () => entry("ipFilter", 3, "match")),
        { ...entry("ipFilter", 2, "match"), atIso: "missing-zone" }]);
      const [incomplete] = await outputs([after, before]);
      assert.match(incomplete ?? "", /"deviceNickname":\s*"history may be incomplete"/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  const LOCK_TRY = { model: "H165-383", outcome: "applied", code: null, reason: null, endpoints: ["/api/net/lock-freq"] };
  const TRIED = { fengsuiVersion: "1.11.6", identity: { model: "H165-383", softwareVersion: "test" }, generatedAtIso: "2026-01-01T10:30:00Z", checks: [] };

  it("list the written forms each lock and mode change tried, the Wi-Fi 7 writes and any rollback, in time order (#71)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "h165-forms-"));
    try {
      const file = join(dir, "report.json");
      const tried = (form: string, result: string, code: string | null = null) => ({ endpoint: "/api/net/lock-freq", form, result, code });
      await writeFile(file, JSON.stringify({ ...TRIED, answers: [], writes: [
        { ...LOCK_TRY, atIso: "2026-01-01T10:09:00Z", action: "auto_unlock_rf_locks", feature: "bandLock", readback: "match" },
        { ...LOCK_TRY, atIso: "2026-01-01T10:01:00Z", action: "lock_band", feature: "bandLock", readback: "match", forms: [tried("mask", "refused", "-1"), tried("decimal", "applied")] },
        { ...LOCK_TRY, atIso: "2026-01-01T10:02:00Z", action: "unlock_rf_locks", feature: "bandLock", readback: "match" },
        { ...LOCK_TRY, atIso: "2026-01-01T10:03:00Z", action: "lock_cell", feature: "cellLock", readback: "mismatch", reason: "differs",
          forms: [tried("mask", "no_effect"), tried("decimal", "differs"), tried("decimal-both", "refused", "100006"), tried("restore", "applied")] },
        { ...LOCK_TRY, atIso: "2026-01-01T10:04:00Z", action: "lock_cell", feature: "cellLock", readback: "match", forms: [tried("mask", "refused"), tried("decimal", "unknown")] },
        { ...LOCK_TRY, atIso: "2026-01-01T10:05:00Z", action: "set_network_mode", feature: "networkMode", readback: "match" },
        { ...LOCK_TRY, atIso: "2026-01-01T10:06:00Z", action: "set_wifi7_mlo", feature: "wifi", readback: "match" },
        { ...LOCK_TRY, atIso: "2026-01-01T10:07:00Z", action: "set_wifi7_mlo", feature: "wifi", readback: "mismatch", reason: "differs" },
      ] }));
      const [out] = await outputs([file]);
      const result = JSON.parse(out ?? "{}") as Record<string, unknown>;
      const single = "one form sent, or recorded before the upgrade";
      assert.deepEqual(result.lockAndModeWrites, [
        { action: "lock_band", result: "match", formThatTook: "decimal", forms: [{ form: "mask", result: "refused", code: "-1" }, { form: "decimal", result: "applied" }] },
        { action: "unlock_rf_locks", result: "match", forms: single },
        { action: "lock_cell", result: "mismatch", reason: "differs", formThatTook: "no form took",
          forms: [{ form: "mask", result: "no_effect" }, { form: "decimal", result: "differs" }, { form: "decimal-both", result: "refused", code: "100006" }, { form: "restore", result: "applied" }] },
        { action: "lock_cell", result: "match", formThatTook: "cannot tell which form took", forms: [{ form: "mask", result: "refused" }, { form: "decimal", result: "unknown" }] },
        { action: "set_network_mode", result: "match", forms: single },
      ]);
      assert.deepEqual(result.wifi7Writes, [{ result: "match" }, { result: "mismatch", reason: "differs" }]);
      assert.equal(result.wifi7Note, "the report does not say which switch, go by your notes");
      assert.deepEqual(result.rollbacks, [{ action: "auto_unlock_rf_locks", result: "match", forms: single }]);
      assert.doesNotMatch(out ?? "", /lock-freq/, "no endpoint");
      const [zh] = await outputs(["--lang", "zh", file]);
      for (const label of ["锁定和制式的写入（按时间排序）", "生效的写法", "被拒", "没生效", "写回原设置", "哪种写法都没生效", "自动撤销锁定", "Wi-Fi 7 的写入（按时间排序）"]) assert.ok(zh?.includes(`"${label}`), label);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("say which reads the answer structure covers, and that a report from an older version has neither it nor the forms (#71)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "h165-answers-"));
    try {
      const file = join(dir, "report.json");
      const lock = { ...LOCK_TRY, atIso: "2026-01-01T10:01:00Z", action: "lock_band", feature: "bandLock", outcome: "failed", code: "-1", readback: "none" };
      const read = async (part: object): Promise<Record<string, unknown>> => {
        await writeFile(file, JSON.stringify({ ...TRIED, writes: [], ...part }));
        return JSON.parse((await outputs([file]))[0] ?? "{}") as Record<string, unknown>;
      };
      const old = await read({ writes: [lock] });
      assert.equal(old.exportedBy, "an older version, this report has no written forms and no answer structure");
      assert.deepEqual(old.lockAndModeWrites, [{ action: "lock_band", result: "failed", code: "-1", forms: "not in a report from an older version" }]);
      assert.equal(old.answerStructure, "not in a report from an older version");
      assert.equal(old.rollbacks, "none recorded in this interval");
      assert.equal(old.wifi7Writes, "none recorded in this interval");
      assert.equal(old.wifi7Note, undefined);
      const [zh] = await outputs(["--lang", "zh", file]);
      assert.match(zh ?? "", /这份报告是旧版本导出的，没有试过的写法，也没有应答结构/);

      const empty = await read({ answers: [] });
      assert.equal(empty.exportedBy, "a version with written forms and answer structure");
      assert.equal(empty.answerStructure, "the section is there, nothing read yet");

      const fields = (...shapes: string[]) => shapes.map((shape, i) => ({ tag: `lte_info.field${i}`, shape, count: 1 }));
      const clean = [
        { request: "/api/net/lock-freq", format: "xml", truncated: false, fields: fields("empty", "int(-2)", "decimal(-3.1)+unit", "text(5)|hex(4)|mac", "int(3),empty;text(2)", "int(1),…", "private", "0x(8)", "list(3)") },
        { request: "/api/device/signal", format: "xml", truncated: false, fields: [] },
        { request: "/api/later/read", format: "xml", truncated: false, fields: fields("bool") },
      ];
      assert.deepEqual((await read({ answers: clean })).answerStructure, {
        fieldsPerRead: { "/api/net/lock-freq": 9, "/api/device/signal": 0 }, otherReads: 1, content: "names and shapes only",
      });
      const odd = [
        { ...clean[0], fields: fields("198.51.100.42") }, { ...clean[0], fields: [{ tag: "a", shape: "int(1)", count: 1, value: "7" }] },
        { ...clean[0], fields: [{ tag: "192.0.2.1", shape: "ipv4", count: 1 }] }, { ...clean[0], fields: [{ tag: "unit_860000000000000", shape: "empty", count: 1 }] },
        { ...clean[0], request: "/api/x?name=phone" }, { ...clean[0], note: "phone" }, "phone",
      ];
      for (const item of odd) {
        const { answerStructure } = await read({ answers: [item] });
        assert.equal((answerStructure as { content: string }).content, "something else is in it, read it before sharing", JSON.stringify(item));
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("let no value of a report into the output, whatever field it stands in (#71)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "h165-leak-"));
    try {
      const file = join(dir, "report.json"), before = join(dir, "before.json");
      const secrets = ["02:00:5E:10:00:01", "192.168.8.30", "198.51.100.42", "2001:db8::42", "860000000000000", "272010000000000", "+353830000011", "134217758",
        "650000", "211", "Kitchen-Phone", "home-wifi", "correct horse", "fst_0123456789", "MCI-10001"];
      for (const secret of secrets) {
        // Four to eight digits is what an error code looks like, and one is shown
        const code = /^\d{4,8}$/.test(secret) ? null : secret;
        const lock = { ...LOCK_TRY, atIso: "2026-01-01T10:01:00Z", action: "lock_cell", feature: "cellLock", readback: secret, reason: secret, code, note: secret,
          forms: [{ endpoint: secret, form: secret, result: secret, code, value: secret }, { form: "mask", result: "refused", code: `-1 ${secret}` }, secret] };
        const report = { ...TRIED, deviceName: secret, writes: [lock, { ...lock, action: secret, feature: secret }, { ...lock, action: "auto_restore_apn" }, { ...lock, action: "set_wifi7_mlo", feature: "wifi" }, { ...lock, forms: secret }, { ...lock, forms: { [secret]: secret } }],
          answers: [{ request: secret, format: secret, truncated: secret, fields: [{ tag: secret, shape: secret, count: secret, value: secret }, secret] }, { request: "/api/net/lock-freq", fields: secret }, secret],
          access: { features: { [secret]: secret, bandLock: secret }, writeReasons: { bandLock: secret }, readAtIso: { telemetry: secret } }, checks: [{ feature: secret, result: secret }],
          endpoints: [{ path: "/api/net/lock-freq", fields: [{ tag: "lte_info.all_bands", shape: secret, value: secret }] }] };
        await writeFile(file, JSON.stringify(report));
        await writeFile(before, JSON.stringify({ ...TRIED, writes: [], generatedAtIso: "2026-01-01T09:00:00Z" }));
        for (const language of ["en", "zh"]) {
          for (const out of await outputs(["--lang", language, file, before])) assert.ok(!out.includes(secret), `${language}: ${secret}`);
        }
        await writeFile(file, JSON.stringify({ ...report, answers: secret }));
        for (const out of await outputs([file])) assert.ok(!out.includes(secret), secret);
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("make only the four authenticated reads and disclose no raw radio or SMS data", async () => {
    const paths: string[] = [];
    let age = 0;
    const server = createServer((req, res) => {
      paths.push(req.url ?? "");
      if (req.method !== "GET" || req.headers.authorization !== "Bearer fixture") { res.writeHead(401).end(); return; }
      const payloads: Record<string, unknown> = {
        "/api/telemetry": { telemetry:{ capturedAtMs:Date.now(),device:{deviceName:"H165-383"},status:{sim:{state:"ready",pinAttemptsLeft:2,pukAttemptsLeft:9}},rf:{nrArfcnRaw:"650000",caCarriers:[{rat:"NR",arfcn:650000}]}}},
        "/api/cellular": {cellular:{capturedAtMs:Date.now()-age,networkMode:{current:"auto",options:["auto","lte","private-data"],fiveGMode:{current:"sa",options:["sa","nsa","sa_nsa"]}},
          dataLimit:{enabled:true,bytes:12884901888,alertPercent:75}, dataRoaming:false}},
        "/api/device/profile": { profile:{identity:{model:"H165-383"},capabilities:{features:{ussd:{state:"unsupported"}}}}},
      };
      if (req.url === "/api/sms/status") { res.writeHead(403).end(); return; }
      res.setHeader("Content-Type","application/json"); res.end(JSON.stringify(payloads[req.url ?? ""]));
    });
    await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
    try {
      const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      const [out] = await outputs(["--lang","zh","--live",url], "fixture");
      assert.match(out ?? "", /与 NR 载波一致/); assert.doesNotMatch(out ?? "", /650000|12884901888|fixture|private-data/);
      assert.match(out ?? "", /月流量上限读数/);
      assert.match(out ?? "", /数据漫游开关/);
      assert.match(out ?? "", /蜂窝设置缓存/);
      assert.match(out ?? "", /"5G 模式": "仅 SA（独立组网）"/); assert.match(out ?? "", /"切回自动时的 5G 模式": "未报告"/);
      assert.equal(paths.length,8); assert.equal(new Set(paths).size,4);
      age = 600_000;
      const [old] = await outputs(["--live",url], "fixture");
      assert.match(old ?? "", /"cellularCache":\s*"stale"/);
      assert.doesNotMatch(old ?? "", /"auto"|"lte"|12884901888|"sa"/);
    } finally { await new Promise<void>((resolve,reject) => server.close(err => err ? reject(err) : resolve())); }
  });
  it("summarize the same HAR fields offline, without exposing identifiers, headers, hosts or unknown field names", async () => {
    const dir = await mkdtemp(join(tmpdir(),"h165-har-"));
    try {
      const sample = join(dir,"one.har");
      const entry = (path: string, text: string) => ({request:{url:"https://router.example.com"+path+"?private=hidden",method:"POST",
        headers:[{name:"Authorization",value:"private-data"}],postData:{text}}});
      await writeFile(sample,JSON.stringify({log:{entries:[
        entry("/api/net/net-mode","<request><NetworkMode>03</NetworkMode><LTEBand>private-data</LTEBand><PrivateName>hidden</PrivateName></request>"),
        entry("/api/dialup/dial",'{"Action":1}'),entry("/api/user/login","private-data"),entry("/api/sms/sms-list","private-data"),
        ...["0x5", "0X5"].map(mask => entry("/api/net/lock-freq", `<request><nr_info><all_bands>${mask}</all_bands></nr_info></request>`)),
        entry("/api/net/lock-freq","<request><nr_info><lock_mode>3</lock_mode><freq_infos><freq_info><band>41</band></freq_info></freq_infos><all_bands>41,78</all_bands></nr_info></request>"),
        entry("/api/net/lock-freq","<request><lte_info><lock_mode>0</lock_mode><all_bands></all_bands></lte_info><nr_info><all_bands>8000000000010000</all_bands></nr_info></request>"),
      ]}}));
      for(const lang of ["en","zh"]){
        const [out] = await outputs(["--lang",lang,"--har",sample]);
        assert.match(out ?? "", /NetworkMode=03/); assert.match(out ?? "", /Action=1/);
        // How all_bands names the bands, never the bands
        assert.match(out ?? "", /all_bands=list/); assert.match(out ?? "", /all_bands=empty/); assert.match(out ?? "", /all_bands=digits/); assert.match(out ?? "", /lock_mode=3/);
        assert.equal(out?.match(/all_bands=mask/g)?.length, 2);
        assert.doesNotMatch(out ?? "", /41,78|8000000000010000|0[xX]5/);
        assert.doesNotMatch(out ?? "", /private-data|hidden|PrivateName|example.com|login|sms-list/);
      }
    } finally { await rm(dir,{recursive:true,force:true}); }
  });

  it("show how a lock made on the router's own page is built and answered, by element names and shapes only (#71)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "h165-lock-"));
    try {
      const sample = join(dir, "lock.har");
      const call = (method: string, path: string, body: string | undefined, answer: object | undefined) => ({
        request: { url: "https://router.example.com" + path, method, headers: [{ name: "Cookie", value: "private-data" }], ...(body === undefined ? {} : { postData: { text: body } }) },
        ...(answer === undefined ? {} : { response: { content: answer } }),
      });
      const unlocked = "<response><lte_info><lock_mode>0</lock_mode><freq_infos/><all_bands></all_bands></lte_info><nr_info><lock_mode>0</lock_mode><freq_infos></freq_infos><all_bands></all_bands></nr_info></response>";
      const locked = "<response><lte_info><lock_mode>0</lock_mode><freq_infos/><all_bands></all_bands></lte_info><nr_info><lock_mode>3</lock_mode>"
        + "<freq_infos><freq_info><band>41</band></freq_info><freq_info><band>78</band></freq_info></freq_infos><all_bands>41,78</all_bands></nr_info></response>";
      await writeFile(sample, JSON.stringify({ log: { entries: [
        call("GET", "/api/net/lock-freq", undefined, { text: unlocked }),
        call("GET", "/api/net/lock-freq", undefined, { text: unlocked }),
        // A page that sends one side only, with an element FengSui does not send
        call("POST", "/api/net/lock-freq", "<?xml version=\"1.0\" encoding=\"UTF-8\"?><request><nr_info><lock_mode>3</lock_mode><band_scope>private-data</band_scope>"
          + "<freq_infos><freq_info><band>41</band><scs>private-data</scs></freq_info><freq_info><band>78</band></freq_info></freq_infos><all_bands>41,78</all_bands></nr_info></request>",
          { text: "<response>OK</response>" }),
        call("GET", "/api/net/lock-freq", undefined, { text: Buffer.from(locked).toString("base64"), encoding: "base64" }),
        // A cell lock the router refuses, and digits that are a mask for sure
        call("POST", "/api/net/lock-freq", "<request><lte_info><lock_mode>2</lock_mode><freq_infos><freq_info><band>3</band><freq>1850</freq><pci>211</pci></freq_info></freq_infos><all_bands>4</all_bands></lte_info>"
          + "<nr_info><lock_mode>0</lock_mode><freq_infos></freq_infos><all_bands>20000000000000000000</all_bands></nr_info></request>",
          { text: "<error><code>-1</code><message></message></error>" }),
        call("GET", "/api/net/lock-freq", undefined, { text: "<error><code>100003</code><message></message></error>" }),
        // Not a lock at all, a body that does not nest, an answer nobody recorded
        call("POST", "/api/net/net-mode", "<request><NetworkMode>00</NetworkMode></request>", undefined),
        call("POST", "/api/net/lock-freq", "<request><nr_info><lock_mode>3</nr_info></request>", { text: "private-data" }),
        call("GET", "/api/net/net-mode", undefined, { text: "<response><NetworkMode>00</NetworkMode></response>" }),
      ] } }));
      const [out] = await outputs(["--har", sample]);
      const side = (lock_mode: string, all_bands: string, entries: number, entryElements: string[], elements = ["lock_mode", "freq_infos", "all_bands"]) => ({ elements, lock_mode, all_bands, entries, entryElements });
      assert.deepEqual((JSON.parse(out ?? "") as { har: unknown }).har, [
        { path: "/api/net/lock-freq", read: true, answer: "answered", lockFreq: { sides: ["lte_info", "nr_info"], lte_info: side("0", "blank", 0, []), nr_info: side("0", "blank", 0, []), otherElements: [] } },
        { path: "/api/net/lock-freq", fields: ["all_bands=list", "band", "lock_mode=3", "nr_info"], answer: "ok",
          lockFreq: { sides: ["nr_info"], nr_info: side("3", "list", 2, ["band", "scs"], ["lock_mode", "band_scope", "freq_infos", "all_bands"]), otherElements: ["band_scope", "scs"] } },
        { path: "/api/net/lock-freq", read: true, answer: "answered", lockFreq: { sides: ["lte_info", "nr_info"], lte_info: side("0", "blank", 0, []), nr_info: side("3", "list", 2, ["band"]), otherElements: [] } },
        { path: "/api/net/lock-freq", fields: ["all_bands=digits", "band", "freq", "lock_mode=0", "lock_mode=2", "lte_info", "nr_info", "pci"], answer: "error", code: "-1",
          lockFreq: { sides: ["lte_info", "nr_info"], lte_info: side("2", "short digits", 1, ["band", "freq", "pci"]), nr_info: side("0", "long digits", 0, []), otherElements: [] } },
        { path: "/api/net/lock-freq", read: true, answer: "error", code: "100003" },
        { path: "/api/net/net-mode", fields: ["NetworkMode=00"], answer: "not recorded" },
        { path: "/api/net/lock-freq", fields: ["lock_mode=3", "nr_info"], answer: "not recorded" },
      ]);
      assert.doesNotMatch(out ?? "", /private-data|example\.com|41|78|1850|211|2000/);
      const [zh] = await outputs(["--lang", "zh", "--har", sample]);
      assert.match(zh ?? "", /锁定请求的结构/); assert.match(zh ?? "", /逗号分隔的列表/); assert.match(zh ?? "", /烽燧不认识的字段名/); assert.match(zh ?? "", /"错误码": "-1"/);
      assert.doesNotMatch(zh ?? "", /private-data|暂无缓存|无卡/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  /** A HAR of these calls to the router's own pages, summarized by both tools (which must agree). */
  async function harOf(entries: ReadonlyArray<{ method: string; body?: string; answer?: object; url?: string }>, language: "en" | "zh" = "en"): Promise<{ text: string; har: Array<Record<string, unknown>> }> {
    const dir = await mkdtemp(join(tmpdir(), "h165-har-"));
    try {
      const file = join(dir, "sample.har");
      await writeFile(file, JSON.stringify({ log: { entries: entries.map(({ method, body, answer, url }) => ({
        request: { url: url ?? "https://router.example.com/api/net/lock-freq", method, ...(body === undefined ? {} : { postData: { text: body } }) },
        ...(answer === undefined ? {} : { response: { content: answer } }),
      })) } }));
      const [out = ""] = await outputs(["--lang", language, "--har", file]);
      const data = JSON.parse(out) as Record<string, Array<Record<string, unknown>>>;
      return { text: out, har: data["har"] ?? data["HAR 摘要"] ?? [] };
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  const NR_LOCK = "<nr_info><lock_mode>3</lock_mode><freq_infos><freq_info><band>78</band></freq_info></freq_infos><all_bands>78</all_bands></nr_info>";

  it("show a read made after a lock even when nothing changed (#71)", async () => {
    const same = { method: "GET", answer: { text: "<response>" + NR_LOCK + "</response>" } };
    const lock = (text: string) => ({ method: "POST", body: "<request>" + NR_LOCK + "</request>", answer: { text } });
    const { har } = await harOf([same, same, lock("<error><code>-1</code><message></message></error>"), same, same, lock("<response>OK</response>"), same]);
    assert.deepEqual(har.map(item => [item["read"] === true ? "read" : "write", item["answer"]]),
      [["read", "answered"], ["write", "error"], ["read", "answered"], ["write", "ok"], ["read", "answered"]]);
  });

  it("clean the element names of a lock in all three lists: no digits, no other characters (#71)", async () => {
    const body = "<request><m02005E100001/><nr_info><lock_mode>3</lock_mode><n78_650000>1</n78_650000><pci_211-x>1</pci_211-x>"
      + "<freq_infos><freq_info><band>78</band><arfcn650000>1</arfcn650000><pci-211>1</pci-211></freq_info></freq_infos></nr_info></request>";
    const { har, text } = await harOf([{ method: "POST", body, answer: { text: "<response>OK</response>" } }]);
    assert.deepEqual(har[0]?.["lockFreq"], {
      sides: ["nr_info"],
      nr_info: { elements: ["lock_mode", "n#_#", "?", "freq_infos"], lock_mode: "3", all_bands: "missing", entries: 1, entryElements: ["band", "arfcn#", "?"] },
      otherElements: ["m#E#", "n#_#", "?", "arfcn#"],
    });
    assert.doesNotMatch(text, /650000|211|02005|100001|78/);
  });

  it("leave the element names as the router wrote them in the Chinese output (#71)", async () => {
    const body = "<request><nr_info><enabled>1</enabled><list>1</list><freq_infos><freq_info><read>1</read></freq_info></freq_infos></nr_info></request>";
    const { har } = await harOf([{ method: "POST", body, answer: { text: "<response>OK</response>" } }], "zh");
    assert.deepEqual(har[0]?.["锁定请求的结构"], {
      "带了哪几边（按顺序）": ["nr_info"],
      nr_info: { "这一边的字段（按顺序）": ["enabled", "list", "freq_infos"], lock_mode: "没有这个字段", all_bands: "没有这个字段", "锁了几项": 1, "每一项里的字段": ["read"] },
      "烽燧不认识的字段名": ["enabled", "list", "read"],
    });
  });

  it("read bodies and answers that start with a byte order mark, and skip an address that is none (#71)", async () => {
    const answer = "\ufeff<response>" + NR_LOCK + "</response>";
    const { har } = await harOf([
      { method: "GET", url: "http://[bad/", answer: { text: "" } },
      { method: "POST", body: "\ufeff<request>" + NR_LOCK + "</request>", answer: { text: "\ufeff<response>OK</response>" } },
      { method: "GET", answer: { text: Buffer.from(answer).toString("base64"), encoding: "base64" } },
      { method: "POST", url: "http://[bad/", body: "<request/>" },
      { method: "GET", answer: { text: answer.replace("<lock_mode>3", "<lock_mode>0") } },
    ]);
    assert.deepEqual(har.map(item => [item["answer"], (item["lockFreq"] as { nr_info: { lock_mode: string } }).nr_info.lock_mode]), [["ok", "3"], ["answered", "3"], ["answered", "0"]]);
    assert.deepEqual(har[0]?.["fields"], ["all_bands=digits", "band", "lock_mode=3", "nr_info"]);
  });
});
