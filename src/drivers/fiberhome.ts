import crypto from "node:crypto";
import { CpeControlValidationError } from "../control-error.ts";
import { CpeAnswerFormatError, CpeApiError, CpeTransportError } from "../session-errors.ts";
import type { NetworkMode } from "../cellular.ts";
import { SectionUnavailableError } from "../cpe-domain.ts";
import { type WriteCheck, settleCheck } from "../device-access.ts";
import type { TemperatureSensor } from "../router-status.ts";
import type { SmsWireMessage } from "../sms/types.ts";
import { ALL_LTE_BANDS, bandsToList, checkCellLock, checkLockBands, listToBands } from "./bands.ts";
import { neighbourOf, ratOf, ratOfChannel } from "./cells.ts";
import type { DriverCredentials, DriverPrecheck, DriverProtocol } from "./client.ts";
import { DriverLoginMethodError, DriverSessionClosedError, loginLocked, loginUnplaced, signedInElsewhere, wrongPassword } from "./login.ts";
import { acceptedLockStep, awaitConnection, noteSent, sameBands, settleBandLock, settleCellLock, settleCellLocks, settleDataSwitch, settleRestart, settleUnlock } from "./readback.ts";
import { countListed, dateOfParts, settleSmsListing, storedIndices, wireMessage } from "./sms.ts";
import { cellHasData } from "./snapshot.ts";
import { type CellLockState, type DriverCarrier, type DriverCell, type DriverNeighbour, type DriverNetworkMode, type DriverRat, emptyCell } from "../protocols/readings.ts";
import { type LanHttp, jsonAnswer, parseJsonText } from "../protocols/transport.ts";
import { type FormReadBack, type FormsResult, formsInOrder, sendInForms, tookForm } from "./write-forms.ts";
import type { DriverRestore, DriverBandLockTarget, DriverCellLockTarget, DriverCellular, DriverDataLink, DriverIdentity, DriverLockState, DriverSessionHandle, DriverSms, DriverSmsSendOptions, DriverSmsSendOutcome, DriverTelemetry } from "./types.ts";
import {
  arfcnOf,
  bandOf,
  channelBandwidthOf,
  counterOf,
  fieldOf,
  identityOf,
  intOf,
  isPlainObject,
  labelOf,
  mhzOf,
  nonNegativeOf,
  numberOf,
  operatorOfPlmn,
  pciOf,
  plmnCodeOf,
  rsrpOf,
  rsrqOf,
  rssiOf,
  sinrOf,
  smallIntOf,
  temperatureOf,
  textOf,
  txPowerOf,
} from "../protocols/values.ts";

/**
 * FiberHome routers (LG6121F, LG6151M and the FH5G family): JSON calls `{dataObj, ajaxmethod,
 * sessionid}` to `/api/tmp/FHTOOLAPIS`, each with a fresh `sessionid` from `FHNCAPIS` and the page
 * the router expects as `Referer` (`/login.html` for the login calls, `/main.html` for the others,
 * `/html/content.html` for GETs). `app_get_base_info` reads everything at once: the serving cell is
 * element 0 of the `*_NBR` lists, nearby cells the rest (under EN-DC the answer's own PCIs say which).
 * A band lock and a cell lock cannot both be on: a write that would leave both is refused. A cell lock
 * is kept in one of three places by firmware (`CELL_FORMS`): the LG6151M has the list; on another model
 * the places it answers for are read first, and the forms for them go out in turn.
 *
 * SMS is on the web page's own endpoint, `/api/tmp/FHAPIS`, whose requests and answers are AES-128-CBC
 * (the key is the first 16 characters of the request's `sessionid`, the IV fixed, hexadecimal on the
 * wire): `get_sms_data` lists conversations with their messages, `set_value_by_xmlnode` marks a
 * received message opened, `send_msg` sends, `sms_del_session` deletes a whole conversation. It is
 * asked in the session this driver's login opened; a router that wants its web login for it answers
 * nothing FengSui can read, and SMS then counts as not on that router (no second password goes out).
 *
 * The Pro series (LG6851F and its kin) answers under `/fh_api/` instead, with the web login only
 * (`/fh_api/sign/DO_WEB_LOGIN`) and its readings as TR-069 nodes (`get_value_by_xmlnode`). Its
 * `is_encrypt` says whether requests and answers are encrypted: then AES-128-CBC under a key worked
 * out from the session id and a five-character token, an IV of the bytes 111 to 126, a body of six
 * random characters before the hexadecimal, an answer with six characters before it. The token is
 * the one `is_encrypt` hands out under the series' fixed RSA key (`FIBERHOME_PRO_RSA_KEY`), else the
 * one on record (`FIBERHOME_PRO_TOKEN`); the key is tried on a login-free call before any password
 * goes out, and a firmware whose key neither opens gets no password at all. FengSui reads its signal,
 * temperature and traffic nodes, lists SMS, marks it read and sends it (`send_msg`), restarts it
 * (`do_cmd_web`), and writes the locks, the network mode, airplane mode, data roaming and mobile data by the nodes its own page writes (`PRO_SETTINGS`), read back by the same nodes. Its identification says
 * `variant: "pro"`, so the write gate goes by the Pro series' facts
 * (`ROUTER_FAMILY_FACTS.fiberhome.variants`) and offers nothing else; its session refuses the rest as
 * well, should it get there.
 */

const FAMILY = "fiberhome" as const;
const TOOL = "/api/tmp/FHTOOLAPIS";
const NC = "/api/tmp/FHNCAPIS";
const GET_REFERER = "/html/content.html";

const MODES: Readonly<Record<DriverNetworkMode, { networkMode: string; ENDC: string }>> = {
  auto: { networkMode: "3", ENDC: "3" },
  nr_sa: { networkMode: "2", ENDC: "1" },
  nr_nsa: { networkMode: "3", ENDC: "2" },
  lte: { networkMode: "0", ENDC: "1" },
};

const WEB = "/api/tmp/FHAPIS";
/** The IV the router's page uses for every message: the bytes 112 to 127. */
const WEB_IV = Buffer.from(Array.from({ length: 16 }, (_, i) => 112 + i));

function webKey(sessionid: string): Buffer {
  const key = Buffer.from(sessionid.slice(0, 16), "utf8");
  // A session id too short (or not plain text) for the page's key is no session of this page
  if (key.length !== 16) throw new CpeAnswerFormatError("the router's session id does not fit its page's encryption");
  return key;
}

/** A request body for `FHAPIS`: the JSON as AES-128-CBC under the session id's first 16 characters, in hexadecimal. */
export function fiberhomeEncrypt(plain: string, sessionid: string): string {
  const cipher = crypto.createCipheriv("aes-128-cbc", webKey(sessionid), WEB_IV);
  return Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]).toString("hex");
}

/** An answer of `FHAPIS`; `null` when it is not such a message under this session id. */
export function fiberhomeDecrypt(hex: string, sessionid: string): string | null {
  const clean = hex.trim();
  if (clean.length === 0 || clean.length % 32 !== 0 || !/^[0-9A-Fa-f]+$/.test(clean) || sessionid.length < 16) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-128-cbc", webKey(sessionid), WEB_IV);
    return Buffer.concat([decipher.update(Buffer.from(clean, "hex")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** Sent messages get handles of their own range: received and sent messages are numbered apart. */
const SMS_SENT_HANDLE_BASE = 1_000_000;

/** A conversation of `get_sms_data` with its messages. */
export interface FiberhomeConversation {
  phone: string;
  messages: SmsWireMessage[];
}

/**
 * `get_sms_data`: an object of conversations, each with `session_phone` and one object per message
 * (`msg_content`, `time`, `childnode` its number, `isOpened`, `rcvorsend`). A message's handle is its
 * number plus one (plus a million when sent), so none is zero and the two kinds stay apart.
 */
export function parseFiberhomeSms(answer: unknown): FiberhomeConversation[] {
  if (!isPlainObject(answer)) return [];
  const out: FiberhomeConversation[] = [];
  for (const conversation of Object.values(answer).slice(0, 500)) {
    if (!isPlainObject(conversation)) continue;
    const phone = typeof conversation["session_phone"] === "string" ? conversation["session_phone"] : "";
    const messages: SmsWireMessage[] = [];
    for (const message of Object.values(conversation).slice(0, 2000)) {
      if (!isPlainObject(message) || typeof message["msg_content"] !== "string") continue;
      const number = intOf(message["childnode"]);
      if (number === null || number < 0) continue;
      const outgoing = textOf(message["rcvorsend"]) === "send";
      messages.push(
        wireMessage({
          index: number + 1 + (outgoing ? SMS_SENT_HANDLE_BASE : 0),
          phone,
          content: message["msg_content"],
          date: dateOfParts((textOf(message["time"]) ?? "").split(/[-/.:\sT]+/)),
          unread: textOf(message["isOpened"]) === "0",
          outgoing,
        })
      );
    }
    if (messages.length > 0) out.push({ phone, messages });
  }
  return out;
}

/**
 * What a send may carry on this router. Its firmware hands the text to a command line between double
 * quotes, so the characters a shell acts on there are refused, and control characters with them. Any
 * other text goes out: `smsEncodingOf` names its encoding. The check is FengSui's: the router makes none.
 */
export function checkFiberhomeSmsText(content: string): void {
  if (content.length === 0 || /[\p{Cc}\p{Cs}]/u.test(content)) {
    throw new CpeControlValidationError("This router's SMS interface takes text on one line, without control characters: nothing was sent");
  }
  if (/[`$"\\]/.test(content)) {
    throw new CpeControlValidationError("This router passes an SMS to a command line, so FengSui does not send text with a backquote, a dollar sign, a double quote or a backslash to it: nothing was sent");
  }
}

/** The encoding `send_msg` names for a text: the text itself goes out as it is either way. */
function smsEncodingOf(content: string): "GSM_8BIT" | "GSM_UCS2" {
  return /^[\x20-\x7e]*$/.test(content) ? "GSM_8BIT" : "GSM_UCS2";
}

/** Whether a later listing has a sent message to this number with this text that `before` did not have. */
function newlySent(phone: string, content: string, before: ReadonlyArray<FiberhomeConversation>): (after: ReadonlyArray<FiberhomeConversation>) => boolean {
  const same = (m: SmsWireMessage): boolean => m.direction === "out" && m.phone === phone && m.content === content;
  const known = new Set(before.flatMap((c) => c.messages).filter(same).map((m) => m.index));
  return (after) => after.flatMap((c) => c.messages).some((m) => same(m) && !known.has(m.index));
}

/** A conversation's sender as the delete command may be handed it (the router puts it into a command line as well). */
const SAFE_SENDER = /^[0-9A-Za-z+_.-]{1,32}$/;

// --------------------------------------------------------------------------- the Pro series

const PRO_NC = "/fh_api/tmp/FHNCAPIS";
const PRO_WEB = "/fh_api/tmp/FHAPIS";
const PRO_LOGIN = "/fh_api/sign/DO_WEB_LOGIN";
const PRO_LOGOUT = "/fh_api/sign/DO_WEB_LOGOUT";
/** The Pro page's IV: the bytes 111 to 126 (`opqrstuvwxyz{|}~`). */
const PRO_IV = Buffer.from(Array.from({ length: 16 }, (_, i) => 111 + i));
/** The name the Pro series has among FiberHome's forms of its interface (`ROUTER_FAMILY_FACTS.fiberhome.variants`). */
export const FIBERHOME_PRO_VARIANT = "pro";
/**
 * The token the Pro key is worked out with, as one Pro router's page holds it once `is_encrypt` is read:
 * tried when the router's own token (`fiberhomeProToken`) does not open its answers.
 */
export const FIBERHOME_PRO_TOKEN = "JJ8Hs";
/** The key positions taken from the token; the others come from the session id. */
const PRO_TOKEN_POSITIONS: ReadonlySet<number> = new Set([5, 7, 10, 11, 13]);

/** A character of `text` by index, counting from the end for a negative one (as both sources do); refused past either end. */
function codeAt(text: string, index: number): number {
  const at = index < 0 ? text.length + index : index;
  const code = text.charCodeAt(at);
  if (at < 0 || at >= text.length || Number.isNaN(code)) throw new CpeAnswerFormatError("the session id is too short for this firmware's key");
  return code;
}

/**
 * The Pro page's AES-128 key: sixteen bytes, five of them the token's characters moved by the second
 * character of the session id (its code mod 3, minus 1), the others the session id's characters
 * taken backwards in steps of four, one down (or, past its start, forwards and one up).
 */
export function fiberhomeProKey(sessionid: string, token: string = FIBERHOME_PRO_TOKEN): Buffer {
  if (token.length < PRO_TOKEN_POSITIONS.size) throw new CpeAnswerFormatError("the firmware's token is too short");
  const offset = (codeAt(sessionid, 1) % 3) - 1;
  const key = Buffer.alloc(16);
  let next = 0;
  for (let i = 0; i < 16; i++) {
    let code: number;
    if (PRO_TOKEN_POSITIONS.has(i)) code = token.charCodeAt(next++) + offset;
    else if (sessionid.length > i * 4 + 2) code = codeAt(sessionid, sessionid.length - 2 - i * 4) - 1;
    else code = codeAt(sessionid, i * 4 - 31) + 1;
    key[i] = code & 0xff;
  }
  return key;
}

/** A Pro request body: six random characters, then the JSON as AES-128-CBC in hexadecimal. */
export function fiberhomeProEncrypt(plain: string, key: Buffer): string {
  const cipher = crypto.createCipheriv("aes-128-cbc", key, PRO_IV);
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const prefix = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join("");
  return `${prefix}${Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]).toString("hex")}`;
}

/**
 * A Pro answer: plain JSON as it is, else six characters, then hexadecimal AES-128-CBC under the
 * key. `null`: neither (the key does not open it, or it is not such an answer).
 */
export function fiberhomeProDecrypt(text: string, key: Buffer | null): string | null {
  const raw = text.trim().replace(/^"(.*)"$/s, "$1");
  if (raw.startsWith("{") || raw.startsWith("[")) return raw;
  const hex = raw.slice(6);
  if (key === null || hex.length === 0 || hex.length % 32 !== 0 || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-128-cbc", key, PRO_IV);
    return Buffer.concat([decipher.update(Buffer.from(hex, "hex")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * The key the Pro series' web page opens the token of `is_encrypt` with: one fixed key in the LG6851F
 * firmware, the same on every router of the series, so it protects nothing of the owner's (anyone who
 * opens the router's page has it). As published with xxtg666/FiberHome-LG6851F-SMS-Forward, there
 * under a PKCS #1 label; the body is PKCS #8, and labelled so here. `scripts/audit-secrets.ts` lets
 * this one key through by its fingerprint (`PUBLIC_VENDOR_KEYS`); any other private key fails it.
 */
export const FIBERHOME_PRO_RSA_KEY = `-----BEGIN PRIVATE KEY-----
MIIEuwIBADANBgkqhkiG9w0BAQEFAASCBKUwggShAgEAAoIBAQC3Ij9dkS9pmNeO
RIuDOFavCpO92Ieh/jglB8vAqxe3pA2VakZNNHN7caHvNb4DTCAMlRcFrRVf1K2C
GHKdrgiyJGe0kwAnCwUTihCe9jkMzl+ZNKHYtWufUv7ISh+FZXfHi/huyl/MqIPz
agIB3glpAJ4T7T7gWGT1+fklekZ8URfMqbTXUa/3QBCmwfKrdv4YiIOuPqpifxYK
9BWeNYKUOyWbF+dKVi9Wns9mU55Tvw23yF1/jYpXmzv9MTZnybgnIKnXdXmBSyGx
xxj9hVqdvQuMyslForGxxHIIDaGS26vZTdqfJGeFoBCHHMXzGaNC/1uF0x87VA7a
u4jxuBORAgMBAAECgf8CgPVc0h9T0kMgLs+5e4uz2PEsJ0mzbUZXO0QN3kj0ucl1
wX40kAMELQmJu7JdWS0W/vLRoQwpwz6cCLmIbliwFs9UKK5X2k63davEgJlHE4s7
DP0peVF/XCMfmePUbw60K7W5zgqBQcyMB2b/n4mBZgDDRPsXFh5LPp+pY4KTMIK2
TcWCTOi+7SeoNkKaOXwfkprBCYSNdi6OociMVLUaVd16MHofseuaUKPXoTI8vaa7
MbT4RGXEPiuXbwfN6G5j9Gi3zN8c+1Im9rLLcXUNnwxJCmt5cIsSdKY/BwL5Ybfz
wWZSSfqnVIZmYZFfCFLy45EfNWf8tJNODy5QlQkCgYEA38XpPi2TPVkCRfOL4pje
WRW4C6fa0ziBgtJtN4Elx7o401BgUNNuOW4/NhTMSlf1Z9qEGi2M2Eyj1xT8ZMlH
2+fILAwV+G2sQIY4NY9XMHsPGGCsDOIvYvw76yYXnBOcaOX1+jY+g2ING1Zb+P0y
mR8lXb/a3Y+gKhfeEYqbA+UCgYEA0YIKzX/pAYWyxJhgr+8ki5DkYCCZGb3H2v0A
Pqb9CNbgFtkEEdgJTdcpRKuEgkmIp+iR7i9TiwCy3rwHUn5wodn5cSnGq/nIRRa+
YtGJc4qmjEo0TZJNcmx4U4vjKfTDc6wZkaQ9nzGF5Fww3xMh5u+0Rh+IfH74dktM
N3hxLj0CgYAwpU6SNMgocvwahtpnFUJo7V7IMeJRPpxw+xvBEDNNWv9VeMinaX8x
vvTA5f6PPtXbkNZc9oAC2Y5YiHhh1Jvpg1axtKLmEbl7gXIgupuCr43Vh9Z/KoCQ
rTK9aNeDF4RODYfOsBIg76TXx4tQ8oIYZXvzCG0k8z8nR28AMziFvQKBgQC3YkG8
cQruZy38gXiYZxYxCAmuzrnUW1cVq0FMlfSEiTkrJpg2WkiClyQrVIqvVFhGyP77
YveYg2sOJb2vCrfiJB8AW9Xn8MLJHshVTR4oQaPYxpcTk00xLBsC3j5gGjv/AxR6
dC3wK3QMWFn62Q9iykyc2LsqZiVrvisfntBK7QKBgAJu8Z3zUHojUtOTsiziwiAp
OdNfYhHpkp8fUYsskYaxb8DIdthYnZIV1hfh+0Qqly7zv8ykys3q+g0HFiBpd6L9
VhE1BTgnvDf1dsag1nk6+/JFWYaOJVD0IGtDT0pRtiEPM9EYp6H2gMnN8/CRt6nd
UJwqeV9xjw6Sl0ftaKuF
-----END PRIVATE KEY-----
`;

let proRsaKey: crypto.KeyObject | null = null;

/**
 * The token `is_encrypt` hands out (`data`: base64 of the token under the series' RSA key, PKCS #1
 * v1.5), or `null` when it is not one. Opened without padding and unpadded here (RFC 8017 §7.2.2):
 * Node refuses PKCS #1 v1.5 decryption, a guard against padding oracles that has nothing to guard
 * with a key every router publishes.
 */
export function fiberhomeProToken(data: string): string | null {
  proRsaKey ??= crypto.createPrivateKey(FIBERHOME_PRO_RSA_KEY);
  const sealed = Buffer.from(data.trim(), "base64");
  if (sealed.length !== (proRsaKey.asymmetricKeyDetails?.modulusLength ?? 0) / 8) return null;
  let block: Buffer;
  try {
    block = crypto.privateDecrypt({ key: proRsaKey, padding: crypto.constants.RSA_NO_PADDING }, sealed);
  } catch {
    return null;
  }
  // 00 02, at least eight non-zero bytes, 00, then the message
  if (block[0] !== 0 || block[1] !== 2) return null;
  const end = block.indexOf(0, 2);
  if (end < 10) return null;
  const token = block.subarray(end + 1).toString("latin1").replace(/[\r\n]/g, "");
  return /^[!-~]{5,64}$/.test(token) ? token : null;
}

/** A Pro router: its session id comes from `/fh_api/`. */
async function proSessionId(http: LanHttp): Promise<string> {
  const answer = await http.getJson(PRO_NC, { query: [["ajaxmethod", "get_refresh_sessionid"]], referer: GET_REFERER });
  const sid = textOf(fieldOf(answer, "sessionid"));
  if (sid === null || !/^[0-9A-Za-z]{8,128}$/.test(sid)) throw new CpeAnswerFormatError("get_refresh_sessionid: no session id");
  return sid;
}

/** How a Pro router wants its calls: encrypted with the token (`token`), or plain (`null`). */
type ProCipher = { token: string } | null;

/** The router answered a call with an HTTP error: it did not take the request. */
class ProHttpError extends CpeAnswerFormatError {}

/** Socket errors that say the request never reached the router. */
const NEVER_ARRIVED: ReadonlySet<string> = new Set(["ECONNREFUSED", "EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * One Pro call with a fresh session id, encrypted the way the router said; the answer as JSON.
 * `onWire` is told when the call itself goes out, after the request for its session id.
 */
async function proCall(http: LanHttp, cipher: ProCipher, path: string, method: string, dataObj: Record<string, unknown> | null, onWire?: () => void): Promise<unknown> {
  const sessionid = await proSessionId(http);
  const key = cipher ? fiberhomeProKey(sessionid, cipher.token) : null;
  const plain = JSON.stringify({ dataObj, ajaxmethod: method, sessionid });
  onWire?.();
  const res = await http.request({ method: "POST", path, query: [["_", String(Date.now())]], body: key ? fiberhomeProEncrypt(plain, key) : plain, contentType: "application/json; charset=utf-8", headers: { "X-Requested-With": "XMLHttpRequest" }, referer: "/main.html" });
  if (res.status < 200 || res.status >= 300) throw new ProHttpError(`${method}: HTTP ${res.status}`);
  const text = fiberhomeProDecrypt(res.text, key);
  if (text === null) throw new CpeAnswerFormatError(`${method}: an answer this session cannot read`);
  return text.trim() === "" ? {} : parseJsonText(text, method);
}

/** The TR-069 nodes a Pro reading asks for, by the name its answer gives each. */
const PRO_NODES: Readonly<Record<string, string>> = {
  ModelName: "DeviceInfo.ModelName",
  SoftwareVersion: "DeviceInfo.SoftwareVersion",
  HardwareVersion: "DeviceInfo.HardwareVersion",
  RSRP: "X_FH_MobileNetwork.RadioSignalParameter.RSRP",
  RSSI: "X_FH_MobileNetwork.RadioSignalParameter.RSSI",
  SINR: "X_FH_MobileNetwork.RadioSignalParameter.SINR",
  RSRQ: "X_FH_MobileNetwork.RadioSignalParameter.RSRQ",
  BAND: "X_FH_MobileNetwork.RadioSignalParameter.BAND",
  PCI: "X_FH_MobileNetwork.RadioSignalParameter.PCI",
  NR_Band: "X_FH_MobileNetwork.RadioSignalParameter.NR_Band",
  NR_PCI: "X_FH_MobileNetwork.RadioSignalParameter.NR_PCI",
  SSB_RSRP: "X_FH_MobileNetwork.RadioSignalParameter.SSB_RSRP",
  SSB_RSRQ: "X_FH_MobileNetwork.RadioSignalParameter.SSB_RSRQ",
  SSB_SINR: "X_FH_MobileNetwork.RadioSignalParameter.SSB_SINR",
  CarrierName: "X_FH_MobileNetwork.SIM.1.CarrierName",
  Modem5GTemperature: "X_FH_MobileNetwork.Temperature.Modem5GTemperature",
  Modem4GTemperature: "X_FH_MobileNetwork.Temperature.Modem4GTemperature",
  MonthTxBytes: "X_FH_MobileNetwork.TrafficStats.MonthTxBytes",
  MonthRxBytes: "X_FH_MobileNetwork.TrafficStats.MonthRxBytes",
  airplaneOn: "X_FH_MobileNetwork.NetworkSettings.airplan_on",
  // WAN device 1 is the cellular connection, 2 the Ethernet port
  ConnectionStatus: "WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ConnectionStatus",
  CurrentWANDevice: "DeviceInfo.X_FH_CurrentWANDevice",
};

/** TR-098's words for a connection that is not up (`ConnectionStatus`); any other word says nothing. */
const PRO_WAN_DOWN: ReadonlySet<string> = new Set(["Unconfigured", "Connecting", "Authenticating", "PendingDisconnect", "Disconnecting", "Disconneting", "Disconnected"]);

/** Whether the cellular connection is up; `null` where the cable carries the traffic, so its word is not about being online. */
function proConnectedOf(raw: Record<string, unknown>): boolean | null {
  const status = textOf(raw["ConnectionStatus"]);
  if (status === "Connected") return true;
  if (status === null || !PRO_WAN_DOWN.has(status) || textOf(raw["CurrentWANDevice"])?.includes("WANDevice.2.")) return null;
  return false;
}

/** The nodes the Pro page keeps the locks and the network mode in, by the name `lockStateOf` reads each. */
const PRO_SETTINGS = {
  LockEnable: "X_FH_MobileNetwork.LockCellList.LockEnable",
  lockBandEnable: "X_FH_MobileNetwork.NetworkSettings.LockBandEnable",
  LTELockBAND: "X_FH_MobileNetwork.NetworkSettings.LTELockBAND",
  NRLockBAND: "X_FH_MobileNetwork.NetworkSettings.NRLockBAND",
  networkMode: "X_FH_MobileNetwork.NetworkSettings.NetworkMode",
  ENDC: "X_FH_MobileNetwork.NetworkSettings.ENDC",
} as const;

/** `NetworkMode` for 3G alone, the one mode of the page FengSui's lock modes (`MODES`) have no place for. */
const WCDMA_ONLY = "4";
/** The modes the Pro page's own node takes. */
const PRO_MODES: ReadonlyArray<NetworkMode> = ["auto", "nr_sa", "nr_nsa", "lte", "wcdma"];

/** Whether data may be used while roaming. */
const PRO_ROAMING = "X_FH_MobileNetwork.NetworkSettings.RoamingEnable";

/** The cellular WAN connection's switch, written under its full path as the record has it, and what is read beside it. */
const PRO_DATA = {
  Enable: "InternetGatewayDevice.WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.Enable",
  airplaneOn: "X_FH_MobileNetwork.NetworkSettings.airplan_on",
  ConnectionStatus: "WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ConnectionStatus",
} as const;

/** A temperature the Pro nodes give in thousandths of a degree. */
function milliCelsius(value: unknown): number | null {
  const raw = numberOf(value);
  return raw === null ? null : temperatureOf(raw / 1000);
}

/**
 * The secondary carriers of the web page's own table, one row per slot: only a row the router calls
 * active counts (one that went idle keeps the band and channel it had, an empty slot answers `-`).
 */
const SCC_QUERY = {
  url: "X_FH_MobileNetwork.NetworkInfo.SCCInfos.",
  num: 8,
  node: { sccType: "sccType", sccState: "sccState", sccBand: "sccBand", sccPci: "sccPci", sccArfcn: "sccArfcn", sccDlBandWidth: "sccDlBandWidth" },
};

/** The rows of a `get_xml_childnode_value` answer; `null` when it is not one. */
function childRows(answer: unknown): Record<string, unknown>[] | null {
  const rows = isPlainObject(answer) ? (answer["data"] ?? []) : answer;
  return Array.isArray(rows) && rows.length <= 32 && rows.every(isPlainObject) ? rows : null;
}

export function parseFiberhomeCarriers(answer: unknown, serving: { lte: DriverCell | null; nr: DriverCell | null }): DriverCarrier[] {
  const out: DriverCarrier[] = [];
  for (const row of childRows(answer) ?? []) {
    // "actived" is the router's own spelling on some firmware
    if (!/^activ(?:at)?ed$/i.test(textOf(row["sccState"]) ?? "")) continue;
    const rat = ratOf(row["sccType"]) ?? ratOfChannel(arfcnOf(row["sccArfcn"], "NR"));
    if (rat === null) continue;
    const arfcn = arfcnOf(row["sccArfcn"], rat);
    const pci = pciOf(row["sccPci"], rat);
    const band = bandOf(row["sccBand"]);
    if (band === null && arfcn === null) continue;
    // A serving cell the table lists as well is not a second carrier
    const own = rat === "LTE" ? serving.lte : serving.nr;
    if (own && arfcn !== null && own.arfcn === arfcn && own.pci === pci) continue;
    out.push({ rat, band, arfcn, pci, bandwidthMhz: channelBandwidthOf(row["sccDlBandWidth"], rat), rsrpDbm: null, rsrqDb: null, rssiDbm: null, sinrDb: null });
  }
  return out;
}

/**
 * A Pro reading in FengSui's shape. The 5G cell has nodes of its own (`NR_*`, `SSB_*`: the
 * synchronisation block, TS 38.215) and the plain ones are the LTE cell's: on 5G alone `BAND` is empty
 * while the others may keep an old LTE cell, so next to a 5G cell an LTE one needs its band and its
 * RSRP. A `BAND` only 5G has says the plain nodes are the 5G cell's on that firmware. The mode and the
 * serving channels are not read here, so they stay empty.
 */
export function parseFiberhomeProTelemetry(raw: Record<string, unknown>, scc: unknown = null): DriverTelemetry {
  const ssb = rsrpOf(raw["SSB_RSRP"]);
  const band = bandOf(raw["BAND"]);
  const plain5g = ssb !== null && band !== null && !ALL_LTE_BANDS.includes(band);
  const nr: DriverCell | null =
    ssb === null
      ? null
      : {
          ...emptyCell(),
          band: bandOf(raw["NR_Band"]) ?? (plain5g ? band : null),
          pci: pciOf(raw["NR_PCI"], "NR") ?? (plain5g ? pciOf(raw["PCI"], "NR") : null),
          rsrpDbm: ssb,
          rsrqDb: rsrqOf(raw["SSB_RSRQ"]) ?? (plain5g ? rsrqOf(raw["RSRQ"]) : null),
          sinrDb: fiberSinr(raw["SSB_SINR"]) ?? (plain5g ? fiberSinr(raw["SINR"]) : null),
          rssiDbm: plain5g ? rssiOf(raw["RSSI"]) : null,
        };
  const lteRsrp = rsrpOf(raw["RSRP"]);
  const plain: DriverCell = {
    ...emptyCell(),
    band,
    pci: pciOf(raw["PCI"], "LTE"),
    rsrpDbm: lteRsrp,
    rsrqDb: rsrqOf(raw["RSRQ"]),
    sinrDb: fiberSinr(raw["SINR"]),
    rssiDbm: rssiOf(raw["RSSI"]),
  };
  const lte = (nr === null || (!plain5g && band !== null && lteRsrp !== null)) && cellHasData(plain) ? plain : null;
  const temps = [milliCelsius(raw["Modem5GTemperature"]), milliCelsius(raw["Modem4GTemperature"])].filter((t): t is number => t !== null);
  const sensors: TemperatureSensor[] = [];
  const t5 = milliCelsius(raw["Modem5GTemperature"]);
  const t4 = milliCelsius(raw["Modem4GTemperature"]);
  if (t4 !== null) sensors.push({ kind: "modem_4g", name: null, celsius: t4 });
  if (t5 !== null) sensors.push({ kind: "modem_5g", name: null, celsius: t5 });
  const monthDown = counterOf(raw["MonthRxBytes"]);
  const monthUp = counterOf(raw["MonthTxBytes"]);
  const airplaneMode = fiberhomeAirplaneOf(raw);
  return {
    ...(airplaneMode === null ? {} : { status: { airplaneMode } }),
    model: labelOf(raw["ModelName"]),
    softwareVersion: labelOf(raw["SoftwareVersion"]),
    hardwareVersion: labelOf(raw["HardwareVersion"]),
    operatorName: labelOf(raw["CarrierName"]),
    plmn: null,
    mode: null,
    lte,
    nr,
    carriers: parseFiberhomeCarriers(scc, { lte, nr }),
    wan: { connected: proConnectedOf(raw), ipv4: null, ipv6: null, uptimeSec: null },
    traffic:
      monthDown === null && monthUp === null
        ? null
        : { downloadBytesPerSec: null, uploadBytesPerSec: null, totalDownloadBytes: null, totalUploadBytes: null, sessionDownloadBytes: null, sessionUploadBytes: null, sessionSeconds: null, monthDownloadBytes: monthDown, monthUploadBytes: monthUp, monthTotalBytes: null, monthSeconds: null },
    temperatureC: temps.length > 0 ? Math.max(...temps) : null,
    signalBars: null,
    temperatures: sensors,
  };
}

class FiberhomeProSession implements DriverSessionHandle {
  readonly singleCellSlot = true;
  readonly family = FAMILY;
  readonly #http: LanHttp;
  readonly #cipher: ProCipher;
  #reading: Record<string, unknown> | null = null;
  #open = true;

  constructor(http: LanHttp, cipher: ProCipher) {
    this.#http = http;
    this.#cipher = cipher;
  }

  get open(): boolean {
    return this.#open;
  }

  #guard(): void {
    if (!this.#open) throw new DriverSessionClosedError();
  }

  /** `read`: what the call reads, under which the device report shows the structure of its answer. */
  async #call(method: string, dataObj: Record<string, unknown> | null, read?: string): Promise<unknown> {
    this.#guard();
    const answer = await proCall(this.#http, this.#cipher, PRO_WEB, method, dataObj);
    return read === undefined ? answer : this.#http.saw(`${FAMILY} pro ${method} (${read})`, answer);
  }

  async #nodes(): Promise<Record<string, unknown>> {
    const answer = await this.#call("get_value_by_xmlnode", { ...PRO_NODES }, "signal");
    if (!isPlainObject(answer)) throw new CpeAnswerFormatError("get_value_by_xmlnode: not an object");
    this.#reading = answer;
    return answer;
  }

  async identify(): Promise<DriverIdentity> {
    const raw = this.#reading ?? (await this.#nodes());
    return { model: labelOf(raw["ModelName"]), softwareVersion: labelOf(raw["SoftwareVersion"]), hardwareVersion: labelOf(raw["HardwareVersion"]), variant: FIBERHOME_PRO_VARIANT };
  }

  async telemetry(): Promise<DriverTelemetry> {
    const raw = await this.#nodes();
    // A firmware without the table keeps the other readings
    return parseFiberhomeProTelemetry(raw, await this.#call("get_xml_childnode_value", SCC_QUERY, "carriers").catch(() => null));
  }

  async neighbours(): Promise<DriverNeighbour[]> {
    this.#guard();
    throw new SectionUnavailableError("The nearby-cell list", null);
  }

  /** The settings the locks and the mode are kept in, one request; the names the first series' own answers use. */
  async #settings(): Promise<Record<string, unknown>> {
    const answer = await this.#call("get_value_by_xmlnode", { ...PRO_SETTINGS }, "locks");
    if (!isPlainObject(answer)) throw new CpeAnswerFormatError("get_value_by_xmlnode: not an object");
    return answer;
  }

  async lockState(): Promise<DriverLockState> {
    const settings = await this.#settings();
    const enabled = switchOf(settings["LockEnable"]);
    // Cells left in the table with its switch off lock nothing
    return lockStateOf(settings, { enabled, cells: enabled === true ? await readCellRows((method, data) => this.#call(method, data, "cell lock")) : [] }, settings);
  }

  /** A write of the page's own endpoint: once, its answer checked for a refusal; whether it took is the read-back's to say. */
  async #write(check: WriteCheck, method: string, dataObj: Record<string, unknown>): Promise<void> {
    this.#guard();
    noteSent(check, FAMILY, method);
    checkNodeWrite(await this.#call(method, dataObj), method);
  }

  /**
   * A command whose repeat would do harm (an SMS, a reboot): sent once, a refusal reported. Where its
   * answer is lost after it went out, the router may well have taken it, so that is not an error.
   */
  async #command(check: WriteCheck, method: string, dataObj: Record<string, unknown>): Promise<void> {
    this.#guard();
    noteSent(check, FAMILY, method);
    let out = false;
    let answer: unknown;
    try {
      answer = await proCall(this.#http, this.#cipher, PRO_WEB, method, dataObj, () => {
        out = true;
      });
    } catch (err) {
      const refused = err instanceof ProHttpError || (err instanceof CpeTransportError && (err.redirected || (err.causeCode !== null && NEVER_ARRIVED.has(err.causeCode))));
      if (!out || refused) throw err;
      return;
    }
    // Some firmware says `true` where another says `0`
    if (isPlainObject(answer) && /^true$/i.test(textOf(answer["result"]) ?? "")) return;
    checkNodeWrite(answer, method);
  }

  /** Read back after a write, a second time where the setting does not show yet; nothing is sent again. */
  async #readBack<T>(read: () => Promise<T | null>, shows: (state: T) => boolean): Promise<T | null> {
    const first = await read().catch(() => null);
    if (first !== null && shows(first)) return first;
    await this.#http.sleep(NODE_SHOWS_MS);
    return await read().catch(() => null);
  }

  /** The page's band lock: a switch and a list for each radio, written together. */
  async setBandLock(target: DriverBandLockTarget, check: WriteCheck): Promise<void> {
    const before = await this.lockState();
    target.restore?.recheck(before);
    const { lte, nr } = bandsToLock(target, before);
    if (!target.keepLte || target.nr !== null) {
      if (lte === "all" && nr === "all") await this.#bandsOff(check);
      else {
        await this.#write(check, "set_value_by_xmlnode", {
          url: { enable: PRO_SETTINGS.lockBandEnable, band4: PRO_SETTINGS.LTELockBAND, band5: PRO_SETTINGS.NRLockBAND },
          value: { enable: "1", band4: lte === "all" ? "" : bandsToList(lte, ","), band5: nr === "all" ? "" : bandsToList(nr, ",") },
        });
      }
      acceptedLockStep(check, "lteBands", "nrBands");
    }
    if (target.networkMode !== null) await this.#writeMode(check, target.networkMode);
    const wanted = { lte, nr: target.nr === null ? null : nr, networkMode: target.networkMode };
    const shows = (state: DriverLockState): boolean =>
      sameBands(lte, state.lteBands) === true && (wanted.nr === null || sameBands(wanted.nr, state.nrBands) === true) && (wanted.networkMode === null || state.networkMode === wanted.networkMode);
    settleBandLock(check, wanted, await this.#readBack(() => this.lockState(), shows));
  }

  /** The mode and how 5G attaches, together as the page writes them: one alone would leave the other as it was. */
  async #writeMode(check: WriteCheck, mode: DriverNetworkMode): Promise<void> {
    const { networkMode, ENDC } = MODES[mode];
    await this.#write(check, "set_value_by_xmlnode", { url: { NetworkMode: PRO_SETTINGS.networkMode, ENDC: PRO_SETTINGS.ENDC }, value: { NetworkMode: networkMode, ENDC } });
  }

  /** The cellular settings the page keeps as nodes, each read back by its node. */
  readonly cellular: DriverCellular = {
    read: async () => {
      const answer = await this.#call("get_value_by_xmlnode", { ...PRO_SETTINGS, RoamingEnable: PRO_ROAMING }, "cellular settings");
      if (!isPlainObject(answer)) throw new CpeAnswerFormatError("get_value_by_xmlnode: not an object");
      return { networkMode: cellularModeOf(answer), networkModes: [...PRO_MODES], dataRoaming: switchOf(answer["RoamingEnable"]) };
    },
    setRoaming: async (enabled, check) => {
      await this.#write(check, "set_single_by_xmlnode", { url: PRO_ROAMING, value: enabled ? "1" : "0" });
      const after = await this.#readBack(async () => switchOf(fieldOf(await this.#call("get_value_by_xmlnode", { RoamingEnable: PRO_ROAMING }), "RoamingEnable")), (on) => on === enabled);
      settleCheck(check, after === null ? null : after === enabled);
    },
    setNetworkMode: async (mode, check) => {
      if (!PRO_MODES.includes(mode)) throw new CpeControlValidationError(`This router has no "${mode}" network mode`);
      // 3G alone: how 5G attaches says nothing there, so that node stays as it is
      if (mode === "wcdma") await this.#write(check, "set_single_by_xmlnode", { url: PRO_SETTINGS.networkMode, value: WCDMA_ONLY });
      else await this.#writeMode(check, mode as DriverNetworkMode);
      const after = await this.#readBack(() => this.#settings(), (settings) => cellularModeOf(settings) === mode);
      settleCheck(check, after === null ? null : cellularModeOf(after) === mode);
    },
    setAirplaneMode: async (enabled, check) => {
      await this.#write(check, "set_single_by_xmlnode", { url: PRO_NODES["airplaneOn"], value: enabled ? "1" : "0" });
      const read = async (): Promise<boolean | null> => fiberhomeAirplaneOf(await this.#call("get_value_by_xmlnode", { airplaneOn: PRO_NODES["airplaneOn"] }));
      const after = await this.#readBack(read, (on) => on === enabled);
      settleCheck(check, after === null ? null : after === enabled);
    },
  };

  /** The cellular connection's own switch, with what goes with it: airplane mode and whether the connection is up. */
  async #dataLink(): Promise<{ enabled: boolean | null; airplane: boolean | null; connected: boolean | null }> {
    const answer = await this.#call("get_value_by_xmlnode", { ...PRO_DATA }, "mobile data");
    // Its own word, wherever the traffic goes at the moment
    return { enabled: switchOf(fieldOf(answer, "Enable")), airplane: fiberhomeAirplaneOf(answer), connected: proConnectedOf({ ConnectionStatus: fieldOf(answer, "ConnectionStatus") }) };
  }

  /**
   * Mobile data: the `Enable` node of the cellular WAN connection. It is read first: a router that says
   * nothing there keeps its cellular connection elsewhere, and nothing is written to it.
   */
  readonly data: DriverDataLink = {
    enabled: async () => (await this.#dataLink()).enabled,
    set: async (enabled, check, wait) => {
      const before = await this.#dataLink();
      if (before.enabled === null) throw new CpeControlValidationError("The router did not say whether mobile data is on: nothing was sent");
      if (before.airplane === true) throw new CpeControlValidationError("Airplane mode is on: switch it off before changing mobile data. Nothing was sent");
      await this.#write(check, "set_single_by_xmlnode", { url: PRO_DATA.Enable, value: enabled ? "1" : "0" });
      if (!enabled) await awaitConnection(async () => (await this.#dataLink()).connected, false, wait);
      settleDataSwitch(check, enabled, await this.#readBack(async () => (await this.#dataLink()).enabled, (on) => on === enabled));
    },
  };

  /** The switch alone, as the page does it: the lists stay for the next lock. */
  async #bandsOff(check: WriteCheck): Promise<void> {
    await this.#write(check, "set_value_by_xmlnode", { url: { enable: PRO_SETTINGS.lockBandEnable }, value: { enable: "0" } });
  }

  /** The page's table of cells and its switch, as they stand (a table left behind by a lock that is off included). */
  async #cellPlace(): Promise<CellPlace> {
    const enabled = switchOf(fieldOf(await this.#call("get_value_by_xmlnode", { LockEnable: LOCK_ENABLE }), "LockEnable"));
    return { enabled, cells: await readCellRows((method, data) => this.#call(method, data)) };
  }

  /**
   * The page's table of cells. The records write a row's numbers as text or as numbers, so both forms go
   * out in turn. An answer says nothing about whether the lock took: only the read-back does.
   */
  async setCellLock(target: DriverCellLockTarget, check: WriteCheck): Promise<void> {
    const t = checkCellLock(target);
    settleCellLock(check, t, await this.#lockCells([t], check));
  }

  /** Several candidates, a row each: the router picks among the cells in its table. */
  async setCellLocks(targets: ReadonlyArray<DriverCellLockTarget>, check: WriteCheck): Promise<void> {
    const checked = targets.map((target) => checkCellLock(target));
    settleCellLocks(check, checked, await this.#lockCells(checked, check));
  }

  /** The table replaced by these cells and its switch on; the locks as read back, `null` where the router did not say. */
  async #lockCells(targets: ReadonlyArray<DriverCellLockTarget>, check: WriteCheck): Promise<DriverLockState | null> {
    const before = await this.lockState();
    if (before.lteBands !== "all" || before.nrBands !== "all") throw new CpeControlValidationError("This router cannot lock a cell while bands are locked: unlock the bands first");
    const stood = await this.#cellPlace();
    const wanted: CellPlace = { enabled: true, cells: targets.map((t) => ({ act: actOf(t.rat), arfcn: String(t.arfcn), pci: String(t.pci), row: null })) };
    const put = (place: CellPlace, form?: RowForm): Promise<void> => putCellRows(() => this.#cellPlace(), (method, data) => this.#write(check, method, data), place, form);
    const sent = await sendInForms<CellPlace, RowForm>({
      endpoint: `${FAMILY}:add_set_xmlnode`,
      check,
      forms: formsInOrder(check, "pro-cell-lock", (["text", "number"] as const).map((name) => ({ name, send: () => put(wanted, name), took: (place: CellPlace) => samePlace(inOrder(place), inOrder(wanted)) }))),
      onForm: tookForm(check, "pro-cell-lock"),
      read: () => this.#cellPlace().catch(() => null),
      unchanged: (place) => samePlace(place, stood),
      unclear: (place) => place.enabled === null || (place.enabled && place.cells.some((cell) => cell.arfcn === "" || cell.pci === "")),
      restore: () => put(stood),
      settle: { reads: 2, pause: () => this.#http.sleep(NODE_SHOWS_MS) },
    });
    return sent.took === null ? null : { ...before, ...cellStatesOf(sent.state) };
  }

  async unlockAll(check: WriteCheck, restore?: DriverRestore, canResetMode = () => true): Promise<void> {
    const before = await this.lockState();
    restore?.recheck(before);
    const cells = restore?.cells;
    if (!cells && (before.lteBands !== "all" || before.nrBands !== "all")) {
      await this.#bandsOff(check);
      acceptedLockStep(check, "lteBands", "nrBands");
    }
    // One switch for the cells of both radios
    if ((["LTE", "NR"] as const).some((rat) => (!cells || cells.includes(rat)) && (rat === "LTE" ? before.lteCell : before.nrCell)?.locked !== false)) {
      await this.#write(check, "set_value_by_xmlnode", cellSwitch(false));
      acceptedLockStep(check, "lteCell", "nrCell");
    }
    const resetMode = !cells && before.networkMode !== null && before.networkMode !== "auto" && canResetMode();
    if (resetMode) await this.#writeMode(check, "auto");
    const off = (state: DriverLockState): boolean => (cells !== undefined || (state.lteBands === "all" && state.nrBands === "all" && (!resetMode || state.networkMode === "auto"))) && state.lteCell?.locked === false && state.nrCell?.locked === false;
    settleUnlock(check, await this.#readBack(() => this.lockState(), off), { nr: true, mode: resetMode, cells });
  }

  /**
   * `REBOOT_WEB`, once, as the page does after an update: it has the router store its traffic counters
   * first, and restarts it whatever that says. A connection that drops is the router going down.
   */
  async reboot(check: WriteCheck): Promise<void> {
    this.#guard();
    noteSent(check, FAMILY, "do_cmd_web", true);
    await this.#call("do_cmd_web", { key: "RECORD_MESSAGE_WEB" }).catch(() => undefined);
    await this.#command(check, "do_cmd_web", { key: "REBOOT_WEB" });
    settleRestart(check);
    // The router goes down now: nothing else is sent in this session
    this.#open = false;
  }

  /** SMS as the Pro page reads and writes it: the listing, marking read and sending are on record; deleting is not. */
  readonly sms: DriverSms = {
    keepsSent: true,
    send: (phone, content, check, options) => this.#smsSend(phone, content, check, options),
    list: async () => (await this.#smsConversations()).flatMap((c) => c.messages),
    counters: async (listed) => countListed(listed ?? (await this.#smsConversations()).flatMap((c) => c.messages), 0, { unread: true }),
    markRead: (indices, check) => this.#smsMarkRead(indices, check),
  };

  async #smsConversations(): Promise<FiberhomeConversation[]> {
    const answer = await this.#call("get_sms_data", null);
    if (!isPlainObject(answer)) throw new CpeAnswerFormatError("get_sms_data: not an object");
    return parseFiberhomeSms(answer);
  }

  /** `send_msg`, once. The router names no message it took, so the listing after it says whether it went out. */
  async #smsSend(phone: string, content: string, check: WriteCheck, options: DriverSmsSendOptions): Promise<DriverSmsSendOutcome> {
    checkFiberhomeSmsText(content);
    const isNew = newlySent(phone, content, await this.#smsConversations());
    await this.#command(check, "send_msg", { recv_number: phone, encode_schema: smsEncodingOf(content), content });
    options.onAccepted();
    const after = await this.#readBack(() => this.#smsConversations(), isNew);
    return { state: after !== null && isNew(after) ? "sent" : "unconfirmed", code: null };
  }

  async #smsMarkRead(indices: ReadonlyArray<number>, check: WriteCheck): Promise<void> {
    const received = storedIndices(indices).filter((handle) => handle < SMS_SENT_HANDLE_BASE);
    if (received.length === 0) return;
    const url: Record<string, string> = {};
    const value: Record<string, string> = {};
    for (const handle of received) {
      const key = `smsIsopend${handle - 1}`;
      url[key] = `InternetGatewayDevice.X_FH_MobileNetwork.SMS_Recv.SMS_RecvMsg.${handle - 1}.isOpened`;
      value[key] = "1";
    }
    this.#guard();
    noteSent(check, FAMILY, "set_value_by_xmlnode");
    await this.#call("set_value_by_xmlnode", { url, value });
    settleSmsListing(check, await this.#smsConversations().then((list) => list.flatMap((c) => c.messages)).catch(() => null), received, "read");
  }

  async logout(): Promise<void> {
    if (!this.#open) return;
    this.#open = false;
    await proCall(this.#http, this.#cipher, PRO_LOGOUT, "DO_WEB_LOGOUT", null);
  }
}

/**
 * Whether the Pro router encrypts, and with which token: the one it hands out in `is_encrypt`, opened
 * with the series' RSA key, else the one on record; each is tried on a login-free call
 * (`get_device_info`) before any password goes out. Throws `DriverLoginMethodError` when neither
 * opens its answers, so a firmware with another key gets no password at all.
 */
async function proCipher(http: LanHttp): Promise<ProCipher> {
  const feature = await http.getJson(PRO_NC, { query: [["ajaxmethod", "is_encrypt"]], referer: GET_REFERER, headers: { "X-Requested-With": "XMLHttpRequest" } });
  if (textOf(fieldOf(feature, "enable")) !== "1") return null;
  const sealed = textOf(fieldOf(feature, "data"));
  const offered = sealed ? fiberhomeProToken(sealed) : null;
  for (const token of new Set([offered ?? FIBERHOME_PRO_TOKEN, FIBERHOME_PRO_TOKEN])) {
    const cipher = { token };
    try {
      await proCall(http, cipher, PRO_NC, "get_device_info", null);
      return cipher;
    } catch (err) {
      if (!(err instanceof CpeAnswerFormatError)) throw err;
    }
  }
  throw new DriverLoginMethodError("this FiberHome Pro firmware encrypts with a key FengSui has no record of");
}

async function freshSession(http: LanHttp): Promise<string> {
  const answer = await http.getJson(NC, { query: [["ajaxmethod", "get_refresh_sessionid"]], referer: GET_REFERER });
  const sid = textOf(fieldOf(answer, "sessionid"));
  if (sid === null || !/^[0-9A-Za-z]{8,128}$/.test(sid)) throw new CpeAnswerFormatError("get_refresh_sessionid: no session id");
  return sid;
}

/** What an ended session answers: the word alone, or an object whose `timeout` is set. */
function endedSession(text: string, answer: unknown): boolean {
  if (text.trim() === "timeout") return true;
  const flag = isPlainObject(answer) && Object.hasOwn(answer, "timeout") ? answer["timeout"] : null;
  return flag === true || flag === "true" || flag === 1 || flag === "1";
}

/** The app's readings whose answers' structure the device report shows. */
const SHOWN: ReadonlySet<string> = new Set(["app_get_base_info", "app_get_airplane", "app_get_lockband", "app_get_lockcell", "app_get_cell_list", "app_get_network_info"]);

/** A reading of the app's by GET; an ended session is named as such, like a call's. */
async function toolGet(http: LanHttp, method: string): Promise<unknown> {
  const res = await http.request({ method: "GET", path: TOOL, query: [["ajaxmethod", method]], referer: GET_REFERER });
  if (endedSession(res.text, null)) throw new CpeApiError("timeout", `${method}: the router ended the session`);
  const answer = jsonAnswer(res, method);
  if (endedSession("", answer)) throw new CpeApiError("timeout", `${method}: the router ended the session`);
  return SHOWN.has(method) ? http.saw(`${FAMILY} ${method}`, answer) : answer;
}

/** One call, with a fresh `sessionid` and the page the router expects for it. */
async function tool(http: LanHttp, method: string, dataObj: Record<string, unknown> | null, sid?: string): Promise<Record<string, unknown>> {
  const sessionid = sid ?? (await freshSession(http));
  const res = await http.request({
    method: "POST",
    path: TOOL,
    body: JSON.stringify({ dataObj, ajaxmethod: method, sessionid }),
    contentType: "application/json; charset=UTF-8",
    referer: method.toLowerCase().includes("login") ? "/login.html" : "/main.html",
  });
  if (res.text.includes("timeout")) throw new CpeApiError("timeout", `${method}: the router ended the session`);
  const parsed = jsonAnswer(res, method);
  if (!isPlainObject(parsed)) throw new CpeAnswerFormatError(`${method}: not an object`);
  return SHOWN.has(method) ? http.saw(`${FAMILY} ${method}`, parsed) : parsed;
}

/**
 * One call of the web page's endpoint: the request and its answer encrypted under a fresh
 * `sessionid`. An answer that is not such a message (a router that wants another login for this
 * endpoint, a firmware without it) is one FengSui cannot read. `read`: what a node read is of, under
 * which the device report shows the structure of its answer.
 */
async function web(http: LanHttp, method: string, dataObj: Record<string, unknown> | null, read?: string): Promise<unknown> {
  const sessionid = await freshSession(http);
  const res = await http.request({
    method: "POST",
    path: WEB,
    body: fiberhomeEncrypt(JSON.stringify({ dataObj, ajaxmethod: method, sessionid }), sessionid),
    contentType: "application/json",
    referer: "/main.html",
  });
  if (res.status < 200 || res.status >= 300) throw new CpeAnswerFormatError(`${method}: HTTP ${res.status}`);
  const plain = fiberhomeDecrypt(res.text, sessionid);
  if (plain === null) throw new CpeAnswerFormatError(`${method}: not an answer of this session`);
  const answer = plain.trim() === "" ? {} : parseJsonText(plain, method);
  return read === undefined ? answer : http.saw(`${FAMILY} ${method} (${read})`, answer);
}

function nbrList(raw: Record<string, unknown>, key: string): string[] {
  return (textOf(raw[key]) ?? "").split(",").slice(0, 64).map((s) => s.trim());
}

/** Today's traffic requires both directions (`todayRxBytes` + `todayTxBytes`). */
function todayOf(down: bigint | null, up: bigint | null): bigint | null {
  return down === null || up === null ? null : down + up;
}

/** SINR with the router's "no value" readings (−30, −20 dB) left out. */
function fiberSinr(value: unknown): number | null {
  const text = textOf(value);
  return text === "-30" || text === "-20" ? null : sinrOf(value);
}

/** A cell identity with `PLMN`, `:` and blanks removed and the operator's PLMN in front cut off. */
export function cellGlobalId(value: unknown, plmn: string | null): string | null {
  let text = (textOf(value) ?? "").replace(/PLMN|:|\s+/g, "");
  if (plmn !== null && text.startsWith(plmn) && text.length > plmn.length) text = text.slice(plmn.length);
  return identityOf(text, "auto");
}

export function parseFiberhomeTelemetry(raw: Record<string, unknown>): { telemetry: DriverTelemetry; neighbours: DriverNeighbour[] } {
  const work = textOf(raw["WorkMode"])?.toUpperCase() ?? null;
  const mode = work === "SA" ? "SA" : work === "NSA" ? "NSA" : work === "LTE" ? "LTE" : null;
  const plmn = textOf(raw["PLMN"]);
  const bands = nbrList(raw, "BAND_NBR");
  const freqs = nbrList(raw, "EARFCN_NBR");
  const pcis = nbrList(raw, "PCI_NBR");
  const rsrps = nbrList(raw, "RSRP_NBR");
  const rsrqs = nbrList(raw, "RSRQ_NBR");
  const sinrs = nbrList(raw, "SINR_NBR");
  const nrBand = bandOf(raw["NR_Band"]);
  // Element 0 is the serving cell; under EN-DC the row with the PCI the answer names for each radio,
  // and where that names no single row, element 0 and the first later element on the NR band
  const nrPci = pciOf(raw["NR_PCI"], "NR");
  const rowOf = (rat: DriverRat, band: number | null, pci: number | null): number => {
    const rows = pci === null ? [] : freqs.flatMap((f, i) => (ratOfChannel(arfcnOf(f, "NR")) === rat && pciOf(pcis[i], rat) === pci && (band === null || bandOf(bands[i]) === band) ? [i] : []));
    return rows.length === 1 ? (rows[0] ?? -1) : -1;
  };
  const lteRow = mode === "NSA" ? Math.max(rowOf("LTE", bandOf(raw["BAND"]), pciOf(raw["PCI"], "LTE")), 0) : 0;
  const nrNamed = mode === "NSA" ? rowOf("NR", nrBand, nrPci) : -1;
  const nrLeg = nrNamed >= 0 ? nrNamed : mode === "NSA" ? bands.findIndex((b, i) => i !== lteRow && bandOf(b) === nrBand && ratOfChannel(arfcnOf(freqs[i], "NR")) === "NR") : -1;
  // The serving cell's link readings (notes library A §4); the transmit powers belong to the NR cell under SA, else to the LTE one
  const primary: Pick<DriverCell, "bandwidthMhz" | "ulBandwidthMhz" | "dlMcs" | "ulMcs" | "cqi" | "mimoLayers" | "puschTxDbm" | "pucchTxDbm"> = {
    bandwidthMhz: mhzOf(raw["DlBandWidth"]),
    ulBandwidthMhz: mhzOf(raw["UlBandWidth"]),
    dlMcs: smallIntOf(raw["DlMCS"], 31),
    ulMcs: smallIntOf(raw["UlMCS"], 31),
    cqi: smallIntOf(raw["CQI"], 15),
    mimoLayers: smallIntOf(raw["DlMimo"], 8),
    puschTxDbm: txPowerOf(raw["PUSCH_TX_Power"]),
    pucchTxDbm: txPowerOf(raw["PUCCH_TX_Power"]),
  };
  const tm = smallIntOf(raw["LTEDlTM"], 10);
  let lte: DriverCell | null = null;
  let nr: DriverCell | null = null;
  if (mode === "LTE" || mode === "NSA") {
    lte = {
      ...emptyCell(),
      ...primary,
      band: bandOf(raw["BAND"]),
      arfcn: arfcnOf(freqs[lteRow], "LTE"),
      pci: pciOf(pcis[lteRow], "LTE"),
      cellId: cellGlobalId(raw["ECGI"], plmn),
      tac: identityOf(raw["TAC"], "auto"),
      rsrpDbm: rsrpOf(raw["RSRP"]),
      rsrqDb: rsrqOf(raw["RSRQ"]),
      sinrDb: fiberSinr(raw["SINR"]),
      rssiDbm: rssiOf(raw["RSSI"]),
      transmissionMode: tm !== null && tm > 0 ? `TM${tm}` : null,
    };
  }
  // The NR leg of EN-DC has readings of its own, so it shows without a row in the lists too
  if (mode === "SA" || mode === "NSA") {
    const i = mode === "SA" ? 0 : nrLeg;
    nr = {
      ...emptyCell(),
      ...(mode === "SA" ? primary : {}),
      band: nrBand,
      arfcn: arfcnOf(freqs[i], "NR"),
      pci: pciOf(pcis[i], "NR") ?? nrPci,
      cellId: mode === "SA" ? cellGlobalId(raw["NCGI"], plmn) : null,
      tac: mode === "SA" ? identityOf(raw["TAC"], "auto") : null,
      rsrpDbm: rsrpOf(raw["SSB_RSRP"]),
      rsrqDb: rsrqOf(rsrqs[i]) ?? rsrqOf(raw["SSB_RSRQ"]),
      sinrDb: fiberSinr(raw["SSB_SINR"]),
    };
  }
  const neighbours: DriverNeighbour[] = [];
  for (let i = 0; i < freqs.length; i++) {
    if (i === lteRow || i === nrLeg) continue;
    const rat: DriverRat | null = mode === "SA" ? "NR" : mode === "LTE" ? "LTE" : ratOfChannel(arfcnOf(freqs[i], "NR"));
    const cell = rat ? neighbourOf(rat, { band: bands[i], arfcn: freqs[i], pci: pcis[i], rsrp: rsrps[i], rsrq: rsrqs[i], sinr: textOf(sinrs[i]) === "-30" || textOf(sinrs[i]) === "-20" ? undefined : sinrs[i] }, 10) : null;
    if (cell) neighbours.push(cell);
  }
  const telemetry: DriverTelemetry = {
    model: labelOf(raw["modelName"]),
    softwareVersion: labelOf(raw["Software_version"]),
    hardwareVersion: null,
    // The router names the PLMN only; the notes' table names its operator
    operatorName: operatorOfPlmn(plmnCodeOf(plmn)),
    plmn: plmnCodeOf(plmn),
    mode,
    lte: lte && cellHasData(lte) ? lte : null,
    nr: nr && cellHasData(nr) ? nr : null,
    carriers: [],
    wan: { connected: null, ipv4: null, ipv6: null, uptimeSec: null },
    traffic: {
      downloadBytesPerSec: nonNegativeOf(raw["RxSpeed"]),
      uploadBytesPerSec: nonNegativeOf(raw["TxSpeed"]),
      totalDownloadBytes: null,
      totalUploadBytes: null,
      sessionDownloadBytes: null,
      sessionUploadBytes: null,
      sessionSeconds: null,
      monthDownloadBytes: counterOf(raw["monthRxBytes"]),
      monthUploadBytes: counterOf(raw["monthTxBytes"]),
      monthTotalBytes: null,
      monthSeconds: null,
      todayBytes: todayOf(counterOf(raw["todayRxBytes"]), counterOf(raw["todayTxBytes"])),
    },
    temperatureC: degreesOf(raw["Temperature"]),
    signalBars: null,
    rrcConnected: textOf(raw["RRCStatus"]) === "1" ? true : textOf(raw["RRCStatus"]) === "0" ? false : null,
    qci: qciOf(raw["QCI"]),
    ulMimoLayers: smallIntOf(raw["UlMimo"], 8),
  };
  return { telemetry, neighbours };
}

/** The first series' temperature: degrees, on some firmware thousandths of one (no router runs at 1000 °C). */
function degreesOf(value: unknown): number | null {
  const raw = numberOf(value);
  return raw !== null && Math.abs(raw) >= 1000 ? temperatureOf(raw / 1000) : temperatureOf(value);
}

/** A QoS class: QCI 1–9 and 65–86 (TS 23.203), or a 5QI up to 255 (TS 23.501); `0` is the notes' "none". */
function qciOf(value: unknown): number | null {
  const n = smallIntOf(value, 255);
  return n === null || n === 0 ? null : n;
}

/** The mode `app_get_network_info` reports: `networkMode` with `ENDC` (notes library A, table 3.1); `null` for a pair it does not list. */
export function fiberhomeModeOf(network: Record<string, unknown>): DriverNetworkMode | null {
  const nm = textOf(network["networkMode"]);
  const endc = textOf(network["ENDC"]);
  return nm === "0" ? "lte" : nm === "2" ? "nr_sa" : nm === "3" && endc === "2" ? "nr_nsa" : nm === "3" && endc === "3" ? "auto" : null;
}

/** The mode as the cellular settings show it: also 3G alone (`networkMode` `4`), which FengSui reads and does not set. */
function cellularModeOf(network: Record<string, unknown>): NetworkMode | null {
  return textOf(network["networkMode"]) === WCDMA_ONLY ? "wcdma" : fiberhomeModeOf(network);
}

/** `app_get_airplane`: `airplaneOn` `1` the radio is off (airplane mode), `0` on (notes library A, table 3). */
export function fiberhomeAirplaneOf(answer: unknown): boolean | null {
  const on = isPlainObject(answer) ? textOf(answer["airplaneOn"]) : null;
  return on === "1" ? true : on === "0" ? false : null;
}

/**
 * `get_header_info` of the web page's endpoint, the header its pages show: `connetStatus` (so spelled)
 * `1` / `true` the WAN is connected, `0` / `false` not (neon9809/FiberHome-CPE-HA); anything else unknown.
 */
export function fiberhomeConnectedOf(answer: unknown): boolean | null {
  const status = isPlainObject(answer) ? textOf(answer["connetStatus"])?.toLowerCase() : undefined;
  return status === "1" || status === "true" ? true : status === "0" || status === "false" ? false : null;
}

function bandListOf(value: unknown): number[] | "all" | null {
  if (typeof value !== "string") return null;
  if (value.trim() === "") return "all";
  return listToBands(value);
}

/** The places a firmware may keep a cell lock in, each written its own way; tried in this order. */
const CELL_FORMS = ["nodes", "list", "single"] as const;
type CellForm = (typeof CELL_FORMS)[number];

/** The nodes the router's own page keeps the lock in: a switch, and a table of cells. */
const LOCK_ENABLE = "X_FH_MobileNetwork.LockCellList.LockEnable";
const LOCK_CELLS = "X_FH_MobileNetwork.LockCellList.LockCell.";

/** One cell of a lock as a router stores it (`act`: which radio, empty where it does not say). */
interface StoredCell {
  act: string;
  arfcn: string;
  pci: string;
  /** The row's number in the page's table, which a delete names. */
  row: number | null;
}

/** A place's lock: its switch (`null`: the answer does not say) and its cells, on or off. */
interface CellPlace {
  enabled: boolean | null;
  cells: StoredCell[];
}

const switchOf = (value: unknown): boolean | null => (textOf(value) === "1" ? true : textOf(value) === "0" ? false : null);

function storedCell(row: Record<string, unknown>): StoredCell {
  return { act: textOf(row["act"]) ?? "", arfcn: textOf(row["arfcn"]) ?? "", pci: textOf(row["pci"]) ?? "", row: intOf(row["child_node_idx"]) };
}

/** The rows of the page's table of cells, asked through a session's own call of the page's endpoint. */
async function readCellRows(call: (method: string, dataObj: Record<string, unknown>) => Promise<unknown>): Promise<StoredCell[]> {
  const rows = childRows(await call("get_xml_childnode_value", { url: LOCK_CELLS, node: { act: "act", arfcn: "arfcn", pci: "pci" } }));
  if (rows === null) throw new CpeAnswerFormatError("get_xml_childnode_value: not a table of cells");
  return rows.map(storedCell);
}

/** The switch of the page's table of cells, as `set_value_by_xmlnode` takes it. */
const cellSwitch = (on: boolean): Record<string, unknown> => ({ url: { LockEnable: LOCK_ENABLE }, value: { LockEnable: on ? "1" : "0" } });

/** How a request writes the numbers of a table's row: as text, or as numbers (the channel and the PCI). */
type RowForm = "text" | "number";

/**
 * Put a lock into the page's table of cells, in the page's own order: the switch off, the old cells out
 * from the last, the new ones in, the switch on.
 */
async function putCellRows(read: () => Promise<CellPlace>, write: (method: string, dataObj: Record<string, unknown>) => Promise<void>, wanted: CellPlace, form: RowForm = "text"): Promise<void> {
  const now = await read();
  const rows = now.cells.map((cell) => cell.row).filter((row): row is number => row !== null);
  if (rows.length !== now.cells.length) throw new CpeAnswerFormatError("get_xml_childnode_value: a cell without its number");
  if (now.enabled !== false) await write("set_value_by_xmlnode", cellSwitch(false));
  for (const row of rows.sort((a, b) => b - a)) await write("del_xmlnode", { url: LOCK_CELLS, index: row });
  const written = (text: string): string | number => (form === "number" ? (intOf(text) ?? text) : text);
  for (const { act, arfcn, pci } of wanted.cells) await write("add_set_xmlnode", { url: LOCK_CELLS, setNode: { url: { act: "act", arfcn: "arfcn", pci: "pci" }, value: { act, arfcn: written(arfcn), pci: written(pci) } } });
  if (!wanted.enabled) return;
  // The switch over a table that did not take the cells would leave a lock on nothing
  if ((await read()).cells.length !== wanted.cells.length) throw new CpeAnswerFormatError("add_set_xmlnode: the cell is not in the table");
  await write("set_value_by_xmlnode", cellSwitch(true));
}

function listPlace(answer: Record<string, unknown>): CellPlace {
  const rows = answer["lock_cell"];
  return { enabled: switchOf(answer["enable"]), cells: Array.isArray(rows) && rows.length <= 32 && rows.every(isPlainObject) ? rows.map(storedCell) : [] };
}

function singlePlace(answer: Record<string, unknown>): CellPlace {
  const act = textOf(answer["LockAct"]);
  const enabled = switchOf(answer["LockCellEnable"]);
  const cell = { act: act ?? "", arfcn: textOf(answer["LockArfcn"]) ?? "", pci: textOf(answer["LockPci"]) ?? "", row: null };
  // A lock that is on and names its cell but not its radio is read as a list's row without one is
  const unnamed = act === null && enabled === true && cell.arfcn !== "" && cell.arfcn !== "0";
  return { enabled, cells: act === "1" || act === "2" || unnamed ? [cell] : [] };
}

/** The place with its cells by channel and PCI: candidates are the same whatever order the router lists them in. */
function inOrder(place: CellPlace): CellPlace {
  const key = (cell: StoredCell): number => (intOf(cell.arfcn) ?? 0) * 10_000 + (intOf(cell.pci) ?? 0);
  return { ...place, cells: [...place.cells].sort((a, b) => key(a) - key(b)) };
}

/** The same cells in the same order: a radio only one of the two names is not a difference. */
function sameStoredCells(a: ReadonlyArray<StoredCell>, b: ReadonlyArray<StoredCell>): boolean {
  const numbers = (cell: StoredCell): string => `${intOf(cell.arfcn) ?? cell.arfcn}/${intOf(cell.pci) ?? cell.pci}`;
  return a.length === b.length && a.every((cell, i) => {
    const other = b[i];
    return other !== undefined && numbers(cell) === numbers(other) && (cell.act === "" || other.act === "" || cell.act === other.act);
  });
}

const samePlace = (a: CellPlace, b: CellPlace): boolean => a.enabled === b.enabled && sameStoredCells(a.cells, b.cells);

/** `act`: `1` an LTE cell, `2` a 5G one. */
const actOf = (rat: DriverRat): string => (rat === "LTE" ? "1" : "2");
const ratOfAct = (act: string): DriverRat | null => (act === "1" ? "LTE" : act === "2" ? "NR" : null);

/** What a place locks on each radio; `null` where its answer does not say. */
function cellStatesOf(place: CellPlace): { lteCell: CellLockState | null; nrCell: CellLockState | null } {
  if (place.enabled === false) return { lteCell: { locked: false }, nrCell: { locked: false } };
  const first = place.cells[0];
  if (place.enabled === null || !first) return { lteCell: null, nrCell: null };
  // By the router's own word where every cell has it (a list may then hold both radios), else by the first channel
  const named = place.cells.every((cell) => ratOfAct(cell.act) !== null);
  const channelRat = (cell: StoredCell): DriverRat | null => ratOfAct(cell.act) ?? ratOfChannel(arfcnOf(cell.arfcn, "NR"));
  const lead = channelRat(first);
  // An active list with no identifiable radio cannot confirm that either side is unlocked. Do not
  // silently drop malformed candidates.
  if (!named && (lead === null || !place.cells.every((cell) => channelRat(cell) === lead || (cell.act === "" && intOf(cell.arfcn) === null)))) return { lteCell: null, nrCell: null };
  const side = (rat: DriverRat): CellLockState => {
    const [head, ...rest] = place.cells.filter((cell) => (named ? ratOfAct(cell.act) : lead) === rat).map((cell) => ({ arfcn: intOf(cell.arfcn), pci: pciOf(cell.pci, rat) }));
    return head ? { locked: true, arfcn: head.arfcn, pci: head.pci, band: null, ...(rest.length > 0 ? { others: rest } : {}) } : { locked: false };
  };
  return { lteCell: side("LTE"), nrCell: side("NR") };
}

/** The lock over every place a router has: the one that holds cells, else unlocked where any says so. */
function heldPlace(places: ReadonlyMap<CellForm, CellPlace>): CellForm | null {
  return CELL_FORMS.find((form) => places.get(form)?.enabled === true && (places.get(form)?.cells.length ?? 0) > 0) ?? null;
}

function lockStateOf(bandLock: Record<string, unknown>, place: CellPlace, network: Record<string, unknown>): DriverLockState {
  const enabled = textOf(bandLock["lockBandEnable"]);
  return {
    lteBands: enabled === "0" ? "all" : enabled === "1" ? bandListOf(bandLock["LTELockBAND"]) : null,
    nrBands: enabled === "0" ? "all" : enabled === "1" ? bandListOf(bandLock["NRLockBAND"]) : null,
    ...cellStatesOf(place),
    networkMode: fiberhomeModeOf(network),
    supportedLte: null,
    supportedNr: null,
  };
}

export function parseFiberhomeLockState(bandLock: Record<string, unknown>, cellLock: Record<string, unknown>, network: Record<string, unknown>, listModel: boolean): DriverLockState {
  return lockStateOf(bandLock, listModel ? listPlace(cellLock) : singlePlace(cellLock), network);
}

/** The bands of both radios a lock writes, checked before anything is sent: both series take them in one request. */
function bandsToLock(target: DriverBandLockTarget, before: DriverLockState): { lte: number[] | "all"; nr: number[] | "all" } {
  if (before.lteCell?.locked === true || before.nrCell?.locked === true) throw new CpeControlValidationError("This router cannot lock bands while a cell is locked: unlock the cell first");
  const lte = target.lte === "all" ? "all" : checkLockBands("LTE", target.lte, null);
  const nr = target.nr === null ? before.nrBands : target.nr === "all" ? "all" : checkLockBands("NR", target.nr, null);
  if (nr === null) throw new CpeControlValidationError("The router did not say which NR bands are locked: choose the NR bands too");
  return { lte, nr };
}

/** A node write's answer: `success` or `result`; anything that says neither is left to the read-back. */
function checkNodeWrite(answer: unknown, method: string): void {
  if (!isPlainObject(answer)) return;
  const success = answer["success"];
  const result = textOf(answer["result"]);
  if (success !== false && success !== "false" && success !== "0" && success !== 0 && (result === null || result === "0") && !Object.hasOwn(answer, "ERRORSTATUS")) return;
  throw new CpeApiError(result !== null && result !== "0" && /^-?\d{1,8}$/.test(result) ? result : "refused", `${method}: the router refused the write`);
}

/** The command that puts a cell into each place, as the write's record names it. */
const CELL_COMMANDS: Readonly<Record<CellForm, string>> = { nodes: "add_set_xmlnode", list: "app_set_cell_list", single: "app_set_lockcell" };

/** The router's own page waits this long before it shows a cell lock it has just written; a Pro router may lag as much with any node. */
const NODE_SHOWS_MS = 800;

class FiberhomeSession implements DriverSessionHandle {
  readonly singleCellSlot = true;
  readonly family = FAMILY;
  readonly #http: LanHttp;
  #base: Record<string, unknown> | null = null;
  /** The places this router keeps a cell lock in, as last read; found by the session's first reading of the locks. */
  #places: Map<CellForm, CellPlace> | null = null;
  #open = true;

  constructor(http: LanHttp) {
    this.#http = http;
  }

  get open(): boolean {
    return this.#open;
  }

  #guard(): void {
    if (!this.#open) throw new DriverSessionClosedError();
  }

  async #baseInfo(): Promise<Record<string, unknown>> {
    this.#guard();
    const answer = await toolGet(this.#http, "app_get_base_info");
    if (!isPlainObject(answer)) throw new CpeAnswerFormatError("app_get_base_info: not an object");
    this.#base = answer;
    return answer;
  }

  /** The LG6151M locks cells through a list; another model is asked which places it has. */
  async #listModel(): Promise<boolean> {
    const base = this.#base ?? (await this.#baseInfo());
    return textOf(base["modelName"]) === "LG6151M";
  }

  async identify(): Promise<DriverIdentity> {
    const base = this.#base ?? (await this.#baseInfo());
    return { model: labelOf(base["modelName"]), softwareVersion: labelOf(base["Software_version"]), hardwareVersion: null };
  }

  async telemetry(): Promise<DriverTelemetry> {
    const read = parseFiberhomeTelemetry(await this.#baseInfo()).telemetry;
    // Airplane mode and the connection ride on the same session; a firmware without a call keeps the other readings
    const airplane = await toolGet(this.#http, "app_get_airplane").catch(() => null);
    const header = await this.#http.getJson(WEB, { query: [["ajaxmethod", "get_header_info"]], referer: GET_REFERER }).catch(() => null);
    if (header !== null) this.#http.saw(`${FAMILY} get_header_info`, header);
    const airplaneMode = fiberhomeAirplaneOf(airplane);
    const connected = fiberhomeConnectedOf(header);
    const carriers = parseFiberhomeCarriers(await web(this.#http, "get_xml_childnode_value", SCC_QUERY, "carriers").catch(() => null), read);
    const t = { ...read, carriers, ...(connected === null ? {} : { wan: { ...read.wan, connected } }) };
    return airplaneMode === null ? t : { ...t, status: { airplaneMode } };
  }

  async neighbours(): Promise<DriverNeighbour[]> {
    return parseFiberhomeTelemetry(await this.#baseInfo()).neighbours;
  }

  async lockState(): Promise<DriverLockState> {
    this.#guard();
    const listModel = await this.#listModel();
    const bandLock = await tool(this.#http, "app_get_lockband", null);
    const places = this.#places ? await this.#knownPlaces(this.#places) : await this.#findPlaces(listModel);
    this.#places = places;
    const network = await tool(this.#http, "app_get_network_info", null);
    // Unlocked where any place says so; an empty list left switched on locks nothing and says nothing
    const held = heldPlace(places) ?? [...places.keys()].find((form) => places.get(form)?.enabled === false) ?? [...places.keys()][0];
    return lockStateOf(bandLock, (held && places.get(held)) ?? { enabled: null, cells: [] }, network);
  }

  async #readPlace(form: CellForm): Promise<CellPlace> {
    if (form === "list") return listPlace(await tool(this.#http, "app_get_cell_list", null));
    if (form === "single") return singlePlace(await tool(this.#http, "app_get_lockcell", null));
    const enabled = switchOf(fieldOf(await web(this.#http, "get_value_by_xmlnode", { LockEnable: LOCK_ENABLE }, "cell lock"), "LockEnable"));
    return { enabled, cells: await readCellRows((method, data) => web(this.#http, method, data, "cell lock")) };
  }

  /** The places that answer with a lock's switch. A model with none of them is read as the single cell, as its answer stands. */
  async #findPlaces(listModel: boolean): Promise<Map<CellForm, CellPlace>> {
    if (listModel) return new Map([["list", await this.#readPlace("list")]]);
    const found = new Map<CellForm, CellPlace>();
    let single: { place: CellPlace } | { error: unknown };
    try {
      single = { place: await this.#readPlace("single") };
    } catch (error) {
      single = { error };
    }
    if ("place" in single && single.place.enabled !== null) found.set("single", single.place);
    for (const form of ["list", "nodes"] as const) {
      const place = await this.#readPlace(form).catch(() => null);
      if (place && place.enabled !== null) found.set(form, place);
    }
    if (found.size > 0) return found;
    if ("error" in single) throw single.error;
    return new Map([["single", single.place]]);
  }

  /** The same places once more: one that no longer answers fails the reading, so a read-back never goes by the others alone. */
  async #knownPlaces(known: ReadonlyMap<CellForm, CellPlace>): Promise<Map<CellForm, CellPlace>> {
    const read = new Map<CellForm, CellPlace>();
    for (const form of known.keys()) read.set(form, await this.#readPlace(form));
    return read;
  }

  /** A write; the router answers with a status object whose success it does not mark, so it is read back. */
  async #write(check: WriteCheck, method: string, dataObj: Record<string, unknown>): Promise<void> {
    this.#guard();
    noteSent(check, FAMILY, method);
    await tool(this.#http, method, dataObj);
  }

  async setBandLock(target: DriverBandLockTarget, check: WriteCheck): Promise<void> {
    const before = await this.lockState();
    target.restore?.recheck(before);
    const { lte, nr } = bandsToLock(target, before);
    const none = lte === "all" && nr === "all";
    if (!target.keepLte || target.nr !== null) {
      await this.#write(check, "app_set_lockband", {
        lockBandEnable: none ? "0" : "1",
        LTELockBAND: lte === "all" ? "" : bandsToList(lte, ","),
        NRLockBAND: nr === "all" ? "" : bandsToList(nr, ","),
      });
      acceptedLockStep(check, "lteBands", "nrBands");
    }
    if (target.networkMode !== null) await this.#write(check, "app_set_network_info", { ...MODES[target.networkMode] });
    settleBandLock(check, { lte, nr: target.nr === null ? null : nr, networkMode: target.networkMode }, await this.lockState().catch(() => null));
  }

  async setCellLock(target: DriverCellLockTarget, check: WriteCheck): Promise<void> {
    const t = checkCellLock(target);
    const before = await this.lockState();
    if (before.lteBands !== "all" || before.nrBands !== "all") throw new CpeControlValidationError("This router cannot lock a cell while bands are locked: unlock the bands first");
    const cell: StoredCell = { act: actOf(t.rat), arfcn: String(t.arfcn), pci: String(t.pci), row: null };
    const places = this.#places ?? new Map<CellForm, CellPlace>();
    // A lock that is on says which place this router uses; a place it did not answer for is not written
    // blind, since nothing could be put back there
    const held = heldPlace(places);
    const forms = held ? [held] : CELL_FORMS.filter((form) => places.has(form));
    const [only] = forms;
    // The list and the single cell are one request each. The page's table takes several, and what the
    // first of them took away is put back where a later one fails
    if (forms.length <= 1 && only !== "nodes") await this.#putCells(check, only ?? "single", { enabled: true, cells: [cell] });
    else {
      const sent = await this.#cellLockInForms(check, cell, forms, places);
      if (sent.took === null) return settleCellLock(check, t, null);
      // Not taken: the run's own last reading says so, with no time spent on reading every place again
      if (!sent.took) return settleCellLock(check, t, { ...before, ...cellStatesOf(sent.state) });
    }
    settleCellLock(check, t, await this.lockState().catch(() => null));
  }

  /** The cell lock's written forms in turn, each read back in its own place. */
  async #cellLockInForms(check: WriteCheck, cell: StoredCell, names: ReadonlyArray<CellForm>, places: ReadonlyMap<CellForm, CellPlace>): Promise<FormsResult<CellPlace, CellForm>> {
    const forms = names.map((name) => {
      const before = places.get(name) ?? { enabled: null, cells: [] };
      const own: FormReadBack<CellPlace> = {
        read: async () => await this.#readPlace(name).catch(() => null),
        unchanged: (place) => samePlace(place, before),
        unclear: (place) => place.enabled === null || (place.enabled && place.cells.some((c) => c.arfcn === "" || c.pci === "")),
        restore: async () => await this.#putCells(check, name, before),
      };
      return {
        name,
        endpoint: `${FAMILY}:${CELL_COMMANDS[name]}`,
        send: async () => await this.#putCells(check, name, { enabled: true, cells: [cell] }),
        took: (place: CellPlace) => samePlace(place, { enabled: true, cells: [cell] }),
        own,
      };
    });
    const [first] = forms;
    if (!first) throw new Error("A cell lock needs a place to write it to");
    return await sendInForms<CellPlace, CellForm>({
      ...first.own,
      endpoint: first.endpoint,
      check,
      forms: formsInOrder(check, "cell-lock", forms),
      onForm: tookForm(check, "cell-lock"),
      settle: { reads: 2, pause: () => this.#http.sleep(NODE_SHOWS_MS) },
    });
  }

  /** Put a lock into one of the places, as that place is written. */
  async #putCells(check: WriteCheck, form: CellForm, wanted: CellPlace): Promise<void> {
    const on = wanted.enabled ? "1" : "0";
    if (form === "list") return await this.#write(check, "app_set_cell_list", { enable: on, lock_cell: wanted.cells.map(({ act, arfcn, pci }) => ({ ...(act === "" ? {} : { act }), arfcn, pci })) });
    if (form === "single") {
      const cell = wanted.cells[0];
      return await this.#write(check, "app_set_lockcell", { LockCellEnable: on, LockAct: cell?.act ?? "1", LockArfcn: cell?.arfcn ?? "0", LockPci: cell?.pci ?? "" });
    }
    await putCellRows(() => this.#readPlace("nodes"), (method, data) => this.#writeNode(check, method, data), wanted);
  }

  async #switchNodes(check: WriteCheck, on: boolean): Promise<void> {
    await this.#writeNode(check, "set_value_by_xmlnode", cellSwitch(on));
  }

  /** A write of the web page's own endpoint. */
  async #writeNode(check: WriteCheck, method: string, dataObj: Record<string, unknown>): Promise<void> {
    this.#guard();
    noteSent(check, FAMILY, method);
    checkNodeWrite(await web(this.#http, method, dataObj), method);
  }

  /** Several cells at once: the LG6151M's cell list (`app_set_cell_list`); a model with the single lock refuses before sending. */
  async setCellLocks(targets: ReadonlyArray<DriverCellLockTarget>, check: WriteCheck): Promise<void> {
    const checked = targets.map((target) => checkCellLock(target));
    if (!(await this.#listModel())) throw new CpeControlValidationError("This model locks one cell at a time");
    const before = await this.lockState();
    if (before.lteBands !== "all" || before.nrBands !== "all") throw new CpeControlValidationError("This router cannot lock a cell while bands are locked: unlock the bands first");
    await this.#write(check, "app_set_cell_list", { enable: "1", lock_cell: checked.map((cell) => ({ act: actOf(cell.rat), arfcn: String(cell.arfcn), pci: String(cell.pci) })) });
    settleCellLocks(check, checked, await this.lockState().catch(() => null));
  }

  async unlockAll(check: WriteCheck, restore?: DriverRestore, canResetMode = () => true): Promise<void> {
    const before = await this.lockState();
    const list = await this.#listModel();
    const places = this.#places ?? new Map<CellForm, CellPlace>();
    // Only the single cell is taken off one radio at a time
    const held = heldPlace(places);
    restore?.recheck(before, list || (held !== null && held !== "single") ? undefined : "single-radio");
    const cells = restore?.cells;
    if (!cells && (before.lteBands !== "all" || before.nrBands !== "all")) {
      await this.#write(check, "app_set_lockband", { lockBandEnable: "0", LTELockBAND: "", NRLockBAND: "" });
      acceptedLockStep(check, "lteBands", "nrBands");
    }
    let wrote = false;
    for (const form of CELL_FORMS.filter((name) => places.has(name))) {
      // A firmware may show one lock in several places: taken off in one, it is off in the next
      const place = wrote ? await this.#readPlace(form).catch(() => places.get(form)) : places.get(form);
      if (!place || place.enabled === false) continue;
      const now = cellStatesOf(place);
      const lte = (!cells || cells.includes("LTE")) && now.lteCell?.locked !== false;
      const nr = (!cells || cells.includes("NR")) && now.nrCell?.locked !== false;
      if (!lte && !nr) continue;
      wrote = true;
      if (form === "single") {
        if (lte) {
          await this.#write(check, "app_set_lockcell", { LockCellEnable: "0", LockAct: "1", LockArfcn: "0", LockPci: "" });
          acceptedLockStep(check, "lteCell");
        }
        if (nr) {
          await this.#write(check, "app_set_lockcell", { LockCellEnable: "0", LockAct: "2", LockArfcn: "0", LockPci: "" });
          acceptedLockStep(check, "nrCell");
        }
        continue;
      }
      if (form === "list") await this.#putCells(check, "list", { enabled: false, cells: [] });
      else await this.#switchNodes(check, false);
      acceptedLockStep(check, "lteCell", "nrCell");
    }
    const resetMode = !cells && before.networkMode !== null && before.networkMode !== "auto" && canResetMode();
    if (resetMode) await this.#write(check, "app_set_network_info", { ...MODES.auto });
    settleUnlock(check, await this.lockState().catch(() => null), { nr: true, mode: resetMode, cells });
  }

  /**
   * The cellular settings its notes define: the network mode (`app_set_network_info`, the four pairs
   * of table 3.1) and airplane mode (`app_set_airplane` with `airplaneOn`), each read back with its
   * own query.
   */
  readonly cellular: DriverCellular = {
    read: async () => {
      this.#guard();
      return { networkMode: cellularModeOf(await tool(this.#http, "app_get_network_info", null)) };
    },
    setNetworkMode: async (mode, check) => {
      const pair = Object.hasOwn(MODES, mode) ? MODES[mode as DriverNetworkMode] : undefined;
      if (pair === undefined) throw new CpeControlValidationError(`This router has no "${mode}" network mode`);
      await this.#write(check, "app_set_network_info", { ...pair });
      const after = await tool(this.#http, "app_get_network_info", null).catch(() => null);
      settleCheck(check, after === null ? null : fiberhomeModeOf(after) === mode);
    },
    setAirplaneMode: async (enabled, check) => {
      await this.#write(check, "app_set_airplane", { airplaneOn: enabled ? "1" : "0" });
      const after = fiberhomeAirplaneOf(await toolGet(this.#http, "app_get_airplane").catch(() => null));
      settleCheck(check, after === null ? null : after === enabled);
    },
  };

  /** SMS on the web page's endpoint, in this session. */
  readonly sms: DriverSms = {
    keepsSent: true,
    list: async () => (await this.#smsConversations()).flatMap((c) => c.messages),
    // Counted from the listing, which holds everything: the poll and a sync count the same way
    counters: async (listed) => countListed(listed ?? (await this.#smsConversations()).flatMap((c) => c.messages), 0, { unread: true }),
    send: (phone, content, check, options) => this.#smsSend(phone, content, check, options),
    markRead: (indices, check) => this.#smsMarkRead(indices, check),
    delete: (indices, check) => this.#smsDelete(indices, check),
    deleteScope: "conversation",
  };

  async #smsConversations(): Promise<FiberhomeConversation[]> {
    this.#guard();
    const answer = await web(this.#http, "get_sms_data", null);
    if (!isPlainObject(answer)) throw new CpeAnswerFormatError("get_sms_data: not an object");
    return parseFiberhomeSms(answer);
  }

  /**
   * `send_msg`, once. The router says nothing FengSui knows of the outcome, so the listing after it
   * is asked: a sent message to this number with this text that was not there before means it went out.
   */
  async #smsSend(phone: string, content: string, check: WriteCheck, options: DriverSmsSendOptions): Promise<DriverSmsSendOutcome> {
    checkFiberhomeSmsText(content);
    const isNew = newlySent(phone, content, await this.#smsConversations());
    this.#guard();
    noteSent(check, FAMILY, "send_msg");
    await web(this.#http, "send_msg", { recv_number: phone, encode_schema: smsEncodingOf(content), content });
    options.onAccepted();
    const after = await this.#smsConversations().catch(() => null);
    return { state: after !== null && isNew(after) ? "sent" : "unconfirmed", code: null };
  }

  /** A received message is opened by its node (`SMS_Recv.SMS_RecvMsg.<n>.isOpened`); sent ones have nothing to mark. */
  async #smsMarkRead(indices: ReadonlyArray<number>, check: WriteCheck): Promise<void> {
    const received = storedIndices(indices).filter((handle) => handle < SMS_SENT_HANDLE_BASE);
    if (received.length === 0) return;
    this.#guard();
    const url: Record<string, string> = {};
    const value: Record<string, string> = {};
    for (const handle of received) {
      const key = `smsIsopend${handle - 1}`;
      url[key] = `InternetGatewayDevice.X_FH_MobileNetwork.SMS_Recv.SMS_RecvMsg.${handle - 1}.isOpened`;
      value[key] = "1";
    }
    noteSent(check, FAMILY, "set_value_by_xmlnode");
    await web(this.#http, "set_value_by_xmlnode", { url, value });
    settleSmsListing(check, await this.#smsConversations().then((list) => list.flatMap((c) => c.messages)).catch(() => null), received, "read");
  }

  /**
   * The router deletes a conversation at a time (`sms_del_session`), so a delete goes out only when
   * it names every message of each conversation it touches; anything less is refused before a write.
   */
  async #smsDelete(indices: ReadonlyArray<number>, check: WriteCheck): Promise<void> {
    const wanted = new Set(storedIndices(indices));
    const touched = (await this.#smsConversations()).filter((c) => c.messages.some((m) => wanted.has(m.index)));
    // Already gone from the router: nothing to send
    if (touched.length === 0) return;
    if (touched.some((c) => c.messages.some((m) => !wanted.has(m.index)))) {
      throw new CpeControlValidationError("This router deletes a whole conversation at a time: select every message of the conversation to delete it. Nothing was deleted");
    }
    if (touched.some((c) => !SAFE_SENDER.test(c.phone))) {
      throw new CpeControlValidationError("This router's delete names the conversation by its sender on a command line, and this sender's name has characters FengSui does not pass to it. Nothing was deleted");
    }
    this.#guard();
    noteSent(check, FAMILY, "sms_del_session");
    for (const conversation of touched) await web(this.#http, "sms_del_session", { del_phone: conversation.phone });
    settleSmsListing(check, await this.#smsConversations().then((list) => list.flatMap((c) => c.messages)).catch(() => null), [...wanted], "gone");
  }

  async reboot(check: WriteCheck): Promise<void> {
    await this.#write(check, "app_do_cmd", { key: "REBOOT_WEB" });
    settleRestart(check);
    this.#open = false;
  }

  async logout(): Promise<void> {
    if (!this.#open) return;
    this.#open = false;
    await tool(this.#http, "app_do_logout", null);
  }
}

export const fiberhomeProtocol: DriverProtocol = {
  family: FAMILY,

  async detect(http: LanHttp): Promise<boolean> {
    // The first series first (the request this driver always sent), then the Pro series' own path
    await freshSession(http).catch(() => proSessionId(http));
    return true;
  },

  async precheck(http: LanHttp): Promise<DriverPrecheck | null> {
    // The first series' session id, as always; a router without it is a Pro one, whose login answer
    // says who is signed in (no login-free status is on record for it)
    const sid = await freshSession(http).catch(() => null);
    if (sid === null) {
      await proSessionId(http);
      SERIES.set(http, "pro");
      return null;
    }
    SERIES.set(http, "first");
    const status = await tool(http, "app_get_login_status", null, sid);
    const locked = textOf(status["lockstatus"]) === "1";
    return { occupied: textOf(status["login_status"]) === "1", locked: locked ? { waitSec: intOf(status["remaintime"]) } : null };
  },

  async login(http: LanHttp, credentials: DriverCredentials): Promise<DriverSessionHandle> {
    const series = SERIES.get(http) ?? ((await isFirstSeries(http)) ? "first" : "pro");
    if (series === "pro") return await proLogin(http, credentials);
    const answer = await tool(http, "app_do_login", { username: credentials.username || "admin", password: credentials.password });
    const result = textOf(answer["login_result"]);
    if (result === "0") return new FiberhomeSession(http);
    if (result === "1") {
      // Someone is signed in elsewhere: asked once more, without the password, before standing back for them
      const status = await tool(http, "app_get_login_status", null).catch(() => null);
      if (textOf(status?.["login_status"]) === "1") throw signedInElsewhere("another administrator is signed in");
      throw loginUnplaced("the router says someone else is signed in, and its status names no one");
    }
    if (result === "2") {
      const minutes = numberOf(answer["remaintime"]);
      throw loginLocked("the router has locked its login", minutes !== null && minutes >= 0 ? Math.round(minutes * 60) : null);
    }
    // This administrator is disabled: no other password would get in either
    if (result === "3") throw loginUnplaced("the router does not let this administrator sign in");
    if (result === "4") throw wrongPassword("the router refused the user name or password");
    throw loginUnplaced(`login answered ${result ?? "no result"}`);
  },
};

/** Which series the precheck of this session found (the login goes by it, without asking again). */
const SERIES = new WeakMap<LanHttp, "first" | "pro">();

/** The first series answers `/api/tmp/FHNCAPIS`; a router that does not is asked the Pro series' way. */
async function isFirstSeries(http: LanHttp): Promise<boolean> {
  try {
    await freshSession(http);
    return true;
  } catch {
    await proSessionId(http);
    return false;
  }
}

/** The Pro web login, once, with the key settled before the password goes out. */
async function proLogin(http: LanHttp, credentials: DriverCredentials): Promise<DriverSessionHandle> {
  const cipher = await proCipher(http);
  const answer = await proCall(http, cipher, PRO_LOGIN, "DO_WEB_LOGIN", { username: credentials.username || "admin", password: credentials.password });
  const result = textOf(fieldOf(answer, "result"));
  if (result === "0") return new FiberhomeProSession(http, cipher);
  if (result === "1") throw signedInElsewhere("another administrator is signed in");
  // Three wrong passwords in a row lock it for a minute
  if (result === "2") throw loginLocked("the router has locked its login", 60);
  if (result === "4") throw wrongPassword("the router refused the user name or password");
  // 3: this administrator is disabled; no other password would get in either
  throw loginUnplaced(`login answered ${result ?? "no result"}`);
}
