import crypto from "node:crypto";
import { normalizeMac } from "../access-state.ts";
import { type ApnIpType, type NetworkMode, type OperatorChoice, type OperatorSelection, type SimPinOutcome, isPlmn } from "../cellular.ts";
import { CpeControlValidationError } from "../control-error.ts";
import { CpeAnswerFormatError, CpeApiError } from "../session-errors.ts";
import { SectionUnavailableError } from "../cpe-domain.ts";
import { type WriteCheck, settleAccepted, settleCheck } from "../device-access.ts";
import type { SimCardStatus } from "../router-status.ts";
import { parseSystemInfo } from "../protocols/ubus-system.ts";
import { encodeSmsSubmit } from "../sms/pdu.ts";
import type { SmsCounters } from "../sms/types.ts";
import { atErrorCode, parseCmglPdus, parseCpms } from "../protocols/at/sms.ts";
import {
  type ModemBrand,
  modemBrandOf,
  isAtError,
  parseCfun,
  parseSimPin,
  atValueLine,
  PDP_TYPES,
  parseCgdcont,
  pinRefused,
  parseOperatorName,
  modelLineOf,
  operatorActOf,
  parseCops,
  parseCopsScan,
} from "../protocols/at/common.ts";
import {
  parseQuectelServingCell,
  parseQuectelCsi,
  withCsi,
  parseQuectelTempSensors,
  parseQuectelCaInfo,
  parseQuectelNeighbours,
  parseQuectelRsrpByRat,
  QUECTEL_MODES,
  QUECTEL_SELECTABLE,
  QUECTEL_MODE_LIST,
  quectelModeOf,
  quectelModeParts,
  parseQuectelTemp,
  parseQuectelDataCounter,
  quectelCounterOf,
  counterTraffic,
  parseQuectelLteCellLock,
  type QuectelLine,
  quectelLineOf,
  UNISOC_MODES,
  unisocModeOf,
  parseUnisocBands,
  parseUnisocOptions,
  parseUnisocCellLock,
  parseQcfgLteBands,
  qcfgBandCommand,
  LTE_LINE_MODES,
  parseLteLineCellLock,
  parseQcfgMode,
  qcfgModeCommand,
} from "../protocols/at/quectel.ts";
import {
  type FibocomActForm,
  type FibocomCellLock,
  type FibocomNrCellForm,
  fibocomModeOf,
  fibocomNrCellLockCommand,
  parseFibocomCellLock,
  FIBOCOM_RAT_OF_MODE,
  FIBOCOM_MODE_LIST,
  type FibocomSupported,
  fibocomActCommand,
  fibocomBandCode,
  fibocomBandOf,
  fibocomOpenCommand,
  parseFibocomAct,
  parseFibocomActForm,
  parseFibocomSupported,
  parseFibocomCaInfo,
  parseFibocomCcInfo,
  parseFibocomTemp,
  parseFm350Temp,
  FM350_TEMPERATURE,
  isFm350,
} from "../protocols/at/fibocom.ts";
import { ALL_BANDS_64_HEX } from "../band-mask.ts";
import { bandsToHex, bandsToList, checkCellLock, checkLockBands, listToBands, coversBandForm, sameBandForm } from "./bands.ts";
import { settleNothingToRead } from "./cellular.ts";
import type { DriverCredentials, DriverPrecheck, DriverProtocol } from "./client.ts";
import { DriverLoginMethodError, DriverSessionClosedError, wrongPassword } from "./login.ts";
import { type LockPart, RollbackExpired, acceptedLockStep, awaitConnection, noteSent, sameBands, settleBandLock, settleCellLock, settleCellLocks, settleDataSwitch, settleRestart, settleUnlock } from "./readback.ts";
import { type AssembledSms, assembleSegments, settleSmsCount, storedIndices } from "./sms.ts";
import { type FormSettle, formsInOrder, sendInForms, tookForm } from "./write-forms.ts";
import type { LanHttp } from "../protocols/transport.ts";
import { UBUS_ANONYMOUS_SESSION, UbusRpc } from "../protocols/ubus.ts";
import type {
  DriverBandLockTarget,
  DriverRestore,
  DriverCellLockTarget,
  DriverCellular,
  DriverCellularState,
  DriverDataLink,
  DriverHost,
  DriverIdentity,
  DriverLockState,
  DriverSessionHandle,
  DriverSms,
  DriverSmsSendOptions,
  DriverSmsSendOutcome,
  DriverTelemetry,
} from "./types.ts";
import type { CellLockState, DriverNeighbour, DriverNetworkMode } from "../protocols/readings.ts";
import { bandOf, fieldOf, iccidOf, imeiOf, imsiOf, intOf, isPlainObject, labelOf, pciOf, textOf } from "../protocols/values.ts";

/**
 * OpenWrt routers with Quectel (RM500, RM520, RG500, RG520, RM551...) or Fibocom (FM650, FM350,
 * FM160, FG370...) 5G/4G cellular modules:
 *
 * 1. OpenWrt ubus JSON-RPC 2.0 lifecycle over `POST /ubus`:
 *    - Anonymous token `"00000000000000000000000000000000"` calls `session.login` with username & password.
 *    - AT commands executed via ubus modem RPC (`gl-modem`, `modem_ctrl`, `QModem`, `at`, `modem`).
 *    - Single session released in `finally` via `session.destroy`.
 *
 * 2. Quectel modules:
 *    - Telemetry: `ATI`, `AT+QGMR`, `AT+QENG="servingcell"` (SA/NSA/LTE), `AT+QCAINFO`,
 *      `AT+QENG="neighbourcell"`, `AT+QRSRP`, `AT+QNWCFG`, `AT+QTEMP`.
 *    - LTE SINR formula: `SINR_dB = 2 * X - 20` for raw integer $X \in [0, 30]$.
 *    - Bandwidth & SCS lookup tables per 3GPP & Quectel AT specifications.
 *    - Controls: `AT+QNWPREFCFG` for mode and colon-delimited band locking,
 *      `AT+QNWLOCK="common/4g"` / `AT+QNWLOCK="common/5g"` for cell locking, and `AT+CFUN=1,1` for reboot.
 *    - Two lines take other commands, chosen by the model `ATI` names and never tried in turn (`quectelLineOf`):
 *      RM500U / RG500U / RG200U have one 5G band list, one-word modes and cell locks led by a count;
 *      EC2x / EG2x / EG9x / EM05 take band masks (`AT+QCFG="band"`), a mode number (`AT+QCFG="nwscanmode"`)
 *      and one cell led by an action.
 *
 * 3. Fibocom modules:
 *    - Telemetry: `ATI`, `AT+GMR` / `AT+CGMR`, `AT+GTCCINFO?` (serving & neighbours), `AT+MTSM=1`
 *      (`AT+GTSENRDTEMP=1` on an FM350),
 *      `AT+GTCAINFO?` (secondary carriers: the notes name it; its answer layout is in
 *      docs/dev/sources.md §18.4).
 *    - RSRP conversion: LTE `idx - 140` dBm; NR `idx - 156` dBm.
 *    - Controls: `AT+GTACT` band locking with 100 + band for LTE and `50` + the band number for NR
 *      (`5078`); an unlock writes back the bands `AT+GTACT=?` lists,
 *      `AT+GTCELLLOCK` for 4G/5G cell locking, and `AT+CFUN=1,1` for reboot. Both locks are written
 *      differently from one model to the next: where a model has more than one form on record they go
 *      out in turn, the read-back deciding (`actForms`, `NR_CELL_FORMS`).
 *
 * 4. SMS, either make (3GPP TS 27.005): `AT+CPMS?` counts the storage the modem is set to, `AT+CMGF=0`
 *    then `AT+CMGL=4` lists it as PDUs (a long message as its parts, joined here), `AT+CMGD` deletes.
 *    Listing a message marks it read on the modem, so the read state is FengSui's to keep. Sending
 *    takes two steps on an AT port (`AT+CMGS`, then the PDU at the prompt), which an AT service that
 *    takes one command at a time cannot do: FengSui sends through QModem's `qmodem.send_raw_pdu`,
 *    where that is installed, and reads and deletes everywhere.
 */

const FAMILY = "openwrt" as const;
const UBUS_PATH = "/ubus";
export const OPENWRT_ANONYMOUS_SESSION = UBUS_ANONYMOUS_SESSION;

/** Extract string response from varied OpenWrt AT RPC wrapper responses. */
export function extractAtResponse(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) return raw.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n").trim();
  if (isPlainObject(raw)) {
    for (const key of ["response", "result", "stdout", "at_response", "data", "output", "at_cmd", "cmd_result"]) {
      const val = raw[key];
      if (typeof val === "string") return val.trim();
      if (Array.isArray(val)) return val.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n").trim();
    }
  }
  return "";
}

/** How long a search for networks or a registration may take the module (the modules' manuals give `AT+COPS` three minutes). */
const COPS_TIMEOUT_MS = 180_000;
/**
 * The ubus session's idle timeout `session.login` asks for, in seconds: longer than the longest single
 * call (an `AT+COPS`), with two minutes to spare, so the read-back after a search finds the session
 * still there. The session is destroyed when it ends, so it never lingers that long.
 */
const UBUS_SESSION_TIMEOUT_SEC = Math.ceil(COPS_TIMEOUT_MS / 1000) + 120;

interface UbusRpcCallTarget {
  object: string;
  method: string;
  cmdKey: string;
}

/** The read-only command that finds the AT service: it changes nothing however often it runs. */
const PROBE_AT = "ATI";

const MODEM_RPC_CANDIDATES: ReadonlyArray<UbusRpcCallTarget> = [
  { object: "gl-modem", method: "send_at", cmdKey: "cmd" },
  { object: "modem_ctrl", method: "at_cmd", cmdKey: "cmd" },
  { object: "QModem", method: "send_at", cmdKey: "cmd" },
  { object: "at", method: "send", cmdKey: "cmd" },
  { object: "modem", method: "at", cmdKey: "cmd" },
];

/** The SIM card and the identifiers, read once a minute per router (`SIM_READ_MAX_AGE_MS`). */
interface SimRead {
  sim: SimCardStatus | null;
  ids: NonNullable<DriverTelemetry["ids"]>;
}

const SIM_READ_MAX_AGE_MS = 60_000;
/** By the router's address (each session has a connection of its own); a few routers at most. */
const SIM_READS = new Map<string, { atMs: number; read: SimRead }>();

/** Forget the SIM reads kept: a connection built or pointed elsewhere (`forgetConnection`), and tests. */
export function forgetOpenwrtSimReads(): void {
  SIM_READS.clear();
}

/**
 * What a ubus status says on OpenWrt: `6` ("permission denied") answering `session.login` is a refused
 * password; answering any later call it is the session (expired) or the router's access list (the
 * call not granted), never the password, so it latches nothing. Other statuses: the default error.
 */
export function openwrtStatusError(status: number, object: string, method: string): Error | null {
  if (status !== 6) return null;
  if (object === "session" && method === "login") return wrongPassword("the router refused the password (ubus status 6)");
  return new CpeApiError("ubus-6", `${object}.${method} refused (ubus status 6): the session may have expired, or the router's access list does not allow the call`);
}

const SHOWN_CALLS: ReadonlySet<string> = new Set(["system.info"]);

/**
 * The commands whose answers' structure the device report shows: the module's readings and locks. Not
 * its SIM card and identifiers (`AT+CPIN?`, `AT+CGSN` …), its access points or its messages.
 */
const SHOWN_AT: ReadonlySet<string> = new Set([
  "AT+CFUN?",
  "AT+COPS?",
  "AT+COPS=?",
  'AT+QENG="servingcell"',
  'AT+QENG="neighbourcell"',
  "AT+QCAINFO",
  "AT+QRSRP",
  "AT+QTEMP",
  'AT+QNWCFG="lte_csi"',
  'AT+QNWCFG="nr5g_csi"',
  "AT+QGDCNT?",
  "AT+QGDNRCNT?",
  "AT+QNWPREFCFG=?",
  'AT+QNWPREFCFG="ue_capability_band"',
  'AT+QNWPREFCFG="lte_band"',
  'AT+QNWPREFCFG="nr5g_band"',
  'AT+QNWPREFCFG="nsa_nr5g_band"',
  'AT+QNWPREFCFG="mode_pref"',
  'AT+QNWPREFCFG="nr5g_disable_mode"',
  'AT+QNWLOCK="common/4g"',
  'AT+QNWLOCK="common/5g"',
  'AT+QNWLOCK="common/lte"',
  'AT+QCFG="nwscanmode"',
  'AT+QCFG="band"',
  "AT+GTCCINFO?",
  "AT+GTCAINFO?",
  "AT+GTACT?",
  "AT+GTACT=?",
  "AT+GTCELLLOCK?",
  FM350_TEMPERATURE,
  "AT+MTSM=1",
]);

/**
 * OpenWrt's ubus (`POST /ubus`), plus the way an AT command reaches the module: the first of the
 * modem services that answers (`MODEM_RPC_CANDIDATES`), else QModem's own object. A ubus status 6
 * ("permission denied") answering `session.login` is a refused password; answering any later call it
 * is the session (expired) or the router's access list (the call not granted), never the password.
 */
export class OpenwrtUbusClient extends UbusRpc {
  #resolvedModemRpc: UbusRpcCallTarget | null = null;
  /** QModem's modem section and AT port (`undefined`: not looked for yet; `null`: no QModem here). */
  #qmodem: QmodemTarget | null | undefined = undefined;
  #atViaQmodem = false;

  constructor(http: LanHttp) {
    super(http, { path: UBUS_PATH, statusError: openwrtStatusError, shown: { family: FAMILY, reads: SHOWN_CALLS } });
  }

  /**
   * QModem's first modem with an AT port, from its UCI configuration (`uci get qmodem`): the section
   * its `qmodem` object is asked by, and the port its `send_at` wants named. `null` without QModem.
   */
  async qmodem(): Promise<QmodemTarget | null> {
    if (this.#qmodem !== undefined) return this.#qmodem;
    this.#qmodem = null;
    try {
      const values = fieldOf(await this.call("uci", "get", { config: "qmodem" }), "values");
      if (isPlainObject(values)) {
        for (const [section, options] of Object.entries(values)) {
          const port = isPlainObject(options) ? textOf(options["at_port"]) : null;
          if (port !== null && /^\/dev\/[A-Za-z0-9_./-]{1,48}$/.test(port) && /^[A-Za-z0-9_]{1,32}$/.test(section)) {
            this.#qmodem = { section, port };
            break;
          }
        }
      }
    } catch {
      // No QModem (or its configuration is not ours to read): the other AT services remain
    }
    return this.#qmodem;
  }

  async #qmodemAt(target: QmodemTarget, cmd: string, timeoutMs?: number): Promise<string> {
    return qmodemText(await this.call("qmodem", "send_at", { config_section: target.section, params: { at: cmd, port: target.port } }, timeoutMs));
  }

  /**
   * Run an AT command through the modem RPC target, found first with a read-only `ATI` when it is not
   * known yet. A write is sent to one service only: tried on each candidate in turn, a command that one
   * of them ran but answered too slowly would run again on the next (a PIN sent twice uses up two of the
   * SIM card's tries). `timeoutMs`: how long this one request may take (a search for networks takes minutes).
   */
  async execAt(cmd: string, timeoutMs?: number): Promise<string> {
    const answer = await this.#sendAt(cmd, timeoutMs);
    return SHOWN_AT.has(cmd) && answer !== "" ? this.http.saw(`${FAMILY} ${cmd}`, answer) : answer;
  }

  async #sendAt(cmd: string, timeoutMs?: number): Promise<string> {
    if (!this.#atViaQmodem && !this.#resolvedModemRpc) {
      const probed = await this.#resolveAtChannel(PROBE_AT, cmd === PROBE_AT ? timeoutMs : undefined);
      if (cmd === PROBE_AT) return probed;
    }
    if (this.#atViaQmodem && this.#qmodem) return await this.#qmodemAt(this.#qmodem, cmd, timeoutMs);
    if (this.#resolvedModemRpc) {
      const res = await this.call(this.#resolvedModemRpc.object, this.#resolvedModemRpc.method, { [this.#resolvedModemRpc.cmdKey]: cmd }, timeoutMs);
      return extractAtResponse(res);
    }
    throw new CpeApiError("no-modem-rpc", "No known modem AT RPC service found on OpenWrt (tried gl-modem, modem_ctrl, QModem, at, modem, qmodem)");
  }

  /** Find the service that runs AT commands, with the read-only `probe`; its answer is returned. */
  async #resolveAtChannel(probe: string, timeoutMs?: number): Promise<string> {
    // The first candidate whose answer has text in it is the modem's: one that answers nothing (a
    // service of that name that is not the modem's) is passed over, and taken only when nothing else answers
    let silent: UbusRpcCallTarget | null = null;
    for (const target of MODEM_RPC_CANDIDATES) {
      try {
        const res = await this.call(target.object, target.method, { [target.cmdKey]: probe }, timeoutMs);
        const text = extractAtResponse(res);
        if (text !== "") {
          this.#resolvedModemRpc = target;
          return text;
        }
        silent ??= target;
      } catch {
        // try next candidate
      }
    }
    // QModem's own object, which wants the modem's section and port named
    const qmodem = await this.qmodem();
    if (qmodem) {
      const text = await this.#qmodemAt(qmodem, probe, timeoutMs);
      this.#atViaQmodem = true;
      return text;
    }
    if (silent) {
      this.#resolvedModemRpc = silent;
      return "";
    }
    throw new CpeApiError("no-modem-rpc", "No known modem AT RPC service found on OpenWrt (tried gl-modem, modem_ctrl, QModem, at, modem, qmodem)");
  }
}

interface QmodemTarget {
  section: string;
  port: string;
}

/** What a QModem method answered from the modem: the `res` text of its `at_cfg` / `result` object (or of the answer itself). */
export function qmodemText(answer: unknown): string {
  for (const holder of [fieldOf(answer, "at_cfg"), fieldOf(answer, "result"), answer]) {
    const res = isPlainObject(holder) ? holder["res"] : undefined;
    if (typeof res === "string") return res.trim();
  }
  return "";
}

function fibocomBands(act: ReturnType<typeof parseFibocomAct>, model: string | null): Pick<DriverLockState, "lteBands" | "nrBands" | "networkMode"> {
  return {
    lteBands: act?.lte ?? null,
    nrBands: act?.nr ?? null,
    networkMode: act ? fibocomModeOf(act.rat, model) : null,
  };
}

/** `AT+GTACT` RAT selections that include 3G: a 3G band list belongs to these alone. */
const RATS_WITH_3G: ReadonlyArray<number> = [1, 4, 10, 16, 20];

/** How often the setting is read after an answered `AT+GTACT` on an FM350, and after a refused one, 5 seconds apart. */
const FM350_READS = 7;
const FM350_READS_REFUSED = 4;
const FM350_READ_EVERY_MS = 5_000;

type ActFormName = "with-3g" | "prefer-4g" | "prefer-5g" | "no-preference" | "as-read";

/** What an `AT+GTACT` write asks for: the RAT and the band codes of 4G and 5G (none: every band). */
interface ActWrite {
  rat: number;
  lte: string[];
  nr: string[];
}

/**
 * The written forms of `AT+GTACT` on record for a model, the best documented first (docs/dev/sources.md):
 * - FM350: the 3G list first, under RAT 20 (4G + 5G) or 4 (4G + 3G), and 4G alone under RAT 2, each with its own
 *   preferences. It answers an error to 4G and 5G bands under RAT 17, its own setting sent back included.
 *   A list the module does not report is taken from what it supports; without a 3G list there is no such form.
 * - FM160, FM190, FG190, FG131, FG370: the preferences left empty.
 * - FM150, FM650: 5G then 4G preferred; for one RAT alone, the preferences left empty.
 * `as-read` sends the preferences as the module reports them; it is the one form of every other model.
 */
function actForms(model: string | null, before: FibocomActForm, supported: FibocomSupported | null, write: ActWrite): Array<{ name: ActFormName; command: string }> {
  const { rat, lte, nr } = write;
  const umts = before.umtsCodes;
  const bands = [...(RATS_WITH_3G.includes(rat) ? umts : []), ...lte, ...nr];
  const form = (name: ActFormName, command: string) => ({ name, command });
  const asRead = form("as-read", fibocomActCommand(rat, before, bands));
  const noPreference = form("no-preference", fibocomActCommand(rat, { preferRat: null, preferBand: null }, bands));
  const name = model ?? "";
  let forms = [asRead];
  if (isFm350(model)) {
    const all = (codes: string[], every: string[] | undefined): string[] => (codes.length > 0 ? codes : (every ?? []));
    const groups = { umts: all(umts, supported?.umts), lte: all(lte, supported?.lte), nr: all(nr, supported?.nr) };
    if ((rat === 17 || rat === 20) && groups.umts.length > 0 && groups.lte.length > 0 && groups.nr.length > 0) {
      forms = [form("with-3g", fibocomActCommand(20, { preferRat: 6, preferBand: 3 }, [...groups.umts, ...groups.lte, ...groups.nr])), asRead];
    } else if (rat === 4 && nr.length === 0 && groups.umts.length > 0 && groups.lte.length > 0) {
      forms = [form("with-3g", fibocomActCommand(4, { preferRat: 3, preferBand: 3 }, [...groups.umts, ...groups.lte])), asRead];
    } else if (rat === 2 && nr.length === 0 && groups.lte.length > 0) {
      forms = [form("prefer-4g", fibocomActCommand(2, { preferRat: 3, preferBand: 3 }, groups.lte)), asRead];
    }
  } else if (/FM160|F[MG]190|FG131|FG370/i.test(name)) {
    forms = [noPreference, asRead];
  } else if (/FM150|FM650/i.test(name)) {
    if (rat === 17 || rat === 20) forms = [asRead, form("prefer-5g", fibocomActCommand(rat, { preferRat: 6, preferBand: 3 }, [...umts, ...lte, ...nr]))];
    else if (rat === 2 || rat === 14) forms = [asRead, noPreference];
  }
  // The module may already report the very preferences another form names: one request, not two
  return forms.filter((entry, i) => forms.findIndex((other) => other.command === entry.command) === i);
}

/**
 * The written forms of a 5G cell lock on record for a model, the best documented first; every model not
 * named here takes `coded-band`, the FM350 too (its manual has no such command: nothing better is on record).
 */
const NR_CELL_FORMS: ReadonlyArray<{ models: RegExp; forms: ReadonlyArray<FibocomNrCellForm> }> = [
  { models: /(?:^|[^A-Z0-9])FM6/i, forms: ["pair"] },
  { models: /FG650/i, forms: ["pair", "coded-band"] },
  // MediaTek: the manual says the pair alone, public code says the band as a plain number
  { models: /FG3[67]0/i, forms: ["pair", "plain-band", "coded-band"] },
];

function fibocomBandsOf(codes: ReadonlyArray<string> | undefined): number[] | null {
  return codes?.flatMap((code) => fibocomBandOf(code)?.band ?? []) ?? null;
}

// --------------------------------------------------------------------------
// Session Implementation
// --------------------------------------------------------------------------

// Distinguish the three factory lists. A partial reply can never authorize
// writing the standalone defaults to a module's non-standalone preference.
function moduleBands(reply: string) {
  const lte = reply.match(/"lte_band",\s*([0-9:]+)(?=[,\s]|$)/)?.[1];
  const nr = reply.match(/"nr5g_band",\s*([0-9:]+)(?=[,\s]|$)/)?.[1];
  const nsa = reply.match(/"nsa_nr5g_band",\s*([0-9:]+)(?=[,\s]|$)/)?.[1];
  if (!lte || !nr || !nsa) return null;
  const [lteBands, nrSa, nrNsa] = [lte, nr, nsa].map(value => listToBands(value));
  if (!lteBands?.length || !nrSa?.length || !nrNsa?.length) return null;
  return { lte, nr, nsa, form: { lte: lteBands, nrSa, nrNsa } };
}

export class OpenwrtSession implements DriverSessionHandle {
  readonly family = FAMILY;
  readonly hostSource = "dhcp-leases";
  readonly #ubus: OpenwrtUbusClient;
  #brand: ModemBrand = "quectel";
  #identity: DriverIdentity | null = null;
  #open = true;

  constructor(ubus: OpenwrtUbusClient) {
    this.#ubus = ubus;
  }

  get open(): boolean {
    return this.#open;
  }

  // QNWPREFCFG and QNWLOCK are separate settings, as are GTACT and GTCELLLOCK.
  readonly independentBands = true;
  get singleCellSlot(): boolean { return this.#brand === "fibocom"; }

  get brand(): ModemBrand {
    return this.#brand;
  }

  #guard(): void {
    if (!this.#open) throw new DriverSessionClosedError();
  }

  /**
   * Which make the module is, and its identity: `ATI` names it on most modules; `AT+CGMM` (the
   * model alone) when `ATI` does not; failing both, a Quectel-only query (`AT+QENG="servingcell"`)
   * that answers `ERROR` tells a Fibocom module apart from a Quectel one.
   */
  async initModem(): Promise<void> {
    const ati = await this.#ubus.execAt("ATI").catch(() => "");
    let brand = modemBrandOf(ati);
    let cgmm = "";
    if (brand === null) {
      cgmm = await this.#ubus.execAt("AT+CGMM").catch(() => "");
      brand = modemBrandOf(cgmm);
    }
    if (brand === null) {
      const probe = await this.#ubus.execAt('AT+QENG="servingcell"').catch(() => "");
      brand = isAtError(probe) ? "fibocom" : "quectel";
    }
    this.#brand = brand;
    // The model: what `AT+CGMM` named when it was asked (an `ATI` that names no make may not name the module either), else `ATI`'s line
    const model = (cgmm !== "" ? modelLineOf(cgmm) : null) ?? modelLineOf(ati);
    let gmr = "";
    if (this.#brand === "quectel") {
      gmr = await this.#ubus.execAt("AT+QGMR").catch(() => "");
    } else {
      gmr = await this.#ubus.execAt("AT+CGMR").catch(() => "");
    }
    const version = labelOf(gmr.split(/\r?\n/).find((l) => l.trim() && !l.toUpperCase().includes("OK")));
    this.#identity = {
      model: model ?? (this.#brand === "quectel" ? "Quectel 5G Module" : "Fibocom 5G Module"),
      softwareVersion: version,
      // The module's make is the form of the interface it speaks, not a hardware revision the router names
      hardwareVersion: null,
      variant: this.#brand,
    };
  }

  async identify(): Promise<DriverIdentity> {
    this.#guard();
    if (!this.#identity) await this.initModem();
    return this.#identity!;
  }

  async telemetry(): Promise<DriverTelemetry> {
    this.#guard();
    if (!this.#identity) await this.initModem();

    if (this.#brand === "fibocom") return await this.#fibocomTelemetry();

    // Quectel Telemetry; a module that answers the Quectel serving-cell query with an error is a Fibocom one after all
    const servingRaw = await this.#ubus.execAt('AT+QENG="servingcell"').catch(() => "");
    if (isAtError(servingRaw)) {
      this.#brand = "fibocom";
      this.#identity = { ...this.#identity!, variant: "fibocom" };
      return await this.#fibocomTelemetry();
    }
    const serving = parseQuectelServingCell(servingRaw, this.#line);
    const caRaw = await this.#ubus.execAt("AT+QCAINFO").catch(() => "");
    const carriers = parseQuectelCaInfo(caRaw, this.#identity?.model ?? null);
    const rsrpRaw = await this.#ubus.execAt("AT+QRSRP").catch(() => "");
    const rxChains = parseQuectelRsrpByRat(rsrpRaw);
    if (rxChains.lte && serving.lte) serving.lte.rxRsrpDbm = rxChains.lte;
    if (rxChains.nr && serving.nr) serving.nr.rxRsrpDbm = rxChains.nr;

    const tempRaw = await this.#ubus.execAt("AT+QTEMP").catch(() => "");
    const temp = parseQuectelTemp(tempRaw);
    // The downlink's channel state, per serving cell the module has
    if (serving.lte) serving.lte = withCsi(serving.lte, parseQuectelCsi(await this.#ubus.execAt('AT+QNWCFG="lte_csi"').catch(() => ""), "lte_csi"));
    if (serving.nr) serving.nr = withCsi(serving.nr, parseQuectelCsi(await this.#ubus.execAt('AT+QNWCFG="nr5g_csi"').catch(() => ""), "nr5g_csi"));
    // The data counter of the mode the module is in (4G and 5G are counted apart)
    const counterCmd = quectelCounterOf(serving.mode);
    const counter = counterCmd ? parseQuectelDataCounter(await this.#ubus.execAt(counterCmd.command).catch(() => ""), counterCmd.prefix) : null;

    return {
      model: this.#identity!.model,
      softwareVersion: this.#identity!.softwareVersion,
      hardwareVersion: this.#identity!.hardwareVersion,
      variant: this.#brand,
      operatorName: await this.#operatorName(),
      plmn: serving.plmn,
      mode: serving.mode,
      lte: serving.lte,
      nr: serving.nr,
      carriers,
      wan: await this.#wanStatus(serving.mode !== "NONE" ? true : serving.noService ? false : null),
      traffic: counter && counterCmd ? counterTraffic(counter, counterCmd.command) : null,
      temperatureC: temp,
      signalBars: null,
      temperatures: parseQuectelTempSensors(tempRaw),
      ...(await this.#routerStatus()),
    };
  }

  /**
   * What the router and the module say of themselves: the radio switch (`AT+CFUN?`) and the router's
   * uptime and memory (`system info`) on every poll; the SIM card and the identifiers once a minute
   * (they rarely change, and each is one more AT command).
   */
  async #routerStatus(): Promise<Pick<DriverTelemetry, "status" | "ids">> {
    const airplaneMode = parseCfun(await this.#ubus.execAt("AT+CFUN?").catch(() => ""));
    const system = parseSystemInfo(await this.#ubus.call("system", "info", {}).catch(() => null));
    const card = await this.#simRead();
    return { status: { airplaneMode, system, sim: card.sim }, ids: card.ids };
  }

  async #simRead(): Promise<SimRead> {
    const key = this.#ubus.http.baseUrl;
    const cached = SIM_READS.get(key);
    if (cached && Date.now() - cached.atMs < SIM_READ_MAX_AGE_MS) return cached.read;
    const quectel = this.#brand === "quectel";
    const cpin = await this.#ubus.execAt("AT+CPIN?").catch(() => "");
    const qpinc = quectel ? await this.#ubus.execAt('AT+QPINC="SC"').catch(() => "") : "";
    const pin = parseSimPin(cpin, qpinc);
    const read: SimRead = {
      sim: pin.state === null && pin.pinAttemptsLeft === null ? null : { ...pin, pinLockEnabled: null, slot: null },
      ids: {
        imei: imeiOf(atValueLine(await this.#ubus.execAt("AT+CGSN").catch(() => ""), "+CGSN:")),
        imsi: imsiOf(atValueLine(await this.#ubus.execAt("AT+CIMI").catch(() => ""), null)),
        iccid: quectel ? iccidOf(atValueLine(await this.#ubus.execAt("AT+QCCID").catch(() => ""), "+QCCID:")) : null,
      },
    };
    SIM_READS.delete(key);
    SIM_READS.set(key, { atMs: Date.now(), read });
    while (SIM_READS.size > 8) SIM_READS.delete(SIM_READS.keys().next().value ?? key);
    return read;
  }

  /** The registered operator's name (`AT+COPS?`, 3GPP TS 27.007); `null` when the module names none. */
  async #operatorName(): Promise<string | null> {
    return parseOperatorName(await this.#ubus.execAt("AT+COPS?").catch(() => ""));
  }

  async #fibocomTelemetry(): Promise<DriverTelemetry> {
    const ccInfoRaw = await this.#ubus.execAt("AT+GTCCINFO?").catch(() => "");
    const model = this.#identity?.model ?? null;
    const cc = parseFibocomCcInfo(ccInfoRaw, model);
    const carriers = cc.mode === "NONE" ? [] : parseFibocomCaInfo(await this.#ubus.execAt("AT+GTCAINFO?").catch(() => ""));
    // The FM350's manual has a command of its own; `AT+MTSM` is asked where that gives nothing
    const temp = (isFm350(model) ? parseFm350Temp(await this.#ubus.execAt(FM350_TEMPERATURE).catch(() => "")) : null)
      ?? parseFibocomTemp(await this.#ubus.execAt("AT+MTSM=1").catch(() => ""));

    return {
      model: this.#identity!.model,
      softwareVersion: this.#identity!.softwareVersion,
      hardwareVersion: this.#identity!.hardwareVersion,
      variant: this.#brand,
      operatorName: await this.#operatorName(),
      plmn: cc.plmn,
      mode: cc.mode,
      lte: cc.lte,
      nr: cc.nr,
      carriers,
      wan: await this.#wanStatus(cc.mode !== "NONE" ? true : null),
      traffic: null,
      temperatureC: temp,
      signalBars: null,
      ...(await this.#routerStatus()),
    };
  }

  /**
   * Connected devices as LuCI's status page lists them: `luci-rpc` `getDHCPLeases` (LuCI's own rpcd
   * plugin): `dhcp_leases` with `macaddr`, `hostname`, `ipaddr` and `expires` (seconds left, `false`
   * for a lease that does not expire), and `dhcp6_leases` with `ip6addr` / `ip6addrs`, folded into the
   * same device by MAC. A lease does not say whether the device is wired or on Wi-Fi.
   */
  async hosts(): Promise<DriverHost[]> {
    this.#guard();
    let answer: unknown;
    try {
      answer = await this.#ubus.call("luci-rpc", "getDHCPLeases", {});
    } catch (err) {
      // No LuCI (or no lease list) on this router: nothing to read, not a broken session
      if (err instanceof CpeApiError) throw new SectionUnavailableError("The device list", null);
      throw err;
    }
    const v4 = fieldOf(answer, "dhcp_leases");
    const v6 = fieldOf(answer, "dhcp6_leases");
    if (!Array.isArray(v4) && !Array.isArray(v6)) throw new SectionUnavailableError("The device list", null);
    const hosts = new Map<string, DriverHost>();
    for (const lease of (Array.isArray(v4) ? v4 : []).filter(isPlainObject)) {
      const mac = textOf(lease["macaddr"]);
      if (mac === null) continue;
      const expires = lease["expires"];
      const key = normalizeMac(mac) ?? mac.toLowerCase();
      hosts.set(key, { mac, name: labelOf(lease["hostname"]), ipv4: textOf(lease["ipaddr"]), ipv6: [], link: null, connectedSec: null,
        leaseSec: typeof expires === "number" ? expires : null, rssiDbm: null, ...(hosts.has(key) ? { ambiguousMac: true } : {}) });
    }
    // One IPv4 and one IPv6 row normally describe the same client.
    // Two leases in the same family cannot select a unique nickname.
    const seenV6 = new Set<string>();
    for (const lease of (Array.isArray(v6) ? v6 : []).filter(isPlainObject)) {
      const mac = textOf(lease["macaddr"]);
      if (mac === null) continue;
      const listed = lease["ip6addrs"];
      const addresses = [...(Array.isArray(listed) ? listed : []), lease["ip6addr"]].map((a) => textOf(a)).filter((a): a is string => a !== null);
      const key = normalizeMac(mac) ?? mac.toLowerCase();
      const host = hosts.get(key);
      if (host) {
        if (seenV6.has(key)) host.ambiguousMac = true;
        host.ipv6 = [...new Set([...host.ipv6, ...addresses])];
      } else hosts.set(key, { mac, name: labelOf(lease["hostname"]), ipv4: null, ipv6: [...new Set(addresses)], link: null, connectedSec: null, leaseSec: null, rssiDbm: null });
      seenV6.add(key);
    }
    return [...hosts.values()];
  }

  async neighbours(): Promise<DriverNeighbour[]> {
    this.#guard();
    if (!this.#identity) await this.initModem();
    if (this.#brand === "fibocom") {
      const ccInfoRaw = await this.#ubus.execAt("AT+GTCCINFO?").catch(() => "");
      return parseFibocomCcInfo(ccInfoRaw, this.#identity?.model ?? null).neighbours;
    }
    const neighRaw = await this.#ubus.execAt('AT+QENG="neighbourcell"').catch(() => "");
    return parseQuectelNeighbours(neighRaw, this.#line);
  }

  /** Which of Quectel's command forms the module takes. */
  get #line(): QuectelLine {
    return quectelLineOf(this.#identity?.model ?? null);
  }

  nrDisableForMode(mode: DriverNetworkMode): 0 | 1 | 2 | null {
    return this.#brand === "quectel" && this.#line === "qualcomm" ? QUECTEL_MODES[mode].disable : null;
  }

  // The preference fields are explicit lists even when every band is
  // open. Only use a previous capability table from this same session,
  // and only for comparison. Writes still require a fresh response.
  #capabilities: ReturnType<typeof moduleBands> = null;
  async #readCapabilities(forWrite = false) {
    const reply = await this.#ubus.execAt('AT+QNWPREFCFG="ue_capability_band"').catch(() => "");
    const current = moduleBands(reply);
    if (!current) return forWrite ? null : this.#capabilities;
    if (this.#capabilities && !sameBandForm(current.form, this.#capabilities.form)) {
      if (forWrite) return null;
      if (coversBandForm(this.#capabilities.form, current.form)) return this.#capabilities;
      if (!coversBandForm(current.form, this.#capabilities.form)) return null;
    }
    this.#capabilities = current;
    return current;
  }

  async #writeCapabilities(restoring: boolean) {
    const caps = await this.#readCapabilities(true);
    if (caps) return caps;
    if (restoring) throw new RollbackExpired();
    throw new CpeAnswerFormatError("The module named no capability band list to unlock to: nothing was written");
  }

  async lockState(): Promise<DriverLockState> {
    this.#guard();
    if (!this.#identity) await this.initModem();

    if (this.#brand === "fibocom") {
      const gtact = await this.#ubus.execAt("AT+GTACT?").catch(() => "");
      const cell = await this.#ubus.execAt("AT+GTCELLLOCK?").catch(() => "");

      const act = parseFibocomAct(gtact);
      const cells = parseFibocomCellLock(cell);

      return {
        ...fibocomBands(act, this.#identity?.model ?? null),
        lteCell: cells?.lteCell ?? null,
        nrCell: cells?.nrCell ?? null,
        supportedLte: fibocomBandsOf(this.#fibocomSupported?.lte),
        supportedNr: fibocomBandsOf(this.#fibocomSupported?.nr),
      };
    }

    // Quectel Lock State
    if (this.#line === "unisoc") return await this.#unisocLockState();
    if (this.#line === "lte") return await this.#lteLineLockState();
    const caps = await this.#readCapabilities();
    const lteCaps = caps?.lte;
    const nrCaps = caps?.nr;
    const nsaCaps = caps?.nsa;
    const prefLte = await this.#ubus.execAt('AT+QNWPREFCFG="lte_band"').catch(() => "");
    const prefNr = await this.#ubus.execAt('AT+QNWPREFCFG="nr5g_band"').catch(() => "");
    const prefNsa = await this.#ubus.execAt('AT+QNWPREFCFG="nsa_nr5g_band"').catch(() => "");
    const prefMode = await this.#ubus.execAt('AT+QNWPREFCFG="mode_pref"').catch(() => "");
    const prefDisable = await this.#ubus.execAt('AT+QNWPREFCFG="nr5g_disable_mode"').catch(() => "");
    const lock4g = await this.#ubus.execAt('AT+QNWLOCK="common/4g"').catch(() => "");
    const lock5g = await this.#ubus.execAt('AT+QNWLOCK="common/5g"').catch(() => "");

    const lteRaw = prefLte.match(/\+QNWPREFCFG:\s*"lte_band",\s*([0-9:]+)/)?.[1];
    const nrRaw = prefNr.match(/\+QNWPREFCFG:\s*"nr5g_band",\s*([0-9:]+)/)?.[1];
    const nsaRaw = prefNsa.match(/\+QNWPREFCFG:\s*"nsa_nr5g_band",\s*([0-9:]+)/)?.[1];
    // A setting the module did not answer for is unknown, never "every band"
    const lteBands = lteRaw && lteCaps ? (lteRaw === lteCaps ? "all" : listToBands(lteRaw)) : null;
    const nrBands = nrRaw && nrCaps ? (nrRaw === nrCaps ? "all" : listToBands(nrRaw)) : null;
    const nrNsaBands = nsaRaw && nsaCaps ? (nsaRaw === nsaCaps ? "all" : listToBands(nsaRaw)) : null;
    const mode = quectelModeOf(prefMode, prefDisable);
    const { preference, nrDisable } = quectelModeParts(prefMode, prefDisable);
    const networkMode = mode === "auto" || mode === "lte" || mode === "nr_sa" || mode === "nr_nsa" ? mode : null;

    const lteCell: CellLockState | null = parseQuectelLteCellLock(lock4g);

    const nrAnswer = /\+QNWLOCK:[ \t]*"common\/5g"[ \t]*,([^\r\n]{0,160})(?=[\r\n]|$)/.exec(lock5g)?.[1]?.trim();
    // Only a bare zero reports a release. Zero is also a valid PCI in a lock.
    let nrCell: CellLockState | null = nrAnswer === "0" ? { locked: false } : null;
    if (nrAnswer?.includes(",")) {
      const [pci, arfcn, scs, band] = nrAnswer.split(",");
      nrCell = { locked: true, pci: pciOf(pci, "NR"), arfcn: intOf(arfcn), scsKhz: intOf(scs), band: bandOf(band) };
    }

    return {
      lteBands,
      nrBands,
      lteCell,
      nrCell,
      networkMode,
      modeParts: { preference: preference === "wcdma" ? null : preference, nrDisable },
      ...(caps ? { bandForm: caps.form, explicitBands: true as const } : { missingBandCapabilities: true as const }),
      supportedLte: listToBands(lteCaps ?? null),
      supportedNr: listToBands(nrCaps ?? null),
      nrNsaBands,
      supportedNrNsa: listToBands(nsaCaps ?? null),
    };
  }

  /** A UNISOC module: one 5G list for SA and NSA, one word for the mode, a line per locked cell. */
  async #unisocLockState(): Promise<DriverLockState> {
    const ask = (setting: string): Promise<string> => this.#ubus.execAt(setting).catch(() => "");
    const options = await ask("AT+QNWPREFCFG=?");
    const supportedLte = parseUnisocOptions(options, "lte_band");
    const supportedNr = parseUnisocOptions(options, "nr5g_band");
    const lte = parseUnisocBands(await ask('AT+QNWPREFCFG="lte_band"'), "lte_band");
    const nr = parseUnisocBands(await ask('AT+QNWPREFCFG="nr5g_band"'), "nr5g_band");
    const mode = unisocModeOf(await ask('AT+QNWPREFCFG="mode_pref"'));
    return {
      lteBands: supportedLte && sameBands("all", lte, supportedLte) ? "all" : lte,
      nrBands: supportedNr && sameBands("all", nr, supportedNr) ? "all" : nr,
      lteCell: parseUnisocCellLock(await ask('AT+QNWLOCK="common/lte"'), "LTE"),
      nrCell: parseUnisocCellLock(await ask('AT+QNWLOCK="common/5g"'), "NR"),
      networkMode: mode === "auto" || mode === "lte" || mode === "nr_sa" || mode === "nr_nsa" ? mode : null,
      supportedLte,
      supportedNr,
    };
  }

  /** A 4G module of the EC2x manual: its LTE band mask, its network mode and its one cell lock. It has no 5G. */
  async #lteLineLockState(): Promise<DriverLockState> {
    const mode = parseQcfgMode(await this.#ubus.execAt('AT+QCFG="nwscanmode"').catch(() => ""));
    return {
      lteBands: parseQcfgLteBands(await this.#ubus.execAt('AT+QCFG="band"').catch(() => "")),
      nrBands: null,
      lteCell: parseLteLineCellLock(await this.#ubus.execAt('AT+QNWLOCK="common/lte"').catch(() => "")),
      nrCell: null,
      networkMode: mode === "auto" || mode === "lte" ? mode : null,
      supportedLte: null,
      supportedNr: null,
    };
  }

  /**
   * The read-back after every band was asked for. A module that does not name its bands answers with a list
   * that nothing can be compared with: it counts as not read, never as a match or as a refusal.
   */
  async #lockStateAfter(all: { lte: boolean; nr: boolean }): Promise<DriverLockState | null> {
    const after = await this.lockState().catch(() => null);
    if (!after) return null;
    const checkable = (asked: boolean, bands: DriverLockState["lteBands"], supported: number[] | null) => (asked && Array.isArray(bands) && !supported?.length ? null : bands);
    return { ...after, lteBands: checkable(all.lte, after.lteBands, after.supportedLte), nrBands: checkable(all.nr, after.nrBands, after.supportedNr) };
  }

  /** The band lock of the two Quectel lines with forms of their own. `lte` and `nr` are checked bands. */
  async #lockLineBands(line: "unisoc" | "lte", target: DriverBandLockTarget, lte: number[] | "all", nr: number[] | "all" | null, previous: DriverLockState | undefined, check: WriteCheck): Promise<void> {
    const send = async (label: string, cmd: string): Promise<void> => {
      noteSent(check, FAMILY, label);
      if (isAtError(await this.#ubus.execAt(cmd))) throw new CpeApiError("at-error", `${label} refused`);
    };
    if (line === "lte") {
      if (Array.isArray(nr)) throw new CpeControlValidationError("This module is 4G only: it has no 5G bands to lock. Nothing was sent.");
      const scanMode = target.networkMode === null ? null : LTE_LINE_MODES[target.networkMode];
      if (scanMode === undefined) throw new CpeControlValidationError("This module is 4G only: it has no 5G network mode. Nothing was sent.");
      if (!target.keepLte) {
        await send("AT+QCFG/band", qcfgBandCommand(lte === "all" ? ALL_BANDS_64_HEX : bandsToHex(lte)));
        acceptedLockStep(check, "lteBands");
      }
      if (scanMode !== null && previous?.networkMode !== target.networkMode) {
        await send("AT+QCFG/nwscanmode", qcfgModeCommand(scanMode));
        acceptedLockStep(check, "preference");
      }
      settleBandLock(check, { lte, nr: null, networkMode: target.networkMode }, await this.#lockStateAfter({ lte: lte === "all", nr: false }));
      return;
    }
    if (!target.keepLte) {
      await send("AT+QNWPREFCFG/lte_band", `AT+QNWPREFCFG="lte_band",${lte === "all" ? "0" : bandsToList(lte, ":")}`);
      acceptedLockStep(check, "lteBands");
    }
    if (nr !== null) {
      await send("AT+QNWPREFCFG/nr5g_band", `AT+QNWPREFCFG="nr5g_band",${nr === "all" ? "0" : bandsToList(nr, ":")}`);
      acceptedLockStep(check, "nrBands");
    }
    if (target.networkMode !== null && previous?.networkMode !== target.networkMode) {
      await send("AT+QNWPREFCFG/mode_pref", `AT+QNWPREFCFG="mode_pref",${UNISOC_MODES[target.networkMode]}`);
      acceptedLockStep(check, "preference");
    }
    settleBandLock(check, { lte, nr, networkMode: target.networkMode }, await this.#lockStateAfter({ lte: lte === "all", nr: nr === "all" }));
  }

  /** The lists an unlock wrote back as "every band" in this session: its read-back compares with them. */
  #fibocomSupported: FibocomSupported | null = null;

  /** The command uses a new GTACT reading for its preferences. This is the last
   * chance to respect a manual band or mode edit before the combined write. */
  async #fibocomForm(restore: DriverRestore | undefined, previous: DriverLockState | undefined) {
    const act = parseFibocomActForm(await this.#ubus.execAt("AT+GTACT?").catch(() => ""));
    if (restore && previous) {
      if (!act) throw new RollbackExpired();
      restore.recheck({ ...previous, ...fibocomBands(act, this.#identity?.model ?? null) });
    }
    return act;
  }

  /** The last `AT+GTACT` write was answered with an error, and the last read of the setting with nothing at all. */
  #actRefused = false;
  #actSilent = false;

  /**
   * Time for an FM350 to show a change: it registers again for 20 to 30 seconds after one, so an answered write
   * is read back for 30 seconds; where it never shows, that leaves the session time for the write-back and
   * for no other form (`FORMS_WITHIN_MS`). After an error it gets 15, in case the module applies it all the
   * same. The other manuals say at once.
   */
  get #actSettle(): FormSettle | undefined {
    if (!isFm350(this.#identity?.model ?? null)) return undefined;
    const reads = (): number => (this.#actRefused ? FM350_READS_REFUSED : FM350_READS);
    return {
      get reads() {
        return reads();
      },
      // A read the module left unanswered has taken that long already
      pause: () => (this.#actSilent ? Promise.resolve() : this.#ubus.http.sleep(FM350_READ_EVERY_MS)),
    };
  }

  /**
   * The setting after a write. An FM350's AT port may be silent while it registers again: a read there ends
   * after 5 seconds, so that silence cannot use up the session before the earlier setting is written back.
   */
  async #actAfter(): Promise<FibocomActForm | null> {
    this.#actSilent = false;
    const answer = await this.#ubus.execAt("AT+GTACT?", isFm350(this.#identity?.model ?? null) ? FM350_READ_EVERY_MS : undefined).catch((err: unknown) => {
      this.#actSilent = err instanceof Error && err.name === "TimeoutError";
      return "";
    });
    return parseFibocomActForm(answer);
  }

  /** After the one answered `AT+GTACT` of a write: give an FM350 its time, until the setting shows. */
  async #awaitAct(shown: (act: FibocomActForm) => boolean): Promise<void> {
    this.#actRefused = false;
    const settle = this.#actSettle;
    if (!settle) return;
    for (let read = 1; ; read += 1) {
      const act = await this.#actAfter();
      if ((act && shown(act)) || read >= settle.reads) return;
      await settle.pause();
    }
  }

  /** The bands the module says it has, read where a write or its read-back needs them. */
  async #readSupported(everyBand: boolean): Promise<FibocomSupported | null> {
    if (!everyBand && !isFm350(this.#identity?.model ?? null)) return null;
    this.#fibocomSupported = parseFibocomSupported(await this.#ubus.execAt("AT+GTACT=?").catch(() => "")) ?? this.#fibocomSupported;
    return this.#fibocomSupported;
  }

  /**
   * One `AT+GTACT` write: in the forms on record for the model, or sent as reported where it has none. `true` a form
   * took, `false` none did, `null` it could not be read back, `undefined` the one form was answered and
   * its caller reads it back. `named` says whether a reading shows what was asked for (`null`: it cannot say).
   */
  async #writeAct(check: WriteCheck, before: FibocomActForm, supported: FibocomSupported | null, write: ActWrite, named: (act: FibocomActForm) => boolean | null, refused: (answer: string) => CpeApiError): Promise<boolean | null | undefined> {
    const model = this.#identity?.model ?? null;
    const fm350 = isFm350(model);
    const forms = actForms(model, before, supported, write);
    const send = async (command: string): Promise<void> => {
      this.#actRefused = false;
      const answer = await this.#ubus.execAt(command);
      if (!isAtError(answer)) return;
      this.#actRefused = true;
      throw refused(answer);
    };
    noteSent(check, FAMILY, "AT+GTACT");
    const [only] = forms;
    // The setting as reported and nothing else on record: sent as ever, without a list of forms
    if (forms.length === 1 && only?.name === "as-read") {
      await send(only.command);
      await this.#awaitAct((act) => named(act) !== false);
      return undefined;
    }
    // An empty list and the module's whole list are the same setting; so are RAT 17 and 20 on an FM350,
    // whose preferences and 3G list come with the form
    const list = (codes: string[], every: string[] | undefined): string => [...(codes.length > 0 ? codes : (every ?? []))].sort().join(",");
    const key = (act: FibocomActForm): string =>
      [fm350 && act.rat === 17 ? 20 : act.rat, ...(fm350 ? [] : [act.preferRat, act.preferBand, act.umtsCodes.join(",")]), list(act.lteCodes, supported?.lte), list(act.nrCodes, supported?.nr)].join(";");
    // Written back as reported, except on an FM350, which refuses that: there in its first form
    const back = (fm350 && actForms(model, before, supported, { rat: before.rat, lte: before.lteCodes, nr: before.nrCodes })[0]?.command)
      || fibocomActCommand(before.rat, before, [...before.umtsCodes, ...before.lteCodes, ...before.nrCodes]);
    const result = await sendInForms<FibocomActForm, ActFormName>({
      endpoint: `${FAMILY}:AT+GTACT`,
      check,
      forms: formsInOrder(check, "gtact", forms.map(({ name, command }) => ({ name, send: () => send(command), took: (act: FibocomActForm) => named(act) === true }))),
      read: () => this.#actAfter(),
      unchanged: (act) => key(act) === key(before),
      unclear: (act) => named(act) === null,
      restore: () => send(back),
      onForm: tookForm(check, "gtact"),
      settle: this.#actSettle,
    });
    return result.took;
  }

  async setBandLock(target: DriverBandLockTarget, check: WriteCheck): Promise<void> {
    this.#guard();
    if (!this.#identity) await this.initModem();

    const previous = target.restore && await this.lockState();
    if (previous) target.restore?.recheck(previous);
    const lte = target.lte === "all" ? "all" : checkLockBands("LTE", target.lte, null);
    const nr = target.nr === null || target.nr === "all" ? target.nr : checkLockBands("NR", target.nr, null);

    if (this.#brand === "fibocom") {
      // One command carries the RAT selection and every band: what is not asked for goes back as reported
      const mode = target.networkMode;
      if (mode !== null && FIBOCOM_RAT_OF_MODE[mode] === undefined) {
        throw new CpeControlValidationError("This module's AT+GTACT is documented for automatic (4G + 5G) and 5G standalone only: leave the network mode out, or pick one of those");
      }
      const supported = await this.#readSupported(lte === "all" || nr === "all");
      const current = await this.#fibocomForm(target.restore, previous);
      if (!current) throw new CpeAnswerFormatError("The module did not report the radio settings needed to change bands. Nothing was sent.");
      const write: ActWrite = {
        rat: (mode === null ? undefined : FIBOCOM_RAT_OF_MODE[mode]) ?? current.rat,
        lte: lte === "all" ? [] : lte.map((band) => fibocomBandCode("LTE", band)),
        nr: nr === null ? current.nrCodes : nr === "all" ? [] : nr.map((band) => fibocomBandCode("NR", band)),
      };
      const model = this.#identity?.model ?? null;
      // "Every band" read back as a list is told only by the module's own list of what it has
      const shows = (asked: number[] | "all", got: number[] | "all", every: number[] | null): boolean | null =>
        asked === "all" && got !== "all" && !every?.length ? null : sameBands(asked, got, every);
      const sent = await this.#writeAct(check, current, supported, write, (act) => {
        const parts = [
          shows(lte, act.lte, fibocomBandsOf(supported?.lte)),
          nr === null ? true : shows(nr, act.nr, fibocomBandsOf(supported?.nr)),
          mode === null || fibocomModeOf(act.rat, model) === mode,
        ];
        return parts.includes(false) ? false : parts.includes(null) ? null : true;
      }, () => new CpeApiError("at-error", "AT+GTACT refused the band lock"));
      settleBandLock(check, { lte, nr, networkMode: mode }, sent === null ? null : await this.lockState().catch(() => null));
      return;
    }

    const line = this.#line;
    if (line !== "qualcomm") return await this.#lockLineBands(line, target, lte, nr, previous, check);

    // Quectel Band Lock. "all" is the module's own capability list, written back as it reports it
    const nsa = target.nrNsa === undefined ? nr
      : Array.isArray(target.nrNsa) ? checkLockBands("NR", target.nrNsa, null) : target.nrNsa;
    const wantsAll = (!target.keepLte && lte === "all") || nr === "all" || nsa === "all";
    const caps = wantsAll ? await this.#writeCapabilities(!!target.restore) : null;
    const lteList = lte === "all" ? (caps?.lte ?? null) : bandsToList(lte, ":");
    const nrList = nr === null ? null : nr === "all" ? (caps?.nr ?? null) : bandsToList(nr, ":");
    const nsaList = nsa === null ? null : nsa === "all" ? (caps?.nsa ?? null) : bandsToList(nsa, ":");
    const send = async (label: string, cmd: string): Promise<void> => {
      noteSent(check, FAMILY, label);
      if (isAtError(await this.#ubus.execAt(cmd))) throw new CpeApiError("at-error", `${label} refused`);
    };
    if (!target.keepLte && lteList !== null) {
      await send("AT+QNWPREFCFG/lte_band", `AT+QNWPREFCFG="lte_band",${lteList}`);
      acceptedLockStep(check, "lteBands");
    }
    if (nrList !== null) {
      await send("AT+QNWPREFCFG/nr5g_band", `AT+QNWPREFCFG="nr5g_band",${nrList}`);
      acceptedLockStep(check, "nrBands");
    }
    if (nsaList !== null) {
      await send("AT+QNWPREFCFG/nsa_nr5g_band", `AT+QNWPREFCFG="nsa_nr5g_band",${nsaList}`);
      acceptedLockStep(check, "nrNsaBands");
    }
    const disable = target.networkMode === null ? null : target.nrDisable ?? QUECTEL_MODES[target.networkMode].disable;
    if (target.networkMode !== null) {
      // Only a recovery has a fresh rechecked previous state here. Keep the
      // original command order and skip each step already restored.
      if (disable !== null && previous?.modeParts?.nrDisable !== disable) {
        await send("AT+QNWPREFCFG/nr5g_disable_mode", `AT+QNWPREFCFG="nr5g_disable_mode",${disable}`);
        acceptedLockStep(check, "nrDisable");
      }
      if (previous?.modeParts?.preference !== target.networkMode) {
        await send("AT+QNWPREFCFG/mode_pref", `AT+QNWPREFCFG="mode_pref",${QUECTEL_MODES[target.networkMode].pref}`);
        acceptedLockStep(check, "preference");
      }
    }
    settleBandLock(check, { lte, nr, nrNsa: nsa, networkMode: target.networkMode,
      ...(disable === null ? {} : { nrDisable: disable }) }, await this.lockState().catch(() => null));
  }

  async setCellLock(target: DriverCellLockTarget, check: WriteCheck): Promise<void> {
    this.#guard();
    if (!this.#identity) await this.initModem();
    const checked = checkCellLock(target);

    if (this.#brand === "fibocom") {
      if (checked.rat === "NR") return await this.#fibocomNrCellLock(checked, check);
      noteSent(check, FAMILY, "AT+GTCELLLOCK");
      await this.#sendCellLock(`AT+GTCELLLOCK=1,0,0,${checked.arfcn},${checked.pci}`);
      settleCellLock(check, checked, await this.lockState().catch(() => null), "pair");
      return;
    }

    // Quectel Cell Lock
    const line = this.#line;
    if (line === "unisoc" || (line === "lte" && checked.rat === "LTE")) {
      // The second field is a count on the first line (one cell) and an action on the other (2: channel and PCI)
      const lte = checked.rat === "LTE";
      noteSent(check, FAMILY, lte ? "AT+QNWLOCK/lte" : "AT+QNWLOCK/5g");
      const answer = await this.#ubus.execAt(`AT+QNWLOCK="common/${lte ? "lte" : "5g"}",${line === "unisoc" ? 1 : 2},${checked.arfcn},${checked.pci}`);
      if (isAtError(answer)) throw new CpeApiError("at-error", `QNWLOCK ${lte ? "4G" : "5G"} refused`);
      settleCellLock(check, checked, await this.lockState().catch(() => null), "pair");
      return;
    }
    if (checked.rat === "LTE") {
      const cmd = `AT+QNWLOCK="common/4g",1,${checked.arfcn},${checked.pci}`;
      noteSent(check, FAMILY, "AT+QNWLOCK/4g");
      const answer = await this.#ubus.execAt(cmd);
      if (answer.includes("ERROR")) throw new CpeApiError("at-error", "QNWLOCK 4G refused");
    } else {
      const scs = checked.scsKhz ?? 30;
      const cmd = `AT+QNWLOCK="common/5g",${checked.pci},${checked.arfcn},${scs},${checked.band}`;
      noteSent(check, FAMILY, "AT+QNWLOCK/5g");
      const answer = await this.#ubus.execAt(cmd);
      if (answer.includes("ERROR")) throw new CpeApiError("at-error", "QNWLOCK 5G refused");
    }
    settleCellLock(check, checked, await this.lockState().catch(() => null), checked.rat === "NR" ? "tuned" : "pair");
  }

  /** The answer stays out of the message: a module with its echo on repeats the command, cell and all. */
  async #sendCellLock(command: string): Promise<void> {
    const answer = await this.#ubus.execAt(command);
    if (answer.includes("ERROR")) throw new CpeApiError("at-error", "GTCELLLOCK refused");
  }

  /** One 5G cell on a Fibocom module, in the forms on record for the model (`NR_CELL_FORMS`). */
  async #fibocomNrCellLock(cell: ReturnType<typeof checkCellLock>, check: WriteCheck): Promise<void> {
    const model = this.#identity?.model ?? "";
    const names = NR_CELL_FORMS.find((entry) => entry.models.test(model))?.forms ?? (["coded-band"] as const);
    const forms = names.flatMap((name) => {
      const command = fibocomNrCellLockCommand(name, cell);
      return command === null ? [] : [{ name, command }];
    });
    const last = forms.at(-1);
    if (!last) throw new CpeControlValidationError(`This module locks 5G cells with a 15 or 30 kHz subcarrier spacing only (asked: ${String(cell.scsKhz)} kHz); nothing was sent`);
    const settle = async (form: FibocomNrCellForm | null, read = true): Promise<void> =>
      settleCellLock(check, cell, read ? await this.lockState().catch(() => null) : null, form === null || form === "pair" ? "pair" : "tuned");
    const read = async () => parseFibocomCellLock(await this.#ubus.execAt("AT+GTCELLLOCK?").catch(() => ""));
    const before = forms.length > 1 ? await read() : null;
    noteSent(check, FAMILY, "AT+GTCELLLOCK");
    // One form, or a lock that could not be read beforehand: FengSui's own form alone, the last on the list
    if (!before) {
      await this.#sendCellLock(last.command);
      return await settle(last.name);
    }
    const { restore } = before;
    const key = (state: FibocomCellLock): string => JSON.stringify([state.lteCell, state.nrCell]);
    const took = ({ nrCell }: FibocomCellLock): boolean =>
      nrCell.locked && nrCell.arfcn === cell.arfcn && nrCell.pci === cell.pci && (nrCell.band ?? cell.band) === cell.band && (nrCell.scsKhz ?? cell.scsKhz) === cell.scsKhz;
    const result = await sendInForms({
      endpoint: `${FAMILY}:AT+GTCELLLOCK`,
      check,
      forms: formsInOrder(check, "nr-cell-lock", forms.map(({ name, command }) => ({ name, send: () => this.#sendCellLock(command), took }))),
      read,
      unchanged: (state) => key(state) === key(before),
      restore: restore === null ? null : () => this.#sendCellLock(restore),
      onForm: tookForm(check, "nr-cell-lock"),
    });
    await settle(result.form, result.took !== null);
  }

  /**
   * Several LTE cells at once: a Quectel module's `AT+QNWLOCK="common/4g",<n>,<freq>,<pci>,...` (the
   * module then picks among them). Its 5G lock and Fibocom's cell lock take one cell: refused here,
   * before anything is sent.
   */
  async setCellLocks(targets: ReadonlyArray<DriverCellLockTarget>, check: WriteCheck): Promise<void> {
    this.#guard();
    if (!this.#identity) await this.initModem();
    const checked = targets.map((target) => checkCellLock(target));
    if (this.#brand !== "quectel") throw new CpeControlValidationError("This module locks one cell at a time");
    if (checked.some((cell) => cell.rat !== "LTE")) throw new CpeControlValidationError("This module locks one 5G cell at a time; several cells are 4G only");
    const line = this.#line;
    if (line === "lte") throw new CpeControlValidationError("This module locks one cell at a time");
    noteSent(check, FAMILY, line === "unisoc" ? "AT+QNWLOCK/lte" : "AT+QNWLOCK/4g");
    const answer = await this.#ubus.execAt(`AT+QNWLOCK="common/${line === "unisoc" ? "lte" : "4g"}",${checked.length},${checked.map((cell) => `${cell.arfcn},${cell.pci}`).join(",")}`);
    if (answer.includes("ERROR")) throw new CpeApiError("at-error", "QNWLOCK 4G refused the cells");
    settleCellLocks(check, checked, await this.lockState().catch(() => null));
  }

  async unlockAll(check: WriteCheck, restore?: DriverRestore, canResetMode = () => true, known?: DriverLockState["bandForm"]): Promise<void> {
    this.#guard();
    if (!this.#identity) await this.initModem();

    const previous = restore && await this.lockState();
    if (previous) restore?.recheck(previous, this.#brand === "quectel" ? "single-radio" : undefined);
    const cells = restore?.cells;
    /** Whether the module took it. */
    const clear = async (label: string, command: string, ...parts: LockPart[]): Promise<boolean> => {
      noteSent(check, FAMILY, label);
      const response = this.#ubus.execAt(command);
      const answer = restore ? await response : await response.catch(() => "");
      if (isAtError(answer) || !answer.trim()) {
        if (restore) throw new CpeApiError("at-error", `${label} refused`);
        return false;
      }
      if (parts.length) acceptedLockStep(check, ...parts);
      return true;
    };
    if (this.#brand === "fibocom") {
      // GTACT writes the mode, both preferences and the bands together.
      // Establish what to keep before releasing even the first cell.
      const act = cells ? null : await this.#fibocomForm(restore, previous);
      if (!cells && !act && !canResetMode()) throw new CpeAnswerFormatError("Cannot preserve the module's network mode. Nothing was sent.");
      // The module's own band lists, read before the first write: every band is then what it says it has
      const supported = !cells && canResetMode() ? parseFibocomSupported(await this.#ubus.execAt("AT+GTACT=?").catch(() => "")) : null;
      const open = supported && fibocomOpenCommand(this.#identity?.model ?? null, act, supported);
      await clear("AT+GTCELLLOCK", "AT+GTCELLLOCK=0", "lteCell", "nrCell");
      if (!cells) {
        const reset = canResetMode();
        if (!reset && !act) throw new CpeAnswerFormatError("Cannot preserve the module's network mode. The band setting was left alone.");
        if (reset && open) this.#fibocomSupported = supported;
        const taken = await clear("AT+GTACT", !reset && act ? fibocomActCommand(act.rat, act, []) : (open ?? "AT+GTACT=17,6,2"));
        if (taken && reset && open) {
          await this.#awaitAct((now) => sameBands("all", now.lte, fibocomBandsOf(supported.lte)) === true && sameBands("all", now.nr, fibocomBandsOf(supported.nr)) === true);
        }
      }
      return settleUnlock(check, await this.lockState().catch(() => null), { nr: true, mode: false, cells });
    }

    const line = this.#line;
    if (line !== "qualcomm") {
      if (!cells || cells.includes("LTE")) await clear("AT+QNWLOCK/lte", 'AT+QNWLOCK="common/lte",0', "lteCell");
      if (line === "unisoc" && (!cells || cells.includes("NR"))) await clear("AT+QNWLOCK/5g", 'AT+QNWLOCK="common/5g",0', "nrCell");
      if (cells) return settleUnlock(check, await this.lockState().catch(() => null), { nr: line === "unisoc", mode: false, cells });
      if (line === "lte") {
        // 4G only is a mode a band lock sets here; any other choice (3G only, 2G only) is not one, and stays
        const locked = parseQcfgMode(await this.#ubus.execAt('AT+QCFG="nwscanmode"').catch(() => "")) === "lte";
        await clear("AT+QCFG/band", qcfgBandCommand(ALL_BANDS_64_HEX), "lteBands");
        const reset = locked && canResetMode();
        if (reset) await clear("AT+QCFG/nwscanmode", qcfgModeCommand(0), "preference");
        return settleUnlock(check, await this.#lockStateAfter({ lte: true, nr: false }), { nr: false, mode: reset });
      }
      await clear("AT+QNWPREFCFG/lte_band", 'AT+QNWPREFCFG="lte_band",0', "lteBands");
      await clear("AT+QNWPREFCFG/nr5g_band", 'AT+QNWPREFCFG="nr5g_band",0', "nrBands");
      const reset = canResetMode();
      if (reset && previous?.networkMode !== "auto") await clear("AT+QNWPREFCFG/mode_pref", 'AT+QNWPREFCFG="mode_pref",AUTO', "preference");
      return settleUnlock(check, await this.#lockStateAfter({ lte: true, nr: true }), { nr: true, mode: reset });
    }

    // Before even the first cell release, establish the exact defaults
    // for the whole reset. A targeted cell release needs no band writes.
    if (!restore && !known && !this.#capabilities) await this.#writeCapabilities(false);
    const caps = cells ? null : await this.#writeCapabilities(!!restore);
    if (caps && !coversBandForm(caps.form, known)) {
      throw new CpeAnswerFormatError("The band options have changed. Nothing was written.");
    }
    if (!cells || cells.includes("LTE")) {
      await clear("AT+QNWLOCK/4g", 'AT+QNWLOCK="common/4g",0', "lteCell");
    }
    if (!cells || cells.includes("NR")) {
      await clear("AT+QNWLOCK/5g", 'AT+QNWLOCK="common/5g",0', "nrCell");
    }
    if (!caps) return settleUnlock(check, await this.lockState().catch(() => null), { nr: true, mode: false, cells });

    await clear("AT+QNWPREFCFG/lte_band", `AT+QNWPREFCFG="lte_band",${caps.lte}`, "lteBands");
    await clear("AT+QNWPREFCFG/nr5g_band", `AT+QNWPREFCFG="nr5g_band",${caps.nr}`, "nrBands");
    await clear("AT+QNWPREFCFG/nsa_nr5g_band", `AT+QNWPREFCFG="nsa_nr5g_band",${caps.nsa}`, "nrNsaBands");
    if (canResetMode() && previous?.modeParts?.nrDisable !== 0) {
      await clear("AT+QNWPREFCFG/nr5g_disable_mode", 'AT+QNWPREFCFG="nr5g_disable_mode",0', "nrDisable");
    }
    const resetMode = canResetMode();
    if (resetMode && previous?.modeParts?.preference !== "auto") {
      await clear("AT+QNWPREFCFG/mode_pref", 'AT+QNWPREFCFG="mode_pref",AUTO', "preference");
    }
    settleUnlock(check, await this.lockState().catch(() => null), { nr: true, mode: resetMode });
  }

  /** SMS through the modem's own commands; the read state is FengSui's (a listing marks every message read). */
  /**
   * QModem's dial controls for its first modem (its rpcd object `qmodem`, each call naming the modem's
   * `config_section`): `modem_dial`, `modem_hang` and `modem_redial` answer `result.status` `1` when
   * done; `dial_status` says whether its dial worker runs (`running`, the data switch), and
   * `get_connect_status` whether the data connection is up (`connection_status` `Yes` / `No`). QModem's
   * dial worker owns the connection, so taking the network interface down would not end it; a router
   * without QModem has no dial control on record and is refused in the session, nothing sent.
   */
  async #dial(method: "modem_dial" | "modem_hang" | "modem_redial", check: WriteCheck): Promise<void> {
    this.#guard();
    const section = (await this.#ubus.qmodem())?.section ?? null;
    if (section === null) throw new CpeControlValidationError("This OpenWrt router has no QModem, the one dial control on record for these routers; nothing was sent to it");
    noteSent(check, FAMILY, `qmodem.${method}`);
    const answer = await this.#ubus.call("qmodem", method, { config_section: section });
    if (textOf(fieldOf(fieldOf(answer, "result"), "status")) !== "1") throw new CpeApiError("dial-refused", `qmodem.${method} failed`);
  }

  /** Whether QModem's dial worker runs (`null`: no QModem, or it did not say). */
  async #dialRunning(): Promise<boolean | null> {
    this.#guard();
    const section = (await this.#ubus.qmodem())?.section ?? null;
    if (section === null) return null;
    const running = textOf(fieldOf(await this.#ubus.call("qmodem", "dial_status", { config_section: section }), "running"));
    return running === "true" ? true : running === "false" ? false : null;
  }

  /** Keep the radio-based fallback for old displays, but mark it so it
   * cannot establish that the WAN has recovered after a lock. */
  async #wanStatus(serving: boolean | null): Promise<DriverTelemetry["wan"]> {
    const connected = await this.#dataUp().catch(() => null);
    return { connected: connected ?? serving, ...(connected === null && serving ? { inferred: true } : {}),
      ipv4: null, ipv6: null, uptimeSec: null };
  }

  /** Whether QModem reports the data connection up (`null`: no QModem, or it did not say). */
  async #dataUp(): Promise<boolean | null> {
    const section = (await this.#ubus.qmodem())?.section ?? null;
    if (section === null) return null;
    const status = textOf(fieldOf(await this.#ubus.call("qmodem", "get_connect_status", { config_section: section }), "connection_status"));
    return status === "Yes" ? true : status === "No" ? false : null;
  }

  readonly data: DriverDataLink = {
    enabled: () => this.#dialRunning(),
    set: async (enabled, check, wait) => {
      await this.#dial(enabled ? "modem_dial" : "modem_hang", check);
      if (!enabled) await awaitConnection(() => this.#dataUp(), false, wait);
      settleDataSwitch(check, enabled, await this.#dialRunning().catch((): boolean | null => null));
    },
    redial: (check) => this.#dial("modem_redial", check),
  };

  readonly sms: DriverSms = {
    keepsSent: false,
    list: async () => (await this.#smsAssembled()).map((entry) => entry.message),
    counters: () => this.#smsCounters(),
    send: (phone, content, check, options) => this.#smsSend(phone, content, check, options),
    // A send needs QModem's PDU sender: a router without it reads and deletes only
    canSend: async () => (await this.#ubus.qmodem()) !== null,
    delete: (indices, check) => this.#smsDelete(indices, check),
  };

  /** The storage's own count: parts, not messages, and always this one read, so two counts never differ by how they were taken. */
  async #smsCounters(): Promise<SmsCounters> {
    this.#guard();
    const storage = parseCpms(await this.#ubus.execAt("AT+CPMS?"));
    if (!storage) throw new SectionUnavailableError("SMS", null);
    return { localUnread: 0, localInbox: storage.used, localOutbox: 0, localDraft: 0, localMax: storage.total > 0 ? storage.total : 50 };
  }

  async #smsAssembled(): Promise<AssembledSms[]> {
    this.#guard();
    // PDU mode for this port, then every stored message
    const mode = await this.#ubus.execAt("AT+CMGF=0");
    if (isAtError(mode)) throw new SectionUnavailableError("SMS", null);
    const listed = await this.#ubus.execAt("AT+CMGL=4");
    if (isAtError(listed)) throw new CpeApiError(atErrorCode(listed) ?? "at-error", "AT+CMGL refused");
    return assembleSegments(parseCmglPdus(listed));
  }

  /**
   * One PDU per part through QModem's `send_raw_pdu`: `+CMGS` in its answer is the modem's word that
   * the part went out. A later part the modem refuses leaves the message unconfirmed, not failed: its
   * first part went out, and sending the message again would send that part twice.
   */
  async #smsSend(phone: string, content: string, check: WriteCheck, options: DriverSmsSendOptions): Promise<DriverSmsSendOutcome> {
    this.#guard();
    const qmodem = await this.#ubus.qmodem();
    if (!qmodem) {
      throw new CpeControlValidationError(
        "This router's AT service takes one command at a time, and sending an SMS takes two steps on a modem's AT port. FengSui sends where QModem is installed (its send_raw_pdu); reading and deleting work here. Nothing was sent"
      );
    }
    const { pdus } = encodeSmsSubmit(phone, content, crypto.randomInt(256));
    noteSent(check, FAMILY, "qmodem.send_raw_pdu");
    let confirmed = true;
    for (const [i, pdu] of pdus.entries()) {
      const answer = qmodemText(await this.#ubus.call("qmodem", "send_raw_pdu", { config_section: qmodem.section, cmd: pdu }));
      if (isAtError(answer)) return i === 0 ? { state: "failed", code: atErrorCode(answer) } : { state: "unconfirmed", code: null };
      if (i === 0) options.onAccepted();
      if (!/\+CMGS:/i.test(answer)) confirmed = false;
    }
    return { state: confirmed ? "sent" : "unconfirmed", code: null };
  }

  /** Every stored part of each message, by `AT+CMGD`; the storage's count before and after is the read-back. */
  async #smsDelete(indices: ReadonlyArray<number>, check: WriteCheck): Promise<void> {
    const wanted = storedIndices(indices);
    const stored = await this.#smsAssembled();
    const parts = wanted.flatMap((index) => stored.find((entry) => entry.message.index === index)?.parts ?? []);
    // Already gone from the modem: nothing to send
    if (parts.length === 0) return;
    const before = parseCpms(await this.#ubus.execAt("AT+CPMS?").catch(() => ""))?.used ?? null;
    noteSent(check, FAMILY, "AT+CMGD");
    for (const handle of parts) {
      const answer = await this.#ubus.execAt(`AT+CMGD=${handle - 1}`);
      if (isAtError(answer)) throw new CpeApiError(atErrorCode(answer) ?? "at-error", "AT+CMGD refused");
    }
    const after = parseCpms(await this.#ubus.execAt("AT+CPMS?").catch(() => ""))?.used ?? null;
    settleSmsCount(check, before, after, parts.length);
  }

  /**
   * The cellular settings the module's own commands define: the network mode (Quectel's `mode_pref`,
   * Fibocom's `AT+GTACT`), the radio switch (`AT+CFUN`, 3GPP TS 27.007 §8.2), the card's PIN
   * (`AT+CPIN`, `AT+CLCK="SC"`, §8.3 and §7.4), the access point of the first PDP context
   * (`AT+CGDCONT`, §10.1.1; no user name or password: the notes name no command for them) and the
   * operator (`AT+COPS`, §7.3).
   */
  readonly cellular: DriverCellular = {
    read: () => this.#cellularRead(),
    setNetworkMode: (mode, check) => this.#setNetworkMode(mode, check),
    setAirplaneMode: async (enabled, check) => {
      this.#guard();
      await this.#atWrite(check, "AT+CFUN", `AT+CFUN=${enabled ? 4 : 1}`);
      const after = parseCfun(await this.#ubus.execAt("AT+CFUN?").catch(() => ""));
      settleCheck(check, after === null ? null : after === enabled);
    },
    enterPin: (pin, check) => this.#pinWrite(check, "AT+CPIN", `AT+CPIN="${pin}"`, async () => parseSimPin(await this.#ubus.execAt("AT+CPIN?").catch(() => ""), "").state === "ready"),
    setPinLock: (enabled, pin, check) =>
      this.#pinWrite(check, "AT+CLCK", `AT+CLCK="SC",${enabled ? 1 : 0},"${pin}"`, async () => {
        const status = /\+CLCK:\s*([01])/.exec(await this.#ubus.execAt('AT+CLCK="SC",2').catch(() => ""))?.[1];
        return status === undefined ? null : (status === "1") === enabled;
      }),
    setApn: (choice, check) => this.#setApn(choice.mode === "auto" ? { apn: "", ipType: null } : choice, check),
    restoreApn: async (restore, check) => {
      if (restore.mode !== "context") throw new CpeControlValidationError("This router keeps one access point in its module: there is no profile to switch back to");
      await this.#setApn({ apn: restore.apn, ipType: restore.ipType }, check);
    },
    scanOperators: (check) => this.#scanOperators(check),
    selectOperator: (selection, check) => this.#selectOperator(selection, check),
  };

  /** `AT+COPS=?`: the module answers when it has searched every band it may use, which takes it minutes. */
  async #scanOperators(check: WriteCheck): Promise<OperatorChoice[]> {
    this.#guard();
    settleAccepted(check);
    noteSent(check, FAMILY, "AT+COPS/search");
    const answer = await this.#ubus.execAt("AT+COPS=?", COPS_TIMEOUT_MS);
    if (isAtError(answer)) throw new CpeApiError(atErrorCode(answer) ?? "at-error", "AT+COPS=? refused");
    // An interface to the module that stops waiting before the module is done hands back nothing
    if (!answer.includes("+COPS:")) throw new CpeApiError("timeout", "The module did not answer the search for networks in the time the router waits for it");
    return parseCopsScan(answer);
  }

  /**
   * `AT+COPS=0` hands the choice back to the module. `AT+COPS=1,2,"<code>"[,<technology>]` keeps it on
   * one operator; the module answers once it is registered, or with an error once it gave up, and it
   * stays in the mode it was told either way.
   */
  async #selectOperator(selection: OperatorSelection, check: WriteCheck): Promise<void> {
    this.#guard();
    if (selection.mode === "auto") {
      await this.#atWrite(check, "AT+COPS", "AT+COPS=0", COPS_TIMEOUT_MS);
    } else {
      const act = operatorActOf(selection.rat);
      noteSent(check, FAMILY, "AT+COPS");
      const answer = await this.#ubus.execAt(`AT+COPS=1,2,"${selection.plmn}"${act === null ? "" : `,${act}`}`, COPS_TIMEOUT_MS);
      // A registration the module gave up on is a write that did not take: recorded as such, and watched like one
      if (isAtError(answer)) return settleCheck(check, false);
    }
    const after = parseCops(await this.#ubus.execAt("AT+COPS?").catch(() => ""));
    settleCheck(check, after === null ? null : selection.mode === "auto" ? after.mode === 0 : after.mode === 1 || after.mode === 4);
  }

  /** One AT command of a write: named in the record before it is sent, and an `ERROR` is the module refusing it. */
  async #atWrite(check: WriteCheck, label: string, command: string, timeoutMs?: number): Promise<void> {
    noteSent(check, FAMILY, label);
    const answer = await this.#ubus.execAt(command, timeoutMs);
    if (isAtError(answer)) throw new CpeApiError(atErrorCode(answer) ?? "at-error", `${label} refused`);
  }

  async #cellularRead(): Promise<DriverCellularState> {
    this.#guard();
    if (!this.#identity) await this.initModem();
    const quectel = this.#brand === "quectel";
    let networkMode: NetworkMode | null;
    if (quectel && this.#line === "unisoc") {
      networkMode = unisocModeOf(await this.#ubus.execAt('AT+QNWPREFCFG="mode_pref"').catch(() => ""));
    } else if (quectel && this.#line === "lte") {
      networkMode = parseQcfgMode(await this.#ubus.execAt('AT+QCFG="nwscanmode"').catch(() => ""));
    } else if (quectel) {
      networkMode = quectelModeOf(await this.#ubus.execAt('AT+QNWPREFCFG="mode_pref"').catch(() => ""), await this.#ubus.execAt('AT+QNWPREFCFG="nr5g_disable_mode"').catch(() => ""));
    } else {
      const act = parseFibocomAct(await this.#ubus.execAt("AT+GTACT?").catch(() => ""));
      networkMode = act ? fibocomModeOf(act.rat, this.#identity?.model ?? null) : null;
    }
    // The attempts left are read now, not from the minute-old copy the poll keeps: a PIN is sent by them
    const attempts = quectel ? parseSimPin("", await this.#ubus.execAt('AT+QPINC="SC"').catch(() => "")).pinAttemptsLeft : null;
    const context = parseCgdcont(await this.#ubus.execAt("AT+CGDCONT?").catch(() => ""));
    const cops = parseCops(await this.#ubus.execAt("AT+COPS?").catch(() => ""));
    return {
      networkMode,
      // Modes 2 (deregistered) and 3 (a format change) say nothing of how the module chooses
      ...(cops && (cops.mode === 0 || cops.mode === 1 || cops.mode === 4) ? { operator: { selection: cops.mode === 0 ? ("auto" as const) : ("manual" as const), plmn: cops.mode !== 0 && cops.format === 2 && isPlmn(cops.operator) ? cops.operator : null } } : {}),
      networkModes: [...(!quectel ? FIBOCOM_MODE_LIST : this.#line === "lte" ? QUECTEL_MODE_LIST.filter((mode) => LTE_LINE_MODES[mode] !== undefined) : QUECTEL_MODE_LIST)],
      pinAttemptsLeft: attempts,
      apn: context ? { mode: context.apn === "" ? "auto" : "manual", apn: context.apn === "" ? null : context.apn, ipType: context.ipType, auth: null, hasUsername: null } : null,
      apnRestore: context ? { mode: "context", apn: context.apn, ipType: context.ipType } : null,
    };
  }

  async #setNetworkMode(mode: NetworkMode, check: WriteCheck): Promise<void> {
    this.#guard();
    if (!this.#identity) await this.initModem();
    if (this.#brand === "fibocom") {
      const rat = FIBOCOM_RAT_OF_MODE[mode as DriverNetworkMode];
      if (rat === undefined) throw new CpeControlValidationError("This module's AT+GTACT is documented for automatic (4G + 5G) and 5G standalone only");
      // One command carries the mode and every locked band: the bands go back as the module reports them
      const supported = await this.#readSupported(false);
      const current = parseFibocomActForm(await this.#ubus.execAt("AT+GTACT?").catch(() => ""));
      if (!current) throw new CpeAnswerFormatError("The module did not report its AT+GTACT setting, which the mode is written together with: nothing was sent");
      const model = this.#identity?.model ?? null;
      const set = (act: { rat: number }): boolean => fibocomModeOf(act.rat, model) === mode;
      const sent = await this.#writeAct(check, current, supported, { rat, lte: current.lteCodes, nr: current.nrCodes }, set,
        (answer) => new CpeApiError(atErrorCode(answer) ?? "at-error", "AT+GTACT refused"));
      if (sent !== undefined) return settleCheck(check, sent);
      const after = parseFibocomAct(await this.#ubus.execAt("AT+GTACT?").catch(() => ""));
      settleCheck(check, after === null ? null : set(after));
      return;
    }
    const target = QUECTEL_SELECTABLE[mode];
    if (target === undefined) throw new CpeControlValidationError(`This module has no "${mode}" network mode`);
    const word = UNISOC_MODES[mode];
    if (this.#line === "unisoc" && word !== undefined) {
      await this.#atWrite(check, "AT+QNWPREFCFG/mode_pref", `AT+QNWPREFCFG="mode_pref",${word}`);
      const set = unisocModeOf(await this.#ubus.execAt('AT+QNWPREFCFG="mode_pref"').catch(() => ""));
      settleCheck(check, set === null ? null : set === mode);
      return;
    }
    if (this.#line === "lte") {
      const scanMode = LTE_LINE_MODES[mode];
      if (scanMode === undefined) throw new CpeControlValidationError(`This module is 4G only: it has no "${mode}" network mode. Nothing was sent`);
      await this.#atWrite(check, "AT+QCFG/nwscanmode", qcfgModeCommand(scanMode));
      const set = parseQcfgMode(await this.#ubus.execAt('AT+QCFG="nwscanmode"').catch(() => ""));
      settleCheck(check, set === null ? null : set === mode);
      return;
    }
    if (target.disable !== null) await this.#atWrite(check, "AT+QNWPREFCFG/nr5g_disable_mode", `AT+QNWPREFCFG="nr5g_disable_mode",${target.disable}`);
    await this.#atWrite(check, "AT+QNWPREFCFG/mode_pref", `AT+QNWPREFCFG="mode_pref",${target.pref}`);
    const after = quectelModeOf(await this.#ubus.execAt('AT+QNWPREFCFG="mode_pref"').catch(() => ""), await this.#ubus.execAt('AT+QNWPREFCFG="nr5g_disable_mode"').catch(() => ""));
    // `LTE` leaves the 5G switch as it was, so only the mode's own word is compared there
    settleCheck(check, after === null && mode !== "lte" ? null : after === mode);
  }

  /**
   * One PIN command, sent once. `OK` is the card taking the PIN; an error is the card refusing it:
   * an outcome, not a failure, and nothing follows it. The attempts left are read where the module
   * reports them (Quectel).
   */
  async #pinWrite(check: WriteCheck, label: string, command: string, settled: () => Promise<boolean | null>): Promise<SimPinOutcome> {
    this.#guard();
    if (!this.#identity) await this.initModem();
    noteSent(check, FAMILY, label);
    const took = !pinRefused(await this.#ubus.execAt(command));
    if (took) settleCheck(check, await settled().catch(() => null));
    else settleNothingToRead(check);
    // What the poll remembers of the card is a minute old at most: forget it, the PIN changed it
    SIM_READS.delete(this.#ubus.http.baseUrl);
    const attemptsLeft = this.#brand === "quectel" ? parseSimPin("", await this.#ubus.execAt('AT+QPINC="SC"').catch(() => "")).pinAttemptsLeft : null;
    return { accepted: took, attemptsLeft };
  }

  /** The first PDP context's access point and type; a type left out keeps the one the module has. */
  async #setApn(target: { apn: string; ipType: ApnIpType | null; auth?: string; username?: string; password?: string }, check: WriteCheck): Promise<void> {
    this.#guard();
    if (target.auth !== undefined && (target.auth !== "none" || target.username !== "" || target.password !== "")) {
      throw new CpeControlValidationError("This router's module takes an access point name and type only: FengSui has no command on record for its user name and password");
    }
    const current = parseCgdcont(await this.#ubus.execAt("AT+CGDCONT?").catch(() => ""));
    const ipType = target.ipType ?? current?.ipType ?? "ipv4v6";
    await this.#atWrite(check, "AT+CGDCONT", `AT+CGDCONT=1,"${PDP_TYPES[ipType]}","${target.apn}"`);
    const after = parseCgdcont(await this.#ubus.execAt("AT+CGDCONT?").catch(() => ""));
    settleCheck(check, after === null ? null : after.apn === target.apn && after.ipType === ipType);
  }

  async reboot(check: WriteCheck): Promise<void> {
    this.#guard();
    noteSent(check, FAMILY, "AT+CFUN");
    await this.#ubus.execAt("AT+CFUN=1,1").catch(() => "");
    settleRestart(check);
    this.#open = false;
  }

  async logout(): Promise<void> {
    if (!this.#open) return;
    this.#open = false;
    try {
      await this.#ubus.call("session", "destroy", {});
    } catch {
      // Session destroy on OpenWrt
    }
  }
}

// --------------------------------------------------------------------------
// Protocol Definition
// --------------------------------------------------------------------------

export const openwrtProtocol: DriverProtocol = {
  family: FAMILY,
  forgetConnection: forgetOpenwrtSimReads,

  async detect(http: LanHttp): Promise<boolean> {
    try {
      await new OpenwrtUbusClient(http).call("system", "board", {});
      return true;
    } catch (err) {
      // "Access denied" to an anonymous caller is ubus speaking; anything else is not a ubus endpoint
      return err instanceof CpeApiError;
    }
  },

  async precheck(http: LanHttp): Promise<DriverPrecheck | null> {
    try {
      const ubus = new OpenwrtUbusClient(http);
      // Attempt anonymous RPC call to verify OpenWrt ubus endpoint reachability
      await ubus.call("system", "board", {});
      return { occupied: false, locked: null };
    } catch {
      return null;
    }
  },

  async login(http: LanHttp, credentials: DriverCredentials): Promise<DriverSessionHandle> {
    const ubus = new OpenwrtUbusClient(http);
    const answer = await ubus.call("session", "login", {
      username: credentials.username || "root",
      password: credentials.password,
      timeout: UBUS_SESSION_TIMEOUT_SEC,
    });

    if (!isPlainObject(answer)) throw new DriverLoginMethodError("OpenWrt session.login returned invalid payload");
    const sessionToken = textOf(answer["ubus_rpc_session"]);
    if (!sessionToken || sessionToken === OPENWRT_ANONYMOUS_SESSION) {
      throw wrongPassword("the router refused the password or returned no session token");
    }

    ubus.session = sessionToken;
    const session = new OpenwrtSession(ubus);
    await session.initModem().catch(() => undefined);
    return session;
  },
};
