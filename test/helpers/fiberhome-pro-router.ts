import crypto from "node:crypto";
import { DriverCpeClient } from "../../src/drivers/client.ts";
import { FIBERHOME_PRO_RSA_KEY, FIBERHOME_PRO_TOKEN, fiberhomeProDecrypt, fiberhomeProEncrypt, fiberhomeProKey, fiberhomeProtocol } from "../../src/drivers/fiberhome.ts";
import { FIBERHOME_PASSWORD, FIBERHOME_URL } from "./fiberhome-router.ts";
import { LanRouterMock } from "./lan-router.ts";

/** The reserved number the mock's conversations are with. */
export const FRIEND = "+353830000001";

export interface StoredMessage {
  node: number;
  sent: boolean;
  opened: boolean;
  text: string;
  time: string;
}

export type Conversations = Record<string, StoredMessage[]>;

export function smsSeed(): Conversations {
  return {
    DemoBank: [{ node: 1, sent: false, opened: true, text: "Your code is 482913", time: "2026-11-09 08:00:00" }],
    [FRIEND]: [
      { node: 2, sent: false, opened: false, text: "晚上七点吃饭？", time: "2026-11-10 18:00:00" },
      { node: 1, sent: true, opened: true, text: "Sure", time: "2026-11-10 18:05:00" },
      { node: 3, sent: false, opened: false, text: "长短信".repeat(60), time: "2026-11-10 18:06:00" },
    ],
  };
}

const MOBILE = "X_FH_MobileNetwork.";
/** Nodes of the mock by the path the router's page names them with (`InternetGatewayDevice.` left off). */
export const PRO = {
  bandSwitch: `${MOBILE}NetworkSettings.LockBandEnable`,
  lteBands: `${MOBILE}NetworkSettings.LTELockBAND`,
  nrBands: `${MOBILE}NetworkSettings.NRLockBAND`,
  mode: `${MOBILE}NetworkSettings.NetworkMode`,
  endc: `${MOBILE}NetworkSettings.ENDC`,
  airplane: `${MOBILE}NetworkSettings.airplan_on`,
  roaming: `${MOBILE}NetworkSettings.RoamingEnable`,
  data: "WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.Enable",
  wanStatus: "WANDevice.1.WANConnectionDevice.1.WANIPConnection.1.ConnectionStatus",
  wanDevice: "DeviceInfo.X_FH_CurrentWANDevice",
  cellSwitch: `${MOBILE}LockCellList.LockEnable`,
  cells: `${MOBILE}LockCellList.LockCell.`,
} as const;

interface CellRow {
  child_node_idx: string;
  act: string;
  arfcn: string;
  pci: string;
}

interface ProRouterOptions {
  encrypt?: boolean;
  token?: string;
  seal?: boolean | string;
  login?: Record<string, unknown>;
  sms?: Conversations;
  /** Node values other than the defaults, by path. */
  nodes?: Record<string, string>;
  /** What the router answers to a write instead of storing it (`undefined`: it stores it); an error thrown here loses the answer. */
  intercept?: (method: string, data: Record<string, unknown>) => { json: unknown } | { status: number } | undefined;
}

/**
 * A FiberHome Pro router: `/fh_api/`, the web login, TR-069 nodes, encrypted or plain as `is_encrypt`
 * says. Nodes are read and written by their path, whatever name the request gives each, and the locked
 * cells are a table whose rows the router numbers itself. It takes one kind of lock at a time.
 */
export function fiberhomeProRouter(opts: ProRouterOptions = {}) {
  let counter = 0;
  let current = "";
  let loggedIn = false;
  let nextRow = 1;
  let nextSent = 50;
  const encrypting = opts.encrypt !== false;
  const token = opts.token ?? FIBERHOME_PRO_TOKEN;
  const state = {
    sms: opts.sms ?? smsSeed(),
    calls: [] as Array<{ path: string; method: string; data: Record<string, unknown> | null }>,
    writes: [] as Array<{ method: string; data: Record<string, unknown> }>,
    logouts: 0,
    bodies: [] as string[],
    rows: [] as CellRow[],
  };
  const smsData = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    let session = 0;
    for (const [phone, messages] of Object.entries(state.sms)) {
      const conversation: Record<string, unknown> = { session_phone: phone };
      messages.forEach((m, i) => {
        conversation[`msg${i}`] = { msg_content: m.text, time: m.time, childnode: String(m.node), isOpened: m.opened ? "1" : "0", rcvorsend: m.sent ? "send" : "recv" };
      });
      out[`session${session++}`] = conversation;
    }
    return out;
  };
  const nodes: Record<string, string> = {
    "DeviceInfo.ModelName": "LG6851F",
    "DeviceInfo.SoftwareVersion": "RP0301",
    "DeviceInfo.HardwareVersion": "WKE2.094.476A01",
    [`${MOBILE}RadioSignalParameter.RSRP`]: "-90",
    [`${MOBILE}RadioSignalParameter.RSSI`]: "-60",
    [`${MOBILE}RadioSignalParameter.SINR`]: "21",
    [`${MOBILE}RadioSignalParameter.RSRQ`]: "-11",
    [`${MOBILE}RadioSignalParameter.BAND`]: "78",
    [`${MOBILE}RadioSignalParameter.PCI`]: "142",
    [`${MOBILE}RadioSignalParameter.SSB_RSRP`]: "-79",
    [`${MOBILE}SIM.1.CarrierName`]: "Three",
    [`${MOBILE}Temperature.Modem5GTemperature`]: "46500",
    [`${MOBILE}Temperature.Modem4GTemperature`]: "41000",
    [`${MOBILE}TrafficStats.MonthTxBytes`]: "5368709120",
    [`${MOBILE}TrafficStats.MonthRxBytes`]: "85899345920",
    [PRO.bandSwitch]: "0",
    [PRO.lteBands]: "",
    [PRO.nrBands]: "",
    [PRO.cellSwitch]: "0",
    [PRO.mode]: "3",
    [PRO.endc]: "3",
    [PRO.airplane]: "0",
    [PRO.roaming]: "0",
    [PRO.data]: "1",
    [PRO.wanStatus]: "Connected",
    [PRO.wanDevice]: "InternetGatewayDevice.WANDevice.1.",
    ...opts.nodes,
  };
  const bare = (path: string): string => path.replace(/^InternetGatewayDevice\./, "");
  /** One node written; `false` where the router refuses it. */
  const store = (path: string, value: string): boolean => {
    // The firmware refuses to have both kinds of lock on
    if (value === "1" && ((path === PRO.bandSwitch && nodes[PRO.cellSwitch] === "1") || (path === PRO.cellSwitch && nodes[PRO.bandSwitch] === "1"))) return false;
    const message = Number(/SMS_RecvMsg\.(\d+)\.isOpened$/.exec(path)?.[1]);
    if (path === PRO.data) nodes[PRO.wanStatus] = value === "1" ? "Connected" : "Disconnected";
    if (Number.isNaN(message)) nodes[path] = value;
    else for (const messages of Object.values(state.sms)) for (const m of messages) if (!m.sent && m.node === message) m.opened = true;
    return true;
  };
  const write = (method: string, data: Record<string, unknown>): boolean => {
    if (method === "send_msg") {
      const messages = (state.sms[String(data["recv_number"])] ??= []);
      messages.push({ node: nextSent++, sent: true, opened: true, text: String(data["content"]), time: "2026-11-11 09:00:00" });
      return true;
    }
    if (method === "do_cmd_web") return true;
    if (method === "set_single_by_xmlnode") return store(bare(String(data["url"])), String(data["value"]));
    if (method === "set_value_by_xmlnode") {
      const values = data["value"] as Record<string, unknown>;
      return Object.entries(data["url"] as Record<string, string>).every(([name, path]) => store(bare(path), String(values[name])));
    }
    if (method === "del_xmlnode") {
      state.rows = state.rows.filter((row) => row.child_node_idx !== String(data["index"]));
      return true;
    }
    const { value } = data["setNode"] as { value: Record<string, unknown> };
    state.rows.push({ child_node_idx: String(nextRow++), act: String(value["act"]), arfcn: String(value["arfcn"]), pci: String(value["pci"]) });
    return true;
  };
  /** A cell the router already has in its table. */
  const addRow = (act: string, arfcn: string, pci: string): void => void state.rows.push({ child_node_idx: String(nextRow++), act, arfcn, pci });
  const mock = new LanRouterMock((req) => {
    // The first series' path is not on this router
    if (req.path.startsWith("/api/")) return { status: 404, text: "" };
    if (req.method === "GET" && req.path === "/fh_api/tmp/FHNCAPIS") {
      // `data`: the token under the series' RSA key, as the router hands it out (`seal`), or something that is not one
      const data = opts.seal ? crypto.publicEncrypt({ key: crypto.createPublicKey(FIBERHOME_PRO_RSA_KEY), padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(opts.seal === true ? token : opts.seal)).toString("base64") : "c2VhbGVkLXRva2Vu";
      if (req.query.get("ajaxmethod") === "is_encrypt") return { json: encrypting ? { enable: "1", data } : { enable: "0" } };
      current = `sid${String(++counter).padStart(29, "0")}`;
      return { json: { sessionid: current } };
    }
    state.bodies.push(req.body);
    // The router's own key for this session (its page's token, which a mock is free to vary)
    const key = encrypting ? fiberhomeProKey(current, token) : null;
    const plain = encrypting ? fiberhomeProDecrypt(req.body, key) : req.body;
    if (plain === null || (encrypting && req.body.startsWith("{"))) return { text: "error" };
    const body = JSON.parse(plain) as { dataObj: Record<string, unknown> | null; ajaxmethod: string; sessionid: string };
    if (body.sessionid !== current) return { text: "error" };
    state.calls.push({ path: req.path, method: body.ajaxmethod, data: body.dataObj });
    const reply = (payload: unknown) => ({ text: key ? `ab12cd${fiberhomeProEncrypt(JSON.stringify(payload), key).slice(6)}` : JSON.stringify(payload) });
    if (req.path === "/fh_api/tmp/FHNCAPIS" && body.ajaxmethod === "get_device_info") return reply({ model_name: "LG6851F" });
    if (req.path === "/fh_api/sign/DO_WEB_LOGIN") {
      if (opts.login) return reply(opts.login);
      if (body.dataObj?.["password"] !== FIBERHOME_PASSWORD) return reply({ result: 4 });
      loggedIn = true;
      return reply({ result: 0 });
    }
    if (req.path === "/fh_api/sign/DO_WEB_LOGOUT") {
      loggedIn = false;
      state.logouts += 1;
      return reply({ result: 0 });
    }
    if (!loggedIn) return reply({ result: "timeout" });
    const data = body.dataObj ?? {};
    if (body.ajaxmethod === "get_value_by_xmlnode") return reply(Object.fromEntries(Object.entries(data).map(([name, path]) => [name, nodes[bare(String(path))] ?? ""])));
    if (body.ajaxmethod === "get_xml_childnode_value") return reply({ data: data["url"] === PRO.cells ? state.rows : [] });
    if (body.ajaxmethod === "get_sms_data") return reply(smsData());
    if (!["send_msg", "do_cmd_web", "set_value_by_xmlnode", "set_single_by_xmlnode", "add_set_xmlnode", "del_xmlnode"].includes(body.ajaxmethod)) return reply({});
    state.writes.push({ method: body.ajaxmethod, data });
    const instead = opts.intercept?.(body.ajaxmethod, data);
    if (instead && "status" in instead) return { status: instead.status, text: "" };
    if (instead) return reply(instead.json);
    const done = write(body.ajaxmethod, data);
    // A sent message is answered with `result`, a node written with `success`
    return reply(body.ajaxmethod === "send_msg" ? { result: "0" } : { success: done ? "true" : "false" });
  });
  const client = new DriverCpeClient({ protocol: fiberhomeProtocol, cpeUrl: FIBERHOME_URL, cpeUsername: "admin", cpePassword: FIBERHOME_PASSWORD, fetchImpl: mock.fetchImpl, requestTimeoutMs: 2000 });
  return { mock, state, nodes, addRow, store: write, client };
}
