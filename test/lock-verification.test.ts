import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { AlertEngine } from "../src/alert-engine.ts";
import { createFengSuiCore, stopFengSuiCore } from "../src/core.ts";
import { type GlobalTelemetrySnapshot, type PersistedLockState, isObservedCellTarget, verifyLockState } from "../src/cpe-domain.ts";
import { driverRfSnapshot } from "../src/drivers/snapshot.ts";
import { mergeBandLockState } from "../src/drivers/huawei/requests.ts";
import { FengSuiMcpServer, type JsonRpcSuccessResponse } from "../src/mcp-server.ts";
import { EncryptedStateStore } from "../src/state-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { type StrictFault, createStrictCpe } from "./helpers/strict-cpe.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";
import { mockConnection } from "./helpers/connection.ts";

/** Parse a real telemetry snapshot from the strict router (PCC B1/300/PCI 211, SCC B3/1850/PCI 142, NR N78/650000/PCI 211). */
async function snapshot(opts: { lteBandHex?: string; noNr?: boolean } = {}): Promise<GlobalTelemetrySnapshot> {
  const fault = (p: string): StrictFault | undefined => {
    if (p === "/api/net/net-mode" && opts.lteBandHex) {
      return { body: `<response><NetworkMode>00</NetworkMode><NetworkBand>3fffffff</NetworkBand><LTEBand>${opts.lteBandHex}</LTEBand></response>` };
    }
    if (opts.noNr && p === "/api/device/seccellinfo") return { body: "<response><lteseccell_list>1850,B3,20MHz,142,-84dBm,-6dB,-70dBm,14dB;</lteseccell_list><nrseccell_list></nrseccell_list></response>" };
    if (opts.noNr && p === "/api/device/signal") {
      return {
        body: "<response><pci>211</pci><rsrp>-87dBm</rsrp><sinr>13dB</sinr><earfcn>DL:300 UL:18300</earfcn><band>20MHz@300(B1) + 20MHz@1850(B3)</band><bandInfo>B1</bandInfo></response>",
      };
    }
    return undefined;
  };
  const cpe = createStrictCpe({ fault });
  const dir = tempDir("fengsui-lockver-");
  const core = createFengSuiCore({
    connection: mockConnection(cpe),
    stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "lockver_key" }),
    timeseries: new TimeSeriesRingBuffer({ retentionHours: 24 }),
  });
  core.monitor.init();
  try {
    const snap = await core.monitor.refreshTelemetry();
    assert.ok(snap);
    return snap;
  } finally {
    await stopFengSuiCore(core);
    removeTempDir(dir);
  }
}

const HOUR_AGO = "2026-10-30T09:00:00.000Z";
function lock(partial: Partial<PersistedLockState>): PersistedLockState {
  return { mode: "unlocked", updatedAtIso: HOUR_AGO, lteBands: "all", nrBands: [], cellLock: null, ...partial };
}

describe("lockState reconciliation against what the router reports", () => {
  it("leaves a recorded 5G lock beside a matching 4G cell lock open only where lock-freq cannot be read back", async () => {
    const snap = await snapshot();
    const onCell = lock({ mode: "cell_lock", lteBands: [1], nrBands: [78], cellLock: { rat: "LTE", band: 1, arfcn: 300, pci: 211 } });
    const h168 = verifyLockState(onCell, snap);
    assert.deepEqual([h168.status, h168.openPart, h168.issues], ["unknown", "recorded_nr_bands", []]);
    const readBack = verifyLockState(onCell, snap, undefined, true, true);
    assert.deepEqual([readBack.status, readBack.openPart], ["consistent", undefined]);
    // A cell that differs is a drift on both
    const elsewhere = { ...onCell, cellLock: { rat: "LTE", band: 1, arfcn: 300, pci: 142 } } as const;
    for (const nrRead of [false, true]) assert.deepEqual([verifyLockState(elsewhere, snap, undefined, true, nrRead).status, verifyLockState(elsewhere, snap, undefined, true, nrRead).openPart], ["drift", undefined]);
  });

  it("reads back the LTE band mask: unlocked and explicit band locks", async () => {
    const full = await snapshot();
    const unlocked = verifyLockState(lock({}), full);
    assert.equal(unlocked.status, "consistent");
    assert.deepEqual(unlocked.routerLteBands, [1, 3, 5, 7, 8, 20, 28, 32, 38, 40, 41, 42, 43, 71]);
    assert.equal(unlocked.checkedAtIso, full.capturedAtIso);

    const b1b3 = await snapshot({ lteBandHex: "5" });
    assert.equal(verifyLockState(lock({}), b1b3).status, "drift", "someone locked LTE bands in the WebUI");
    assert.match(verifyLockState(lock({}), b1b3).issues[0] ?? "", /router enables only B1, B3/);
    assert.equal(verifyLockState(lock({ mode: "band_lock", lteBands: [1, 3] }), b1b3).status, "consistent");
    const reverted = verifyLockState(lock({ mode: "band_lock", lteBands: [1, 3] }), full);
    assert.equal(reverted.status, "drift", "the router dropped the applied band lock");
    assert.match(reverted.issues.join(" "), /differ from the applied lock \(B1, B3\)/);
  });

  it("reads an unlock back against the bands of the model it runs on", async () => {
    // Another model (phase 3) that shows its own six bands after an unlock, as the H168-383 shows its fourteen
    const own = await snapshot({ lteBandHex: "800800c5" });
    assert.equal(verifyLockState(lock({}), own).status, "drift", "against the H168-383's bands it looks locked");
    const generic = verifyLockState(lock({}), own, [1, 3, 7, 8, 20, 32]);
    assert.deepEqual([generic.status, generic.issues], ["consistent", []]);
    assert.equal(verifyLockState(lock({}), await snapshot({ lteBandHex: "5" }), [1, 3, 7, 8, 20, 32]).status, "drift");
  });

  it("checks NR band locks and cell locks against the serving carriers", async () => {
    const full = await snapshot();
    assert.equal(verifyLockState(lock({ mode: "band_lock", nrBands: [78] }), full).status, "consistent");
    const wrongNr = verifyLockState(lock({ mode: "band_lock", nrBands: [41] }), full);
    assert.equal(wrongNr.status, "drift");
    assert.match(wrongNr.issues.join(" "), /NR carrier N78 is outside the locked NR bands \(N41\)/);

    const servingCell = lock({ mode: "cell_lock", lteBands: [1], cellLock: { rat: "LTE", band: 1, arfcn: 300, pci: 211 } });
    assert.equal(verifyLockState(servingCell, full).status, "consistent");
    const sccOnly = lock({ mode: "cell_lock", lteBands: [3], cellLock: { rat: "LTE", band: 3, arfcn: 1850, pci: 142 } });
    const sccResult = verifyLockState(sccOnly, full);
    assert.equal(sccResult.status, "drift", "an LTE cell lock must be the primary serving cell");
    assert.match(sccResult.issues.join(" "), /serving LTE cell B1\/300\/PCI 211 is not the locked cell B3\/1850\/PCI 142/);
    const lteFreq = lock({ mode: "cell_lock", lteBands: [1], cellLock: { rat: "LTE", band: 1, arfcn: 300, pci: null } });
    assert.equal(verifyLockState(lteFreq, full).status, "consistent");

    const nrCell = lock({ mode: "cell_lock", nrBands: [78], cellLock: { rat: "NR", band: 78, arfcn: 650000, pci: 211 } });
    assert.equal(verifyLockState(nrCell, full).status, "consistent");
    assert.equal(verifyLockState({ ...nrCell, cellLock: { rat: "NR", band: 78, arfcn: 650000, pci: 1 } }, full).status, "drift");
    const idleNr = await snapshot({ noNr: true });
    assert.equal(verifyLockState(nrCell, idleNr).status, "unknown", "no NR carrier observed: nothing decides it");
    assert.equal(verifyLockState(lock({ mode: "band_lock", nrBands: [78] }), idleNr).status, "unknown");
  });

  it("checks an LTE anchor's NR carriers against the separate NSA setting", async () => {
    const full = await snapshot();
    const configuration = (sa: number[], nsa: number[] | "all") => lock({ mode: "band_lock", nrBands: sa,
      bandReadback: { lteBands: "all", nrBands: sa.length ? sa : "all", nrNsaBands: nsa, networkMode: "auto" } });
    assert.equal(verifyLockState(configuration([41], [78]), full).status, "consistent");
    assert.equal(verifyLockState(configuration([], [41]), full).status, "drift");
    assert.equal(verifyLockState(configuration([], [78]), await snapshot({ noNr: true })).status, "unknown");
  });

  it("only calls a carrier drift when neither the original nor the submitted mask permits it", async () => {
    const full = await snapshot();
    const nsa = (old: number[] | "all", next: number[] | "all") => verifyLockState(lock({
      mode: "band_lock", nrBands: [41], bandReadback: { lteBands: "all", nrBands: [41], nrNsaBands: old,
        networkMode: "auto", unconfirmed: { nrNsaBands: next } },
    }), full, undefined, false).status;
    assert.equal(nsa([41], [78]), "unknown");
    assert.equal(nsa([78], [41]), "unknown");
    assert.equal(nsa([41], "all"), "unknown");
    assert.equal(nsa("all", [41]), "unknown");
    assert.equal(nsa([41], [28]), "drift");
    const lte = (old: number[] | "all", next: number[]) => verifyLockState(lock({
      mode: "band_lock", lteBands: next, bandReadback: { lteBands: old, nrBands: "all",
        networkMode: "auto", unconfirmed: { lteBands: next } },
    }), full, undefined, false).status;
    assert.equal(lte("all", [28]), "unknown");
    assert.equal(lte([1, 3, 7, 20], [28]), "unknown");
    assert.equal(lte([8], [28]), "drift");
  });

  it("takes the serving cell of a 5G SA connection as the NR cell it is, with no carrier list and no neighbour scan", async () => {
    const full = await snapshot();
    const nr = { band: 41, arfcn: 504990, pci: 211, cellId: null, tac: null, bandwidthMhz: null, rsrpDbm: -82, rsrqDb: -11, sinrDb: 20 };
    // What a router that reports only the serving cell gives: no bandwidth, so no carrier banner either
    const rf = driverRfSnapshot({ mode: "SA", lte: null, nr, carriers: [] } as unknown as Parameters<typeof driverRfSnapshot>[0]);
    assert.deepEqual([rf.pccBand, rf.nrArfcnRaw, rf.caCarriers], ["N41", "504990", []]);
    const sa: GlobalTelemetrySnapshot = { ...full, rf };
    for (const [chosen, wanted] of [[[41], "unknown"], [[28], "drift"]] as const) {
      assert.equal(verifyLockState(lock({ mode: "band_lock", nrBands: [...chosen],
        bandReadback: { lteBands: "all", nrBands: [78], nrNsaBands: "all", networkMode: null,
          unconfirmed: { nrBands: [...chosen] } },
      }), sa, undefined, false).status, wanted);
    }
    const target = { rat: "NR", band: "N41", arfcn: 504990 } as const;
    assert.equal(isObservedCellTarget({ ...target, pci: 211 }, sa, null), true, "the serving cell");
    assert.equal(isObservedCellTarget(target, sa, null), true, "its frequency");
    for (const invented of [{ ...target, pci: 499 }, { ...target, arfcn: 504991, pci: 211 }, { ...target, band: "N78", pci: 211 }, { ...target, rat: "LTE", pci: 211 }] as const) {
      assert.equal(isObservedCellTarget(invented, sa, null), false, JSON.stringify(invented));
    }
    const onCell = lock({ mode: "cell_lock", nrBands: [41], cellLock: { rat: "NR", band: 41, arfcn: 504990, pci: 211 } });
    assert.equal(verifyLockState(onCell, sa).status, "consistent");
    assert.equal(verifyLockState({ ...onCell, cellLock: { rat: "NR", band: 41, arfcn: 504990, pci: 1 } }, sa).status, "drift");
    assert.equal(verifyLockState(lock({ mode: "band_lock", nrBands: [78] }), sa).status, "drift");
    // N41 is not LTE band 41: an LTE band lock says nothing about a 5G SA connection
    assert.doesNotMatch(verifyLockState(lock({ mode: "band_lock", lteBands: [1, 3] }), sa).issues.join(" "), /serving LTE carrier/);
    // Where the 4G bands are on lock-freq (the net-mode mask says nothing) and no LTE carrier serves, nothing decides a 4G band lock
    assert.equal(verifyLockState(lock({ mode: "band_lock", lteBands: [1, 3] }), sa, undefined, false).status, "unknown");
    assert.equal(verifyLockState(lock({ mode: "band_lock", lteBands: [1, 3] }), full, undefined, false).status, "consistent", "B1 and B3 serve");
  });

  it("reports settling right after a lock and unknown without telemetry", async () => {
    const full = await snapshot();
    const fresh = lock({ mode: "band_lock", lteBands: [3], updatedAtIso: new Date(full.capturedAtMs - 30_000).toISOString() });
    assert.equal(verifyLockState(fresh, full).status, "settling", "the modem may still be re-attaching");
    assert.equal(verifyLockState({ ...fresh, updatedAtIso: HOUR_AGO }, full).status, "drift");
    const none = verifyLockState(lock({}), null);
    assert.deepEqual(none, { status: "unknown", checkedAtIso: null, routerLteBands: null, issues: [] });
  });

  it("exposes the verification through MCP get_cpe_telemetry", async () => {
    const cpe = createStrictCpe();
    const dir = tempDir("fengsui-lockmcp-");
    const core = createFengSuiCore({
      connection: mockConnection(cpe),
      stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "lockmcp_key" }),
      timeseries: new TimeSeriesRingBuffer({ retentionHours: 24 }),
    });
    core.monitor.init();
    core.stateStore.update({ lockState: lock({ mode: "band_lock", lteBands: [1, 3] }) });
    try {
      const server = new FengSuiMcpServer({ allowMutations: true, core });
      const res = (await server.handleRawJsonMessage(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_cpe_telemetry", arguments: { refresh: true } } })
      )) as JsonRpcSuccessResponse;
      const content = (res.result as { structuredContent: { lockVerification: { status: string; issues: string[] } } }).structuredContent;
      assert.equal(content.lockVerification.status, "drift", "the strict router still enables all 14 LTE bands");
      assert.match(content.lockVerification.issues[0] ?? "", /differ from the applied lock \(B1, B3\)/);
    } finally {
      await stopFengSuiCore(core);
      removeTempDir(dir);
    }
  });

  it("keeps the other RAT's lock when a band lock names only one RAT (no false drift, no forgotten lock)", async () => {
    const b1b3 = await snapshot({ lteBandHex: "5" });
    const now = new Date(b1b3.capturedAtMs - 3_600_000).toISOString();
    // LTE locked to B1+B3 earlier; now only NR is locked: net-mode is not written, so LTE stays B1+B3
    const lteLocked = lock({ mode: "band_lock", lteBands: [1, 3] });
    const nrOnly = mergeBandLockState(lteLocked, { nrBands: ["N78"] }, lock({ mode: "band_lock", lteBands: "all", nrBands: [78], updatedAtIso: now }), [1, 3]);
    assert.deepEqual([nrOnly.mode, nrOnly.lteBands, nrOnly.nrBands], ["band_lock", [1, 3], [78]]);
    assert.equal(verifyLockState(nrOnly, b1b3).status, "consistent", "the router really enables only B1+B3");
    // NR locked to N78 earlier; now only LTE is locked: lock-freq is not written, so the NR lock stays
    const nrLocked = lock({ mode: "band_lock", nrBands: [78] });
    const lteOnly = mergeBandLockState(nrLocked, { lteBands: ["B1", "B3"] }, lock({ mode: "band_lock", lteBands: [1, 3], updatedAtIso: now }), [1, 3]);
    assert.deepEqual([lteOnly.mode, lteOnly.lteBands, lteOnly.nrBands], ["band_lock", [1, 3], [78]]);
    // A cell lock lives in lock-freq too: an LTE-only band lock leaves it in force
    const cell = lock({ mode: "cell_lock", lteBands: [1], cellLock: { rat: "LTE", band: 1, arfcn: 300, pci: 211 } });
    const keepsCell = mergeBandLockState(cell, { lteBands: ["B1", "B3"] }, lock({ mode: "band_lock", lteBands: [1, 3], updatedAtIso: now }), [1, 3]);
    assert.deepEqual([keepsCell.mode, keepsCell.cellLock], ["cell_lock", cell.cellLock]);
    assert.equal(keepsCell.updatedAtIso, now);
    // An NR band lock rewrites lock-freq (LTE part unlocked), so it ends the cell lock; LTE keeps the router's mask
    const endsCell = mergeBandLockState(cell, { nrBands: ["N78"] }, lock({ mode: "band_lock", nrBands: [78], updatedAtIso: now }), [1, 3]);
    assert.deepEqual([endsCell.mode, endsCell.lteBands, endsCell.nrBands, endsCell.cellLock], ["band_lock", [1, 3], [78], null]);
    // NR "all" clears lock-freq; with LTE unlocked too, everything is unlocked
    const unlocked = mergeBandLockState(nrLocked, { nrBands: "all" }, lock({ mode: "unlocked", updatedAtIso: now }), null);
    assert.deepEqual([unlocked.mode, unlocked.lteBands, unlocked.nrBands], ["unlocked", "all", []]);
    // Full commands are recorded as given
    const both = mergeBandLockState(nrLocked, { lteBands: "all", nrBands: "all" }, lock({ mode: "unlocked", updatedAtIso: now }), [1, 3]);
    assert.deepEqual([both.mode, both.lteBands, both.nrBands], ["unlocked", "all", []]);
  });

  it("records a one-RAT band lock on top of the lock already in force (controls service)", async () => {
    const cpe = createStrictCpe();
    const dir = tempDir("fengsui-lockmerge-");
    const core = createFengSuiCore({
      connection: mockConnection(cpe),
      stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "lockmerge_key" }),
      timeseries: new TimeSeriesRingBuffer({ retentionHours: 24 }),
    });
    core.monitor.init();
    try {
      await core.controls.lockBands({ lteBands: ["B1", "B3"], nrBands: "all" });
      const nrOnly = await core.controls.lockBands({ nrBands: ["N78"] });
      assert.deepEqual([nrOnly.mode, nrOnly.lteBands, nrOnly.nrBands], ["band_lock", [1, 3], [78]]);
      assert.deepEqual(core.controls.getPersistedLockState(), nrOnly);
      const netModeWrites = cpe.stats.writes.filter((w) => w.path === "/api/net/net-mode").length;
      assert.equal(netModeWrites, 1, "the NR-only lock did not touch the LTE mask");
    } finally {
      await stopFengSuiCore(core);
      removeTempDir(dir);
    }
  });

  it("raises LOCK_DRIFT once a drift is sustained and LOCK_REALIGNED when it clears", async () => {
    const full = await snapshot();
    const b1b3 = await snapshot({ lteBandHex: "5" });
    const dir = tempDir("fengsui-lockalert-");
    const cpe = createStrictCpe();
    const core = createFengSuiCore({
      connection: mockConnection(cpe),
      stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "lockalert_key" }),
      timeseries: new TimeSeriesRingBuffer({ retentionHours: 24 }),
    });
    core.monitor.init();
    core.stateStore.update({ lockState: lock({}) });
    const codes: string[] = [];
    core.scheduler.on("alert", (a: { code: string }) => codes.push(a.code));
    const engine = new AlertEngine({ scheduler: core.scheduler, monitor: core.monitor, controls: core.controls, lockDriftAfterMs: 60_000 });
    try {
      const at = (snap: GlobalTelemetrySnapshot, ms: number): GlobalTelemetrySnapshot => ({ ...snap, capturedAtMs: ms, capturedAtIso: new Date(ms).toISOString() });
      const t0 = Date.parse("2026-10-30T12:00:00Z");
      engine.ingestTelemetry(at(b1b3, t0));
      engine.ingestTelemetry(at(b1b3, t0 + 30_000));
      assert.deepEqual(codes, [], "a short drift does not alert");
      engine.ingestTelemetry(at(b1b3, t0 + 61_000));
      engine.ingestTelemetry(at(b1b3, t0 + 120_000));
      assert.deepEqual(codes, ["LOCK_DRIFT"], "fires once per episode");
      engine.ingestTelemetry(at(full, t0 + 125_000));
      assert.deepEqual(codes, ["LOCK_DRIFT", "LOCK_REALIGNED"]);
      assert.equal(core.controls.getLockVerification().status, "unknown", "no cached telemetry in this core yet");
    } finally {
      await stopFengSuiCore(core);
      removeTempDir(dir);
    }
  });
});

it("does not confirm a full reset from a matching LTE mask alone", async () => {
  const state = lock({ mode: "band_lock", bandReadback: {
    lteBands: "all", nrBands: "all", networkMode: null, unconfirmed: { fullReset: { nr: true, mode: true, cells: ["LTE"] } },
  } });
  assert.equal(verifyLockState(state, await snapshot()).status, "unknown");
});

for (const [model, status] of [["H168-383", "unknown"], ["H155-381", "consistent"]] as const) {
  it(`does not add up two short mismatches of a 4G cell lock beside 5G bands on ${model}`, async () => {
    const snap = await snapshot();
    const dir = tempDir("fengsui-lockalert-");
    const core = createFengSuiCore({
      connection: mockConnection(createStrictCpe()),
      stateStore: new EncryptedStateStore({ filePath: path.join(dir, "state.json"), encryptionKey: "lockalert_key" }),
      timeseries: new TimeSeriesRingBuffer({ retentionHours: 24 }),
    });
    core.monitor.init();
    try {
      core.scheduler.noteRouterModel(model, "4.4.0.1", "");
      core.stateStore.update({ lockState: lock({ mode: "cell_lock", lteBands: [1], nrBands: [78], cellLock: { rat: "LTE", band: 1, arfcn: 300, pci: 211 } }) });
      const codes: string[] = [];
      core.scheduler.on("alert", (a: { code: string }) => {
        if (a.code.startsWith("LOCK_")) codes.push(a.code);
      });
      const engine = new AlertEngine({ scheduler: core.scheduler, monitor: core.monitor, controls: core.controls, lockDriftAfterMs: 60_000 });
      const t0 = Date.parse("2026-10-30T12:00:00Z");
      const at = (ms: number, pci: number): GlobalTelemetrySnapshot => ({ ...snap, rf: { ...snap.rf, pci }, capturedAtMs: t0 + ms, capturedAtIso: new Date(t0 + ms).toISOString() });
      assert.deepEqual([core.controls.lockVerificationOf(at(0, 142)).status, core.controls.lockVerificationOf(at(0, 211)).status], ["drift", status]);
      engine.ingestTelemetry(at(0, 142));
      engine.ingestTelemetry(at(5_000, 211));
      engine.ingestTelemetry(at(600_000, 142));
      assert.deepEqual(codes, [], "a new mismatch starts its own time");
      engine.ingestTelemetry(at(661_000, 142));
      engine.ingestTelemetry(at(665_000, 211));
      assert.deepEqual(codes, ["LOCK_DRIFT", "LOCK_REALIGNED"]);
    } finally {
      await stopFengSuiCore(core);
      removeTempDir(dir);
    }
  });
}
