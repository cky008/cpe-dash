import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_NET_MODE_KEEP,
  HUAWEI_LTE_ALL_BANDS_MASK,
  HUAWEI_NETWORK_ALL_BANDS_MASK,
  LOCK_MODE_BAND,
  LOCK_MODE_CELL,
  LOCK_MODE_FREQ,
  LOCK_MODE_UNLOCK,
  NETWORK_MODE_AUTO,
  buildLteBandNetModeXml,
  buildLteCellLockXml,
  buildNrBandLockXml,
  buildNrCellLockXml,
  buildUnlockAllLocksXml,
} from "../src/drivers/huawei/band-lock.ts";
import { H168_383_LTE_BANDS, H168_383_NR_BANDS, bandsToHexMask, LTE_DL_EARFCN_RANGES, NR_DL_ARFCN_RANGES, hexMaskToBands, parseBandNumber } from "../src/rf-bounds.ts";
import { decomposeLteEci, decomposeNrNci } from "../src/rf-math.ts";
import { getXmlBlocks, getXmlTag } from "../src/protocols/hilink/xml.ts";

describe("BandMask bitwise codec & Cell Lock payload builders", () => {
  it("parses LTE/NR band labels and validates bounds", () => {
    assert.equal(parseBandNumber(1), 1);
    assert.equal(parseBandNumber("B3"), 3);
    assert.equal(parseBandNumber("LTE BC71"), 71);
    assert.equal(parseBandNumber("n78"), 78);
    assert.throws(() => parseBandNumber(0), /Invalid band/);
    assert.throws(() => parseBandNumber(256), /Invalid band/);
    assert.throws(() => parseBandNumber("invalid"), /Invalid band/);
  });

  it("matches exact H168-383 hardware LTEBand bitmask and N78 NR bitmask", () => {
    const h168SupportedLte = [1, 3, 5, 7, 8, 20, 28, 32, 38, 40, 41, 42, 43, 71];
    const hex = bandsToHexMask(h168SupportedLte);
    assert.equal(hex, "40000007a0880800d5");
    assert.deepEqual(hexMaskToBands(hex.toUpperCase()), h168SupportedLte);

    assert.equal(bandsToHexMask(["B1", "B3"]), "5");
    assert.equal(bandsToHexMask(["N78"]), "20000000000000000000");
    assert.deepEqual(hexMaskToBands("20000000000000000000"), [78]);
    assert.equal(bandsToHexMask([]), "0");
    assert.deepEqual(hexMaskToBands("0"), []);
    assert.deepEqual(hexMaskToBands(""), []);
    assert.throws(() => hexMaskToBands("not-hex"), /Invalid hexadecimal/);
    assert.deepEqual(hexMaskToBands("0x0"), [], "an all-zero mask with 0x is no band");
    assert.throws(() => hexMaskToBands("f".repeat(73)), /Invalid hexadecimal/, "longer than any band mask");
    assert.deepEqual(hexMaskToBands(`2${"0".repeat(64)}`), [258], "an NR FR2 band above 255 is read as the drivers read it");
    assert.throws(() => bandsToHexMask([256]), /expected integer 1..255/, "a lock still names no band above 255");
  });

  it("builds LTE net-mode band lock and reset XML payloads", () => {
    const lockB1B3 = buildLteBandNetModeXml(["B1", "B3"]);
    assert.equal(getXmlTag(lockB1B3, "NetworkMode"), NETWORK_MODE_AUTO);
    assert.equal(getXmlTag(lockB1B3, "NetworkBand"), HUAWEI_NETWORK_ALL_BANDS_MASK);
    assert.equal(getXmlTag(lockB1B3, "LTEBand"), "5");
    assert.equal(getXmlTag(lockB1B3, "networkOption"), "2");

    // Writing the mode along: 03 goes with LTEBandOption, as the H168-383 takes it (2026-11-13)
    const resetAll = buildLteBandNetModeXml("all", { networkMode: "03", lteBandOption: "1" });
    assert.equal(resetAll, `<?xml version="1.0" encoding="UTF-8"?><request><NetworkMode>03</NetworkMode><NetworkBand>3fffffff</NetworkBand><LTEBand>${HUAWEI_LTE_ALL_BANDS_MASK}</LTEBand><LTEBandOption>1</LTEBandOption></request>`);
    assert.equal(buildLteBandNetModeXml(["B1", "B3"], { networkMode: "00", networkOption: "1" }), lockB1B3.replace("<networkOption>2</networkOption>", "<networkOption>1</networkOption>"));
    assert.equal(buildLteBandNetModeXml(["B1", "B3"], DEFAULT_NET_MODE_KEEP), lockB1B3, "the default is the verified request, byte for byte");
    assert.throws(() => buildLteBandNetModeXml([]), /At least one LTE band/);
  });

  it("builds 5G NR band lock, 4G/5G cell lock, frequency lock, and unlock XML payloads", () => {
    const nrBandXml = buildNrBandLockXml(["N78", "N41"]);
    const nrInfo = getXmlBlocks(nrBandXml, "nr_info")[0]!;
    assert.equal(getXmlTag(nrInfo, "lock_mode"), String(LOCK_MODE_BAND));
    assert.equal(getXmlTag(nrInfo, "all_bands"), bandsToHexMask([41, 78]));
    assert.equal(getXmlBlocks(nrInfo, "freq_info").length, 2);
    assert.throws(() => buildNrBandLockXml([]), /At least one 5G NR band/);

    const lteCellXml = buildLteCellLockXml({ band: "B3", earfcn: 1850, pci: 211 });
    const lteCellBlock = getXmlBlocks(lteCellXml, "lte_info")[0]!;
    assert.equal(getXmlTag(lteCellBlock, "lock_mode"), String(LOCK_MODE_CELL));
    assert.equal(getXmlTag(lteCellBlock, "band"), "3");
    assert.equal(getXmlTag(lteCellBlock, "freq"), "1850");
    assert.equal(getXmlTag(lteCellBlock, "pci"), "211");
    assert.equal(getXmlTag(lteCellBlock, "all_bands"), "4");

    const lteFreqOnlyXml = buildLteCellLockXml({ band: 1, earfcn: 300 });
    assert.equal(
      getXmlTag(getXmlBlocks(lteFreqOnlyXml, "lte_info")[0]!, "lock_mode"),
      String(LOCK_MODE_FREQ)
    );

    const nrCellXml = buildNrCellLockXml({ band: "N78", nrArfcn: 650000, pci: 211 });
    const lteInNr = getXmlBlocks(nrCellXml, "lte_info")[0]!;
    const nrCellBlock = getXmlBlocks(nrCellXml, "nr_info")[0]!;
    assert.equal(getXmlTag(lteInNr, "lock_mode"), String(LOCK_MODE_UNLOCK));
    assert.equal(getXmlTag(nrCellBlock, "lock_mode"), String(LOCK_MODE_CELL));
    assert.equal(getXmlTag(nrCellBlock, "band"), "78");
    assert.equal(getXmlTag(nrCellBlock, "freq"), "650000");
    assert.equal(getXmlTag(nrCellBlock, "pci"), "211");
    assert.equal(getXmlTag(nrCellBlock, "all_bands"), "20000000000000000000");

    assert.throws(() => buildLteCellLockXml({ band: 3, earfcn: 0, pci: 10 }), /Invalid ARFCN/);
    assert.throws(() => buildNrCellLockXml({ band: 78, nrArfcn: 650000, pci: 1008 }), /Invalid PCI/);

    const unlockXml = buildUnlockAllLocksXml();
    assert.equal(getXmlTag(getXmlBlocks(unlockXml, "lte_info")[0]!, "lock_mode"), "0");
    assert.equal(getXmlTag(getXmlBlocks(unlockXml, "nr_info")[0]!, "lock_mode"), "0");
  });

  it("decomposes 28-bit LTE ECI and 36-bit NR NCI into NodeB ID and Sector ID", () => {
    // Synthetic 28-bit ECI fixture: 0x0800001E = 134217758 -> eNodeB = 524288, sector = 30
    const lteDec = decomposeLteEci("134217758");
    assert.deepEqual(lteDec, { eci: 134217758, eNodeBId: 524288, sectorId: 30 });
    const lteHex = decomposeLteEci("0x0800001E");
    assert.deepEqual(lteHex, { eci: 134217758, eNodeBId: 524288, sectorId: 30 });
    assert.throws(() => decomposeLteEci("-1"), /Invalid 28-bit LTE ECI/);
    assert.throws(() => decomposeLteEci("268435456"), /Invalid 28-bit LTE ECI range/);

    // Synthetic 36-bit NR NCI: gNodeB (24-bit) = 4194305, sector (12-bit) = 7 -> (4194305 << 12) | 7
    const nciVal = (4194305n << 12n) | 7n;
    const nrDec = decomposeNrNci(nciVal.toString(10), 24);
    assert.deepEqual(nrDec, { nci: nciVal, gNodeBId: 4194305n, sectorId: 7 });
    assert.throws(() => decomposeNrNci("100", 20), /gNodeB bit length/);
    assert.throws(() => decomposeNrNci(-1n, 24), /Invalid 36-bit NR NCI/);
  });
});

describe("lock parameters are bounded by the H168-383 band list and 3GPP ARFCN ranges", () => {
  it("only locks LTE bands the router advertises in net-mode-list", () => {
    assert.equal(bandsToHexMask(H168_383_LTE_BANDS), "40000007a0880800d5", "matches the router's LTEBandList mask");
    assert.deepEqual(Object.keys(LTE_DL_EARFCN_RANGES).map(Number), [...H168_383_LTE_BANDS]);
    for (const unsupported of ["B2", "B4", "B66", 99, "LTE BC255"]) {
      assert.throws(() => buildLteBandNetModeXml([unsupported]), /not supported by the H168-383/, String(unsupported));
    }
    assert.throws(() => buildLteBandNetModeXml(["B1", "B2"]), /B2/);
    assert.equal(getXmlTag(buildLteBandNetModeXml(["B71"]), "LTEBand"), "400000000000000000");
  });

  it("only locks NR bands from the H168-383 hardware band list", () => {
    assert.deepEqual(H168_383_NR_BANDS, [1, 3, 5, 7, 8, 20, 28, 38, 40, 41, 71, 75, 77, 78, 79]);
    assert.deepEqual(Object.keys(NR_DL_ARFCN_RANGES).map(Number), [...H168_383_NR_BANDS], "one ARFCN range per supported band");
    for (const unsupported of ["N255", "N2", "N76", "N66", "N80"]) {
      assert.throws(() => buildNrBandLockXml([unsupported]), /not supported by the H168-383/, unsupported);
    }
    assert.throws(() => buildNrBandLockXml(["N78", "N2"]), /N2/);
    assert.equal(getXmlTag(getXmlBlocks(buildNrBandLockXml(["N28", "N78"]), "nr_info")[0]!, "all_bands"), bandsToHexMask([28, 78]));
    assert.equal(getXmlTag(buildNrCellLockXml({ band: "N71", nrArfcn: 126000 }), "freq"), "126000", "n71 (600 MHz) is in the hardware list");
    assert.throws(() => buildNrCellLockXml({ band: "N71", nrArfcn: 131000 }), /Invalid ARFCN 131000 for N71 \(3GPP DL NR-ARFCN 123400\.\.130400\)/);
  });

  it("rejects a cell lock whose ARFCN lies outside the band's downlink range", () => {
    assert.throws(() => buildLteCellLockXml({ band: "B3", earfcn: 300, pci: 211 }), /Invalid ARFCN 300 for B3 \(3GPP DL EARFCN 1200\.\.1949\)/);
    assert.throws(() => buildLteCellLockXml({ band: "B20", earfcn: 1850 }), /for B20/);
    assert.throws(() => buildNrCellLockXml({ band: "N78", nrArfcn: 422000, pci: 1 }), /Invalid ARFCN 422000 for N78/);
    assert.throws(() => buildLteCellLockXml({ band: "B2", earfcn: 900 }), /not supported by the H168-383/);
    assert.throws(() => buildLteCellLockXml({ band: "B3", earfcn: 1850.5 }), /Invalid ARFCN/);
    // Real neighbour-scan pairs and the band edges are accepted
    for (const [band, earfcn] of [["B1", 100], ["B3", 1700], ["B3", 1200], ["B3", 1949], ["B1", 0], ["B71", 68600]] as const) {
      assert.equal(getXmlTag(buildLteCellLockXml({ band, earfcn }), "freq"), String(earfcn));
    }
    assert.equal(getXmlTag(buildNrCellLockXml({ band: "N78", nrArfcn: 650000, pci: 211 }), "freq"), "650000");
  });

  it("bounds the PCI per RAT: LTE has 504 cell identities (TS 36.211), NR 1008 (TS 38.211)", () => {
    assert.equal(getXmlTag(buildLteCellLockXml({ band: "B3", earfcn: 1850, pci: 0 }), "pci"), "0");
    assert.equal(getXmlTag(buildLteCellLockXml({ band: "B3", earfcn: 1850, pci: 503 }), "pci"), "503");
    for (const pci of [504, 1007, -1, 3.5]) {
      assert.throws(() => buildLteCellLockXml({ band: "B3", earfcn: 1850, pci }), /Invalid PCI .* for LTE \(expected integer 0\.\.503\)/, String(pci));
    }
    assert.equal(getXmlTag(buildNrCellLockXml({ band: "N78", nrArfcn: 650000, pci: 1007 }), "pci"), "1007");
    assert.throws(() => buildNrCellLockXml({ band: "N78", nrArfcn: 650000, pci: 1008 }), /Invalid PCI "1008" for NR \(expected integer 0\.\.1007\)/);
  });
});
