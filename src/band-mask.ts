/**
 * Band masks, the one implementation every family's driver, the HiLink parts, the device report and
 * the console use: band `b` is bit `b − 1` of a hexadecimal number, with or without `0x`, in either
 * case, leading zeros allowed. No imports and no errors thrown: a caller that must refuse a band
 * throws its own error (`drivers/bands.ts`: `400 VALIDATION_ERROR`; `rf-bounds.ts`: a plain `Error`).
 */

/** Highest band any family names (NR FR2 goes up to n262); higher bits of a mask are not bands. */
export const MAX_MASK_BAND = 262;

/** Longest mask read: 72 hexadecimal digits (n262 needs 66, leading zeros aside). */
const MAX_HEX_DIGITS = 72;

/** The 64-bit mask HiLink-style firmware takes as "every band" (bands 1 to 63). */
export const ALL_BANDS_64 = 0x7fffffffffffffffn;
export const ALL_BANDS_64_HEX = "7fffffffffffffff";

/** A band a mask can carry: an integer from 1 to `MAX_MASK_BAND`. */
export function isMaskBand(band: number): boolean {
  return Number.isInteger(band) && band >= 1 && band <= MAX_MASK_BAND;
}

/** The mask of `bands`; `null` when one of them is not a band a mask can carry. */
export function maskOfBands(bands: Iterable<number>): bigint | null {
  let mask = 0n;
  for (const band of bands) {
    if (!isMaskBand(band)) return null;
    mask |= 1n << BigInt(band - 1);
  }
  return mask;
}

/** The bands of a mask, ascending (bits above `MAX_MASK_BAND` are not bands). */
export function bandsOfMask(mask: bigint): number[] {
  const out: number[] = [];
  for (let band = 1; band <= MAX_MASK_BAND; band++) {
    if ((mask >> BigInt(band - 1)) & 1n) out.push(band);
  }
  return out;
}

/** A hexadecimal mask (`"85"`, `"0x85"`, `" 0XA3E2 "`) as a number; `null` when it is not one. */
export function hexToMask(text: string): bigint | null {
  const clean = text.trim().replace(/^0x/i, "");
  if (clean.length === 0 || clean.length > MAX_HEX_DIGITS || !/^[0-9a-fA-F]+$/.test(clean)) return null;
  return BigInt(`0x${clean}`);
}

/** A hexadecimal mask to sorted bands; `null` when it is not one. */
export function hexToBands(text: string | null): number[] | null {
  if (text === null) return null;
  const mask = hexToMask(text);
  return mask === null ? null : bandsOfMask(mask);
}

/** A mask as hexadecimal: no leading zeros, lower case unless `upper`, `""` for no band unless `zero` says otherwise. */
export function maskToHex(mask: bigint, opts: { prefix?: "0x" | ""; upper?: boolean; zero?: string } = {}): string {
  if (mask === 0n) return opts.zero ?? "";
  const hex = mask.toString(16);
  return `${opts.prefix ?? ""}${opts.upper ? hex.toUpperCase() : hex}`;
}

/** Whether a hexadecimal mask is `ALL_BANDS_64` (case, `0x` and leading zeros aside). */
export function isAllBands64(text: string): boolean {
  return hexToMask(text) === ALL_BANDS_64;
}
