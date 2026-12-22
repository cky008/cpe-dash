import { type ApnView, type CellularSettingsSnapshot, type DataLimitSetting, type FiveGMode, type NetworkMode, type OperatorChoice, type OperatorSelection, type SimSlotRef, isApnName, pinAttemptAllowed, sameSimSlot } from "../../../src/cellular.ts";
import type { ReadbackOutcome } from "../../../src/device-states.ts";
import { type DriverFamily } from "../../../src/router-family.ts";
import { CELLULAR_WRITE_FEATURES, type CellularWriteFeature } from "../../../src/features.ts";
import type { RouterStatusSnapshot } from "../../../src/router-status.ts";
import { SETTING_WRITE_SHOWN_MS, type SettingWrite } from "../../../src/write-effect.ts";

/**
 * What the control drawer shows of the cellular settings (no DOM): which settings this router has,
 * what a PIN dialog may offer, and the checks on what was typed. The daemon checks every request
 * again; these only keep a request that cannot work from being sent.
 */

/** The cellular settings open on this router, in the order the drawer shows them. */
export function cellularOpen(open: ReadonlyArray<string>): CellularWriteFeature[] {
  return CELLULAR_WRITE_FEATURES.filter((feature) => open.includes(feature));
}

/** The dictionary key of a network mode's name. */
export const MODE_KEYS = {
  auto: "mode_auto",
  nr_sa: "mode_nr_sa",
  nr_nsa: "mode_nr_nsa",
  nr_lte: "mode_nr_lte",
  lte: "mode_lte",
  lte_tdd: "mode_lte_tdd",
  lte_fdd: "mode_lte_fdd",
  lte_wcdma: "mode_lte_wcdma",
  wcdma: "mode_wcdma",
  gsm: "mode_gsm",
} as const satisfies Record<NetworkMode, string>;

/** The name key of each 5G mode. */
export const FIVE_G_KEYS = { sa: "fiveg_sa", nsa: "fiveg_nsa", sa_nsa: "fiveg_sa_nsa" } as const satisfies Record<FiveGMode, string>;

/**
 * The modes to choose from: the router's own list, with the one in use first in line where it names it;
 * and the 5G modes, on a router that keeps that setting apart (`null`: none).
 */
export function modeChoices(cellular: CellularSettingsSnapshot | null): {
  current: NetworkMode | null;
  options: NetworkMode[];
  fiveG: { current: FiveGMode | null; kept: FiveGMode | null; options: FiveGMode[] } | null;
} {
  const mode = cellular?.networkMode ?? null;
  const five = mode?.fiveGMode;
  const fiveG = five && five.options.length > 0 ? { current: five.current, kept: five.kept ?? null, options: [...five.options] } : null;
  return { current: mode?.current ?? null, options: mode ? [...mode.options] : [], fiveG };
}

/** One report of a switch: from a poll, from a settings read, or the daemon's answer to a write. */
export interface SwitchReading {
  value: boolean | null | undefined;
  /** When the router was read, on the daemon's clock. */
  atMs: number;
}

/** The roaming switch in the settings read: as old as its own last read, where a write has read it again since, else as the rest. */
export function roamingReading(cellular: CellularSettingsSnapshot | null): SwitchReading | null {
  return cellular && { value: cellular.dataRoaming, atMs: cellular.readAtMs?.dataRoaming ?? cellular.capturedAtMs };
}

/**
 * How a switch stands: the newest report that says anything (of two as old as each other, the one
 * named first). `null`: nothing reported it, which is not the same as off.
 */
export function newestSwitch(...readings: ReadonlyArray<SwitchReading | null>): boolean | null {
  let newest: { value: boolean; atMs: number } | null = null;
  for (const reading of readings) {
    if (!reading || typeof reading.value !== "boolean") continue;
    if (newest === null || reading.atMs > newest.atMs) newest = { value: reading.value, atMs: reading.atMs };
  }
  return newest?.value ?? null;
}

/**
 * What is known of a write the router took: `checked` (it reads back as asked), `differs` (it reads
 * back as something else) or `unread` (nothing read since says). Only `checked` may be shown as done.
 */
export type WriteVerdict = "checked" | "differs" | "unread";

export const VERDICT_KEYS = { checked: "done_checked", differs: "done_differs", unread: "done_unread" } as const satisfies Record<WriteVerdict, string>;

/** A switch write as the console follows it, until the router reports the switch again. */
export interface SwitchWrite {
  requested: boolean;
  /** What was read after the router took it (`null`: nothing yet). */
  observed: boolean | null;
  /** Only a reading later than this says how the write went (the daemon's clock). */
  atMs: number;
}

/** The record a roaming write is answered with. Its value counts only where it was read. */
export function roamingWrite(write: SettingWrite<"dataRoaming">): SwitchWrite {
  return { requested: write.requested === true, observed: typeof write.observed === "boolean" ? write.observed : null, atMs: write.observedAtMs ?? write.acceptedAtMs };
}

/**
 * How a switch stands and what its row adds. After a write, the readings from before it say nothing:
 * with none since, the switch is neither on nor off and waits to be checked. `differs` is said for as
 * long as a setting's write record is shown, and never once the value asked for was read.
 */
export function switchView(written: SwitchWrite | null, ...readings: ReadonlyArray<SwitchReading | null>): { on: boolean | null; verdict: WriteVerdict | null } {
  if (!written) return { on: newestSwitch(...readings), verdict: null };
  const since = readings.filter((reading): reading is SwitchReading & { value: boolean } => reading !== null && typeof reading.value === "boolean" && reading.atMs > written.atMs);
  const on = newestSwitch(...since) ?? written.observed;
  if (on === null) return { on, verdict: "unread" };
  if (on === written.requested) return { on, verdict: "checked" };
  const readAtMs = Math.max(written.atMs, ...since.map((reading) => reading.atMs));
  return { on, verdict: written.observed === written.requested || readAtMs - written.atMs > SETTING_WRITE_SHOWN_MS ? null : "differs" };
}

function readbackVerdict(readback: ReadbackOutcome): WriteVerdict {
  return readback === "match" ? "checked" : readback === "mismatch" ? "differs" : "unread";
}

/** A network mode write: the settings read after it decide where they name the mode, else what its own session read. */
export function modeVerdict(asked: { mode: NetworkMode; fiveGMode?: FiveGMode | undefined }, readback: ReadbackOutcome, after: CellularSettingsSnapshot | null): WriteVerdict {
  const now = after?.networkMode;
  if (!now?.current) return readbackVerdict(readback);
  if (now.current !== asked.mode) return "differs";
  if (asked.fiveGMode === undefined) return "checked";
  const fiveG = now.fiveGMode?.current;
  return fiveG ? (fiveG === asked.fiveGMode ? "checked" : "differs") : readbackVerdict(readback);
}

/** An operator write. Another network code than the one asked for may be the one the modem is still leaving: it settles nothing, whatever was read before it. */
export function operatorVerdict(asked: OperatorSelection, readback: ReadbackOutcome, after: CellularSettingsSnapshot | null): WriteVerdict {
  const now = after?.operator;
  if (!now?.selection) return readbackVerdict(readback);
  if (now.selection !== asked.mode) return "differs";
  if (asked.mode === "auto" || now.plmn === asked.plmn) return "checked";
  return now.plmn === null ? readbackVerdict(readback) : "unread";
}

/** An access point write: judged by the settings read after it. A name is compared as networks do, whatever its case. */
export function apnVerdict(asked: { mode: "auto" } | { mode: "manual"; apn: string }, after: CellularSettingsSnapshot | null): WriteVerdict {
  const now = after?.apn;
  if (!now?.mode) return "unread";
  if (now.mode !== asked.mode) return "differs";
  if (asked.mode === "auto") return "checked";
  return now.apn === null ? "unread" : now.apn.toLowerCase() === asked.apn.toLowerCase() ? "checked" : "differs";
}

/** A data limit write: judged by the settings read after it, by every part that was sent and is reported. */
export function limitVerdict(asked: DataLimitSetting, after: CellularSettingsSnapshot | null): WriteVerdict {
  const now = after?.dataLimit;
  if (!now || now.enabled === null) return "unread";
  if (now.enabled !== asked.enabled) return "differs";
  if (!asked.enabled) return "checked";
  if (now.bytes === null) return "unread";
  return (asked.bytes === null || now.bytes === asked.bytes) && (asked.alertPercent === null || now.alertPercent === null || now.alertPercent === asked.alertPercent) ? "checked" : "differs";
}

/**
 * The settings after a write whose own session read the new value back, where the read of all the
 * settings after it did not come: the mode is known, or that the operator is chosen by hand or not (a
 * router can confirm that without naming the operator, so none is filled in). The rest is as before.
 */
export function keepReadBack(cellular: CellularSettingsSnapshot | null, asked: { mode: NetworkMode } | { operator: OperatorSelection }): CellularSettingsSnapshot | null {
  if (!cellular) return null;
  if ("operator" in asked) return { ...cellular, operator: { selection: asked.operator.mode, plmn: null } };
  const forgotten = forgetWritten(cellular, "networkMode");
  return forgotten?.networkMode ? { ...forgotten, networkMode: { ...forgotten.networkMode, current: asked.mode } } : forgotten;
}

/**
 * The settings after a write whose read-back did not come: the part that was written is no longer
 * known, so the value from before the write is not shown as the one in use. What the router offers stays.
 */
export function forgetWritten(cellular: CellularSettingsSnapshot | null, feature: CellularWriteFeature): CellularSettingsSnapshot | null {
  if (!cellular) return null;
  if (feature === "networkMode" && cellular.networkMode) {
    const { fiveGMode, options } = cellular.networkMode;
    return { ...cellular, networkMode: { current: null, options, ...(fiveGMode ? { fiveGMode: { current: null, options: fiveGMode.options } } : {}) } };
  }
  if (feature === "operatorSelect") return { ...cellular, operator: null };
  if (feature === "apn") return { ...cellular, apn: null };
  if (feature === "dataLimit") return { ...cellular, dataLimit: null };
  return cellular;
}

/**
 * What the access point row says is in use: the router's own choice, a named one, one set by hand
 * whose name was not read, or nothing where the router does not say (`null`).
 */
export function apnInUse(view: ApnView | null): { kind: "auto" } | { kind: "named"; apn: string } | { kind: "manual" } | null {
  if (!view) return null;
  if (view.mode === "auto") return { kind: "auto" };
  if (view.apn) return { kind: "named", apn: view.apn };
  return view.mode === "manual" ? { kind: "manual" } : null;
}

/** The slots to switch between, with the one in use marked (the poll's status knows it sooner than the settings read). */
export function slotChoices(cellular: CellularSettingsSnapshot | null, status: RouterStatusSnapshot | null): Array<{ slot: SimSlotRef; current: boolean }> {
  const current = status?.sim?.slot ?? null;
  return (cellular?.simSlots ?? []).map((slot) => ({ slot, current: sameSimSlot(slot, current) }));
}

/**
 * What the drawer may offer for the SIM PIN. `enter`: the card waits for its PIN; `lock`: the card
 * is ready and its PIN lock can be switched. Neither is offered unless the router reports more than
 * one attempt left: FengSui never sends the last one.
 */
export type PinOffer = { kind: "enter" | "lock"; attemptsLeft: number; lockEnabled: boolean | null } | { kind: "none"; reason: "unknown" | "last_attempt" | "none_left" | "puk" | "no_card" };

export function pinOffer(status: RouterStatusSnapshot | null): PinOffer {
  const sim = status?.sim ?? null;
  if (!sim || sim.state === null || sim.state === "absent" || sim.state === "error") return { kind: "none", reason: "no_card" };
  if (sim.state === "puk_required") return { kind: "none", reason: "puk" };
  const attempt = pinAttemptAllowed(sim.pinAttemptsLeft);
  if (!attempt.allowed) return { kind: "none", reason: attempt.reason };
  return { kind: sim.state === "pin_required" ? "enter" : "lock", attemptsLeft: attempt.attemptsLeft, lockEnabled: sim.pinLockEnabled };
}

/** A PIN as a card takes it: 4 to 8 digits. */
export function isPin(text: string): boolean {
  return /^\d{4,8}$/.test(text);
}

const UNIT_BYTES = { MB: 1024 ** 2, GB: 1024 ** 3 } as const;
export type LimitUnit = keyof typeof UNIT_BYTES;

/** A typed data limit in bytes (`null`: not a size the router can keep: 1 MB to 100 TB, whole megabytes). */
export function limitBytes(amount: string, unit: LimitUnit): number | null {
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(amount.trim())) return null;
  const bytes = Math.round((Number(amount) * UNIT_BYTES[unit]) / UNIT_BYTES.MB) * UNIT_BYTES.MB;
  return bytes >= UNIT_BYTES.MB && bytes <= 100 * 1024 ** 4 ? bytes : null;
}

/** A size as the form shows it: whole gigabytes as GB, anything else in MB. */
export function limitFields(bytes: number | null): { amount: string; unit: LimitUnit } {
  if (bytes === null || bytes <= 0) return { amount: "", unit: "GB" };
  if (bytes % UNIT_BYTES.GB === 0) return { amount: String(bytes / UNIT_BYTES.GB), unit: "GB" };
  return { amount: String(Math.round(bytes / UNIT_BYTES.MB)), unit: "MB" };
}

/** A warning share as typed: a whole number from 1 to 100, or empty to keep the router's own. */
export function alertPercent(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  if (!/^\d{1,3}$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value >= 1 && value <= 100 ? value : undefined;
}

/** What an access point form may send (`null`: the name is not one). User name and password only with an authentication chosen. */
export function apnForm(fields: { apn: string; auth: "none" | "pap" | "chap"; username: string; password: string }): "ok" | "apn" | "credentials" {
  if (!isApnName(fields.apn.trim())) return "apn";
  if (!/^[A-Za-z0-9@._+:#*!/-]{0,64}$/.test(fields.username) || !/^[A-Za-z0-9@._+:#*!/-]{0,64}$/.test(fields.password)) return "credentials";
  if (fields.auth === "none" && (fields.username !== "" || fields.password !== "")) return "credentials";
  return "ok";
}

/** A USSD code as a network takes one: digits, `*` and `#`. */
export function isUssdCode(text: string): boolean {
  return /^[0-9*#]{1,40}$/.test(text);
}

/** A scan row as one line: the operator's name (its own text) or its code, the technology, and whether the SIM may use it. */
export function operatorLine(row: OperatorChoice): { name: string; detail: string; selectable: boolean } {
  return { name: row.name ?? row.plmn, detail: [row.name ? row.plmn : null, row.rat].filter((part): part is string => part !== null).join(" · "), selectable: row.state !== "forbidden" };
}

/** ZTE's routers keep access points as profiles, and FengSui writes one of its own there; the confirmation says so. */
export function apnUsesProfile(family: DriverFamily | null): boolean {
  return family === "zte-goform" || family === "zte-zwrt";
}

/** A module behind OpenWrt takes an access point's name and address type only: no fields for a user name or password there. */
export function apnTakesCredentials(family: DriverFamily | null): boolean {
  return family !== "openwrt";
}
