import type { SimSlotRef } from "../cellular.ts";
import { sameSimSlot } from "../cellular.ts";
import { CpeControlValidationError } from "../control-error.ts";
import { type WriteCheck, settleCheck } from "../device-access.ts";
import { type LanHttp, jsonAnswer, parseJsonText } from "../protocols/transport.ts";
import { fieldOf, intOf, textOf } from "../protocols/values.ts";
import { CpeApiError, CpeTransportError } from "../session-errors.ts";
import { type FormPage, parseFormPage, textAfter } from "./nradio-pages.ts";
import { noteSent } from "./readback.ts";
import type { DriverCellularState } from "./types.ts";

/**
 * The SIM switch of NRadio's NROS 2 web interface. Two pages have it: the SIM page, whose script
 * posts to `system/sim/mode`, and the cellular settings' `switch` form. Which of them a router has
 * is read before the write, so nothing is tried out. Both choose a card by its position in the
 * router's list; the module's status names the position in use (`simno`).
 */

export const SIM_PAGE = "/cgi-bin/luci/nradio/system/sim";
const SIM_MODE = `${SIM_PAGE}/mode`;
const SWITCH_PAGE = "/cgi-bin/luci/nradio/cellular/switch/model";
const FIELD = "cbid.cpecfg.config.";
const MAX_SLOTS = 4;
/** The module restarts with the other card: about a minute at worst, well inside one session's 90 seconds. */
const SWITCH_POLL_MS = 3_000;
const SWITCH_WAIT_MS = 45_000;

/** What the SIM switch needs of the driver's session. */
export interface NradioSimPort {
  http(): LanHttp;
  webPage(path: string): Promise<string | null>;
  submitPage(check: WriteCheck, path: string, fields: ReadonlyArray<readonly [string, string]>): Promise<void>;
  iface(): Promise<string | null>;
  /** The module's status, read now. */
  module(): Promise<Record<string, unknown>>;
}

/** The cards of a page in its order, and the one it is set to (`null`: it chooses by itself, or names none). */
export interface NradioSimCards {
  slots: SimSlotRef[];
  chosen: number | null;
}

/** Kinds in the page's order, each counted on its own: the second built-in card is `embedded` 2. */
function slotsOf(embedded: ReadonlyArray<boolean>): SimSlotRef[] {
  const count = { physical: 0, embedded: 0 };
  return embedded.slice(0, MAX_SLOTS).map((builtIn) => {
    const kind = builtIn ? "embedded" : "physical";
    return { kind, index: (count[kind] += 1) };
  });
}

/** The SIM page: what its script starts with, and the names it sends back (`null`: a page without the switch). */
export interface NradioSimPage extends NradioSimCards {
  token: string;
  cpeSection: string;
  simSection: string;
}

export function parseSimPage(html: string): NradioSimPage | null {
  if (!html.includes("nradio/system/sim/mode")) return null;
  const sent = (name: string): string | null => {
    const value = textAfter(html, `data['${name}']="`, '"') ?? textAfter(html, `data['${name}']='`, "'");
    return value !== null && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
  };
  const [token, cpeSection, simSection] = [sent("token"), sent("cpe_section"), sent("sim_section")];
  // The definition of the function comes first; the call carries the settings
  const state = textAfter(html, "stats_info({", ");", 8192);
  let info: unknown = null;
  try {
    info = state === null ? null : fieldOf(parseJsonText(`{${state}`, "system/sim"), "result");
  } catch {
    return null;
  }
  const max = intOf(fieldOf(info, "max"));
  if (token === null || cpeSection === null || simSection === null || max === null || max < 2) return null;
  // `0` is a card slot, every other type a built-in card
  const types = (textOf(fieldOf(info, "stype")) ?? "").split(",");
  return {
    token,
    cpeSection,
    simSection,
    slots: slotsOf(Array.from({ length: Math.min(max, MAX_SLOTS) }, (_, i) => !["0", "", undefined].includes(types[i]?.trim()))),
    chosen: textOf(fieldOf(info, "mode")) === "1" ? intOf(fieldOf(info, "cur")) : null,
  };
}

export interface NradioSwitchPage extends NradioSimCards {
  form: FormPage;
}

export function parseSwitchPage(html: string): NradioSwitchPage | null {
  const form = parseFormPage(html);
  const count = (form.options.get(`${FIELD}cur`) ?? []).filter((value) => /^[1-9]$/.test(value)).length;
  if (count < 2 || form.token === null) return null;
  const at = html.indexOf(`name="${FIELD}cur"`);
  const list = html.slice(at, html.indexOf("</select", at));
  const value = (name: string): string | undefined => form.fields.find(([key]) => key === `${FIELD}${name}`)?.[1];
  const chosen = intOf(value("cur"));
  return {
    form,
    slots: slotsOf(Array.from({ length: Math.min(count, MAX_SLOTS) }, (_, i) => /embedded|内置/i.test(textAfter(list.slice(Math.max(0, list.indexOf(`value="${i + 1}"`))), ">", "<") ?? ""))),
    // Without the mode the router has no automatic choice
    chosen: (value("dail_mode") ?? "1") === "1" && chosen !== null && chosen > 0 ? chosen : null,
  };
}

/**
 * The switch form set to the card at `position` by hand. Only fields a browser would send for that
 * card go along: its data monitoring, which the router switches off when it is missing.
 */
export function switchFields(page: NradioSwitchPage, position: number): Array<[string, string]> {
  const { form } = page;
  const kept = new Map(form.fields);
  const own = (name: string): string => `${FIELD}${name}${position}`;
  const monitored = kept.has(own("threshold_enabled"));
  const type = kept.get(own("threshold_type"));
  const monitoring = ["threshold_enabled", "threshold_type", type === "1" ? "threshold_date_total" : "threshold_date", "threshold_data", "threshold_percent"].flatMap((name): Array<[string, string]> => {
    const value = kept.get(own(name));
    return monitored && value !== undefined ? [[own(name), value]] : [];
  });
  return [
    ["token", form.token ?? ""],
    ["cbi.submit", "1"],
    ["cbi.apply", "1"],
    ...(form.names.has(`${FIELD}dail_mode`) ? [[`${FIELD}dail_mode`, "1"] as [string, string]] : []),
    [`${FIELD}cur`, String(position)],
    ...form.fields.filter(([name]) => name === `cbi.cbe.cpecfg.config.threshold_enabled${position}`),
    ...monitoring,
  ];
}

export class NradioSim {
  readonly #port: NradioSimPort;

  constructor(port: NradioSimPort) {
    this.#port = port;
  }

  async #page(): Promise<{ sim: NradioSimPage } | { path: string; form: NradioSwitchPage } | null> {
    const sim = parseSimPage((await this.#port.webPage(SIM_PAGE)) ?? "");
    if (sim) return { sim };
    const iface = await this.#port.iface();
    if (iface === null) return null;
    const path = `${SWITCH_PAGE}/${iface}`;
    const form = parseSwitchPage((await this.#port.webPage(path)) ?? "");
    return form && { path, form };
  }

  /** The position of the card in use (`null`: the router did not say). */
  async #inUse(): Promise<number | null> {
    try {
      return intOf((await this.#port.module())["simno"]);
    } catch (err) {
      if (this.#port.http().cut.aborted) throw err;
      return null;
    }
  }

  async read(): Promise<Pick<DriverCellularState, "simSlots" | "simSlot">> {
    const page = await this.#page();
    if (page === null) return {};
    const { slots, chosen } = "sim" in page ? page.sim : page.form;
    return { simSlots: slots, simSlot: slots[((await this.#inUse()) ?? chosen ?? 0) - 1] ?? null };
  }

  async set(slot: SimSlotRef, check: WriteCheck): Promise<void> {
    const page = await this.#page();
    if (page === null) throw new CpeControlValidationError("This router offers no choice of SIM card");
    const position = ("sim" in page ? page.sim : page.form).slots.findIndex((offered) => sameSimSlot(offered, slot)) + 1;
    if (position === 0) throw new CpeControlValidationError("This router has no such SIM slot");
    try {
      if ("sim" in page) await this.#mode(check, page.sim, position);
      else await this.#port.submitPage(check, page.path, switchFields(page.form, position));
    } catch (err) {
      // The router answers once it has restarted its connection: an answer lost there says nothing of the switch
      if (!(err instanceof CpeTransportError) || this.#port.http().cut.aborted) throw err;
    }
    const began = Date.now();
    let seen: number | null = null;
    for (let waited = 0; waited < SWITCH_WAIT_MS && Date.now() - began < SWITCH_WAIT_MS; waited += SWITCH_POLL_MS) {
      seen = (await this.#inUse()) ?? seen;
      if (seen === position) return settleCheck(check, true);
      await this.#port.http().sleep(SWITCH_POLL_MS);
    }
    if (seen === null) return settleCheck(check, null);
    // Set to the card and still on the other one: it may only be slow
    const after = await this.#page().catch(() => null);
    const chosen = after && ("sim" in after ? after.sim : after.form).chosen;
    settleCheck(check, chosen === position ? null : false, "no_change", "unclear_change");
  }

  async #mode(check: WriteCheck, page: NradioSimPage, position: number): Promise<void> {
    noteSent(check, "nradio", SIM_MODE);
    const fields = { token: page.token, mode: "1", cpe_section: page.cpeSection, sim_section: page.simSection, sim: String(position) };
    const res = await this.#port.http().request({ method: "POST", path: SIM_MODE, body: new URLSearchParams(fields).toString(), contentType: "application/x-www-form-urlencoded; charset=UTF-8", referer: SIM_PAGE });
    if (res.status >= 400) throw new CpeApiError(`http${res.status}`, "sim/mode refused");
    const code = intOf(fieldOf(fieldOf(jsonAnswer(res, "sim/mode"), "result"), "code"));
    if (code !== null && code !== 0) throw new CpeApiError(String(code), "sim/mode refused");
  }
}
