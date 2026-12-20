import net from "node:net";
import { type AntennaModeName, type CellLockCommand, CpeControlValidationError, type PersistedLockState, type SecurityUpdateCommand, validateSecurityUpdateCommand } from "../../cpe-domain.ts";
import { type WriteCheck, settleCheck } from "../../device-access.ts";
import type { EphemeralCpeSession } from "../../protocols/hilink/client.ts";
import { buildXmlRequest, getXmlTag, xmlToFlatRecord } from "../../protocols/hilink/xml.ts";
import { type BandInput, type RatName, bandsToHexMask, parseBandNumber } from "../../rf-bounds.ts";
import { lteBandInfo, nrBandInfo } from "../../rf-math.ts";
import { ALL_BANDS_64_HEX, hexToBands, isAllBands64 } from "../../band-mask.ts";
import { ALL_LTE_BANDS, ALL_NR_BANDS } from "../bands.ts";
import { type LockBandCheck, type LockFreqSide, type LockFreqState, allBandsText, buildNrBandLockXml, buildUnlockAllLocksXml, parseLockFreq } from "./band-lock.ts";
import { applyCellLock, parseWifi7DbhoJson, readFirewallSwitches, updateAntennaMode } from "./requests.ts";

/**
 * The H168-383's own requests for the locks on `net/lock-freq` (5G bands, a channel, a cell), the
 * router switches (UPnP, DMZ, firewall, Wi-Fi 7, antenna), sent to another model of the same HiLink
 * web interface whose identification found those endpoints (`ROUTER_FAMILY_FACTS.huawei.probe`,
 * protocol notes appendix A.11). The payloads come from the H168-383's builders; what changes is
 * only what the router decides itself: the bands a lock may name (the 3GPP tables and the LTE bands
 * it advertises, never the H168-383's list), and the settings a switch writes back (every one the
 * router reported, as the HiLink page does, so none is reset). Each write reads first, is sent once,
 * and is read back in its own session into its `WriteCheck`; a read-back that fails never fails a
 * write the router took. The access control is the same module's (`access-control.ts`, given the
 * check). The H168-383 itself never comes here: its requests are unchanged.
 */

const LOCK_FREQ = "/api/net/lock-freq";
const UPNP = "/api/security/upnp";
const DMZ = "/api/security/dmz";
const FIREWALL = "/api/security/firewall-switch";
const WLANDBHO = "/api/wlan/wlandbho";
const ANTENNA_SET = "/api/device/antenna_set_type";
const ANTENNA_IN_USE = "/api/device/antenna_type";

/**
 * The H168-383's antenna codes (section 3.7), the only ones tested on a router. Two other sources number
 * internal and external the other way round, untested (implementation sources, #71); the read-back of the
 * antenna in use shows a router that reads them so.
 */
const ANTENNA_CODES: Readonly<Record<"auto" | "internal" | "external", string>> = { auto: "0", internal: "1", external: "2" };

/**
 * The HiLink models whose own 4.x web page (`js/lockband.js`) locks 4G bands on `net/lock-freq`, not
 * `net/net-mode`, and names `all_bands` as a comma list of band numbers: the H155-381 and H155-181,
 * the H153 and the H158, after Esi-Abolfazl/cpe-band-scan's protocol notes, read from an H155-381's
 * page (`dabd4fc`). Their `net/net-mode` answers `-1` to a write carrying `LTEBand`. Other models keep
 * the H168-383's forms (a hexadecimal `all_bands`, LTE bands through `net/net-mode`).
 */
export function lteOnLockFreq(model: string | null | undefined): boolean {
  return /^H15[358]-\d{3}/i.test(model ?? "");
}

/**
 * The band checks of a lock on another HiLink model: a band of the 3GPP tables, an LTE one among those
 * the router advertises (`net/net-mode-list`; with none advertised, any), and a channel inside the
 * band's downlink range.
 */
export function hilinkLockBands(advertisedLte: ReadonlyArray<number> | null, allBands?: "decimal"): LockBandCheck {
  return {
    ...(allBands ? { allBands } : {}),
    lte(input: BandInput): number {
      const band = parseBandNumber(input);
      if (!ALL_LTE_BANDS.includes(band)) throw new Error(`LTE band B${band} is not a 3GPP band`);
      if (advertisedLte && advertisedLte.length > 0 && !advertisedLte.includes(band)) {
        throw new Error(`B${band} is not among the LTE bands this router advertises (${advertisedLte.map((b) => `B${b}`).join(", ")})`);
      }
      return band;
    },
    nr(input: BandInput): number {
      const band = parseBandNumber(input);
      if (!ALL_NR_BANDS.includes(band)) throw new Error(`NR band N${band} is not a 3GPP band`);
      return band;
    },
    arfcn(rat: RatName, band: number, arfcn: number): number {
      const range = rat === "LTE" ? lteBandInfo(band)?.dlEarfcn : nrBandInfo(band)?.dlArfcn;
      if (!Number.isInteger(arfcn) || !range || arfcn < range[0] || arfcn > range[1]) {
        throw new Error(`Invalid ARFCN ${arfcn} for ${rat === "LTE" ? "B" : "N"}${band}${range ? ` (3GPP DL ${range[0]}..${range[1]})` : ""}`);
      }
      return arfcn;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Locks on net/lock-freq

/** The lock the router reports now; `null` when the read failed (after a write: unknown, never a failure). */
async function lockFreqOrNull(session: EphemeralCpeSession): Promise<LockFreqState | null> {
  try {
    return parseLockFreq(await session.get(LOCK_FREQ));
  } catch {
    return null;
  }
}

/** The lock read before a write: it must have the side the write names, or nothing is sent. */
export async function lockFreqBefore(session: EphemeralCpeSession, rat: RatName): Promise<LockFreqState> {
  const state = parseLockFreq(await session.get(LOCK_FREQ));
  if ((rat === "LTE" ? state.lte : state.nr) === null) {
    throw new CpeControlValidationError(`This router's lock-freq answer has no ${rat === "LTE" ? "4G" : "5G"} part, so it takes no such lock from FengSui; nothing was written`);
  }
  return state;
}

/** Every side the router reported is unlocked (`lock_mode` 0). */
function unlocked(state: LockFreqState): boolean {
  return [state.lte, state.nr].every((side) => side === null || side.mode === 0);
}

/** The bands a side locks, in order (`null`: it is no band lock). */
/** The bands of a side's band lock (`lock_mode` 3), sorted; `null` for any other lock or a band that is not a number. */
export function sideBandsOf(side: LockFreqSide | null): number[] | null {
  return sideBands(side);
}

function sideBands(side: LockFreqSide | null): number[] | null {
  if (side?.mode !== 3) return null;
  const bands = side.entries.map((entry) => entry.band);
  return bands.every((band): band is number => band !== null) ? [...new Set(bands)].sort((a, b) => a - b) : null;
}

/**
 * Whether a side's `all_bands` read back names exactly these bands: as the hexadecimal mask FengSui
 * writes, or as a comma list of band numbers, which other firmware reports (cpe-band-scan on an
 * H155-381; FengSui cannot tell yet which one a model reads). Left empty or out, it says nothing and
 * the `freq_info` entries decide.
 */
function allBandsAgree(raw: string | null, want: ReadonlyArray<number>): boolean {
  const text = raw ?? "";
  if (text === "") return true;
  const key = [...new Set(want)].sort((a, b) => a - b).join(",");
  if (/^\d{1,3}(?:,\d{1,3})*$/.test(text) && [...new Set(text.split(",").map(Number))].sort((a, b) => a - b).join(",") === key) return true;
  return hexToBands(text)?.join(",") === key;
}

/**
 * The NR bands as a saved setting (`SavedBandSetting.nrMask`): `"all"` when no 5G lock is on, the band
 * mask of a 5G band lock, `null` for a channel or cell lock (no band setting writes it back).
 */
export function savedNrMask(before: LockFreqState): string | null {
  if (before.nr === null || before.nr.mode === 0) return "all";
  const bands = sideBands(before.nr);
  return bands && bands.length > 0 ? bandsToHexMask(bands) : null;
}

/**
 * Lock 5G bands with the H168-383's `lock-freq` payload (`lock_mode` 3; `"all"`: every lock on it off,
 * as the H168-383's 5G unlock does), and read the lock back. Returns the lock read before.
 */
export async function checkedNrBandLock(session: EphemeralCpeSession, check: WriteCheck, nrBands: ReadonlyArray<number> | "all", bands: LockBandCheck): Promise<LockFreqState> {
  const xml = nrBands === "all" ? buildUnlockAllLocksXml() : buildNrBandLockXml(nrBands, bands);
  const before = await lockFreqBefore(session, "NR");
  check.endpoints.push(LOCK_FREQ);
  await session.postRaw(LOCK_FREQ, xml);
  const after = await lockFreqOrNull(session);
  if (after === null) settleCheck(check, null);
  else if (nrBands === "all") settleCheck(check, unlocked(after));
  else {
    const read = sideBands(after.nr);
    const want = [...new Set(nrBands)].sort((a, b) => a - b);
    settleCheck(check, read !== null && read.join(",") === want.join(",") && allBandsAgree(after.nr?.allBands ?? null, want));
  }
  return before;
}

/** Take every lock on `lock-freq` off (both sides `lock_mode` 0) and read it back. */
export async function checkedLockFreqUnlock(session: EphemeralCpeSession, check: WriteCheck): Promise<void> {
  check.endpoints.push(LOCK_FREQ);
  await session.postRaw(LOCK_FREQ, buildUnlockAllLocksXml());
  const after = await lockFreqOrNull(session);
  settleCheck(check, after === null ? null : unlocked(after));
}

/**
 * Lock a cell (`lock_mode` 2), or a channel without a PCI (`lock_mode` 1), with the H168-383's payload
 * and bands checked as above; the lock read back must name exactly that cell.
 */
export async function checkedCellLock(session: EphemeralCpeSession, check: WriteCheck, command: CellLockCommand, bands: LockBandCheck): Promise<PersistedLockState> {
  await lockFreqBefore(session, command.rat);
  check.endpoints.push(LOCK_FREQ);
  const state = await applyCellLock(session, command, bands);
  const after = await lockFreqOrNull(session);
  const side = after === null ? undefined : command.rat === "LTE" ? after.lte : after.nr;
  if (side === undefined) {
    settleCheck(check, null);
  } else {
    const entry = side?.entries.length === 1 ? side.entries[0] : undefined;
    const pci = command.pci ?? null;
    const band = state.cellLock?.band;
    const named = entry !== undefined && entry.band === band && entry.freq === command.arfcn && (pci === null || entry.pci === pci);
    settleCheck(check, side?.mode === (pci === null ? 1 : 2) && named && allBandsAgree(side?.allBands ?? null, band === undefined ? [] : [band]));
  }
  return state;
}

/** A side of a `lock-freq` write: its mode, its `freq_info` entries, its `all_bands`. */
interface SideWrite {
  mode: number;
  entries: Array<{ band: number; freq?: number; pci?: number }>;
  allBands: string;
}

/** A band lock (`lock_mode` 3, every band an entry) or, for `"all"`, no lock on that side. */
function bandSide(bands: ReadonlyArray<number> | "all", check: LockBandCheck): SideWrite {
  if (bands === "all") return { mode: 0, entries: [], allBands: "" };
  const sorted = [...new Set(bands)].sort((a, b) => a - b);
  return { mode: 3, entries: sorted.map((band) => ({ band })), allBands: allBandsText(sorted, check) };
}

/** A side the write leaves as it is, written back as the router reported it (refused when it reads as anything else). */
function sideAsRead(side: LockFreqSide, rat: RatName): SideWrite {
  const { mode, entries, allBands } = side;
  const plain = mode !== null && mode >= 0 && mode <= 3 && entries.every((e) => e.band !== null) && /^[0-9A-Fa-f,]{0,256}$/.test(allBands ?? "");
  if (!plain) throw new CpeControlValidationError(`This router's lock-freq reported a ${rat === "LTE" ? "4G" : "5G"} lock FengSui would not write back; nothing was written`);
  return {
    mode,
    entries: entries.map((e) => ({ band: e.band ?? 0, ...(e.freq === null ? {} : { freq: e.freq }), ...(e.pci === null ? {} : { pci: e.pci }) })),
    allBands: allBands ?? "",
  };
}

function sideXml(side: SideWrite): Record<string, unknown> {
  return { lock_mode: side.mode, freq_infos: side.entries.length === 0 ? "" : { freq_info: side.entries.map((e) => ({ ...e })) }, all_bands: side.allBands };
}

/** Whether a side read back is the one written: a band lock by its bands and `all_bands`, any other by mode and entries. */
function sideWritten(read: LockFreqSide | null, written: SideWrite, banded: boolean): boolean {
  if (read === null || read.mode !== written.mode) return false;
  if (banded && written.mode === 3) {
    const want = written.entries.map((e) => e.band);
    return sideBands(read)?.join(",") === want.join(",") && allBandsAgree(read.allBands, want);
  }
  const key = (e: { band: number | null; freq?: number | null; pci?: number | null }): string => `${e.band}/${e.freq ?? ""}/${e.pci ?? ""}`;
  return read.entries.map(key).join(";") === written.entries.map(key).join(";");
}

/**
 * A band lock on `lock-freq` alone, as the 4.x page of the H155, H153 and H158 writes one (`lteOnLockFreq`):
 * one request with both sides, the side named in `targets` locked to those bands (`lock_mode` 3, every band
 * an entry, `all_bands` the same bands) or unlocked (`"all"`), the other side written back as the router
 * reported it; `omit` leaves a side out, as the page does in 4G only (`nr_info`) and 5G only (`lte_info`).
 * Read before, sent once, read back.
 * Returns the lock read before.
 */
export async function checkedLockFreqBands(
  session: EphemeralCpeSession,
  check: WriteCheck,
  targets: { lte?: ReadonlyArray<number> | "all"; nr?: ReadonlyArray<number> | "all" },
  bands: LockBandCheck,
  opts: { omit?: "lte" | "nr" } = {}
): Promise<LockFreqState> {
  if (targets.lte === undefined && targets.nr === undefined) throw new CpeControlValidationError("Give lteBands and/or nrBands");
  const lteTarget = targets.lte === undefined || targets.lte === "all" ? targets.lte : targets.lte.map((band) => bands.lte(band));
  const nrTarget = targets.nr === undefined || targets.nr === "all" ? targets.nr : targets.nr.map((band) => bands.nr(band));
  const before = parseLockFreq(await session.get(LOCK_FREQ));
  for (const [rat, target, side] of [["LTE", lteTarget, before.lte], ["NR", nrTarget, before.nr]] as const) {
    if (target !== undefined && side === null) {
      throw new CpeControlValidationError(`This router's lock-freq answer has no ${rat === "LTE" ? "4G" : "5G"} part, so it takes no such lock from FengSui; nothing was written`);
    }
  }
  const lte = opts.omit === "lte" ? undefined : lteTarget !== undefined ? bandSide(lteTarget, bands) : before.lte ? sideAsRead(before.lte, "LTE") : undefined;
  const nr = opts.omit === "nr" ? undefined : nrTarget !== undefined ? bandSide(nrTarget, bands) : before.nr ? sideAsRead(before.nr, "NR") : undefined;
  check.endpoints.push(LOCK_FREQ);
  await session.postRaw(LOCK_FREQ, buildXmlRequest({ ...(lte ? { lte_info: sideXml(lte) } : {}), ...(nr ? { nr_info: sideXml(nr) } : {}) }));
  const after = await lockFreqOrNull(session);
  if (after === null) settleCheck(check, null);
  else settleCheck(check, (lte === undefined || sideWritten(after.lte, lte, lteTarget !== undefined)) && (nr === undefined || sideWritten(after.nr, nr, nrTarget !== undefined)));
  return before;
}

/**
 * The band setting from before a `lock-freq` band lock (`checkedLockFreqBands`), for the 3-minute rollback:
 * the LTE side as a band mask (every band when it was unlocked), and the 5G side where the lock changed it.
 * `null` when a side it would write back was a channel or cell lock: the rollback then unlocks.
 */
export function savedLockFreqBands(before: LockFreqState, nrChanged: boolean): { lteMask: string; nrMask?: string } | null {
  if (before.lte === null) return null;
  const lte = before.lte.mode === 0 ? ALL_BANDS_64_HEX : sideBands(before.lte);
  if (lte === null || (Array.isArray(lte) && lte.length === 0)) return null;
  const lteMask = typeof lte === "string" ? lte : bandsToHexMask(lte);
  if (!nrChanged) return { lteMask };
  const nrMask = savedNrMask(before);
  return nrMask === null ? null : { lteMask, nrMask };
}

/** The LTE bands a `lock-freq` read reports: `"all"` with no LTE lock, the bands of a band lock, else `null`. */
export async function readLockFreqLteBands(session: EphemeralCpeSession): Promise<number[] | "all" | null> {
  const lte = (await lockFreqOrNull(session))?.lte ?? null;
  if (lte?.mode === 0) return "all";
  const bands = sideBands(lte);
  return bands && bands.length > 0 ? bands : null;
}

/** A saved band mask as a `lock-freq` band target: `"all"` for every band or none, else its bands. */
export function lockFreqTargetOf(mask: string): number[] | "all" {
  if (mask === "all" || isAllBands64(mask)) return "all";
  const bands = hexToBands(mask) ?? [];
  return bands.length === 0 ? "all" : bands;
}

// ---------------------------------------------------------------------------------------------
// Router switches

const SETTING_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SETTING_VALUE = /^[0-9A-Za-z.:_-]{0,64}$/;

/**
 * Every setting a switch's answer reported, in its order, with the tags the write needs: what the
 * HiLink page writes back with the switch it changes (adron-s/e3372h_my_webroot `firewallswitch.js`),
 * so no setting FengSui does not know is reset. An answer with anything but plain settings is refused
 * before any write.
 */
function settingsOf(xml: string, apiPath: string, needs: ReadonlyArray<string>): Record<string, string> {
  const settings = xmlToFlatRecord(xml);
  for (const tag of needs) {
    if (settings[tag] === undefined) throw new CpeControlValidationError(`${apiPath} did not report ${tag}; nothing was written`);
  }
  for (const [key, value] of Object.entries(settings)) {
    // The setting's name (never its value) tells the owner's report which one it was
    const name = SETTING_KEY.test(key) ? ` (${key})` : "";
    if (!SETTING_KEY.test(key) || !SETTING_VALUE.test(value)) throw new CpeControlValidationError(`${apiPath} reported a setting FengSui would not write back${name}; nothing was written`);
  }
  return settings;
}

/** Whether the settings read back are the ones written (`null`: the read failed). */
async function settingsWritten(session: EphemeralCpeSession, apiPath: string, written: Readonly<Record<string, string>>): Promise<boolean | null> {
  let read: Record<string, string>;
  try {
    read = xmlToFlatRecord(await session.get(apiPath));
  } catch {
    return null;
  }
  return Object.entries(written).every(([key, value]) => read[key] === value);
}

const bit = (on: boolean): string => (on ? "1" : "0");

/**
 * UPnP, the DMZ and the firewall switches, each written back whole with only the switches asked for
 * changed; every read happens before the first write, so a failed one writes nothing. Each setting is
 * read back: all of them as written is a match.
 */
export async function checkedSecuritySwitches(session: EphemeralCpeSession, check: WriteCheck, command: SecurityUpdateCommand): Promise<void> {
  validateSecurityUpdateCommand(command);
  const writes: Array<{ path: string; settings: Record<string, string> }> = [];
  if (command.upnpEnabled !== undefined) {
    const current = settingsOf(await session.get(UPNP), UPNP, ["UpnpStatus"]);
    writes.push({ path: UPNP, settings: { ...current, UpnpStatus: bit(command.upnpEnabled) } });
  }
  if (command.dmz !== undefined) {
    const current = settingsOf(await session.get(DMZ), DMZ, ["DmzStatus", "DmzIPAddress"]);
    const host = (command.dmz.ipAddress ?? current["DmzIPAddress"] ?? "").trim();
    if ((command.dmz.enabled || host !== "") && net.isIP(host) !== 4) {
      throw new CpeControlValidationError(`Invalid DMZ host IPv4 address "${host}"`);
    }
    writes.push({ path: DMZ, settings: { ...current, DmzStatus: bit(command.dmz.enabled), DmzIPAddress: host } });
  }
  if (command.firewall !== undefined) {
    const xml = await session.get(FIREWALL);
    const switches = { ...readFirewallSwitches(xml), ...Object.fromEntries(Object.entries(command.firewall).filter(([, on]) => on !== undefined)) };
    const current = settingsOf(xml, FIREWALL, []);
    writes.push({
      path: FIREWALL,
      settings: {
        ...current,
        FirewallMainSwitch: bit(switches.mainSwitch),
        FirewallIPFilterSwitch: bit(switches.ipFilterSwitch),
        FirewallWanPortPingSwitch: bit(switches.wanPortPingSwitch),
        firewallmacfilterswitch: bit(switches.macFilterSwitch),
        firewallurlfilterswitch: bit(switches.urlFilterSwitch),
      },
    });
  }
  const parts: Array<boolean | null> = [];
  for (const { path, settings } of writes) {
    check.endpoints.push(path);
    await session.postXml(path, settings);
  }
  for (const { path, settings } of writes) parts.push(await settingsWritten(session, path, settings));
  settleCheck(check, parts.includes(false) ? false : parts.includes(null) ? null : true);
}

/** Wi-Fi 7 band aggregation (MLO) and "5 GHz preferred" (DBHO): the H168-383's JSON, then read back. */
export async function checkedWifi7(session: EphemeralCpeSession, check: WriteCheck, input: { mloEnable?: boolean; dbhoEnable?: boolean }): Promise<{ mloEnable: boolean; dbhoEnable: boolean }> {
  if (input.mloEnable === undefined && input.dbhoEnable === undefined) throw new CpeControlValidationError("Specify mloEnable and/or dbhoEnable");
  const current = parseWifi7DbhoJson(await session.get(WLANDBHO));
  const next = { MloEnable: input.mloEnable ?? current.mloEnable, DbhoEnable: input.dbhoEnable ?? current.dbhoEnable };
  check.endpoints.push(WLANDBHO);
  await session.postJson(WLANDBHO, next);
  let read: { mloEnable: boolean; dbhoEnable: boolean } | null;
  try {
    read = parseWifi7DbhoJson(await session.get(WLANDBHO));
  } catch {
    read = null;
  }
  settleCheck(check, read === null ? null : read.mloEnable === next.MloEnable && read.dbhoEnable === next.DbhoEnable);
  return { mloEnable: next.MloEnable, dbhoEnable: next.DbhoEnable };
}

/**
 * The antenna with the H168-383's codes (0 auto, 1 internal, 2 external), on a router whose setting
 * reads as one of them, then read back: the setting itself, and where the router reports which
 * antenna each port uses (`antenna1type`, `antenna2type`: 0 internal, 1 external, as PlayFaster
 * measured on an H165-383), that it uses the one asked for. The mix mode some pages offer has no code
 * on record and is never sent, nor is anything to a router whose setting reads as another code.
 */
export async function checkedAntennaMode(session: EphemeralCpeSession, check: WriteCheck, mode: AntennaModeName): Promise<{ mode: AntennaModeName; rawCode: number }> {
  if (mode !== "auto" && mode !== "internal" && mode !== "external") throw new CpeControlValidationError(`This router's antenna has no "${String(mode)}" mode: choose auto, internal or external`);
  const current = getXmlTag(await session.get(ANTENNA_SET), "antennasettype")?.trim();
  if (current !== "0" && current !== "1" && current !== "2") {
    throw new CpeControlValidationError("This router's antenna setting is not one of the three FengSui writes (auto, internal, external); nothing was written");
  }
  check.endpoints.push(ANTENNA_SET);
  const result = await updateAntennaMode(session, mode);
  let setting: string | null;
  let inUse: string | null = null;
  try {
    setting = getXmlTag(await session.get(ANTENNA_SET), "antennasettype")?.trim() ?? null;
    if (mode !== "auto") inUse = await session.get(ANTENNA_IN_USE).catch(() => null);
  } catch {
    setting = null;
  }
  if (setting === null) {
    settleCheck(check, null);
  } else {
    const want = mode === "internal" ? "0" : "1";
    const ports = inUse === null ? [] : ["antenna1type", "antenna2type"].map((tag) => getXmlTag(inUse ?? "", tag)?.trim()).filter((value): value is string => value === "0" || value === "1");
    settleCheck(check, setting === ANTENNA_CODES[mode] && (mode === "auto" || ports.every((port) => port === want)));
  }
  return result;
}
