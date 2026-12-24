import type { NetworkMode, UssdAnswer, UssdRequest } from "../cellular.ts";
import { CpeControlValidationError } from "../control-error.ts";
import { CpeAnswerFormatError, CpeApiError, CpeTransportError } from "../session-errors.ts";
import { SectionUnavailableError } from "../cpe-domain.ts";
import { type WriteCheck, settleCheck } from "../device-access.ts";
import type { SmsCounters, SmsWireMessage } from "../sms/types.ts";
import { bandsToHex, checkCellLock, checkLockBands } from "./bands.ts";
import { hexToBands } from "../band-mask.ts";
import { neighbourOf, servingModeOf } from "./cells.ts";
import type { DriverCredentials, DriverProtocol } from "./client.ts";
import { DriverLoginMethodError, DriverSessionClosedError, loginLocked, loginUnplaced, sha256Hex, wrongPassword } from "./login.ts";
import { acceptedLockStep, awaitConnection, noteSent, sameBands, settleBandLock, settleCellLock, settleDataSwitch, settleRestart, settleUnlock } from "./readback.ts";
import { dateOfParts, settleSmsListing, textOfUcs2Hex, wireMessage } from "./sms.ts";
import { settleNothingToRead } from "./cellular.ts";
import { USSD_POLLS, USSD_POLL_MS, emptyUssd, settleUssd, ussdText } from "../protocols/ussd.ts";
import { cellHasData } from "./snapshot.ts";
import { type CellLockState, type DriverCell, type DriverNeighbour, type DriverNetworkMode, emptyCell } from "../protocols/readings.ts";
import { type LanHttp, jsonAnswer } from "../protocols/transport.ts";
import { FORMS_WITHIN_MS, type FormReadBack, FormUnsent, formsInOrder, sendInForms, tookForm } from "./write-forms.ts";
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
 * it; where `233` hands out none, see `#write`. An S200 and an X31C read `1002` and `1001` instead of
 * `205` and `207`, with the same field names. The answers some operator builds wrap in AES are not supported (no documented key).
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
const FEW_RIGHTS =
  "the account FengSui signs in with has too few rights for this: use another one in FengSui settings → Router (some firmware, such as an X28 PRO's, is reported to lock cells for the root account only)";
const UNKNOWN_COMMAND = "PARAMETERS OF THE CMD CAN'T IDENTIFY";
const BAD_TOKEN = "the router did not take the write token this request carried";
/** What a refusal's `message` means to a person, for the ones on public record; a message not listed is left out, as it may hold anything. */
const REFUSALS: Readonly<Record<string, string>> = {
  LIMITED_ACCESS: FEW_RIGHTS,
  NO_PERMISSION: FEW_RIGHTS,
  NO_AUTH: SIGNED_OUT,
  LOGIN_TIMEOUT: SIGNED_OUT,
  "TOKEN ERROR": BAD_TOKEN,
  "INVALID CSRF TOKEN": BAD_TOKEN,
  BUSY: "the router is busy; try again later",
  [UNKNOWN_COMMAND]: "this firmware does not know this command",
};

/** An answer that says no, with the reason where it is one on record (`null`: some other text, never shown). */
class TozedRefusal extends CpeApiError {
  readonly reason: string | null;

  constructor(cmd: number, reason: string | null) {
    super(`cmd${cmd}`, `cmd ${cmd} refused${reason === null ? "" : `: ${REFUSALS[reason]}`}`);
    this.reason = reason;
  }
}

function requireSuccess(answer: Record<string, unknown>, cmd: number): void {
  if (fieldOf(answer, "success") === true) return;
  const said = textOf(fieldOf(answer, "message"))?.toUpperCase() ?? "";
  throw new TozedRefusal(cmd, Object.hasOwn(REFUSALS, said) ? said : null);
}

/** The account may not do this: no other written form of the same write will help. */
const fewRights = (err: unknown): boolean => err instanceof TozedRefusal && err.reason !== null && REFUSALS[err.reason] === FEW_RIGHTS;

/** Socket errors of a connection that was there and went away. Others (refused, no route) mean nothing was sent. */
const DROPPED: ReadonlySet<string> = new Set(["ECONNRESET", "UND_ERR_SOCKET"]);

/** A request that failed and leaves the session usable; the end of the session itself is not one. */
const requestFailed = (err: unknown): boolean => unreadable(err) || err instanceof CpeTransportError || (err instanceof Error && err.name === "TimeoutError");

/** The request went out and the router went silent instead of answering, as one that restarts does. */
function wentSilent(err: unknown): boolean {
  if (err instanceof CpeTransportError) return err.causeCode !== null && DROPPED.has(err.causeCode);
  return err instanceof Error && err.name === "TimeoutError";
}

/**
 * Writes some firmware answers with no body when they worked: the reboot (`6`, the router is already on
 * its way down) and a band lock that is in place already (`161`: the read-back tells).
 */
const EMPTY_IS_AN_ANSWER: ReadonlySet<number> = new Set([6, 161]);
/** The reads whose answers' structure the device report shows: the readings, the locks and the network mode. */
const SHOWN: ReadonlySet<number> = new Set([113, 160, 161, 205, 207, 218, 222, 256, 282, 1001, 1002]);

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

/**
 * `218` also holds the switches of dialling, flight mode or carrier aggregation. On the models on
 * record with that page (X28 PRO, X31C) the network mode is written on `256`, whatever `218` says of it.
 */
const isDiallingPage = (answer: Record<string, unknown>): boolean => ["lteCA", "nrCA", "flightMode"].some((key) => textOf(answer[key]) !== null);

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

type Answer = Record<string, unknown>;

/** A setting some command keeps, for a write that may go out in more than one form. */
interface Kept {
  read: () => Promise<Answer>;
  /** Read already, right before the write. */
  before?: Answer;
  /** The setting in an answer, to compare with another; `null`: the answer does not say. */
  setting: (answer: Answer) => string | null;
  /** The fields that write `before` back, in the form that changed it (`changed`: its fields). Left out where nothing may be put back. */
  back?: ((before: Answer, changed: Answer) => Answer) | undefined;
}

/** What one form of a write sends, where the setting is kept and what shows that it took. */
interface Shape {
  name: string;
  cmd: number;
  params: Answer;
  kept: Kept;
  took: (answer: Answer) => boolean;
  /** Whether a reading that shows this form also proves it, for the next write to start with it (left out: it does). */
  proves?: ((answer: Answer) => boolean) | undefined;
}

/** A write's own condition no longer holds right before it would go out: nothing (more) is sent. */
class WriteWithheld extends Error {}

const bandParams = (lte: number[] | "all", nr: number[] | "all"): Answer => ({
  band5gRadio: nr === "all" ? "0" : "1",
  band4gRadio: lte === "all" ? "0" : "1",
  lock5gBand: nr === "all" ? "" : bandsToHex(nr),
  lock4gBand: lte === "all" ? "" : bandsToHex(lte),
});

/**
 * The 5G cell lock's forms: `plain` (switch, channel, PCI) as a VN007+ takes it, `band` with the band's
 * number (X28 PRO, S200), `band-scs` with the subcarrier spacing as well (S200 firmware 8.1).
 */
type NrLockForm = "plain" | "band" | "band-scs";

function nrCellParams(form: NrLockForm, cell: { arfcn: string; pci: string; band: string; scs: string } | null): Answer {
  return {
    nr_lock_sw: cell ? "1" : "0",
    ...(form === "plain" ? {} : { nr_lock_cell_band: cell?.band ?? "" }),
    nr_lock_freq: cell?.arfcn ?? "",
    nr_lock_pci: cell?.pci ?? "",
    ...(form === "band-scs" ? { nr_lock_scs: cell?.scs ?? "" } : {}),
    subcmd: 1,
  };
}

/**
 * The spacing the router itself reports for a cell it is on (`current_scs_5g`, its own number, not kHz;
 * with carrier aggregation the lists are joined by `+`). Empty for any other cell, as its page sends it.
 */
function reportedSpacing(cells: Answer, arfcn: number, pci: number): string {
  const list = (key: string): string[] => (textOf(cells[key]) ?? "").split("+").map((part) => part.trim());
  const pcis = list("PCI_5G");
  const at = list("FREQ_5G").findIndex((freq, i) => freq === String(arfcn) && pcis[i] === String(pci));
  const spacing = at < 0 ? "" : (list("current_scs_5g")[at] ?? "");
  return /^\d{1,3}$/.test(spacing) ? spacing : "";
}

/** Models on record as taking the 5G cell lock with its band. */
const LOCKS_NR_WITH_BAND = /\bX28[\s_-]*PRO\b|\bS200\b/i;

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

const lteCellParams = (cell: { arfcn: string; pci: string } | null): Answer => ({ lte_lock_sw: cell ? "1" : "0", lte_lock_freq: cell?.arfcn ?? "", lte_lock_pci: cell?.pci ?? "", subcmd: 0 });

/**
 * A cell lock as `160` keeps it, to compare: its switch, and its fields while it is on. A lock the modem
 * failed (`flag` `-1`) is stored like one it holds, and is not the same setting.
 */
function lockSetting(cells: Answer, sw: string, flag: string, fields: ReadonlyArray<string>): string | null {
  const on = textOf(cells[sw]);
  return on === "0" ? "off" : on === "1" ? JSON.stringify([textOf(cells[flag]) === "-1", ...fields.map((key) => textOf(cells[key]))]) : null;
}

const holdsCell = (lock: CellLockState | null, t: DriverCellLockTarget): boolean => lock?.locked === true && lock.arfcn === t.arfcn && lock.pci === t.pci;

/** What the write's record remembers the 5G cell lock by. */
const NR_CELL_LOCK = "nr-cell-lock";

/** The token of a write where `233` hands out none: empty as FengSui always sent it, then one of `232`. */
type TokenForm = "no-token" | "token-232";
const TOKEN_FORMS: ReadonlyArray<{ name: TokenForm }> = [{ name: "no-token" }, { name: "token-232" }];

const commandOf = (cmd: number, params: Answer): string => (params["subcmd"] === undefined ? `cmd${cmd}` : `cmd${cmd}.${String(params["subcmd"])}`);
const endpointOf = (shape: Shape): string => `${FAMILY}:${commandOf(shape.cmd, shape.params)}`;

class TozedSession implements DriverSessionHandle {
  readonly family = FAMILY;
  readonly #http: LanHttp;
  readonly #sid: string;
  #board: Record<string, unknown> | null = null;
  /** The session lasts as long whatever it does first, so the time for a write's forms counts from here. */
  readonly #openedAt = Date.now();
  #open = true;
  /** Where this router keeps its network mode, once a read has shown it. */
  #modeCommand: ModeCommand | null = null;
  /** `218` shows a mode as well as `256`: it is the second place to write one to. */
  #modeOn218Too = false;
  /** This firmware does not know `205` / `207` and answers `1002` / `1001`. */
  #newerReads = false;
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
    return SHOWN.has(cmd) ? this.#http.saw(`${FAMILY} cmd ${cmd}`, answer) : answer;
  }

  /** A reading by its usual command, or by the newer one where the router says it does not know that command. */
  async #reading(cmd: number, newer: number): Promise<Record<string, unknown>> {
    if (this.#newerReads) return await this.#get(newer);
    try {
      return await this.#get(cmd);
    } catch (err) {
      if (!(err instanceof TozedRefusal) || err.reason !== UNKNOWN_COMMAND) throw err;
      const answer = await this.#get(newer).catch(() => null);
      if (answer === null) throw err;
      this.#newerReads = true;
      return answer;
    }
  }

  async #boardInfo(): Promise<Record<string, unknown> | null> {
    this.#board ??= await this.#reading(207, 1001).catch(() => null);
    return this.#board;
  }

  async identify(): Promise<DriverIdentity> {
    const board = await this.#boardInfo();
    return { model: board ? labelOf(board["board_type"]) : null, softwareVersion: board ? labelOf(board["real_fwversion"]) : null, hardwareVersion: null };
  }

  async telemetry(): Promise<DriverTelemetry> {
    const signal = await this.#reading(205, 1002);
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
   * The network mode as this router reports it. `218` where its answer holds a mode on record and no
   * dialling switches; otherwise `256` where that one holds a mode. Where neither does it stays with
   * `218`, which most of these use. Where both hold one, `256` it is, and `218` the second place.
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
    if (answer !== null && tozedModeOf(answer) !== null && !isDiallingPage(answer)) return { command: (this.#modeCommand = 218), answer };
    const other = await this.#get(256).catch((err: unknown): null => {
      if (!unreadable(err)) throw err;
      return null;
    });
    if (other !== null && /^[0-9A-F]{1,2}$/i.test(textOf(other["networkMode"]) ?? "")) {
      this.#modeOn218Too = answer !== null && textOf(answer["mode5g"]) !== null;
      return { command: (this.#modeCommand = 256), answer: other };
    }
    if (answer === null) throw refusal;
    // Neither says more: `218` for the rest of this session, so a write is not preceded by these reads again
    return { command: (this.#modeCommand = 218), answer };
  }

  async #modeSetting(): Promise<NetworkMode | null> {
    const { command, answer } = await this.#mode();
    return command === 256 ? hexModeOf(answer) : tozedModeOf(answer);
  }

  /**
   * Write the network mode on the command this router keeps it in, settled by reading. Only where both
   * commands show one does the other follow if the first did not take; the two notations never share a
   * command. No record says how such a router moves the two together, so a form counts as proven only when
   * both read as asked, and `218` that read so all along is no sign of its form unless `256` followed.
   * `false`: `proceed` said no.
   */
  async #writeMode(check: WriteCheck, mode: NetworkMode, opts: { proceed?: () => boolean; putBack: boolean }): Promise<boolean> {
    if (this.#modeCommand === null) {
      await this.#mode().catch((err: unknown) => {
        if (!unreadable(err)) throw err;
      });
    }
    const both = this.#modeCommand === 256 && this.#modeOn218Too;
    const pairBefore = both ? await this.#get(218).catch(() => null) : null;
    const alreadyOn218 = pairBefore !== null && tozedModeOf(pairBefore) === mode;
    const codeShows = (code: unknown): boolean => hexModeOf({ networkMode: code }) === mode;
    const code: Shape = {
      name: "code-256",
      cmd: 256,
      params: { networkMode: HEX_MODES[mode] },
      kept: {
        read: () => this.#get(256),
        setting: (answer) => textOf(answer["networkMode"])?.toUpperCase() ?? null,
        back: opts.putBack ? (before) => ({ networkMode: textOf(before["networkMode"]) }) : undefined,
      },
      took: (answer) => codeShows(answer["networkMode"]),
    };
    const pair: Shape = {
      name: "pair-218",
      cmd: 218,
      params: { ...CELLULAR_MODES[mode] },
      kept: {
        // `256` rides along where it shows a mode too (`code256`)
        read: async () => ({ ...(await this.#get(218)), ...(both ? { code256: (await this.#get(256).catch((): Answer => ({})))["networkMode"] } : {}) }),
        ...(pairBefore ? { before: pairBefore } : {}),
        setting: (answer) => (textOf(answer["mode5g"]) === null ? null : JSON.stringify([textOf(answer["networkMode"]), textOf(answer["mode5g"])])),
        back: opts.putBack ? (before) => ({ networkMode: textOf(before["networkMode"]) ?? "", mode5g: textOf(before["mode5g"]) }) : undefined,
      },
      took: (answer) => tozedModeOf(answer) === mode && (!alreadyOn218 || codeShows(answer["code256"])),
      proves: both ? (answer) => codeShows(answer["code256"]) : undefined,
    };
    return await this.#write(check, "network-mode", this.#modeCommand !== 256 ? [pair] : both ? [code, pair] : [code], { proceed: opts.proceed });
  }

  /**
   * Whether the router shows `mode` after a write. Where both commands show one, both must: `null` where
   * they disagree, as nothing tells which of them the router goes by.
   */
  async #modeShown(mode: NetworkMode): Promise<boolean | null> {
    if (this.#modeCommand !== 256 || !this.#modeOn218Too) {
      const after = await this.#modeSetting().catch((): undefined => undefined);
      return after === undefined ? null : after === mode;
    }
    const code = await this.#get(256).then(hexModeOf, (): undefined => undefined);
    const pair = await this.#get(218).then(tozedModeOf, (): null => null);
    if (code === undefined || pair === null) return null;
    return (code === mode) === (pair === mode) ? code === mode : null;
  }

  /** The locks after a write that set `mode` as well (`null`: it set none): no mode where the two commands disagree on it. */
  async #locksAfter(mode: NetworkMode | null): Promise<DriverLockState | null> {
    const after = await this.lockState().catch(() => null);
    if (!after || mode === null || !this.#modeOn218Too) return after;
    return (await this.#modeShown(mode)) === null ? { ...after, networkMode: null } : after;
  }

  /**
   * The token a write carries: the router's page asks `cmd 233` for a fresh one before each write
   * and sends it as `token`. Empty where the firmware hands none out there.
   */
  async #writeToken(): Promise<string> {
    this.#guard();
    return textOf((await call(this.#http, this.#sid, 233, "GET").catch((): Record<string, unknown> => ({})))["token"]) ?? "";
  }

  /** A fresh token of `cmd 232`, which hands out the login's: the write token of firmware whose `233` has none. */
  async #loginToken(): Promise<string> {
    this.#guard();
    const token = textOf((await call(this.#http, this.#sid, 232, "GET"))["token"]);
    if (token === null) throw new CpeAnswerFormatError("cmd 232: no token");
    return token;
  }

  /**
   * One write, sent once. An empty answer to a command in `EMPTY_IS_AN_ANSWER` comes back as an answer
   * without fields; to any other it is one FengSui cannot read.
   */
  async #post(check: WriteCheck, cmd: number, params: Record<string, unknown>, prepared?: string): Promise<Record<string, unknown>> {
    const token = prepared ?? await this.#writeToken();
    noteSent(check, FAMILY, commandOf(cmd, params));
    const answer = await callOrEmpty(this.#http, this.#sid, cmd, "POST", { token, ...params });
    if (answer === null) {
      if (EMPTY_IS_AN_ANSWER.has(cmd)) return {};
      throw new CpeAnswerFormatError(`cmd ${cmd}: the answer is empty`);
    }
    requireSuccess(answer, cmd);
    return answer;
  }

  /**
   * One setting written, in the forms on record for it (`shapes`, the best supported first) until one
   * reads back (`sendInForms`). Where `233` hands out a write token and the setting has one shape, that is
   * one request, as ever. Where it hands out none, each shape goes out as before, with an empty token, and
   * then with a fresh one of `232`. A token works once: every request asks for its own.
   *
   * A place that could not be read beforehand is not written in turns, as nothing could tell whether a
   * form took or put the old setting back: then the first shape goes out alone. After an answer that says the
   * account has too few rights no other form goes out. No wait between the read-backs: none is on record for
   * these settings. A router that leaves the writes unanswered costs a request's whole time each turn, and one
   * session may write several settings, so the forms have what is left of the session's time (`#openedAt`).
   *
   * `false`: `proceed` said no, and what had not gone out by then did not.
   *
   * Not for the reboot, SMS and USSD: they go through `#post`, once.
   */
  async #write(check: WriteCheck, kind: string, shapes: ReadonlyArray<Shape>, opts: { proceed?: (() => boolean) | undefined; accepted?: () => void } = {}): Promise<boolean> {
    // No other form may go out: the account's rights, or `proceed`
    let ended = false;
    let withheld = false;
    const mayProceed = (): boolean => {
      if (opts.proceed?.() === false) ended = withheld = true;
      return !withheld;
    };
    let fresh: string | null = await this.#writeToken();
    const sources = fresh === "" ? formsInOrder(check, "write-token", TOKEN_FORMS).map((form) => form.name) : (["token-233"] as const);
    interface Sent { shape: Shape; source: TokenForm | "token-233" }
    const last: { sent?: Sent; failure?: unknown; read?: Answer } = {};
    const tokenOf = async (source: TokenForm | "token-233"): Promise<string> => {
      const ready = fresh;
      fresh = null;
      if (source === "token-232") return await this.#loginToken();
      return source === "token-233" ? (ready ?? await this.#writeToken()) : "";
    };
    const sendShape = async (shape: Shape, token: string): Promise<void> => {
      if (fieldOf(await this.#post(check, shape.cmd, shape.params, token), "success") === true) opts.accepted?.();
    };

    const places = new Map<Kept, FormReadBack<Answer>>();
    if (shapes.length * sources.length > 1) {
      for (const kept of new Set(shapes.map((shape) => shape.kept))) {
        const before = kept.before ?? await kept.read().catch(() => null);
        const was = before === null ? null : kept.setting(before);
        if (before === null || was === null) continue;
        // The form that changed this place: what is put back goes out the way that worked
        const changed: { by?: Sent | undefined } = {};
        const { back } = kept;
        places.set(kept, {
          read: async () => {
            const now = await kept.read().catch(() => null);
            if (now !== null) last.read = now;
            if (now !== null && kept.setting(now) !== was) changed.by ??= last.sent;
            return now;
          },
          unchanged: (answer) => kept.setting(answer) === was,
          unclear: (answer) => kept.setting(answer) === null,
          restore: back
            ? async () => {
                if (changed.by) await this.#post(check, changed.by.shape.cmd, back(before, changed.by.shape.params), await tokenOf(changed.by.source));
              }
            : null,
        });
      }
    }
    const turns = shapes.flatMap((shape) => {
      const own = places.get(shape.kept);
      return own ? sources.map((source) => ({ name: [...(shapes.length > 1 ? [shape.name] : []), ...(sources.length > 1 ? [source] : [])].join("-"), shape, source, own })) : [];
    });
    const [first] = turns;
    try {
      if (!first || turns.length === 1) {
        const shape = first?.shape ?? shapes[0];
        const source = sources[0];
        if (!shape || !source) throw new Error("A write needs at least one written form");
        const token = await tokenOf(source);
        if (!mayProceed()) return false;
        await sendShape(shape, token);
        return true;
      }
      const result = await sendInForms<Answer>({
        ...first.own,
        endpoint: endpointOf(first.shape),
        check,
        forms: turns.map(({ name, shape, source, own }) => ({
          name,
          endpoint: endpointOf(shape),
          own,
          took: shape.took,
          send: async () => {
            // Without a token, or once `proceed` says no, nothing goes out for this form
            const token = await tokenOf(source).catch((err: unknown) => {
              throw requestFailed(err) ? new FormUnsent(err) : err;
            });
            if (!mayProceed()) throw new FormUnsent(new WriteWithheld());
            last.sent = { shape, source };
            await sendShape(shape, token).catch((err: unknown) => {
              last.failure = err;
              // The refusal goes to the run like any other, so what an earlier form changed is written back
              if (fewRights(err)) ended = true;
              throw err;
            });
          },
        })),
        onForm: (name) => {
          const turn = turns.find((one) => one.name === name);
          if (turn && shapes.length > 1 && (!turn.shape.proves || (last.read && turn.shape.proves(last.read)))) tookForm(check, kind)(turn.shape.name);
          if (turn && sources.length > 1) tookForm(check, "write-token")(turn.source);
        },
        // Zero or less late in a session: the first form goes out all the same, and no further one
        withinMs: FORMS_WITHIN_MS - (Date.now() - this.#openedAt),
        goesOn: () => !ended,
      });
      return result.took === true || !withheld;
    } catch (err) {
      // Nothing went out, or what did was refused before `proceed` said no
      if (withheld && (!last.sent || err === last.failure)) return false;
      throw err;
    }
  }

  // Commands 161 and 160 control bands and cells independently.
  readonly independentBands = true;

  /** The band masks; an empty answer is not the router's word for it, so the step counts as taken only once read back. */
  async #writeBands(check: WriteCheck, lte: number[] | "all", nr: number[] | "all", putBack: boolean): Promise<void> {
    const masks = (answer: Answer) => ({ lte: maskOf(answer["band_4g_switch"], answer["band_4g_mask"]), nr: maskOf(answer["band_5g_switch"], answer["band_5g_mask"]) });
    const kept: Kept = {
      read: () => this.#get(161),
      setting: (answer) => {
        const now = masks(answer);
        return now.lte === null || now.nr === null ? null : JSON.stringify([now.lte, now.nr]);
      },
      back: putBack ? (before) => bandParams(masks(before).lte ?? "all", masks(before).nr ?? "all") : undefined,
    };
    const took = (answer: Answer): boolean => {
      const now = masks(answer);
      return sameBands(lte, now.lte, hexToBands(textOf(answer["all_band_4g"]))) === true && sameBands(nr, now.nr, hexToBands(textOf(answer["all_band_5g"]))) === true;
    };
    await this.#write(check, "band-lock", [{ name: "masks", cmd: 161, params: bandParams(lte, nr), kept, took }], { accepted: () => acceptedLockStep(check, "lteBands", "nrBands") });
  }

  async setBandLock(target: DriverBandLockTarget, check: WriteCheck): Promise<void> {
    const before = await this.lockState();
    target.restore?.recheck(before);
    const lte = target.lte === "all" ? "all" : checkLockBands("LTE", target.lte, before.supportedLte);
    const nr = target.nr === null ? before.nrBands : target.nr === "all" ? "all" : checkLockBands("NR", target.nr, before.supportedNr);
    if (nr === null) throw new CpeControlValidationError("The router did not say which NR bands are locked: choose the NR bands too");
    if (!target.keepLte || target.nr !== null) {
      await this.#writeBands(check, lte, nr, !target.restore);
    }
    if (target.networkMode !== null) await this.#writeMode(check, target.networkMode, { putBack: !target.restore });
    settleBandLock(check, { lte, nr: target.nr === null ? null : nr, networkMode: target.networkMode }, await this.#locksAfter(target.networkMode));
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
      const kept: Kept = { read: async () => ({ on: await this.#dialing() }), setting: (answer) => (typeof answer["on"] === "boolean" ? String(answer["on"]) : null) };
      await this.#write(check, "mobile-data", [{ name: "dial", cmd: 222, params: { dialMode: enabled ? "1" : "0" }, kept, took: (answer) => answer["on"] === enabled }]);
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
      await this.#writeMode(check, mode, { putBack: true });
      settleCheck(check, await this.#modeShown(mode));
    },
  };

  /** The 4G lock's setting; `putBack` left out where an earlier lock must not return (an unlock). */
  #lteCell(putBack: boolean): Kept {
    return {
      read: () => this.#get(160),
      setting: (cells) => lockSetting(cells, "lte_lock_sw", "lock_4g_flag", ["lte_lock_freq", "lte_lock_pci"]),
      back: putBack ? (before) => lteCellParams(textOf(before["lte_lock_sw"]) === "1" ? { arfcn: textOf(before["lte_lock_freq"]) ?? "", pci: textOf(before["lte_lock_pci"]) ?? "" } : null) : undefined,
    };
  }

  #nrCell(putBack: boolean, before?: Answer): Kept {
    return {
      read: () => this.#get(160),
      ...(before ? { before } : {}),
      setting: (cells) => lockSetting(cells, "nr_lock_sw", "lock_5g_flag", ["nr_lock_freq", "nr_lock_pci", "nr_lock_cell_band"]),
      back: putBack
        ? (was, changed) => {
            const form: NrLockForm = "nr_lock_scs" in changed ? "band-scs" : "nr_lock_cell_band" in changed ? "band" : "plain";
            const text = (key: string): string => textOf(was[key]) ?? "";
            return nrCellParams(form, text("nr_lock_sw") === "1" ? { arfcn: text("nr_lock_freq"), pci: text("nr_lock_pci"), band: text("nr_lock_cell_band"), scs: text("nr_lock_scs") } : null);
          }
        : undefined,
    };
  }

  /**
   * The 5G lock's forms in the order to try. A router whose `160` has a field for the band (or the
   * spacing) is written with it first; one that shows none goes by its model, and any other by the plain form.
   */
  async #nrForms(cells: Answer): Promise<NrLockForm[]> {
    if ("nr_lock_scs" in cells) return ["band-scs", "band", "plain"];
    if ("nr_lock_cell_band" in cells || LOCKS_NR_WITH_BAND.test((await this.identify()).model ?? "")) return ["band", "band-scs", "plain"];
    return ["plain", "band", "band-scs"];
  }

  async setCellLock(target: DriverCellLockTarget, check: WriteCheck): Promise<void> {
    const t = checkCellLock(target);
    if (t.rat === "LTE") {
      const took = (cells: Answer): boolean => holdsCell(cellOf(cells["lte_lock_sw"], cells["lte_lock_freq"], cells["lte_lock_pci"], cells["lock_4g_flag"], "LTE"), t);
      await this.#write(check, "lte-cell-lock", [{ name: "plain", cmd: 160, params: lteCellParams({ arfcn: String(t.arfcn), pci: String(t.pci) }), kept: this.#lteCell(true), took }]);
    } else {
      const cells = await this.#get(160).catch(() => null);
      const cell = { arfcn: String(t.arfcn), pci: String(t.pci), band: String(t.band), scs: cells ? reportedSpacing(cells, t.arfcn, t.pci) : "" };
      const kept = this.#nrCell(true, cells ?? undefined);
      const took = (now: Answer): boolean => {
        const band = textOf(now["nr_lock_cell_band"]) ?? "";
        return holdsCell(cellOf(now["nr_lock_sw"], now["nr_lock_freq"], now["nr_lock_pci"], now["lock_5g_flag"], "NR"), t) && (band === "" || band === cell.band);
      };
      // Unreadable beforehand: the plain form alone
      const forms: NrLockForm[] = cells ? await this.#nrForms(cells) : ["plain"];
      await this.#write(check, NR_CELL_LOCK, formsInOrder(check, NR_CELL_LOCK, forms.map((name): Shape => ({ name, cmd: 160, params: nrCellParams(name, cell), kept, took }))));
    }
    settleCellLock(check, t, await this.lockState().catch(() => null));
  }

  /**
   * Take the 5G lock off: every field of the form it was set with, empty. The plain form alone, unless
   * the router shows a field for the band or took another form when it was locked.
   */
  async #unlockNrCell(check: WriteCheck): Promise<void> {
    const reported = "nr_lock_cell_band" in this.#cells || "nr_lock_scs" in this.#cells;
    const [locked] = formsInOrder(check, NR_CELL_LOCK, [{ name: "plain" as NrLockForm }, { name: "band" as NrLockForm }, { name: "band-scs" as NrLockForm }]);
    const names = new Set<NrLockForm>([...(locked && locked.name !== "plain" ? [locked.name] : []), ...(reported ? await this.#nrForms(this.#cells) : []), "plain"]);
    const kept = this.#nrCell(false);
    const shapes = [...names].map((name): Shape => ({ name, cmd: 160, params: nrCellParams(name, null), kept, took: (cells) => textOf(cells["nr_lock_sw"]) === "0" }));
    await this.#write(check, "nr-cell-unlock", formsInOrder(check, "nr-cell-unlock", shapes), { accepted: () => acceptedLockStep(check, "nrCell") });
  }

  async unlockAll(check: WriteCheck, restore?: DriverRestore, canResetMode = () => true): Promise<void> {
    const before = await this.lockState();
    restore?.recheck(before, "single-radio");
    const cells = restore?.cells;
    if (!cells && (before.lteBands !== "all" || before.nrBands !== "all")) await this.#writeBands(check, "all", "all", false);
    if ((!cells || cells.includes("LTE")) && (before.lteCell?.locked !== false || textOf(this.#cells["lte_lock_sw"]) === "1")) {
      const took = (now: Answer): boolean => textOf(now["lte_lock_sw"]) === "0";
      await this.#write(check, "lte-cell-unlock", [{ name: "plain", cmd: 160, params: lteCellParams(null), kept: this.#lteCell(false), took }], { accepted: () => acceptedLockStep(check, "lteCell") });
    }
    if ((!cells || cells.includes("NR")) && (before.nrCell?.locked !== false || textOf(this.#cells["nr_lock_sw"]) === "1")) await this.#unlockNrCell(check);
    let resetMode = false;
    if (!cells && before.networkMode !== null && before.networkMode !== "auto" && canResetMode()) {
      resetMode = await this.#writeMode(check, "auto", { proceed: canResetMode, putBack: false });
    }
    settleUnlock(check, await this.#locksAfter(resetMode ? "auto" : null), { nr: true, mode: resetMode, cells });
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
    await this.#post(check, 6, {}).catch((err: unknown) => {
      // Down before it answered: the request went out, and the polls tell whether the router restarted
      if (!wentSilent(err)) throw err;
    });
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
