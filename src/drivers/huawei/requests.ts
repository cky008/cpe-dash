import { rememberTraffic } from "../../traffic-measurements.ts";
import net from "node:net";
import {
  type BandConfigSnapshot,
  type BandLockCommand,
  type CellLockCommand,
  CpeControlValidationError,
  type FirewallSwitchState,
  type GlobalTelemetrySnapshot,
  type HostListSource,
  NOT_HERE_CODES,
  type AntennaModeName,
  type NeighborScanSnapshot,
  type PersistedLockState,
  type RouterSettingsSnapshot,
  SectionUnavailableError,
  type SecurityUpdateCommand,
  type TelemetryPart,
  type TerminalAccessMedium,
  type TerminalHostEntry,
  type TerminalTopologySnapshot,
  type TrafficTelemetryDto,
  type WanRepairSkipReason,
  topologySnapshot,
  validateSecurityUpdateCommand,
} from "../../cpe-domain.ts";
import { settleCheck } from "../../device-access.ts";
import type { EphemeralCpeSession } from "../../protocols/hilink/client.ts";
import {
  parseHostInfoJsonList,
  parseHostListXml,
  parseNeighborCellsXml,
  parseNumberWithUnit,
  parseRfSignalSnapshot,
  parseSecondaryCellsXml,
  parseTrafficSnapshot,
  summarizeTopologyJson,
} from "../../protocols/hilink/parsers.ts";
import { parseSmsCountersOrNull } from "../../protocols/hilink/sms.ts";
import { getXmlTag } from "../../protocols/hilink/xml.ts";
import { smallIntOf } from "../../protocols/values.ts";
import { H168_383_LTE_BANDS, hexMaskToBands, parseBandNumber } from "../../rf-bounds.ts";
import { type RouterStatusSnapshot, type SimState, countValue, emptyRouterStatus, hasRouterStatus, partOrNull, percentValue } from "../../router-status.ts";
import type { Wifi7Outcome, Wifi7Switches, WriteContext } from "../../router-contract.ts";
import { CpeAnswerFormatError, CpeApiError } from "../../session-errors.ts";
import { formatBytesBinary, formatRateBitsPerSec } from "../../units.ts";
import {
  DEFAULT_NET_MODE_KEEP,
  H168_383_LOCK_BANDS,
  type LockBandCheck,
  NETWORK_MODE_AUTO,
  type NetModeKeep,
  buildLteBandNetModeXml,
  buildLteCellLockXml,
  buildNrBandLockXml,
  buildNrCellLockXml,
  buildUnlockAllLocksXml,
} from "./band-lock.ts";
import { type AntennaCodes, antennaCodes, decodeAntennaCode } from "./antenna-codes.ts";

/**
 * The reads whose answers' structure the device report shows, on every HiLink model: the signal, the
 * locks, the network settings and the counters. Not the SIM card's PIN, the access points, Wi-Fi,
 * the messages or the connected devices.
 */
export const SHOWN_ANSWERS: ReadonlySet<string> = new Set([
  "/api/device/signal",
  "/api/device/seccellinfo",
  "/api/device/ri",
  "/api/device/nbrcellinfo",
  "/api/device/information",
  "/api/device/basic_information",
  "/api/device/antenna_set_type",
  "/api/device/antenna_type",
  "/api/net/cell-info",
  "/api/net/ca-scell-info",
  "/api/net/current-plmn",
  "/api/net/register",
  "/api/net/net-mode",
  "/api/net/net-mode-list",
  "/config/network/net-mode.xml",
  "/api/net/lock-freq",
  "/api/monitoring/status",
  "/api/monitoring/traffic-statistics",
  "/api/monitoring/month_statistics",
  "/api/monitoring/start_date",
  "/api/dialup/mobile-dataswitch",
]);

/**
 * The requests FengSui sends to a Huawei HiLink router for its reads and for the H168-383's verified
 * writes: which endpoints, in which order, and what is made of the answers. Everything here was
 * verified on the H168-383 (firmware 4.4.0.1) and must reach it unchanged, byte for byte; a model
 * nobody verified is read with the same requests the tolerant way (`tolerant`), and written through
 * the generic requests of `src/protocols/hilink/generic-writes.ts` instead.
 */

/** The HiLink poll's core parts (a poll that has none of them failed). */
const TELEMETRY_PARTS: ReadonlyArray<TelemetryPart> = ["signal", "status", "traffic", "month"];

/**
 * Read an endpoint whose absence the snapshot tolerates: a CPE error code (the router answered,
 * e.g. `100002` unsupported) degrades to `""`, but transport failures (timeout, reset) propagate,
 * because a broken session must never turn into a fabricated all-zero snapshot.
 */
async function optionalGet(session: EphemeralCpeSession, apiPath: string): Promise<string> {
  try {
    return await session.get(apiPath);
  } catch (err) {
    if (err instanceof CpeApiError) return "";
    throw err;
  }
}

/** Current value of a read-modify-write field; a missing tag aborts the change before any write. */
function requireTag(xml: string, tag: string, apiPath: string): string {
  const value = getXmlTag(xml, tag);
  if (value === null) {
    throw new CpeAnswerFormatError(`Unexpected ${apiPath} response without <${tag}>; refusing to write guessed values`);
  }
  return value.trim();
}

function splitDnsList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Strictly parse `GET /api/wlan/wlandbho` (`{"MloEnable":bool,"DbhoEnable":bool}`). */
export function parseWifi7DbhoJson(rawJson: string): { mloEnable: boolean; dbhoEnable: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    parsed = null;
  }
  const obj = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  const mlo = obj && "MloEnable" in obj ? obj.MloEnable : undefined;
  const dbho = obj && "DbhoEnable" in obj ? obj.DbhoEnable : undefined;
  if (typeof mlo !== "boolean" || typeof dbho !== "boolean") {
    throw new CpeAnswerFormatError("Unexpected /api/wlan/wlandbho response (expected MloEnable/DbhoEnable booleans)");
  }
  return { mloEnable: mlo, dbhoEnable: dbho };
}

interface TelemetryOptions {
  includeSmsCounters?: boolean;
  tolerant?: boolean;
  /** A poll that fails still names the model that answered it (say, a router replaced by one the strict reads do not fit). */
  onFailedPollModel?: (model: string | null, softwareVersion: string | null, identifier?: string) => void;
}

/**
 * Fetch a complete, JSON-serializable 5G/4G RF + 3CA + 256QAM MCS + MIMO + Dual-Stack WAN + Dual-Period Traffic
 * snapshot within a single ephemeral CPE session (~130–220ms). With `includeSmsCounters`, the SMS
 * counters ride along as one more parallel GET so SMS change detection costs no extra session.
 *
 * Core endpoints (signal, status, traffic and month statistics) must succeed; the others degrade
 * only on CPE error codes. Any transport failure fails the whole snapshot.
 */
export async function fetchGlobalTelemetry(
  session: EphemeralCpeSession,
  options: TelemetryOptions = {}
): Promise<GlobalTelemetrySnapshot> {
  // The two answers that name the model, kept apart (in place: every GET still goes out in this order)
  const naming: Array<Promise<string>> = [];
  try {
    return await collectTelemetry(session, options, naming);
  } catch (err) {
    // Whatever failed, the router may have named its model: wait for those two answers (nothing more is sent)
    if (options.onFailedPollModel) {
      const [info = "", basic = ""] = await Promise.all(naming.map((answer) => answer.catch(() => "")));
      const named = routerModelIn(info, basic);
      options.onFailedPollModel(named?.model ?? null, named?.softwareVersion ?? null, getXmlTag(info, "Imei")?.trim() || undefined);
    }
    throw err;
  }
}

async function collectTelemetry(
  session: EphemeralCpeSession, options: TelemetryOptions, naming: Array<Promise<string>>
): Promise<GlobalTelemetrySnapshot> {
  // `tolerant` (a model nobody verified): a core part the router answers with an error code is left
  // out and listed in `unavailable`, so one odd endpoint never costs the rest of the poll
  const missing = new Set<TelemetryPart>();
  const part = async (name: TelemetryPart, apiPath: string): Promise<string> => {
    if (!options.tolerant) return await session.get(apiPath);
    try {
      return await session.get(apiPath);
    } catch (err) {
      if (!(err instanceof CpeApiError)) throw err;
      missing.add(name);
      return "";
    }
  };
  const names = (answer: Promise<string>): Promise<string> => {
    naming.push(answer);
    return answer;
  };
  const answers = await Promise.all([
    part("signal", "/api/device/signal"),
    optionalGet(session, "/api/device/seccellinfo"),
    optionalGet(session, "/api/device/ri"),
    optionalGet(session, "/api/net/cell-info"),
    optionalGet(session, "/api/net/current-plmn"),
    optionalGet(session, "/api/net/net-mode"),
    names(optionalGet(session, "/api/device/information")),
    names(optionalGet(session, "/api/device/basic_information")),
    part("status", "/api/monitoring/status"),
    part("traffic", "/api/monitoring/traffic-statistics"),
    part("month", "/api/monitoring/month_statistics"),
    optionalGet(session, "/api/monitoring/start_date"),
    options.includeSmsCounters ? optionalGet(session, "/api/sms/sms-count") : Promise.resolve(""),
  ]);
  const [
    signalXml,
    secCellXml,
    riXml,
    cellInfoXml,
    plmnXml,
    netModeXml,
    deviceInfoXml,
    basicInfoXml,
    statusXml,
    trafficXml,
    monthXml,
    startDateXml,
    smsCountXml,
  ] = answers;

  const unavailable = TELEMETRY_PARTS.filter((name) => missing.has(name));
  if (unavailable.length === TELEMETRY_PARTS.length) throw new SectionUnavailableError("Telemetry", null);

  // A model nobody verified whose `seccellinfo` lists no secondary carrier may list them in
  // `net/ca-scell-info` (one more GET, on such a model only: the H168-383 is asked nothing new)
  const sccListed = parseSecondaryCellsXml(secCellXml);
  const caScellXml = options.tolerant && sccListed.lteScc.length === 0 && sccListed.nrScc.length === 0 ? await optionalGet(session, "/api/net/ca-scell-info") : "";

  const deviceName = (getXmlTag(deviceInfoXml, "DeviceName") ?? getXmlTag(basicInfoXml, "devicename") ?? "").trim();
  const rf = parseRfSignalSnapshot({
    signalXml,
    secCellXml,
    caScellXml,
    riXml,
    cellInfoXml,
    plmnXml,
    redactIdentifiers: false,
    // Not on a model whose readings were verified: the H165-383's `scc_pci` may be a 4G carrier's
    nrLegFromSignal: options.tolerant === true && deviceName !== "H165-383",
  });

  const rawTraffic = parseTrafficSnapshot({ trafficXml, monthXml, startDateXml });
  const traffic: TrafficTelemetryDto = {
    downloadBytesPerSec: rawTraffic.downloadBytesPerSec,
    uploadBytesPerSec: rawTraffic.uploadBytesPerSec,
    downloadBps: rawTraffic.downloadBps,
    uploadBps: rawTraffic.uploadBps,
    downloadRateFormatted: formatRateBitsPerSec(rawTraffic.downloadBps),
    uploadRateFormatted: formatRateBitsPerSec(rawTraffic.uploadBps),
    todayUsedBytes: Number(rawTraffic.todayUsedBytes),
    todayUsedBytesStr: rawTraffic.todayUsedBytes.toString(10),
    todayUsedFormatted: formatBytesBinary(rawTraffic.todayUsedBytes),
    todayDurationSec: rawTraffic.todayDurationSec,
    monthDownloadBytes: Number(rawTraffic.monthDownloadBytes),
    monthDownloadBytesStr: rawTraffic.monthDownloadBytes.toString(10),
    monthUploadBytes: Number(rawTraffic.monthUploadBytes),
    monthUploadBytesStr: rawTraffic.monthUploadBytes.toString(10),
    monthTotalBytes: Number(rawTraffic.monthTotalBytes),
    monthTotalBytesStr: rawTraffic.monthTotalBytes.toString(10),
    monthTotalFormatted: formatBytesBinary(rawTraffic.monthTotalBytes),
    monthDurationSec: rawTraffic.monthDurationSec,
    monthLastClearDate: rawTraffic.monthLastClearDate,
    sessionConnectTimeSec: rawTraffic.sessionConnectTimeSec,
    sessionDownloadBytesStr: rawTraffic.sessionDownloadBytes.toString(10),
    sessionUploadBytesStr: rawTraffic.sessionUploadBytes.toString(10),
    totalUsedBytesStr: rawTraffic.totalUsedBytes.toString(10),
    totalConnectTimeSec: rawTraffic.totalConnectTimeSec,
    billingStartDay: rawTraffic.billingStartDay,
    dataLimitRaw: rawTraffic.dataLimitRaw,
    monthThresholdPercent: rawTraffic.monthThresholdPercent,
  };
  // Older DTOs map absent counters to zero. A missing or malformed tag cannot reset a history counter.
  const reported = <T>(xml: string, key: string, value: T): T | null => {
    const raw = getXmlTag(xml, key)?.trim() ?? "";
    if (!/^\d{1,40}$/.test(raw) || (typeof value === "number" && (!Number.isSafeInteger(Number(raw)) || value !== Number(raw)))) return null;
    return value;
  };
  rememberTraffic(traffic, {
    downloadBytesPerSec: reported(trafficXml, "CurrentDownloadRate", rawTraffic.downloadBytesPerSec),
    uploadBytesPerSec: reported(trafficXml, "CurrentUploadRate", rawTraffic.uploadBytesPerSec),
    totalDownloadBytes: reported(trafficXml, "TotalDownload", rawTraffic.totalDownloadBytes),
    totalUploadBytes: reported(trafficXml, "TotalUpload", rawTraffic.totalUploadBytes),
    monthDownloadBytes: reported(monthXml, "CurrentMonthDownload", rawTraffic.monthDownloadBytes),
    monthUploadBytes: reported(monthXml, "CurrentMonthUpload", rawTraffic.monthUploadBytes),
    monthTotalBytes: null,
    monthSeconds: reported(monthXml, "MonthDuration", rawTraffic.monthDurationSec),
    totalSeconds: reported(trafficXml, "TotalConnectTime", rawTraffic.totalConnectTimeSec),
    todayBytes: reported(monthXml, "CurrentDayUsed", rawTraffic.todayUsedBytes),
    sessionSeconds: reported(trafficXml, "CurrentConnectTime", rawTraffic.sessionConnectTimeSec),
    sessionDownloadBytes: reported(trafficXml, "CurrentDownload", rawTraffic.sessionDownloadBytes),
    sessionUploadBytes: reported(trafficXml, "CurrentUpload", rawTraffic.sessionUploadBytes),
  });


  const lteBandHex = (getXmlTag(netModeXml, "LTEBand") ?? "").trim().toLowerCase();
  let activeLteBands: number[] = [];
  if (lteBandHex && /^[0-9a-f]+$/.test(lteBandHex)) {
    try {
      activeLteBands = hexMaskToBands(lteBandHex);
    } catch {
      activeLteBands = [];
    }
  }

  const deviceTag = (tag: string): string => (getXmlTag(deviceInfoXml, tag) ?? "").trim();
  const uptime = smallIntOf(deviceTag("uptime"), Number.MAX_SAFE_INTEGER);
  if (uptime === null) unavailable.push("uptime");
  const rawImei = deviceTag("Imei");
  const rawImsi = deviceTag("Imsi");
  const rawMsisdn = deviceTag("Msisdn");
  const rawMac = deviceTag("WanMacAddress") || deviceTag("MacAddress1");
  const rawWanV4 = (getXmlTag(deviceInfoXml, "WanIPAddress") ?? "").trim();
  const rawWanV6 = (getXmlTag(deviceInfoXml, "WanIPv6Address") ?? "").trim();

  // Honest thermal parsing: H168-383 4.4.0.1 retail HTTP API omits temperature tags; never fabricate values.
  const rawTemp =
    getXmlTag(deviceInfoXml, "temperature") ??
    getXmlTag(signalXml, "temperature") ??
    getXmlTag(statusXml, "temperature");
  const parsedTemp = parseNumberWithUnit(rawTemp);

  // #71 confirms the read on this modem. It shares the telemetry session; an optional read cannot erase its other readings.
  const pinXml = deviceName === "H165-383" ? await session.get("/api/pin/status").catch((err: unknown) => {
    if (!session.open) throw err;
    return "";
  }) : "";
  const nowMs = Date.now();
  return {
    capturedAtIso: new Date(nowMs).toISOString(),
    capturedAtMs: nowMs,
    device: {
      // What the router reports, or "" (the write gate goes by it, so a model is never assumed)
      deviceName,
      marketingName: (getXmlTag(basicInfoXml, "spreadname_en") ?? "").trim(),
      hardwareVersion: getXmlTag(deviceInfoXml, "HardwareVersion") ?? "",
      softwareVersion: getXmlTag(deviceInfoXml, "SoftwareVersion") ?? "",
      webUiVersion: getXmlTag(deviceInfoXml, "WebUIVersion") ?? "",
      uptimeSec: uptime ?? 0,
      workMode: getXmlTag(deviceInfoXml, "workmode") ?? "",
      wanIpv4: rawWanV4,
      wanDnsV4: splitDnsList(getXmlTag(deviceInfoXml, "wan_dns_address")),
      wanIpv6: rawWanV6,
      wanDnsV6: splitDnsList(getXmlTag(deviceInfoXml, "wan_ipv6_dns_address")),
      connectionStatus: getXmlTag(statusXml, "ConnectionStatus") ?? "",
      signalIconBars: signalBarsOf(statusXml),
      simStatus: getXmlTag(statusXml, "SimStatus") ?? "",
      imei: rawImei,
      imsi: rawImsi,
      msisdn: rawMsisdn,
      macAddress: rawMac,
      iccid: deviceTag("Iccid"),
      sensitiveRedacted: false,
    },
    rf,
    bandConfig: {
      networkMode: getXmlTag(netModeXml, "NetworkMode") ?? NETWORK_MODE_AUTO,
      networkBandHex: getXmlTag(netModeXml, "NetworkBand") ?? "",
      lteBandHex,
      activeLteBands,
      ...modeFieldsOf(netModeXml),
    },
    traffic,
    thermal: {
      temperatureCelsius: parsedTemp,
      temperatureSupported: parsedTemp !== null,
      sensors: [],
    },
    sms: parseSmsCountersOrNull(smsCountXml),
    status: hilinkRouterStatus(statusXml, pinXml),
    ...(options.tolerant || unavailable.length ? { unavailable } : {}),
  };
}

/**
 * The bars `monitoring/status` shows: `SignalIcon`, or where it shows none, `SignalIconNr` (0–5). Some 5G
 * models report their bars there, and on a 5G SA connection `SignalIcon` stays 0 (#71; protocol appendix A.10).
 */
function signalBarsOf(statusXml: string): number {
  const bars = Number.parseInt(getXmlTag(statusXml, "SignalIcon") ?? "0", 10) || 0;
  return bars > 0 ? bars : (smallIntOf(getXmlTag(statusXml, "SignalIconNr"), 5) ?? 0);
}

/** `networkOption` and `LTEBandOption` of a `net-mode` answer, where it reports them (`BandConfigSnapshot`). */
function modeFieldsOf(netModeXml: string | null): { networkOption?: string; lteBandOption?: string } {
  const option = netModeXml === null ? "" : (getXmlTag(netModeXml, "networkOption")?.trim() ?? "");
  const bandOption = netModeXml === null ? "" : (getXmlTag(netModeXml, "LTEBandOption")?.trim() ?? "");
  return { ...(/^\d{1,2}$/.test(option) ? { networkOption: option } : {}), ...(/^\d{1,2}$/.test(bandOption) ? { lteBandOption: bandOption } : {}) };
}

/**
 * The mode the latest poll saw, for a band lock to write along (`NetModeKeep`): `00` with its
 * `networkOption`, `03` with its `LTEBandOption`; `DEFAULT_NET_MODE_KEEP` when it saw no mode it can
 * name (no poll yet, another code, a field missing), the verified request.
 */
export function netModeKeepOf(bandConfig: BandConfigSnapshot | null | undefined): NetModeKeep {
  const field = (value: string | undefined): "0" | "1" | "2" | null => (value === "0" || value === "1" || value === "2" ? value : null);
  const option = field(bandConfig?.networkOption);
  const bandOption = field(bandConfig?.lteBandOption);
  if (bandConfig?.networkMode === "00" && option !== null) return { networkMode: "00", networkOption: option };
  if (bandConfig?.networkMode === "03" && bandOption !== null) return { networkMode: "03", lteBandOption: bandOption };
  return DEFAULT_NET_MODE_KEEP;
}

const PIN_STATES: ReadonlyMap<string, SimState> = new Map([
  ["255", "absent"], ["256", "error"], ["257", "ready"], ["260", "pin_required"], ["261", "puk_required"],
]);

/**
 * The battery of a HiLink mobile router, in the `monitoring/status` answer the poll reads anyway
 * (protocol notes A 3.3: `<BatteryStatus>` `1` charging, `0` not; `<BatteryLevel>` a percentage, or
 * `1`–`4` bars on older firmware, worth 25 % each; mobile routers may add `<BatteryPercent>`, used when
 * it says 1 to 100). A router without a battery leaves them empty; a
 * level of `0` says nothing either way and is left out, so a CPE that answers zeros shows no battery.
 */
export function hilinkRouterStatus(statusXml: string, pinXml = ""): RouterStatusSnapshot | null {
  const tag = (name: string): string => (getXmlTag(statusXml, name) ?? "").trim();
  const level = percentValue(tag("BatteryLevel"));
  const percent = percentValue(tag("BatteryPercent"));
  const charge = percent ? percent : level === null || level === 0 ? null : level <= 4 ? level * 25 : level;
  const snap = emptyRouterStatus();
  const status = tag("BatteryStatus");
  if (charge !== null && status !== "2") {
    snap.battery = { percent: charge, charging: status === "1" ? true : status === "0" ? false : null, temperatureC: null, minutesToFull: null, minutesToEmpty: null };
  }
  const roaming = tag("RoamingStatus");
  if (roaming === "0" || roaming === "1") snap.roaming = { active: roaming === "1", dataAllowed: null };
  const simStatus = tag("SimStatus");
  const pin = (name: string): string => getXmlTag(pinXml, name)?.trim() ?? "";
  const lock = pin("PinOptState");
  const state = PIN_STATES.get(pin("SimState")) ?? (simStatus === "1" ? "ready" : simStatus === "255" ? "absent" : null);
  snap.sim = partOrNull({
    state,
    slot: null,
    pinLockEnabled: lock === "259" ? true : lock === "258" ? false : null,
    pinAttemptsLeft: countValue(pin("SimPinTimes"), 3),
    pukAttemptsLeft: countValue(pin("SimPukTimes"), 10),
  });
  return hasRouterStatus(snap) ? snap : null;
}

/**
 * The model and firmware the router reports (`device/information`, else the model of
 * `device/basic_information`), for a write that must know which router it talks to before it writes
 * anything. Keep the identifier inside the session for an active rollback's target check.
 * Router error codes are tolerated, a broken session is not.
 */
export async function readRouterIdentity(session: EphemeralCpeSession, onIncomplete?: (imei: string | null) => void) {
  let imei: string | null = null;
  try {
    const info = await optionalGet(session, "/api/device/information");
    imei = getXmlTag(info, "Imei")?.trim() || null;
    const reported = routerModelIn(info, "") ?? routerModelIn("", await optionalGet(session, "/api/device/basic_information"));
    return { reported, imei, wan: getXmlTag(info, "WanIPAddress") ?? "" };
  } catch (error) {
    onIncomplete?.(imei);
    throw error;
  }
}

/** The model and firmware `device/information` names, else the model `device/basic_information` names. */
function routerModelIn(infoXml: string, basicXml: string): { model: string; softwareVersion: string | null } | null {
  const model = getXmlTag(infoXml, "DeviceName")?.trim();
  if (model) return { model, softwareVersion: getXmlTag(infoXml, "SoftwareVersion")?.trim() || null };
  const basic = getXmlTag(basicXml, "devicename")?.trim();
  return basic ? { model: basic, softwareVersion: null } : null;
}

/**
 * Scan surrounding 4G LTE and 5G NR candidate neighbor cells via `GET /api/device/nbrcellinfo`.
 */
export async function scanNeighborCells(
  session: EphemeralCpeSession
): Promise<NeighborScanSnapshot> {
  const xml = await session.get("/api/device/nbrcellinfo");
  const scan = parseNeighborCellsXml(xml);
  if (!scan) throw new CpeAnswerFormatError("Unexpected neighbour list from /api/device/nbrcellinfo");
  const { lteNeighbors, nrNeighbors } = scan;
  const nowMs = Date.now();
  return {
    capturedAtIso: new Date(nowMs).toISOString(),
    capturedAtMs: nowMs,
    lteNeighbors,
    nrNeighbors,
    totalCount: lteNeighbors.length + nrNeighbors.length,
  };
}

/**
 * Query LAN & Wi-Fi 7 terminal topology (`GET /api/system/HostInfo` + `GET /api/system/topology`).
 */
export async function fetchTerminalTopology(session: EphemeralCpeSession, options: {
  tolerant?: boolean;
  onHostInfo?: (hosts: TerminalHostEntry[], body: string) => void;
} = {}): Promise<TerminalTopologySnapshot> {
  if (options.tolerant) return await fetchHostListTolerant(session, options.onHostInfo);
  const [hostInfoJson, topologyJson] = await Promise.all([
    session.get("/api/system/HostInfo"),
    optionalGet(session, "/api/system/topology"),
  ]);
  const unidentified: TerminalAccessMedium[] = [];
  const hosts = parseHostInfoJsonList(hostInfoJson, unidentified);
  if (!hosts) throw new CpeAnswerFormatError("Unexpected device list from /api/system/HostInfo");
  options.onHostInfo?.(hosts, hostInfoJson);
  return topologySnapshot(hosts, summarizeTopologyJson(topologyJson), unidentified);
}

/**
 * The device list on a model nobody verified (appendix A.10): the H168-383's `system/HostInfo` JSON,
 * else the HiLink XML lists `lan/HostInfo` (wired and Wi-Fi) and `wlan/host-list` (Wi-Fi only), the
 * first one the router answers with a list FengSui reads. None: `SectionUnavailableError`.
 */
async function fetchHostListTolerant(session: EphemeralCpeSession, onHostInfo?: (hosts: TerminalHostEntry[], body: string) => void): Promise<TerminalTopologySnapshot> {
  const sources: ReadonlyArray<{ path: string; source: HostListSource | null }> = [
    { path: "/api/system/HostInfo", source: null },
    { path: "/api/lan/HostInfo", source: "lan/HostInfo" },
    { path: "/api/wlan/host-list", source: "wlan/host-list" },
  ];
  let code: string | null = null;
  // A list that came back unreadable says more about this model than an endpoint it lacks
  let unreadable = false;
  for (const { path, source } of sources) {
    let body: string;
    try {
      body = await session.get(path);
    } catch (err) {
      // Only an endpoint this model lacks moves on; any other code (busy, say) fails the read, as for every section (A.10)
      if (!(err instanceof CpeApiError) || !NOT_HERE_CODES.has(err.code)) throw err;
      code = err.code;
      continue;
    }
    const unidentified: TerminalAccessMedium[] = [];
    const hosts = source === null ? parseHostInfoJsonList(body, unidentified) : parseHostListXml(body, { wifiOnly: source === "wlan/host-list", unidentified });
    if (hosts === null) {
      unreadable = true;
      continue;
    }
    if (source !== null) return { ...topologySnapshot(hosts, summarizeTopologyJson(""), unidentified), source };
    onHostInfo?.(hosts, body);
    return topologySnapshot(hosts, summarizeTopologyJson(await optionalGet(session, "/api/system/topology")), unidentified);
  }
  throw new SectionUnavailableError("The device list", unreadable ? null : code);
}

/**
 * Query HAR-verified security switches (UPnP, DMZ, Firewall, NAT, Bridge), Wi-Fi 7 MLO/DBHO,
 * Antenna mode, and Mobile Data switch. All-or-nothing: the snapshot is made of booleans, so any
 * failed or malformed read fails the refresh instead of reporting a guessed switch state.
 */
export async function fetchRouterSettings(session: EphemeralCpeSession, codes: AntennaCodes = antennaCodes(null)): Promise<RouterSettingsSnapshot> {
  const [
    upnpXml,
    dmzXml,
    firewallXml,
    natXml,
    bridgeXml,
    wlandbhoJson,
    antennaSetXml,
    antennaTypeXml,
    dataSwitchXml,
  ] = await Promise.all([
    session.get("/api/security/upnp"),
    session.get("/api/security/dmz"),
    session.get("/api/security/firewall-switch"),
    session.get("/api/security/nat"),
    session.get("/api/security/bridgemode"),
    session.get("/api/wlan/wlandbho"),
    session.get("/api/device/antenna_set_type"),
    session.get("/api/device/antenna_type"),
    session.get("/api/dialup/mobile-dataswitch"),
  ]);

  const firewall = readFirewallSwitches(firewallXml);
  const rawDmzIp = (getXmlTag(dmzXml, "DmzIPAddress") ?? "").trim();
  const antCode = requireTag(antennaSetXml, "antennasettype", "/api/device/antenna_set_type");
  const nowMs = Date.now();

  return {
    capturedAtIso: new Date(nowMs).toISOString(),
    capturedAtMs: nowMs,
    upnpEnabled: requireTag(upnpXml, "UpnpStatus", "/api/security/upnp") === "1",
    dmzEnabled: requireTag(dmzXml, "DmzStatus", "/api/security/dmz") === "1",
    dmzIpAddress: rawDmzIp,
    firewall,
    natType: Number.parseInt(requireTag(natXml, "NATType", "/api/security/nat"), 10) || 1,
    bridgeModeEnabled: requireTag(bridgeXml, "bridgemode", "/api/security/bridgemode") === "1",
    wifi7: parseWifi7DbhoJson(wlandbhoJson),
    antenna: {
      mode: decodeAntennaCode(antCode, codes),
      rawCode: antCode,
      antenna1Inserted: getXmlTag(antennaTypeXml, "antenna1insertstatus") === "1",
      antenna2Inserted: getXmlTag(antennaTypeXml, "antenna2insertstatus") === "1",
    },
    mobileDataEnabled: requireTag(dataSwitchXml, "dataswitch", "/api/dialup/mobile-dataswitch") === "1",
  };
}

export function prepareBandLockPayloads(command: BandLockCommand, keep: NetModeKeep = DEFAULT_NET_MODE_KEEP): {
  netModeXml: string | null;
  nrXml: string | null;
  appliedLte: number[] | "all";
  appliedNr: number[];
} {
  if (command.lteBands === undefined && command.nrBands === undefined) {
    throw new CpeControlValidationError("At least one of lteBands or nrBands must be provided");
  }

  let netModeXml: string | null = null;
  let appliedLte: number[] | "all" = "all";
  if (command.lteBands !== undefined) {
    try {
      netModeXml = buildLteBandNetModeXml(command.lteBands, keep);
      appliedLte =
        command.lteBands === "all"
          ? "all"
          : [...new Set(command.lteBands.map(parseBandNumber))].sort((a, b) => a - b);
    } catch (err) {
      throw new CpeControlValidationError(err instanceof Error ? err.message : String(err));
    }
  }

  let nrXml: string | null = null;
  let appliedNr: number[] = [];
  if (command.nrBands !== undefined) {
    try {
      if (command.nrBands === "all") {
        nrXml = buildUnlockAllLocksXml();
        appliedNr = [];
      } else {
        nrXml = buildNrBandLockXml(command.nrBands);
        appliedNr = [...new Set(command.nrBands.map(parseBandNumber))].sort((a, b) => a - b);
      }
    } catch (err) {
      throw new CpeControlValidationError(err instanceof Error ? err.message : String(err));
    }
  }

  return { netModeXml, nrXml, appliedLte, appliedNr };
}

export function prepareCellLockPayload(command: CellLockCommand, bands: LockBandCheck = H168_383_LOCK_BANDS): {
  xml: string;
  bandNum: number;
} {
  if (command.rat !== "LTE" && command.rat !== "NR") {
    throw new CpeControlValidationError(
      `Unsupported RAT "${String(command.rat)}" (expected "LTE" or "NR")`
    );
  }
  try {
    const bandNum = parseBandNumber(command.band);
    const xml =
      command.rat === "LTE"
        ? buildLteCellLockXml({ band: bandNum, earfcn: command.arfcn, pci: command.pci }, bands)
        : buildNrCellLockXml({ band: bandNum, nrArfcn: command.arfcn, pci: command.pci }, bands);
    return { xml, bandNum };
  } catch (err) {
    throw new CpeControlValidationError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Lock 4G LTE (`POST /api/net/net-mode`) and/or 5G NR (`POST /api/net/lock-freq` `lock_mode=3`) bands.
 */
export async function applyBandLock(
  session: EphemeralCpeSession,
  command: BandLockCommand,
  keep: NetModeKeep = DEFAULT_NET_MODE_KEEP
): Promise<PersistedLockState> {
  const { netModeXml, nrXml, appliedLte, appliedNr } = prepareBandLockPayloads(command, keep);

  if (netModeXml !== null) {
    await session.postRaw("/api/net/net-mode", netModeXml);
  }
  if (nrXml !== null) {
    await session.postRaw("/api/net/lock-freq", nrXml);
  }

  const isFullyUnlocked = appliedLte === "all" && appliedNr.length === 0;
  return {
    mode: isFullyUnlocked ? "unlocked" : "band_lock",
    updatedAtIso: new Date().toISOString(),
    lteBands: appliedLte,
    nrBands: appliedNr,
    cellLock: null,
  };
}

/** The router's LTE mask as a lock value: every supported band (or the auto mask) reads as `"all"`. */
function lteLockOf(routerLteBands: ReadonlyArray<number> | null): number[] | "all" {
  if (!routerLteBands || H168_383_LTE_BANDS.every((band) => routerLteBands.includes(band))) return "all";
  const supported = routerLteBands.filter((band) => H168_383_LTE_BANDS.includes(band));
  return supported.length > 0 ? supported : "all";
}

/**
 * The lock state after a band lock. `applied` records only what the command wrote, but the router
 * keeps whatever it did not touch: `POST /api/net/net-mode` (the LTE mask) is sent only with
 * `lteBands`, and `POST /api/net/lock-freq` (NR bands and any cell or frequency lock) only with
 * `nrBands`. A RAT the command left out therefore keeps its earlier lock. `routerLteBands` (the mask
 * telemetry reads back) stands in for the LTE mask when the previous state was a cell lock.
 */
export function mergeBandLockState(
  previous: PersistedLockState,
  command: Pick<BandLockCommand, "lteBands" | "nrBands">,
  applied: PersistedLockState,
  routerLteBands: ReadonlyArray<number> | null
): PersistedLockState {
  const lockFreqWritten = command.nrBands !== undefined;
  // lock-freq still holds the cell or frequency lock; only the LTE mask moved
  if (!lockFreqWritten && previous.mode === "cell_lock") {
    return { ...previous, updatedAtIso: applied.updatedAtIso,
      ...(command.lteBands === undefined ? {} : { lteBands: applied.lteBands, explicitLteMask: true }) };
  }
  const lteBands =
    command.lteBands !== undefined ? applied.lteBands : previous.mode === "cell_lock" ? lteLockOf(routerLteBands) : previous.lteBands;
  const nrBands = lockFreqWritten ? applied.nrBands : previous.mode === "band_lock" ? previous.nrBands : [];
  return {
    mode: lteBands === "all" && nrBands.length === 0 ? "unlocked" : "band_lock",
    updatedAtIso: applied.updatedAtIso,
    lteBands,
    nrBands,
    ...(!lockFreqWritten && previous.retainedBandInfo ? { retainedBandInfo: previous.retainedBandInfo } : {}),
    cellLock: null,
  };
}

/**
 * Lock a specific 4G LTE or 5G NR physical cell (`PCI + ARFCN`, `lock_mode=2`) or carrier frequency (`lock_mode=1`).
 */
export async function applyCellLock(
  session: EphemeralCpeSession,
  command: CellLockCommand,
  bands: LockBandCheck = H168_383_LOCK_BANDS
): Promise<PersistedLockState> {
  const { xml, bandNum } = prepareCellLockPayload(command, bands);

  await session.postRaw("/api/net/lock-freq", xml);

  return cellLockStateOf(command, bandNum);
}

/** The lock state a cell or channel lock leaves once the router took it. */
export function cellLockStateOf(command: CellLockCommand, bandNum: number): PersistedLockState {
  return {
    mode: "cell_lock",
    updatedAtIso: new Date().toISOString(),
    lteBands: command.rat === "LTE" ? [bandNum] : "all",
    nrBands: command.rat === "NR" ? [bandNum] : [],
    cellLock: {
      rat: command.rat,
      band: bandNum,
      arfcn: command.arfcn,
      pci: command.pci ?? null,
    },
  };
}

/**
 * The lock state after a cell or frequency lock. A 4G one is sent without `nr_info`, and `lock-freq`
 * cannot be read here, so whether a 5G lock from before still holds is not known: its bands stay on
 * record (`verifyLockState` then says "unknown") until a request that names the 5G part settles them.
 * A 5G one names both parts and takes the 4G part off.
 */
export function mergeCellLockState(previous: PersistedLockState, applied: PersistedLockState): PersistedLockState {
  return applied.cellLock?.rat === "LTE" && previous.mode !== "unlocked" ? { ...applied, nrBands: [...previous.nrBands] } : applied;
}

/**
 * Clear all 4G/5G cell, frequency, and band locks (`lock_mode=0` + `LTEBand=7fffffffffffffff`).
 */
export async function unlockAllRfLocks(
  session: EphemeralCpeSession,
  keep: NetModeKeep = DEFAULT_NET_MODE_KEEP
): Promise<PersistedLockState> {
  await session.postRaw("/api/net/lock-freq", buildUnlockAllLocksXml());
  await session.postRaw("/api/net/net-mode", buildLteBandNetModeXml("all", keep));
  return {
    mode: "unlocked",
    updatedAtIso: new Date().toISOString(),
    lteBands: "all",
    nrBands: [],
    cellLock: null,
  };
}

/**
 * Trigger a remote router reboot (`POST /api/device/control` `<Control>1</Control>`).
 * Strictly enforces `confirm === true` to prevent accidental UI or AI-agent reboots.
 */
export async function rebootCpe(
  session: EphemeralCpeSession,
  params: { confirm: boolean }
): Promise<{ rebooting: true; requestedAtIso: string }> {
  if (params.confirm !== true) {
    throw new CpeControlValidationError(
      "Remote reboot rejected: explicit { confirm: true } is mandatory"
    );
  }
  await session.postXml("/api/device/control", { Control: 1 });
  return {
    rebooting: true,
    requestedAtIso: new Date().toISOString(),
  };
}

/**
 * Trigger a cellular WAN reconnect (`POST /api/net/reconnect` `<reconnect_action>1</reconnect_action>`).
 */
export async function triggerCellularReconnect(
  session: EphemeralCpeSession
): Promise<{ reconnecting: true; requestedAtIso: string }> {
  await session.postXml("/api/net/reconnect", { reconnect_action: 1 });
  return {
    reconnecting: true,
    requestedAtIso: new Date().toISOString(),
  };
}

/**
 * Re-read the WAN inside the control session before an automatic repair writes: the decision was
 * taken on telemetry up to one poll old, and switching mobile data off on purpose must never be
 * undone. Lock rollback needs explicit mobile data permission and either WAN
 * evidence or a current host check. Keep both reads in the verified sequence.
 */
export async function readWanRepairBlocker(
  session: EphemeralCpeSession, lock?: { hostChecked: boolean }
): Promise<WanRepairSkipReason | "check_expired" | null> {
  const status = getXmlTag(await session.get("/api/monitoring/status"), "ConnectionStatus");
  if (status === "901") return "wan_up";
  const data = getXmlTag(await session.get("/api/dialup/mobile-dataswitch"), "dataswitch");
  if (data === "0") return "mobile_data_off";
  if (lock && (data !== "1" || (!lock.hostChecked && !status?.trim()))) return "check_expired";
  return null;
}

export function readFirewallSwitches(xml: string): FirewallSwitchState {
  const api = "/api/security/firewall-switch";
  return {
    mainSwitch: requireTag(xml, "FirewallMainSwitch", api) === "1",
    ipFilterSwitch: requireTag(xml, "FirewallIPFilterSwitch", api) === "1",
    wanPortPingSwitch: requireTag(xml, "FirewallWanPortPingSwitch", api) === "1",
    macFilterSwitch: requireTag(xml, "firewallmacfilterswitch", api) === "1",
    urlFilterSwitch: requireTag(xml, "firewallurlfilterswitch", api) === "1",
  };
}

/**
 * Update HAR-verified router security switches (UPnP, DMZ, and/or Firewall switches).
 * Every read the change depends on (current DMZ host, current firewall switches) happens and is
 * validated before the first write, so a failed read never leaves a partial or guessed change.
 */
export async function updateSecuritySettings(
  session: EphemeralCpeSession,
  command: SecurityUpdateCommand
): Promise<void> {
  validateSecurityUpdateCommand(command);

  let dmzPayload: { DmzStatus: number; DmzIPAddress: string } | null = null;
  if (command.dmz !== undefined) {
    const currentDmzXml = await session.get("/api/security/dmz");
    const targetIp = (command.dmz.ipAddress ?? requireTag(currentDmzXml, "DmzIPAddress", "/api/security/dmz")).trim();
    if ((command.dmz.enabled || targetIp !== "") && net.isIP(targetIp) !== 4) {
      throw new CpeControlValidationError(
        `Invalid DMZ host IPv4 address "${targetIp}"`
      );
    }
    dmzPayload = {
      DmzStatus: command.dmz.enabled ? 1 : 0,
      DmzIPAddress: targetIp,
    };
  }

  let firewallPayload: Record<string, number> | null = null;
  if (command.firewall !== undefined) {
    const current = readFirewallSwitches(await session.get("/api/security/firewall-switch"));
    const next = { ...current, ...Object.fromEntries(Object.entries(command.firewall).filter(([, v]) => v !== undefined)) };
    firewallPayload = {
      FirewallMainSwitch: next.mainSwitch ? 1 : 0,
      FirewallIPFilterSwitch: next.ipFilterSwitch ? 1 : 0,
      FirewallWanPortPingSwitch: next.wanPortPingSwitch ? 1 : 0,
      firewallmacfilterswitch: next.macFilterSwitch ? 1 : 0,
      firewallurlfilterswitch: next.urlFilterSwitch ? 1 : 0,
    };
  }

  if (command.upnpEnabled !== undefined) {
    await session.postXml("/api/security/upnp", {
      UpnpStatus: command.upnpEnabled ? 1 : 0,
    });
  }
  if (dmzPayload !== null) {
    await session.postXml("/api/security/dmz", dmzPayload);
  }
  if (firewallPayload !== null) {
    await session.postXml("/api/security/firewall-switch", firewallPayload);
  }
}

const WLANDBHO = "/api/wlan/wlandbho";
const WIFI7_FIELDS = { mloEnable: "MloEnable", dbhoEnable: "DbhoEnable" } as const;
/**
 * How long a Wi-Fi 7 switch gets to read back as written: at once, then once a second. The router's
 * own page read the new value 3 to 4 s after each of its four writes (H168-383, 2026-12-24); whether
 * it is there sooner, or only later at times, nobody has measured.
 */
const WIFI7_SETTLE_MS = 1_000;
const WIFI7_SETTLE_READS = 5;
/** How long each read-back may take: with the waits, 23 s at most for each switch of a session's 90 s. */
const WIFI7_READ_TIMEOUT_MS = 3_000;

/** The switches read back until `settled`, else as read last (`null`: no read came through). */
async function readWifi7Back(session: EphemeralCpeSession, settled: (now: Wifi7Switches) => boolean): Promise<Wifi7Switches | null> {
  const read = (): Promise<Wifi7Switches | null> => session.get(WLANDBHO, {}, WIFI7_READ_TIMEOUT_MS).then(parseWifi7DbhoJson).catch(() => null);
  let now = await read();
  for (let again = 0; again < WIFI7_SETTLE_READS && !(now && settled(now)); again++) {
    // Cut short only when the session itself is over: the write then fails as a whole, whatever was read
    try { await session.waitForRadio(WIFI7_SETTLE_MS); } catch { break; }
    now = (await read()) ?? now;
  }
  return now;
}

/**
 * Write Wi-Fi 7 (802.11be) multi-link (MLO) and dual-band steering (DBHO) as the router's own page
 * does (`POST /api/wlan/wlandbho`, captured on the H168-383 on 2026-12-24): one switch per request,
 * and only those asked for. Until then FengSui sent both switches in one body, without the page's
 * `data` around them: the H168-383 and the H165-383 answered success and changed nothing.
 *
 * Each write goes out once and is read back in the same session. The second of two is sent only once
 * the first reads back as asked, so `sent` names those that went out. An answer that says neither yes
 * nor no counts only with the setting read back as asked.
 */
export async function updateWifi7Mlo(
  session: EphemeralCpeSession,
  { check, recheck }: Pick<WriteContext, "check" | "recheck">,
  input: { mloEnable?: boolean; dbhoEnable?: boolean }
): Promise<Wifi7Outcome> {
  if (input.mloEnable === undefined && input.dbhoEnable === undefined) {
    throw new CpeControlValidationError("Specify mloEnable and/or dbhoEnable");
  }
  const before = parseWifi7DbhoJson(await session.get(WLANDBHO));
  const expected = { ...before };
  const sent: Array<keyof Wifi7Switches> = [];
  let observed: Wifi7Switches | null = null;
  for (const key of ["mloEnable", "dbhoEnable"] as const) {
    const wanted = input[key];
    if (wanted === undefined) continue;
    // The two are independent settings: once the first is out, a write turned off meanwhile stops the second
    const accepted = await session.withFirstPostCheck(() => {
      if (sent.length > 0) recheck?.();
      else check.endpoints.push(WLANDBHO);
    }, () => session.postJson(WLANDBHO, { [WIFI7_FIELDS[key]]: wanted }));
    sent.push(key);
    expected[key] = wanted;
    observed = await readWifi7Back(session, (now) => now[key] === wanted);
    if (observed?.[key] === wanted) continue;
    if (!accepted) throw new CpeAnswerFormatError(`Unexpected ${WLANDBHO} answer without an errcode, and the setting did not read back as asked`);
    break;
  }
  settleCheck(check, observed && observed.mloEnable === expected.mloEnable && observed.dbhoEnable === expected.dbhoEnable);
  const value = { ...(observed ?? before) };
  for (const key of sent) value[key] = expected[key];
  return { ...value, sent, before, observed };
}

/**
 * Switch physical/internal antenna mode (`0=auto`, `1=internal`, `2=external`, a few models the other way round) via `POST /api/device/antenna_set_type`.
 */
export async function updateAntennaMode(
  session: EphemeralCpeSession,
  mode: AntennaModeName,
  codes: AntennaCodes = antennaCodes(null)
): Promise<{ mode: AntennaModeName; rawCode: number }> {
  if (mode !== "auto" && mode !== "internal" && mode !== "external") {
    throw new CpeControlValidationError(`Invalid antenna mode "${String(mode)}"`);
  }
  const rawCode = Number(codes[mode]);
  await session.postXml("/api/device/antenna_set_type", { antennasettype: rawCode });
  return { mode, rawCode };
}

/**
 * Toggle cellular mobile data master switch (`POST /api/dialup/mobile-dataswitch` `<dataswitch>0|1</dataswitch>`).
 */
export async function updateMobileDataSwitch(
  session: EphemeralCpeSession,
  enabled: boolean
): Promise<{ mobileDataEnabled: boolean }> {
  await session.postXml("/api/dialup/mobile-dataswitch", { dataswitch: enabled ? 1 : 0 });
  return { mobileDataEnabled: enabled };
}
