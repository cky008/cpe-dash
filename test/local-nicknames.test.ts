import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TerminalHostEntry, TerminalTopologySnapshot } from "../src/cpe-domain.ts";
import { DeviceAccess } from "../src/device-access.ts";
import { type LocalNickname, type NicknameChange, type NicknameOption, type NicknameUpdate, nicknameMatches, restoreLocalNicknames } from "../src/device-nickname.ts";
import { LocalNicknames } from "../src/local-nicknames.ts";
import { redactTopology } from "../src/redact.ts";
import type { MutexSessionScheduler } from "../src/scheduler.ts";
import { NicknameUnsupported } from "../src/session-errors.ts";

/** What a rename does with the router's answer and the owner's own name. No router, no files. */

const ROUTER = "a".repeat(64);
const MAC = "02:00:5E:10:00:01";
const OTHER = "02:00:5E:10:00:02";
const MODEL = "HiLink Lab";

function world(model: string, open = false) {
  const device = new DeviceAccess();
  device.see(model, "1");
  if (open) device.noteEvidence(model, { deviceNickname: true }, null);
  let saved: LocalNickname[] = [];
  let latest: TerminalTopologySnapshot | null = null;
  const audits: string[] = [];
  const scheduler = {
    device,
    nicknameScope: ROUTER,
    routerKey: () => ROUTER,
    checkNicknameAccess: () => { if (device.disabledByOwner("deviceNickname")) throw new Error("disabled"); },
    auditLocalNickname: (outcome: string) => audits.push(outcome),
    stateStore: {
      getState: () => ({ localNicknames: saved, latestTopology: latest }),
      saveNicknames: async (next: LocalNickname[]) => { saved = next; },
    },
  } as unknown as MutexSessionScheduler;
  const nicknames = new LocalNicknames(scheduler);
  const read = async (...rows: Array<Partial<TerminalHostEntry>>): Promise<TerminalHostEntry[]> => {
    latest = await nicknames.read(async () => ({ hosts: rows }) as unknown as TerminalTopologySnapshot);
    return latest?.hosts ?? [];
  };
  let sent = 0;
  const change = (target: NicknameChange, write: () => Promise<NicknameUpdate> = async () => { throw new Error("not expected"); }) =>
    nicknames.change(target, () => { sent++; return write(); }, () => undefined);
  return {
    device, read, change, audits,
    saved: () => saved,
    sent: () => sent,
    seed: (name: string) => { saved = [{ router: ROUTER, mac: MAC, name }]; },
  };
}

/** A row the router can rename, as the driver offers it. */
function native(name: string): NicknameOption {
  const option: NicknameOption = { revision: "b".repeat(64), canRestore: false };
  nicknameMatches.set(option, (other) => other === name);
  return option;
}
const host = (name: string, nickname?: NicknameOption, macAddress = MAC): Partial<TerminalHostEntry> =>
  ({ macAddress, displayName: name, ipv6Addresses: [], ...(nickname ? { nickname } : {}) });

describe("local nicknames: where a name goes, and why", () => {
  it("sends a name to the verified model's router by default, and nowhere once its owner turned renaming off", async () => {
    const w = world("H168-383", true);
    const [open] = await w.read(host("Tablet", native("Tablet")));
    assert.ok(open?.nickname);
    assert.deepEqual([open.nickname.mode, open.nickname.reason], [undefined, undefined]);
    w.device.setDisabledWrites([{ model: "H168-383", feature: "deviceNickname" }]);
    assert.equal((await w.read(host("Tablet", native("Tablet"))))[0]?.nickname, undefined);
    await assert.rejects(w.change({ revision: open.nickname.revision, nickname: "Desk" }));
    assert.deepEqual([w.saved(), w.sent()], [[], 0]);
  });

  it("offers only a local name on the verified model whose device list showed too little, and says so", async () => {
    const w = world("H168-383");
    const [row] = await w.read(host("Tablet"));
    assert.ok(row?.nickname);
    assert.deepEqual([row.nickname.mode, row.nickname.reason], ["local", "insufficient"]);
    assert.deepEqual(await w.change({ revision: row.nickname.revision, nickname: "Desk" }), { changed: true, verified: true, storage: "local" });
    const [named] = await w.read(host("Tablet"));
    assert.ok(named?.nickname);
    assert.deepEqual([named.displayName, named.routerDisplayName, named.nickname.canRestore, named.nickname.reason], ["Desk", "Tablet", true, "insufficient"]);
    // Taking it off shows the router's name again and sends nothing
    await w.change({ revision: named.nickname.revision, restore: true });
    assert.deepEqual([w.saved(), w.sent(), w.audits], [[], 0, ["applied", "applied"]]);
  });

  it("goes to the router where the write is open, and says too little was read for a row it did not single out", async () => {
    const w = world(MODEL, true);
    const [row, other] = await w.read(host("Tablet"), host("Tablet", native("Tablet"), OTHER));
    assert.deepEqual([row?.nickname?.mode, row?.nickname?.reason], ["local", "insufficient"]);
    assert.ok(other?.nickname);
    assert.deepEqual([other.nickname.mode, other.nickname.reason], [undefined, undefined], "the same name on another device is another device");
  });

  it("changes the selection when the reason changes, so nobody confirms under an old explanation", async () => {
    const w = world(MODEL, true);
    const before = (await w.read(host("Tablet")))[0]?.nickname;
    assert.ok(before);
    assert.equal((await w.read(host("Tablet")))[0]?.nickname?.revision, before.revision);
    w.device.noteEvidence(MODEL, { deviceNickname: false }, null, [], [], { deviceNickname: "unsupported" });
    const after = (await w.read(host("Tablet")))[0]?.nickname;
    assert.equal(after?.reason, "unsupported");
    assert.notEqual(after.revision, before.revision);
    await assert.rejects(w.change({ revision: before.revision, nickname: "Desk" }), /Refresh/);
    assert.deepEqual(w.saved(), []);
  });

  it("offers no edit for a repeated MAC address, or once its owner turned renaming off, and keeps the alias", async () => {
    const w = world(MODEL, true);
    w.seed("Desk");
    for (const row of await w.read(host("Tablet"), host("Phone"))) assert.equal(row.nickname, undefined);
    w.device.setDisabledWrites([{ model: MODEL, feature: "deviceNickname" }]);
    const [row] = await w.read(host("Tablet", native("Tablet")));
    assert.deepEqual([row?.nickname, row?.displayName, w.saved().length], [undefined, "Desk", 1]);
  });

  it("never keeps a name locally after a failed or timed-out write, only after the router says it cannot rename", async () => {
    const w = world(MODEL, true);
    const revision = (await w.read(host("Tablet", native("Tablet"))))[0]?.nickname?.revision;
    assert.ok(revision);
    await assert.rejects(w.change({ revision, nickname: "Desk" }, async () => { throw new Error("timeout"); }), /timeout/);
    assert.deepEqual(w.saved(), []);
    assert.deepEqual(await w.change({ revision, nickname: "Desk" }, async () => { throw new NicknameUnsupported(); }), { changed: true, verified: true, storage: "local" });
    assert.equal(w.saved()[0]?.name, "Desk");
    const [kept] = await w.read(host("Tablet", native("Tablet")));
    assert.deepEqual([kept?.nickname?.mode, kept?.nickname?.reason], ["local", "unsupported"]);
  });

  it("keeps the owner's alias beside the router's name once the router can rename, until they choose", async () => {
    const w = world(MODEL, true);
    w.seed("Desk");
    const [row] = await w.read(host("Tablet", native("Tablet")));
    assert.ok(row?.nickname);
    assert.deepEqual([row.nickname.mode, row.nickname.routerName, row.displayName, row.nickname.reason], ["conflict", "Tablet", "Desk", undefined]);
    await assert.rejects(w.change({ revision: row.nickname.revision, nickname: "Third" }), /Refresh/);
    assert.deepEqual([w.saved().length, w.sent()], [1, 0], "reading again or typing over it decides nothing");
    assert.doesNotMatch(JSON.stringify(redactTopology({ hosts: [row] } as unknown as TerminalTopologySnapshot)), /Desk|Tablet/);
  });

  it("reads the nicknames earlier versions stored without changing a field", () => {
    const stored = [{ router: ROUTER, mac: MAC, name: "Desk" }];
    assert.deepEqual(restoreLocalNicknames(JSON.parse(JSON.stringify(stored))), stored);
  });
});
