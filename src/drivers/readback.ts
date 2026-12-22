import { PartialRollbackConflict } from "../control-error.ts";
import { coversBandForm } from "./bands.ts";
import { bandOfChannel } from "./cells.ts";
import { genericLockState } from "./lock-state.ts";
import { newWriteCheck, type WriteCheck } from "../device-access.ts";
import type { RollbackRequest, UnlockContext, WanRepairOutcome } from "../router-contract.ts";
import type { DriverFamily } from "../router-family.ts";
import type { DriverBandLockTarget, DriverCellLockTarget, DriverFrequencyLockTarget, DriverLockState, DriverWait } from "./types.ts";
import type { CellLockState } from "../protocols/readings.ts";
import { remainingCells, type GuardedBands, type PersistedLockState } from "../cpe-domain.ts";

/**
 * What a driver write records (the command names it sent, never a value) and how it reads the write
 * back in the same session: the lock state the router reports after it, compared with what was asked.
 * A family that names nothing to compare leaves the read-back `unknown` rather than guess `match`.
 */

const COMMAND = /^[A-Za-z0-9_.+=/-]{1,64}$/;

type RollbackResult = { outcome: WanRepairOutcome; restored: boolean };
const firstCommand = new WeakMap<WriteCheck, () => void>();

/** A rollback can also install its time-sensitive test. Both checks run at
 * the first command, before the driver records it as sent. */
export async function guardCommand<T>(check: WriteCheck, verify: () => void, work: () => Promise<T>): Promise<T> {
  const prior = firstCommand.get(check);
  const guard = () => { verify(); prior?.(); };
  firstCommand.set(check, guard);
  try { return await work(); }
  finally {
    if (firstCommand.get(check) === guard) {
      if (prior) firstCommand.set(check, prior);
      else firstCommand.delete(check);
    }
  }
}

/** A positive reply to the write cannot overrule the modem's own readback. */
export function verifyRollbackReadback(check: WriteCheck, requireMatch = false): void {
  if (check.readback === "mismatch" || (requireMatch && check.readback !== "match")) {
    throw new PartialRollbackConflict("The router did not confirm the entire rollback. Check the settings on the router.");
  }
}

/** This is a cancellation. A driver must not fall back to another unlock on this error. */
export class RollbackExpired extends Error {
  readonly reason: "lock_changed" | "check_expired";
  constructor(reason: "lock_changed" | "check_expired" = "check_expired") {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Check after the session's WAN read and again after any preparatory reads, just before sending
 * the first write. From then on finish the entire restore, even if a later read takes a while.
 * Drivers call noteSent at that boundary. HiLink checks the POST itself after acquiring its token.
 */
export async function checkedRollback(
  request: RollbackRequest,
  check: WriteCheck,
  apply: (verify?: () => void) => Promise<RollbackResult>
): Promise<RollbackResult> {
  const { checkCurrent } = request;
  const verify = () => {
    if (checkCurrent && !checkCurrent()) throw new RollbackExpired();
  };
  try {
    if (!checkCurrent) return await apply();
    verify();
    return await guardCommand(check, verify, () => apply(verify));
  } catch (err) {
    if (!(err instanceof RollbackExpired)) throw err;
    // HiLink records the planned paths before acquiring a token. None of those writes went out.
    Object.assign(check, newWriteCheck());
    return { outcome: { applied: false, skipped: err.reason }, restored: false };
  }
}

/** Note a command before it is sent: `<family>:<command>` (the write's endpoints in the device report). */
export function noteSent(check: WriteCheck, family: DriverFamily, command: string, preparing = false): void {
  if (!COMMAND.test(command)) throw new Error(`Refusing to record the command "${command.slice(0, 32)}"`);
  firstCommand.get(check)?.();
  // Preparation must also pass the gate. Keep it armed until a setting actually changes.
  if (!preparing) firstCommand.delete(check);
  const label = `${family}:${command}`;
  if (!check.endpoints.includes(label)) check.endpoints.push(label);
}

export function sameSelection(
  reading: DriverLockState, expected: ReadonlyArray<number> | "all", current: ReadonlyArray<number> | "all" | null, supported?: number[] | null
): boolean | null {
  // An automatic sentinel and an explicit array are different settings
  // on a shared-reset router, even if a partial table makes them look alike.
  return sameBands(expected, current, reading.resetDefaults ? null : supported);
}

/** Compare a command with its result. An automatic request may be
 * expanded to all supported bands, but a manual selection must come
 * back as an explicit list on routers with a distinct automatic mode. */
export function matchesBandTarget(
  reading: DriverLockState, expected: number[] | "all", current: number[] | "all" | null,
  supported?: number[] | null, observed?: number[]
): boolean | null {
  if (expected !== "all") return sameSelection(reading, expected, current, supported);
  if (reading.resetDefaults && Array.isArray(current) && observed?.some(band => !current.includes(band))) return false;
  return sameBands(expected, current, supported);
}

export function sameBands(wanted: ReadonlyArray<number> | "all", got: ReadonlyArray<number> | "all" | null, supported?: number[] | null): boolean | null {
  if (got === null) return null;
  if (wanted === "all" || got === "all") {
    if (wanted === got) return true;
    if (!supported?.length) return false;
    return sameBands(wanted === "all" ? supported : wanted, got === "all" ? supported : got);
  }
  const a = [...new Set(wanted)].sort((x, y) => x - y);
  const b = [...new Set(got)].sort((x, y) => x - y);
  return a.length === b.length && a.every((band, i) => band === b[i]);
}

export type LockPart = "lteBands" | "nrBands" | "nrNsaBands" | "lteCell" | "nrCell" | "nrDisable" | "preference";
const acceptedSteps = new WeakMap<WriteCheck, Set<LockPart>>();

/** Track acknowledgements separately from attempted commands. Nothing about
 * these intermediate steps belongs in the externally visible endpoint list. */
export function acceptedLockStep(check: WriteCheck, ...parts: LockPart[]): void {
  let done = acceptedSteps.get(check);
  if (!done) acceptedSteps.set(check, done = new Set());
  for (const part of parts) done.add(part);
}

type PendingSteps = NonNullable<BandEvidence["unconfirmed"]>;
export interface LockProgress { left: DriverLockState; missing?: PendingSteps }

/** A later command can fail just when an earlier acknowledged step
 * cannot be queried. Only the exact step sent may explain a later
 * difference from the original. Never authorize a refused step. */
function missingSteps(
  check: WriteCheck, after: DriverLockState | null | undefined, target: DriverBandLockTarget | null,
  original: BandEvidence | DriverLockState
): PendingSteps | undefined {
  const pending: PendingSteps = {};
  for (const part of acceptedSteps.get(check) ?? []) {
    if (part === "lteCell" || part === "nrCell") {
      if (!target && !after?.[part]) (pending.cellReleases ??= []).push(part === "lteCell" ? "LTE" : "NR");
    } else if (part === "nrDisable" || part === "preference") {
      const expected = part === "nrDisable" ? (target ? target.nrDisable : 0) : (target ? target.networkMode : "auto");
      if (after?.modeParts?.[part] == null && expected != null && original.modeParts?.[part] != null && original.modeParts[part] !== expected) {
        pending.modeParts = { ...pending.modeParts, [part]: expected };
      }
    } else {
      const wanted = !target ? "all" : part === "lteBands" ? target.lte
        : part === "nrNsaBands" && target.nrNsa !== undefined ? target.nrNsa : target.nr;
      if (!after?.[part]?.length && wanted != null && original[part]?.length && !sameBands(wanted, original[part])) pending[part] = wanted;
    }
  }
  return Object.keys(pending).length ? pending : undefined;
}

/** Store confirmed changes separately from the precise possibilities
 * that must be checked before the next recovery. */
export async function lockProgress(
  check: WriteCheck, before: DriverLockState | null, target: DriverBandLockTarget | null,
  read: () => Promise<DriverLockState>
): Promise<LockProgress | null> {
  const done = acceptedSteps.get(check);
  if (!before || !done) return null;
  const after = await read().catch(() => null);
  return stepProgress(check, before, target, after, done);
}

// A form can be acknowledged but only partly applied. Keep the original
// evidence for every field except those that match our exact request.
const incomplete = new WeakMap<WriteCheck, DriverLockState>();
/** A missing answer is inconclusive unless the command resubmitted
 * exactly the original value. Such a no-op cannot explain another change. */
export function ignoredBands(check: WriteCheck, before: DriverLockState, target: DriverBandLockTarget): boolean {
  const after = incomplete.get(check);
  if (!after || check.readback !== "mismatch") return false;
  const same = (key: "lteBands" | "nrBands" | "nrNsaBands", supported?: number[] | null) => {
    const wanted = key === "lteBands" ? target.lte
      : key === "nrNsaBands" && target.nrNsa !== undefined ? target.nrNsa : target.nr;
    return !!before[key] && sameSelection(after, before[key], after[key] ?? wanted, supported) === true;
  };
  return (target.keepLte || same("lteBands", after.supportedLte)) &&
    (target.nr === null || (same("nrBands", after.supportedNr) &&
      (before.nrNsaBands == null && after.nrNsaBands == null || same("nrNsaBands", after.supportedNrNsa)))) &&
    (target.networkMode === null || (before.networkMode !== null && (after.networkMode ?? target.networkMode) === before.networkMode &&
      (target.nrDisable === undefined || (after.modeParts?.nrDisable ?? target.nrDisable) === before.modeParts?.nrDisable)));
}

export function partialBands(check: WriteCheck, before: DriverLockState, target: DriverBandLockTarget): LockProgress | null {
  const after = incomplete.get(check);
  if (!after) return null;
  const requested: LockPart[] = target.keepLte ? [] : ["lteBands"];
  if (target.nr !== null) requested.push("nrBands", "nrNsaBands");
  if (target.networkMode !== null && before.modeParts) requested.push("preference", "nrDisable");
  const observed = stepProgress(check, before, target, after, requested);
  if (target.networkMode !== null && after.networkMode === target.networkMode && before.networkMode !== target.networkMode) {
    const left = { ...(observed?.left ?? before), networkMode: target.networkMode };
    rememberConfiguredBands(check, left);
    return { ...observed, left };
  }
  return observed;
}

/** An incomplete manual unlock keeps the same watch and timestamp. Record
 * only the steps known to be released, not unrelated settings the owner
 * may have changed. A subsequent recovery rechecks that exact remainder. */
export async function unfinishedUnlock(
  check: WriteCheck, ctx: UnlockContext, readAfterError?: () => Promise<DriverLockState>
): Promise<PersistedLockState> {
  const { previous, guarded } = ctx;
  const done = readAfterError && acceptedSteps.get(check);
  const old = previous.bandReadback;
  if (readAfterError && !check.endpoints.length) return previous;
  const after = readAfterError ? await readAfterError().catch(() => null) : incomplete.get(check);
  const before = resetScope.get(check)?.before;
  // A router can already be locked when first connected. The lock we
  // actually saw after the request takes precedence over an empty cache.
  if (after && check.readback === "mismatch" && (!old || previous.mode === "unlocked")) {
    const pending = before && missingSteps(check, after, null, before);
    return settleDriverLock(previous, after, (current, cells) => ctx.partlyApplied(current, cells), false, pending, before);
  }
  const reset = !readAfterError && check.readback === "unknown" ? resetScope.get(check)?.scope : undefined;
  if (reset && previous.mode === "unlocked") {
    // There may never have been a baseline. Silence on the first
    // release does not establish that the router is unlocked.
    const read = reportedBands(after ?? undefined).bandReadback ?? { lteBands: null, nrBands: null, networkMode: null };
    retainSupport(read, old, before, after);
    const state: PersistedLockState = { ...genericLockState("all"), mode: "band_lock",
      bandReadback: { ...read, unconfirmed: { fullReset: reset } } };
    ctx.partlyApplied(state, guarded);
    return state;
  }
  if (!old) return previous;
  const unanswered = missingSteps(check, after, null, before ?? old);
  const missing = unanswered ? { ...unanswered } : reset ? {} : undefined;
  if (reset && missing) missing.fullReset = reset;
  // A partial shared reset remains a separate release on each side.
  // Keep the masks we really saw to detect a subsequent manual edit.
  const releases = { ...old.unconfirmed?.releases };
  if (old.resetDefaults && missing?.lteBands === "all") releases.lte = true;
  if (old.resetDefaults && missing?.nrBands === "all") releases.nr = true;
  if (missing && Object.keys(releases).length) missing.releases = releases;
  const evidence = { ...old };
  retainSupport(evidence, old, before, after);
  rememberExpansion(evidence, after);
  const state = { ...previous, bandReadback: evidence };
  if (missing) evidence.unconfirmed = { ...old.unconfirmed, ...missing };
  if (!after) {
    if (missing) ctx.partlyApplied(state, guarded);
    return missing ? state : previous;
  }
  if (readAfterError && !done) return recordDriverEdit(previous, guarded, after, ctx.observedRelease) ?? previous;
  for (const key of ["lteBands", "nrBands", "nrNsaBands"] as const) {
    if ((done && !done.has(key)) || !old[key]) continue;
    const supported = key === "lteBands" ? after.supportedLte : key === "nrBands" ? after.supportedNr : after.supportedNrNsa;
    const current = after[key];
    const seen = key === "lteBands" ? evidence.observedBands?.lte : key === "nrBands" ? evidence.observedBands?.nr : undefined;
    if (!current || !matchesBandTarget(after, "all", current, supported, seen)) continue;
    evidence[key] = current;
    if (old.resetDefaults && key !== "nrNsaBands") {
      releases[key === "lteBands" ? "lte" : "nr"] = true;
      evidence.unconfirmed = { ...evidence.unconfirmed, releases };
    }
    if (key === "lteBands") state.lteBands = "all";
    if (key === "nrBands") state.nrBands = [];
  }
  if (!done && after.networkMode === "auto") evidence.networkMode = "auto";
  if (old.modeParts && after.modeParts) {
    const attempted = acceptedSteps.get(check);
    const parts = { ...old.modeParts };
    if (attempted?.has("nrDisable") && after.modeParts.nrDisable === 0) parts.nrDisable = 0;
    if (attempted?.has("preference") && after.modeParts.preference === "auto") parts.preference = "auto";
    evidence.modeParts = parts;
    if (parts.preference === after.modeParts.preference && parts.nrDisable === after.modeParts.nrDisable) {
      evidence.networkMode = after.networkMode;
    }
  }
  const released: ("LTE" | "NR")[] = [];
  for (const rat of ["LTE", "NR"] as const) {
    const key = rat === "LTE" ? "lteCell" : "nrCell";
    if ((done && !done.has(key)) || after[key]?.locked !== false) continue;
    released.push(rat);
    if (state.cellLock?.rat === rat) state.cellLock = null;
    evidence.cellFields = { ...evidence.cellFields, [key]: [] };
  }
  const remaining = remainingCells(guarded, released);
  state.cellLock ??= remaining.LTE ?? remaining.NR ?? remaining.retained ?? null;
  state.mode = state.cellLock ? "cell_lock" : "band_lock";
  const edited = recordDriverEdit(state, remaining, after, ctx.observedRelease, undefined, unanswered);
  if (edited) return edited;
  ctx.partlyApplied(state, guarded ? remaining : undefined);
  return state;
}

function stepProgress(
  check: WriteCheck, before: DriverLockState, target: DriverBandLockTarget | null,
  after: DriverLockState | null, done: Iterable<LockPart>
): LockProgress | null {
  const missing = missingSteps(check, after, target, before);
  const left = { ...before };
  let changed = false;
  for (const key of done) {
    if (!after) break;
    if (key === "lteCell" || key === "nrCell") {
      if (!target && before[key]?.locked && after[key]?.locked === false) {
        left[key] = after[key];
        changed = true;
      }
      continue;
    }
    if (key === "nrDisable" || key === "preference") {
      const expected = key === "nrDisable" ? (target ? target.nrDisable : 0) : (target ? target.networkMode : "auto");
      const actual = after.modeParts?.[key];
      if (!left.modeParts || actual == null || actual !== expected || left.modeParts[key] === actual) continue;
      left.modeParts = { ...left.modeParts, [key]: actual };
      left.networkMode = left.modeParts.preference === after.modeParts?.preference && left.modeParts.nrDisable === after.modeParts.nrDisable
        ? after.networkMode : null;
      changed = true;
      continue;
    }
    const now = after[key], was = before[key];
    const wanted = !target ? "all" : key === "lteBands" ? target.lte
      : key === "nrNsaBands" && target.nrNsa !== undefined ? target.nrNsa : target.nr;
    const supported = key === "lteBands" ? after.supportedLte : key === "nrBands" ? after.supportedNr : after.supportedNrNsa;
    const seen = key === "lteBands" ? target?.observedBands?.lte : key === "nrBands" ? target?.observedBands?.nr : undefined;
    if (now == null || was == null || wanted === null || !matchesBandTarget(after, wanted, now, supported, seen) || sameSelection(after, was, now, supported)) continue;
    left[key] = now;
    changed = true;
  }
  if (!changed && !missing) return null;
  rememberConfiguredBands(check, left);
  return { left, ...(missing ? { missing } : {}) };
}

interface CellPair { arfcn: number | null; pci: number | null; band?: number | null; scsKhz?: number | null }

function sameTuning(target: Pick<CellPair, "band" | "scsKhz">, current: CellPair): boolean {
  if (current.scsKhz !== undefined || target.scsKhz != null) {
    return current.scsKhz != null && current.scsKhz === target.scsKhz && current.band === target.band;
  }
  return current.band == null || target.band === current.band;
}

/** An unordered, complete list of candidates. A repeated pair cannot stand in for a missing one. */
function sameCells(expected: readonly CellPair[], reported: readonly CellPair[]): boolean | null {
  if ([...expected, ...reported].some(c => c.arfcn === null || c.pci === null)) return null;
  const key = (c: CellPair) => `${c.arfcn}/${c.pci}`;
  const remaining = new Map(expected.map(c => [key(c), c]));
  return expected.length === reported.length && reported.every(c => {
    const target = remaining.get(key(c));
    if (!target || !sameTuning(target, c)) return false;
    return remaining.delete(key(c));
  }) && remaining.size === 0;
}

// Read-back evidence belongs to the lock state. Keep it out of write records and endpoint audits.
const configuredLocks = new WeakMap<WriteCheck, DriverLockState>();

function rememberConfiguredBands(check: WriteCheck, after: DriverLockState | null): void {
  if (after) configuredLocks.set(check, after);
}

export function configuredBands(check: WriteCheck): Pick<PersistedLockState, "bandReadback"> {
  return reportedBands(configuredLocks.get(check));
}

function reportedBands(saved?: DriverLockState): Pick<PersistedLockState, "bandReadback"> {
  if (!saved) return {};
  const { lteBands, nrBands, nrNsaBands, networkMode } = { ...saved, ...saved.unconfirmedExpansion };
  const cellFields: NonNullable<NonNullable<PersistedLockState["bandReadback"]>["cellFields"]> = {};
  for (const key of ["lteCell", "nrCell"] as const) {
    const cell = saved[key];
    if (cell) cellFields[key] = cell.locked ? (["arfcn", "pci", "band", "scsKhz"] as const).filter(field => cell[field] != null) : [];
  }
  return { bandReadback: { lteBands, nrBands, ...(nrNsaBands === undefined ? {} : { nrNsaBands }), networkMode, cellFields,
    ...(saved.bandForm ? { bandForm: saved.bandForm } : {}),
    ...(saved.explicitBands ? { explicitBands: true as const } : {}),
    ...(saved.resetDefaults ? { resetDefaults: saved.resetDefaults } : {}),
    ...(saved.modeParts ? { modeParts: saved.modeParts } : {}) } };
}

type BandEvidence = NonNullable<PersistedLockState["bandReadback"]>;
const selections = ["lteBands", "nrBands", "nrNsaBands"] as const;

/** Keep a reported expansion as comparison evidence, even while the
 * release itself is pending. Re-selecting the old band on the router is
 * now a new owner choice, unlike a truly missing reply. */
function rememberExpansion(evidence: BandEvidence, after?: DriverLockState | null): void {
  const expanded = after?.unconfirmedExpansion;
  if (!expanded) return;
  Object.assign(evidence, expanded);
  const earlier = evidence.observedBands;
  evidence.observedBands = {
    lte: [...new Set([...(earlier?.lte ?? []), ...(expanded.lteBands ?? [])])],
    nr: [...new Set([...(earlier?.nr ?? []), ...(expanded.nrBands ?? [])])],
  };
}

/** Some resets expand to a list before the complete factory table is
 * available. A strict superset cannot yet be compared to automatic. */
export function incompleteResetList(bands: DriverLockState["lteBands"], table?: number[] | null): boolean {
  return Array.isArray(bands) && (!table?.length || (bands.length > table.length && table.every(band => bands.includes(band))));
}

/** A manual full reset must never cause us to put old restrictions
 * back once every field is confirmed open. A rejected or ignored step
 * leaves the existing partial-recovery policy intact. */
export function confirmFullReset(
  previous: PersistedLockState, current: DriverLockState | null, observed?: UnlockContext["observedRelease"]
): PersistedLockState | "pending" | undefined {
  const pending = previous.bandReadback?.unconfirmed;
  const scope = pending?.fullReset;
  // Some devices report every open band as a concrete list. Until the
  // default table is available, a delayed list cannot prove a manual edit.
  if (current?.expandedReset && pending?.releases && (
    (pending.releases.lte && incompleteResetList(current.lteBands, current.supportedLte)) ||
    (pending.releases.nr && incompleteResetList(current.nrBands, current.supportedNr))
  )) return "pending";
  if (!scope) return;
  if (!current) return "pending";
  const results = resetComparisons(current, scope, previous.bandReadback?.observedBands, true);
  if (results.includes(false)) return;
  if (results.includes(null)) return "pending";
  const state = unlockedState(current, previous);
  state.updatedAtIso = previous.updatedAtIso;
  observed?.(state, {}, true);
  return state;
}

/** A missing cell reply can arrive in the next lock's preflight, its
 * readback, or a later recovery. Narrow the same watch in all three
 * places before deciding whether the remaining cell belongs to us. */
export function resolveCellReleases(
  previous: PersistedLockState, guarded: RollbackRequest["guardedCells"],
  reading: DriverLockState | WriteCheck | null, observed?: UnlockContext["observedRelease"]
): { state: PersistedLockState; remaining: ReturnType<typeof remainingCells>; cleared: ("LTE" | "NR")[] } | undefined {
  const prior = previous.bandReadback;
  const waiting = prior?.unconfirmed?.cellReleases;
  if (!prior || !waiting?.length || !reading) return;
  const current = "endpoints" in reading ? incomplete.get(reading) ?? configuredLocks.get(reading) : reading;
  if (!current) return;
  const cleared = waiting.filter(rat => (rat === "LTE" ? current.lteCell : current.nrCell)?.locked === false &&
    (previous.cellLock?.rat === rat || guarded?.[rat] || guarded?.retained?.rat === rat || guarded?.retainedPeer?.rat === rat));
  if (!cleared.length) return;
  const remaining = remainingCells(guarded, cleared);
  const evidence = { ...prior };
  const state = { ...previous, bandReadback: evidence };
  const pending = { ...prior.unconfirmed };
  const rest = waiting.filter(rat => !cleared.includes(rat));
  if (rest.length) pending.cellReleases = rest;
  else delete pending.cellReleases;
  if (Object.keys(pending).length) evidence.unconfirmed = pending;
  else delete evidence.unconfirmed;
  for (const rat of cleared) {
    evidence.cellFields = { ...evidence.cellFields, [rat === "LTE" ? "lteCell" : "nrCell"]: [] };
    if (state.cellLock?.rat === rat) state.cellLock = null;
  }
  state.cellLock ??= remaining.LTE ?? remaining.NR ?? remaining.retained ?? null;
  state.mode = state.cellLock ? "cell_lock" : "band_lock";
  observed?.(state, remaining);
  return { state, remaining, cleared };
}

type Listed = NonNullable<PendingSteps["listed"]>;

/** Only an actual read of the selection can establish a new baseline.
 * A later, narrower selection can replace it before the complete table
 * arrives. Remember the observation for the lifetime of this watch. */
export function observedLists(listed: Listed, reading?: DriverLockState | null): Listed {
  if (!reading) return listed;
  const applied = { ...listed.applied };
  const matches = (list: number[] | undefined, side: "lte" | "nr") => list && (side === "lte"
    ? sameSelection(reading, list, reading.lteBands, reading.supportedLte)
    : sameSelection(reading, list, reading.nrBands, reading.supportedNr));
  if (matches(listed.lte, "lte")) applied.lte = true;
  if (matches(listed.nr, "nr")) applied.nr = true;
  if (matches(listed.together?.lte, "lte") && matches(listed.together?.nr, "nr")) applied.together = true;
  return Object.keys(applied).length ? { ...listed, applied } : listed;
}

/** Keep a candidate until we can compare it with a fresh factory
 * table. A subsequent lock can supersede an earlier opening. In that
 * case the full selection becomes its baseline, not a reason to ignore
 * the newer lock. The first combined command stays indivisible. */
export function confirmedOpenLists(lock: PersistedLockState, current: DriverLockState): GuardedBands {
  const prior = lock.bandReadback;
  if (!prior?.unconfirmed?.listed || !current.resetDefaults) return {};
  const listed = observedLists(prior.unconfirmed.listed, current);
  const matches = (list: number[] | undefined, table: number[], seen: number[] = []) =>
    !!list && !!table.length && seen.every(band => table.includes(band)) && sameBands(list, table) === true;
  const { lte, nrSa } = current.resetDefaults;
  const seen = prior.observedBands;
  const both = listed.applied?.together && listed.together && matches(listed.together.lte, lte, seen?.lte) && matches(listed.together.nr, nrSa, seen?.nr);
  const result: GuardedBands = {};
  if (both || (listed.applied?.lte && matches(listed.lte, lte, seen?.lte))) result.lte = true;
  if (both || (listed.applied?.nr && matches(listed.nr, nrSa, seen?.nr))) result.nr = true;
  return result;
}

/** A later release may only become readable at the deadline. Keep
 * that selection open without losing the other half of the rollback. */
export function delayedReleases(lock: PersistedLockState, reading: DriverLockState | WriteCheck | null): GuardedBands {
  const current = reading && "endpoints" in reading ? incomplete.get(reading) ?? configuredLocks.get(reading) : reading;
  const pending = lock.bandReadback?.unconfirmed;
  const released: GuardedBands = {};
  if (!pending || !current) return released;
  const { releases } = pending;
  const listed = confirmedOpenLists(lock, current);
  const seen = lock.bandReadback?.observedBands;
  if ((releases?.lte || listed?.lte) && matchesBandTarget(current, "all", current.lteBands, current.supportedLte, seen?.lte)) released.lte = true;
  if ((releases?.nr || listed?.nr) && matchesBandTarget(current, "all", current.nrBands, current.supportedNr, seen?.nr) &&
      (current.supportedNrNsa === undefined || sameBands("all", current.nrNsaBands ?? null, current.supportedNrNsa))) released.nr = true;
  if (releases?.networkMode && current.networkMode === "auto" &&
      (!current.modeParts || current.modeParts.nrDisable === 0)) released.networkMode = true;
  return released;
}

/** Interpret the requested lists in the form on which they were chosen.
 * The caller still has to verify a release before retiring an older lock.
 * A factory NSA list may be read-only and outside the band command. */
export function requestedReleases(target: DriverBandLockTarget, form?: Pick<DriverLockState, "bandForm" | "resetDefaults"> | null) {
  const full = (list: number[] | "all" | null | undefined, supported?: number[]) =>
    list === "all" || (!!list && !!supported?.length && sameBands(list, supported) === true);
  const offered = target.bandForm ?? form?.bandForm;
  const factory = form?.resetDefaults;
  const lte = !target.keepLte && full(target.lte, offered?.lte ?? factory?.lte);
  // An absent SA group is open by construction. The NSA group must
  // independently be open, even when SA was projected to "all".
  const nr = full(target.nr, offered?.nrSa ?? factory?.nrSa) &&
    (!offered || full(target.nrNsa ?? target.nr, offered.nrNsa));
  return { lte, nr };
}

/** Successful shared resets retain both the before and after readings.
 * AUTO itself may not advertise any lists. The next command still needs
 * the previously reported support to recognize a truncated table. */
export function completedUnlock(check: WriteCheck, previous?: PersistedLockState): PersistedLockState {
  return unlockedState(configuredLocks.get(check), previous, resetScope.get(check)?.before);
}

function unlockedState(after?: DriverLockState, previous?: PersistedLockState, before?: DriverLockState): PersistedLockState {
  const state = genericLockState("all");
  if (!after?.resetDefaults) return state;
  const evidence = reportedBands(after).bandReadback;
  if (evidence) {
    retainSupport(evidence, previous?.bandReadback, before, after);
    state.bandReadback = evidence;
  }
  return state;
}

/** Seen selections and named defaults are lower bounds on support.
 * Never send their union to the router or use it as a factory table.
 * Only the actual form of the current selection blocks an incompatible
 * retry. An earlier AUTO reading can legitimately have no table. */
function retainSupport(next: BandEvidence, prior?: BandEvidence, before?: DriverLockState | null, after?: DriverLockState | null): void {
  const factory = before?.resetDefaults ?? prior?.resetDefaults;
  if (factory && !coversBandForm(next.resetDefaults, factory)) next.resetDefaults = factory;
  if (!next.resetDefaults) return;
  const observed = (side: "lte" | "nr") => {
    const key = side === "lte" ? "lteBands" : "nrBands";
    const group = side === "lte" ? "lte" : "nrSa";
    const support = new Set(prior?.observedBands?.[side]);
    for (const reading of [prior, before, after]) {
      const selection = reading?.[key];
      if (Array.isArray(selection)) for (const band of selection) support.add(band);
      for (const band of reading?.resetDefaults?.[group] ?? []) support.add(band);
    }
    return [...support];
  };
  next.observedBands = { lte: observed("lte"), nr: observed("nr") };
}

/** Keep comparison evidence separate from the write verdict. Unchanged
 * fields carry their earlier reading. For a silent submitted field only
 * its original and requested values remain possible until read again. */
function completeEvidence(
  next: BandEvidence, after: DriverLockState | undefined, previous: PersistedLockState,
  before?: DriverLockState | null, target?: DriverBandLockTarget, separate = false
): void {
  const prior = previous.bandReadback;
  const pending: NonNullable<BandEvidence["unconfirmed"]> = {};
  retainSupport(next, prior, before, after);
  const options = before?.bandForm ?? prior?.bandForm;
  if (options && !coversBandForm(next.bandForm, options)) {
    next.bandForm = options;
    // A cell command cannot make a shorter table authoritative for the
    // earlier bands. Keep the last comparable evidence for each group.
    if (!target && prior) {
      for (const key of selections) if (prior[key] != null) next[key] = prior[key];
    }
  }
  for (const key of selections) {
    if (after?.[key] != null) continue;
    const original = before?.[key] ?? prior?.[key];
    if (original == null) continue;
    next[key] = original;
    const wanted = !target ? null : key === "lteBands" ? (target.keepLte ? null : target.lte)
      : key === "nrNsaBands" && target.nrNsa !== undefined ? target.nrNsa : target.nr;
    if (wanted != null) pending[key] = wanted;
    else if (before?.[key] == null && prior?.unconfirmed?.[key]) pending[key] = prior.unconfirmed[key];
  }
  rememberExpansion(next, after);
  const parts = after?.modeParts ?? before?.modeParts ?? prior?.modeParts;
  if (parts) {
    const preference = before?.modeParts?.preference ?? prior?.modeParts?.preference ?? null;
    const nrDisable = before?.modeParts?.nrDisable ?? prior?.modeParts?.nrDisable ?? null;
    next.modeParts = {
      preference: after?.modeParts?.preference ?? preference,
      nrDisable: after?.modeParts?.nrDisable ?? nrDisable,
    };
    const wanted = target?.networkMode ?? (before?.modeParts?.preference == null ? prior?.unconfirmed?.modeParts?.preference : null);
    const disable = target?.nrDisable ?? (before?.modeParts?.nrDisable == null ? prior?.unconfirmed?.modeParts?.nrDisable : null);
    if (after?.modeParts?.preference == null && wanted != null) (pending.modeParts ??= {}).preference = wanted;
    if (after?.modeParts?.nrDisable == null && disable != null) (pending.modeParts ??= {}).nrDisable = disable;
  }
  if (after?.networkMode == null && (after?.modeParts?.preference == null || after.modeParts.nrDisable == null)) {
    const original = before?.networkMode ?? prior?.networkMode;
    if (original != null) {
      next.networkMode = original;
      if (target?.networkMode != null) pending.networkMode = target.networkMode;
      else if (before?.networkMode == null && prior?.unconfirmed?.networkMode) pending.networkMode = prior.unconfirmed.networkMode;
    }
  }
  // An unrelated missing field makes the whole readback incomplete.
  // Remember every explicitly released side until a later observation
  // confirms it, including a release for which both NR lists were visible.
  const unseen = prior?.unconfirmed?.cellReleases?.filter(rat => {
    const key = rat === "LTE" ? "lteCell" : "nrCell";
    return !before?.[key] && !after?.[key];
  });
  if (unseen?.length) pending.cellReleases = unseen;
  const older = prior?.unconfirmed?.releases;
  const releases: GuardedBands = {};
  // A numeric list on a shared-reset router always goes through
  // observedLists and confirmedOpenLists. Its advertised factory table
  // can match the request exactly and still be incomplete.
  const open = target && (next.resetDefaults
    ? { lte: !target.keepLte && target.lte === "all", nr: target.nr === "all" }
    : requestedReleases(target, next));
  if (target && !target.keepLte ? separate && open?.lte : older?.lte && pending.lteBands != null) releases.lte = true;
  if (target?.nr != null ? separate && open?.nr : older?.nr && (pending.nrBands != null || pending.nrNsaBands != null)) releases.nr = true;
  if (target?.networkMode != null ? separate && target.networkMode === "auto" : older?.networkMode && pending.networkMode === "auto") releases.networkMode = true;
  if (Object.keys(releases).length) pending.releases = releases;
  // A nonempty table can still be truncated. A later selection or
  // a cell command does not invalidate an earlier candidate.
  if (prior?.unconfirmed?.listed) pending.listed = observedLists(prior.unconfirmed.listed, target ? before : after);
  if (Object.keys(pending).length) next.unconfirmed = pending;
  else delete next.unconfirmed;
}

export function completeBandReadback(
  check: WriteCheck, state: PersistedLockState, previous: PersistedLockState, before: DriverLockState | null,
  target: DriverBandLockTarget, separate: boolean
): void {
  const after = incomplete.get(check) ?? configuredLocks.get(check);
  if (!state.bandReadback && !before && !previous.bandReadback) return;
  const next = state.bandReadback ??= { lteBands: null, nrBands: null, networkMode: null };
  // The aggregate verdict can be a mismatch even when another radio
  // has not reported yet. A later release still applies to that radio.
  const unresolved = check.readback === "unknown" || (check.readback === "mismatch" && !!next.resetDefaults);
  completeEvidence(next, after, previous, before, target, separate && unresolved);
  // A manual release may have expanded into a list. A list that was
  // already present on an untouched radio (or did not change at all)
  // needs independent confirmation. Keep its actual selection visible.
  if (after && next.resetDefaults && check.readback === "match" &&
      (target.keepLte || target.lte === "all") && (target.nr === null || target.nr === "all")) {
    for (const key of selections) {
      const current = after[key];
      const group = key === "lteBands" ? "lte" : key === "nrBands" ? "nrSa" : "nrNsa";
      if (!Array.isArray(current) || !sameBands(current, next.resetDefaults[group])) continue;
      const previousTable = previous.bandReadback?.resetDefaults?.[group];
      const seen = key === "lteBands" ? next.observedBands?.lte : key === "nrBands" ? next.observedBands?.nr : undefined;
      if (seen?.some(band => !current.includes(band))) {
        if (state.mode === "unlocked") state.mode = "band_lock";
        if (key === "lteBands") state.lteBands = current;
        if (key === "nrBands") state.nrBands = current;
        continue;
      }
      if (previousTable?.length && sameBands(current, previousTable)) continue;
      const changed = before?.[key] && sameBands(current, before[key]) === false;
      if (changed) continue;
      (next.unconfirmed ??= {})[key] = "all";
      if (state.mode === "unlocked") state.mode = "band_lock";
      if (key === "lteBands") state.lteBands = current;
      if (key === "nrBands") state.nrBands = current;
    }
  }
  // A shared-reset driver can report the same short factory table
  // throughout one session. Never drop protection for a numeric list
  // until an independent session has confirmed that it opens the group.
  if (next.resetDefaults && (separate || check.readback !== "mismatch")) {
    // At this point the factory table can be empty, partial or complete.
    // A superset is a candidate only. delayedReleases checks equality on
    // a fresh reading before cancelling any part of the watch.
    const candidate = (list: DriverBandLockTarget["nr"], offered: number[], observed: number[] = []) =>
      Array.isArray(list) && [...offered, ...observed].every(band => list.includes(band)) ? list : undefined;
    const lte = target.keepLte ? undefined : candidate(target.lte, next.resetDefaults.lte, next.observedBands?.lte);
    const nr = candidate(target.nr, next.resetDefaults.nrSa, next.observedBands?.nr);
    const pure = (target.keepLte || target.lte === "all" || lte) && (target.nr === null || target.nr === "all" || nr) &&
      (target.networkMode === null || target.networkMode === "auto");
    if ((separate || pure) && (lte || nr)) {
      const waiting = next.unconfirmed ??= {};
      const listed: Listed = { ...waiting.listed };
      const applied = { ...listed.applied };
      if (!separate && lte && nr) {
        if (!listed.together || !sameBands(lte, listed.together.lte) || !sameBands(nr, listed.together.nr)) delete applied.together;
        listed.together = { lte, nr };
      } else {
        if (lte && (!listed.lte || !sameBands(lte, listed.lte))) {
          listed.lte = lte;
          delete applied.lte;
        }
        if (nr && (!listed.nr || !sameBands(nr, listed.nr))) {
          listed.nr = nr;
          delete applied.nr;
        }
      }
      if (Object.keys(applied).length) listed.applied = applied;
      else delete listed.applied;
      waiting.listed = observedLists(listed, after);
    }
  }
}

// Module commands identify the fields their readback must confirm even
// when the very first query fails. Keep them distinct from the write result.
const requiredCell = new WeakMap<WriteCheck, { side: "lteCell" | "nrCell"; fields: "pair" | "band" | "tuned" }>();

export function cellReadback(check: WriteCheck, previous: PersistedLockState): Pick<PersistedLockState, "bandReadback"> {
  const { bandReadback } = configuredBands(check);
  const required = requiredCell.get(check);
  const prior = previous.bandReadback;
  if (!required && !prior) return bandReadback ? { bandReadback } : {};
  const next = bandReadback ?? { lteBands: null, nrBands: null, networkMode: null };
  completeEvidence(next, configuredLocks.get(check), previous);
  const fields = next.cellFields ??= {};
  for (const side of ["lteCell", "nrCell"] as const) {
    const known = previous.bandReadback?.cellFields?.[side];
    if (known) fields[side] = [...new Set([...known, ...(fields[side] ?? [])])];
  }
  if (required) {
    // The new cell command supersedes any pending release of this side.
    if (next.unconfirmed?.cellReleases) {
      next.unconfirmed.cellReleases = next.unconfirmed.cellReleases.filter(rat => (rat === "LTE" ? "lteCell" : "nrCell") !== required.side);
    }
    const expected = fields[required.side] ??= [];
    expected.push("arfcn", "pci");
    if (required.fields !== "pair") expected.push("band");
    if (required.fields === "tuned") expected.push("scsKhz");
    fields[required.side] = [...new Set(expected)];
  }
  return { bandReadback: next };
}

/** Widening a band selection need not clear a cell lock. Keep the original
 * target unless the readings prove otherwise. A temporarily missing field
 * must still be checked before the watch can release that cell. */
export function retainedCellLock(check: WriteCheck, previous: PersistedLockState, before: DriverLockState | null, watched?: RollbackRequest["guardedCells"]): PersistedLockState | null {
  // Older mixed watches named the target in the watch but not the band state.
  const target = previous.cellLock ?? watched?.LTE ?? watched?.NR;
  if (!target) return null;
  const key = target.rat === "LTE" ? "lteCell" : "nrCell";
  const required = previous.bandReadback?.cellFields?.[key];
  for (const reading of [before, configuredLocks.get(check)]) {
    const cell = reading?.[key];
    if (!cell) continue;
    if (!cell.locked) return null;
    if (required?.some(field => cell[field] == null)) continue;
    if (target.pci === null) {
      if (cell.pci !== null || (cell.arfcn !== null && cell.arfcn !== target.arfcn) || cell.others?.length || !sameTuning(target, cell)) return null;
    } else if (sameCells([target, ...(target.more ?? [])], [cell, ...(cell.others ?? [])]) === false) return null;
  }
  return { ...previous, mode: "cell_lock", cellLock: target, ...cellReadback(check, previous), updatedAtIso: new Date().toISOString() };
}

/** Require only fields the driver previously reported. An explicit unlock is a
 * real reading and goes through the normal comparison with the watched target. */
export function missingLockReadback(lock: PersistedLockState, current: DriverLockState, preserveMode: boolean, guarded?: RollbackRequest["guardedCells"]): boolean {
  // Every candidate needs a complete pair on a multi-cell lock, including
  // the first one even if its initial readback was already incomplete.
  for (const rat of ["LTE", "NR"] as const) {
    const cell = rat === "LTE" ? current.lteCell : current.nrCell;
    const multi = [lock.cellLock, guarded?.[rat], guarded?.retained, guarded?.retainedPeer]
      .some(target => target?.rat === rat && target.more?.length);
    if (!cell) {
      if (multi) return true;
      continue;
    }
    if (cell.locked && (multi || cell.others?.length) &&
        [cell, ...(cell.others ?? [])].some(c => c.arfcn === null || c.pci === null)) return true;
  }
  const saved = lock.bandReadback;
  if (!saved) return false;
  if (!preserveMode) {
    if (saved.modeParts) {
      for (const part of ["preference", "nrDisable"] as const) {
        if ((saved.modeParts[part] != null || saved.unconfirmed?.modeParts?.[part] != null) && current.modeParts?.[part] == null) return true;
      }
    } else if (saved.networkMode !== null && current.networkMode === null) return true;
  }
  for (const key of ["lteBands", "nrBands", "nrNsaBands"] as const) {
    if (saved[key] != null && current[key] == null) return true;
  }
  for (const key of ["lteCell", "nrCell"] as const) {
    const fields = saved.cellFields?.[key];
    if (!fields) continue;
    const cell = current[key];
    if (!cell || (cell.locked && fields.some(field => cell[field] == null))) return true;
  }
  return false;
}

// The same selected bands can mean either a lock or automatic selection
// on a shorter list. Wait for a comparable form before deciding which.
export function incompleteBandForm(lock: PersistedLockState, current: DriverLockState | null): boolean {
  const options = lock.bandReadback?.bandForm;
  // A completed reset has no active restriction to protect. Keep the
  // earlier lists as evidence without blocking a new explicit lock.
  if (lock.mode !== "unlocked" && current?.expandedReset && current.resetDefaults && !coversBandForm(current.resetDefaults, lock.bandReadback?.resetDefaults)) return true;
  return !!current?.missingBandCapabilities || !coversBandForm(current?.bandForm, options);
}

export function bandsEdited(lock: PersistedLockState, current: DriverLockState): boolean {
  if (incompleteBandForm(lock, current)) return false;
  const saved = lock.bandReadback;
  for (const key of ["lteBands", "nrBands", "nrNsaBands"] as const) {
    // Readback may expand "all" into a model-specific list. Only fall back to
    // requested values for fields without a confirmed baseline.
    const expected = lock.mode !== "band_lock" || key === "nrNsaBands" ? null
      : key === "lteBands" ? lock.lteBands : lock.nrBands.length ? lock.nrBands : "all";
    // A later table can be longer. Compare a manual selection against
    // what was actually checked, including the last band on a short form.
    const original = saved?.[key] ?? expected;
    const listed = saved?.bandForm?.[key === "lteBands" ? "lte" : key === "nrBands" ? "nrSa" : "nrNsa"];
    const before = original === "all" && saved?.explicitBands && listed?.length ? listed : original;
    const now = current[key];
    if (now == null) continue;
    const supported = key === "lteBands" ? current.supportedLte : key === "nrBands" ? current.supportedNr : current.supportedNrNsa ?? current.readOnlyNsaDefaults;
    const pending = saved?.unconfirmed?.[key];
    const observed = key === "lteBands" ? saved?.observedBands?.lte : key === "nrBands" ? saved?.observedBands?.nr : undefined;
    if (pending && matchesBandTarget(current, pending, now, supported, observed)) continue;
    if (before == null ? Array.isArray(now) : !sameSelection(current, before, now, supported)) return true;
  }
  if (saved?.modeParts) {
    // A half-applied form can have no single normalized mode. Compare
    // the two readings directly, including a change behind AUTO or LTE.
    return (["preference", "nrDisable"] as const).some(part => {
      const actual = current.modeParts?.[part];
      return actual != null && saved.modeParts?.[part] != null &&
        actual !== saved.modeParts[part] && actual !== saved.unconfirmed?.modeParts?.[part];
    });
  }
  return (!!saved || !!lock.cellLock) && current.networkMode !== null &&
    current.networkMode !== saved?.unconfirmed?.networkMode && current.networkMode !== (saved?.networkMode ?? "auto");
}

/** A single-slot modem releases its previous selection when the RAT
 * changes. A dual-slot modem may keep it until a positive release.
 * A different target belongs to the owner. */
export function cellLockChanges(
  check: WriteCheck, previous: PersistedLockState, guarded: RollbackRequest["guardedCells"], rat: "LTE" | "NR", singleSlot = false
): { previousChanged?: true; clearedCells?: ("LTE" | "NR")[] } {
  const read = configuredLocks.get(check);
  if (previous.mode === "unlocked") return {};
  const other = rat === "NR" ? "LTE" : "NR";
  const peer = other === "LTE" ? read?.lteCell : read?.nrCell;
  const earlier = [previous.cellLock, guarded?.[other], guarded?.retained, guarded?.retainedPeer]
    .find(c => c?.rat === other);
  const changes = read && (bandsEdited(previous, read) || (earlier && peer?.locked && comparePeer(earlier, read) === false));
  // A single-slot replacement never authorizes clearing the old target
  // as well. Keep the readback requirements for both sides until we
  // confirm the new target and the old slot's release before recovery.
  const retired = earlier && (singleSlot || peer?.locked === false);
  return { ...(changes ? { previousChanged: true } : {}), ...(retired ? { clearedCells: [other] } : {}) };
}

/** A replacement can be visible even when the next command is ignored or
 * rejected. Remember the reported selection as settled, never as our target.
 * Missing readings alone cannot retire a watch. */
export function recordDriverEdit(
  previous: PersistedLockState, guarded: RollbackRequest["guardedCells"], reading: DriverLockState | WriteCheck | null,
  observedRelease: UnlockContext["observedRelease"], submitted?: DriverBandLockTarget, unanswered?: PendingSteps
): PersistedLockState | undefined {
  if (!reading) return;
  const current = "endpoints" in reading ? (incomplete.get(reading) ?? configuredLocks.get(reading)) : reading;
  if (!current) return;
  if (previous.mode === "unlocked") {
    // The first command can be ignored while the router already has
    // restrictions. A rejected selection is never our recovery target.
    if ("endpoints" in reading && reading.readback === "mismatch" && !submitted &&
        (Array.isArray(current.lteBands) || Array.isArray(current.nrBands) || Array.isArray(current.nrNsaBands) ||
         current.lteCell?.locked || current.nrCell?.locked)) return settleDriverLock(previous, current, observedRelease, false, unanswered);
    return;
  }
  const targets = [previous.cellLock, guarded?.LTE, guarded?.NR, guarded?.retained, guarded?.retainedPeer];
  const replaced = targets.some(target => {
    if (!target) return false;
    const key = target.rat === "LTE" ? "lteCell" : "nrCell";
    const cell = current[key];
    if (!cell) return false;
    if (!cell.locked) return true;
    return comparePeer(target, current) === false;
  });
  // A setting left out of the command may be legible for the first
  // time after the write. It must not be adopted as our own restriction.
  const untouched = submitted ? {
    ...current,
    ...(!submitted.keepLte ? { lteBands: null } : {}),
    ...(submitted.nr !== null ? { nrBands: null, nrNsaBands: null } : {}),
    ...(submitted.networkMode !== null ? { networkMode: null, ...(current.modeParts ? { modeParts: {
      preference: null, nrDisable: submitted.nrDisable === undefined ? current.modeParts.nrDisable : null,
    } } : {}) } : {}),
  } : current;
  if (!replaced && !bandsEdited(previous, untouched)) return;
  // A third value retires this watch. Its peer can still be waiting
  // for a reply to this command. Never carry earlier pending steps over.
  return settleDriverLock(previous, current, observedRelease, false, unanswered);
}

/** Render expanded factory lists only after a confirmed release or
 * restoration. Keep the original reading available for comparisons. */
export function confirmedBandLists<T extends Pick<DriverLockState, "lteBands" | "nrBands" | "nrNsaBands" | "resetDefaults">>(
  current: T, observed?: BandEvidence["observedBands"]
): T {
  if (current.resetDefaults) {
    const normalized = (list: DriverLockState["lteBands"], supported: number[], seen?: number[]) =>
      sameBands("all", list, supported) && !seen?.some(band => !supported.includes(band)) ? "all" as const : list;
    const defaults = current.resetDefaults;
    current = { ...current, lteBands: normalized(current.lteBands, defaults.lte, observed?.lte), nrBands: normalized(current.nrBands, defaults.nrSa, observed?.nr),
      ...(current.nrNsaBands != null ? { nrNsaBands: normalized(current.nrNsaBands, defaults.nrNsa) } : {}) };
  }
  return current;
}

/** Persist the current owner settings when a manual edit or a completed
 * release ends the old chain, even if the following command is refused. */
export function settleDriverLock(
  previous: PersistedLockState, current: DriverLockState, observedRelease: UnlockContext["observedRelease"],
  confirmedRelease = false, missing?: PendingSteps, before?: DriverLockState
): PersistedLockState {
  const evidence = reportedBands(current);
  if (evidence.bandReadback) {
    retainSupport(evidence.bandReadback, previous.bandReadback, before, current);
    if (missing) evidence.bandReadback.unconfirmed = missing;
  }
  if (confirmedRelease) current = confirmedBandLists(current, evidence.bandReadback?.observedBands);
  const lte = current.lteBands ?? "all";
  const nr = current.nrBands;
  const state = genericLockState(lte, Array.isArray(nr) ? nr : []);
  state.updatedAtIso = previous.updatedAtIso;
  Object.assign(state, evidence);
  if (Array.isArray(current.nrNsaBands) || (current.networkMode && current.networkMode !== "auto")) state.mode = "band_lock";
  const kept: RollbackRequest["guardedCells"] = {};
  for (const rat of ["LTE", "NR"] as const) {
    const cell = rat === "LTE" ? current.lteCell : current.nrCell;
    if (!cell?.locked || cell.arfcn === null) continue;
    const band = cell.band ?? bandOfChannel(rat, cell.arfcn);
    if (!band) continue;
    const more = (cell.others ?? []).flatMap(other => {
      const otherBand = bandOfChannel(rat, other.arfcn);
      return other.arfcn !== null && other.pci !== null && otherBand ? [{ band: otherBand, arfcn: other.arfcn, pci: other.pci }] : [];
    });
    if (more.length !== (cell.others?.length ?? 0)) continue;
    const actual = { rat, band, arfcn: cell.arfcn, pci: cell.pci, ...(cell.scsKhz ? { scsKhz: cell.scsKhz } : {}), ...(more.length ? { more } : {}) };
    if (state.cellLock) kept.retained = actual;
    else {
      state.cellLock = actual;
      state.mode = "cell_lock";
      state.separateBandLock = true;
    }
  }
  observedRelease?.(state, kept, true);
  return state;
}

/** A cell kept beside the rollback is not an implicit release target.
 * When it is present, require complete evidence, including every candidate. */
export function confirmedPeer(cell: NonNullable<PersistedLockState["cellLock"]>, reading: DriverLockState | WriteCheck): boolean {
  const state = "endpoints" in reading ? configuredLocks.get(reading) : reading;
  return !!state && comparePeer(cell, state, true) === true;
}

function comparePeer(cell: NonNullable<PersistedLockState["cellLock"]>, state: DriverLockState, retained = false): boolean | null {
  const reported = cell.rat === "LTE" ? state.lteCell : state.nrCell;
  if (!reported || (cell.more !== undefined && (!Array.isArray(cell.more) || cell.more.some(c => !c)))) return null;
  if (!reported.locked) return false;
  // Older watches predate the spacing field on some routers. A newly
  // reported spacing on a protected peer does not prevent an independent
  // edit to the other radio. Never infer it for a lock we may release.
  if (retained && cell.scsKhz === undefined && reported.scsKhz != null) cell = { ...cell, scsKhz: reported.scsKhz };
  // A candidate with an incompatible known field proves an edit even
  // if its other fields or the opposite radio could not be read. In a
  // partial list, ordering and absent candidates alone prove nothing.
  const expected: CellPair[] = [cell, ...(cell.more ?? [])];
  const actual: CellPair[] = [reported, ...(reported.others ?? [])];
  if (actual.some(c => !expected.some(t =>
    (c.arfcn === null || t.arfcn === c.arfcn) && (c.pci === null || t.pci === c.pci) &&
    (c.band == null || t.band === c.band) && (c.scsKhz == null || t.scsKhz === c.scsKhz)))) return false;
  if (reported.arfcn === null || (cell.scsKhz !== undefined && (reported.scsKhz == null || reported.band == null))) return null;
  if (cell.pci === null) return !reported.others?.length && reported.pci === null &&
    cell.arfcn === reported.arfcn && sameTuning(cell, reported);
  return sameCells(expected, actual);
}

/** Compare only what the driver reads as a configured lock. Serving cells and
 * missing fields alone say nothing about whether someone edited the lock. */
export function changedDriverLock(lock: PersistedLockState, current: DriverLockState | null, watched?: RollbackRequest["guardedCells"]): boolean {
  if (!current) return false;
  if (bandsEdited(lock, current)) return true;
  for (const rat of ["LTE", "NR"] as const) {
    const cell = rat === "LTE" ? current.lteCell : current.nrCell;
    if (!cell) continue;
    const target = lock.cellLock?.rat === rat ? lock.cellLock : watched?.[rat] ??
      [watched?.retained, watched?.retainedPeer].find(c => c?.rat === rat);
    if (!target ? cell.locked : comparePeer(target, current, target === watched?.retained || target === watched?.retainedPeer) === false) return true;
  }
  return false;
}

/** Fold one comparison into the read-back: a difference wins, then anything unread, then a match. */
function fold(results: ReadonlyArray<boolean | null>): Pick<WriteCheck, "readback" | "reason"> {
  if (results.length === 0) return { readback: "unknown", reason: "unreadable" };
  if (results.includes(false)) return { readback: "mismatch", reason: "differs" };
  if (results.includes(null)) return { readback: "unknown", reason: "unreadable" };
  return { readback: "match", reason: null };
}

function settle(check: WriteCheck, results: ReadonlyArray<boolean | null>): void {
  const outcome = fold(results);
  check.readback = outcome.readback;
  check.reason = outcome.reason;
}

/** A band lock read back: the LTE bands, the NR bands and the network mode it set (each when it set one). */
export function settleBandLock(check: WriteCheck, target: DriverBandLockTarget, after: DriverLockState | null): void {
  if (!after) return settle(check, []);
  const results: Array<boolean | null> = [matchesBandTarget(after, target.lte, after.lteBands, after.supportedLte, target.observedBands?.lte)];
  if (target.nr !== null) results.push(matchesBandTarget(after, target.nr, after.nrBands, after.supportedNr, target.observedBands?.nr));
  if (target.nrNsa != null) results.push(sameBands(target.nrNsa, after.nrNsaBands ?? null, after.supportedNrNsa));
  if (target.networkMode !== null) {
    const preference = after.modeParts ? after.modeParts.preference : after.networkMode;
    results.push(preference === null ? null : preference === target.networkMode);
    if (target.nrDisable !== undefined) results.push(after.modeParts?.nrDisable == null ? null : after.modeParts.nrDisable === target.nrDisable);
  }
  if (!results.includes(false)) rememberConfiguredBands(check, after);
  if (results.some(r => r !== true)) incomplete.set(check, after);
  settle(check, results);
}

const requestedSpacing = new WeakMap<WriteCheck, number>();

export function configuredSpacing(check: WriteCheck): { scsKhz?: number } {
  const scsKhz = requestedSpacing.get(check);
  return scsKhz === undefined ? {} : { scsKhz };
}

/** A cell lock read back, including the NR tuning fields where the module supplies them. */
export function settleCellLock(check: WriteCheck, target: DriverCellLockTarget | DriverFrequencyLockTarget, after: DriverLockState | null, required: "pair" | "band" | "tuned" | "unreported" = "pair"): void {
  rememberConfiguredBands(check, after);
  if (required !== "unreported") {
    requiredCell.set(check, { side: target.rat === "LTE" ? "lteCell" : "nrCell", fields: required });
    if (required === "tuned" && "scsKhz" in target && target.scsKhz !== null) requestedSpacing.set(check, target.scsKhz);
  }
  const cell: CellLockState | null = after ? (target.rat === "LTE" ? after.lteCell : after.nrCell) : null;
  if (!cell) return settle(check, []);
  if (!cell.locked) return settle(check, [false]);
  if (cell.others?.length) {
    return settle(check, [[cell, ...cell.others].some(c => c.arfcn === null || c.pci === null) ? null : false]);
  }
  const results: Array<boolean | null> = [cell.arfcn === null ? null : cell.arfcn === target.arfcn];
  if ("pci" in target) results.push(cell.pci === null ? null : cell.pci === target.pci);
  if (cell.band !== null) results.push(cell.band === target.band);
  if (required === "band" && cell.band === null) results.push(null);
  if (required === "tuned" && (cell.band === null || cell.scsKhz == null)) results.push(null);
  else if (cell.scsKhz !== undefined && target.scsKhz !== null) {
    // Keep what was requested, never adopt a conflicting readback as our own.
    requestedSpacing.set(check, target.scsKhz);
    results.push(sameTuning(target, cell));
  }
  settle(check, results);
}

/** Several cells locked at once: the router reports exactly these channel / PCI pairs locked on their RAT. */
export function settleCellLocks(check: WriteCheck, targets: ReadonlyArray<DriverCellLockTarget>, after: DriverLockState | null): void {
  rememberConfiguredBands(check, after);
  const rat = targets[0]?.rat ?? "LTE";
  const cell: CellLockState | null = after ? (rat === "LTE" ? after.lteCell : after.nrCell) : null;
  if (!cell) return settle(check, []);
  if (!cell.locked) return settle(check, [false]);
  const reported = [cell, ...(cell.others ?? [])];
  // Multi-cell forms send the pairs only, even when validation inferred an NR spacing.
  settle(check, [sameCells(targets.map(({ band, arfcn, pci }) => ({ band, arfcn, pci })), reported)]);
}

/** A full reset may skip unsupported radios. It must still account for
 * every cell we know about, even if this particular reading is silent. */
const expectedReleases = new WeakMap<WriteCheck, { cells: Set<"LTE" | "NR">; seen: BandEvidence["observedBands"] }>();
export function expectCellReleases(check: WriteCheck, lock: PersistedLockState, guarded?: RollbackRequest["guardedCells"], current?: DriverLockState): boolean {
  const expected = new Set<"LTE" | "NR">();
  for (const cell of [lock.cellLock, guarded?.LTE, guarded?.NR, guarded?.retained, guarded?.retainedPeer]) {
    if (!cell) continue;
    const key = cell.rat === "LTE" ? "lteCell" : "nrCell";
    if (cell.more?.length || lock.bandReadback?.cellFields?.[key] || current?.[key]) expected.add(cell.rat);
  }
  const fields = lock.bandReadback?.cellFields;
  if (fields?.lteCell?.length) expected.add("LTE");
  if (fields?.nrCell?.length) expected.add("NR");
  expectedReleases.set(check, { cells: expected, seen: lock.bandReadback?.observedBands });
  return expected.size > 0;
}

type ResetScope = NonNullable<PendingSteps["fullReset"]>;
const resetScope = new WeakMap<WriteCheck, { scope: ResetScope; before?: DriverLockState }>();

// A delayed check has exactly the same scope as the driver's original
// readback. A disabled mode switch must not make a reset look incomplete.
function resetComparisons(after: DriverLockState, opts: ResetScope, observed?: BandEvidence["observedBands"], delayed = false): Array<boolean | null> {
  const released = (bands: DriverLockState["lteBands"], offered: number[] | null, seen?: number[]) =>
    delayed && after.expandedReset && incompleteResetList(bands, offered) ? null : matchesBandTarget(after, "all", bands, offered, seen);
  const results: Array<boolean | null> = [released(after.lteBands, after.supportedLte, observed?.lte)];
  if (opts.nr) results.push(released(after.nrBands, after.supportedNr, observed?.nr));
  if (after.nrNsaBands !== undefined) results.push(released(after.nrNsaBands, after.supportedNrNsa ?? after.readOnlyNsaDefaults ?? null));

  for (const rat of ["LTE", "NR"] as const) {
    const cell = rat === "LTE" ? after.lteCell : after.nrCell;
    if (cell) results.push(!cell.locked);
    else if (opts.cells.includes(rat)) results.push(null);
  }
  if (opts.mode) {
    results.push(after.networkMode === null ? null : after.networkMode === "auto");
    if (after.modeParts) {
      results.push(after.modeParts.nrDisable === null ? null : after.modeParts.nrDisable === 0);
      results.push(after.modeParts.preference === null ? null : after.modeParts.preference === "auto");
    }
  }
  return results;
}

/** Every lock cleared: all bands on both RATs (where the router names them) and no cell lock. */
export function settleUnlock(check: WriteCheck, after: DriverLockState | null, opts: { nr: boolean; mode: boolean; cells?: readonly ("LTE" | "NR")[]; before?: DriverLockState }): void {
  const expected = expectedReleases.get(check);
  const scope = { nr: opts.nr, mode: opts.mode, cells: [...(expected?.cells ?? [])] };
  if (!opts.cells) resetScope.set(check, { scope, ...(opts.before ? { before: opts.before } : {}) });
  if (!after) return settle(check, []);
  if (opts.cells) {
    rememberConfiguredBands(check, after);
    return settle(check, opts.cells.map(rat => {
      const cell = rat === "LTE" ? after.lteCell : after.nrCell;
      return cell ? !cell.locked : null;
    }));
  }
  const results = resetComparisons(after, scope, expected?.seen);
  if (results.some(r => r !== true)) incomplete.set(check, after);
  else if (after.resetDefaults) rememberConfiguredBands(check, after);
  settle(check, results);
}

/** A reboot is checked by the polls that follow it (`MutexSessionScheduler.notePollForWrites`). */
export function settleRestart(check: WriteCheck): void {
  check.readback = "pending";
  check.reason = null;
}

/**
 * A data switch read back: `true` / `false` what the router reports after the write (`null`: it said
 * nothing). A connection that has not followed yet is not a mismatch: the polls show it.
 */
export function settleDataSwitch(check: WriteCheck, wanted: boolean, after: boolean | null): void {
  if (after === null) {
    check.readback = "unknown";
    check.reason = "no_evidence";
    return;
  }
  settle(check, [after === wanted]);
}

/** How often, and how many times, a data switch asks whether the connection followed. */
export const CONNECTION_POLLS = 8;
export const CONNECTION_POLL_MS = 1000;

/**
 * Ask the router for its connection until it reports `wanted`: `true` once it does, `null` when it had
 * not by the last ask (a connection may take longer to come up; the polls show it). A read that
 * fails counts as "not yet", never as an answer.
 */
export async function awaitConnection(read: () => Promise<boolean | null>, wanted: boolean, wait: DriverWait): Promise<true | null> {
  for (let ask = 0; ask < CONNECTION_POLLS; ask += 1) {
    if (ask > 0) await wait.sleep(CONNECTION_POLL_MS);
    if ((await read().catch((): boolean | null => null)) === wanted) return true;
  }
  return null;
}
