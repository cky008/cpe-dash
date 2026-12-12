import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { DEVICE_FEATURES, FEATURES } from "../src/features.ts";

const run = promisify(execFile);
const tool = "issue-tests/45/retest-mc8512.py";

describe("MC8512 owner retest", () => {
  it("uses only this interval's writes for checks when a baseline is supplied (#45)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mc8512-interval-"));
    try {
      const fixture = { identity: { model: "MC8512", softwareVersion: "B04" }, fengsuiVersion: "1.9.6",
        checks: DEVICE_FEATURES.map(feature => ({ feature, result: "works" })), writes: [] };
      const before = join(dir, "before.json"), after = join(dir, "after.json");
      await writeFile(before, JSON.stringify({ ...fixture, generatedAtIso: "2026-01-01T10:00:00Z" }));
      const record = { model: "MC8512", feature: "bandLock", action: "lock_band", outcome: "applied", readback: "match" };
      await writeFile(after, JSON.stringify({ ...fixture, generatedAtIso: "2026-01-01T11:00:00Z", writes: [
        { ...record, atIso: "2026-01-01T10:00:00Z", feature: "networkMode", action: "set_network_mode" },
        { ...record, atIso: "2026-01-01T11:00:00Z", readback: "mismatch" },
        { ...record, atIso: "2026-01-01T10:10:00.0Z" },
        { ...record, atIso: "2026-01-01T10:00:00.000001Z", feature: "roaming", action: "set_roaming" },
        { ...record, atIso: "2026-01-01T10:15:00Z", feature: "cellLock", action: "lock_cell", model: "H165-383" },
        { ...record, atIso: "2026-01-01T10:30:00Z", feature: "operatorSelect", action: "scan_operators", readback: "accepted" },
        { ...record, atIso: "2026-01-01T11:30:00+00:60" }, { ...record, atIso: null },
        { ...record, atIso: "2026-01-01T11:00:01Z" },
      ] }));
      const read = async (...extra: string[]) => JSON.parse((await run("python3", [tool, "--report", after, ...extra])).stdout) as { checks: Record<string, string>; writes: string[][] };
      const compared = await read("--before", before);
      assert.equal(compared.writes.length, 3);
      for (const feature of DEVICE_FEATURES) {
        assert.equal(compared.checks[feature], FEATURES[feature].access === "read" ? "works" : feature === "bandLock" ? "failed" : "untested", feature);
      }
      assert.equal((await read()).checks["networkMode"], "works");
      await writeFile(after, JSON.stringify({ ...fixture, fengsuiVersion: "1.10.0", generatedAtIso: "2026-01-01T11:00:00Z", writes: [
        { ...record, atIso: "2026-01-01T10:30:00Z", feature: "operatorSelect", action: "scan_operators", readback: "accepted" },
        { ...record, atIso: "2026-01-01T10:35:00Z" },
        { ...record, atIso: "2026-01-01T10:45:00Z", readback: "unknown" },
      ] }));
      assert.equal((await read("--before", before)).checks["operatorSelect"], "untested", "an old search can survive an upgrade");
      await writeFile(before, JSON.stringify({ ...fixture, fengsuiVersion: "1.10.0", generatedAtIso: "2026-01-01T10:00:00Z" }));
      const recent = await read("--before", before, "--lang", "zh");
      assert.equal(recent.checks["operatorSelect"], "works");
      assert.equal(recent.checks["bandLock"], "untested");
      await writeFile(after, "[]");
      await assert.rejects(run("python3", [tool, "--har", after]), (err: { stderr: string }) => {
        assert.doesNotMatch(err.stderr, /Traceback|File "/);
        return true;
      });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("keeps all feature rows and the order of writes on the same firmware", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mc8512-report-"));
    try {
      const fixture = { identity: {model: "MC8512", softwareVersion: "B04"}, fengsuiVersion: "1.11.2", checks: [], writes: [] };
      const before = join(dir, "before.json"), after = join(dir, "after.json");
      await writeFile(before, JSON.stringify({...fixture, generatedAtIso:"2026-01-01T10:00:00Z"}));
      const event = {model:"MC8512", feature:"bandLock", action:"lock_band", outcome:"applied", readback:"match"};
      await writeFile(after, JSON.stringify({...fixture, generatedAtIso:"2026-01-01T11:00:00Z", writes:[
        {...event, atIso:"2026-01-01T10:30:00Z"}, {...event, atIso:"2026-01-01T10:05:00Z",readback:"mismatch"}, {...event, atIso:"2026-01-01T09:00:00Z"},
        {...event, atIso:"2026-01-01T10:45:00Z",outcome:"match"}, {...event, atIso:"2026-01-01T10:50:00Z",outcome:"failed"}]}));
      const result = JSON.parse((await run("python3", [tool, "--report", after, "--before", before])).stdout) as {checks: object; writes: string[][]};
      assert.deepEqual(Object.keys(result.checks).sort(), [...DEVICE_FEATURES].sort());
      assert.deepEqual(result.writes, [["bandLock","lock_band","mismatch"],["bandLock","lock_band","match"],
        ["bandLock","lock_band","unknown"],["bandLock","lock_band","failed"]]);
      await writeFile(before, JSON.stringify({...fixture, generatedAtIso:"2026-01-01T10:00:00Z",identity:{model:"MC8512",softwareVersion:"B07"}}));
      await assert.rejects(run("python3", [tool, "--report", after, "--before", before]));
    } finally { await rm(dir, {recursive:true, force:true}); }
  });

  it("reads actual telemetry nesting and never forwards the live token across redirects", async () => {
    let redirect = false;
    let settings: object | null = {capturedAtMs:Date.now(),dataRoaming:false};
    let redirected = 0;
    const server = createServer((req, res) => {
      if (req.url === "/forbidden") redirected++;
      if (redirect) { res.writeHead(302, {location:"/forbidden"}); res.end(); return; }
      assert.equal(req.headers.authorization, "Bearer fixture");
      res.end(JSON.stringify(req.url === "/api/cellular" ? {cellular:settings} : {telemetry:{
        capturedAtMs:Date.now(), device:{deviceName:"MC8512", uptimeSec:0, connectionStatus:"connected"},
        rf:{plmnNumeric:"27201",caCarriers:[{rat:"LTE"},{rat:"NR",arfcn:650000},{rat:"NR",pci:142}]},
        unavailable:[], status:{sim:{pinAttemptsLeft:3,pukAttemptsLeft:10}},
      }}));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      const read = () => run("python3", [tool, "--live", url], {env:{...process.env,FENGSUI_TEST_TOKEN:"fixture"}});
      const data = JSON.parse((await read()).stdout) as Record<string, unknown>;
      assert.equal(data["operatorCodePresent"], true);
      assert.equal(data["nrCarrierCount"], 2);
      assert.doesNotMatch(JSON.stringify(data), /27201|650000|142/);
      for (const key of ["pinCounterPresent","pukCounterPresent","roamingAllowedKnown","uptimeAvailable","connectionStatusPresent"]) assert.equal(data[key], true);
      assert.equal(data["cellularCache"], "fresh");
      settings = {capturedAtMs:Date.now()-600_000,dataRoaming:true,apn:{apn:"private"}};
      const old = JSON.parse((await read()).stdout) as Record<string, unknown>;
      assert.deepEqual([old["cellularCache"],old["roamingAllowedKnown"],old["apnPresent"]], ["stale",false,false]);
      settings = null;
      assert.match((await read()).stdout, /"cellularCache":\s*"empty"/);
      redirect = true;
      await assert.rejects(read());
      assert.equal(redirected, 0);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it("keeps the LTE unlock and mode restore in the MC8512 HAR without revealing cell values (#45)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mc8512-restore-"));
    try {
      const file = join(dir, "restore.har");
      const rpc = (id: number, method: string, args: object) => ({ id, method: "call", params: ["private", "zte_nwinfo_api", method, args] });
      const calls = [
        rpc(1, "nwinfo_lock_lte_cell", { lock_lte_pci: "211", lock_lte_earfcn: "300" }),
        rpc(2, "nwinfo_lock_lte_cell", { lock_lte_pci: "0", lock_lte_earfcn: "0" }),
        rpc(3, "nwinfo_reset_band_cell_setting", {}),
        rpc(4, "nwinfo_set_netselect", { net_select: "WL_AND_5G", unknown: "private" }),
      ];
      const replies = calls.map(({ id }) => ({ id, result: [0, {}] })).reverse();
      await writeFile(file, JSON.stringify({ log: { entries: [{
        request: { url: "http://cpe.example.com/ubus/", postData: { text: JSON.stringify(calls) } },
        response: { content: { text: JSON.stringify(replies) } },
      }] } }));
      const { stdout } = await run("python3", [tool, "--har", file]);
      const parsed = JSON.parse(stdout) as { calls: Array<{ method: string; reply: string; clearsLteCell?: boolean }> };
      assert.deepEqual(parsed.calls.map(c => c.method), calls.map(c => c.params[2]));
      assert.deepEqual(parsed.calls.map(c => c.clearsLteCell), [false, true, undefined, undefined]);
      assert.ok(parsed.calls.every(c => c.reply === "ok"));
      assert.match(stdout, /"net_select"/);
      assert.doesNotMatch(stdout, /211|300|WL_AND_5G|unknown|private|example\.com/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("pairs batched native reads with their own replies and shares only known fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mc8512-har-"));
    try {
      const file = join(dir, "device.har");
      const rpc = (id: number, method: string) => ({id, method:"call", params:["private-sid","zte_nwinfo_api",method,{privateKey:"private-value"}]});
      await writeFile(file, JSON.stringify({log:{entries:[{
        request:{url:"http://cpe.example.com/ubus/?private-host",postData:{text:JSON.stringify([rpc(1,"nwinfo_get_netinfo"), rpc(2,"private-method"), rpc(3,"nwinfo_set_sa_bandlock")])}},
        response:{content:{text:JSON.stringify([{id:3,result:[0,{}]}, {id:1,result:[0,{lte_band:"1,3,71",lte_band_lock:"5",nr5g_sa_band_lock:"41",simcard_roam:"private-value",
          nr_neighbor_cell:"142,650000;",rmcc:"private-country", rmnc:"private-network",mcc:"private",mnc:"private",wireless_num:"private"}]}])}},
      }]}}));
      for (const language of ["en", "zh"]) {
        const {stdout} = await run("python3", [tool, "--har", file, "--lang", language]);
        assert.match(stdout, /nwinfo_get_netinfo/);
        assert.match(stdout, /"B71": true/);
        assert.match(stdout, /"maskBandCount": 2/);
        for (const field of ["nr_neighbor_cell", "rmcc", "rmnc", "mcc", "mnc", "wireless_num"]) assert.ok(stdout.includes(JSON.stringify(field)));
        assert.doesNotMatch(stdout, /650000|142/);
        assert.match(stdout, /nwinfo_set_sa_bandlock/);
        assert.doesNotMatch(stdout, /private|example\.com/);
      }
    } finally { await rm(dir, {recursive:true, force:true}); }
  });
});
