/**
 * The local index of one large router capture. It reads the file in order, once, and prints or writes only item
 * numbers, positions, counts and fixed words. No network, no decryption, no copy of the capture. Usage:
 *
 *   har-index.ts index  --file F --name N --bytes B --out DIR [--notes N.json] [--prefix capture]
 *   har-index.ts list   --file F --name N --bytes B [--item firewall-wired] [--notes N.json]
 *   har-index.ts review --file F --name N --bytes B --window W003 [--item firewall-wired] [--notes N.json] [--explain]
 *
 * The notes file stays on this machine. It holds the numbers of the tester's own checklist and sentences about one test:
 *   { "plan": { "A1": { "topics": ["firewall-wired"], "source": "router-page" } }, "groups": { "lists": ["A1"] },
 *     "summary": "...", "items": { "A1": "..." } }
 *
 * `review` hands one window, and nothing outside it, to the single-item checks of check-security-readback.ts.
 */
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { diagnoseSecurityCapture, LOCK_FREQ, type Explained, explainSecurityCapture, type Readings, type Reminder, type TextDifference } from "./check-security-readback.ts";
import { type HarRecord, HarStream, type StreamEnd, type StreamLimits } from "./har-stream.ts";
import { FAMILIES, type FamilyCounts, type Gap, HarIndexer, type IndexCounts, type NameCheck, type ReadOnlySummary, type SessionCounts, type Variation, wantsBody, type WindowSummary } from "./har-windows.ts";

export type ItemState = "recorded" | "missing" | "reviewable" | "insufficient";
/** Who sends the requests of an item: a browser capture holds only what the browser sent. */
const SOURCES = {
  "router-page": "原厂页面", daemon: "烽燧守护进程（浏览器抓包里本来就不会有）", read: "只读", outside: "不经过浏览器抓包", unstated: "—",
} as const;
type Source = keyof typeof SOURCES;
export interface ItemSummary {
  id: string;
  topics: readonly string[];
  state: ItemState;
  source: Source;
  windows: string[];
  reviewable: string[];
  gaps: Partial<Record<Gap, number>>;
  readings: { sessions: number; complete: number };
}
export interface HarIndex {
  format: 1;
  end: StreamEnd;
  counts: IndexCounts;
  families: Record<string, FamilyCounts>;
  windows: WindowSummary[];
  windowsLeftOut: number;
  /** Records without a write. Kept apart: complete readings are not a change and not a restoration. */
  readOnly: ReadOnlySummary[];
  readOnlyLeftOut: number;
  support: ReadOnlySummary[];
  sessions: SessionCounts[];
  nameChecks: NameCheck[];
  items: ItemSummary[];
}

/** One line of a checklist: the topics it is about and who carries it out. */
export interface PlanLine { topics: readonly string[]; source: Source }
/** The checklist belongs to the person who tests, so it comes from the local notes file. Without one, every topic stands for itself. */
export type Plan = ReadonlyMap<string, PlanLine>;
const TOPICS = [...new Set(FAMILIES.flatMap(f => f.topics))];
const OWN_NAMES: Plan = new Map(TOPICS.map(topic => [topic, { topics: [topic], source: "unstated" }]));
/** Nothing is changed for these: a reading is the whole record. */
const READ_TOPICS = ["upnp-map", "router-log"];

type Feed = (stream: HarStream) => void;

export function buildIndex(feed: Feed, limits: Partial<StreamLimits> = {}, plan: Plan = OWN_NAMES): HarIndex {
  const indexer = new HarIndexer(topics => [...plan].filter(([, line]) => line.topics.some(t => topics.includes(t))).map(([id]) => id));
  const stream = new HarStream(record => indexer.add(record), wantsBody, limits);
  feed(stream);
  const end = stream.finish();
  indexer.finish(end === "complete");
  const readOnly = indexer.readOnly;
  const items = [...plan].map(([id, { topics, source }]): ItemSummary => {
    const readOnlyTopic = topics.length > 0 && topics.every(t => READ_TOPICS.includes(t));
    const windows = indexer.windows.filter(w => w.items.includes(id));
    const reviewable = windows.filter(w => w.ready).map(w => w.id);
    const gaps: Partial<Record<Gap, number>> = {};
    for (const { gap } of windows) if (gap) gaps[gap] = (gaps[gap] ?? 0) + 1;
    const own = readOnly.filter(r => r.items.includes(id));
    const readings = { sessions: own.length, complete: own.filter(r => r.readings.complete).length };
    let seen = false;
    let steady = false;
    for (const family of FAMILIES.filter(f => f.topics.some(t => topics.includes(t)))) {
      const tally = indexer.families.get(family.id);
      steady ||= !!tally?.steadyReadOnlyWindows;
      seen ||= !!tally?.reads;
    }
    // The extra binding after a move restores an address. It cannot stand in for the move itself
    const state: ItemState = windows.some(w => w.ready && !w.auxiliary) ? "reviewable"
      : windows.some(w => w.gap === "no-single-check") || (readOnlyTopic && (steady || (topics.includes("router-log") && seen))) ? "recorded"
      : windows.length || (readOnlyTopic && seen) ? "insufficient" : "missing";
    return { id, topics, state, source, windows: windows.map(w => w.id), reviewable, gaps, readings };
  });
  return { format: 1, end, counts: indexer.counts, families: Object.fromEntries(indexer.families), windows: indexer.windows,
    windowsLeftOut: indexer.windowsCut, readOnly, readOnlyLeftOut: indexer.readOnlyCut,
    support: indexer.support, sessions: indexer.sessions.sort((a, b) => a.session - b.session), nameChecks: indexer.nameChecks, items };
}

const WHOLE_FILE_GAPS = new Set<Gap>(["incomplete-file", "damaged-record", "other-setting-written", "too-many-records", "extra-write", "crosses-login"]);
const MAX_WINDOW_TEXT = 64 * 1024 * 1024;

type WindowReview = { window: string } & (Explained | { unconfirmed: Gap | "no-such-window" | "not-this-item"; reminders?: Reminder[]; readings?: Readings });

/** The second pass keeps only this window's own records. What the whole file shows about it comes along as reminders. */
export function reviewWindow(index: HarIndex, id: string, feed: Feed, item?: string, explain = false): WindowReview {
  const readings = index.readOnly.find(r => r.id === id);
  if (readings && !(item && !readings.items.includes(item))) return { window: id, unconfirmed: "reads-only", readings: readings.readings };
  const window = index.windows.find(w => w.id === id);
  if (!window) return readings ? { window: id, unconfirmed: "not-this-item" } : { window: /^[WR]\d{3}$/.test(id) ? id : "", unconfirmed: "no-such-window" };
  if (item && !window.items.includes(item)) return { window: id, unconfirmed: "not-this-item" };
  const family = FAMILIES.find(f => f.id === window.family);
  const reminders = window.reminders.length ? { reminders: window.reminders } : {};
  // What only the whole file shows (a damaged record, a second setting, a login) is not visible to the single check
  if (!family || !window.check || (window.gap && WHOLE_FILE_GAPS.has(window.gap)) || window.networkMode === "different") {
    return { window: id, unconfirmed: window.gap ?? "no-single-check", ...reminders };
  }
  // The 5G side of a 4G mask is only in the readings of the locks
  const beside = family.id === "net-mode" ? LOCK_FREQ : "";
  const entries: unknown[] = [];
  let held = 0;
  const keep = (record: HarRecord): void => {
    if (record.seq < window.first || record.seq > window.last || (record.path !== family.read && record.path !== family.write && (record.path !== beside || record.method !== "GET"))) return;
    held += record.text.length;
    if (held > MAX_WINDOW_TEXT) return;
    entries.push({ request: { method: record.method, url: record.origin + record.path },
      response: { status: record.status, content: record.body === "ok" ? { text: record.text } : {} } });
  };
  const stream = new HarStream(keep, path => path === family.read || path === family.write || path === beside);
  feed(stream);
  if (stream.finish() !== index.end || held > MAX_WINDOW_TEXT) return { window: id, unconfirmed: "too-many-records" };
  const har = { log: { entries } };
  if (!explain) return { window: id, ...diagnoseSecurityCapture(window.check, har), ...reminders };
  return { window: id, ...explainSecurityCapture(window.check, har),
    ...(window.otherWritesInside ? { otherWrites: window.otherWritesInside } : {}), ...reminders };
}

const STATES: Record<ItemState, string> = { recorded: "有记录", missing: "缺记录", reviewable: "可做单项核对", insufficient: "资料不足" };
const reminderText = (w: WindowSummary): string[] => w.reminders.map(r => {
  const moved = "（" + w.networkModeFields.join("、") + "）";
  switch (r) {
    case "other-settings-written-in-window":
      return "窗口内另有别的设置被写入：" + w.otherSettings.join("、") + "，共 " + w.otherWritesInside + " 次，其中改动期间 " + w.otherWritesDuringChange + " 次";
    case "unknown-writes-in-window": return "窗口内有不认识的写入 " + w.unknownWritesInside + " 次";
    case "network-mode-not-read": return "没读到锁定前后的网络制式和频段掩码";
    case "network-mode-varied-between-writes": return "第一次和最后一次写入之间，网络制式接口里有字段和写入前不同" + moved + "。首尾一致不等于中间没变，原因未确认";
    case "network-mode-varied-in-session": return "同一会话里，网络制式接口有字段变过" + moved + "，但没在这个窗口的两次写入之间读到变化。是否和锁定有关未确认";
  }
});
/** General rules of reading a capture. What one test showed or the owner decided belongs in the local notes file. */
const RULES: Partial<Record<string, string>> = {
  nickname: "没有恢复动作时只看改名后的回读，不算恢复通过。",
  "binding-new": "恢复原地址用的辅助绑定单独成窗口，标「辅助」，不和这一项本身合并。",
  "firewall-wired": "多轮分开列，不合并。窗口只说明名单的变化，不说明设备有没有断网。",
};

const PHASES = { agree: "有", conflict: "不一致", unreadable: "读不懂", none: "无" } as const;
const VARIATIONS: Record<Variation, string> = {
  unreadable: "有读不懂的应答", spacing: "空白", "field-order": "字段的先后", "row-order": "行的先后", "field-and-row-order": "字段和行的先后",
  "fields-added-or-removed": "字段或行有增减", "values-changed": "字段的内容变了", "not-a-table": "不是能比较的表",
};
const variationText = (r: ReadOnlySummary): string => (r.variation.map(v => VARIATIONS[v]).join("、") || "—") +
  (r.variedFields.length ? "（" + r.variedFields.join("、") + "）" : "");
const DIFFERENCES: Record<TextDifference, string> = {
  spacing: "空白", "letter-case": "大小写", "field-order": "同一行里字段的先后", "row-order": "行的先后", "field-and-row-order": "字段和行的先后都不同", other: "其他",
};

function warnings(windows: readonly WindowSummary[]): string[] {
  const lines = windows.flatMap(w => reminderText(w).map(text => "- **" + w.id + "**：" + text + "。"));
  return lines.length ? ["**提醒，先看这里再用「可做」**", "", ...lines, ""] : [];
}

function readOnlyTable(rows: readonly ReadOnlySummary[]): string[] {
  if (!rows.length) return ["没有只含读数的记录。"];
  return ["下面的记录里没有写入，只能说明当时读到了什么，不算变更，也不算恢复。", "", "|记录|设置|会话|序号|读数（可读）|前后一致|不一致的原因|缺的配套读数|是否完整|期间别的写入|", "|---|---|---|---|---|---|---|---|---|---|",
    ...rows.map(r => "|" + [r.id, r.family, r.session, r.first + "–" + r.last, r.readings.count + "（" + r.readings.readable + "）",
      r.readings.consistent === null ? "只有一次，无法比" : r.readings.consistent ? "是" : "否", variationText(r), r.readings.missing.join("、") || "—",
      r.readings.complete ? "读数完整" : "读数不完整", r.otherWritesInside].join("|") + "|")];
}

function windowTable(windows: readonly WindowSummary[]): string[] {
  if (!windows.length) return ["没有含写入的窗口。"];
  return ["|窗口|设置|编号|会话|轮次|序号|写入（受理）|读取|改前 / 改后 / 恢复后读数|读数次序（按原文 / 按含义）|窗口内其他写入（整段 / 改动期间 / 未知接口）|单项核对|未确认类别|",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...windows.map(w => "|" + [w.id, w.family, w.items.join("、") + (w.itemBasis === "candidates" ? "（分不清）" : "") + (w.auxiliary ? "（辅助）" : ""),
      w.session, w.round, w.first + "–" + w.last, w.writes + "（" + w.acceptedWrites + "）", w.reads,
      w.phases.map(p => PHASES[p]).join(" / "), w.pattern + " / " + (w.meaning || "—"),
      w.otherWritesInside + (w.otherSettings.length ? "（" + w.otherSettings.join("、") + "）" : "") + " / " + w.otherWritesDuringChange + " / " + w.unknownWritesInside, (w.ready ? "可做" : "不可做") + (w.reminders.length ? "，**有提醒**" : ""), (w.gap ?? "—") + (w.textDifferences.length ? "（含义相同、原文不同：" + w.textDifferences.map(d => DIFFERENCES[d]).join("、") + "）" : "")].join("|") + "|")];
}

function itemTable(index: HarIndex, items: readonly ItemSummary[]): string[] {
  return ["|编号|结论|来源|含写入的窗口|可核对的窗口|未确认类别|只有读数的记录（读数完整）|", "|---|---|---|---|---|---|---|",
    ...items.map(i => "|" + [i.id, STATES[i.state], SOURCES[i.source], i.windows.length, i.reviewable.map(id => id + (index.windows.find(w => w.id === id)?.auxiliary ? "（辅助）" : "")).join("、") || "—",
      Object.entries(i.gaps).map(([gap, count]) => gap + "×" + count).join("、") || "—", i.readings.sessions + "（" + i.readings.complete + "）"].join("|") + "|")];
}

const READ_ONLY_NOTE = "「只有读数的记录」不是该项的证据，只说明那一段里读过这个接口。它没有写入，也没有跨会话比较，不能说明做过这项操作或名单已经恢复。";

/** Items that use one address share its readings. Without this line, one set of readings looks like several. */
function sharedNotes(index: HarIndex, items: readonly ItemSummary[]): string[] {
  const notes: string[] = [];
  const about = (item: ItemSummary, topics: readonly string[]) => item.topics.some(t => topics.includes(t));
  for (const { id, topics } of FAMILIES) {
    const users = index.items.filter(i => about(i, topics));
    if (users.length > 1 && items.some(i => about(i, topics) && i.readings.sessions)) {
      notes.push("", users.map(i => i.id).join("、") + " 共用 " + id + " 的同一批读数，不是各有一份，也分不出属于哪一项。");
    }
  }
  for (const item of items.filter(i => i.readings.sessions)) {
    if (about(item, ["nickname"])) notes.push("", "设备列表的「一致」只比设备标识和名称，不能说明设备是否在线、接在哪个节点。");
    if (about(item, ["upnp-map"])) notes.push("", item.id + " 的「一致」只表示应答能解析、原文相同。没有用映射解析器核对格式，不能说明有没有映射。");
  }
  return notes;
}

const sharedReadings = (windows: readonly WindowSummary[]): string[] => windows.flatMap(w => w.sharedReadings
  ? ["- " + w.id + " 改前的前 " + w.sharedReadings.readings + " 次读数，就是 " + w.sharedReadings.window + " 恢复后的读数。这是同一批读数，不是两份。"] : []);

const countList = (counts: Record<string, number>) => Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)).map(([key, n]) => key + " " + n).join("、") || "—";
const place = (session: number) => session ? String(session) : "会话段之外";

function supportSection(index: HarIndex, families: readonly string[]): string[] {
  const rows = index.support.filter(r => families.includes(r.family) && r.readings.consistent !== true);
  const all = index.support.filter(r => families.includes(r.family));
  if (!all.length) return [];
  return ["## 配套读数", "", "共 " + all.length + " 段，" + (all.length - rows.length) + " 段前后一致。" +
    (families.includes("dhcp-pool") ? "不能用这份抓包证明地址池和租期已经恢复。" : "不能用这些读数证明开关已经恢复。"), "", ...(rows.length ? readOnlyTable(rows).slice(2) : []), ""];
}

function topologySection(index: HarIndex): string[] {
  const rows = index.sessions.filter(s => s.topologyReads);
  const reads = rows.reduce((sum, s) => sum + s.topologyReads, 0);
  if (!reads) return ["## 拓扑读取", "", "原厂页面没有读过认识的拓扑接口。", ""];
  return ["## 拓扑读取", "", "原厂页面读过拓扑，共 " + reads + " 次。只看了层级，没有对应到哪台设备，不能说明测试设备接在哪个节点。", "",
    "|会话|读取（可读）|有下级节点|同一会话里层级是否相同|", "|---|---|---|---|",
    ...rows.map(s => "|" + [place(s.session), s.topologyReads + "（" + s.topologyReadable + "）", s.topologyHasChildren === null ? "不明" : s.topologyHasChildren ? "是" : "否",
      s.topologyShape === null ? "不足两次" : s.topologyShape === "same" ? "相同" : "不同"].join("|") + "|"), ""];
}

function nameSection(index: HarIndex): string[] {
  if (!index.nameChecks.length) return [];
  const word = (value: "same" | "different" | null) => value === null ? "—" : value === "same" ? "相同" : "不同";
  return ["## 各会话的设备名称", "", "和上一个读过设备列表的会话相比。名称只比两边都有的设备。", "", "|会话|设备是否相同|名称是否相同|", "|---|---|---|",
    ...index.nameChecks.map(c => "|" + [c.session, word(c.devices), word(c.names)].join("|") + "|"), ""];
}

/** Sentences a reviewer adds about one capture. They are printed as such, never as a finding of the index. */
export interface ReviewerNotes { summary?: string; items?: Record<string, string>; plan?: Plan; groups?: ReadonlyArray<readonly [string, readonly string[]]> }
const reviewerLines = (notes: ReviewerNotes, ids: readonly string[]): string[] => {
  const lines = ids.flatMap(id => notes.items && Object.hasOwn(notes.items, id) ? ["- " + id + "：" + notes.items[id]] : []);
  return lines.length ? ["**核对员补充（来自现场记录或由次序推断，不是索引的结论）**", "", ...lines, ""] : [];
};

const LEGEND = "读数次序：W 是一次写入，字母是一次读数。A 是第一次读到的内容，读到一样的内容就用同一个字母，? 是没读到。";

const command = (notes: ReviewerNotes): string => 'node --experimental-strip-types scripts/har-index.ts review --file "$LOCAL_HAR" --name "$HAR_NAME" --bytes "$HAR_BYTES"' + (notes.plan ? ' --notes "$HAR_NOTES"' : "");

export function renderSummary(index: HarIndex, notes: ReviewerNotes = {}): string {
  const c = index.counts;
  const list = countList;
  return ["# 抓包结构索引", "", ...(notes.summary ? ["**" + notes.summary + "**", ""] : []),
    "只有编号、序号、数量和固定类别。窗口能不能交给单项核对由结构决定，不等于通过，单项验收由现场执行者运行。", "",
    "- 文件读取：" + index.end, "- 记录：" + c.records + "，其中认识的接口 " + c.knownRecords + "，其他来源 " + c.otherOriginRecords + "，读不出的 " + c.damaged,
    "- 方法：" + list(c.methods), "- 状态：" + list(c.statuses),
    "- 不认识的接口：读 " + c.unknownReads + "（" + list(c.unknownReadsByModule) + "），写 " + c.unknownWrites + "（" + list(c.unknownWritesByModule) + "）",
    "- 拓扑读取：" + index.sessions.reduce((sum, s) => sum + s.topologyReads, 0) + "，单独计数，不在上面两类里",
    "- 登录请求 " + c.signIns + "，注销 " + c.signOuts + "，登录状态检查：" + list(c.stateChecks),
    "- 会话段 " + c.sessions + "，来源变化 " + c.originChanges, "- 含写入的窗口 " + index.windows.length + "，超出上限未列 " + index.windowsLeftOut, "",
    "## 逐项", "", ...itemTable(index, index.items), "", READ_ONLY_NOTE, "", "## 含写入的窗口", "", ...warnings(index.windows), LEGEND, "", ...windowTable(index.windows), "", "## 只有读数的记录", "",
    "共 " + index.readOnly.length + " 段，读数完整的 " + index.readOnly.filter(r => r.readings.complete).length + " 段。明细见各组摘要。不算变更，也不算恢复。", "",
    ...reviewerLines(notes, index.items.map(i => i.id)), "## 不认识的接口，按会话和模块", "", "「会话段之外」也包括登录以后、第一次读到认识的接口之前的那几次。模块名来自固定清单，清单外的只记 other-api 或 outside-api。", "", "|会话|读|写|", "|---|---|---|",
    ...index.sessions.map(s => "|" + [place(s.session), list(s.unknownReads), list(s.unknownWrites)].join("|") + "|"), ""].join("\n");
}

export function renderGroup(index: HarIndex, ids: readonly string[], notes: ReviewerNotes = {}): string {
  const items = index.items.filter(i => ids.includes(i.id));
  const about = (...topics: string[]) => items.some(i => i.topics.some(t => topics.includes(t)));
  const windows = index.windows.filter(w => w.items.some(id => ids.includes(id)));
  const steps = windows.map(w => "- " + w.id + "：" + w.steps.map(s => ({ read: "读", write: "写", other: "其他" })[s.kind] + "(" + s.outcome + ")×" + s.count).join(" → ") + (w.stepsCut ? " → 其余未列" : ""));
  const ready = windows.filter(w => w.ready || w.gap === "missing-restoration");
  return ["# " + ids.join("、") + " 的结构摘要", "", "文件读取：" + index.end + "。没有任何实值。「可做」只说明结构完整，不等于通过。", "",
    ...itemTable(index, items), "", READ_ONLY_NOTE, ...sharedNotes(index, items), "", ...items.flatMap(i => i.topics.flatMap(t => RULES[t] ? ["- " + i.id + "：" + RULES[t]] : [])), "", ...reviewerLines(notes, ids), "## 窗口", "", ...warnings(windows), LEGEND, "", ...windowTable(windows), "", ...sharedReadings(windows), "",
    ...(about("binding-current", "binding-new") ? supportSection(index, ["dhcp-pool"]) : []), ...(about("firewall-wired", "firewall-wireless", "ip-rules") ? supportSection(index, ["firewall-switch"]) : []),
    ...(about("nickname") ? nameSection(index) : []), ...(about("wifi-list") ? topologySection(index) : []),
    "## 只有读数的记录", "", ...readOnlyTable(index.readOnly.filter(r => r.items.some(id => ids.includes(id)))), "",
    ...(steps.length ? ["## 记录顺序", "", ...steps, ""] : []),
    ...(ready.length ? ["## 单项核对命令（由现场执行者运行）", "", "```sh", ...ready.map(w => command(notes) + " --window " + w.id + (w.items.length === 1 ? " --item " + w.items[0] : "")), "```", ""] : [])].join("\n");
}

class Refused extends Error {}

/** The one named file, unchanged from start to end. Errors never say which file or what was in it. */
function openCapture(file: string, name: string, bytes: number): { feed: Feed; close: () => void } {
  if (!file || basename(file) !== name) throw new Refused("wrong-file");
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { throw new Refused("cannot-open"); }
  const start = fstatSync(fd);
  if (!start.isFile() || start.size !== bytes) { closeSync(fd); throw new Refused("wrong-size"); }
  return {
    close: () => closeSync(fd),
    feed: stream => {
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      let at = 0;
      for (let n = readSync(fd, chunk, 0, chunk.length, at); n > 0; n = readSync(fd, chunk, 0, chunk.length, at)) {
        at += n;
        if (!stream.push(chunk.subarray(0, n))) break;
      }
      const now = fstatSync(fd);
      if (now.size !== start.size || now.mtimeMs !== start.mtimeMs) throw new Refused("file-changed");
    },
  };
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/;
/** An address of a device or a page, or a number long enough to be a phone, a serial or a time. A false alarm only costs another wording. */
const PRIVATE_LOOK = [
  /(?:[0-9a-f]{2}[:.-]){5}[0-9a-f]{2}/i, /(?:[0-9a-f]{4}\.){2}[0-9a-f]{4}/i, /[0-9a-f]{12}/i, /\d{1,3}(?:\.\d{1,3}){3}/,
  /(?:[0-9a-f]{0,4}:){2}[0-9a-f]{0,4}/i, /:\/\/|www\.|[a-z0-9-]\.[a-z]{2,}/i, /\d(?:[\s().-]{0,2}\d){6}/,
];
const plainNote = (x: unknown): x is string => typeof x === "string" && x.length <= 400 && !/[\n\r|]/.test(x) &&
  !PRIVATE_LOOK.some(look => look.test(x.normalize("NFKC")));

/** All or nothing: a sentence that is refused must not vanish from the page unnoticed. */
export function parseNotes(json: string): ReviewerNotes {
  const refuse = (): never => { throw new Refused("bad-notes"); };
  const record = (x: unknown): Array<[string, unknown]> => x && typeof x === "object" && !Array.isArray(x) ? Object.entries(x) : refuse();
  const names = (x: unknown): string[] => Array.isArray(x) && x.every((n): n is string => typeof n === "string") ? x : refuse();
  const name = (x: string): string => NAME.test(x) && !/\d{7}/.test(x) ? x : refuse();
  let value: unknown;
  try { value = JSON.parse(json); } catch { return refuse(); }
  const notes: ReviewerNotes = {};
  for (const [key, part] of record(value)) {
    if (key === "summary") notes.summary = plainNote(part) ? part : refuse();
    else if (key === "items") notes.items = Object.fromEntries(record(part).map(([id, text]) => [name(id), plainNote(text) ? text : refuse()]));
    else if (key === "plan") {
      const lines = record(part).map(([id, raw]): [string, PlanLine] => {
        const line = new Map(record(raw));
        const topics = names(line.get("topics"));
        const source = line.get("source") ?? "unstated";
        if (topics.some(t => !TOPICS.includes(t)) || typeof source !== "string" || !Object.hasOwn(SOURCES, source)) return refuse();
        return [name(id), { topics, source: source as Source }];
      });
      // An object lists "10" before "01"
      notes.plan = new Map(lines.sort(([a], [b]) => a < b ? -1 : 1));
    } else if (key === "groups") notes.groups = record(part).map(([title, ids]) => [name(title), names(ids).map(name)] as const);
    else refuse();
  }
  const known = notes.plan ?? OWN_NAMES;
  if ([...Object.keys(notes.items ?? {}), ...(notes.groups ?? []).flatMap(([, ids]) => ids)].some(id => !known.has(id))) refuse();
  return notes;
}

function readNotes(file: string | undefined): ReviewerNotes {
  if (file === undefined) return {};
  let json: string;
  try { json = readFileSync(file, "utf8"); } catch { throw new Refused("bad-notes"); }
  return parseNotes(json);
}

function main(args: string[]): void {
  const command = args[0] ?? "";
  const options = new Map<string, string>();
  const explain = args.at(-1) === "--explain";
  if (explain) args = args.slice(0, -1);
  for (let i = 1; i < args.length; i += 2) {
    const name = args[i] ?? "";
    const value = args[i + 1];
    if (!["--file", "--name", "--bytes", "--out", "--item", "--window", "--notes", "--prefix"].includes(name) || value === undefined || options.has(name)) throw new Refused("usage");
    options.set(name, value);
  }
  const item = options.get("--item");
  const prefix = options.get("--prefix") ?? "capture";
  if (!["index", "list", "review"].includes(command) || (command === "index") !== options.has("--out") ||
      (command === "review") !== options.has("--window") || (explain && command !== "review") || (options.has("--prefix") && command !== "index") || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(prefix)) throw new Refused("usage");
  const notes = readNotes(options.get("--notes"));
  const capture = openCapture(options.get("--file") ?? "", options.get("--name") ?? "", Number(options.get("--bytes")));
  try {
    const started = Date.now();
    const index = buildIndex(capture.feed, {}, notes.plan);
    // A number means nothing without the checklist it comes from
    if (item !== undefined && !index.items.some(i => i.id === item)) {
      console.log(JSON.stringify({ unconfirmed: "unknown-item" }));
      process.exitCode = 1;
      return;
    }
    if (command === "review") {
      const result = reviewWindow(index, options.get("--window") ?? "", capture.feed, item, explain);
      console.log(JSON.stringify(result));
      if ("unconfirmed" in result || !("changed" in result) || !("restored" in result) || !result.changed || !result.restored) process.exitCode = 1;
      return;
    }
    if (command === "list") {
      const windows = index.windows.filter(w => !item || w.items.includes(item));
      console.log([...itemTable(index, index.items.filter(i => !item || i.id === item)), "", ...warnings(windows), ...windowTable(windows), "",
        ...readOnlyTable(index.readOnly.filter(r => !item || r.items.includes(item)))].join("\n"));
      return;
    }
    const out = options.get("--out") ?? "";
    mkdirSync(join(out, "groups"), { recursive: true, mode: 0o700 });
    const save = (name: string, text: string) => writeFileSync(join(out, name), text, { mode: 0o600 });
    save(prefix + "-index.json", JSON.stringify(index, null, 1) + "\n");
    save(prefix + "-summary.md", renderSummary(index, notes));
    for (const [name, ids] of notes.groups ?? TOPICS.map(topic => [topic, [topic]] as const)) save(join("groups", name + ".md"), renderGroup(index, ids, notes));
    console.log(JSON.stringify({ end: index.end, records: index.counts.records, sessions: index.counts.sessions, windows: index.windows.length, ms: Date.now() - started }));
  } finally { capture.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (error) {
    // Only this file's own words. Any other message could quote the capture.
    console.error("Index not completed: " + (error instanceof Refused ? error.message : "internal-error"));
    process.exitCode = 1;
  }
}
