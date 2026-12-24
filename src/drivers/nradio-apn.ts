import { type ApnChoice, type ApnRestore, type ApnView, isApnName } from "../cellular.ts";
import { CpeControlValidationError } from "../control-error.ts";
import { type WriteCheck, settleCheck } from "../device-access.ts";
import { jsonAnswer } from "../protocols/transport.ts";
import { fieldOf, intOf, textOf } from "../protocols/values.ts";
import { CpeApiError, CpeTransportError } from "../session-errors.ts";
import { FENGSUI_APN_PROFILE } from "./cellular.ts";
import { parseFormPage, textAfter } from "./nradio-pages.ts";
import type { NradioSimPort } from "./nradio-sim.ts";
import { noteSent } from "./readback.ts";
import type { DriverCellularState } from "./types.ts";
import { askWriteGate } from "./write-forms.ts";

/**
 * Access points on NRadio's NROS 2 web interface: a list of profiles, and for each SIM card the one
 * it uses, or none (the router then goes by the card). FengSui writes one profile of its own and
 * says which one the card in use takes; every other profile stays as it is. The router's list hands
 * out its passwords in clear: they are dropped as it is read.
 */

const APN_PAGE = "/cgi-bin/luci/nradio/cellular/apn";
/** The longest value the router's page takes. */
const MAX_VALUE = 32;
const AUTH = { none: "0", pap: "1", chap: "2" } as const;
const IP_TYPES = { ipv4: "ip", ipv6: "ipv6", ipv4v6: "ipv4v6" } as const;
/** A profile by the router's name for it, as it may be kept for the way back. */
const PROFILE_NAME = /^[A-Za-z0-9_-]{1,32}$/;

type ApnPort = Pick<NradioSimPort, "http" | "webPage" | "iface">;

export interface NradioApnProfile {
  name: string;
  view: ApnView;
}

/** `apn/list`, without what must not be kept: of the credentials only whether there is a user name. */
export function parseNradioApnList(result: unknown): NradioApnProfile[] | null {
  if (!Array.isArray(result)) return null;
  const keyOf = <K extends string>(names: Readonly<Record<K, string>>, value: string | null): K | null => (Object.keys(names) as K[]).find((key) => names[key] === value) ?? null;
  return result.slice(0, 64).flatMap((entry): NradioApnProfile[] => {
    const name = textOf(fieldOf(entry, "name"));
    if (name === null) return [];
    const apn = textOf(fieldOf(entry, "apn"));
    return [{
      name,
      view: {
        // A profile that is switched off leaves the choice to the router
        mode: textOf(fieldOf(entry, "custom_apn")) === "1" ? "manual" : "auto",
        apn: isApnName(apn) ? apn : null,
        ipType: keyOf(IP_TYPES, textOf(fieldOf(entry, "pdptype"))),
        auth: keyOf(AUTH, textOf(fieldOf(entry, "auth")) ?? "0"),
        hasUsername: textOf(fieldOf(entry, "username")) !== null,
      },
    }];
  });
}

/** What the page's list for the card in use holds: the field `save_sim` names it by, the profiles on offer, the one chosen (`""`: none). */
export interface NradioApnPage {
  token: string;
  field: string;
  names: string[];
  chosen: string;
}

export function parseNradioApnPage(html: string, iface: string): NradioApnPage | null {
  // The router splits the field's name at its underscores
  if (iface.includes("_")) return null;
  const token = textAfter(html, "data['token']='", "'");
  const form = parseFormPage(html);
  const prefix = `apn_cfg${iface}`;
  const name = [...form.names].find((field) => field.startsWith(prefix) && /^[1-9]$/.test(field.slice(prefix.length)));
  if (token === null || !/^[A-Za-z0-9]{1,128}$/.test(token) || name === undefined) return null;
  return {
    token,
    field: `${iface}_${name.slice(prefix.length)}_apn_cfg`,
    names: (form.options.get(name) ?? []).filter((value) => value !== ""),
    chosen: form.fields.find(([field]) => field === name)?.[1] ?? "",
  };
}

export class NradioApn {
  readonly #port: ApnPort;

  constructor(port: ApnPort) {
    this.#port = port;
  }

  async #post(path: string, fields: Readonly<Record<string, string>>): Promise<unknown> {
    const res = await this.#port.http().request({ method: "POST", path: `${APN_PAGE}/${path}`, body: new URLSearchParams(fields).toString(), contentType: "application/x-www-form-urlencoded; charset=UTF-8", referer: APN_PAGE });
    if (res.status >= 400) throw new CpeApiError(`http${res.status}`, `apn/${path} refused`);
    return fieldOf(jsonAnswer(res, `apn/${path}`), "result");
  }

  /** One write. The router restarts its connection before it answers, so a lost answer is left to the read-back. */
  async #write(check: WriteCheck, path: "save" | "save_sim", fields: Readonly<Record<string, string>>): Promise<void> {
    noteSent(check, "nradio", `${APN_PAGE}/${path}`);
    try {
      const code = intOf(fieldOf(await this.#post(path, fields), "code"));
      if (code !== null && code !== 0) throw new CpeApiError(String(code), `apn/${path} refused`);
    } catch (err) {
      if (!(err instanceof CpeTransportError) || this.#port.http().cut.aborted) throw err;
    }
  }

  async #page(): Promise<{ page: NradioApnPage; iface: string } | null> {
    const iface = await this.#port.iface();
    const page = iface === null ? null : parseNradioApnPage((await this.#port.webPage(`${APN_PAGE}/model/${iface}`)) ?? "", iface);
    return page && iface !== null ? { page, iface } : null;
  }

  async #profiles(iface: string): Promise<NradioApnProfile[] | null> {
    try {
      return parseNradioApnList(await this.#post("list", { model: iface }));
    } catch (err) {
      if (this.#port.http().cut.aborted) throw err;
      return null;
    }
  }

  async read(): Promise<Pick<DriverCellularState, "apn" | "apnRestore">> {
    const now = await this.#page();
    if (now === null) return {};
    const { chosen } = now.page;
    const none = { apn: null, ipType: null, auth: null, hasUsername: null };
    if (chosen === "") return { apn: { mode: "auto", ...none }, apnRestore: { mode: "auto" } };
    const view = (await this.#profiles(now.iface))?.find((profile) => profile.name === chosen)?.view;
    return {
      apn: view?.mode === "auto" ? { mode: "auto", ...none } : (view ?? { mode: null, ...none }),
      // FengSui's own profile has been written over by the time it would be put back
      apnRestore: chosen !== FENGSUI_APN_PROFILE && PROFILE_NAME.test(chosen) ? { mode: "profile", id: chosen } : null,
    };
  }

  async #ready(): Promise<{ page: NradioApnPage; iface: string }> {
    const now = await this.#page();
    if (now === null) throw new CpeControlValidationError("The router's access point page could not be read: nothing was sent");
    return now;
  }

  async set(choice: ApnChoice, check: WriteCheck): Promise<void> {
    const { page, iface } = await this.#ready();
    if (choice.mode === "auto") return await this.#use(page, "", check);
    if ([choice.apn, choice.username, choice.password].some((value) => value.length > MAX_VALUE)) throw new CpeControlValidationError(`This router takes an access point name, a user name and a password of ${MAX_VALUE} characters at most`);
    await this.#write(check, "save", { modelname: iface, name: FENGSUI_APN_PROFILE, custom_apn: "1", auth: AUTH[choice.auth], apn: choice.apn, username: choice.username, password: choice.password, pdptype: IP_TYPES[choice.ipType] });
    // A profile the router did not keep must not be the one it connects with
    const kept = async (): Promise<boolean | null> => {
      const profiles = await this.#profiles(iface);
      const view = profiles?.find((profile) => profile.name === FENGSUI_APN_PROFILE)?.view;
      return profiles && view?.mode === "manual" && view.apn === choice.apn && view.ipType === choice.ipType && view.auth === choice.auth;
    };
    if ((await kept()) !== true) throw new CpeApiError("unsaved", "The router did not keep the access point profile");
    // Where the card uses it already, saving it reconnected with it
    if (page.chosen === FENGSUI_APN_PROFILE) return settleCheck(check, true);
    askWriteGate(check);
    await this.#use(page, FENGSUI_APN_PROFILE, check);
  }

  async restore(restore: ApnRestore, check: WriteCheck): Promise<void> {
    if (restore.mode === "context") throw new CpeControlValidationError("This router keeps its access points as profiles: there is no such one to go back to");
    const { page } = await this.#ready();
    const name = restore.mode === "auto" ? "" : restore.id;
    if (name !== "" && (name === FENGSUI_APN_PROFILE || !page.names.includes(name))) throw new CpeControlValidationError("The access point profile that was in use is no longer on the router: nothing was sent");
    await this.#use(page, name, check);
  }

  /** The profile the card in use takes (`""`: none, the router's own choice), read back from the page. */
  async #use(page: NradioApnPage, name: string, check: WriteCheck): Promise<void> {
    if (page.chosen === name) return settleCheck(check, true);
    await this.#write(check, "save_sim", { token: page.token, [page.field]: name });
    const after = await this.#page().catch(() => null);
    settleCheck(check, after === null ? null : after.page.chosen === name);
  }
}
