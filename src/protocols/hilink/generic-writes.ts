import { type ApnAuthMode, type ApnIpType, type ApnView, type CellularSettingsSnapshot, type NetworkMode, type OperatorChoice, type OperatorRat, type OperatorSelection, type UssdAnswer, type UssdRequest, isApnName, isPlmn } from "../../cellular.ts";
import type { EphemeralCpeSession } from "./client.ts";
import { CpeAnswerFormatError, CpeApiError } from "../../session-errors.ts";
import { CpeControlValidationError } from "../../control-error.ts";
import type { WanRepairSkipReason } from "../../cpe-domain.ts";
import { type WriteCheck, settleCheck, settleSearch } from "../../device-access.ts";
import { ALL_BANDS_64_HEX, hexToBands, isAllBands64 } from "../../band-mask.ts";
import { USSD_POLLS, USSD_POLL_MS, emptyUssd, settleUssd, ussdText } from "../ussd.ts";
import { MAX_SCAN_ROWS, operatorChoice } from "../at/common.ts";
import { bandsToHexMask } from "../../rf-bounds.ts";
import { getXmlBlocks, getXmlTag, getXmlTextPreserve } from "./xml.ts";

/**
 * The writes FengSui does on a HiLink router with the requests the interface notes give
 * (docs/dev/protocol.md appendix A.11 and A.12), nothing guessed: every write of a model nobody
 * verified (on by default, each can be turned off), and the cellular settings of every model, the
 * H168-383 included. Each one runs inside the write's own session
 * (the scheduler's `control`), is never retried, and fills a `WriteCheck`: the endpoints it posted to
 * and what reading them back in the same session showed (a redial and a reboot are left `pending`
 * for the polls that follow). A read-back that fails after the router took the write never fails
 * the write. The H168-383's own verified writes (locks, switches, reboot, redial) never come here:
 * they are the Huawei driver's (`src/drivers/huawei/requests.ts`).
 */

const NET_MODE = "/api/net/net-mode";
const DATA_SWITCH = "/api/dialup/mobile-dataswitch";
const RECONNECT = "/api/net/reconnect";
const DEVICE_CONTROL = "/api/device/control";

/** A tag read back after the write; `null` when the read-back failed or named nothing (never an error: the write is done). */
async function readBack(session: EphemeralCpeSession, apiPath: string, tag: string): Promise<string | null> {
  try {
    return getXmlTag(await session.get(apiPath), tag)?.trim() || null;
  } catch {
    return null;
  }
}

/** How long a `net-mode` write gets to show: read at once, then four more times 5 s apart (an H122-373 took up to about 20 s). */
const RADIO_SETTLE_MS = 5_000;
const RADIO_SETTLE_READS = 5;
/** The codes a `net-mode` write is on record answering with although it took (`-1` H155-381 and H165-383, `100006` H122-373). */
const MAYBE_TAKEN_CODES: ReadonlySet<string> = new Set(["-1", "100006"]);

/**
 * Write `net-mode` once and let the read-back decide. A code that can hide a success is not a refusal
 * until `tag` still reads as `before` once the radio had its time; then the router's own error is thrown.
 * `matches` says whether a value is the one asked for (`null`: it cannot tell). Resolves the last value read.
 */
async function writeNetMode(
  session: EphemeralCpeSession,
  fields: Record<string, string>,
  tag: "NetworkMode" | "LTEBand",
  before: string | null,
  matches: (read: string) => boolean | null
): Promise<{ read: string | null; match: boolean | null }> {
  let refusal: CpeApiError | null = null;
  try {
    await session.postXml(NET_MODE, fields);
  } catch (err) {
    if (!(err instanceof CpeApiError) || !MAYBE_TAKEN_CODES.has(err.code)) throw err;
    refusal = err;
  }
  let read: string | null = null;
  let match: boolean | null = null;
  for (let n = 0; n < RADIO_SETTLE_READS; n += 1) {
    if (n > 0) await session.waitForRadio(RADIO_SETTLE_MS);
    read = await readBack(session, NET_MODE, tag);
    match = read === null ? null : matches(read);
    if (match === true || (read !== null && match === null)) break;
    // An accepted write whose setting cannot be read is unknown, not slow
    if (read === null && !refusal) break;
  }
  if (refusal && (read === null || match === null || read.toLowerCase() === before?.toLowerCase())) throw refusal;
  return { read, match };
}

/**
 * What a band lock writes: these LTE bands, every band (`"all"`), or a mask saved before an AI
 * agent's test, written back as it was.
 */
export type GenericBandTarget = ReadonlyArray<number> | "all" | { savedMask: string; keepMatching?: boolean };

export interface GenericBandLockResult {
  /** The command was acknowledged, but the mask still matches the pre-write reading. */
  ignored?: true;
  /** A rejected release can leave a concrete setting even if the
   * preparation GET could not report the mask. */
  remainingMask?: string;
  /** The bands locked now (`"all"`: unlocked). */
  bands: number[] | "all";
  /** The LTE mask the router reported before the write, as A.11 writes it (`null`: none to read). */
  before: string | null;
}

/** An LTE mask as A.11 writes it (lowercase hex, no leading zeros), or `null` for anything else. */
function lteMask(raw: string | null): string | null {
  const text = (raw ?? "").trim();
  return /^[0-9A-Fa-f]{1,32}$/.test(text) ? BigInt(`0x${text}`).toString(16) : null;
}

/** The LTE mask the router reports now, as A.11 writes it (`null`: none to read). */
export async function readLteMask(session: EphemeralCpeSession): Promise<string | null> {
  return lteMask(getXmlTag(await session.get(NET_MODE), "LTEBand"));
}

/** The bands a mask locks: `"all"` for the all-bands mask or one with every advertised band on. */
export function bandsOfMask(mask: string, advertised: ReadonlyArray<number>): number[] | "all" {
  const bands = hexToBands(mask) ?? [];
  return isAllBands64(mask) || (advertised.length > 0 && advertised.every((band) => bands.includes(band))) ? "all" : bands;
}

/**
 * Lock the LTE bands (or unlock all with the all-bands mask, or write a saved mask back) with
 * `POST /api/net/net-mode`: `NetworkMode`, `NetworkBand` and `LTEBand` in that order, the first two
 * sent back exactly as the router reported them in this session, so only the LTE mask changes (a 5G
 * router that reports `networkOption` gets its mode's option field after them, `modeOptionOf`). Reads
 * the mask back: an unlock matches when the router reports the all-bands mask or every band it
 * advertises (with no advertised band to compare, any other mask says nothing).
 */
export async function genericBandLock(
  session: EphemeralCpeSession,
  check: WriteCheck,
  target: GenericBandTarget,
  advertised: ReadonlyArray<number>,
  verifyBefore?: ((mask: string) => void) | "require-mask",
  observeBefore?: (mask: string) => void
): Promise<GenericBandLockResult> {
  let mask: string;
  if (target === "all") {
    mask = ALL_BANDS_64_HEX;
  } else if ("savedMask" in target) {
    const saved = lteMask(target.savedMask);
    if (saved === null) throw new CpeControlValidationError("A saved LTE band mask must be hexadecimal");
    mask = saved;
  } else {
    mask = bandsToHexMask([...target]);
  }
  const current = await session.get(NET_MODE);
  const networkMode = (getXmlTag(current, "NetworkMode") ?? "").trim();
  const networkBand = (getXmlTag(current, "NetworkBand") ?? "").trim();
  if (!/^\d{2,8}$/.test(networkMode) || !/^[0-9A-Fa-f]{1,16}$/.test(networkBand)) {
    throw new CpeAnswerFormatError(`Unexpected ${NET_MODE} answer without a NetworkMode and NetworkBand to send back; refusing to write guessed values`);
  }
  const before = lteMask(getXmlTag(current, "LTEBand"));
  if (before && before !== "0") observeBefore?.(before);
  if (verifyBefore === "require-mask") {
    if (!before || before === "0") throw new CpeAnswerFormatError("The router did not report the LTE mask needed to recover a combined band lock. Nothing was written.");
  } else if (verifyBefore) {
    if (before === null) throw new CpeAnswerFormatError("The router did not report the LTE mask to check before restoring it");
    verifyBefore(before);
  }
  // A dual restore may already have put LTE back before the NR write failed.
  if (before && target !== "all" && "savedMask" in target && target.keepMatching && before === mask) {
    settleCheck(check, true);
    return { bands: bandsOfMask(mask, advertised), before };
  }
  check.endpoints.push(NET_MODE);
  const { read, match } = await writeNetMode(
    session,
    { NetworkMode: networkMode, NetworkBand: networkBand, LTEBand: mask, ...modeOptionOf(current) },
    "LTEBand",
    getXmlTag(current, "LTEBand")?.trim() ?? null,
    (value) => {
      if (!/^[0-9A-Fa-f]{1,32}$/.test(value)) return null;
      if (target !== "all") return BigInt(`0x${value}`) === BigInt(`0x${mask}`);
      const enabled = new Set(hexToBands(value) ?? []);
      return isAllBands64(value) ? true : advertised.length === 0 ? null : advertised.every((band) => enabled.has(band));
    }
  );
  settleCheck(check, match);
  // An accepted command can leave the earlier mask untouched. Keep the
  // mismatch in the write record, and the proven mask in the lock state.
  if (check.readback === "mismatch" && before && read && lteMask(read) === before) {
    return { bands: bandsOfMask(before, advertised), before, ignored: true };
  }
  if (target === "all" && check.readback !== "match") {
    const remaining = lteMask(read);
    if (remaining && remaining !== "0") return { bands: bandsOfMask(remaining, advertised), before, remainingMask: remaining };
  }
  return { bands: target === "all" ? "all" : "savedMask" in target ? bandsOfMask(mask, advertised) : [...target], before };
}

/** Switch mobile data (`POST /api/dialup/mobile-dataswitch`, `<dataswitch>`) and read the switch back. */
export async function genericMobileData(session: EphemeralCpeSession, check: WriteCheck, enabled: boolean): Promise<boolean> {
  check.endpoints.push(DATA_SWITCH);
  await session.postXml(DATA_SWITCH, { dataswitch: enabled ? 1 : 0 });
  const read = await readBack(session, DATA_SWITCH, "dataswitch");
  settleCheck(check, read === null ? null : read === (enabled ? "1" : "0"));
  return enabled;
}

/** Redial (`POST /api/net/reconnect`, `<ReconnectAction>1</ReconnectAction>`); the next polls check it. */
export async function genericReconnect(session: EphemeralCpeSession, check: WriteCheck): Promise<void> {
  check.endpoints.push(RECONNECT);
  await session.postXml(RECONNECT, { ReconnectAction: 1 });
  check.readback = "pending";
}

/**
 * Reboot (`POST /api/device/control`, `<Control>1</Control>`); the next polls check it. The same
 * endpoint resets the router to factory settings with `2`, backs it up with `3` and powers it off with
 * `4`: nothing but `1` is ever sent.
 */
export async function genericReboot(session: EphemeralCpeSession, check: WriteCheck): Promise<void> {
  check.endpoints.push(DEVICE_CONTROL);
  await session.postXml(DEVICE_CONTROL, { Control: 1 });
  check.readback = "pending";
}

/**
 * An experimental lock rollback must distinguish a missing switch from an unreadable one.
 * A fresh host check can replace missing WAN evidence, never the user's mobile data setting.
 * Redial and cellular recovery keep their existing tolerance for an unavailable switch.
 */
export async function readWanRepairBlockerTolerant(
  session: EphemeralCpeSession, lock?: { hostChecked: boolean }
): Promise<WanRepairSkipReason | "check_expired" | null> {
  try {
    const status = getXmlTag(await session.get("/api/monitoring/status"), "ConnectionStatus");
    if (status === "901") return "wan_up";
    if (lock && !lock.hostChecked && !status?.trim()) return "check_expired";
  } catch (err) {
    // Only the lock watch can provide independent, current evidence on a model with no status endpoint.
    if (!lock?.hostChecked || !(err instanceof CpeApiError) || err.code !== "100002") throw err;
  }
  let dataswitch: string | null = null;
  try {
    dataswitch = getXmlTag(await session.get(DATA_SWITCH), "dataswitch");
    if (lock && dataswitch !== "0" && dataswitch !== "1") return "check_expired";
  } catch (err) {
    if (!(err instanceof CpeApiError) || (lock && err.code !== "100002")) throw err;
  }
  return dataswitch === "0" ? "mobile_data_off" : null;
}

// ── Cellular settings (appendix A.12): the network mode, the operator, data roaming, the traffic counters, USSD ──

const NET_MODE_LIST = "/api/net/net-mode-list";
const REGISTER = "/api/net/register";
const PROFILES = "/api/dialup/profiles";
const PLMN_LIST = "/api/net/plmn-list";
const CONNECTION = "/api/dialup/connection";
const CLEAR_TRAFFIC = "/api/monitoring/clear-traffic";
const MODULE_SWITCH = "/api/global/module-switch";
const USSD_SEND = "/api/ussd/send";
const USSD_STATUS = "/api/ussd/status";
const USSD_GET = "/api/ussd/get";
export const NET_MODE_CONFIG = "/config/network/net-mode.xml";
const FEATURE_SWITCH = "/api/net/net-feature-switch";
const TRAFFIC = "/api/monitoring/traffic-statistics";

/**
 * How long the router may take to answer (it answers once it has done the work). The H168-383's own
 * page waits 240 s for an operator scan and for a selection, 90 s for a network mode; on 2026-11-13 it
 * took 76 s, 27 s and about one. The scheduler holds these sessions as long (`CONTROL_HOLD_MS`).
 */
export const OPERATOR_SCAN_TIMEOUT_MS = 240_000;
export const OPERATOR_SELECT_TIMEOUT_MS = 240_000;
export const NETWORK_MODE_TIMEOUT_MS = 90_000;

/** `NetworkMode` codes of the HiLink notes (library A §4.4): one or two two-digit access codes, most preferred first. */
const HILINK_MODE_CODES: Readonly<Partial<Record<NetworkMode, string>>> = { auto: "00", nr_sa: "08", nr_lte: "0803", lte: "03", lte_wcdma: "0302", wcdma: "02", gsm: "01" };

/** The mode a `NetworkMode` code stands for (`null`: a code FengSui has no mode for). */
export function hilinkModeOf(code: string | null | undefined): NetworkMode | null {
  const text = code?.trim();
  return (Object.entries(HILINK_MODE_CODES) as Array<[NetworkMode, string]>).find(([, value]) => value === text)?.[0] ?? null;
}

/**
 * The network modes of a 5G HiLink router whose `net-mode` answer reports `networkOption`, as its own
 * page writes them (the H168-383, firmware 4.4.0.1: developer mode → network mode, `js/networkmode.js`):
 * two fields only, `00` with `networkOption` (1 SA only, 0 NSA only, 2 SA and NSA) or `03` with
 * `LTEBandOption` (0 4G only, 2 TDD only, 1 FDD only). The page offers the ones `net-mode.xml` lists in
 * `net_mode_list`, by these numbers (`page`). On the H168-383 every other form was refused with -1,
 * the three fields of `HILINK_MODE_CODES` included (2026-11-13).
 */
export const OPTION_MODES: ReadonlyArray<{ mode: NetworkMode; page: string; networkMode: "00" | "03"; tag: "networkOption" | "LTEBandOption"; value: string }> = [
  { mode: "nr_sa", page: "0", networkMode: "00", tag: "networkOption", value: "1" },
  { mode: "nr_nsa", page: "1", networkMode: "00", tag: "networkOption", value: "0" },
  { mode: "auto", page: "2", networkMode: "00", tag: "networkOption", value: "2" },
  { mode: "lte", page: "3", networkMode: "03", tag: "LTEBandOption", value: "0" },
  { mode: "lte_tdd", page: "4", networkMode: "03", tag: "LTEBandOption", value: "2" },
  { mode: "lte_fdd", page: "5", networkMode: "03", tag: "LTEBandOption", value: "1" },
];

/** A `net-mode` answer of the two-field kind: it reports `networkOption`. */
export function usesModeOption(netMode: string | null): netMode is string {
  return netMode !== null && getXmlTag(netMode, "networkOption") !== null;
}

/** The mode a two-field router is in: `00` by its `networkOption`, `03` by its `LTEBandOption` (`null`: a combination its page has no option for). */
export function optionModeOf(netMode: string): NetworkMode | null {
  const code = getXmlTag(netMode, "NetworkMode")?.trim();
  return OPTION_MODES.find((o) => o.networkMode === code && getXmlTag(netMode, o.tag)?.trim() === o.value)?.mode ?? null;
}

/** The modes a two-field router's page offers: the `net_mode_list` of its `net-mode.xml` (none without the list). */
export function optionModesOffered(config: string | null): NetworkMode[] {
  const list = config === null ? null : getXmlTag(config, "net_mode_list");
  if (!list) return [];
  const pages = new Set(list.split(";").map((page) => page.trim()));
  return OPTION_MODES.filter((o) => pages.has(o.page)).map((o) => o.mode);
}

/**
 * What a write of a two-field router's `net-mode` carries of its mode after `NetworkMode`,
 * `NetworkBand` and `LTEBand`: `networkOption` in `00`, `LTEBandOption` in `03`, as it reported them
 * (without it the H168-383 refuses the write with -1; with it a band lock keeps the mode, 2026-11-13).
 * Nothing on a router that does not report `networkOption`.
 */
export function modeOptionOf(netMode: string): Record<string, string> {
  if (!usesModeOption(netMode)) return {};
  const tag = getXmlTag(netMode, "NetworkMode")?.trim() === "03" ? "LTEBandOption" : "networkOption";
  const value = getXmlTag(netMode, tag)?.trim() ?? "";
  return /^\d{1,2}$/.test(value) ? { [tag]: value } : {};
}

/**
 * The modes a router offers, from the access codes its `net-mode-list` names (`<AccessList><Access>`):
 * a single code when it is listed, a pair when the pair or both of its halves are. No list, no mode.
 */
export function hilinkModesOffered(netModeList: string | null): NetworkMode[] {
  if (netModeList === null) return [];
  const access = new Set(getXmlBlocks(getXmlBlocks(netModeList, "AccessList")[0] ?? "", "Access").map((code) => code.trim()));
  const listed = (code: string): boolean => access.has(code) || (code.length === 4 && access.has(code.slice(0, 2)) && access.has(code.slice(2)));
  return (Object.entries(HILINK_MODE_CODES) as Array<[NetworkMode, string]>).filter(([, code]) => listed(code)).map(([mode]) => mode);
}

/** A GET of the tolerant kind: the answer, or `null` when the router answers with an error code (a broken session still throws). */
export async function getOrNull(session: EphemeralCpeSession, apiPath: string): Promise<string | null> {
  try {
    return await session.get(apiPath);
  } catch (err) {
    if (err instanceof CpeApiError) return null;
    throw err;
  }
}

/** What `net/register` reports: how the operator is chosen (`Mode` 0 automatic, 1 manual) and the operator it is kept on. */
function registrationOf(xml: string | null): { selection: "auto" | "manual" | null; plmn: string | null } | null {
  if (xml === null) return null;
  const mode = getXmlTag(xml, "Mode")?.trim();
  const plmn = getXmlTag(xml, "Plmn")?.trim() ?? "";
  return { selection: mode === "0" ? "auto" : mode === "1" ? "manual" : null, plmn: isPlmn(plmn) ? plmn : null };
}

/** `iptype` of a HiLink dial-up profile (0 IPv4, 1 IPv6, 2 both). */
const HILINK_IP_TYPES: Readonly<Record<string, ApnIpType>> = { "0": "ipv4", "1": "ipv6", "2": "ipv4v6" };
/** `AuthMode` (0 the router chooses, 1 PAP, 2 CHAP): only the two it names are a mode. */
const HILINK_AUTH: Readonly<Record<string, ApnAuthMode>> = { "1": "pap", "2": "chap" };

/**
 * The access point in use, from `GET /api/dialup/profiles`: the profile `CurrentProfile` names (else
 * the first valid one). `ApnIsStatic` 1 is an access point set by hand. Only whether a user name is
 * set is kept; the name and the password never leave this function. `null`: no answer, or no profile.
 */
export function hilinkApnOf(xml: string | null): ApnView | null {
  if (xml === null) return null;
  const current = getXmlTag(xml, "CurrentProfile")?.trim() ?? null;
  const profiles = getXmlBlocks(xml, "Profile").slice(0, 32);
  const profile = profiles.find((p) => getXmlTag(p, "Index")?.trim() === current) ?? profiles.find((p) => getXmlTag(p, "IsValid")?.trim() === "1");
  if (!profile) return null;
  const apn = getXmlTag(profile, "ApnName")?.trim() ?? "";
  const statik = getXmlTag(profile, "ApnIsStatic")?.trim();
  const username = getXmlTag(profile, "Username");
  return {
    mode: statik === "1" ? "manual" : statik === "0" ? "auto" : null,
    apn: isApnName(apn) ? apn : null,
    ipType: HILINK_IP_TYPES[getXmlTag(profile, "iptype")?.trim() ?? ""] ?? null,
    auth: HILINK_AUTH[getXmlTag(profile, "AuthMode")?.trim() ?? ""] ?? null,
    hasUsername: username === null ? null : username.trim() !== "",
  };
}

type ModeSettings = NonNullable<CellularSettingsSnapshot["networkMode"]>;

/** The mode in use and the modes to choose from; `readOption` reads them on a router of the two-field kind. */
export async function readModeSettings(
  session: EphemeralCpeSession,
  readOption: (netMode: string) => Promise<ModeSettings> = async (netMode) => ({ options: optionModesOffered(await getOrNull(session, NET_MODE_CONFIG)), current: optionModeOf(netMode) })
): Promise<ModeSettings | null> {
  const netMode = await getOrNull(session, NET_MODE);
  // A router of the two-field kind names its modes in its page's own list, by its own codes
  if (usesModeOption(netMode)) return await readOption(netMode);
  const options = hilinkModesOffered(await getOrNull(session, NET_MODE_LIST));
  return netMode === null && options.length === 0 ? null : { current: netMode === null ? null : hilinkModeOf(getXmlTag(netMode, "NetworkMode")), options };
}

/** The cellular settings a HiLink model nobody verified reports; a part it answers with an error code is `null`. */
export async function genericCellularRead(session: EphemeralCpeSession, readMode: (session: EphemeralCpeSession) => Promise<CellularSettingsSnapshot["networkMode"]> = (s) => readModeSettings(s)): Promise<Omit<CellularSettingsSnapshot, "capturedAtIso" | "capturedAtMs">> {
  const networkMode = await readMode(session);
  const connection = await getOrNull(session, CONNECTION);
  const roaming = connection === null ? null : getXmlTag(connection, "RoamAutoConnectEnable")?.trim();
  return {
    networkMode,
    simSlots: null,
    operator: registrationOf(await getOrNull(session, REGISTER)),
    apn: hilinkApnOf(await getOrNull(session, PROFILES)),
    dataLimit: null,
    dataRoaming: roaming === "1" ? true : roaming === "0" ? false : null,
  };
}

/**
 * Switch the network mode with `POST /api/net/net-mode`: the mode's code, with `NetworkBand` and
 * `LTEBand` sent back exactly as the router reported them in this session, so only the mode changes.
 * A router of the two-field kind (`usesModeOption`) gets the two fields its own page sends instead
 * (`OPTION_MODES`), through `writeOption` where the caller brings its own. Only a mode the router's own
 * list names is sent. Resolves the mode it had (`null`: none read).
 */
export async function genericNetworkMode(
  session: EphemeralCpeSession,
  check: WriteCheck,
  mode: NetworkMode,
  writeOption: (current: string, modeList: string | null) => Promise<NetworkMode | null> = (current) => optionNetworkMode(session, check, mode, current)
): Promise<NetworkMode | null> {
  const modeList = await getOrNull(session, NET_MODE_LIST);
  const offered = hilinkModesOffered(modeList);
  const current = await session.get(NET_MODE);
  if (usesModeOption(current)) return await writeOption(current, modeList);
  const code = HILINK_MODE_CODES[mode];
  if (code === undefined || !offered.includes(mode)) {
    throw new CpeControlValidationError(`This router offers no "${mode}" network mode (it offers ${offered.join(", ") || "none FengSui can read"})`);
  }
  const networkBand = (getXmlTag(current, "NetworkBand") ?? "").trim();
  const lteBand = (getXmlTag(current, "LTEBand") ?? "").trim();
  if (!/^[0-9A-Fa-f]{1,16}$/.test(networkBand) || !/^[0-9A-Fa-f]{1,32}$/.test(lteBand)) {
    throw new CpeAnswerFormatError(`Unexpected ${NET_MODE} answer without a NetworkBand and LTEBand to send back; refusing to write guessed values`);
  }
  check.endpoints.push(NET_MODE);
  const before = getXmlTag(current, "NetworkMode")?.trim() ?? null;
  const { match } = await writeNetMode(session, { NetworkMode: code, NetworkBand: networkBand, LTEBand: lteBand }, "NetworkMode", before, (read) => read === code);
  settleCheck(check, match);
  return hilinkModeOf(getXmlTag(current, "NetworkMode"));
}

/** `genericNetworkMode` on a router of the two-field kind: only a mode its page lists, read back by both fields. */
async function optionNetworkMode(session: EphemeralCpeSession, check: WriteCheck, mode: NetworkMode, current: string): Promise<NetworkMode | null> {
  const offered = optionModesOffered(await getOrNull(session, NET_MODE_CONFIG));
  const option = OPTION_MODES.find((o) => o.mode === mode);
  if (option === undefined || !offered.includes(mode)) {
    throw new CpeControlValidationError(`This router offers no "${mode}" network mode (it offers ${offered.join(", ") || "none FengSui can read"})`);
  }
  check.endpoints.push(NET_MODE);
  await session.postXml(NET_MODE, { NetworkMode: option.networkMode, [option.tag]: option.value }, NETWORK_MODE_TIMEOUT_MS);
  const read = await getOrNull(session, NET_MODE).catch(() => null);
  settleCheck(check, read === null ? null : optionModeOf(read) === mode);
  return optionModeOf(current);
}

/**
 * Search for networks (`GET /api/net/plmn-list`): the router answers once it has searched, and may
 * drop the data connection meanwhile. Each `<Network>` names `State`, `FullName` / `ShortName`,
 * `Numeric` and `Rat`, as `net/current-plmn` does for the one in use.
 */
export async function genericScanOperators(session: EphemeralCpeSession, check: WriteCheck): Promise<OperatorChoice[]> {
  check.endpoints.push(PLMN_LIST);
  const xml = await session.get(PLMN_LIST, {}, OPERATOR_SCAN_TIMEOUT_MS);
  const found: OperatorChoice[] = [];
  for (const network of getXmlBlocks(xml, "Network").slice(0, MAX_SCAN_ROWS)) {
    const choice = operatorChoice(getXmlTag(network, "State"), getXmlTag(network, "FullName") ?? getXmlTag(network, "ShortName"), getXmlTag(network, "Numeric"), getXmlTag(network, "Rat"));
    if (choice) found.push(choice);
  }
  settleSearch(check, found.length);
  return found;
}

/** `Rat` of `net/register` as the reference project gives it: 2G, 3G and 4G; anything else is left to the router (`""`). */
const REGISTER_RATS: Readonly<Partial<Record<OperatorRat, string>>> = { "2G": "0", "3G": "2", "4G": "7" };

/**
 * Keep the router on one operator's network, or hand the choice back (`POST /api/net/register`:
 * `Mode` 1 with `Plmn` and `Rat`, or `Mode` 0 with both empty). The router answers once it has
 * registered (27 s on the H168-383): it is given `OPERATOR_SELECT_TIMEOUT_MS`. Resolves how it chose before.
 */
export async function genericSelectOperator(session: EphemeralCpeSession, check: WriteCheck, selection: OperatorSelection): Promise<OperatorSelection | null> {
  const before = registrationOf(await getOrNull(session, REGISTER));
  // A router that lists each operator once, whatever it can reach it over (`plmn_list_combine_enable`
  // 1), takes Rat 255 for any of them: what the H168-383's own page sends (js/mobilesearch)
  const combined = selection.mode === "manual" && getXmlTag((await getOrNull(session, FEATURE_SWITCH)) ?? "", "plmn_list_combine_enable")?.trim() === "1";
  check.endpoints.push(REGISTER);
  const request =
    selection.mode === "auto" ? { Mode: 0, Plmn: "", Rat: "" } : { Mode: 1, Plmn: selection.plmn, Rat: combined ? "255" : selection.rat === null ? "" : (REGISTER_RATS[selection.rat] ?? "") };
  await session.postXml(REGISTER, request, OPERATOR_SELECT_TIMEOUT_MS);
  const after = registrationOf(await getOrNull(session, REGISTER).catch(() => null));
  settleCheck(check, after === null || after.selection === null ? null : after.selection === selection.mode && (selection.mode === "auto" || after.plmn === null || after.plmn === selection.plmn));
  if (before?.selection === "auto") return { mode: "auto" };
  return before?.selection === "manual" && before.plmn !== null ? { mode: "manual", plmn: before.plmn, rat: null } : null;
}

/** The tags of `dialup/connection`, in the order the reference project writes them; the router is sent back the ones it reported. */
const CONNECTION_TAGS = ["RoamAutoConnectEnable", "MaxIdelTime", "ConnectMode", "MTU", "auto_dial_switch", "pdp_always_on"] as const;

/**
 * Allow or stop data roaming (`POST /api/dialup/connection`, `RoamAutoConnectEnable`). The endpoint
 * takes the connection's other settings in the same request, so they are read first and sent back as
 * they are; a router that does not report the four the reference project names gets no write.
 * Resolves the switch read back in the same session (`null`: it could not be read), never the one asked for.
 */
export async function genericRoaming(session: EphemeralCpeSession, check: WriteCheck, enabled: boolean): Promise<boolean | null> {
  const current = await session.get(CONNECTION);
  const request: Record<string, string | number> = {};
  for (const tag of CONNECTION_TAGS) {
    const value = getXmlTag(current, tag)?.trim();
    if (value !== undefined && /^\d{1,6}$/.test(value)) request[tag] = value;
  }
  if (CONNECTION_TAGS.slice(0, 4).some((tag) => request[tag] === undefined)) {
    throw new CpeAnswerFormatError(`Unexpected ${CONNECTION} answer without the connection settings to send back; refusing to write guessed values`);
  }
  request["RoamAutoConnectEnable"] = enabled ? 1 : 0;
  check.endpoints.push(CONNECTION);
  await session.postXml(CONNECTION, request);
  const read = await readBack(session, CONNECTION, "RoamAutoConnectEnable");
  settleCheck(check, read === null ? null : read === (enabled ? "1" : "0"));
  return read === "1" ? true : read === "0" ? false : null;
}

/**
 * Clear the router's traffic counters (`POST /api/monitoring/clear-traffic`, `<ClearTraffic>1</ClearTraffic>`,
 * as the H168-383's own page sends it). Read back by the total connected time of
 * `monitoring/traffic-statistics`, which the clear starts over (2026-11-13): smaller than before is a
 * match; anything else says nothing (traffic keeps counting), never a mismatch.
 */
export async function genericTrafficReset(session: EphemeralCpeSession, check: WriteCheck): Promise<void> {
  const before = connectedSeconds(await getOrNull(session, TRAFFIC));
  check.endpoints.push(CLEAR_TRAFFIC);
  await session.postXml(CLEAR_TRAFFIC, { ClearTraffic: 1 });
  const after = connectedSeconds(await getOrNull(session, TRAFFIC).catch(() => null));
  const known = before !== null && after !== null;
  settleCheck(check, known && after < before ? true : null, "differs", known ? "no_change" : "unreadable");
}

/** `<TotalConnectTime>` of a traffic answer, in seconds (`null`: none). */
function connectedSeconds(xml: string | null): number | null {
  const text = xml === null ? "" : (getXmlTag(xml, "TotalConnectTime")?.trim() ?? "");
  return /^\d{1,12}$/.test(text) ? Number(text) : null;
}

/**
 * Send a USSD code (`POST /api/ussd/send`), wait while `ussd/status` reports the router busy
 * (`result` 1 or more), then read the operator's answer (`ussd/get`, `content`). A reply inside a
 * session is another send. The reference project has no call that ends a session, so a cancel is
 * refused. A router whose `module-switch` says USSD is off gets nothing.
 */
export async function genericUssd(session: EphemeralCpeSession, check: WriteCheck, request: UssdRequest, sleep: (ms: number) => Promise<void>): Promise<UssdAnswer> {
  if (request.kind === "cancel") throw new CpeControlValidationError("This router's interface gives FengSui no way to end a USSD session; nothing was sent to it");
  const switches = await getOrNull(session, MODULE_SWITCH);
  if (switches === null || getXmlTag(switches, "ussd_enabled")?.trim() !== "1") throw new CpeControlValidationError("This router reports USSD as switched off (ussd_enabled); nothing was sent to it");
  check.endpoints.push(USSD_SEND);
  await session.postXml(USSD_SEND, { content: request.code, codeType: "codeType", timeout: "" });
  check.readback = "none";
  for (let ask = 0; ask < USSD_POLLS; ask += 1) {
    if (ask > 0) await sleep(USSD_POLL_MS);
    const status = await getOrNull(session, USSD_STATUS);
    const result = status === null ? null : getXmlTag(status, "result")?.trim();
    if (result === undefined || result === null || !/^\d{1,3}$/.test(result) || Number(result) >= 1) continue;
    const answer = await session.get(USSD_GET);
    return settleUssd(check, { state: "answered", text: ussdText(getXmlTextPreserve(answer, "content")), awaitsReply: false });
  }
  return settleUssd(check, emptyUssd("no_answer"));
}
