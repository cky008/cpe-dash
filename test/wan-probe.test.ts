import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parseWanProbeUrl } from "../src/config.ts";
import { checkLockInternet, WAN_PROBE_FAILURES_BEFORE_DOWN, WanProbe } from "../src/wan-probe.ts";

const URL = "https://probe.example.net/generate_204";

it("discloses the default lock check on each privacy surface in both languages", () => {
  for (const lang of ["zh", "en"]) {
    for (const page of ["security", "overview", "architecture", "faq"]) {
      const file = `docs/guide/${lang}/${page}.md`;
      const guide = readFileSync(file, "utf8");
      assert.doesNotMatch(guide, /不连接任何云服务|connects to no cloud/i, file);
      for (const text of ["locking.md#lock-check", "LOCK_WAN_CHECK=false", lang === "zh" ? "公网出口 IP" : "public source IP"]) {
        assert.ok(guide.includes(text), `${file} must explain ${text}`);
      }
    }
  }
});

describe("the optional internet check (WAN_PROBE_URL)", () => {
  it("is off unless set, and takes a plain http(s) address only", () => {
    assert.equal(parseWanProbeUrl(""), "");
    assert.equal(parseWanProbeUrl("  "), "");
    assert.equal(parseWanProbeUrl(URL), URL);
    assert.throws(() => parseWanProbeUrl("ftp://probe.example.net/"), /http:\/\/ or https:\/\//);
    assert.throws(() => parseWanProbeUrl("https://user:secret@probe.example.net/"), /user name or password/);
    assert.throws(() => parseWanProbeUrl("not a url"), (err: Error) => /not an address/.test(err.message) && !err.message.includes("not a url"));
  });

  it("never relays the check address, credentials or other transport error details to the daemon log", async () => {
    const logs: string[] = [];
    const probe = new WanProbe({
      url: `${URL}?ticket=sample-only`,
      fetchImpl: async (target) => { throw new Error(`probe rejected ${String(target)} with local-details`); },
      log: line => logs.push(line),
    });
    for (let i = 0; i < WAN_PROBE_FAILURES_BEFORE_DOWN; ++i) await probe.check();
    assert.equal(probe.down, true);
    assert.equal(logs.length, 1);
    assert.match(logs[0] ?? "", /WAN_PROBE_URL/);
    assert.doesNotMatch(logs.join(" "), /probe rejected|example\.net|sample-only|local-details/);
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

describe("the lock watch's fixed HTTPS checks", () => {
  it("uses only fixed public targets with no data, credentials, referrer or redirect, and accepts a single reachable host", async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    let cancelled = false;
    const fetchImpl: typeof fetch = async (target, init) => {
      const url = String(target);
      sent.push({ url, init: init ?? {} });
      if (url.startsWith("https://1.1.1.1/")) {
        const stream = new ReadableStream({ cancel: () => { cancelled = true; } });
        return new Response(stream, { status: 302, headers: { Location: "https://redirect.invalid/" } });
      }
      throw new TypeError("no response");
    };
    assert.equal(await checkLockInternet(fetchImpl, new AbortController().signal), true);
    assert.deepEqual(sent.map(r => r.url).sort(), ["https://1.1.1.1/help", "https://captive.apple.com/hotspot-detect.html", "https://www.google.com/generate_204"]);
    for (const { init } of sent) {
      assert.deepEqual([init.method, init.redirect, init.credentials, init.referrerPolicy, init.cache], ["HEAD", "manual", "omit", "no-referrer", "no-store"]);
      assert.equal(init.body, undefined);
      assert.equal(init.headers, undefined);
      assert.ok(init.signal instanceof AbortSignal);
    }
    assert.ok(cancelled);
  });

  it("cancels the other checks on success and distinguishes a stopped watch from three unreachable hosts", async () => {
    const signals: AbortSignal[] = [];
    const hung: typeof fetch = async (_url, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error("no cancellation");
      signals.push(signal);
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    };
    const stop = new AbortController();
    const partial = await checkLockInternet((target, init) => String(target).includes("google")
      ? Promise.resolve(new Response(null, { status: 204 })) : hung(target, init), stop.signal);
    assert.equal(partial, true);
    assert.equal(signals.length, 2);
    assert.ok(signals.every(s => s.aborted));
    const checking = checkLockInternet(hung, stop.signal);
    stop.abort();
    assert.equal(await checking, null);
    assert.equal(await checkLockInternet(hung, stop.signal), null);
    assert.equal(signals.length, 5);
    assert.ok(signals.every(s => s.aborted));
    assert.equal(await checkLockInternet(async () => Response.error(), new AbortController().signal), false);
    assert.equal(await checkLockInternet(async () => { throw new Error("network unavailable"); }, new AbortController().signal), false);
    // Keep the process alive while the native timeout (unref'ed by Node) expires.
    const keep = setTimeout(() => {}, 1_000);
    try {
      assert.equal(await checkLockInternet(hung, new AbortController().signal, 10), false);
      assert.ok(signals.every(s => s.aborted));
    } finally { clearTimeout(keep); }
  });
});
