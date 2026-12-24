import type { NetworkMode } from "../cellular.ts";
import { CpeControlValidationError } from "../control-error.ts";
import { CpeAnswerFormatError, CpeApiError } from "../session-errors.ts";
import { type AntennaModeName, SectionUnavailableError } from "../cpe-domain.ts";
import { type WriteCheck, settleCheck } from "../device-access.ts";
import { type SystemStatus, percentValue } from "../router-status.ts";
import { buildXmlRequest, getXmlTag, parseXmlError } from "../protocols/hilink/xml.ts";
import { bandsToHex, checkCellLock, checkLockBands } from "./bands.ts";
import { ALL_BANDS_64_HEX, hexToBands, isAllBands64 } from "../band-mask.ts";
import { bandOfChannel, channelInBand, neighbourOf, ratOfChannel, servingModeOf } from "./cells.ts";
import type { DriverCredentials, DriverProtocol } from "./client.ts";
import { DriverSessionClosedError, loginUnplaced, wrongPassword } from "./login.ts";
import {
  type NradioLockPage,
  type NradioModePage,
  type PageCell,
  bandListFor,
  bandLockFields,
  bandsOnPage,
  cellLockFields,
  modeFields,
  multipartOf,
  pageModeValue,
  parseNradioCells,
  parseNradioLockPage,
  parseNradioModePage,
  statusPageDevice,
  textAfter,
} from "./nradio-pages.ts";
import { NradioApn } from "./nradio-apn.ts";
import { NradioSim, type NradioSimPort, SIM_PAGE } from "./nradio-sim.ts";
import { NradioSms } from "./nradio-sms.ts";
import { awaitConnection, noteSent, sameBands, settleBandLock, settleCellLock, settleDataSwitch, settleRestart, settleUnlock } from "./readback.ts";
import { cellHasData } from "./snapshot.ts";
import { type CellLockState, type DriverCell, type DriverNeighbour, type DriverNetworkMode, type DriverRat, emptyCell } from "../protocols/readings.ts";
import { type LanHttp, type LanResponse, jsonAnswer } from "../protocols/transport.ts";
import { type FormReadBack, type FormSettle, type FormsResult, type WrittenForm, askWriteGate, formsInOrder, sendInForms, tookForm } from "./write-forms.ts";
import type { DriverRestore, DriverBandLockTarget, DriverCellLockTarget, DriverCellular, DriverDataLink, DriverFrequencyLockTarget, DriverHost, DriverIdentity, DriverLockState, DriverSessionHandle, DriverSms, DriverTelemetry, DriverWait } from "./types.ts";
import {
  arfcnOf,
  bandOf,
  counterOf,
  fieldOf,
  iccidOf,
  identityOf,
  imeiOf,
  imsiOf,
  intOf,
  ipv4Of,
  ipv6Of,
  isPlainObject,
  labelOf,
  msisdnOf,
  nonNegativeOf,
  numberOf,
  operatorOfPlmn,
  pciOf,
  plmnCodeOf,
  rsrpOf,
  rsrqOf,
  sinrOf,
  textOf,
} from "../protocols/values.ts";

/**
 * NRadio routers (C2000 Max / Ultra / Pro, C8-668GL, C5800, C8-660, C3000…) on NROS, NRadio's
 * OpenWrt: the LuCI login (`root` and the password the router's page asks for) sets a `sysauth`
 * cookie, the overview page carries the model, the version and the request token later writes add
 * as `?token=`. Readings come from LuCI (`status/runtime/wan,cpe_4`, the nearby cells). Band locks,
 * cell locks and the network mode have two places, each with its own requests and read-back: the
 * settings pages of the router's own web interface (`cellular/cpelock`, `cellular/cpecfg`, and the
 * status page's `earfcn_lock`), which are on public record, and the HiLink-style XML of a cellular
 * module's bridge (`/api/net/net-mode`, `/api/net/lock-freq`), which no public record shows and so
 * goes last. On the bridge: the LTE mask, the NR mask under the tag the module itself reports it with
 * (`NR5GBand` or `NRBand`; a module that reports neither locks LTE bands only), and the network mode.
 * Whatever a write does not change is sent back as the router reports it.
 */

const FAMILY = "nradio" as const;
const LOGIN = "/cgi-bin/luci";
const OVERVIEW = "/cgi-bin/luci/nradio/system/overview";
const RUNTIME = "/cgi-bin/luci/nradio/status/runtime/wan,cpe_4";
const SCAN = "/cgi-bin/luci/nradioadv/cellular/cpestatus/scaninfo";
/** The router's own scan for nearby cells (NROS 2): what starts one, and what says whether the last one is done. */
const CELL_SCAN = "/cgi-bin/luci/nradio/cellular/cpescan/scaninfo";
const CELL_SCAN_CHECK = "/cgi-bin/luci/nradio/cellular/cpescan/scan_check";
/** The router's cellular status by interface and SIM card: the cell locks it keeps, the cells around. */
const CELL_INFO = "/cgi-bin/luci/nradio/cellular/cpestatus/info";
/** The status page's own cell lock. Its answer is `code: 0` whether or not it did anything. */
const CELL_LOCK = "/cgi-bin/luci/nradio/cellular/cpestatus/earfcn_lock";
/** The settings page for band and cell locks. */
const LOCK_PAGE = "/cgi-bin/luci/nradio/cellular/cpelock";
/** The settings page for the network mode. */
const MODE_PAGE = "/cgi-bin/luci/nradio/cellular/cpecfg";
const LOGOUT = "/cgi-bin/luci/nradio/logout";
const REBOOT = "/cgi-bin/luci/admin/system/reboot/call";
const NET_MODE = "/api/net/net-mode";
const LOCK_FREQ = "/api/net/lock-freq";
const DATA_SWITCH = "/api/dialup/mobile-dataswitch";
const CLIENTS = "/cgi-bin/luci/nradio/client/all_list";
/** The system, SIM and WAN overview of notes library A (its `getDeviceOverview`, §5). */
const OVERVIEW_STATUS = "/cgi-bin/luci/nradio/system/overview_status";
const DEVICE_INFO = "/api/device/information";
const ANTENNA_SET = "/api/device/antenna_set_type";

/**
 * The module bridge's antenna codes as the NRadio notes give them (table 3.2 row 16): `0` automatic,
 * `1` external, `2` internal, `3` both together. The H168-383 numbers internal and external the other
 * way round; each router is written its own notes' codes.
 */
const ANTENNA_CODES: Readonly<Record<AntennaModeName, number>> = { auto: 0, external: 1, internal: 2, hybrid: 3 };
const NET_MODE_LIST = "/api/net/net-mode-list";

/**
 * `NetworkMode` codes the network mode setting writes (notes table 5.1): the four a band lock may
 * carry, and 3G only / 2G only, which the module takes only when its `AccessList` names them.
 */
const SELECTABLE_MODES: Readonly<Partial<Record<NetworkMode, string>>> = { auto: "00", nr_sa: "0801", nr_nsa: "0802", lte: "03", wcdma: "02", gsm: "01" };

/** The mode a `NetworkMode` code stands for (`null`: a code the notes do not list). */
export function nradioModeOf(code: string | null | undefined): NetworkMode | null {
  const text = code?.trim();
  return (Object.entries(SELECTABLE_MODES) as Array<[NetworkMode, string]>).find(([, value]) => value === text)?.[0] ?? null;
}

/** The modes a module offers: the four every bridge takes, and 3G / 2G where its `<AccessList>` names `02` / `01`. */
export function nradioModesOffered(netModeList: string | null): NetworkMode[] {
  const access = netModeList === null ? [] : [...netModeList.matchAll(/<Access>\s*(\d{2,4})\s*<\/Access>/g)].map((m) => m[1]);
  return ["auto", "nr_sa", "nr_nsa", "lte", ...(access.includes("02") ? (["wcdma"] as const) : []), ...(access.includes("01") ? (["gsm"] as const) : [])];
}
const REFERER = "/html/content.html";
/** How a read of `path` goes out: its answer's structure is in the device report under the path. */
const reading = (path: string) => ({ referer: REFERER, shown: `${FAMILY} ${path}` });
const TOKEN = /^[0-9A-Za-z]{8,64}$/;

/** Every band of a RAT, as HiLink-style modules take "no lock". */
export const NRADIO_ALL_MASK = ALL_BANDS_64_HEX.toUpperCase();
export const NRADIO_LTE_ALL_MASK = NRADIO_ALL_MASK;

/** `NetworkMode` codes of the module's bridge: automatic, 4G only, 5G standalone only, 5G non-standalone. */
const NETWORK_MODES: Readonly<Record<DriverNetworkMode, string>> = { auto: "00", lte: "03", nr_sa: "0801", nr_nsa: "0802" };

/** The tags a module names its NR band mask with (both are in the field; FengSui answers with the one it read). */
const NR_BAND_TAGS = ["NR5GBand", "NRBand"] as const;

type NrBandTag = (typeof NR_BAND_TAGS)[number];

/** The NR band mask of a `net-mode` answer with the tag that carried it (`null`: the module reports none). */
export function nradioNrMask(netMode: string): { tag: NrBandTag; hex: string } | null {
  for (const tag of NR_BAND_TAGS) {
    const hex = getXmlTag(netMode, tag);
    if (hex !== null && hex !== "") return { tag, hex };
  }
  return null;
}

function bandsOfMask(hex: string | null): number[] | "all" | null {
  if (hex === null) return null;
  return isAllBands64(hex) ? "all" : hexToBands(hex);
}

function maskOfBands(bands: ReadonlyArray<number> | "all"): string {
  return bands === "all" ? NRADIO_ALL_MASK : bandsToHex(bands, { upper: true });
}

export { textAfter };

export interface NradioOverview {
  model: string | null;
  version: string | null;
  token: string | null;
}

export function parseNradioOverview(html: string): NradioOverview {
  // The page's script sets the token as ['token']='…'; newer builds carry it as "token":"…"
  // NROS 2 lays the status page out in cells, whose labels follow the page's language
  const [model, version] = statusPageDevice(html);
  return { model: labelOf(textAfter(html, "设备型号:", "<")) ?? labelOf(model), version: labelOf(textAfter(html, "系统版本:", "<")) ?? labelOf(version), token: scriptToken(html) };
}

/** The name the first generation (NROS 1) has among NRadio's forms of its interface (`ROUTER_FAMILY_FACTS.nradio.variants`). */
export const NRADIO_NROS1_VARIANT = "nros1";

/** Whether the version the router shows (`2.1.7.n0.c1`, `NROS-2.2.5.0.1`) is one of NROS 2 or later. */
export function isNros2(version: string | null): boolean {
  return /(?:^|[^\d.])[2-9]\.\d/.test(version ?? "");
}

function scriptToken(html: string): string | null {
  const token = textAfter(html, "'token']='", "'") ?? textAfter(html, '"token":"', '"');
  return token !== null && TOKEN.test(token) ? token : null;
}

/** The module's part of a runtime answer, and its connection in the form that answer gives it. */
interface NradioRuntime {
  cpe: Record<string, unknown>;
  wan: DriverTelemetry["wan"];
}

/**
 * The runtime status in the two shapes on record: `result.cpe[]` (one entry per cellular module, its
 * connection under the same name in `result.wans[]`, where `status` `0` is connected), and `cpe_4` at
 * the top (the `wan` block next to it has counters of its own, never read). An answer with neither is
 * one FengSui cannot read, not a router without a signal.
 */
function runtimeOf(answer: unknown): NradioRuntime {
  const result = fieldOf(answer, "result");
  const list = fieldOf(result, "cpe");
  if (Array.isArray(list)) {
    const modules = list.filter(isPlainObject);
    const cpe = modules.find((entry) => textOf(entry["disabled"]) !== "1") ?? modules[0] ?? {};
    const wans = fieldOf(result, "wans");
    const wan = Array.isArray(wans) ? wans.filter(isPlainObject).find((entry) => textOf(entry["name"]) !== null && textOf(entry["name"]) === textOf(cpe["name"])) : undefined;
    const status = intOf(wan?.["status"]);
    const address = (family: string): unknown => {
      const addresses = fieldOf(cpe[family], "ipaddrs");
      return Array.isArray(addresses) ? addresses[0] : undefined;
    };
    return { cpe, wan: { connected: status === null ? null : status === 0, ipv4: ipv4Of(address("V4")), ipv6: ipv6Of(address("V6")), uptimeSec: nonNegativeOf(wan?.["uptime"]) } };
  }
  const cpe = fieldOf(answer, "cpe_4");
  if (!isPlainObject(cpe)) throw new CpeAnswerFormatError("GET runtime: neither result.cpe nor cpe_4");
  const up = cpe["up"];
  return { cpe, wan: { connected: typeof up === "boolean" ? up : null, ipv4: ipv4Of(cpe["ipaddr"]), ipv6: ipv6Of(cpe["ipv6addr"]), uptimeSec: nonNegativeOf(cpe["uptime"]) } };
}

/**
 * The two legs of a non-standalone connection. The page takes `band` for the 5G band and `band1` for
 * the 4G one, and the other way round where the mode reads `NR NSA(LTE)`. The channel and the PCI are
 * those of either leg, depending on the module: they go to the leg whose band holds the channel, and to
 * neither where no band does. The cell identity and the tracking area are the 4G anchor's (a 5G leg
 * has none of its own here).
 */
function nsaLegs(c: (key: string) => unknown, signal: Pick<DriverCell, "rsrpDbm" | "rsrqDb" | "sinrDb">): { lte: DriverCell; nr: DriverCell } {
  const [first, second] = [bandOf(c("band")), bandOf(c("band1"))];
  const channel = intOf(c("earfcn"));
  const lteFirst = /NSA\s?\(\s?LTE/i.test(textOf(c("mode")) ?? "");
  const holds = (lte: number | null, nr: number | null): DriverRat | null => (channelInBand("NR", nr, channel) ? "NR" : channelInBand("LTE", lte, channel) ? "LTE" : null);
  // The label's order, unless only the other one fits the channel
  const orders = lteFirst ? [true, false] : [false, true];
  const isLteFirst = orders.find((swap) => holds(swap ? first : second, swap ? second : first) !== null) ?? lteFirst;
  const [lteBand, nrBand] = isLteFirst ? [first, second] : [second, first];
  const tuned = holds(lteBand, nrBand);
  const leg = (rat: DriverRat, band: number | null): DriverCell => ({
    ...emptyCell(),
    band,
    ...(tuned === rat ? { arfcn: channel, pci: pciOf(c("pci"), rat, "auto") } : {}),
    // The signal is listed with `band`
    ...((rat === "LTE") === isLteFirst ? signal : {}),
    ...(rat === "LTE" ? { tac: identityOf(c("tac"), "auto"), cellId: identityOf(c("cell"), "auto") } : {}),
  });
  return { lte: leg("LTE", lteBand), nr: leg("NR", nrBand) };
}

/** The runtime status, in either shape (`runtimeOf`). */
export function parseNradioTelemetry(answer: unknown, overview: NradioOverview): DriverTelemetry {
  const { cpe, wan } = runtimeOf(answer);
  const c = (key: string): unknown => fieldOf(cpe, key);
  const mode = servingModeOf(c("mode"));
  const signal = { rsrpDbm: rsrpOf(c("rsrp")), rsrqDb: rsrqOf(c("rsrq")), sinrDb: sinrOf(c("sinr")) };
  const rat = mode === "SA" ? "NR" : "LTE";
  const single = (): DriverCell => ({
    ...emptyCell(),
    band: bandOf(c("band")),
    arfcn: arfcnOf(c("earfcn"), rat),
    pci: pciOf(c("pci"), rat, "auto"),
    tac: identityOf(c("tac"), "auto"),
    cellId: identityOf(c("cell"), "auto"),
    ...signal,
  });
  const legs: { lte: DriverCell | null; nr: DriverCell | null } = mode === "NSA" ? nsaLegs(c, signal) : rat === "NR" ? { lte: null, nr: single() } : { lte: single(), nr: null };
  return {
    model: overview.model,
    softwareVersion: overview.version,
    hardwareVersion: null,
    // `isp` is the operator's name, or on some firmware its PLMN
    operatorName: operatorOfPlmn(plmnCodeOf(c("isp"))) ?? labelOf(c("isp")),
    plmn: plmnCodeOf(c("isp")),
    mode,
    lte: legs.lte && cellHasData(legs.lte) ? legs.lte : null,
    nr: legs.nr && cellHasData(legs.nr) ? legs.nr : null,
    carriers: [],
    wan,
    traffic: {
      downloadBytesPerSec: null,
      uploadBytesPerSec: null,
      totalDownloadBytes: counterOf(c("download")),
      totalUploadBytes: counterOf(c("upload")),
      sessionDownloadBytes: null,
      sessionUploadBytes: null,
      sessionSeconds: wan.uptimeSec,
      monthDownloadBytes: null,
      monthUploadBytes: null,
      monthTotalBytes: null,
      monthSeconds: null,
    },
    temperatureC: null,
    signalBars: null,
  };
}

/**
 * `result.neighbour`, one list per module or a flat one: `BAND`, `EARFCN`, `PCI`, `RSRP`, `RSRQ`, and
 * on some answers `MODE` (`LTE`, `NR…`).
 */
export function parseNradioNeighbours(answer: unknown): DriverNeighbour[] | null {
  const list = fieldOf(fieldOf(answer, "result"), "neighbour");
  if (!Array.isArray(list)) return null;
  const items: unknown[] = list.flat();
  const out: DriverNeighbour[] = [];
  for (const item of items.slice(0, 64)) {
    if (!isPlainObject(item)) continue;
    const arfcn = arfcnOf(item["EARFCN"], "NR");
    const band = bandOf(item["BAND"]);
    const mode = servingModeOf(item["MODE"]);
    // Without a mode, the band tells the RAT when the channel number alone could be either
    const rat = mode === "LTE" ? "LTE" : mode === "SA" || mode === "NSA" ? "NR" : band !== null && arfcn !== null && bandOfChannel("LTE", arfcn) === band ? "LTE" : ratOfChannel(arfcn);
    const cell = rat ? neighbourOf(rat, { band: item["BAND"], arfcn: item["EARFCN"], pci: item["PCI"], rsrp: item["RSRP"], rsrq: item["RSRQ"] }) : null;
    if (cell) out.push(cell);
  }
  return out;
}

/** The list a scan answered with (`null`: none in it); a code other than 0 is the router refusing. */
function scanList(answer: unknown, path: string): DriverNeighbour[] | null {
  const code = intOf(fieldOf(fieldOf(answer, "result"), "code"));
  if (code !== null && code !== 0) throw new CpeApiError(String(code), `${path} refused`);
  return parseNradioNeighbours(answer);
}

export function parseNradioLockState(netMode: string): DriverLockState {
  const code = getXmlTag(netMode, "NetworkMode");
  const networkMode = (Object.entries(NETWORK_MODES) as Array<[DriverNetworkMode, string]>).find(([, v]) => v === code)?.[0] ?? null;
  return {
    lteBands: bandsOfMask(getXmlTag(netMode, "LTEBand")),
    nrBands: bandsOfMask(nradioNrMask(netMode)?.hex ?? null),
    lteCell: null,
    nrCell: null,
    networkMode,
    supportedLte: null,
    supportedNr: null,
  };
}

/** How a client of `client/all_list` is connected: wired, or the Wi-Fi band its `frequency` names (as the page tells them apart). */
function nradioLinkOf(client: Record<string, unknown>): DriverHost["link"] {
  if (textOf(client["type"]) === "wired") return "lan";
  const frequency = textOf(client["frequency"]) ?? "";
  return frequency.includes("2.4") ? "wifi_2_4" : frequency.includes("5.") ? "wifi_5" : "wifi";
}

/** The locks one of the two places holds, and that place as text, to tell whether a write changed it. */
interface PlaceState {
  locks: DriverLockState;
  key: string;
}

/** The lock page and the cell locks the router keeps beside it (`null`: it did not say). */
interface LockPageState extends PlaceState {
  page: NradioLockPage;
  cells: Record<DriverRat, CellLockState> | null;
}

const ALL_OPEN = (locks: DriverLockState): boolean => locks.lteBands === "all" && (locks.nrBands === "all" || locks.nrBands === null);

function cellKey(cell: CellLockState | null): string {
  return cell === null ? "?" : cell.locked ? `${cell.arfcn}/${cell.pci}` : "";
}

/** The page's locks alone: the mode has a page of its own. */
function lockPageState(page: NradioLockPage, cells: LockPageState["cells"]): LockPageState {
  const [lte, nr] = [bandsOnPage(page, "LTE"), bandsOnPage(page, "NR")];
  const locks: DriverLockState = {
    lteBands: lte.locked,
    nrBands: nr.locked,
    lteCell: cells?.LTE ?? null,
    nrCell: cells?.NR ?? null,
    networkMode: null,
    supportedLte: lte.offered,
    supportedNr: nr.offered,
  };
  return { page, cells, locks, key: `${page.freq}|${cellKey(locks.lteCell)}|${cellKey(locks.nrCell)}` };
}

function bridgeState(netMode: string): PlaceState {
  const part = (tag: string): string => getXmlTag(netMode, tag)?.trim().toUpperCase() ?? "";
  return { locks: parseNradioLockState(netMode), key: `${part("NetworkMode")}|${part("LTEBand")}|${nradioNrMask(netMode)?.hex.trim().toUpperCase() ?? ""}` };
}

/** The lock state of a router with settings pages: what the pages show, and a lock only the bridge holds. */
function joinedLocks(page: DriverLockState, mode: NetworkMode | null, bridge: DriverLockState | null): DriverLockState {
  const bands = (own: DriverLockState["lteBands"], other: DriverLockState["lteBands"] | undefined): DriverLockState["lteBands"] => (own === null || own === "all" ? (other ?? own) : own);
  const named = mode !== null && mode in NETWORK_MODES ? (mode as DriverNetworkMode) : null;
  return {
    ...page,
    lteBands: bands(page.lteBands, bridge?.lteBands),
    nrBands: bands(page.nrBands, bridge?.nrBands),
    networkMode: mode === null || mode === "auto" ? (bridge?.networkMode ?? named) : named,
  };
}

/** What the lock page and, on a router that has one, the bridge hold of the bands (`null`: not read this time). */
interface BandsState {
  page: LockPageState;
  bridge: PlaceState | null;
}

/**
 * Whether the bands read as asked, by the reading FengSui shows: the page's lock, else the bridge's.
 * `null` where that is the bridge's to say and it was not read (`hasBridge`).
 */
function bandsShown(state: BandsState, wanted: { lte: ReadonlyArray<number> | "all"; nr: ReadonlyArray<number> | "all" | null }, hasBridge: boolean): boolean | null {
  const locks = joinedLocks(state.page.locks, null, state.bridge?.locks ?? null);
  const side = (own: DriverLockState["lteBands"], shown: DriverLockState["lteBands"], asked: ReadonlyArray<number> | "all", offered: number[] | null): boolean | null =>
    hasBridge && state.bridge === null && !Array.isArray(own) ? null : sameBands(asked, shown, offered) === true;
  const sides = [
    side(state.page.locks.lteBands, locks.lteBands, wanted.lte, locks.supportedLte),
    ...(wanted.nr === null ? [] : [side(state.page.locks.nrBands, locks.nrBands, wanted.nr, locks.supportedNr)]),
  ];
  return sides.includes(false) ? false : sides.includes(null) ? null : true;
}

/** The mode page and, on a router that has one, the bridge's `NetworkMode` (`null`: not read this time). */
interface ModeState {
  page: NradioModePage;
  code: string | null;
}

const modeCode = (netMode: string | null): string | null => (netMode === null ? null : (getXmlTag(netMode, "NetworkMode")?.trim() ?? null));

/** The mode a router with a mode page is in, as FengSui shows it: the page's, and the bridge's where the page holds none. */
function modeShown({ page, code }: ModeState): NetworkMode | null {
  return page.mode === "auto" ? (nradioModeOf(code) ?? page.mode) : page.mode;
}

/** A locked cell the lock page could be sent again (`null`: none, or one without a channel). */
function lockedCell(cell: CellLockState | null | undefined): PageCell | null {
  return cell?.locked && cell.arfcn !== null ? { band: cell.band, arfcn: cell.arfcn, pci: cell.pci } : null;
}

/** The lock page's fields that put its earlier locks back; `null` where the page could not hold them. */
function earlierLockFields({ page, cells, locks }: LockPageState): Array<[string, string]> | null {
  if (page.freq !== "") return bandLockFields(page, page.freq);
  if (cells === null) return page.offered.length > 0 ? bandLockFields(page, "") : null;
  const [lte, nr] = [lockedCell(locks.lteCell), lockedCell(locks.nrCell)];
  if (lte || nr) return cellLockFields(page, { ...(lte ? { LTE: lte } : {}), ...(nr ? { NR: nr } : {}) });
  return page.offered.length > 0 ? bandLockFields(page, "") : null;
}

/** `net-mode` as the bridge reported it, to send back (`null`: a part it needs is missing). */
function sentBack(netMode: string): Record<string, unknown> | null {
  const [mode, band, lte, nr] = [getXmlTag(netMode, "NetworkMode"), getXmlTag(netMode, "NetworkBand"), getXmlTag(netMode, "LTEBand"), nradioNrMask(netMode)];
  return mode && band && lte ? { NetworkMode: mode, NetworkBand: band, LTEBand: lte, ...(nr === null ? {} : { [nr.tag]: nr.hex }) } : null;
}

/**
 * How long a write gets to show. The pages save before they answer, then the router takes the
 * cellular link down and up again; the C2000 Pro client on record asks again every 1.5 to 2 seconds.
 */
const SETTLE_READS = 3;
const SETTLE_PAUSE_MS = 2_000;

/**
 * The scan holds its answer back for up to 60 s. Its page then asks every 2 s whether it is done, for up to
 * 160 s more; FengSui stops at 120 s in all, which leaves the rest of the session's time to sign out.
 */
const SCAN_ANSWER_MS = 65_000;
const SCAN_CHECK_ANSWER_MS = 5_000;
const SCAN_CHECK_PAUSE_MS = 2_000;
const SCAN_LIMIT_MS = 120_000;

class NradioSession implements DriverSessionHandle {
  readonly family = FAMILY;
  readonly #http: LanHttp;
  readonly #overview: NradioOverview;
  /** Places that answered they are not there: asked once a session. */
  readonly #absent = new Set<string>();
  /** Pages whose last request got no answer: what they hold is not known. */
  readonly #unread = new Set<string>();
  /** How long the last read of a settings page took. */
  #readMs = 0;
  /** The request token of the last settings page read. */
  #pageToken: string | null = null;
  /** The cellular module's part of the last runtime status read. */
  #module: Record<string, unknown> | null = null;
  #open = true;

  constructor(http: LanHttp, overview: NradioOverview) {
    this.#http = http;
    this.#overview = overview;
  }

  get open(): boolean {
    return this.#open;
  }

  get #nros2(): boolean {
    return isNros2(this.#overview.version);
  }

  #guard(): void {
    if (!this.#open) throw new DriverSessionClosedError();
  }

  async identify(): Promise<DriverIdentity> {
    this.#guard();
    return { model: this.#overview.model, softwareVersion: this.#overview.version, hardwareVersion: await this.#hardwareVersion(), ...(this.#nros2 ? {} : { variant: NRADIO_NROS1_VARIANT }) };
  }

  /**
   * The cellular module's hardware version through its bridge (`/api/device/information`,
   * `<HardwareVersion>`, notes library A table 3.2 row 8); `null` on a router without the bridge.
   */
  async #hardwareVersion(): Promise<string | null> {
    const res = await this.#http.request({ method: "GET", path: DEVICE_INFO, ...reading(DEVICE_INFO) }).catch(() => null);
    if (!res || res.status !== 200 || parseXmlError(res.text)) return null;
    return labelOf(getXmlTag(res.text, "HardwareVersion"));
  }

  async telemetry(): Promise<DriverTelemetry> {
    this.#guard();
    const runtime = await this.#http.getJson(RUNTIME, reading(RUNTIME));
    const t = parseNradioTelemetry(runtime, this.#overview);
    this.#module = runtimeOf(runtime).cpe;
    // The overview rides on the same session; a firmware without it keeps its readings
    const overview = await this.#http.getJson(OVERVIEW_STATUS, reading(OVERVIEW_STATUS)).catch(() => null);
    return overview === null ? t : withNradioOverview(t, overview);
  }

  async neighbours(): Promise<DriverNeighbour[]> {
    this.#guard();
    let failure: CpeAnswerFormatError;
    try {
      const list = parseNradioNeighbours(await this.#http.getJson(SCAN, reading(SCAN)));
      if (list !== null) return list;
      failure = new CpeAnswerFormatError("GET scaninfo: no neighbour list");
    } catch (err) {
      if (!(err instanceof CpeAnswerFormatError)) throw err;
      failure = err;
    }
    const list = await this.#statusNeighbours();
    if (list === null) throw failure;
    return list;
  }

  /**
   * The cells around as the router's cellular status lists them: what the module measures right now.
   * The router's own scan finds more but may take a minute, and this read also runs in the
   * background, so it is never started here (`scanNeighbors` is the write that does).
   */
  async #statusNeighbours(): Promise<DriverNeighbour[] | null> {
    const { cpe } = runtimeOf(await this.#http.getJson(RUNTIME, reading(RUNTIME)));
    const [iface, sim] = [textOf(cpe["name"]), textOf(cpe["simno"]) ?? "1"];
    return iface === null ? null : parseNradioNeighbours(await this.#cellInfo(iface, sim));
  }

  /**
   * Have the router scan (NROS 2, as the C2000 MAX's own scan page asks): one request, `force` so that it
   * scans instead of handing out a list it kept. The answer carries the list, or an empty one when the scan
   * outlasted it; from then on only the question whether it is done goes out.
   */
  async scanNeighbors(check: WriteCheck, wait: DriverWait): Promise<DriverNeighbour[]> {
    this.#guard();
    const iface = await this.#iface();
    if (iface === null) throw new CpeControlValidationError("This router named no cellular module to scan with, or runs the first generation of NROS, whose scan is on no record: nothing was sent to it");
    const since = Date.now();
    let failure: unknown = null;
    noteSent(check, FAMILY, CELL_SCAN);
    try {
      const answer = await this.#postScan(CELL_SCAN, [["model", iface], ["force", "1"]], SCAN_ANSWER_MS);
      const found = scanList(answer, CELL_SCAN);
      if (found !== null && found.length > 0) return found;
    } catch (err) {
      if (this.#http.cut.aborted || err instanceof CpeApiError) throw err;
      failure = err;
    }
    for (let ask = 0; ask < SCAN_LIMIT_MS / SCAN_CHECK_PAUSE_MS && Date.now() - since < SCAN_LIMIT_MS; ask += 1) {
      await wait.sleep(SCAN_CHECK_PAUSE_MS);
      const answer = await this.#optional(() => this.#postScan(CELL_SCAN_CHECK, [["model", iface]], SCAN_CHECK_ANSWER_MS));
      if (answer === null) continue;
      // It answers: whatever happened to the first request, the scan is on
      failure = null;
      // Not zero: not done yet
      if (intOf(fieldOf(fieldOf(answer, "result"), "code")) === 0) return parseNradioNeighbours(answer) ?? [];
    }
    if (failure !== null) throw failure;
    return [];
  }

  async #postScan(path: string, fields: ReadonlyArray<readonly [string, string]>, timeoutMs: number): Promise<unknown> {
    const res = await this.#http.request({ method: "POST", path, body: new URLSearchParams(fields.map(([k, v]) => [k, v])).toString(), contentType: "application/x-www-form-urlencoded; charset=UTF-8", referer: REFERER, redirect: "manual", timeoutMs });
    // A gateway's 5xx is a page that ran out of time, not a refusal
    if (res.status < 500) this.#accepted(res, path);
    return jsonAnswer(res, `POST ${path}`);
  }

  /** The status of one module and SIM card (`null`: no answer FengSui can read). */
  async #cellInfo(iface: string, sim: string): Promise<unknown> {
    return this.#optional(async () => this.#http.postForm(CELL_INFO, [["model", iface], ["sim_id", sim], ["earfcn", "1"], ["sim", "1"]], reading(CELL_INFO)));
  }

  /** `null` for a read that failed; a session that is over ends the work. */
  async #optional<T>(read: () => Promise<T>): Promise<T | null> {
    try {
      return await read();
    } catch (err) {
      if (this.#http.cut.aborted) throw err;
      return null;
    }
  }

  /** A page of the router's web interface, `null` where the router has none (then not asked again). */
  async #webPage(path: string): Promise<string | null> {
    this.#guard();
    if (this.#absent.has(path)) return null;
    const began = Date.now();
    const res = await this.#optional(() => this.#http.request({ method: "GET", path, referer: OVERVIEW, redirect: "manual" }));
    this.#readMs = Date.now() - began;
    if (res === null) this.#unread.add(path);
    else this.#unread.delete(path);
    if (res !== null && res.status !== 200) this.#absent.add(path);
    return res?.status === 200 ? res.text : null;
  }

  async #lockPage(): Promise<LockPageState | null> {
    const html = await this.#webPage(LOCK_PAGE);
    const page = html === null ? null : parseNradioLockPage(html);
    if (!page) return null;
    this.#pageToken = page.token;
    return lockPageState(page, parseNradioCells(await this.#cellInfo(page.iface, page.sim)));
  }

  async #modePage(): Promise<NradioModePage | null> {
    const html = await this.#webPage(MODE_PAGE);
    const page = html === null ? null : parseNradioModePage(html);
    if (page) this.#pageToken = page.token;
    return page;
  }

  /** The bridge's `net-mode`, `null` where the router has no bridge or it did not answer. */
  async #bridge(): Promise<string | null> {
    if (this.#absent.has(NET_MODE)) return null;
    const res = await this.#optional(() => this.#http.request({ method: "GET", path: NET_MODE, ...reading(NET_MODE) }));
    if (res !== null && res.status !== 200) this.#absent.add(NET_MODE);
    return res?.status === 200 && !parseXmlError(res.text) && getXmlTag(res.text, "NetworkMode") !== null ? res.text : null;
  }

  /**
   * The request token of this session: the overview's, or that of a settings page where the
   * overview carries none (the router hands out one per login, the same on every page).
   */
  async #token(): Promise<string> {
    const known = this.#overview.token ?? this.#pageToken;
    if (known !== null) return known;
    await this.#modePage();
    // The SIM page's script carries it as well
    if (this.#pageToken === null) this.#pageToken = scriptToken((await this.#webPage(SIM_PAGE)) ?? "");
    if (this.#pageToken === null) throw new CpeAnswerFormatError("The router's overview and settings pages named no request token: nothing was written");
    return this.#pageToken;
  }

  async #netMode(): Promise<string> {
    const res = await this.#http.request({ method: "GET", path: NET_MODE, ...reading(NET_MODE) });
    if (res.status !== 200) throw new CpeAnswerFormatError(`GET ${NET_MODE}: HTTP ${res.status}`);
    const error = parseXmlError(res.text);
    if (error) throw new CpeApiError(error.code, `GET ${NET_MODE}`);
    return res.text;
  }

  async lockState(): Promise<DriverLockState> {
    this.#guard();
    return this.#locksFrom(await this.#lockPage());
  }

  async #locksFrom(page: LockPageState | null): Promise<DriverLockState> {
    if (!page) return parseNradioLockState(await this.#netMode());
    const mode = await this.#modePage();
    const bridge = await this.#bridge();
    return joinedLocks(page.locks, mode?.mode ?? null, bridge === null ? null : parseNradioLockState(bridge));
  }

  /**
   * Connected devices, as the router's own client page reads them (`client/all_list`, notes library A
   * table 3.1 row 5): `result.client`, each with `mac`, `hostname`, `type` (`wired`, or Wi-Fi with
   * `frequency`, `ssid`, `rssi`) and `exsit` (`1`: connected now; the page lists no other).
   */
  async hosts(): Promise<DriverHost[]> {
    this.#guard();
    const list = fieldOf(fieldOf(await this.#http.getJson(CLIENTS, { referer: REFERER }), "result"), "client");
    if (!Array.isArray(list)) throw new SectionUnavailableError("The device list", null);
    return list
      .filter(isPlainObject)
      .filter((client) => intOf(client["exsit"]) === 1)
      .map((client) => ({ mac: textOf(client["mac"]) ?? "", name: labelOf(client["hostname"]), ipv4: null, ipv6: [], link: nradioLinkOf(client), connectedSec: null, leaseSec: null, rssiDbm: numberOf(client["rssi"]) }));
  }

  /** The cellular module in use, by the name NROS 2's pages give it (`null`: the status names none, or the first generation, which is asked nothing). */
  async #iface(): Promise<string | null> {
    if (!this.#nros2) return null;
    this.#module ??= runtimeOf(await this.#http.getJson(RUNTIME, { referer: REFERER })).cpe;
    const name = textOf(this.#module["name"]);
    return name !== null && /^[A-Za-z0-9_-]{1,24}$/.test(name) ? name : null;
  }

  readonly #settings: NradioSimPort = {
    http: () => this.#http,
    webPage: (path) => this.#webPage(path),
    submitPage: (check, path, fields) => this.#submitPage(check, path, fields),
    iface: () => this.#iface(),
    module: async () => runtimeOf(await this.#http.getJson(RUNTIME, { referer: REFERER })).cpe,
  };
  readonly #sim = new NradioSim(this.#settings);
  readonly #apn = new NradioApn(this.#settings);

  /** On NROS 2; the first generation has no SMS on record. */
  readonly sms: DriverSms = new NradioSms({ http: () => this.#http, guard: () => this.#guard(), iface: () => this.#iface() });

  /** The module's mobile data switch (`<dataswitch>` `1` on, `0` off; `null`: it named neither, or the router has no bridge: undoing a lock there must not fail on it). */
  async #dataSwitch(): Promise<boolean | null> {
    this.#guard();
    const res = await this.#http.request({ method: "GET", path: DATA_SWITCH, ...reading(DATA_SWITCH) });
    if (res.status === 404) return null;
    if (res.status !== 200) throw new CpeAnswerFormatError(`GET ${DATA_SWITCH}: HTTP ${res.status}`);
    const error = parseXmlError(res.text);
    if (error) throw new CpeApiError(error.code, `GET ${DATA_SWITCH}`);
    const value = getXmlTag(res.text, "dataswitch")?.trim();
    return value === "1" ? true : value === "0" ? false : null;
  }

  /**
   * Mobile data through the module's bridge (notes library A, table 3.2 rows 13 and 14): the switch is
   * read and written at `/api/dialup/mobile-dataswitch`, and toggling it is how the notes redial.
   * Switching off waits for the cellular link (`cpe_4.up`) to go down before the read-back.
   */
  readonly data: DriverDataLink = {
    enabled: () => this.#dataSwitch(),
    set: async (enabled, check, wait) => {
      await this.#postXml(check, DATA_SWITCH, { dataswitch: enabled ? 1 : 0 });
      if (!enabled) await awaitConnection(async () => (await this.telemetry()).wan.connected, false, wait);
      settleDataSwitch(check, enabled, await this.#dataSwitch().catch(() => null));
    },
  };

  /**
   * Switch the antenna through the module's bridge, then read the setting back where the bridge
   * answers it the HiLink way (`GET antenna_set_type`, `<antennasettype>`); a bridge that does not
   * leaves the read-back unknown.
   */
  async setAntennaMode(mode: AntennaModeName, check: WriteCheck): Promise<number> {
    const code = ANTENNA_CODES[mode];
    await this.#postXml(check, ANTENNA_SET, { antennasettype: code });
    const res = await this.#http.request({ method: "GET", path: ANTENNA_SET, ...reading(ANTENNA_SET) }).catch(() => null);
    const read = res && res.status === 200 && !parseXmlError(res.text) ? (getXmlTag(res.text, "antennasettype")?.trim() ?? null) : null;
    settleCheck(check, read === null || !/^\d$/.test(read) ? null : read === String(code));
    return code;
  }

  /** A write through the module's bridge, with the session's request token; the router must answer `OK`. */
  async #postXml(check: WriteCheck, path: string, data: Record<string, unknown>): Promise<void> {
    this.#guard();
    const token = await this.#token();
    noteSent(check, FAMILY, path);
    const res = await this.#http.request({ method: "POST", path, query: [["token", token]], body: buildXmlRequest(data), contentType: "application/xml; charset=UTF-8", referer: REFERER });
    if (res.status !== 200) throw new CpeApiError(`http${res.status}`, `${path} refused`);
    const error = parseXmlError(res.text);
    if (error) throw new CpeApiError(error.code, `${path} refused`);
    if (getXmlTag(res.text, "response")?.toUpperCase() !== "OK") throw new CpeAnswerFormatError(`${path}: the router did not answer OK`);
  }

  /**
   * `net-mode` with the LTE mask changed, and the NR mask and the mode when asked; what the router
   * reports is sent back as it is, the NR mask under the tag it came with. A module that reports no
   * NR mask gets none: there is no telling which tag it would take.
   */
  async #writeNetMode(check: WriteCheck, write: { lte: ReadonlyArray<number> | "all"; nr: ReadonlyArray<number> | "all" | null; mode: DriverNetworkMode | null }, restore?: DriverRestore): Promise<void> {
    const current = await this.#netMode();
    restore?.recheck(parseNradioLockState(current));
    const networkMode = getXmlTag(current, "NetworkMode");
    const networkBand = getXmlTag(current, "NetworkBand");
    if (!networkMode || !networkBand) throw new CpeAnswerFormatError(`${NET_MODE} named no NetworkMode and NetworkBand to send back; refusing to write guessed values`);
    const nr = nradioNrMask(current);
    if (write.nr !== null && nr === null) throw new CpeControlValidationError("This router's cellular module reports no NR band setting: it locks LTE bands only");
    await this.#postXml(check, NET_MODE, {
      NetworkMode: write.mode === null ? networkMode : NETWORK_MODES[write.mode],
      NetworkBand: networkBand,
      LTEBand: maskOfBands(write.lte),
      ...(nr === null ? {} : { [nr.tag]: write.nr === null ? nr.hex : maskOfBands(write.nr) }),
    });
  }

  /**
   * Time for a write to show, spent only while it does not. A router that takes as long to answer as
   * the pause has had that time by its second read; a third would cost the session the write-back.
   */
  get #settle(): FormSettle {
    return { reads: this.#readMs >= SETTLE_PAUSE_MS ? SETTLE_READS - 1 : SETTLE_READS, pause: () => this.#http.sleep(SETTLE_PAUSE_MS) };
  }

  /** Before a request that starts a run or stands alone: the write's gate once more, where the write has sent something already. */
  #askAgain(check: WriteCheck): void {
    if (check.endpoints.length > 0) askWriteGate(check);
  }

  /**
   * Submit a settings page. Its answer is the page again whatever became of the fields, so only the
   * read-back says whether it took; a page that is not there or refused the token is a refusal.
   */
  async #submitPage(check: WriteCheck, path: string, fields: ReadonlyArray<readonly [string, string]>): Promise<void> {
    noteSent(check, FAMILY, path);
    this.#accepted(await this.#http.request({ method: "POST", path, ...multipartOf(fields), referer: path, redirect: "manual" }), path);
  }

  #accepted(res: LanResponse, path: string): void {
    if (res.status >= 400) throw new CpeApiError(`http${res.status}`, `${path} refused`);
  }

  /** The status page's cell lock, or its release (`cell` `null`). It takes any band lock off. */
  async #sendCellLock(check: WriteCheck, page: NradioLockPage, rat: DriverRat, cell: PageCell | null): Promise<void> {
    noteSent(check, FAMILY, CELL_LOCK);
    const body = new URLSearchParams([
      ["model", page.iface],
      ["sim_id", page.sim],
      ["action", cell ? "1" : "0"],
      ["model_type", rat === "LTE" ? "4" : "5"],
      ["earfcn", cell ? String(cell.arfcn) : ""],
      ["pci", cell?.pci == null ? "" : String(cell.pci)],
      ["band", cell?.band == null ? "" : String(cell.band)],
    ]).toString();
    const res = await this.#http.request({ method: "POST", path: CELL_LOCK, body, contentType: "application/x-www-form-urlencoded; charset=UTF-8", referer: REFERER, redirect: "manual" });
    this.#accepted(res, CELL_LOCK);
    const code = intOf(fieldOf(fieldOf(jsonAnswer(res, `POST ${CELL_LOCK}`), "result"), "code"));
    if (code !== null && code !== 0) throw new CpeApiError(String(code), `${CELL_LOCK} refused`);
  }

  /** The lock page as the place of a write: written back in one submit, whatever it held before. */
  #lockPlace(check: WriteCheck, before: LockPageState): FormReadBack<LockPageState> {
    return {
      read: () => this.#lockPage(),
      unchanged: (state) => state.key === before.key,
      // The status that names the cells did not answer this time: neither locked nor unlocked
      unclear: (state) => state.cells === null && before.cells !== null,
      restore: this.#earlierLocks(check, before),
    };
  }

  /** The submit that puts the lock page back as it was (`null`: the page could not hold it). */
  #earlierLocks(check: WriteCheck, before: LockPageState): (() => Promise<void>) | null {
    const fields = earlierLockFields(before);
    return fields === null ? null : () => this.#submitPage(check, LOCK_PAGE, fields);
  }

  async setBandLock(target: DriverBandLockTarget, check: WriteCheck): Promise<void> {
    const lte = target.lte === "all" ? "all" : checkLockBands("LTE", target.lte, null);
    const nr = target.nr === null || target.nr === "all" ? target.nr : checkLockBands("NR", target.nr, null);
    const wanted: DriverBandLockTarget = { lte, nr, networkMode: target.networkMode };
    const before = await this.#lockPage();
    if (!before || before.page.offered.length === 0) {
      await this.#writeNetMode(check, { lte, nr, mode: target.networkMode }, target.restore);
      return settleBandLock(check, wanted, await this.lockState().catch(() => null));
    }
    target.restore?.recheck(await this.#locksFrom(before));
    const sent = await this.#sendBands(check, before, lte, nr, target.networkMode);
    // The bridge's request carries the mode, which shows only where the mode page holds none of its own;
    // the lock page has no mode, so the mode page is written after it
    if (sent.took === true && target.networkMode !== null && (sent.form === "page" || !(await this.#showsMode(target.networkMode)))) await this.#sendMode(target.networkMode, check);
    settleBandLock(check, wanted, sent.took === null ? null : await this.lockState().catch(() => null));
  }

  /**
   * The band lock in the forms on record: the lock page, then the bridge's masks. Both places are read
   * after each, and the bands are judged as FengSui shows them: what the page holds, else the bridge.
   */
  async #sendBands(check: WriteCheck, before: LockPageState, lte: ReadonlyArray<number> | "all", nr: ReadonlyArray<number> | "all" | null, mode: DriverNetworkMode | null): Promise<FormsResult<BandsState, "page" | "api">> {
    const list = bandListFor(before.page, lte, nr);
    // A place that could not be read beforehand could not be read back either: its form is left out
    const bridge = await this.#bridge();
    const earlier = bridge === null ? null : bridgeState(bridge);
    const shown = (state: BandsState): boolean | null => bandsShown(state, { lte, nr }, earlier !== null);
    const already = shown({ page: before, bridge: earlier }) === true;
    const cellsUnread = ({ page }: BandsState): boolean => page.cells === null && before.cells !== null;
    const read = async (): Promise<BandsState | null> => {
      const page = await this.#lockPage();
      const text = page === null || bridge === null ? null : await this.#bridge();
      return page && { page, bridge: text === null ? null : bridgeState(text) };
    };
    // A lock the page holds is what counts, whatever the bridge is told: the page goes first then
    const held = before.page.freq !== "" || before.cells?.LTE.locked === true || before.cells?.NR.locked === true;
    const forms: Array<WrittenForm<BandsState, "page" | "api">> = [];
    // Bands that read as asked all along, with the cells unread, do not show that the page took anything
    if (list !== null) forms.push({ name: "page", endpoint: LOCK_PAGE, send: () => this.#submitPage(check, LOCK_PAGE, bandLockFields(before.page, list)), took: (state) => shown(state) === true && !(already && cellsUnread(state)) });
    if (bridge !== null && earlier && (nr === null || earlier.locks.nrBands !== null)) {
      const back = sentBack(bridge);
      forms.push({
        name: "api",
        endpoint: NET_MODE,
        send: () => this.#writeNetMode(check, { lte, nr, mode }),
        took: (state) => state.bridge !== null && shown(state) === true && (mode === null || state.bridge.locks.networkMode === mode),
        own: {
          read,
          unchanged: (state) => state.bridge?.key === earlier.key,
          unclear: (state) => state.bridge === null,
          restore: back === null ? null : () => this.#postXml(check, NET_MODE, back),
        },
      });
    }
    if (forms.length === 0) throw new CpeControlValidationError("The router's band lock page cannot hold these bands: it does not offer one of them, or takes one band at a time. Nothing was written");
    return sendInForms<BandsState, "page" | "api">({
      endpoint: LOCK_PAGE,
      check,
      forms: held ? forms : formsInOrder(check, "band-lock", forms),
      onForm: tookForm(check, "band-lock"),
      settle: this.#settle,
      read,
      unchanged: (state) => state.page.key === before.key,
      unclear: (state) => shown(state) === null || (cellsUnread(state) && state.page.page.freq === before.page.freq),
      restore: this.#earlierLocks(check, before),
    });
  }

  /** The mode page with the bridge's code beside it (`null`: the page could not be read). */
  async #modeState(): Promise<ModeState | null> {
    const page = await this.#modePage();
    return page && { page, code: modeCode(await this.#bridge()) };
  }

  /** Whether the mode page leaves the mode to the bridge, or names this one itself. */
  async #showsMode(mode: NetworkMode): Promise<boolean> {
    const page = await this.#modePage();
    return page === null || page.mode === "auto" || page.mode === mode;
  }

  /**
   * The network mode in the forms on record: the mode page, then the bridge's codes. For a router whose
   * mode page can be read (`null`: it cannot, and nothing was sent). Both places are read after each
   * form, and the mode is judged as FengSui shows it.
   */
  async #sendMode(mode: NetworkMode, check: WriteCheck): Promise<FormsResult<ModeState, "page" | "api"> | null> {
    const page = await this.#modePage();
    if (!page) return null;
    const value = pageModeValue(page, mode);
    const code = SELECTABLE_MODES[mode];
    const bridge = await this.#bridge();
    const back = bridge === null ? null : sentBack(bridge);
    const earlier = modeCode(bridge);
    // The page holds no mode, and the bridge that would say was not read this time
    const unclear = (state: ModeState): boolean => state.page.mode === "auto" && state.code === null && bridge !== null;
    const took = (state: ModeState): boolean => !unclear(state) && modeShown(state) === mode;
    const read = (): Promise<ModeState | null> => this.#modeState();
    const forms: Array<WrittenForm<ModeState, "page" | "api">> = [];
    if (value !== null) forms.push({ name: "page", endpoint: MODE_PAGE, send: () => this.#submitPage(check, MODE_PAGE, modeFields(page, value)), took });
    if (back !== null && code !== undefined) {
      forms.push({
        name: "api",
        endpoint: NET_MODE,
        send: () => this.#postXml(check, NET_MODE, { ...back, NetworkMode: code }),
        took: (state) => state.code !== null && took(state),
        own: { read, unchanged: (state) => state.code === earlier, unclear: (state) => state.code === null, restore: () => this.#postXml(check, NET_MODE, back) },
      });
    }
    if (forms.length === 0) throw new CpeControlValidationError(`This router offers no "${mode}" network mode`);
    this.#askAgain(check);
    return sendInForms<ModeState, "page" | "api">({
      endpoint: MODE_PAGE,
      check,
      // Another mode held by the page is the one in force, whatever the bridge is told: the page goes first then
      forms: page.mode === "auto" || page.mode === mode ? formsInOrder(check, "network-mode", forms) : forms,
      onForm: tookForm(check, "network-mode"),
      settle: this.#settle,
      read,
      unchanged: (state) => state.page.value === page.value,
      unclear,
      restore: () => this.#submitPage(check, MODE_PAGE, modeFields(page, page.value)),
    });
  }

  /**
   * The network mode as a setting of its own: `net-mode` with the mode changed and everything else
   * the module reports sent back as it is. 3G only and 2G only are offered where `net-mode-list`
   * names them.
   */
  readonly cellular: DriverCellular = {
    read: async () => {
      this.#guard();
      const own = this.#nros2 ? { ...(await this.#sim.read()), ...(await this.#apn.read()) } : {};
      const page = await this.#modePage();
      if (page) {
        const bridge = await this.#bridge();
        return {
          ...own,
          networkMode: modeShown({ page, code: modeCode(bridge) }),
          // A mode either place can write; the bridge's own list is not asked for
          networkModes: [...new Set([...page.modes, ...(bridge === null ? [] : nradioModesOffered(null))])],
        };
      }
      const list = await this.#http.request({ method: "GET", path: NET_MODE_LIST, ...reading(NET_MODE_LIST) }).catch(() => null);
      return {
        ...own,
        networkMode: nradioModeOf(getXmlTag(await this.#netMode(), "NetworkMode")),
        networkModes: nradioModesOffered(list && list.status === 200 && !parseXmlError(list.text) ? list.text : null),
      };
    },
    setSimSlot: (slot, check) => this.#sim.set(slot, check),
    setApn: (choice, check) => this.#apn.set(choice, check),
    restoreApn: (restore, check) => this.#apn.restore(restore, check),
    setNetworkMode: async (mode, check) => {
      const code = SELECTABLE_MODES[mode];
      if (code === undefined) throw new CpeControlValidationError(`This router has no "${mode}" network mode`);
      const sent = await this.#sendMode(mode, check);
      if (sent) return settleCheck(check, sent.took);
      const current = await this.#netMode();
      const networkBand = getXmlTag(current, "NetworkBand");
      const lteBand = getXmlTag(current, "LTEBand");
      if (!networkBand || !lteBand) throw new CpeAnswerFormatError(`${NET_MODE} named no NetworkBand and LTEBand to send back; refusing to write guessed values`);
      const nr = nradioNrMask(current);
      await this.#postXml(check, NET_MODE, { NetworkMode: code, NetworkBand: networkBand, LTEBand: lteBand, ...(nr === null ? {} : { [nr.tag]: nr.hex }) });
      const after = await this.#netMode().catch(() => null);
      // A mode page that did not answer before may hold a mode of its own, which would be the one shown
      const page = this.#unread.has(MODE_PAGE) ? await this.#modePage() : null;
      if (after === null || this.#unread.has(MODE_PAGE)) return settleCheck(check, null);
      settleCheck(check, page === null ? modeCode(after) === code : modeShown({ page, code: modeCode(after) }) === mode);
    },
  };

  /**
   * A channel without a PCI (`lock-freq` with `enable` 1, notes table 5.5): the router stays on that
   * channel and picks the cell itself. 5G names its band as well.
   */
  async setFrequencyLock(target: DriverFrequencyLockTarget, check: WriteCheck): Promise<void> {
    const t = checkCellLock({ ...target, pci: 0 });
    const scs = t.scsKhz === null ? null : [15, 30, 60, 120, 240].indexOf(t.scsKhz);
    await this.#postXml(check, LOCK_FREQ, { mode: t.rat === "LTE" ? 0 : 1, enable: 1, ...(scs !== null && scs >= 0 ? { scstype: scs } : {}), freq: t.arfcn, band: t.band, cellid: 0 });
    // Only the independent bands and mode can be read. The channel remains unknown.
    settleCellLock(check, target, await this.#locksWithoutCells(), "unreported");
  }

  /** After a lock on the bridge: the settings pages do not see it, so what they say of cells is no answer. */
  async #locksWithoutCells(): Promise<DriverLockState | null> {
    const locks = await this.lockState().catch(() => null);
    return locks && { ...locks, lteCell: null, nrCell: null };
  }

  /**
   * A cell: the status page's `earfcn_lock`, then the lock page's own fields, both read back from the
   * cell locks the router keeps. The bridge's `lock-freq` goes last and only where the pages did not
   * take it, since the bridge has no read-back for it. The router's own forms take a band lock off with
   * the cell lock; one that did not take is followed by the earlier bands being written back.
   */
  async setCellLock(target: DriverCellLockTarget, check: WriteCheck): Promise<void> {
    const t = checkCellLock(target);
    const before = await this.#lockPage();
    if (!before?.cells) {
      await this.#bridgeCellLock(t, check);
      return settleCellLock(check, target, await this.#locksWithoutCells(), "unreported");
    }
    const { page, cells } = before;
    const bridge = await this.#bridge();
    const cell: PageCell = { band: t.band, arfcn: t.arfcn, pci: t.pci };
    const other = t.rat === "LTE" ? "NR" : "LTE";
    const kept = lockedCell(cells[other]);
    // The page drops a lock it is not sent; where it holds one kind only, the new cell replaces it
    const fields = (kept && cellLockFields(page, { [t.rat]: cell, [other]: kept })) ?? cellLockFields(page, { [t.rat]: cell });
    const took = ({ locks }: LockPageState): boolean => {
      const read = t.rat === "LTE" ? locks.lteCell : locks.nrCell;
      return read?.locked === true && read.arfcn === t.arfcn && read.pci === t.pci && (read.band === null || read.band === t.band);
    };
    const forms: Array<WrittenForm<LockPageState, "route" | "page">> = [{ name: "route", endpoint: CELL_LOCK, send: () => this.#sendCellLock(check, page, t.rat, cell), took }];
    if (fields !== null) forms.push({ name: "page", endpoint: LOCK_PAGE, send: () => this.#submitPage(check, LOCK_PAGE, fields), took });
    const place = this.#lockPlace(check, before);
    let sent: FormsResult<LockPageState, "route" | "page">;
    try {
      sent = await sendInForms<LockPageState, "route" | "page">({ endpoint: CELL_LOCK, check, forms: formsInOrder(check, "cell-lock", forms), onForm: tookForm(check, "cell-lock"), settle: this.#settle, ...place });
    } catch (err) {
      // Refused, with the setting as it was: the bridge is still to try, where the router has one
      if (bridge === null || this.#http.cut.aborted || !(err instanceof CpeApiError) || check.forms?.at(-1)?.result === "unknown") throw err;
      return this.#lastCellLock(t, check);
    }
    if (sent.took === false && bridge !== null && place.unchanged(sent.state)) return this.#lastCellLock(t, check);
    settleCellLock(check, target, sent.took === null ? null : await this.lockState().catch(() => null));
  }

  /** The bridge's cell lock after the pages' forms: whether it took cannot be read back. */
  async #lastCellLock(t: DriverCellLockTarget, check: WriteCheck): Promise<void> {
    askWriteGate(check);
    const place: FormReadBack<true> = { read: async () => ((await this.#bridge()) === null ? null : true), unchanged: () => true, unclear: () => true, restore: null };
    await sendInForms<true, "api">({ endpoint: LOCK_FREQ, check, forms: [{ name: "api", send: () => this.#bridgeCellLock(t, check), took: () => false }], ...place });
    settleCellLock(check, t, await this.#locksWithoutCells(), "unreported");
  }

  async #bridgeCellLock(t: DriverCellLockTarget, check: WriteCheck): Promise<void> {
    const scs = t.scsKhz === null ? null : [15, 30, 60, 120, 240].indexOf(t.scsKhz);
    await this.#postXml(check, LOCK_FREQ, {
      mode: t.rat === "LTE" ? 0 : 1,
      enable: 2,
      ...(scs !== null && scs >= 0 ? { scstype: scs } : {}),
      freq: t.arfcn,
      band: t.band,
      cellid: t.pci,
    });
  }

  async unlockAll(check: WriteCheck, restore?: DriverRestore, canResetMode = () => true): Promise<void> {
    const page = await this.#lockPage();
    const before = await this.#locksFrom(page);
    restore?.recheck(before, "single-radio");
    const cells = restore?.cells;
    let resetMode = !cells && before.networkMode !== null && before.networkMode !== "auto" && canResetMode();
    // The NR bands are unlocked where the module reports them
    const nrReported = before.nrBands !== null;
    if (page) await this.#unlockPage(check, page, cells);
    // The mode page is a write of its own: it asks again whether the mode may be changed
    resetMode &&= canResetMode();
    if (page && resetMode && (await this.#modePage())?.mode !== "auto") await this.#sendMode("auto", check);
    // Read once the mode is done: its forms may have written the bridge as well
    const bridge = page ? await this.#bridge() : null;
    resetMode &&= canResetMode();
    // A router with settings pages and no bridge has nothing more to unlock
    if (!page || bridge !== null) {
      const locks = bridge === null ? before : parseNradioLockState(bridge);
      const nrMask = locks.nrBands !== null;
      const mode = resetMode && locks.networkMode !== null && locks.networkMode !== "auto";
      if (!cells && (!ALL_OPEN(locks) || mode)) {
        this.#askAgain(check);
        await this.#writeNetMode(check, { lte: "all", nr: nrMask ? "all" : null, mode: mode ? "auto" : null }, page ? undefined : restore);
      }
      for (const side of [0, 1]) {
        if (cells && !cells.includes(side === 0 ? "LTE" : "NR")) continue;
        this.#askAgain(check);
        await this.#postXml(check, LOCK_FREQ, { mode: side, enable: 0, freq: 0, band: 0, cellid: 0 });
      }
    }
    const after = await this.lockState().catch(() => null);
    // The cells were read before and are not now: whether their locks are off is not known
    const unread = page?.cells != null && after?.lteCell === null;
    settleUnlock(check, unread ? null : after, { nr: nrReported, mode: resetMode, cells });
  }

  /**
   * Take the locks off the settings pages hold: all of them, or those of `rats` only. Nothing is sent
   * where they hold none, since each of these writes takes the cellular link down for a moment.
   */
  async #unlockPage(check: WriteCheck, before: LockPageState, rats?: ReadonlyArray<DriverRat>): Promise<void> {
    const { page, cells } = before;
    const held = (["LTE", "NR"] as const).filter((rat) => cells?.[rat].locked === true);
    const release = rats ? held.filter((rat) => rats.includes(rat)) : held;
    if (release.length === 0 && (rats || page.freq === "")) return;
    const stay = held.filter((rat) => !release.includes(rat));
    const [only] = stay;
    const kept = only && lockedCell(cells?.[only]);
    const fields = only ? kept && cellLockFields(page, { [only]: kept }) : page.offered.length > 0 ? bandLockFields(page, "") : null;
    const took = ({ locks }: LockPageState): boolean => {
      const open = (rat: DriverRat): boolean => (rat === "LTE" ? locks.lteCell : locks.nrCell)?.locked === false;
      return release.every(open) && (rats !== undefined || ALL_OPEN(locks));
    };
    const forms: Array<WrittenForm<LockPageState, "route" | "page">> = [];
    // `earfcn_lock` releases one kind of cell at a time, and the band lock with it
    const route: WrittenForm<LockPageState, "route" | "page"> = {
      name: "route",
      endpoint: CELL_LOCK,
      send: async () => {
        for (const rat of release.length > 0 ? release : (["NR"] as const)) await this.#sendCellLock(check, page, rat, null);
      },
      took,
    };
    if (fields) forms.push({ name: "page", endpoint: LOCK_PAGE, send: () => this.#submitPage(check, LOCK_PAGE, fields), took });
    if (cells) forms.push(route);
    if (forms.length === 0) return;
    await sendInForms<LockPageState, "route" | "page">({ endpoint: LOCK_PAGE, check, forms: formsInOrder(check, "unlock", forms), onForm: tookForm(check, "unlock"), settle: this.#settle, ...this.#lockPlace(check, before) });
  }

  async reboot(check: WriteCheck): Promise<void> {
    this.#guard();
    const token = await this.#token();
    noteSent(check, FAMILY, REBOOT);
    const res = await this.#http.request({ method: "POST", path: REBOOT, query: [["token", token]], body: buildXmlRequest({ Control: 1 }), contentType: "application/xml; charset=UTF-8", referer: REFERER, redirect: "manual" });
    if (res.status >= 400) throw new CpeApiError(`http${res.status}`, "reboot refused");
    settleRestart(check);
    this.#open = false;
  }

  async logout(): Promise<void> {
    if (!this.#open) return;
    this.#open = false;
    await this.#http.request({ method: "GET", path: LOGOUT, referer: REFERER, redirect: "manual" });
  }
}

function hasSysauth(http: LanHttp): boolean {
  return http.cookie("sysauth") !== undefined || http.cookie("sysauth_http") !== undefined || http.cookie("sysauth_https") !== undefined;
}

export const nradioProtocol: DriverProtocol = {
  family: FAMILY,

  async detect(http: LanHttp): Promise<boolean> {
    const res = await http.request({ method: "GET", path: LOGIN, referer: LOGIN, redirect: "manual" });
    if (res.status !== 200 && res.status !== 302) return false;
    // NROS mounts its pages under /cgi-bin/luci/nradio: plain OpenWrt has no such path
    return `${res.location ?? ""} ${res.text.slice(0, 262_144)}`.toLowerCase().includes("nradio");
  },

  async login(http: LanHttp, credentials: DriverCredentials): Promise<DriverSessionHandle> {
    // The form POST, never the password in a query string; the cookie comes with the redirect
    const res = await http.request({
      method: "POST",
      path: LOGIN,
      body: new URLSearchParams([
        ["luci_username", credentials.username || "root"],
        ["luci_password", credentials.password],
      ]).toString(),
      contentType: "application/x-www-form-urlencoded",
      referer: LOGIN,
      redirect: "manual",
    });
    if (!hasSysauth(http)) {
      if (res.status === 403 || res.text.includes("密码错误") || res.text.includes("Invalid password") || res.text.includes("luci_password")) throw wrongPassword("the router refused the password");
      throw loginUnplaced(`login answered HTTP ${res.status} without a session`);
    }
    try {
      const page = await http.request({ method: "GET", path: OVERVIEW, referer: REFERER });
      if (page.status !== 200) throw new CpeAnswerFormatError(`GET overview: HTTP ${page.status}`);
      return new NradioSession(http, parseNradioOverview(page.text));
    } catch (err) {
      // The router handed out its session cookie: the page's logout is tried once, so it does not keep the seat
      await http.request({ method: "GET", path: LOGOUT, referer: REFERER, redirect: "manual" }).catch(() => undefined);
      throw err;
    }
  },
};

/**
 * The overview of notes library A (`/cgi-bin/luci/nradio/system/overview_status`): `system.uptime`
 * seconds, `system.cpu_usage` (or `cpu`) and `system.mem_usage` (or `memory`) percentages, and the
 * module's `imei`, `imsi`, `iccid`, `msisdn` (each under `modem`, or at the top). The notes give these
 * keys in their reader's code only, so anything else in the answer is left alone.
 */
export function withNradioOverview(t: DriverTelemetry, answer: unknown): DriverTelemetry {
  if (!isPlainObject(answer)) return t;
  const sys = isPlainObject(answer["system"]) ? answer["system"] : answer;
  const modem = isPlainObject(answer["modem"]) ? answer["modem"] : answer;
  const system: SystemStatus = {
    uptimeSec: nonNegativeOf(sys["uptime"]),
    cpuPercent: percentValue(sys["cpu_usage"] ?? sys["cpu"]),
    memoryPercent: percentValue(sys["mem_usage"] ?? sys["memory"]),
  };
  return {
    ...t,
    ids: { imei: imeiOf(modem["imei"] ?? answer["imei"]), imsi: imsiOf(modem["imsi"] ?? answer["imsi"]), iccid: iccidOf(modem["iccid"] ?? answer["iccid"]), msisdn: msisdnOf(modem["msisdn"] ?? modem["phone_number"]) },
    status: { system },
  };
}
