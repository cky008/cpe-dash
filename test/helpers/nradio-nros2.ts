import type { LanReply, LanRequestRecord } from "./lan-router.ts";

/**
 * What NRadio's NROS 2 web interface has beside the settings pages (test/helpers/nradio-router.ts):
 * SMS, answered the way its public record describes. Placeholder values only.
 */

const CELLULAR = "/cgi-bin/luci/nradio/cellular";
export const SMS = `${CELLULAR}/sms`;
export const SIM_PAGE = "/cgi-bin/luci/nradio/system/sim";
export const SWITCH_PAGE = `${CELLULAR}/switch/model/cpe`;
export const SCAN_PAGE = `${CELLULAR}/cpescan/scaninfo`;
export const APN_PAGE = `${CELLULAR}/apn`;
const TOKEN = "a8f5f167f44f4964e6c998dee827110c";

/** NROS 2's status page: the labels follow the page's language, the values have cells of their own. */
export function statusPage(model = "C2000 MAX", version = "2.1.7.n0.c1"): string {
  const row = (label: string, value: string): string => `<div class="row">\n<div class="col-sm-5 col-xs-5 text-left ">\n\t${label}:\n</div>\n<div class="col-sm-7 col-xs-7 text-right">\n\t\t\t\t\t\t\t\t\t${value}\n\t\t\t\t\t\t\t\t</div>\n</div>`;
  return `<html><body><div class="panel panel-info device-panel pc_box hide">${row("Model", model)}${row("Firmware Version", version)}${row("Router IP", "192.168.66.1")}</div><script>var a={};a['token']='a8f5f167f44f4964e6c998dee827110c';</script></body></html>`;
}

export interface StoredNradioSms {
  index: number;
  contact: string;
  /** Unix seconds. */
  at: number;
  text: string;
  sent?: boolean;
  /** `stat` `1`: read, or sent. */
  done?: boolean;
  /** On the router's list of new messages. */
  fresh?: boolean;
  multi?: { id: number; part: number };
}

export class Nros2 {
  /** `null`: a firmware without SMS. */
  sms: StoredNradioSms[] | null = [];
  /** The SMS service's switch and its state. */
  on: "0" | "1" = "1";
  ready = 1;
  capacity = 100;
  /** The counters name the module under this name. */
  iface = "cpe";
  /** What a send answers instead of the parts it stored, and whether the parts go out. */
  sendAnswer: unknown = undefined;
  goesOut = true;
  /** A delete that answers as done and leaves everything. */
  keepsAll = false;
  /** SMS writes as they came in. */
  readonly smsWrites: Array<{ route: string; fields: Record<string, string> }> = [];
  /** The page that switches the SIM card (`null`: one card, no choice), the cards by the router's type (`0`: a slot). */
  simForm: "mode" | "switch" | null = null;
  simTypes = ["0", "4"];
  /** The position in use, and what the router is set to. */
  simInUse = "1";
  simSet: { mode: string; cur: string } = { mode: "0", cur: "1" };
  /** Status reads until the module comes back with the other card; `null`: never. */
  simDelay: number | null = 2;
  /** A router that answers a switch as done and keeps its setting. */
  simKeeps = false;
  readonly simWrites: Array<{ path: string; fields: Record<string, string> }> = [];
  /** The access point profiles as the router's list hands them out, passwords included (`null`: no such page), and the one the card uses. */
  apns: Array<Record<string, string>> | null = null;
  apnChosen = "";
  /** A router that answers a save as done and keeps nothing, or one that keeps the card's profile. */
  apnForgets = false;
  apnStays = false;
  readonly apnWrites: Array<{ route: string; fields: Record<string, string> }> = [];
  /** The router's own cell scan (`null`: no such page): what it answers to the scan and, in turn, to the question whether it is done (the last one stays). */
  scan: { answer: LanReply; checks: ReadonlyArray<LanReply> } | null = { answer: { json: { result: { code: 0, neighbour: [] } } }, checks: [{ json: { result: { code: 0, neighbour: [] } } }] };
  readonly scanWrites: Array<Record<string, string>> = [];
  scanChecks = 0;
  /** Requests answered with this status instead. */
  readonly status = new Map<string, number>();

  answer(req: LanRequestRecord): LanReply | null {
    const status = this.status.get(req.path);
    if (status !== undefined) return { status, text: "" };
    if (this.scan !== null && req.path === SCAN_PAGE) {
      this.scanWrites.push(Object.fromEntries(new URLSearchParams(req.body)));
      return this.scan.answer;
    }
    if (this.scan !== null && req.path === `${CELLULAR}/cpescan/scan_check`) {
      if (new URLSearchParams(req.body).get("model") !== "cpe") return { status: 404, text: "" };
      return this.scan.checks[Math.min(this.scanChecks++, this.scan.checks.length - 1)] ?? { status: 404, text: "" };
    }
    if (req.path.startsWith(`${SMS}/`)) return this.#sms(req, new URLSearchParams(req.body));
    if (this.apns !== null && req.path.startsWith(`${APN_PAGE}/`)) return this.#apnRoute(req, this.apns);
    if (this.simForm === "mode" && req.path.startsWith(SIM_PAGE)) return this.#simPage(req);
    if (this.simForm === "switch" && req.path === SWITCH_PAGE) return this.#switchPage(req);
    return null;
  }

  #apnRoute(req: LanRequestRecord, stored: Array<Record<string, string>>): LanReply {
    const route = req.path.slice(APN_PAGE.length + 1);
    if (route === "model/cpe") {
      const options = stored.map(({ name }) => `<option value="${name}" ${name === this.apnChosen ? 'selected="selected"' : ""}>${name}</option>`).join("");
      const list = (option: string, chosen: string): string => `<select class="cbi-input-select modify_class" name="${option}cpe1" id="${option}cpe1" data-name="${option}" data-modelname="cpe" data-simid="1"><option value="" >-- Please Select --</option>${chosen}</select>`;
      return { text: `<form method="post" name="cbi" >${list("apn_cfg", options)}${list("apn_cfg2", options.replaceAll('selected="selected"', ""))}</form><script>data['token']='${TOKEN}'; var data=${JSON.stringify({ result: stored })};</script>` };
    }
    const fields = Object.fromEntries(new URLSearchParams(req.body));
    if (route === "list") return fields["model"] === "cpe" ? { json: { result: stored } } : { status: 404, text: "" };
    this.apnWrites.push({ route, fields });
    if (route === "save" && !this.apnForgets) {
      const { modelname: _, ...profile } = fields;
      this.apns = [...stored.filter(({ name }) => name !== profile["name"]), profile as Record<string, string>];
    }
    if (route === "save_sim") {
      if (fields["token"] !== TOKEN) return { status: 403, text: "" };
      if (!this.apnStays) this.apnChosen = fields["cpe_1_apn_cfg"] ?? this.apnChosen;
    }
    return { json: { result: { code: 0 } } };
  }

  /** What the status says of the card, one read closer to the other one. */
  module(): Record<string, unknown> {
    if (this.simForm === null) return {};
    if (this.simInUse !== this.simSet.cur && this.simDelay !== null && this.simDelay-- <= 0) this.simInUse = this.simSet.cur;
    return { simno: this.simInUse };
  }

  #simPage(req: LanRequestRecord): LanReply {
    if (req.path === SIM_PAGE) {
      const info = JSON.stringify({ result: { ...this.simSet, max: String(this.simTypes.length), stype: this.simTypes.join(","), company: {} } });
      return { text: `<script>function stats_info(data){}\nfunction save_mode(mode,sim){var url='/cgi-bin/luci/nradio/system/sim/mode';data['token']='${TOKEN}';data['mode']=mode;data['cpe_section']="cpe";\n\tdata['sim_section']="sim";}\n$(document).ready(function(){\n\tstats_info(${info});\n});</script>` };
    }
    const fields = Object.fromEntries(new URLSearchParams(req.body));
    this.simWrites.push({ path: req.path, fields });
    if (fields["token"] !== TOKEN) return { status: 403, text: "" };
    if (!fields["sim_section"] || !fields["cpe_section"]) return { json: { result: { code: -1 } } };
    if (!this.simKeeps) this.simSet = { mode: fields["mode"] ?? this.simSet.mode, cur: fields["sim"] ?? this.simSet.cur };
    return { json: { result: { code: 0 } } };
  }

  #switchPage(req: LanRequestRecord): LanReply {
    const name = (option: string): string => `cbid.cpecfg.config.${option}`;
    if (req.method === "GET") {
      const list = (option: string, items: ReadonlyArray<readonly [string, string]>, kept: string): string => `<select id="${name(option)}" name="${name(option)}">${items.map(([value, label]) => `<option id="x-${value}" value="${value}"${value === kept ? ' selected="selected"' : ""}>${label}</option>`).join("")}</select>`;
      const cards = this.simTypes.map((type, i): [string, string] => [String(i + 1), type === "0" ? "SIM Slot" : `Embedded SIM${i + 1}`]);
      // Data monitoring of each card; the first one's is on
      const monitoring = cards.map(([n]) => `<input type="hidden" value="1" name="cbi.cbe.cpecfg.config.threshold_enabled${n}" /><input type="checkbox" name="${name(`threshold_enabled${n}`)}" value="1"${n === "1" ? ' checked="checked"' : ""} /><input type="radio" name="${name(`threshold_type${n}`)}" value="0" checked="checked" />${list(`threshold_date${n}`, [["1", "1"], ["9", "9"]], "9")}<input type="text" name="${name(`threshold_date_total${n}`)}" value="" /><input type="text" name="${name(`threshold_data${n}`)}" value="50" />`).join("");
      return { text: `<form method="post"><input type="hidden" name="token" value="${TOKEN}" /><input type="hidden" name="cbi.submit" value="1" />${list("dail_mode", [["0", "Auto"], ["1", "Manual"]], this.simSet.mode)}${list("cur", [["0", "vSIM Only"], ...cards], this.simSet.cur)}<input type="checkbox" name="${name("adv_sim")}" value="1" />${list("default", cards, "1")}${monitoring}</form>` };
    }
    const fields = Object.fromEntries([...req.body.matchAll(/name="([^"]+)"\r\n\r\n([^\r]*)\r\n/g)].map((m) => [m[1] ?? "", m[2] ?? ""]));
    this.simWrites.push({ path: req.path, fields });
    if (fields["token"] !== TOKEN) return { status: 403, text: "" };
    if (!this.simKeeps) this.simSet = { mode: fields[name("dail_mode")] ?? "", cur: fields[name("cur")] ?? "" };
    return { text: "<html></html>" };
  }

  #sms(req: LanRequestRecord, form: URLSearchParams): LanReply {
    const stored = this.sms;
    if (stored === null) return { status: 404, text: "" };
    if (req.path === `${SMS}/unread`) {
      const fresh = stored.filter((sms) => sms.fresh);
      const count = new Set(fresh.map((sms) => (sms.multi ? `${sms.contact}#${sms.multi.id}` : `=${sms.index}`))).size;
      return { json: { result: [{ iface: "other", count: 9, max: 50, used: 9 }, { iface: this.iface, count, max: this.capacity, used: 0 }] } };
    }
    if (req.path === `${SMS}/send` || req.path === `${SMS}/del`) {
      this.smsWrites.push({ route: req.path.slice(SMS.length + 1), fields: Object.fromEntries(form) });
      return req.path === `${SMS}/send` ? this.#send(stored, form) : this.#remove(stored, form);
    }
    if (req.path !== `${SMS}/list` || form.get("channel") !== "cpe") return { status: 404, text: "" };
    const state = { ready: this.ready, used: stored.length, total: this.capacity, code: 0, on: this.on };
    if (this.ready === 0) return { json: { result: { smslist: {}, ready: 0, code: 0, on: this.on } } };
    const item = (sms: StoredNradioSms): Record<string, unknown> => ({ index: String(sms.index), timestamp: sms.at, content: sms.text, multi_sms_id: sms.multi?.id ?? 0, multi_sms_index: sms.multi?.part ?? 0 });
    if (form.get("type") === "new") return { json: { result: { smslist: stored.filter((sms) => sms.fresh).map((sms) => ({ ...item(sms), contact: sms.contact })), ...state } } };
    const contacts = [...new Set(stored.map((sms) => sms.contact))];
    const smslist = contacts.map((contact) => {
      const own = stored.filter((sms) => sms.contact === contact);
      return { contact, undeal: own.some((sms) => !sms.done) ? 1 : 0, list: own.map((sms) => ({ role: sms.sent ? "1" : "0", stat: sms.done ? "1" : "0", ...item(sms) })) };
    });
    // An empty list is one empty object there
    return { json: { result: { smslist: smslist.length > 0 ? smslist : [{}], ...state } } };
  }

  /** The router encodes and splits the text itself, 70 characters a part here; every part gets a handle. */
  #send(stored: StoredNradioSms[], form: URLSearchParams): LanReply {
    const text = form.get("msg") ?? "";
    const parts = Array.from({ length: Math.max(1, Math.ceil(text.length / 70)) }, (_, i) => text.slice(i * 70, (i + 1) * 70));
    const next = Math.max(-1, ...stored.map((sms) => sms.index)) + 1;
    const at = Math.floor(Date.now() / 1000);
    parts.forEach((part, i) => stored.push({ index: next + i, contact: form.get("phone_num") ?? "", at, text: part, sent: true, done: this.goesOut, ...(parts.length > 1 ? { multi: { id: 40 + next, part: i + 1 } } : {}) }));
    if (this.sendAnswer !== undefined) return { json: { result: this.sendAnswer } };
    return { json: { result: { code: 0, item: parts.map((_, i) => ({ code: 0, index: String(next + i), timestamp: at })) } } };
  }

  /**
   * Deleting. The router's own page also marks a message read here, with `type=new`: a firmware that
   * ignores the field would delete it, so FengSui must never send it. The error is thrown a second time
   * outside the request, where no `catch` in the code under test can swallow it: the test fails.
   */
  #remove(stored: StoredNradioSms[], form: URLSearchParams): LanReply {
    if (form.has("type")) {
      const error = new Error("sms/del with `type` reached the mock router: it could delete the messages");
      queueMicrotask(() => {
        throw error;
      });
      throw error;
    }
    const ids = (form.get("ids") ?? "").split(",").map(Number);
    if (!this.keepsAll) this.sms = stored.filter((sms) => !ids.includes(sms.index));
    return { json: { result: { code: 0 } } };
  }
}
