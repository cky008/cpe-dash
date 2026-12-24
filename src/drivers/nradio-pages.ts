import type { NetworkMode } from "../cellular.ts";
import type { CellLockState, DriverRat } from "../protocols/readings.ts";
import { arfcnOf, bandOf, fieldOf, isPlainObject, pciOf, textOf } from "../protocols/values.ts";

/**
 * The cellular settings pages of NRadio's own web interface (LuCI forms): what a page's form holds,
 * the band lock and the network mode it shows, and the fields a browser would send back. Pure
 * functions; the driver does the requests.
 */

/** Longest page read (the lock page with its scripts is well below). */
const MAX_PAGE_CHARS = 1_048_576;
const MAX_FIELDS = 256;

/** The text after `label` up to the next `end`, bounded: no regex on router HTML. */
export function textAfter(html: string, label: string, end: string, max = 64): string | null {
  const at = html.indexOf(label);
  if (at < 0) return null;
  const start = at + label.length;
  const stop = html.indexOf(end, start);
  if (stop < 0 || stop - start > max) return null;
  const text = html.slice(start, stop).replace(/&nbsp;|\s+/g, " ").trim();
  return text === "" ? null : text;
}

/** The model and the version on the status page of NROS 2: the first two values of its device panel (`null`: no such panel). */
export function statusPageDevice(html: string): [string | null, string | null] {
  const at = html.indexOf("device-panel pc_box");
  if (at < 0) return [null, null];
  const cell = '<div class="col-sm-7 col-xs-7 text-right">';
  const panel = html.slice(at, at + 8192);
  const next = panel.indexOf(cell) + cell.length;
  return [textAfter(panel, cell, "</div>", 512), textAfter(panel.slice(next), cell, "</div>", 512)];
}

const ENTITIES: Readonly<Record<string, string>> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#34;": '"', "&#39;": "'" };

function decoded(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#34|#39);/g, (entity) => ENTITIES[entity] ?? entity);
}

/** The attributes of one tag, names in lower case (a flag without a value reads as empty text). */
function attributesOf(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of text.matchAll(/([A-Za-z][\w:.-]{0,63})(?:\s{0,8}=\s{0,8}(?:"([^"]*)"|'([^']*)'|([^\s"'=]+)))?/g)) {
    const name = (match[1] ?? "").toLowerCase();
    if (!out.has(name)) out.set(name, decoded(match[2] ?? match[3] ?? match[4] ?? ""));
  }
  return out;
}

/** The page without its scripts, whose text may spell tags of its own. */
function withoutScripts(html: string): string {
  let out = "";
  let from = 0;
  const lower = html.toLowerCase();
  for (;;) {
    const open = lower.indexOf("<script", from);
    if (open < 0) return out + html.slice(from);
    out += html.slice(from, open);
    const close = lower.indexOf("</script>", open);
    if (close < 0) return out;
    from = close + "</script>".length;
  }
}

export interface FormPage {
  /** What a browser would send back with nothing changed, buttons left out. */
  fields: Array<[string, string]>;
  /** The values a list or a set of radio buttons offers, by field name. */
  options: Map<string, string[]>;
  /** Every field the form has, a switch that is off included. */
  names: Set<string>;
  /** The request token the form carries. */
  token: string | null;
}

export function parseFormPage(html: string): FormPage {
  const page: FormPage = { fields: [], options: new Map(), names: new Set(), token: null };
  const offer = (name: string, value: string): void => void page.options.set(name, [...(page.options.get(name) ?? []), value]);
  let list: { name: string; first: string | null; selected: string | null } | null = null;
  const closeList = (): void => {
    const value = list?.selected ?? list?.first;
    if (list && value != null) page.fields.push([list.name, value]);
    list = null;
  };
  let seen = 0;
  for (const match of withoutScripts(html.slice(0, MAX_PAGE_CHARS)).matchAll(/<(input|select|option|\/select)\b([^>]{0,4096})>/gi)) {
    const tag = (match[1] ?? "").toLowerCase();
    if (tag === "/select") {
      closeList();
      continue;
    }
    const attributes = attributesOf(match[2] ?? "");
    const value = attributes.get("value") ?? "";
    if (tag === "option") {
      if (!list) continue;
      offer(list.name, value);
      list.first ??= value;
      if (attributes.has("selected")) list.selected ??= value;
      continue;
    }
    closeList();
    const name = attributes.get("name") ?? "";
    if (name === "" || (seen += 1) > MAX_FIELDS) continue;
    page.names.add(name);
    if (tag === "select") {
      list = { name, first: null, selected: null };
      continue;
    }
    const type = (attributes.get("type") ?? "text").toLowerCase();
    if (["submit", "button", "reset", "file", "image"].includes(type)) continue;
    if (type === "radio") offer(name, value);
    if ((type === "radio" || type === "checkbox") && !attributes.has("checked")) continue;
    if (name === "token") page.token ??= value;
    page.fields.push([name, value]);
  }
  closeList();
  return page;
}

/** Bands by the page's own label: `sa`, `nsa`, `nr`, `lte`, `wcdma`. */
export interface BandGroup {
  label: string;
  bands: number[];
}

/** `sa-78,lte-1:3`: a label, then the bands it is locked to (none: no lock under that label). */
export function parseBandGroups(text: string | null | undefined): BandGroup[] {
  return (text ?? "")
    .split(",")
    .slice(0, 8)
    .flatMap((item) => {
      const [label, bands] = item.trim().split("-");
      if (!label || bands === undefined) return [];
      return [{ label: label.toLowerCase(), bands: bands.split(":").flatMap((band) => bandOf(band) ?? []) }];
    });
}

const NR_LABELS: ReadonlySet<string> = new Set(["sa", "nsa", "nr"]);

/** The bands under one RAT's labels, `null` where the page has no such label. */
function bandsUnder(groups: ReadonlyArray<BandGroup>, rat: DriverRat): number[] | null {
  const own = groups.filter(({ label }) => (rat === "LTE" ? label === "lte" : NR_LABELS.has(label)));
  return own.length === 0 ? null : [...new Set(own.flatMap(({ bands }) => bands))].sort((a, b) => a - b);
}

/** The section a cellular settings page edits: `cbid.cpecfg.<interface>sim<card>.<option>`. */
export interface CellularSection {
  iface: string;
  sim: string;
  /** `cpecfg.<interface>sim<card>` */
  section: string;
}

function sectionOf(page: FormPage): CellularSection | null {
  for (const name of page.names) {
    const match = /^cbid\.(cpecfg\.([A-Za-z0-9_-]{1,24})sim(\d{1,2}))\.[a-z0-9_]{1,32}$/.exec(name);
    if (match?.[1] && match[2] && match[3]) return { section: match[1], iface: match[2], sim: match[3] };
  }
  return null;
}

const valueOf = (page: FormPage, name: string): string | null => page.fields.find(([key]) => key === name)?.[1] ?? null;

/** The lock page (`cellular/cpelock`): the band lock it shows, and what it can write. */
export interface NradioLockPage extends CellularSection {
  page: FormPage;
  token: string;
  /** The bands the page offers; empty where this router's page locks no bands. */
  offered: BandGroup[];
  /** Whether a label takes more than one band. */
  multi: boolean;
  /** The band lock in force, as the page writes it; empty for none. */
  freq: string;
}

export function parseNradioLockPage(html: string): NradioLockPage | null {
  const page = parseFormPage(html);
  const at = sectionOf(page);
  if (!at || !page.token) return null;
  const field = `cbid.${at.section}`;
  const id = `${field}.freq`.replaceAll(".", "_");
  const locksBands = page.names.has(`${field}.custom_freq`) && page.names.has(`${field}.freq`);
  return {
    ...at,
    page,
    token: page.token,
    offered: locksBands ? parseBandGroups(textAfter(html, `option_val_list_${id}="`, '"', 2048)) : [],
    multi: textAfter(html, `option_multi_${id}="`, '"') === "1",
    // The page keeps the list of an earlier lock while the lock is off
    freq: locksBands && valueOf(page, `${field}.custom_freq`) === "1" ? (valueOf(page, `${field}.freq`) ?? "") : "",
  };
}

/** The bands a lock page is locked to, and the ones it offers (`null`: the page has none of that RAT). */
export function bandsOnPage(page: NradioLockPage, rat: DriverRat): { locked: number[] | "all" | null; offered: number[] | null } {
  const offered = bandsUnder(page.offered, rat);
  const locked = bandsUnder(parseBandGroups(page.freq), rat) ?? [];
  return { offered, locked: locked.length > 0 ? locked : offered === null ? null : "all" };
}

/**
 * The page's band list for a lock; `""` for no lock at all, `null` where the page could not write it
 * (a band it does not offer, or several under a label that takes one). Every label is named, as the
 * page's own script does; a label without a band keeps all of its bands.
 */
export function bandListFor(page: NradioLockPage, lte: ReadonlyArray<number> | "all", nr: ReadonlyArray<number> | "all" | null): string | null {
  const current = parseBandGroups(page.freq);
  const placed = new Set<string>();
  const groups = page.offered.map(({ label, bands }): BandGroup => {
    const rat = label === "lte" ? "LTE" : NR_LABELS.has(label) ? "NR" : null;
    const wanted = rat === "LTE" ? lte : rat === "NR" ? nr : null;
    if (wanted === null) return { label, bands: current.find((group) => group.label === label)?.bands ?? [] };
    if (wanted === "all") return { label, bands: [] };
    const own = wanted.filter((band) => bands.includes(band));
    for (const band of own) placed.add(`${rat}${band}`);
    return { label, bands: own };
  });
  const asked = [...(lte === "all" ? [] : lte.map((band) => `LTE${band}`)), ...(nr === null || nr === "all" ? [] : nr.map((band) => `NR${band}`))];
  if (asked.some((band) => !placed.has(band)) || (!page.multi && groups.some(({ bands }) => bands.length > 1))) return null;
  return groups.every(({ bands }) => bands.length === 0) ? "" : groups.map(({ label, bands }) => `${label}-${bands.join(":")}`).join(",");
}

/** What every submit of the lock page carries: the token, "save and apply", and the page's own move policy. */
function submitBase(page: NradioLockPage): Array<[string, string]> {
  const mobility = valueOf(page.page, `cbid.${page.section}.mobility`);
  return [["token", page.token], ["cbi.submit", "1"], ["cbi.apply", "1"], ...(mobility === null ? [] : [[`cbid.${page.section}.mobility`, mobility] as [string, string]])];
}

/** The lock page's fields for a band list; `""` takes every lock off (the page drops a cell lock with it). */
export function bandLockFields(page: NradioLockPage, freq: string): Array<[string, string]> {
  const field = `cbid.${page.section}`;
  return [...submitBase(page), [`${field}.earfreq_mode`, "band"], ...(freq === "" ? [[`${field}.custom_freq`, "0"] as [string, string]] : [[`${field}.custom_freq`, "1"] as [string, string], [`${field}.freq`, freq] as [string, string]])];
}

export interface PageCell {
  band: number | null;
  arfcn: number;
  pci: number | null;
}

/** The page numbers its two cell locks by generation. */
const GENERATION: Readonly<Record<DriverRat, "4" | "5">> = { LTE: "4", NR: "5" };

/**
 * The lock page's fields for the cells to stay on, typed in by hand as the page allows; `null` where
 * the page could not write them. The page drops the lock of a RAT that is not named.
 */
export function cellLockFields(page: NradioLockPage, cells: Partial<Record<DriverRat, PageCell>>): Array<[string, string]> | null {
  const field = `cbid.${page.section}`;
  const rats = (["LTE", "NR"] as const).filter((rat) => cells[rat] !== undefined);
  const kinds = page.page.options.get(`${field}.earfreq_mode`) ?? [];
  // Some routers hold one kind of lock at a time and name it; the others leave the kind empty for cells
  const named = kinds.some((kind) => kind.startsWith("earfcn"));
  if (rats.length === 0 || (named && rats.length > 1)) return null;
  const out = [...submitBase(page), [`${field}.earfreq_mode`, named ? `earfcn${GENERATION[rats[0] ?? "LTE"]}` : ""] as [string, string]];
  for (const rat of rats) {
    const cell = cells[rat];
    const n = GENERATION[rat];
    if (!cell || !page.page.names.has(`${field}.custom_earfcn${n}`) || !page.page.names.has(`${field}.earfcn${n}`)) return null;
    out.push([`cbi.cbe.${page.section}.custom_earfcn${n}`, "1"], [`${field}.custom_earfcn${n}`, "1"], [`${field}.earfcn${n}_mode`, "1"], [`${field}.earfcn${n}`, String(cell.arfcn)]);
    if (cell.pci !== null) {
      if (!page.page.names.has(`${field}.pci${n}`)) return null;
      out.push([`${field}.pci${n}`, String(cell.pci)]);
    }
    if (page.page.names.has(`${field}.band${n}`)) {
      const offered = page.page.options.get(`${field}.band${n}`);
      if (cell.band === null || (offered && !offered.includes(String(cell.band)))) return null;
      out.push([`${field}.band${n}`, String(cell.band)]);
    }
  }
  return out;
}

/** The cell locks the router keeps (`cpestatus/info`: `result.cfg.lte` / `.nr`, empty text for none). */
export function parseNradioCells(answer: unknown): Record<DriverRat, CellLockState> | null {
  const cfg = fieldOf(fieldOf(answer, "result"), "cfg");
  const cellOf = (rat: DriverRat): CellLockState | null => {
    const cell = fieldOf(cfg, rat === "LTE" ? "lte" : "nr");
    if (!isPlainObject(cell) || !("EARFCN" in cell)) return null;
    if (textOf(cell["EARFCN"]) === null) return { locked: false };
    return { locked: true, arfcn: arfcnOf(cell["EARFCN"], rat), pci: pciOf(cell["PCI"], rat), band: bandOf(cell["BAND"]) };
  };
  const [lte, nr] = [cellOf("LTE"), cellOf("NR")];
  return lte && nr ? { LTE: lte, NR: nr } : null;
}

/** The page's names of the network modes (`nsa` is "NSA preferred" there, the only NSA choice it has). */
const PAGE_MODES: Readonly<Partial<Record<NetworkMode, string>>> = { auto: "auto", nr_sa: "sa_only", nr_nsa: "nsa", lte: "lte", wcdma: "wcdma" };

function modeOfPage(value: string | null): NetworkMode | null {
  return (Object.keys(PAGE_MODES) as NetworkMode[]).find((mode) => PAGE_MODES[mode] === value) ?? null;
}

/** The mode page (`cellular/cpecfg`): the mode in use and the ones it offers. */
export interface NradioModePage extends CellularSection {
  page: FormPage;
  token: string;
  /** The page's own word for the mode in use. */
  value: string;
  mode: NetworkMode | null;
  modes: NetworkMode[];
}

export function parseNradioModePage(html: string): NradioModePage | null {
  const page = parseFormPage(html);
  const at = sectionOf(page);
  const value = at && valueOf(page, `cbid.${at.section}.mode`);
  if (!at || !page.token || !value) return null;
  const modes = (page.options.get(`cbid.${at.section}.mode`) ?? []).flatMap((option) => modeOfPage(option) ?? []);
  return { ...at, page, token: page.token, value, mode: modeOfPage(value), modes };
}

/**
 * The mode page's fields with the mode alone changed. Everything else goes back as the page holds it:
 * the page takes a switch that is missing (roaming, carrier aggregation) as switched off.
 */
export function modeFields(page: NradioModePage, value: string): Array<[string, string]> {
  const name = `cbid.${page.section}.mode`;
  const own = new Set(["cbi.submit", "cbi.apply", name]);
  return [...page.page.fields.filter(([key]) => /^(?:cbid?\.|token$)/.test(key) && !own.has(key)), ["cbi.submit", "1"], ["cbi.apply", "1"], [name, value]];
}

/** The page's word for a mode it offers, `null` for one it does not. */
export function pageModeValue(page: NradioModePage, mode: NetworkMode): string | null {
  return page.modes.includes(mode) ? (PAGE_MODES[mode] ?? null) : null;
}

const BOUNDARY = "----nradio-settings-form";

/** The fields as the page's form sends them (`multipart/form-data`). */
export function multipartOf(fields: ReadonlyArray<readonly [string, string]>): { body: string; contentType: string } {
  const parts = fields.map(([name, value]) => {
    if (/["\r\n]/.test(name) || value.includes(BOUNDARY)) throw new Error("Refusing a form field the settings page could not hold");
    return `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  });
  return { body: `${parts.join("")}--${BOUNDARY}--\r\n`, contentType: `multipart/form-data; boundary=${BOUNDARY}` };
}
