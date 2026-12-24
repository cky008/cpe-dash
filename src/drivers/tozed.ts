import type { NetworkMode, UssdAnswer, UssdRequest } from "../cellular.ts";
import { CpeControlValidationError } from "../control-error.ts";
import { CpeAnswerFormatError, CpeApiError } from "../session-errors.ts";
import { SectionUnavailableError } from "../cpe-domain.ts";
import { type WriteCheck, settleCheck } from "../device-access.ts";
import type { SmsCounters, SmsWireMessage } from "../sms/types.ts";
import { bandsToHex, checkCellLock, checkLockBands } from "./bands.ts";
import { hexToBands } from "../band-mask.ts";
import { neighbourOf, servingModeOf } from "./cells.ts";
import type { DriverCredentials, DriverProtocol } from "./client.ts";
import { DriverLoginMethodError, DriverSessionClosedError, loginLocked, loginUnplaced, sha256Hex, wrongPassword } from "./login.ts";
import { acceptedLockStep, awaitConnection, noteSent, settleBandLock, settleCellLock, settleDataSwitch, settleRestart, settleUnlock } from "./readback.ts";
import { dateOfParts, settleSmsListing, textOfUcs2Hex, wireMessage } from "./sms.ts";
import { settleNothingToRead } from "./cellular.ts";
import { USSD_POLLS, USSD_POLL_MS, emptyUssd, settleUssd, ussdText } from "../protocols/ussd.ts";
import { cellHasData } from "./snapshot.ts";
import { type CellLockState, type DriverCell, type DriverNeighbour, type DriverNetworkMode, emptyCell } from "../protocols/readings.ts";
import { type LanHttp, jsonAnswer } from "../protocols/transport.ts";
import type { DriverRestore, DriverBandLockTarget, DriverCellLockTarget, DriverCellular, DriverDataLink, DriverIdentity, DriverLockState, DriverSessionHandle, DriverSms, DriverSmsSendOptions, DriverSmsSendOutcome, DriverTelemetry, DriverWait } from "./types.ts";
import {
  arfcnOf,
  bandOf,
  fieldOf,
  identityOf,
  intOf,
  isPlainObject,
  labelOf,
  megabytesToBytes,
  mhzOf,
  numberOf,
  operatorOfPlmn,
  pciOf,
  plmnCodeOf,
  rowsOf,
  rsrpOf,
  rsrqOf,
  sinrOf,
  smallIntOf,
  temperatureOf,
  textOf,
} from "../protocols/values.ts";

/**
 * Tozed / ZLT routers (China Unicom VN007, ZLT X21, X28, S10G…): every call is a `POST` of JSON
 * `{cmd, method, language, sessionId, ...}` to `/cgi-bin/http.cgi`. The login takes a one-time
 * token (`cmd 232`) and sends SHA-256 of token + password (`cmd 100`), which returns the session id
 * later calls carry. Readings: `205` signal and traffic, `207` board and temperature, `282` nearby
 * cells; settings: `218` network mode (`256` on an X28 PRO), `161` band masks (bare lowercase hexadecimal), `160` cell
 * locks. Every write carries the token `233` hands out right before it, as the router's page sends
 * it. The answers some operator builds wrap in AES are not supported (no documented key).
 *
 * SMS: `12` lists a box page by page (`subcmd` 0 the inbox, 1 the sent box) as comma-separated
 * Base64 entries, each `index read-flag number date time text`; `13` sends, with the text as Base64
 * and the write token `233` hands out. No command to mark a message read is on record, so FengSui
 * keeps the read state itself; a received message is deleted with `cmd 14`.
 */

const FAMILY = "tozed" as const;
const PATH = "/cgi-bin/http.cgi";
/** The session id the login request itself carries, as the router's page sends it. */
export const TOZED_LOGIN_SESSION = "b854a90669ca1d59e59931d6bca2f02f86e0be95000f2013e5858f16c8df19d4";
const SESSION_ID = /^[0-9A-Fa-f]{16,128}$/;

export function tozedLoginPassword(token: string, password: string): string {
  return sha256Hex(`${token}${password}`);
}

/** One call; `null`: the router answered with no body at all, which only means something to a caller that knows the command. */
async function callOrEmpty(http: LanHttp, sessionId: string, cmd: number, method: "GET" | "POST", params: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const body = JSON.stringify({ cmd, method, ...params, language: "CN", sessionId });
  const res = await http.request({ method: "POST", path: PATH, body, contentType: "application/json; charset=UTF-8", referer: "/" });
  if (res.status >= 200 && res.status < 300 && res.text.trim() === "") return null;
  const answer = jsonAnswer(res, `POST ${PATH}`);
  if (!isPlainObject(answer)) throw new CpeAnswerFormatError(`cmd ${cmd}: not an object`);
  return answer;
}

async function call(http: LanHttp, sessionId: string, cmd: number, method: "GET" | "POST", params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const answer = await callOrEmpty(http, sessionId, cmd, method, params);
  if (answer === null) throw new CpeAnswerFormatError(`cmd ${cmd}: the answer is empty`);
  return answer;
}

/** The router answered, but not with this reading: the firmware lacks it, or keeps it elsewhere. */
function unreadable(err: unknown): boolean {
  return err instanceof CpeApiError || err instanceof CpeAnswerFormatError;
}

const SIGNED_OUT = "the router says FengSui is no longer signed in; it signs in again next time";
const BAD_TOKEN = "the router did not take the write token this request carried";
/** What a refusal's `message` means to a person, for the ones on public record; a message not listed is left out, as it may hold anything. */
const REFUSALS: Readonly<Record<string, string>> = {
  LIMITED_ACCESS:
    "the account FengSui signs in with has too few rights for this: use another one in FengSui settings → Router (some firmware, such as an X28 PRO's, is reported to lock cells for the root account only)",
  NO_AUTH: SIGNED_OUT,
  LOGIN_TIMEOUT: SIGNED_OUT,
  "TOKEN ERROR": BAD_TOKEN,
  "INVALID CSRF TOKEN": BAD_TOKEN,
  BUSY: "the router is busy; try again later",
  "PARAMETERS OF THE CMD CAN'T IDENTIFY": "this firmware does not know this command",
};

function requireSuccess(answer: Record<string, unknown>, cmd: number): void {
  if (fieldOf(answer, "success") === true) return;
  const said = textOf(fieldOf(answer, "message"))?.toUpperCase() ?? "";
  const meaning = Object.hasOwn(REFUSALS, said) ? `: ${REFUSALS[said]}` : "";
  throw new CpeApiError(`cmd${cmd}`, `cmd ${cmd} refused${meaning}`);
}

/**
 * Writes some firmware answers with no body when they worked: the reboot (`6`, the router is already on
 * its way down) and a band lock that is in place already (`161`: the read-back tells).
 */
const EMPTY_IS_AN_ANSWER: ReadonlySet<number> = new Set([6, 161]);

/** The boxes `cmd 12` lists by `subcmd`. */
const SMS_INBOX = 0;
const SMS_SENT = 1;
/** Sent messages get handles of their own range: each box numbers its messages from the start. */
const SMS_SENT_HANDLE_BASE = 1_000_000;
const SMS_MAX_PAGES = 10;

/**
 * One box page of `cmd 12` (`sms_list`: comma-separated Base64, each `index read-flag number date
 * time text`, the read flag `1` once read) as stored messages. An entry that is not that is left out.
 */
export function parseTozedSmsPage(smsList: unknown, box: typeof SMS_INBOX | typeof SMS_SENT): SmsWireMessage[] {
  if (typeof smsList !== "string" || smsList === "") return [];
  const out: SmsWireMessage[] = [];
  for (const entry of smsList.split(",").slice(0, 500)) {
    const encoded = entry.trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) continue;
    const parts = Buffer.from(encoded, "base64").toString("utf8").split(" ");
    if (parts.length < 5 || !/^\d{1,6}$/.test(parts[0] ?? "")) continue;
    const index = Number.parseInt(parts[0] ?? "", 10);
    out.push(
      wireMessage({
        // Above zero, and apart from the other box's
        index: index + 1 + (box === SMS_SENT ? SMS_SENT_HANDLE_BASE : 0),
        phone: parts[2] ?? "",
        date: dateOfParts(`${parts[3] ?? ""} ${parts[4] ?? ""}`.split(/[-/.:\s]+/)),
        unread: parts[1] !== "1",
        outgoing: box === SMS_SENT,
        content: parts.slice(5).join(" "),
      })
    );
  }
  return out;
}

const MODES: Readonly<Record<DriverNetworkMode, { networkMode: string; mode5g: string }>> = {
  auto: { networkMode: "131", mode5g: "1" },
  nr_sa: { networkMode: "128", mode5g: "1" },
  nr_nsa: { networkMode: "131", mode5g: "0" },
  lte: { networkMode: "3", mode5g: "0" },
};

/** Every pair of the notes' mode table (library A §4.1): the four above, and 3G only. */
const CELLULAR_MODES: Readonly<Partial<Record<NetworkMode, { networkMode: string; mode5g: string }>>> = { ...MODES, wcdma: { networkMode: "11", mode5g: "0" } };

/**
 * The same modes as an X28 PRO takes them, in `cmd 256` with `networkMode` alone, in hexadecimal. Its
 * `218` is the page of dialling, flight mode and carrier aggregation. The two notations share digits
 * but not meanings (`10` is SA here), so a code goes out only on the command it was read from.
 */
const HEX_MODES: Readonly<Partial<Record<NetworkMode, string>>> = { auto: "1C", nr_sa: "10", nr_nsa: "C", lte: "4", wcdma: "2" };
/** The automatic setting of firmware that includes 3G, with and without SA: read as automatic, not written. */
const OTHER_AUTO: ReadonlySet<string> = new Set(["1E", "E"]);

/** Where a router keeps its network mode. */
type ModeCommand = 218 | 256;

function hexModeOf(answer: Record<string, unknown>): NetworkMode | null {
  const code = textOf(answer["networkMode"])?.toUpperCase() ?? "";
  if (OTHER_AUTO.has(code)) return "auto";
  return (Object.entries(HEX_MODES) as Array<[NetworkMode, string]>).find(([, value]) => value === code)?.[0] ?? null;
}

/** The mode `cmd 218` reports, as the network mode setting names it (`null`: a pair the notes do not list). */
export function tozedModeOf(answer: Record<string, unknown>): NetworkMode | null {
  const nm = textOf(answer["networkMode"]);
  const m5 = textOf(answer["mode5g"]);
  return (Object.entries(CELLULAR_MODES) as Array<[NetworkMode, { networkMode: string; mode5g: string }]>).find(([, v]) => v.networkMode === nm && v.mode5g === m5)?.[0] ?? null;
}

/** The modes a band lock can set along: `null` for 3G only, and for one FengSui does not name. */
function lockModeOf(mode: NetworkMode | null): DriverNetworkMode | null {
  return mode !== null && Object.hasOwn(MODES, mode) ? (mode as DriverNetworkMode) : null;
}

/** A temperature in m°C (`"54200"`) or °C (`"54"`). */
function boardTemperature(value: unknown): number | null {
  const n = numberOf(value);
  if (n === null) return null;
  return temperatureOf(Math.abs(n) >= 1000 ? n / 1000 : n);
}

function servingMode(text: unknown, nrRsrp: number | null): DriverTelemetry["mode"] {
  const raw = textOf(text)?.toUpperCase() ?? "";
  if (raw.includes("5G(SA)") || (raw.includes("5G") && raw.includes("SA") && !raw.includes("NSA"))) return "SA";
  // A 5G reading outside standalone is the NR leg of EN-DC
  if (raw.includes("5G") || nrRsrp !== null) return "NSA";
  return servingModeOf(raw);
}

/**
 * `cmd 113`'s `network_status`, the status the router's own login and home pages poll: `1` connected
 * (rezo reads it so on the ZLT X31), `0` not; anything else, or a firmware without the call, unknown.
 */
function tozedConnectedOf(status: Record<string, unknown> | null): boolean | null {
  const value = status?.["network_status"];
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : null;
  return text === "1" ? true : text === "0" ? false : null;
}

/** `cmd 205` (signal, traffic), `cmd 207` (board, temperature) and `cmd 113` (the connection) in FengSui's shape. */
export function parseTozedTelemetry(signal: Record<string, unknown>, board: Record<string, unknown> | null, status: Record<string, unknown> | null = null): DriverTelemetry {
  const v = (key: string): unknown => signal[key];
  const nrRsrp = rsrpOf(v("RSRP_5G"));
  const mode = servingMode(v("network_type_str"), nrRsrp);
  const lte: DriverCell = {
    ...emptyCell(),
    band: bandOf(v("currentband")),
    arfcn: arfcnOf(v("FREQ"), "LTE"),
    pci: pciOf(v("PCI"), "LTE"),
    cellId: identityOf(v("CELL_ID"), 16),
    rsrpDbm: rsrpOf(v("RSRP")),
    rsrqDb: rsrqOf(v("RSRQ")),
    sinrDb: sinrOf(v("SINR")),
    bandwidthMhz: mhzOf(v("bandwidth")),
    cqi: smallIntOf(v("CQI"), 15),
    dlMcs: smallIntOf(v("dl_mcs"), 31),
    ulMcs: smallIntOf(v("ul_mcs"), 31),
    mimoLayers: smallIntOf(v("rank_4g"), 8),
  };
  const nr: DriverCell = {
    ...emptyCell(),
    band: bandOf(v("currentband_5g")),
    arfcn: arfcnOf(v("FREQ_5G"), "NR"),
    pci: pciOf(v("PCI_5G"), "NR"),
    cellId: identityOf(v("CELL_ID_5G"), 16),
    rsrpDbm: nrRsrp,
    rsrqDb: rsrqOf(v("RSRQ_5G")),
    sinrDb: sinrOf(v("SINR_5G")),
    bandwidthMhz: mhzOf(v("bandwidth_5g")),
    cqi: smallIntOf(v("CQI_5G"), 15),
    dlMcs: smallIntOf(v("dl_mcs_5g"), 31),
    ulMcs: smallIntOf(v("ul_mcs_5g"), 31),
    mimoLayers: smallIntOf(v("rank_5g"), 8),
  };
  const connected = tozedConnectedOf(status);
  // `network_operator` is the code on some firmware and the name on other, which has the code in `PLMN`
  const operator = labelOf(v("network_operator"));
  const plmn = plmnCodeOf(operator) ?? plmnCodeOf(v("PLMN"));
  return {
    model: board ? labelOf(board["board_type"]) : null,
    softwareVersion: board ? labelOf(board["real_fwversion"]) : null,
    hardwareVersion: null,
    // Where the router gives the code only, the notes' table names its operator
    operatorName: operator !== null && !/^\d+$/.test(operator) ? operator : operatorOfPlmn(plmn),
    plmn,
    mode,
    lte: cellHasData(lte) && mode !== "SA" ? lte : null,
    nr: cellHasData(nr) && (nrRsrp !== null || mode === "SA") ? nr : null,
    carriers: [],
    wan: { connected, ipv4: null, ipv6: null, uptimeSec: null },
    traffic: {
      downloadBytesPerSec: null,
      uploadBytesPerSec: null,
      // These totals belong to a single connection. The monthly counter survives a reconnect.
      counterSource: "session",
      totalDownloadBytes: null,
      totalUploadBytes: null,
      sessionDownloadBytes: connected === false ? null : megabytesToBytes(v("flow_dl")),
      sessionUploadBytes: connected === false ? null : megabytesToBytes(v("flow_ul")),
      sessionSeconds: null,
      monthDownloadBytes: null,
      monthUploadBytes: null,
      monthTotalBytes: megabytesToBytes(v("mon_total_flow")),
      monthSeconds: null,
    },
    temperatureC: board ? (boardTemperature(board["apcpu0-thmzone"]) ?? boardTemperature(board["apcpu0_thmzone"])) : null,
    signalBars: smallIntOf(v("signal_lvl"), 5),
  };
}

/** `cmd 282`: `earfcn,pci,rsrp,rsrq,rssi;` (LTE) and `arfcn,pci,rsrp,rsrq,sinr;` (NR). */
export function parseTozedNeighbours(answer: Record<string, unknown>): DriverNeighbour[] {
  const out: DriverNeighbour[] = [];
  for (const row of rowsOf(answer["lte_info"])) {
    const cell = row.length >= 5 ? neighbourOf("LTE", { arfcn: row[0], pci: row[1], rsrp: row[2], rsrq: row[3], rssi: row[4] }, 10) : null;
    if (cell) out.push(cell);
  }
  for (const row of rowsOf(answer["nr_info"])) {
    const cell = row.length >= 5 ? neighbourOf("NR", { arfcn: row[0], pci: row[1], rsrp: row[2], rsrq: row[3], sinr: row[4] }, 10) : null;
    if (cell) out.push(cell);
  }
  return out;
}

function maskOf(sw: unknown, mask: unknown): number[] | "all" | null {
  const on = textOf(sw);
  if (on === "0") return "all";
  if (on !== "1") return null;
  const bands = hexToBands(textOf(mask));
  return bands && bands.length > 0 ? bands : null;
}

/** `flag` (`lock_4g_flag` / `lock_5g_flag`) `-1`: the modem failed the lock, whatever the setting beside it says. */
function cellOf(sw: unknown, freq: unknown, pci: unknown, flag: unknown, rat: "LTE" | "NR"): CellLockState | null {
  if (textOf(flag) === "-1") return { locked: false };
  const on = textOf(sw);
  if (on === "0") return { locked: false };
  if (on !== "1") return null;
  return { locked: true, arfcn: intOf(freq), pci: pciOf(pci, rat), band: null };
}

export function parseTozedLockState(bands: Record<string, unknown>, cells: Record<string, unknown>, mode: Record<string, unknown>, modeCommand: ModeCommand = 218): DriverLockState {
  const supportedLte = hexToBands(textOf(bands["all_band_4g"]));
  const supportedNr = hexToBands(textOf(bands["all_band_5g"]));
  return {
    lteBands: maskOf(bands["band_4g_switch"], bands["band_4g_mask"]),
    nrBands: maskOf(bands["band_5g_switch"], bands["band_5g_mask"]),
    lteCell: cellOf(cells["lte_lock_sw"], cells["lte_lock_freq"], cells["lte_lock_pci"], cells["lock_4g_flag"], "LTE"),
    nrCell: cellOf(cells["nr_lock_sw"], cells["nr_lock_freq"], cells["nr_lock_pci"], cells["lock_5g_flag"], "NR"),
    networkMode: lockModeOf(modeCommand === 256 ? hexModeOf(mode) : tozedModeOf(mode)),
    supportedLte: supportedLte && supportedLte.length > 0 ? supportedLte : null,
    supportedNr: supportedNr && supportedNr.length > 0 ? supportedNr : null,
  };
}

class TozedSession implements DriverSessionHandle {
  readonly family = FAMILY;
  readonly #http: LanHttp;
  readonly #sid: string;
  #board: Record<string, unknown> | null = null;
  #open = true;
  /** Where this router keeps its network mode, once a read has shown it. */
  #modeCommand: ModeCommand | null = null;
  /** The cell lock settings as last read: a lock the modem failed is still stored there. */
  #cells: Record<string, unknown> = {};

  constructor(http: LanHttp, sid: string) {
    this.#http = http;
    this.#sid = sid;
  }

  get open(): boolean {
    return this.#open;
  }

  #guard(): void {
    if (!this.#open) throw new DriverSessionClosedError();
  }

  async #get(cmd: number): Promise<Record<string, unknown>> {
    this.#guard();
    const answer = await call(this.#http, this.#sid, cmd, "GET");
    requireSuccess(answer, cmd);
    return answer;
  }

  async #boardInfo(): Promise<Record<string, unknown> | null> {
    this.#board ??= await this.#get(207).catch(() => null);
    return this.#board;
  }

  async identify(): Promise<DriverIdentity> {
    const board = await this.#boardInfo();
    return { model: board ? labelOf(board["board_type"]) : null, softwareVersion: board ? labelOf(board["real_fwversion"]) : null, hardwareVersion: null };
  }

  async telemetry(): Promise<DriverTelemetry> {
    const signal = await this.#get(205);
    const board = await this.#boardInfo();
    // The connection rides on the same session; a firmware without the call keeps the other readings
    const status = await this.#get(113).catch(() => null);
    return parseTozedTelemetry(signal, board, status);
  }

  async neighbours(): Promise<DriverNeighbour[]> {
    return parseTozedNeighbours(await this.#get(282));
  }

  async lockState(): Promise<DriverLockState> {
    const bands = await this.#get(161);
    this.#cells = await this.#get(160);
    const mode = await this.#mode();
    return parseTozedLockState(bands, this.#cells, mode.answer, mode.command);
  }

  /**
   * The network mode as this router reports it: `218` where its answer carries `mode5g`, else `256`
   * where that one holds a mode. Where neither does it stays with `218`, which most of these use.
   */
  async #mode(): Promise<{ command: ModeCommand; answer: Record<string, unknown> }> {
    if (this.#modeCommand !== null) return { command: this.#modeCommand, answer: await this.#get(this.#modeCommand) };
    let answer: Record<string, unknown> | null = null;
    let refusal: unknown = null;
    try {
      answer = await this.#get(218);
    } catch (err) {
      if (!unreadable(err)) throw err;
      refusal = err;
    }
    if (answer !== null && textOf(answer["mode5g"]) !== null) return { command: (this.#modeCommand = 218), answer };
    const other = await this.#get(256).catch((err: unknown): null => {
      if (!unreadable(err)) throw err;
      return null;
    });
    if (other !== null && /^[0-9A-F]{1,2}$/i.test(textOf(other["networkMode"]) ?? "")) return { command: (this.#modeCommand = 256), answer: other };
    if (answer === null) throw refusal;
    // Neither says more: `218` for the rest of this session, so a write is not preceded by these reads again
    return { command: (this.#modeCommand = 218), answer };
  }

  async #modeSetting(): Promise<NetworkMode | null> {
    const { command, answer } = await this.#mode();
    return command === 256 ? hexModeOf(answer) : tozedModeOf(answer);
  }

  /** Write the network mode, once, on the command this router keeps it in (settled by reading, never by trying). */
  async #postMode(check: WriteCheck, mode: NetworkMode, prepared?: string): Promise<void> {
    if (this.#modeCommand === null) {
      await this.#mode().catch((err: unknown) => {
        if (!unreadable(err)) throw err;
      });
    }
    const params = this.#modeCommand === 256 ? { networkMode: HEX_MODES[mode] } : { ...CELLULAR_MODES[mode] };
    await this.#post(check, this.#modeCommand ?? 218, params, prepared);
  }

  /**
   * The token a write carries: the router's page asks `cmd 233` for a fresh one before each write
   * and sends it as `token`. A firmware that hands none out is sent an empty one, as its page would.
   */
  async #writeToken(): Promise<string> {
    this.#guard();
    return textOf((await call(this.#http, this.#sid, 233, "GET").catch((): Record<string, unknown> => ({})))["token"]) ?? "";
  }

  /**
   * One write, sent once. An empty answer to a command in `EMPTY_IS_AN_ANSWER` comes back as an answer
   * without fields; to any other it is one FengSui cannot read.
   */
  async #post(check: WriteCheck, cmd: number, params: Record<string, unknown>, prepared?: string): Promise<Record<string, unknown>> {
    const token = prepared ?? await this.#writeToken();
    noteSent(check, FAMILY, params["subcmd"] === undefined ? `cmd${cmd}` : `cmd${cmd}.${String(params["subcmd"])}`);
    const answer = await callOrEmpty(this.#http, this.#sid, cmd, "POST", { token, ...params });
    if (answer === null) {
      if (EMPTY_IS_AN_ANSWER.has(cmd)) return {};
      throw new CpeAnswerFormatError(`cmd ${cmd}: the answer is empty`);
    }
    requireSuccess(answer, cmd);
    return answer;
  }

  // Commands 161 and 160 control bands and cells independently.
  readonly independentBands = true;

  /** The band masks; an empty answer is not the router's word for it, so the step counts as taken only once read back. */
  async #postBands(check: WriteCheck, params: Record<string, string>): Promise<void> {
    if (fieldOf(await this.#post(check, 161, params), "success") === true) acceptedLockStep(check, "lteBands", "nrBands");
  }

  async setBandLock(target: DriverBandLockTarget, check: WriteCheck): Promise<void> {
    const before = await this.lockState();
    target.restore?.recheck(before);
    const lte = target.lte === "all" ? "all" : checkLockBands("LTE", target.lte, before.supportedLte);
    const nr = target.nr === null ? before.nrBands : target.nr === "all" ? "all" : checkLockBands("NR", target.nr, before.supportedNr);
    if (nr === null) throw new CpeControlValidationError("The router did not say which NR bands are locked: choose the NR bands too");
    if (!target.keepLte || target.nr !== null) {
      await this.#postBands(check, {
        band5gRadio: nr === "all" ? "0" : "1",
        band4gRadio: lte === "all" ? "0" : "1",
        lock5gBand: nr === "all" ? "" : bandsToHex(nr),
        lock4gBand: lte === "all" ? "" : bandsToHex(lte),
      });
    }
    if (target.networkMode !== null) await this.#postMode(check, target.networkMode);
    settleBandLock(check, { lte, nr: target.nr === null ? null : nr, networkMode: target.networkMode }, await this.lockState().catch(() => null));
  }

  /**
   * USSD as a ZLT X28 page sends it (mralinp/zlt-x28-openwrt `router/usr/lib/lua/luci/view/vendor/ussd.htm`): `cmd 350`
   * POST with `subcmd` "0" and `ussd_code` to send, "2" to reply, "1" to end the session, `message` "0" when the router
   * took it; then GET `cmd 350` until `message` holds the answer as UCS-2 hexadecimal (`506`: still waiting, `507`: the
   * network said nothing in time), `need_reply` "1" when the operator waits for a reply.
   */
  async #ussd(request: UssdRequest, check: WriteCheck, wait: DriverWait): Promise<UssdAnswer> {
    settleNothingToRead(check);
    if (request.kind === "cancel") {
      await this.#post(check, 350, { subcmd: "1" });
      return emptyUssd("cancelled");
    }
    const taken = textOf((await this.#post(check, 350, { subcmd: request.kind === "reply" ? "2" : "0", ussd_code: request.code }))["message"]);
    if (taken !== "0") throw new CpeApiError(`ussd-${taken !== null && /^\d{1,6}$/.test(taken) ? taken : "refused"}`, "the router did not take the USSD code");
    for (let ask = 0; ask < USSD_POLLS; ask += 1) {
      await wait.sleep(USSD_POLL_MS);
      const state = await this.#get(350).catch(() => null);
      const message = state === null ? null : textOf(state["message"]);
      if (message === null || message === "506") continue;
      if (message === "507") return emptyUssd("no_answer");
      const text = ussdText(textOfUcs2Hex(message));
      if (text !== null) return { state: "answered", text, awaitsReply: textOf(state?.["need_reply"]) === "1" };
    }
    return emptyUssd("no_answer");
  }

  /**
   * Mobile data: `cmd 222` with `dialMode` 1 or 0. Read with the same command, or from `218`, the
   * dialling page of an X28 PRO. A router that shows the switch in neither is not sent the write.
   */
  readonly data: DriverDataLink = {
    // Asked before a rollback as well: a firmware without it must not end that
    enabled: () => this.#dialing().catch(() => null),
    set: async (enabled, check, wait) => {
      if ((await this.#dialing()) === null) throw new CpeControlValidationError("This router's firmware does not show a mobile data switch; nothing was sent to it");
      await this.#post(check, 222, { dialMode: enabled ? "1" : "0" });
      if (!enabled) await awaitConnection(async () => tozedConnectedOf(await this.#get(113)), false, wait);
      settleDataSwitch(check, enabled, await this.#dialing().catch(() => null));
    },
  };

  /** Whether the router is set to dial (`null`: it does not say). */
  async #dialing(): Promise<boolean | null> {
    for (const cmd of [222, 218]) {
      const answer = await this.#get(cmd).catch((err: unknown): null => {
        if (!unreadable(err)) throw err;
        return null;
      });
      const mode = textOf(answer?.["dialMode"]);
      if (mode === "1" || mode === "0") return mode === "1";
    }
    return null;
  }

  readonly cellular: DriverCellular = {
    read: async () => ({ networkMode: await this.#modeSetting() }),
    ussd: async (request, check, wait) => settleUssd(check, await this.#ussd(request, check, wait)),
    setNetworkMode: async (mode, check) => {
      if (CELLULAR_MODES[mode] === undefined) throw new CpeControlValidationError(`This router has no "${mode}" network mode`);
      await this.#postMode(check, mode);
      const after = await this.#modeSetting().catch((): undefined => undefined);
      settleCheck(check, after === undefined ? null : after === mode);
    },
  };

  async setCellLock(target: DriverCellLockTarget, check: WriteCheck): Promise<void> {
    const t = checkCellLock(target);
    if (t.rat === "LTE") await this.#post(check, 160, { lte_lock_sw: "1", lte_lock_freq: String(t.arfcn), lte_lock_pci: String(t.pci), subcmd: 0 });
    else await this.#post(check, 160, { nr_lock_sw: "1", nr_lock_freq: String(t.arfcn), nr_lock_pci: String(t.pci), subcmd: 1 });
    settleCellLock(check, t, await this.lockState().catch(() => null));
  }

  async unlockAll(check: WriteCheck, restore?: DriverRestore, canResetMode = () => true): Promise<void> {
    const before = await this.lockState();
    restore?.recheck(before, "single-radio");
    const cells = restore?.cells;
    if (!cells && (before.lteBands !== "all" || before.nrBands !== "all")) {
      await this.#postBands(check, { band5gRadio: "0", band4gRadio: "0", lock5gBand: "", lock4gBand: "" });
    }
    if ((!cells || cells.includes("LTE")) && (before.lteCell?.locked !== false || textOf(this.#cells["lte_lock_sw"]) === "1")) {
      await this.#post(check, 160, { lte_lock_sw: "0", lte_lock_freq: "", lte_lock_pci: "", subcmd: 0 });
      acceptedLockStep(check, "lteCell");
    }
    if ((!cells || cells.includes("NR")) && (before.nrCell?.locked !== false || textOf(this.#cells["nr_lock_sw"]) === "1")) {
      await this.#post(check, 160, { nr_lock_sw: "0", nr_lock_freq: "", nr_lock_pci: "", subcmd: 1 });
      acceptedLockStep(check, "nrCell");
    }
    let resetMode = false;
    if (!cells && before.networkMode !== null && before.networkMode !== "auto" && canResetMode()) {
      const token = await this.#writeToken();
      resetMode = canResetMode();
      if (resetMode) await this.#postMode(check, "auto", token);
    }
    settleUnlock(check, await this.lockState().catch(() => null), { nr: true, mode: resetMode, cells });
  }

  /**
   * SMS as the router's own page reads, sends and deletes it. Its interface has no command on record to mark a
   * message read: FengSui keeps the read state.
   */
  readonly sms: DriverSms = {
    keepsSent: true,
    list: () => this.#smsList(),
    counters: () => this.#smsCounters(),
    send: (phone, content, check, options) => this.#smsSend(phone, content, check, options),
    delete: (indices, check) => this.#smsDelete(indices, check),
  };

  /**
   * `cmd 14` with the handle of one inbox message (`index`, `subcmd` 0), one at a time, as a ZLT X28 page deletes it
   * (mralinp/zlt-x28-openwrt `router/usr/lib/lua/luci/view/vendor/sms.htm`); the inbox read afterwards tells whether
   * it is gone. The router's page deletes from the sent box with `cmd 14` as well, but how is not on record: a sent
   * message is refused before anything is sent.
   */
  async #smsDelete(indices: ReadonlyArray<number>, check: WriteCheck): Promise<void> {
    if (indices.some((index) => index >= SMS_SENT_HANDLE_BASE)) throw new CpeControlValidationError("This router's interface gives FengSui no way to delete a sent message; nothing was sent to it");
    for (const index of indices) await this.#post(check, 14, { index: String(index), subcmd: SMS_INBOX });
    settleSmsListing(check, await this.#smsList().catch(() => null), indices, "gone");
  }

  async #smsPage(box: typeof SMS_INBOX | typeof SMS_SENT, page: number): Promise<SmsWireMessage[]> {
    this.#guard();
    const answer = await call(this.#http, this.#sid, 12, "GET", { page_num: page, subcmd: box });
    // A firmware without the SMS page answers the command without a list
    if (fieldOf(answer, "success") !== true || typeof answer["sms_list"] !== "string") throw new SectionUnavailableError("SMS", null);
    return parseTozedSmsPage(answer["sms_list"], box);
  }

  async #smsList(): Promise<SmsWireMessage[]> {
    const seen = new Map<number, SmsWireMessage>();
    for (const box of [SMS_INBOX, SMS_SENT] as const) {
      for (let page = 1; page <= SMS_MAX_PAGES; page++) {
        const before = seen.size;
        for (const message of await this.#smsPage(box, page)) seen.set(message.index, message);
        // An empty page, or one that brought nothing new (a firmware that lists everything at once), is the last
        if (seen.size === before) break;
      }
    }
    return [...seen.values()];
  }

  /**
   * The inbox's first page, the same one read on every poll and after every listing: how many
   * messages it holds, and the newest handle on it, so that a new message shows even when the page
   * is full. No unread count: the router's never goes down (nothing can tell it a message was read).
   */
  async #smsCounters(): Promise<SmsCounters> {
    const page = await this.#smsPage(SMS_INBOX, 1);
    return { localUnread: 0, localInbox: page.length, localOutbox: 0, localDraft: 0, localMax: 0, newest: page.reduce((max, m) => Math.max(max, m.index), 0) };
  }

  /** `cmd 13` with the write token of `cmd 233`: the router answers whether the message went out (`message` `0`). */
  async #smsSend(phone: string, content: string, check: WriteCheck, options: DriverSmsSendOptions): Promise<DriverSmsSendOutcome> {
    const token = await this.#writeToken();
    noteSent(check, FAMILY, "cmd13");
    const answer = await call(this.#http, this.#sid, 13, "POST", { token, phoneNo: phone, content: Buffer.from(content, "utf8").toString("base64") });
    requireSuccess(answer, 13);
    options.onAccepted();
    const verdict = textOf(answer["message"]);
    if (verdict === "0") return { state: "sent", code: null };
    return verdict === null ? { state: "unconfirmed", code: null } : { state: "failed", code: /^\d{1,6}$/.test(verdict) ? `sms-${verdict}` : null };
  }

  async reboot(check: WriteCheck): Promise<void> {
    await this.#post(check, 6, {});
    settleRestart(check);
    this.#open = false;
  }

  async logout(): Promise<void> {
    if (!this.#open) return;
    this.#open = false;
    await call(this.#http, this.#sid, 101, "POST");
  }
}

export const tozedProtocol: DriverProtocol = {
  family: FAMILY,

  async detect(http: LanHttp): Promise<boolean> {
    return textOf((await call(http, "", 232, "GET"))["token"]) !== null;
  },

  async login(http: LanHttp, credentials: DriverCredentials): Promise<DriverSessionHandle> {
    const challenge = await call(http, "", 232, "GET");
    const token = textOf(challenge["token"]);
    if (token === null) throw new DriverLoginMethodError("the router handed out no login token");
    const answer = await call(http, TOZED_LOGIN_SESSION, 100, "POST", { username: credentials.username || "admin", passwd: tozedLoginPassword(token, credentials.password), isAutoUpgrade: "0" });
    // The refusal comes first: such an answer may still say `success` and carry a session id. The two
    // fields hold `fail`; `res` holding their name instead is the older notes' form.
    const res = textOf(answer["res"]);
    if (textOf(answer["login_fail2"]) === "fail" || res === "login_fail2") {
      const waitSec = intOf(answer["login_time"]);
      throw loginLocked("the router has locked its login", waitSec !== null && waitSec > 0 ? waitSec : null);
    }
    if (textOf(answer["login_fail"]) === "fail" || res === "login_fail") throw wrongPassword("the router refused the user name or password");
    const sid = textOf(answer["sessionId"]);
    if (sid !== null && SESSION_ID.test(sid) && sid !== TOZED_LOGIN_SESSION) return new TozedSession(http, sid);
    throw loginUnplaced(`login answered ${res ?? "no session"}`);
  },
};
