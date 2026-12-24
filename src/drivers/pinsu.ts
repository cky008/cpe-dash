import { FIVE_G_MODES, type FiveGMode, type SimSlotRef, sameSimSlot } from "../cellular.ts";
import { CpeControlValidationError } from "../control-error.ts";
import { CpeAnswerFormatError, CpeApiError } from "../session-errors.ts";
import { SectionUnavailableError } from "../cpe-domain.ts";
import { type WriteCheck, settleCheck } from "../device-access.ts";
import type { WcdmaSignal } from "../cpe-domain.ts";
import { checkCellLock, checkLockBands, spacingOf } from "./bands.ts";
import { bandOfChannel } from "./cells.ts";
import type { DriverCredentials, DriverPrecheck, DriverProtocol } from "./client.ts";
import { collectHosts } from "./hosts.ts";
import { DriverSessionClosedError, hmacMd5Hex, loginLocked, loginUnplaced, wrongPassword } from "./login.ts";
import { acceptedLockStep, awaitConnection, noteSent, settleBandLock, settleCellLock, settleDataSwitch, settleRestart, settleUnlock } from "./readback.ts";
import { cellHasData } from "./snapshot.ts";
import { formsInOrder, sendInForms, tookForm } from "./write-forms.ts";
import { percentValue } from "../router-status.ts";
import { type CellLockState, type DriverCell, type DriverNeighbour, type DriverNetworkMode, emptyCell } from "../protocols/readings.ts";
import { type LanHttp, jsonAnswer } from "../protocols/transport.ts";
import type { DriverRestore, DriverBandLockTarget, DriverCellLockTarget, DriverCellular, DriverDataLink, DriverHost, DriverIdentity, DriverLockState, DriverSessionHandle, DriverTelemetry } from "./types.ts";
import { bandOf, counterOf, intOf, isPlainObject, labelOf, nonNegativeOf, numberOf, operatorOfPlmn, pciOf, plmnCodeOf, rsrpOf, rsrqOf, rssiOf, sinrOf, smallIntOf, textOf } from "../protocols/values.ts";

/**
 * Pinsu routers (R200C, R200, R100, M1, U200) and other makers' boards on the same firmware, whatever
 * the chip (public records name Qualcomm SDX55 and QCX315 as well as UNISOC V510 for this line): every call is a `POST` of JSON with `Referer: /common/login.html`; the login sends the user name
 * and the password each as HMAC-MD5 with the fixed key the router's page uses, and values come from
 * the `mgdb` database (`/action/get_mgdb_params`) as 3GPP `CESQ` report indexes, which are turned
 * into dBm / dB here by the serving mode. Band locks are `lte:B1,B3;nr5g:N41,N78` clauses; the
 * telemetry names no channel numbers and the firmware no nearby-cell list.
 */

const FAMILY = "pinsu" as const;
const REFERER = "/common/login.html";
/** The key the router's own login page uses for both HMACs. */
const PAGE_KEY = "0123456789";

export function pinsuLoginFields(username: string, password: string): { username: string; password: string } {
  return { username: hmacMd5Hex(PAGE_KEY, username), password: hmacMd5Hex(PAGE_KEY, password) };
}

async function post(http: LanHttp, path: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await http.request({ method: "POST", path, body: body === "" ? "" : JSON.stringify(body), contentType: "application/json", referer: REFERER });
  const parsed = jsonAnswer(res, `POST ${path}`);
  if (!isPlainObject(parsed)) throw new CpeAnswerFormatError(`POST ${path}: not an object`);
  return parsed;
}

/** A write answer: `retcode` must be `"0"`. */
function requireOk(answer: Record<string, unknown>, what: string): void {
  const code = textOf(answer["retcode"]);
  if (code !== "0") throw new CpeApiError(code !== null && /^\d{1,6}$/.test(code) ? code : "refused", `${what} refused`);
}

/** `read`: what the values are of, under which the device report shows the structure of the answer. */
async function mgdb(http: LanHttp, keys: ReadonlyArray<string>, read?: "signal" | "locks" | "cellular settings"): Promise<Record<string, unknown>> {
  const answer = await post(http, "/action/get_mgdb_params", { keys });
  const code = textOf(answer["retcode"]);
  // Some firmwares answer the values without a retcode
  if (code !== null && code !== "0") throw new CpeApiError(/^\d{1,6}$/.test(code) ? code : "refused", "get_mgdb_params refused");
  if (read) http.saw(`${FAMILY} get_mgdb_params (${read})`, answer);
  // The values sit in `data` on the routers public clients talk to; a flat answer is read as before
  const data = answer["data"];
  return isPlainObject(data) ? data : answer;
}

// 3GPP CESQ report indexes (TS 27.007, TS 36.133, TS 38.133); a value already in dBm is kept

/** LTE RSRP: index 0–97 is −140 + index dBm. */
export function lteRsrpOfIndex(value: unknown): number | null {
  const n = numberOf(value);
  if (n === null) return null;
  if (n < 0) return rsrpOf(n);
  return Number.isInteger(n) && n <= 97 ? n - 140 : null;
}

/** NR SS-RSRP: index 0–127 is −156 + index dBm. */
export function nrRsrpOfIndex(value: unknown): number | null {
  const n = numberOf(value);
  if (n === null) return null;
  if (n < 0) return rsrpOf(n);
  return Number.isInteger(n) && n <= 127 ? rsrpOf(n - 156) : null;
}

/** LTE RSRQ: index −30–46 (Rel-12 range) is (index − 40) / 2 dB. */
export function lteRsrqOfIndex(value: unknown): number | null {
  const n = numberOf(value);
  return n !== null && Number.isInteger(n) && n >= -30 && n <= 46 ? rsrqOf((n - 40) / 2) : null;
}

/** NR SS-RSRQ: index 0–127 is index / 2 − 43 dB. */
export function nrRsrqOfIndex(value: unknown): number | null {
  const n = numberOf(value);
  return n !== null && Number.isInteger(n) && n >= 0 && n <= 127 ? rsrqOf(n / 2 - 43) : null;
}

/** LTE SINR on the module's own scale (the maker's command manual): index 0–250 is (index − 1) × 0.2 − 20 dB (255: none). */
export function lteSinrOfIndex(value: unknown): number | null {
  const n = numberOf(value);
  if (n === null || n < 0 || n > 250) return null;
  return sinrOf(Math.round(((Math.trunc(n) - 1) * 0.2 - 20) * 10) / 10);
}

/** NR SS-SINR: index 0–127 is (index − 47) / 2 dB. */
export function nrSinrOfIndex(value: unknown): number | null {
  const n = numberOf(value);
  return n !== null && Number.isInteger(n) && n >= 0 && n <= 127 ? sinrOf((n - 47) / 2) : null;
}

/** RSSI: `rxlev` index 0–63 is index − 110 dBm. */
export function rssiOfIndex(value: unknown): number | null {
  const n = numberOf(value);
  if (n === null) return null;
  if (n < 0) return rssiOf(n);
  return Number.isInteger(n) && n <= 63 ? rssiOf(n - 110) : null;
}

export const PINSU_TELEMETRY_KEYS: ReadonlyArray<string> = [
  "statistics_tx_bytes",
  "statistics_rx_bytes",
  "mnet_sysmode",
  "mnet_operator_name",
  "mnet_rsrp",
  "mnet_rssi",
  "mnet_rsrq",
  "mnet_sinr",
  "mnet_snr",
  "mnet_rscp",
  "mnet_ecio",
  "mnet_wnw_pci",
  "mnet_wnw_band",
  "mnet_wnw_pspci",
  "mnet_wnw_psband",
  "mnet_endc_rsrp",
  "mnet_endc_snr",
  "mnet_endc_rsrq",
];

/** Read with the telemetry where the firmware takes them (a router that refuses the longer list is asked for the signal alone). */
const STATUS_KEYS: ReadonlyArray<string> = [
  "rt_internet_mode",
  "rt_wwan_conn_info",
  "dialup_dial_status",
  "device_battery_level_percent",
  "device_battery_percent",
  "device_battery_charge_status",
  "mnet_sim_slot",
];

/** The product's own name and its firmware: asked last, so a router that refuses them loses nothing else. */
const NAME_KEYS: ReadonlyArray<string> = ["device_product_name", "device_software_version"];

const CONNECTION_KEYS = ["rt_internet_mode", "rt_wwan_conn_info", "dialup_dial_status"] as const;

const LOCK_KEYS = ["mnet_band_lock_list", "mnet_band_lock_type", "mnet_band_lock_info", "mnet_cell_lock_info", "mnet_acqorder"] as const;

const NET_MODE = "mnet_set_prefer_net_mode";
/** How long a network mode that does not show at once is given before it is read again. */
const MODE_SETTLE_MS = 1_000;

const ACQ_ORDER: Readonly<Record<"auto" | "lte" | "nr_sa", string>> = { auto: "auto", lte: "4g only", nr_sa: "5g only" };

/** How 5G attaches, as `mnet_nr5g_config_mode` words it: a setting apart from the network mode. */
const FIVE_G_WORD: Readonly<Record<FiveGMode, string>> = { sa: "sa", nsa: "nsa", sa_nsa: "auto" };

function fiveGModeOfWord(value: unknown): FiveGMode | null {
  const word = textOf(value)?.toLowerCase();
  return FIVE_G_MODES.find((mode) => FIVE_G_WORD[mode] === word) ?? null;
}

/** A write whose setting this firmware does not show: nothing goes out. */
function notShown(what: string): CpeControlValidationError {
  return new CpeControlValidationError(`This router's firmware does not show ${what}; nothing was sent to it`);
}

/** A switch the firmware keeps as `on` / `off`; `null` for a firmware without it. */
function switchOf(value: unknown): boolean | null {
  const word = textOf(value)?.toLowerCase();
  return word === "on" ? true : word === "off" ? false : null;
}

/**
 * Whether the mobile connection is up: `dialup_dial_status`, or the first item of `rt_wwan_conn_info`.
 * Unknown where neither is a word on record, where the two disagree, and while the router is set to a
 * cable for its internet (the mobile connection then says nothing about the router's own).
 */
export function pinsuConnected(raw: Record<string, unknown>): boolean | null {
  if (textOf(raw["rt_internet_mode"])?.toLowerCase() === "ethernet") return null;
  const said = [raw["dialup_dial_status"], textOf(raw["rt_wwan_conn_info"])?.split(",")[0]]
    .map((value) => textOf(value)?.toLowerCase())
    .flatMap((word) => (word === "connected" ? [true] : word === "disconnected" ? [false] : []));
  return said.length > 0 && said.every((up) => up === said[0]) ? (said[0] ?? null) : null;
}

/**
 * The slots as `mnet_sim_slot` numbers them. The one public client that names them calls 1 the card in
 * the tray and 2 the eSIM; any other value (a cloud SIM) is none FengSui could switch between.
 */
const SIM_SLOTS: Readonly<Record<string, SimSlotRef>> = { "1": { kind: "physical", index: 1 }, "2": { kind: "embedded", index: 1 } };

function simSlotOf(value: unknown): SimSlotRef | null {
  const text = textOf(value);
  return text !== null && Object.hasOwn(SIM_SLOTS, text) ? (SIM_SLOTS[text] ?? null) : null;
}

/** Connected devices (`rt_hosts_list`); `null` where the answer holds no list. */
export function parsePinsuHosts(answer: Record<string, unknown>): DriverHost[] | null {
  const data = answer["data"];
  const list = (isPlainObject(data) ? data : answer)["rt_hosts_list"];
  if (!Array.isArray(list)) return null;
  const hosts: DriverHost[] = [];
  const add = collectHosts(hosts);
  for (const row of list as unknown[]) {
    if (!isPlainObject(row)) continue;
    const type = textOf(row["rt_hosts_type"])?.toLowerCase();
    const mac = textOf(row["rt_hosts_mac"]) ?? "";
    add(mac, () => ({
      mac,
      name: labelOf(row["rt_hosts_hostname"]),
      ipv4: textOf(row["rt_hosts_ip"]),
      ipv6: [],
      link: type === "eth" ? "lan" : type === "wifi" ? "wifi" : null,
      connectedSec: nonNegativeOf(row["rt_hosts_uptime"]),
      leaseSec: null,
      rssiDbm: null,
    }));
  }
  return hosts;
}

/** The firmware's own SINR in dB when it reports one, else its index converted. */
function sinrOfEither(direct: unknown, index: unknown, convert: (value: unknown) => number | null): number | null {
  const n = numberOf(direct);
  return n !== null && n >= -23 && n <= 40 && textOf(direct) !== "255" ? n : convert(index);
}

/** A name or version as the router words it; `null` for one without a letter or a digit in it. */
function reportedName(value: unknown): string | null {
  const text = labelOf(value);
  return text !== null && /[\p{L}\p{N}]/u.test(text) ? text : null;
}

export function parsePinsuTelemetry(raw: Record<string, unknown>): DriverTelemetry {
  const sysmode = textOf(raw["mnet_sysmode"])?.toLowerCase() ?? null;
  const sa = sysmode === "nr5g";
  const psBand = bandOf(raw["mnet_wnw_psband"]);
  const endcRsrp = nrRsrpOfIndex(raw["mnet_endc_rsrp"]);
  const endc = !sa && (psBand !== null || endcRsrp !== null);
  let lte: DriverCell | null = null;
  let nr: DriverCell | null = null;
  if (sa) {
    nr = {
      ...emptyCell(),
      band: bandOf(raw["mnet_wnw_band"]),
      pci: pciOf(raw["mnet_wnw_pci"], "NR"),
      rsrpDbm: nrRsrpOfIndex(raw["mnet_rsrp"]),
      rsrqDb: nrRsrqOfIndex(raw["mnet_rsrq"]),
      sinrDb: sinrOfEither(raw["mnet_sinr"], raw["mnet_snr"], nrSinrOfIndex),
    };
  } else {
    lte = {
      ...emptyCell(),
      band: bandOf(raw["mnet_wnw_band"]),
      pci: pciOf(raw["mnet_wnw_pci"], "LTE"),
      rsrpDbm: lteRsrpOfIndex(raw["mnet_rsrp"]),
      rsrqDb: lteRsrqOfIndex(raw["mnet_rsrq"]),
      sinrDb: sinrOfEither(raw["mnet_sinr"], raw["mnet_snr"], lteSinrOfIndex),
      rssiDbm: rssiOfIndex(raw["mnet_rssi"]),
    };
    if (endc) {
      nr = { ...emptyCell(), band: psBand, pci: pciOf(raw["mnet_wnw_pspci"], "NR"), rsrpDbm: endcRsrp, rsrqDb: nrRsrqOfIndex(raw["mnet_endc_rsrq"]), sinrDb: nrSinrOfIndex(raw["mnet_endc_snr"]) };
    }
  }
  const mode = sa ? "SA" : sysmode === "nsa" ? "NSA" : sysmode === "lte" ? (endc ? "NSA" : "LTE") : sysmode === "wcdma" ? "WCDMA" : sysmode === null ? null : "NONE";
  return {
    // FengSui goes by the brand's one name (`unnamedModel`); what the router calls itself is only shown
    model: null,
    productName: reportedName(raw["device_product_name"]),
    softwareVersion: reportedName(raw["device_software_version"]),
    hardwareVersion: null,
    // The operator's name, or on some firmware its PLMN (notes: "46000" / "CMCC" / "CHINA MOBILE")
    operatorName: operatorOfPlmn(plmnCodeOf(raw["mnet_operator_name"])) ?? labelOf(raw["mnet_operator_name"]),
    plmn: plmnCodeOf(raw["mnet_operator_name"]),
    mode,
    lte: lte && cellHasData(lte) ? lte : null,
    nr: nr && cellHasData(nr) ? nr : null,
    carriers: [],
    wan: { connected: pinsuConnected(raw), ipv4: null, ipv6: null, uptimeSec: null },
    traffic: {
      downloadBytesPerSec: null,
      uploadBytesPerSec: null,
      totalDownloadBytes: counterOf(raw["statistics_rx_bytes"]),
      totalUploadBytes: counterOf(raw["statistics_tx_bytes"]),
      sessionDownloadBytes: null,
      sessionUploadBytes: null,
      sessionSeconds: null,
      monthDownloadBytes: null,
      monthUploadBytes: null,
      monthTotalBytes: null,
      monthSeconds: null,
    },
    temperatureC: null,
    signalBars: null,
    wcdma: pinsuWcdma(raw["mnet_rscp"], raw["mnet_ecio"]),
    status: {
      battery: {
        percent: percentValue(raw["device_battery_level_percent"]) ?? percentValue(raw["device_battery_percent"]),
        // No record of the words a router uses while it is not charging: only this one is taken
        charging: textOf(raw["device_battery_charge_status"])?.toLowerCase() === "charging" ? true : null,
        temperatureC: null,
        minutesToFull: null,
        minutesToEmpty: null,
      },
      sim: { state: null, pinLockEnabled: null, pinAttemptsLeft: null, pukAttemptsLeft: null, slot: simSlotOf(raw["mnet_sim_slot"]) },
    },
  };
}

/**
 * The 3G serving cell from the module's CESQ indices (3GPP TS 27.007 `+CESQ`, notes library A §4.1):
 * RSCP `0`–`96` is −120 to −24 dBm, Ec/Io `0`–`49` is −24 to +0.5 dB in half-dB steps; `255` is "not
 * on 3G". `null` when neither is reported.
 */
export function pinsuWcdma(rscpIndex: unknown, ecioIndex: unknown): WcdmaSignal | null {
  const r = smallIntOf(rscpIndex, 96);
  const e = smallIntOf(ecioIndex, 49);
  if (r === null && e === null) return null;
  return { rscpDbm: r === null ? null : r - 120, ecioDb: e === null ? null : e * 0.5 - 24, psc: null };
}

/** `lte:B1,B3;nr5g:N41,N78` (either clause optional) as band lists; `null` for a clause that is absent or unreadable. */
export function parseBandClauses(value: unknown): { lte: number[] | null; nr: number[] | null } {
  const text = textOf(value) ?? "";
  const out: { lte: number[] | null; nr: number[] | null } = { lte: null, nr: null };
  for (const clause of text.split(";").slice(0, 4)) {
    const [name, list = ""] = clause.split(":", 2).map((s) => s.trim());
    const bands = list
      .split(",")
      .map((item) => bandOf(item))
      .filter((b): b is number => b !== null);
    if (name?.toLowerCase() === "lte") out.lte = bands;
    if (name?.toLowerCase() === "nr5g") out.nr = bands;
  }
  return out;
}

export function pinsuBandClauses(lte: ReadonlyArray<number>, nr: ReadonlyArray<number>): string {
  const clauses: string[] = [];
  if (lte.length > 0) clauses.push(`lte:${[...lte].sort((a, b) => a - b).map((b) => `B${b}`).join(",")}`);
  if (nr.length > 0) clauses.push(`nr5g:${[...nr].sort((a, b) => a - b).map((b) => `N${b}`).join(",")}`);
  return clauses.join(";");
}

/**
 * A lock written the way the module's own lock command answers: `1` (on), the kind of lock (`0` a channel,
 * `1` a cell), channel, PCI, spacing, band. No public answer of `mnet_cell_lock_info` shows which layout a
 * router uses, so this one is read only where the usual one is impossible. `undefined`: read it the usual way.
 */
function moduleCellOf(parts: string[], rat: "LTE" | "NR"): CellLockState | null | undefined {
  // Off (`0`) reads as not locked either way. A leading 1 is no NR channel; on LTE it is, with a PCI and nothing more
  if (parts[0] !== "1" || (rat === "LTE" && parts.slice(2).every((part) => part === ""))) return undefined;
  const arfcn = intOf(parts[2]);
  const kind = parts[1];
  // Neither layout: nothing is said, rather than a lock nobody set
  if ((kind !== "0" && kind !== "1") || arfcn === null || bandOfChannel(rat, arfcn) === null) return null;
  const pci = pciOf(parts[3], rat);
  if (rat === "LTE") return { locked: true, arfcn, pci, band: null };
  const scsKhz = spacingOf(parts[4]);
  // Spacing and band go together: with the first unreadable, the second may not be a band either
  return { locked: true, arfcn, pci, band: scsKhz === null ? null : bandOf(parts[5]), scsKhz };
}

function cellOf(raw: string[] | undefined, rat: "LTE" | "NR"): CellLockState | null {
  if (!raw) return null;
  const parts = raw.map((part) => part.trim());
  const fromModule = moduleCellOf(parts, rat);
  if (fromModule !== undefined) return fromModule;
  const arfcn = intOf(parts[0]);
  const pci = pciOf(parts[1], rat);
  if (arfcn === null || arfcn < 0) {
    const empty = parts.length >= (rat === "LTE" ? 2 : 4) && parts.every(p => p.trim() === "");
    return empty ? { locked: false } : null;
  }
  if (arfcn === 0) return { locked: false };
  return { locked: true, arfcn, pci, band: rat === "NR" ? bandOf(parts[2]) : null, ...(rat === "NR" && { scsKhz: spacingOf(parts[3]) }) };
}

export function parsePinsuLockState(raw: Record<string, unknown>): DriverLockState {
  const types = (textOf(raw["mnet_band_lock_type"]) ?? "").split(",").map((s) => s.trim().toLowerCase());
  const info = parseBandClauses(raw["mnet_band_lock_info"]);
  const list = parseBandClauses(raw["mnet_band_lock_list"]);
  const lockOf = (type: string | undefined, bands: number[] | null): number[] | "all" | null => {
    if (type === "unlock") return "all";
    if (type === "lock") return bands && bands.length > 0 ? bands : null;
    return null;
  };
  // lte,<earfcn>,<pci>;nr5g,<arfcn>,<pci>,<band>,<scs> (or the module's layout, `moduleCellOf`)
  const rawCells = raw["mnet_cell_lock_info"];
  const cells = (textOf(rawCells) ?? "").split(";").map(c => c.trim().toLowerCase()).filter(Boolean);
  const selection = (rat: "LTE" | "NR"): CellLockState | null => {
    if (typeof rawCells !== "string") return null;
    if (rawCells.trim() === "") return { locked: false };
    const matches = cells.filter(c => c.startsWith(rat === "LTE" ? "lte," : "nr5g,"));
    return matches.length === 1 ? cellOf(matches[0]?.split(",").slice(1), rat) : null;
  };
  const order = textOf(raw["mnet_acqorder"])?.toLowerCase();
  const mode = (Object.entries(ACQ_ORDER) as Array<[DriverNetworkMode, string]>).find(([, name]) => name === order)?.[0] ?? null;
  return {
    lteBands: lockOf(types[0], info.lte),
    nrBands: lockOf(types[1], info.nr),
    lteCell: selection("LTE"),
    nrCell: selection("NR"),
    networkMode: mode,
    supportedLte: list.lte && list.lte.length > 0 ? list.lte : null,
    supportedNr: list.nr && list.nr.length > 0 ? list.nr : null,
  };
}

class PinsuSession implements DriverSessionHandle {
  readonly singleCellSlot = true;
  readonly family = FAMILY;
  readonly #http: LanHttp;
  #open = true;
  /** This session sent the switch-off of mobile data: the switch is there. */
  #switchedOff = false;

  constructor(http: LanHttp) {
    this.#http = http;
  }

  get open(): boolean {
    return this.#open;
  }

  #guard(): void {
    if (!this.#open) throw new DriverSessionClosedError();
  }

  async identify(): Promise<DriverIdentity> {
    this.#guard();
    // The poll reads the product name and the firmware; no request of its own for them here
    return { model: null, softwareVersion: null, hardwareVersion: null };
  }

  async telemetry(): Promise<DriverTelemetry> {
    this.#guard();
    return parsePinsuTelemetry(await this.#values("signal", PINSU_TELEMETRY_KEYS, STATUS_KEYS, NAME_KEYS));
  }

  /** `keys`, and each group of `more` where the firmware takes it: a list it refuses is asked again without its last group. */
  async #values(read: "signal" | "cellular settings", keys: ReadonlyArray<string>, ...more: ReadonlyArray<string>[]): Promise<Record<string, unknown>> {
    this.#guard();
    try {
      return await mgdb(this.#http, [...keys, ...more.flat()], read);
    } catch (err) {
      if (more.length === 0 || !(err instanceof CpeApiError || err instanceof CpeAnswerFormatError)) throw err;
      return await this.#values(read, keys, ...more.slice(0, -1));
    }
  }

  async hosts(): Promise<DriverHost[]> {
    this.#guard();
    const answer = await post(this.#http, "/action/router_get_hosts_info", {});
    requireOk(answer, "router_get_hosts_info");
    const hosts = parsePinsuHosts(answer);
    if (!hosts) throw new SectionUnavailableError("The device list", null);
    return hosts;
  }

  /** Mobile data (`dialup_set_dataswitch`), only on a firmware that shows the switch. */
  readonly data: DriverDataLink = {
    // Asked before a rollback as well: a firmware without it must not end that
    enabled: () => this.#dataSwitch().catch(() => null),
    set: async (enabled, check, wait) => {
      // What this session switched off goes on again unasked: a read failing in between must not leave the router offline
      if (!(enabled && this.#switchedOff) && (await this.#dataSwitch()) === null) throw notShown("a mobile data switch");
      const connection = async (): Promise<boolean | null> => pinsuConnected(await mgdb(this.#http, CONNECTION_KEYS));
      // Only a router that says it is connected can be waited for
      const up = !enabled && (await connection().catch(() => null)) === true;
      if (!enabled) this.#switchedOff = true;
      await this.#write(check, "dialup_set_dataswitch", { dialup_dataswitch: enabled ? "on" : "off" });
      if (up) await awaitConnection(connection, false, wait);
      settleDataSwitch(check, enabled, await this.#dataSwitch().catch(() => null));
    },
  };

  async #dataSwitch(): Promise<boolean | null> {
    this.#guard();
    return switchOf((await mgdb(this.#http, ["dialup_dataswitch"]))["dialup_dataswitch"]);
  }

  async neighbours(): Promise<DriverNeighbour[]> {
    this.#guard();
    throw new SectionUnavailableError("The nearby-cell list", null);
  }

  async lockState(): Promise<DriverLockState> {
    this.#guard();
    return parsePinsuLockState(await mgdb(this.#http, LOCK_KEYS, "locks"));
  }

  async #write(check: WriteCheck, action: string, body: unknown): Promise<void> {
    this.#guard();
    noteSent(check, FAMILY, action);
    requireOk(await post(this.#http, `/action/${action}`, body), action);
  }

  /** The router's own word for the network mode (`mnet_acqorder`), `null` where it gives none. */
  async #modeWord(): Promise<string | null> {
    this.#guard();
    return textOf((await mgdb(this.#http, ["mnet_acqorder"]))["mnet_acqorder"]);
  }

  /**
   * Set the network mode: `true` it reads back as asked, `false` it does not, `null` unreadable. Two
   * written forms are on record and nothing the router says beforehand tells which it takes: with
   * `mnet_band` (FengSui's own from the start) and without it (the NC03's public client). They go out
   * in turn, the mode read back deciding; where the mode cannot be read first, the first one alone does.
   */
  async #setMode(check: WriteCheck, mode: keyof typeof ACQ_ORDER): Promise<boolean | null> {
    const wanted = ACQ_ORDER[mode];
    const took = (word: string): boolean => word.toLowerCase() === wanted;
    const read = (): Promise<string | null> => this.#modeWord().catch(() => null);
    const before = await read();
    const withBand = (word: string) => ({ mnet_acqorder: word, mnet_band: "auto", mnet_scan_mode: "auto" });
    if (before === null) {
      await this.#write(check, NET_MODE, withBand(wanted));
      const after = await read();
      return after === null ? null : took(after);
    }
    this.#guard();
    noteSent(check, FAMILY, NET_MODE);
    const send = async (body: Record<string, string>): Promise<void> => requireOk(await post(this.#http, `/action/${NET_MODE}`, body), NET_MODE);
    const result = await sendInForms<string>({
      endpoint: `${FAMILY}:${NET_MODE}`,
      check,
      forms: formsInOrder(check, "network-mode", [
        { name: "with-band", send: () => send(withBand(wanted)), took },
        { name: "no-band", send: () => send({ mnet_acqorder: wanted, mnet_scan_mode: "auto" }), took },
      ]),
      read,
      unchanged: (word) => word === before,
      restore: () => send(withBand(before)),
      onForm: tookForm(check, "network-mode"),
      // A mode that shows a moment late is not written again in the other form
      settle: { reads: 2, pause: () => this.#http.sleep(MODE_SETTLE_MS) },
    });
    return result.took;
  }

  // The band switch and the cell-lock list have separate forms.
  readonly independentBands = true;

  async setBandLock(target: DriverBandLockTarget, check: WriteCheck): Promise<void> {
    if (target.networkMode === "nr_nsa") throw new CpeControlValidationError("This router offers automatic, 4G only and 5G only, not 5G NSA only");
    // LTE and NR are written together: NR bands left as they are need the current ones
    const before = await this.lockState();
    target.restore?.recheck(before);
    const lte = target.lte === "all" ? "all" : checkLockBands("LTE", target.lte, before.supportedLte);
    const nr = target.nr === null ? before.nrBands : target.nr === "all" ? "all" : checkLockBands("NR", target.nr, before.supportedNr);
    if (nr === null) throw new CpeControlValidationError("The router did not say which NR bands are locked: choose the NR bands too");
    if (!target.keepLte || target.nr !== null) {
      await this.#write(check, "mnet_set_band_lock_switch", {
        mnet_band_lock_type: `${lte === "all" ? "unlock" : "lock"},${nr === "all" ? "unlock" : "lock"}`,
        mnet_band_lock_info: pinsuBandClauses(lte === "all" ? [] : lte, nr === "all" ? [] : nr),
      });
      acceptedLockStep(check, "lteBands", "nrBands");
    }
    if (target.networkMode !== null) await this.#setMode(check, target.networkMode);
    settleBandLock(check, { lte, nr: target.nr === null ? null : nr, networkMode: target.networkMode }, await this.lockState().catch(() => null));
  }

  /**
   * The network mode as a setting of its own, read back from `mnet_acqorder`; roaming, the SIM slot and
   * how 5G attaches only where the firmware shows them: a key it does not answer is a setting it lacks.
   */
  readonly cellular: DriverCellular = {
    read: async () => {
      const raw = await this.#values("cellular settings", ["mnet_acqorder"], ["mnet_nr5g_config_mode", "dialup_roamswitch", "mnet_sim_slot"]);
      const networkMode = parsePinsuLockState(raw).networkMode;
      const dataRoaming = switchOf(raw["dialup_roamswitch"]);
      const simSlot = simSlotOf(raw["mnet_sim_slot"]);
      const fiveG = fiveGModeOfWord(raw["mnet_nr5g_config_mode"]);
      return {
        networkMode,
        ...(dataRoaming === null ? {} : { dataRoaming }),
        ...(simSlot ? { simSlots: Object.values(SIM_SLOTS), simSlot } : {}),
        ...(fiveG ? { fiveGMode: { ...(networkMode === "auto" ? { current: fiveG } : { current: null, kept: fiveG }), options: [...FIVE_G_MODES] } } : {}),
      };
    },
    setNetworkMode: async (mode, check) => {
      if (!Object.hasOwn(ACQ_ORDER, mode)) throw new CpeControlValidationError(`This router has no "${mode}" network mode`);
      settleCheck(check, await this.#setMode(check, mode as keyof typeof ACQ_ORDER));
    },
    setFiveGMode: async (mode, check) => {
      const read = async (): Promise<FiveGMode | null> => fiveGModeOfWord((await mgdb(this.#http, ["mnet_nr5g_config_mode"]))["mnet_nr5g_config_mode"]);
      if ((await read()) === null) throw notShown("a 5G mode");
      await this.#write(check, "mnet_set_nr5g_config_mode", { mnet_nr5g_config_mode: FIVE_G_WORD[mode] });
      const after = await read().catch(() => null);
      settleCheck(check, after === null ? null : after === mode);
    },
    setRoaming: async (enabled, check) => {
      const read = async (): Promise<boolean | null> => switchOf((await mgdb(this.#http, ["dialup_roamswitch"]))["dialup_roamswitch"]);
      if ((await read()) === null) throw notShown("a data roaming switch");
      await this.#write(check, "dialup_set_roamswitch", { dialup_roamswitch: enabled ? "on" : "off" });
      const after = await read().catch(() => null);
      settleCheck(check, after === null ? null : after === enabled);
    },
    setSimSlot: async (slot, check) => {
      const wanted = Object.keys(SIM_SLOTS).find((key) => sameSimSlot(SIM_SLOTS[key], slot));
      if (wanted === undefined) throw new CpeControlValidationError("This router has no such SIM slot");
      const read = async (): Promise<SimSlotRef | null> => simSlotOf((await mgdb(this.#http, ["mnet_sim_slot"]))["mnet_sim_slot"]);
      if ((await read()) === null) throw notShown("its SIM slots");
      await this.#write(check, "mnet_set_sim_slot", { mnet_sim_slot: wanted });
      const after = await read().catch(() => null);
      settleCheck(check, after === null ? null : sameSimSlot(after, slot));
    },
  };

  async setCellLock(target: DriverCellLockTarget, check: WriteCheck): Promise<void> {
    const t = checkCellLock(target);
    if (t.rat === "LTE") {
      await this.#write(check, "mnet_set_celllock_switch", { mnet_cell_lock_rat: "3", mnet_cell_lock_arfcn: String(t.arfcn), mnet_cell_lock_pci: String(t.pci), mnet_cell_lock_type: "1" });
    } else {
      if (t.scsKhz !== 15 && t.scsKhz !== 30) throw new CpeControlValidationError(`This router locks NR cells with a 15 or 30 kHz subcarrier spacing only (asked: ${String(t.scsKhz)} kHz)`);
      await this.#write(check, "mnet_set_celllock_switch", {
        mnet_cell_lock_rat: "4",
        mnet_cell_lock_arfcn: String(t.arfcn),
        mnet_cell_lock_scs: String(t.scsKhz),
        mnet_cell_lock_pci: String(t.pci),
        mnet_cell_lock_band: String(t.band),
        mnet_cell_lock_type: "1",
      });
    }
    settleCellLock(check, t, await this.lockState().catch(() => null), t.rat === "NR" ? "tuned" : "pair");
  }

  async unlockAll(check: WriteCheck, restore?: DriverRestore, canResetMode = () => true): Promise<void> {
    const before = await this.lockState();
    restore?.recheck(before, "single-radio");
    const cells = restore?.cells;
    if (!cells && (before.lteBands !== "all" || before.nrBands !== "all")) {
      await this.#write(check, "mnet_set_band_lock_switch", { mnet_band_lock_type: "unlock,unlock", mnet_band_lock_info: "" });
      acceptedLockStep(check, "lteBands", "nrBands");
    }
    if ((!cells || cells.includes("LTE")) && before.lteCell?.locked !== false) {
      await this.#write(check, "mnet_set_celllock_switch", { mnet_cell_lock_rat: "13", mnet_cell_lock_type: "1" });
      acceptedLockStep(check, "lteCell");
    }
    if ((!cells || cells.includes("NR")) && before.nrCell?.locked !== false) {
      await this.#write(check, "mnet_set_celllock_switch", { mnet_cell_lock_rat: "14", mnet_cell_lock_type: "1" });
      acceptedLockStep(check, "nrCell");
    }
    const resetMode = !cells && before.networkMode !== null && before.networkMode !== "auto" && canResetMode();
    if (resetMode) await this.#setMode(check, "auto");
    settleUnlock(check, await this.lockState().catch(() => null), { nr: true, mode: resetMode, cells });
  }

  async reboot(check: WriteCheck): Promise<void> {
    await this.#write(check, "reboot", "");
    settleRestart(check);
    this.#open = false;
  }

  async logout(): Promise<void> {
    if (!this.#open) return;
    this.#open = false;
    await post(this.#http, "/action/logout", "");
  }
}

export const pinsuProtocol: DriverProtocol = {
  family: FAMILY,

  async detect(http: LanHttp): Promise<boolean> {
    const status = textOf((await post(http, "/goform/get_login_info", ""))["loginStatus"]);
    return status === "0" || status === "1";
  },

  async precheck(http: LanHttp): Promise<DriverPrecheck | null> {
    // The page's own first request: a router that does not answer it is not of this family, and gets no password
    await post(http, "/goform/sync", "");
    const info = await post(http, "/goform/get_login_info", "");
    // Signed in, and not by this session (it has none yet): someone is on the router's page
    return { occupied: textOf(info["loginStatus"]) === "1", locked: null };
  },

  async login(http: LanHttp, credentials: DriverCredentials): Promise<DriverSessionHandle> {
    const answer = await post(http, "/goform/login", pinsuLoginFields(credentials.username || "admin", credentials.password));
    const code = textOf(answer["retcode"]);
    if (code === "0") return new PinsuSession(http);
    const remain = intOf(answer["remain_times"]);
    const waitSec = intOf(answer["remain_secs"]);
    // Locked: no attempt left, or a countdown running (some builds name only the countdown)
    if (code === "201" && (remain === 0 || (waitSec !== null && waitSec > 0))) throw loginLocked("the router has locked its login", waitSec);
    if (code === "201") throw wrongPassword("the router refused the user name or password", remain);
    throw loginUnplaced(`login answered ${code ?? "no retcode"}`);
  },
};
