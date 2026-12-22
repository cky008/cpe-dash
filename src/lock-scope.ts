/**
 * What a band or cell lock on the H168-383 writes, and what of the state before it cannot be put
 * back. No I/O: the console says it before a lock is sent. Nothing here changes a request:
 * `drivers/huawei/band-lock.ts` builds them, and `test/lock-scope.test.ts` compares every field named
 * here with the payloads it builds.
 *
 * Two endpoints carry the locks (section 3.4 of the protocol notes):
 * - `net-mode` holds the 4G band mask FengSui locks 4G bands with. A write also names the network mode and `NetworkBand`, which
 *   the payload sets to one fixed value whatever the router had. The poll reads all of them.
 * - `lock-freq` holds every channel or cell lock and band locks, one part per network: the 5G ones
 *   FengSui sets, and those set on the router's own page, which puts its 4G band lock here too. This
 *   router refuses FengSui's read of it (`100003`), so what was there before is only ever what FengSui
 *   itself wrote: its own record, never a reading.
 */

import { ALL_BANDS_64, ALL_BANDS_64_HEX, bandsOfMask, hexToMask, maskOfBands } from "./band-mask.ts";
import { type BandInput, H168_383_LTE_BANDS, H168_383_NETWORK_BAND_HEX, type RatName, bandsToHexMask } from "./rf-bounds.ts";

/** One lock command, as the console and the API send it. */
export type LockWrite =
  | { kind: "bands"; lteBands?: ReadonlyArray<BandInput> | "all" | undefined; nrBands?: ReadonlyArray<BandInput> | "all" | undefined }
  | { kind: "cell"; rat: RatName }
  | { kind: "unlock" };

/** The `net-mode` reading of a poll (`BandConfigSnapshot`), as far as a lock goes. */
export interface NetModeReading {
  networkMode: string;
  networkBandHex: string;
  lteBandHex: string;
  networkOption?: string | undefined;
  lteBandOption?: string | undefined;
}

/** FengSui's own record of its locks (`PersistedLockState`): what it wrote, not what the router says. */
export interface LockRecord {
  nrBands: ReadonlyArray<number>;
  cellLock: { rat: RatName } | null;
}

export type LockFieldName = "NetworkMode" | "networkOption" | "LTEBandOption" | "NetworkBand" | "LTEBand" | "lte_info" | "nr_info";

export interface LockField {
  request: "net-mode" | "lock-freq";
  field: LockFieldName;
  /** `keep`: written with the value the router reported; `set`: with a new one; `clear`: whatever limit is there is taken off. */
  action: "keep" | "set" | "clear";
  /** The value differs from the one reported before (`null`: there is no reading to compare with). */
  changes: boolean | null;
}

/** Why the router cannot be put back exactly as it was. */
export type LockLoss =
  /** No usable reading of the network mode: the write sets automatic with SA and NSA. */
  | { kind: "mode_unread" }
  /** The router is in a mode a lock cannot write along: the write sets automatic with SA and NSA. */
  | { kind: "mode_replaced" }
  | { kind: "network_mask_unread" }
  /** `NetworkBand` was not the one value FengSui writes. */
  | { kind: "network_mask_differs" }
  | { kind: "lte_mask_unread" }
  /** The 4G mask names bands FengSui does not write on this router. */
  | { kind: "lte_mask_foreign" }
  /** What `lock-freq` held before cannot be read, so it can be taken off but not put back. */
  | { kind: "lock_freq_unread" }
  /** The recorded lock of the network the command did not name is taken off with it. */
  | { kind: "peer_cleared"; rat: RatName };

export interface LockScope {
  /** Every field the command writes, in the order it is sent. */
  fields: LockField[];
  /** Recorded locks on `lock-freq` this command does not write. */
  untouched: RatName[];
  losses: LockLoss[];
}

/** `a` and `b` are the same mask (case, `0x` and leading zeros aside); `null` when either is not one. */
function sameMask(a: string | null | undefined, b: string | null | undefined): boolean | null {
  const [x, y] = [hexToMask(a ?? ""), hexToMask(b ?? "")];
  return x === null || y === null ? null : x === y;
}

/** The mode a lock writes along: the reported one, or why it cannot (`netModeKeepOf` decides the same way). */
function modeOf(reading: NetModeReading | null): { mode: string; option: string } | "mode_unread" | "mode_replaced" {
  if (!reading || reading.networkMode.trim() === "") return "mode_unread";
  if (reading.networkMode !== "00" && reading.networkMode !== "03") return "mode_replaced";
  const option = reading.networkMode === "00" ? reading.networkOption : reading.lteBandOption;
  if (option === undefined) return "mode_unread";
  return option === "0" || option === "1" || option === "2" ? { mode: reading.networkMode, option } : "mode_replaced";
}

/**
 * The 4G bands that write exactly this mask again: a list, `"all"` for the 64-bit "every band" mask,
 * or `null` when no request does. Every band of the router ticked is not `"all"`: that mask stops at
 * band 63, and the router's own list goes on to B71.
 */
export function lteBandsForMask(hex: string): number[] | "all" | null {
  const mask = hexToMask(hex);
  if (mask === null || mask === 0n) return null;
  if (mask === ALL_BANDS_64) return "all";
  const bands = bandsOfMask(mask);
  return maskOfBands(bands) === mask && bands.every((band) => H168_383_LTE_BANDS.includes(band)) ? bands : null;
}

/** The networks FengSui's record has a `lock-freq` lock on. */
function recordedRats(record: LockRecord | null): RatName[] {
  if (!record) return [];
  return (["LTE", "NR"] as const).filter((rat) => record.cellLock?.rat === rat || (rat === "NR" && record.nrBands.length > 0));
}

/** What the command does to the two parts of `lock-freq` (`null`: the part is not in the request). */
function lockFreqOf(write: LockWrite): { lte: "set" | "clear" | null; nr: "set" | "clear" | null } {
  if (write.kind === "unlock") return { lte: "clear", nr: "clear" };
  // A 4G cell lock leaves the 5G part out; every 5G write clears the 4G part
  if (write.kind === "cell") return write.rat === "LTE" ? { lte: "set", nr: null } : { lte: "clear", nr: "set" };
  if (write.nrBands === undefined) return { lte: null, nr: null };
  return { lte: "clear", nr: write.nrBands === "all" ? "clear" : "set" };
}

/** The 4G mask the command writes (`null`: it does not write `net-mode`). */
function lteMaskOf(write: LockWrite): string | null {
  if (write.kind === "unlock") return ALL_BANDS_64_HEX;
  if (write.kind === "cell" || write.lteBands === undefined) return null;
  return write.lteBands === "all" ? ALL_BANDS_64_HEX : bandsToHexMask(write.lteBands);
}

/**
 * What `write` touches on the router, judged against the latest reading and FengSui's record, and
 * what of the state before it cannot be restored afterwards.
 */
export function lockScope(write: LockWrite, before: NetModeReading | null, record: LockRecord | null): LockScope {
  const losses: LockLoss[] = [];
  const netMode: LockField[] = [];
  const lteMask = lteMaskOf(write);
  if (lteMask !== null) {
    const mode = modeOf(before);
    const kept = typeof mode !== "string";
    const option = kept && mode.mode === "03" ? "LTEBandOption" : "networkOption";
    const modeChanges = kept ? false : mode === "mode_replaced" ? true : null;
    const networkSame = sameMask(before?.networkBandHex, H168_383_NETWORK_BAND_HEX);
    const lteSame = sameMask(before?.lteBandHex, lteMask);
    const flip = (same: boolean | null): boolean | null => (same === null ? null : !same);
    netMode.push(
      { request: "net-mode", field: "NetworkMode", action: kept ? "keep" : "set", changes: modeChanges },
      { request: "net-mode", field: "NetworkBand", action: "set", changes: flip(networkSame) },
      { request: "net-mode", field: "LTEBand", action: lteMask === ALL_BANDS_64_HEX ? "clear" : "set", changes: flip(lteSame) },
      { request: "net-mode", field: option, action: kept ? "keep" : "set", changes: modeChanges }
    );
    if (!kept) losses.push({ kind: mode });
    if (networkSame !== true) losses.push({ kind: networkSame === null ? "network_mask_unread" : "network_mask_differs" });
    if (hexToMask(before?.lteBandHex ?? "") === null) losses.push({ kind: "lte_mask_unread" });
    else if (lteBandsForMask(before!.lteBandHex) === null) losses.push({ kind: "lte_mask_foreign" });
  }

  const freq = lockFreqOf(write);
  const lockFreq: LockField[] = [];
  if (freq.lte) lockFreq.push({ request: "lock-freq", field: "lte_info", action: freq.lte, changes: null });
  if (freq.nr) lockFreq.push({ request: "lock-freq", field: "nr_info", action: freq.nr, changes: null });
  if (lockFreq.length > 0) losses.push({ kind: "lock_freq_unread" });
  const recorded = recordedRats(record);
  // Every write that clears the part it was not asked about is a 5G one; an unlock is asked about both
  if (write.kind !== "unlock" && freq.lte === "clear" && recorded.includes("LTE")) losses.push({ kind: "peer_cleared", rat: "LTE" });
  return {
    // A band lock sends net-mode first, an unlock lock-freq first
    fields: write.kind === "unlock" ? [...lockFreq, ...netMode] : [...netMode, ...lockFreq],
    untouched: recorded.filter((rat) => freq[rat === "LTE" ? "lte" : "nr"] === null),
    losses,
  };
}
