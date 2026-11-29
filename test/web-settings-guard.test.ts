import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { draftOf, switchBrand } from "../web/src/core/router-brand.ts";
import { type DialogState, fewAttemptsLeft, riskyChange, routerEdited, saveQueue, unsaved } from "../web/src/core/settings-guard.ts";

/** A request that ends when the test says so. */
function deferred(): { promise: Promise<void>; resolve(): void; reject(err: Error): void } {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("the settings dialog's saves", () => {
  it("sends a change made while a save is on its way with the next request, merged, never dropped", async () => {
    const sent: Array<Record<string, number>> = [];
    const requests: Array<ReturnType<typeof deferred>> = [];
    let settled = 0;
    const queue = saveQueue<Record<string, number>>(
      (body) => {
        sent.push(body);
        const request = deferred();
        requests.push(request);
        return request.promise;
      },
      () => (settled += 1)
    );
    queue.save({ a: 1 });
    assert.equal(queue.busy, true);
    queue.save({ b: 2 });
    queue.save({ b: 3, c: 4 });
    assert.deepEqual(sent, [{ a: 1 }], "one request at a time");
    requests[0]?.resolve();
    await tick();
    assert.deepEqual(sent, [{ a: 1 }, { b: 3, c: 4 }], "the later value of a setting wins");
    assert.equal(settled, 0, "nothing is redrawn while a change still waits");
    requests[1]?.resolve();
    await tick();
    assert.equal(settled, 1);
    assert.equal(queue.busy, false);
  });

  it("goes on with what waits after a refused save", async () => {
    const sent: Array<Record<string, number>> = [];
    let first = true;
    let settled = 0;
    const queue = saveQueue<Record<string, number>>(
      (body) => {
        sent.push(body);
        if (first) {
          first = false;
          return Promise.reject(new Error("refused"));
        }
        return Promise.resolve();
      },
      () => (settled += 1)
    );
    queue.save({ a: 1 });
    queue.save({ b: 2 });
    await tick();
    await tick();
    assert.deepEqual(sent, [{ a: 1 }, { b: 2 }]);
    assert.equal(settled, 1);
  });
});

describe("the behaviour changes asked about first", () => {
  it("asks before a shorter trash clears what is older, and before the trash keeps nothing", () => {
    assert.deepEqual(riskyChange("smsTrashDays", 3, 30), { kind: "trash-shorter", days: 3 });
    assert.deepEqual(riskyChange("smsTrashDays", 0, 30), { kind: "trash-off" });
    assert.equal(riskyChange("smsTrashDays", 60, 30), null, "a longer trash clears nothing");
    assert.equal(riskyChange("smsTrashDays", 30, 30), null);
    assert.equal(riskyChange("smsTrashDays", 7, 0), null, "an empty trash has nothing to clear");
  });

  it("asks before agents and tokens get more, not before they get less", () => {
    assert.deepEqual(riskyChange("agentWrites", true, false), { kind: "agent-writes" });
    assert.equal(riskyChange("agentWrites", false, true), null);
    assert.deepEqual(riskyChange("agentAccessControl", true, false), { kind: "agent-access" });
    assert.equal(riskyChange("agentAccessControl", false, true), null);
    assert.deepEqual(riskyChange("agentSms", "full", "read"), { kind: "agent-sms-full" });
    assert.equal(riskyChange("agentSms", "read", "full"), null);
    assert.deepEqual(riskyChange("agentSmsSendPolicy", "any", "known"), { kind: "send-any" });
    assert.equal(riskyChange("agentSmsSendPolicy", "known", "any"), null);
    assert.deepEqual(riskyChange("redactApi", false, true), { kind: "unmask" });
    assert.equal(riskyChange("redactApi", true, false), null);
    assert.equal(riskyChange("alertsEnabled", false, true), null, "other settings are saved as they are");
  });
});

describe("what closing the settings would lose", () => {
  const stored = { url: "http://192.168.8.1", username: "admin", passwordSet: true, family: "huawei" } as NonNullable<DialogState["stored"]>;
  const clean: DialogState = { minted: false, draft: draftOf(stored), stored, password: false, editing: null };

  it("lets the dialog close when nothing is typed or shown once", () => {
    assert.equal(unsaved(clean), null);
    assert.equal(unsaved({ ...clean, editing: { stored: ["control", "sms-read"], ticked: ["sms-read", "control"] } }), null, "the same permissions ticked again");
  });

  it("names a new token first, then the router form, the password form and a permission edit", () => {
    assert.equal(unsaved({ ...clean, minted: true, password: true }), "token");
    assert.equal(unsaved({ ...clean, draft: { ...clean.draft, password: "typed" }, password: true }), "router");
    assert.equal(unsaved({ ...clean, password: true }), "password");
    assert.equal(unsaved({ ...clean, editing: { stored: ["sms-read"], ticked: ["sms-read", "control"] } }), "permissions");
    assert.equal(unsaved({ ...clean, editing: { stored: ["sms-read", "control"], ticked: ["sms-read"] } }), "permissions");
  });

  it("sees an edited address, user, brand or trusted certificate in the router form", () => {
    assert.equal(routerEdited({ ...clean.draft, url: "http://192.168.8.1 " }, stored), false, "spaces around it are not an edit");
    assert.equal(routerEdited({ ...clean.draft, url: "http://192.168.1.1" }, stored), true);
    assert.equal(routerEdited({ ...clean.draft, username: "root" }, stored), true);
    assert.equal(routerEdited(switchBrand(clean.draft, "openwrt"), stored), true);
    assert.equal(routerEdited({ ...clean.draft, certFingerprint: "AB:CD" }, stored), true);
    // A first run starts from the empty form: only what is typed counts
    assert.equal(routerEdited(draftOf(null), null), false);
    assert.equal(routerEdited({ ...draftOf(null), password: "x" }, null), true);
  });
});

describe("the router password's login attempts", () => {
  it("counts as few at two or fewer from any count it knows, and not when none is known", () => {
    assert.equal(fewAttemptsLeft(null, undefined), false);
    assert.equal(fewAttemptsLeft(5, null), false);
    assert.equal(fewAttemptsLeft(3), false);
    assert.equal(fewAttemptsLeft(2), true);
    assert.equal(fewAttemptsLeft(null, 1), true);
    assert.equal(fewAttemptsLeft(4, 0), true);
  });
});
