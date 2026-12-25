import net from "node:net";
import { type AntennaModeName, type CellLockCommand, type GuardedCells, CpeControlValidationError, type PersistedLockState, type SecurityUpdateCommand, type FirewallSwitchState, validateSecurityUpdateCommand } from "../../cpe-domain.ts";
import { type WriteCheck, settleCheck } from "../../device-access.ts";
import type { EphemeralCpeSession } from "../../protocols/hilink/client.ts";
import { buildXmlRequest, getXmlTag, xmlToFlatRecord } from "../../protocols/hilink/xml.ts";
import { type BandInput, type RatName, bandsToHexMask, parseBandNumber, validatePci } from "../../rf-bounds.ts";
import { lteBandInfo, nrBandInfo } from "../../rf-math.ts";
import { ALL_BANDS_64_HEX, hexToBands, isAllBands64 } from "../../band-mask.ts";
import { ALL_LTE_BANDS, ALL_NR_BANDS } from "../bands.ts";
import { formsInOrder, sendInForms, tookForm } from "../write-forms.ts";
import { type AntennaCodes, antennaCodes } from "./antenna-codes.ts";
import { type AllBandsForm, type LockBandCheck, type LockFreqSide, type LockFreqState, allBandsText, flatLockXml, buildNrBandLockXml, buildUnlockAllLocksXml, inAllBandsForm, lockBandForms, parseLockFreq } from "./band-lock.ts";
import { cellLockStateOf, prepareCellLockPayload, readFirewallSwitches, updateAntennaMode } from "./requests.ts";

/**
 * The H168-383's own requests for the locks on `net/lock-freq` (5G bands, a channel, a cell), the
 * router switches (UPnP, DMZ, firewall, antenna), sent to another model of the same HiLink
 * web interface whose identification found those endpoints (`ROUTER_FAMILY_FACTS.huawei.probe`,
 * protocol notes appendix A.11). The payloads come from the H168-383's builders; what changes is
 * only what the router decides itself: the bands a lock may name (the 3GPP tables and the LTE bands
 * it advertises, never the H168-383's list), and the settings a switch writes back (every one the
 * router reported, as the HiLink page does, so none is reset). Each write reads first, is sent once,
 * and is read back in its own session into its `WriteCheck`; a read-back that fails never fails a
 * write the router took. The access control is the same module's (`access-control.ts`, given the
 * check). The H168-383 itself never comes here: its requests are unchanged.
 *
 * A lock on `net/lock-freq` is the one write here with two written forms on record: `all_bands` as the
 * H168-383's hexadecimal band mask, or as the comma list of band numbers the H155-381's own page
 * writes. On a model nobody confirmed a form on, a lock that names bands goes out in one form, is read
 * back, and goes out in the other when the first did not show (`sendLockFreq`,
 * `src/drivers/write-forms.ts`); the write's record names each form tried and what came of it. A real
 * H165-383 took the list and refused the mask (#71): its locks go out in the list alone
 * (`confirmedAllBands`), read back the same way.
 */

const LOCK_FREQ = "/api/net/lock-freq";
const UPNP = "/api/security/upnp";
const DMZ = "/api/security/dmz";
const FIREWALL = "/api/security/firewall-switch";
const ANTENNA_SET = "/api/device/antenna_set_type";
const ANTENNA_IN_USE = "/api/device/antenna_type";

/**
 * How long the ports get to follow a setting that read back as asked: an H165-383 still reported the
 * earlier antenna right after the write and the one asked for 13 s later (#71).
 */
const ANTENNA_SETTLE_MS = 3_000;
const ANTENNA_SETTLE_READS = 5;
/** How long each of those reads may take: with the waits, half a minute at most of a session's 90 s. */
const ANTENNA_SETTLE_READ_TIMEOUT_MS = 3_000;
/**
 * How long a form of a lock gets to show before the next one goes out: read at once, then three more
 * times 4 s apart. HiLink routers are on record answering a network-mode write with an error code and
 * applying it all the same some seconds later (`h165NetworkMode` waits for that). Whether a
 * `lock-freq` write does so too is not on record, and a second form sent on top of a lock that is
 * still being applied would say nothing about either.
 */
const LOCK_SETTLE_MS = 4_000;
const LOCK_SETTLE_READS = 4;
/** How long each of those reads may take, as `ANTENNA_SETTLE_READ_TIMEOUT_MS` does for the antenna. */
const LOCK_SETTLE_READ_TIMEOUT_MS = 3_000;
/**
 * How long after the first form a further one may still go out. A form refused at once takes about
 * 12.5 s of waiting; when it took longer than this (reads that hang), what is left of a session's 90 s
 * may not hold another form and the write-back.
 */
const LOCK_NEXT_FORM_WITHIN_MS = 20_000;
/**
 * The same limit where three forms are on record (a 4G cell lock's `decimal-both`): two forms refused at
 * once take about 25 s, and a third begun by then still leaves the session time for the write-back.
 */
const LOCK_THIRD_FORM_WITHIN_MS = 30_000;
/** How long a router with a flat `lock-freq` may take to answer a lock: it searches the network first. */
const FLAT_LOCK_TIMEOUT_MS = 20_000;

/**
 * The HiLink models whose own 4.x web page (`js/lockband.js`) locks 4G bands on `net/lock-freq`, not
 * `net/net-mode`, and names `all_bands` as a comma list of band numbers: the H155-381 and H155-181,
 * the H153 and the H158, after Esi-Abolfazl/cpe-band-scan's protocol notes, read from an H155-381's
 * page (`dabd4fc`). Their `net/net-mode` answers `-1` to a write carrying `LTEBand`. Other models keep
 * the H168-383's forms (a hexadecimal `all_bands`, LTE bands through `net/net-mode`).
 */
export function lteOnLockFreq(model: string | null | undefined): boolean {
  return /^H15[358]-\d{3}/i.test(model ?? "");
}

/**
 * The form of `all_bands` a report confirmed on a real router of this model, `null` where nobody did. An
 * H165-383 on 4.4.0.1(H1600SP1C983) answered `-1` to the mask and changed nothing, and took the decimal
 * list for a 5G band lock, a 5G cell lock and a 4G cell lock, each read back and taken off again (#71).
 */
export function confirmedAllBands(model: string | null | undefined): AllBandsForm | null {
  return (model ?? "").trim().toUpperCase() === "H165-383" ? "decimal" : null;
}

/**
 * The models whose lock leads with the decimal list: every identified one but the H168 series. The list
 * is what every record of another model shows (the pages of `lteOnLockFreq`, the H165-383 of
 * `confirmedAllBands`), the mask is on record for the H168-383 alone, so its siblings lead with the mask.
 * Either way the other form follows and the lock read back decides. A model that was not identified
 * leads with the mask, as before. The 4G bands of a model outside `lteOnLockFreq` stay on `net/net-mode`.
 */
export function listAllBands(model: string | null | undefined): boolean {
  const name = (model ?? "").trim();
  return name !== "" && !/^H168-/i.test(name);
}

/** The name the lock on `net/lock-freq` goes by where FengSui remembers which written form a model takes. */
export const LOCK_FREQ_WRITE = "lock-freq";

/**
 * The written forms of `all_bands` a lock goes through, the first to send leading. On a model a report
 * confirmed a form on (`confirmed`, `confirmedAllBands`): that form alone, whatever was remembered. On
 * any other: the form that took on this model before (`known`), else the one on record for it (the
 * decimal list where `listFirst`, `listAllBands`; the H168-383's mask on any other), and the other form
 * after it, for where the first did not show on reading back.
 */
export function lockFreqForms(listFirst: boolean, known: string | null, confirmed: AllBandsForm | null = null): AllBandsForm[] {
  if (confirmed) return [confirmed];
  const first: AllBandsForm = known === "decimal" || known === "mask" ? known : listFirst ? "decimal" : "mask";
  return [first, first === "mask" ? "decimal" : "mask"];
}

/**
 * The band checks of a lock on another HiLink model: a band of the 3GPP tables, an LTE one among those
 * the router advertises (`net/net-mode-list`; with none advertised, any), and a channel inside the
 * band's downlink range.
 */
export function hilinkLockBands(advertisedLte: ReadonlyArray<number> | null, allBands?: "decimal", forms?: Pick<LockBandCheck, "forms" | "onForm" | "recheck" | "keepAsLeft">): LockBandCheck {
  return {
    ...(allBands ? { allBands } : {}),
    ...forms,
    lte(input: BandInput): number {
      const band = parseBandNumber(input);
      if (!ALL_LTE_BANDS.includes(band)) throw new Error(`LTE band B${band} is not a 3GPP band`);
      if (advertisedLte && advertisedLte.length > 0 && !advertisedLte.includes(band)) {
        throw new Error(`B${band} is not among the LTE bands this router advertises (${advertisedLte.map((b) => `B${b}`).join(", ")})`);
      }
      return band;
    },
    nr(input: BandInput): number {
      const band = parseBandNumber(input);
      if (!ALL_NR_BANDS.includes(band)) throw new Error(`NR band N${band} is not a 3GPP band`);
      return band;
    },
    arfcn(rat: RatName, band: number, arfcn: number): number {
      const range = rat === "LTE" ? lteBandInfo(band)?.dlEarfcn : nrBandInfo(band)?.dlArfcn;
      if (!Number.isInteger(arfcn) || !range || arfcn < range[0] || arfcn > range[1]) {
        throw new Error(`Invalid ARFCN ${arfcn} for ${rat === "LTE" ? "B" : "N"}${band}${range ? ` (3GPP DL ${range[0]}..${range[1]})` : ""}`);
      }
      return arfcn;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Locks on net/lock-freq

/** The lock the router reports now; `null` when the read failed (after a write: unknown, never a failure). `timeoutMs`: a limit of its own. */
export async function lockFreqOrNull(session: EphemeralCpeSession, timeoutMs?: number): Promise<LockFreqState | null> {
  try {
    return parseLockFreq(await session.get(LOCK_FREQ, {}, timeoutMs));
  } catch {
    return null;
  }
}

export type LockFreqGuard = (state: LockFreqState | null) => void;

/** Every field must agree before the old cell can be treated as an
 * unchanged peer when the other radio was edited outside FengSui. */
export function matchesPeerCell(side: LockFreqSide | null | undefined, cell: NonNullable<PersistedLockState["cellLock"]>): boolean {
  const entry = side?.entries[0];
  return !!side && !cell.more?.length && side.entries.length === 1 && !!entry &&
    allBandsAgree(side.allBands, [cell.band]) && cell.band === entry.band && cell.arfcn === entry.freq &&
    side.mode === (cell.pci === null ? 1 : 2) && (cell.pci === null || cell.pci === entry.pci);
}

/** Compare both radios before deciding what to do about an incomplete
 * reading. One proven edit retires a watch, even when a missing field
 * elsewhere prevents a new write. */
export function compareLockFreq(
  state: LockFreqState | null, lock: PersistedLockState, lteOnLockFreq: boolean,
  restoringBands: boolean, watched?: GuardedCells, onlyBandSide?: RatName
): { edited: boolean; incomplete: string | null } {
  if (!state) return { edited: false, incomplete: null };
  let incomplete: string | null = null;
  const bandEdit = (rat: RatName, side: LockFreqSide | null) => {
    if (side?.mode == null) return false;
    const retained = lock.retainedBandInfo?.[rat];
    const expected = rat === "NR" ? lock.nrBands : lteOnLockFreq && lock.lteBands !== "all" ? lock.lteBands : [];
    if (!retained && !expected.length) return side.mode !== 0;
    if (side.mode !== 3) return true;
    const active = sideBands(side);
    if (retained) {
      if (!active?.length || !side.allBands) incomplete = "Cannot check the earlier primary and secondary carriers.";
      return (!!active?.length && active.join(",") !== retained.primary.join(",")) ||
        (!!side.allBands && side.allBands !== retained.all);
    }
    if (!active?.length && !side.allBands) {
      incomplete = "Cannot confirm which bands are still locked. Check the router's lock before trying again.";
    }
    return !allBandsAgree(side.allBands, expected) ||
      (!!active?.length && (expected.length !== active.length || !expected.every(b => active.includes(b))));
  };
  const cellEdit = (side: LockFreqSide, wanted: NonNullable<PersistedLockState["cellLock"]>) => {
    const entry = side.entries[0];
    if (side.mode === (wanted.pci === null ? 1 : 2) && side.entries.length <= 1 &&
        (entry?.band == null || entry.freq == null || (wanted.pci !== null && entry.pci == null))) {
      incomplete = "Cannot confirm which cell is still locked. Check the router's lock before trying again.";
    }
    return (side.mode != null && side.mode !== (wanted.pci === null ? 1 : 2)) ||
      !allBandsAgree(side.allBands, [wanted.band]) || side.entries.length > 1 ||
      (entry?.band != null && wanted.band !== entry.band) || (entry?.freq != null && wanted.arfcn !== entry.freq) ||
      (wanted.pci !== null && entry?.pci != null && wanted.pci !== entry.pci);
  };
  const edited = (rat: RatName, side: LockFreqSide | null) => {
    // The untouched side is copied from the final GET.
    if (onlyBandSide) return onlyBandSide === rat && bandEdit(rat, side);
    const target = lock.cellLock;
    if (!target) return bandEdit(rat, side);
    if (!side) return false;
    const prior = target.rat === rat ? target : watched?.[rat] ??
      [watched?.retained, watched?.retainedPeer].find(cell => cell?.rat === rat);
    if (prior) return cellEdit(side, prior);
    if (side.mode === 1 || side.mode === 2) return true;
    return restoringBands && bandEdit(rat, side);
  };
  const lte = edited("LTE", state.lte);
  const nr = edited("NR", state.nr);
  return { edited: lte || nr, incomplete };
}

/** The lock read before a write: it must have the side the write names, or nothing is sent. */
export async function lockFreqBefore(session: EphemeralCpeSession, rat: RatName, guard: LockFreqGuard): Promise<LockFreqState> {
  const state = parseLockFreq(await session.get(LOCK_FREQ));
  guard(state);
  if ((rat === "LTE" ? state.lte : state.nr) === null) {
    throw new CpeControlValidationError(`This router's lock-freq answer has no ${rat === "LTE" ? "4G" : "5G"} part, so it takes no such lock from FengSui; nothing was written`);
  }
  return state;
}

/** Each targeted radio must report `lock_mode` 0. A missing side in
 * the second reply alone cannot prove that the unlock took effect. */
function unlocked(state: LockFreqState, lte: boolean, nr: boolean): boolean {
  return (state.lte ? state.lte.mode === 0 : !lte) && (state.nr ? state.nr.mode === 0 : !nr);
}

/** The bands a side locks, in order (`null`: it is no band lock). */
/**
 * The bands of a side's band lock that a band lock can write back whole: `null` also when its
 * `all_bands` names bands beyond its entries (secondary-carrier-only bands, which cpe-band-scan records
 * the H155-381's page writing): a lock that wrote the entries alone would drop them.
 */
function wholeSideBands(side: LockFreqSide | null): number[] | null {
  const bands = sideBands(side);
  return bands && bands.length > 0 && allBandsAgree(side?.allBands ?? null, bands) ? bands : null;
}

/** The bands of a side's band lock (`lock_mode` 3), sorted; `null` for any other lock or a band that is not a band number (1 to 255). */
function sideBands(side: LockFreqSide | null): number[] | null {
  if (side?.mode !== 3) return null;
  const bands = side.entries.map((entry) => entry.band);
  return bands.every((band): band is number => band !== null && band >= 1 && band <= 255) ? [...new Set(bands)].sort((a, b) => a - b) : null;
}

/**
 * Whether a side's `all_bands` read back names exactly these bands: as the hexadecimal mask FengSui
 * writes, or as a comma list of band numbers, which other firmware reports (cpe-band-scan on an
 * H155-381; FengSui cannot tell yet which one a model reads). Left empty or out, it says nothing and
 * the `freq_info` entries decide.
 */
function allBandsAgree(raw: string | null, want: ReadonlyArray<number>): boolean {
  const text = raw ?? "";
  if (text === "") return true;
  const key = [...new Set(want)].sort((a, b) => a - b).join(",");
  if (/^\d{1,3}(?:,\d{1,3})*$/.test(text) && [...new Set(text.split(",").map(Number))].sort((a, b) => a - b).join(",") === key) return true;
  return hexToBands(text)?.join(",") === key;
}

/**
 * The NR bands as a saved setting (`SavedBandSetting.nrMask`): the band mask of a 5G band lock a band
 * lock can write back whole, else `"all"`: no 5G lock was on, or a channel or cell lock (or a band lock
 * naming bands beyond its entries) that no band setting writes back, so the rollback frees 5G and leaves
 * the 4G bands as it found them.
 */
export function savedNrMask(before: LockFreqState): string {
  const bands = before.nr === null || before.nr.mode === 0 ? null : wholeSideBands(before.nr);
  return bands ? bandsToHexMask(bands) : "all";
}

// One request can release both radios. A combined mismatch must not
// erase the radio that ignored it, nor adopt an unrelated later edit.
const frequencyResults = new WeakMap<WriteCheck, { before: LockFreqState; after: LockFreqState | null }>();

function sameSide(before: LockFreqSide | null, after: LockFreqSide | null): boolean {
  if (!before || !after) return before === after;
  // Some pages omit freq_infos before the write and fill it in when
  // reading back the very same selection. Compare the bands semantically.
  if (before.mode === 3 && before.allBands && !before.entries.length) {
    const held = wholeSideBands(after);
    if (held) return allBandsAgree(before.allBands, held);
  }
  return before.mode === after.mode && before.allBands === after.allBands &&
    before.entries.length === after.entries.length && before.entries.every((e, i) =>
      e.band === after.entries[i]?.band && e.pci === after.entries[i]?.pci && e.freq === after.entries[i]?.freq);
}

/** A form can also alter the other radio. Only treat it as ignored when
 * both sides still match the readings from the start of this operation. */
export function ignoredFrequency(check: WriteCheck): boolean {
  const reading = frequencyResults.get(check);
  return check.readback === "mismatch" && !!reading?.after && sameSide(reading.before.lte, reading.after.lte) &&
    sameSide(reading.before.nr, reading.after.nr);
}

/** A changed peer does not prove that the requested radio changed too. */
export function ignoredRadio(check: WriteCheck, rat: RatName): boolean {
  const reading = frequencyResults.get(check);
  const key = rat === "NR" ? "nr" : "lte";
  return check.readback === "mismatch" && !!reading?.before[key] && sameSide(reading.before[key], reading.after?.[key] ?? null);
}

/** Only mark a release that was requested and could have removed a known
 * restriction. Missing evidence is neither a success nor a manual edit. */
export function pendingReleases(check: WriteCheck, targets: { lte?: LockFreqBandTarget; nr?: LockFreqBandTarget }) {
  const reading = frequencyResults.get(check);
  const pending = (key: "lte" | "nr") => {
    const old = reading?.before[key]?.mode;
    return reading?.after?.[key]?.mode == null && (targets[key] === "all" || targets[key] === "cells") &&
      (old === 1 || old === 2 || (old === 3 && targets[key] === "all"));
  };
  return {
    ...(pending("lte") ? { pendingLteRelease: true as const } : {}),
    ...(pending("nr") ? { pendingNrRelease: true as const } : {}),
  };
}

export function confirmedFrequencyTargets<T extends { lte?: LockFreqBandTarget; nr?: LockFreqBandTarget }>(
  check: WriteCheck, targets: T
): Partial<T> {
  if (check.readback === "match") return targets;
  const applied = { ...targets };
  const reading = frequencyResults.get(check);
  for (const key of ["lte", "nr"] as const) {
    const after = reading?.after?.[key];
    if (targets[key] === "all" || targets[key] === "cells") {
      if (after?.mode !== 0) delete applied[key];
    } else if (targets[key] && ignoredRadio(check, key === "nr" ? "NR" : "LTE")) {
      delete applied[key];
    }
  }
  return applied;
}

/** Only a subsequent read can retire a watched radio. Do not copy a
 * different cell from the preparatory read into the saved watch. */
export function releasedRadios(check: WriteCheck): RatName[] {
  const reading = frequencyResults.get(check);
  return (["LTE", "NR"] as const).filter(rat => {
    const key = rat === "LTE" ? "lte" : "nr";
    return reading?.after?.[key]?.mode === 0;
  });
}

/** A complete reply can resolve a partial pre-read independently. */
export function frequencyAfter(check: WriteCheck): LockFreqState | null {
  return frequencyResults.get(check)?.after ?? null;
}

export function remainingFrequency(check: WriteCheck): PersistedLockState | null {
  const reading = frequencyResults.get(check);
  if (!reading || check.readback === "match") return null;
  return lockFreqStateAfter(reading.before, confirmedFrequencyTargets(check, { lte: "all", nr: "all" }));
}

/**
 * Lock 5G bands with the H168-383's `lock-freq` payload (`lock_mode` 3; `"all"`: every lock on it off,
 * as the H168-383's 5G unlock does), and read the lock back. Returns the lock read before.
 */
export async function checkedNrBandLock(session: EphemeralCpeSession, check: WriteCheck, nrBands: ReadonlyArray<number> | "all", bands: LockBandCheck, guard?: LockFreqGuard): Promise<LockFreqState> {
  // Built before the read: a band the router cannot take sends nothing. The unlock names no band, so it has one form
  const requests = nrBands === "all" ? [{ name: "mask" as const, built: buildUnlockAllLocksXml() }] : inEachForm(bands, (form) => buildNrBandLockXml(nrBands, form));
  const before = await lockFreqWithSides(session, ["NR"], guard);
  const want = nrBands === "all" ? [] : [...new Set(nrBands)].sort((a, b) => a - b);
  const shown = (after: LockFreqState): boolean => {
    const read = sideBands(after.nr);
    return read !== null && read.join(",") === want.join(",") && allBandsAgree(after.nr?.allBands ?? null, want);
  };
  const took = (after: LockFreqState): boolean =>
    nrBands === "all" ? unlocked(after, !!before.lte, true) : (after.lte ? after.lte.mode === 0 : !before.lte) && shown(after);
  await sendLockFreq(session, check, before, lockRun(bands, undefined, nrBands !== "all"), ["nr"], requests.map(({ name, built }) => ({ name, xml: built, shown, took })));
  return before;
}

/** `decimal-both`: a 4G cell lock that names an idle `nr_info` beside it, as the H155-381's page writes one. */
type LockFormName = AllBandsForm | "decimal-both";

/** Told the form that took: the two forms of `all_bands` alone. */
const tellForm = (bands: Pick<LockBandCheck, "onForm">) => (name: LockFormName): void => {
  if (name !== "decimal-both") bands.onForm?.(name);
};

/**
 * What a run of lock forms takes from the write: whom to tell the form that took, the write's gate to ask
 * again before a further form, and whether the lock is left as the forms left it (a rollback).
 */
interface LockRun extends Pick<LockBandCheck, "recheck" | "keepAsLeft"> {
  onForm: (name: LockFormName) => void;
  /**
   * The lock names bands in the one form the model's check came with (`LockBandCheck.forms` of one, the
   * form a report confirmed): it is read back as a form among several is, so an answer with an error
   * code does not end it, and the write's record names the form.
   */
  oneForm?: true;
}

/** `names`: the request names bands, so it is written in a form (an unlock names none). */
function lockRun(bands: LockBandCheck, onForm: (name: LockFormName) => void = tellForm(bands), names = true): LockRun {
  return {
    onForm,
    ...(bands.recheck ? { recheck: bands.recheck } : {}),
    ...(bands.keepAsLeft ? { keepAsLeft: true as const } : {}),
    ...(names && bands.forms?.length === 1 ? { oneForm: true as const } : {}),
  };
}

/** What a 4G cell lock remembers `decimal-both` by; the two forms of `all_bands` are remembered for every lock. */
const LTE_CELL_LOCK = "lte-cell-lock";

/**
 * One written form of a `lock-freq` request: its body, whether the lock read back shows the router
 * took the form (`shown`: the sides the request names read as asked), and whether the whole lock reads
 * as the write wanted (`took`: also what the request does to the other side).
 */
interface LockFreqForm {
  name: LockFormName;
  xml: string;
  shown: (after: LockFreqState) => boolean;
  took: (after: LockFreqState) => boolean;
}

/** A request in each written form of `all_bands` the router's lock bands come with, in the order to try. */
function inEachForm<T>(bands: LockBandCheck, build: (form: LockBandCheck) => T): Array<{ name: AllBandsForm; built: T }> {
  return lockBandForms(bands).map((name) => ({ name, built: build(inAllBandsForm(bands, name)) }));
}

/**
 * The lock from before as one request, each side written back as the router reported it; `null` where
 * a side reads as nothing FengSui would write back, so nothing is. `omit`: the side the forms left out,
 * as the router's page does in this network mode; the write-back leaves it out too.
 */
function lockFreqRestore(session: EphemeralCpeSession, before: LockFreqState, omit?: "lte" | "nr"): (() => Promise<unknown>) | null {
  try {
    const lte = before.lte && omit !== "lte" ? sideAsRead(before.lte, "LTE") : undefined;
    const nr = before.nr && omit !== "nr" ? sideAsRead(before.nr, "NR") : undefined;
    if (!lte && !nr) return null;
    const xml = buildXmlRequest({ ...(lte ? { lte_info: sideXml(lte) } : {}), ...(nr ? { nr_info: sideXml(nr) } : {}) });
    return () => session.postRaw(LOCK_FREQ, xml);
  } catch {
    return null;
  }
}

/**
 * Send a `lock-freq` write and read the lock back into `check`. With one form (the unlock, a router
 * with one form on record, or bands that read the same in every form: B1, B2) the request goes out
 * once, as it always did. With more, the forms go out in turn until the sides the write names (`named`)
 * read back as asked (`sendInForms`): the form that took is told to `lock.onForm`, and when none did,
 * the lock from before is written back where the attempts changed it (not in a rollback,
 * `lock.keepAsLeft`; without the side the request left out, `omit`). A form that does not show at
 * once is read again for a few seconds before the next goes out (`LOCK_SETTLE_MS`). A read-back that
 * still lacks a side the write names, or one the lock had before, says nothing about the form, so no
 * other form follows it. Returns the lock read back (`null`: unreadable).
 *
 * A lock in the one form a report confirmed for the model (`lock.oneForm`) is read back the same way,
 * with nothing to follow it: the H165-383 that form was confirmed on answered `-1` to a 4G cell lock
 * and held it all the same (#71), so the lock read back decides there too. A request that names no band
 * (an unlock, a side written back as read) is in no form and goes out as it always did.
 */
async function sendLockFreq(
  session: EphemeralCpeSession,
  check: WriteCheck,
  before: LockFreqState,
  lock: LockRun,
  named: ReadonlyArray<"lte" | "nr">,
  built: ReadonlyArray<LockFreqForm>,
  omit?: "lte" | "nr"
): Promise<LockFreqState | null> {
  if (before.flat && built[0]) return await sendFlatLock(session, check, before, built[0], lock.keepAsLeft === true);
  const forms = built.filter((form, i) => built.findIndex((other) => other.xml === form.xml) === i);
  const [first, ...others] = forms;
  check.endpoints.push(LOCK_FREQ);
  if (first && others.length === 0 && !(lock.oneForm && built.length === 1)) {
    await session.postRaw(LOCK_FREQ, first.xml);
    const after = await lockFreqOrNull(session);
    frequencyResults.set(check, { before, after });
    settleCheck(check, after === null ? null : first.took(after));
    return after;
  }
  const result = await sendInForms<LockFreqState, LockFormName>({
    endpoint: LOCK_FREQ,
    check,
    forms: forms.map((form) => ({ name: form.name, send: () => session.postRaw(LOCK_FREQ, form.xml), took: form.shown })),
    read: () => lockFreqOrNull(session, LOCK_SETTLE_READ_TIMEOUT_MS),
    unchanged: (after) => (["lte", "nr"] as const).every((key) => before[key] === null || sameSide(before[key], after[key])),
    unclear: (after) => named.some((key) => after[key] === null || after[key].mode === null) || (["lte", "nr"] as const).some((key) => before[key] !== null && after[key] === null),
    // A side the write itself named went out in the forms, whatever the page leaves out: it is written back too
    restore: lock.keepAsLeft ? null : lockFreqRestore(session, before, omit && !named.includes(omit) ? omit : undefined),
    onForm: lock.onForm,
    recheck: lock.recheck,
    nextFormWithinMs: forms.length > 2 ? LOCK_THIRD_FORM_WITHIN_MS : LOCK_NEXT_FORM_WITHIN_MS,
    settle: { reads: LOCK_SETTLE_READS, pause: () => session.waitForRadio(LOCK_SETTLE_MS) },
  });
  frequencyResults.set(check, { before, after: result.state });
  // The form took: the write's own check then also covers what the request does to the other side
  settleCheck(check, result.took === null ? null : result.took && (forms.find((form) => form.name === result.form)?.took(result.state) ?? false));
  return result.state;
}

/**
 * The same write to a router that keeps one 4G lock in plain fields (`flatLockXml`). It refuses a new lock
 * while one is held, so that one is taken off first, and put back when the new one did not take. It can
 * answer with an error while the modem is still at work: the lock read back decides. In a rollback
 * (`keepAsLeft`) the held lock is the one that cut the connection: it is taken off whatever it reads as,
 * and never put back.
 */
async function sendFlatLock(session: EphemeralCpeSession, check: WriteCheck, before: LockFreqState, form: LockFreqForm, keepAsLeft = false): Promise<LockFreqState | null> {
  const xml = flatLockXml(form.xml);
  const old = before.lte;
  if (xml === null) throw new CpeControlValidationError("This router's lock-freq holds one 4G channel or cell only; nothing was written");
  const post = (body: string): Promise<unknown> => session.postRaw(LOCK_FREQ, body, { overrideTimeoutMs: FLAT_LOCK_TIMEOUT_MS });
  const off = flatLockXml(buildUnlockAllLocksXml());
  const back = old?.mode === 1 || old?.mode === 2 ? flatLockXml(buildXmlRequest({ lte_info: sideXml(sideAsRead(old, "LTE")) })) : null;
  if (xml !== off && old?.mode !== 0 && !back && !keepAsLeft) throw new CpeControlValidationError("This router holds a lock FengSui could not put back; take it off first. Nothing was written");
  check.endpoints.push(LOCK_FREQ);
  let failure: { error: unknown } | null = null;
  try {
    if (xml !== off && off && (back || (keepAsLeft && old?.mode !== 0))) await post(off);
    await post(xml);
  } catch (err) {
    // No answer in time says as little as an error code, as long as the session goes on
    if (!session.open) throw err;
    failure = { error: err };
  }
  const settled = async (shows: (state: LockFreqState) => boolean): Promise<LockFreqState | null> => {
    let after = await lockFreqOrNull(session);
    for (let read = 1; read < LOCK_SETTLE_READS && (after === null || !shows(after)); read += 1) {
      await session.waitForRadio(LOCK_SETTLE_MS);
      after = await lockFreqOrNull(session);
    }
    return after;
  };
  let after = await settled(form.took);
  let took = after === null ? null : form.took(after);
  // A refused write that left the lock as it was did not take, even where it already read as asked
  if (failure && after && sameSide(before.lte, after.lte)) took = false;
  // Put back where it reads otherwise, and where a refused lock left nothing to read: the held one was taken off for it
  const changed = after ? took === false && !sameSide(before.lte, after.lte) : failure !== null;
  if (changed && back && !keepAsLeft) {
    await post(back).catch((err: unknown) => {
      if (!session.open) throw err;
    });
    after = await settled((state) => sameSide(before.lte, state.lte));
  }
  if (failure && took !== true) throw failure.error;
  frequencyResults.set(check, { before, after });
  settleCheck(check, took);
  return after;
}

/**
 * Take every lock on `lock-freq` off (`lock_mode` 0) and read it back: the H168-383's unlock of both sides,
 * or, where the lock read first has one side only, that side alone (such a router refuses a side it lacks);
 * when that read fails, the sides identification found (`reported`), where it found one only.
 */
export async function checkedLockFreqUnlock(session: EphemeralCpeSession, check: WriteCheck, reported: ReadonlyArray<RatName> = [], guard?: LockFreqGuard): Promise<void> {
  const before = await lockFreqOrNull(session);
  guard?.(before);
  const off = { lock_mode: 0, freq_infos: "", all_bands: "" };
  const lte = before === null ? reported.length !== 1 || reported.includes("LTE") : before.lte !== null || before.nr === null;
  const nr = before === null ? reported.length !== 1 || reported.includes("NR") : before.nr !== null || before.lte === null;
  const xml = lte && nr ? buildUnlockAllLocksXml() : buildXmlRequest(lte ? { lte_info: off } : { nr_info: off });
  check.endpoints.push(LOCK_FREQ);
  await session.postRaw(LOCK_FREQ, (before?.flat && flatLockXml(xml)) || xml);
  const after = await lockFreqOrNull(session);
  frequencyResults.set(check, { before: before ?? { lte: null, nr: null }, after });
  settleCheck(check, after === null ? null : unlocked(after, lte || reported.includes("LTE"), nr || reported.includes("NR")));
}

/**
 * Lock a cell (`lock_mode` 2), or a channel without a PCI (`lock_mode` 1), with the H168-383's payload
 * and bands checked as above; the lock read back must name exactly that cell.
 */
export async function checkedCellLock(session: EphemeralCpeSession, check: WriteCheck, command: CellLockCommand, bands: LockBandCheck, inspect?: LockFreqGuard): Promise<PersistedLockState> {
  const before = await lockFreqWithSides(session, [command.rat], inspect);
  const requests = inEachForm(bands, (form) => prepareCellLockPayload(command, form));
  const band = prepareCellLockPayload(command, bands).bandNum;
  const pci = command.pci ?? null;
  const shown = (after: LockFreqState): boolean => {
    const side = command.rat === "LTE" ? after.lte : after.nr;
    const entry = side?.entries.length === 1 ? side.entries[0] : undefined;
    const named = entry !== undefined && entry.band === band && entry.freq === command.arfcn && (pci === null || entry.pci === pci);
    return side?.mode === (pci === null ? 1 : 2) && named && allBandsAgree(side.allBands, [band]);
  };
  const took = (after: LockFreqState): boolean => (command.rat === "LTE" || (after.lte ? after.lte.mode === 0 : !before.lte)) && shown(after);
  const forms: LockFreqForm[] = requests.map(({ name, built }) => ({ name, xml: built.xml, shown, took }));
  const both = command.rat === "LTE" && forms.length > 1 && before.nr?.mode === 0 ? withIdleNr(prepareCellLockPayload(command, inAllBandsForm(bands, "decimal")).xml) : null;
  // The idle 5G side would take a 5G lock off, so this form goes out only where the router reported none
  if (both) forms.push({ name: "decimal-both", xml: both, shown, took });
  const ordered = formsInOrder(check, LTE_CELL_LOCK, forms);
  const onForm = (name: LockFormName): void => {
    tellForm(bands)(name);
    if (name === "decimal-both" || ordered[0]?.name === "decimal-both") tookForm(check, LTE_CELL_LOCK)(name);
  };
  await sendLockFreq(session, check, before, lockRun(bands, onForm), [command.rat === "LTE" ? "lte" : "nr"], ordered);
  const locked = cellLockStateOf(command, band);
  // A 4G cell lock names lte_info alone. A partial reply or a concurrent
  // edit on NR must not become the new rollback target.
  const kept = command.rat === "LTE" ? lockFreqStateAfter(before, { lte: "all" }) : null;
  const state = kept?.nrBands.length ? { ...locked, nrBands: kept.nrBands,
    ...(kept.retainedBandInfo ? { retainedBandInfo: kept.retainedBandInfo } : {}) } : locked;
  if (command.rat === "NR" && ignoredRadio(check, "NR")) {
    return lockFreqStateAfter(before, releasedRadios(check).includes("LTE") ? { lte: "all" } : {});
  }
  return state;
}

/** A 4G lock's payload with a 5G side that locks nothing after it. */
function withIdleNr(xml: string): string {
  return xml.replace("</lte_info>", "</lte_info><nr_info><lock_mode>0</lock_mode><freq_infos></freq_infos><all_bands></all_bands></nr_info>");
}

/** A side of a `lock-freq` write: its mode, its `freq_info` entries, its `all_bands`. */
interface SideWrite {
  mode: number;
  entries: Array<{ band: number; freq?: number; pci?: number }>;
  allBands: string;
}

/** A band lock (`lock_mode` 3, every band an entry) or, for `"all"`, no lock on that side. */
function bandSide(bands: ReadonlyArray<number> | "all", check: LockBandCheck): SideWrite {
  if (bands === "all") return { mode: 0, entries: [], allBands: "" };
  const sorted = [...new Set(bands)].sort((a, b) => a - b);
  return { mode: 3, entries: sorted.map((band) => ({ band })), allBands: allBandsText(sorted, check) };
}

/** A side the write leaves as it is, written back as the router reported it (refused when it reads as anything else). */
function sideAsRead(side: LockFreqSide, rat: RatName): SideWrite {
  const { mode, entries, allBands } = side;
  const plain = mode !== null && mode >= 0 && mode <= 3 && entries.every((e) => e.band !== null) && /^[0-9A-Fa-f,]{0,256}$/.test(allBands ?? "");
  if (!plain) throw new CpeControlValidationError(`This router's lock-freq reported a ${rat === "LTE" ? "4G" : "5G"} lock FengSui would not write back; nothing was written`);
  return {
    mode,
    entries: entries.map((e) => ({ band: e.band ?? 0, ...(e.freq === null ? {} : { freq: e.freq }), ...(e.pci === null ? {} : { pci: e.pci }) })),
    allBands: allBands ?? "",
  };
}

function sideXml(side: SideWrite): Record<string, unknown> {
  return { lock_mode: side.mode, freq_infos: side.entries.length === 0 ? "" : { freq_info: side.entries.map((e) => ({ ...e })) }, all_bands: side.allBands };
}

/** Check `all_bands` for every requested restriction. The opposite side
 * copied verbatim may use an opaque mask, but an explicit multi-band
 * list can include secondary carriers absent from the anchor entries. */
function sideWritten(read: LockFreqSide | null, written: SideWrite, checkBands: boolean): boolean {
  if (read === null || read.mode !== written.mode) return false;
  if (checkBands) {
    const want = written.entries.map((e) => e.band);
    if (!allBandsAgree(read.allBands, want)) return false;
    if (written.mode === 3) return sideBands(read)?.join(",") === want.join(",");
  } else if (written.mode === 3 && /^\d{1,3}(?:,\d{1,3})+$/.test(written.allBands)) {
    const expected = written.allBands.split(",").map(Number);
    if (!read.allBands && expected.some(band => !written.entries.some(e => e.band === band))) return false;
    if (!allBandsAgree(read.allBands, expected)) return false;
  }
  const key = (e: { band: number | null; freq?: number | null; pci?: number | null }): string => `${e.band}/${e.freq ?? ""}/${e.pci ?? ""}`;
  return read.entries.map(key).join(";") === written.entries.map(key).join(";");
}

/** What a `lock-freq` write does to one side: lock these bands, unlock (`"all"`), or take a channel or cell lock off and keep a band lock (`"cells"`). */
export type LockFreqBandTarget = ReadonlyArray<number> | "all" | "cells";

/**
 * The sides to write, after the read before: each built (`targetsOf`, once for every written form of
 * `all_bands`), or written back as read, or left out.
 */
async function writeLockFreqSides(
  session: EphemeralCpeSession,
  check: WriteCheck,
  before: LockFreqState,
  bands: LockBandCheck,
  targetsOf: (form: LockBandCheck) => { lte?: SideTarget; nr?: SideTarget },
  opts: { omit?: "lte" | "nr" }
): Promise<void> {
  const requests = inEachForm(bands, (form) => {
    const targets = targetsOf(form);
    // Only a side nobody asked about is left out: an unlock asked for in that mode is still sent
    const lte = targets.lte?.side ?? (opts.omit === "lte" || !before.lte ? undefined : sideAsRead(before.lte, "LTE"));
    const nr = targets.nr?.side ?? (opts.omit === "nr" || !before.nr ? undefined : sideAsRead(before.nr, "NR"));
    const lteWritten = (after: LockFreqState): boolean => lte === undefined || sideWritten(after.lte, lte, targets.lte?.checkBands === true);
    const nrWritten = (after: LockFreqState): boolean => nr === undefined || sideWritten(after.nr, nr, targets.nr?.checkBands === true);
    return {
      xml: buildXmlRequest({ ...(lte ? { lte_info: sideXml(lte) } : {}), ...(nr ? { nr_info: sideXml(nr) } : {}) }),
      named: [...(targets.lte ? ["lte" as const] : []), ...(targets.nr ? ["nr" as const] : [])],
      // A side locked to bands or to a cell is written in a form; an unlock, or a side written back as read, is not
      inForm: targets.lte?.checkBands === true || targets.nr?.checkBands === true,
      shown: (after: LockFreqState): boolean => (!targets.lte || lteWritten(after)) && (!targets.nr || nrWritten(after)),
      took: (after: LockFreqState): boolean => lteWritten(after) && nrWritten(after),
    };
  });
  await sendLockFreq(session, check, before, lockRun(bands, undefined, requests[0]?.built.inForm === true), requests[0]?.built.named ?? [], requests.map(({ name, built }) => ({ name, xml: built.xml, shown: built.shown, took: built.took })), opts.omit);
}

/** The lock read before, with the side each target names (refused before anything is sent when the answer lacks it). */
async function lockFreqWithSides(session: EphemeralCpeSession, sides: ReadonlyArray<RatName>, guard?: LockFreqGuard): Promise<LockFreqState> {
  const before = parseLockFreq(await session.get(LOCK_FREQ));
  guard?.(before);
  for (const rat of sides) {
    if ((rat === "LTE" ? before.lte : before.nr) === null) {
      throw new CpeControlValidationError(`This router's lock-freq answer has no ${rat === "LTE" ? "4G" : "5G"} part, so it takes no such lock from FengSui; nothing was written`);
    }
  }
  return before;
}

/** Check the bands we selected. Compare a preserved side by its mode and entries. */
interface SideTarget {
  side: SideWrite;
  checkBands: boolean;
}

function bandTarget(target: LockFreqBandTarget, side: LockFreqSide, rat: RatName, check: LockBandCheck): SideTarget {
  if (target === "cells") {
    if (side.mode === 1 || side.mode === 2) return { side: bandSide("all", check), checkBands: false };
    // A band lock kept on a model that writes all_bands in hexadecimal goes back in that form: its read form is not known
    const whole = check.allBands === "decimal" ? null : wholeSideBands(side);
    return whole ? { side: bandSide(whole, check), checkBands: true } : { side: sideAsRead(side, rat), checkBands: false };
  }
  return { side: bandSide(target === "all" ? "all" : target.map((band) => (rat === "LTE" ? check.lte(band) : check.nr(band))), check), checkBands: Array.isArray(target) };
}

/** What one side holds: a band lock's bands, a channel or cell lock, or neither. */
interface SideHeld {
  bands: number[] | null;
  cell: { band: number; arfcn: number; pci: number | null } | null;
}

function sideHeld(side: LockFreqSide | null, target: LockFreqBandTarget | undefined): SideHeld {
  if (Array.isArray(target)) return { bands: [...new Set(target)].sort((a, b) => a - b), cell: null };
  if (target === "all" || side === null) return { bands: null, cell: null };
  const entry = side.entries[0];
  const cell = side.entries.length === 1 && entry?.band != null && entry.freq != null &&
      (side.mode === 1 || (side.mode === 2 && entry.pci != null))
    ? { band: entry.band, arfcn: entry.freq, pci: side.mode === 2 ? entry.pci : null } : null;
  if (target === "cells") return { bands: cell === null ? sideBands(side) : null, cell: null };
  return { bands: sideBands(side), cell };
}

/**
 * The lock state after a `lock-freq` write on a model whose 4G bands are on it too: each side as written
 * (`targets`, or `cell` for a channel or cell lock) or, where the write left it alone, as read before it.
 */
export function lockFreqStateAfter(
  before: LockFreqState,
  targets: { lte?: LockFreqBandTarget; nr?: LockFreqBandTarget },
  cell?: { rat: RatName; band: number; arfcn: number; pci: number | null }
): PersistedLockState {
  const lte = cell?.rat === "LTE" ? { bands: null, cell } : sideHeld(before.lte, targets.lte);
  const nr = cell?.rat === "NR" ? { bands: null, cell } : sideHeld(before.nr, targets.nr);
  const lteBands = lte.bands && lte.bands.length > 0 ? lte.bands : lte.cell ? [lte.cell.band] : "all";
  const nrBands = nr.bands && nr.bands.length > 0 ? nr.bands : nr.cell ? [nr.cell.band] : [];
  const held = cell ?? (lte.cell ? { rat: "LTE" as const, ...lte.cell } : nr.cell ? { rat: "NR" as const, ...nr.cell } : null);
  const mode = held ? "cell_lock" : lteBands === "all" && nrBands.length === 0 ? "unlocked" : "band_lock";
  const retainedBandInfo: NonNullable<PersistedLockState["retainedBandInfo"]> = {};
  // The secondary-only carriers have no primary entry to copy into the mask.
  // Remember both independent readings so a later comparison can distinguish
  // a pre-existing split from an external edit to either field.
  for (const [rat, side, target] of [["LTE", before.lte, targets.lte], ["NR", before.nr, targets.nr]] as const) {
    if (cell?.rat === rat || (target !== undefined && target !== "cells")) continue;
    const primary = sideBands(side);
    const all = side?.allBands;
    if (primary?.length && all && /^[0-9A-Fa-f,]{1,256}$/.test(all) && !allBandsAgree(all, primary)) {
      retainedBandInfo[rat] = { primary, all };
    }
  }
  return { mode, updatedAtIso: new Date().toISOString(), lteBands, nrBands, cellLock: held,
    ...(retainedBandInfo.LTE || retainedBandInfo.NR ? { retainedBandInfo } : {}) };
}

/**
 * A band lock on `lock-freq` alone, as the 4.x page of the H155, H153 and H158 writes one (`lteOnLockFreq`):
 * one request with both sides, the side named in `targets` locked to those bands (`lock_mode` 3, every band
 * an entry, `all_bands` the same bands), unlocked (`"all"`), or rid of a channel or cell lock (`"cells"`),
 * the other side written back as the router reported it; `omit` leaves a side out, as the page does in
 * 4G only (`nr_info`) and 5G only (`lte_info`). Read before, sent once, read back. Returns the lock read before.
 */
export async function checkedLockFreqBands(
  session: EphemeralCpeSession,
  check: WriteCheck,
  targets: { lte?: LockFreqBandTarget; nr?: LockFreqBandTarget },
  bands: LockBandCheck,
  opts: { omit?: "lte" | "nr"; guard?: LockFreqGuard | undefined } = {}
): Promise<LockFreqState> {
  if (targets.lte === undefined && targets.nr === undefined) throw new CpeControlValidationError("Give lteBands and/or nrBands");
  // Every band checked before the read: a band the router cannot take sends nothing
  for (const [rat, target] of [["LTE", targets.lte], ["NR", targets.nr]] as const) {
    if (!Array.isArray(target)) continue;
    for (const band of target) {
      if (rat === "LTE") bands.lte(band);
      else bands.nr(band);
    }
  }
  const before = await lockFreqWithSides(session, [...(targets.lte === undefined ? [] : ["LTE" as const]), ...(targets.nr === undefined ? [] : ["NR" as const])], opts.guard);
  // If the other radio has an unknown lock mode, leave it out completely.
  // Never turn failure to serialize a side into an instruction to clear it.
  let omit = opts.omit;
  if (targets.lte === "cells" && targets.nr === "cells") {
    const isCell = (s: LockFreqSide | null) => s?.mode === 1 || s?.mode === 2;
    const unknown = (s: LockFreqSide | null) => s?.mode == null || s.mode > 3;
    if (isCell(before.lte) && unknown(before.nr)) omit = "nr";
    if (isCell(before.nr) && unknown(before.lte)) omit = "lte";
  }
  const targetsOf = (form: LockBandCheck): { lte?: SideTarget; nr?: SideTarget } => {
    const lte = targets.lte === undefined || before.lte === null || (targets.lte === "cells" && omit === "lte") ? undefined : bandTarget(targets.lte, before.lte, "LTE", form);
    const nr = targets.nr === undefined || before.nr === null || (targets.nr === "cells" && omit === "nr") ? undefined : bandTarget(targets.nr, before.nr, "NR", form);
    return { ...(lte ? { lte } : {}), ...(nr ? { nr } : {}) };
  };
  await writeLockFreqSides(session, check, before, bands, targetsOf, omit ? { omit } : {});
  return before;
}

/**
 * A channel or cell lock on a model whose 4G bands are on `lock-freq` too (`lteOnLockFreq`): the side of
 * the cell locked (`lock_mode` 2, or 1 for a channel), the other side written back as read, so a band lock
 * on it stays (the H168-383's payload would unlock it). Refused before anything is sent where the page
 * leaves that side out (`omit`). Read before, sent once, read back. Returns the lock read before.
 */
export async function checkedLockFreqCell(
  session: EphemeralCpeSession,
  check: WriteCheck,
  command: CellLockCommand,
  bands: LockBandCheck,
  opts: { omit?: "lte" | "nr"; guard?: LockFreqGuard } = {}
): Promise<{ before: LockFreqState; band: number }> {
  const { rat } = command;
  if (opts.omit === (rat === "LTE" ? "lte" : "nr")) {
    throw new CpeControlValidationError(`The router is set to a ${rat === "LTE" ? "5G" : "4G"}-only network mode: a ${rat === "LTE" ? "4G" : "5G"} cell lock would do nothing. Switch the network mode back first; nothing was written`);
  }
  const band = rat === "LTE" ? bands.lte(command.band) : bands.nr(command.band);
  const freq = bands.arfcn(rat, band, command.arfcn);
  const pci = command.pci === undefined ? undefined : validatePci(rat, command.pci);
  const before = await lockFreqWithSides(session, [rat], opts.guard);
  const targetsOf = (form: LockBandCheck): { lte?: SideTarget; nr?: SideTarget } => {
    const side: SideWrite = { mode: pci === undefined ? 1 : 2, entries: [{ band, freq, ...(pci === undefined ? {} : { pci }) }], allBands: allBandsText([band], form) };
    return rat === "LTE" ? { lte: { side, checkBands: true } } : { nr: { side, checkBands: true } };
  };
  await writeLockFreqSides(session, check, before, bands, targetsOf, opts);
  return { before, band };
}

/**
 * The band setting from before a `lock-freq` band lock (`checkedLockFreqBands`), for the 3-minute rollback:
 * the LTE side as a band mask (every band when it was unlocked), and the 5G side where the lock changed it
 * (`savedNrMask`: every band when it cannot be written back). A channel, cell or secondary-only LTE
 * restriction cannot be restored as a mask. Preserve it when left in place, or free just that
 * side if the new lock already replaced it.
 */
export function savedLockFreqBands(before: LockFreqState, targets: { lte?: LockFreqBandTarget; nr?: LockFreqBandTarget }): { lteMask: string | null; nrMask?: string } {
  const lte = before.lte?.mode === 0 ? ALL_BANDS_64_HEX : wholeSideBands(before.lte);
  const lteMask = lte === null ? (targets.lte === undefined ? null : "all") : typeof lte === "string" ? lte : bandsToHexMask(lte);
  return targets.nr !== undefined ? { lteMask, nrMask: savedNrMask(before) } : { lteMask };
}

/** A saved band mask as a `lock-freq` band target: `"all"` for every band or none, else its bands. */
export function lockFreqTargetOf(mask: string): number[] | "all" {
  if (mask === "all" || isAllBands64(mask)) return "all";
  const bands = hexToBands(mask) ?? [];
  return bands.length === 0 ? "all" : bands;
}

// ---------------------------------------------------------------------------------------------
// Router switches

const SETTING_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SETTING_VALUE = /^[0-9A-Za-z.:_-]{0,64}$/;

/**
 * Every setting a switch's answer reported, in its order, with the tags the write needs: what the
 * HiLink page writes back with the switch it changes (adron-s/e3372h_my_webroot `firewallswitch.js`),
 * so no setting FengSui does not know is reset. An answer with anything but plain settings is refused
 * before any write.
 */
function settingsOf(xml: string, apiPath: string, needs: ReadonlyArray<string>): Record<string, string> {
  // Flat settings only: a nested one, an attribute, an odd or repeated name would be dropped or reshaped by a flat write-back
  const body = xml.replace(/^\s*<\?xml[^>]*\?>/, "").trim();
  const inner = /^<response>([\s\S]*)<\/response>$/.exec(body)?.[1];
  const names: string[] = [];
  const flat = inner !== undefined && inner.replace(/<([A-Za-z][A-Za-z0-9_]{0,63})(?:>[^<]*<\/\1>|\s*\/>)/g, (_m, name: string) => (names.push(name), "")).trim() === "";
  if (!flat || new Set(names).size !== names.length) throw new CpeControlValidationError(`${apiPath} reported a setting FengSui would not write back; nothing was written`);
  const settings = xmlToFlatRecord(xml);
  for (const tag of needs) {
    if (settings[tag] === undefined) throw new CpeControlValidationError(`${apiPath} did not report ${tag}; nothing was written`);
  }
  for (const [key, value] of Object.entries(settings)) {
    // The setting's name (never its value) tells the owner's report which one it was
    const name = SETTING_KEY.test(key) ? ` (${key})` : "";
    if (!SETTING_KEY.test(key) || !SETTING_VALUE.test(value)) throw new CpeControlValidationError(`${apiPath} reported a setting FengSui would not write back${name}; nothing was written`);
  }
  return settings;
}

/** Whether the settings read back are the ones written (`null`: the read failed). */
async function settingsWritten(session: EphemeralCpeSession, apiPath: string, written: Readonly<Record<string, string>>): Promise<boolean | null> {
  let read: Record<string, string>;
  try {
    read = settingsOf(await session.get(apiPath), apiPath, []);
  } catch {
    return null;
  }
  return Object.entries(written).every(([key, value]) => read[key] === value);
}

const bit = (on: boolean): string => (on ? "1" : "0");

const FIREWALL_BITS = ["FirewallMainSwitch", "FirewallIPFilterSwitch", "FirewallWanPortPingSwitch", "firewallmacfilterswitch", "firewallurlfilterswitch"];

/** Checks a saved list before a switch puts it in force (`activating`), or one the caller reviewed. */
export type ListReview = (section: "firewallMacFilter" | "ipFilter" | "domainFilter", before: FirewallSwitchState, activating: boolean) => Promise<void>;

/**
 * The firewall switches as they are and as asked for, once every list the change would put in force
 * passed its check. Reads only. `reviewedMac`: the caller sent the revision of the MAC list it saw;
 * turning on either of that list's switches is compared with it even while the other one keeps the
 * list dormant. Turning switches off, or changing others, looks at no list.
 */
export async function reviewListActivation(session: EphemeralCpeSession, command: SecurityUpdateCommand, review: ListReview | undefined, reviewedMac: boolean) {
  const xml = await session.get(FIREWALL);
  const current = settingsOf(xml, FIREWALL, FIREWALL_BITS);
  if (FIREWALL_BITS.some(key => current[key] !== "0" && current[key] !== "1")) {
    throw new CpeControlValidationError("Check the firewall switch values before making this change");
  }
  const before = readFirewallSwitches(xml);
  const switches = { ...before, ...Object.fromEntries(Object.entries(command.firewall ?? {}).filter(([, on]) => on !== undefined)) };
  const compareMac = reviewedMac && (command.firewall?.mainSwitch === true || command.firewall?.macFilterSwitch === true);
  for (const [bitName, section] of [
    ["macFilterSwitch", "firewallMacFilter"], ["ipFilterSwitch", "ipFilter"], ["urlFilterSwitch", "domainFilter"],
  ] as const) {
    const activating = switches.mainSwitch && switches[bitName] && !(before.mainSwitch && before[bitName]);
    if (!activating && !(compareMac && section === "firewallMacFilter")) continue;
    if (!review) throw new CpeControlValidationError("Check the firewall list before activating it");
    await review(section, before, activating);
  }
  return { current, switches };
}

/**
 * UPnP, the DMZ and the firewall switches, each written back whole with only the switches asked for
 * changed; every read happens before the first write, so a failed one writes nothing. Each setting is
 * read back: all of them as written is a match.
 */
export async function checkedSecuritySwitches(
  session: EphemeralCpeSession, check: WriteCheck, command: SecurityUpdateCommand,
  beforeActivation?: ListReview,
  recheck?: () => void, reviewedMac = false
): Promise<void> {
  validateSecurityUpdateCommand(command);
  const writes: Array<{ path: string; settings: Record<string, string> }> = [];
  if (command.upnpEnabled !== undefined) {
    const current = settingsOf(await session.get(UPNP), UPNP, ["UpnpStatus"]);
    writes.push({ path: UPNP, settings: { ...current, UpnpStatus: bit(command.upnpEnabled) } });
  }
  if (command.dmz !== undefined) {
    const current = settingsOf(await session.get(DMZ), DMZ, ["DmzStatus", "DmzIPAddress"]);
    const host = (command.dmz.ipAddress ?? current["DmzIPAddress"] ?? "").trim();
    if ((command.dmz.enabled || host !== "") && net.isIP(host) !== 4) {
      throw new CpeControlValidationError(`Invalid DMZ host IPv4 address "${host}"`);
    }
    writes.push({ path: DMZ, settings: { ...current, DmzStatus: bit(command.dmz.enabled), DmzIPAddress: host } });
  }
  if (command.firewall !== undefined) {
    const { current, switches } = await reviewListActivation(session, command, beforeActivation, reviewedMac);
    writes.push({
      path: FIREWALL,
      settings: {
        ...current,
        FirewallMainSwitch: bit(switches.mainSwitch),
        FirewallIPFilterSwitch: bit(switches.ipFilterSwitch),
        FirewallWanPortPingSwitch: bit(switches.wanPortPingSwitch),
        firewallmacfilterswitch: bit(switches.macFilterSwitch),
        firewallurlfilterswitch: bit(switches.urlFilterSwitch),
      },
    });
  }
  const parts: Array<boolean | null> = [];
  for (const { path, settings } of writes) {
    // These are independent settings. Once the first is sent, an opt-out
    // must stop any remaining command, even if a token read was in flight.
    await session.withFirstPostCheck(() => {
      if (check.endpoints.length) recheck?.();
      check.endpoints.push(path);
    }, () => session.postXml(path, settings));
  }
  for (const { path, settings } of writes) parts.push(await settingsWritten(session, path, settings));
  settleCheck(check, parts.includes(false) ? false : parts.includes(null) ? null : true);
}

/**
 * The antenna with this model's codes (`antenna-codes.ts`: 0 auto, 1 internal, 2 external on all but a few), on a router whose setting
 * reads as one of them, then read back: the setting itself, and where the router reports which
 * antenna each port uses (`antenna1type`, `antenna2type`: 0 internal, 1 external, as PlayFaster
 * measured on an H165-383), that it uses the one asked for. The ports can report the earlier antenna
 * for some seconds after the setting has taken: they are read again, every 3 s and up to 5 times,
 * before that counts as a mismatch, and the write is never sent again. A read of them that fails or
 * hangs leaves what was read last. The mix mode some pages offer is
 * shown but never sent, nor is anything to a router whose setting reads as another code.
 */
export async function checkedAntennaMode(session: EphemeralCpeSession, check: WriteCheck, mode: AntennaModeName, codes: AntennaCodes = antennaCodes(null)): Promise<{ mode: AntennaModeName; rawCode: number }> {
  if (mode !== "auto" && mode !== "internal" && mode !== "external") throw new CpeControlValidationError(`This router's antenna has no "${String(mode)}" mode: choose auto, internal or external`);
  const current = getXmlTag(await session.get(ANTENNA_SET), "antennasettype")?.trim();
  if (current !== "0" && current !== "1" && current !== "2") {
    throw new CpeControlValidationError("This router's antenna setting is not one of the three FengSui writes (auto, internal, external); nothing was written");
  }
  check.endpoints.push(ANTENNA_SET);
  const result = await updateAntennaMode(session, mode, codes);
  let setting: string | null;
  let inUse: string | null = null;
  try {
    setting = getXmlTag(await session.get(ANTENNA_SET), "antennasettype")?.trim() ?? null;
    if (mode !== "auto") inUse = await session.get(ANTENNA_IN_USE).catch(() => null);
  } catch {
    setting = null;
  }
  if (setting === null) {
    settleCheck(check, null);
  } else {
    const want = mode === "internal" ? "0" : "1";
    const portsOf = (xml: string | null): string[] => xml === null ? [] : ["antenna1type", "antenna2type"].map((tag) => getXmlTag(xml, tag)?.trim()).filter((value): value is string => value === "0" || value === "1");
    let ports = portsOf(inUse);
    for (let read = 0; read < ANTENNA_SETTLE_READS && setting === codes[mode] && mode !== "auto" && ports.length > 0 && !ports.every((port) => port === want); read++) {
      // Cut short only when the session itself is over (its deadline, a stop): the write then fails as a whole, whatever was read
      try { await session.waitForRadio(ANTENNA_SETTLE_MS); } catch { break; }
      const again = portsOf(await session.get(ANTENNA_IN_USE, {}, ANTENNA_SETTLE_READ_TIMEOUT_MS).catch(() => null));
      if (again.length > 0) ports = again;
    }
    // Without a port report, internal and external cannot be told apart (sources disagree on the codes): unknown
    if (setting === codes[mode] && mode !== "auto" && ports.length === 0) settleCheck(check, null);
    else settleCheck(check, setting === codes[mode] && (mode === "auto" || ports.every((port) => port === want)));
  }
  return result;
}
