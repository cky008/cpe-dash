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
});
