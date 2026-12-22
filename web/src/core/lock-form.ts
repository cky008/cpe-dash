import type { GlobalTelemetrySnapshot, PersistedLockState, SchedulerStatusSnapshot } from "../../../src/api-contract.ts";
import { type LockLoss, type LockRecord, type LockWrite, type NetModeReading, lockScope } from "../../../src/lock-scope.ts";
import { MAX_LOCK_CELLS, MAX_PCI, type CellLockCheck, type CellLockInput, H168_383_LTE_BANDS, H168_383_NR_BANDS, type RatName, arfcnRangeOf, checkCellLockInput } from "../../../src/rf-bounds.ts";
import { LTE_BANDS, NR_BANDS, lteBandInfo, nrBandInfo } from "../../../src/rf-math.ts";
import { type DriverFamily, ROUTER_FAMILY_FACTS, isDriverFamily } from "../../../src/router-family.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";
import { bandLabel } from "./rf.ts";

/**
 * What the lock forms offer on the router the daemon watches, decided without the DOM. The verified
 * router's forms list its own bands and may lock a frequency without a PCI; another HiLink model
 * locks on the sides of its `lock-freq` the probe found, in bands of the 3GPP tables (LTE: those it
 * advertises), a frequency without a PCI too; a router of another brand takes any band of the 3GPP
 * tables (its driver checks the rest) and always locks one cell. The daemon runs the same checks on
 * its side: these only say so before anything is sent.
 */

/** The brand whose own driver reads and writes the router (`null`: the HiLink stack, or no status yet). */
export function driverFamilyOf(scheduler: SchedulerStatusSnapshot | null): DriverFamily | null {
  const family = scheduler?.device.family;
  return family !== undefined && isDriverFamily(family) ? family : null;
}

/** When a cell lock takes effect on the brand's routers, where its notes say not at once (`null`: at once). */
export function cellLockEffect(family: DriverFamily | null): "restart" | "unlock-toggle" | null {
  return family === null ? null : (ROUTER_FAMILY_FACTS[family].cellLockEffect ?? null);
}

/** The brand's driver locks NR bands as well as LTE bands. */
export function locksNrBands(family: DriverFamily): boolean {
  return ROUTER_FAMILY_FACTS[family].nrBandLock;
}

const ALL_BANDS: Readonly<Record<RatName, ReadonlyArray<number>>> = { LTE: LTE_BANDS.map((b) => b.band), NR: NR_BANDS.map((b) => b.band) };

function channelRange(rat: RatName, band: number): readonly [number, number] | undefined {
  return rat === "LTE" ? lteBandInfo(band)?.dlEarfcn : nrBandInfo(band)?.dlArfcn;
}

/**
 * The daemon's cell-lock check for a router of a driver family: a 3GPP band, a channel in it, and a
 * PCI (`frequency`: the brand also locks a channel alone, so the PCI may be left out).
 */
function checkDriverCellLock(input: CellLockInput, frequency = false): CellLockCheck {
  const band = typeof input.band === "number" ? input.band : Number.NaN;
  const range = Number.isInteger(band) ? channelRange(input.rat, band) : undefined;
  if (!range) return { ok: false, field: "band", message: `${input.rat} band ${String(input.band)} is not a 3GPP band`, range: null };
  if (!Number.isInteger(input.arfcn) || input.arfcn < range[0] || input.arfcn > range[1]) {
    return { ok: false, field: "arfcn", message: `Channel ${input.arfcn} is outside the band (${range[0]}–${range[1]})`, range };
  }
  const max = MAX_PCI[input.rat];
  if (input.pci === null && frequency) return { ok: true, value: { rat: input.rat, band, arfcn: input.arfcn, pci: null } };
  if (input.pci === null || !Number.isInteger(input.pci) || input.pci < 0 || input.pci > max) {
    return { ok: false, field: "pci", message: `PCI must be 0–${max}`, range: [0, max] };
  }
  return { ok: true, value: { rat: input.rat, band, arfcn: input.arfcn, pci: input.pci } };
}

/** The cell-lock form of the router in use: its bands, each band's channel range, its check, and whether a PCI is a must. */
export interface CellLockForm {
  /** Another brand's driver writes the lock (the form names no model's own band list). */
  driver: boolean;
  /** A lock always names one cell: no "frequency only" choice. */
  pciRequired: boolean;
  /** How many cells one lock may name on this RAT (1: one cell at a time). */
  maxCells(rat: RatName): number;
  bands(rat: RatName): ReadonlyArray<number>;
  range(rat: RatName, band: number): readonly [number, number] | undefined;
  check(input: CellLockInput): CellLockCheck;
}

export function cellLockForm(scheduler: SchedulerStatusSnapshot | null): CellLockForm {
  const family = driverFamilyOf(scheduler);
  const lockRats = scheduler?.device.lockRats;
  if (family === null && lockRats) {
    // Another HiLink model: the H168-383's lock-freq payload, in the bands this router may name
    const advertised = scheduler?.device.lteBands ?? [];
    const bands = (rat: RatName): ReadonlyArray<number> => (!lockRats.includes(rat) ? [] : rat === "LTE" && advertised.length > 0 ? advertised : ALL_BANDS[rat]);
    return {
      driver: true,
      pciRequired: false,
      maxCells: () => 1,
      bands,
      range: channelRange,
      check: (input) => {
        const band = typeof input.band === "number" ? input.band : Number.NaN;
        if (!bands(input.rat).includes(band)) return { ok: false, field: "band", message: `${input.rat} band ${String(input.band)} is not one this router locks`, range: null };
        return checkDriverCellLock(input, true);
      },
    };
  }
  if (family !== null) {
    // A brand whose notes define a lock on the channel alone may leave the PCI out
    const frequency = ROUTER_FAMILY_FACTS[family].frequencyLock === true;
    // A brand some of whose routers lock several candidate cells of this RAT at once (the daemon refuses on one that cannot)
    const several = ROUTER_FAMILY_FACTS[family].multiCellLock ?? [];
    return {
      driver: true,
      pciRequired: !frequency,
      maxCells: (rat) => (several.includes(rat) ? MAX_LOCK_CELLS : 1),
      bands: (rat) => ALL_BANDS[rat],
      range: channelRange,
      check: (input) => checkDriverCellLock(input, frequency),
    };
  }
  return { driver: false, pciRequired: false, maxCells: () => 1, bands: (rat) => (rat === "LTE" ? H168_383_LTE_BANDS : H168_383_NR_BANDS), range: arfcnRangeOf, check: checkCellLockInput };
}

/**
 * Bands typed as text (`1, 3, 41`, `B1 B3`, `n78`, `all`): the band numbers in order, `"all"`,
 * `undefined` for an empty field (that RAT is left as the router has it), or `null` when something
 * in it is not a band of the 3GPP table.
 */
export function parseBandText(rat: RatName, text: string): number[] | "all" | undefined | null {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  if (trimmed.toLowerCase() === "all") return "all";
  const bands = new Set<number>();
  for (const part of trimmed.split(/[\s,，;；+]+/).slice(0, 128)) {
    if (part === "") continue;
    const match = /^(?:[bn])?(\d{1,3})$/i.exec(part);
    const band = match ? Number(match[1]) : Number.NaN;
    if (!ALL_BANDS[rat].includes(band)) return null;
    bands.add(band);
  }
  return bands.size > 0 ? [...bands].sort((a, b) => a - b) : null;
}

/** A lock's bands as the text the field shows (`""` for none named, `all` for every band). */
export function bandText(bands: ReadonlyArray<number> | "all" | null | undefined): string {
  if (bands === "all") return "all";
  return bands && bands.length > 0 ? bands.join(", ") : "";
}

/** A line of a lock confirmation: its text in the dictionary, and what goes in it. */
export interface LockNote {
  key: Extract<MessageKey, `lock.${string}`>;
  params?: Record<string, string>;
  /** `loss`: something that cannot be put back; shown apart from what the lock does. */
  tone: "info" | "loss";
}

const LOSS_KEYS = {
  mode_unread: "lock.loss_mode_unread",
  mode_replaced: "lock.loss_mode_replaced",
  network_mask_unread: "lock.loss_network_unread",
  network_mask_differs: "lock.loss_network_differs",
  lte_mask_unread: "lock.loss_lte_unread",
  lte_mask_foreign: "lock.loss_lte_foreign",
  lock_freq_unread: "lock.loss_freq_unread",
  peer_cleared: "lock.loss_peer",
} as const satisfies Record<LockLoss["kind"], LockNote["key"]>;

const NETWORK_NAMES: Readonly<Record<RatName, string>> = { LTE: "4G", NR: "5G" };

const lossNote = (loss: LockLoss): LockNote => ({ key: LOSS_KEYS[loss.kind], ...("rat" in loss ? { params: { rat: NETWORK_NAMES[loss.rat] } } : {}), tone: "loss" });

/**
 * What a lock confirmation on the verified router says before anything is sent: the settings it
 * writes, the recorded locks it leaves alone, and each difference that cannot be undone.
 */
export function lockScopeNotes(write: LockWrite, reading: NetModeReading | null, record: LockRecord | null): LockNote[] {
  const { fields, untouched, losses } = lockScope(write, reading, record);
  const notes: LockNote[] = [];
  const option = fields.find(({ field }) => field === "networkOption" || field === "LTEBandOption")?.field;
  if (option) {
    notes.push({ key: "lock.writes_net_mode", params: { option }, tone: "info" });
    if (fields.some(({ field, action }) => field === "NetworkMode" && action === "keep")) notes.push({ key: "lock.mode_kept", tone: "info" });
    // "Every band" is one fixed mask that stops at band 63: said unless the router already reads back exactly that
    if (fields.some(({ field, action, changes }) => field === "LTEBand" && action === "clear" && changes !== false)) notes.push({ key: "lock.lte_all_fixed", tone: "info" });
  }
  const freq = fields.filter(({ request }) => request === "lock-freq");
  if (freq.length > 0) {
    const set = freq.find(({ action }) => action === "set")?.field;
    notes.push({ key: set === "lte_info" ? "lock.writes_freq_lte" : set === "nr_info" ? "lock.writes_freq_nr" : "lock.writes_freq_clear", tone: "info" });
  }
  if (write.kind === "bands" && Array.isArray(write.nrBands)) {
    const bands: string[] = write.nrBands.map((band) => bandLabel("NR", band));
    notes.push({ key: "lock.writes_nr_bands", params: { bands: bands.join(" ") }, tone: "info" });
    // The form ticks the recorded 5G bands by itself: sending them locks 5G again, whether or not that lock still held
    const kept = (record?.nrBands ?? []).map((band) => bandLabel("NR", band));
    if (kept.length > 0 && kept.length === bands.length && kept.every((band) => bands.includes(band))) notes.push({ key: "lock.nr_from_record", tone: "info" });
  }
  if (write.kind === "unlock") notes.push({ key: "lock.unlock_result", tone: "info" });
  // On record for 4G there is only ever a cell or frequency lock: its band lock is a net-mode setting
  for (const rat of untouched) notes.push(rat === "LTE" ? { key: "lock.untouched_lte", tone: "info" } : { key: "lock.untouched", params: { rat: NETWORK_NAMES.NR }, tone: "info" });
  return [...notes, ...losses.map(lossNote)];
}

/**
 * The same as text, one line each, for a confirmation on the router in use. Empty on a router that is
 * not the verified one: its locks are written another way (`src/lock-scope.ts` knows only this one).
 */
export function lockScopeText(
  write: LockWrite,
  state: { scheduler: SchedulerStatusSnapshot | null; telemetry: Pick<GlobalTelemetrySnapshot, "bandConfig"> | null; lockState: PersistedLockState | null },
  t: (key: MessageKey, params?: Record<string, string | number>) => string
): string[] {
  const device = state.scheduler?.device;
  if (device?.writes !== "allowed" || (device.family ?? "huawei") !== "huawei") return [];
  return lockScopeNotes(write, state.telemetry?.bandConfig ?? null, state.lockState).map(({ key, params }) => t(key, params));
}
