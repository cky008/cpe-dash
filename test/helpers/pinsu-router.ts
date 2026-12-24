import { DriverCpeClient } from "../../src/drivers/client.ts";
import { pinsuLoginFields, pinsuProtocol } from "../../src/drivers/pinsu.ts";
import { LanRouterMock } from "./lan-router.ts";

/** The password the Pinsu mock router takes. */
export const PINSU_PASSWORD = "test-password";

/** The address the Pinsu mock router answers on, as its page does. */
export const PINSU_URL = "http://192.168.0.1";

const PASSWORD = PINSU_PASSWORD;

export interface PinsuRouterOptions {
  loginStatus?: string;
  login?: Record<string, unknown>;
  refuse?: string;
  noSync?: boolean;
  /** Answer `get_mgdb_params` with the values inside `data` and a numeric `retcode`, as public clients read it. */
  wrapped?: boolean;
  /** Refuse a `get_mgdb_params` that asks for a key this router has no value for. */
  strictKeys?: boolean;
  /** What the router does with each form of the network mode write (left out: it stores both). `refuse`: an error code; `ignore`: accepted, not stored; `other`: stored as another word. */
  modeForms?: Partial<Record<"with-band" | "no-band", "refuse" | "ignore" | "other">>;
  /** How `mnet_cell_lock_info` reads after a lock: FengSui's usual layout, or the one of the module's own command. */
  cellLayout?: "module";
  /** The rows of `rt_hosts_list` (left out: the router has no such call; `none`: it answers without a list). */
  hosts?: ReadonlyArray<Record<string, unknown>> | "none";
}

/** Settings each kept under one key, written by an action of their own; a router without the key has none of it. */
const SINGLE_SETTINGS: Readonly<Record<string, string>> = {
  dialup_set_dataswitch: "dialup_dataswitch",
  dialup_set_roamswitch: "dialup_roamswitch",
  mnet_set_sim_slot: "mnet_sim_slot",
  mnet_set_nr5g_config_mode: "mnet_nr5g_config_mode",
};

/**
 * A Pinsu router's page interface (`/goform/*`, `/action/*`): the login with its handshake and
 * attempts, the readings, and the writes the driver makes, each stored and read back. Tests only.
 */
export function pinsuRouter(opts: PinsuRouterOptions = {}) {
  const values: Record<string, string> = {
    mnet_sysmode: "lte",
    mnet_rsrp: "58",
    mnet_wnw_band: "1",
    mnet_wnw_pci: "211",
    mnet_band_lock_list: "lte:B1,B3,B5,B8,B38,B41;nr5g:N1,N28,N41,N78",
    mnet_band_lock_type: "unlock,unlock",
    mnet_band_lock_info: "",
    mnet_cell_lock_info: "",
    mnet_acqorder: "auto",
  };
  const actions: Array<{ path: string; body: Record<string, unknown> }> = [];
  const reads: string[][] = [];
  const expected = pinsuLoginFields("admin", PASSWORD);
  let loggedIn = false;
  const mock = new LanRouterMock((req) => {
    const body = req.body === "" ? {} : (JSON.parse(req.body) as Record<string, unknown>);
    if (req.path === "/goform/sync") return opts.noSync ? { status: 404, text: "<html>Not Found</html>" } : { json: { retcode: "0" } };
    if (req.path === "/goform/get_login_info") return { json: { retcode: "0", loginStatus: opts.loginStatus ?? "0" } };
    if (req.path === "/goform/login") {
      if (opts.login) return { json: opts.login };
      if (body["username"] !== expected.username || body["password"] !== expected.password) return { json: { retcode: "201", remain_times: "4" } };
      loggedIn = true;
      return { json: { retcode: "0" }, setCookie: ["sid=pinsu; Path=/"] };
    }
    if (!loggedIn || req.headers["cookie"] !== "sid=pinsu") return { json: { retcode: "300" } };
    if (req.path === "/action/get_mgdb_params") {
      const keys = body["keys"] as string[];
      reads.push(keys);
      if (opts.strictKeys && keys.some((key) => values[key] === undefined)) return { json: { retcode: "7" } };
      const out: Record<string, string> = {};
      for (const key of keys) if (values[key] !== undefined) out[key] = values[key] ?? "";
      return { json: opts.wrapped ? { retcode: 0, data: out } : { retcode: "0", ...out } };
    }
    if (req.path === "/action/router_get_hosts_info") {
      if (opts.hosts === "none") return { json: { retcode: 0 } };
      return { json: opts.hosts ? { retcode: 0, data: { rt_hosts_count: opts.hosts.length, rt_hosts_list: opts.hosts } } : { retcode: "9" } };
    }
    actions.push({ path: req.path, body });
    if (req.path === `/action/${opts.refuse}`) return { json: { retcode: "5" } };
    if (req.path === "/action/logout") loggedIn = false;
    if (req.path === "/action/mnet_set_band_lock_switch") {
      values["mnet_band_lock_type"] = String(body["mnet_band_lock_type"]);
      values["mnet_band_lock_info"] = String(body["mnet_band_lock_info"]);
    }
    if (req.path === "/action/mnet_set_prefer_net_mode") {
      const does = opts.modeForms?.[body["mnet_band"] === undefined ? "no-band" : "with-band"];
      if (does === "refuse") return { json: { retcode: "1005" } };
      if (does !== "ignore") values["mnet_acqorder"] = does === "other" ? "3g only" : String(body["mnet_acqorder"]);
    }
    const setting = SINGLE_SETTINGS[req.path.slice("/action/".length)];
    if (setting !== undefined) {
      if (values[setting] === undefined) return { json: { retcode: "9" } };
      values[setting] = String(body[setting]);
      if (setting === "dialup_dataswitch" && values["dialup_dial_status"] !== undefined) values["dialup_dial_status"] = body[setting] === "on" ? "connected" : "disconnected";
    }
    if (req.path === "/action/mnet_set_celllock_switch") {
      const rat = body["mnet_cell_lock_rat"];
      if (rat === "3") values["mnet_cell_lock_info"] = `lte,${String(body["mnet_cell_lock_arfcn"])},${String(body["mnet_cell_lock_pci"])};nr5g,,,,`;
      if (rat === "4") values["mnet_cell_lock_info"] = `lte,,;nr5g,${String(body["mnet_cell_lock_arfcn"])},${String(body["mnet_cell_lock_pci"])},${String(body["mnet_cell_lock_band"])},${String(body["mnet_cell_lock_scs"])}`;
      if (opts.cellLayout === "module") {
        const cell = `${String(body["mnet_cell_lock_arfcn"])},${String(body["mnet_cell_lock_pci"])}`;
        if (rat === "3") values["mnet_cell_lock_info"] = `lte,1,1,${cell};nr5g,0`;
        if (rat === "4") values["mnet_cell_lock_info"] = `lte,0;nr5g,1,1,${cell},${String(body["mnet_cell_lock_scs"])},${String(body["mnet_cell_lock_band"])}`;
      }
      if (rat === "13" || rat === "14") values["mnet_cell_lock_info"] = "lte,,;nr5g,,,,";
    }
    return { json: { retcode: "0" } };
  });
  const client = new DriverCpeClient({ protocol: pinsuProtocol, cpeUrl: "http://192.168.0.1", cpeUsername: "admin", cpePassword: PASSWORD, fetchImpl: mock.fetchImpl, requestTimeoutMs: 2000 });
  return { mock, values, actions, reads, client };
}
