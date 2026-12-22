import { CpeControlValidationError } from "../control-error.ts";
import { intOf } from "../protocols/values.ts";
import { LTE_BANDS, NR_BANDS, lteBandInfo, nrBandInfo } from "../rf-math.ts";
import type { DriverBandLockTarget, DriverCellLockTarget } from "./types.ts";
import type { DriverBandForm, DriverRat, SubcarrierSpacingKhz } from "../protocols/readings.ts";
import { hexToBands, isMaskBand, maskOfBands, maskToHex } from "../band-mask.ts";

/**
 * Band lists in the formats the router families use: a 1-indexed bit mask (read with
 * `band-mask.ts`; written here, refusing what is not a band) or a list (`"1,3,8"`, `"B1,B3"`, `"N41:N78"`).
 * Plus the checks a driver write runs before anything is sent: every band, channel and cell must
 * exist in the 3GPP tables (`src/rf-math.ts`).
 */

/** The mask of `bands`, refusing anything that is not a band (`400 VALIDATION_ERROR`). */
export function bandsToMask(bands: ReadonlyArray<number>): bigint {
  const invalid = bands.find((band) => !isMaskBand(band));
  if (invalid !== undefined) throw new CpeControlValidationError(`Invalid band ${invalid}`);
  return maskOfBands(bands) ?? 0n;
}

/** The mask as hexadecimal: no leading zeros, `""` for no band unless `zero` says otherwise. */
export function bandsToHex(bands: ReadonlyArray<number>, opts: { prefix?: "0x" | ""; upper?: boolean; zero?: string } = {}): string {
  return maskToHex(bandsToMask(bands), opts);
}

/** A list of bands with or without `B` / `N` prefixes, split on `,` `:` `;` or spaces; `null` when an item is not a band. */
export function listToBands(value: string | null): number[] | null {
  if (value === null) return null;
  const items = value.slice(0, 4096).split(/[,:;\s]+/).filter((item) => item !== "");
  const out = new Set<number>();
  for (const item of items) {
    const match = /^[BbNn]?(\d{1,3})$/.exec(item);
    const band = match?.[1] ? Number.parseInt(match[1], 10) : Number.NaN;
    if (!isMaskBand(band)) return null;
    out.add(band);
  }
  return [...out].sort((a, b) => a - b);
}

/** A band setting a router writes either way: `0x…` is a mask, anything else a list. */
export function maskOrListToBands(text: string): number[] | null {
  return /^0x/i.test(text) ? hexToBands(text) : listToBands(text);
}

/**
 * A band lock as a router reads it back, the rule every family shares: no band, or every band of
 * `all` (the family's own every-band list), is no lock at all; `null` stays unreadable.
 */
export function bandLockOf(bands: number[] | null, all: ReadonlyArray<number> = []): number[] | "all" | null {
  if (bands === null) return null;
  if (bands.length === 0 || (all.length > 0 && all.every((band) => bands.includes(band)))) return "all";
  return bands;
}

export function bandsToList(bands: ReadonlyArray<number>, separator: string, prefix = ""): string {
  return [...bands].sort((a, b) => a - b).map((band) => `${prefix}${band}`).join(separator);
}

/** Every LTE band of the 3GPP table, and every NR band (FR1 and FR2). */
/**
 * The LTE band behind the number a modem's own software names it by, which the pages of some routers
 * (D-Link's DWR series, TP-Link's MR series) hand through as it is: 120 to 133 are bands 1 to 14, the
 * rest follow in the order the bands were added.
 */
const LTE_BAND_INDEX: Readonly<Record<number, number>> = { 134: 17, 135: 33, 136: 34, 137: 35, 138: 36, 139: 37, 140: 38, 141: 39, 142: 40, 143: 18, 144: 19, 145: 20, 146: 21, 147: 24, 148: 25, 149: 41, 150: 42, 151: 43, 152: 23, 153: 26, 154: 32, 158: 28, 159: 29, 160: 30 };

/** `null`: not a number such a page lists for an LTE band (the numbers below 120 are 2G and 3G bands). */
export function lteBandOfIndex(index: number): number | null {
  if (!Number.isInteger(index)) return null;
  if (index >= 120 && index <= 133) return index - 119;
  return LTE_BAND_INDEX[index] ?? null;
}

export const ALL_LTE_BANDS: ReadonlyArray<number> = LTE_BANDS.map((b) => b.band);
export const ALL_NR_BANDS: ReadonlyArray<number> = NR_BANDS.map((b) => b.band);

/**
 * Bands a driver band lock may send for `rat`: each one known to 3GPP and, when the router named
 * the bands it supports, one of those (a band it cannot use would leave the modem without signal).
 */
export function checkLockBands(rat: DriverRat, bands: ReadonlyArray<number>, supported: ReadonlyArray<number> | null): number[] {
  if (bands.length === 0) throw new CpeControlValidationError(`Choose at least one ${rat} band`);
  const known = rat === "LTE" ? ALL_LTE_BANDS : ALL_NR_BANDS;
  const out = new Set<number>();
  for (const band of bands) {
    if (!Number.isInteger(band) || !known.includes(band)) throw new CpeControlValidationError(`${rat} band ${band} is not a 3GPP band`);
    if (supported && supported.length > 0 && !supported.includes(band)) {
      throw new CpeControlValidationError(`${rat} band ${band} is not one this router supports (${supported.join(", ")})`);
    }
    out.add(band);
  }
  return [...out].sort((a, b) => a - b);
}

// A known subset cannot stand in for every band. A later complete
// reading may add options to an incomplete first observation.
export function coversBandForm(current: DriverBandForm | undefined, previous: DriverBandForm | undefined): boolean {
  if (!previous) return true;
  return !!current && (["lte", "nrSa", "nrNsa"] as const).every(group =>
    Array.isArray(previous[group]) && previous[group].every(band => current[group].includes(band)));
}

export function sameBandForm(a: DriverBandForm | undefined, b: DriverBandForm | undefined): boolean {
  return coversBandForm(a, b) && coversBandForm(b, a);
}

/** A single user selection applies to every offered use of the requested
 * bands. A restore already carries each side separately, including none. */
export function groupedBands(target: DriverBandLockTarget, sa: number[] | null, nsa?: number[] | null): DriverBandLockTarget {
  const wanted = target.nr;
  if (target.nrNsa !== undefined || wanted === null || !sa || !nsa) return target;
  const project = (offered: number[]) => wanted === "all" || !offered.length ? "all" : offered.filter(band => wanted.includes(band));
  return { ...target, nr: project(sa), nrNsa: project(nsa) };
}

/** A spacing reported in kHz. A missing or malformed field must not select the default. */
export function spacingOf(raw: unknown): SubcarrierSpacingKhz | null {
  const value = intOf(raw);
  return isSubcarrierSpacing(value) ? value : null;
}

const SPACINGS: ReadonlyArray<SubcarrierSpacingKhz> = [15, 30, 60, 120, 240];

export function isSubcarrierSpacing(value: unknown): value is SubcarrierSpacingKhz {
  return typeof value === "number" && (SPACINGS as ReadonlyArray<number>).includes(value);
}

/**
 * The spacing an NR cell lock sends when the caller gave none: 15 kHz on FDD bands, 30 kHz on TDD
 * bands below 6 GHz (the SSB spacing those deployments use), 120 kHz in FR2.
 */
export function defaultSpacing(band: number): SubcarrierSpacingKhz {
  const info = nrBandInfo(band);
  if (info?.range === "FR2") return 120;
  return info?.duplex === "TDD" ? 30 : 15;
}

/** A cell lock a driver may send: band, channel in that band's downlink range, PCI, spacing. */
export function checkCellLock(target: DriverCellLockTarget): DriverCellLockTarget {
  const { rat, band, arfcn, pci } = target;
  const range = rat === "LTE" ? lteBandInfo(band)?.dlEarfcn : nrBandInfo(band)?.dlArfcn;
  if (!Number.isInteger(band) || !range) throw new CpeControlValidationError(`${rat} band ${band} is not a 3GPP band`);
  if (!Number.isInteger(arfcn) || arfcn < range[0] || arfcn > range[1]) {
    throw new CpeControlValidationError(`Channel ${arfcn} is outside ${rat === "LTE" ? "B" : "n"}${band} (${range[0]}–${range[1]})`);
  }
  const maxPci = rat === "LTE" ? 503 : 1007;
  if (!Number.isInteger(pci) || pci < 0 || pci > maxPci) throw new CpeControlValidationError(`PCI ${pci} is outside 0–${maxPci}`);
  if (rat === "LTE") return { rat, band, arfcn, pci, scsKhz: null };
  const scsKhz = target.scsKhz ?? defaultSpacing(band);
  if (!isSubcarrierSpacing(scsKhz)) throw new CpeControlValidationError(`Subcarrier spacing ${String(target.scsKhz)} kHz is not one of 15, 30, 60, 120, 240`);
  return { rat, band, arfcn, pci, scsKhz };
}
