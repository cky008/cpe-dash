/**
 * H165-383 retest for issue #71. Download this single file; Node 22.12+ needs no dependencies.
 * node --experimental-strip-types retest-h165.ts after.json [before.json] [--live http://localhost:18384]
 * The files are exports from FengSui settings → Device → Create device report. A report also shows which of the writes added after
 * v1.11.5 this router offers, including LAN controls, how its lock-freq names locked bands (the shape only, never the bands), which written forms a lock
 * tried and which took, any rollback, and which reads the answer structure covers.
 * --live reads cached telemetry, network mode and 5G mode, SMS status and USSD availability
 * from FengSui using FENGSUI_TEST_TOKEN (a read-only API token). No writes and no router login.
 */
import { readFileSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Dict = Record<string, unknown>;
const record = (value: unknown): Dict => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Dict : {};
const rows = (items: unknown): Dict[] => Array.isArray(items) ? items.map(record) : [];
const allowed = (value: unknown, list: string[], missing = "unknown"): string => typeof value === "string" && list.includes(value) ? value : missing;
// These are router actions only. A nickname saved in FengSui has no router readback.
const LAN = {
  firewallMacFilter: "set_firewall_mac_filter",
  deviceNickname: "set_device_nickname",
  dhcpReservation: "set_dhcp_reservation",
  ipFilter: "set_ip_filter",
  domainFilter: "set_domain_filter",
  portForward: "set_port_forwarding",
  sipAlg: "set_sip_alg",
};
const ACTIONS = ["reconnect_cellular", "set_network_mode", "sms_send", "sms_mark_read", "sms_delete",
  "lock_band", "lock_cell", "unlock_rf_locks", "auto_unlock_rf_locks", "set_security_switches", "set_wifi7_mlo", "set_antenna_mode", "set_wifi_access", "manage_time_rule", ...Object.values(LAN)];
// The writes this round tries: what the report says each is on this router
const ROUND = ["bandLock", "cellLock", "securitySwitches", "wifi", "antenna", "accessControl", "networkMode", ...Object.keys(LAN)];
const WRITE_STATES = ["verified", "enabled", "disabled", "unsupported", "not_implemented", "unknown"];
// Why a write is closed: what the report's access.writeReasons says, in words
const WHY: Dict = { unsupported: "the router does not support it", not_implemented: "FengSui has not built it for this router", disabled: "turned off in FengSui",
  insufficient: "too little was read to tell", unknown: "not identified yet, export again later" };
const REASONS = ["differs", "unreadable", "send_failed", "send_unconfirmed", "no_change", "unclear_change", "no_restart", "no_evidence"];
const FIVE_G = ["sa", "nsa", "sa_nsa"];
// The writes that may try several written forms in turn, and what FengSui does on its own after an outage
const FORM_ACTIONS = ["lock_band", "lock_cell", "unlock_rf_locks", "set_network_mode"];
const ROLLBACKS = ["auto_unlock_rf_locks", "auto_restore_network_mode", "auto_restore_operator", "auto_restore_apn", "auto_restore_sim_slot"];
const FORMS = ["mask", "decimal", "decimal-both", "option", "bands", "bands-option", "restore"];
const FORM_RESULTS = ["applied", "refused", "no_effect", "differs", "unknown"];
const OLD_REPORT = "not in a report from an older version";
const NONE_RECORDED = "none recorded in this interval";
// The reads whose answer structure a report shows. A test compares this list with FengSui's own.
const ANSWERS = new Set(["/config/network/net-mode.xml", ..."device/signal device/seccellinfo device/ri device/nbrcellinfo device/information device/basic_information device/antenna_set_type device/antenna_type net/cell-info net/ca-scell-info net/current-plmn net/register net/net-mode net/net-mode-list net/lock-freq monitoring/status monitoring/traffic-statistics monitoring/month_statistics monitoring/start_date dialup/mobile-dataswitch"
  .split(" ").map(name => "/api/" + name)]);
// This downloadable file runs on its own. A test compares its allowlist with the capability registry.
const READS = ["telemetry", "neighbors", "topology", "smsRead", "routerLog", "upnpMappings", "battery", "simCard", "airplaneMode"];
// The section each read is timed under in access.readAtIso
const READ_SECTIONS = { telemetry: "telemetry", neighbors: "neighbors", topology: "topology", smsRead: "sms", routerLog: "routerLog", upnpMappings: "upnpMappings" };
const WRITES = [
  "neighborScan", "smsWrite", "bandLock", "cellLock", "reboot", "reconnect", "mobileData", "securitySwitches", "wifi", "antenna", "accessControl", "firewallMacFilter", "deviceNickname", "dhcpReservation", "sipAlg", "portForward", "domainFilter", "ipFilter",
  "simSlot", "simPin", "airplaneSwitch", "networkMode", "operatorSelect", "roaming", "apn", "dataLimit", "trafficReset", "ussd",
];

export function readReportText(text: string): unknown {
  const source = text.replace(/^\uFEFF/, "");
  const block = /^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/im.exec(source);
  try {
    const data: unknown = JSON.parse(block?.[1] ?? source);
    return record(data).report ?? data;
  } catch { throw new Error("Expected an exported device report (JSON or a Markdown report with a JSON block)."); }
}

// Device exports use an explicit time zone. Date.parse alone assumes local time and rolls dates like February 30 into March.
function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) return NaN;
  const date = value.slice(0, 10);
  const midnight = Date.parse(date + "T00:00:00Z");
  return Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(date) ? Date.parse(value) : NaN;
}

function report(value: unknown) {
  const data = record(value);
  const identity = record(data.identity);
  if (data.identity === null) throw new Error("FengSui has not identified the router yet. Wait a minute or two and export the report again.");
  if (identity.model !== "H165-383") throw new Error("This report must identify the router as H165-383.");
  const at = timestamp(data.generatedAtIso);
  if (!Number.isFinite(at) || !Array.isArray(data.checks) || !Array.isArray(data.writes)) throw new Error("Incomplete device report.");
  return { data, at, firmware: identity.softwareVersion };
}

/** How lock-freq names the bands of a lock, from the report's field shapes: a comma list, a hex mask, never the bands. */
function allBandsForm(data: Dict): Record<string, string> {
  const fields = rows(rows(data.endpoints).find(row => row.path === "/api/net/lock-freq")?.fields);
  const form = (tag: string): string => {
    const shape = fields.find(field => field.tag === tag)?.shape;
    const shapes = typeof shape === "string" ? shape.split("|") : [];
    if (shapes.some(item => item.startsWith("text("))) return "list or prefixed mask";
    if (shapes.some(item => item.startsWith("hex("))) return "hex mask";
    if (shapes.includes("int")) return "digits only: a mask if two bands were locked";
    return shapes.includes("empty") ? "no lock to read" : "not reported";
  };
  return { "4G": form("lte_info.all_bands"), "5G": form("nr_info.all_bands") };
}

/** Which written forms a write tried, in order, and which took. Names and results only, never the endpoint or a value. */
function formsTried(row: Dict, old: boolean) {
  const forms = (Array.isArray(row.forms) ? row.forms : []).map(record).map(item => ({
    form: allowed(item.form, FORMS, "other"), result: allowed(item.result, FORM_RESULTS), ...errorCode(item.code),
  }));
  if (!forms.length) return { forms: old ? OLD_REPORT : "one form sent, or recorded before the upgrade" };
  const sent = forms.filter(item => item.form !== "restore");
  const took = sent.findLast(item => item.result === "applied")?.form;
  return { formThatTook: took ?? (sent.some(item => item.result === "unknown") ? "cannot tell which form took" : "no form took"), forms };
}

function errorCode(value: unknown): { code?: string } {
  return typeof value === "string" && /^(?:-1|[0-9]{4,8})$/.test(value) ? { code: value } : {};
}

const SHAPE = /^(?:empty|null|bool|private|mac|ipv4|ipv6|(?:int\(-?[0-9]{1,2}\)|decimal\(-?[0-9]{1,2}\.[0-9]{1,2}\))(?:\+unit)?|(?:text|hex|list|0x)\([0-9]{1,6}\))$/;
/** One field of an answer: a name that is no address or identifier, a shape, how often it came, and nothing else. */
function shapeOnly(value: unknown): boolean {
  const field = record(value);
  const { tag, shape, count } = field;
  if (Object.keys(field).some(key => !["tag", "shape", "count"].includes(key)) || !Number.isInteger(count)) return false;
  if (typeof tag !== "string" || !/^[A-Za-z0-9_.*[\]{}-]{1,120}$/.test(tag) || /(?:^|\.)[0-9](?![Gg]_)/.test(tag) || /[0-9A-Fa-f]{12}|[0-9]{8}/.test(tag)) return false;
  return typeof shape === "string" && shape.split("|").every(one => {
    const items = one.split(/[,;]/);
    return items.every((item, i) => SHAPE.test(item) || (item === "…" && i > 0 && i === items.length - 1));
  });
}

/** Which reads the answer structure covers and how many fields each has. Whatever is no name or shape is reported, never shown. */
function answerStructure(answers: unknown) {
  if (!Array.isArray(answers)) return OLD_REPORT;
  if (!answers.length) return "the section is there, nothing read yet";
  const fieldsPerRead: Record<string, number> = {};
  let otherReads = 0, clean = true;
  for (const answer of answers.map(record)) {
    const request = typeof answer.request === "string" ? answer.request : "";
    const fields: unknown[] = Array.isArray(answer.fields) ? answer.fields : [];
    if (ANSWERS.has(request)) fieldsPerRead[request] = fields.length;
    else otherReads++;
    clean &&= /^\/[A-Za-z0-9_./-]{1,80}$/.test(request) && !/[0-9A-Fa-f]{12}|[0-9]{8}/.test(request) && Array.isArray(answer.fields) && fields.every(shapeOnly)
      && ["xml", "json", "text"].includes(String(answer.format)) && typeof answer.truncated === "boolean"
      && Object.keys(answer).every(key => ["request", "format", "fields", "truncated"].includes(key));
  }
  return { fieldsPerRead, otherReads, content: clean ? "names and shapes only" : "something else is in it, read it before sharing" };
}

export function assessReports(latest: unknown, baseline?: unknown) {
  const current = report(latest);
  const before = baseline === undefined ? null : report(baseline);
  if (before && (before.at >= current.at || !current.firmware || before.firmware !== current.firmware)) {
    throw new Error("Use an earlier baseline from the same router and firmware.");
  }
  const reads: Record<string, string> = {};
  for (const feature of READS) {
    const check = rows(current.data.checks).find(row => row.feature === feature);
    reads[feature] = allowed(check?.result, ["works", "failed", "untested"], "not reported");
  }
  const history = rows(current.data.writes).filter(row => {
    const time = timestamp(row.atIso);
    return row.model === "H165-383" && time <= current.at && time > (before?.at ?? -Infinity);
  }).sort((a, b) => Date.parse(String(a.atIso)) - Date.parse(String(b.atIso)));
  function outcome(row: Dict): string {
    if (row.outcome === "failed") return "failed";
    return row.outcome === "applied" ? allowed(row.readback, ["match", "mismatch", "pending", "accepted", "unknown", "none"]) : "unknown";
  }
  const actions = Object.fromEntries(ACTIONS.map(action => {
    const last = history.findLast(row => row.action === action);
    return [action, last ? outcome(last) : "not tested in this interval"];
  }));
  const writeSequence: Record<string, string[]> = {};
  const features: Record<string, string> = { ...reads };
  for (const feature of WRITES) {
    const sequence = history.filter(row => row.feature === feature).map(outcome);
    features[feature] = sequence.at(-1) ?? "not tested in this interval";
    if (sequence.length) writeSequence[feature] = sequence;
  }
  // Every write that did not read back as written, with the router's error code
  const writeDetails = history.filter(row => outcome(row) !== "match").map(row => ({
    action: allowed(row.action, ACTIONS, allowed(row.feature, WRITES)), result: outcome(row),
    ...(typeof row.reason === "string" && REASONS.includes(row.reason) ? { reason: row.reason } : {}),
    ...(typeof row.code === "string" && /^(?:-1|[0-9]{4,8})$/.test(row.code) ? { code: row.code } : {}),
  }));
  // Reports have carried the answer structure since the version that records the written forms
  const old = !Array.isArray(current.data.answers);
  const told = (row: Dict) => ({
    result: outcome(row), ...(typeof row.reason === "string" && REASONS.includes(row.reason) ? { reason: row.reason } : {}), ...errorCode(row.code),
  });
  const withForms = (actions: string[]) => {
    const written = history.filter(row => actions.includes(String(row.action))).map(row => ({ action: String(row.action), ...told(row), ...formsTried(row, old) }));
    return written.length ? written : NONE_RECORDED;
  };
  const wifi7 = history.filter(row => row.action === "set_wifi7_mlo").map(told);
  const routerReview: Record<string, string> = {};
  for (const [feature, action] of Object.entries(LAN)) {
    const results = history.filter(row => row.feature === feature && row.action === action).map(outcome);
    if (!before) routerReview[feature] = "baseline needed";
    else if (results.some(value => value !== "match")) routerReview[feature] = "inspect all results";
    else if (Array.isArray(current.data.writes) && current.data.writes.length >= 20) routerReview[feature] = "history may be incomplete";
    else if (results.length === 0) routerReview[feature] = "no router write in report";
    else if (results.length === 1) routerReview[feature] = "one matching readback";
    else routerReview[feature] = "multiple matches, check restoration manually";
  }
  const lastSend = history.findLast(row => row.action === "sms_send");
  let smsSendStatus = "not tested in this interval";
  if (lastSend) {
    if (lastSend.outcome === "failed") smsSendStatus = "send operation failed";
    else if (lastSend.outcome !== "applied") smsSendStatus = "no confirmed result";
    else if (lastSend.readback === "match") smsSendStatus = "router confirmed the send";
    else if (lastSend.readback === "mismatch" && lastSend.reason === "send_failed") smsSendStatus = "router reported send failure";
    else if (lastSend.reason === "send_unconfirmed" || lastSend.readback === "accepted") smsSendStatus = "submitted, recipient unconfirmed";
    else smsSendStatus = "no confirmed result";
  }
  const version = current.data.fengsuiVersion;
  const ussd = record(record(record(current.data.capabilities).features).ussd);
  const access = record(record(current.data.access).features);
  const reasons = record(record(current.data.access).writeReasons);
  const whyUnavailable: Record<string, string> = {};
  for (const feature of WRITES) {
    if (["disabled", "unsupported", "not_implemented", "unknown"].includes(allowed(access[feature], WRITE_STATES, ""))) {
      whyUnavailable[feature] = String(WHY[allowed(reasons[feature], Object.keys(WHY), "")] ?? "not reported");
    }
  }
  // "works" can come from before FengSui restarted, or from an earlier version
  const readAt = record(current.data.access).readAtIso;
  const readTimes = Object.fromEntries(Object.entries(READ_SECTIONS).map(([feature, section]) => {
    if (typeof readAt !== "object" || readAt === null) return [feature, "not reported"];
    const time = timestamp(record(readAt)[section]);
    if (!Number.isFinite(time)) return [feature, "not since FengSui started"];
    return [feature, !before ? "since FengSui started" : time > before.at ? "after the baseline" : "before the baseline"];
  }));
  const writeAccess = Object.fromEntries(ROUND.map(feature => [feature, allowed(access[feature], WRITE_STATES, "not reported")]));
  return { version: typeof version === "string" && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version) ? version : "unknown",
    evidence: before ? "writes since baseline" : "latest recorded writes; these may predate this version", reads, readTimes, actions, features, writeSequence, writeDetails, routerReview, smsSendStatus,
    ussd: allowed(ussd.state, ["supported", "unsupported", "restricted", "unknown"], "not reported"), writeAccess, whyUnavailable, lockFreqAllBands: allBandsForm(current.data),
    exportedBy: old ? "an older version, this report has no written forms and no answer structure" : "a version with written forms and answer structure",
    lockAndModeWrites: withForms(FORM_ACTIONS), wifi7Writes: wifi7.length ? wifi7 : NONE_RECORDED,
    ...(wifi7.length ? { wifi7Note: "the report does not say which switch, go by your notes" } : {}),
    rollbacks: withForms(ROLLBACKS), answerStructure: answerStructure(current.data.answers) };
}

export function liveReadings(response: unknown, now: number) {
  const data = record(record(response).telemetry);
  if (record(data.device).deviceName !== "H165-383") throw new Error("No cached H165-383 reading. Check the FengSui dashboard first.");
  if (typeof data.capturedAtMs !== "number" || data.capturedAtMs > now + 60_000 || now - data.capturedAtMs > 300_000) {
    throw new Error("The telemetry is stale. Resume normal polling, wait for an update, and try again.");
  }
  const status = record(data.status), sim = record(status.sim), active = record(status.roaming).active;
  const counter = (n: unknown, max: number): string => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= max ? "reported" : "not reported";
  const rf = record(data.rf);
  const carriers = [...rows(rf.caCarriers), ...rows(rf.nrScc)].filter(c => c.rat === "NR" && typeof c.arfcn === "number" && Number.isInteger(c.arfcn) && c.arfcn > 0);
  const match = typeof rf.nrArfcnRaw === "string" ? /^(?:DL:\s*)?(\d{1,7})(?:\s+UL:\s*\d{1,7})?$/i.exec(rf.nrArfcnRaw.trim()) : null;
  let nrChannel = "not comparable";
  if (match && carriers.length) nrChannel = carriers.some(c => c.arfcn === Number(match[1])) ? "matches NR carrier" : "different";
  return { batteryReading: typeof record(status.battery).percent === "number" ? "reported" : "not reported",
    sim: allowed(sim.state, ["ready", "absent", "pin_required", "puk_required", "error"], "not reported"),
    pinCounter: counter(sim.pinAttemptsLeft, 3), pukCounter: counter(sim.pukAttemptsLeft, 10),
    roaming: active === true ? "roaming" : active === false ? "home" : "not reported", nrChannel };
}

/** A read token may travel over HTTP only to a local address; HTTPS uses standard certificate validation. */
export function safeOrigin(input: string): string {
  const url = new URL(input);
  const h = url.hostname.replace(/^\[|\]$/g, "");
  const v4 = isIP(h) === 4 && /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h);
  const local = v4 || h === "localhost" || h === "::1" || (isIP(h) === 6 && /^f[cd]/i.test(h)) || /\.(?:local|lan|internal)$/.test(h);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && local)) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("Use the FengSui origin only (HTTPS or a private LAN address over HTTP).");
  }
  return url.origin;
}

/** Run four read-only checks via the daemon. Never contact the router or fetch an SMS list. */
export async function queryFengSui(url: string, token: string, request: typeof fetch = fetch) {
  const origin = safeOrigin(url);
  const read = async (path: string, optional = false): Promise<Dict> => {
    const res = await request(origin + path, { method: "GET", headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(6000) });
    if (optional && res.status === 403) return { denied: true };
    if (!res.ok) throw new Error("FengSui returned HTTP " + res.status + " for " + path + ".");
    const reader = res.body?.getReader();
    if (!reader) throw new Error("FengSui returned no data.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 1024 * 1024) { await reader.cancel(); throw new Error("FengSui returned more data than expected."); }
      chunks.push(part.value);
    }
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return record(data);
  };
  const observations = liveReadings(await read("/api/telemetry"), Date.now());
  const cached = record((await read("/api/cellular")).cellular);
  const age = typeof cached.capturedAtMs === "number" ? Date.now() - cached.capturedAtMs : NaN;
  const cellularCache = age >= -60_000 && age <= 300_000 ? "fresh" : Object.keys(cached).length ? "stale" : "empty";
  const cellular = cellularCache === "fresh" ? cached : {};
  const mode = record(cellular.networkMode);
  const fiveG = record(mode.fiveGMode);
  const limit = record(cellular.dataLimit).bytes;
  const modes = ["auto", "lte", "nr_sa", "nr_nsa", "nr_lte", "lte_tdd", "lte_fdd", "lte_wcdma", "wcdma", "gsm"];
  const sms = await read("/api/sms/status", true);
  const status = record(sms.status);
  const profile = record((await read("/api/device/profile")).profile);
  if (record(profile.identity).model !== "H165-383") throw new Error("The current profile does not identify an H165-383.");
  const ussd = record(record(record(profile.capabilities).features).ussd);
  return { ...observations, cellularCache, preferredMode: allowed(mode.current, modes, "not reported"),
    monthlyLimitReading: typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? "reported" : "not reported",
    roamingSwitch: typeof cellular.dataRoaming === "boolean" ? "reported" : "not reported",
    preferredModeOptions: Array.isArray(mode.options) ? modes.filter(m => (mode.options as unknown[]).includes(m)) : [],
    fiveGMode: allowed(fiveG.current, FIVE_G, "not reported"), fiveGModeKept: allowed(fiveG.kept, FIVE_G, "not reported"),
    smsCounters: sms.denied ? "needs sms-read permission" : typeof record(status.counters).localInbox === "number" ? "reported" : "not reported",
    smsSync: sms.denied ? "not checked" : typeof status.lastSyncAt === "string" ? "previous sync recorded" : "no sync recorded",
    ussd: allowed(ussd.state, ["supported", "unsupported", "restricted", "unknown"], "not reported") };
}

function readFile(name: string): unknown {
  if (statSync(name).size > 8 * 1024 * 1024) throw new Error("The report is too large.");
  return readReportText(readFileSync(name, "utf8"));
}

const HAR_PATHS = new Set(["net/net-mode", "net/net-mode-custom", "net/reconnect", "net/lock-freq", "net/register",
  "dialup/dial", "dialup/mobile-dataswitch", "device/control"].map(name => "/api/" + name));
const HAR_VALUES: Readonly<Record<string, readonly string[]>> = {
  NetworkMode: ["00", "01", "02", "03", "08", "0302", "0803"], networkOption: ["0", "1", "2"], LTEBandOption: ["0", "1", "2"],
  Action: ["0", "1"], ReconnectAction: ["0", "1"], reconnect_action: ["0", "1"], dataswitch: ["0", "1"], lock_mode: ["0", "1", "2", "3"],
};
const HAR_FIELDS = new Set([...Object.keys(HAR_VALUES), "all_bands", ..."NetworkBand LTEBand NRBand band_list freq_list freq band bandwidth arfcn pci lock_freq_info lte_info nr_info Rat Mode Plmn Control".split(" ")]);

function harFields(post: Dict): string[] {
  const fields = new Set<string>();
  function add(name: unknown, value: unknown): void {
    if (typeof name !== "string" || !HAR_FIELDS.has(name)) return;
    const scalar = typeof value === "number" || typeof value === "string" ? String(value).trim() : "";
    // How the bands are named (a comma list or a mask), never the bands
    if (name === "all_bands") {
      const form = scalar === "" ? "empty" : scalar.includes(",") ? "list" : /^[0-9]+$/.test(scalar) ? "digits" : /^(?:0[xX])?[0-9A-Fa-f]+$/.test(scalar) ? "mask" : "";
      fields.add(form ? name + "=" + form : name);
      return;
    }
    fields.add(HAR_VALUES[name]?.includes(scalar) ? name + "=" + scalar : name);
  }
  const body = typeof post.text === "string" ? post.text.trim() : "";
  if (body.length > 65536 || body.includes("<!")) return [];
  if (Array.isArray(post.params) && post.params.length) {
    for (const field of rows(post.params)) add(field.name, field.value);
  } else if (body.startsWith("<")) {
    for (const match of body.matchAll(/<([A-Za-z][A-Za-z0-9_-]{0,47})>([^<>]*)/g)) add(match[1], match[2]);
  } else if (body.startsWith("{")) {
    try { for (const [name, value] of Object.entries(record(JSON.parse(body)))) add(name, value); }
    catch { return []; }
  } else if (typeof post.mimeType === "string" && post.mimeType.includes("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams(body);
    if (form.size <= 100) for (const [name, value] of form) add(name, value);
  }
  return [...fields].sort();
}

const LOCK_PATH = "/api/net/lock-freq";
const LOCK_SIDES = ["lte_info", "nr_info"];
const LOCK_ELEMENTS = new Set(["request", "response", ...LOCK_SIDES, "lock_mode", "freq_infos", "freq_info", "all_bands", "band", "freq", "pci"]);

/** How a lock names its bands. Digits alone can be a band or a mask while there are three or fewer. Never the bands. */
function bandsForm(value: string): string {
  if (value === "") return "blank";
  if (value.includes(",")) return "list";
  if (/^[0-9]+$/.test(value)) return value.length > 3 ? "long digits" : "short digits";
  return /^(?:0[xX])?[0-9A-Fa-f]+$/.test(value) ? "hex mask" : "other";
}

/** An element's name as the output may show it: plain names only, with every run of digits (a band, a channel, a cell, an identifier) as "#". A name of another form shows as "?", so the order still tells where it stood. */
function elementName(name: string): string {
  return /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name) ? name.replace(/[0-9]+/g, "#") : "?";
}

/**
 * The structure of a lock-freq body, a request's or an answer's: which sides it has and in which order, each side's
 * elements in order, its lock mode, how all_bands is written, how many entries and which elements an entry has.
 * Element names and shapes only, never a band, a channel or a cell. An element FengSui does not know is named, its value is not.
 */
function lockFreqShape(text: unknown): Dict | null {
  if (typeof text !== "string" || text.length > 65536 || text.includes("<!") || !text.trimStart().startsWith("<")) return null;
  type Side = { elements: string[]; lock_mode: string; all_bands: string; entries: number; entryElements: string[] };
  const sides: string[] = [], other: string[] = [], stack: string[] = [];
  const shape: Record<string, Side> = {};
  const sideOf = (): string => stack.find(item => LOCK_SIDES.includes(item)) ?? "";
  function leaf(name: string, value: string): void {
    const side = shape[sideOf()];
    if (!side || stack.at(-1) !== sideOf()) return;
    if (name === "lock_mode") side.lock_mode = ["0", "1", "2", "3"].includes(value) ? value : "other";
    if (name === "all_bands") side.all_bands = bandsForm(value);
  }
  function add(list: string[], name: string, limit: number, once = true): void {
    const shown = elementName(name);
    if (list.length < limit && !(once && list.includes(shown))) list.push(shown);
  }
  function open(name: string): void {
    const side = shape[sideOf()];
    if (!side && LOCK_SIDES.includes(name)) {
      if (!sides.includes(name)) sides.push(name);
      shape[name] ??= { elements: [], lock_mode: "missing", all_bands: "missing", entries: 0, entryElements: [] };
    } else if (side) {
      if (stack.at(-1) === sideOf()) add(side.elements, name, 16, false);
      if (name === "freq_info") side.entries++;
      if (stack.at(-1) === "freq_info") add(side.entryElements, name, 16);
    }
    if (!LOCK_ELEMENTS.has(name)) add(other, name, 8);
  }
  let from = -1;
  for (const tag of text.matchAll(/<(\/?)([A-Za-z][A-Za-z0-9_-]{0,47})(\/?)>/g)) {
    const name = tag[2] ?? "";
    if (tag[1] === "/") {
      if (stack.pop() !== name) return null;
      if (from >= 0) leaf(name, text.slice(from, tag.index).trim());
      from = -1;
    } else if (tag[3] === "/") {
      open(name);
      leaf(name, "");
      from = -1;
    } else {
      open(name);
      stack.push(name);
      from = tag.index + tag[0].length;
    }
  }
  return stack.length ? null : { sides, ...shape, otherElements: other };
}

/** What the router answered: done, an error with its code, or some data. The answer's text is kept for the lock's shape only. */
function harAnswer(entry: Dict): { text: string; summary: Dict } {
  const content = record(record(entry.response).content);
  let text = typeof content.text === "string" && content.text.length <= 131072 ? content.text : "";
  if (content.encoding === "base64") text = text.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(text) ? Buffer.from(text, "base64").toString("utf8") : "";
  const code = /<error>\s*<code>\s*(-1|[0-9]{1,8})\s*<\/code>/.exec(text);
  if (code) return { text: "", summary: { answer: "error", code: code[1] } };
  if (/<response>\s*OK\s*<\/response>/i.test(text)) return { text: "", summary: { answer: "ok" } };
  return text.trimStart().startsWith("<") && text.includes("<response>") ? { text, summary: { answer: "answered" } } : { text: "", summary: { answer: "not recorded" } };
}

/**
 * Keep only known settings paths, documented field names and a few non-identifying switch values. A lock on
 * lock-freq also gets its structure, and so does reading it: a run of reads with the same answer once, and again
 * after a write, which shows whether anything changed.
 */
function summarizeHar(file: string) {
  if (statSync(file).size > 64 * 1024 * 1024) throw new Error("The HAR is too large.");
  const data = record(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
  const entries = record(data.log).entries;
  if (!Array.isArray(entries)) throw new Error("Expected a HAR file.");
  const har: Dict[] = [];
  let lastRead = "";
  for (const entry of rows(entries)) {
    const request = record(entry.request);
    if (typeof request.url !== "string") continue;
    const path = URL.parse(request.url)?.pathname;
    if (!path || !HAR_PATHS.has(path)) continue;
    const { text, summary } = harAnswer(entry);
    if (request.method === "POST") {
      const post = record(request.postData);
      const lock = path === LOCK_PATH ? lockFreqShape(post.text) : null;
      har.push({ path, fields: harFields(post), ...summary, ...(lock ? { lockFreq: lock } : {}) });
      lastRead = "";
    } else if (request.method === "GET" && path === LOCK_PATH) {
      const lock = lockFreqShape(text);
      const read = { path, read: true, ...summary, ...(lock ? { lockFreq: lock } : {}) };
      if (JSON.stringify(read) !== lastRead) har.push(read);
      lastRead = JSON.stringify(read);
    }
  }
  return { har };
}

type Language = "en" | "zh";
const COMMAND = "node --experimental-strip-types retest-h165.ts [--lang en|zh] after.json [before.json]";
const LIVE_COMMAND = "node --experimental-strip-types retest-h165.ts [--lang en|zh] --live http://localhost:18384";
const HAR_COMMAND = "node --experimental-strip-types retest-h165.ts [--lang en|zh] --har capture.har";
const HELP = {
  en: "Usage (Node 22.12+)\n" + COMMAND + "\n" + LIVE_COMMAND + "\n" + HAR_COMMAND + "\nFor --live, set FENGSUI_TEST_TOKEN privately to a FengSui read token. You can combine the files and --live.",
  zh: "用法（Node 22.12 或更高版本）\n" + COMMAND + "\n" + LIVE_COMMAND + "\n" + HAR_COMMAND + "\n实时检查前请在本机设置只读令牌 FENGSUI_TEST_TOKEN。可以同时指定报告文件和 --live。",
};
const ZH: Readonly<Record<string, string>> = {
  "smsSendStatus": "短信发送结果",
  "submitted, recipient unconfirmed": "已提交，收件人状态未确认",
  "router reported send failure": "路由器报告发送失败",
  "router confirmed the send": "路由器确认发送",
  "send operation failed": "发送操作失败",
  "no confirmed result": "无确定结果",
  har: "HAR 摘要", path: "路径", fields: "字段", "Expected a HAR file.": "需要 HAR 格式的文件。", "The HAR is too large.": "HAR 文件过大。",
  answer: "路由器的答复", ok: "成功", answered: "有答复", "not recorded": "抓包里没有答复", read: "这是一次读取",
  lockFreq: "锁定请求的结构", sides: "带了哪几边（按顺序）", elements: "这一边的字段（按顺序）", entries: "锁了几项", entryElements: "每一项里的字段", otherElements: "烽燧不认识的字段名",
  blank: "空的", list: "逗号分隔的列表", "short digits": "只有数字，不超过三位：只锁一个频段时分不清是频段号还是掩码", "long digits": "只有数字，超过三位：是掩码", other: "别的写法", missing: "没有这个字段",
  version: "烽燧版本",
  exportedBy: "这份报告由哪种版本导出",
  "an older version, this report has no written forms and no answer structure": "这份报告是旧版本导出的，没有试过的写法，也没有应答结构",
  "a version with written forms and answer structure": "带写法记录和应答结构的版本",
  "not in a report from an older version": "这份报告是旧版本导出的，没有这一项",
  "none recorded in this interval": "这段时间没有记录",
  lockAndModeWrites: "锁定和制式的写入（按时间排序）",
  forms: "依次试过的写法",
  form: "写法",
  formThatTook: "生效的写法",
  "one form sent, or recorded before the upgrade": "只发了一种写法，或者是升级前的记录",
  "no form took": "哪种写法都没生效",
  "cannot tell which form took": "看不出哪种写法生效",
  mask: "mask（十六进制掩码）",
  decimal: "decimal（十进制频段列表）",
  "decimal-both": "decimal-both（十进制频段列表，4G 和 5G 两边都写）",
  restore: "写回原设置",
  applied: "生效",
  refused: "被拒",
  no_effect: "没生效",
  wifi7Writes: "Wi-Fi 7 的写入（按时间排序）",
  wifi7Note: "Wi-Fi 7 说明",
  "the report does not say which switch, go by your notes": "报告不写是哪个开关，请对照你自己的记录",
  rollbacks: "自动回退",
  auto_restore_network_mode: "自动改回网络制式",
  auto_restore_operator: "自动改回运营商选择",
  auto_restore_apn: "自动改回接入点",
  auto_restore_sim_slot: "自动切回 SIM 卡槽",
  answerStructure: "应答结构",
  "the section is there, nothing read yet": "这一段在，但还没读到内容",
  fieldsPerRead: "每个读取的应答有几个字段",
  otherReads: "其他读取的个数",
  content: "里面有什么",
  "names and shapes only": "只有字段名和形状",
  "something else is in it, read it before sharing": "还有别的东西，分享前请先看一遍",
  writeAccess: "这一轮的写入在本机的状态", verified: "已验证", enabled: "已开启", disabled: "已关闭", not_implemented: "未实现",
  "readTimes": "这些读数是什么时候读的",
  "since FengSui started": "烽燧这次启动后",
  "not since FengSui started": "烽燧这次启动后没读过",
  "after the baseline": "基线报告之后",
  "before the baseline": "基线报告之前",
  "whyUnavailable": "不能写的原因",
  "the router does not support it": "路由器不支持",
  "FengSui has not built it for this router": "烽燧还没做",
  "turned off in FengSui": "在烽燧里关掉了",
  "too little was read to tell": "读到的不够，还不能判断",
  "not identified yet, export again later": "还没识别到，稍后重新导出",
  "writeDetails": "没有回读一致的写入",
  "action": "操作",
  "result": "结果",
  "reason": "原因",
  "code": "错误码",
  "differs": "读回来的不一样",
  "unreadable": "没能读回来",
  "send_failed": "路由器报告发送失败",
  "send_unconfirmed": "没等到发送结果",
  "no_change": "短信条数没变",
  "unclear_change": "短信条数变化对不上",
  "no_restart": "没看到断线重连或重启",
  "no_evidence": "没有读数能判断",
  lockFreqAllBands: "锁频的频段写法", "list or prefixed mask": "可能是频段列表或带前缀的掩码", "hex mask": "十六进制掩码",
  "digits only: a mask if two bands were locked": "只有数字：锁了两个频段就是掩码", "no lock to read": "当时没有锁定，看不出",
  lock_band: "锁频段", lock_cell: "锁小区", unlock_rf_locks: "解除锁定", auto_unlock_rf_locks: "自动撤销锁定",
  "set_firewall_mac_filter": "设置外网名单",
  "set_device_nickname": "写入路由器昵称",
  "set_dhcp_reservation": "设置固定 IP",
  "set_ip_filter": "设置 IP 过滤",
  "set_domain_filter": "设置域名过滤",
  "set_port_forwarding": "设置端口转发",
  "set_sip_alg": "设置 SIP ALG",
  "routerReview": "路由器写入复核",
  "inspect all results": "请逐条核对",
  "multiple matches, check restoration manually": "多次回读一致，请手动核对是否已恢复",
  "baseline needed": "需要基线报告",
  "one matching readback": "仅一次回读一致",
  "no router write in report": "未记录路由器写入",
  "history may be incomplete": "写入记录可能不完整",
  set_security_switches: "设置安全开关", set_wifi7_mlo: "设置 Wi-Fi 7", set_antenna_mode: "切换天线", set_wifi_access: "Wi-Fi MAC 过滤", manage_time_rule: "上网时段",
  fiveGMode: "5G 模式", fiveGModeKept: "切回自动时的 5G 模式", sa: "仅 SA（独立组网）", nsa: "仅 NSA（4G 锚点）", sa_nsa: "SA + NSA", evidence: "证据范围", reads: "最新报告中的读取", actions: "重点操作", features: "全部功能", writeSequence: "写入回读（按时间排序）",
  telemetry: "信号与流量", neighbors: "邻区", topology: "已连接设备", smsRead: "短信读取", routerLog: "路由器日志", upnpMappings: "UPnP 端口映射", battery: "电池", simCard: "SIM 状态", airplaneMode: "飞行模式状态",
  smsWrite: "短信发送与管理", bandLock: "锁频段", cellLock: "锁小区", reboot: "重启", reconnect: "重拨", mobileData: "移动数据",
  securitySwitches: "安全开关", wifi: "Wi-Fi", antenna: "天线", accessControl: "访问控制", firewallMacFilter: "防火墙 MAC 过滤", deviceNickname: "设备昵称", dhcpReservation: "固定 IP", sipAlg: "SIP ALG", portForward: "端口转发", domainFilter: "域名过滤", ipFilter: "IP 过滤", simSlot: "切换 SIM 卡槽", simPin: "SIM PIN",
  airplaneSwitch: "飞行模式开关", networkMode: "首选网络制式", operatorSelect: "选择运营商", roaming: "漫游", apn: "接入点",
  dataLimit: "流量上限", trafficReset: "清零流量统计", neighborScan: "让路由器扫描邻区", ussd: "USSD",
  reconnect_cellular: "蜂窝重拨", set_network_mode: "设置网络制式", sms_send: "发送短信", sms_mark_read: "标为已读", sms_delete: "删除短信",
  batteryReading: "电池读数", sim: "SIM 卡", pinCounter: "PIN 剩余次数", pukCounter: "PUK 剩余次数", nrChannel: "NR 信道", preferredMode: "当前首选制式",
  preferredModeOptions: "可选制式", smsCounters: "短信计数", smsSync: "短信同步",
  monthlyLimitReading: "月流量上限读数", roamingSwitch: "数据漫游开关",
  cellularCache: "蜂窝设置缓存", fresh: "最近五分钟内", empty: "暂无缓存", stale: "过期或时间无效",
  "writes since baseline": "基线报告之后的写入", "latest recorded writes; these may predate this version": "最近一次写入记录，可能早于此版本",
  works: "正常", failed: "失败", untested: "未测试", "not reported": "未报告", "not tested in this interval": "本轮未测试",
  match: "回读一致", mismatch: "回读不一致", pending: "等待回读", accepted: "请求已接受", unknown: "未知", none: "无回读",
  supported: "支持", unsupported: "不支持", restricted: "受限", ready: "就绪", absent: "无卡", pin_required: "需要 PIN", puk_required: "需要 PUK",
  error: "错误", reported: "已报告", home: "本地网络", "matches NR carrier": "与 NR 载波一致", different: "不一致", "not comparable": "无法比较",
  auto: "自动", lte: "仅 4G", nr_sa: "5G SA", nr_nsa: "5G NSA", nr_lte: "5G 与 LTE", lte_tdd: "LTE TDD", lte_fdd: "LTE FDD",
  lte_wcdma: "LTE 和 WCDMA", wcdma: "WCDMA", gsm: "GSM", "needs sms-read permission": "需要短信读取权限", "not checked": "未检查",
  "previous sync recorded": "有历史同步记录", "no sync recorded": "未发现同步记录",
  "Expected an exported device report (JSON or a Markdown report with a JSON block).": "请使用导出的 JSON 设备报告，或包含该 JSON 的 Markdown 报告。",
  "This report must identify the router as H165-383.": "该报告需要来自 H165-383。",
  "FengSui has not identified the router yet. Wait a minute or two and export the report again.": "烽燧还没识别出路由器，等一两分钟再重新导出报告。",
  "Incomplete device report.": "设备报告不完整。", "Use an earlier baseline from the same router and firmware.": "请使用来自同一路由器和固件、时间更早的基线报告。",
  "No cached H165-383 reading. Check the FengSui dashboard first.": "未找到 H165-383 读数，请先检查烽燧面板。",
  "The telemetry is stale. Resume normal polling, wait for an update, and try again.": "遥测已过期，请恢复正常轮询并等待更新。",
  "Use the FengSui origin only (HTTPS or a private LAN address over HTTP).": "请输入烽燧的根地址，使用 HTTPS 或局域网 HTTP。",
  "FengSui returned no data.": "烽燧没有返回数据。", "FengSui returned more data than expected.": "烽燧返回的数据超过上限。",
  "The current profile does not identify an H165-383.": "当前设备档案未识别为 H165-383。", "The report is too large.": "报告文件过大。",
  "Set FENGSUI_TEST_TOKEN privately to a read-only FengSui token for --live.": "请在本机将 FENGSUI_TEST_TOKEN 设为烽燧只读令牌，再使用 --live。",
  "Could not read the file or reach FengSui.": "无法读取文件或连接烽燧。",
};

/** Lists of element names as the router wrote them: "list" or "enabled" there is a name, not one of the labels. */
const NAME_LISTS = new Set(["elements", "entryElements", "otherElements"]);

/** Only fixed labels and allowlisted values reach the output. Keep the English JSON stable. */
export function localizedOutput(data: Record<string, unknown>, language: Language): string {
  function translate(value: unknown): unknown {
    if (typeof value === "string") return ZH[value] ?? value;
    if (Array.isArray(value)) return value.map(translate);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [ZH[key] ?? key, NAME_LISTS.has(key) ? item : translate(item)]));
    }
    return value;
  }
  return JSON.stringify(language === "zh" ? translate(data) : data, null, 2);
}

function showError(error: unknown, language: Language): string {
  const message = error instanceof Error && !("code" in error) && !(error instanceof TypeError) && !(error instanceof SyntaxError)
    ? error.message : "Could not read the file or reach FengSui.";
  if (language === "en") return message;
  const http = /^FengSui returned HTTP (\d{3}) for (\/api\/[a-z/]+)\.$/.exec(message);
  return http ? `烽燧接口 ${http[2]} 返回 HTTP ${http[1]}。` : ZH[message] ?? message;
}

async function main(args: string[], language: Language): Promise<void> {
  if (args.length === 1 && args[0] === "--help") { console.log(HELP[language]); return; }
  if (args[0] === "--har" && args.length === 2 && args[1]) {
    console.log(localizedOutput(summarizeHar(args[1]), language));
    return;
  }
  const i = args.indexOf("--live");
  const files = i < 0 ? args : args.slice(0, i);
  if ((!files[0] && i < 0) || files.length > 2 || (i >= 0 && args.length !== i + 2)) {
    throw new Error(HELP[language]);
  }
  if (files[0]) console.log(localizedOutput(assessReports(readFile(files[0]), files[1] ? readFile(files[1]) : undefined), language));
  if (i < 0) return;
  const origin = safeOrigin(args[i+1] ?? "");
  const token = process.env.FENGSUI_TEST_TOKEN;
  if (!token) throw new Error("Set FENGSUI_TEST_TOKEN privately to a read-only FengSui token for --live.");
  console.log(localizedOutput(await queryFengSui(origin, token), language));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = args.indexOf("--lang");
  const language = flag < 0 ? "en" : args.splice(flag, 2)[1];
  if ((language !== "en" && language !== "zh") || args.includes("--lang")) {
    console.error("Choose --lang en or --lang zh. 请选择 --lang en 或 --lang zh。");
    process.exitCode = 1;
  } else {
    main(args, language).catch((err: unknown) => { console.error(showError(err, language)); process.exitCode = 1; });
  }
}
