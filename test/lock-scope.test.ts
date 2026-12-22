import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ALL_BANDS_64_HEX } from "../src/band-mask.ts";
import { type LockWrite, type NetModeReading, lockScope, lteBandsForMask } from "../src/lock-scope.ts";
import { H168_383_LTE_BANDS, H168_383_NETWORK_BAND_HEX, bandsToHexMask } from "../src/rf-bounds.ts";
import { buildLteBandNetModeXml, buildUnlockAllLocksXml } from "../src/drivers/huawei/band-lock.ts";
import { netModeKeepOf, prepareBandLockPayloads, prepareCellLockPayload } from "../src/drivers/huawei/requests.ts";
import { getXmlBlocks, getXmlTag } from "../src/protocols/hilink/xml.ts";

// Synthetic: the router's advertised 4G list, and a NetworkBand that is not the one FengSui writes
const EVERY_OWN_BAND = bandsToHexMask(H168_383_LTE_BANDS);
const OTHER_NETWORK_BAND = "2a5";
const reading = (over: Partial<NetModeReading> = {}): NetModeReading => ({ networkMode: "00", networkOption: "2", networkBandHex: H168_383_NETWORK_BAND_HEX, lteBandHex: EVERY_OWN_BAND, ...over });
const kinds = (losses: ReadonlyArray<{ kind: string }>): string[] => losses.map((loss) => loss.kind);
const NO_LOCK = { nrBands: [], cellLock: null };

/** The payloads the driver builds for a command, in the order it sends them. */
function payloads(write: LockWrite, before: NetModeReading): Array<{ request: "net-mode" | "lock-freq"; xml: string }> {
  const keep = netModeKeepOf({ activeLteBands: [], ...before } as Parameters<typeof netModeKeepOf>[0]);
  if (write.kind === "unlock") {
    return [{ request: "lock-freq", xml: buildUnlockAllLocksXml() }, { request: "net-mode", xml: buildLteBandNetModeXml("all", keep) }];
  }
  if (write.kind === "cell") {
    const command = write.rat === "LTE" ? { rat: "LTE" as const, band: 1, arfcn: 300, pci: 211 } : { rat: "NR" as const, band: 78, arfcn: 650000, pci: 142 };
    return [{ request: "lock-freq", xml: prepareCellLockPayload(command).xml }];
  }
  const { netModeXml, nrXml } = prepareBandLockPayloads({
    ...(write.lteBands === undefined ? {} : { lteBands: write.lteBands === "all" ? "all" : [...write.lteBands] }),
    ...(write.nrBands === undefined ? {} : { nrBands: write.nrBands === "all" ? "all" : [...write.nrBands] }),
  }, keep);
  return [...(netModeXml ? [{ request: "net-mode" as const, xml: netModeXml }] : []), ...(nrXml ? [{ request: "lock-freq" as const, xml: nrXml }] : [])];
}

const WRITES: LockWrite[] = [
  { kind: "bands", lteBands: [1, 3] },
  { kind: "bands", lteBands: "all" },
  { kind: "bands", nrBands: [78] },
  { kind: "bands", nrBands: "all" },
  { kind: "bands", lteBands: [1], nrBands: [78] },
  { kind: "cell", rat: "LTE" },
  { kind: "cell", rat: "NR" },
  { kind: "unlock" },
];

describe("lock scope: what a lock on the H168-383 writes", () => {
  it("names exactly the fields of the payloads the driver builds, in their order", () => {
    const modes = [reading(), reading({ networkOption: "1" }), reading({ networkMode: "03", networkOption: undefined, lteBandOption: "1" }), reading({ networkMode: "08" }), reading({ networkOption: undefined })];
    for (const before of modes) {
      for (const write of WRITES) {
        const { fields } = lockScope(write, before, null);
        const sent = payloads(write, before);
        const label = `${JSON.stringify(write)} on ${before.networkMode}`;
        assert.deepEqual([...new Set(fields.map((f) => f.request))], sent.map((p) => p.request), label);
        for (const { request, xml } of sent) {
          const named = fields.filter((f) => f.request === request);
          const all = ["NetworkMode", "NetworkBand", "LTEBand", "networkOption", "LTEBandOption", "lte_info", "nr_info"];
          assert.deepEqual(named.map((f) => f.field).sort(), all.filter((tag) => getXmlTag(xml, tag) !== null).sort(), label);
          for (const field of named) {
            if (field.request === "lock-freq") {
              const mode = getXmlTag(getXmlBlocks(xml, field.field)[0] ?? "", "lock_mode");
              assert.equal(field.action, mode === "0" ? "clear" : "set", `${label} ${field.field}`);
              assert.equal(field.changes, null, "lock-freq cannot be read, so nothing says whether it changes");
            } else if (field.action === "keep") {
              const was = field.field === "NetworkMode" ? before.networkMode : field.field === "networkOption" ? before.networkOption : before.lteBandOption;
              assert.equal(getXmlTag(xml, field.field), was, `${label} ${field.field}`);
            }
          }
        }
      }
    }
  });

  it("says a 4G band lock replaces a network mask and a 4G mask that differ, and leaves 5G out", () => {
    const { fields, losses } = lockScope({ kind: "bands", lteBands: [1] }, reading({ networkBandHex: OTHER_NETWORK_BAND }), NO_LOCK);
    assert.deepEqual(fields.map((f) => [f.field, f.action, f.changes]), [
      ["NetworkMode", "keep", false], ["NetworkBand", "set", true], ["LTEBand", "set", true], ["networkOption", "keep", false],
    ]);
    assert.deepEqual(kinds(losses), ["network_mask_differs"], "the 4G mask can be written back; the network mask cannot");
    const same = lockScope({ kind: "bands", lteBands: [1] }, reading({ networkBandHex: "0x03FFFFFFF", lteBandHex: "0001" }), NO_LOCK);
    assert.deepEqual(same.fields.map((f) => f.changes), [false, false, false, false], "masks are compared as numbers");
    assert.deepEqual(same.losses, []);
  });

  it("gives the reason when the reading from before is missing or cannot be written again", () => {
    const lte: LockWrite = { kind: "bands", lteBands: [1] };
    assert.deepEqual(kinds(lockScope(lte, null, null).losses), ["mode_unread", "network_mask_unread", "lte_mask_unread"]);
    assert.deepEqual(kinds(lockScope(lte, reading({ lteBandHex: "", networkBandHex: "not a mask" }), null).losses), ["network_mask_unread", "lte_mask_unread"]);
    assert.deepEqual(kinds(lockScope(lte, reading({ lteBandHex: bandsToHexMask([1, 2]) }), null).losses), ["lte_mask_foreign"], "B2 is no band of this router");
    assert.deepEqual(kinds(lockScope(lte, reading({ networkMode: "08" }), null).losses), ["mode_replaced"], "5G only would become automatic");
    assert.deepEqual(kinds(lockScope(lte, reading({ networkOption: undefined }), null).losses), ["mode_unread"]);
    assert.equal(lockScope(lte, reading({ networkMode: "08" }), null).fields[0]?.changes, true);
  });

  it("says when a 5G write takes a recorded 4G cell lock off with it, every 5G band included", () => {
    const record = { nrBands: [], cellLock: { rat: "LTE" as const } };
    for (const write of [{ kind: "bands", nrBands: "all" }, { kind: "bands", nrBands: [78] }, { kind: "cell", rat: "NR" }] satisfies LockWrite[]) {
      const { fields, losses, untouched } = lockScope(write, reading(), record);
      assert.deepEqual(fields.map((f) => f.field), ["lte_info", "nr_info"]);
      assert.deepEqual(losses, [{ kind: "lock_freq_unread" }, { kind: "peer_cleared", rat: "LTE" }]);
      assert.deepEqual(untouched, []);
    }
    assert.deepEqual(kinds(lockScope({ kind: "unlock" }, reading(), record).losses), ["lock_freq_unread"], "an unlock is asked to take both off");
  });

  it("names a recorded lock the command does not write", () => {
    assert.deepEqual(lockScope({ kind: "bands", lteBands: [1] }, reading(), { nrBands: [78], cellLock: null }).untouched, ["NR"]);
    assert.deepEqual(lockScope({ kind: "bands", lteBands: [1] }, reading(), { nrBands: [], cellLock: { rat: "LTE" } }).untouched, ["LTE"]);
    assert.deepEqual(lockScope({ kind: "cell", rat: "LTE" }, reading(), { nrBands: [78], cellLock: null }).untouched, ["NR"]);
  });
});

describe("lock scope: the 4G bands from before", () => {
  it("can be written back only when a request writes exactly that mask", () => {
    assert.deepEqual(lteBandsForMask(EVERY_OWN_BAND.toUpperCase()), H168_383_LTE_BANDS, "the full list, not the mask that stops at band 63");
    assert.notEqual(EVERY_OWN_BAND, ALL_BANDS_64_HEX);
    assert.equal(lteBandsForMask(ALL_BANDS_64_HEX), "all");
    for (const hex of ["", "0", "xyz", "2", "f".repeat(72)]) assert.equal(lteBandsForMask(hex), null, hex);
  });
});
