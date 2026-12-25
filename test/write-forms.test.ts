import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { DeviceAccess, type WriteCheck, formAttemptsText, isKnownWriteForm, isWriteResultRecord, mergeWriteChecks, newWriteCheck, noteFormAttempt, withKnownForm, MAX_FORM_ATTEMPTS, MAX_KNOWN_FORMS } from "../src/device-access.ts";
import { buildDeviceReport } from "../src/device-profile.ts";
import { type AllBandsForm, H168_383_LOCK_BANDS, buildLteCellLockXml, buildNrBandLockXml, buildNrCellLockXml, buildUnlockAllLocksXml, inAllBandsForm, lockBandForms } from "../src/drivers/huawei/band-lock.ts";
import { checkedCellLock, checkedLockFreqBands, checkedLockFreqCell, checkedNrBandLock, confirmedAllBands, frequencyAfter, hilinkLockBands, ignoredFrequency, listAllBands, lockFreqForms, lteOnLockFreq } from "../src/drivers/huawei/shared-writes.ts";
import { DriverRouterSession } from "../src/drivers/adapter.ts";
import { CounterRates } from "../src/drivers/snapshot.ts";
import type { DriverSession } from "../src/drivers/types.ts";
import { type FormsRun, askWriteGate, bindFormMemory, bindWriteGate, FORMS_WITHIN_MS, formsInOrder, FormUnsent, isRollback, markRollback, sendInForms, tookForm } from "../src/drivers/write-forms.ts";
import { EphemeralCpeSession, HuaweiCpeClient } from "../src/protocols/hilink/client.ts";
import { bandsToHexMask } from "../src/rf-bounds.ts";
import { type ControlAppliedEvent, PartialControlError } from "../src/scheduler.ts";
import { CpeAnswerFormatError, CpeApiError, CpeSessionClosedError, CpeTransportError } from "../src/session-errors.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { type CpeFamilyOptions, type FamilyWrites, blockNetwork, createCpeFamily } from "./helpers/cpe-family.ts";
import { mockConnection } from "./helpers/connection.ts";
import { passRadioWaits } from "./helpers/radio-waits.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

/**
 * A write with more than one written form on record, on a router nobody verified
 * (`src/drivers/write-forms.ts`): the forms go out in turn inside one session, the read-back after each
 * decides, what was tried is recorded, the form that took is remembered for the model, and when none
 * took the setting from before is written back. The lock on `net/lock-freq` is the first such write:
 * `all_bands` as the H168-383's hexadecimal mask, or as the comma list an H155-381's page writes.
 * Mock routers and placeholders only, no network.
 */

let restore: () => void;
// The time a lock's form gets to show passes at once here
let radio: ReturnType<typeof passRadioWaits>;
before(() => {
  restore = blockNetwork();
  radio = passRadioWaits();
});
after(() => {
  radio.restore();
  restore();
});

// ---------------------------------------------------------------------------------------------
// The loop on its own

/** A setting that holds a word, and written forms that each put their own word there. */
function fake(opts: {
  /** What each form does when sent: set the word, do nothing, or throw. */
  sends: Record<string, (set: (word: string) => void) => void>;
  /** The reads in order (`null`: the read fails); once used up, the setting as it stands. */
  reads?: Array<string | null | undefined>;
  restore?: ((set: (word: string) => void) => void) | null;
  unclear?: (word: string) => boolean;
  /** How many read-backs a form gets; the pauses between them are counted, and may end the session. */
  settle?: { reads: number; pause?: () => void };
  /** The write's gate, asked again before a further form. */
  recheck?: () => void;
  /** How long after its start the run may still send a further form, on a clock the test turns (`tick`). */
  nextFormWithinMs?: number;
  /** How long the run may take in all, on the same clock. */
  withinMs?: number;
  /** Whether a further form may go out at all. */
  goesOn?: () => boolean;
}) {
  let word = "before";
  let pauses = 0;
  let clock = 1_000;
  const sent: string[] = [];
  const set = (next: string): void => {
    word = next;
  };
  const check = newWriteCheck();
  const took: string[] = [];
  const reads = [...(opts.reads ?? [])];
  const run: FormsRun<string> = {
    endpoint: "/api/net/lock-freq",
    check,
    forms: Object.entries(opts.sends).map(([name, send]) => ({
      name,
      send: async () => {
        sent.push(name);
        send(set);
      },
      took: (state) => state === name,
    })),
    read: async () => {
      const scripted = reads.shift();
      return scripted === undefined ? word : scripted;
    },
    unchanged: (state) => state === "before",
    unclear: opts.unclear,
    restore:
      opts.restore === null
        ? null
        : async () => {
            sent.push("restore");
            (opts.restore ?? ((put) => put("before")))(set);
          },
    onForm: (name) => took.push(name),
    settle: opts.settle && {
      reads: opts.settle.reads,
      pause: async () => {
        pauses += 1;
        opts.settle?.pause?.();
      },
    },
    recheck:
      opts.recheck &&
      (() => {
        sent.push("recheck");
        opts.recheck?.();
      }),
    nextFormWithinMs: opts.nextFormWithinMs,
    withinMs: opts.withinMs,
    goesOn: opts.goesOn,
    now: () => clock,
  };
  const tick = (ms: number): void => {
    clock += ms;
  };
  return { run, check, sent, took, word: () => word, pauses: () => pauses, tick };
}

const refuse = (code: string) => (): void => {
  throw new CpeApiError(code, "/api/net/lock-freq");
};
const attempts = (check: WriteCheck): string[] => (check.forms ?? []).map((a) => `${a.form}:${a.result}:${a.code ?? ""}`);

describe("written forms: one after another until the read-back shows one took", () => {
  it("stops at the first form that reads back as asked, and tells which one it was", async () => {
    const f = fake({ sends: { mask: (set) => set("mask"), decimal: (set) => set("decimal") } });
    assert.deepEqual(await sendInForms(f.run), { took: true, form: "mask", state: "mask" });
    assert.deepEqual(f.sent, ["mask"]);
    assert.deepEqual(attempts(f.check), ["mask:applied:"]);
    assert.deepEqual(f.took, ["mask"]);
  });

  it("follows a form the router refused, ignored or did not answer with the next one", async () => {
    const refused = fake({ sends: { mask: refuse("-1"), decimal: (set) => set("decimal") } });
    assert.deepEqual(await sendInForms(refused.run), { took: true, form: "decimal", state: "decimal" });
    assert.deepEqual(refused.sent, ["mask", "decimal"]);
    assert.deepEqual(attempts(refused.check), ["mask:refused:-1", "decimal:applied:"]);
    assert.deepEqual(refused.took, ["decimal"]);

    const ignored = fake({ sends: { mask: () => undefined, decimal: (set) => set("decimal") } });
    await sendInForms(ignored.run);
    assert.deepEqual(attempts(ignored.check), ["mask:no_effect:", "decimal:applied:"]);

    // No answer, an answer nobody could read, a timeout: each reads as before, so the next form goes out
    for (const failure of [
      new CpeTransportError("POST", "/api/net/lock-freq", new Error("fetch failed")),
      new CpeAnswerFormatError("odd answer"),
      new DOMException("The operation timed out", "TimeoutError"),
    ]) {
      const silent = fake({ sends: { mask: () => { throw failure; }, decimal: (set) => set("decimal") } });
      assert.equal((await sendInForms(silent.run)).form, "decimal");
      assert.deepEqual(attempts(silent.check), ["mask:no_effect:", "decimal:applied:"]);
    }
  });

  it("reads back before deciding after a timeout or an error: a request that arrived counts", async () => {
    const late = fake({
      sends: {
        mask: (set) => {
          set("mask");
          throw new DOMException("The operation timed out", "TimeoutError");
        },
        decimal: (set) => set("decimal"),
      },
    });
    assert.deepEqual(await sendInForms(late.run), { took: true, form: "mask", state: "mask" });
    assert.deepEqual(late.sent, ["mask"], "the other form never went out");

    // An error code after the change landed
    const coded = fake({ sends: { mask: (set) => { set("mask"); refuse("-1")(); }, decimal: (set) => set("decimal") } });
    await sendInForms(coded.run);
    assert.deepEqual(attempts(coded.check), ["mask:applied:-1"]);
  });

  it("does not take a refusal for a success because the setting already read as asked", async () => {
    // The setting from before is the one asked for: a refused form changed nothing, so the next one goes out
    const f = fake({ sends: { before: refuse("100004"), decimal: refuse("-1") } });
    await assert.rejects(sendInForms(f.run), (err) => err instanceof CpeApiError && /forms tried: before \(100004\), decimal \(-1\)/.test(err.message));
    assert.deepEqual(f.sent, ["before", "decimal"]);
    assert.deepEqual(f.took, []);
  });

  it("ends a write whose setting already read as asked, and says nothing about the form it sent", async () => {
    // The router answered OK and it reads as asked, as it did before: the setting is right, the form unproven
    const ok = fake({ sends: { before: () => undefined, decimal: (set) => set("decimal") } });
    assert.deepEqual(await sendInForms(ok.run), { took: true, form: "before", state: "before" });
    assert.deepEqual(ok.sent, ["before"]);
    assert.deepEqual(attempts(ok.check), ["before:unknown:"]);
    assert.deepEqual(ok.took, [], "nothing to start the next write with");

    // After a form that left it otherwise, reading as asked again is this form's doing
    const mended = fake({ sends: { mask: (set) => set("odd"), before: (set) => set("before") } });
    assert.deepEqual(await sendInForms(mended.run), { took: true, form: "before", state: "before" });
    assert.deepEqual(attempts(mended.check), ["mask:differs:", "before:applied:"]);
    assert.deepEqual(mended.took, ["before"]);
  });

  it("sends no other form once a read-back fails or does not say: the write ends unknown, or with the failure it had", async () => {
    const unread = fake({ sends: { mask: (set) => set("mask"), decimal: (set) => set("decimal") }, reads: [null] });
    assert.deepEqual(await sendInForms(unread.run), { took: null, form: null, state: null });
    assert.deepEqual(unread.sent, ["mask"]);
    assert.deepEqual(attempts(unread.check), ["mask:unknown:"]);

    const failed = fake({ sends: { mask: refuse("100004"), decimal: (set) => set("decimal") }, reads: [null] });
    await assert.rejects(sendInForms(failed.run), (err) => err instanceof CpeApiError && err.code === "100004" && !/forms tried/.test(err.message));
    assert.deepEqual(failed.sent, ["mask"]);
    assert.deepEqual(attempts(failed.check), ["mask:unknown:100004"]);

    // The part written is missing from the answer
    const vague = fake({ sends: { mask: (set) => set("?"), decimal: (set) => set("decimal") }, unclear: (word) => word === "?" });
    assert.deepEqual(await sendInForms(vague.run), { took: null, form: null, state: "?" }, "could not be told, which is no mismatch");
    assert.deepEqual(vague.sent, ["mask"]);
    assert.deepEqual(attempts(vague.check), ["mask:unknown:"]);
    const vagueRefused = fake({ sends: { mask: (set) => { set("?"); refuse("-1")(); }, decimal: (set) => set("decimal") }, unclear: (word) => word === "?" });
    await assert.rejects(sendInForms(vagueRefused.run), (err) => err instanceof CpeApiError && err.code === "-1");
    assert.deepEqual(vagueRefused.sent, ["mask"]);
  });

  it("fails with the router's code and the forms tried when every form was refused and nothing changed", async () => {
    const f = fake({ sends: { mask: refuse("-1"), decimal: refuse("100005") } });
    await assert.rejects(sendInForms(f.run), (err) =>
      err instanceof CpeApiError && err.code === "100005" && /forms tried: mask \(-1\), decimal \(100005\); the setting reads as it did before/.test(err.message));
    assert.deepEqual(f.sent, ["mask", "decimal"], "each form once, nothing written back");
    assert.deepEqual(f.took, []);

    // The last form answered, an earlier one was refused: still that refusal
    const mixed = fake({ sends: { mask: refuse("-1"), decimal: () => undefined } });
    await assert.rejects(sendInForms(mixed.run), (err) => err instanceof CpeApiError && err.code === "-1" && /mask \(-1\), decimal \(no effect\)/.test(err.message));

    // A failure that is no Error object passes through as it is
    const odd = fake({ sends: { mask: () => { throw { name: "TimeoutError" }; } } });
    await assert.rejects(sendInForms(odd.run), (err) => !(err instanceof Error));
  });

  it("calls it a mismatch when the router answered every form and none shows", async () => {
    const f = fake({ sends: { mask: () => undefined, decimal: () => undefined } });
    assert.deepEqual(await sendInForms(f.run), { took: false, form: null, state: "before" });
    assert.deepEqual(f.sent, ["mask", "decimal"]);
    assert.deepEqual(attempts(f.check), ["mask:no_effect:", "decimal:no_effect:"]);
  });

  it("writes the setting from before back once when no form took and it reads as something else", async () => {
    const f = fake({ sends: { mask: (set) => set("odd"), decimal: (set) => set("odder") } });
    assert.deepEqual(await sendInForms(f.run), { took: false, form: null, state: "before" });
    assert.deepEqual(f.sent, ["mask", "decimal", "restore"]);
    assert.deepEqual(attempts(f.check), ["mask:differs:", "decimal:differs:", "restore:applied:"]);
    assert.equal(f.word(), "before");

    // Refused, yet changed: written back, then the refusal with what was tried
    const refused = fake({ sends: { mask: (set) => { set("odd"); refuse("-1")(); } } });
    await assert.rejects(sendInForms(refused.run), (err) => err instanceof CpeApiError && /mask \(-1\), restore \(applied\)/.test(err.message));
    assert.deepEqual(refused.sent, ["mask", "restore"]);

    // The write-back did not show, could not be read, or could not be built: left for its owner, a mismatch or unknown
    const stuck = fake({ sends: { mask: (set) => set("odd") }, restore: () => undefined });
    assert.deepEqual(await sendInForms(stuck.run), { took: false, form: null, state: "odd" });
    assert.deepEqual(attempts(stuck.check), ["mask:differs:", "restore:differs:"]);
    const blind = fake({ sends: { mask: (set) => set("odd") }, reads: [undefined, null] });
    assert.deepEqual(await sendInForms(blind.run), { took: null, form: null, state: null });
    assert.deepEqual(attempts(blind.check), ["mask:differs:", "restore:unknown:"]);
    const coded = fake({ sends: { mask: (set) => set("odd") }, restore: refuse("100005") });
    assert.deepEqual(await sendInForms(coded.run), { took: false, form: null, state: "odd" });
    assert.deepEqual(attempts(coded.check), ["mask:differs:", "restore:differs:100005"]);
    const none = fake({ sends: { mask: (set) => set("odd") }, restore: null });
    assert.deepEqual(await sendInForms(none.run), { took: false, form: null, state: "odd" });
    assert.deepEqual(none.sent, ["mask"]);
  });

  it("ends at once when the session is over, and needs at least one form", async () => {
    const closed = fake({ sends: { mask: () => { throw new CpeSessionClosedError(); }, decimal: (set) => set("decimal") } });
    await assert.rejects(sendInForms(closed.run), CpeSessionClosedError);
    assert.deepEqual(closed.sent, ["mask"]);
    assert.deepEqual(attempts(closed.check), [], "nothing read back, nothing noted");

    const lost = fake({ sends: { mask: (set) => set("odd") }, restore: () => { throw new CpeSessionClosedError(); } });
    await assert.rejects(sendInForms(lost.run), CpeSessionClosedError);

    await assert.rejects(sendInForms(fake({ sends: {} }).run), /at least one written form/);
  });
});

describe("written forms: a router that applies a setting some time after it answers", () => {
  it("reads again after a pause while the form does not show, and stops at the read that shows it", async () => {
    const f = fake({ sends: { mask: (set) => set("mask"), decimal: (set) => set("decimal") }, reads: ["before", "before"], settle: { reads: 4 } });
    assert.deepEqual(await sendInForms(f.run), { took: true, form: "mask", state: "mask" });
    assert.deepEqual(f.sent, ["mask"], "the second form never went out");
    assert.equal(f.pauses(), 2);
    assert.deepEqual(attempts(f.check), ["mask:applied:"]);
  });

  it("gives each form its reads before the next goes out, and no more", async () => {
    const f = fake({ sends: { mask: () => undefined, decimal: (set) => set("decimal") }, settle: { reads: 3 } });
    assert.deepEqual(await sendInForms(f.run), { took: true, form: "decimal", state: "decimal" });
    assert.deepEqual(f.sent, ["mask", "decimal"]);
    assert.equal(f.pauses(), 2, "two pauses for the form that never showed, none for the one that showed at once");
    assert.deepEqual(attempts(f.check), ["mask:no_effect:", "decimal:applied:"]);

    // One read each without a settle time, as before
    const plain = fake({ sends: { mask: () => undefined, decimal: (set) => set("decimal") } });
    await sendInForms(plain.run);
    assert.equal(plain.pauses(), 0);
  });

  it("takes a form the router answered with an error and applied all the same, and keeps the code", async () => {
    const f = fake({ sends: { mask: (set) => { set("mask"); refuse("-1")(); }, decimal: (set) => set("decimal") }, reads: ["before"], settle: { reads: 3 } });
    assert.deepEqual(await sendInForms(f.run), { took: true, form: "mask", state: "mask" });
    assert.deepEqual(f.sent, ["mask"]);
    assert.deepEqual(attempts(f.check), ["mask:applied:-1"]);

    // Without the time to show, the same router would have been sent the next form
    const hasty = fake({ sends: { mask: (set) => { set("mask"); refuse("-1")(); }, decimal: (set) => set("decimal") }, reads: ["before"] });
    await sendInForms(hasty.run);
    assert.deepEqual(hasty.sent, ["mask", "decimal"]);
  });

  it("does not wait where a refused form already read as asked: more reads would say nothing", async () => {
    const f = fake({ sends: { before: refuse("-1"), decimal: (set) => set("decimal") }, settle: { reads: 5 } });
    assert.deepEqual(await sendInForms(f.run), { took: true, form: "decimal", state: "decimal" });
    assert.equal(f.pauses(), 0);
    assert.deepEqual(attempts(f.check), ["before:refused:-1", "decimal:applied:"]);
  });

  it("reads again after a read that failed while reads remain, and ends where the last one failed", async () => {
    const busy = fake({ sends: { mask: (set) => set("mask") }, reads: [null], settle: { reads: 2 } });
    assert.deepEqual(await sendInForms(busy.run), { took: true, form: "mask", state: "mask" });
    assert.equal(busy.pauses(), 1);

    const gone = fake({ sends: { mask: (set) => set("mask"), decimal: (set) => set("decimal") }, reads: [null, null], settle: { reads: 2 } });
    assert.deepEqual(await sendInForms(gone.run), { took: null, form: null, state: null });
    assert.deepEqual(gone.sent, ["mask"], "no other form goes out blind");
    assert.deepEqual(attempts(gone.check), ["mask:unknown:"]);
  });

  it("keeps reading while the read-back lacks the part written, and stops there when it never comes", async () => {
    const f = fake({ sends: { mask: (set) => set("mask") }, reads: ["?", "?"], unclear: (word) => word === "?", settle: { reads: 3 } });
    assert.deepEqual(await sendInForms(f.run), { took: true, form: "mask", state: "mask" });
    assert.equal(f.pauses(), 2);

    const never = fake({ sends: { mask: (set) => set("?"), decimal: (set) => set("decimal") }, unclear: (word) => word === "?", settle: { reads: 2 } });
    assert.deepEqual(await sendInForms(never.run), { took: null, form: null, state: "?" });
    assert.deepEqual(never.sent, ["mask"]);
    assert.deepEqual(attempts(never.check), ["mask:unknown:"]);
  });

  it("gives the write-back the same time to show", async () => {
    const f = fake({ sends: { mask: (set) => set("odd") }, reads: [undefined, undefined, "odd"], settle: { reads: 2 } });
    assert.deepEqual(await sendInForms(f.run), { took: false, form: null, state: "before" });
    assert.deepEqual(f.sent, ["mask", "restore"]);
    assert.deepEqual(attempts(f.check), ["mask:differs:", "restore:applied:"]);
    assert.equal(f.pauses(), 2, "one for the form, one for the write-back");
  });

  it("ends at once when the session is over during a pause", async () => {
    const f = fake({
      sends: { mask: () => undefined, decimal: (set) => set("decimal") },
      settle: { reads: 3, pause: () => { throw new CpeSessionClosedError(); } },
    });
    await assert.rejects(sendInForms(f.run), CpeSessionClosedError);
    assert.deepEqual(f.sent, ["mask"]);
  });
});

describe("written forms: a form nobody could read back after an earlier one changed the setting", () => {
  it("writes the setting back, then fails with the refusal and what was tried", async () => {
    const f = fake({ sends: { mask: (set) => set("odd"), decimal: refuse("-1"), third: (set) => set("third") }, reads: [undefined, null] });
    await assert.rejects(sendInForms(f.run), (err) =>
      err instanceof CpeApiError && err.code === "-1" && /forms tried: mask \(differs\), decimal \(-1\), restore \(applied\); the setting reads as it did before/.test(err.message));
    assert.deepEqual(f.sent, ["mask", "decimal", "restore"], "no other form goes out blind");
    assert.deepEqual(attempts(f.check), ["mask:differs:", "decimal:unknown:-1", "restore:applied:"]);
    assert.equal(f.word(), "before");
  });

  it("calls it a mismatch when no request failed and the setting is back", async () => {
    const unread = fake({ sends: { mask: (set) => set("odd"), decimal: () => undefined }, reads: [undefined, null] });
    assert.deepEqual(await sendInForms(unread.run), { took: false, form: null, state: "before" });
    assert.deepEqual(unread.sent, ["mask", "decimal", "restore"]);
    const vague = fake({ sends: { mask: (set) => set("odd"), decimal: (set) => set("?") }, unclear: (word) => word === "?" });
    assert.deepEqual(await sendInForms(vague.run), { took: false, form: null, state: "before" });
    assert.deepEqual(attempts(vague.check), ["mask:differs:", "decimal:unknown:", "restore:applied:"]);
  });

  it("ends unknown when the write-back could not be read back either, or does not say", async () => {
    const f = fake({ sends: { mask: (set) => set("odd"), decimal: refuse("-1") }, reads: [undefined, null, null] });
    assert.deepEqual(await sendInForms(f.run), { took: null, form: null, state: null });
    assert.deepEqual(attempts(f.check), ["mask:differs:", "decimal:unknown:-1", "restore:unknown:"]);
    const vague = fake({ sends: { mask: (set) => set("odd"), decimal: refuse("-1") }, reads: [undefined, null, "?"], unclear: (word) => word === "?" });
    assert.deepEqual(await sendInForms(vague.run), { took: null, form: null, state: "?" });
    assert.deepEqual(attempts(vague.check), ["mask:differs:", "decimal:unknown:-1", "restore:unknown:"]);
  });

  it("calls it a mismatch when the write-back reads otherwise", async () => {
    const f = fake({ sends: { mask: (set) => set("odd"), decimal: refuse("-1") }, reads: [undefined, null], restore: () => undefined });
    assert.deepEqual(await sendInForms(f.run), { took: false, form: null, state: "odd" });
    assert.deepEqual(attempts(f.check), ["mask:differs:", "decimal:unknown:-1", "restore:differs:"]);
  });

  it("does not claim the earlier reading for a setting it cannot write back and could not read again", async () => {
    const f = fake({ sends: { mask: (set) => set("odd"), decimal: refuse("-1") }, reads: [undefined, null], restore: null });
    assert.deepEqual(await sendInForms(f.run), { took: null, form: null, state: null });
    assert.deepEqual(f.sent, ["mask", "decimal"]);
  });
});

describe("written forms: before a further form goes out", () => {
  const off = (): void => {
    throw new Error("switched off");
  };

  it("asks the write's gate again, never before the first form or a write-back", async () => {
    const f = fake({ sends: { mask: (set) => set("odd"), decimal: (set) => set("odder") }, recheck: () => undefined });
    await sendInForms(f.run);
    assert.deepEqual(f.sent, ["mask", "recheck", "decimal", "restore"]);
    const first = fake({ sends: { mask: (set) => set("mask"), decimal: (set) => set("decimal") }, recheck: off });
    assert.equal((await sendInForms(first.run)).form, "mask");
  });

  it("sends no further form once the gate refuses, and writes back what was left changed before saying so", async () => {
    const clean = fake({ sends: { mask: refuse("-1"), decimal: (set) => set("decimal") }, recheck: off });
    await assert.rejects(sendInForms(clean.run), /^Error: switched off$/);
    assert.deepEqual(clean.sent, ["mask", "recheck"]);
    const changed = fake({ sends: { mask: (set) => set("odd"), decimal: (set) => set("decimal") }, recheck: off });
    await assert.rejects(sendInForms(changed.run), /^Error: switched off$/);
    assert.deepEqual(changed.sent, ["mask", "recheck", "restore"]);
    assert.deepEqual(attempts(changed.check), ["mask:differs:", "restore:applied:"]);
    assert.equal(changed.word(), "before");
  });

  it("sends none once the run has taken too long, and still writes back", async () => {
    const slow = fake({ sends: { mask: () => { slow.tick(20_000); refuse("-1")(); }, decimal: (set) => set("decimal") }, nextFormWithinMs: 20_000, recheck: off });
    await assert.rejects(sendInForms(slow.run), (err) => err instanceof CpeApiError && /forms tried: mask \(-1\); the setting reads/.test(err.message));
    assert.deepEqual(slow.sent, ["mask"]);
    const changed = fake({ sends: { mask: (set) => { changed.tick(30_000); set("odd"); }, decimal: (set) => set("decimal") }, nextFormWithinMs: 20_000 });
    assert.deepEqual(await sendInForms(changed.run), { took: false, form: null, state: "before" });
    assert.deepEqual(changed.sent, ["mask", "restore"]);
    // Still in time
    const quick = fake({ sends: { mask: () => { quick.tick(19_999); refuse("-1")(); }, decimal: (set) => set("decimal") }, nextFormWithinMs: 20_000 });
    assert.equal((await sendInForms(quick.run)).form, "decimal");
  });

  it("sends no further form once one more and the write-back would not fit the time a run has", async () => {
    // Two forms of 20 s each: a third and the write-back at that pace would end past the 70 s a run has
    const slow = fake({ sends: { mask: (set) => { slow.tick(20_000); set("odd"); }, decimal: () => { slow.tick(20_000); refuse("-1")(); }, both: (set) => set("both") } });
    await assert.rejects(sendInForms(slow.run), /forms tried: mask \(differs\), decimal \(-1\), restore \(applied\); the setting reads as it did before/);
    assert.deepEqual([slow.sent, slow.word()], [["mask", "decimal", "restore"], "before"]);
    // One slow form alone: a second and the write-back would already not fit
    const slower = fake({ sends: { mask: (set) => { slower.tick(25_000); set("odd"); }, decimal: (set) => set("decimal") } });
    assert.deepEqual(await sendInForms(slower.run), { took: false, form: null, state: "before" });
    assert.deepEqual(slower.sent, ["mask", "restore"]);
    // A run that has longer says so, and forms that answer at once are never held back
    const roomy = fake({ sends: { mask: (set) => { roomy.tick(20_000); set("odd"); }, decimal: () => { roomy.tick(20_000); refuse("-1")(); }, both: (set) => set("both") }, withinMs: 120_000 });
    assert.equal((await sendInForms(roomy.run)).form, "both");
    const quick = fake({ sends: { mask: refuse("-1"), decimal: refuse("-1"), both: refuse("-1"), last: (set) => set("last") } });
    assert.equal((await sendInForms(quick.run)).form, "last");
    assert.equal(FORMS_WITHIN_MS, 70_000);
  });

  it("asks the gate the write was bound with where the run brings none", async () => {
    const bound = fake({ sends: { mask: (set) => set("odd"), decimal: (set) => set("decimal") } });
    let asked = 0;
    bindWriteGate(bound.check, () => {
      asked += 1;
      off();
    });
    await assert.rejects(sendInForms(bound.run), /switched off/);
    assert.deepEqual([asked, bound.sent, bound.word()], [1, ["mask", "restore"], "before"], "asked before the second form, the first one's change written back");
    // A run's own gate is the one asked; a write bound with none sends on
    const own = fake({ sends: { mask: refuse("-1"), decimal: (set) => set("decimal") }, recheck: () => undefined });
    bindWriteGate(own.check, off);
    assert.equal((await sendInForms(own.run)).form, "decimal");
    const none = fake({ sends: { mask: refuse("-1"), decimal: (set) => set("decimal") } });
    bindWriteGate(none.check, undefined);
    assert.equal((await sendInForms(none.run)).form, "decimal");
  });

  it("ends when the run says no further form may go out, and still writes back", async () => {
    let more = true;
    const f = fake({ sends: { mask: (set) => { set("odd"); more = false; }, decimal: (set) => set("decimal") }, goesOn: () => more });
    assert.deepEqual(await sendInForms(f.run), { took: false, form: null, state: "before" });
    assert.deepEqual([f.sent, attempts(f.check)], [["mask", "restore"], ["mask:differs:", "restore:applied:"]]);
    // Never asked before the first form
    const first = fake({ sends: { mask: (set) => set("mask") }, goesOn: () => false });
    assert.equal((await sendInForms(first.run)).form, "mask");
  });

  it("leaves a form that sent nothing out of the record, and goes on with the next", async () => {
    const unsent = (): void => {
      throw new FormUnsent(new Error("no token"));
    };
    const f = fake({ sends: { mask: refuse("-1"), decimal: unsent, both: (set) => set("both") } });
    assert.equal((await sendInForms(f.run)).form, "both");
    assert.deepEqual(attempts(f.check), ["mask:refused:-1", "both:applied:"]);
    // With nothing sent after it, the refusal before it stands, and the text names only what went out
    const refused = fake({ sends: { mask: refuse("-1"), decimal: unsent } });
    await assert.rejects(sendInForms(refused.run), (err) => err instanceof CpeApiError && /forms tried: mask \(-1\); the setting reads/.test(err.message));
    // What an earlier form changed is written back all the same
    const changed = fake({ sends: { mask: (set) => set("odd"), decimal: unsent } });
    assert.deepEqual(await sendInForms(changed.run), { took: false, form: null, state: "before" });
    assert.deepEqual(attempts(changed.check), ["mask:differs:", "restore:applied:"]);
    // No form went out at all: the reason is thrown, and the gate's refusal where that ended the run
    const none = fake({ sends: { mask: unsent, decimal: unsent } });
    await assert.rejects(sendInForms(none.run), /no token/);
    assert.deepEqual(attempts(none.check), []);
    const bare = fake({ sends: { mask: () => { throw new FormUnsent(); } } });
    await assert.rejects(sendInForms(bare.run), (err) => err instanceof FormUnsent);
    const gated = fake({ sends: { mask: unsent, decimal: (set) => set("decimal") }, recheck: off });
    await assert.rejects(sendInForms(gated.run), /switched off/);
    assert.deepEqual(gated.sent, ["mask", "recheck"]);
  });

  it("takes a write-back that could not go out for one that failed, and reports how the setting was left", async () => {
    const f = fake({ sends: { mask: (set) => set("odd") }, restore: () => { throw new FormUnsent(new Error("no token")); } });
    assert.deepEqual(await sendInForms(f.run), { took: false, form: null, state: "odd" });
    assert.deepEqual(attempts(f.check), ["mask:differs:", "restore:differs:"]);
  });

  it("lets a driver ask the write's gate itself, for a request the run does not cover", () => {
    const check = newWriteCheck();
    askWriteGate(check);
    let asked = 0;
    bindWriteGate(check, () => {
      asked += 1;
      off();
    });
    assert.throws(() => askWriteGate(check), /switched off/);
    assert.equal(asked, 1);
  });

  it("writes nothing back in a rollback: what was there before is the setting being undone", async () => {
    const half = fake({ sends: { mask: (set) => set("odd"), decimal: refuse("-1") } });
    markRollback(half.check);
    assert.deepEqual(await sendInForms(half.run), { took: false, form: null, state: "odd" });
    assert.deepEqual([half.sent, attempts(half.check), half.word()], [["mask", "decimal"], ["mask:differs:", "decimal:differs:-1"], "odd"]);
    assert.deepEqual([isRollback(half.check), isRollback(newWriteCheck())], [true, false]);
    // The gate's refusal in a rollback leaves it there too
    const stopped = fake({ sends: { mask: (set) => set("odd"), decimal: (set) => set("decimal") }, recheck: off });
    markRollback(stopped.check);
    await assert.rejects(sendInForms(stopped.run), /switched off/);
    assert.deepEqual([stopped.sent, stopped.word()], [["mask", "recheck"], "odd"]);
    // A rollback whose form takes is told like any write
    const took = fake({ sends: { mask: refuse("-1"), decimal: (set) => set("decimal") } });
    markRollback(took.check);
    assert.equal((await sendInForms(took.run)).form, "decimal");
  });
});

describe("written forms: a form that keeps its setting somewhere else", () => {
  /** Two pages of one router, each holding the same setting its own way: `page` writes the first, `bridge` the second. */
  function twoPlaces(opts: { page: (set: (word: string) => void) => void; bridge: (set: (word: string) => void) => void; pageRestore?: (() => Promise<unknown>) | null }) {
    const words = { page: "before", bridge: "before" };
    const sent: string[] = [];
    const check = newWriteCheck();
    const place = (name: "page" | "bridge", restore: (() => Promise<unknown>) | null | undefined) => ({
      read: async () => words[name],
      unchanged: (state: string) => state === "before",
      restore:
        restore !== undefined
          ? restore
          : async () => {
              sent.push(`restore ${name}`);
              words[name] = "before";
            },
    });
    const run: FormsRun<string> = {
      endpoint: "/api/net/lock",
      check,
      forms: [
        {
          name: "page",
          endpoint: "/cgi/lock-page",
          send: async () => {
            sent.push("page");
            opts.page((word) => (words.page = word));
          },
          took: (state) => state === "locked",
          own: place("page", opts.pageRestore),
        },
        {
          name: "bridge",
          send: async () => {
            sent.push("bridge");
            opts.bridge((word) => (words.bridge = word));
          },
          took: (state) => state === "locked",
        },
      ],
      ...place("bridge", undefined),
    };
    return { run, check, sent, words };
  }
  const placed = (check: WriteCheck): string[] => (check.forms ?? []).map((a) => `${a.endpoint} ${a.form}:${a.result}`);

  it("reads each form where that form keeps the setting, and records the form's own endpoint", async () => {
    const first = twoPlaces({ page: (set) => set("locked"), bridge: (set) => set("locked") });
    assert.deepEqual(await sendInForms(first.run), { took: true, form: "page", state: "locked" });
    assert.deepEqual(first.sent, ["page"]);
    assert.deepEqual(placed(first.check), ["/cgi/lock-page page:applied"]);

    // The page ignored it: the other place still reads as before, its form goes out and is read there
    const second = twoPlaces({ page: () => undefined, bridge: (set) => set("locked") });
    assert.deepEqual(await sendInForms(second.run), { took: true, form: "bridge", state: "locked" });
    assert.deepEqual(second.sent, ["page", "bridge"]);
    assert.deepEqual(placed(second.check), ["/cgi/lock-page page:no_effect", "/api/net/lock bridge:applied"]);
  });

  it("writes back every place the forms left changed, each through its own write-back", async () => {
    const f = twoPlaces({ page: (set) => set("odd"), bridge: (set) => set("odder") });
    assert.deepEqual(await sendInForms(f.run), { took: false, form: null, state: "before" });
    assert.deepEqual(f.sent, ["page", "bridge", "restore page", "restore bridge"]);
    assert.deepEqual(f.words, { page: "before", bridge: "before" });
    assert.deepEqual(placed(f.check), ["/cgi/lock-page page:differs", "/api/net/lock bridge:differs", "/cgi/lock-page restore:applied", "/api/net/lock restore:applied"]);

    // Only the place that changed is written back
    const one = twoPlaces({ page: (set) => set("odd"), bridge: () => undefined });
    assert.deepEqual(await sendInForms(one.run), { took: false, form: null, state: "before" });
    assert.deepEqual(one.sent, ["page", "bridge", "restore page"]);
  });

  it("leaves a place it cannot write back as it reads, and says the mismatch", async () => {
    const f = twoPlaces({ page: (set) => set("odd"), bridge: () => undefined, pageRestore: null });
    assert.deepEqual(await sendInForms(f.run), { took: false, form: null, state: "odd" });
    assert.deepEqual(f.sent, ["page", "bridge"]);
  });

  it("writes the changed place back when another one stops the run, and says that one could not be read", async () => {
    const f = twoPlaces({ page: (set) => set("odd"), bridge: refuse("-1") });
    f.run.read = async () => null;
    assert.deepEqual(await sendInForms(f.run), { took: null, form: null, state: null });
    assert.deepEqual(f.sent, ["page", "bridge", "restore page"]);
    assert.deepEqual(placed(f.check), ["/cgi/lock-page page:differs", "/api/net/lock bridge:unknown", "/cgi/lock-page restore:applied"]);

    // A place known to read otherwise is a mismatch, whatever the other one says
    const stuck = twoPlaces({ page: (set) => set("odd"), bridge: () => undefined, pageRestore: null });
    stuck.run.read = async () => null;
    assert.deepEqual(await sendInForms(stuck.run), { took: false, form: null, state: "odd" });
  });
});

describe("written forms: a brand's driver asks what its router took before through the write's check", () => {
  const forms = [{ name: "page" }, { name: "bridge" }, { name: "legacy" }];
  const names = (list: ReadonlyArray<{ name: string }>): string[] => list.map((form) => form.name);

  it("puts the form that took on this model before first, and notes the one that takes now", () => {
    const check = newWriteCheck();
    const noted: string[] = [];
    bindFormMemory(check, { known: (kind) => (kind === "cell-lock" ? "bridge" : null), took: (kind, form) => noted.push(`${kind}=${form}`) });
    assert.deepEqual(names(formsInOrder(check, "cell-lock", forms)), ["bridge", "page", "legacy"]);
    assert.deepEqual(names(formsInOrder(check, "band-lock", forms)), ["page", "bridge", "legacy"], "another write has its own memory");
    tookForm(check, "cell-lock")("legacy");
    assert.deepEqual(noted, ["cell-lock=legacy"]);
  });

  it("keeps the order on record where nothing is remembered, the form is gone, or the write has no memory", () => {
    const check = newWriteCheck();
    bindFormMemory(check, { known: () => "a form of an older release", took: () => undefined });
    assert.deepEqual(names(formsInOrder(check, "cell-lock", forms)), ["page", "bridge", "legacy"]);
    const bare = newWriteCheck();
    bindFormMemory(bare, undefined);
    assert.deepEqual(names(formsInOrder(bare, "cell-lock", forms)), ["page", "bridge", "legacy"]);
    assert.doesNotThrow(() => tookForm(bare, "cell-lock")("page"));
  });

  it("is tied to the check of every write that reaches a brand's driver session", async () => {
    const session = new DriverRouterSession({ family: "pinsu" } as unknown as DriverSession, { device: new DeviceAccess({ family: "pinsu" }), noteRouterModel: () => undefined, readSection: (_section, read) => read(), latestTelemetry: () => null }, new CounterRates());
    const noted: string[] = [];
    const write = { generic: true, lteBands: null, check: newWriteCheck(), forms: { known: () => "legacy", took: (kind: string, form: string) => void noted.push(`${kind}=${form}`) } };
    // What the driver's own write method would do with the check it is handed
    const order = await session.guardWrite(write, () => undefined, async () => {
      tookForm(write.check, "network-mode")("bridge");
      return names(formsInOrder(write.check, "network-mode", forms));
    });
    assert.deepEqual(order, ["legacy", "page", "bridge"]);
    assert.deepEqual(noted, ["network-mode=bridge"]);
  });
});

describe("written forms: what a write's record keeps", () => {
  it("notes each attempt without any value, keeps only a router code, and stops at the limit", () => {
    const check = newWriteCheck();
    noteFormAttempt(check, "/api/net/lock-freq", "mask", "refused", "-1");
    noteFormAttempt(check, "/api/net/lock-freq", "decimal", "applied", "not a code");
    assert.deepEqual(check.forms, [
      { endpoint: "/api/net/lock-freq", form: "mask", result: "refused", code: "-1" },
      { endpoint: "/api/net/lock-freq", form: "decimal", result: "applied", code: null },
    ]);
    assert.equal(formAttemptsText(check.forms), "mask (-1), decimal (applied)");
    assert.equal(formAttemptsText(undefined), "");
    for (let i = 0; i < MAX_FORM_ATTEMPTS + 3; i++) noteFormAttempt(check, "/api/net/lock-freq", "mask", "no_effect", null);
    assert.equal(check.forms?.length, MAX_FORM_ATTEMPTS);
  });

  it("joins the attempts of a write in parts", () => {
    const whole = newWriteCheck();
    const first = newWriteCheck();
    const second = newWriteCheck();
    first.endpoints.push("/api/net/net-mode");
    Object.assign(first, { readback: "match" });
    second.endpoints.push("/api/net/lock-freq");
    noteFormAttempt(second, "/api/net/lock-freq", "mask", "refused", "-1");
    noteFormAttempt(second, "/api/net/lock-freq", "decimal", "applied", null);
    Object.assign(second, { readback: "match" });
    mergeWriteChecks(whole, [first, second]);
    assert.deepEqual(whole.endpoints, ["/api/net/net-mode", "/api/net/lock-freq"]);
    assert.deepEqual(whole.forms?.map((a) => a.form), ["mask", "decimal"]);
    assert.equal(whole.readback, "match");
  });

  it("reads a stored record with or without attempts, and drops one whose attempts are not names and codes", () => {
    const record = {
      id: "0e0e1c3c-6d3c-4d0a-9e83-0d3a1b1f0a01", atIso: "2026-12-24T10:00:00.000Z", action: "lock_cell", feature: "cellLock", model: "H165-383",
      endpoints: ["/api/net/lock-freq"], outcome: "applied", code: null, readback: "match", reason: null,
    };
    assert.equal(isWriteResultRecord(record), true);
    const attempt = { endpoint: "/api/net/lock-freq", form: "decimal", result: "applied", code: null };
    assert.equal(isWriteResultRecord({ ...record, forms: [{ ...attempt, form: "mask", result: "refused", code: "-1" }, attempt] }), true);
    for (const forms of [
      "decimal",
      [null],
      [{ ...attempt, form: "B3,B7" }],
      [{ ...attempt, result: "maybe" }],
      [{ ...attempt, code: "refused by the router" }],
      [{ ...attempt, endpoint: "http://192.168.8.1/api/net/lock-freq" }],
      Array.from({ length: MAX_FORM_ATTEMPTS + 1 }, () => attempt),
    ]) assert.equal(isWriteResultRecord({ ...record, forms }), false, JSON.stringify(forms).slice(0, 60));
  });

  it("remembers one form per model and write, the newest last, and only names", () => {
    const first = withKnownForm([], { model: "H165-383", kind: "lock-freq", form: "mask" });
    const second = withKnownForm(first, { model: "B535-232", kind: "lock-freq", form: "mask" });
    const third = withKnownForm(second, { model: "H165-383", kind: "lock-freq", form: "decimal" });
    assert.deepEqual(third, [{ model: "B535-232", kind: "lock-freq", form: "mask" }, { model: "H165-383", kind: "lock-freq", form: "decimal" }]);
    for (const entry of [
      { model: "?", kind: "lock-freq", form: "mask" },
      { model: "H165-383", kind: "Lock Freq", form: "mask" },
      { model: "H165-383", kind: "lock-freq", form: "20000000000000000000" },
      { model: "<b>", kind: "lock-freq", form: "mask" },
    ]) {
      assert.equal(isKnownWriteForm(entry), false, JSON.stringify(entry));
      assert.deepEqual(withKnownForm(third, entry), third);
    }
    assert.equal(isKnownWriteForm(null), false);
    assert.equal(isKnownWriteForm("mask"), false);
    let many = third;
    for (let i = 0; i < MAX_KNOWN_FORMS + 5; i++) many = withKnownForm(many, { model: `B${500 + i}-232`, kind: "lock-freq", form: "mask" });
    assert.equal(many.length, MAX_KNOWN_FORMS);
    assert.equal(many.at(-1)?.model, `B${500 + MAX_KNOWN_FORMS + 4}-232`);
  });
});

// ---------------------------------------------------------------------------------------------
// The lock on net/lock-freq

const ADVERTISED = [1, 3, 7, 8, 20, 32, 66];
const strip = (xml: string): string => xml.replace(/^<\?xml[^>]*\?>/, "");
const LOCK_FREQ = "/api/net/lock-freq";

/** The band checks of an unverified model with both forms on record, `first` leading; the forms that took are collected. */
function twoForms(first: AllBandsForm) {
  const took: AllBandsForm[] = [];
  const bands = hilinkLockBands(ADVERTISED, first === "decimal" ? "decimal" : undefined, { forms: lockFreqForms(first === "decimal", null), onForm: (form) => took.push(form) });
  return { bands, took };
}
const MASK = hilinkLockBands(ADVERTISED);
const DECIMAL = hilinkLockBands(ADVERTISED, "decimal");

function router(writes: FamilyWrites, extra: Partial<CpeFamilyOptions> = {}, wrap?: (inner: typeof fetch) => typeof fetch) {
  const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H165-383", firmware: "4.4.0.1(H1600SP1C983)", writes, ...extra });
  const fetchImpl = wrap ? wrap(cpe.fetchImpl) : cpe.fetchImpl;
  const client = new HuaweiCpeClient({ cpeUrl: "http://192.168.8.1", cpePassword: cpe.password, fetchImpl, requestTimeoutMs: 2000 });
  /** One session; the requests it sent between login and logout. */
  const session = async <T>(fn: (s: EphemeralCpeSession) => Promise<T>): Promise<{ value: T; inside: string[] }> => {
    const start = cpe.stats.requests.length;
    const value = await client.withSession(fn);
    const sent = cpe.stats.requests.slice(start).map((r) => `${r.method} ${r.path}`);
    const from = sent.findIndex((r) => r === "POST /api/user/login") + 1;
    const to = sent.lastIndexOf("POST /api/user/logout");
    return { value: value as T, inside: sent.slice(from, to).filter((r) => r !== "GET /api/webserver/token") };
  };
  const posts = (): string[] => cpe.stats.writes.filter((w) => w.path === LOCK_FREQ).map((w) => strip(w.body));
  return { cpe, session, posts };
}

describe("written forms: the two forms of all_bands", () => {
  it("orders them: the form that took on this model before, else the one on record for it", () => {
    assert.deepEqual(lockFreqForms(false, null), ["mask", "decimal"]);
    assert.deepEqual(lockFreqForms(true, null), ["decimal", "mask"]);
    assert.deepEqual(lockFreqForms(false, "decimal"), ["decimal", "mask"]);
    assert.deepEqual(lockFreqForms(true, "mask"), ["mask", "decimal"]);
    assert.deepEqual(lockFreqForms(false, "something else"), ["mask", "decimal"]);
  });

  it("sends the form a report confirmed on the model alone, whatever was remembered or is on record", () => {
    assert.deepEqual(lockFreqForms(true, null, "decimal"), ["decimal"]);
    assert.deepEqual(lockFreqForms(false, "mask", "decimal"), ["decimal"]);
    assert.deepEqual(lockFreqForms(true, "decimal", null), ["decimal", "mask"]);
    // The H165-383 of #71: the list, on that model alone
    assert.equal(confirmedAllBands("H165-383"), "decimal");
    assert.equal(confirmedAllBands(" h165-383 "), "decimal");
    for (const model of ["H165-381", "H155-381", "H168-383", "H138-380", "", null, undefined]) assert.equal(confirmedAllBands(model), null, String(model));
  });

  it("leads with the list on every identified model but the H168 series, whose one record is the mask", () => {
    for (const model of ["H155-381", "H153-381", "H158-381", "H165-383", "h165-381", " H165-383 ", "H138-380", "B535-232", "H1650-383"]) assert.equal(listAllBands(model), true, model);
    for (const model of ["H168-383", "H168-381", " h168-386 ", "", "  ", null, undefined]) assert.equal(listAllBands(model), false, String(model));
    // Which form leads says nothing about 4G bands: they go on lock-freq only where the model's own page writes them there
    assert.equal(lteOnLockFreq("H165-383"), false);
    assert.equal(lteOnLockFreq("H138-380"), false);
  });

  it("gives the H168-383 and a router with one form on record that one form only", () => {
    assert.deepEqual(lockBandForms(H168_383_LOCK_BANDS), ["mask"]);
    assert.deepEqual(lockBandForms(MASK), ["mask"]);
    assert.deepEqual(lockBandForms(DECIMAL), ["decimal"]);
    assert.deepEqual(lockBandForms({ ...MASK, forms: [] }), ["mask"]);
    assert.deepEqual(lockBandForms(twoForms("decimal").bands), ["decimal", "mask"]);
    assert.equal(inAllBandsForm(MASK, "decimal").allBands, "decimal");
    assert.equal(inAllBandsForm(DECIMAL, "mask").allBands, undefined);
    assert.equal(buildNrBandLockXml([78], inAllBandsForm(twoForms("mask").bands, "decimal")), buildNrBandLockXml([78], DECIMAL));
  });
});

describe("written forms: a lock on a router that reads one form of all_bands", () => {
  it("locks 5G bands in the decimal form after the mask was refused, and says so in the write's check", async () => {
    const { cpe, session, posts } = router({ shared: { allBands: "decimal" } });
    const { bands, took } = twoForms("mask");
    const check = newWriteCheck();
    radio.waits.length = 0;
    const { inside } = await session((s) => checkedNrBandLock(s, check, [78, 28], bands));
    // The refused form is read four times, 4 s apart, before the next goes out; the one that shows is read once
    const read = "GET /api/net/lock-freq";
    assert.deepEqual(inside, [read, "POST /api/net/lock-freq", read, read, read, read, "POST /api/net/lock-freq", read]);
    assert.deepEqual(radio.waits, [4000, 4000, 4000]);
    assert.deepEqual(posts(), [strip(buildNrBandLockXml([78, 28], MASK)), strip(buildNrBandLockXml([78, 28], DECIMAL))]);
    assert.match(posts()[1] ?? "", /<all_bands>28,78<\/all_bands>/);
    assert.deepEqual(check, {
      endpoints: [LOCK_FREQ],
      readback: "match",
      reason: null,
      forms: [
        { endpoint: LOCK_FREQ, form: "mask", result: "refused", code: "-1" },
        { endpoint: LOCK_FREQ, form: "decimal", result: "applied", code: null },
      ],
    });
    assert.deepEqual(took, ["decimal"]);
    assert.deepEqual(cpe.settings.lockFreq.nr, { mode: 3, entries: [{ band: 28 }, { band: 78 }] });
  });

  it("locks a 4G cell and a 5G cell the same way", async () => {
    const { cpe, session, posts } = router({ shared: { allBands: "decimal" } });
    const lte = twoForms("mask");
    const lteCheck = newWriteCheck();
    const { value: state } = await session((s) => checkedCellLock(s, lteCheck, { rat: "LTE", band: 3, arfcn: 1850, pci: 142 }, lte.bands));
    assert.deepEqual(posts(), [strip(buildLteCellLockXml({ band: 3, earfcn: 1850, pci: 142 }, MASK)), strip(buildLteCellLockXml({ band: 3, earfcn: 1850, pci: 142 }, DECIMAL))]);
    assert.deepEqual(lteCheck.forms?.map((a) => `${a.form}:${a.result}:${a.code ?? ""}`), ["mask:refused:-1", "decimal:applied:"]);
    assert.equal(lteCheck.readback, "match");
    assert.deepEqual([state.mode, state.cellLock?.rat, state.cellLock?.band, state.cellLock?.arfcn, state.cellLock?.pci], ["cell_lock", "LTE", 3, 1850, 142]);
    assert.deepEqual(cpe.settings.lockFreq.lte, { mode: 2, entries: [{ band: 3, freq: 1850, pci: 142 }] });

    const nr = twoForms("mask");
    const nrCheck = newWriteCheck();
    await session((s) => checkedCellLock(s, nrCheck, { rat: "NR", band: 78, arfcn: 650000, pci: 211 }, nr.bands));
    assert.equal(posts().at(-1), strip(buildNrCellLockXml({ band: 78, nrArfcn: 650000, pci: 211 }, DECIMAL)));
    assert.equal(nrCheck.readback, "match");
    assert.deepEqual(nr.took, ["decimal"]);
    assert.deepEqual(cpe.settings.lockFreq.nr, { mode: 2, entries: [{ band: 78, freq: 650000, pci: 211 }] });
  });

  it("sends the form that took before first, and then nothing else", async () => {
    const { session, posts } = router({ shared: { allBands: "decimal" } });
    const took: AllBandsForm[] = [];
    const bands = hilinkLockBands(ADVERTISED, "decimal", { forms: lockFreqForms(false, "decimal"), onForm: (form) => took.push(form) });
    const check = newWriteCheck();
    const { inside } = await session((s) => checkedNrBandLock(s, check, [78], bands));
    assert.deepEqual(inside, ["GET /api/net/lock-freq", "POST /api/net/lock-freq", "GET /api/net/lock-freq"]);
    assert.deepEqual(posts(), [strip(buildNrBandLockXml([78], DECIMAL))]);
    assert.deepEqual(check.forms, [{ endpoint: LOCK_FREQ, form: "decimal", result: "applied", code: null }]);
    assert.deepEqual(took, ["decimal"]);
  });

  it("falls back to the mask where a router whose page writes the list reads the mask", async () => {
    const { session, posts } = router({ shared: { allBands: "mask" } });
    const { bands, took } = twoForms("decimal");
    const check = newWriteCheck();
    await session((s) => checkedNrBandLock(s, check, [78], bands));
    assert.deepEqual(posts(), [strip(buildNrBandLockXml([78], DECIMAL)), strip(buildNrBandLockXml([78], MASK))]);
    assert.deepEqual(took, ["mask"]);
    assert.equal(check.readback, "match");
  });

  it("sends one request, and learns nothing about the form, where the bands read the same in both or the write names none", async () => {
    const { session, posts } = router({ shared: { allBands: "decimal" } });
    const { bands, took } = twoForms("mask");
    // n1 is `1` as a mask and as a list
    const same = newWriteCheck();
    await session((s) => checkedNrBandLock(s, same, [1], bands));
    assert.equal(posts().length, 1);
    assert.deepEqual(same, { endpoints: [LOCK_FREQ], readback: "match", reason: null });
    // The unlock names no band
    const off = newWriteCheck();
    await session((s) => checkedNrBandLock(s, off, "all", bands));
    assert.deepEqual(posts().slice(1), [strip(buildUnlockAllLocksXml())]);
    assert.deepEqual(off, { endpoints: [LOCK_FREQ], readback: "match", reason: null });
    assert.deepEqual(took, []);
  });

  it("checks the bands before anything is sent, in whichever form comes first", async () => {
    const { session, posts, cpe } = router({ shared: {} });
    const before = cpe.stats.requests.length;
    await assert.rejects(session((s) => checkedNrBandLock(s, newWriteCheck(), [200], twoForms("mask").bands)), /not a 3GPP band/);
    assert.deepEqual(cpe.stats.requests.slice(before).map((r) => r.path).filter((p) => p === LOCK_FREQ), []);
    await assert.rejects(session((s) => checkedCellLock(s, newWriteCheck(), { rat: "LTE", band: 28, arfcn: 9300, pci: 1 }, twoForms("mask").bands)));
    assert.deepEqual(posts(), []);
  });
});

describe("written forms: a lock no form of which the router took", () => {
  it("fails with the router's code and both forms when it refuses both, and writes nothing back", async () => {
    const { session, posts, cpe } = router({ shared: {}, errors: { [LOCK_FREQ]: "-1" } });
    const { bands, took } = twoForms("mask");
    const check = newWriteCheck();
    await assert.rejects(
      session((s) => checkedNrBandLock(s, check, [78], bands)),
      (err) => err instanceof CpeApiError && err.code === "-1" && /forms tried: mask \(-1\), decimal \(-1\); the setting reads as it did before/.test(err.message)
    );
    assert.equal(posts().length, 2, "each form once, no write-back of a lock that never changed");
    assert.deepEqual(check.forms?.map((a) => a.result), ["refused", "refused"]);
    assert.deepEqual(took, []);
    assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
  });

  it("calls a lock the router answered and ignored in every form a mismatch", async () => {
    const { session, posts } = router({ shared: {}, ignore: true });
    const check = newWriteCheck();
    await session((s) => checkedCellLock(s, check, { rat: "LTE", band: 3, arfcn: 1850, pci: 142 }, twoForms("mask").bands));
    assert.equal(posts().length, 3);
    assert.deepEqual([check.readback, check.reason], ["mismatch", "differs"]);
    assert.deepEqual(check.forms?.map((a) => `${a.form}:${a.result}`), ["mask:no_effect", "decimal:no_effect", "decimal-both:no_effect"]);
    assert.equal(ignoredFrequency(check), true, "the lock reads as before: nothing to roll back");
  });

  it("writes the lock from before back when the attempts left another lock, and says so", async () => {
    let odd = true;
    const { cpe, session, posts } = router({
      shared: {},
      // The router answers OK to a 5G band lock and locks another band
      modelWrite: (p, xml) => {
        if (p !== LOCK_FREQ || !odd || !xml.includes("<lock_mode>3</lock_mode>")) return undefined;
        cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 41 }] };
        return true;
      },
    });
    cpe.settings.lockFreq.lte = { mode: 2, entries: [{ band: 1, freq: 300, pci: 211 }] };
    const check = newWriteCheck();
    await session((s) => checkedNrBandLock(s, check, [78], twoForms("mask").bands));
    odd = false;
    assert.equal(posts().length, 3, "both forms, then the lock from before");
    assert.match(posts()[2] ?? "", /^<request><lte_info><lock_mode>2<\/lock_mode><freq_infos><freq_info><band>1<\/band><freq>300<\/freq><pci>211<\/pci><\/freq_info><\/freq_infos><all_bands><\/all_bands><\/lte_info><nr_info><lock_mode>0<\/lock_mode><freq_infos><\/freq_infos><all_bands><\/all_bands><\/nr_info><\/request>$/);
    assert.deepEqual(check.forms?.map((a) => `${a.form}:${a.result}`), ["mask:differs", "decimal:differs", "restore:applied"]);
    assert.deepEqual([check.readback, check.reason], ["mismatch", "differs"]);
    assert.deepEqual(cpe.settings.lockFreq, { lte: { mode: 2, entries: [{ band: 1, freq: 300, pci: 211 }] }, nr: { mode: 0, entries: [] } });
    assert.equal(ignoredFrequency(check), true);
  });

  it("leaves a lock it would not write back as it reads", async () => {
    const { cpe, session, posts } = router({
      shared: {},
      modelWrite: (p, xml) => {
        if (p !== LOCK_FREQ || !xml.includes("<lock_mode>3</lock_mode>")) return undefined;
        cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 41 }] };
        return true;
      },
    });
    // An all_bands FengSui would not write back as read
    cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 3 }], allBands: "LTE" };
    const check = newWriteCheck();
    await session((s) => checkedNrBandLock(s, check, [78], twoForms("mask").bands));
    assert.equal(posts().length, 2);
    assert.deepEqual(check.forms?.map((a) => `${a.form}:${a.result}`), ["mask:differs", "decimal:differs"]);
    assert.equal(check.readback, "mismatch");
    assert.equal(ignoredFrequency(check), false);
  });

  it("sends no other form when the read-back lacks the side it wrote", async () => {
    let written = false;
    const { session, posts } = router({ shared: { allBands: "decimal" } }, {}, (inner) => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const res = await inner(input, init);
      if (!url.endsWith(LOCK_FREQ)) return res;
      if ((init?.method ?? "GET") === "POST") {
        written = true;
        return res;
      }
      return written ? new Response((await res.text()).replace(/<nr_info>.*<\/nr_info>/, ""), { headers: res.headers }) : res;
    });
    const check = newWriteCheck();
    await assert.rejects(session((s) => checkedNrBandLock(s, check, [78], twoForms("mask").bands)), (err) => err instanceof CpeApiError && err.code === "-1");
    assert.equal(posts().length, 1);
    assert.deepEqual(check.forms, [{ endpoint: LOCK_FREQ, form: "mask", result: "unknown", code: "-1" }]);
  });

  it("counts the form as taken when the side it names reads as asked and only the other side does not", async () => {
    // The 5G lock is in, the 4G cell lock the request also takes off stays: the form is known, the write a mismatch
    const { cpe, session, posts } = router({
      shared: {},
      modelWrite: (p, xml) => {
        if (p !== LOCK_FREQ || !xml.includes("<lock_mode>3</lock_mode>")) return undefined;
        cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 78 }] };
        return true;
      },
    });
    cpe.settings.lockFreq.lte = { mode: 2, entries: [{ band: 1, freq: 300, pci: 211 }] };
    const { bands, took } = twoForms("mask");
    const check = newWriteCheck();
    await session((s) => checkedNrBandLock(s, check, [78], bands));
    assert.equal(posts().length, 1);
    assert.deepEqual(check.forms, [{ endpoint: LOCK_FREQ, form: "mask", result: "applied", code: null }]);
    assert.deepEqual([check.readback, check.reason], ["mismatch", "differs"]);
    assert.deepEqual(took, ["mask"]);
  });

  it("reads back after a request that timed out, and sends nothing more when it had arrived", async () => {
    let dropped = false;
    const { session, posts, cpe } = router({ shared: { allBands: "mask" } }, {}, (inner) => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const res = await inner(input, init);
      if (url.endsWith(LOCK_FREQ) && init?.method === "POST" && !dropped) {
        dropped = true;
        throw new Error("fetch failed");
      }
      return res;
    });
    const { bands, took } = twoForms("mask");
    const check = newWriteCheck();
    await session((s) => checkedNrBandLock(s, check, [78], bands));
    assert.equal(posts().length, 1);
    assert.deepEqual(check.forms, [{ endpoint: LOCK_FREQ, form: "mask", result: "applied", code: null }]);
    assert.equal(check.readback, "match");
    assert.deepEqual(took, ["mask"]);
    assert.equal(cpe.settings.lockFreq.nr?.mode, 3);
  });

  it("gives a form the router answered with -1 time to show: a lock that shows some seconds later is that form's, and no other goes out", async () => {
    // The router answers -1 and applies the lock all the same; the lock reads as before for the first two reads after it
    let before: string | null = null;
    let stale = 0;
    const { session, posts, cpe } = router({ shared: { allBands: "mask" } }, {}, (inner) => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const res = await inner(input, init);
      if (!url.endsWith(LOCK_FREQ)) return res;
      const answer = (body: string): Response => new Response(body, { status: res.status, headers: res.headers });
      if (init?.method === "POST") {
        stale = 2;
        return answer("<error><code>-1</code><message></message></error>");
      }
      const body = await res.text();
      before ??= body;
      if (stale === 0) return answer(body);
      stale -= 1;
      return answer(before);
    });
    const { bands, took } = twoForms("mask");
    const check = newWriteCheck();
    radio.waits.length = 0;
    const { inside } = await session((s) => checkedNrBandLock(s, check, [78, 28], bands));
    const read = "GET /api/net/lock-freq";
    assert.deepEqual(inside, [read, "POST /api/net/lock-freq", read, read, read]);
    assert.deepEqual(radio.waits, [4000, 4000]);
    assert.equal(posts().length, 1, "the decimal form never went out on top of a lock still being applied");
    assert.deepEqual(check.forms, [{ endpoint: LOCK_FREQ, form: "mask", result: "applied", code: "-1" }]);
    assert.equal(check.readback, "match");
    assert.deepEqual(took, ["mask"]);
    assert.deepEqual(cpe.settings.lockFreq.nr, { mode: 3, entries: [{ band: 28 }, { band: 78 }] });
  });
});

/** The band checks of the H165-383: the list a report confirmed on it, alone (`remembered`: what an earlier version noted). */
function confirmedForm(remembered: string | null = null) {
  const took: AllBandsForm[] = [];
  const forms = lockFreqForms(listAllBands("H165-383"), remembered, confirmedAllBands("H165-383"));
  return { bands: hilinkLockBands(ADVERTISED, "decimal", { forms, onForm: (form) => took.push(form) }), took };
}

/** `fetch` of a router that answers every lock with `-1` and holds it all the same, `stale` reads later. */
const refusedYetHeld = (stale: number) => (inner: typeof fetch): typeof fetch => {
  let before: string | null = null;
  let left = 0;
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const res = await inner(input, init);
    if (!url.endsWith(LOCK_FREQ)) return res;
    const answer = (body: string): Response => new Response(body, { status: res.status, headers: res.headers });
    if (init?.method === "POST") {
      left = stale;
      return answer("<error><code>-1</code><message></message></error>");
    }
    const body = await res.text();
    before ??= body;
    if (left === 0) return answer(body);
    left -= 1;
    return answer(before);
  };
};

describe("written forms: a lock in the one form a report confirmed (the H165-383 of #71)", () => {
  it("sends the list once, reads it back, and names the form in the write's check", async () => {
    const { cpe, session, posts } = router({ shared: { allBands: "decimal" } });
    // An earlier version may have noted the mask for this model: it is not sent
    const { bands, took } = confirmedForm("mask");
    const check = newWriteCheck();
    const { inside } = await session((s) => checkedNrBandLock(s, check, [78, 28], bands));
    assert.deepEqual(inside, ["GET /api/net/lock-freq", "POST /api/net/lock-freq", "GET /api/net/lock-freq"]);
    assert.deepEqual(posts(), [strip(buildNrBandLockXml([78, 28], DECIMAL))]);
    assert.deepEqual(check, { endpoints: [LOCK_FREQ], readback: "match", reason: null, forms: [{ endpoint: LOCK_FREQ, form: "decimal", result: "applied", code: null }] });
    assert.deepEqual(took, ["decimal"]);
    assert.deepEqual(cpe.settings.lockFreq.nr, { mode: 3, entries: [{ band: 28 }, { band: 78 }] });

    const cell = newWriteCheck();
    await session((s) => checkedCellLock(s, cell, { rat: "NR", band: 78, arfcn: 650000, pci: 211 }, confirmedForm().bands));
    assert.deepEqual(posts().slice(1), [strip(buildNrCellLockXml({ band: 78, nrArfcn: 650000, pci: 211 }, DECIMAL))]);
    assert.deepEqual(cell.forms, [{ endpoint: LOCK_FREQ, form: "decimal", result: "applied", code: null }]);
    assert.equal(cell.readback, "match");
  });

  it("takes a 4G cell lock the router answered with -1 and held a few seconds later, and keeps the code", async () => {
    // What that H165-383 did: -1 to the request, the lock in place two reads later
    const { cpe, session, posts } = router({ shared: { allBands: "decimal" } }, {}, refusedYetHeld(2));
    const { bands, took } = confirmedForm();
    const check = newWriteCheck();
    radio.waits.length = 0;
    const { value: state, inside } = await session((s) => checkedCellLock(s, check, { rat: "LTE", band: 3, arfcn: 1850, pci: 142 }, bands));
    const read = "GET /api/net/lock-freq";
    assert.deepEqual(inside, [read, "POST /api/net/lock-freq", read, read, read]);
    assert.deepEqual(radio.waits, [4000, 4000]);
    // The list alone: no mask, and no second request naming an idle 5G side
    assert.deepEqual(posts(), [strip(buildLteCellLockXml({ band: 3, earfcn: 1850, pci: 142 }, DECIMAL))]);
    assert.deepEqual(check.forms, [{ endpoint: LOCK_FREQ, form: "decimal", result: "applied", code: "-1" }]);
    assert.equal(check.readback, "match");
    assert.deepEqual(took, ["decimal"]);
    assert.deepEqual([state.mode, state.cellLock?.band, state.cellLock?.arfcn, state.cellLock?.pci], ["cell_lock", 3, 1850, 142]);
    assert.deepEqual(cpe.settings.lockFreq.lte, { mode: 2, entries: [{ band: 3, freq: 1850, pci: 142 }] });
  });

  it("fails with the router's code once the lock still reads as before, and sends no other form", async () => {
    const { cpe, session, posts } = router({ shared: {}, errors: { [LOCK_FREQ]: "-1" } });
    const { bands, took } = confirmedForm();
    const check = newWriteCheck();
    radio.waits.length = 0;
    const sent = cpe.stats.requests.length;
    await assert.rejects(
      session((s) => checkedCellLock(s, check, { rat: "LTE", band: 3, arfcn: 1850, pci: 142 }, bands)),
      (err) => err instanceof CpeApiError && err.code === "-1" && /forms tried: decimal \(-1\); the setting reads as it did before/.test(err.message)
    );
    assert.equal(posts().length, 1, "the list once: no mask, no write-back of a lock that never changed");
    // Read four times, 4 s apart, before it counts as refused
    assert.equal(cpe.stats.requests.slice(sent).filter((r) => r.method === "GET" && r.path === LOCK_FREQ).length, 5);
    assert.deepEqual(radio.waits, [4000, 4000, 4000]);
    assert.deepEqual(check.forms, [{ endpoint: LOCK_FREQ, form: "decimal", result: "refused", code: "-1" }]);
    assert.deepEqual(took, []);
    assert.equal(cpe.settings.lockFreq.lte.mode, 0);
  });

  it("calls a lock the router answered and ignored a mismatch, after the same wait", async () => {
    const { session, posts } = router({ shared: {}, ignore: true });
    const check = newWriteCheck();
    await session((s) => checkedNrBandLock(s, check, [78], confirmedForm().bands));
    assert.equal(posts().length, 1);
    assert.deepEqual([check.readback, check.reason], ["mismatch", "differs"]);
    assert.deepEqual(check.forms, [{ endpoint: LOCK_FREQ, form: "decimal", result: "no_effect", code: null }]);
  });

  it("sends the unlock as before: it names no band, so no form", async () => {
    const { cpe, session, posts } = router({ shared: { allBands: "decimal" } });
    const { bands, took } = confirmedForm();
    await session((s) => checkedNrBandLock(s, newWriteCheck(), [78], bands));
    const off = newWriteCheck();
    await session((s) => checkedNrBandLock(s, off, "all", bands));
    assert.deepEqual(posts().slice(1), [strip(buildUnlockAllLocksXml())]);
    assert.deepEqual(off, { endpoints: [LOCK_FREQ], readback: "match", reason: null });
    assert.deepEqual(took, ["decimal"]);
    assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
  });

  it("writes both sides in the list where one is locked to bands, and a side written back or released as before", async () => {
    const { cpe, session, posts } = router({ shared: { allBands: "decimal" } });
    const { bands, took } = confirmedForm();
    const lock = newWriteCheck();
    await session((s) => checkedLockFreqBands(s, lock, { nr: [78] }, bands));
    assert.match(posts()[0] ?? "", /<nr_info><lock_mode>3<\/lock_mode>.*<all_bands>78<\/all_bands><\/nr_info>/);
    assert.deepEqual(lock.forms, [{ endpoint: LOCK_FREQ, form: "decimal", result: "applied", code: null }]);
    // The band lock written back as read, then taken off: neither names a band in a form
    for (const target of ["cells", "all"] as const) {
      const check = newWriteCheck();
      const { inside } = await session((s) => checkedLockFreqBands(s, check, { nr: target }, bands));
      assert.deepEqual(inside, ["GET /api/net/lock-freq", "POST /api/net/lock-freq", "GET /api/net/lock-freq"], target);
      assert.deepEqual(check, { endpoints: [LOCK_FREQ], readback: "match", reason: null }, target);
    }
    assert.deepEqual(took, ["decimal"]);
    assert.equal(cpe.settings.lockFreq.nr?.mode, 0);
  });

  it("ends a release the router refused at its answer, without the wait a lock gets", async () => {
    let refusing = false;
    const { cpe, session, posts } = router({ shared: { allBands: "decimal" } }, {}, (inner) => async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!refusing || init?.method !== "POST" || !url.endsWith(LOCK_FREQ)) return inner(input, init);
      return new Response("<error><code>-1</code><message></message></error>", { headers: { "content-type": "text/xml" } });
    });
    const { bands } = confirmedForm();
    await session((s) => checkedLockFreqBands(s, newWriteCheck(), { nr: [78] }, bands));
    refusing = true;
    radio.waits.length = 0;
    const check = newWriteCheck();
    const sent = cpe.stats.requests.length;
    await assert.rejects(session((s) => checkedLockFreqBands(s, check, { nr: "all" }, bands)), (err) => err instanceof CpeApiError && err.code === "-1");
    assert.equal(posts().length, 1, "the refused release never reached the router's settings");
    assert.equal(cpe.stats.requests.slice(sent).filter((r) => r.method === "GET" && r.path === LOCK_FREQ).length, 1, "the read before it alone");
    assert.deepEqual(radio.waits, []);
    assert.equal(check.forms, undefined);
    assert.equal(cpe.settings.lockFreq.nr?.mode, 3);
  });
});

/** `fetch` with the answers to `GET net/lock-freq` changed once a lock was written (`edit`: the body, or an answer of its own). */
const afterWrite = (edit: (body: string) => string) => (inner: typeof fetch): typeof fetch => {
  let written = false;
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const res = await inner(input, init);
    if (!url.endsWith(LOCK_FREQ)) return res;
    if (init?.method === "POST") {
      written = true;
      return res;
    }
    return written ? new Response(edit(await res.text()), { headers: res.headers }) : res;
  };
};

describe("written forms: a lock whose read-back does not say", () => {
  it("calls a read-back without the locked side unknown, not a mismatch, and keeps what the router reported", async () => {
    const { session, posts } = router({ shared: {} }, {}, afterWrite((body) => body.replace(/<nr_info>.*<\/nr_info>/, "")));
    const check = newWriteCheck();
    await session((s) => checkedNrBandLock(s, check, [78], twoForms("mask").bands));
    assert.equal(posts().length, 1);
    assert.deepEqual([check.readback, check.reason], ["unknown", "unreadable"]);
    assert.deepEqual(check.forms?.map((a) => `${a.form}:${a.result}`), ["mask:unknown"]);
    assert.deepEqual([frequencyAfter(check)?.lte?.mode, frequencyAfter(check)?.nr], [0, null]);
  });

  it("does not take a missing side nobody named for a changed lock: the router's error, nothing written back", async () => {
    const { session, cpe } = router({ shared: {}, errors: { [LOCK_FREQ]: "-1" } }, {}, afterWrite((body) => body.replace(/<lte_info>.*<\/lte_info>/, "")));
    const check = newWriteCheck();
    await assert.rejects(session((s) => checkedNrBandLock(s, check, [78], twoForms("mask").bands)), (err) => err instanceof CpeApiError && err.code === "-1");
    assert.deepEqual(check.forms?.map((a) => `${a.form}:${a.result}:${a.code ?? ""}`), ["mask:unknown:-1"]);
    assert.equal(cpe.stats.requests.filter((r) => r.method === "POST" && r.path === LOCK_FREQ).length, 1);
  });

  it("writes the lock back when a form changed only the side the write did not name", async () => {
    const { cpe, session, posts } = router({
      shared: {},
      modelWrite: (p, xml) => {
        if (p !== LOCK_FREQ || !xml.includes("<lock_mode>3</lock_mode>")) return undefined;
        cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 20 }] };
        return true;
      },
    });
    const check = newWriteCheck();
    await session((s) => checkedNrBandLock(s, check, [78], twoForms("mask").bands));
    assert.equal(posts().length, 3);
    assert.deepEqual(check.forms?.map((a) => `${a.form}:${a.result}`), ["mask:differs", "decimal:differs", "restore:applied"]);
    assert.deepEqual(cpe.settings.lockFreq, { lte: { mode: 0, entries: [] }, nr: { mode: 0, entries: [] } });
  });

  it("limits each read-back to 3 s and starts no second form after 20 s, so the write-back fits the session", async () => {
    // The first form locks another band, and every read after a write hangs to its limit but the last of its four
    const { cpe, session, posts } = router({
      shared: {},
      modelWrite: (p, xml) => {
        if (p !== LOCK_FREQ || !xml.includes("<lock_mode>3</lock_mode>")) return undefined;
        cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 41 }] };
        return true;
      },
    });
    const realNow = Date.now;
    const realGet = EphemeralCpeSession.prototype.get;
    let hung = 0;
    let reads = 0;
    let written = 0;
    radio.waits.length = 0;
    const spent = (): number => hung + radio.waits.reduce((sum, ms) => sum + ms, 0);
    const clock = mock.method(Date, "now", () => realNow() + spent());
    const get = mock.method(EphemeralCpeSession.prototype, "get", async function (this: EphemeralCpeSession, ...args: Parameters<EphemeralCpeSession["get"]>) {
      if (args[0] === LOCK_FREQ && posts().length > 0) {
        if (posts().length !== written) reads = 0;
        written = posts().length;
        reads += 1;
        if (reads < 4) {
          hung += args[2] ?? 15_000;
          throw new DOMException("The operation timed out", "TimeoutError");
        }
      }
      return await realGet.apply(this, args);
    });
    const check = newWriteCheck();
    try {
      await session((s) => checkedNrBandLock(s, check, [78], twoForms("mask").bands));
    } finally {
      get.mock.restore();
      clock.mock.restore();
    }
    assert.deepEqual(check.forms?.map((a) => `${a.form}:${a.result}`), ["mask:differs", "restore:applied"]);
    assert.equal(cpe.settings.lockFreq.nr?.mode, 0, "the lock from before is back");
    assert.equal(spent(), 2 * (3 * 3_000 + 3 * 4_000), "42 s of a session's 90 s");
  });
});

describe("written forms: locks on a model whose 4G bands are on lock-freq too", () => {
  /** An H155 whose router locks B20 whatever 4G band it is asked for. */
  function oddH155() {
    const fx = router({
      shared: {},
      modelWrite: (p, xml) => {
        if (p !== LOCK_FREQ || !xml.includes("<lock_mode>3</lock_mode>")) return undefined;
        fx.cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 20 }] };
        if (xml.includes("<nr_info>")) fx.cpe.settings.lockFreq.nr = { mode: 0, entries: [] };
        return true;
      },
    }, { model: "H155-381" });
    return fx;
  }

  it("leaves the side the router's page leaves out in this network mode out of the write-back too", async () => {
    const { cpe, session, posts } = oddH155();
    const check = newWriteCheck();
    await session((s) => checkedLockFreqBands(s, check, { lte: [3] }, twoForms("decimal").bands, { omit: "nr" }));
    assert.equal(posts().length, 3);
    assert.deepEqual(posts().filter((body) => body.includes("<nr_info>")), []);
    assert.deepEqual(check.forms?.map((a) => `${a.form}:${a.result}`), ["decimal:differs", "mask:differs", "restore:applied"]);
    assert.equal(cpe.settings.lockFreq.lte.mode, 0);
  });

  it("writes that side back where the write itself named it", async () => {
    const { cpe, session, posts } = oddH155();
    cpe.settings.lockFreq.nr = { mode: 2, entries: [{ band: 78, freq: 650000, pci: 211 }] };
    const check = newWriteCheck();
    await session((s) => checkedLockFreqBands(s, check, { lte: [3], nr: "all" }, twoForms("decimal").bands, { omit: "nr" }));
    assert.match(posts()[2] ?? "", /<nr_info><lock_mode>2<\/lock_mode>/);
    assert.deepEqual(cpe.settings.lockFreq.nr, { mode: 2, entries: [{ band: 78, freq: 650000, pci: 211 }] });
  });

  it("falls back to the mask for a band lock and a cell lock, the other side written back as read each time", async () => {
    const { cpe, session, posts } = router({ shared: { allBands: "mask" } }, { model: "H155-381" });
    const first = twoForms("decimal");
    const check = newWriteCheck();
    await session((s) => checkedLockFreqBands(s, check, { lte: [3, 7] }, first.bands));
    assert.equal(posts().length, 2);
    assert.match(posts()[0] ?? "", /<lte_info><lock_mode>3<\/lock_mode>.*<all_bands>3,7<\/all_bands><\/lte_info><nr_info><lock_mode>0<\/lock_mode>/);
    assert.match(posts()[1] ?? "", /<lte_info><lock_mode>3<\/lock_mode>.*<all_bands>44<\/all_bands><\/lte_info><nr_info><lock_mode>0<\/lock_mode>/);
    assert.deepEqual(check.forms?.map((a) => `${a.form}:${a.result}:${a.code ?? ""}`), ["decimal:refused:-1", "mask:applied:"]);
    assert.equal(check.readback, "match");
    assert.deepEqual(first.took, ["mask"]);
    assert.deepEqual(cpe.settings.lockFreq.lte, { mode: 3, entries: [{ band: 3 }, { band: 7 }] });

    const cell = twoForms("decimal");
    const cellCheck = newWriteCheck();
    await session((s) => checkedLockFreqCell(s, cellCheck, { rat: "NR", band: 78, arfcn: 650000, pci: 211 }, cell.bands));
    assert.deepEqual(cellCheck.forms?.map((a) => `${a.form}:${a.result}`), ["decimal:refused", "mask:applied"]);
    assert.equal(cellCheck.readback, "match");
    assert.deepEqual(cpe.settings.lockFreq.nr, { mode: 2, entries: [{ band: 78, freq: 650000, pci: 211 }] });
    assert.equal(cpe.settings.lockFreq.lte.mode, 3, "the 4G band lock stayed");
  });
});

// ---------------------------------------------------------------------------------------------
// Through the daemon: the record, the summary, the remembered form

const ENDPOINTS: Readonly<Record<string, string>> = {
  "/api/net/net-mode-list": "<response><LTEBandList><LTEBand><Name>LTE</Name><Value>200000000800800C5</Value></LTEBand></LTEBandList></response>",
  "/api/net/net-mode": "<response><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>200000000800800C5</LTEBand></response>",
  "/api/monitoring/traffic-statistics": "<response><CurrentConnectTime>3600</CurrentConnectTime></response>",
};

/** A model nobody confirmed a form on that leads with the mask and follows with the list: a sibling of the H168-383. */
const MASK_FIRST = "H168-381";
/** Any other model nobody confirmed a form on: the list leads, the mask follows. */
const UNCONFIRMED = "H138-380";

function daemon(writes: FamilyWrites, dir = tempDir("fengsui-forms-"), model = MASK_FIRST, wrap: (inner: typeof fetch) => typeof fetch = (inner) => inner) {
  const cpe = createCpeFamily({ login: "sha256", tokenFlow: "token", model, firmware: "4.4.0.1(H1600SP1C983)", endpoints: ENDPOINTS, writes });
  const stateStore = new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "forms_key" });
  stateStore.load();
  const core = createFengSuiCore({
    connection: mockConnection({ password: cpe.password, fetchImpl: wrap(cpe.fetchImpl) }, { requestTimeoutMs: 2000 }),
    stateStore,
    timeseries: new TimeSeriesRingBuffer({ retentionHours: 1 }),
    pollIntervalMs: 600_000,
    neighborScanIntervalMs: 600_000,
  });
  core.monitor.init();
  const applied: ControlAppliedEvent[] = [];
  core.scheduler.on("control:applied", (event: ControlAppliedEvent) => applied.push(event));
  const locks = (): string[] => cpe.stats.writes.filter((w) => w.path === LOCK_FREQ).map((w) => strip(w.body));
  return { cpe, core, stateStore, applied, locks, dir, stop: async () => await stopFengSuiCore(core) };
}

describe("written forms: through the daemon", () => {
  it("records the forms a lock went through, says them in its summary, and starts the next lock with the one that took", async () => {
    const fx = daemon({ shared: { allBands: "decimal" } });
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 211 });
      assert.deepEqual(fx.locks(), [strip(buildNrCellLockXml({ band: 78, nrArfcn: 650000, pci: 211 }, MASK)), strip(buildNrCellLockXml({ band: 78, nrArfcn: 650000, pci: 211 }, DECIMAL))]);
      const record = fx.core.scheduler.genericWrites.at(-1);
      assert.deepEqual([record?.action, record?.model, record?.outcome, record?.readback], ["lock_cell", MASK_FIRST, "applied", "match"]);
      assert.deepEqual(record?.forms, [
        { endpoint: LOCK_FREQ, form: "mask", result: "refused", code: "-1" },
        { endpoint: LOCK_FREQ, form: "decimal", result: "applied", code: null },
      ]);
      assert.match(fx.applied.at(-1)?.summaryEn ?? "", /read back: matches\) \(forms tried: mask refused \(-1\), decimal applied\)$/);
      assert.match(fx.applied.at(-1)?.summaryZh ?? "", /回读一致）（试过的写法：mask 被拒（-1）、decimal 生效）$/);
      assert.deepEqual(fx.stateStore.getState().knownWriteForms, [{ model: MASK_FIRST, kind: "lock-freq", form: "decimal" }]);

      // The next lock on this model: the list first, and nothing after it
      await fx.core.controls.lockBands({ nrBands: [78, 28] });
      assert.equal(fx.locks().length, 3);
      assert.equal(fx.locks()[2], strip(buildNrBandLockXml([78, 28], DECIMAL)));
      assert.deepEqual(fx.core.scheduler.genericWrites.at(-1)?.forms, [{ endpoint: LOCK_FREQ, form: "decimal", result: "applied", code: null }]);

      // The device report carries the attempts, and a copy of them
      const report = buildDeviceReport({ probe: null, apiErrors: { sinceIso: "2026-12-24T10:00:00.000Z", entries: [] }, fengsuiVersion: "0.0.0", generatedAtIso: "2026-12-24T10:00:00.000Z", writes: fx.core.scheduler.genericWrites });
      assert.deepEqual(report.writes.at(-2)?.forms?.map((a) => `${a.form}:${a.result}:${a.code ?? ""}`), ["mask:refused:-1", "decimal:applied:"]);
      assert.notEqual(report.writes.at(-2)?.forms, fx.stateStore.getState().genericWrites.at(-2)?.forms);
      assert.equal(JSON.stringify(report.writes).includes("650000"), false, "no value written");
    } finally {
      await fx.stop();
    }

    // After a restart the form is still known
    const again = daemon({ shared: { allBands: "decimal" } }, fx.dir);
    try {
      assert.ok(await again.core.monitor.identifyDevice());
      await again.core.controls.lockCell({ rat: "LTE", band: 3, arfcn: 1850, pci: 142 });
      assert.deepEqual(again.locks(), [strip(buildLteCellLockXml({ band: 3, earfcn: 1850, pci: 142 }, DECIMAL))]);
    } finally {
      await again.stop();
      removeTempDir(fx.dir);
    }
  });

  it("leads a model nobody reported on with the list, and follows with the mask where the router reads that alone", async () => {
    const fx = daemon({ shared: { allBands: "mask" } }, undefined, UNCONFIRMED);
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual(fx.locks(), [strip(buildNrBandLockXml([78], DECIMAL)), strip(buildNrBandLockXml([78], MASK))]);
      const record = fx.core.scheduler.genericWrites.at(-1);
      assert.deepEqual([record?.model, record?.outcome, record?.readback], [UNCONFIRMED, "applied", "match"]);
      assert.deepEqual(record?.forms?.map((a) => `${a.form}:${a.result}:${a.code ?? ""}`), ["decimal:refused:-1", "mask:applied:"]);
      assert.deepEqual(fx.stateStore.getState().knownWriteForms, [{ model: UNCONFIRMED, kind: "lock-freq", form: "mask" }]);
    } finally {
      await fx.stop();
      removeTempDir(fx.dir);
    }

    // Where the router reads the list, that one request is all
    const list = daemon({ shared: { allBands: "decimal" } }, undefined, UNCONFIRMED);
    try {
      assert.ok(await list.core.monitor.identifyDevice());
      await list.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual(list.locks(), [strip(buildNrBandLockXml([78], DECIMAL))]);
      assert.deepEqual(list.core.scheduler.genericWrites.at(-1)?.forms, [{ endpoint: LOCK_FREQ, form: "decimal", result: "applied", code: null }]);
    } finally {
      await list.stop();
      removeTempDir(list.dir);
    }
  });

  it("records a lock every form of which was refused as failed, with each form and code", async () => {
    const fx = daemon({ shared: {}, errors: { [LOCK_FREQ]: "-1" } });
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await assert.rejects(fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 211 }), /forms tried: mask \(-1\), decimal \(-1\)/);
      const record = fx.core.scheduler.genericWrites.at(-1);
      assert.deepEqual([record?.outcome, record?.code, record?.readback], ["failed", "-1", "none"]);
      assert.deepEqual(record?.forms?.map((a) => `${a.form}:${a.result}:${a.code ?? ""}`), ["mask:refused:-1", "decimal:refused:-1"]);
      assert.deepEqual(fx.stateStore.getState().knownWriteForms, []);
    } finally {
      await fx.stop();
      removeTempDir(fx.dir);
    }
  });

  it("says a mismatch after both forms, and the lock written back, in the summary", async () => {
    const fx = daemon({ shared: {}, ignore: true });
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 211 });
      assert.match(fx.applied.at(-1)?.summaryEn ?? "", /\(forms tried: mask no effect, decimal no effect\)$/);
      assert.match(fx.applied.at(-1)?.summaryZh ?? "", /（试过的写法：mask 没生效、decimal 没生效）$/);
      assert.equal(fx.core.scheduler.genericWrites.at(-1)?.readback, "mismatch");
    } finally {
      await fx.stop();
      removeTempDir(fx.dir);
    }
  });

  it("tells its listeners about a lock one form changed when the next could not be read back, instead of failing with a bare code", async () => {
    // The mask locks N41, the list is refused, and nothing can be read after that
    let broken = false;
    const fx = daemon({
      shared: {},
      modelWrite: (p, xml) => {
        if (p !== LOCK_FREQ || !xml.includes("<lock_mode>3</lock_mode>")) return undefined;
        if (xml.includes("<all_bands>78</all_bands>")) {
          broken = true;
          return "-1";
        }
        fx.cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 41 }] };
        return true;
      },
    }, undefined, undefined, afterWrite((body) => (broken ? "<error><code>100002</code><message></message></error>" : body)));
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.lockBands({ nrBands: [78] });
      const record = fx.core.scheduler.genericWrites.at(-1);
      assert.deepEqual(record?.forms?.map((a) => `${a.form}:${a.result}:${a.code ?? ""}`), ["mask:differs:", "decimal:unknown:-1", "restore:unknown:"]);
      assert.deepEqual([record?.outcome, record?.readback], ["applied", "unknown"]);
      assert.equal(fx.applied.length, 1, "control:applied, which opens the lock's watch");
      assert.equal(fx.locks().length, 3);
      assert.equal(fx.locks().at(-1), strip(buildUnlockAllLocksXml()), "the lock from before, once");
      assert.equal(fx.cpe.settings.lockFreq.nr?.mode, 0);
    } finally {
      await fx.stop();
      removeTempDir(fx.dir);
    }
  });

  it("sends no second form once its owner turned the write off while the first was given time", async () => {
    const fx = daemon({
      shared: {},
      modelWrite: (p) => {
        if (p !== LOCK_FREQ) return undefined;
        fx.core.scheduler.device.setDisabledWrites([{ model: MASK_FIRST, feature: "bandLock" }]);
        return "-1";
      },
    });
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await assert.rejects(fx.core.controls.lockBands({ nrBands: [78] }), PartialControlError);
      assert.equal(fx.cpe.stats.requests.filter((r) => r.method === "POST" && r.path === LOCK_FREQ).length, 1);
      assert.deepEqual(fx.core.scheduler.genericWrites.at(-1)?.forms?.map((a) => `${a.form}:${a.result}`), ["mask:refused"]);
    } finally {
      await fx.stop();
      removeTempDir(fx.dir);
    }
  });

  it("remembers nothing from a lock that already read as asked, and still reports it matching", async () => {
    const fx = daemon({ shared: {}, ignore: true });
    fx.cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 78 }] };
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.lockBands({ nrBands: [78] });
      const record = fx.core.scheduler.genericWrites.at(-1);
      assert.equal(record?.readback, "match");
      assert.deepEqual(record?.forms, [{ endpoint: LOCK_FREQ, form: "mask", result: "unknown", code: null }]);
      assert.deepEqual(fx.stateStore.getState().knownWriteForms, []);
    } finally {
      await fx.stop();
      removeTempDir(fx.dir);
    }
  });

  it("does not put the lock that cut the connection back when its rollback took on one side only", async () => {
    // B7 + N28 before, B3 + N78 cuts the connection; the rollback's 4G half goes in, its 5G half does not
    let half = false;
    const fx = daemon({
      shared: {},
      modelWrite: (p, xml) => {
        if (p !== LOCK_FREQ || !half) return undefined;
        const lte = /<lte_info>(.*)<\/lte_info>/.exec(xml)?.[1] ?? "";
        fx.cpe.settings.lockFreq.lte = { mode: 3, entries: [...lte.matchAll(/<band>(\d+)<\/band>/g)].map((m) => ({ band: Number(m[1]) })) };
        return true;
      },
    }, undefined, "H155-381");
    fx.cpe.settings.lockFreq.lte = { mode: 3, entries: [{ band: 7 }] };
    fx.cpe.settings.lockFreq.nr = { mode: 3, entries: [{ band: 28 }] };
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.lockBands({ lteBands: [3], nrBands: [78] });
      const sent = fx.locks().length;
      half = true;
      fx.cpe.setConnectionStatus("902");
      const lock = fx.core.controls.getPersistedLockState();
      await assert.rejects(
        fx.core.controls.rollBackLocks(lock.updatedAtIso, { lteMask: bandsToHexMask([7]), nrMask: bandsToHexMask([28]) }, "band", () => true, true),
        { name: "PartialRollbackConflict" }
      );
      assert.deepEqual(fx.core.scheduler.genericWrites.at(-1)?.forms?.map((a) => `${a.form}:${a.result}`), ["decimal:differs", "mask:differs"]);
      assert.equal(fx.locks().length - sent, 2, "each form once, nothing written back");
      assert.deepEqual(fx.cpe.settings.lockFreq.lte, { mode: 3, entries: [{ band: 7 }] }, "the half that went in stays");
    } finally {
      await fx.stop();
      removeTempDir(fx.dir);
    }
  });

  it("remembers the form per model: another router behind the same daemon starts in its own order", async () => {
    const other = createCpeFamily({ login: "sha256", tokenFlow: "token", model: "H158-381", firmware: "4.0.0.5", endpoints: ENDPOINTS, writes: { shared: {} } });
    let swapped = false;
    // The first model takes the mask, which it is sent first; the second's page writes the list
    const fx = daemon({ shared: { allBands: "mask" } }, undefined, undefined, (inner) => async (input, init) => await (swapped ? other.fetchImpl : inner)(input, init));
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.lockBands({ nrBands: [78] });
      assert.deepEqual(fx.stateStore.getState().knownWriteForms, [{ model: MASK_FIRST, kind: "lock-freq", form: "mask" }]);
      swapped = true;
      await fx.core.monitor.identifyDevice();
      assert.equal(fx.core.scheduler.device.current?.model, "H158-381");
      await fx.core.controls.unlockAllLocks();
      await fx.core.controls.lockBands({ nrBands: [78, 28] });
      assert.deepEqual(fx.core.scheduler.genericWrites.at(-1)?.forms, [{ endpoint: LOCK_FREQ, form: "decimal", result: "applied", code: null }]);
      assert.deepEqual(fx.stateStore.getState().knownWriteForms, [
        { model: MASK_FIRST, kind: "lock-freq", form: "mask" },
        { model: "H158-381", kind: "lock-freq", form: "decimal" },
      ]);
    } finally {
      await fx.stop();
      removeTempDir(fx.dir);
    }
  });

  it("locks an H165-383 in the list alone, even where an earlier version noted the mask for it", async () => {
    const fx = daemon({ shared: { allBands: "decimal" } }, undefined, "H165-383");
    fx.stateStore.update({ knownWriteForms: [{ model: "H165-383", kind: "lock-freq", form: "mask" }] });
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 211 });
      assert.deepEqual(fx.locks(), [strip(buildNrCellLockXml({ band: 78, nrArfcn: 650000, pci: 211 }, DECIMAL))]);
      const record = fx.core.scheduler.genericWrites.at(-1);
      assert.deepEqual([record?.action, record?.model, record?.outcome, record?.readback], ["lock_cell", "H165-383", "applied", "match"]);
      assert.deepEqual(record?.forms, [{ endpoint: LOCK_FREQ, form: "decimal", result: "applied", code: null }]);
      assert.match(fx.applied.at(-1)?.summaryEn ?? "", /read back: matches\) \(forms tried: decimal applied\)$/);
      await fx.core.controls.unlockAllLocks();
      await fx.core.controls.lockBands({ nrBands: [78, 28] });
      assert.equal(fx.locks().at(-1), strip(buildNrBandLockXml([78, 28], DECIMAL)));
      assert.equal(fx.locks().some((xml) => xml.includes(`<all_bands>${bandsToHexMask([78, 28])}</all_bands>`)), false, "the mask never went out");
    } finally {
      await fx.stop();
      removeTempDir(fx.dir);
    }
  });

  it("fails an H165-383's lock the router refused with its code after the list alone", async () => {
    const fx = daemon({ shared: {}, errors: { [LOCK_FREQ]: "-1" } }, undefined, "H165-383");
    try {
      assert.ok(await fx.core.monitor.identifyDevice());
      await assert.rejects(fx.core.controls.lockCell({ rat: "NR", band: 78, arfcn: 650000, pci: 211 }), /forms tried: decimal \(-1\); the setting reads as it did before/);
      assert.equal(fx.locks().length, 1);
      const record = fx.core.scheduler.genericWrites.at(-1);
      assert.deepEqual([record?.outcome, record?.code, record?.readback], ["failed", "-1", "none"]);
      assert.deepEqual(record?.forms?.map((a) => `${a.form}:${a.result}:${a.code ?? ""}`), ["decimal:refused:-1"]);
    } finally {
      await fx.stop();
      removeTempDir(fx.dir);
    }
  });

  it("drops remembered forms it cannot read from stored state, and keeps the rest", async () => {
    const dir = tempDir("fengsui-forms-state-");
    try {
      const filePath = path.join(dir, "state.json");
      const store = new EncryptedStateStore({ filePath, encryptionKey: "forms_key" });
      store.update({ knownWriteForms: [{ model: "H165-383", kind: "lock-freq", form: "decimal" }, { model: "H165-383", kind: "lock-freq", form: "78,28" }] });
      await store.flushAsync();
      const loaded = new EncryptedStateStore({ filePath, encryptionKey: "forms_key" }).load();
      assert.deepEqual(loaded.knownWriteForms, [{ model: "H165-383", kind: "lock-freq", form: "decimal" }]);
    } finally {
      removeTempDir(dir);
    }
  });
});
