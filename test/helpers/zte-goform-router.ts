import { DriverCpeClient } from "../../src/drivers/client.ts";
import { ucs2Hex } from "../../src/drivers/sms.ts";
import { type ZteDigest, ZTE_LTE_ALL_MASK, ZTE_NR_ALL_BANDS, zteActionDigest, zteBranch, zteGoformProtocol, zteLoginPassword, zteReqprocPassword } from "../../src/drivers/zte/goform.ts";
import { LanRouterMock, type LanRequestRecord } from "./lan-router.ts";

/**
 * A stand-in for a ZTE router with the goform pages: versions, the login nonce (or `config.js`), a
 * password, lock values the writes change, and the SMS store of the router's own page. Placeholder
 * values only; nothing here talks to a real router.
 */

export const ZTE_PASSWORD = "test-password";
export const ZTE_LD = "A1B2C3D4E5F60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8F90";
/** The login nonce of a router that spells the interface `reqproc`. */
export const ZTE_RANDOM_LOGIN = "5e8f1c2a";

export const ZTE_VERSION = { modelName: "MC888", hardwareVersion: "MC888HW-1.0.0", waInnerVersion: "BD_ZTE_MC888V1.0.0B05", crVersion: "CR_ZTE_MC888V1.0.0B05" };

/** A stored message as the router lists it (`tag`: `0` read, `1` unread, `2` sent, `3` not sent, `4` draft). */
export interface ZteSmsRow {
  id: number;
  number: string;
  /** UTF-16 hexadecimal, as the router keeps it. */
  content: string;
  tag: string;
  date: string;
}

export interface ZteState {
  loggedIn: boolean;
  rd: number;
  values: Record<string, string>;
  posts: Array<{ goformId: string; fields: URLSearchParams }>;
  /** The cells an F50-type router holds locked. */
  lockedCells: Array<{ rat: string; pci: string; earfcn: string }>;
  sms: ZteSmsRow[];
  /** What a status slot answers (`4` send, `6` delete); a slot nothing was asked of answers no status at all. */
  smsStatus: Record<string, string>;
  nextSmsId: number;
}

export interface ZteRouterOptions {
  ld?: string | null;
  configJs?: string;
  hw?: string;
  model?: string;
  loginResult?: string;
  lock?: { left: string; wait: string };
  /** The messages the router starts with (`false`: a firmware without SMS). */
  sms?: ZteSmsRow[] | false;
  /** What the send slot says after a send (`3` sent, `2` failed, `1` still sending). */
  sendStatus?: string;
  /** What the router answers a `SEND_SMS` with instead of `success`. */
  sendResult?: string;
  /** A firmware that hands back the first page whatever page is asked for. */
  smsIgnoresPage?: boolean;
  /** A firmware that hands back at most this many messages a page, whatever the page asks for. */
  smsPageCap?: number;
  /**
   * The ZXIC firmware's spelling: `/reqproc/proc_get` and `/reqproc/proc_post`, a login by user name
   * and nonce, a `random` cookie, and `CSRFToken` on writes. Its versions name only `cr_version`.
   */
  reqproc?: boolean;
  /** The unread count the firmware reports (some lag behind the rows). */
  unreadCount?: string;
  /** Writes the router answers with `failure` (after checking the session and the signature); a refused `DEVELOPER_OPTION_LOGIN` answers `3`, as a refused login does. */
  refuse?: ReadonlyArray<string>;
  /** The ordinary login takes whatever password it is sent. */
  anyLogin?: boolean;
  /** Writes the router answers `success` and does nothing about. */
  ignore?: ReadonlyArray<string>;
  /** Writes that leave the router with these values instead of what they asked for. */
  alters?: Readonly<Record<string, Record<string, string>>>;
  /** Values the router reports from the start, beside or in place of the usual ones. */
  values?: Readonly<Record<string, string>>;
  /**
   * An MC888-type firmware that also takes the 5G lock forms ZTE's community tools send (the bands apart or
   * as one list, the cell packed). Left out: it takes its older forms alone, and a form it does not know
   * is answered `failure` and not listed in `state.posts`.
   */
  publicNrForms?: boolean;
  /** The MC888 Pro's field names: `flux_` for the data limit, `dial_` for roaming, `apn_` for the access point; the plain ones are refused. */
  prefixedForms?: boolean;
  /** The data limit is one form: refused unless all six of its fields are there, which the router reports from the start. */
  wholeLimit?: boolean;
  /** The bare `apn_mode=auto` is answered `success` and changes nothing: the whole form is needed. */
  autoNeedsWhole?: boolean;
  /** A connection that does not follow `CONNECT_NETWORK` / `DISCONNECT_NETWORK` (it stays as it is). */
  pppSticks?: boolean;
  /** The device lists `lan_station_list` and `station_list` answer (left out: an empty value, as a firmware without them). */
  stations?: { lan?: unknown[]; wifi?: unknown[] };
  /** The admin password the router takes (default `ZTE_PASSWORD`). */
  password?: string;
  /** An MC888-type firmware that keeps its `Z5g_lockcell_*` lock through the packed unlock. */
  z5gLockSticks?: boolean;
  /** The router reports its SIM card's PIN state, its roaming switch and its data limit. */
  sim?: boolean;
  /** The SIM card's PIN (default `1234`); a wrong one costs an attempt. */
  simPin?: string;
  /** A router with built-in cards: `sim_slot` reads this at the start (left out: no slot to switch). */
  simSlot?: string;
  /** What the network answers a USSD code with (left out: nothing, the flag stays busy). */
  ussd?: { text: string; awaitsReply?: boolean } | { flag: string };
  /**
   * A router that searches for networks: `scan` is the list a search leaves in `m_netselect_contents`,
   * `busy` how many times `m_netselect_status` still says it is searching, `register` what
   * `m_netselect_result` says after `SET_NETWORK` (left out: it never says).
   */
  operators?: { scan: string; busy?: number; register?: "manual_success" | "manual_fail" };
  /** A router with access point profiles: one `name($)apn($)…` string each, the first in use; `mode` is `apn_mode` at the start (default `auto`). */
  apn?: { profiles: string[]; mode?: "auto" | "manual"; room?: string };
  /** The router's address (default `http://192.168.0.1`). */
  url?: string;
  /** The page's `js/service.js` (left out: 404, as a router that does not serve it there). */
  serviceJs?: string;
  /** An MC801A: `nr5g_band_mask` always reads empty, `nr5g_nsa_band_lock` names the bands in use, the router's own after a release. */
  writeOnlyNrMask?: boolean;
  /** The digest the router checks `AD` with (left out: SHA-256 with a login nonce, MD5 without). */
  signs?: ZteDigest;
  /**
   * The F50 family: `LTE_BAND_LOCK` takes a decimal list, `CELL_LOCK` adds to `locked_cell_info` (as a
   * list, or as JSON `text`), and `network_information` is filled only when it is asked for alone, its
   * fields unwrapped (`flat`), in an object of that name (`nested`) or as JSON text (`text`).
   */
  f50?: { info?: Record<string, string>; shape?: "flat" | "nested" | "text"; cells?: "list" | "text" | "none" };
  /** `CPE_ALLOW_PLAINTEXT_LOGIN`: the client may send the password Base64-encoded (default `false`). */
  allowPlainLogin?: boolean;
}

/** The data limit's fields as the MC888 Pro spells them (ha-zte-router-5g-monitor, its page's own form). */
const LIMIT_PREFIXED: Readonly<Record<string, string>> = {
  data_volume_limit_switch: "flux_data_volume_limit_switch",
  data_volume_limit_unit: "flux_data_volume_limit_unit",
  data_volume_limit_size: "flux_data_volume_limit_size",
  data_volume_alert_percent: "flux_data_volume_alert_percent",
  wan_auto_clear_flow_data_switch: "flux_auto_clear_flow_data_switch",
  traffic_clear_date: "flux_clear_date",
};

/** An access point profile the way the goform pages store one. */
export function zteApnProfile(name: string, apn: string, pdp = "IP", auth = "none", user = "", pass = ""): string {
  return [name, apn, "manual", "*99#", auth, user, pass, pdp, "auto", "", "auto", "", ""].join("($)");
}

/** A message row; `text` is stored as UTF-16 hexadecimal. */
export function zteSms(id: number, number: string, text: string, tag = "1", date = "26,11,10,12,34,56,+0"): ZteSmsRow {
  return { id, number, content: ucs2Hex(text), tag, date };
}

export function zteRouter(opts: ZteRouterOptions = {}) {
  const ld = opts.ld === undefined ? ZTE_LD : opts.ld;
  const hash = opts.signs ?? (ld ? "sha256" : "md5");
  const version = { ...ZTE_VERSION, hardwareVersion: opts.hw ?? ZTE_VERSION.hardwareVersion, modelName: opts.model ?? ZTE_VERSION.modelName };
  const password = opts.password ?? ZTE_PASSWORD;
  const expectedPassword = ld
    ? zteLoginPassword({ kind: "sha256-ld", ld }, password)
    : opts.configJs?.includes("SHA256:1")
      ? zteLoginPassword({ kind: "sha256" }, password)
      : zteLoginPassword({ kind: "base64" }, password);
  const state: ZteState = {
    loggedIn: false,
    rd: 0,
    posts: [],
    lockedCells: [],
    sms: opts.sms === false || opts.sms === undefined ? [] : opts.sms.map((row) => ({ ...row })),
    smsStatus: {},
    nextSmsId: 900,
    values: {
      model_name: version.modelName,
      hardware_version: version.hardwareVersion,
      wa_inner_version: version.waInnerVersion,
      cr_version: version.crVersion,
      psw_fail_num_str: opts.lock?.left ?? "5",
      login_lock_time: opts.lock?.wait ?? "0",
      lte_band_lock: `0x${ZTE_LTE_ALL_MASK}`,
      nr5g_band_mask: ZTE_NR_ALL_BANDS.join(","),
      lte_pci_lock: "0",
      lte_earfcn_lock: "0",
      nr5g_cell_lock: "0,0,0,0",
      // The merged firmware (MC888 / MC8830) reports the NR cell lock it takes in fields of its own
      ...(zteBranch(version) === 2 ? { Z5g_lockcell_pci: "0", Z5g_lockcell_arfcn: "0", Z5g_lockcell_band: "0", Z5g_lockcell_scs: "0" } : {}),
      net_select: "WL_AND_5G",
      network_type: "ENDC",
      wan_active_band: "LTE BAND 1",
      wan_active_channel: "300",
      lte_pci: "d3",
      lte_rsrp: "-81",
      ppp_status: "ppp_connected",
      // A router with a SIM card to manage: its PIN state, roaming switch and data limit (left out: the keys read empty)
      ...(opts.sim ? { pinnumber: "3", puknumber: "10", pin_status: "0", modem_main_state: "modem_init_complete", roam_setting_option: "off", data_volume_limit_switch: "0" } : {}),
      ...(opts.simSlot === undefined ? {} : { sim_slot: opts.simSlot }),
      ...(opts.operators ? { net_select_mode: "auto_select", m_netselect_save: "auto_select" } : {}),
      ...(opts.apn
        ? {
            ...Object.fromEntries(opts.apn.profiles.map((profile, slot) => [`APN_configtmp${slot}`, profile])),
            apn_mode: opts.apn.mode ?? "auto",
            ...(opts.apn.room === undefined ? {} : { apn_num_preset: opts.apn.room }),
          }
        : {}),
    },
  };
  /** The profile in use shows through the keys the page reads the access point from. */
  let apnIndex = "0";
  const currentIndex = (): string => apnIndex;
  const showApn = (): void => {
    if (!opts.prefixedForms) state.values["Current_index"] = apnIndex;
    const fields = (state.values[`APN_configtmp${apnIndex}`] ?? "").split("($)");
    const pdp = fields[7] ?? "IP";
    const shown = { m_profile_name: fields[0] ?? "", pdp_type: pdp === "IP" ? "IP" : "", ipv6_pdp_type: pdp === "IP" ? "" : pdp, ppp_auth_mode: fields[4] ?? "", ppp_username: fields[5] ?? "", [pdp === "IPv6" ? "ipv6_wan_apn" : "wan_apn"]: fields[1] ?? "" };
    if (!opts.prefixedForms) return void Object.assign(state.values, shown);
    Object.assign(state.values, Object.fromEntries(Object.entries({ ...shown, Current_index: currentIndex() }).map(([key, value]) => [`apn_${key}`, value])));
  };
  if (opts.apn) showApn();
  const flux = (key: string): string => (opts.prefixedForms ? (LIMIT_PREFIXED[key] ?? key) : key);
  if (opts.wholeLimit) {
    delete state.values["data_volume_limit_switch"];
    Object.assign(state.values, Object.fromEntries(Object.entries({ data_volume_limit_switch: "0", data_volume_limit_unit: "data", data_volume_limit_size: "20_1024", data_volume_alert_percent: "80", wan_auto_clear_flow_data_switch: "on", traffic_clear_date: "5" }).map(([key, value]) => [flux(key), value])));
  }
  const ROAM_NAME = opts.prefixedForms ? "dial_roam_setting_option" : "roam_setting_option";
  if (opts.prefixedForms && state.values["roam_setting_option"] !== undefined) {
    state.values[ROAM_NAME] = state.values["roam_setting_option"];
    delete state.values["roam_setting_option"];
  }
  Object.assign(state.values, opts.values ?? {});
  /** One 5G list for both kinds: it shows in the two keys of their own where the router reports those. */
  const oneNrList = (list: string): void => {
    state.values["nr5g_band_mask"] = list;
    for (const key of ["nr5g_sa_band_lock", "nr5g_nsa_band_lock"]) if (state.values[key] !== undefined) state.values[key] = list;
  };
  // `goformId`, or `goformId/field` for the form of it that carries this field
  const named = (list: ReadonlyArray<string> | undefined, goformId: string, fields: URLSearchParams): string | undefined => list?.find((entry) => entry === goformId || (entry.startsWith(`${goformId}/`) && fields.has(entry.slice(goformId.length + 1))));
  let scanBusy = 0;
  const simPin = opts.simPin ?? "1234";
  /** A PIN write: the right PIN applies `then`, a wrong one costs an attempt (and at none left the card wants its PUK). */
  const pinWrite = (pin: string | null, then: () => void): { json: Record<string, string> } => {
    if (pin === simPin && Number(state.values["pinnumber"]) > 0) {
      state.values["pinnumber"] = "3";
      then();
      return { json: { result: "success" } };
    }
    const left = Math.max(0, Number(state.values["pinnumber"]) - 1);
    state.values["pinnumber"] = String(left);
    if (left === 0) state.values["modem_main_state"] = "modem_waitpuk";
    return { json: { result: "failure" } };
  };
  let ussdFlag = "";
  let ussdDial = "auto_dial";
  const reqproc = opts.reqproc === true;
  const cookie = reqproc ? "random=9d41c7" : "stok=abc123";
  const getPath = reqproc ? "/reqproc/proc_get" : "/goform/goform_get_cmd_process";
  const setPath = reqproc ? "/reqproc/proc_post" : "/goform/goform_set_cmd_process";
  let token = 0;
  // An MC889 takes no band or cell lock until its developer options were opened in the session
  let locksShut = /MC889/.test(`${version.hardwareVersion} ${version.modelName}`);
  const wantsDeveloper = locksShut;
  if (reqproc) {
    // This firmware names itself in cr_version alone
    state.values["model_name"] = "";
    state.values["hardware_version"] = "";
    state.values["wa_inner_version"] = "";
    state.values["cr_version"] = "CPE_NV8645_230A_E-P42U17";
  }
  const signedIn = (req: LanRequestRecord): boolean => state.loggedIn && (req.headers["cookie"]?.includes(cookie) ?? false);
  const ids = (raw: string | null): number[] =>
    (raw ?? "")
      .split(";")
      .filter(Boolean)
      .map((id) => Number.parseInt(id, 10));
  const smsAnswer = (req: LanRequestRecord, cmd: string): Record<string, unknown> | null => {
    if (opts.sms === false) return null;
    if (cmd === "sms_data_total") {
      if (!signedIn(req)) return { messages: [] };
      const size = Math.min(Number.parseInt(req.query.get("data_per_page") ?? "500", 10), opts.smsPageCap ?? Number.POSITIVE_INFINITY);
      const page = opts.smsIgnoresPage ? 0 : Number.parseInt(req.query.get("page") ?? "0", 10);
      const rows = [...state.sms].sort((a, b) => b.id - a.id).slice(page * size, page * size + size);
      return { messages: rows.map((row) => ({ id: String(row.id), number: row.number, content: row.content, tag: row.tag, date: row.date, draft_group_id: "" })) };
    }
    if (cmd === "sms_capacity_info") {
      const count = (tags: string[]): string => String(state.sms.filter((row) => tags.includes(row.tag)).length);
      return { sms_nv_total: "100", sms_sim_total: "50", sms_nv_rev_total: count(["0", "1"]), sms_nv_send_total: count(["2", "3"]), sms_nv_draftbox_total: count(["4"]), sms_sim_rev_total: "0", sms_sim_send_total: "0", sms_sim_draftbox_total: "0" };
    }
    if (cmd === "sms_cmd_status_info") {
      const slot = req.query.get("sms_cmd") ?? "";
      const result = state.smsStatus[slot];
      return result === undefined ? { messages: [] } : { sms_cmd: slot, sms_cmd_status_result: result };
    }
    return null;
  };
  const mock = new LanRouterMock((req: LanRequestRecord) => {
    if (req.method === "GET" && req.path === "/js/config/config.js") return opts.configJs === undefined ? { status: 404, text: "" } : { text: opts.configJs };
    if (req.method === "GET" && req.path === "/js/service.js") return opts.serviceJs === undefined ? { status: 404, text: "" } : { text: opts.serviceJs };
    if (req.method === "GET" && req.path === getPath) {
      const cmd = req.query.get("cmd") ?? "";
      if (reqproc && cmd === "get_random_login") return { json: { random_login: ZTE_RANDOM_LOGIN } };
      // Empty until a session's cookie is presented, then a fresh one per read
      if (reqproc && cmd === "get_token") return { json: { token: signedIn(req) ? `tok${++token}` : "" } };
      const sms = smsAnswer(req, cmd);
      if (sms) return { json: sms };
      if (opts.f50 && cmd === "network_information") {
        const info = opts.f50.info ?? {};
        return { json: opts.f50.shape === "nested" ? { network_information: info } : opts.f50.shape === "text" ? { network_information: JSON.stringify(info) } : info };
      }
      if (opts.f50 && cmd === "locked_cell_info") {
        return { json: { locked_cell_info: opts.f50.cells === "none" ? "" : opts.f50.cells === "text" ? JSON.stringify(state.lockedCells) : state.lockedCells } };
      }
      if (cmd === "ConnectionMode") return { json: signedIn(req) ? { connectionMode: ussdDial, autoConnectWhenRoaming: state.values[ROAM_NAME] ?? "" } : {} };
      if (cmd === "ussd_write_flag") return { json: { ussd_write_flag: ussdFlag } };
      if (cmd === "ussd_data_info") {
        const answer = opts.ussd && "text" in opts.ussd ? opts.ussd : null;
        return { json: answer ? { ussd_data: ucs2Hex(answer.text), ussd_action: answer.awaitsReply ? "1" : "0", ussd_dcs: "72" } : {} };
      }
      const out: Record<string, string> = {};
      for (const key of cmd.split(",")) {
        if (key === "LD") out["LD"] = ld ?? "";
        else if (key === "RD") out["RD"] = `RD${++state.rd}`;
        else if (key === "sms_unread_num" && opts.sms !== false) out[key] = opts.unreadCount ?? String(state.sms.filter((row) => row.tag === "1").length);
        else if (key === "lan_station_list" && opts.stations?.lan) (out as Record<string, unknown>)[key] = opts.stations.lan;
        else if (key === "station_list" && opts.stations?.wifi) (out as Record<string, unknown>)[key] = opts.stations.wifi;
        else if (key === "m_netselect_status" && scanBusy > 0) {
          scanBusy -= 1;
          out[key] = "manual_selecting";
        } else if (state.values[key] !== undefined) out[key] = state.values[key] ?? "";
        else out[key] = "";
      }
      return { json: out };
    }
    if (req.method === "POST" && req.path === setPath) {
      const fields = LanRouterMock.form(req);
      const goformId = fields.get("goformId") ?? "";
      if (goformId === "LOGIN") {
        if (opts.loginResult) return { json: { result: opts.loginResult } };
        const wanted = reqproc ? zteReqprocPassword(ZTE_RANDOM_LOGIN, password) : expectedPassword;
        if (fields.get("password") !== wanted && !opts.anyLogin) return { json: { result: "3" } };
        if (reqproc && (fields.get("username") !== Buffer.from("admin").toString("base64") || fields.get("CSRFToken") !== "")) return { json: { result: "3" } };
        state.loggedIn = true;
        locksShut = wantsDeveloper;
        return { json: { result: "0" }, setCookie: [`${cookie}; Path=/; HttpOnly`] };
      }
      if (goformId === "DEVELOPER_OPTION_LOGIN") {
        // Signed like every write but LOGIN
        if (!reqproc && fields.get("AD") !== zteActionDigest(hash, version, `RD${state.rd}`)) return { json: { result: "failure" } };
        state.posts.push({ goformId, fields });
        if (opts.refuse?.includes(goformId) || (!reqproc && (!signedIn(req) || fields.get("password") !== expectedPassword))) return { json: { result: "3" } };
        locksShut = false;
        return { json: { result: "0" } };
      }
      if (!signedIn(req)) return { json: { result: "failure" } };
      if (reqproc ? fields.get("CSRFToken") !== `tok${token}` || fields.has("AD") : fields.get("AD") !== zteActionDigest(hash, version, `RD${state.rd}`)) return { json: { result: "failure" } };
      if (zteBranch(version) === 2 && !reqproc && !opts.publicNrForms) {
        const packedLock = goformId === "NR5G_LOCK_CELL_SET" && !/^[01](,[01]){3}$/.test(fields.get("nr5g_cell_lock") ?? "0,0,0,0");
        if (packedLock || goformId === "WAN_PERFORM_NR5G_SANSA_BAND_LOCK" || goformId === "WAN_PERFORM_NR5G_BAND_LOCK") return { json: { result: "failure" } };
      }
      state.posts.push({ goformId, fields });
      if (named(opts.refuse, goformId, fields)) return { json: { result: "failure" } };
      if (locksShut && /LOCK|BAND_SELECT/.test(goformId)) return { json: { result: "failure" } };
      if (named(opts.ignore, goformId, fields)) return { json: { result: "success" } };
      const altered = named(Object.keys(opts.alters ?? {}), goformId, fields);
      if (altered !== undefined) {
        Object.assign(state.values, opts.alters?.[altered]);
        return { json: { result: "success" } };
      }
      if (goformId === "LOGOUT") state.loggedIn = false;
      if (goformId === "DISCONNECT_NETWORK" && !opts.pppSticks) state.values["ppp_status"] = "ppp_disconnected";
      if (goformId === "CONNECT_NETWORK" && !opts.pppSticks) state.values["ppp_status"] = "ppp_connected";
      // Each branch's band lock lands in the key its form names (notes library A, the control table)
      if (goformId === "BAND_SELECT") state.values["lte_band_lock"] = fields.get("lte_band_mask") ?? "";
      if (goformId === "SET_NETWORK_BAND_LOCK" || goformId === "LTE_BAND_LOCK" || goformId === "SET_LTE_BAND_LOCK") state.values["lte_band_lock"] = fields.get("lte_band_lock") ?? "";
      if (goformId === "WAN_PERFORM_NR5G_BAND_LOCK_MERGE") oneNrList(fields.get("Z5g_lockband_no_format_mask") ?? "");
      if (goformId === "WAN_PERFORM_NR5G_SANSA_BAND_LOCK") state.values[fields.get("type") === "1" ? "nr5g_nsa_band_lock" : "nr5g_sa_band_lock"] = fields.get("nr5g_band_mask") ?? "";
      if (goformId === "WAN_PERFORM_NR5G_BAND_LOCK") {
        const merged = fields.get("Z5g_lockband_mask");
        if (merged !== null) state.values["Z5g_lockband_mask"] = merged;
        else if (opts.writeOnlyNrMask) {
          const wanted = (fields.get("nr5g_band_mask") ?? "").split(",");
          state.values["nr5g_nsa_band_lock"] = ["1", "3", "7", "8", "28", "78"].filter((band) => wanted.includes(band)).join(",");
        } else oneNrList(fields.get("nr5g_band_mask") ?? "");
      }
      if (opts.f50 && goformId === "CELL_LOCK") state.lockedCells.push({ rat: fields.get("rat") ?? "", pci: fields.get("pci") ?? "", earfcn: fields.get("earfcn") ?? "" });
      if (opts.f50 && goformId === "UNLOCK_ALL_CELL") state.lockedCells = [];
      if (goformId === "NR_BAND_LOCK") state.values["nr_band_lock"] = fields.get("nr_band_lock") ?? "";
      // The page changes the operator and the access point with the connection down, and the router holds it to that
      if (["SCAN_NETWORK", "SET_NETWORK", "APN_PROC_EX"].includes(goformId) && state.values["ppp_status"] !== "ppp_disconnected") return { json: { result: "failure" } };
      if (goformId === "SET_BEARER_PREFERENCE") {
        state.values["net_select"] = fields.get("BearerPreference") ?? "";
        if (opts.operators) Object.assign(state.values, { net_select_mode: "auto_select", m_netselect_save: "auto_select" });
      }
      if (goformId === "SCAN_NETWORK") {
        if (!opts.operators) return { json: { result: "failure" } };
        scanBusy = opts.operators.busy ?? 0;
        Object.assign(state.values, { m_netselect_status: "manual_selected", m_netselect_contents: opts.operators.scan });
      }
      if (goformId === "SET_NETWORK") {
        if (!opts.operators) return { json: { result: "failure" } };
        state.values["m_netselect_result"] = opts.operators.register ?? "";
        if (opts.operators.register === "manual_success") Object.assign(state.values, { net_select_mode: "manual_select", m_netselect_save: "manual_select" });
      }
      if (goformId === "APN_PROC_EX") {
        if (!opts.apn) return { json: { result: "failure" } };
        const action = fields.get("apn_action");
        const index = fields.get("index") ?? "";
        const p = opts.prefixedForms ? "apn_" : "";
        if (action !== null && !fields.has(`${p}pdp_type`)) return { json: { result: "failure" } };
        if (fields.get("apn_mode") === "auto") {
          if (action !== null || !opts.autoNeedsWhole) state.values["apn_mode"] = "auto";
        }
        else if (action === "save") {
          const pdp = fields.get(`${p}pdp_type`) ?? "IP";
          const v6 = pdp === "IPv6" ? "ipv6_" : "";
          state.values[`APN_configtmp${index}`] = zteApnProfile(fields.get("profile_name") ?? "", fields.get(`${p}${v6}wan_apn`) ?? "", pdp, fields.get(`${p}${v6}ppp_auth_mode`) ?? "", fields.get(`${v6}ppp_username`) ?? "", fields.get(`${v6}ppp_passtmp`) ?? "");
        } else if (action === "set_default") {
          if (state.values[`APN_configtmp${index}`] === undefined) return { json: { result: "failure" } };
          state.values["apn_mode"] = "manual";
          apnIndex = index;
          showApn();
        }
      }
      if (goformId === "LTE_LOCK_CELL_SET") {
        state.values["lte_pci_lock"] = fields.get("lte_pci_lock") ?? "";
        state.values["lte_earfcn_lock"] = fields.get("lte_earfcn_lock") ?? "";
      }
      if (goformId === "NR5G_LOCK_CELL_SET") {
        const packed = fields.get("nr5g_cell_lock");
        if (packed !== null) {
          state.values["nr5g_cell_lock"] = packed;
          // Notes library A pairs the merged firmware's lock with this unlock: it clears that lock too
          const unlock = /^[01](,[01]){3}$/.test(packed);
          if (unlock && state.values["Z5g_lockcell_arfcn"] !== undefined && !opts.z5gLockSticks) for (const key of ["Z5g_lockcell_pci", "Z5g_lockcell_arfcn", "Z5g_lockcell_band", "Z5g_lockcell_scs"]) state.values[key] = "0";
        } else {
          for (const key of ["Z5g_lockcell_pci", "Z5g_lockcell_arfcn", "Z5g_lockcell_band", "Z5g_lockcell_scs"]) state.values[key] = fields.get(key) ?? "";
        }
      }
      if (goformId === "SET_SIM_SLOT") state.values["sim_slot"] = fields.get("sim_slot") ?? "";
      if (goformId === "SET_CONNECTION_MODE") {
        const roaming = fields.get(ROAM_NAME);
        if (roaming === null) return { json: { result: "failure" } };
        ussdDial = fields.get("ConnectionMode") ?? ussdDial;
        state.values[ROAM_NAME] = roaming;
      }
      if (goformId === "ENTER_PIN") return pinWrite(fields.get("PinNumber"), () => (state.values["modem_main_state"] = "modem_init_complete"));
      if (goformId === "ENABLE_PIN") return pinWrite(fields.get("OldPinNumber"), () => (state.values["pin_status"] = "1"));
      if (goformId === "DISABLE_PIN") return pinWrite(fields.get("OldPinNumber"), () => (state.values["pin_status"] = "0"));
      if (goformId === "DATA_LIMIT_SETTING") {
        const names = Object.keys(LIMIT_PREFIXED).map(flux);
        if (!fields.has(flux("data_volume_limit_switch")) || (opts.wholeLimit && !names.every((key) => fields.has(key)))) return { json: { result: "failure" } };
        for (const key of names) {
          const value = fields.get(key);
          if (value !== null) state.values[key] = value;
        }
      }
      if (goformId === "USSD_PROCESS") {
        const operator = fields.get("USSD_operator");
        if (operator === "ussd_cancel") ussdFlag = "13";
        else ussdFlag = opts.ussd === undefined ? "15" : "flag" in opts.ussd ? opts.ussd.flag : "16";
      }
      if (goformId === "SEND_SMS") {
        if (opts.sendResult) return { json: { result: opts.sendResult } };
        const status = opts.sendStatus ?? "3";
        state.smsStatus["4"] = status;
        if (status !== "2") state.sms.push({ id: state.nextSmsId++, number: fields.get("Number") ?? "", content: fields.get("MessageBody") ?? "", tag: "2", date: (fields.get("sms_time") ?? "").replace(/;/g, ",") });
      }
      if (goformId === "SET_MSG_READ") {
        for (const row of state.sms) if (ids(fields.get("msg_id")).includes(row.id) && row.tag === "1") row.tag = fields.get("tag") ?? "0";
      }
      if (goformId === "DELETE_SMS") {
        const gone = ids(fields.get("msg_id"));
        state.sms = state.sms.filter((row) => !gone.includes(row.id));
        state.smsStatus["6"] = "3";
      }
      return { json: { result: "success" } };
    }
    return { status: 404, text: "" };
  });
  const client = new DriverCpeClient({ protocol: zteGoformProtocol, cpeUrl: opts.url ?? "http://192.168.0.1", cpePassword: password, fetchImpl: mock.fetchImpl, requestTimeoutMs: 2000, allowPlainLogin: opts.allowPlainLogin === true });
  return { mock, state, client };
}
