import { DriverCpeClient } from "../../src/drivers/client.ts";
import { nradioProtocol } from "../../src/drivers/nradio.ts";
import { getXmlTag } from "../../src/protocols/hilink/xml.ts";
import { type LanReply, type LanRequestRecord, LanRouterMock } from "./lan-router.ts";
import { type Nros2, statusPage } from "./nradio-nros2.ts";

/**
 * A stand-in for an NRadio (NROS) router as a whole: LuCI's login and pages (overview, runtime, the
 * neighbour scan, the client list) and the module's HiLink-style bridge (network mode, band and cell
 * locks, the data switch, the antenna). Placeholder values only; nothing here talks to a real router.
 */

export const NRADIO_PASSWORD = "test-password";
export const NRADIO_URL = "http://192.168.66.1";
const OVERVIEW_HTML = `<html><body><div>设备型号: C2000 MAX</div><div>系统版本:1.9.2.n6</div><script>var a={};a['token']='a8f5f167f44f4964e6c998dee827110c';</script></body></html>`;

export interface NradioRouterState {
  offline?: boolean;
  dataswitch: "0" | "1";
  /** The module bridge's antenna code (`0` automatic, `1` external, `2` internal). */
  antenna: string;
  netMode: string;
  posts: Array<{ path: string; body: string; token: string | null }>;
}

const PAGE_TOKEN = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";
const PAGES = "/cgi-bin/luci/nradio/cellular";
export const LOCK_PAGE = `${PAGES}/cpelock`;
export const MODE_PAGE = `${PAGES}/cpecfg`;
export const CELL_LOCK = `${PAGES}/cpestatus/earfcn_lock`;
export const CELL_INFO = `${PAGES}/cpestatus/info`;

/** The fields of a form the settings pages submit, in either encoding. */
export function formFields(body: string): Map<string, string> {
  if (!body.startsWith("--")) return new Map(new URLSearchParams(body));
  return new Map([...body.matchAll(/name="([^"]+)"\r\n\r\n([\s\S]*?)\r\n--/g)].map((m) => [m[1] ?? "", m[2] ?? ""]));
}

/**
 * The settings pages of NRadio's web interface, as its public record describes them: what a submit
 * leaves out and what that clears, the cell lock that answers `code: 0` whatever it did, and the lock
 * page that holds bands or cells, never both. `refuse` answers 403, `ignore` answers as if it had
 * worked, `differs` keeps a setting nobody asked for.
 */
export class NradioPages {
  /** The settings of `cpecfg.cpesim1`, by option name. */
  settings = new Map<string, string>([["mode", "auto"], ["nrrc", "1"], ["roaming", "1"], ["ippass", "0"]]);
  offered = "sa-28:41:78,nsa-41:78,lte-1:3:8";
  multi = "1";
  modes = ["auto", "nsa", "sa_only", "lte"];
  /** `one`: one kind of lock at a time, named in the form. */
  work: "" | "one" = "";
  /** The pages leave out what the module cannot do. */
  withoutBands = false;
  withoutCellInfo = false;
  readonly refuse = new Set<string>();
  readonly ignore = new Set<string>();
  readonly differs = new Set<string>();
  /** Reads a write needs before it shows. */
  delay = 0;
  #waiting: { reads: number; settings: Map<string, string> } | null = null;

  get(option: string): string {
    return this.settings.get(option) ?? "";
  }

  #tick(): void {
    if (this.#waiting && (this.#waiting.reads -= 1) < 0) {
      this.settings = this.#waiting.settings;
      this.#waiting = null;
    }
  }

  #apply(settings: Map<string, string>): void {
    if (this.delay > 0) this.#waiting = { reads: this.delay, settings };
    else this.settings = settings;
  }

  #flag(option: string): string {
    return `<input type="hidden" value="1" name="cbi.cbe.cpecfg.cpesim1.${option}" /><input class="cbi-input-checkbox" type="checkbox" name="cbid.cpecfg.cpesim1.${option}" value="1"${this.get(option) === "1" ? ' checked="checked"' : ""} />`;
  }

  #select(option: string, values: ReadonlyArray<string>, kept = this.get(option)): string {
    return `<select class="cbi-input-select" name="cbid.cpecfg.cpesim1.${option}">${values.map((v) => `<option value="${v}"${v === kept ? ' selected="selected"' : ""}>${v}</option>`).join("")}</select>`;
  }

  #text(option: string, type = "text"): string {
    return `<input type="${type}" name="cbid.cpecfg.cpesim1.${option}" value="${this.get(option)}" />`;
  }

  #form(inner: string): string {
    return `<html><script>var tip='<input name="cbid.cpecfg.wrongsim9.mode" value="x">';</script><form method="post" name="cbi"><input type="hidden" name="token" value="${PAGE_TOKEN}" /><input type="hidden" name="cbi.submit" value="1" /><input type="submit" value="Save" class="hidden" />${inner}<input type="submit" name="cbi.apply" value="Save &amp; Apply" /></form></html>`;
  }

  #lockHtml(): string {
    const kinds = [...(this.withoutBands ? [] : ["band"]), ...(this.work === "one" ? ["earfcn4", "earfcn5"] : [""])];
    const radios = kinds.map((kind) => `<input type="radio" name="cbid.cpecfg.cpesim1.earfreq_mode" value="${kind}"${kind === this.get("earfreq_mode") ? ' checked="checked"' : ""} />`).join("");
    const bands = this.withoutBands
      ? ""
      : `${this.#select("custom_freq", ["0", "1"])}${this.#text("freq", "hidden")}<script>var option_val_list_cbid_cpecfg_cpesim1_freq="${this.offered}";var option_multi_cbid_cpecfg_cpesim1_freq="${this.multi}";</script>`;
    const bandsOf = (n: "4" | "5"): string[] => [...new Set(this.offered.split(",").filter((g) => g.startsWith("lte") === (n === "4")).flatMap((g) => (g.split("-")[1] ?? "").split(":")))];
    const cells = (["5", "4"] as const).map((n) => `${this.#flag(`custom_earfcn${n}`)}${this.#select(`earfcn${n}_mode`, ["0", "1"])}${this.#text(`earfcn${n}`)}${this.#text(`pci${n}`)}${this.#select(`band${n}`, bandsOf(n))}`).join("");
    return this.#form(`${this.#select("mobility", ["1", "0"], "0")}${radios}${bands}${cells}`);
  }

  #submitLock(form: Map<string, string>): void {
    const next = new Map(this.settings);
    const sent = (option: string): string => form.get(`cbid.cpecfg.cpesim1.${option}`) ?? "";
    for (const option of ["custom_freq", "freq", "custom_earfcn5", "earfcn5", "earfcn5_mode", "pci5", "band5", "custom_earfcn4", "earfcn4", "earfcn4_mode", "pci4", "band4", "earfreq_mode"]) {
      if (sent(option) !== "") next.set(option, sent(option));
      else if (option === "earfreq_mode" || ((option === "custom_freq" || option === "freq") && sent("earfreq_mode") !== "band") || (/[45]/.test(option) && sent(`custom_earfcn${/[45]/.exec(option)?.[0]}`) !== "1")) next.delete(option);
    }
    this.#apply(next);
  }

  #lockCell(form: Map<string, string>): void {
    const next = new Map(this.settings);
    const n = form.get("model_type") ?? "";
    const on = form.get("action") !== "0";
    next.set("earfreq_mode", this.work === "one" ? `earfcn${n}` : "");
    next.set("custom_freq", "");
    next.set("freq", "");
    next.set(`custom_earfcn${n}`, "1");
    for (const [option, name] of [["earfcn", "earfcn"], ["pci", "pci"], ["band", "band"]] as const) next.set(`${option}${n}`, on ? (form.get(name) ?? "") : "");
    if (this.differs.has(CELL_LOCK)) next.set(`earfcn${n}`, n === "4" ? "1850" : "641000");
    this.#apply(next);
  }

  answer(req: LanRequestRecord): LanReply | null {
    if (req.path === "/cgi-bin/luci/nradio/system/sim") return { text: `<script>var data={};data['token']='${PAGE_TOKEN}';</script>` };
    if (![LOCK_PAGE, MODE_PAGE, CELL_LOCK, CELL_INFO].includes(req.path)) return null;
    const form = formFields(req.body);
    if (req.path === CELL_INFO) {
      if (this.withoutCellInfo) return { status: 404, text: "" };
      if (form.get("model") !== "cpe" || form.get("sim_id") !== "1" || form.get("earfcn") !== "1") return { json: { result: {} } };
      const cfg = (n: "4" | "5"): Record<string, string> => ({ EARFCN: this.get(`earfcn${n}`), PCI: this.get(`pci${n}`), BAND: this.get(`band${n}`) });
      return { json: { result: { cfg: { nr: cfg("5"), lte: cfg("4") }, status: { MODE: "5", EARFCN: "650000", PCI: "142", BAND: "78" }, neighbour: [[{ MODE: "NR", BAND: "78", EARFCN: "650000", PCI: "211", RSRP: "-90", RSRQ: "-12" }, { MODE: "LTE", BAND: "3", EARFCN: "1850", PCI: "142", RSRP: "-97", RSRQ: "-13" }]] } } };
    }
    if (req.method === "GET") {
      this.#tick();
      return { text: req.path === LOCK_PAGE ? this.#lockHtml() : this.#form(`${this.#select("mode", this.modes)}${this.#flag("nrrc")}${this.#flag("roaming")}${this.#flag("ippass")}`) };
    }
    if (this.refuse.has(req.path)) return { status: 403, text: "" };
    if (this.ignore.has(req.path)) return req.path === CELL_LOCK ? { json: { result: { code: 0 } } } : { text: "<html></html>" };
    if (req.path === CELL_LOCK) {
      this.#lockCell(form);
      return { json: { result: { code: 0 } } };
    }
    if (form.get("token") !== PAGE_TOKEN || form.get("cbi.submit") !== "1") return { status: 403, text: "" };
    if (!form.has("cbi.apply")) return { text: "<html></html>" };
    if (req.path === LOCK_PAGE) this.#submitLock(form);
    else {
      const next = new Map(this.settings);
      next.set("mode", this.differs.has(MODE_PAGE) ? "nsa" : (form.get("cbid.cpecfg.cpesim1.mode") ?? "auto"));
      // A switch whose hidden field is missing is taken off, as the pages do
      for (const option of ["nrrc", "roaming", "ippass"]) {
        if (form.has(`cbi.cbe.cpecfg.cpesim1.${option}`)) next.set(option, form.has(`cbid.cpecfg.cpesim1.${option}`) ? "1" : "0");
        else next.delete(option);
      }
      this.#apply(next);
    }
    return { text: "<html></html>" };
  }
}

/** The runtime answer of a router with those pages: a list of modules, their connections beside it. */
export function runtimeResult(cpe: Record<string, unknown> = {}, online = true): Record<string, unknown> {
  return {
    global: { uptime: 86425 },
    cpe: [{ name: "cpe", simno: "1", isp: "Carrier-Lab", mode: "NR SA", V4: { ipaddrs: ["198.51.100.42"] }, V6: { ipaddrs: ["2001:db8::42"] }, rsrp: "-79", rsrq: "-10", sinr: "26", pci: "142", tac: "10001", cell: "134217758", earfcn: "650000", band: "78", download: "15849203712", upload: "2194810368", ...cpe }],
    wans: [{ name: "wan", status: 1, uptime: 5 }, { name: "cpe", status: online ? 0 : 1, uptime: 3600 }],
  };
}

export function nradioRouter(opts: { password?: string; accessList?: ReadonlyArray<string>; pages?: NradioPages; bridge?: boolean; overview?: string; nros2?: Nros2 } = {}) {
  const password = opts.password ?? NRADIO_PASSWORD;
  const state: NradioRouterState = {
    dataswitch: "1",
    antenna: "0",
    netMode: "<response><NetworkMode>00</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>7FFFFFFFFFFFFFFF</LTEBand><NR5GBand>7FFFFFFFFFFFFFFF</NR5GBand></response>",
    posts: [],
  };
  const ok = { text: `<?xml version="1.0" encoding="UTF-8"?><response>OK</response>` };
  const mock = new LanRouterMock((req) => {
    if (req.method === "POST" && req.path === "/cgi-bin/luci") {
      const form = LanRouterMock.form(req);
      if (form.get("luci_username") !== "root" || form.get("luci_password") !== password) return { status: 200, text: "<p>密码错误</p>" };
      return { status: 302, headers: { location: "/cgi-bin/luci" }, setCookie: ["sysauth=0123456789abcdef0123456789abcdef; path=/cgi-bin/luci"] };
    }
    if (!req.headers["cookie"]?.includes("sysauth=")) return { status: 403, text: "" };
    if (req.path === "/cgi-bin/luci/nradio/system/overview") return { text: opts.overview ?? (opts.nros2 ? statusPage() : OVERVIEW_HTML) };
    const web = opts.nros2?.answer(req);
    if (web) return web;
    if (req.path.startsWith("/api/") && opts.bridge === false) {
      if (req.method === "POST") state.posts.push({ path: req.path, body: req.body, token: req.query.get("token") });
      return { status: 404, text: "" };
    }
    if (opts.pages) {
      // Reading the status is a POST too, and changes nothing
      if (req.method === "POST" && [LOCK_PAGE, MODE_PAGE, CELL_LOCK].includes(req.path)) state.posts.push({ path: req.path, body: req.body, token: req.query.get("token") });
      const reply = opts.pages.answer(req);
      if (reply) return reply;
      if (req.path === "/cgi-bin/luci/nradioadv/cellular/cpestatus/scaninfo") return { status: 404, text: "" };
      if (req.path === "/cgi-bin/luci/nradio/status/runtime/wan,cpe_4") return { json: { result: runtimeResult(opts.nros2?.module(), !state.offline) } };
    }
    if (req.path === "/cgi-bin/luci/nradio/system/overview_status") return { json: { system: { uptime: 86425, cpu_usage: "9%", mem_usage: "38%" }, modem: { imei: "860000000000000", imsi: "272010000000000", iccid: "8935301000000000000" } } };
    if (req.path === "/cgi-bin/luci/nradio/status/runtime/wan,cpe_4") {
      const up = state.dataswitch === "1" && !state.offline;
      return { json: { wan: { up: false, download: "0", upload: "0" }, cpe_4: { up, uptime: 86425, isp: "Carrier-Lab", mode: "NR", ipaddr: up ? "198.51.100.42" : "", rsrp: "-79 dBm", rsrq: "-10 dB", sinr: "26 dB", pci: "0x8e", tac: "0x2711", cell: "134217758", earfcn: "650000", band: "78", download: "15849203712", upload: "2194810368" } } };
    }
    if (req.path === "/cgi-bin/luci/nradioadv/cellular/cpestatus/scaninfo") return { json: { code: 0, result: { neighbour: [[{ BAND: "78", EARFCN: "650000", PCI: "211", RSRP: "-88", RSRQ: "-13" }, { BAND: "1", EARFCN: "300", PCI: "0xd3", RSRP: "-95", RSRQ: "-12" }]] } } };
    if (req.path === "/cgi-bin/luci/nradio/client/all_list") {
      return {
        json: {
          result: {
            client: [
              { mac: "02:00:5E:10:00:01", hostname: "nas-ds923", type: "wired", exsit: 1 },
              { mac: "02:00:5E:10:00:03", hostname: "living-room-tv", type: "wireless", frequency: "5.8G", rssi: "-55", exsit: "1" },
            ],
          },
        },
      };
    }
    if (req.path === "/api/net/net-mode" && req.method === "GET") return { text: state.netMode };
    // The modes the module offers (left out: a bridge without the list)
    if (req.path === "/api/net/net-mode-list" && req.method === "GET") {
      return opts.accessList ? { text: `<response><AccessList>${opts.accessList.map((code) => `<Access>${code}</Access>`).join("")}</AccessList><BandList></BandList><LTEBandList></LTEBandList></response>` } : { status: 404, text: "" };
    }
    if (req.path === "/api/device/information" && req.method === "GET") return { text: "<response><DeviceName>module</DeviceName><HardwareVersion>HW1.0</HardwareVersion></response>" };
    if (req.path === "/api/dialup/mobile-dataswitch" && req.method === "GET") return { text: `<response><dataswitch>${state.dataswitch}</dataswitch></response>` };
    if (req.path === "/api/device/antenna_set_type" && req.method === "GET") return { text: `<response><antennasettype>${state.antenna}</antennasettype></response>` };
    if (req.path === "/cgi-bin/luci/nradio/logout") return { status: 302, headers: { location: "/" } };
    if (req.method === "GET") return { status: 404, text: "" };
    state.posts.push({ path: req.path, body: req.body, token: req.query.get("token") });
    if (req.path === "/api/net/net-mode") {
      state.netMode = `<response><NetworkMode>${getXmlTag(req.body, "NetworkMode") ?? ""}</NetworkMode><NetworkBand>3FFFFFFF</NetworkBand><LTEBand>${getXmlTag(req.body, "LTEBand") ?? ""}</LTEBand><NR5GBand>${getXmlTag(req.body, "NR5GBand") ?? ""}</NR5GBand></response>`;
      return ok;
    }
    if (req.path === "/api/dialup/mobile-dataswitch") {
      state.dataswitch = req.body.includes("<dataswitch>1</dataswitch>") ? "1" : "0";
      return ok;
    }
    if (req.path === "/api/device/antenna_set_type") {
      state.antenna = /<antennasettype>(\d)<\/antennasettype>/.exec(req.body)?.[1] ?? "?";
      return ok;
    }
    if (req.path === "/api/net/lock-freq") return ok;
    if (req.path === "/cgi-bin/luci/admin/system/reboot/call") return { status: 200, text: "" };
    return { status: 404, text: "" };
  });
  const client = new DriverCpeClient({ protocol: nradioProtocol, cpeUrl: NRADIO_URL, cpeUsername: "root", cpePassword: password, fetchImpl: mock.fetchImpl, requestTimeoutMs: 2000 });
  return { mock, state, client };
}
