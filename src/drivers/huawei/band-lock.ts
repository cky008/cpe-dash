import {
  type BandInput,
  H168_383_NETWORK_BAND_HEX,
  type RatName,
  bandsToHexMask,
  parseSupportedLteBand,
  parseSupportedNrBand,
  validateArfcnInBand,
  validatePci,
} from "../../rf-bounds.ts";
import { buildXmlRequest, getXmlBlocks, getXmlTag } from "../../protocols/hilink/xml.ts";
import { ALL_BANDS_64_HEX } from "../../band-mask.ts";

/** The LTE mask the H168-383 takes as "no band lock" (`src/band-mask.ts`). */
export const HUAWEI_LTE_ALL_BANDS_MASK = ALL_BANDS_64_HEX;
export const HUAWEI_NETWORK_ALL_BANDS_MASK = H168_383_NETWORK_BAND_HEX;

export const NETWORK_MODE_AUTO = "00";
export const NETWORK_MODE_4G_ONLY = "03";
export const NETWORK_MODE_5G_ONLY = "08";

/**
 * The network mode a band lock writes along with the LTE mask on the H168-383: its `net-mode` takes a
 * write only with the mode's own field, `networkOption` with `00` (1 SA only, 0 NSA only, 2 SA and NSA)
 * or `LTEBandOption` with `03` (0 4G only, 2 TDD only, 1 FDD only); with it the lock keeps the mode
 * (both checked on the router, 2026-11-13). `DEFAULT_NET_MODE_KEEP`, 00 with networkOption 2, is the
 * request the H168-383 was verified with, byte for byte.
 */
export type NetModeKeep = { networkMode: "00"; networkOption: "0" | "1" | "2" } | { networkMode: "03"; lteBandOption: "0" | "1" | "2" };

export const DEFAULT_NET_MODE_KEEP: NetModeKeep = { networkMode: "00", networkOption: "2" };

export const LOCK_MODE_UNLOCK = 0;
export const LOCK_MODE_FREQ = 1;
export const LOCK_MODE_CELL = 2;
export const LOCK_MODE_BAND = 3;

/**
 * How a `lock-freq` payload checks what it names: a band of the router, and a channel in that band's
 * downlink range. The H168-383's are its own band lists (the verified payloads, byte for byte);
 * another HiLink model's are the 3GPP tables and the LTE bands it advertises (`hilinkLockBands`).
 * Each throws on a value it refuses; nothing is sent then.
 */
export interface LockBandCheck {
  lte(band: BandInput): number;
  nr(band: BandInput): number;
  arfcn(rat: RatName, band: number, arfcn: number): number;
  /**
   * How `all_bands` names the bands: the H168-383's page writes a hexadecimal band mask (left out);
   * the 4.x pages of the H155, H153 and H158 write a comma list of band numbers (`decimal`).
   */
  allBands?: "decimal";
  /**
   * The written forms of `all_bands` to try in turn on a model nobody verified, the one to send first
   * leading (`lockBandForms`). Left out: the one form `allBands` names, as on the H168-383.
   */
  forms?: ReadonlyArray<AllBandsForm>;
  /** Told the form whose lock read back as written, so the next lock on this router starts with it. */
  onForm?: (form: AllBandsForm) => void;
  /** The write's gate, asked again before a further form goes out; throws when the write may no longer. */
  recheck?: () => void;
  /**
   * Leave the lock as the forms left it when none took, instead of writing the one from before back:
   * in a rollback that one is the lock that cut the connection.
   */
  keepAsLeft?: true;
}

/**
 * A written form of `all_bands`: `mask`, the hexadecimal band mask the H168-383's own page writes, or
 * `decimal`, the comma list of band numbers the H155-381's 4.x page writes (Esi-Abolfazl/cpe-band-scan).
 * The names are what a write result records (`WriteFormAttempt.form`).
 */
export type AllBandsForm = "mask" | "decimal";

/** The forms a lock built with `check` goes through, in order. */
export function lockBandForms(check: Pick<LockBandCheck, "allBands" | "forms">): ReadonlyArray<AllBandsForm> {
  return check.forms && check.forms.length > 0 ? check.forms : [check.allBands === "decimal" ? "decimal" : "mask"];
}

/** `check` with `all_bands` written in `form`. */
export function inAllBandsForm<T extends LockBandCheck>(check: T, form: AllBandsForm): T {
  const { allBands: _allBands, ...rest } = check;
  return (form === "decimal" ? { ...rest, allBands: "decimal" } : rest) as T;
}

/** `all_bands` of a lock-freq payload, in the form `check` says the router's own page writes. */
export function allBandsText(bands: ReadonlyArray<number>, check: Pick<LockBandCheck, "allBands">): string {
  const sorted = [...new Set(bands)].sort((a, b) => a - b);
  return check.allBands === "decimal" ? sorted.join(",") : bandsToHexMask(sorted);
}

export const H168_383_LOCK_BANDS: LockBandCheck = { lte: parseSupportedLteBand, nr: parseSupportedNrBand, arfcn: validateArfcnInBand };

export interface LteCellLockParams {
  band: BandInput;
  earfcn: number;
  pci?: number;
}

export interface NrCellLockParams {
  band: BandInput;
  nrArfcn: number;
  pci?: number;
}

/**
 * Build XML payload for `POST /api/net/net-mode` to lock 4G LTE bands or restore all LTE bands.
 */
export function buildLteBandNetModeXml(
  lteBands: ReadonlyArray<BandInput> | "all",
  keep: NetModeKeep = DEFAULT_NET_MODE_KEEP
): string {
  let lteMask: string;
  if (lteBands === "all") {
    lteMask = HUAWEI_LTE_ALL_BANDS_MASK;
  } else {
    if (lteBands.length === 0) {
      throw new Error("At least one LTE band is required (or pass 'all' to unlock)");
    }
    lteMask = bandsToHexMask(lteBands.map(parseSupportedLteBand));
  }
  return buildXmlRequest({
    NetworkMode: keep.networkMode,
    NetworkBand: HUAWEI_NETWORK_ALL_BANDS_MASK,
    LTEBand: lteMask,
    ...(keep.networkMode === "00" ? { networkOption: Number(keep.networkOption) } : { LTEBandOption: Number(keep.lteBandOption) }),
  });
}

/**
 * Build XML payload for `POST /api/net/lock-freq` (`lock_mode=3`) to lock 5G NR bands on H168-383.
 */
export function buildNrBandLockXml(nrBands: ReadonlyArray<BandInput>, check: LockBandCheck = H168_383_LOCK_BANDS): string {
  if (nrBands.length === 0) {
    throw new Error("At least one 5G NR band is required");
  }
  const uniqueSorted = [...new Set(nrBands.map((band) => check.nr(band)))].sort((a, b) => a - b);
  return buildXmlRequest({
    lte_info: {
      lock_mode: LOCK_MODE_UNLOCK,
      freq_infos: "",
      all_bands: "",
    },
    nr_info: {
      lock_mode: LOCK_MODE_BAND,
      freq_infos: {
        freq_info: uniqueSorted.map((band) => ({ band })),
      },
      all_bands: allBandsText(uniqueSorted, check),
    },
  });
}

/**
 * Build XML payload for `POST /api/net/lock-freq` to lock a 4G LTE cell (`lock_mode=2`)
 * or frequency (`lock_mode=1` when `pci` is omitted).
 */
export function buildLteCellLockXml(params: LteCellLockParams, check: LockBandCheck = H168_383_LOCK_BANDS): string {
  const band = check.lte(params.band);
  const freq = check.arfcn("LTE", band, params.earfcn);
  const hasPci = params.pci !== undefined;
  const freqInfo: Record<string, number> = { band, freq };
  if (hasPci) {
    freqInfo["pci"] = validatePci("LTE", params.pci!);
  }

  return buildXmlRequest({
    lte_info: {
      lock_mode: hasPci ? LOCK_MODE_CELL : LOCK_MODE_FREQ,
      freq_infos: {
        freq_info: freqInfo,
      },
      all_bands: allBandsText([band], check),
    },
  });
}

/**
 * Build XML payload for `POST /api/net/lock-freq` to lock a 5G NR cell (`lock_mode=2`)
 * or NR-ARFCN frequency (`lock_mode=1` when `pci` is omitted).
 */
export function buildNrCellLockXml(params: NrCellLockParams, check: LockBandCheck = H168_383_LOCK_BANDS): string {
  const band = check.nr(params.band);
  const freq = check.arfcn("NR", band, params.nrArfcn);
  const hasPci = params.pci !== undefined;
  const freqInfo: Record<string, number> = { band, freq };
  if (hasPci) {
    freqInfo["pci"] = validatePci("NR", params.pci!);
  }

  return buildXmlRequest({
    lte_info: {
      lock_mode: LOCK_MODE_UNLOCK,
      freq_infos: "",
      all_bands: "",
    },
    nr_info: {
      lock_mode: hasPci ? LOCK_MODE_CELL : LOCK_MODE_FREQ,
      freq_infos: {
        freq_info: freqInfo,
      },
      all_bands: allBandsText([band], check),
    },
  });
}

/**
 * Build XML payload for `POST /api/net/lock-freq` (`lock_mode=0`) to clear all 4G & 5G cell/freq/NR-band locks.
 */
export function buildUnlockAllLocksXml(): string {
  return buildXmlRequest({
    lte_info: {
      lock_mode: LOCK_MODE_UNLOCK,
      freq_infos: "",
      all_bands: "",
    },
    nr_info: {
      lock_mode: LOCK_MODE_UNLOCK,
      freq_infos: "",
      all_bands: "",
    },
  });
}

/** One side (`lte_info` or `nr_info`) of a `GET /api/net/lock-freq` answer. */
export interface LockFreqSide {
  /** `lock_mode`: 0 none, 1 a channel, 2 a cell, 3 bands (`null`: not a number). */
  mode: number | null;
  /** Each `freq_info`: its band, and the channel and PCI where it names them. */
  entries: Array<{ band: number | null; freq: number | null; pci: number | null }>;
  /** `all_bands` as the router reports it, trimmed (`null`: the side has no such tag). */
  allBands: string | null;
}

/** What `GET /api/net/lock-freq` reports, per side (`null`: the answer has no such side). */
export interface LockFreqState {
  lte: LockFreqSide | null;
  nr: LockFreqSide | null;
  /** The router keeps one 4G lock in plain fields instead of two sides (`flatLockSide`). */
  flat?: true;
}

function lockNumber(raw: string | null): number | null {
  const text = (raw ?? "").trim();
  return /^\d{1,7}$/.test(text) ? Number(text) : null;
}

function lockSide(xml: string, tag: "lte_info" | "nr_info"): LockFreqSide | null {
  const block = getXmlBlocks(xml, tag)[0];
  if (block === undefined) return null;
  return {
    mode: lockNumber(getXmlTag(block, "lock_mode")),
    entries: getXmlBlocks(block, "freq_info").slice(0, 64).map((info) => ({
      band: lockNumber(getXmlTag(info, "band")),
      freq: lockNumber(getXmlTag(info, "freq")),
      pci: lockNumber(getXmlTag(info, "pci")),
    })),
    allBands: getXmlTag(block, "all_bands")?.trim() ?? null,
  };
}

/**
 * The plain fields an N5368X keeps its lock in (10.0.5.2(H1SP8C1228), after saadsalam85/huawei-n5368x-tool
 * `a982966`): `Enable` 0 none, 1 a channel, 2 a cell, with `Freq`, `Band` and the PCI in `CellId`. That
 * record only ever sends `Mode` 0, for 4G; what another `Mode` locks is not on record, so such a lock
 * reads as unknown (`mode: null`).
 */
function flatLockSide(xml: string): LockFreqSide | null {
  const [mode, enable, freq, band, pci] = ["Mode", "Enable", "Freq", "Band", "CellId"].map((tag) => getXmlTag(xml, tag));
  if (enable == null || freq == null || band == null || pci == null) return null;
  const held = lockNumber(enable);
  if (held === 0) return { mode: 0, entries: [], allBands: null };
  if ((held !== 1 && held !== 2) || lockNumber(mode ?? "0") !== 0) return { mode: null, entries: [], allBands: null };
  return { mode: held, entries: [{ band: lockNumber(band), freq: lockNumber(freq), pci: held === 2 ? lockNumber(pci) : null }], allBands: null };
}

/** A `lock-freq` payload written for two sides, as the plain fields of such a router; `null` for a lock they cannot hold. */
export function flatLockXml(xml: string): string | null {
  const side = lockSide(xml, "lte_info");
  const entry = side?.entries[0];
  if (side?.mode === 0) return buildXmlRequest({ Mode: 0, Enable: 0, Freq: 0, Band: 0, CellId: 0 });
  if ((side?.mode !== 1 && side?.mode !== 2) || side.entries.length !== 1 || entry?.band == null || entry.freq == null) return null;
  return buildXmlRequest({ Mode: 0, Enable: side.mode, Freq: entry.freq, Band: entry.band, CellId: entry.pci ?? 0 });
}

/**
 * Read a `GET /api/net/lock-freq` answer: the same two sides the lock payloads write. The H168-383
 * refuses this read (`100003`, section 3.4); other models of the 4.4 web interface answer it (#71).
 */
export function parseLockFreq(xml: string): LockFreqState {
  const [lte, nr] = [lockSide(xml, "lte_info"), lockSide(xml, "nr_info")];
  const flat = lte === null && nr === null ? flatLockSide(xml) : null;
  return flat ? { lte: flat, nr: null, flat: true } : { lte, nr };
}
