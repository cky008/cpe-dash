import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AccessControlSnapshot } from "../src/access-control.ts";
import { type AccessPlanChange } from "../src/access-schedule.ts";
import { restoreSlots } from "../src/access-timer-state.ts";
import { AccessTimers, type AccessTimersOptions } from "../src/access-timers.ts";
import { BrowserSessionYieldedError, DeviceWriteDisabledError } from "../src/scheduler.ts";
import { onStorageWriteFailure } from "../src/encrypted-file.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { parseHostInfoJson } from "../src/protocols/hilink/parsers.ts";
import { planFirewallChange, planWifiAccessChange } from "../src/access-plan.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const target = "02:00:5E:10:00:01";
const nas = "00:00:5E:00:53:01";
const author = "00:00:5E:00:53:02";
const client = "192.168.8.20";
const pause = { action: "create", layer: "firewall", macAddress: target, policy: "deny", timing: { kind: "pause", minutes: 60 } } as const;
const bedtime = { kind: "bedtime", weekMask: "1000000", startTime: "22:30", endTime: "06:00" } as const;
const minute = 60_000;
const at = (date: number, hour: number, min = 0) => new Date(2026, 0, date, hour, min).getTime();

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "access-timer-"));
  dirs.push(dir);
  const filePath = path.join(dir, "state.json");
  const load = () => {
    const store = new EncryptedStateStore({ filePath, encryptionKey: "timer-fixture" });
    store.load();
    return store;
  };
  const stateStore = load();
  const ac: AccessControlSnapshot = {
    capturedAtIso: "", capturedAtMs: 1,
    timeRules: { supported: true, maxRules: 16, rules: [] },
    wifiMacFilter: { enabled: true, policy: "deny", maxEntries: 8, allowList: [], denyList: [] },
    firewallMacFilter: { policy: "deny", maxEntries: 8, mainSwitch: true, macFilterSwitch: true, entries: [] },
  };
  const hosts = parseHostInfoJson(JSON.stringify([
    { MACAddress: nas, IPAddress: "192.168.8.10", Active: true, InterfaceType: "Ethernet", IsLocalDevice: true },
    { MACAddress: author, IPAddress: client, Active: true, InterfaceType: "Ethernet" },
    { MACAddress: target, IPAddress: "192.168.8.30", Active: true, HostName: "Example", InterfaceType: "Wireless", Frequency: "5GHz" },
  ]), { sanitize: false });
  const rig = { at: at(5, 21), available: true, reachable: true, key: "a".repeat(64), verified: true, ignored: false, crash: false, reads: 0 };
  const writes: string[] = [], alerts: string[] = [];
  const options: AccessTimersOptions = {
    stateStore, now: () => rig.at, connection: () => rig.reachable ? { key: rig.key, available: rig.available } : null,
    readAccess: async () => { rig.reads++; return ac; },
    readHosts: async () => hosts,
    notify: issue => { alerts.push(issue); },
    apply: async (layer, change, ctx) => {
      const guard = { protectedDevices: [], onlineWifiMacs: [] };
      assert.equal(ctx.confirm, true);
      assert.equal(ctx.requesterIp, client);
      await ctx.schedule.prepare();
      const saved = stateStore.getState().accessTimers.jobs.find(j => j.macAddress === change.macAddress && j.issue !== "connection")!;
      assert.equal(saved.pending, true);
      writes.push(layer + "/" + change.kind);
      if (rig.ignored) return { changed: true, verified: false };
      if (layer === "firewall") {
        const f = ac.firewallMacFilter!;
        Object.assign(f, planFirewallChange(f, change, guard));
      } else {
        const wifi = ac.wifiMacFilter;
        const { write } = planWifiAccessChange(wifi, change, guard);
        wifi[wifi.policy === "deny" ? "denyList" : "allowList"] = write!.entries;
      }
      if (rig.crash) throw new Error("lost reply");
      return { changed: rig.verified, verified: rig.verified };
    },
  };
  const service = new AccessTimers(options);
  const create = (change: AccessPlanChange = pause) => service.change(change, client);
  return { service, rig, ac, create, hosts, writes, alerts, options, filePath, load };
}

describe("access schedules in encrypted state", () => {
  it("never starts a Wi-Fi plan after losing firewall visibility and still ends one already in force", async () => {
    const { rig, service, create, ac, writes } = setup();
    const fw = ac.firewallMacFilter;
    ac.wifiMacFilter.denyList.push({ macAddress: target, name: "Example" });
    ac.firewallMacFilter = null;
    await assert.rejects(create({ ...pause, layer: "wifi", timing: { kind: "grant", minutes: 30 } }), /firewall/);
    assert.deepEqual(service.list(), []);
    ac.firewallMacFilter = fw;
    await create({ ...pause, layer: "wifi", timing: { kind: "grant", minutes: 30 } });
    ac.firewallMacFilter = null;
    rig.at += 30 * minute;
    await service.tick();
    assert.deepEqual(writes, ["wifi/unblock", "wifi/block"]);
    assert.deepEqual(service.list(), []);
    ac.wifiMacFilter.denyList = [];
    ac.firewallMacFilter = fw;
    await create({ ...pause, layer: "wifi", timing: bedtime });
    ac.firewallMacFilter = null;
    rig.at = at(5, 23);
    await service.tick();
    assert.equal(service.list()[0]?.issue, "conflict");
    assert.deepEqual(writes, ["wifi/unblock", "wifi/block"]);
  });

  it("keeps a local device nickname out of scheduled Wi-Fi list writes", async () => {
    const { hosts, ac, create } = setup();
    Object.assign(hosts.find(h => h.macAddress === target)!, { displayName: "StudyAlias", routerDisplayName: "Printer" });
    await create({ ...pause, layer: "wifi" });
    assert.deepEqual(ac.wifiMacFilter.denyList, [{ macAddress: target, name: "Printer" }]);
  });

  it("persists before a one-hour pause, restores once after a missed expiry and preserves every other row", async () => {
    const { service, rig, ac, create, writes, filePath, load, options } = setup();
    await create();
    assert.deepEqual(writes, ["firewall/block"]);
    assert.equal(service.list()[0]?.applied, true);
    for (const secret of [client, target, "Example"]) assert.ok(!fs.readFileSync(filePath, "utf8").includes(secret));
    assert.ok(!JSON.stringify(service.list()).includes(client));
    const reads = rig.reads;
    rig.at += 59 * minute;
    await service.tick();
    assert.equal(rig.reads, reads, "no additional poll throughout the window");
    await service.stop();
    const rebooted = new AccessTimers({ ...options, stateStore: load(), apply: async (...args) => {
      const [layer, change, ctx] = args;
      await ctx.schedule.prepare();
      writes.push(layer + "/" + change.kind);
      ac.firewallMacFilter!.entries = ac.firewallMacFilter!.entries.filter(e => e.macAddress !== target);
      return { verified: true, changed: true };
    } });
    ac.firewallMacFilter!.entries.push({ macAddress: "00:00:5E:00:53:05", active: true });
    rig.at += 20 * minute;
    rig.reachable = false;
    await rebooted.tick();
    assert.equal(writes.length, 1);
    rig.reachable = true;
    await Promise.all([rebooted.tick(), rebooted.tick(), rebooted.tick()]);
    assert.deepEqual(writes, ["firewall/block", "firewall/unblock"]);
    assert.equal(ac.firewallMacFilter!.entries.length, 1);
    assert.deepEqual(load().getState().accessTimers.jobs, []);
    assert.deepEqual(rebooted.list(), []);
  });

  it("uses the current access medium for schedules regardless of the order of stale host rows", async () => {
    for (const reverse of [true, false]) {
      for (const current of ["wifi", "wired", "both", "offline"]) {
        const { create, writes, service, ac, hosts } = setup();
        const wifi = hosts.find(h => h.macAddress === target)!;
        wifi.active = current === "wifi" || current === "both";
        const wired = { ...wifi, active: current === "wired" || current === "both", displayName: "Wired", medium: "LAN_1000M" as const };
        if (reverse) hosts.unshift(wired);
        else hosts.push(wired);
        const plan = { ...pause, layer: "wifi" as const };
        if (current === "wired" || current === "both") {
          await assert.rejects(create(plan));
          ac.wifiMacFilter.policy = "allow";
          if (current === "wired") {
            await create();
            assert.deepEqual(writes, ["firewall/block"]);
            assert.equal(service.list()[0]?.name, "Wired");
          } else {
            await assert.rejects(create());
            assert.deepEqual(writes, []);
          }
        } else {
          await create(plan);
          assert.deepEqual(writes, ["wifi/block"]);
          assert.equal(service.list()[0]?.name, "Example");
        }
      }
    }
  });

  for (const policy of ["deny", "allow"] as const) {
    it(`restores a Wi-Fi ${policy} row once when the granted device roams to a wired AP`, async () => {
      const { rig, ac, create, service, writes, hosts } = setup();
      const f = ac.wifiMacFilter;
      f.policy = policy;
      if (policy === "deny") f.denyList = [{ macAddress: target, name: "Study" }];
      else f.allowList = [nas, author].map(macAddress => ({ macAddress, name: "Manager" }));
      const saved = structuredClone(f);
      await create({ ...pause, policy, layer: "wifi", timing: { kind: "grant", minutes: 30 } });
      hosts.find(h => h.macAddress === target)!.medium = "LAN_1000M";
      rig.at += 30 * minute;
      await service.tick();
      await service.tick();
      assert.deepEqual(writes, ["wifi/unblock", "wifi/block"]);
      assert.deepEqual(f, saved);
      assert.deepEqual(service.list(), []);
    });
  }

  it("gives a temporary exception to a blocked entry and restores its exact Wi-Fi name", async () => {
    const { rig, ac, create, service, writes } = setup();
    ac.wifiMacFilter.denyList.push({ macAddress: target, name: "Study" });
    await create({ ...pause, layer: "wifi", timing: { kind: "grant", minutes: 30 } });
    assert.equal(ac.wifiMacFilter.denyList.length, 0);
    rig.at += 30 * minute;
    await service.tick();
    assert.deepEqual(writes, ["wifi/unblock", "wifi/block"]);
    assert.deepEqual(ac.wifiMacFilter.denyList, [{ macAddress: target, name: "Study" }]);
  });

  it("removes a Wi-Fi allow entry during bedtime, returns it on cancellation and keeps unrelated changes", async () => {
    const { rig, ac, create, service, writes } = setup();
    const list = ac.wifiMacFilter;
    list.policy = "allow";
    list.allowList = [{ macAddress: author, name: "" }, { macAddress: target, name: "Study" }];
    await create({ ...pause, layer: "wifi", policy: "allow", timing: bedtime });
    assert.equal(writes.length, 0);
    rig.at = at(5, 22, 30);
    await service.tick();
    assert.equal(list.allowList.some(row => row.macAddress === target), false);
    list.allowList.push({ macAddress: "00:00:5E:00:53:04", name: "Another" });
    rig.at += minute;
    await create({ action: "cancel", id: service.list()[0]!.id });
    assert.deepEqual(writes, ["wifi/block", "wifi/unblock"]);
    assert.equal(list.allowList.length, 3);
    assert.equal(list.allowList.at(-1)?.name, "Study");
    assert.equal(service.list().length, 0);
  });

  for (const end of ["expiry", "cancel", "unknown", "conflict"] as const) {
    it(`rechecks a newly readable native schedule before a local bedtime ends (${end})`, async () => {
      const { rig, ac, create, service, writes } = setup();
      rig.at = at(5, 23);
      ac.timeRules = { supported: false, knownAbsent: true, maxRules: 0, rules: [] };
      const timing = { ...bedtime, weekMask: "1111111", startTime: "22:00", endTime: "07:00" };
      await create({ ...pause, timing });
      assert.deepEqual(writes, ["firewall/block"]);
      ac.timeRules = { supported: end !== "unknown", maxRules: 16, rules: [] };
      if (end === "conflict") ac.timeRules.rules.push({ id: "1", enabled: true, devices: [{ macAddress: target, name: "" }], ...bedtime });
      if (end === "cancel") await service.change({ action: "cancel", id: service.list()[0]!.id }, client);
      else rig.at = at(6, 7);
      await service.tick();
      await service.tick();
      if (end === "unknown" || end === "conflict") {
        assert.equal(service.list()[0]?.issue, "conflict");
        assert.deepEqual(writes, ["firewall/block"]);
      } else {
        assert.deepEqual(writes, ["firewall/block", "firewall/unblock"]);
        assert.equal(ac.firewallMacFilter?.entries.length, 0);
        assert.equal(service.list().length, end === "cancel" ? 0 : 1);
        assert.deepEqual(ac.timeRules.rules, []);
      }
    });
  }

  it("never replays missed windows and restores a weekly rule only at the next actual edge", async () => {
    const { rig, ac, create, service, writes } = setup();
    ac.timeRules = { supported: false, knownAbsent: true, maxRules: 0, rules: [] };
    await create({ ...pause, timing: { ...bedtime, kind: "online", weekMask: "1111111", startTime: "07:00", endTime: "22:00" } });
    rig.at = at(8, 10);
    await service.tick();
    assert.equal(writes.length, 0);
    rig.at = at(8, 23);
    await service.tick();
    rig.at = at(9, 6);
    await service.tick();
    assert.deepEqual(writes, ["firewall/block"]);
    rig.at = at(9, 7);
    await service.tick();
    assert.deepEqual(writes, ["firewall/block", "firewall/unblock"]);
    assert.equal(service.list().length, 1);
  });

  it("rejects unknown, protected or wired Wi-Fi targets, an existing restriction and duplicate timers", async () => {
    const { hosts, create, service, writes, ac } = setup();
    await assert.rejects(create({ ...pause, macAddress: nas }));
    await assert.rejects(create({ ...pause, macAddress: author }));
    await assert.rejects(create({ ...pause, macAddress: "00:00:5E:00:53:06" }));
    await assert.rejects(service.change(pause, null));
    hosts[2]!.medium = "LAN_OTHER";
    await assert.rejects(create({ ...pause, layer: "wifi" }));
    ac.firewallMacFilter!.entries.push({ macAddress: target, active: true });
    await assert.rejects(create());
    ac.firewallMacFilter!.entries = [];
    await assert.rejects(create({ ...pause, timing: { kind: "grant", minutes: 1 } }));
    hosts[0]!.isLocalDevice = false;
    await assert.rejects(create());
    hosts[0]!.isLocalDevice = true;
    await create({ ...pause, timing: bedtime });
    await assert.rejects(create());
    assert.deepEqual(writes, []);
    assert.equal(service.list().length, 1);
  });

  it("suspends instead of undoing a manual edit, a changed mode or an unavailable write", async () => {
    for (const reason of ["changed", "policy", "disabled", "router", "native"] as const) {
      const { rig, ac, create, service, writes, alerts } = setup();
      await create();
      rig.at += 60 * minute;
      if (reason === "changed") ac.firewallMacFilter!.entries = [];
      if (reason === "policy") ac.firewallMacFilter!.policy = "allow";
      if (reason === "disabled") rig.available = false;
      if (reason === "router") rig.key = "b".repeat(64);
      if (reason === "native") ac.timeRules.rules.push({ id: "1", enabled: true, devices: [{ macAddress: target, name: "" }], ...bedtime });
      await service.tick();
      await service.tick();
      assert.equal(writes.length, 1);
      assert.ok(service.list()[0]?.issue, reason);
      assert.equal(alerts.length, 1);
      await create({ action: "forget", id: service.list()[0]!.id });
      assert.deepEqual(service.list(), []);
    }
  });

  it("refuses a second device's address if it now belongs to the protected requester", async () => {
    const { rig, hosts, create, service, writes } = setup();
    await create({ ...pause, timing: bedtime });
    hosts[2]!.ipv4Address = client;
    rig.at = at(5, 23);
    await service.tick();
    assert.equal(writes.length, 0);
    assert.ok(service.list()[0]!.issue);
  });

  it("does not charge or send a start that expires between reservation and transmission", async () => {
    const { options, writes, rig, load } = setup();
    const timers = new AccessTimers({ ...options, apply: async (_layer, _change, ctx) => {
      await ctx.schedule.prepare();
      rig.at += 60 * minute;
      ctx.schedule.checkBeforeSend();
      writes.push("expired");
      return { changed: true, verified: true };
    } });
    await timers.change(pause, client);
    assert.deepEqual(writes, []);
    assert.deepEqual(timers.list(), []);
    assert.deepEqual(load().getState().accessTimers.starts, []);
  });

  it("keeps a weekly block through a delayed restore that reached the next blocked window", async () => {
    const { options, writes, rig, ac, load } = setup();
    ac.timeRules = { supported: false, knownAbsent: true, maxRules: 0, rules: [] };
    const timers = new AccessTimers({ ...options, apply: async (layer, change, ctx) => {
      if (change.kind === "block") return await options.apply(layer, change, ctx);
      await ctx.schedule.prepare();
      rig.at += minute;
      ctx.schedule.checkBeforeSend();
      writes.push("late");
      return { changed: true, verified: true };
    } });
    rig.at = at(5, 23);
    await timers.change({ ...pause, layer: "wifi", timing: { ...bedtime, weekMask: "1111111" } }, client);
    rig.at = at(6, 22, 29);
    await timers.tick();
    assert.deepEqual(writes, ["wifi/block"]);
    assert.deepEqual(load().getState().accessTimers.jobs.map(j => [j.applied, j.pending, j.issue]), [[true, false, null]]);
  });

  for (const layer of ["firewall", "wifi"] as const) for (const when of ["before", "saving", "prepared"]) {
    it(`suspends ${layer} on explicit opt-out ${when} even if re-enabled by the next tick`, async () => {
      const { options, rig, writes, load, alerts } = setup();
      const flush = options.stateStore.flushAsync.bind(options.stateStore);
      options.stateStore.flushAsync = async state => {
        if (state?.jobs.some(j => j.pending) && when === "saving") rig.available = false;
        return flush(state);
      };
      const service = new AccessTimers({ ...options, apply: async (_layer, _change, ctx) => {
        if (when === "before") rig.available = false;
        await ctx.schedule.prepare();
        if (when === "prepared") rig.available = false;
        ctx.schedule.checkBeforeSend();
        writes.push("sent");
        return { changed: true, verified: true };
      } });
      await service.change({ ...pause, layer }, client);
      assert.deepEqual(load().getState().accessTimers.jobs.map(j => [j.issue, j.pending, j.applied]), [["disabled", false, false]]);
      assert.equal(options.stateStore.getState().accessTimers.starts.length, 0);
      rig.available = true;
      await service.tick();
      assert.deepEqual(writes, []);
      assert.deepEqual(alerts, ["disabled"]);
    });
  }

  it("holds an inactive weekly schedule when the write is disabled between windows", async () => {
    const { rig, service, writes, alerts, create } = setup();
    await create({ ...pause, timing: bedtime });
    rig.available = false;
    await service.tick();
    rig.available = true;
    rig.at = at(5, 23);
    await service.tick();
    assert.deepEqual(writes, []);
    assert.deepEqual(alerts, ["disabled"]);
  });

  it("releases the reservation when a last-moment opt-out proves no timer write was sent", async () => {
    const { options, rig, writes } = setup();
    const service = new AccessTimers({ ...options, apply: async (_layer, _change, ctx) => {
      await ctx.schedule.prepare();
      rig.available = false;
      throw new DeviceWriteDisabledError("Lab", "firewallMacFilter");
    } });
    await service.change(pause, client);
    assert.deepEqual(service.list().map(j => [j.issue, j.pending, j.applied]), [["disabled", false, false]]);
    assert.equal(options.stateStore.getState().accessTimers.starts.length, 0);
    rig.available = true;
    await service.tick();
    assert.equal(writes.length, 0);
    await service.change({ action: "cancel", id: service.list()[0]!.id }, client);
    assert.equal(service.list().length, 0);
  });

  it("never resends a write with an unknown outcome and lets its owner request an explicit restore", async () => {
    for (const lost of [true, false]) {
      const { rig, create, service, writes, alerts } = setup();
      rig.crash = lost;
      rig.verified = false;
      await create();
      assert.equal(service.list()[0]?.issue, "unverified");
      rig.at += 65 * minute;
      await service.tick();
      assert.equal(writes.length, 1);
      assert.equal(alerts.length, 1);
      rig.crash = false;
      rig.verified = true;
      await create({ action: "cancel", id: service.list()[0]!.id });
      assert.deepEqual(writes, ["firewall/block", "firewall/unblock"]);
      assert.deepEqual(service.list(), []);
    }
  });

  for (const outcome of ["unchanged", "restored", "protected", "changed"] as const) {
    it(`requires a new owner confirmation after an unverified expiry and rechecks the ${outcome} row`, async () => {
      const { rig, create, service, writes, ac } = setup();
      const f = ac.firewallMacFilter!;
      f.entries.push({ macAddress: target, active: true });
      await create({ ...pause, timing: { kind: "grant", minutes: 1 } });
      rig.ignored = true;
      rig.at += 2 * minute;
      await service.tick();
      const job = service.list()[0]!;
      assert.deepEqual([job.applied, job.issue, job.pending], [true, "unverified", true]);
      rig.ignored = false;
      rig.at += 10 * minute;
      await service.tick();
      assert.deepEqual(writes, ["firewall/unblock", "firewall/block"]);
      if (outcome === "restored") f.entries.push({ macAddress: target, active: true });
      if (outcome === "changed") f.policy = "allow";
      await service.change({ action: "cancel", id: job.id }, outcome === "protected" ? "192.168.8.30" : client);
      if (outcome === "changed" || outcome === "protected") {
        assert.equal(service.list()[0]?.issue, outcome === "protected" ? "protected" : "conflict");
        assert.equal(writes.length, 2);
      } else {
        assert.deepEqual(service.list(), []);
        assert.deepEqual(f.entries, [{ macAddress: target, active: true }]);
        assert.equal(writes.length, outcome === "restored" ? 2 : 3);
      }
    });
  }

  for (const kind of ["pause", "grant"] as const) {
    for (const scenario of ["clock rewind", "restart during restore", "cancel"] as const) {
      it(`retires a one-time ${kind} after a confirmed restore despite ${scenario}`, async () => {
        for (const layer of ["firewall", "wifi"] as const) {
          for (const policy of ["deny", "allow"] as const) {
            const { service, ac, rig, create, options, writes, load } = setup();
            const listed = (kind === "grant") === (policy === "deny");
            const members = policy === "allow" ? [nas, author] : [];
            if (listed) members.push(target);
            if (layer === "firewall") {
              ac.firewallMacFilter!.policy = policy;
              ac.firewallMacFilter!.entries = members.map(macAddress => ({ macAddress, active: true }));
            } else {
              ac.wifiMacFilter.policy = policy;
              ac.wifiMacFilter[policy === "deny" ? "denyList" : "allowList"] = members.map(macAddress => ({ macAddress, name: "Study" }));
            }
            const start = rig.at;
            await create({ ...pause, policy, layer, timing: { kind, minutes: 60 } });
            const saved = load().getState().accessTimers;
            assert.equal(saved.jobs[0]?.applied, true);
            rig.at = scenario === "restart during restore" ? start + 60 * minute : start - 15_000;
            if (scenario === "cancel") await service.change({ action: "cancel", id: service.list()[0]!.id }, client);
            else await service.tick();
            assert.equal(writes.length, 2);
            await service.stop();
            if (scenario === "restart during restore") {
              // Restore reached the router. A crash left just the reservation on disk.
              saved.jobs[0]!.pending = true;
              await load().flushAsync(saved);
              rig.at -= 10_000;
            }
            const resumed = new AccessTimers({ ...options, stateStore: load(),
              apply: async () => { writes.push("replayed"); return { changed: false, verified: false }; } });
            await resumed.tick();
            rig.at = Math.max(start, rig.at);
            await resumed.tick();
            rig.at = start + 60 * minute;
            await resumed.tick();
            assert.deepEqual(writes, kind === "pause" ? [layer + "/block", layer + "/unblock"] : [layer + "/unblock", layer + "/block"]);
            assert.deepEqual(resumed.list(), []);
            assert.deepEqual(load().getState().accessTimers.jobs, []);
            await resumed.stop();
          }
        }
      });
    }
  }

  it("recovers a crash between a durable reservation and confirmation by reading first", async () => {
    const { rig, options, create, service, writes, load } = setup();
    await create();
    const store = load();
    const timers = store.getState().accessTimers;
    Object.assign(timers.jobs[0]!, { pending: true, applied: false });
    store.update({ accessTimers: timers });
    await store.flushAsync();
    await service.stop();
    const resumed = new AccessTimers({ ...options, stateStore: load() });
    rig.at += 5 * minute;
    await resumed.tick();
    assert.equal(resumed.list()[0]?.applied, true);
    assert.equal(resumed.list()[0]?.pending, false);
    assert.deepEqual(writes, ["firewall/block"]);
  });

  it("cancels a timer that expired in the queue before it can disconnect anything", async () => {
    const { rig, options, service, writes } = setup();
    const apply = options.apply;
    options.apply = async (...args) => { rig.at += 70 * minute; return apply(...args); };
    await service.change(pause, client);
    await service.tick();
    assert.equal(writes.length, 0);
    assert.equal(service.list().length, 0);
  });

  it("rechecks the hourly quota at reservation if the clock moves back in the queue", async () => {
    const { rig, service, writes, create, options, load } = setup();
    rig.at = at(5, 14);
    for (let i = 0; i < 12; i++) {
      await create({ ...pause, timing: { kind: "pause", minutes: 1 } });
      rig.at += minute;
      await service.tick();
    }
    await create({ ...pause, timing: { ...bedtime, startTime: "14:59", endTime: "17:00" } });
    rig.at = at(5, 15) + 500;
    const apply = options.apply;
    options.apply = async (...args) => { rig.at -= 1000; return apply(...args); };
    await service.tick();
    assert.equal(writes.length, 24);
    const saved = load().getState().accessTimers;
    assert.equal(saved.starts.length, 12);
    assert.deepEqual(saved.jobs.map(j => [j.applied, j.pending, j.issue]), [[false, false, "limit"]]);
  });

  for (const damaged of [false, true]) {
    it(`keeps a confirmed restore with ${damaged ? "damaged" : "too many"} quota timestamps after a restart`, async () => {
      const { rig, service, writes, create, options, load } = setup();
      await create({ ...pause, timing: { kind: "pause", minutes: 1 } });
      await service.stop();
      const saved = load().getState().accessTimers;
      const latest = Array.from({ length: 12 }, (_, i) => rig.at - 11 + i);
      saved.starts = [...latest, damaged ? -1 : rig.at - 50];
      await load().flushAsync(saved);
      const store = load(), restored = store.getState().accessTimers;
      assert.equal(restored.jobs.length, 1);
      assert.equal(restored.starts.length, 12);
      if (!damaged) assert.deepEqual(restored.starts, latest);
      const resumed = new AccessTimers({ ...options, stateStore: store,
        apply: async (layer, change, ctx) => {
          await ctx.schedule.prepare();
          writes.push(layer + "/" + change.kind);
          return { changed: true, verified: true };
        } });
      rig.at += 2 * minute;
      await resumed.tick();
      assert.deepEqual(writes, ["firewall/block", "firewall/unblock"]);
      assert.deepEqual(resumed.list(), []);
    });
  }

  it("caps how many periods can start in a rolling hour without spending the capacity needed to restore", async () => {
    const { rig, service, writes, create } = setup();
    for (let i = 0; i < 12; i++) {
      await create({ ...pause, timing: { kind: "pause", minutes: 1 } });
      rig.at += minute;
      await service.tick();
      rig.at += minute;
    }
    assert.equal(writes.length, 24);
    await assert.rejects(create(), /limit/i);
    assert.equal(writes.length, 24);
    rig.at += 60 * minute;
    await create();
    assert.equal(writes.length, 25);
  });

  for (const failed of ["null", "exception", "yield"] as const) {
    it(`does not extend the retry delay across a clock correction after ${failed}`, async () => {
      const { rig, options, create, service, writes, ac } = setup();
      rig.at = at(5, 14);
      ac.firewallMacFilter!.entries = [{ macAddress: target, active: true }];
      await create({ ...pause, timing: { kind: "grant", minutes: 1 } });
      const { apply, readAccess } = options;
      rig.at = at(5, 20);
      if (failed === "yield") options.apply = async () => { throw new BrowserSessionYieldedError(); };
      else options.readAccess = async () => {
        if (failed === "exception") throw new Error("offline");
        return null;
      };
      await service.tick();
      Object.assign(options, { apply, readAccess });
      rig.at += 20_000;
      await service.tick();
      assert.deepEqual(writes, ["firewall/unblock"]);
      rig.at = at(5, 14, 2);
      await service.tick();
      assert.deepEqual(writes, ["firewall/unblock", "firewall/block"]);
      assert.deepEqual(service.list(), []);
    });
  }

  it("defers a pre-write yield, never resends an ambiguous POST and checks expiry while waiting", async () => {
    const { rig, options, create, service, writes } = setup();
    const apply = options.apply;
    options.apply = async () => { throw new BrowserSessionYieldedError(); };
    await create();
    assert.equal(service.list()[0]?.issue, null);
    assert.deepEqual(writes, []);
    options.apply = apply;
    rig.at += 60_000;
    await service.tick();
    assert.deepEqual(writes, ["firewall/block"]);
    rig.at += 3_600_000;
    const read = options.readAccess;
    options.readAccess = async () => { throw new Error("unavailable"); };
    await service.tick();
    assert.equal(service.list()[0]?.issue, null);
    options.readAccess = read;
    rig.at += 60_000;
    await service.tick();
    assert.deepEqual(writes, ["firewall/block", "firewall/unblock"]);
  });

  it("protects the cancelling browser too, even if a temporary exception ends after a pause and restart", async () => {
    const { rig, ac, create, service, writes, load, options } = setup();
    ac.firewallMacFilter!.entries = [{ macAddress: target, active: true }];
    await create({ ...pause, timing: { kind: "grant", minutes: 30 } });
    rig.reachable = false;
    await service.change({ action: "cancel", id: service.list()[0]!.id }, "192.168.8.30");
    const resumed = new AccessTimers({ ...options, stateStore: load() });
    rig.reachable = true;
    await resumed.tick();
    assert.deepEqual(writes, ["firewall/unblock"]);
    assert.equal(resumed.list()[0]!.issue, "protected");
    assert.ok(!JSON.stringify(resumed.list()).includes("192.168"));
  });

  it("does not reserve after stop, does not act on a different router even if the old one returns", async () => {
    const { service, rig, create, writes } = setup();
    await create({ ...pause, timing: bedtime });
    await service.disconnect();
    rig.at = at(5, 23);
    await service.tick();
    const saved = service.list()[0]!;
    assert.equal(saved.issue, "connection");
    assert.deepEqual(writes, []);
    await assert.rejects(create({ action: "cancel", id: "x" }));
    await create({ action: "forget", id: saved.id });
    await service.stop();
    await assert.rejects(create());
    service.start();
    await service.tick();
    assert.deepEqual(service.list(), []);
  });

  it("restores only the current schedule when the previous router had the same client", async () => {
    const { service, rig, create, ac, writes, load, options } = setup();
    await create();
    const old = service.list()[0]!.id;
    await service.disconnect();
    rig.key = "b".repeat(64);
    ac.firewallMacFilter!.entries = [{ macAddress: target, active: true }];
    await create({ ...pause, timing: { kind: "grant", minutes: 5 } });
    await service.stop();
    const store = load();
    const resumed = new AccessTimers({ ...options, stateStore: store, apply: async (layer, change, ctx) => {
      await ctx.schedule.prepare();
      const reserved = store.getState().accessTimers.jobs.filter(j => j.pending);
      assert.deepEqual(reserved.map(j => j.connection), [rig.key]);
      writes.push(layer + "/" + change.kind);
      ac.firewallMacFilter!.entries = [{ macAddress: target, active: true }];
      return { changed: true, verified: true };
    } });
    assert.equal(resumed.list().length, 2);
    rig.at += 60 * minute;
    await resumed.tick();
    assert.deepEqual(resumed.list().map(j => [j.id, j.issue]), [[old, "connection"]]);
    assert.deepEqual(writes, ["firewall/block", "firewall/unblock", "firewall/block"]);
    await resumed.stop();
  });

  it("cannot release stored restrictions when the connection or the write was disabled", async () => {
    const { service, rig, create, writes } = setup();
    rig.available = false;
    await assert.rejects(create());
    rig.available = true;
    await create();
    rig.available = false;
    await create({ action: "cancel", id: service.list()[0]!.id });
    assert.equal(service.list()[0]?.issue, "disabled");
    rig.available = true;
    await create({ action: "cancel", id: service.list()[0]!.id });
    assert.deepEqual(writes, ["firewall/block", "firewall/unblock"]);
  });

  for (const layer of ["firewall", "wifi"] as const) for (const applied of [true, false]) {
    it(`does not lose ${layer} opt-out on a failed hold save (applied ${applied})`, async () => {
      const { options, rig, create, service, writes, alerts, load } = setup();
      await create({ ...pause, layer, timing: applied ? pause.timing : bedtime });
      const first = writes.slice();
      const save = options.stateStore.flushAsync.bind(options.stateStore);
      let reject = true;
      options.stateStore.flushAsync = async next => {
        if (reject) { reject = false; throw new Error("storage full"); }
        return save(next);
      };
      rig.reachable = false;
      await assert.rejects(service.disable(layer));
      assert.equal(service.list()[0]?.issue, "disabled");
      await service.tick();
      assert.equal(load().getState().accessTimers.jobs[0]?.issue, "disabled");
      rig.reachable = true;
      rig.at = at(5, 23);
      await service.tick();
      assert.deepEqual(writes, first);
      assert.deepEqual(alerts, ["disabled"]);
    });
  }

  for (const layer of ["firewall", "wifi"] as const) {
    for (const issue of ["conflict", "protected", "connection"] as const) {
      it(`honors a ${layer} ${issue} hold after a failed save and an intervening manual edit`, async () => {
        const { options, rig, create, service, writes, alerts, load, ac, hosts } = setup();
        const future = "02:00:00:00:00:49";
        if (issue === "connection") {
          hosts.push({ ...hosts[2]!, macAddress: future, ipv4Address: "192.168.8.49" });
          await create({ ...pause, macAddress: future, timing: bedtime });
        }
        await create({ ...pause, layer });
        const first = writes.slice();
        const save = options.stateStore.flushAsync.bind(options.stateStore);
        let reject = true;
        options.stateStore.flushAsync = async next => {
          if (reject) { reject = false; throw new Error("storage full"); }
          return save(next);
        };
        rig.at += 60 * minute;
        const before = structuredClone(ac);
        if (issue === "conflict") {
          ac.firewallMacFilter!.entries = [];
          ac.wifiMacFilter.denyList = [];
        }
        if (issue === "protected") hosts[0]!.isLocalDevice = false;
        await assert.rejects(issue === "connection" ? service.disconnect() : service.tick(), /storage full/);
        assert.ok(service.list().every(job => job.issue === issue));
        await options.stateStore.flushAsync();
        assert.ok(load().getState().accessTimers.jobs.every(job => job.issue === issue));
        Object.assign(ac, before);
        hosts[0]!.isLocalDevice = true;
        rig.at = at(5, 23);
        await service.tick();
        await new AccessTimers({ ...options, stateStore: load() }).tick();
        assert.deepEqual(writes, first);
        assert.deepEqual(alerts, [issue]);
      });
    }
  }

  it("does not persist a rejected creation or forget through the storage failure alert", async () => {
    for (const forget of [false, true]) {
      const { options, filePath, create, service, writes, load } = setup();
      if (forget) await create();
      const before = service.list();
      if (fs.existsSync(filePath)) fs.renameSync(filePath, filePath + ".original");
      fs.mkdirSync(filePath);
      const writesAtFailure: Promise<void>[] = [];
      const off = onStorageWriteFailure(file => {
        if (file !== filePath || writesAtFailure.length) return;
        // The volume is writable again when the alert triggers a second save.
        fs.rmdirSync(file);
        writesAtFailure.push(options.stateStore.flushAsync());
      });
      try {
        await assert.rejects(forget ? create({ action: "forget", id: before[0]!.id }) : create());
        assert.equal(writesAtFailure.length, 1);
        await Promise.all(writesAtFailure);
        assert.deepEqual(service.list(), before);
        const rebooted = new AccessTimers({ ...options, stateStore: load() });
        assert.deepEqual(rebooted.list(), before);
        await rebooted.tick();
        assert.deepEqual(writes, forget ? ["firewall/block"] : []);
      } finally { off(); }
    }
  });

  it("keeps a successful new plan when another state save follows its disk write", async (t) => {
    const { options, filePath, create, service, load } = setup();
    const followup: Promise<void>[] = [];
    const rename = fs.promises.rename;
    t.mock.method(fs.promises, "rename", async (from: fs.PathLike, to: fs.PathLike) => {
      if (to === filePath && !followup.length) {
        assert.equal(service.list().length, 0, "a plan is not active before commit");
        options.stateStore.update({ eccSigned: true });
        followup.push(options.stateStore.flushAsync());
      }
      await rename(from, to);
    });
    await create({ ...pause, timing: bedtime });
    await Promise.all(followup);
    assert.equal(followup.length, 1);
    assert.equal(service.list().length, 1);
    const saved = load().getState();
    assert.equal(saved.eccSigned, true);
    assert.deepEqual(saved.accessTimers, options.stateStore.getState().accessTimers);
  });

  it("does not adopt a timer when the initial snapshot cannot be saved", async () => {
    const { service, options, create, writes } = setup();
    options.stateStore.flushAsync = async () => { throw new Error("write failed"); };
    await assert.rejects(create(), /write failed/);
    assert.deepEqual(service.list(), []);
    assert.deepEqual(writes, []);
  });

  it("keeps the restore and its quota when a label ends at a space or a different record is damaged", async () => {
    const { create, hosts, options, service, rig, load } = setup();
    const prefix = "A".repeat(31);
    hosts[2]!.displayName = prefix + " Example";
    await create();
    assert.equal(service.list()[0]?.name, prefix);
    const disk = load();
    const state = disk.getState().accessTimers;
    const valid = state.jobs[0]!;
    valid.name = valid.entryName = prefix + " "; // legacy truncation at a word boundary
    state.jobs.unshift({ ...valid, id: "invalid", macAddress: "invalid" });
    disk.update({ accessTimers: state });
    await disk.flushAsync();
    const store = load();
    const resumed = new AccessTimers({ ...options, stateStore: store });
    assert.equal(resumed.list()[0]?.name, prefix);
    assert.deepEqual(store.getState().accessTimers.starts, [rig.at]);
    assert.equal(store.getState().accessTimers.jobs[0]?.entryName, prefix);
    assert.equal(resumed.list().length, 1);
  });

  it("restores a wired firewall pause or grant even when Wi-Fi only allows other devices", async () => {
    for (const grant of [false, true]) {
      const { create, hosts, service, ac, rig, writes } = setup();
      ac.wifiMacFilter.policy = "allow";
      ac.wifiMacFilter.allowList.push({ macAddress: author, name: "Example" });
      hosts[2]!.medium = "LAN_OTHER";
      if (grant) ac.firewallMacFilter!.entries.push({ macAddress: target, active: true });
      await create(grant ? { ...pause, timing: { kind: "grant", minutes: 60 } } : pause);
      rig.at += 60 * minute;
      await service.tick();
      assert.deepEqual(writes, grant ? ["firewall/unblock", "firewall/block"] : ["firewall/block", "firewall/unblock"]);
      assert.deepEqual(service.list(), []);
      hosts[2]!.medium = "UNKNOWN";
      await assert.rejects(create(), /Wi-Fi/);
      hosts.push({ ...hosts[2]!, medium: "LAN_1000M" });
      await assert.rejects(create(), /Wi-Fi/);
    }
  });

  it("expires each temporary grant even if the other layer switches to an allow list that excludes the target", async () => {
    for (const layer of ["firewall", "wifi"] as const) {
      const { create, ac, service, rig, writes } = setup();
      const fw = ac.firewallMacFilter!;
      const wifi = ac.wifiMacFilter;
      if (layer === "firewall") fw.entries.push({ macAddress: target, active: true });
      else wifi.denyList.push({ macAddress: target, name: "Example" });
      await create({ ...pause, layer, timing: { kind: "grant", minutes: 30 } });
      if (layer === "firewall") Object.assign(wifi, { policy: "allow", allowList: [{ macAddress: author, name: "Other" }] });
      else Object.assign(fw, { policy: "allow", entries: [nas, author].map(macAddress => ({ macAddress, active: true })) });
      rig.at += 35 * minute;
      await service.tick();
      assert.deepEqual(writes, [layer + "/unblock", layer + "/block"]);
      assert.deepEqual(service.list(), []);
      assert.equal((layer === "firewall" ? fw.entries : wifi.denyList)[0]?.macAddress, target);
      assert.equal((layer === "firewall" ? wifi : fw).policy, "allow");
    }
  });

  it("keeps a permanent Wi-Fi allow entry until all temporary grants expire, for scheduled and manual edits", async () => {
    const { create, hosts, ac, service, rig, writes } = setup();
    const wifi = ac.wifiMacFilter;
    wifi.policy = "allow";
    wifi.allowList = [{ macAddress: target, name: "Original" }];
    const base = { ...pause, policy: "allow", layer: "wifi" } as const;
    for (const [i, macAddress] of ["02:00:5E:10:00:02", "02:00:5E:10:00:03"].entries()) {
      hosts.push({ ...hosts[2]!, macAddress, ipv4Address: `192.168.8.${40 + i}` });
      await create({ ...base, macAddress, timing: { kind: "grant", minutes: i + 1 } });
    }
    await assert.rejects(create(base), /list/i);
    const guard = { protectedDevices: [], onlineWifiMacs: [], restoreSlots: restoreSlots(service.list(), "wifi") };
    assert.throws(() => planWifiAccessChange(wifi, { kind: "block", macAddress: target, name: "" }, guard), /allow|whitelist/i);
    assert.throws(() => planWifiAccessChange(wifi, { kind: "entries", remove: [target] }, guard), /allow|whitelist/i);
    rig.at += 3 * minute;
    await service.tick();
    assert.deepEqual(service.list(), []);
    assert.deepEqual(wifi.allowList, [{ macAddress: target, name: "Original" }]);
    assert.deepEqual(writes, ["wifi/unblock", "wifi/unblock", "wifi/block", "wifi/block"]);
  });

  it("restores a wired pause when its device disappeared from the Wi-Fi allow list's host inventory", async () => {
    const { create, ac, hosts, rig, service, writes } = setup();
    hosts[2]!.medium = "LAN_1000M";
    Object.assign(ac.wifiMacFilter, { policy: "allow", allowList: [{ macAddress: author, name: "Example" }] });
    await create();
    const removed = hosts.pop()!;
    rig.at += 61 * minute;
    await service.tick();
    assert.deepEqual(service.list(), []);
    assert.deepEqual(ac.firewallMacFilter!.entries, []);
    hosts.push(removed);
    await service.tick();
    assert.deepEqual(writes, ["firewall/block", "firewall/unblock"]);
  });

  it("retains a local firewall note on both transitions even after restarting", async () => {
    for (const policy of ["allow", "deny"] as const) {
      const { create, ac, rig, service, options, load } = setup();
      const f = ac.firewallMacFilter!;
      f.policy = policy;
      f.entries = [target, nas, author].slice(0, policy === "allow" ? 3 : 1).map(macAddress => ({ macAddress, active: true }));
      const name = "Study tablet";
      ac[policy === "allow" ? "firewallHistory" : "firewallNotes"] = [{ macAddress: target, policy, name, actor: "", action: "add", channel: "web", atIso: new Date(rig.at).toISOString() }];
      const sent: string[] = [];
      const apply = options.apply;
      options.apply = async (...args) => { sent.push(args[1].name); return apply(...args); };
      await create({ ...pause, policy, timing: { kind: policy === "allow" ? "pause" : "grant", minutes: 1 } });
      await service.stop();
      const rebooted = new AccessTimers({ ...options, stateStore: load(), apply: async (_layer, change, ctx) => {
        await ctx.schedule.prepare();
        sent.push(change.name);
        return { changed: true, verified: true };
      } });
      rig.at += 2 * minute;
      await rebooted.tick();
      assert.deepEqual(sent, [name, name]);
      assert.deepEqual(rebooted.list(), []);
    }
  });

  it("counts a temporary firewall grant against capacity until the original rule is restored", async () => {
    const { create, hosts, ac, service, rig } = setup();
    const fw = ac.firewallMacFilter!;
    fw.entries.push({ macAddress: target, active: true });
    fw.maxEntries = 1;
    await create({ ...pause, timing: { kind: "grant", minutes: 45 } });
    assert.equal(fw.entries.length, 0);
    const macAddress = "00:00:5E:00:53:06";
    hosts.push({ ...hosts[2]!, macAddress, ipv4Address: "192.168.8.60" });
    await assert.rejects(create({ ...pause, macAddress }), /capacity/);
    rig.at += 46 * minute;
    await service.tick();
    assert.deepEqual(fw.entries, [{ macAddress: target, active: true }]);
  });

  it("retains its quota on restart and refuses corrupt jobs", async () => {
    const { create, load, filePath, options } = setup();
    await create();
    const restored = load();
    const saved = restored.getState().accessTimers;
    assert.equal(saved.starts.length, 1);
    saved.jobs[0]!.macAddress = "invalid";
    restored.update({ accessTimers: saved });
    await restored.flushAsync();
    const bad = new AccessTimers({ ...options, stateStore: load() });
    assert.equal(bad.list().length, 0);
    assert.ok(fs.statSync(filePath).size > 0);
  });
});
