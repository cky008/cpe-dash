import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SELF_HEAL_OFF, type SelfHealStatus } from "../src/self-heal-status.ts";
import { interpolate } from "../web/src/core/i18n.ts";
import { lockRollbackNote, reportsConnection, selfHealRows } from "../web/src/core/self-heal-view.ts";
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
    assert.match(lockRollbackNote(SELF_HEAL_OFF, tEn) ?? "", /off[\s\S]*by hand[\s\S]*Settings → General → Self-healing/);
  });

  it("says on a router that does not report whether it is connected that nothing undoes a lock", () => {
    const reading = (connectionStatus: string) => ({ device: { connectionStatus } }) as Parameters<typeof reportsConnection>[0];
    assert.equal(reportsConnection(null), true, "before the first reading");
    assert.equal(reportsConnection(reading("902")), true);
    assert.equal(reportsConnection(reading("")), false);
    // Whatever self-healing says: it cannot see the outage either
    for (const status of [ON, SELF_HEAL_OFF, null]) {
      assert.match(lockRollbackNote(status, tEn, reading("")) ?? "", /does not report whether it is connected[\s\S]*does not undo it/);
    }
    assert.match(lockRollbackNote(ON, tEn, reading("901")) ?? "", /within 10 minutes/);
  });

  it("on a router whose every lock is watched, says the 3-minute watch writes the earlier setting back, rollback on or off", () => {
    assert.match(lockRollbackNote(SELF_HEAL_OFF, tEn, null, true) ?? "", /3 minutes[\s\S]*band setting from before the lock[\s\S]*even with lock rollback off/);
    assert.match(lockRollbackNote(ON, tEn, null, true) ?? "", /10 minutes/, "the owner's longer window is the one that counts");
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
    assert.match(selfHealRows(ON, tEn, clock)[0]?.value ?? "", /within 10 min/);
    assert.match(lockRollbackNote(ON, tEn) ?? "", /on[\s\S]*within 10 minutes[\s\S]*cleared automatically/);

    const watching: SelfHealStatus = {
      ...ON,
      lockRollback: { afterMin: 10, watch: { lockUpdatedAtIso: "2026-11-08T08:00:00.000Z", deadlineIso: "2026-11-08T08:10:00.000Z", wanUpSinceIso: null, undo: "unlock" } },
    };
    const [lock] = selfHealRows(watching, tEn, clock);
    assert.deepEqual([lock?.tone, /by 08:10/.test(lock?.value ?? "")], ["pending", true]);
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
});
