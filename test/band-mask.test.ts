import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { ALL_BANDS_64, ALL_BANDS_64_HEX, MAX_MASK_BAND, bandsOfMask, hexToBands, hexToMask, isAllBands64, isMaskBand, maskOfBands, maskToHex } from "../src/band-mask.ts";

describe("band masks: the one implementation", () => {
  it("encodes and decodes bands both ways, band b at bit b - 1", () => {
    assert.equal(maskOfBands([1, 3, 8]), 0x85n);
    assert.equal(maskOfBands([]), 0n);
    assert.deepEqual(bandsOfMask(0x85n), [1, 3, 8]);
    assert.deepEqual(bandsOfMask(maskOfBands([262, 78, 1]) ?? 0n), [1, 78, 262]);
    assert.equal(maskToHex(0x85n), "85");
    assert.equal(maskToHex(0xa3n, { prefix: "0x", upper: true }), "0xA3");
    assert.equal(maskToHex(0n), "");
    assert.equal(maskToHex(0n, { zero: "0" }), "0");
  });

  it("refuses nothing by throwing: a band no mask carries gives null", () => {
    for (const band of [0, -1, 1.5, MAX_MASK_BAND + 1, Number.NaN]) {
      assert.equal(isMaskBand(band), false, String(band));
      assert.equal(maskOfBands([1, band]), null, String(band));
    }
    assert.equal(isMaskBand(MAX_MASK_BAND), true);
  });

  it("reads a mask with or without 0x, in either case, with spaces and leading zeros", () => {
    for (const text of ["85", "0x85", "0X85", " 0085 ", "0x0085"]) assert.deepEqual(hexToBands(text), [1, 3, 8], text);
    assert.deepEqual(hexToBands("0"), []);
    assert.deepEqual(hexToBands("40000007a0880800d5"), [1, 3, 5, 7, 8, 20, 28, 32, 38, 40, 41, 42, 43, 71]);
    assert.deepEqual(hexToBands("20000000000000000000"), [78]);
  });

  it("gives null for what is not a mask, and drops bits above the highest band", () => {
    for (const text of ["", "0x", "xyz", "12g", "-1", "1 2", "f".repeat(73)]) assert.equal(hexToMask(text), null, JSON.stringify(text));
    assert.equal(hexToBands(null), null);
    assert.deepEqual(hexToBands("f".repeat(72)), Array.from({ length: MAX_MASK_BAND }, (_, i) => i + 1));
  });

  it("knows the 64-bit every-band mask whatever its spelling", () => {
    assert.equal(ALL_BANDS_64, BigInt(`0x${ALL_BANDS_64_HEX}`));
    for (const text of [ALL_BANDS_64_HEX, "7FFFFFFFFFFFFFFF", "007fffffffffffffff", "0x7fffffffffffffff", " 7fffffffffffffff "]) assert.equal(isAllBands64(text), true, text);
    for (const text of ["ffffffffffffffff", "7ffffffffffffffe", "", "all"]) assert.equal(isAllBands64(text), false, text);
  });

  it("imports nothing, so every layer can use it", () => {
    const source = readFileSync(new URL("../src/band-mask.ts", import.meta.url), "utf8");
    assert.doesNotMatch(source, /^\s*import\b/m);
  });
});
