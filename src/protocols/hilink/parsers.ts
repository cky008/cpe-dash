import { arfcnOf, ipv4Of, ipv6Of } from "../values.ts";
import { normalizeMac } from "../../access-state.ts";
import { trackHostName } from "../../host-name.ts";
import { decomposeLteEci, earfcnToLteBand, nrBandsForArfcn } from "../../rf-math.ts";
import { maskMacAddress, sanitizeFreeText, sanitizeIpToken } from "../../sanitize.ts";
import { isResponseDocument } from "../../device-profile.ts";
import type {
  CaBannerComponent,
  McsCodewordMetric,
  TxPowerMetrics,
  SecondaryCellEntry,
  NeighborCellEntry,
  WcdmaSignal,
  RfSignalSnapshot,
  TerminalAccessMedium,
  TerminalHostEntry,
  TopologySummary,
} from "../../cpe-domain.ts";
import { readTableXml, singleField } from "./table-xml.ts";
import { getXmlBlocks, getXmlTag } from "./xml.ts";

export interface TrafficSnapshot {
  downloadBytesPerSec: number;
  uploadBytesPerSec: number;
  downloadBps: number;
  uploadBps: number;
  todayUsedBytes: bigint;
  todayDurationSec: number;
  monthDownloadBytes: bigint;
  monthUploadBytes: bigint;
  monthTotalBytes: bigint;
  monthDurationSec: number;
  monthLastClearDate: string;
  sessionConnectTimeSec: number;
  sessionDownloadBytes: bigint;
  sessionUploadBytes: bigint;
  totalDownloadBytes: bigint;
  totalUploadBytes: bigint;
  totalUsedBytes: bigint;
  totalConnectTimeSec: number;
  billingStartDay: number | null;
  dataLimitRaw: string;
  monthThresholdPercent: number | null;
}

const MAX_FIELD_LEN = 4096;
const MAX_JSON_LEN = 512 * 1024;

/**
 * Extract a finite leading numeric scalar from unit-suffixed strings (`"-88dBm"`, `"100MHz"`, `"--"`).
 * A reading at the end of the modem's scale carries a comparison sign (`">=-51dBm"`): the number still counts.
 */
export function parseNumberWithUnit(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.slice(0, 64).trim();
  if (!trimmed || trimmed === "--") return null;
  const match = trimmed.replace(/^[<>]=?\s*/, "").match(/^[+-]?\d+(?:\.\d+)?/);
  if (!match?.[0]) return null;
  const parsed = Number.parseFloat(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
}

/** A bandwidth in MHz: a 1.4 MHz carrier may be written `1400KHz`. */
function parseBandwidthMhz(raw: string | null | undefined): number | null {
  const value = parseNumberWithUnit(raw);
  return value !== null && /\d\s*khz$/i.test(raw?.trim() ?? "") ? value / 1000 : value;
}

/** A CQI is 0 to 15 (TS 36.213, TS 38.214); routers fill the field with 127 or 32639 when there is none. */
function parseCqi(raw: string | null): number | null {
  const value = parseIntOrNull(raw);
  return value !== null && value >= 0 && value <= 15 ? value : null;
}

function parseIntOrNull(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.slice(0, 32).trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseBigIntZero(raw: string | null | undefined): bigint {
  if (!raw) return 0n;
  const trimmed = raw.slice(0, 40).trim();
  if (!/^\d+$/.test(trimmed)) return 0n;
  return BigInt(trimmed);
}

/**
 * Parse H168-383 carrier aggregation banner (`"20MHz@300(B1) + 20MHz@1850(B3) + 100MHz@650000(N78)"`).
 */
export function parseCaBandBanner(banner: string | null | undefined): CaBannerComponent[] {
  if (!banner) return [];
  const bounded = banner.slice(0, MAX_FIELD_LEN).trim();
  if (!bounded) return [];
  const parts = bounded.split("+");
  const out: CaBannerComponent[] = [];
  for (const rawPart of parts) {
    const part = rawPart.trim();
    const match = part.match(/^(\d+(?:\.\d+)?)MHz@(\d+)\(([BNbn]\d{1,3})\)$/);
    if (!match?.[1] || !match[2] || !match[3]) continue;
    const band = match[3].toUpperCase();
    out.push({
      bandwidthMhz: Number.parseFloat(match[1]),
      arfcn: Number.parseInt(match[2], 10),
      band,
      rat: band.startsWith("N") ? "NR" : "LTE",
    });
  }
  return out;
}

/**
 * Parse MCS codeword tokens (`"mcsUpCarrier1:27@256QAM"`, `"NRmcsDownCarrier1Code0:10@16QAM NRmcsDownCarrier1Code1:0"`).
 */
export function parseMcsEntries(raw: string | null | undefined): McsCodewordMetric[] {
  if (!raw) return [];
  const bounded = raw.slice(0, MAX_FIELD_LEN).trim();
  if (!bounded) return [];
  const tokens = bounded.split(/\s+/);
  const out: McsCodewordMetric[] = [];
  for (const token of tokens) {
    const colonIdx = token.indexOf(":");
    if (colonIdx <= 0) continue;
    const label = token.slice(0, colonIdx);
    const rest = token.slice(colonIdx + 1);
    const atIdx = rest.indexOf("@");
    const indexStr = atIdx >= 0 ? rest.slice(0, atIdx) : rest;
    const modulation = atIdx >= 0 && rest.slice(atIdx + 1) ? rest.slice(atIdx + 1) : null;
    const index = parseIntOrNull(indexStr);
    if (index === null) continue;
    out.push({ label, index, modulation });
  }
  return out;
}

/**
 * Parse Huawei `<txpower>` / `<nrtxpower>` string (`"PPusch:12dBm PPucch:-9dBm PSrs:0dBm PPrach:-3dBm"`).
 */
export function parseTxPowerMetrics(raw: string | null | undefined): TxPowerMetrics {
  const result: TxPowerMetrics = {
    puschDbm: null,
    pucchDbm: null,
    srsDbm: null,
    prachDbm: null,
  };
  if (!raw) return result;
  const bounded = raw.slice(0, MAX_FIELD_LEN).trim();
  if (!bounded) return result;
  for (const token of bounded.split(/\s+/)) {
    const colonIdx = token.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = token.slice(0, colonIdx).toLowerCase();
    const val = parseNumberWithUnit(token.slice(colonIdx + 1));
    if (key === "ppusch") result.puschDbm = val;
    else if (key === "ppucch") result.pucchDbm = val;
    else if (key === "psrs") result.srsDbm = val;
    else if (key === "pprach") result.prachDbm = val;
  }
  return result;
}

function parseSccCsvRows(csv: string | null | undefined, rat: "LTE" | "NR"): SecondaryCellEntry[] {
  if (!csv) return [];
  const bounded = csv.slice(0, MAX_FIELD_LEN).trim();
  if (!bounded) return [];
  const out: SecondaryCellEntry[] = [];
  for (const rawRow of bounded.split(";")) {
    const row = rawRow.trim();
    if (!row) continue;
    const cols = row.split(",");
    if (cols.length < 8) continue;
    out.push({
      rat,
      arfcn: parseIntOrNull(cols[0]),
      band: (cols[1] ?? "").trim() || "--",
      bandwidthMhz: parseBandwidthMhz(cols[2]),
      pci: parseIntOrNull(cols[3]),
      rsrpDbm: parseNumberWithUnit(cols[4]),
      rsrqDb: parseNumberWithUnit(cols[5]),
      rssiDbm: parseNumberWithUnit(cols[6]),
      sinrDb: parseNumberWithUnit(cols[7]),
    });
  }
  return out;
}

/**
 * `GET /api/net/ca-scell-info` (some HiLink models instead of `device/seccellinfo`): one `<scell>` per
 * LTE secondary carrier, with its band number, channel, bandwidth, PCI and readings (protocol notes,
 * library B). Read only on a model nobody verified whose `seccellinfo` lists none.
 */
export function parseCaScellInfoXml(xml: string): SecondaryCellEntry[] {
  return getXmlBlocks(xml.slice(0, MAX_FIELD_LEN), "scell")
    .slice(0, 8)
    .map((block): SecondaryCellEntry => {
      const band = parseIntOrNull(getXmlTag(block, "scell_band"));
      return {
        rat: "LTE",
        arfcn: parseIntOrNull(getXmlTag(block, "scell_earfcn")),
        band: band === null ? "--" : `B${band}`,
        bandwidthMhz: parseBandwidthMhz(getXmlTag(block, "scell_dl_bw")),
        pci: parseIntOrNull(getXmlTag(block, "scell_pci")),
        rsrpDbm: parseNumberWithUnit(getXmlTag(block, "scell_rsrp")),
        rsrqDb: parseNumberWithUnit(getXmlTag(block, "scell_rsrq")),
        rssiDbm: parseNumberWithUnit(getXmlTag(block, "scell_rssi")),
        sinrDb: parseNumberWithUnit(getXmlTag(block, "scell_sinr")),
      };
    });
}

/**
 * Parse `GET /api/device/seccellinfo` 8-column CSV lists (`earfcn,band,bandwidth,pci,rsrp,rsrq,rssi,sinr;`).
 */
export function parseSecondaryCellsXml(xml: string): {
  lteScc: SecondaryCellEntry[];
  nrScc: SecondaryCellEntry[];
} {
  return {
    lteScc: parseSccCsvRows(getXmlTag(xml, "lteseccell_list"), "LTE"),
    nrScc: parseSccCsvRows(getXmlTag(xml, "nrseccell_list"), "NR"),
  };
}

function parseNbrCsvRows(csv: string | null | undefined, rat: "LTE" | "NR"): NeighborCellEntry[] {
  if (!csv) return [];
  const bounded = csv.slice(0, MAX_FIELD_LEN * 4).trim();
  if (!bounded) return [];
  const out: NeighborCellEntry[] = [];
  for (const rawRow of bounded.split(";")) {
    const row = rawRow.trim();
    if (!row) continue;
    const cols = row.split(",");
    if (cols.length < 7) continue;
    out.push({
      rat,
      arfcn: parseIntOrNull(cols[0]),
      band: (cols[1] ?? "").trim() || "--",
      pci: parseIntOrNull(cols[2]),
      rsrpDbm: parseNumberWithUnit(cols[3]),
      rsrqDb: parseNumberWithUnit(cols[4]),
      rssiDbm: parseNumberWithUnit(cols[5]),
      sinrDb: parseNumberWithUnit(cols[6]),
    });
  }
  return out;
}

/**
 * Parse `GET /api/device/nbrcellinfo` 7-column CSV lists (`earfcn,band,pci,rsrp,rsrq,rssi,sinr;`).
 */
export function parseNeighborCellsXml(xml: string): {
  lteNeighbors: NeighborCellEntry[];
  nrNeighbors: NeighborCellEntry[];
} | null {
  const root = readTableXml(xml);
  const lte = singleField(root, "nbrcell_ltelist"), nr = singleField(root, "nbrcell_nrlist");
  if (lte === null || nr === null || (lte === undefined && nr === undefined)) return null;
  const lteNeighbors = parseNbrCsvRows(lte, "LTE"), nrNeighbors = parseNbrCsvRows(nr, "NR");
  // An explicitly empty list is an observation. A nonempty reply we could
  // not parse would incorrectly record a zero and replace the last scan.
  if ((lte && !lteNeighbors.length) || (nr && !nrNeighbors.length)) return null;
  return { lteNeighbors, nrNeighbors };
}

/** The downlink channel of `DL:n UL:n`, or a plain number. */
const downlinkOf = (text: string): number | null => parseIntOrNull(/^(?:DL:\s*)?(\d{1,7})(?:\s+UL:\s*\d{1,7})?$/i.exec(text.trim())?.[1]);

/** Some NSA modems repeat the LTE downlink in nrearfcn. A single distinct NR carrier can supply the missing channel. */
function nrChannel(raw: string, lte: string, carriers: CaBannerComponent[], secondary: SecondaryCellEntry[], lteAnchor: boolean): string {
  const channel = downlinkOf(raw);
  if (!lteAnchor || channel === null || channel !== downlinkOf(lte)) return raw;
  const candidates = new Set<number>();
  for (const cell of [...carriers, ...secondary]) {
    const nr = cell.rat === "NR" ? arfcnOf(cell.arfcn, "NR") : null;
    if (nr !== null) candidates.add(nr);
  }
  if (candidates.has(channel)) return raw;
  return candidates.size === 1 ? String([...candidates][0]) : "";
}

/**
 * The serving band of a router whose `<band>` is a bare number (`3`, no `bandInfo`): `B3` on LTE, which is
 * also the anchor of an NSA link. No record shows what a 5G SA link writes there, so unless the router
 * says it is on LTE, the number counts only when it is the band of the LTE channel beside it.
 */
function plainLteBand(raw: string, ratCode: string, earfcnRaw: string): string {
  const band = /^\d{1,3}$/.test(raw.trim()) ? Number(raw) : 0;
  if (band === 0) return "";
  const channel = downlinkOf(earfcnRaw);
  return ["7", "LTE", "NSA"].includes(ratCode.trim()) || (channel !== null && earfcnToLteBand(channel) === band) ? `B${band}` : "";
}

/** `scc_pci`: decimal, or hexadecimal with `0x`; empty while no secondary cell is attached. */
function sccPciOf(signalXml: string): number | null {
  const raw = (getXmlTag(signalXml, "scc_pci") ?? "").trim();
  const pci = /^0x[0-9a-f]{1,4}$/i.test(raw) ? Number.parseInt(raw.slice(2), 16) : parseIntOrNull(raw);
  return pci !== null && pci >= 0 && pci <= 1007 ? pci : null;
}

/**
 * The 5G leg of an NSA link on a router that lists no 5G secondary cell, put together from
 * `device/signal`: the channel in `nrearfcn`, the PCI in `scc_pci`. Such a router names no 5G band, so
 * the band follows from the channel; where two bands share the channel both are given (`N77 / N78`).
 */
function nrLegFromSignal(signalXml: string, earfcnRaw: string, carriers: CaBannerComponent[], lteScc: SecondaryCellEntry[]): SecondaryCellEntry | null {
  const reading = (tag: string): number | null => parseNumberWithUnit(getXmlTag(signalXml, tag));
  const [rsrpDbm, rsrqDb, sinrDb] = [reading("nrrsrp"), reading("nrrsrq"), reading("nrsinr")];
  if (rsrpDbm === null && rsrqDb === null && sinrDb === null) return null;
  const sccPci = sccPciOf(signalXml);
  const leg = { rat: "NR" as const, rsrpDbm, rsrqDb, rssiDbm: null, sinrDb };
  if (carriers.length > 0) {
    // The carrier text names the 5G carrier; `scc_pci` is its PCI only when it is the one secondary carrier
    const secondary = carriers.length === 2 && carriers[0]?.rat === "LTE" ? carriers[1] : undefined;
    if (secondary?.rat !== "NR" || lteScc.length > 0 || sccPci === null) return null;
    return { ...leg, arfcn: secondary.arfcn, band: secondary.band, bandwidthMhz: secondary.bandwidthMhz, pci: sccPci };
  }
  const arfcn = arfcnOf(downlinkOf(getXmlTag(signalXml, "nrearfcn") ?? ""), "NR");
  const bands = arfcn === null || arfcn === downlinkOf(earfcnRaw) ? [] : nrBandsForArfcn(arfcn);
  if (bands.length === 0) return null;
  return {
    ...leg,
    arfcn,
    band: [...bands].sort((a, b) => a - b).map((band) => `N${band}`).join(" / "),
    bandwidthMhz: parseBandwidthMhz(getXmlTag(signalXml, "nrdlbandwidth")),
    // The same number on a listed LTE carrier: it may be that carrier's
    pci: lteScc.some((cell) => cell.pci === sccPci) ? null : sccPci,
  };
}

/**
 * Parse a unified RF + 3CA + MIMO + MCS + TxPower snapshot while verifying hex/decimal
 * mathematical equivalence and optionally redacting raw location-sensitive identifiers.
 */
export function parseRfSignalSnapshot(params: {
  signalXml: string;
  secCellXml?: string;
  /** `net/ca-scell-info`, used when `secCellXml` lists no secondary carrier. */
  caScellXml?: string;
  riXml?: string;
  cellInfoXml?: string;
  plmnXml?: string;
  redactIdentifiers?: boolean;
  /** Fill a missing 5G leg of an NSA link from `device/signal` (a model whose readings nobody verified). */
  nrLegFromSignal?: boolean;
}): RfSignalSnapshot {
  const { signalXml, secCellXml = "", riXml = "", cellInfoXml = "", plmnXml = "" } = params;
  const redact = params.redactIdentifiers !== false;

  const caBannerRaw = getXmlTag(signalXml, "band") ?? "";
  const caCarriers = parseCaBandBanner(caBannerRaw);
  const listed = parseSecondaryCellsXml(secCellXml);
  const fromCaScell = listed.lteScc.length === 0 && listed.nrScc.length === 0 && params.caScellXml ? parseCaScellInfoXml(params.caScellXml) : [];
  const lteScc = fromCaScell.length > 0 ? fromCaScell : listed.lteScc;
  const ratCode = getXmlTag(plmnXml, "Rat") ?? getXmlTag(signalXml, "mode") ?? "";
  const earfcnRaw = getXmlTag(signalXml, "earfcn") ?? "";
  const pccBand = getXmlTag(signalXml, "bandInfo") ?? caCarriers[0]?.band ?? plainLteBand(caBannerRaw, ratCode, earfcnRaw);
  const derived = params.nrLegFromSignal && listed.nrScc.length === 0 && ratCode !== "SA" && /^B\d+$/i.test(pccBand.trim())
    ? nrLegFromSignal(signalXml, earfcnRaw, caCarriers, lteScc)
    : null;
  const nrScc = derived ? [derived] : listed.nrScc;
  // An NR primary has its own signal. On NSA the first NR cell supplies the NR leg.
  const nrLeg = ratCode === "SA" || /^N\d+$/i.test(pccBand.trim()) ? null : nrScc[0];

  const pccDlBw = parseBandwidthMhz(getXmlTag(signalXml, "dlbandwidth"));
  const fallbackCount = 1 + lteScc.length + nrScc.length;
  const caComponentCount = caCarriers.length > 0 ? caCarriers.length : fallbackCount;

  const totalAggregatedBandwidthMhz =
    caCarriers.length > 0
      ? caCarriers.reduce((acc, c) => acc + c.bandwidthMhz, 0)
      : (pccDlBw ?? 0) +
        lteScc.reduce((acc, s) => acc + (s.bandwidthMhz ?? 0), 0) +
        nrScc.reduce((acc, s) => acc + (s.bandwidthMhz ?? 0), 0);

  const cellIdDecRaw = (getXmlTag(signalXml, "cell_id") ?? "").trim();
  const eNodeBRaw = (getXmlTag(signalXml, "enodeb_id") ?? "").trim();
  const tacDecRaw = (getXmlTag(signalXml, "tac") ?? "").trim();
  const cellInfoHexRaw = (getXmlTag(cellInfoXml, "cellinfo") ?? "").trim();
  const lacHexRaw = (getXmlTag(cellInfoXml, "lac") ?? "").trim();

  let eciDecimalMatchesHex: boolean | null = null;
  let eNodeBDerivationMatchesTag: boolean | null = null;
  let sectorIdBitWidthOk: boolean | null = null;

  if (/^\d+$/.test(cellIdDecRaw)) {
    const cellIdNum = Number.parseInt(cellIdDecRaw, 10);
    if (cellIdNum >= 0 && cellIdNum <= 0x0fffffff) {
      const decomposed = decomposeLteEci(cellIdNum);
      sectorIdBitWidthOk = decomposed.sectorId >= 0 && decomposed.sectorId <= 255;
      if (/^\d+$/.test(eNodeBRaw)) {
        eNodeBDerivationMatchesTag = decomposed.eNodeBId === Number.parseInt(eNodeBRaw, 10);
      }
      if (/^[0-9a-fA-F]{1,8}$/.test(cellInfoHexRaw)) {
        eciDecimalMatchesHex = cellIdNum === Number.parseInt(cellInfoHexRaw, 16);
      }
    }
  }

  let tacDecimalMatchesHex: boolean | null = null;
  if (/^\d+$/.test(tacDecRaw) && /^[0-9a-fA-F]{1,8}$/.test(lacHexRaw)) {
    tacDecimalMatchesHex = Number.parseInt(tacDecRaw, 10) === Number.parseInt(lacHexRaw, 16);
  }

  return {
    operatorName: getXmlTag(plmnXml, "FullName") ?? getXmlTag(plmnXml, "ShortName") ?? "",
    plmnNumeric: getXmlTag(plmnXml, "Numeric") ?? getXmlTag(signalXml, "plmn") ?? "",
    ratCode,
    caBannerRaw,
    caCarriers,
    caActive: caComponentCount > 1,
    caComponentCount,
    totalAggregatedBandwidthMhz,
    pccBand,
    pci: parseIntOrNull(getXmlTag(signalXml, "pci")),
    earfcnRaw,
    nrArfcnRaw: nrChannel(getXmlTag(signalXml, "nrearfcn") ?? "", earfcnRaw, caCarriers, nrScc, /^B\d+$/i.test(pccBand)),
    lteUlBandwidthMhz: parseBandwidthMhz(getXmlTag(signalXml, "ulbandwidth")),
    lteDlBandwidthMhz: pccDlBw,
    nrUlBandwidthMhz: parseBandwidthMhz(getXmlTag(signalXml, "nrulbandwidth")),
    nrDlBandwidthMhz: parseBandwidthMhz(getXmlTag(signalXml, "nrdlbandwidth")),
    lteRsrpDbm: parseNumberWithUnit(getXmlTag(signalXml, "rsrp")),
    lteRsrqDb: parseNumberWithUnit(getXmlTag(signalXml, "rsrq")),
    lteRssiDbm: parseNumberWithUnit(getXmlTag(signalXml, "rssi")),
    lteSinrDb: parseNumberWithUnit(getXmlTag(signalXml, "sinr")),
    nrRsrpDbm: parseNumberWithUnit(getXmlTag(signalXml, "nrrsrp")) ?? nrLeg?.rsrpDbm ?? null,
    nrRsrqDb: parseNumberWithUnit(getXmlTag(signalXml, "nrrsrq")) ?? nrLeg?.rsrqDb ?? null,
    nrSinrDb: parseNumberWithUnit(getXmlTag(signalXml, "nrsinr")) ?? nrLeg?.sinrDb ?? null,
    transmissionMode: getXmlTag(signalXml, "transmode") ?? "",
    lteMimoRank: parseIntOrNull(getXmlTag(riXml, "ri")),
    nrMimoRank: parseIntOrNull(getXmlTag(signalXml, "nrrank")),
    lteCqi0: parseCqi(getXmlTag(signalXml, "cqi0")),
    lteCqi1: parseCqi(getXmlTag(signalXml, "cqi1")),
    nrCqi0: parseCqi(getXmlTag(signalXml, "nrcqi0")),
    nrCqi1: parseCqi(getXmlTag(signalXml, "nrcqi1")),
    lteUlMcs: parseMcsEntries(getXmlTag(signalXml, "ul_mcs")),
    lteDlMcs: parseMcsEntries(getXmlTag(signalXml, "dl_mcs")),
    nrUlMcs: parseMcsEntries(getXmlTag(signalXml, "nrulmcs")),
    nrDlMcs: parseMcsEntries(getXmlTag(signalXml, "nrdlmcs")),
    lteTxPower: parseTxPowerMetrics(getXmlTag(signalXml, "txpower")),
    nrTxPower: parseTxPowerMetrics(getXmlTag(signalXml, "nrtxpower")),
    lteScc,
    nrScc,
    cellIdDisplay: redact ? (cellIdDecRaw ? "<REDACTED:134217758>" : "") : cellIdDecRaw,
    eNodeBDisplay: redact ? (eNodeBRaw ? "<REDACTED:0524288>" : "") : eNodeBRaw,
    tacDisplay: redact ? (tacDecRaw ? "<REDACTED:10001>" : "") : tacDecRaw,
    identityVerification: {
      hasCellIdDecimal: Boolean(cellIdDecRaw),
      hasCellInfoHex: Boolean(cellInfoHexRaw),
      eciDecimalMatchesHex,
      tacDecimalMatchesHex,
      eNodeBDerivationMatchesTag,
      sectorIdBitWidthOk,
    },
    wcdma: wcdmaSignal(signalXml),
    rrcConnected: null,
    qci: null,
    ulMimoLayers: null,
  };
}

/**
 * The 3G serving cell of `device/signal` (`<rscp>` dBm, `<ecio>` dB, `<sc>` the scrambling code): only
 * when the router reports an RSCP or Ec/Io in range, so a 4G or 5G answer with empty tags gives `null`.
 */
export function wcdmaSignal(signalXml: string): WcdmaSignal | null {
  const rscp = parseNumberWithUnit(getXmlTag(signalXml, "rscp"));
  const ecio = parseNumberWithUnit(getXmlTag(signalXml, "ecio"));
  const rscpDbm = rscp !== null && rscp < 0 && rscp >= -140 ? rscp : null;
  const ecioDb = ecio !== null && ecio <= 0 && ecio >= -30 ? ecio : null;
  if (rscpDbm === null && ecioDb === null) return null;
  const sc = parseIntOrNull(getXmlTag(signalXml, "sc"));
  return { rscpDbm, ecioDb, psc: sc !== null && sc >= 0 && sc <= 511 ? sc : null };
}

/**
 * Parse H168-383 dual-period traffic statistics (`traffic-statistics` + `month_statistics` + `start_date`).
 */
export function parseTrafficSnapshot(params: {
  trafficXml: string;
  monthXml: string;
  startDateXml?: string;
}): TrafficSnapshot {
  const { trafficXml, monthXml, startDateXml = "" } = params;
  const dlRateBytes = parseIntOrNull(getXmlTag(trafficXml, "CurrentDownloadRate")) ?? 0;
  const ulRateBytes = parseIntOrNull(getXmlTag(trafficXml, "CurrentUploadRate")) ?? 0;

  const monthDownloadBytes = parseBigIntZero(getXmlTag(monthXml, "CurrentMonthDownload"));
  const monthUploadBytes = parseBigIntZero(getXmlTag(monthXml, "CurrentMonthUpload"));
  const monthTotalBytes = monthDownloadBytes + monthUploadBytes;

  const totalDownloadBytes = parseBigIntZero(getXmlTag(trafficXml, "TotalDownload"));
  const totalUploadBytes = parseBigIntZero(getXmlTag(trafficXml, "TotalUpload"));
  const rawTotalSum = totalDownloadBytes + totalUploadBytes;

  return {
    downloadBytesPerSec: dlRateBytes,
    uploadBytesPerSec: ulRateBytes,
    downloadBps: dlRateBytes * 8,
    uploadBps: ulRateBytes * 8,
    todayUsedBytes: parseBigIntZero(getXmlTag(monthXml, "CurrentDayUsed")),
    todayDurationSec: parseIntOrNull(getXmlTag(monthXml, "CurrentDayDuration")) ?? 0,
    monthDownloadBytes,
    monthUploadBytes,
    monthTotalBytes,
    monthDurationSec: parseIntOrNull(getXmlTag(monthXml, "MonthDuration")) ?? 0,
    monthLastClearDate: getXmlTag(monthXml, "MonthLastClearTime") ?? "",
    sessionConnectTimeSec: parseIntOrNull(getXmlTag(trafficXml, "CurrentConnectTime")) ?? 0,
    sessionDownloadBytes: parseBigIntZero(getXmlTag(trafficXml, "CurrentDownload")),
    sessionUploadBytes: parseBigIntZero(getXmlTag(trafficXml, "CurrentUpload")),
    totalDownloadBytes,
    totalUploadBytes,
    totalUsedBytes: rawTotalSum >= monthTotalBytes ? rawTotalSum : monthTotalBytes,
    totalConnectTimeSec: parseIntOrNull(getXmlTag(trafficXml, "TotalConnectTime")) ?? 0,
    billingStartDay: parseIntOrNull(getXmlTag(startDateXml, "StartDay")),
    dataLimitRaw: getXmlTag(startDateXml, "DataLimit") ?? "",
    monthThresholdPercent: parseIntOrNull(getXmlTag(startDateXml, "MonthThreshold")),
  };
}

function classifyAccessMedium(
  interfaceType: string,
  ethernetSpeed: number | null,
  phyType: number | null,
  frequency: string,
  layer2Interface: string
): TerminalAccessMedium {
  if (interfaceType.toLowerCase() === "ethernet") {
    const speed = ethernetSpeed && ethernetSpeed > 0 ? ethernetSpeed : phyType ?? 0;
    if (speed >= 1000) return "LAN_1000M";
    if (speed === 100) return "LAN_100M";
    return "LAN_OTHER";
  }
  const freqLower = frequency.toLowerCase();
  if (freqLower.startsWith("5ghz")) return "WIFI_5G";
  if (freqLower.startsWith("2.4ghz")) return "WIFI_2_4G";
  // A wireless client on a Mesh node can report LAN as its layer-2 port.
  // Missing link information alone says nothing about Wi-Fi eligibility.
  if (/^(?:wireless|wi-?fi|wifi7-mld|wlan)$/i.test(interfaceType) ||
      /^(?:ssid|wlan)\d*$/i.test(layer2Interface) || freqLower.startsWith("6ghz")) return "WIFI_OTHER";
  return "UNKNOWN";
}

function asString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === "string" ? val.trim() : "";
}

function asNumberOrNull(obj: Record<string, unknown>, key: string): number | null {
  const val = obj[key];
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string") return parseIntOrNull(val);
  return null;
}

function asBool(obj: Record<string, unknown>, key: string): boolean {
  const val = obj[key];
  return val === true || val === 1 || val === "1" || val === "true";
}

/**
 * Parse `GET /api/system/HostInfo` JSON array into typed terminal records with medium classification
 * and automatic MAC / hostname / IPv6 sanitization.
 */
export function parseHostInfoJson(
  rawJson: string,
  options: { sanitize?: boolean } = {}
): TerminalHostEntry[] {
  if (!rawJson || rawJson.length > MAX_JSON_LEN) return [];
  const sanitize = options.sanitize !== false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const out: TerminalHostEntry[] = [];
  let seq = 1;
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    out.push(hostFromRecord(item as Record<string, unknown>, seq++, sanitize));
  }
  return out;
}

/** One host of a list, from the field names of the H168-383's `system/HostInfo`. */
function hostFromRecord(rec: Record<string, unknown>, idx: number, sanitize: boolean): TerminalHostEntry {
  const rawMac = asString(rec, "MACAddress");
  const rawActual = asString(rec, "ActualName");
  const rawHost = asString(rec, "HostName");
  const interfaceType = asString(rec, "InterfaceType");
  const layer2Interface = asString(rec, "Layer2Interface");
  const frequency = asString(rec, "Frequency");
  const ethernetSpeed = asNumberOrNull(rec, "EthernetSpeed");
  const phyType = asNumberOrNull(rec, "PhyType");
  const wifiRate = asNumberOrNull(rec, "rate");
  const rssi = asNumberOrNull(rec, "rssi");

  const medium = classifyAccessMedium(interfaceType, ethernetSpeed, phyType, frequency, layer2Interface);
  const negotiatedRateMbps =
    interfaceType.toLowerCase() === "ethernet"
      ? (ethernetSpeed && ethernetSpeed > 0 ? ethernetSpeed : phyType)
      : (wifiRate && wifiRate > 0 ? wifiRate : null);

  const rawIpv4 = asString(rec, "IPAddress");
  const rawIpv6 = asString(rec, "IPv6Address");
  const ipv6Parts = rawIpv6
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((ip) => (sanitize ? sanitizeIpToken(ip) : ip));

  const original = rawActual || rawHost || `client-${idx}`;
  const displayName = sanitize ? `lan-client-${String(idx).padStart(2, "0")}` : sanitizeFreeText(original);

  const host: TerminalHostEntry = {
    macAddress: sanitize ? maskMacAddress(rawMac || "00:00:5E:00:53:01", idx) : rawMac,
    displayName,
    active: asBool(rec, "Active"),
    interfaceType,
    layer2Interface,
    frequency,
    medium,
    negotiatedRateMbps,
    // `Wireless`, or `wifi7-mld` for a Wi-Fi 7 multi-link device (H168-383 HAR, 2026-12-20)
    rssi: medium.startsWith("WIFI") ? rssi : null,
    ipv4Address: sanitize ? sanitizeIpToken(rawIpv4) : rawIpv4,
    ipv6Addresses: ipv6Parts,
    ipv6Active: asBool(rec, "V6Active"),
    addressSource: asString(rec, "AddressSource"),
    leaseTimeRemainingSec: asNumberOrNull(rec, "LeaseTime"),
    associatedTimeSec: asNumberOrNull(rec, "AssociatedTime"),
    isLocalDevice: asBool(rec, "IsLocalDevice"),
  };
  return sanitize ? host : trackHostName(host, original);
}

/** A usable address can contribute to the total without becoming an access target. */
function countHost(host: TerminalHostEntry, hosts: TerminalHostEntry[], unidentified?: TerminalAccessMedium[]): void {
  if (normalizeMac(host.macAddress)) hosts.push(host);
  else if (host.active && (ipv4Of(host.ipv4Address) || host.ipv6Addresses.some(ip => ipv6Of(ip)))) unidentified?.push(host.medium);
}

export function parseHostInfoJsonList(rawJson: string, unidentified?: TerminalAccessMedium[]): TerminalHostEntry[] | null {
  if (!rawJson || rawJson.length > MAX_JSON_LEN) return null;
  try {
    const items: unknown = JSON.parse(rawJson);
    if (!Array.isArray(items)) return null;
    const hosts: TerminalHostEntry[] = [];
    const anonymous: TerminalAccessMedium[] = [];
    for (const row of items) {
      if (!row || typeof row !== "object" || Array.isArray(row) || !HOST_XML_FIELDS.some(key => Object.hasOwn(row, key))) continue;
      countHost(hostFromRecord(row as Record<string, unknown>, hosts.length + 1, false), hosts, anonymous);
    }
    if (items.length && !hosts.length && !anonymous.length) return null;
    if (unidentified) for (const medium of anonymous) unidentified.push(medium);
    return hosts;
  } catch {
    return null;
  }
}

/** Host fields read from the XML lists, by their `system/HostInfo` names (tags match whatever their case). */
const HOST_XML_FIELDS = ["MACAddress", "IPAddress", "IPv6Address", "HostName", "ActualName", "Active", "InterfaceType", "Layer2Interface", "Frequency", "LeaseTime", "AssociatedTime", "AddressSource"] as const;

/**
 * The XML device lists of other HiLink models (`lan/HostInfo`, `wlan/host-list`, appendix A.10):
 * `<Hosts><Host>…</Host></Hosts>`, possibly one `<Host>` or none. The field names inside a host are
 * not documented; FengSui reads the `system/HostInfo` names whatever their case (our inference, not
 * verified on a device). `wifiOnly` lists associated Wi-Fi clients, so they count as active Wi-Fi.
 * Active addresses with no usable MAC contribute to counts only. Without any
 * identified hosts a nonempty answer is unreadable, so try the next list.
 */
export function parseHostListXml(xml: string, opts: { wifiOnly: boolean; unidentified?: TerminalAccessMedium[] }): TerminalHostEntry[] | null {
  if (!xml || !isResponseDocument(xml)) return null;
  const blocks = getXmlBlocks(xml, "Host");
  const hosts: TerminalHostEntry[] = [];
  for (const block of blocks) {
    const rec: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const field of HOST_XML_FIELDS) {
      const value = getXmlTag(block, field);
      if (value !== null) rec[field] = value;
    }
    if (opts.wifiOnly) {
      rec["InterfaceType"] ??= "Wireless";
      rec["Active"] ??= "1";
    }
    countHost(hostFromRecord(rec, hosts.length + 1, false), hosts, opts.unidentified);
  }
  return blocks.length > 0 && hosts.length === 0 ? null : hosts;
}

/**
 * Summarize `GET /api/system/topology` hierarchical JSON tree with bounded recursion depth.
 */
export function summarizeTopologyJson(rawJson: string): TopologySummary {
  const summary: TopologySummary = {
    topLevelNodes: 0,
    totalActiveNodes: 0,
    meshChildNodes: 0,
    ethernetNodes: 0,
    wirelessNodes: 0,
  };
  if (!rawJson || rawJson.length > MAX_JSON_LEN) return summary;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return summary;
  }
  if (!Array.isArray(parsed)) return summary;

  summary.topLevelNodes = parsed.length;

  const visit = (nodes: ReadonlyArray<unknown>, depth: number): void => {
    if (depth > 8) return;
    for (const node of nodes) {
      if (!node || typeof node !== "object" || Array.isArray(node)) continue;
      const rec = node as Record<string, unknown>;
      if (asBool(rec, "Active")) {
        summary.totalActiveNodes++;
      }
      if (depth > 0) {
        summary.meshChildNodes++;
      }
      const accessType = asString(rec, "AccessType").toLowerCase();
      if (accessType === "ethernet") summary.ethernetNodes++;
      else if (accessType === "wireless") summary.wirelessNodes++;

      const children = rec["ConnectedDevices"];
      if (Array.isArray(children) && children.length > 0) {
        visit(children, depth + 1);
      }
    }
  };

  visit(parsed, 0);
  return summary;
}
