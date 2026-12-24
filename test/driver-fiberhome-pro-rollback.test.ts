import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import type { ExperimentalLockChange } from "../src/cpe-controls.ts";
import { type WriteCheck, newWriteCheck } from "../src/device-access.ts";
import type { DriverLockState, DriverRestore, DriverSession } from "../src/drivers/types.ts";
import { LanHttp } from "../src/protocols/transport.ts";
import { daemonOn } from "./helpers/driver-daemon.ts";
import { PRO, fiberhomeProRouter } from "./helpers/fiberhome-pro-router.ts";
import { FIBERHOME_PASSWORD, FIBERHOME_URL } from "./helpers/fiberhome-router.ts";

/** The FiberHome Pro series' locks: what a rollback is held to, and read-backs that come late or say too little. Mock routers only. */

const NR_CELL = { rat: "NR", band: 78, arfcn: 650000, pci: 142, scsKhz: 30 } as const;
let pauses = 0;
let sleep: { mock: { restore: () => void } };
before(() => {
  sleep = mock.method(LanHttp.prototype, "sleep", async () => void (pauses += 1));
});
after(() => sleep.mock.restore());

const write = async (router: ReturnType<typeof fiberhomeProRouter>, send: (s: DriverSession, check: WriteCheck) => Promise<void>): Promise<WriteCheck> => {
  const check = newWriteCheck();
  pauses = 0;
  await router.client.withSession((s) => send(s, check));
  return check;
};

describe("fiberhome Pro: rollbacks and slow read-backs", () => {
  it("asks a rollback's own check with the locks it has just read, and sends nothing where that says no", async () => {
    const seen: DriverLockState[] = [];
    const restore: DriverRestore = {
      recheck: (current) => {
        seen.push(current);
        throw new Error("changed by someone else");
      },
    };
    const router = fiberhomeProRouter({ nodes: { [PRO.bandSwitch]: "1", [PRO.lteBands]: "1", [PRO.nrBands]: "78" } });
    await assert.rejects(write(router, (s, check) => s.setBandLock({ lte: [1, 3], nr: [78], networkMode: null, restore }, check)), /changed by someone else/);
    await assert.rejects(write(router, (s, check) => s.unlockAll(check, restore)), /changed by someone else/);
    assert.deepEqual([router.state.writes, seen.map((s) => [s.lteBands, s.nrBands])], [[], [[[1], [78]], [[1], [78]]]]);
  });

  it("takes only the cell off when only the cell was watched: bands and mode stay", async () => {
    const router = fiberhomeProRouter({ nodes: { [PRO.cellSwitch]: "1", [PRO.bandSwitch]: "1", [PRO.lteBands]: "1", [PRO.mode]: "2", [PRO.endc]: "1" } });
    router.addRow("2", "650000", "142");
    const check = await write(router, (s, c) => s.unlockAll(c, { cells: ["NR"], recheck: () => undefined }));
    assert.deepEqual([router.state.writes.map((w) => w.data["value"]), check.readback], [[{ LockEnable: "0" }], "match"]);
  });

  it("reads a cell lock a second time before it tries the other form", async () => {
    const router = fiberhomeProRouter();
    const inner = router.mock.handler;
    let hidden = true;
    router.mock.handler = (req) => {
      const on = router.nodes[PRO.cellSwitch] === "1";
      // The first look after the switch still shows it off
      if (on && hidden) router.nodes[PRO.cellSwitch] = "0";
      const calls = router.state.calls.length;
      const reply = inner(req);
      if (on && hidden) {
        router.nodes[PRO.cellSwitch] = "1";
        if (router.state.calls.length > calls && router.state.calls.at(-1)?.method === "get_value_by_xmlnode") hidden = false;
      }
      return reply;
    };
    const check = await write(router, (s, c) => s.setCellLock({ ...NR_CELL }, c));
    assert.deepEqual([check.readback, check.forms?.map((f) => `${f.form} ${f.result}`), pauses], ["match", ["text applied"], 1]);
  });

  it("sends no second form over a lock whose row it cannot read", async () => {
    const router = fiberhomeProRouter({
      intercept: (method, data) => {
        if (method !== "set_value_by_xmlnode" || !JSON.stringify(data["value"]).includes('"1"')) return undefined;
        router.nodes[PRO.cellSwitch] = "1";
        for (const row of router.state.rows) row.pci = "";
        return { json: { success: "true" } };
      },
    });
    const check = await write(router, (s, c) => s.setCellLock({ ...NR_CELL }, c));
    assert.deepEqual(check.forms?.map((f) => `${f.form} ${f.result}`).slice(0, 1), ["text unknown"]);
    assert.equal(router.state.writes.filter((w) => w.method === "add_set_xmlnode").length, 1);
    assert.notEqual(check.readback, "match");
  });

  it("holds one cell for both radios: a new lock on 5G ends the watched one on 4G, even where the router no longer says", async () => {
    let mute = false;
    const router = fiberhomeProRouter({
      intercept: (method, data) => {
        if (!mute || method !== "set_value_by_xmlnode" || !JSON.stringify(data["value"]).includes('"1"')) return undefined;
        router.nodes[PRO.cellSwitch] = "";
        return { json: { success: "true" } };
      },
    });
    const daemon = daemonOn("fiberhome", router.mock.fetchImpl, FIBERHOME_URL, FIBERHOME_PASSWORD, "admin");
    try {
      const changes: ExperimentalLockChange[] = [];
      daemon.core.controls.onExperimentalLock = (change) => void changes.push(change);
      await daemon.core.controls.lockCell({ rat: "LTE", band: "B3", arfcn: 1850, pci: 211 });
      mute = true;
      await daemon.core.controls.lockCell({ rat: "NR", band: "N78", arfcn: 650000, pci: 142 });
      assert.deepEqual([changes.length, changes.at(-1)?.clearedCells], [2, ["LTE"]]);
    } finally {
      await daemon.cleanup();
    }
  });
});
