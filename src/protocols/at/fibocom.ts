import { splitAtCsv } from "./common.ts";
import type { NetworkMode } from "../../cellular.ts";
import { type CellLockState, type DriverCarrier, type DriverCell, type DriverNeighbour, type DriverNetworkMode, type DriverRat, emptyCell } from "../readings.ts";
import { arfcnOf, bandOf, channelBandwidthOf, hexIntOf, identityOf, intOf, pciOf, plmnOf, rsrpOf, rsrqOf, sinrOf, temperatureOf } from "../values.ts";
import { lteBandInfo, nrBandInfo } from "../../rf-math.ts";

/**
 * Fibocom modules' own AT commands (FM650, FM350, FM160, FG370…): serving and neighbour cells, carriers,
 * network mode and band selection. Parsers only: how a command reaches the module is the driver's.
 */

/**
 * `AT+GTCELLLOCK` for one 5G cell by channel and PCI, in the written forms on record: the channel and the
 * PCI alone (`pair`: FM650 / FG650, and the FG370, whose manual says it takes no spacing or band), or with
 * the subcarrier spacing (`0` for 15 kHz, `1` for 30 kHz) and the band after them, the band as "50" followed by its number
 * (`coded-band`: n1 `501`, n78 `5078`, n258 `50258`; the FM160 / FG160 AT manual V1.3 §5.16, the FM190 / FG190 / FG131
 * manual V2.4 §9.1.14) or as the plain number (`plain-band`: `78`, MediaTek modules).
 */
export type FibocomNrCellForm = "pair" | "coded-band" | "plain-band";

/** `null`: a spacing with no code on record (anything but 15 and 30 kHz), which only `pair` can do without. */
export function fibocomNrCellLockCommand(form: FibocomNrCellForm, cell: { arfcn: number; pci: number; band: number; scsKhz: number | null }): string | null {
  const pair = `AT+GTCELLLOCK=1,1,0,${cell.arfcn},${cell.pci}`;
  if (form === "pair") return pair;
  const scs = cell.scsKhz === 15 ? 0 : cell.scsKhz === 30 ? 1 : null;
  return scs === null ? null : `${pair},${scs},${form === "coded-band" ? "50" : ""}${cell.band}`;
}

/** What `AT+GTCELLLOCK?` says, and the command that writes it back (`null`: several cells, more than one command holds). */
export interface FibocomCellLock {
  lteCell: CellLockState;
  nrCell: CellLockState;
  restore: string | null;
}

/**
 * `+GTCELLLOCK: 1,<RAT: 0 LTE, 1 NR>,<type: 0 PCI, 1 channel only>,<channel>[,<PCI>[,<scs>,<band>]]`, as the
 * lock writes it, or `+GTCELLLOCK: 0`. `null`: an answer that names no lock setting, which is not "unlocked".
 * The band is read in either notation: no plain NR band number is as high as the lowest coded one (`501`).
 */
export function parseFibocomCellLock(text: string): FibocomCellLock | null {
  const match = /\+GTCELLLOCK:\s*(1,\s*([01]),\s*([01]),\s*(\d+)(?:,\s*(\d+)(?:,\s*(\d+),\s*(\d+))?)?)/.exec(text);
  if (!match) {
    return /\+GTCELLLOCK:[ \t]*0[ \t]*(?:[\r\n]|$)/.test(text) ? { lteCell: { locked: false }, nrCell: { locked: false }, restore: "AT+GTCELLLOCK=0" } : null;
  }
  const rat: DriverRat = match[2] === "1" ? "NR" : "LTE";
  const cell: CellLockState = { locked: true, arfcn: intOf(match[4]), pci: match[3] === "0" && match[5] !== undefined ? pciOf(match[5], rat) : null, band: null };
  const code = match[7];
  if (rat === "NR" && code !== undefined) {
    cell.band = bandOf(/^50\d/.test(code) ? code.slice(2) : code);
    cell.scsKhz = match[6] === "0" ? 15 : match[6] === "1" ? 30 : null;
  }
  const restore = text.split("+GTCELLLOCK:").length === 2 ? `AT+GTCELLLOCK=${(match[1] ?? "").replace(/\s/g, "")}` : null;
  return rat === "NR" ? { lteCell: { locked: false }, nrCell: cell, restore } : { lteCell: cell, nrCell: { locked: false }, restore };
}

/** `AT+GTACT`'s RAT selection as the modes FengSui names (the two the command is documented for). */
export const FIBOCOM_RAT_OF_MODE: Readonly<Partial<Record<DriverNetworkMode, number>>> = { auto: 17, nr_sa: 14 };

export const FIBOCOM_MODE_OF_RAT: Readonly<Record<number, DriverNetworkMode>> = { 17: "auto", 14: "nr_sa" };

/**
 * The mode an `AT+GTACT?` RAT stands for. An FM350 takes its 4G and 5G bands under RAT 20 (3G + 4G + 5G) only,
 * so that is its automatic mode too; on the others RAT 20 stays a selection FengSui has no name for.
 */
export function fibocomModeOf(rat: number, model: string | null): DriverNetworkMode | null {
  return rat === 20 && isFm350(model) ? "auto" : (FIBOCOM_MODE_OF_RAT[rat] ?? null);
}

export const FIBOCOM_MODE_LIST: ReadonlyArray<NetworkMode> = ["auto", "nr_sa"];

/** The FM350 (MediaTek) answers several commands its own way: decimal channels, NR widths times five, its own temperature command. */
export function isFm350(model: string | null): boolean {
  return model !== null && /FM350/i.test(model);
}

export interface FibocomAct {
  rat: number;
  /** The preferences, `null` where the module leaves the field empty (5G only or 4G only): written back empty. */
  preferRat: number | null;
  preferBand: number | null;
  lte: number[] | "all";
  nr: number[] | "all";
}

/** The same answer as a write needs it. */
export interface FibocomActForm extends FibocomAct {
  /** The band codes as the module wrote them, so a group that is not changed goes back exactly as it was. */
  umtsCodes: string[];
  lteCodes: string[];
  nrCodes: string[];
}

/** The longest `AT+GTACT` answer read: every band of every group fits several times over. */
const MAX_ACT_CHARS = 2048;

/**
 * `+GTACT: <rat>,<prefer_rat>,<prefer_band>[,<band>…]`: LTE bands as 100 + band, NR bands as `50`
 * and the band number; a RAT with no band listed has every band. `null` when the answer is not one.
 */
export function parseFibocomActForm(raw: string): FibocomActForm | null {
  const line = /\+GTACT:([^\r\n]*)/.exec(raw.slice(0, MAX_ACT_CHARS))?.[1];
  if (line === undefined) return null;
  const [ratText, preferRatText, preferBandText, ...rest] = line.split(",").map((field) => field.trim());
  if (ratText === undefined || preferRatText === undefined || preferBandText === undefined) return null;
  if (!/^\d{1,3}$/.test(ratText) || !/^\d{0,4}$/.test(preferRatText) || !/^\d{0,4}$/.test(preferBandText)) return null;
  const umtsCodes: string[] = [];
  const lteCodes: string[] = [];
  const nrCodes: string[] = [];
  for (const code of rest) {
    if (!/^\d{0,5}$/.test(code)) break;
    const found = fibocomBandOf(code);
    if (found?.rat === "LTE") lteCodes.push(code);
    else if (found) nrCodes.push(code);
    // A 3G band is its plain number, 1 to 25
    else if (/^[1-9]\d?$/.test(code) && Number(code) <= 25) umtsCodes.push(code);
  }
  const bands = (codes: string[]): number[] | "all" => (codes.length === 0 ? "all" : codes.map((code) => fibocomBandOf(code)?.band ?? 0));
  const field = (text: string): number | null => (text === "" ? null : Number.parseInt(text, 10));
  return { rat: Number.parseInt(ratText, 10), preferRat: field(preferRatText), preferBand: field(preferBandText), lte: bands(lteCodes), nr: bands(nrCodes), umtsCodes, lteCodes, nrCodes };
}

/** The settings of an `AT+GTACT?` answer, for showing and comparing. */
export function parseFibocomAct(raw: string): FibocomAct | null {
  const form = parseFibocomActForm(raw);
  return form && { rat: form.rat, preferRat: form.preferRat, preferBand: form.preferBand, lte: form.lte, nr: form.nr };
}

/** A band as `AT+GTACT` writes it: 100 + band for LTE, `50` and the band number for NR (`501`, `5078`, `50258`). */
export function fibocomBandCode(rat: DriverRat, band: number): string {
  return rat === "LTE" ? String(100 + band) : `50${band}`;
}

/** The `AT+GTACT` write: an empty preference stays empty, and empty fields nothing follows are left off. */
export function fibocomActCommand(rat: number, act: Pick<FibocomAct, "preferRat" | "preferBand">, codes: ReadonlyArray<string>): string {
  const fields = [String(rat), act.preferRat === null ? "" : String(act.preferRat), act.preferBand === null ? "" : String(act.preferBand), ...codes];
  while (fields.at(-1) === "") fields.pop();
  return `AT+GTACT=${fields.join(",")}`;
}

/** The band codes a module says it supports, per group, and the RAT selections it takes. */
export interface FibocomSupported {
  rats: number[];
  umts: string[];
  lte: string[];
  nr: string[];
}

/**
 * `AT+GTACT=?`: nine lists in brackets, in the manuals' order: RATs, first and second preference, GSM,
 * UMTS, LTE, CDMA, EVDO and NR bands. `null` unless all nine are there and the 4G and 5G lists hold
 * 4G and 5G codes only: the lists are written back, so a layout that differs is not taken for this one.
 */
export function parseFibocomSupported(raw: string): FibocomSupported | null {
  const start = raw.indexOf("+GTACT:");
  if (start < 0) return null;
  const text = raw.slice(start + 7, start + 7 + MAX_ACT_CHARS);
  const groups = [...text.matchAll(/\(([^()]*)\)/g)].map((match) => (match[1] ?? "").split(",").map((code) => code.trim()).filter((code) => code !== ""));
  if (groups.length !== 9 || groups.some((codes) => codes.some((code) => !/^\d{1,5}$/.test(code)))) return null;
  const [rats = [], , , , umts = [], lte = [], , , nr = []] = groups;
  if (lte.some((code) => fibocomBandOf(code)?.rat !== "LTE") || nr.some((code) => fibocomBandOf(code)?.rat !== "NR")) return null;
  return { rats: rats.map(Number), umts, lte, nr };
}

/**
 * The `AT+GTACT` write that opens every band, from the module's own lists. An FM350 takes its bands
 * with the 3G list first and RAT 20 (it refuses them under 17); the others take RAT 17 (4G + 5G) with
 * the preferences empty, which names no 3G preference in a mode without 3G. `null`: neither fits these lists.
 */
export function fibocomOpenCommand(model: string | null, act: FibocomAct | null, supported: FibocomSupported): string | null {
  const { rats, umts, lte, nr } = supported;
  if (lte.length === 0 || nr.length === 0) return null;
  if (isFm350(model) || act?.rat === 20) {
    return rats.includes(20) && umts.length > 0 ? fibocomActCommand(20, { preferRat: 6, preferBand: 3 }, [...umts, ...lte, ...nr]) : null;
  }
  return rats.includes(17) ? fibocomActCommand(17, { preferRat: null, preferBand: null }, [...lte, ...nr]) : null;
}

/** LTE channel bandwidths in resource blocks, as Fibocom's carrier list writes them, and their width in MHz. */
export const LTE_RB_MHZ: Readonly<Record<string, number>> = { "6": 1.4, "15": 3, "25": 5, "50": 10, "75": 15, "100": 20 };

/**
 * A Fibocom band code: `100 + band` for LTE, `50` and the band number for NR (`501`, `5078`, `50258`).
 * `500 + band` (`578`) is read too, in case a firmware writes it: no code of the first kind looks like it.
 */
export function fibocomBandOf(code: string | undefined): { rat: DriverRat; band: number } | null {
  if (code === undefined || !/^\d{3,5}$/.test(code)) return null;
  const n = Number.parseInt(code, 10);
  if (n > 100 && n < 200) return { rat: "LTE", band: n - 100 };
  const band = /^50\d{1,3}$/.test(code) ? Number.parseInt(code.slice(2), 10) : code.length === 3 ? n - 500 : 0;
  return bandOf(band) !== null && (code.startsWith("50") || nrBandInfo(band) !== undefined) ? { rat: "NR", band } : null;
}

/**
 * The secondary carriers of `AT+GTCAINFO?`: one `SCC <n>:` line each (`LTE SCC1:` / `NR SCC1:` on some
 * modules), `state, ul_cfg, band, pci, earfcn, dl_bw, ul_bw, dl_mimo, ul_mimo, dl_mod, ul_mod, rsrp` (an NR
 * line may have no `ul_mod`), and only those whose state is `2` (activated). The `PCC:` line is the serving
 * cell `AT+GTCCINFO?` already gave. An LTE carrier's bandwidth is in resource blocks; an NR carrier's is coded differently from one firmware to the
 * next, so it is left out. The RSRP is in dBm (FM350) or an index (the Qualcomm modules): a real RSRP is
 * never positive, so the sign tells them apart.
 */
export function parseFibocomCaInfo(text: string): DriverCarrier[] {
  const carriers: DriverCarrier[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const colon = line.slice(0, 24).indexOf(":");
    if (colon < 0 || !/^(?:(?:LTE|NR) )?SCC ?\d{1,2}$/i.test(line.slice(0, colon).trim())) continue;
    const fields = line.slice(colon + 1).split(",").map((field) => field.trim());
    if (fields.length < 7 || fields[0] !== "2") continue;
    const band = fibocomBandOf(fields[2]);
    if (!band) continue;
    carriers.push({
      rat: band.rat,
      band: band.band,
      arfcn: arfcnOf(fields[4], band.rat),
      pci: pciOf(fields[3], band.rat),
      bandwidthMhz: band.rat === "LTE" ? (LTE_RB_MHZ[fields[5] ?? ""] ?? null) : null,
      rsrpDbm: fields.length >= (band.rat === "NR" ? 11 : 12) ? carrierRsrpOf(fields.at(-1), band.rat) : null,
      rsrqDb: null,
      rssiDbm: null,
      sinrDb: null,
    });
  }
  return carriers;
}

/** An RSRP that is dBm when negative and the index of the 3GPP reporting range otherwise. */
function carrierRsrpOf(value: string | undefined, rat: DriverRat): number | null {
  const n = intOf(value);
  return n === null || n < 0 ? rsrpOf(value) : indexedRsrp(n, rat);
}

/** RSRP from its index: LTE 0–97 from −140 dBm, NR 0–127 from −156 dBm (`255`: not known). */
function indexedRsrp(index: number | null, rat: DriverRat): number | null {
  if (index === null || index < 0 || index > (rat === "NR" ? 127 : 97)) return null;
  return rsrpOf(index - (rat === "NR" ? 156 : 140));
}

/** RSRQ from its index: half-dB steps, LTE 0–34 from −20 dB, NR 0–127 from −43.5 dB. */
function indexedRsrq(index: number | null, rat: DriverRat): number | null {
  if (index === null || index < 0 || index > (rat === "NR" ? 127 : 34)) return null;
  return rsrqOf(index / 2 - (rat === "NR" ? 43.5 : 20));
}

/**
 * The signal-to-noise field: NR an index in half-dB steps from −23 dB, LTE half-dB steps around 0 (−100 to
 * 100). An FM350 has the same scales in its manual and plain dB in its captures: a value only one of the two
 * can hold (dB run from −23 to 40) is read by that one, and any other is left out.
 */
function indexedSinr(index: number | null, rat: DriverRat, model: string | null): number | null {
  if (index === null) return null;
  const asIndex = rat === "NR" ? (index < 0 || index > 127 ? null : sinrOf(index / 2 - 23)) : index < -100 || index > 100 ? null : sinrOf(index / 2);
  if (!isFm350(model)) return asIndex;
  const asDb = sinrOf(index);
  return asIndex !== null && asDb !== null ? null : (asIndex ?? asDb);
}

/** The bandwidth field: resource blocks on LTE; MHz on NR, five times that on an FM350 (`0` there: not known). */
function ccBandwidth(value: string | undefined, rat: DriverRat, model: string | null): number | null {
  if (rat === "LTE") return LTE_RB_MHZ[value ?? ""] ?? null;
  const n = intOf(value);
  if (n === null) return null;
  if (isFm350(model)) return channelBandwidthOf(n / 5, "NR");
  return n === 0 ? 5 : channelBandwidthOf(n, "NR");
}

/**
 * How this answer writes channels and PCIs. Qualcomm modules write hexadecimal, the FM350 decimal, and most
 * decimal channels are valid hexadecimal too, so the band next to the serving cell's channel decides: the
 * reading that lies in it. Undecided (no band, or both fit), it is what the model is known for.
 */
function ccRadix(lines: ReadonlyArray<ReadonlyArray<string>>, model: string | null): 10 | 16 {
  const votes = new Set<10 | 16>();
  for (const fields of lines) {
    const band = fibocomBandOf(fields[8]);
    if (fields[0] !== "1" || !band) continue;
    const range = band.rat === "LTE" ? lteBandInfo(band.band)?.dlEarfcn : nrBandInfo(band.band)?.dlArfcn;
    const fits = (n: number | null): boolean => !!range && n !== null && n >= range[0] && n <= range[1];
    const [decimal, hex] = [fits(intOf(fields[6])), fits(hexIntOf(fields[6]))];
    if (decimal !== hex) votes.add(decimal ? 10 : 16);
  }
  const [vote] = votes;
  if (votes.size === 1 && vote !== undefined) return vote;
  return isFm350(model) && !lines.some((fields) => /[a-f]/i.test(`${fields[6]}${fields[7]}`)) ? 10 : 16;
}

export interface FibocomCcInfoParsed {
  mode: "SA" | "NSA" | "LTE" | "NONE";
  plmn: string | null;
  lte: DriverCell | null;
  nr: DriverCell | null;
  neighbours: DriverNeighbour[];
}

/**
 * `AT+GTCCINFO?`, one line per cell: `1` serving or `2` neighbour, the RAT (`4` LTE, `9` NR), MCC, MNC, TAC,
 * cell ID, channel, PCI; then a serving cell's band, bandwidth, signal-to-noise, reception level, RSRP and
 * RSRQ, an LTE neighbour's bandwidth, level, RSRP and RSRQ, or an NR neighbour's signal-to-noise and the same
 * three. TAC and cell ID are hexadecimal everywhere. The readings are indexes, not dBm.
 */
export function parseFibocomCcInfo(text: string, model: string | null = null): FibocomCcInfoParsed {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("+GTCCINFO:") || /^[12],\d+,/.test(l))
    .map((l) => splitAtCsv(l.startsWith("+GTCCINFO:") ? l.slice(10).trim() : l))
    .filter((fields) => fields.length >= 8);
  const radix = ccRadix(lines, model);
  let lte: DriverCell | null = null;
  let nr: DriverCell | null = null;
  const neighbours: DriverNeighbour[] = [];
  let plmn: string | null = null;

  for (const fields of lines) {
    const isServing = fields[0] === "1";
    const rat: DriverRat = fields[1] === "9" ? "NR" : "LTE";
    if (isServing && plmn === null) plmn = plmnOf(fields[2] ?? "", fields[3] ?? "");
    const arfcn = arfcnOf(radix === 16 ? hexIntOf(fields[6]) : fields[6], rat);
    const pci = pciOf(fields[7], rat, radix);
    // A 3G line has other columns: no signal is read from it
    const known = fields[1] === "4" || fields[1] === "9";
    const at = isServing ? 12 : 10;
    const rsrpDbm = known ? indexedRsrp(intOf(fields[at]), rat) : null;
    const rsrqDb = known ? indexedRsrq(intOf(fields[at + 1]), rat) : null;
    const noise = isServing ? fields[10] : rat === "NR" ? fields[8] : undefined;
    const sinrDb = known ? indexedSinr(intOf(noise), rat, model) : null;

    if (!isServing) {
      neighbours.push({ rat, arfcn, pci, band: null, rsrpDbm, rsrqDb, rssiDbm: null, sinrDb });
      continue;
    }
    const band = known ? fibocomBandOf(fields[8]) : null;
    const cell: DriverCell = {
      ...emptyCell(),
      cellId: identityOf(fields[5], 16),
      tac: identityOf(fields[4], 16),
      arfcn,
      pci,
      band: band?.rat === rat ? band.band : null,
      bandwidthMhz: known ? ccBandwidth(fields[9], rat, model) : null,
      rsrpDbm,
      rsrqDb,
      sinrDb,
    };
    if (rat === "NR") nr = cell;
    else lte = cell;
  }

  let mode: "SA" | "NSA" | "LTE" | "NONE" = "NONE";
  if (lte && nr) mode = "NSA";
  else if (nr) mode = "SA";
  else if (lte) mode = "LTE";

  return { mode, plmn, lte, nr, neighbours };
}

/** The module's temperature in `AT+MTSM=1`'s answer line, never a number of the command echoed before it. */
export function parseFibocomTemp(text: string): number | null {
  return temperatureOf(/\+MTSM:[ \t]*(-?\d{1,4}(?:\.\d{1,4})?)/.exec(text)?.[1]);
}

/** The FM350's command for one sensor: the hottest of its processor (`1`, `soc_max` in its manual). */
export const FM350_TEMPERATURE = "AT+GTSENRDTEMP=1";

/** Its answer: `+GTSENRDTEMP: <sensor>,<thousandths of a °C>`. */
export function parseFm350Temp(text: string): number | null {
  const raw = /\+GTSENRDTEMP:[ \t]*1[ \t]*,[ \t]*(-?\d{1,7})(?!\d)/.exec(text)?.[1];
  return raw === undefined ? null : temperatureOf(Number.parseInt(raw, 10) / 1000);
}
