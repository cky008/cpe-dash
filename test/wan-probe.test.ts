import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseWanProbeUrl } from "../src/config.ts";
import { WAN_PROBE_FAILURES_BEFORE_DOWN, WanProbe } from "../src/wan-probe.ts";

const URL = "https://probe.example.net/generate_204";

describe("the optional internet check (WAN_PROBE_URL)", () => {
  it("is off unless set, and takes a plain http(s) address only", () => {
    assert.equal(parseWanProbeUrl(""), "");
    assert.equal(parseWanProbeUrl("  "), "");
    assert.equal(parseWanProbeUrl(URL), URL);
    assert.throws(() => parseWanProbeUrl("ftp://probe.example.net/"), /http:\/\/ or https:\/\//);
    assert.throws(() => parseWanProbeUrl("https://user:secret@probe.example.net/"), /user name or password/);
    assert.throws(() => parseWanProbeUrl("not a url"), (err: Error) => /not an address/.test(err.message) && !err.message.includes("not a url"));
  });

  it("counts the internet gone after three failed checks in a row, back at the first answer, and logs each change once", async () => {
    let failing = true;
    const asked: RequestInit[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      assert.equal(String(input), URL);
      asked.push(init ?? {});
      if (failing) throw new TypeError("fetch failed");
      return new Response(null, { status: 204 });
    };
    const logs: string[] = [];
    const probe = new WanProbe({ url: URL, fetchImpl, log: (line) => logs.push(line) });
    assert.equal(probe.down, false, "no check yet: the router's own status decides");
    for (let i = 1; i < WAN_PROBE_FAILURES_BEFORE_DOWN; i++) {
      await probe.check();
      assert.equal(probe.down, false, `${i} failed check(s) is no outage`);
    }
    await probe.check();
    assert.equal(probe.down, true);
    await probe.check();
    assert.equal(logs.length, 1);
    assert.match(logs[0] ?? "", /has not answered 3 checks in a row .*fetch failed/);

    failing = false;
    await probe.check();
    assert.equal(probe.down, false);
    assert.equal(logs.length, 2);
    assert.match(logs[1] ?? "", /answers through the router again/);
    // A HEAD that follows no redirect, with a time limit
    assert.ok(asked.every((init) => init.method === "HEAD" && init.redirect === "manual" && init.signal instanceof AbortSignal));
  });

  it("counts any HTTP answer as the internet being there, runs one check at a time, and stops its timer", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let calls = 0;
    let release: () => void = () => undefined;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return new Response("blocked", { status: 403 });
    };
    const probe = new WanProbe({ url: URL, fetchImpl, intervalMs: 1000 });
    probe.start();
    probe.start();
    const first = probe.check();
    assert.equal(calls, 1, "start checks at once, and a check asked for meanwhile joins it");
    release();
    await first;
    assert.equal(probe.down, false);
    t.mock.timers.tick(1000);
    assert.equal(calls, 2);
    release();
    probe.stop();
    probe.stop();
    t.mock.timers.tick(5000);
    assert.equal(calls, 2);
  });
});
