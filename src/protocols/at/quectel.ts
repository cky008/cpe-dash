import { splitAtCsv } from "./common.ts";
import type { NetworkMode } from "../../cellular.ts";
import type { TemperatureSensor } from "../../router-status.ts";
import { type CellLockState, type DriverCarrier, type DriverCell, type DriverNeighbour, type DriverNetworkMode, type DriverRat, type DriverTraffic, type ServingMode, emptyCell } from "../readings.ts";
import {
  arfcnOf,
  bandOf,
  channelBandwidthOf,
  identityOf,
  intOf,
  numberOf,
  pciOf,
  plmnOf,
  rsrpOf,
  rsrqOf,
  rssiOf,
  sinrOf,
  smallIntOf,
  temperatureOf,
  txPowerOf,
} from "../values.ts";
import { hexToBands, isAllBands64 } from "../../band-mask.ts";

/**
 * Quectel modules' own AT commands (RM500, RM520, RG500, RG520, RM551…): serving cell, carriers,
 * neighbours, per-antenna readings, temperatures, data counters, network mode. Parsers only: how a
 * command reaches the module is the router's (its driver's) business.
 */

/** Quectel LTE DL/UL bandwidth code table (code -> MHz). */
export const QUECTEL_LTE_BANDWIDTH_MHZ: Readonly<Record<number, number>> = {
  0: 1.4,
  1: 3,
  2: 5,
  3: 10,
  4: 15,
  5: 20,
};

/**
 * Quectel 5G NR DL bandwidth code table (code -> MHz), as the manuals print it since 2021 (RM5xxQ V1.2, RM520N,
 * RM551E). An RM5xxQ on firmware older than that counts from an earlier table (9 = 80 … 11 = 100), and no record
 * names the firmware that changed: its 80 to 100 MHz then read one step low.
 */
export const QUECTEL_NR_BANDWIDTH_MHZ: Readonly<Record<number, number>> = {
  0: 5,
  1: 10,
  2: 15,
  3: 20,
  4: 25,
  5: 30,
  6: 40,
  7: 50,
  8: 60,
  9: 70,
  10: 80,
  11: 90,
  12: 100,
  13: 200,
  14: 400,
  15: 35,
  16: 45,
};

/** The first millimetre-wave band: no band below it is wider than 100 MHz. */
const FIRST_FR2_BAND = 257;

/** An NR bandwidth field in MHz: a code of the table, or on a UNISOC module the width itself. */
function nrBandwidthOf(value: unknown, band: number | null, line: QuectelLine): number | null {
  const code = intOf(value);
  const mhz = code === null ? null : line === "unisoc" ? channelBandwidthOf(code, "NR") : (QUECTEL_NR_BANDWIDTH_MHZ[code] ?? null);
  return mhz !== null && mhz > 100 && band !== null && band < FIRST_FR2_BAND ? null : mhz;
}

/** Quectel QCAINFO LTE Resource Block count table (RB -> MHz). */
export const QUECTEL_RB_TO_MHZ: Readonly<Record<number, number>> = {
  6: 1.4,
  15: 3,
  25: 5,
  50: 10,
  75: 15,
  100: 20,
};

/**
 * Convert Quectel LTE SINR raw index $X \in [0, 30]$ to true dB:
 * $\text{SINR}_{\text{dB}} = 2 \times X - 20$. Direct values outside 0..30 (or negative) stay untouched.
 */
export function quectelLteSinr(rawVal: unknown): number | null {
  const n = intOf(rawVal);
  if (n === null) return null;
  if (n >= 0 && n <= 30) return 2 * n - 20;
  return sinrOf(n);
}

/**
 * The Quectel lines whose settings differ, told by the model `ATI` names (their AT manuals): the UNISOC 5G
 * modules (RM500U, RG500U, RG200U), the 4G modules EC2x / EG2x / EG9x / EM05, and every other module,
 * which takes the Qualcomm 5G modules' commands. A name that is not in the first two is not one of them.
 */
export type QuectelLine = "qualcomm" | "unisoc" | "lte";

export function quectelLineOf(model: string | null): QuectelLine {
  const name = (model ?? "").slice(0, 128);
  if (/(?:^|[^A-Z0-9])(?:RM500U|RG[25]00U)/i.test(name)) return "unisoc";
  // Two digits only: an EC200U or an EG915U is another line
  return /(?:^|[^A-Z0-9])(?:EC2[015]|EG2[15]|EG9[15]|EM05)(?!\d)/i.test(name) ? "lte" : "qualcomm";
}

// --------------------------------------------------------------------------
// Quectel AT Parsers
// --------------------------------------------------------------------------

export interface QuectelServingCellParsed {
  /** An explicit no-service state, distinct from a missing or unrecognised radio reply. */
  noService?: true;
  mode: "SA" | "NSA" | "LTE" | "NONE";
  plmn: string | null;
  lte: DriverCell | null;
  nr: DriverCell | null;
}

export function parseQuectelServingCell(text: string, line: QuectelLine = "qualcomm"): QuectelServingCellParsed {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith("+QENG:"));
  if (lines.length === 0) return { mode: "NONE", plmn: null, lte: null, nr: null };

  let noService = false;
  let saLine: string[] | null = null;
  let lteLine: string[] | null = null;
  let nsaNrLine: string[] | null = null;

  for (const rawLine of lines) {
    const content = rawLine.slice(7).trim(); // after "+QENG: "
    const fields = splitAtCsv(content);
    const tag = fields[0]?.toUpperCase();
    if (tag === "SERVINGCELL") {
      if (fields[1] === "SEARCH" || fields[1] === "LIMSRV") noService = true;
      const subTag = fields[2]?.toUpperCase();
      if (subTag === "NR5G-SA") saLine = fields;
      else if (subTag === "LTE") lteLine = fields;
    } else if (tag === "LTE") {
      lteLine = fields;
    } else if (tag === "NR5G-NSA") {
      nsaNrLine = fields;
    }
  }

  // 1. 5G SA Mode
  if (saLine && saLine.length >= 15) {
    // fields: ["servingcell", state, "NR5G-SA", duplex, mcc, mnc, cellIdHex, pcid, tacHex, arfcn, band, bwCode, rsrp, rsrq, sinr, scs, srxlev]
    const mcc = saLine[4] ?? "";
    const mnc = saLine[5] ?? "";
    const plmn = plmnOf(mcc, mnc);
    const nr: DriverCell = {
      ...emptyCell(),
      cellId: identityOf(saLine[6], 16),
      pci: pciOf(saLine[7], "NR"),
      tac: identityOf(saLine[8], 16),
      arfcn: arfcnOf(saLine[9], "NR"),
      band: bandOf(saLine[10]),
      bandwidthMhz: nrBandwidthOf(saLine[11], bandOf(saLine[10]), line),
      rsrpDbm: rsrpOf(saLine[12]),
      rsrqDb: rsrqOf(saLine[13]),
      sinrDb: sinrOf(saLine[14]),
    };
    return { mode: "SA", plmn, lte: null, nr };
  }

  // 2. 5G NSA Mode (EN-DC)
  if (lteLine && nsaNrLine) {
    const lteOffset = lteLine[0]?.toUpperCase() === "SERVINGCELL" ? 3 : 1;
    const mcc = lteLine[lteOffset + 1] ?? "";
    const mnc = lteLine[lteOffset + 2] ?? "";
    const plmn = plmnOf(mcc, mnc);
    const dlBwCode = intOf(lteLine[lteOffset + 8]);
    const lteBwMhz = dlBwCode !== null ? (QUECTEL_LTE_BANDWIDTH_MHZ[dlBwCode] ?? null) : null;
    const lte: DriverCell = {
      ...emptyCell(),
      cellId: identityOf(lteLine[lteOffset + 3], 16),
      pci: pciOf(lteLine[lteOffset + 4], "LTE"),
      arfcn: arfcnOf(lteLine[lteOffset + 5], "LTE"),
      band: bandOf(lteLine[lteOffset + 6]),
      bandwidthMhz: lteBwMhz,
      tac: identityOf(lteLine[lteOffset + 9], 16),
      rsrpDbm: rsrpOf(lteLine[lteOffset + 10]),
      rsrqDb: rsrqOf(lteLine[lteOffset + 11]),
      rssiDbm: rssiOf(lteLine[lteOffset + 12]),
      sinrDb: quectelLteSinr(lteLine[lteOffset + 13]),
      cqi: smallIntOf(lteLine[lteOffset + 14], 15),
      ...quectelLteUplink(lteLine, lteOffset, line),
    };

    // nsaNrLine: ["NR5G-NSA", mcc, mnc, pcid, rsrp, sinr, rsrq, arfcn, band, dlBwCode, scs]; a UNISOC module
    // has the cell ID where the others have the bandwidth, and names no bandwidth
    const nr: DriverCell = {
      ...emptyCell(),
      pci: pciOf(nsaNrLine[3], "NR"),
      rsrpDbm: rsrpOf(nsaNrLine[4]),
      sinrDb: sinrOf(nsaNrLine[5]),
      rsrqDb: rsrqOf(nsaNrLine[6]),
      arfcn: arfcnOf(nsaNrLine[7], "NR"),
      band: bandOf(nsaNrLine[8]),
      bandwidthMhz: line === "unisoc" ? null : nrBandwidthOf(nsaNrLine[9], bandOf(nsaNrLine[8]), line),
    };
    return { mode: "NSA", plmn, lte, nr };
  }

  // 3. LTE Only Mode
  if (lteLine) {
    const lteOffset = lteLine[0]?.toUpperCase() === "SERVINGCELL" ? 3 : 1;
    const mcc = lteLine[lteOffset + 1] ?? "";
    const mnc = lteLine[lteOffset + 2] ?? "";
    const plmn = plmnOf(mcc, mnc);
    const dlBwCode = intOf(lteLine[lteOffset + 8]);
    const lteBwMhz = dlBwCode !== null ? (QUECTEL_LTE_BANDWIDTH_MHZ[dlBwCode] ?? null) : null;
    const lte: DriverCell = {
      ...emptyCell(),
      cellId: identityOf(lteLine[lteOffset + 3], 16),
      pci: pciOf(lteLine[lteOffset + 4], "LTE"),
      arfcn: arfcnOf(lteLine[lteOffset + 5], "LTE"),
      band: bandOf(lteLine[lteOffset + 6]),
      bandwidthMhz: lteBwMhz,
      tac: identityOf(lteLine[lteOffset + 9], 16),
      rsrpDbm: rsrpOf(lteLine[lteOffset + 10]),
      rsrqDb: rsrqOf(lteLine[lteOffset + 11]),
      rssiDbm: rssiOf(lteLine[lteOffset + 12]),
      sinrDb: quectelLteSinr(lteLine[lteOffset + 13]),
      cqi: smallIntOf(lteLine[lteOffset + 14], 15),
      ...quectelLteUplink(lteLine, lteOffset, line),
    };
    return { mode: "LTE", plmn, lte, nr: null };
  }

  return { mode: "NONE", plmn: null, lte: null, nr: null, ...(noService ? { noService: true } : {}) };
}

/**
 * The LTE line's uplink fields (notes library B §3.2, `+QENG: "LTE"`): `UL_bandwidth` (idx 8, the same
 * code as the downlink's) and `tx_power` (idx 16: tenths of a dBm, on a UNISOC module whole dBm).
 */
export function quectelLteUplink(line: ReadonlyArray<string>, offset: number, module: QuectelLine = "qualcomm"): Pick<DriverCell, "ulBandwidthMhz" | "puschTxDbm"> {
  const code = intOf(line[offset + 7]);
  const raw = numberOf(line[offset + 15]);
  return {
    ulBandwidthMhz: code !== null ? (QUECTEL_LTE_BANDWIDTH_MHZ[code] ?? null) : null,
    puschTxDbm: raw === null ? null : txPowerOf(module === "unisoc" ? raw : raw / 10),
  };
}

/**
 * `AT+QNWCFG="lte_csi"` / `"nr5g_csi"`: the channel state the module reports, `<mcs>,<ri>,<cqi>,<pmi>`
 * (notes library B §3.2, items 14–15): the MCS, the MIMO rank (layers) and the CQI of the downlink.
 */
export function parseQuectelCsi(text: string, kind: "lte_csi" | "nr5g_csi"): { mcs: number | null; layers: number | null; cqi: number | null } | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("+QNWCFG:")) continue;
    const fields = splitAtCsv(line.slice(8).trim());
    if (fields[0]?.toLowerCase() !== kind) continue;
    const csi = { mcs: smallIntOf(fields[1], 31), layers: smallIntOf(fields[2], 8), cqi: smallIntOf(fields[3], 15) };
    return csi.mcs === null && csi.layers === null && csi.cqi === null ? null : csi;
  }
  return null;
}

/** A cell with the CSI readings filled in where the serving-cell line left them empty. */
export function withCsi(cell: DriverCell | null, csi: ReturnType<typeof parseQuectelCsi>): DriverCell | null {
  if (!cell || !csi) return cell;
  return { ...cell, dlMcs: cell.dlMcs ?? csi.mcs, mimoLayers: cell.mimoLayers ?? csi.layers, cqi: cell.cqi ?? csi.cqi };
}

/** A QTEMP sensor name as the console may show it (a short token), and what it measures where the name says. */
export function qtempSensor(name: string, celsius: number): TemperatureSensor {
  const token = name.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32);
  const kind: TemperatureSensor["kind"] = /(^|[-_])pa\d*([-_]|$)|pa-thermal/.test(token)
    ? "pa"
    : /modem|mdm|q6/.test(token)
      ? "modem"
      : /cpu|soc|apc/.test(token)
        ? "cpu"
        : /pmic|xo|board|sdr/.test(token)
          ? "board"
          : "other";
  return { kind, name: kind === "other" ? token || null : null, celsius };
}

/** Each named `+QTEMP:` sensor (`"<name>",<°C>`); a module that names none reports only the hottest. */
export function parseQuectelTempSensors(text: string): TemperatureSensor[] {
  const out: TemperatureSensor[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /\+QTEMP:\s*"([^"]{1,64})"\s*,\s*"?(-?\d+(?:\.\d+)?)/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const celsius = temperatureOf(match[2]);
    if (celsius !== null) out.push(qtempSensor(match[1], celsius));
  }
  return out.slice(0, 16);
}

/** The modules whose every manual gives `+QCAINFO`'s LTE signal-to-noise in whole dB (RM5x0N, RG5x0N / F, RM55x, RG65x). */
function plainCaSinr(model: string | null): boolean {
  return /(?:^|[^A-Z0-9])(?:RM5\d0N|RG5\d0[NF]|RG525F|RG65\dE|RG650V|RM550V|RM551E)/i.test((model ?? "").slice(0, 128));
}

/**
 * The LTE signal-to-noise of a `+QCAINFO` line: whole dB (−10 to 30) on newer firmware, fifths of a dB from
 * −20 dB (0 to 250) on older ones and on UNISOC modules. 0 to 30 is either on an RM5xxQ: left out there.
 */
function caLteSinr(value: unknown, model: string | null): number | null {
  const n = intOf(value);
  if (n === null) return null;
  if (n < 0 || (n <= 30 && plainCaSinr(model))) return n < -10 ? null : sinrOf(n);
  return n <= 250 && (n > 30 || quectelLineOf(model) === "unisoc") ? sinrOf(n / 5 - 20) : null;
}

/**
 * The secondary carriers of `AT+QCAINFO`, the activated ones (state `2`; `1` is configured but not in use):
 * - LTE: channel, bandwidth in resource blocks, band, state, PCI, RSRP, RSRQ, RSSI, signal-to-noise;
 * - NR beside an LTE cell, short: channel, bandwidth code, band, PCI (no state), then RSRP, RSRQ and SNR;
 * - NR, long: channel, code, band, state, PCI, three uplink fields, then RSRP, RSRQ and SNR.
 * The NR readings are there only when the module is set to show them, the SNR in hundredths of a dB.
 */
export function parseQuectelCaInfo(text: string, model: string | null = null): DriverCarrier[] {
  const carriers: DriverCarrier[] = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith("+QCAINFO:"));
  for (const rawLine of lines) {
    const fields = splitAtCsv(rawLine.slice(9).trim());
    if (fields.length < 5 || fields[0]?.toUpperCase() !== "SCC") continue; // secondary carriers only
    const bandName = fields[3] ?? "";
    const band = bandOf(bandName);
    if (bandName.toUpperCase().includes("NR5G")) {
      const long = fields.length >= 9;
      if (long && fields[4] !== "2") continue;
      const at = long ? 9 : 5;
      const snr = numberOf(fields[at + 2]);
      carriers.push({
        rat: "NR",
        arfcn: arfcnOf(fields[1], "NR"),
        band,
        bandwidthMhz: nrBandwidthOf(fields[2], band, quectelLineOf(model)),
        pci: pciOf(fields[long ? 5 : 4], "NR"),
        rsrpDbm: rsrpOf(fields[at]),
        rsrqDb: rsrqOf(fields[at + 1]),
        rssiDbm: null,
        sinrDb: snr === null ? null : sinrOf(snr / 100),
      });
      continue;
    }
    if (fields[4] !== "2") continue;
    const blocks = intOf(fields[2]);
    carriers.push({
      rat: "LTE",
      arfcn: arfcnOf(fields[1], "LTE"),
      band,
      bandwidthMhz: blocks === null ? null : (QUECTEL_RB_TO_MHZ[blocks] ?? blocks),
      pci: pciOf(fields[5], "LTE"),
      rsrpDbm: rsrpOf(fields[6]),
      rsrqDb: rsrqOf(fields[7]),
      rssiDbm: rssiOf(fields[8]),
      sinrDb: caLteSinr(fields[9], model),
    });
  }
  return carriers;
}

/**
 * `AT+QENG="neighbourcell"`. An LTE neighbour of an LTE cell (`neighbourcell intra` / `inter`) lists RSRQ
 * before RSRP, then RSSI and SINR; one of a 3G or 2G cell (`neighbourcell` alone) lists RSRP first, then the
 * selection level. A UNISOC module lists RSRP first always, with the SINR (whole dB) after the level beside
 * an LTE cell and before it beside a 5G one.
 */
export function parseQuectelNeighbours(text: string, line: QuectelLine = "qualcomm"): DriverNeighbour[] {
  const neighbours: DriverNeighbour[] = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith("+QENG:"));
  for (const rawLine of lines) {
    const content = rawLine.slice(7).trim();
    const fields = splitAtCsv(content);
    const tag = fields[0]?.toLowerCase();
    if (!tag || !tag.includes("neighbourcell")) continue;
    const ratStr = (fields[1] ?? "").toUpperCase();
    const isNr = ratStr.includes("NR") || ratStr.includes("5G");
    const rat: DriverRat = isNr ? "NR" : "LTE";
    if (isNr) {
      // "+QENG: neighbourcell,NR5G,arfcn,pci,rsrp,rsrq,sinr"
      const arfcn = arfcnOf(fields[2], "NR");
      const pci = pciOf(fields[3], "NR");
      const rsrpDbm = rsrpOf(fields[4]);
      const rsrqDb = rsrqOf(fields[5]);
      const sinrDb = sinrOf(fields[6]);
      if (arfcn !== null || pci !== null) neighbours.push({ rat, arfcn, pci, band: null, rsrpDbm, rsrqDb, rssiDbm: null, sinrDb });
    } else {
      const arfcn = arfcnOf(fields[2], "LTE");
      const pci = pciOf(fields[3], "LTE");
      const besideLte = tag !== "neighbourcell";
      const rsrqFirst = besideLte && line !== "unisoc";
      const rsrpDbm = rsrpOf(fields[rsrqFirst ? 5 : 4]);
      const rsrqDb = rsrqOf(fields[rsrqFirst ? 4 : 5]);
      const rssiDbm = rsrqFirst ? rssiOf(fields[6]) : null;
      // Beside a 3G cell the UNISOC line goes on with four thresholds and has no SINR
      const sinrDb = rsrqFirst ? quectelLteSinr(fields[7]) : line !== "unisoc" ? null : besideLte ? sinrOf(fields[7]) : fields.length <= 9 ? sinrOf(fields[6]) : null;
      if (arfcn !== null || pci !== null) neighbours.push({ rat, arfcn, pci, band: null, rsrpDbm, rsrqDb, rssiDbm, sinrDb });
    }
  }
  return neighbours;
}

export function parseQuectelRsrp(text: string): Array<number | null> | null {
  const match = text.match(/\+QRSRP:\s*(-?\d+),(-?\d+),(-?\d+),(-?\d+)/);
  if (!match) return null;
  const chains = [rsrpOf(match[1]), rsrpOf(match[2]), rsrpOf(match[3]), rsrpOf(match[4])];
  return chains.some((v) => v !== null) ? chains : null;
}

/**
 * `AT+QRSRP` per RAT: with 4G and 5G at once the module answers a line for each, the RAT (`LTE` / `NR5G`) last.
 * A line that names no RAT is the one cell's there is, so it stands for both.
 */
export function parseQuectelRsrpByRat(text: string): { lte: Array<number | null> | null; nr: Array<number | null> | null } {
  const lines = text.split(/\r?\n/).filter((line) => line.includes("+QRSRP:"));
  const ofRat = (rat: RegExp): Array<number | null> | null => {
    const line = lines.find((l) => rat.test(l.trim()));
    return line === undefined ? null : parseQuectelRsrp(line);
  };
  const lte = ofRat(/,\s*"?LTE"?$/i);
  const nr = ofRat(/,\s*"?NR5G"?$/i);
  if (lte || nr) return { lte, nr };
  const one = lines.some((l) => /,\s*"?(?:LTE|NR5G)"?$/i.test(l.trim())) ? null : parseQuectelRsrp(text);
  return { lte: one, nr: one };
}

/** `mode_pref` and `nr5g_disable_mode` of each network mode (`disable: null`: left as it is). */
export const QUECTEL_MODES: Readonly<Record<DriverNetworkMode, { pref: string; disable: 0 | 1 | 2 | null }>> = {
  auto: { pref: "AUTO", disable: 0 },
  nr_sa: { pref: "NR5G", disable: 2 },
  nr_nsa: { pref: "LTE:NR5G", disable: 1 },
  lte: { pref: "LTE", disable: null },
};

/** `mode_pref` and `nr5g_disable_mode` of each mode the network mode setting writes: the four above, and 3G only (`WCDMA`, notes library B). */
export const QUECTEL_SELECTABLE: Readonly<Partial<Record<NetworkMode, { pref: string; disable: number | null }>>> = { ...QUECTEL_MODES, wcdma: { pref: "WCDMA", disable: null } };

export const QUECTEL_MODE_LIST: ReadonlyArray<NetworkMode> = ["auto", "nr_sa", "nr_nsa", "lte", "wcdma"];

/**
 * The mode a Quectel module is set to: the exact `mode_pref` value, with `nr5g_disable_mode` telling
 * 5G standalone from 5G with a 4G anchor (`null`: a value the notes do not list).
 */
export function quectelModeParts(prefMode: string, prefDisable: string) {
  const pref = /\+QNWPREFCFG:[ \t]*"mode_pref"[ \t]*,[ \t]*([A-Z0-9:]{1,32})[ \t]*(?=\r?\n|$)/i.exec(prefMode)?.[1]?.toUpperCase();
  const raw = /\+QNWPREFCFG:[ \t]*"nr5g_disable_mode"[ \t]*,[ \t]*([012])[ \t]*(?=\r?\n|$)/i.exec(prefDisable)?.[1];
  const preference: NetworkMode | null = pref === "AUTO" ? "auto" : pref === "LTE" ? "lte" : pref === "WCDMA" ? "wcdma"
    : pref === "NR5G" ? "nr_sa" : pref === "LTE:NR5G" ? "nr_nsa" : null;
  const nrDisable: 0 | 1 | 2 | null = raw === "0" ? 0 : raw === "1" ? 1 : raw === "2" ? 2 : null;
  return { preference, nrDisable };
}

export function quectelModeOf(prefMode: string, prefDisable: string): NetworkMode | null {
  const { preference, nrDisable } = quectelModeParts(prefMode, prefDisable);
  if (preference === "nr_sa" && nrDisable !== 2 || preference === "nr_nsa" && nrDisable !== 1) return null;
  return preference;
}

export function parseQuectelTemp(text: string): number | null {
  const lines = text.split(/\r?\n/);
  const temps: number[] = [];
  for (const line of lines) {
    const match = line.match(/\+QTEMP:\s*(?:"[^"]+"\s*,\s*)?"?(-?\d+(?:\.\d+)?)/);
    if (match && match[1]) {
      const t = temperatureOf(match[1]);
      if (t !== null) temps.push(t);
    }
  }
  if (temps.length === 0) return null;
  // Pick highest reasonable temperature reported among sensors
  return Math.max(...temps);
}

/**
 * A Quectel packet data counter (`+QGDCNT:` for 4G, `+QGDNRCNT:` for 5G): bytes sent, then bytes
 * received, as the module's AT manual orders them; `null` when the answer names no such line.
 */
export function parseQuectelDataCounter(text: string, prefix: "+QGDCNT:" | "+QGDNRCNT:"): { sent: bigint; received: bigint } | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith(prefix)) continue;
    const [sent, received] = line.slice(prefix.length).split(",").map((part) => part.trim());
    if (sent === undefined || received === undefined || !/^\d{1,20}$/.test(sent) || !/^\d{1,20}$/.test(received)) return null;
    return { sent: BigInt(sent), received: BigInt(received) };
  }
  return null;
}

/** The counter a Quectel module keeps for the mode it is in: 4G alone counts on `QGDCNT`, anything with 5G on `QGDNRCNT`. */
export function quectelCounterOf(mode: ServingMode | null): { command: string; prefix: "+QGDCNT:" | "+QGDNRCNT:" } | null {
  if (mode === "LTE") return { command: "AT+QGDCNT?", prefix: "+QGDCNT:" };
  if (mode === "SA" || mode === "NSA") return { command: "AT+QGDNRCNT?", prefix: "+QGDNRCNT:" };
  return null;
}

/** Running totals of one counter, as FengSui derives rates from them (the module reports no rate). */
export function counterTraffic(counter: { sent: bigint; received: bigint }, source: string): DriverTraffic {
  return {
    downloadBytesPerSec: null,
    uploadBytesPerSec: null,
    totalDownloadBytes: counter.received,
    totalUploadBytes: counter.sent,
    sessionDownloadBytes: null,
    sessionUploadBytes: null,
    sessionSeconds: null,
    monthDownloadBytes: null,
    monthUploadBytes: null,
    monthTotalBytes: null,
    monthSeconds: null,
    counterSource: source,
  };
}

// --------------------------------------------------------------------------
// Fibocom AT Parsers
// --------------------------------------------------------------------------

/**
 * `AT+QNWLOCK="common/4g"`: `+QNWLOCK: "common/4g",<num of cells>[,<freq>,<pci>]...` (Quectel's
 * forum answer gives the write as the same list, up to 20 cells). `null`: the module answered no
 * such line; `{ locked: false }`: no cell locked.
 */
export function parseQuectelLteCellLock(text: string): CellLockState | null {
  const line = /\+QNWLOCK:[ \t]*"common\/4g"[ \t]*,([^\r\n]{0,400})(?=[\r\n]|$)/.exec(text.slice(0, 2048));
  if (!line) return null;
  const fields = (line[1] ?? "").split(",").map((field) => field.trim());
  const count = intOf(fields[0]);
  if (count === null || count < 0) return null;
  if (count === 0) return fields.length === 1 && fields[0] === "0" ? { locked: false } : null;
  const cells: Array<{ arfcn: number | null; pci: number | null }> = [];
  for (let i = 0; i < count && i < 20; i++) cells.push({ arfcn: intOf(fields[1 + i * 2]), pci: pciOf(fields[2 + i * 2], "LTE") });
  const [first, ...others] = cells;
  if (!first) return null;
  return { locked: true, arfcn: first.arfcn, pci: first.pci, band: null, ...(others.length > 0 ? { others } : {}) };
}

// --------------------------------------------------------------------------
// The UNISOC 5G modules (RGx00U & RM500U AT manual V1.1, §5.10 and §5.14)
// --------------------------------------------------------------------------

/** `mode_pref` of each network mode on a UNISOC module: one word each, there is no `nr5g_disable_mode`. */
export const UNISOC_MODES: Readonly<Record<DriverNetworkMode, string> & Partial<Record<NetworkMode, string>>> = { auto: "AUTO", nr_sa: "NR5G-SA", nr_nsa: "NR5G-NSA", lte: "LTE", wcdma: "WCDMA" };

/** The answer lines of `prefix` whose first field is `key`, as the fields after it. */
function settingLines(text: string, prefix: string, key: string): string[][] {
  const out: string[][] = [];
  for (const raw of text.slice(0, 4096).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith(prefix)) continue;
    const [name, ...rest] = splitAtCsv(line.slice(prefix.length).trim());
    if (name?.toLowerCase() === key) out.push(rest);
  }
  return out;
}

/** The mode a UNISOC module is set to; `null` for a combination FengSui has no name for (`NR5G:LTE`). */
export function unisocModeOf(text: string): NetworkMode | null {
  const pref = settingLines(text, "+QNWPREFCFG:", "mode_pref")[0]?.[0]?.toUpperCase();
  return (Object.keys(UNISOC_MODES) as NetworkMode[]).find((mode) => UNISOC_MODES[mode] === pref) ?? null;
}

/** A band list setting (`"lte_band"` / `"nr5g_band"`): `0` is every band the module supports. */
export function parseUnisocBands(text: string, key: "lte_band" | "nr5g_band"): number[] | "all" | null {
  const value = settingLines(text, "+QNWPREFCFG:", key)[0]?.[0];
  return value === "0" ? "all" : bandItems(value);
}

function bandItems(value: string | undefined): number[] | null {
  if (value === undefined || !/^\d{1,3}(?:[:, ]+\d{1,3})*$/.test(value)) return null;
  const bands = value.split(/[:, ]+/).map((item) => bandOf(item));
  return bands.some((band) => band === null) ? null : (bands as number[]);
}

/** The bands `AT+QNWPREFCFG=?` offers for a setting; `null` when it names none this way (a range, another layout). */
export function parseUnisocOptions(text: string, key: "lte_band" | "nr5g_band"): number[] | null {
  const options = settingLines(text, "+QNWPREFCFG:", key)[0]?.join(",").trim();
  if (options === undefined || !options.startsWith("(") || !options.endsWith(")")) return null;
  // The list may name `0` too, the value that means every band
  return bandItems(options.slice(1, -1).trim().replace(/^0[:, ]+/, ""));
}

/**
 * `AT+QNWLOCK="common/lte"` / `"common/5g"` on a UNISOC module: one `<channel>,<PCI>` line per locked cell.
 * An `OK` that lists none is no lock (the command lists the locked cells; the manual shows no example of it).
 * `null`: no answer, an error, or a line that is no pair.
 */
export function parseUnisocCellLock(text: string, rat: DriverRat): CellLockState | null {
  const lines = settingLines(text, "+QNWLOCK:", rat === "LTE" ? "common/lte" : "common/5g");
  if (lines.length === 0) return !text.includes("+QNWLOCK:") && /(?:^|[\r\n])OK[ \t]*(?:[\r\n]|$)/.test(text.slice(0, 4096)) ? { locked: false } : null;
  if (lines.length === 1 && lines[0]?.length === 1 && lines[0][0] === "0") return { locked: false };
  const cells: Array<{ arfcn: number; pci: number }> = [];
  for (const fields of lines) {
    const arfcn = arfcnOf(fields[0], rat);
    const pci = pciOf(fields[1], rat);
    if (fields.length !== 2 || arfcn === null || pci === null) return null;
    cells.push({ arfcn, pci });
  }
  const [first, ...others] = cells;
  return first ? { locked: true, ...first, band: null, ...(others.length > 0 ? { others } : {}) } : null;
}

// --------------------------------------------------------------------------
// The 4G modules EC2x / EG2x / EG9x / EM05 (AT manual V2.2 §6.13, QCFG manual V1.6 §5.4)
// --------------------------------------------------------------------------

/** The LTE group of `AT+QCFG="band"`: `"band",<GSM + 3G mask>,<LTE mask>,<TD-SCDMA mask>`, hexadecimal. */
export function parseQcfgLteBands(text: string): number[] | "all" | null {
  const value = settingLines(text, "+QCFG:", "band")[0]?.[1];
  if (value === undefined) return null;
  if (isAllBands64(value)) return "all";
  const bands = hexToBands(value);
  return bands?.length ? bands : null;
}

/** The write of that group alone: `0` leaves the other two as they are. */
export function qcfgBandCommand(lteMaskHex: string): string {
  return `AT+QCFG="band",0,${lteMaskHex},0`;
}

/** `<scan_mode>` of `AT+QCFG="nwscanmode"` (QCFG manual V1.6 §5.2) for the modes these modules have. */
export const LTE_LINE_MODES: Readonly<Partial<Record<NetworkMode, number>>> = { auto: 0, lte: 3, wcdma: 2 };

/** The network mode write; the `1` after the mode makes it take effect at once, not at the next start. */
export function qcfgModeCommand(scanMode: number): string {
  return `AT+QCFG="nwscanmode",${scanMode},1`;
}

/** `+QCFG: "nwscanmode",<scan_mode>`; `null` for a mode FengSui has no name for, or no answer. */
export function parseQcfgMode(text: string): NetworkMode | null {
  const value = settingLines(text, "+QCFG:", "nwscanmode")[0]?.[0];
  return (Object.keys(LTE_LINE_MODES) as NetworkMode[]).find((mode) => String(LTE_LINE_MODES[mode]) === value) ?? null;
}

/**
 * `AT+QNWLOCK="common/lte"` on these modules: `<action>,<EARFCN>,<PCI>,<status>`, action 0 off, 1 the
 * channel, 2 the channel and the PCI. Status `1` is a change the module has not finished (an unlock waits
 * for its restart): neither locked nor unlocked can be claimed then.
 */
export function parseLteLineCellLock(text: string): CellLockState | null {
  const [action, arfcn, pci, status] = settingLines(text, "+QNWLOCK:", "common/lte")[0] ?? [];
  if (status !== undefined && status !== "0") return null;
  if (action === "0") return { locked: false };
  if (action !== "1" && action !== "2") return null;
  return { locked: true, arfcn: arfcnOf(arfcn, "LTE", { zeroIsNone: false }), pci: action === "2" ? pciOf(pci, "LTE") : null, band: null };
}
