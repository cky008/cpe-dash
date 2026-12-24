import type { ApnChoice, ApnRestore, DataLimitSetting, NetworkMode, OperatorChoice, OperatorSelection, SimPinOutcome, SimSlotRef, UssdAnswer, UssdRequest } from "../../cellular.ts";
import { CpeControlValidationError } from "../../control-error.ts";
import { type LoginScheme, loginSchemeStrength } from "../../device-profile.ts";
import { CpeAnswerFormatError, CpeApiError } from "../../session-errors.ts";
import { SectionUnavailableError } from "../../cpe-domain.ts";
import { type WriteCheck, type WriteFormResult, noteFormAttempt, settleAccepted, settleCheck } from "../../device-access.ts";
import { type BatteryStatus, type SimCardStatus, type SimState, type TemperatureSensor, countValue, percentValue } from "../../router-status.ts";
import { detectSmsTextMode } from "../../sms/text-mode.ts";
import type { SmsCounters, SmsWireMessage } from "../../sms/types.ts";
import { bandLockOf, bandsToHex, bandsToList, checkCellLock, checkLockBands, defaultSpacing, listToBands, maskOrListToBands, spacingOf } from "../bands.ts";
import { hexToBands } from "../../band-mask.ts";
import { FENGSUI_APN_PROFILE, longTextOf, sameDataLimit, settleNothingToRead } from "../cellular.ts";
import { emptyUssd, settleUssd } from "../../protocols/ussd.ts";
import {
  type ZteApnProfile,
  ZTE_APN_PROFILE_KEYS,
  ZTE_GOFORM_SLOTS,
  ZTE_MODE_NAMES,
  awaitOperatorStep,
  awaitZteUssd,
  zteApnFields,
  zteApnProfiles,
  zteAuthOf,
  zteLimitSize,
  zteModeOf,
  ztePdpName,
  ztePdpOf,
  zteScanRows,
  zteUssdText,
} from "./cellular.ts";
import { carriersFromRows, neighbourOf, ratOf, ratOfChannel, servingModeOf } from "../cells.ts";
import type { DriverCredentials, DriverPrecheck, DriverProtocol } from "../client.ts";
import { DriverLoginMethodError, DriverSessionClosedError, loginLocked, loginUnplaced, md5Hex, sha256Hex, signedInElsewhere, wrongPassword } from "../login.ts";
import { acceptedLockStep, awaitConnection, noteSent, sameBands, settleBandLock, settleCellLock, settleDataSwitch, settleRestart, settleUnlock } from "../readback.ts";
import { settleSmsListing, storedIndices, ucs2Hex } from "../sms.ts";
import { ZTE_SMS_CMD_DELETE, ZTE_SMS_CMD_SEND, awaitZteCommand, parseZteSmsRows, zteIdList, zteSmsCounters, zteSmsTime } from "./sms.ts";
import { cellHasData } from "../snapshot.ts";
import { FORMS_WITHIN_MS, type FormsResult, askWriteGate, formsInOrder, sendInForms, tookForm } from "../write-forms.ts";
import { type CellLockState, type DriverCarrier, type DriverCell, type DriverNeighbour, type DriverNetworkMode, emptyCell } from "../../protocols/readings.ts";
import { type LanHttp, parseJsonText } from "../../protocols/transport.ts";
import type {
  DriverBandLockTarget,
  DriverRestore,
  DriverCellular,
  DriverCellularState,
  DriverCellLockTarget,
  DriverDataLink,
  DriverHost,
  DriverIdentity,
  DriverLockState,
  DriverSessionHandle,
  DriverSms,
  DriverSmsSendOptions,
  DriverSmsSendOutcome,
  DriverTelemetry,
  DriverWait,
} from "../types.ts";
import {
  arfcnOf,
  bandOf,
  counterOf,
  ecioOf,
  fieldOf,
  firstOf,
  iccidOf,
  identityOf,
  imeiOf,
  imsiOf,
  intOf,
  ipv4Of,
  ipv6Of,
  isPlainObject,
  labelOf,
  mhzOf,
  msisdnOf,
  nonNegativeOf,
  pciOf,
  plmnOf,
  rowsOf,
  rscpOf,
  rsrpOf,
  rsrqOf,
  rssiOf,
  sinrOf,
  smallIntOf,
  temperatureOf,
  textOf,
  txPowerOf,
} from "../../protocols/values.ts";

/**
 * ZTE routers with the goform web interface (MC801A, MC888, MC889, MC7010, MU5001, F50, MF28x…):
 * `GET /goform/goform_get_cmd_process?cmd=a,b&multi_data=1` reads named values, `POST
 * /goform/goform_set_cmd_process` writes, and every write but the login carries `AD`, a digest of the
 * firmware version and a fresh `RD` nonce. The login method is settled before the password goes out:
 * a 64-digit `LD` nonce means the double SHA-256; no nonce means the single SHA-256 the page's
 * `config.js` announces, or Base64; anything else sends nothing. PCIs and cell identities come as
 * hexadecimal. Firmware generations differ in how they write band and cell locks (`zteBranch`).
 *
 * The ZXIC firmware many rebadged 4G routers and MiFis run (ZTE's own and other makers' under their
 * names) spells the same interface `GET /reqproc/proc_get` and `POST /reqproc/proc_post`: the same
 * `cmd` keys and `goformId` actions, a login of its own (the user name and the SHA-256 of a nonce and
 * the password, each as Base64) and a `CSRFToken` from `cmd=get_token` on every write where the
 * goform pages carry `AD`. The driver speaks whichever of the two the router answers.
 *
 * SMS is the store the router's own page shows (device memory): `cmd=sms_data_total` lists it, bodies
 * as UTF-16 hexadecimal; `cmd=sms_capacity_info` counts it; `SEND_SMS` sends and `DELETE_SMS` deletes,
 * each settling through `cmd=sms_cmd_status_info`; `SET_MSG_READ` marks read.
 */

const FAMILY = "zte-goform" as const;
/** Where a firmware answers reads and writes: the goform pages, or the `reqproc` handlers. */
export interface ZteEndpoints {
  variant: "goform" | "reqproc";
  get: string;
  set: string;
}

const GOFORM: ZteEndpoints = { variant: "goform", get: "/goform/goform_get_cmd_process", set: "/goform/goform_set_cmd_process" };
const REQPROC: ZteEndpoints = { variant: "reqproc", get: "/reqproc/proc_get", set: "/reqproc/proc_post" };
const REFERER = "/index.html";
const XHR: Readonly<Record<string, string>> = { "X-Requested-With": "XMLHttpRequest" };

/**
 * How a firmware writes band and cell locks: `1` the standard goform (MC801A, MC7010, MU5001), `2`
 * the MC888 / MC8830 merge, `3` the MC8020 (its page writes the standard forms; it has none for a 5G
 * cell, which keeps the older `CELL_LOCK`), `4` the MC8512 / U60 Pro forms (the LTE
 * mask bare, without `0x`, and the NR bands as a comma list), `5` the F50 / F50 Pro / V50 / U30 pocket
 * routers: the command names of `4`, but the LTE bands as a decimal list, never a mask (B1 + B3 is
 * `1,3`; as a mask it would be `5`, which such a router can take for band 5).
 */
export type ZteBranch = 1 | 2 | 3 | 4 | 5;

export interface ZteVersion {
  modelName: string;
  hardwareVersion: string;
  waInnerVersion: string;
  crVersion: string;
}

/** The platform names of the F50 (`MU300`), V50 (`MU3351`), F50 Pro (`MU3356`) and U30 Pro (`MU5358`), or the product names. */
const F50_FAMILY = /MU(?:300|3351|3356|5358)(?!\d)|(?:^|[^A-Z0-9])(?:F50|V50|U30)(?!\d)/i;

/**
 * The generation goes by the hardware version and the model name; the F50 family also by its firmware
 * names, which carry the product (`F50_…`, `U30Pro…`). One protocol note also
 * sends a `cr_version` containing `V1.0.0` or `HW1.0` to branch 4, but version strings of the
 * standard generation carry the same marks, so that rule would move an MC801A off the forms it takes.
 */
export function zteBranch(version: Pick<ZteVersion, "hardwareVersion" | "modelName"> & Partial<ZteVersion>): ZteBranch {
  const hw = `${version.hardwareVersion} ${version.modelName}`;
  if (F50_FAMILY.test(`${hw} ${version.waInnerVersion ?? ""} ${version.crVersion ?? ""}`) || hw.includes("3351")) return 5;
  if (hw.includes("8020")) return 3;
  if (hw.includes("888") || hw.includes("MC8830")) return 2;
  if (hw.includes("MC8512") || hw.includes("U60Pro") || hw.includes("MU5250")) return 4;
  return 1;
}

/** The routers whose developer options are opened before a lock write (`#ensureDeveloperMode`). */
export function wantsDeveloperMode(version: Pick<ZteVersion, "hardwareVersion" | "modelName">): boolean {
  return ["8020", "3351", "888", "MC889", "MC8830"].some((mark) => `${version.hardwareVersion} ${version.modelName}`.includes(mark));
}

/**
 * What a model takes or reports beside its generation. `pocket4g`: ZTE's 4G sticks and pocket routers
 * (MF79U, MF9xx, F30A; not the MF28x home routers), whose 4G band lock is on record as
 * `SET_NETWORK_BAND_LOCK`. `splitNr`: the MC888 and MC889, whose 5G band lock is on record written apart
 * for standalone 5G and for 5G beside a 4G anchor, and read back from those two keys.
 */
export interface ZteMarks {
  pocket4g: boolean;
  mf289f: boolean;
  splitNr: boolean;
}

export function zteMarks(version: Pick<ZteVersion, "hardwareVersion" | "modelName">): ZteMarks {
  const text = `${version.hardwareVersion} ${version.modelName}`;
  return { pocket4g: /(?:^|[^A-Z0-9])(?:MF(?!28)\d{2,3}|F30A)/i.test(text), mf289f: /MF289F/i.test(text), splitNr: zteBranch(version) === 2 || /MC889/i.test(text) };
}

/** `sha256-ld`: double SHA-256 with the login nonce; `sha256`: one SHA-256, of the password's Base64 text; `base64`: the oldest pages. */
export type ZteLoginMethod = { kind: "sha256-ld"; ld: string } | { kind: "sha256" } | { kind: "base64" };

/** The login scheme of a method, as the client remembers and compares it (`loginSchemeStrength`). */
export function zteLoginScheme(method: ZteLoginMethod): LoginScheme {
  if (method.kind === "sha256-ld") return "sha256";
  return method.kind === "sha256" ? "sha256-unsalted" : "base64";
}

/**
 * Why `method` may not carry the password (`null`: it may). The nonce and the page's configuration
 * come before any login and nobody signs them, so someone in the middle could blank the nonce and
 * serve a page that asks for less: a router that logged in one way gets nothing by a weaker one,
 * and Base64, the password itself, goes out only where its owner allowed it.
 */
export function zteMethodRefusal(method: ZteLoginMethod, credentials: Pick<DriverCredentials, "knownScheme" | "allowPlainLogin">): string | null {
  const scheme = zteLoginScheme(method);
  if (credentials.knownScheme !== null && loginSchemeStrength(scheme) < loginSchemeStrength(credentials.knownScheme)) {
    return `the router now asks for ${scheme}, weaker than the ${credentials.knownScheme} it logged in with before. Another router at this address? See CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM`;
  }
  if (scheme === "base64" && !credentials.allowPlainLogin) return "the router asks for its password Base64-encoded, which is the password itself; set CPE_ALLOW_PLAINTEXT_LOGIN=true to allow it";
  return null;
}

/** The `password` field of `goformId=LOGIN`, as the router's page computes it. */
export function zteLoginPassword(method: ZteLoginMethod, password: string): string {
  if (method.kind === "sha256-ld") return sha256Hex(`${sha256Hex(password, true)}${method.ld}`, true);
  // Both older pages start from the Base64 text; the switch at `1` sends its SHA-256, not the password's own
  const encoded = Buffer.from(password, "utf8").toString("base64");
  return method.kind === "sha256" ? sha256Hex(encoded, true) : encoded;
}

export type ZteDigest = "sha256" | "md5";

/** `AD` of a write: SHA-256 (uppercase) or MD5 (lowercase), whichever the router's page signs with (`zteDigestOf`). */
export function zteActionDigest(hash: ZteDigest, version: Pick<ZteVersion, "waInnerVersion" | "crVersion">, rd: string): string {
  const seed = `${version.waInnerVersion}${version.crVersion}`;
  return hash === "sha256" ? sha256Hex(`${sha256Hex(seed, true)}${rd}`, true) : md5Hex(`${md5Hex(seed)}${rd}`);
}

const HEX_64 = /^[0-9A-Fa-f]{64}$/;

const SHA256_SWITCH = "WEB_ATTR_IF_SUPPORT_SHA256";

/**
 * The login method from the nonce and the page's configuration (`null`: none FengSui can be sure of).
 * The configuration's `WEB_ATTR_IF_SUPPORT_SHA256` (notes library A: `:2` the nonce's double hash, `:1`
 * one SHA-256 of the Base64 text, else Base64) is read with any spaces or quotes around its value; a switch that is
 * there with a value FengSui cannot read sends no password rather than Base64 on a guess.
 */
export function zteLoginMethodOf(ld: string | null, configJs: string | null): ZteLoginMethod | null {
  if (ld !== null && ld !== "") return HEX_64.test(ld) ? { kind: "sha256-ld", ld } : null;
  if (configJs === null) return null;
  let at = configJs.indexOf(SHA256_SWITCH);
  if (at < 0) return { kind: "base64" };
  // The first place that sets it (a use of the switch elsewhere names no value): after the name an optional
  // closing quote, the colon, then the value, quoted or not, each looked at in a bounded slice
  let value: string | undefined;
  for (let seen = 0; at >= 0 && value === undefined && seen < 16; seen++, at = configJs.indexOf(SHA256_SWITCH, at + 1)) {
    value = /^["']?\s*:\s*["']?(\d)\b/.exec(configJs.slice(at + SHA256_SWITCH.length, at + SHA256_SWITCH.length + 32))?.[1];
  }
  // A page that wants the nonce, without one: the login would not be the one the page sends
  if (value === "2") return null;
  if (value === "1") return { kind: "sha256" };
  return value === "0" ? { kind: "base64" } : null;
}

/** The page script that signs the router's own writes; served to anyone, before a login. */
const SERVICE_JS = "/js/service.js";
/** The names the pages give their digest functions. `cookWithRequest` is SHA-256 under another name. */
const PAGE_DIGESTS: ReadonlyMap<string, ZteDigest> = new Map([["hex_md5", "md5"], ["SHA256", "sha256"], ["cookWithRequest", "sha256"]]);
const DIGEST_CALL = /([A-Za-z_$][\w$]{0,31})\(\s*$/;

/**
 * The digest the router's page signs its writes with, read from the script itself: it hashes
 * `rd0+rd1` (the two version texts), asks for `RD`, and hashes the two together. The login does not
 * tell: routers with the same `LD` login sign with MD5 (MC7010, MC801A) or SHA-256 (MC888 Pro).
 * `null` when the script does not show it, or shows more than one: the caller keeps its own choice.
 */
export function zteDigestOf(serviceJs: string): ZteDigest | null {
  let found: ZteDigest | null = null;
  let at = serviceJs.indexOf("rd0");
  for (let seen = 0; at >= 0 && seen < 32; seen++, at = serviceJs.indexOf("rd0", at + 3)) {
    // Each place in bounded slices: the call before it, and what the page does next
    const first = DIGEST_CALL.exec(serviceJs.slice(Math.max(0, at - 40), at))?.[1];
    const next = serviceJs.slice(at, at + 240);
    if (first === undefined || !/^rd0\s*\+\s*rd1\s*\)/.test(next)) continue;
    const nonce = /["']?nv["']?\s*:\s*["']RD["']/.exec(next);
    if (!nonce) continue;
    const second = /([A-Za-z_$][\w$]{0,31})\(\s*[\w$]{1,32}\s*\+\s*[\w$]{1,32}\s*\)/.exec(next.slice(nonce.index))?.[1];
    const digest = second === first ? PAGE_DIGESTS.get(first) : undefined;
    if (digest === undefined || (found !== null && found !== digest)) return null;
    found = digest;
  }
  return found;
}

/** The script is large and does not change with the firmware running: read once per router and firmware. */
let pageDigest: { key: string; digest: ZteDigest | null; retryAt: number | null } | null = null;
/** After a read that failed on the way, the sessions of the next minute go on without it. */
const PAGE_DIGEST_RETRY_MS = 60_000;
const PAGE_DIGEST_TIMEOUT_MS = 3000;

const digestKey = (http: LanHttp, version: ZteVersion): string => [http.origin, version.modelName, version.hardwareVersion, version.waInnerVersion, version.crVersion].join("\n");

/** The developer login a router refused, for this password (its hash) and firmware: whatever its signature, or (`signed`) signed that way. */
let developerRefusal: { key: string; signed: ZteDigest | "csrf" | null } | null = null;

async function ztePageDigest(http: LanHttp, version: ZteVersion): Promise<ZteDigest | null> {
  const key = digestKey(http, version);
  if (pageDigest?.key === key && (pageDigest.retryAt === null || Date.now() < pageDigest.retryAt)) return pageDigest.digest;
  let digest: ZteDigest | null = null;
  let retryAt: number | null = null;
  try {
    const res = await http.request({ method: "GET", path: SERVICE_JS, referer: REFERER, timeoutMs: PAGE_DIGEST_TIMEOUT_MS });
    if (res.status === 200) digest = zteDigestOf(res.text);
    else if (res.status >= 500) retryAt = Date.now() + PAGE_DIGEST_RETRY_MS;
  } catch (err) {
    // A session cut short ends here, before the password; anything else leaves the choice as it was
    if (http.cut.aborted) throw err;
    retryAt = Date.now() + PAGE_DIGEST_RETRY_MS;
  }
  pageDigest = { key, digest, retryAt };
  return digest;
}

async function getCmd(http: LanHttp, keys: ReadonlyArray<string>, multi = true, at: ZteEndpoints = GOFORM): Promise<Record<string, unknown>> {
  const query: Array<[string, string]> = [
    ["isTest", "false"],
    ["cmd", keys.join(",")],
  ];
  if (multi) query.push(["multi_data", "1"]);
  query.push(["_", String(Date.now())]);
  const answer = await http.getJson(at.get, { query, referer: REFERER, headers: XHR });
  if (!isPlainObject(answer)) throw new CpeAnswerFormatError("GET goform_get_cmd_process: not an object");
  const shown = SHOWN.get(keys) ?? (keys.length === 1 && SHOWN_ALONE.has(keys[0] ?? "") ? keys[0] : undefined);
  return shown === undefined ? answer : http.saw(`${FAMILY} ${shown}`, answer);
}

async function setCmd(http: LanHttp, fields: ReadonlyArray<readonly [string, string]>, at: ZteEndpoints = GOFORM): Promise<Record<string, unknown>> {
  const answer = await http.postForm(at.set, fields, { referer: REFERER, headers: XHR });
  if (!isPlainObject(answer)) throw new CpeAnswerFormatError("POST goform_set_cmd_process: not an object");
  return answer;
}

/** One listing page: the router's page asks for 500 at once; a firmware may hand back fewer, so the listing goes on until a page is empty. */
const SMS_PAGE_SIZE = 500;
const SMS_MAX_PAGES = 8;
/** Ids per write, as the page batches a large selection (a long form resets some firmware's connection). */
const SMS_ID_BATCH = 20;
/** How long a delete may take to settle before its read-back is taken anyway, and how often its slot is asked. */
const SMS_DELETE_SETTLE_MS = 10_000;
const SMS_DELETE_POLL_MS = 300;

/**
 * A read that takes parameters of its own beside `cmd` (the SMS listing, a status slot). Some
 * firmware writes raw control characters into a message body's JSON: they are dropped before parsing,
 * as the router's own page cannot read such an answer either.
 */
async function getCmdWith(http: LanHttp, cmd: string, params: ReadonlyArray<readonly [string, string]>, at: ZteEndpoints = GOFORM): Promise<Record<string, unknown>> {
  const query: Array<readonly [string, string]> = [["isTest", "false"], ["cmd", cmd], ...params, ["_", String(Date.now())]];
  const res = await http.request({ method: "GET", path: at.get, query, referer: REFERER, headers: XHR });
  if (res.status < 200 || res.status >= 300) throw new CpeAnswerFormatError(`GET goform_get_cmd_process: HTTP ${res.status}`);
  const answer = parseJsonText(res.text.replace(/[\u0000-\u001f]/g, " "), "GET goform_get_cmd_process");
  if (!isPlainObject(answer)) throw new CpeAnswerFormatError("GET goform_get_cmd_process: not an object");
  return answer;
}

/** A router answer's code as it may be kept (letters, digits, `_` and `-` only). */
export function answerCode(value: unknown): string {
  const text = textOf(value);
  return text !== null && /^[A-Za-z0-9_-]{1,16}$/.test(text) ? text : "refused";
}

const VERSION_KEYS = ["model_name", "hardware_version", "wa_inner_version", "cr_version"] as const;

const LOCK_STATUS_KEYS = ["psw_fail_num_str", "login_lock_time"] as const;

export const ZTE_TELEMETRY_KEYS: ReadonlyArray<string> = [
  ...VERSION_KEYS,
  "network_type",
  "network_provider",
  "network_provider_fullname",
  "Operator",
  "spn_name_data",
  "rmcc",
  "rmnc",
  "ppp_status",
  "wan_connect_status",
  "wan_ipaddr",
  "ipv6_wan_ipaddr",
  "signalbar",
  "wan_active_band",
  "lte_ca_pcell_band",
  "ZCELLINFO_band",
  "wan_active_channel",
  "lte_ca_pcell_arfcn",
  "Z_dl_earfcn",
  "lte_pci",
  "Z_PCI",
  "cell_id",
  "lac_code",
  "lte_rsrp",
  "lte_rsrq",
  "lte_rssi",
  "rssi",
  "lte_snr",
  "sinr",
  "lte_ca_pcell_bandwidth",
  "lte_rank",
  "lte_cqi0",
  "lte_dl_mcs",
  "lte_ul_mcs",
  "lte_rx0_rsrp",
  "lte_rx1_rsrp",
  "lte_rx2_rsrp",
  "lte_rx3_rsrp",
  "wan_lte_ca",
  "lte_multi_ca_scell_info",
  "nr5g_action_band",
  "nr5g_action_nsa_band",
  "Z5g_CELLINFO_band",
  "nr5g_action_channel",
  "Z5g_dlEarfcn",
  "nr_ca_pcell_freq",
  "nr5g_pci",
  "Z5g_PCI",
  "nr5g_cell_id",
  "Z5g_CELL_ID",
  "Z5g_tac",
  "Z5g_rsrp",
  "Z5g_rsrq",
  "Z5g_SINR",
  "Z5g_snr",
  "nr5g_dl_bandwidth",
  "nr_rank",
  "nr_cqi0",
  "nr_dl_mcs",
  "nr_ul_mcs",
  "5g_rx0_rsrp",
  "5g_rx1_rsrp",
  "5g_rx2_rsrp",
  "5g_rx3_rsrp",
  "nr_multi_ca_scell_info",
  "pm_sensor_mdm",
  "pm_modem_5g",
  "pm_sensor_5g",
  "pm_sensor_pa1",
  "realtime_rx_thrpt",
  "realtime_tx_thrpt",
  "flux_realtime_rx_thrpt",
  "flux_realtime_tx_thrpt",
  "realtime_rx_bytes",
  "realtime_tx_bytes",
  "realtime_time",
  "flux_realtime_time",
  "monthly_rx_bytes",
  "monthly_tx_bytes",
  "monthly_time",
  "flux_monthly_rx_bytes",
  "flux_monthly_tx_bytes",
  "flux_monthly_time",
  "total_rx_bytes",
  "total_tx_bytes",
  "network_information",
];

/**
 * The MC888 Pro answers the names above empty and fills these: usual name on the left, its own on the
 * right. `network_rssi` and `network_sinr` stay out: they describe whichever radio serves, and the
 * first comes without its sign.
 */
const PREFIXED_KEYS: ReadonlyArray<readonly [string, string]> = [
  ["lte_rsrp", "network_lte_rsrp"],
  ["Z_PCI", "network_Z_PCI"],
  ["ZCELLINFO_band", "network_ZCELLINFO_band"],
  ["Z_dl_earfcn", "network_Z_dl_earfcn"],
  ["lte_ca_pcell_band", "network_lte_ca_pcell_band"],
  ["lte_ca_pcell_bandwidth", "network_lte_ca_pcell_bandwidth"],
  ["lte_ca_pcell_arfcn", "network_lte_ca_pcell_arfcn"],
  ["Z5g_PCI", "network_Z5g_PCI"],
  ["Z5g_CELL_ID", "network_Z5g_CELL_ID"],
  ["Z5g_CELLINFO_band", "network_Z5g_CELLINFO_band"],
  ["Z5g_dlEarfcn", "network_Z5g_dlEarfcn"],
  ["Z5g_rsrp", "network_Z5g_rsrp"],
];
/** The serving cell's identity, on whichever radio that is. */
const PREFIXED_CELL_ID = "network_cell_id";

/** None of the names that place a 4G or a 5G cell has a value, on a router that is not without service. */
function needsPrefixedNames(raw: Record<string, unknown>): boolean {
  if (servingModeOf(raw["network_type"]) === "NONE") return false;
  return ["lte_rsrp", "lte_pci", "Z_PCI", "cell_id", "nr5g_pci", "Z5g_PCI", "nr5g_cell_id"].every((key) => textOf(raw[key]) === null);
}

/** `raw` with its empty names filled from the prefixed ones; a name that has a value keeps it. */
export function withPrefixedNames(raw: Record<string, unknown>, prefixed: Record<string, unknown>): Record<string, unknown> {
  const out = { ...raw };
  const fill = (key: string, value: unknown): void => {
    if (textOf(out[key]) === null && textOf(value) !== null) out[key] = value;
  };
  for (const [key, name] of PREFIXED_KEYS) fill(key, prefixed[name]);
  fill(servingModeOf(raw["network_type"]) === "SA" ? "nr5g_cell_id" : "cell_id", prefixed[PREFIXED_CELL_ID]);
  return out;
}

/**
 * The router's own status, read in the poll's session with a second request so the telemetry read
 * above stays as it was: battery, SIM card, roaming, data plan, firmware update, Wi-Fi, the device's
 * and the card's identifiers, more temperature sensors, 3G and the second codeword's readings.
 * Docs/dev/sources.md §18.5 names the source of each key.
 */
export const ZTE_STATUS_KEYS: ReadonlyArray<string> = [
  "battery_vol_percent",
  "battery_value",
  "battery_pers",
  "battery_charging",
  "battery_temp",
  "modem_main_state",
  "pin_status",
  "pinnumber",
  "puknumber",
  "sim_slot",
  "simcard_roam",
  "roam_setting_option",
  "data_volume_limit_switch",
  "data_volume_limit_unit",
  "data_volume_limit_size",
  "data_volume_alert_percent",
  "fota_new_version_state",
  "wifi_cur_state",
  "m_ssid_enable",
  "imei",
  "imsi",
  "sim_imsi",
  "msisdn",
  "sim_msisdn",
  "sim_iccid",
  "iccid",
  "rscp",
  "ecio",
  "sc",
  "lte_cqi1",
  "nr_cqi1",
  "nr5g_ul_bandwidth",
  "lte_tx_power",
  "tx_power",
  "nr_tx_power",
  "pm_sensor_pa2",
  "wifi_chip_temp",
  "pm_sensor_wifi24g",
  "pm_sensor_wifi5g",
  "cpu_usage",
  "mem_usage",
];

const NEIGHBOUR_KEYS = ["neighbor_cell_info", "neighbour_cell_list", "ngbr_cell_info"] as const;

const LOCK_KEYS = [
  "lte_band_lock",
  "nr5g_band_mask",
  "nr5g_sa_band_lock",
  "Z5g_lockband_sa_mask",
  "Z5g_lockband_no_format_mask",
  "Z5g_lockband_mask",
  "nr_band_lock",
  "lte_pci_lock",
  "lte_earfcn_lock",
  "nr5g_cell_lock",
  "Z5g_lockcell_pci",
  "Z5g_lockcell_arfcn",
  "Z5g_lockcell_band",
  "net_select",
  "BearerPreference",
] as const;

/** Every LTE band, as the router's own "all bands" mask (B1–B48 that ZTE modems carry). */
export const ZTE_LTE_ALL_MASK = "a3e2ab0908df";

/** The bands of `ZTE_LTE_ALL_MASK`: a lock that names them all is no lock. */
const ZTE_LTE_ALL_BANDS: ReadonlyArray<number> = hexToBands(ZTE_LTE_ALL_MASK) ?? [];

/** Every LTE band the MF289F has, the mask its lock is taken off with (zte-cpe-rs). */
const MF289F_ALL_MASK = "20880800C5";
const MF289F_ALL_BANDS: ReadonlyArray<number> = hexToBands(MF289F_ALL_MASK) ?? [];

/** Every NR band, as ZTE's own pages unlock them. */
export const ZTE_NR_ALL_BANDS: ReadonlyArray<number> = [1, 2, 3, 5, 7, 8, 20, 28, 38, 41, 50, 51, 66, 70, 71, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84];

const BEARER: Readonly<Record<DriverNetworkMode, string>> = { auto: "WL_AND_5G", lte: "Only_LTE", nr_sa: "Only_5G", nr_nsa: "LTE_AND_5G" };
/**
 * 4G firmware names its automatic mode `NETWORK_auto` and has no 5G mode: the `reqproc` spelling, and a
 * goform router whose mode reads back by that name (both names are on record: notes library A and
 * ZTE's community script have `WL_AND_5G` on the 5G routers, library B and the 4G firmware `NETWORK_auto`).
 */
const BEARER_REQPROC: Readonly<Partial<Record<DriverNetworkMode, string>>> = { auto: "NETWORK_auto", lte: "Only_LTE" };

function networkModeOf(value: unknown): DriverNetworkMode | null {
  const text = textOf(value)?.toUpperCase();
  if (!text) return null;
  if (text === "WL_AND_5G" || text === "NETWORK_AUTO" || text === "AUTO") return "auto";
  if (text === "ONLY_LTE") return "lte";
  if (text === "ONLY_5G") return "nr_sa";
  if (text === "LTE_AND_5G") return "nr_nsa";
  return null;
}

function rxChains(raw: Record<string, unknown>, prefix: string): Array<number | null> | null {
  const chains = [0, 1, 2, 3].map((i) => rsrpOf(raw[`${prefix}${i}_rsrp`]));
  return chains.some((v) => v !== null) ? chains : null;
}

function connectedOf(value: unknown): boolean | null {
  const text = textOf(value)?.toLowerCase();
  if (!text) return null;
  if (text.includes("disconnect") || text.includes("no_connected") || text.includes("connecting") || text === "no_service") return false;
  return text.endsWith("connected") ? true : null;
}

/** The secondary cells' signal, in the order of `lte_multi_ca_scell_info`: RSRP, RSRQ, SINR, RSSI, then two unknown fields. */
const SCELL_SIGNALS = "lte_multi_ca_scell_sig_info";

/** `cells` with their signal: only when every listed cell was read and has its row, as nothing but the order pairs them. */
function withScellSignals(cells: DriverCarrier[], listed: number, value: unknown): DriverCarrier[] {
  const rows = rowsOf(value);
  if (cells.length !== listed || rows.length !== listed) return cells;
  return cells.map((carrier, at) => {
    const row = rows[at] ?? [];
    // -44 is what the firmware writes for a cell it has not measured
    if (Number(row[0]) === -44) return carrier;
    return { ...carrier, rsrpDbm: rsrpOf(row[0]), rsrqDb: rsrqOf(row[1]), sinrDb: sinrOf(row[2]), rssiDbm: rssiOf(row[3]) };
  });
}

/** `network_information` as an object: nested as it is, or as JSON text (`null`: neither). */
function zteNetworkInformation(value: unknown): Record<string, unknown> | null {
  if (isPlainObject(value)) return value;
  const parsed = jsonTextOf(value);
  return isPlainObject(parsed) ? parsed : null;
}

/** A value some firmware hands over as JSON text (`null`: not text, or not JSON). */
function jsonTextOf(value: unknown): unknown {
  if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return null;
  try {
    return parseJsonText(value, "goform value");
  } catch {
    return null;
  }
}

/**
 * A cell identity of the MC8020: hexadecimal, unless that is more than the network has room for (28
 * bits on 4G, 36 on 5G) and the same digits in decimal are not.
 */
function mc8020CellId(value: unknown, rat: "LTE" | "NR"): string | null {
  const fits = (id: string | null): id is string => id !== null && BigInt(id) < (rat === "LTE" ? 1n << 28n : 1n << 36n);
  const hex = identityOf(value, 16);
  const decimal = identityOf(value, 10);
  return fits(hex) || !fits(decimal) ? hex : decimal;
}

/** One telemetry read (`ZTE_TELEMETRY_KEYS`) in FengSui's shape; `branch` 5 reads the F50 family's own block first. */
export function parseZteGoformTelemetry(raw: Record<string, unknown>, branch: ZteBranch = 1): DriverTelemetry {
  const block = raw["network_information"];
  const info = (isPlainObject(block) ? block : branch === 5 ? zteNetworkInformation(block) : null) ?? {};
  const v = (key: string): unknown => raw[key];
  const i = (key: string): unknown => fieldOf(info, key);
  // The F50 family's block is decimal and the part that is filled: it comes before the names of the older routers
  const f50 = branch === 5;
  const own = <T>(read: (value: unknown) => T | null, key: string): T | null => (f50 ? read(i(key)) : null);
  const channel = (rat: "LTE" | "NR") => (x: unknown): number | null => arfcnOf(x, rat);
  const pci = (rat: "LTE" | "NR") => (x: unknown): number | null => pciOf(x, rat, 10);
  const identity = (x: unknown): string | null => identityOf(x, 10);
  // The MC8020 may print these in decimal: read so only where hexadecimal gives no such PCI or cell
  const hexPci = (rat: "LTE" | "NR") => (x: unknown): number | null => pciOf(x, rat, 16) ?? (branch === 3 ? pciOf(x, rat, 10) : null);
  const hexCell = (rat: "LTE" | "NR") => (x: unknown): string | null => (branch === 3 ? mc8020CellId(x, rat) : identityOf(x, 16));
  const mode = servingModeOf(v("network_type")) ?? servingModeOf(i("network_type"));

  const lte: DriverCell = {
    ...emptyCell(),
    band: own(bandOf, "Lte_bands") ?? firstOf(bandOf, v("wan_active_band"), v("lte_ca_pcell_band"), v("ZCELLINFO_band"), i("Lte_bands")),
    arfcn: own(channel("LTE"), "Lte_fcn") ?? firstOf((x) => arfcnOf(x, "LTE"), v("wan_active_channel"), v("lte_ca_pcell_arfcn"), v("Z_dl_earfcn"), i("Lte_fcn")),
    pci: own(pci("LTE"), "Lte_pci") ?? firstOf(hexPci("LTE"), v("lte_pci"), v("Z_PCI"), f50 ? null : i("Lte_pci")),
    cellId: own(identity, "Lte_cell_id") ?? firstOf(hexCell("LTE"), v("cell_id"), f50 ? null : i("Lte_cell_id")),
    tac: firstOf((x) => identityOf(x, 16), v("lac_code"), i("lte_tac")),
    rsrpDbm: own(rsrpOf, "lte_rsrp") ?? firstOf(rsrpOf, v("lte_rsrp"), i("lte_rsrp")),
    rsrqDb: own(rsrqOf, "lte_rsrq") ?? firstOf(rsrqOf, v("lte_rsrq"), i("lte_rsrq")),
    sinrDb: own(sinrOf, "Lte_snr") ?? firstOf(sinrOf, v("lte_snr"), v("sinr"), i("Lte_snr")),
    rssiDbm: firstOf(rssiOf, v("lte_rssi"), v("rssi")),
    bandwidthMhz: mhzOf(v("lte_ca_pcell_bandwidth")),
    mimoLayers: smallIntOf(v("lte_rank"), 8),
    cqi: smallIntOf(v("lte_cqi0"), 15),
    dlMcs: smallIntOf(v("lte_dl_mcs"), 31),
    ulMcs: smallIntOf(v("lte_ul_mcs"), 31),
    rxRsrpDbm: rxChains(raw, "lte_rx"),
  };
  const nr: DriverCell = {
    ...emptyCell(),
    band: own(bandOf, "Nr_bands") ?? firstOf(bandOf, v("nr5g_action_band"), v("nr5g_action_nsa_band"), v("Z5g_CELLINFO_band"), i("Nr_bands")),
    arfcn: own(channel("NR"), "Nr_fcn") ?? firstOf((x) => arfcnOf(x, "NR"), v("nr5g_action_channel"), v("Z5g_dlEarfcn"), v("nr_ca_pcell_freq"), i("Nr_fcn")),
    pci: own(pci("NR"), "Nr_pci") ?? firstOf(hexPci("NR"), v("nr5g_pci"), v("Z5g_PCI"), f50 ? null : i("Nr_pci")),
    cellId: own(identity, "Nr_cell_id") ?? firstOf(hexCell("NR"), v("nr5g_cell_id"), v("Z5g_CELL_ID"), f50 ? null : i("Nr_cell_id")),
    tac: firstOf((x) => identityOf(x, "auto"), i("nr_tac"), v("Z5g_tac")),
    rsrpDbm: own(rsrpOf, "nr_rsrp") ?? firstOf(rsrpOf, v("Z5g_rsrp"), i("nr_rsrp")),
    rsrqDb: own(rsrqOf, "nr_rsrq") ?? firstOf(rsrqOf, v("Z5g_rsrq"), i("nr_rsrq")),
    sinrDb: own(sinrOf, "Nr_snr") ?? firstOf(sinrOf, v("Z5g_SINR"), v("Z5g_snr"), i("Nr_snr")),
    bandwidthMhz: mhzOf(v("nr5g_dl_bandwidth")),
    mimoLayers: smallIntOf(v("nr_rank"), 8),
    cqi: smallIntOf(v("nr_cqi0"), 15),
    dlMcs: smallIntOf(v("nr_dl_mcs"), 31),
    ulMcs: smallIntOf(v("nr_ul_mcs"), 31),
    rxRsrpDbm: rxChains(raw, "5g_rx"),
  };
  // A dormant NR leg of EN-DC keeps its band and channel but reports no RSRP (or a sentinel): not a cell
  const nrActive = cellHasData(nr) && (nr.rsrpDbm !== null || mode === "SA");
  const lteActive = cellHasData(lte) && mode !== "SA";

  const caOn = textOf(v("wan_lte_ca"))?.toLowerCase();
  const carriers: DriverCarrier[] = [];
  // `ca_deactivated` is seen with secondary cells configured, listed and measured (MC889, MC888 Pro), so it
  // drops none. Only where no 4G cell serves is such a list taken for a leftover
  if (caOn !== "ca_deactivated" || lteActive) {
    // Two layouts in the field: idx,pci,band,earfcn,dl_bw,ul_bw and idx,pci,state,band,earfcn,dl_bw
    const cells = carriersFromRows(
      "LTE",
      v("lte_multi_ca_scell_info"),
      [
        { pci: 1, band: 2, arfcn: 3, bandwidth: 4 },
        { pci: 1, band: 3, arfcn: 4, bandwidth: 5 },
      ],
      10
    );
    carriers.push(...withScellSignals(cells, rowsOf(v("lte_multi_ca_scell_info")).length, v(SCELL_SIGNALS)));
  }
  carriers.push(
    ...carriersFromRows(
      "NR",
      v("nr_multi_ca_scell_info"),
      [
        { pci: 1, band: 3, arfcn: 4, bandwidth: 5 },
        { pci: 1, band: 2, arfcn: 3, bandwidth: 4 },
      ],
      10
    )
  );

  const monthDown = counterOf(v("monthly_rx_bytes")) ?? counterOf(v("flux_monthly_rx_bytes"));
  const monthUp = counterOf(v("monthly_tx_bytes")) ?? counterOf(v("flux_monthly_tx_bytes"));
  const temps = [v("pm_sensor_mdm"), v("pm_modem_5g"), v("pm_sensor_5g")].map(temperatureOf).filter((t): t is number => t !== null);
  const named = sensors([
    ["modem_4g", v("pm_sensor_mdm")],
    ["modem_5g", v("pm_modem_5g") ?? v("pm_sensor_5g")],
    ["pa", v("pm_sensor_pa1")],
  ]);
  return {
    model: labelOf(v("model_name")) ?? labelOf(v("hardware_version")),
    softwareVersion: labelOf(v("wa_inner_version")) ?? labelOf(v("cr_version")),
    hardwareVersion: labelOf(v("hardware_version")),
    operatorName: firstOf(labelOf, v("network_provider_fullname"), v("network_provider"), v("Operator"), v("spn_name_data")),
    plmn: plmnOf(v("rmcc"), v("rmnc")),
    mode,
    lte: lteActive ? lte : null,
    nr: nrActive ? nr : null,
    carriers,
    wan: {
      connected: connectedOf(v("ppp_status")) ?? connectedOf(v("wan_connect_status")),
      ipv4: ipv4Of(v("wan_ipaddr")),
      ipv6: ipv6Of(v("ipv6_wan_ipaddr")),
      uptimeSec: nonNegativeOf(v("realtime_time")) ?? nonNegativeOf(v("flux_realtime_time")),
    },
    traffic: {
      downloadBytesPerSec: nonNegativeOf(v("realtime_rx_thrpt")) ?? nonNegativeOf(v("flux_realtime_rx_thrpt")),
      uploadBytesPerSec: nonNegativeOf(v("realtime_tx_thrpt")) ?? nonNegativeOf(v("flux_realtime_tx_thrpt")),
      totalDownloadBytes: counterOf(v("total_rx_bytes")),
      totalUploadBytes: counterOf(v("total_tx_bytes")),
      sessionDownloadBytes: counterOf(v("realtime_rx_bytes")),
      sessionUploadBytes: counterOf(v("realtime_tx_bytes")),
      sessionSeconds: nonNegativeOf(v("realtime_time")) ?? nonNegativeOf(v("flux_realtime_time")),
      monthDownloadBytes: monthDown,
      monthUploadBytes: monthUp,
      monthTotalBytes: null,
      monthSeconds: nonNegativeOf(v("monthly_time")) ?? nonNegativeOf(v("flux_monthly_time")),
    },
    temperatureC: temps.length > 0 ? Math.max(...temps) : temperatureOf(v("pm_sensor_pa1")),
    signalBars: smallIntOf(v("signalbar"), 5),
    temperatures: named,
  };
}

/** `modem_main_state` as ZTE's own page reads it (its SIM page and status bar). */
function simStateOf(value: unknown): SimState | null {
  switch (textOf(value)?.toLowerCase()) {
    case "modem_init_complete":
      return "ready";
    case "modem_waitpin":
      return "pin_required";
    case "modem_waitpuk":
      return "puk_required";
    case "modem_sim_undetected":
    case "modem_undetected":
      return "absent";
    case "modem_sim_destroy":
    case "modem_imsi_waitnck":
      return "error";
    default:
      return null;
  }
}

function switchOf(value: unknown): boolean | null {
  const text = textOf(value);
  return text === "1" ? true : text === "0" ? false : null;
}

/** ZTE's `on` / `off` switches (`roam_setting_option`, `autoConnectWhenRoaming`). */
function onOffOf(value: unknown): boolean | null {
  const text = textOf(value)?.toLowerCase();
  return text === "on" ? true : text === "off" ? false : null;
}

/**
 * What the cellular settings read asks for besides the connection mode: the network mode, the SIM
 * slot and the card's PIN attempts, and the data limit (`docs/dev/sources.md` §18.6).
 */
const CELLULAR_KEYS: ReadonlyArray<string> = [
  "net_select",
  "sim_slot",
  "pinnumber",
  "pin_status",
  "modem_main_state",
  "data_volume_limit_switch",
  "data_volume_limit_unit",
  "data_volume_limit_size",
  "data_volume_alert_percent",
  "net_select_mode",
  "m_netselect_save",
  "apn_mode",
  "wan_apn",
  "ipv6_wan_apn",
  "pdp_type",
  "ipv6_pdp_type",
  "ppp_auth_mode",
  "ppp_username",
  "Current_index",
  "m_profile_name",
  "profile_name",
];

/** The data limit's form: each field as most routers name it, and as the MC888 Pro's page does. */
const LIMIT_FIELDS = {
  switch: ["data_volume_limit_switch", "flux_data_volume_limit_switch"],
  unit: ["data_volume_limit_unit", "flux_data_volume_limit_unit"],
  size: ["data_volume_limit_size", "flux_data_volume_limit_size"],
  percent: ["data_volume_alert_percent", "flux_data_volume_alert_percent"],
  clear: ["wan_auto_clear_flow_data_switch", "flux_auto_clear_flow_data_switch"],
  day: ["traffic_clear_date", "flux_clear_date"],
} as const satisfies Readonly<Record<string, readonly [string, string]>>;
type LimitField = keyof typeof LIMIT_FIELDS;
const LIMIT_PLAN: ReadonlyArray<readonly [string, string]> = [LIMIT_FIELDS.switch, LIMIT_FIELDS.unit, LIMIT_FIELDS.size, LIMIT_FIELDS.percent];
/** One more field of the MC888 Pro's page, sent back as it reads. */
const LIMIT_DISCONNECT = "flux_limited_disconnect";

/** The access point's keys, and the names the MC888 Pro reads them back by. */
const APN_PREFIXED: ReadonlyArray<readonly [string, string]> = ["wan_apn", "ipv6_wan_apn", "pdp_type", "ipv6_pdp_type", "ppp_auth_mode", "Current_index", "m_profile_name"].map((key) => [key, `apn_${key}`] as const);
/** The fields of its `APN_PROC_EX` that carry the prefix there. The user name and password have no other name on record. */
const APN_PREFIXED_FIELDS: ReadonlySet<string> = new Set(["pdp_type", "pdp_select", "wan_dial", "wan_apn", "ppp_auth_mode", "ipv6_wan_apn", "ipv6_ppp_auth_mode"]);

/** The slot number `SET_SIM_SLOT` takes (`null`: a slot ZTE's interface does not have). */
function zteSlotNumber(slot: SimSlotRef): string | null {
  const index = ZTE_GOFORM_SLOTS.findIndex((known) => known.kind === slot.kind && known.index === slot.index);
  return index < 0 ? null : String(index);
}

/**
 * The data plan as ZTE's page reads it: `data_volume_limit_switch` `1` on; `data_volume_limit_unit`
 * `data` makes `data_volume_limit_size` `<amount>_<MB per unit>` (`20_1024` is 20 GB), any other unit
 * counts hours, which FengSui does not show as a plan.
 */
function zteDataPlan(v: (key: string) => unknown): { limitBytes: bigint; alertPercent: number | null } | null {
  if (textOf(v("data_volume_limit_switch")) !== "1" || textOf(v("data_volume_limit_unit")) !== "data") return null;
  const [amount, unit] = (textOf(v("data_volume_limit_size")) ?? "").split("_");
  if (!amount || !unit || !/^\d{1,6}$/.test(amount) || !/^\d{1,7}$/.test(unit)) return null;
  const bytes = BigInt(amount) * BigInt(unit) * 1024n * 1024n;
  return bytes > 0n ? { limitBytes: bytes, alertPercent: percentValue(v("data_volume_alert_percent")) } : null;
}

/**
 * The status read (`ZTE_STATUS_KEYS`) on top of a telemetry read: what the router reports of it, the
 * rest left as the telemetry read had it. A router without a battery leaves the battery keys empty, so
 * no battery is made up; `battery_pers` counts only when the router names no other charge.
 */
export function withZteGoformStatus(t: DriverTelemetry, raw: Record<string, unknown>): DriverTelemetry {
  const v = (key: string): unknown => raw[key];
  // `battery_pers`: library A has it as a percentage, ZTE's page as its 0–4 battery icon; a value up to 4 is read as the icon
  const pers = percentValue(v("battery_pers"));
  const percent = percentValue(v("battery_vol_percent")) ?? percentValue(v("battery_value")) ?? (pers === null || pers === 0 ? null : pers <= 4 ? pers * 25 : pers);
  const battery: BatteryStatus | null =
    percent === null ? null : { percent, charging: switchOf(v("battery_charging")), temperatureC: temperatureOf(v("battery_temp")), minutesToFull: null, minutesToEmpty: null };
  const slot = smallIntOf(v("sim_slot"), 2);
  const sim: SimCardStatus = {
    state: simStateOf(v("modem_main_state")),
    pinLockEnabled: switchOf(v("pin_status")),
    pinAttemptsLeft: countValue(v("pinnumber"), 10),
    pukAttemptsLeft: countValue(v("puknumber"), 10),
    // `0` the card slot, `1` / `2` the built-in cards (notes library A)
    slot: slot === null ? null : slot === 0 ? { kind: "physical", index: 1 } : { kind: "embedded", index: slot },
  };
  const roam = textOf(v("simcard_roam"));
  const fota = textOf(v("fota_new_version_state"))?.toLowerCase();
  const plan = zteDataPlan(v);
  const lteTx = txPowerOf(v("lte_tx_power")) ?? txPowerOf(v("tx_power"));
  const nrTx = txPowerOf(v("nr_tx_power"));
  const extraTemps: TemperatureSensor[] = [
    ...(t.temperatures ?? []),
    ...sensors([
      ["pa", v("pm_sensor_pa2")],
      ["wifi", v("wifi_chip_temp")],
      ["wifi", v("pm_sensor_wifi24g")],
      ["wifi", v("pm_sensor_wifi5g")],
      ["battery", v("battery_temp")],
    ]),
  ];
  const rscp = rscpOf(v("rscp"));
  const ecio = ecioOf(v("ecio"));
  return {
    ...t,
    lte: t.lte ? { ...t.lte, cqi1: smallIntOf(v("lte_cqi1"), 15), puschTxDbm: lteTx } : null,
    nr: t.nr ? { ...t.nr, cqi1: smallIntOf(v("nr_cqi1"), 15), ulBandwidthMhz: mhzOf(v("nr5g_ul_bandwidth")), puschTxDbm: nrTx } : null,
    wcdma: rscp !== null || ecio !== null ? { rscpDbm: rscp, ecioDb: ecio, psc: smallIntOf(v("sc"), 511) } : null,
    temperatures: extraTemps,
    temperatureC: extraTemps.length > 0 ? Math.max(t.temperatureC ?? -Infinity, ...extraTemps.filter((s) => s.kind !== "battery").map((s) => s.celsius)) : t.temperatureC,
    ids: {
      imei: imeiOf(v("imei")),
      imsi: imsiOf(v("imsi")) ?? imsiOf(v("sim_imsi")),
      msisdn: msisdnOf(v("msisdn")) ?? msisdnOf(v("sim_msisdn")),
      iccid: iccidOf(v("sim_iccid")) ?? iccidOf(v("iccid")),
    },
    ...(plan && t.traffic ? { traffic: { ...t.traffic, dataLimitBytes: plan.limitBytes, dataAlertPercent: plan.alertPercent } } : {}),
    status: {
      battery,
      sim,
      // ZTE's page counts both of these as roaming (`Home` otherwise)
      roaming: { active: roam === null ? null : roam === "Internal" || roam === "International", dataAllowed: onOffOf(v("roam_setting_option")) },
      firmwareUpdate: fota === undefined ? null : fota === "has_critical" || fota === "has_optional" || fota === "already_has_pkg" ? "available" : "none",
      wifi: { enabled: switchOf(v("wifi_cur_state")), guestEnabled: switchOf(v("m_ssid_enable")) },
      system: { uptimeSec: null, cpuPercent: percentValue(v("cpu_usage")), memoryPercent: percentValue(v("mem_usage")) },
    },
  };
}

/** Named sensors that report a temperature (absent ones and the sentinels left out). */
function sensors(list: ReadonlyArray<readonly [TemperatureSensor["kind"], unknown]>): TemperatureSensor[] {
  const out: TemperatureSensor[] = [];
  for (const [kind, value] of list) {
    const celsius = temperatureOf(value);
    if (celsius !== null) out.push({ kind, name: null, celsius });
  }
  return out;
}

function neighbourRow(row: string[]): DriverNeighbour | null {
  // rat,band,arfcn,pci,rsrp,rsrq,sinr | band,arfcn,pci,rsrp,rsrq,sinr | earfcn,pci,rsrp,rsrq,sinr
  if (row.length >= 7) {
    const rat = ratOf(row[0]) ?? ratOfChannel(arfcnOf(row[2], "NR"));
    return rat ? neighbourOf(rat, { band: row[1], arfcn: row[2], pci: row[3], rsrp: row[4], rsrq: row[5], sinr: row[6] }) : null;
  }
  if (row.length === 6) {
    const rat = /^n/i.test(row[0] ?? "") ? "NR" : ratOfChannel(arfcnOf(row[1], "NR"));
    return rat ? neighbourOf(rat, { band: row[0], arfcn: row[1], pci: row[2], rsrp: row[3], rsrq: row[4], sinr: row[5] }) : null;
  }
  if (row.length === 5) {
    const rat = ratOfChannel(arfcnOf(row[0], "NR"));
    return rat ? neighbourOf(rat, { arfcn: row[0], pci: row[1], rsrp: row[2], rsrq: row[3], sinr: row[4] }) : null;
  }
  return null;
}

/**
 * A row of `ngbr_cell_info`: the MC888 Ultra lists channel, PCI, RSRQ, RSRP and RSSI, the serving cell
 * among them. A row that does not fit this order is read the other way.
 */
function ngbrCellRow(row: string[], serving: { arfcn: number; pci: number } | null): DriverNeighbour | null {
  if (row.length !== 5 || rsrqOf(row[2]) === null || rsrpOf(row[3]) === null) return neighbourRow(row);
  const rat = ratOfChannel(arfcnOf(row[0], "NR"));
  const cell = rat ? neighbourOf(rat, { arfcn: row[0], pci: row[1], rsrq: row[2], rsrp: row[3], rssi: row[4] }, 10) : null;
  return cell?.rat === "LTE" && serving !== null && cell.arfcn === serving.arfcn && cell.pci === serving.pci ? null : cell;
}

/** What names the 4G serving cell, to leave it out of a list that includes it. */
const SERVING_KEYS = ["lte_pci", "Z_PCI", "wan_active_channel", "lte_ca_pcell_arfcn", "Z_dl_earfcn"] as const;

/** Nearby cells from whichever list the firmware fills (`null`: it names none). */
export function parseZteNeighbours(raw: Record<string, unknown>, branch: ZteBranch = 1): DriverNeighbour[] | null {
  const servingPci = firstOf((x) => pciOf(x, "LTE", 16) ?? (branch === 3 ? pciOf(x, "LTE", 10) : null), raw["lte_pci"], raw["Z_PCI"]);
  const servingArfcn = firstOf((x) => arfcnOf(x, "LTE"), raw["wan_active_channel"], raw["lte_ca_pcell_arfcn"], raw["Z_dl_earfcn"]);
  const serving = servingPci !== null && servingArfcn !== null ? { arfcn: servingArfcn, pci: servingPci } : null;
  let seen = false;
  const out: DriverNeighbour[] = [];
  for (const key of NEIGHBOUR_KEYS) {
    const value = fieldOf(raw, key);
    if (Array.isArray(value)) {
      seen = true;
      for (const item of value.slice(0, 64)) {
        if (!isPlainObject(item)) continue;
        const arfcn = arfcnOf(fieldOf(item, "earfcn") ?? fieldOf(item, "arfcn"), "NR");
        const rat = ratOf(fieldOf(item, "rat")) ?? (/^n/i.test(textOf(fieldOf(item, "band")) ?? "") ? "NR" : ratOfChannel(arfcn));
        const cell = rat
          ? neighbourOf(rat, { band: fieldOf(item, "band"), arfcn: fieldOf(item, "earfcn") ?? fieldOf(item, "arfcn"), pci: fieldOf(item, "pci"), rsrp: fieldOf(item, "rsrp"), rsrq: fieldOf(item, "rsrq"), sinr: fieldOf(item, "sinr") })
          : null;
        if (cell) out.push(cell);
      }
    } else if (typeof value === "string") {
      seen = true;
      for (const row of rowsOf(value)) {
        const cell = key === "ngbr_cell_info" ? ngbrCellRow(row, serving) : neighbourRow(row);
        if (cell) out.push(cell);
      }
    }
  }
  return seen ? out : null;
}

/** The F50 family's band lock, a decimal list for both radios: empty, `0` or `all` is no lock. */
function f50BandsOf(value: unknown, all: ReadonlyArray<number>): number[] | "all" | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = textOf(value);
  return text === null || /^(?:0|all)$/i.test(text) ? "all" : bandLockOf(maskOrListToBands(text), all);
}

/**
 * The cells the F50 family holds locked, one entry of `rat` / `pci` / `earfcn` each: locks add up
 * until all are released. An empty list is no lock; a firmware without the list leaves both unread.
 */
function f50CellOf(raw: Record<string, unknown>, rat: "LTE" | "NR"): CellLockState | null {
  const value = raw["locked_cell_info"];
  const list = Array.isArray(value) ? value : jsonTextOf(value);
  if (!Array.isArray(list)) return null;
  const rows = list.slice(0, 64).map((row) => (isPlainObject(row) ? row : {}));
  // An entry that names no radio could be on either: neither side is known to be free
  if (rows.some((row) => ratOf(fieldOf(row, "rat")) === null)) return null;
  const [first, ...others] = rows
    .filter((row) => ratOf(fieldOf(row, "rat")) === rat)
    .map((row) => ({ arfcn: arfcnOf(fieldOf(row, "earfcn"), rat), pci: pciOf(fieldOf(row, "pci"), rat, 10) }));
  if (!first) return { locked: false };
  return { locked: true, ...first, band: null, ...(others.length > 0 ? { others } : {}) };
}

/**
 * The LTE band lock. Branch 4 writes the mask without `0x` (notes library A's implementation; its
 * table's comma list contradicts it), so a mask with no letter in it ("5": B1 + B3) reads as a mask
 * there, and a list only when it is not one; elsewhere a value without `0x` or a letter is a list.
 */
function lteLockOf(raw: Record<string, unknown>, branch: ZteBranch, { mf289f = false, lteList = false }: ZteLockFacts = {}): number[] | "all" | null {
  if (branch === 5 || lteList) return f50BandsOf(raw["lte_band_lock"], ZTE_LTE_ALL_BANDS);
  const text = textOf(raw["lte_band_lock"]);
  if (text === null) return null;
  const bands = branch === 4 ? (hexToBands(text) ?? listToBands(text)) : /^0x/i.test(text) || /[a-f]/i.test(text) ? hexToBands(text) : listToBands(text);
  return bandLockOf(bands, mf289f ? MF289F_ALL_BANDS : ZTE_LTE_ALL_BANDS);
}

/** What reading the locks goes by beside the branch: the model's marks, and an LTE lock seen as a decimal list on branch 4. */
export interface ZteLockFacts extends Partial<ZteMarks> {
  lteList?: boolean;
}

/** On branch 4, how the router writes its LTE lock, where the value itself shows it (`null`: digits that could be either). */
export function zteLteNotation(text: string): "list" | "mask" | null {
  if (/^\d{1,3}(?:\s*[,;]\s*\d{1,3})+$/.test(text)) return "list";
  return /^(?:0x)?[0-9a-f]{1,16}$/i.test(text) && (/^0x|[a-f]/i.test(text) || listToBands(text) === null) ? "mask" : null;
}

/** The key each branch writes its NR band lock to (`zteNrBandForm`): read back first on that branch. */
const NR_LOCK_KEY: Readonly<Record<ZteBranch, string>> = { 1: "nr5g_band_mask", 2: "Z5g_lockband_no_format_mask", 3: "nr5g_band_mask", 4: "nr_band_lock", 5: "nr_band_lock" };
const NR_LOCK_KEYS = ["nr5g_band_mask", "Z5g_lockband_no_format_mask", "Z5g_lockband_mask", "nr_band_lock", "nr5g_sa_band_lock", "Z5g_lockband_sa_mask"];

/** The 5G bands for use beside a 4G anchor, which a router can limit apart from the standalone ones. */
const NSA_LOCK_KEYS = ["nr5g_nsa_band_lock", "Z5g_lockband_nsa_mask"] as const;

/** The F50 family's telemetry read, without the key it answers alone. */
const F50_TELEMETRY_KEYS = ZTE_TELEMETRY_KEYS.filter((key) => key !== "network_information");
const PREFIXED_NAMES = [...PREFIXED_KEYS.map(([, name]) => name), PREFIXED_CELL_ID];
/** The reads whose answers' structure the device report shows, by their list of keys: not the access points', the devices' or the messages'. */
const SHOWN: ReadonlyMap<ReadonlyArray<string>, string> = new Map<ReadonlyArray<string>, string>([
  [ZTE_TELEMETRY_KEYS, "telemetry"],
  [F50_TELEMETRY_KEYS, "telemetry"],
  [PREFIXED_NAMES, "telemetry (prefixed names)"],
  [ZTE_STATUS_KEYS, "status"],
  [NEIGHBOUR_KEYS, "neighbours"],
  [LOCK_KEYS, "locks"],
  [NSA_LOCK_KEYS, "locks (NSA)"],
]);
const SHOWN_ALONE: ReadonlySet<string> = new Set(["network_information", "locked_cell_info", SCELL_SIGNALS, "m_netselect_contents"]);

/** What the NSA keys read (`null`: the router names none), also where it is the same as the other list. */
function nsaLockOf(raw: Record<string, unknown>): number[] | "all" | null {
  return firstOf((value) => {
    const text = textOf(value);
    return text === null ? null : bandLockOf(maskOrListToBands(text), ZTE_NR_ALL_BANDS);
  }, ...NSA_LOCK_KEYS.map((key) => raw[key]));
}

/**
 * The 5G band lock from both sets of keys. Where only the NSA keys have a value (the MC801A leaves
 * the others empty) they are the reading; where they differ from it they are shown beside it.
 */
function nrLocksOf(raw: Record<string, unknown>, branch: ZteBranch, facts: ZteLockFacts): Pick<DriverLockState, "nrBands" | "nrNsaBands"> {
  const nrBands = nrLockOf(raw, branch, facts);
  const nsa = nsaLockOf(raw);
  if (nrBands === null || nsa === null) return { nrBands: nrBands ?? nsa };
  return String(nsa) === String(nrBands) ? { nrBands } : { nrBands, nrNsaBands: nsa };
}

function nrLockOf(raw: Record<string, unknown>, branch: ZteBranch, { splitNr = branch === 2 }: ZteLockFacts): number[] | "all" | null {
  if (branch === 5) return f50BandsOf(raw["nr_band_lock"], ZTE_NR_ALL_BANDS);
  const own = NR_LOCK_KEY[branch];
  // Written apart, the standalone bands are in the key of their own; the joint ones may keep an older list
  const first = splitNr ? ["nr5g_sa_band_lock", own] : [own];
  for (const key of [...first, ...NR_LOCK_KEYS.filter((other) => !first.includes(other))]) {
    const text = textOf(raw[key]);
    if (text === null) continue;
    const lock = bandLockOf(maskOrListToBands(text), ZTE_NR_ALL_BANDS);
    if (lock !== null) return lock;
  }
  return null;
}

/** `0` / `1` are the firmware's "no lock" values (also for the channel), never a real lock. */
function unlockedChannel(arfcn: number): boolean {
  return arfcn === 0 || arfcn === 1;
}

function lteCellOf(raw: Record<string, unknown>): CellLockState | null {
  if (textOf(raw["lte_earfcn_lock"]) === null && textOf(raw["lte_pci_lock"]) === null) return null;
  const arfcn = intOf(raw["lte_earfcn_lock"]);
  if (arfcn === null || arfcn < 0) return null;
  if (unlockedChannel(arfcn)) return { locked: false };
  return { locked: true, arfcn, pci: pciOf(raw["lte_pci_lock"], "LTE"), band: null };
}

function packedNrCellOf(raw: Record<string, unknown>): CellLockState | null {
  const packed = rowsOf(raw["nr5g_cell_lock"])[0];
  if (!packed || packed.length < 3) return null;
  const arfcn = intOf(packed[1]);
  if (arfcn === null || arfcn < 0) return null;
  if (unlockedChannel(arfcn)) return { locked: false };
  return { locked: true, pci: pciOf(packed[0], "NR"), arfcn, band: bandOf(packed[2]), scsKhz: spacingOf(packed[3]) };
}

function mergedNrCellOf(raw: Record<string, unknown>): CellLockState | null {
  if (textOf(raw["Z5g_lockcell_arfcn"]) === null) return null;
  const arfcn = intOf(raw["Z5g_lockcell_arfcn"]);
  if (arfcn === null || arfcn < 0) return null;
  if (unlockedChannel(arfcn)) return { locked: false };
  return { locked: true, pci: pciOf(raw["Z5g_lockcell_pci"], "NR"), arfcn, band: bandOf(raw["Z5g_lockcell_band"]),
    ...("Z5g_lockcell_scs" in raw && { scsKhz: spacingOf(raw["Z5g_lockcell_scs"]) }) };
}

/**
 * The NR cell lock as the firmware reports it. The merged firmware (branch 2) takes it in either of two
 * forms, each read back in fields of its own: whichever holds a lock is the answer. Without a lock in
 * them the `Z5g_lockcell_*` fields come first, where the firmware has them.
 */
function nrCellOf(raw: Record<string, unknown>, branch: ZteBranch): CellLockState | null {
  // An incomplete primary record must not fall through to a stale
  // "unlocked" in the other format. Only an absent form may fall back.
  const merged = ["arfcn", "pci", "band", "scs"].some(k => textOf(raw[`Z5g_lockcell_${k}`]) !== null);
  const packed = textOf(raw["nr5g_cell_lock"]) !== null;
  if (branch === 2 && merged) {
    const fields = mergedNrCellOf(raw);
    const other = packedNrCellOf(raw);
    return fields?.locked !== true && other?.locked === true ? other : fields;
  }
  return packed ? packedNrCellOf(raw) : mergedNrCellOf(raw);
}

/** The two places the MC888 keeps a 5G cell lock in, one for each form. */
interface NrCellPlaces {
  packed: CellLockState | null;
  fields: CellLockState | null;
}

const nrCellPlacesOf = (raw: Record<string, unknown>): NrCellPlaces => ({ packed: packedNrCellOf(raw), fields: mergedNrCellOf(raw) });

const holdsNrCell = (cell: CellLockState | null, target: DriverCellLockTarget): boolean =>
  cell?.locked === true && cell.arfcn === target.arfcn && cell.pci === target.pci && (cell.band === null || cell.band === target.band) && (cell.scsKhz == null || cell.scsKhz === target.scsKhz);

/** One place holds another lock than `target`. Which of the two the router follows is not on record. */
const otherNrCell = (places: NrCellPlaces, target: DriverCellLockTarget): boolean => [places.packed, places.fields].some((cell) => cell?.locked === true && !holdsNrCell(cell, target));

export function parseZteLockState(raw: Record<string, unknown>, branch: ZteBranch = 1, facts: ZteLockFacts = {}): DriverLockState {
  return {
    lteBands: lteLockOf(raw, branch, facts),
    ...nrLocksOf(raw, branch, facts),
    lteCell: branch === 5 ? f50CellOf(raw, "LTE") : lteCellOf(raw),
    nrCell: branch === 5 ? f50CellOf(raw, "NR") : nrCellOf(raw, branch),
    networkMode: networkModeOf(raw["net_select"]) ?? networkModeOf(raw["BearerPreference"]),
    supportedLte: null,
    supportedNr: null,
  };
}

type Form = Array<[string, string]>;

/**
 * The LTE band lock's written forms: `select` (`BAND_SELECT`, a `0x` mask), `network`
 * (`SET_NETWORK_BAND_LOCK`, the 4G sticks' and a second one for the MC8020), `lte`
 * (`SET_LTE_BAND_LOCK`, the MF289F's), and `LTE_BAND_LOCK` with a decimal `list` or a bare `mask`.
 */
export type ZteLteForm = "select" | "network" | "lte" | "list" | "mask";

/** One of them; `umts` is the 3G mask the router reads back, sent as it is with `network` so it stays. */
export function zteLteBandFormNamed(form: ZteLteForm, bands: ReadonlyArray<number> | "all", umts: string | null = null): { goformId: string; fields: Form } {
  const hex = bands === "all" ? ZTE_LTE_ALL_MASK : bandsToHex(bands);
  switch (form) {
    case "list":
      // Empty takes the lock off
      return { goformId: "LTE_BAND_LOCK", fields: [["lte_band_lock", bands === "all" ? "" : bandsToList(bands, ",")]] };
    case "mask":
      return { goformId: "LTE_BAND_LOCK", fields: [["lte_band_lock", hex]] };
    case "network":
      return { goformId: "SET_NETWORK_BAND_LOCK", fields: [["lte_band_lock", `0x${hex}`], ...(umts === null ? [] : [["wcdma_band_lock", umts] as [string, string]])] };
    case "lte":
      return { goformId: "SET_LTE_BAND_LOCK", fields: [["lte_band_lock", `0x${bands === "all" ? MF289F_ALL_MASK : hex.toUpperCase()}`]] };
    case "select":
      return {
        goformId: "BAND_SELECT",
        fields: [
          ["is_gw_band", "0"],
          ["gw_band_mask", "0"],
          ["is_lte_band", "1"],
          ["lte_band_mask", `0x${hex}`],
        ],
      };
  }
}

/** The LTE band lock of `branch` in the form it is sent where nothing says which one the router takes (`"all"`: every band). */
export function zteLteBandForm(branch: ZteBranch, bands: ReadonlyArray<number> | "all"): { goformId: string; fields: Form } {
  return zteLteBandFormNamed(branch === 5 ? "list" : branch === 4 ? "mask" : "select", bands);
}

/** The NR band lock of `branch` (a decimal list; `"all"`: every NR band ZTE's pages list). */
export function zteNrBandForm(branch: ZteBranch, bands: ReadonlyArray<number> | "all"): { goformId: string; fields: Form } {
  if (branch === 5) return { goformId: "NR_BAND_LOCK", fields: [["nr_band_lock", bands === "all" ? "" : bandsToList(bands, ",")]] };
  const list = bandsToList(bands === "all" ? ZTE_NR_ALL_BANDS : bands, ",");
  if (branch === 2) return { goformId: "WAN_PERFORM_NR5G_BAND_LOCK_MERGE", fields: [["Z5g_lockband_no_format_mask", list]] };
  if (branch === 4) return { goformId: "NR_BAND_LOCK", fields: [["nr_band_lock", list]] };
  return { goformId: "WAN_PERFORM_NR5G_BAND_LOCK", fields: [["nr5g_band_mask", list]] };
}

/** `split` (standalone 5G and 5G beside 4G, a request each), `list` (one list for both), `merge` (the MC888's older form). */
export type ZteNrForm = "split" | "list" | "merge";

/** The bands each 5G kind of a `splitNr` router has, as it lists them (`null`: it does not). */
const NR_OFFERED_KEYS = ["default_nr5g_sa_band_lock", "default_nr5g_nsa_band_lock"] as const;

/** A release worked: no lock, every band the router has, or more bands than it was locked to. A router without a lock lists its own bands. */
function released(now: number[] | "all" | null, before: number[] | "all" | null, offered: number[] | null = null): boolean {
  if (now === "all") return true;
  if (now === null) return false;
  if (offered !== null && offered.length > 0) return offered.every((band) => now.includes(band));
  return Array.isArray(before) && now.length > before.length && before.every((band) => now.includes(band));
}

/** One kind of 5G reads as asked: every band of the lock, or those of them the router has for this kind. */
const nrKindTook = (asked: number[], own: number[], now: number[] | "all" | null): boolean => sameBands(asked, now) === true || sameBands(own, now) === true;

/** A form the router accepted is given a few seconds to show: the public tools read a lock again after a pause as well. */
const FORM_READS = 3;
const FORM_READ_PAUSE_MS = 1000;

/** The access point as read while a change is under way: the profiles without their credentials. */
interface ApnRead {
  mode: string | null;
  index: string | null;
  profiles: ZteApnProfile[];
  /** The access point in FengSui's own profile (`null`: no such profile, or none named in it). */
  saved: string | null;
  /** FengSui's own profile is the one in use: what is saved in it is the access point itself. */
  ownInUse: boolean;
}

/** `bare` (the mode alone), or the page's whole form with the usual field names or the MC888 Pro's. */
type ApnForm = "bare" | "plain" | "prefixed";

const apnForm = (name: "plain" | "prefixed", fields: Form): Form => (name === "plain" ? fields : fields.map(([key, value]) => [APN_PREFIXED_FIELDS.has(key) ? `apn_${key}` : key, value]));

/** The form that makes a profile the default, or goes back to automatic with the profile it keeps. */
const apnDefault = (mode: "auto" | "manual", pdp: string, index: string): Form => [["apn_mode", mode], ["apn_action", "set_default"], ["set_default_flag", "1"], ["pdp_type", pdp], ["index", index]];

/** The data limit as the router reads it back: each field with the name it goes by there. */
interface LimitRead {
  fields: Record<LimitField, { name: string; value: string | null }>;
  disconnect: string | null;
  plan: { enabled: boolean | null; bytes: number | null };
}

/** One written form of a setting: its name in the write's record, the command it goes to, and how it is judged. */
interface ZteWrittenForm<S, N extends string> {
  name: N;
  goformId: string;
  send: () => Promise<unknown>;
  took: (state: S) => boolean;
}

interface ZteFormsRun<S, N extends string> {
  forms: ReadonlyArray<ZteWrittenForm<S, N>>;
  read: () => Promise<S | null>;
  unchanged: (state: S) => boolean;
  /** Whether a read-back, after a form the router answered, does not say if it took. */
  silent: (state: S) => boolean;
  /** Write the earlier setting back, given the form that changed it and the last reading; `null` where there is nothing to go back to. */
  restore: ((form: N, now: S) => Promise<unknown>) | null;
  /** Waits between two readings, where the router may take a moment to show what it accepted. A refusal is not waited on. */
  pause?: () => Promise<void>;
}

/** The cell lock of `branch` (a target already checked by `checkCellLock`). */
export function zteCellForm(branch: ZteBranch, target: DriverCellLockTarget): { goformId: string; fields: Form } {
  const { rat, band, arfcn, pci } = target;
  if ((branch === 3 && rat === "NR") || branch === 4 || branch === 5) {
    return {
      goformId: "CELL_LOCK",
      fields: [
        ["pci", String(pci)],
        ["earfcn", String(arfcn)],
        ["rat", rat === "LTE" ? "12" : "16"],
      ],
    };
  }
  if (rat === "LTE") {
    return {
      goformId: "LTE_LOCK_CELL_SET",
      fields: [
        ["lte_pci_lock", String(pci)],
        ["lte_earfcn_lock", String(arfcn)],
      ],
    };
  }
  // The spacing in kHz, as the community's ZTE script writes it and notes library B records (library A
  // coded it 0 / 1, which no other source shows); docs/dev/sources.md §18.4. Both NR forms carry it
  const scs = target.scsKhz;
  if (scs === null) throw new CpeControlValidationError("This router locks an NR cell with its subcarrier spacing, and none was given");
  if (branch === 2) {
    return {
      goformId: "NR5G_LOCK_CELL_SET",
      fields: [
        ["Z5g_lockcell_pci", String(pci)],
        ["Z5g_lockcell_arfcn", String(arfcn)],
        ["Z5g_lockcell_band", String(band)],
        ["Z5g_lockcell_scs", String(scs)],
      ],
    };
  }
  return { goformId: "NR5G_LOCK_CELL_SET", fields: [["nr5g_cell_lock", `${pci},${arfcn},${band},${scs}`]] };
}

/**
 * Ask the write's gate before one more part of a write that has already sent something: the owner may
 * have switched it off meanwhile. A run asks before its own further forms; a request that undoes
 * something is never held back.
 */
function askBeforeMore(check: WriteCheck): void {
  if (check.endpoints.length > 0) askWriteGate(check);
}

/** Ends a write's run of forms at once: what happened is no refusal, so no other form may follow it. */
class WriteEnded extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) {
    super("the write ended");
    this.reason = reason;
  }
}

/** The owner took the permission for a write back while its signature was fetched: it does not go out. */
class WriteWithdrawn extends Error {}

const recorded = (goformId: string): string => `${FAMILY}:${goformId}`;

class ZteGoformSession implements DriverSessionHandle {
  // The LTE/NR band forms do not submit any of the cell-lock fields.
  readonly independentBands = true;
  readonly family = FAMILY;
  readonly #http: LanHttp;
  readonly #version: ZteVersion;
  /** How a write is signed: `AD` in the goform pages' hash, or the `reqproc` firmware's `CSRFToken`. */
  #hash: ZteDigest | "csrf";
  /** The digest is known: the router's page showed it, or a signed write was taken. */
  #digestSettled: boolean;
  #digestRecalled = false;
  readonly #at: ZteEndpoints;
  readonly #branch: ZteBranch;
  /** The model's marks; none on the `reqproc` firmware, for which no form is on record. */
  readonly #marks: ZteMarks;
  /** Branch 4: its LTE lock was seen as a decimal list, so a single band is one too, not a mask. */
  #lteList = false;
  readonly #password: string;
  readonly #configJs: string | null;
  readonly loginScheme: LoginScheme;
  #developerUnlocked = false;
  /** The router's mode read back as `NETWORK_auto`: it writes the 4G firmware's names. */
  #fourGModes = false;
  #open = true;
  readonly #since = Date.now();
  /** A write the router refused, with its setting reading otherwise afterwards all the same (`#writeSigned`). */
  #refusedButMoved = false;

  constructor(http: LanHttp, version: ZteVersion, hash: ZteDigest | "csrf", password = "", configJs: string | null = null, at: ZteEndpoints = GOFORM, loginScheme: LoginScheme = "sha256", digestSettled = false) {
    this.#http = http;
    this.loginScheme = loginScheme;
    this.#version = version;
    this.#hash = hash;
    this.#digestSettled = digestSettled || hash === "csrf";
    this.#at = at;
    // The F50 family's forms are on record for the goform pages alone
    const branch = zteBranch(version);
    this.#branch = branch === 5 && at.variant === "reqproc" ? 1 : branch;
    this.#marks = at.variant === "reqproc" ? { pocket4g: false, mf289f: false, splitNr: branch === 2 } : zteMarks(version);
    this.#password = password;
    this.#configJs = configJs;
  }

  get open(): boolean {
    return this.#open;
  }

  #guard(): void {
    if (!this.#open) throw new DriverSessionClosedError();
  }

  /**
   * On some models (`wantsDeveloperMode`: the MC888 and MC889, the MC8830, and still the MC8020 and the
   * V50's `3351` platform) the login alone may not lock bands or cells: the router wants its developer
   * options opened first, with the same password over a fresh nonce (`DEVELOPER_OPTION_LOGIN`). Sent once
   * per session, taken or refused, before its first lock write, and named in that write's record. A
   * refusal is no failed login: the breaker never hears of it, and the lock write still goes out, since
   * the router's own answer to it is what the write reports.
   *
   * A refusal may cost one of the few tries before the router locks its login, so it is remembered: `3`,
   * or fewer tries left than before, is a wrong password; any other may be the signature, and the login
   * goes out once more only when a session signs the other way. The last two tries are never spent here.
   * The record names the outcome as a form; one named in `endpoints` alone got no answer.
   */
  async #ensureDeveloperMode(check: WriteCheck): Promise<void> {
    if (this.#developerUnlocked || !wantsDeveloperMode(this.#version) || !this.#password) return;
    this.#developerUnlocked = true;
    this.#recallDigest(check);
    const key = `${digestKey(this.#http, this.#version)}\n${sha256Hex(this.#password)}`;
    const earlier = developerRefusal?.key === key ? developerRefusal : null;
    const note = (outcome: string, result: WriteFormResult): void => noteFormAttempt(check, recorded("DEVELOPER_OPTION_LOGIN"), `developer-login${outcome}`, result, null);
    if (earlier && (earlier.signed === null || earlier.signed === this.#hash)) return note("-not-repeated", "no_effect");
    const triesLeft = (): Promise<number | null> => getCmd(this.#http, LOCK_STATUS_KEYS, true, this.#at).then((status) => intOf(status["psw_fail_num_str"]), () => null);
    try {
      // Before the nonce, so it does not come between it and the password
      const left = await triesLeft();
      if (left !== null && left <= 2) return note("-few-tries", "no_effect");
      const devLd = textOf((await getCmd(this.#http, ["LD"], false, this.#at))["LD"]);
      const devMethod = zteLoginMethodOf(devLd, this.#configJs);
      // Never by a weaker method than this session's own login: the password goes out again here
      if (devMethod === null || loginSchemeStrength(zteLoginScheme(devMethod)) < loginSchemeStrength(this.loginScheme)) return;
      // Signed like every write but LOGIN (notes library A; the community's ZTE script signs it as well)
      const answer = await this.#send(check, "DEVELOPER_OPTION_LOGIN", [["password", zteLoginPassword(devMethod, this.#password)]]);
      if (accepted(answer)) return note("", "applied");
      // Only the answers on record go into the name; other text stays out of the record
      const code = textOf(answer) ?? "";
      note(/^(?:\d|failure)$/.test(code) ? `-${code}` : "", "refused");
      const wrong = code === "3" || earlier !== null || (left !== null && ((await triesLeft()) ?? left) < left);
      developerRefusal = { key, signed: wrong ? null : this.#hash };
    } catch {
      // The lock write that follows reports what the router makes of it
    }
  }

  async identify(): Promise<DriverIdentity> {
    this.#guard();
    const v = this.#version;
    // A firmware that names neither a model nor a hardware version: the platform its version string starts with
    const platform = /^[A-Za-z0-9]+_[A-Za-z0-9]+/.exec(v.crVersion)?.[0] ?? null;
    // The reqproc spelling is said in the device report (no other facts are recorded for it, so the gate goes by ZTE's own)
    const variant = this.#at.variant === "reqproc" ? { variant: "reqproc" } : {};
    return { model: labelOf(v.modelName) ?? labelOf(v.hardwareVersion) ?? labelOf(platform), softwareVersion: labelOf(v.waInnerVersion) ?? labelOf(v.crVersion), hardwareVersion: labelOf(v.hardwareVersion), ...variant };
  }

  async telemetry(): Promise<DriverTelemetry> {
    this.#guard();
    const t = this.#branch === 5 ? await this.#f50Telemetry() : await this.#telemetry();
    // The status rides on the same session; a firmware that refuses the request keeps its readings
    const status = await getCmd(this.#http, ZTE_STATUS_KEYS, true, this.#at).catch(() => null);
    return status ? withZteGoformStatus(t, status) : t;
  }

  async #telemetry(): Promise<DriverTelemetry> {
    let raw = await getCmd(this.#http, ZTE_TELEMETRY_KEYS, true, this.#at);
    // Requests of their own: some firmware blanks a whole answer over one name it refuses
    if (this.#at.variant === "goform" && needsPrefixedNames(raw)) {
      raw = withPrefixedNames(raw, await getCmd(this.#http, PREFIXED_NAMES, true, this.#at).catch(() => ({})));
    }
    if (textOf(raw["lte_multi_ca_scell_info"]) !== null) {
      const signals = await getCmd(this.#http, [SCELL_SIGNALS], true, this.#at).catch(() => ({}) as Record<string, unknown>);
      raw = { ...raw, [SCELL_SIGNALS]: signals[SCELL_SIGNALS] };
    }
    return parseZteGoformTelemetry(raw, this.#branch);
  }

  /** The F50 family leaves `network_information` incomplete beside other keys, so it is asked for alone; its fields may come unwrapped. */
  async #f50Telemetry(): Promise<DriverTelemetry> {
    const raw = await getCmd(this.#http, F50_TELEMETRY_KEYS, true, this.#at);
    const answer = await getCmd(this.#http, ["network_information"], false, this.#at).catch(() => ({}) as Record<string, unknown>);
    return parseZteGoformTelemetry({ ...raw, network_information: zteNetworkInformation(answer["network_information"]) ?? answer }, 5);
  }

  async neighbours(): Promise<DriverNeighbour[]> {
    this.#guard();
    const raw = await getCmd(this.#http, NEIGHBOUR_KEYS, true, this.#at);
    const serving = textOf(raw["ngbr_cell_info"]) === null ? {} : await getCmd(this.#http, SERVING_KEYS, true, this.#at).catch(() => ({}));
    const list = parseZteNeighbours({ ...serving, ...raw }, this.#branch);
    if (list === null) throw new SectionUnavailableError("The nearby-cell list", null);
    return list;
  }

  /**
   * `nsa: false` leaves the NSA keys out: a router lists the bands it has there once its lock is off,
   * so after a release a list cannot be told from a lock that stayed, and must not be called one.
   */
  async lockState(options: { nsa?: boolean } = {}): Promise<DriverLockState> {
    return this.#locksOf(await this.#lockValues(options));
  }

  async #lockValues({ nsa = true }: { nsa?: boolean } = {}): Promise<Record<string, unknown>> {
    this.#guard();
    let raw = await getCmd(this.#http, LOCK_KEYS, true, this.#at);
    if (nsa && this.#at.variant === "goform" && this.#branch <= 3) raw = { ...raw, ...(await getCmd(this.#http, NSA_LOCK_KEYS, true, this.#at).catch(() => ({}))) };
    // A list among text values: asked for on its own, so it cannot cost the others
    if (this.#branch === 5) raw["locked_cell_info"] = (await getCmd(this.#http, ["locked_cell_info"], false, this.#at).catch(() => ({}) as Record<string, unknown>))["locked_cell_info"];
    // The name the mode reads back by tells which names this firmware writes (a band lock and an unlock read it first)
    const current = (textOf(raw["net_select"]) ?? textOf(raw["BearerPreference"]))?.toUpperCase();
    if (current !== undefined) this.#fourGModes = current === "NETWORK_AUTO";
    return raw;
  }

  #locksOf(raw: Record<string, unknown>): DriverLockState {
    if (this.#branch === 4 && zteLteNotation(textOf(raw["lte_band_lock"]) ?? "") === "list") this.#lteList = true;
    return parseZteLockState(raw, this.#branch, { ...this.#marks, lteList: this.#lteList });
  }

  /**
   * One write, sent once: a fresh `RD`, then the form with its `AD` (on the `reqproc` firmware a fresh
   * token, then the form with it as `CSRFToken`); the router must answer `success`. For a setting that
   * can be read back, `#write` is the one to call.
   */
  async #post(check: WriteCheck | null, goformId: string, fields: Form, allowed?: () => boolean): Promise<void> {
    const answer = await this.#send(check, goformId, fields, allowed);
    if (!accepted(answer)) throw new CpeApiError(answerCode(answer), `${goformId} refused`);
  }

  /**
   * A write of a setting `probe` reads back. A router whose page does not show how it signs answers a
   * wrong signature with the same `failure` as a refused value. So while the digest is not settled, a
   * write refused that way, with the setting still as it was, goes out once more signed with the other
   * digest. The digest of a write the router accepted is kept for the session (its logout too), for the
   * sessions after it and for this model; nothing else proves one. Where the setting reads otherwise
   * after a refusal no second request goes out and the caller judges what it reads, except for the
   * connection, which comes and goes by itself: there the refusal stands. Where the setting cannot be
   * read the write is sent once. `allowed` is asked
   * right before a request goes out: `false` (returned) means the write was withdrawn.
   */
  async #write(check: WriteCheck, goformId: string, fields: Form, probe: () => Promise<string | null>, allowed?: () => boolean): Promise<boolean> {
    try {
      this.#recallDigest(check);
      const before = this.#digestSettled ? null : await probe().catch(() => null);
      if (before === null) await this.#post(check, goformId, fields, allowed);
      else await this.#writeSigned(check, goformId, fields, () => probe().catch(() => null), before, allowed);
      return true;
    } catch (err) {
      const reason = err instanceof WriteEnded ? err.reason : err;
      if (reason instanceof WriteWithdrawn) return false;
      throw reason;
    }
  }

  async #writeSigned(check: WriteCheck, goformId: string, fields: Form, read: () => Promise<string | null>, before: string, allowed?: () => boolean): Promise<void> {
    const first: ZteDigest = this.#hash === "md5" ? "md5" : "sha256";
    const answered = new Set<ZteDigest>();
    let moved = false;
    const forms = ([first, first === "md5" ? "sha256" : "md5"] as const).map((digest) => ({
      name: digest,
      send: async (): Promise<void> => {
        this.#hash = digest;
        try {
          await this.#post(check, goformId, fields, allowed);
        } catch (err) {
          // Only this answer can mean a wrong signature; after anything else a second request would be a retry
          throw err instanceof CpeApiError && err.code === "failure" ? err : new WriteEnded(err);
        }
        answered.add(digest);
      },
      // The router took this request. Whether the setting reads as asked is the caller's to judge
      took: (): boolean => answered.has(digest),
    }));
    const noted = check.forms?.length ?? 0;
    try {
      const result = await sendInForms<string, ZteDigest>({ endpoint: recorded(goformId), check, forms, read, unchanged: (state) => state === before, unclear: (state) => (moved = !answered.has(this.#hash as ZteDigest) && state !== before), restore: null });
      // What proves a digest is the router's answer, not the setting: a request it accepted that left the
      // setting as it was (the write asked for what was there already) took all the same
      const last = check.forms?.at(-1);
      if (result.took && answered.has(result.form) && last && check.forms && check.forms.length > noted && last.form === result.form && last.result === "unknown") last.result = "applied";
      // Taken at the first try, as on every router whose digest was known: nothing was tried that a record need name
      if (check.forms?.length === noted + 1 && check.forms[noted]?.result === "applied") check.forms.pop();
      if (check.forms?.length === 0) delete check.forms;
    } catch (err) {
      if (!moved || !(err instanceof CpeApiError) || goformId === "CONNECT_NETWORK" || goformId === "DISCONNECT_NETWORK") throw err;
      this.#refusedButMoved = true;
    } finally {
      if (!this.#digestSettled) this.#hash = first;
    }
  }

  /** While the digest is not settled, a session starts with the one this model took the last time. */
  #recallDigest(check: WriteCheck | null): void {
    if (check === null || this.#digestSettled || this.#digestRecalled || this.#hash === "csrf") return;
    this.#digestRecalled = true;
    this.#hash = formsInOrder(check, "signature", ([this.#hash, this.#hash === "md5" ? "sha256" : "md5"] as const).map((name) => ({ name })))[0]?.name ?? this.#hash;
  }

  /** The router took a write signed with this digest: no other is tried on it any more. */
  #settleDigest(check: WriteCheck | null): void {
    if (this.#digestSettled || this.#hash === "csrf") return;
    this.#digestSettled = true;
    pageDigest = { key: digestKey(this.#http, this.#version), digest: this.#hash, retryAt: null };
    if (check) tookForm(check, "signature")(this.#hash);
  }

  /** The named values as one text, to see whether a write changed them; `null` where none has a value. */
  #valuesOf(...keys: string[]): () => Promise<string | null> {
    return async () => {
      const raw = await getCmd(this.#http, keys, true, this.#at);
      const values = keys.map((key) => textOf(raw[key]));
      return values.every((value) => value === null) ? null : JSON.stringify(values);
    };
  }

  /** The locks as one text (`#valuesOf`). */
  readonly #locksRead = async (): Promise<string | null> => {
    const locks = await this.lockState();
    return Object.values(locks).every((value) => value === null) ? null : JSON.stringify(locks);
  };

  /** Whether the connection is up, as text: `ppp_status` moves through states of its own on the way. */
  readonly #connectionRead = async (): Promise<string | null> => {
    const connected = connectedOf((await getCmd(this.#http, ["ppp_status"], true, this.#at))["ppp_status"]);
    return connected === null ? null : String(connected);
  };

  async #signature(goformId: string): Promise<[string, string]> {
    this.#guard();
    if (this.#hash === "csrf") return ["CSRFToken", await zteCsrfToken(this.#http)];
    const rd = textOf((await getCmd(this.#http, ["RD"], false, this.#at))["RD"]);
    if (rd === null) throw new CpeAnswerFormatError(`${goformId}: the router handed out no RD`);
    return ["AD", zteActionDigest(this.#hash, this.#version, rd)];
  }

  /** The same write, handing back what the router answered (a PIN the card refuses is an answer, not an error). */
  async #send(check: WriteCheck | null, goformId: string, fields: Form, allowed?: () => boolean): Promise<unknown> {
    this.#recallDigest(check);
    const signature = await this.#signature(goformId);
    if (allowed?.() === false) throw new WriteWithdrawn();
    const developer = goformId === "DEVELOPER_OPTION_LOGIN";
    if (check) noteSent(check, FAMILY, goformId, developer);
    const result = (await setCmd(this.#http, [["isTest", "false"], ["goformId", goformId], ...fields, signature], this.#at))["result"];
    // One source has the developer login unsigned: that a router takes it says nothing of the digest
    if (!developer && accepted(result)) this.#settleDigest(check);
    return result;
  }

  /**
   * A write with more than one written form on record: `sendInForms`, starting with the form this model
   * took the last time. One form alone is sent as every write is, without a read-back of its own. Where
   * the router accepted a form that never showed and refused the others, the write counts as accepted
   * and not seen, a mismatch rather than a refusal: the setting may still follow.
   */
  async #inForms<S, N extends string>(check: WriteCheck, kind: string, run: ZteFormsRun<S, N>): Promise<FormsResult<S, N>> {
    const [only, second] = run.forms;
    if (!only) throw new Error("A write needs at least one written form");
    if (!second) {
      await only.send();
      return { took: null, form: null, state: null };
    }
    let sent = only.name;
    let shows: (state: S) => boolean = only.took;
    let answered = false;
    let refused = false;
    // The last reading as a whole, and the one the form under way found: what an earlier form left is not its doing
    let seen: string | null = null;
    let found: string | null = null;
    let changedBy: N | null = null;
    let accepted: S | null = null;
    let last: S | null = null;
    const { restore } = run;
    const remember = tookForm(check, kind);
    const forms = run.forms.map((form) => ({
      name: form.name,
      endpoint: recorded(form.goformId),
      send: async (): Promise<void> => {
        sent = form.name;
        shows = form.took;
        answered = refused = this.#refusedButMoved = false;
        found = seen;
        try {
          await form.send();
          if (this.#refusedButMoved) throw new CpeApiError("failure", `${form.goformId} refused`);
        } catch (err) {
          refused = err instanceof CpeApiError;
          // A refusal as the router gave it: this run says itself what was tried
          throw err instanceof CpeApiError ? new CpeApiError(err.code, `${form.goformId} refused`) : err;
        }
        answered = true;
      },
      took: (state: S): boolean => form.took(state) && (answered || JSON.stringify(state) !== found),
    }));
    const result = sendInForms<S, N>({
      endpoint: recorded(only.goformId),
      check,
      forms: formsInOrder(check, kind, forms),
      // What shows after a refusal is another form's doing, or nobody's here
      onForm: (name) => {
        if (answered) remember(name);
      },
      // Counted from the login: another run of the same session has had its share
      withinMs: FORMS_WITHIN_MS - (Date.now() - this.#since),
      read: async () => {
        let state = await run.read().catch(() => null);
        for (let n = 1; run.pause && !refused && n < FORM_READS && (state === null || !shows(state)); n += 1) {
          await run.pause();
          state = await run.read().catch(() => null);
        }
        if (state !== null) seen = JSON.stringify((last = state));
        if (answered) accepted = state;
        if (state !== null && !run.unchanged(state)) changedBy ??= sent;
        return state;
      },
      unchanged: run.unchanged,
      unclear: (state) => answered && run.silent(state),
      restore:
        restore === null
          ? null
          : async () => {
              shows = run.unchanged;
              refused = false;
              if (last !== null) await restore(changedBy ?? sent, last);
            },
    });
    return await result.catch((err: unknown): FormsResult<S, N> => {
      if (accepted === null || !(err instanceof CpeApiError)) throw err;
      return { took: false, form: null, state: accepted };
    });
  }

  readonly #lockPause = (): Promise<void> => this.#http.sleep(FORM_READ_PAUSE_MS);

  /** The LTE band forms to try on this router, given its lock as it reads now. */
  #lteForms(text: string, bands: ReadonlyArray<number> | "all"): ZteLteForm[] {
    if (this.#at.variant === "reqproc") return [];
    if (this.#marks.mf289f) return ["lte", "select"];
    if (this.#marks.pocket4g) return ["network", "select"];
    if (this.#branch === 3) return ["select", "network"];
    if (this.#branch !== 4) return [];
    // The bare mask and the decimal list go to one command. What the router reads back tells which it means;
    // digits alone do not. Several bands then go as a list first, which no mask reads like; one band could be
    // taken for others either way, so it keeps the mask
    const notation = this.#lteList ? "list" : zteLteNotation(text);
    if (notation !== null) return [notation];
    return bands === "all" ? ["mask", "list"] : bands.length > 1 ? ["list", "mask"] : ["mask"];
  }

  async #sendLteBands(check: WriteCheck, bands: number[] | "all"): Promise<void> {
    type LteRead = { text: string; bands: number[] | "all" | null };
    const several = this.#marks.mf289f || this.#marks.pocket4g || this.#branch === 3 || this.#branch === 4;
    const read = async (): Promise<LteRead> => {
      const raw = await getCmd(this.#http, ["lte_band_lock"], true, this.#at);
      return { text: textOf(raw["lte_band_lock"]) ?? "", bands: this.#locksOf(raw).lteBands };
    };
    const before = several ? await read().catch(() => null) : null;
    // A lock that cannot be read could not be read back either: the one form sent so far
    const names = before === null || before.bands === null ? [] : this.#lteForms(before.text, bands);
    const umts = names.includes("network") ? textOf((await getCmd(this.#http, ["wcdma_band_lock"], true, this.#at).catch(() => ({}) as Record<string, unknown>))["wcdma_band_lock"]) : null;
    const send = async (name: ZteLteForm, wanted: number[] | "all"): Promise<void> => {
      const form = zteLteBandFormNamed(name, wanted, umts !== null && /^0x[0-9a-f]{1,16}$/i.test(umts) ? umts : null);
      await this.#write(check, form.goformId, form.fields, this.#locksRead);
    };
    if (before === null || names.length === 0) {
      const form = zteLteBandForm(this.#branch, bands);
      await this.#write(check, form.goformId, form.fields, this.#locksRead);
    } else {
      const { bands: earlier } = before;
      // The same bands in another spelling are the same lock
      const same = (state: LteRead): boolean => state.text === before.text || (state.bands !== null && String(state.bands) === String(earlier));
      await this.#inForms<LteRead, ZteLteForm>(check, "lte-bands", {
        forms: names.map((name) => ({
          name,
          goformId: zteLteBandFormNamed(name, bands).goformId,
          send: () => send(name, bands),
          took: (state) => (bands === "all" ? released(state.bands, earlier) || (name === "list" && state.text === "") : sameBands(bands, state.bands) === true),
        })),
        read,
        unchanged: same,
        // After a release, a list that stayed may be the router's own bands with no lock at all
        silent: (state) => state.bands === null || (bands === "all" && same(state)),
        // A release is never answered by locking again. Digits that could be a list or a mask go back as they were read
        restore:
          bands === "all" || earlier === null
            ? null
            : (name) => (this.#branch === 4 && zteLteNotation(before.text) === null ? this.#write(check, "LTE_BAND_LOCK", [["lte_band_lock", before.text]], this.#locksRead) : send(name, earlier)),
        pause: this.#lockPause,
      });
    }
    acceptedLockStep(check, "lteBands");
  }

  /**
   * The 5G band lock; on the MC888 and MC889 in the forms on record, judged by the lists the router reads
   * back: each kind of 5G has to hold the bands asked for, or those of them the router has for it. Hands
   * back what of the target each kind can hold, where the two are judged apart.
   */
  async #sendNrBands(check: WriteCheck, bands: number[] | "all"): Promise<{ sa: number[]; nsa: number[] } | null> {
    type NrRead = { nr: DriverLockState["nrBands"]; nsa: DriverLockState["nrBands"] };
    const read = async (): Promise<NrRead> => {
      const raw = await this.#lockValues();
      return { nr: this.#locksOf(raw).nrBands, nsa: nsaLockOf(raw) };
    };
    const before = this.#marks.splitNr && this.#at.variant === "goform" ? await read().catch(() => null) : null;
    if (before === null || before.nr === null) {
      const form = zteNrBandForm(this.#branch, bands);
      await this.#write(check, form.goformId, form.fields, this.#locksRead);
      acceptedLockStep(check, "nrBands");
      return null;
    }
    const listed = await getCmd(this.#http, NR_OFFERED_KEYS, true, this.#at).catch(() => ({}) as Record<string, unknown>);
    const [sa, nsa] = NR_OFFERED_KEYS.map((key) => {
      const text = textOf(listed[key]);
      const own = text === null ? null : maskOrListToBands(text);
      return own !== null && own.length > 0 ? own : null;
    });
    const wantedOf = (own: number[] | null | undefined, wanted: number[] | "all"): number[] => (wanted === "all" ? [...(own ?? ZTE_NR_ALL_BANDS)] : own ? wanted.filter((band) => own.includes(band)) : wanted);
    const send = async (name: ZteNrForm, standalone: number[] | "all", anchored: number[] | "all"): Promise<void> => {
      if (name !== "split") {
        const form = zteNrBandForm(name === "merge" ? 2 : 1, standalone);
        await this.#write(check, form.goformId, form.fields, this.#locksRead);
        return;
      }
      // Both halves go out whatever the first is answered: a router may have only one of the two kinds
      let refused: CpeApiError | null = null;
      for (const [type, list] of [["0", wantedOf(sa, standalone)], ["1", wantedOf(nsa, anchored)]] as const) {
        try {
          await this.#write(check, "WAN_PERFORM_NR5G_SANSA_BAND_LOCK", [["nr5g_band_mask", bandsToList(list, ",")], ["type", type]], this.#locksRead);
        } catch (err) {
          if (!(err instanceof CpeApiError)) throw err;
          refused = err;
        }
      }
      if (refused) throw refused;
    };
    const lists = (state: NrRead): string => JSON.stringify([state.nr, state.nsa]);
    const kinds = bands === "all" ? null : { sa: wantedOf(sa, bands), nsa: wantedOf(nsa, bands) };
    const took = (state: NrRead): boolean => {
      if (bands === "all" || kinds === null) return released(state.nr, before.nr, sa ?? null);
      return nrKindTook(bands, kinds.sa, state.nr) && (state.nsa === null || nrKindTook(bands, kinds.nsa, state.nsa));
    };
    // An empty list takes a lock off: where the router has none of the bands for one kind, it cannot be written apart
    const splits = wantedOf(sa, bands).length > 0 && wantedOf(nsa, bands).length > 0;
    const names: ZteNrForm[] = [...(splits ? (["split"] as const) : []), "list", ...(this.#branch === 2 ? (["merge"] as const) : [])];
    const { nr: earlier, nsa: anchored } = before;
    await this.#inForms(check, "nr-bands", {
      forms: names.map((name) => ({ name, goformId: name === "split" ? "WAN_PERFORM_NR5G_SANSA_BAND_LOCK" : zteNrBandForm(name === "merge" ? 2 : 1, bands).goformId, send: () => send(name, bands, bands), took })),
      read,
      unchanged: (state) => lists(state) === lists(before),
      silent: (state) => state.nr === null || (bands === "all" && lists(state) === lists(before)),
      restore: bands === "all" ? null : (name) => send(name, earlier, anchored ?? earlier),
      pause: this.#lockPause,
    });
    acceptedLockStep(check, "nrBands");
    return kinds;
  }

  /**
   * The MC888's 5G cell lock: the packed form ZTE's community tools write it in (and its release here
   * always was), then the four `Z5g_lockcell_*` fields. Judged by the saved value alone: the router
   * moves to the cell after a restart, so "saved, not on it yet" is no failure.
   */
  async #sendMergedNrCell(check: WriteCheck, target: DriverCellLockTarget): Promise<void> {
    const read = async (): Promise<NrCellPlaces> => nrCellPlacesOf(await getCmd(this.#http, LOCK_KEYS, true, this.#at));
    const send = async (branch: ZteBranch, cell: DriverCellLockTarget): Promise<void> => {
      const form = zteCellForm(branch, cell);
      await this.#write(check, form.goformId, form.fields, this.#locksRead);
    };
    const before = await read().catch(() => null);
    if (before === null || (before.packed === null && before.fields === null)) return await send(2, target);
    const took = (state: NrCellPlaces): boolean => (holdsNrCell(state.packed, target) || holdsNrCell(state.fields, target)) && !otherNrCell(state, target);
    const goformId = "NR5G_LOCK_CELL_SET";
    const lockOf = (cell: CellLockState | null): DriverCellLockTarget | null =>
      cell?.locked === true && cell.arfcn !== null && cell.pci !== null && cell.band !== null ? { rat: "NR", band: cell.band, arfcn: cell.arfcn, pci: cell.pci, scsKhz: spacingOf(cell.scsKhz) ?? defaultSpacing(cell.band) } : null;
    await this.#inForms<NrCellPlaces, "packed" | "fields">(check, "nr-cell", {
      forms: [
        { name: "packed", goformId, send: () => send(1, target), took },
        { name: "fields", goformId, send: () => send(2, target), took },
      ],
      read,
      unchanged: (state) => JSON.stringify(state) === JSON.stringify(before),
      silent: (state) => state.packed === null && state.fields === null,
      // Each place that reads otherwise gets its earlier lock again. One that had none is released, and the one
      // release on record takes both locks off: what the other place held then goes out again as well
      restore: async (_form, now) => {
        const places = [[1, before.packed, now.packed], [2, before.fields, now.fields]] as const;
        const changed = places.filter(([, earlier, state]) => JSON.stringify(earlier) !== JSON.stringify(state));
        const release = changed.some(([, earlier]) => lockOf(earlier) === null);
        const steps: Array<() => Promise<unknown>> = release ? [() => this.#write(check, goformId, [["nr5g_cell_lock", "0,0,0,0"]], this.#locksRead)] : [];
        for (const [branch, earlier] of release ? places : changed) {
          const lock = lockOf(earlier);
          if (lock) steps.push(() => send(branch, lock));
        }
        let refused: CpeApiError | null = null;
        for (const step of steps) {
          try {
            await step();
          } catch (err) {
            if (!(err instanceof CpeApiError)) throw err;
            refused = err;
          }
        }
        if (refused) throw refused;
      },
    });
  }

  /** Values under their usual names; one that is empty is asked for under its second name as well, in a request of its own. */
  async #eitherName(names: ReadonlyArray<readonly [string, string]>): Promise<Record<string, unknown>> {
    const raw = await getCmd(this.#http, names.map(([key]) => key), true, this.#at);
    const missing = this.#at.variant === "goform" ? names.filter(([key]) => textOf(raw[key]) === null) : [];
    if (missing.length === 0) return raw;
    const second = await getCmd(this.#http, missing.map(([, name]) => name), true, this.#at).catch(() => ({}) as Record<string, unknown>);
    return { ...raw, ...Object.fromEntries(missing.flatMap(([key, name]) => (textOf(second[name]) === null ? [] : [[key, second[name]]]))) };
  }

  /** `BearerPreference` for a network mode, as this firmware names it (checked before a lock writes anything). */
  #bearer(mode: DriverNetworkMode): string {
    if (this.#at.variant !== "reqproc" && !this.#fourGModes) return BEARER[mode];
    const name = BEARER_REQPROC[mode];
    if (name === undefined) throw new CpeControlValidationError("This router runs a 4G firmware: its network mode can be automatic or 4G only");
    return name;
  }

  async setBandLock(target: DriverBandLockTarget, check: WriteCheck): Promise<void> {
    const bearer = target.networkMode === null ? null : this.#bearer(target.networkMode);
    await this.#ensureDeveloperMode(check);
    target.restore?.recheck(await this.lockState());
    const lte = target.lte === "all" ? "all" : checkLockBands("LTE", target.lte, null);
    const nr = target.nr === null || target.nr === "all" ? target.nr : checkLockBands("NR", target.nr, null);
    if (!target.keepLte) await this.#sendLteBands(check, lte);
    if (nr !== null) askBeforeMore(check);
    const kinds = nr === null ? null : await this.#sendNrBands(check, nr);
    if (bearer !== null) askBeforeMore(check);
    if (bearer !== null) await this.#write(check, "SET_BEARER_PREFERENCE", [["BearerPreference", bearer]], this.#valuesOf("net_select"));
    const values = await this.#lockValues({ nsa: nr !== "all" }).catch(() => null);
    const after = values && this.#locksOf(values);
    const wanted: DriverBandLockTarget = { lte, nr, networkMode: target.networkMode };
    if (!kinds || nr === null || nr === "all" || !after) return settleBandLock(check, wanted, after);
    // Each kind of 5G against the bands it can have; the reading beside the 4G anchor is named only where it is wrong
    const nsa = values && nsaLockOf(values);
    const apart = nsa !== null && !nrKindTook(nr, kinds.nsa, nsa);
    settleBandLock(check, { ...wanted, nr: nrKindTook(nr, kinds.sa, after.nrBands) && sameBands(nr, after.nrBands) !== true ? kinds.sa : nr, ...(apart ? { nrNsa: kinds.nsa } : {}) }, apart ? { ...after, nrNsaBands: nsa } : after);
  }

  async setCellLock(target: DriverCellLockTarget, check: WriteCheck): Promise<void> {
    // The form first: a lock it refuses opens nothing, not even the developer options
    const checked = checkCellLock(target);
    const form = zteCellForm(this.#branch, checked);
    await this.#ensureDeveloperMode(check);
    if (checked.rat === "NR" && this.#branch === 2 && this.#at.variant === "goform") await this.#sendMergedNrCell(check, checked);
    else await this.#write(check, form.goformId, form.fields, this.#locksRead);
    const values = await this.#lockValues().catch(() => null);
    const after = values && this.#locksOf(values);
    // LOCK_KEYS supplies band but not spacing for the merged form, and the F50 family's list neither.
    const merged = this.#branch === 2 && !(after?.nrCell?.locked === true && after.nrCell.scsKhz !== undefined);
    const expected = checked.rat === "LTE" || this.#branch === 5 ? "pair" : merged ? "band" : "tuned";
    settleCellLock(check, checked, after, expected);
    // Its other form's place still holds another cell
    if (values && checked.rat === "NR" && this.#branch === 2 && otherNrCell(nrCellPlacesOf(values), checked)) settleCheck(check, false);
  }

  async unlockAll(check: WriteCheck, restore?: DriverRestore, canResetMode = () => true): Promise<void> {
    await this.#ensureDeveloperMode(check);
    const before = await this.lockState();
    const cells = restore?.cells;
    const lteLocked = (!cells || cells.includes("LTE")) && before.lteCell?.locked !== false;
    const nrLocked = (!cells || cells.includes("NR")) && before.nrCell?.locked !== false;
    // `UNLOCK_ALL_CELL` releases both radios at once; the MC8020 needs it for a 5G cell alone
    const together = this.#branch === 4 || this.#branch === 5;
    restore?.recheck(before, together || (this.#branch === 3 && nrLocked) ? undefined : "single-radio");
    if (!cells && before.lteBands !== "all") {
      await this.#sendLteBands(check, "all");
    }
    if (!cells && (before.nrBands !== "all" || Array.isArray(before.nrNsaBands))) {
      askBeforeMore(check);
      await this.#sendNrBands(check, "all");
    }
    if (lteLocked || nrLocked) askBeforeMore(check);
    if (together) {
      if (lteLocked || nrLocked) {
        await this.#write(check, "UNLOCK_ALL_CELL", [], this.#locksRead);
        acceptedLockStep(check, "lteCell", "nrCell");
      }
    } else {
      // Zeros clear a cell lock, as the community's ZTE script and notes library B write it (library A
      // wrote ones; the read-back takes either as no lock)
      if (lteLocked) {
        await this.#write(check, "LTE_LOCK_CELL_SET", [["lte_pci_lock", "0"], ["lte_earfcn_lock", "0"]], this.#locksRead);
        acceptedLockStep(check, "lteCell");
        if (nrLocked) askBeforeMore(check);
      }
      if (nrLocked && this.#branch === 3) {
        try {
          await this.#write(check, "UNLOCK_ALL_CELL", [], this.#locksRead);
          acceptedLockStep(check, "lteCell", "nrCell");
        } catch (err) {
          // Its page has no such command. A refusal fails the unlock only where a 5G cell lock is known
          // or is what was to be released; otherwise the bands and the 4G cell are free and it stays unread
          if (!(err instanceof CpeApiError) || before.nrCell !== null || cells) throw err;
        }
      } else if (nrLocked) {
        await this.#write(check, "NR5G_LOCK_CELL_SET", [["nr5g_cell_lock", "0,0,0,0"]], this.#locksRead);
        acceptedLockStep(check, "nrCell");
      }
    }
    // The mode goes back to automatic only when it is known to be something else
    let resetMode = false;
    if (!cells && before.networkMode !== null && before.networkMode !== "auto" && canResetMode()) {
      askBeforeMore(check);
      // The owner may disable the independent mode change while we wait for this form: asked again right before it goes out
      resetMode = await this.#write(check, "SET_BEARER_PREFERENCE", [["BearerPreference", this.#bearer("auto")]], this.#valuesOf("net_select"), canResetMode);
    }
    settleUnlock(check, await this.lockState({ nsa: false }).catch(() => null), { nr: true, mode: resetMode, cells });
  }

  /** SMS in the router's own store, as its page reads and writes it. */
  /**
   * The data connection: `DISCONNECT_NETWORK` / `CONNECT_NETWORK` (both notes libraries; the page
   * sends `notCallback`), signed like every other write. The router has no switch state to read, so
   * the read-back is its connection (`ppp_status`) following within a few seconds.
   */
  readonly data: DriverDataLink = {
    enabled: () => Promise.resolve(null),
    set: async (enabled, check, wait) => {
      await this.#write(check, enabled ? "CONNECT_NETWORK" : "DISCONNECT_NETWORK", [["notCallback", "true"]], this.#connectionRead);
      const after = await awaitConnection(async () => connectedOf((await getCmd(this.#http, ["ppp_status"], true, this.#at))["ppp_status"]), enabled, wait);
      settleDataSwitch(check, true, after);
    },
  };

  /**
   * Connected devices: `station_list` (Wi-Fi) and `lan_station_list` (wired), each asked on its own the
   * way the router's page asks; an entry names `mac_addr`, `hostname` and `ip_addr`, a wired one also
   * `connect_time` in seconds. A firmware without either list answers it empty.
   */
  async hosts(): Promise<DriverHost[]> {
    this.#guard();
    const rows = (value: unknown, link: DriverHost["link"]): DriverHost[] | null =>
      Array.isArray(value)
        ? value.filter(isPlainObject).map((row) => ({ mac: textOf(row["mac_addr"]) ?? "", name: labelOf(row["hostname"]), ipv4: textOf(row["ip_addr"]), ipv6: [], link, connectedSec: nonNegativeOf(row["connect_time"]), leaseSec: null, rssiDbm: null }))
        : null;
    const lan = rows((await getCmd(this.#http, ["lan_station_list"], false, this.#at))["lan_station_list"], "lan");
    const wifi = rows((await getCmd(this.#http, ["station_list"], false, this.#at))["station_list"], "wifi");
    if (lan === null && wifi === null) throw new SectionUnavailableError("The device list", null);
    return [...(lan ?? []), ...(wifi ?? [])];
  }

  /**
   * The cellular settings as ZTE's own pages read and write them: `SET_BEARER_PREFERENCE` (network
   * mode), `SET_SIM_SLOT`, `SET_CONNECTION_MODE` (data roaming, sent with the dial mode the router
   * has), `ENTER_PIN` and `ENABLE_PIN` / `DISABLE_PIN`, `DATA_LIMIT_SETTING`, `USSD_PROCESS`,
   * `SCAN_NETWORK` / `SET_NETWORK` (the operator) and `APN_PROC_EX` (the access point).
   */
  readonly cellular: DriverCellular = {
    read: () => this.#cellularRead(),
    setNetworkMode: (mode, check) => this.#setNetworkMode(mode, check),
    setSimSlot: (slot, check) => this.#setSimSlot(slot, check),
    setRoaming: (enabled, check) => this.#setRoaming(enabled, check),
    setApn: (choice, check, wait) => this.#setApn(choice, check, wait),
    restoreApn: (restore, check, wait) => this.#restoreApn(restore, check, wait),
    scanOperators: (check, wait) => this.#scanOperators(check, wait),
    selectOperator: (selection, check, wait) => this.#selectOperator(selection, check, wait),
    enterPin: (pin, check) => this.#pinWrite(check, "ENTER_PIN", [["PinNumber", pin]], (after) => (after === "pin_required" ? false : after === null ? null : true)),
    setPinLock: (enabled, pin, check) => this.#setPinLock(enabled, pin, check),
    setDataLimit: (limit, check) => this.#setDataLimit(limit, check),
    ussd: async (request, check, wait) => settleUssd(check, await this.#ussd(request, check, wait)),
  };

  async #cellularRead(): Promise<DriverCellularState> {
    this.#guard();
    let raw = await getCmd(this.#http, CELLULAR_KEYS, true, this.#at);
    // The MC888 Pro names its data limit and its access point otherwise and answers these empty
    if (this.#at.variant === "goform" && textOf(raw["data_volume_limit_switch"]) === null && textOf(raw["wan_apn"]) === null && textOf(raw["ipv6_wan_apn"]) === null) {
      const names = [...LIMIT_PLAN, ...APN_PREFIXED];
      const second = await getCmd(this.#http, names.map(([, name]) => name), true, this.#at).catch(() => ({}) as Record<string, unknown>);
      raw = { ...raw, ...Object.fromEntries(names.flatMap(([key, name]) => (textOf(raw[key]) === null && textOf(second[name]) !== null ? [[key, second[name]]] : []))) };
    }
    const current = textOf(raw["net_select"])?.toUpperCase();
    if (current !== undefined) this.#fourGModes = current === "NETWORK_AUTO";
    const fourG = this.#at.variant === "reqproc" || this.#fourGModes;
    const slot = smallIntOf(raw["sim_slot"], 2);
    const limitOn = textOf(raw["data_volume_limit_switch"]);
    const plan = zteDataPlan((key) => raw[key]);
    const selection = textOf(raw["net_select_mode"]) ?? textOf(raw["m_netselect_save"]);
    const apnMode = textOf(raw["apn_mode"])?.toLowerCase() ?? null;
    const manualApn = apnMode === "manual";
    const v6 = ztePdpOf(raw["pdp_type"]) !== "ipv4" && ztePdpOf(raw["ipv6_pdp_type"]) === "ipv6";
    const profile = textOf(raw["m_profile_name"]) ?? textOf(raw["profile_name"]);
    const index = textOf(raw["Current_index"]);
    return {
      networkMode: zteModeOf(raw["net_select"]),
      // The router says how it chooses, not which operator it was told to stay on
      ...(selection === null ? {} : { operator: { selection: textOf(raw["net_select_mode"]) === "manual_select" || textOf(raw["m_netselect_save"]) === "manual_select" ? ("manual" as const) : ("auto" as const), plmn: null } }),
      ...(apnMode === "auto" || manualApn
        ? {
            apn: {
              mode: manualApn ? ("manual" as const) : ("auto" as const),
              apn: textOf(raw[v6 ? "ipv6_wan_apn" : "wan_apn"]),
              ipType: ztePdpOf(raw["pdp_type"]) === "ipv4" ? ("ipv4" as const) : ztePdpOf(raw["ipv6_pdp_type"]),
              auth: zteAuthOf(raw["ppp_auth_mode"]),
              hasUsername: textOf(raw["ppp_username"]) !== null,
            },
            // FengSui's own profile is overwritten by the next change, so it is nothing to go back to
            apnRestore: !manualApn ? { mode: "auto" as const } : index !== null && /^\d{1,2}$/.test(index) && profile !== null && profile !== FENGSUI_APN_PROFILE ? { mode: "profile" as const, id: index } : null,
          }
        : {}),
      // The 4G firmware has two modes on record; the 5G one the family's list
      ...(fourG ? { networkModes: ["auto", "lte"] as NetworkMode[] } : {}),
      // A router that names no slot has none to switch
      simSlots: slot === null ? [] : [...ZTE_GOFORM_SLOTS],
      simSlot: slot === null ? null : (ZTE_GOFORM_SLOTS[slot] ?? null),
      dataLimit: limitOn === null ? null : { enabled: limitOn === "1", bytes: plan ? Number(plan.limitBytes) : null, alertPercent: plan?.alertPercent ?? percentValue(raw["data_volume_alert_percent"]) },
      pinAttemptsLeft: countValue(raw["pinnumber"], 10),
    };
  }

  async #setNetworkMode(mode: NetworkMode, check: WriteCheck): Promise<void> {
    const fourG = this.#at.variant === "reqproc" || this.#fourGModes;
    const name = fourG ? BEARER_REQPROC[mode as DriverNetworkMode] : ZTE_MODE_NAMES[mode];
    if (name === undefined) throw new CpeControlValidationError(`This router has no "${mode}" network mode`);
    await this.#write(check, "SET_BEARER_PREFERENCE", [["BearerPreference", name]], this.#valuesOf("net_select"));
    const after = await getCmd(this.#http, ["net_select"], true, this.#at).catch(() => null);
    const read = after === null || textOf(after["net_select"]) === null ? null : zteModeOf(after["net_select"]);
    settleCheck(check, after === null || textOf(after["net_select"]) === null ? null : read === mode);
  }

  async #setSimSlot(slot: SimSlotRef, check: WriteCheck): Promise<void> {
    const number = zteSlotNumber(slot);
    if (number === null) throw new CpeControlValidationError("This router has a card slot and two built-in cards: no such SIM slot");
    await this.#write(check, "SET_SIM_SLOT", [["sim_slot", number], ["notCallback", "true"]], this.#valuesOf("sim_slot"));
    const after = await getCmd(this.#http, ["sim_slot"], true, this.#at).catch(() => null);
    const read = after === null ? null : textOf(after["sim_slot"]);
    settleCheck(check, read === null ? null : read === number);
  }

  /**
   * The dial mode travels with the roaming switch in one form, so it is read first and sent back as it
   * is. The switch is `roam_setting_option`, on the MC888 Pro's page `dial_roam_setting_option`: the
   * name the router has a value for goes first.
   */
  async #setRoaming(enabled: boolean, check: WriteCheck): Promise<void> {
    this.#guard();
    type RoamRead = { dial: string | null; roaming: boolean | null };
    const read = async (): Promise<RoamRead> => {
      const raw = await getCmd(this.#http, ["ConnectionMode"], false, this.#at);
      return { dial: textOf(raw["connectionMode"]), roaming: onOffOf(raw["autoConnectWhenRoaming"]) };
    };
    const before = await read();
    const { dial, roaming } = before;
    if (dial === null || !/^[a-z_]{1,24}$/.test(dial)) throw new CpeControlValidationError("The router's dial mode could not be read, and the roaming switch is written together with it: nothing was sent");
    const names = { plain: "roam_setting_option", dial: "dial_roam_setting_option" } as const;
    type RoamForm = keyof typeof names;
    const send = (name: RoamForm, on: boolean): Promise<boolean> =>
      this.#write(check, "SET_CONNECTION_MODE", [["ConnectionMode", dial], [names[name], on ? "on" : "off"]], async () => {
        const now = await read();
        return now.roaming === null ? null : JSON.stringify(now);
      });
    let order: RoamForm[] = ["plain"];
    if (this.#at.variant === "goform" && roaming !== null) {
      const own = await getCmd(this.#http, Object.values(names), true, this.#at).catch(() => ({}) as Record<string, unknown>);
      order = textOf(own[names.plain]) === null && textOf(own[names.dial]) !== null ? ["dial", "plain"] : ["plain", "dial"];
    }
    await this.#inForms<RoamRead, RoamForm>(check, "roaming", {
      forms: order.map((name) => ({ name, goformId: "SET_CONNECTION_MODE", send: () => send(name, enabled), took: (state) => state.roaming === enabled })),
      read,
      unchanged: (state) => state.dial === dial && state.roaming === roaming,
      silent: (state) => state.roaming === null,
      restore: roaming === null ? null : (name) => send(name, roaming),
    });
    const after = await read().catch(() => null);
    settleCheck(check, after === null || after.roaming === null ? null : after.roaming === enabled);
  }

  /**
   * ZTE's page changes the operator and the access point only with the data connection down: it
   * disconnects first and connects again afterwards. The same here: a connection that is up is taken
   * down with `DISCONNECT_NETWORK`, and `CONNECT_NETWORK` is sent once at the end whatever happened in
   * between: a disconnect the router refused, a change that failed, or the session cut short (the
   * connect is owed from before the disconnect goes out, so the session's end sends it then). A
   * connection that was down stays down.
   */
  async #whileDisconnected<T>(check: WriteCheck, wait: DriverWait, run: () => Promise<T>): Promise<T> {
    this.#guard();
    const status = textOf((await getCmd(this.#http, ["ppp_status"], true, this.#at))["ppp_status"])?.toLowerCase() ?? "";
    if (status !== "ppp_connected" && status !== "ppp_connecting") return await run();
    const pppStatus = async (): Promise<boolean | null> => connectedOf((await getCmd(this.#http, ["ppp_status"], true, this.#at))["ppp_status"]);
    const connect = this.#http.owe(async () => {
      await this.#write(check, "CONNECT_NETWORK", [["notCallback", "true"]], this.#connectionRead);
    });
    let result: T;
    try {
      await this.#write(check, "DISCONNECT_NETWORK", [["notCallback", "true"]], this.#connectionRead);
      await awaitConnection(pppStatus, false, wait);
      askBeforeMore(check);
      result = await run();
    } catch (err: unknown) {
      await connect().catch(() => undefined);
      throw err;
    }
    await connect();
    return result;
  }

  /** `SCAN_NETWORK`, then `m_netselect_status` until it is no longer `manual_selecting`, then the list (`m_netselect_contents`). */
  async #scanOperators(check: WriteCheck, wait: DriverWait): Promise<OperatorChoice[]> {
    settleAccepted(check);
    return await this.#whileDisconnected(check, wait, async () => {
      await this.#post(check, "SCAN_NETWORK", []);
      const done = await awaitOperatorStep(
        async () => (await getCmd(this.#http, ["m_netselect_status"], false, this.#at))["m_netselect_status"],
        (status) => (status === "manual_selecting" ? null : true),
        wait
      );
      if (done === null) throw new CpeApiError("timeout", "The router was still searching for networks after two minutes");
      return zteScanRows((await getCmd(this.#http, ["m_netselect_contents"], false, this.#at))["m_netselect_contents"]).map((row) => row.choice);
    });
  }

  /**
   * Back to automatic is the page's own way: `SET_BEARER_PREFERENCE` with the mode the router has. One
   * operator is `SET_NETWORK` with the row of the router's last search (the form sends that row's two
   * technology numbers back), then `m_netselect_result` until the router says how it went.
   */
  async #selectOperator(selection: OperatorSelection, check: WriteCheck, wait: DriverWait): Promise<void> {
    this.#guard();
    const state = await getCmd(this.#http, ["net_select", "m_netselect_contents"], true, this.#at);
    if (selection.mode === "auto") {
      const mode = textOf(state["net_select"]);
      if (mode === null || !/^[A-Za-z0-9_]{1,32}$/.test(mode)) throw new CpeControlValidationError("The router's network mode could not be read, and automatic selection is written together with it: nothing was sent");
      await this.#whileDisconnected(check, wait, async () => {
        await this.#write(check, "SET_BEARER_PREFERENCE", [["BearerPreference", mode]], this.#valuesOf("net_select_mode", "m_netselect_save"));
      });
      const after = await getCmd(this.#http, ["net_select_mode", "m_netselect_save"], true, this.#at).catch(() => null);
      const kept = after === null ? null : (textOf(after["net_select_mode"]) ?? textOf(after["m_netselect_save"]));
      settleCheck(check, after === null || kept === null ? null : textOf(after["net_select_mode"]) !== "manual_select" && textOf(after["m_netselect_save"]) !== "manual_select");
      return;
    }
    const rows = zteScanRows(state["m_netselect_contents"]).filter((row) => row.choice.plmn === selection.plmn);
    const row = rows.find((found) => selection.rat === null || found.choice.rat === selection.rat);
    if (!row) throw new CpeControlValidationError("This router registers on an operator from its last search, and that search does not list this one: search for networks first");
    // The page's form takes these three technologies and no other
    if (row.act !== "0" && row.act !== "2" && row.act !== "7") throw new CpeControlValidationError("This router's page registers by hand on 2G, 3G and 4G networks only");
    const took = await this.#whileDisconnected(check, wait, async () => {
      const fields: Form = [["NetworkNumber", row.choice.plmn], ["Rat", row.act], ["nSubrat", row.subrat]];
      await this.#write(check, "SET_NETWORK", fields, this.#valuesOf("m_netselect_result", "net_select_mode", "m_netselect_save"));
      return await awaitOperatorStep(
        async () => (await getCmd(this.#http, ["m_netselect_result"], false, this.#at))["m_netselect_result"],
        (result) => (result === "manual_success" ? true : result === "manual_fail" ? false : null),
        wait
      );
    });
    // A registration the router gave up on is a write that did not take: recorded as such, and watched like one
    settleCheck(check, took);
  }

  /** The access point as the router keeps it, by what stays readable while the connection is down. */
  async #apnRead(): Promise<ApnRead> {
    const raw = { ...(await getCmd(this.#http, ZTE_APN_PROFILE_KEYS, true, this.#at)), ...(await this.#eitherName([["Current_index", "apn_Current_index"]])), ...(await getCmd(this.#http, ["apn_mode"], true, this.#at)) };
    const own = ZTE_APN_PROFILE_KEYS.map((key) => (longTextOf(raw[key], 1024) ?? "").split("($)")).find(([name]) => name?.trim() === FENGSUI_APN_PROFILE);
    const saved = own?.[1]?.trim() || null;
    const profiles = zteApnProfiles(raw);
    const mode = textOf(raw["apn_mode"])?.toLowerCase() ?? null;
    const index = textOf(raw["Current_index"]);
    const ownInUse = mode === "manual" && index !== null && profiles.some((profile) => profile.name === FENGSUI_APN_PROFILE && String(profile.index) === index);
    return { mode, index, profiles, saved, ownInUse };
  }

  /**
   * One change of the access point, with the connection down: the forms in turn, each read back, and
   * the earlier access point made the default again when none took. The one reconnect follows from
   * `#whileDisconnected` whatever happened here.
   */
  async #apnForms(check: WriteCheck, kind: "apn-auto" | "apn-manual", wait: DriverWait, before: ApnRead, forms: ReadonlyArray<{ name: ApnForm; posts: ReadonlyArray<Form> }>, took: (state: ApnRead) => boolean): Promise<void> {
    const probe = async (): Promise<string | null> => {
      const now = await this.#apnRead();
      return now.mode === null ? null : JSON.stringify(now);
    };
    const send = async (posts: ReadonlyArray<Form>): Promise<void> => {
      for (const fields of posts) await this.#write(check, "APN_PROC_EX", fields, probe);
    };
    const earlier = before.profiles.find((profile) => String(profile.index) === before.index);
    const back = (name: ApnForm): Form | null => {
      if (before.mode === "auto") return [["apn_mode", "auto"]];
      return before.mode === "manual" && earlier?.pdpType != null ? apnForm(name === "prefixed" ? "prefixed" : "plain", apnDefault("manual", earlier.pdpType, String(earlier.index))) : null;
    };
    await this.#whileDisconnected(check, wait, async () => {
      await this.#inForms<ApnRead, ApnForm>(check, kind, {
        forms: forms.map(({ name, posts }) => ({ name, goformId: "APN_PROC_EX", send: () => send(posts), took })),
        read: () => this.#apnRead(),
        // FengSui's own profile being written is no change of the access point in use, unless it is the one in use
        unchanged: (state) => state.mode === before.mode && state.index === before.index && (!before.ownInUse || state.saved === before.saved),
        silent: (state) => state.mode === null || (state.profiles.length === 0 && before.profiles.length > 0),
        // The profile in use written over is not brought back by making it the default: its credentials were never read
        restore: back("plain") === null || (before.ownInUse && kind === "apn-manual") ? null : (name) => send([back(name) ?? []]),
        pause: () => wait.sleep(FORM_READ_PAUSE_MS),
      });
    });
  }

  /**
   * `APN_PROC_EX`. Automatic is the bare mode, then the whole form where the router did not follow it.
   * An access point set by hand is the page's two requests: `save` (into FengSui's own profile, added
   * after the router's profiles the first time and overwritten from then on), then `set_default`. No
   * other profile is changed. Each goes out with the usual field names, then with the MC888 Pro's.
   */
  async #setApn(choice: ApnChoice, check: WriteCheck, wait: DriverWait): Promise<void> {
    this.#guard();
    const prefixes: ReadonlyArray<"plain" | "prefixed"> = this.#at.variant === "goform" ? ["plain", "prefixed"] : ["plain"];
    if (choice.mode === "auto") {
      const before = await this.#apnRead();
      const current = before.profiles.find((profile) => String(profile.index) === before.index);
      const whole = current?.pdpType == null || this.#at.variant !== "goform" ? [] : prefixes.map((name) => ({ name, posts: [apnForm(name, apnDefault("auto", current.pdpType ?? "", String(current.index)))] }));
      await this.#apnForms(check, "apn-auto", wait, before, [{ name: "bare", posts: [[["apn_mode", "auto"]]] }, ...whole], (state) => state.mode === "auto");
      const after = await getCmd(this.#http, ["apn_mode"], true, this.#at).catch(() => null);
      const mode = after === null ? null : textOf(after["apn_mode"]);
      settleCheck(check, mode === null ? null : mode.toLowerCase() === "auto");
      return;
    }
    const room = countValue((await getCmd(this.#http, ["apn_num_preset"], true, this.#at))["apn_num_preset"], 20) || 10;
    const before = await this.#apnRead();
    const { profiles } = before;
    // A list that reads empty is not known to be empty: its first place is the profile the router came with
    if (profiles.length === 0) throw new CpeControlValidationError("The router's list of access points could not be read: nothing was sent");
    const own = profiles.find((profile) => profile.name === FENGSUI_APN_PROFILE);
    if (!own && profiles.length >= room) throw new CpeControlValidationError("The router's list of access points is full: delete one on the router's own page first");
    const index = String(own ? own.index : profiles.length);
    const pdp = ztePdpName(choice.ipType);
    const save: Form = [["apn_action", "save"], ["apn_mode", "manual"], ["profile_name", FENGSUI_APN_PROFILE], ["wan_dial", "*99#"], ["pdp_type", pdp], ["pdp_select", "auto"], ["index", index], ...zteApnFields(choice)];
    await this.#apnForms(
      check,
      "apn-manual",
      wait,
      before,
      prefixes.map((name) => ({ name, posts: [apnForm(name, save), apnForm(name, apnDefault("manual", pdp, index))] })),
      (state) => {
        // The name in use may stay empty until the connection is back: the saved profile is what tells now
        const kept = state.profiles.some((profile) => profile.name === FENGSUI_APN_PROFILE);
        return state.mode === "manual" && (state.index === null || state.index === index) && kept && (choice.ipType === "ipv6" || state.saved === choice.apn);
      }
    );
    const after = await this.#eitherName([["apn_mode", "apn_mode"], ...APN_PREFIXED.filter(([key]) => ["wan_apn", "ipv6_wan_apn", "Current_index"].includes(key))]).catch(() => null);
    const mode = after === null ? null : textOf(after["apn_mode"]);
    const name = after === null ? null : textOf(after[choice.ipType === "ipv6" ? "ipv6_wan_apn" : "wan_apn"]);
    const current = after === null ? null : textOf(after["Current_index"]);
    settleCheck(check, mode === null || name === null ? null : mode.toLowerCase() === "manual" && name === choice.apn && (current === null || current === index));
  }

  /** Back to automatic, or to the profile that was the default before (made the default again; its contents were never touched). */
  async #restoreApn(restore: ApnRestore, check: WriteCheck, wait: DriverWait): Promise<void> {
    if (restore.mode === "auto") return await this.#setApn({ mode: "auto" }, check, wait);
    if (restore.mode !== "profile") throw new CpeControlValidationError("This router keeps its access points as profiles: there is no such one to go back to");
    this.#guard();
    const before = await this.#apnRead();
    const profile = before.profiles.find((found) => String(found.index) === restore.id);
    if (!profile || profile.pdpType === null || profile.name === FENGSUI_APN_PROFILE) throw new CpeControlValidationError("The access point profile that was in use is no longer on the router: nothing was sent");
    const fields = apnDefault("manual", profile.pdpType, restore.id);
    const names: ReadonlyArray<"plain" | "prefixed"> = this.#at.variant === "goform" ? ["plain", "prefixed"] : ["plain"];
    await this.#apnForms(check, "apn-manual", wait, before, names.map((name) => ({ name, posts: [apnForm(name, fields)] })), (state) => state.mode === "manual" && state.index === restore.id);
    const after = await this.#eitherName([["apn_mode", "apn_mode"], ["Current_index", "apn_Current_index"]]).catch(() => null);
    const current = after === null ? null : textOf(after["Current_index"]);
    settleCheck(check, current === null ? null : current === restore.id && textOf(after?.["apn_mode"])?.toLowerCase() === "manual");
  }

  /**
   * One PIN write, sent once. `success` is the card taking it; anything else is the card refusing it:
   * an outcome, not an error, and nothing follows it. `settled` judges the SIM's state read afterwards.
   */
  async #pinWrite(check: WriteCheck, goformId: string, fields: Form, settled: (state: SimState | null, status: Record<string, unknown>) => boolean | null): Promise<SimPinOutcome> {
    const took = accepted(await this.#send(check, goformId, fields));
    const after = await getCmd(this.#http, ["modem_main_state", "pin_status", "pinnumber"], true, this.#at).catch(() => null);
    const attemptsLeft = after === null ? null : countValue(after["pinnumber"], 10);
    if (took) settleCheck(check, after === null ? null : settled(simStateOf(after["modem_main_state"]), after));
    else settleNothingToRead(check);
    return { accepted: took, attemptsLeft };
  }

  async #setPinLock(enabled: boolean, pin: string, check: WriteCheck): Promise<SimPinOutcome> {
    return await this.#pinWrite(check, enabled ? "ENABLE_PIN" : "DISABLE_PIN", [["OldPinNumber", pin]], (_state, status) => {
      const on = switchOf(status["pin_status"]);
      return on === null ? null : on === enabled;
    });
  }

  async #limitRead(): Promise<LimitRead> {
    const names = Object.entries(LIMIT_FIELDS) as Array<[LimitField, readonly [string, string]]>;
    const usual = await getCmd(this.#http, names.map(([, [name]]) => name), true, this.#at);
    const goform = this.#at.variant === "goform";
    const flux: Record<string, unknown> = goform ? await getCmd(this.#http, [...names.map(([, [, name]]) => name), LIMIT_DISCONNECT], true, this.#at).catch(() => ({})) : {};
    // A field goes by the name that has a value; one without any by the switch's spelling
    const prefixed = textOf(usual[LIMIT_FIELDS.switch[0]]) === null && textOf(flux[LIMIT_FIELDS.switch[1]]) !== null;
    const fields = Object.fromEntries(
      names.map(([field, [name, other]]) => {
        const value = textOf(usual[name]);
        const second = textOf(flux[other]);
        return [field, value === null && (second !== null || prefixed) ? { name: other, value: second } : { name, value }];
      })
    ) as LimitRead["fields"];
    const on = fields.switch.value;
    const plan = zteDataPlan((key) => {
      const field = names.find(([, [name]]) => name === key)?.[0];
      return field === undefined ? null : fields[field].value;
    });
    return { fields, disconnect: textOf(flux[LIMIT_DISCONNECT]), plan: { enabled: on === null ? null : on === "1", bytes: plan ? Number(plan.limitBytes) : null } };
  }

  /**
   * The limit by traffic (`data_volume_limit_unit=data`): the size in megabytes, and the share at which
   * the router warns. `whole` is the page's six fields, which the MC7010 takes all together or not at
   * all: the monthly reset goes back as it reads. `short` is the fields that change alone, the only form
   * where the router does not report the six.
   */
  async #setDataLimit(limit: DataLimitSetting, check: WriteCheck): Promise<void> {
    type LimitForm = "whole" | "short";
    const before = await this.#limitRead().catch(() => null);
    const nameOf = (field: LimitField): string => before?.fields[field].name ?? LIMIT_FIELDS[field][0];
    const valueOf = (field: LimitField): string | null => before?.fields[field].value ?? null;
    const wanted: Partial<Record<LimitField, string>> = { switch: limit.enabled ? "1" : "0" };
    if (limit.enabled) {
      if (limit.bytes === null) throw new CpeControlValidationError("Turning the data limit on needs its size");
      // The form takes the warning share with the size: the one the router has is kept
      const percent = limit.alertPercent ?? percentValue(valueOf("percent"));
      if (percent === null || percent < 1) throw new CpeControlValidationError("The router has no warning share set for its data limit: give alertPercent as well");
      Object.assign(wanted, { unit: "data", size: zteLimitSize(limit.bytes), percent: String(percent) });
    }
    const formOf = (name: LimitForm, values: Partial<Record<LimitField, string>>): Form | null => {
      if (name === "short") return (Object.entries(values) as Array<[LimitField, string]>).map(([field, value]) => [nameOf(field), value]);
      const form: Form = [];
      for (const field of Object.keys(LIMIT_FIELDS) as LimitField[]) {
        const value = values[field] ?? valueOf(field);
        if (value === null || !/^[A-Za-z0-9_]{1,24}$/.test(value)) return null;
        form.push([nameOf(field), value]);
      }
      return before?.disconnect == null || !/^[A-Za-z0-9_]{1,24}$/.test(before.disconnect) ? form : [...form, [LIMIT_DISCONNECT, before.disconnect]];
    };
    // Only a share that was asked for and reads otherwise is one that did not take
    const sameShare = (state: LimitRead): boolean => {
      const share = percentValue(state.fields.percent.value);
      return !limit.enabled || limit.alertPercent === null || share === null || share === limit.alertPercent;
    };
    const keyOf = (state: LimitRead): string => JSON.stringify([state.fields, state.disconnect]);
    const send = async (fields: Form): Promise<void> => {
      await this.#write(check, "DATA_LIMIT_SETTING", fields, async () => {
        const now = await this.#limitRead();
        return now.plan.enabled === null ? null : keyOf(now);
      });
    };
    const forms = (["whole", "short"] as const).flatMap((name) => {
      const fields = this.#at.variant === "reqproc" && name === "whole" ? null : formOf(name, wanted);
      return fields === null ? [] : [{ name, goformId: "DATA_LIMIT_SETTING", send: () => send(fields), took: (state: LimitRead) => sameDataLimit(limit, state.plan) === true && sameShare(state) }];
    });
    const earlier: Partial<Record<LimitField, string>> = {};
    for (const field of ["switch", "unit", "size", "percent"] as const) {
      const value = valueOf(field);
      if (value !== null && /^[A-Za-z0-9_]{1,24}$/.test(value)) earlier[field] = value;
    }
    await this.#inForms<LimitRead, LimitForm>(check, "data-limit", {
      forms,
      read: () => this.#limitRead(),
      unchanged: (state) => before !== null && keyOf(state) === keyOf(before),
      silent: (state) => sameDataLimit(limit, state.plan) === null,
      restore: earlier.switch === undefined ? null : (name) => send(formOf(name, earlier) ?? formOf("short", earlier) ?? []),
    });
    const after = await this.#limitRead().catch(() => null);
    settleCheck(check, after && !sameShare(after) ? false : sameDataLimit(limit, after?.plan ?? null));
  }

  /**
   * USSD as the router's page does it: `USSD_PROCESS` with `ussd_send` (or `ussd_reply` inside a
   * session), then `ussd_write_flag` until the answer is there, then `ussd_data_info`. A code the
   * network leaves unanswered is cancelled, so no session stays open on the router.
   */
  async #ussd(request: UssdRequest, check: WriteCheck, wait: DriverWait): Promise<UssdAnswer> {
    const flag = async (): Promise<unknown> => (await getCmd(this.#http, ["ussd_write_flag"], false, this.#at))["ussd_write_flag"];
    const cancel = async (): Promise<void> => {
      await this.#post(check, "USSD_PROCESS", [["USSD_operator", "ussd_cancel"]]);
    };
    settleNothingToRead(check);
    if (request.kind === "cancel") {
      await cancel();
      await awaitZteUssd(flag, wait).catch(() => null);
      return emptyUssd("cancelled");
    }
    await this.#post(check, "USSD_PROCESS", [
      ["USSD_operator", request.kind === "send" ? "ussd_send" : "ussd_reply"],
      [request.kind === "send" ? "USSD_send_number" : "USSD_reply_number", request.code],
      ["notCallback", "true"],
    ]);
    const state = await awaitZteUssd(flag, wait);
    if (state !== "answered") {
      if (state === "no_answer") await cancel().catch(() => undefined);
      return emptyUssd(state);
    }
    const info = await getCmd(this.#http, ["ussd_data_info"], false, this.#at);
    // `ussd_action` 1: the network asks for a reply and keeps the session open
    return { state: "answered", text: zteUssdText(info["ussd_data"]), awaitsReply: textOf(info["ussd_action"]) === "1" };
  }

  readonly sms: DriverSms = {
    keepsSent: true,
    list: () => this.#smsList(),
    counters: () => this.#smsCounters(),
    send: (phone, content, check, options) => this.#smsSend(phone, content, check, options),
    markRead: (indices, check) => this.#smsMarkRead(indices, check),
    delete: (indices, check) => this.#smsDelete(indices, check),
  };

  async #smsList(): Promise<SmsWireMessage[]> {
    this.#guard();
    const seen = new Map<number, SmsWireMessage>();
    for (let page = 0; page < SMS_MAX_PAGES; page++) {
      const answer = await getCmdWith(
        this.#http,
        "sms_data_total",
        [
          ["page", String(page)],
          ["data_per_page", String(SMS_PAGE_SIZE)],
          ["mem_store", "1"],
          ["tags", "10"],
          ["order_by", "order by id desc"],
        ],
        this.#at
      );
      if (!Array.isArray(answer["messages"])) throw new SectionUnavailableError("SMS", null);
      const rows = answer["messages"];
      const before = seen.size;
      for (const message of parseZteSmsRows(rows)) seen.set(message.index, message);
      // An empty page, or one that brought nothing new (a firmware that ignores `page`), is the last; a
      // short one is not, since a firmware may hand back fewer than a page asks for
      if (rows.length === 0 || seen.size === before) break;
    }
    return [...seen.values()];
  }

  /**
   * The store's own counts and the router's unread count. Always these two reads, also after a
   * listing: counts taken two ways would differ on a firmware whose unread count lags, and every
   * difference would start another sync.
   */
  async #smsCounters(): Promise<SmsCounters> {
    this.#guard();
    const capacity = await getCmd(this.#http, ["sms_capacity_info"], false, this.#at);
    const unread = await getCmd(this.#http, ["sms_unread_num"], true, this.#at).catch((): Record<string, unknown> => ({}));
    const counters = zteSmsCounters(capacity, unread["sms_unread_num"]);
    if (!counters) throw new SectionUnavailableError("SMS", null);
    return counters;
  }

  async #smsStatus(slot: number): Promise<Record<string, unknown>> {
    return await getCmdWith(this.#http, "sms_cmd_status_info", [["sms_cmd", String(slot)]], this.#at);
  }

  /** `SEND_SMS`, then the send slot until the router says the message went out or did not. */
  async #smsSend(phone: string, content: string, check: WriteCheck, options: DriverSmsSendOptions): Promise<DriverSmsSendOutcome> {
    await this.#post(check, "SEND_SMS", [
      ["notCallback", "true"],
      ["Number", phone],
      ["sms_time", zteSmsTime(new Date())],
      ["MessageBody", ucs2Hex(content)],
      ["ID", "-1"],
      ["encode_type", detectSmsTextMode(content).encoding === "7BIT" ? "GSM7_default" : "UNICODE"],
    ]);
    options.onAccepted();
    const status = await awaitZteCommand(() => this.#smsStatus(ZTE_SMS_CMD_SEND), { timeoutMs: options.statusTimeoutMs, sleep: options.sleep });
    return { state: status === "done" ? "sent" : status === "failed" ? "failed" : "unconfirmed", code: null };
  }

  async #smsMarkRead(indices: ReadonlyArray<number>, check: WriteCheck): Promise<void> {
    const ids = storedIndices(indices);
    for (let i = 0; i < ids.length; i += SMS_ID_BATCH) {
      askBeforeMore(check);
      await this.#post(check, "SET_MSG_READ", [
        ["msg_id", zteIdList(ids.slice(i, i + SMS_ID_BATCH))],
        ["tag", "0"],
      ]);
    }
    settleSmsListing(check, await this.#smsList().catch(() => null), ids, "read");
  }

  async #smsDelete(indices: ReadonlyArray<number>, check: WriteCheck): Promise<void> {
    const ids = storedIndices(indices);
    for (let i = 0; i < ids.length; i += SMS_ID_BATCH) {
      askBeforeMore(check);
      await this.#post(check, "DELETE_SMS", [
        ["msg_id", zteIdList(ids.slice(i, i + SMS_ID_BATCH))],
        ["notCallback", "true"],
      ]);
      const status = await awaitZteCommand(() => this.#smsStatus(ZTE_SMS_CMD_DELETE), { timeoutMs: SMS_DELETE_SETTLE_MS, intervalMs: SMS_DELETE_POLL_MS, sleep: (ms) => this.#http.sleep(ms) });
      if (status === "failed") throw new CpeApiError("failed", "DELETE_SMS did not delete");
    }
    settleSmsListing(check, await this.#smsList().catch(() => null), ids, "gone");
  }

  async reboot(check: WriteCheck): Promise<void> {
    await this.#post(check, "REBOOT_DEVICE", []);
    settleRestart(check);
    // The router goes down now: nothing else is sent in this session (the logout would only time out)
    this.#open = false;
  }

  async logout(): Promise<void> {
    if (!this.#open) return;
    try {
      await this.#post(null, "LOGOUT", []);
    } finally {
      this.#open = false;
    }
  }
}

/** A write the router took: `success`, or `0` on the forms that answer a number. */
function accepted(result: unknown): boolean {
  const text = textOf(result);
  return text === "success" || text === "0";
}

function lockOf(status: Record<string, unknown>): { waitSec: number | null } | null {
  const wait = intOf(status["login_lock_time"]);
  const left = intOf(status["psw_fail_num_str"]);
  if ((wait !== null && wait > 0) || left === 0) return { waitSec: wait !== null && wait > 0 ? wait : null };
  return null;
}

function versionOf(versions: Record<string, unknown>): ZteVersion {
  return {
    modelName: textOf(versions["model_name"]) ?? "",
    hardwareVersion: textOf(versions["hardware_version"]) ?? "",
    waInnerVersion: textOf(versions["wa_inner_version"]) ?? "",
    crVersion: textOf(versions["cr_version"]) ?? "",
  };
}

/**
 * Which spelling the router answers, with its versions: the goform pages first (their request is
 * the one this driver always sent), then `reqproc`, which names its firmware in `cr_version` alone
 * on some builds. `null`: neither names a firmware, so this is not such a router.
 */
async function zteEndpoints(http: LanHttp): Promise<{ at: ZteEndpoints; version: ZteVersion } | null> {
  const goform = await getCmd(http, VERSION_KEYS).then(versionOf, () => null);
  if (goform && (goform.waInnerVersion !== "" || goform.hardwareVersion !== "")) return { at: GOFORM, version: goform };
  const reqproc = await getCmd(http, VERSION_KEYS, true, REQPROC).then(versionOf, () => null);
  if (reqproc && (reqproc.waInnerVersion !== "" || reqproc.hardwareVersion !== "" || reqproc.crVersion !== "")) return { at: REQPROC, version: reqproc };
  return null;
}

/** The `reqproc` firmware's write token (`cmd=get_token`), sent raw as `CSRFToken`; empty before a login. */
async function zteCsrfToken(http: LanHttp): Promise<string> {
  const answer = await getCmd(http, ["get_token"], false, REQPROC);
  return textOf(answer["token"]) ?? textOf(answer["get_token"]) ?? "";
}

/** The `password` field of the `reqproc` login: the lowercase SHA-256 of nonce + password, that text as Base64. */
export function zteReqprocPassword(randomLogin: string, password: string): string {
  return Buffer.from(sha256Hex(`${randomLogin}${password}`), "utf8").toString("base64");
}

/**
 * What a refused login was, from the router's own count of attempts left and of the lock (read without
 * a password). `2` is a duplicate user in ZTE's own page code and a locked login in both notes
 * libraries: with attempts left and no lock on the router it is someone signed in elsewhere (FengSui
 * yields), otherwise a lock (the breaker latches).
 */
async function zteLoginRefusal(http: LanHttp, at: ZteEndpoints, result: string | null, raw: unknown): Promise<never> {
  const status = await getCmd(http, LOCK_STATUS_KEYS, true, at).catch(() => ({}) as Record<string, unknown>);
  const lock = lockOf(status);
  const left = intOf(status["psw_fail_num_str"]);
  if (result === "2" && lock === null && left !== null && left > 0) throw signedInElsewhere("another administrator is signed in");
  if (result === "2" || lock) throw loginLocked("the router has locked its login", lock?.waitSec ?? null);
  if (result === "1" || result === "3") throw wrongPassword("the router refused the password", intOf(status["psw_fail_num_str"]));
  throw loginUnplaced(`login answered ${answerCode(raw)}`);
}

/**
 * Login result `4`. ZTE's own page counts it as a success: "the user is already logged in at the
 * device" (`2` is another user). FengSui signs out after every session, so a session at its address is
 * one it did not open: a person's browser on the same machine, or its own that a crash left behind.
 * It steps aside, and neither works in that session nor signs it out (which would sign that person
 * out); one of its own ends when the router times it out.
 */
function alreadySignedIn(): CpeApiError {
  return signedInElsewhere("the router says this address is already signed in, with a session FengSui did not open");
}

export const zteGoformProtocol: DriverProtocol = {
  family: FAMILY,

  forgetConnection(): void {
    pageDigest = developerRefusal = null;
  },

  async detect(http: LanHttp): Promise<boolean> {
    return (await zteEndpoints(http)) !== null;
  },

  async precheck(http: LanHttp): Promise<DriverPrecheck | null> {
    // The goform pages first, as always; a router without them is asked the `reqproc` way
    const status = await getCmd(http, LOCK_STATUS_KEYS).catch(() => getCmd(http, LOCK_STATUS_KEYS, true, REQPROC));
    return { occupied: false, locked: lockOf(status) };
  },

  async login(http: LanHttp, credentials: DriverCredentials): Promise<DriverSessionHandle> {
    const found = await zteEndpoints(http);
    if (!found) throw new DriverLoginMethodError("not a ZTE goform router: no firmware version");
    const { at, version } = found;
    if (at.variant === "reqproc") {
      const nonce = textOf((await getCmd(http, ["get_random_login"], false, at))["random_login"]);
      if (nonce === null) throw new DriverLoginMethodError("the router handed out no login nonce");
      const answer = await setCmd(
        http,
        [
          ["isTest", "false"],
          ["goformId", "LOGIN"],
          ["username", Buffer.from(credentials.username || "admin", "utf8").toString("base64")],
          ["password", zteReqprocPassword(nonce, credentials.password)],
          ["CSRFToken", await zteCsrfToken(http)],
        ],
        at
      );
      const result = textOf(answer["result"]);
      if (result === "0") return new ZteGoformSession(http, version, "csrf", credentials.password, null, at, "sha256");
      if (result === "4") throw alreadySignedIn();
      return await zteLoginRefusal(http, at, result, answer["result"]);
    }
    // Before the nonce, so nothing comes between it and the password
    const pageDigestRead = await ztePageDigest(http, version);
    const ld = textOf((await getCmd(http, ["LD"], false))["LD"]);
    let configJs: string | null = null;
    if (ld === null) {
      const res = await http.request({ method: "GET", path: "/js/config/config.js", referer: "/" });
      configJs = res.status === 200 ? res.text : null;
    }
    const method = zteLoginMethodOf(ld, configJs);
    if (method === null) throw new DriverLoginMethodError(ld !== null ? "a login nonce FengSui does not know" : "no login nonce and no page configuration");
    const refused = zteMethodRefusal(method, credentials);
    if (refused !== null) throw new DriverLoginMethodError(refused);
    const answer = await setCmd(http, [
      ["isTest", "false"],
      ["goformId", "LOGIN"],
      ["password", zteLoginPassword(method, credentials.password)],
    ]);
    const result = textOf(answer["result"]);
    // A page that does not show its digest: SHA-256 after a nonce login, MD5 after the older ones
    const digest = pageDigestRead ?? (method.kind === "sha256-ld" ? "sha256" : "md5");
    if (result === "0") return new ZteGoformSession(http, version, digest, credentials.password, configJs, GOFORM, zteLoginScheme(method), pageDigestRead !== null);
    if (result === "4") throw alreadySignedIn();
    return await zteLoginRefusal(http, at, result, answer["result"]);
  },
};
