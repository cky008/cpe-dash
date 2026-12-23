import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SELF_HEAL_OFF, type SelfHealStatus } from "../src/self-heal-status.ts";
import { interpolate } from "../web/src/core/i18n.ts";
import { SETTING_END_SHOWN_MS, lockRollbackNote, reportsConnection, selfHealRows } from "../web/src/core/self-heal-view.ts";
import { en } from "../web/src/i18n/en.ts";
import { type MessageKey, zhCN } from "../web/src/i18n/zh-CN.ts";

const tEn = (key: MessageKey, params?: Record<string, string | number>): string => interpolate(en[key], params);
const tZh = (key: MessageKey, params?: Record<string, string | number>): string => interpolate(zhCN[key], params);
const clock = (ms: number): string => new Date(ms).toISOString().slice(11, 16);

const ON: SelfHealStatus = {
  lockRollback: { afterMin: 10, watch: null },
  reconnect: { afterMin: 3, redialsLast24h: 0, maxPer24h: 4, nextAllowedAtIso: null, wanDownSinceIso: null },
};

describe("web core: WAN self-healing in the controls drawer", () => {
  it("shows nothing before the daemon said, and says so when both parts are off", () => {
    assert.deepEqual(selfHealRows(null, tEn, clock), []);
    assert.equal(lockRollbackNote(null, tEn), null);
    const off = selfHealRows(SELF_HEAL_OFF, tEn, clock);
    assert.deepEqual(off.map((row) => [row.label, row.value, row.tone]), [
      ["Lock rollback", "Off", "muted"],
      ["Auto redial", "Off", "muted"],
    ]);
    assert.match(lockRollbackNote(SELF_HEAL_OFF, tEn) ?? "", /off[\s\S]*by hand[\s\S]*FengSui settings → General → Self-healing/);
  });

  it("warns about manual recovery without a router WAN reading or host checks", () => {
    const reading = (connectionStatus: string) => ({ device: { connectionStatus } }) as Parameters<typeof reportsConnection>[0];
    assert.equal(reportsConnection(null), true, "before the first reading");
    assert.equal(reportsConnection(reading("902")), true);
    assert.equal(reportsConnection(reading("")), false);
    const inferred = reading("901")!;
    inferred.device.connectionInferred = true;
    assert.equal(reportsConnection(inferred), false);
    // No host check available from these daemons.
    for (const status of [ON, SELF_HEAL_OFF, null]) {
      assert.match(lockRollbackNote(status, tEn, reading("")) ?? "", /does not report whether it is connected[\s\S]*does not undo it/);
    }
    assert.match(lockRollbackNote(ON, tEn, reading("901")) ?? "", /10 minutes after locking/);
  });

  it("shows host reachability and failures for a watched lock, without promising recovery when the check is off", () => {
    const blind = { device: { connectionStatus: "" } } as Parameters<typeof reportsConnection>[0];
    const enabled = { ...ON, lockRollback: { ...ON.lockRollback, probeEnabled: true } };
    assert.match(lockRollbackNote(enabled, tEn, blind, true) ?? "", /10 minutes[\s\S]*HTTPS/);
    assert.match(lockRollbackNote(enabled, tZh, blind, true) ?? "", /10 分钟[\s\S]*HTTPS/);
    assert.match(lockRollbackNote(enabled, tEn, null) ?? "", /HTTPS/);
    assert.doesNotMatch(lockRollbackNote({ ...ON, lockRollback: { ...SELF_HEAL_OFF.lockRollback, probeEnabled: true } }, tEn) ?? "", /HTTPS/);
    assert.match(lockRollbackNote({ ...ON, lockRollback: { ...ON.lockRollback, probeEnabled: false } }, tEn, blind, true) ?? "", /does not undo/);
    const when = "2026-11-08T08:03:00.000Z";
    const rows = (pending: boolean, failures: number) => selfHealRows({ ...enabled, lockRollback: { ...enabled.lockRollback,
      watch: { lockUpdatedAtIso: when, deadlineIso: when, wanUpSinceIso: failures ? null : when, undo: "unlock",
        probe: { checkedAtIso: when, pending, failures } } } }, tEn, clock);
    assert.match(rows(true, 0)[1]?.value ?? "", /Checking/);
    assert.match(rows(false, 0)[1]?.value ?? "", /08:03/);
    assert.equal(rows(false, 0)[1]?.tone, "ok");
    assert.match(rows(false, 2)[1]?.value ?? "", /2/);
    assert.equal(rows(false, 2)[1]?.tone, "pending");
  });

  it("avoids promising an automatic undo with no WAN status and no host check", () => {
    const when = "2026-11-08T08:03:00.000Z";
    for (const device of [{ connectionStatus: "" }, { connectionStatus: "901", connectionInferred: true }]) {
      const reading = { device } as Parameters<typeof reportsConnection>[0];
      for (const undo of ["unlock", "restore"] as const) {
        const idle = { ...ON, lockRollback: { afterMin: 10, probeEnabled: false, watch: null } };
        const status = { ...idle, lockRollback: { ...idle.lockRollback,
          watch: { lockUpdatedAtIso: when, deadlineIso: when, wanUpSinceIso: null, undo } } };
        for (const state of [idle, status]) {
          const [row] = selfHealRows(state, tEn, clock, reading);
          assert.match(row?.value ?? "", /manually/);
          assert.doesNotMatch(row?.value ?? "", /If still offline|Clear locks if/);
          assert.match(selfHealRows(state, tZh, clock, reading)[0]?.value ?? "", /不会自动回退/);
        }
        const checked = { ...status, lockRollback: { ...status.lockRollback, probeEnabled: true } };
        assert.match(selfHealRows(checked, tEn, clock, reading)[0]?.value ?? "", /by 08:03/);
        assert.equal(selfHealRows(SELF_HEAL_OFF, tEn, clock, reading)[0]?.value, "Off");
      }
    }
  });

  it("on a router whose every lock is watched, says the 3-minute watch writes the earlier setting back, rollback on or off", () => {
    assert.match(lockRollbackNote(SELF_HEAL_OFF, tEn, null, true) ?? "", /3 minutes[\s\S]*band setting from before the lock[\s\S]*even with lock rollback off/);
    assert.match(lockRollbackNote(ON, tEn, null, true) ?? "", /10 minutes/, "the owner's longer window is the one that counts");
    assert.match(selfHealRows(SELF_HEAL_OFF, tEn, clock, null, true)[0]?.value ?? "", /3 minutes/);
    assert.match(selfHealRows(ON, tEn, clock, null, true)[0]?.value ?? "", /10 minutes/);
    assert.match(lockRollbackNote(SELF_HEAL_OFF, tZh, null, true) ?? "", /3 分钟[\s\S]*锁定前的频段设置[\s\S]*锁频回滚关着也一样/);
    // A router that does not say whether it is connected: nothing can see the outage, watched or not
    const blind = { device: { connectionStatus: "" } } as Parameters<typeof reportsConnection>[0];
    assert.match(lockRollbackNote(SELF_HEAL_OFF, tEn, blind, true) ?? "", /does not undo it/);
    // The drawer shows that watch with the rollback off, and what it does at the end
    const guard: SelfHealStatus = {
      ...SELF_HEAL_OFF,
      lockRollback: { afterMin: null, watch: { lockUpdatedAtIso: "2026-11-08T08:00:00.000Z", deadlineIso: "2026-11-08T08:03:00.000Z", wanUpSinceIso: null, undo: "restore" } },
    };
    const [lock] = selfHealRows(guard, tEn, clock);
    assert.deepEqual([lock?.tone, /by 08:03/.test(lock?.value ?? ""), /band setting from before/.test(lock?.value ?? "")], ["pending", true, true]);
    assert.doesNotMatch(selfHealRows(guard, tZh, clock)[0]?.value ?? "", /\{\w+\}/);
  });

  it("follows a lock window from the watch to the WAN coming back, and the redial budget", () => {
    assert.deepEqual(selfHealRows(ON, tEn, clock).map((row) => row.tone), ["ok", "ok"]);
    assert.match(selfHealRows(ON, tEn, clock)[0]?.value ?? "", /after 10 min/);
    assert.match(lockRollbackNote(ON, tEn) ?? "", /on[\s\S]*10 minutes after locking[\s\S]*tries to remove all locks\. It does not restore/);

    const watching: SelfHealStatus = {
      ...ON,
      lockRollback: { afterMin: 10, watch: { lockUpdatedAtIso: "2026-11-08T08:00:00.000Z", deadlineIso: "2026-11-08T08:10:00.000Z", wanUpSinceIso: null, undo: "unlock" } },
    };
    const [lock] = selfHealRows(watching, tEn, clock);
    assert.deepEqual([lock?.tone, /by 08:10, try to remove the lock/.test(lock?.value ?? "")], ["pending", true]);
    const confirming: SelfHealStatus = {
      ...ON,
      lockRollback: { afterMin: 10, watch: { lockUpdatedAtIso: "2026-11-08T08:00:00.000Z", deadlineIso: "2026-11-08T08:10:00.000Z", wanUpSinceIso: "2026-11-08T08:01:00.000Z", undo: "unlock" } },
    };
    assert.match(selfHealRows(confirming, tEn, clock)[0]?.value ?? "", /since 08:01/);

    const outage: SelfHealStatus = {
      ...ON,
      reconnect: { afterMin: 3, redialsLast24h: 2, maxPer24h: 4, nextAllowedAtIso: "2026-11-08T09:30:00.000Z", wanDownSinceIso: "2026-11-08T09:00:00.000Z" },
    };
    const [, redial] = selfHealRows(outage, tEn, clock);
    assert.deepEqual([redial?.tone, /2\/4/.test(redial?.value ?? ""), /09:00/.test(redial?.value ?? ""), /09:30/.test(redial?.value ?? "")], ["ok", true, true, true]);
    const spent: SelfHealStatus = { ...ON, reconnect: { ...outage.reconnect, redialsLast24h: 4, nextAllowedAtIso: null } };
    assert.equal(selfHealRows(spent, tEn, clock)[1]?.tone, "pending", "the day's redials are spent");

    // The same rows in Chinese, every placeholder filled
    for (const row of [...selfHealRows(outage, tZh, clock), ...selfHealRows(watching, tZh, clock)]) assert.doesNotMatch(row.value, /\{\w+\}/);
    assert.match(lockRollbackNote(ON, tZh) ?? "", /10 分钟/);
  });

  it("shows the watch of a changed setting and how it ended, with self-healing off too", () => {
    const iso = (minute: number): string => `2026-11-08T08:0${minute}:00.000Z`;
    const now = Date.parse(iso(9));
    const watch = { kind: "network_mode", changedAtIso: iso(0), deadlineIso: iso(3), wanUpSinceIso: null, restorable: true } as const;
    const rows = (settings: NonNullable<SelfHealStatus["settings"]>, connectionStatus = "902", nowMs = now, tr = tEn) =>
      selfHealRows({ ...SELF_HEAL_OFF, settings }, tr, clock, { device: { connectionStatus } } as Parameters<typeof reportsConnection>[0], false, nowMs);
    const open = rows({ watching: [watch], ended: [] });
    assert.deepEqual(open.map((row) => row.label), ["Lock rollback", "Watch after a change", "Auto redial"]);
    assert.deepEqual([open[1]?.tone, open[1]?.value], ["pending", "Network mode: put back if still offline at 08:03"]);
    assert.match(rows({ watching: [{ ...watch, wanUpSinceIso: iso(1) }], ended: [] })[1]?.value ?? "", /online since 08:01/);
    assert.match(rows({ watching: [{ ...watch, restorable: false }], ended: [] })[1]?.value ?? "", /only reported/);
    // A router that does not say whether it is online is promised nothing
    assert.match(rows({ watching: [watch], ended: [] }, "")[1]?.value ?? "", /does not say if it is online/);

    const outcomes = ["kept", "restored", "failed", "no_previous", "no_status", "stopped"] as const;
    const kinds = ["sim_slot", "network_mode", "operator", "apn"] as const;
    const ended = (outcome: (typeof outcomes)[number], kind: (typeof kinds)[number] = "apn") => ({ watching: [], ended: [{ kind, changedAtIso: iso(0), endedAtIso: iso(5), outcome }] });
    assert.deepEqual(outcomes.map((outcome) => rows(ended(outcome))[1]?.tone), ["ok", "pending", "pending", "pending", "pending", "muted"]);
    assert.match(rows(ended("restored"))[1]?.value ?? "", /^Access point: .*sent the earlier value back/, "sent, not said to be back");
    for (const tr of [tEn, tZh]) for (const kind of kinds) for (const outcome of outcomes) {
      const value = rows(ended(outcome, kind), "902", now, tr)[1]?.value ?? "";
      assert.ok(value.length > 0 && !/\{\w+\}|undefined/.test(value), `${kind} ${outcome}`);
    }
    // Sent back, but not read back: said apart from one that was
    for (const [tr, said] of [[tEn, /but the router has not confirmed it/], [tZh, /还没核对到已改回/]] as const) {
      const end = { kind: "apn", changedAtIso: iso(0), endedAtIso: iso(5), outcome: "restored" } as const;
      const [plain, unconfirmed] = [rows({ watching: [], ended: [end] }, "902", now, tr)[1], rows({ watching: [], ended: [{ ...end, unconfirmed: true }] }, "902", now, tr)[1]];
      assert.doesNotMatch(plain?.value ?? "", said);
      assert.match(unconfirmed?.value ?? "", said);
      assert.equal(unconfirmed?.tone, "pending");
    }
    // A day later it is no news
    assert.equal(rows(ended("kept"), "902", Date.parse(iso(5)) + SETTING_END_SHOWN_MS).length, 2);
  });
});
