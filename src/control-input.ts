import { FIREWALL_CAPACITY, normalizeMac } from "./access-state.ts";
import { type FirewallChange, parseQuarterTime } from "./access-plan.ts";
import type { MacFilterEntry, TimeRuleChange, TimeRuleInput, WifiAccessChange, WifiFilterMode } from "./access-plan.ts";
import type { BandInput } from "./rf-bounds.ts";
import { CpeControlValidationError, HttpPayloadError } from "./control-error.ts";
import { expectedRevision, expectedRouter, type Fields, isIpv4, oneOf, optionalString, requiredString, stringArray } from "./input/fields.ts";
import type { AntennaModeName, CellLockCandidate, CellLockCommand, FirewallSwitchState } from "./cpe-domain.ts";
import { MAX_LOCK_CELLS, parseBandNumber } from "./rf-bounds.ts";
import { nrBandInfo } from "./rf-math.ts";
import type { DriverCellLockTarget } from "./drivers/types.ts";
import type { DriverNetworkMode } from "./protocols/readings.ts";
import type { RouterFamilyFacts } from "./router-family.ts";
import { HISTORY_WINDOWS } from "./history-retention.ts";
import { TimeSeriesValidationError, type TimeSeriesPreset } from "./timeseries.ts";

/**
 * Input guards shared by the REST routes and the MCP tools, so both adapters apply one rule set
 * (and neither needs an `as` cast). Every guard throws `CpeControlValidationError` (or
 * `TimeSeriesValidationError`), which both adapters map to `VALIDATION_ERROR` before any session.
 * No Node built-ins: the static web demo validates its requests with the same guards.
 */

type Args = Fields;

const ANTENNA_MODES: ReadonlyArray<AntennaModeName> = ["auto", "internal", "external", "hybrid"];
const FIREWALL_KEYS: ReadonlySet<string> = new Set<keyof FirewallSwitchState>([
  "mainSwitch",
  "ipFilterSwitch",
  "wanPortPingSwitch",
  "macFilterSwitch",
  "urlFilterSwitch",
]);

export { isIpv4 };

export function readOptionalBoolean(args: Args, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new CpeControlValidationError(`"${key}" must be a boolean`);
  }
  return value;
}

export function readOptionalIpv4(args: Args, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isIpv4(value.trim())) {
    throw new CpeControlValidationError(`"${key}" must be a valid IPv4 address`);
  }
  return value.trim();
}

/** `enabled`: a switch's new state (mobile data, airplane mode, data roaming). */
export function readSwitch(args: Args): boolean {
  const enabled = args["enabled"];
  if (typeof enabled !== "boolean") throw new CpeControlValidationError('"enabled" must be a boolean');
  return enabled;
}

/** A band lock: `lteBands` and `nrBands` (`undefined`: that RAT stays as it is). */
export function readBandLock(args: Args): { lteBands: ReadonlyArray<BandInput> | "all" | undefined; nrBands: ReadonlyArray<BandInput> | "all" | undefined } {
  return { lteBands: readBandSelection(args, "lteBands"), nrBands: readBandSelection(args, "nrBands") };
}

/** Wi-Fi 7's multi-link and dual-band switches (`undefined`: left as they are). */
export function readWifi7(args: Args): { mloEnable: boolean | undefined; dbhoEnable: boolean | undefined } {
  return { mloEnable: readOptionalBoolean(args, "mloEnable"), dbhoEnable: readOptionalBoolean(args, "dbhoEnable") };
}

/** `"all"` or a list of band labels / numbers (`["B1", 3]`); band support is checked downstream. */
export function readBandSelection(args: Args, key: string): ReadonlyArray<BandInput> | "all" | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value === "all") return "all";
  if (!Array.isArray(value)) {
    throw new CpeControlValidationError(`"${key}" must be an array of bands (e.g. ["B1","B3"]) or "all"`);
  }
  const bands: BandInput[] = [];
  for (const item of value) {
    if (typeof item !== "string" && typeof item !== "number") {
      throw new CpeControlValidationError(`Invalid band entry in "${key}"`);
    }
    bands.push(item);
  }
  return bands;
}

/** What an experimental HiLink band lock writes: LTE bands through `net/net-mode`, NR bands through `net/lock-freq`. */
export interface GenericBandTargets {
  lte?: number[] | "all";
  nr?: number[] | "all";
}

/**
 * An experimental HiLink band lock, checked before any session: LTE bands only among those the router
 * advertises in `net/net-mode-list` (or `"all"`), and NR bands (any of the 3GPP table, or `"all"`) only
 * where the router reported a 5G side of `net/lock-freq` (`nrLock`). At least one of the two.
 */
export function validateGenericBandLock(
  command: { lteBands?: ReadonlyArray<BandInput> | "all"; nrBands?: ReadonlyArray<BandInput> | "all" },
  advertised: ReadonlyArray<number> | null,
  nrLock = false
): GenericBandTargets {
  if (command.nrBands !== undefined && !nrLock) {
    throw new CpeControlValidationError("This router has no 5G band lock FengSui can write (its net/lock-freq reported no 5G part): leave nrBands out");
  }
  if (command.lteBands === undefined && command.nrBands === undefined) {
    throw new CpeControlValidationError(nrLock ? "Give lteBands and/or nrBands" : "Give lteBands (this router's band lock covers LTE bands only)");
  }
  const targets: GenericBandTargets = {};
  if (command.lteBands !== undefined) targets.lte = genericLteBands(command.lteBands, advertised);
  if (command.nrBands !== undefined) targets.nr = genericNrBands(command.nrBands);
  return targets;
}

function genericLteBands(lteBands: ReadonlyArray<BandInput> | "all", advertised: ReadonlyArray<number> | null): number[] | "all" {
  if (!advertised || advertised.length === 0) {
    throw new CpeControlValidationError("This router advertises no LTE bands (net/net-mode-list), so a band lock could not be checked");
  }
  if (lteBands === "all") return "all";
  if (lteBands.length === 0) throw new CpeControlValidationError("At least one LTE band is required (or pass 'all' to unlock)");
  const bands = bandNumbers(lteBands);
  const outside = bands.filter((band) => !advertised.includes(band));
  if (outside.length > 0) {
    const label = (list: ReadonlyArray<number>): string => list.map((band) => `B${band}`).join(", ");
    throw new CpeControlValidationError(`${label(outside)} ${outside.length === 1 ? "is" : "are"} not among the LTE bands this router advertises (${label(advertised)})`);
  }
  return bands;
}

function genericNrBands(nrBands: ReadonlyArray<BandInput> | "all"): number[] | "all" {
  if (nrBands === "all") return "all";
  if (nrBands.length === 0) throw new CpeControlValidationError("At least one 5G NR band is required (or pass 'all' to unlock)");
  const bands = bandNumbers(nrBands);
  const unknown = bands.filter((band) => nrBandInfo(band) === undefined);
  if (unknown.length > 0) throw new CpeControlValidationError(`${unknown.map((band) => `N${band}`).join(", ")} ${unknown.length === 1 ? "is not a 3GPP NR band" : "are not 3GPP NR bands"}`);
  return bands;
}

function bandNumbers(input: ReadonlyArray<BandInput>): number[] {
  try {
    return [...new Set(input.map(parseBandNumber))].sort((a, b) => a - b);
  } catch (err) {
    throw new CpeControlValidationError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * `{ rat, band, arfcn, pci? }`. An omitted `pci` means a frequency lock; `allowNullPci` also accepts
 * an explicit `null` for that (REST), anything else must be a finite number and is never dropped.
 */
export function readCellLockCommand(args: Args, opts: { allowNullPci: boolean }): CellLockCommand {
  const rat = args["rat"];
  if (rat !== "LTE" && rat !== "NR") {
    throw new CpeControlValidationError('"rat" must be "LTE" or "NR"');
  }
  const band = args["band"];
  if (typeof band !== "string" && typeof band !== "number") {
    throw new CpeControlValidationError('"band" is required (e.g. "B3" or "N78")');
  }
  const arfcn = args["arfcn"];
  if (typeof arfcn !== "number" || !Number.isFinite(arfcn)) {
    throw new CpeControlValidationError('"arfcn" must be a finite integer');
  }
  const more = readMoreCells(args["more"]);
  const rawPci = args["pci"];
  if (rawPci === undefined || (rawPci === null && opts.allowNullPci)) {
    if (more) throw new CpeControlValidationError('"pci" is required when "more" names further cells: a lock on several cells names each one');
    return { rat, band, arfcn };
  }
  if (typeof rawPci !== "number" || !Number.isFinite(rawPci)) {
    throw new CpeControlValidationError(
      opts.allowNullPci ? '"pci" must be a finite integer, null, or omitted' : '"pci" must be a finite integer or omitted'
    );
  }
  return more ? { rat, band, arfcn, pci: rawPci, more } : { rat, band, arfcn, pci: rawPci };
}

/** `more`: further candidate cells, `{ band, arfcn, pci }` each (`undefined`: none, also for an empty list). */
function readMoreCells(raw: unknown): CellLockCandidate[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new CpeControlValidationError('"more" must be a list of { band, arfcn, pci }');
  if (raw.length === 0) return undefined;
  if (raw.length > MAX_LOCK_CELLS - 1) throw new CpeControlValidationError(`A lock names at most ${MAX_LOCK_CELLS} cells: "more" takes at most ${MAX_LOCK_CELLS - 1}`);
  return raw.map((cell: unknown, i): CellLockCandidate => {
    if (typeof cell !== "object" || cell === null || Array.isArray(cell)) throw new CpeControlValidationError(`"more[${i}]" must be { band, arfcn, pci }`);
    const { band, arfcn, pci } = cell as Record<string, unknown>;
    if (typeof band !== "string" && typeof band !== "number") throw new CpeControlValidationError(`"more[${i}].band" is required (e.g. "B3" or "N78")`);
    if (typeof arfcn !== "number" || !Number.isFinite(arfcn)) throw new CpeControlValidationError(`"more[${i}].arfcn" must be a finite integer`);
    if (typeof pci !== "number" || !Number.isFinite(pci)) throw new CpeControlValidationError(`"more[${i}].pci" must be a finite integer`);
    return { band, arfcn, pci };
  });
}

/** A router that locks one cell at a time: further cells are refused before anything is queued. */
export function assertOneCell(command: CellLockCommand): void {
  if (command.more && command.more.length > 0) throw new CpeControlValidationError('This router locks one cell at a time: leave out "more"');
}

export function isAntennaMode(value: unknown): value is AntennaModeName {
  return typeof value === "string" && (ANTENNA_MODES as ReadonlyArray<string>).includes(value);
}

export function readAntennaMode(value: unknown, key = "mode"): AntennaModeName {
  if (!isAntennaMode(value)) {
    throw new CpeControlValidationError(`"${key}" must be "auto", "internal", "external", or "hybrid"`);
  }
  return value;
}

/** The window of history a caller asks for (`undefined`: the preset's default). */
export interface TimeSeriesWindow {
  preset: TimeSeriesPreset;
  fromMs: number | undefined;
  toMs: number | undefined;
  bucketMs: number | undefined;
  maxPoints: number | undefined;
}

/** A query string's integer (`undefined` when absent); anything else is a request the server cannot take. */
function readQueryInt(raw: unknown): number | undefined {
  if (typeof raw !== "string" || raw === "") return undefined;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new HttpPayloadError(400, `Invalid integer query parameter "${raw}"`);
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(n)) {
    throw new HttpPayloadError(400, `Out-of-range integer query parameter "${raw}"`);
  }
  return n;
}

/** Read a live calendar year or a saved copy. With no selector, list the saved copies. */
export function readYearQuery(args: Args): { id?: string; year?: number | "auto"; date?: string } {
  const id = args["id"], date = args["date"], year = args["year"];
  if (Object.keys(args).some(k => k !== "id" && k !== "date" && k !== "year")) throw new CpeControlValidationError("Unknown year report parameter.");
  if (id === undefined && date === undefined && year === undefined) return {};
  let selection: { id: string } | { year: number | "auto" };
  if (year !== undefined) {
    if (id !== undefined || typeof year !== "string" || (year !== "auto" && !/^[1-9]\d{3}$/.test(year))) {
      throw new CpeControlValidationError("Select one calendar year or one saved report.");
    }
    selection = { year: year === "auto" ? year : Number(year) };
  } else {
    if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) throw new CpeControlValidationError("Select a saved year report.");
    selection = { id };
  }
  if (date === undefined) return selection;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date) throw new CpeControlValidationError("Use a calendar date in YYYY-MM-DD.");
  return { ...selection, date };
}

/** `GET /api/timeseries?preset=&fromMs=&toMs=&bucketMs=&maxPoints=`. */
export function readTimeSeriesQuery(query: Args): TimeSeriesWindow {
  return {
    preset: readTimeSeriesPreset(query["preset"]),
    fromMs: readQueryInt(query["fromMs"]),
    toMs: readQueryInt(query["toMs"]),
    bucketMs: readQueryInt(query["bucketMs"]),
    maxPoints: readQueryInt(query["maxPoints"]),
  };
}

/** The same window as an agent's tool arguments (numbers; the schema refuses anything else). */
export function readTimeSeriesArgs(args: Args): TimeSeriesWindow {
  const number = (key: string): number | undefined => {
    const value = args[key];
    return typeof value === "number" ? value : undefined;
  };
  return { preset: readTimeSeriesPreset(args["preset"]), fromMs: number("fromMs"), toMs: number("toMs"), bucketMs: number("bucketMs"), maxPoints: number("maxPoints") };
}

/** Omitted -> `"1h"`; anything else must be one of the supported presets. */
export function readTimeSeriesPreset(value: unknown): TimeSeriesPreset {
  if (value === undefined) return "1h";
  const preset = HISTORY_WINDOWS.find((p) => p === value);
  if (preset === undefined) {
    throw new TimeSeriesValidationError(`Unsupported time-series preset "${String(value)}"`);
  }
  return preset;
}

/** The longest text an access field takes (a MAC address, a device's name, a rule's id or times). */
const MAX_ACCESS_FIELD_CHARS = 256;
/** The most devices one change to the Wi-Fi MAC filter names, by REST or by an agent (the router's own list is smaller: access-plan.ts checks it). */
export const MAX_MAC_FILTER_ENTRIES = 256;

function readString(args: Args, key: string, opts: { optional: true }): string | undefined;
function readString(args: Args, key: string, opts?: { optional?: false }): string;
function readString(args: Args, key: string, opts: { optional?: boolean } = {}): string | undefined {
  return opts.optional ? optionalString(args, key, MAX_ACCESS_FIELD_CHARS) : requiredString(args, key, MAX_ACCESS_FIELD_CHARS);
}

function isRecord(value: unknown): value is Args {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readRecord(value: unknown, key: string): Args {
  if (!isRecord(value)) throw new CpeControlValidationError(`Field "${key}" must be an object`);
  return value;
}

/** `[{ macAddress, name? }]`; MAC format and list rules are checked by src/access-plan.ts. */
export function readMacFilterEntries(args: Args, key: string): MacFilterEntry[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_MAC_FILTER_ENTRIES) {
    throw new CpeControlValidationError(`Field "${key}" must be an array of { macAddress, name } (at most ${MAX_MAC_FILTER_ENTRIES})`);
  }
  return value.map((item, i) => {
    const entry = readRecord(item, `${key}[${i}]`);
    return { macAddress: readString(entry, "macAddress"), name: readString(entry, "name", { optional: true }) ?? "" };
  });
}

function firewallMac(value: string): string {
  const mac = normalizeMac(value);
  if (!mac) throw new CpeControlValidationError("Enter a unicast MAC address");
  return mac;
}

export function readFirewallDevice(args: Args): FirewallChange {
  const kind = oneOf(args, "action", ["block", "unblock"] as const);
  const macAddress = firewallMac(readString(args, "macAddress"));
  return { kind, macAddress, ...expectedMode(args, false), name: optionalString(args, "name", MAX_ACCESS_FIELD_CHARS) ?? "" };
}

/** REST may attach a local label. MCP uses address strings and resolves names from topology. */
export function readFirewallTable(args: Args, tool = false): FirewallChange {
  const macs = (key: string) => (stringArray(args, key, { maxItems: FIREWALL_CAPACITY }) ?? []).map(firewallMac);
  const rows = (key: string) => {
    const list = tool ? macs(key).map(macAddress => ({ macAddress, name: "" })) : readMacFilterEntries(args, key) ?? [];
    if (list.length > FIREWALL_CAPACITY) throw new CpeControlValidationError("Up to 32 firewall MAC addresses");
    return list.map(e => ({ ...e, macAddress: firewallMac(e.macAddress) }));
  };
  if (args["mode"] !== undefined) {
    const mode = oneOf(args, "mode", ["allow", "deny"] as const);
    if (!Array.isArray(args[tool ? "macAddresses" : "entries"]) || args["expectedPolicy"] !== undefined || args["add"] !== undefined || args["remove"] !== undefined || args[tool ? "entries" : "macAddresses"] !== undefined) {
      throw new CpeControlValidationError("Supply the complete list for a mode change");
    }
    const entries = rows(tool ? "macAddresses" : "entries");
    if (mode === "allow" && !entries.length) throw new CpeControlValidationError("The firewall allow list cannot be empty");
    return { kind: "mode", mode, entries };
  }
  const add = rows("add");
  const remove = macs("remove");
  if (!(add.length + remove.length) || args["entries"] !== undefined || args["macAddresses"] !== undefined || add.some(e => remove.includes(e.macAddress))) {
    throw new CpeControlValidationError("Specify separate firewall addresses to add or remove");
  }
  const expectedPolicy = args["expectedPolicy"] === undefined ? undefined : oneOf(args, "expectedPolicy", ["allow", "deny"] as const);
  return { kind: "entries", add, remove, expectedPolicy };
}

/** One Wi-Fi access change from `{ action: "block" | "unblock", macAddress, name? }`. */
export function readWifiDeviceAccess(args: Args): WifiAccessChange {
  const action = args["action"];
  if (action !== "block" && action !== "unblock") {
    throw new CpeControlValidationError('"action" must be "block" or "unblock"');
  }
  const macAddress = readString(args, "macAddress");
  const name = readString(args, "name", { optional: true }) ?? "";
  return { kind: action, macAddress, name, ...expectedMode(args, true) };
}

/** `{ mode, entries? }` switches the filter; otherwise `{ add?, remove? }` edits the active list. */
export function readWifiMacFilterChange(args: Args): WifiAccessChange {
  const mode = args["mode"];
  if (mode !== undefined) {
    if (mode !== "off" && mode !== "allow" && mode !== "deny") {
      throw new CpeControlValidationError('"mode" must be "off", "allow" or "deny"');
    }
    const entries = readMacFilterEntries(args, "entries");
    return { kind: "mode", mode, ...(entries && { entries }), ...expectedMode(args, true) };
  }
  const add = readMacFilterEntries(args, "add") ?? [];
  const remove = stringArray(args, "remove", { maxItems: MAX_MAC_FILTER_ENTRIES }) ?? [];
  if (add.length === 0 && remove.length === 0) {
    throw new CpeControlValidationError('Specify "mode", or "add" / "remove" entries');
  }
  return { kind: "entries", add, remove, ...expectedMode(args, true) };
}

function ruleTime(args: Args, field: "startTime" | "endTime"): string {
  const value = parseQuarterTime(readString(args, field));
  if (!value) throw new CpeControlValidationError(`Choose a time from 00:00 to 23:45 in 15-minute steps for "${field}"`);
  return value;
}

function deleteTimeRule(args: Args): { kind: "delete"; id: string } {
  if (args["macAddress"] !== undefined || args["ipv4Address"] !== undefined || args["rule"] !== undefined) {
    throw new CpeControlValidationError("Delete a time rule by id alone");
  }
  return { kind: "delete", id: readString(args, "id") };
}

/** `{ action: "create" | "update" | "delete", id?, rule? }` for an internet time rule. */
export function readTimeRuleChange(args: Args): TimeRuleChange {
  const action = args["action"];
  if (action !== "create" && action !== "update" && action !== "delete") {
    throw new CpeControlValidationError('"action" must be "create", "update" or "delete"');
  }
  if (action === "delete") return deleteTimeRule(args);
  const raw = readRecord(args["rule"], "rule");
  const rule: TimeRuleInput = {
    macAddress: readString(raw, "macAddress"),
    name: readString(raw, "name", { optional: true }) ?? "",
    weekMask: readString(raw, "weekMask"),
    startTime: ruleTime(raw, "startTime"),
    endTime: ruleTime(raw, "endTime"),
    enabled: readOptionalBoolean(raw, "enabled") ?? true,
  };
  return action === "create" ? { kind: "create", rule } : { kind: "update", id: readString(args, "id"), rule };
}

/** A device an agent names: by its MAC address, or by its LAN IPv4 address, which the tool looks up in the connected devices. */
export type DeviceRef = { readonly macAddress: string } | { readonly ipv4Address: string };

/** Exactly one non-empty identifier. Do not silently drop a conflicting target. */
export function readDeviceRef(args: Args): DeviceRef {
  const mac = optionalString(args, "macAddress", MAX_ACCESS_FIELD_CHARS);
  const ip = optionalString(args, "ipv4Address", MAX_ACCESS_FIELD_CHARS)?.trim();
  if (mac?.trim() && ip) throw new CpeControlValidationError('Specify only one of "macAddress" and "ipv4Address"');
  if (mac?.trim()) return { macAddress: mac };
  if (ip) return { ipv4Address: ip };
  throw new CpeControlValidationError('Specify "macAddress" or "ipv4Address"');
}

/** `set_device_internet_access`: the agent's form of `readWifiDeviceAccess`. */
function expectedMode(args: Args, wifi: false): { expectedMode?: "allow" | "deny" };
function expectedMode(args: Args, wifi: true): { expectedMode?: WifiFilterMode };
function expectedMode(args: Args, wifi: boolean): { expectedMode?: WifiFilterMode } {
  if (args["expectedMode"] === undefined) return {};
  return { expectedMode: oneOf(args, "expectedMode", wifi ? ["off", "allow", "deny"] as const : ["allow", "deny"] as const) };
}

function deviceAction(args: Args) {
  return { action: oneOf(args, "action", ["block", "unblock"] as const), device: readDeviceRef(args) };
}

export function readWifiAccessTool(args: Args) {
  return { ...deviceAction(args), ...expectedMode(args, true) };
}

export function readFirewallAccessTool(args: Args) {
  return { ...deviceAction(args), ...expectedMode(args, false) };
}

/** `set_wifi_mac_filter`: the agent's form of `readWifiMacFilterChange`, MAC addresses without names (the tool takes them from the connected devices). */
export type WifiMacFilterToolChange = { readonly expectedMode?: WifiFilterMode } & (
  | { readonly kind: "mode"; readonly mode: WifiFilterMode; readonly macAddresses?: ReadonlyArray<string> }
  | { readonly kind: "entries"; readonly add: ReadonlyArray<string>; readonly remove: ReadonlyArray<string> });

export function readWifiMacFilterTool(args: Args): WifiMacFilterToolChange {
  const macs = (key: string) => stringArray(args, key, { maxItems: MAX_MAC_FILTER_ENTRIES });
  if (args["mode"] !== undefined) {
    const mode = oneOf(args, "mode", ["off", "allow", "deny"] as const);
    const macAddresses = macs("macAddresses");
    return { kind: "mode", mode, ...(macAddresses && { macAddresses }), ...expectedMode(args, true) };
  }
  const add = macs("add") ?? [];
  const remove = macs("remove") ?? [];
  // As REST: nothing to change is refused here, not written back to the router unchanged
  if (add.length === 0 && remove.length === 0) throw new CpeControlValidationError('Specify "mode", or "add" / "remove" entries');
  return { kind: "entries", add, remove, ...expectedMode(args, true) };
}

/** `manage_internet_time_rule`: the agent's form of `readTimeRuleChange`, flat, with the device by MAC or IPv4. */
export type TimeRuleToolChange =
  | { readonly kind: "delete"; readonly id: string }
  | { readonly kind: "create"; readonly device: DeviceRef; readonly rule: Omit<TimeRuleInput, "macAddress" | "name"> }
  | { readonly kind: "update"; readonly id: string; readonly device: DeviceRef; readonly rule: Omit<TimeRuleInput, "macAddress" | "name"> };

export function readTimeRuleTool(args: Args): TimeRuleToolChange {
  const action = oneOf(args, "action", ["create", "update", "delete"] as const);
  if (action === "delete") return deleteTimeRule(args);
  const device = readDeviceRef(args);
  const rule = {
    weekMask: readString(args, "weekMask"),
    startTime: ruleTime(args, "startTime"),
    endTime: ruleTime(args, "endTime"),
    enabled: readOptionalBoolean(args, "enabled") ?? true,
  };
  return action === "create" ? { kind: "create", device, rule } : { kind: "update", id: readString(args, "id"), device, rule };
}

export interface SecurityControlInput {
  expectedRouter?: string;
  expectedRevision?: string;
  upnpEnabled?: boolean;
  dmz?: { enabled: boolean; ipAddress?: string };
  firewall?: Partial<FirewallSwitchState>;
}

/** `POST /api/control/security`: `{ upnpEnabled?, dmz?: { enabled, ipAddress? }, firewall?: { <switch>: boolean } }`. */
export function readSecurityControl(args: Args): SecurityControlInput {
  const upnpEnabled = readOptionalBoolean(args, "upnpEnabled");

  let dmz: { enabled: boolean; ipAddress?: string } | undefined;
  const rawDmz = args["dmz"];
  if (rawDmz !== undefined) {
    if (!rawDmz || typeof rawDmz !== "object" || Array.isArray(rawDmz)) {
      throw new CpeControlValidationError('Field "dmz" must be an object');
    }
    const dmzObj = rawDmz as Record<string, unknown>;
    if (typeof dmzObj["enabled"] !== "boolean") {
      throw new CpeControlValidationError('Field "dmz.enabled" must be boolean');
    }
    let ipAddress: string | undefined;
    if (dmzObj["ipAddress"] !== undefined) {
      if (typeof dmzObj["ipAddress"] !== "string" || !isIpv4(dmzObj["ipAddress"].trim())) {
        throw new CpeControlValidationError('Field "dmz.ipAddress" must be a valid IPv4 address');
      }
      ipAddress = dmzObj["ipAddress"].trim();
    }
    dmz = { enabled: dmzObj["enabled"], ipAddress };
  }

  let firewall: Partial<FirewallSwitchState> | undefined;
  const rawFw = args["firewall"];
  if (rawFw !== undefined) {
    if (!rawFw || typeof rawFw !== "object" || Array.isArray(rawFw)) {
      throw new CpeControlValidationError('Field "firewall" must be an object');
    }
    const cleanFw = Object.create(null) as Partial<FirewallSwitchState>;
    for (const [k, v] of Object.entries(rawFw as Record<string, unknown>)) {
      if (!FIREWALL_KEYS.has(k)) {
        throw new CpeControlValidationError(`Unknown firewall switch key "${k}"`);
      }
      if (v !== undefined) {
        if (typeof v !== "boolean") {
          throw new CpeControlValidationError(`Firewall switch "${k}" must be boolean`);
        }
        cleanFw[k as keyof FirewallSwitchState] = v;
      }
    }
    firewall = cleanFw;
  }
  return { upnpEnabled, dmz, firewall, ...expectedRouter(args), ...expectedRevision(args) };
}

/**
 * An agent's security switches, one flat argument each (`dmzEnabled`, `dmzIpAddress`,
 * `firewallMainSwitch`…): the same change as the REST body's `dmz` and `firewall` objects.
 */
export function readSecuritySwitchArgs(args: Args): SecurityControlInput {
  const upnpEnabled = readOptionalBoolean(args, "upnpEnabled");
  const dmzEnabled = readOptionalBoolean(args, "dmzEnabled");
  const dmzIpAddress = readOptionalIpv4(args, "dmzIpAddress");
  if (dmzIpAddress !== undefined && dmzEnabled === undefined) {
    throw new CpeControlValidationError('Parameter "dmzIpAddress" requires "dmzEnabled"');
  }
  const firewallPatch = {
    mainSwitch: readOptionalBoolean(args, "firewallMainSwitch"),
    ipFilterSwitch: readOptionalBoolean(args, "firewallIpFilterSwitch"),
    wanPortPingSwitch: readOptionalBoolean(args, "firewallWanPortPingSwitch"),
    macFilterSwitch: readOptionalBoolean(args, "firewallMacFilterSwitch"),
    urlFilterSwitch: readOptionalBoolean(args, "firewallUrlFilterSwitch"),
  };
  const hasFw = Object.values(firewallPatch).some((v) => v !== undefined);
  return {
    upnpEnabled,
    dmz: dmzEnabled !== undefined ? { enabled: dmzEnabled, ipAddress: dmzIpAddress } : undefined,
    firewall: hasFw ? firewallPatch : undefined,
  };
}

/**
 * An agent's Wi-Fi 7 switches and antenna mode in one call, every argument checked before the first
 * write so a bad `antennaMode` never leaves Wi-Fi 7 half-applied.
 */
export function readWifiAndAntennaArgs(args: Args): { mloEnable: boolean | undefined; dbhoEnable: boolean | undefined; antennaMode: AntennaModeName | undefined } {
  const mloEnable = readOptionalBoolean(args, "mloEnable");
  const dbhoEnable = readOptionalBoolean(args, "dbhoEnable");
  const antennaMode = args["antennaMode"] === undefined ? undefined : readAntennaMode(args["antennaMode"], "antennaMode");
  if (mloEnable === undefined && dbhoEnable === undefined && antennaMode === undefined) {
    throw new CpeControlValidationError("Provide at least one of mloEnable, dbhoEnable, or antennaMode");
  }
  return { mloEnable, dbhoEnable, antennaMode };
}

/** A band lock as a driver family's session takes it; `null` for a RAT the command leaves as it is. */
export interface DriverBandLockRequest {
  lte: number[] | "all" | null;
  nr: number[] | "all" | null;
  networkMode: DriverNetworkMode | null;
}

/** More bands than any band table holds: a longer list is not a band lock. */
const MAX_LOCK_BANDS = 128;

/** The HiLink network-mode codes the REST / MCP band lock takes, as a driver family names the modes. */
const DRIVER_NETWORK_MODES: Readonly<Record<string, DriverNetworkMode>> = { "00": "auto", "03": "lte", "08": "nr_sa" };

function parseDriverBands(rat: "LTE" | "NR", bands: ReadonlyArray<BandInput> | "all"): number[] | "all" {
  if (bands === "all") return "all";
  if (!Array.isArray(bands)) throw new CpeControlValidationError(`${rat} bands must be a list of band numbers or 'all'`);
  if (bands.length > MAX_LOCK_BANDS) throw new CpeControlValidationError(`At most ${MAX_LOCK_BANDS} ${rat} bands can be named`);
  if (bands.length === 0) throw new CpeControlValidationError(`At least one ${rat} band is required (or pass 'all')`);
  try {
    return [...new Set(bands.map(parseBandNumber))].sort((a, b) => a - b);
  } catch (err) {
    throw new CpeControlValidationError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * The band lock a router of a driver family gets, checked before any session: the bands as numbers
 * (each driver checks them against the 3GPP tables and, where the router names them, its own), NR
 * bands only on a family that locks them, and a network mode only among the ones the family offers.
 */
export function readDriverBandLockTarget(
  command: { lteBands?: ReadonlyArray<BandInput> | "all"; nrBands?: ReadonlyArray<BandInput> | "all"; networkMode?: string },
  facts: Pick<RouterFamilyFacts, "nrBandLock" | "networkModes">
): DriverBandLockRequest {
  if (command.lteBands === undefined && command.nrBands === undefined) {
    throw new CpeControlValidationError("At least one of lteBands or nrBands must be provided");
  }
  if (command.nrBands !== undefined && !facts.nrBandLock) {
    throw new CpeControlValidationError("This router locks LTE bands only: leave nrBands out");
  }
  let networkMode: DriverNetworkMode | null = null;
  if (command.networkMode !== undefined) {
    const mode = Object.hasOwn(DRIVER_NETWORK_MODES, command.networkMode) ? DRIVER_NETWORK_MODES[command.networkMode] : undefined;
    if (mode === undefined) throw new CpeControlValidationError(`Invalid networkMode "${command.networkMode}" (expected 00 auto, 03 4G only or 08 5G only)`);
    if (!facts.networkModes.includes(mode)) throw new CpeControlValidationError(`This router offers no "${mode}" network mode (it offers ${facts.networkModes.join(", ")})`);
    networkMode = mode;
  }
  return {
    lte: command.lteBands === undefined ? null : parseDriverBands("LTE", command.lteBands),
    nr: command.nrBands === undefined ? null : parseDriverBands("NR", command.nrBands),
    networkMode,
  };
}

/**
 * The cell lock a router of a driver family gets: band, channel and PCI as numbers (the driver checks
 * the channel against the band's range). Without a PCI it is a lock on the channel alone (`pci: null`),
 * which only a family whose notes define one takes (`frequencyLock`).
 */
/**
 * Every cell a lock on several names (the first one and `more`), each checked like one: on a family
 * none of whose routers locks several cells of this RAT at once, refused before anything is queued.
 */
export function readDriverCellLockTargets(command: CellLockCommand, facts: Pick<RouterFamilyFacts, "frequencyLock" | "multiCellLock"> = {}): DriverCellLockTarget[] {
  if (!facts.multiCellLock?.includes(command.rat)) throw new CpeControlValidationError(`This router locks one ${command.rat === "NR" ? "5G" : "4G"} cell at a time: leave out "more"`);
  const cells = [command, ...(command.more ?? [])].map((cell) => readDriverCellLockTarget({ rat: command.rat, band: cell.band, arfcn: cell.arfcn, ...(cell.pci !== undefined ? { pci: cell.pci } : {}) }));
  const seen = new Set<string>();
  return cells.map((cell) => {
    if (cell.pci === null) throw new CpeControlValidationError("Each cell of a lock on several names its PCI");
    const key = `${cell.arfcn}/${cell.pci}`;
    if (seen.has(key)) throw new CpeControlValidationError(`The cell ${key} is named twice`);
    seen.add(key);
    return { ...cell, pci: cell.pci };
  });
}

export function readDriverCellLockTarget(command: CellLockCommand, facts: Pick<RouterFamilyFacts, "frequencyLock"> = {}): Omit<DriverCellLockTarget, "pci"> & { pci: number | null } {
  if (command.rat !== "LTE" && command.rat !== "NR") throw new CpeControlValidationError('rat must be "LTE" or "NR"');
  let band: number;
  try {
    band = parseBandNumber(command.band);
  } catch (err) {
    throw new CpeControlValidationError(err instanceof Error ? err.message : String(err));
  }
  if (!Number.isInteger(command.arfcn) || command.arfcn < 0) throw new CpeControlValidationError("arfcn must be a non-negative integer");
  if (command.pci === undefined || command.pci === null) {
    if (facts.frequencyLock !== true) throw new CpeControlValidationError("pci is required for a cell lock on this router (it locks one cell, not a frequency)");
    return { rat: command.rat, band, arfcn: command.arfcn, pci: null, scsKhz: null };
  }
  if (!Number.isInteger(command.pci) || command.pci < 0) throw new CpeControlValidationError("pci must be a non-negative integer");
  return { rat: command.rat, band, arfcn: command.arfcn, pci: command.pci, scsKhz: null };
}
