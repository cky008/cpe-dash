import assert from "node:assert/strict";
import { type FengSuiCore, deviceReportOf } from "../../src/core.ts";
import type { AnswerRecord, DeviceReport } from "../../src/device-profile.ts";

/**
 * What the report's `answers` hold after the reads a test makes, and that they hold nothing else:
 * whatever the mock router answered is collected on its way out, so the leak check needs no list of
 * what a brand's mock serves (`assertNoLeak` takes one as well, for answers that are encrypted).
 */

/** One shape of a value, and a value's whole shape: its items, several of them where the answers differed. */
const ONE = String.raw`(?:empty|private|null|bool|mac|ipv4|ipv6|(?:int\(-?\d{1,2}\)|decimal\(-?\d{1,2}\.\d{1,2}\))(?:\+unit)?|(?:hex|0x|text|list)\(\d{1,5}\))`;
const LIST = String.raw`${ONE}(?:[,;]${ONE})*(?:[,;]…)?`;
const SHAPE = new RegExp(`^${LIST}(?:\\|${LIST}){0,2}$`);

/** Answers as they pass, on top of a mock router's `fetchImpl`. */
export function recordingFetch(fetchImpl: typeof fetch): { fetchImpl: typeof fetch; served: string[]; sent: string[] } {
  const served: string[] = [];
  const sent: string[] = [];
  return {
    served,
    sent,
    fetchImpl: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      sent.push(JSON.stringify([init?.method ?? "GET", url, [...new Headers(init?.headers)], typeof init?.body === "string" ? init.body : null]));
      const res = await fetchImpl(input, init);
      served.push(await res.clone().text());
      return res;
    },
  };
}

/** The text of every value in an answer, and its keys: from JSON at any depth (also JSON or AT text inside a value), from XML, else from its lines. */
function collect(answer: unknown, values: Set<string>, keys: Set<string>): void {
  if (typeof answer === "object" && answer !== null) {
    for (const [key, value] of Object.entries(answer)) {
      if (!Array.isArray(answer)) keys.add(key.toLowerCase());
      collect(value, values, keys);
    }
    return;
  }
  const text = String(answer);
  if (/^\s*[{[]/.test(text)) {
    try {
      collect(JSON.parse(text), values, keys);
      return;
    } catch {
      // Not JSON after all: read as text
    }
  }
  for (const tag of text.matchAll(/<\/?([\w.-]+)[^>]*>/g)) keys.add((tag[1] ?? "").toLowerCase());
  for (const prefix of text.matchAll(/^\s*([+^$%#!]\w+)(?: ERROR)?:/gm)) keys.add((prefix[1] ?? "").toLowerCase());
  // An AT command's last line, which the report shows as it is
  if (/^\s*ERROR\s*$/m.test(text)) keys.add("error");
  const plain = text.replace(/<[^>]*>/g, "\n").replace(/^\s*[+^$%#!]\w+(?: ERROR)?:/gm, "");
  values.add(plain.trim().toLowerCase());
  for (const part of plain.split(/[\s,;"'|=]+/)) values.add(part.toLowerCase());
}

/** No value of what the router answered, and none of `known`, is anywhere in `answers`. */
export function assertNoLeak(answers: ReadonlyArray<AnswerRecord>, served: ReadonlyArray<string>, known: ReadonlyArray<string> = []): void {
  assert.ok(answers.length > 0, "there is something to check");
  for (const { fields } of answers) for (const field of fields) {
    assert.match(field.shape, SHAPE);
    assert.deepEqual(Object.keys(field).sort(), ["count", "shape", "tag"]);
  }
  const values = new Set(known.map((value) => value.toLowerCase()));
  const keys = new Set<string>();
  for (const answer of served) collect(answer, values, keys);
  // The shapes are a closed grammar, checked above, so what is left to look through are the paths
  // (the names of the reads are the driver's constants, which each brand's test lists)
  const text = answers.flatMap(({ fields }) => fields.map((field) => field.tag)).join(" ").toLowerCase();
  const words = new Set(text.split(/[^\w+-]+/));
  // A number may also stand inside a key (`cell_211`)
  const numbers = new Set(text.split(/\D+/));
  for (const value of values) {
    if (value.length < 3 || keys.has(value)) continue;
    const leaked = /^\d+$/.test(value) ? numbers.has(value) : /^[\w+-]+$/.test(value) ? words.has(value) : text.includes(value);
    assert.ok(!leaked, `the answer's "${value}" is in the report`);
  }
}

/** The report's part, by the name of the read: `tag shape` per field, in the answer's order. */
export function fieldsOf(answers: ReadonlyArray<AnswerRecord>): Record<string, string[]> {
  return Object.fromEntries(answers.map(({ request, fields }) => [request, fields.map((field) => `${field.tag} ${field.shape}`)]));
}

/** The report as it is handed out, read back from its JSON. */
export function reportOf(core: FengSuiCore): DeviceReport {
  return JSON.parse(JSON.stringify(deviceReportOf(core))) as DeviceReport;
}

export interface AnsweringDaemon {
  core: FengSuiCore;
  cleanup(): Promise<void>;
}

/**
 * The reads FengSui makes of any router; a part the router has none of is not this test's concern. The
 * locks are read around a lock write only, on every brand but Huawei: releasing them reads them twice.
 */
export async function readEverything(core: FengSuiCore): Promise<void> {
  await core.monitor.identifyDevice();
  await core.monitor.refreshTelemetry({ ignoreCooldown: true });
  for (const read of [
    () => core.monitor.refreshSettings({ ignoreCooldown: true }),
    () => core.monitor.refreshCellular({ ignoreCooldown: true }),
    () => core.monitor.refreshNeighbors({ ignoreCooldown: true }),
    () => core.monitor.refreshTopology({ ignoreCooldown: true }),
    () => core.monitor.refreshAccessControl({ ignoreCooldown: true }),
    // Read like every other section, and in no report: no brand names it
    () => core.scheduler.read((session) => session.listSms({ mode: "full", recentCount: 20, expandThread: () => true, priority: "high" })),
    () => core.controls.unlockAllLocks(),
  ]) await (read() as Promise<unknown>).catch(() => null);
}

/**
 * A brand end to end: every read on a fresh mock router, once with recording and once with the
 * recorder doing nothing. The requests must be the same ones, and nothing the router answered may be
 * in the report. Resolves the report's `answers`.
 */
export async function answersOf(
  start: () => { fetchImpl: typeof fetch; daemon: (fetchImpl: typeof fetch) => AnsweringDaemon },
  opts: { known?: ReadonlyArray<string>; /** Takes out of a request what the brand makes at random. */ same?: (request: string) => string; work?: (core: FengSuiCore) => Promise<void> } = {}
): Promise<AnswerRecord[]> {
  const run = async (recording: boolean) => {
    const { fetchImpl, daemon } = start();
    const wire = recordingFetch(fetchImpl);
    const { core, cleanup } = daemon(wire.fetchImpl);
    try {
      if (!recording) core.answers.note = () => undefined;
      await readEverything(core);
      await opts.work?.(core);
      return { sent: wire.sent.map((request) => (opts.same ?? String)(request.replace(/\b\d{13}\b/g, "<ms>"))), served: wire.served, answers: reportOf(core).answers };
    } finally {
      await cleanup();
    }
  };
  const recorded = await run(true);
  const silent = await run(false);
  assert.deepEqual(silent.answers, []);
  assert.deepEqual(recorded.sent, silent.sent, "recording sends nothing and changes nothing that is sent");
  assertNoLeak(recorded.answers, recorded.served, opts.known);
  return recorded.answers;
}
