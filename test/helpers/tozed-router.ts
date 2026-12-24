import { bandsToHex } from "../../src/drivers/bands.ts";
import { DriverCpeClient } from "../../src/drivers/client.ts";
import { TOZED_LOGIN_SESSION, tozedLoginPassword, tozedProtocol } from "../../src/drivers/tozed.ts";
import { LanRouterMock } from "./lan-router.ts";

/** The password the Tozed mock router takes. */
export const TOZED_PASSWORD = "test-password";

/** The address the Tozed mock router answers on. */
export const TOZED_URL = "http://192.168.0.1";

const PASSWORD = TOZED_PASSWORD;

/**
 * A Tozed router's `http.cgi` interface: the one-time login token, the session id every call
 * carries, the readings, and the writes (each with a fresh write token), stored and read back. Tests only.
 */
export function tozedRouter(opts: { login?: Record<string, unknown>; token?: string | null; refuse?: number; refuseGet?: number | ReadonlyArray<number>; writeToken?: false; ussd?: { answer: string | null; needReply?: boolean; refuse?: string; polls?: number };
  /** An X28 PRO: `218` is the page of dialling, flight mode and carrier aggregation, the network mode is in `256`. */
  x28pro?: boolean;
  /** What a refused write says in `message`. */
  refuseMessage?: string;
  /** Writes answered with no body at all, as some firmware answers when they worked. */
  empty?: ReadonlyArray<number>;
  /** Writes the router drops: it answers as usual and nothing changes. */
  ignore?: ReadonlyArray<number>;
  /** The modem fails the cell lock: the setting is stored, the flag of that radio says -1. */
  cellLockFails?: boolean;
  /** The 5G cell lock's forms this router takes (told by their fields); another one is answered as `nrOther` says. */
  nrForms?: ReadonlyArray<"plain" | "band" | "band-scs">;
  /** What a form it does not take meets: a refusal, an answer that changes nothing, or a lock on another cell. */
  nrOther?: "refuse" | "ignore" | "other cell";
  /** `160` has a field for the band of the 5G lock (an X28 PRO, an S200). */
  nrBandField?: boolean;
  /** `233` answers without a token, and a write needs a fresh one of `232`. */
  tokenFrom232?: boolean;
  /** What `207` calls the router. */
  board?: string;
  /** An S200: `205` and `207` are unknown commands, `1002` and `1001` answer with the same fields. */
  newerReads?: boolean;
  /** A write that gets no answer: the socket's error code, or `timeout`. */
  silent?: { cmd: number; how: string };
  /** Fields of `205` that differ from the usual ones. */
  signal?: Record<string, unknown> } = {}) {
  const token = opts.token === undefined ? "a1b2c3d4e5f60718293a4b5c6d7e8f90" : opts.token;
  const sid = "7c9e1a00000000000000000000000000000000000000000000000000000000ff";
  const state: Record<string, Record<string, unknown>> = {
    161: { band_4g_switch: "0", band_5g_switch: "0", all_band_4g: bandsToHex([1, 3, 5, 7, 8, 20, 38, 40, 41]), all_band_5g: bandsToHex([1, 3, 28, 41, 78, 79]), band_4g_mask: "", band_5g_mask: "" },
    160: { lte_lock_sw: "0", lte_lock_freq: "", lte_lock_pci: "", nr_lock_sw: "0", nr_lock_freq: "", nr_lock_pci: "", ...(opts.nrBandField ? { nr_lock_cell_band: "" } : {}) },
    218: opts.x28pro ? { dialMode: "1", flightMode: "0", lteCA: "1", nrCA: "1" } : { networkMode: "131", mode5g: "1" },
    // Only firmware that keeps the mode here answers it with one
    ...(opts.x28pro ? { 256: { networkMode: "1C", display_mode: "7E" } } : {}),
    222: { dialMode: "1" },
    // The connection, as the router's own pages poll it (`network_status` 1: connected)
    113: { network_status: "1" },
  };
  const posts: Array<Record<string, unknown>> = [];
  let writeTokens = 0;
  /** The last token `232` handed out inside a session: good for one write. */
  let loginToken: string | null = null;
  /** USSD: polls left before the answer shows (the router says 506 meanwhile); `null` when no session runs. */
  let ussdPolls: number | null = null;
  /** `160` tells beside the setting how the lock went: 1 locked, -1 failed, 0 not locked. */
  const flag = (name: string, sw: unknown): Record<string, unknown> => ({ [name]: sw !== "1" ? "0" : opts.cellLockFails ? "-1" : "1" });
  const mock = new LanRouterMock((req) => {
    const body = JSON.parse(req.body) as Record<string, unknown>;
    const cmd = body["cmd"];
    if (cmd === 232 && opts.tokenFrom232 && body["sessionId"] === sid) return { json: { success: true, cmd, token: (loginToken = `t${++writeTokens}`) } };
    if (cmd === 232) return { json: { success: true, cmd, ...(token === null ? {} : { token }) } };
    if (cmd === 100) {
      if (opts.login) return { json: opts.login };
      return body["sessionId"] === TOZED_LOGIN_SESSION && body["passwd"] === tozedLoginPassword(token ?? "", PASSWORD) ? { json: { success: true, cmd, sessionId: sid } } : { json: { success: false, cmd, res: "login_fail", login_times: "1" } };
    }
    if (body["sessionId"] !== sid) return { json: { success: false, cmd } };
    if (body["method"] === "GET") {
      if (opts.newerReads && (cmd === 205 || cmd === 207)) return { json: { success: false, cmd, message: "Parameters of the CMD can't identify" } };
      // A firmware without this read
      if (typeof cmd === "number" && [opts.refuseGet ?? []].flat().includes(cmd)) return { json: { success: false, cmd } };
      if (cmd === (opts.newerReads ? 1002 : 205)) return { json: { success: true, cmd, network_type_str: "5G(SA)", currentband_5g: "78", RSRP_5G: "-79", PCI_5G: "142", FREQ_5G: "650000", CELL_ID_5G: "1000", bandwidth_5g: "100MHz", RSRP: "-", flow_dl: "1548.62", flow_ul: "312.45", mon_total_flow: "48920.18", signal_lvl: "5", network_operator: "27201", ...opts.signal } };
      if (opts.newerReads && cmd === 1001) return { json: { success: true, cmd, board_type: opts.board ?? "ZLT S200", real_fwversion: "2.1.13" } };
      if (cmd === 207) return { json: { success: true, cmd, board_type: opts.board ?? "VN007+", real_fwversion: "2.10.22", "apcpu0-thmzone": "54200" } };
      if (cmd === 282) return { json: { success: true, cmd, lte_info: "1850,142,-85,-9,-58;", nr_info: "650000,142,-79,-10,24;bad" } };
      // The token every write carries: a fresh one each time it is asked for
      if (cmd === 233 && opts.tokenFrom232) return { json: { success: true, cmd } };
      if (cmd === 233) return opts.writeToken === false ? { json: { success: false, cmd } } : { json: { success: true, cmd, token: `w${++writeTokens}` } };
      if (cmd === 350) {
        if (ussdPolls === null) return { json: { success: true, cmd, message: "" } };
        if (ussdPolls > 0) {
          ussdPolls -= 1;
          return { json: { success: true, cmd, message: "506" } };
        }
        // The operator's answer as UCS-2 hexadecimal, or 507 when none came
        const answer = opts.ussd?.answer ?? null;
        return { json: { success: true, cmd, message: answer === null ? "507" : Buffer.from(answer, "utf16le").swap16().toString("hex"), need_reply: opts.ussd?.needReply ? "1" : "0" } };
      }
      return { json: { success: true, cmd, ...state[String(cmd)] } };
    }
    posts.push(body);
    if (opts.silent && cmd === opts.silent.cmd) {
      if (opts.silent.how === "timeout") return new Promise(() => {});
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket"), { code: opts.silent.how }) });
    }
    if (opts.tokenFrom232 && cmd !== 101) {
      const good = loginToken !== null && body["token"] === loginToken;
      loginToken = null;
      if (!good) return { json: { success: false, cmd, message: "token error" } };
    }
    // A write without the token handed out last is not this page's
    if (opts.writeToken !== false && !opts.tokenFrom232 && cmd !== 101 && body["token"] !== `w${writeTokens}`) return { json: { success: false, cmd, message: "token" } };
    if (cmd === opts.refuse) return { json: { success: false, cmd, ...(opts.refuseMessage === undefined ? {} : { message: opts.refuseMessage }) } };
    const accepted = typeof cmd === "number" && opts.empty?.includes(cmd) ? { text: "" } : { json: { success: true, cmd } };
    if (typeof cmd === "number" && opts.ignore?.includes(cmd)) return accepted;
    if (cmd === 161) {
      state[161] = { ...state[161], band_4g_switch: body["band4gRadio"], band_5g_switch: body["band5gRadio"], band_4g_mask: body["lock4gBand"], band_5g_mask: body["lock5gBand"] };
    }
    if (cmd === 160 && body["subcmd"] === 0) state[160] = { ...state[160], lte_lock_sw: body["lte_lock_sw"], lte_lock_freq: body["lte_lock_freq"], lte_lock_pci: body["lte_lock_pci"], ...flag("lock_4g_flag", body["lte_lock_sw"]) };
    if (cmd === 160 && body["subcmd"] === 1) {
      const form = "nr_lock_scs" in body ? "band-scs" : "nr_lock_cell_band" in body ? "band" : "plain";
      if (opts.nrForms && !opts.nrForms.includes(form)) {
        if (opts.nrOther === "refuse") return { json: { success: false, cmd } };
        if (opts.nrOther !== "other cell") return accepted;
        // A lock on a cell nobody asked for; an earlier lock written back is taken as it is
        if (body["nr_lock_pci"] === "142") body["nr_lock_pci"] = "7";
      }
      if (opts.nrBandField) state[160] = { ...state[160], nr_lock_cell_band: body["nr_lock_cell_band"] ?? "" };
    }
    if (cmd === 160 && body["subcmd"] === 1) state[160] = { ...state[160], nr_lock_sw: body["nr_lock_sw"], nr_lock_freq: body["nr_lock_freq"], nr_lock_pci: body["nr_lock_pci"], ...flag("lock_5g_flag", body["nr_lock_sw"]) };
    if (cmd === 218) state[218] = { ...state[218], networkMode: body["networkMode"], mode5g: body["mode5g"] };
    if (cmd === 256) state[256] = { ...state[256], networkMode: body["networkMode"] };
    if (cmd === 222) {
      state[222] = { dialMode: body["dialMode"] };
      state[113] = { network_status: body["dialMode"] };
    }
    if (cmd === 350) {
      if (body["subcmd"] === "1") {
        ussdPolls = null;
        return { json: { success: true, cmd, message: "0" } };
      }
      if (opts.ussd?.refuse) return { json: { success: true, cmd, message: opts.ussd.refuse } };
      ussdPolls = opts.ussd?.polls ?? 1;
      return { json: { success: true, cmd, message: "0" } };
    }
    return accepted;
  });
  const client = new DriverCpeClient({ protocol: tozedProtocol, cpeUrl: "http://192.168.0.1", cpeUsername: "admin", cpePassword: PASSWORD, fetchImpl: mock.fetchImpl, requestTimeoutMs: 2000 });
  return { mock, state, posts, client };
}
