import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AtomicFileWriter, type StorageCipher, assertKnownDataFormat } from "./encrypted-file.ts";
import { CpeControlValidationError } from "./control-error.ts";
import type { GlobalTelemetrySnapshot } from "./cpe-domain.ts";
import { validReport } from "./year-validation.ts";
import type { TimeSeriesRingBuffer } from "./timeseries.ts";
import type { TimeSeriesCompression } from "./timeseries-store.ts";
import { type Steps, finish, inTurns } from "./turns.ts";
import { type YearReport, yearReportSteps } from "./year-report.ts";

export const YEAR_ARCHIVE_VERSION = 1;
const MAX_ENTRIES = 48;
const MAX_DOCUMENT = 32 * 1024 * 1024;
const MAX_REPORT = 3 * 1024 * 1024;
export interface ReportCalendar { currentYear: number; years: number[] }
export interface YearView { report: YearReport; calendar: ReportCalendar }
export interface ReportRef { id: string; year: number; generatedAtMs: number }
type StoredReport = ReportRef & ({ gzip: string } | { text: string });
export type ReportSource = { timeseries: TimeSeriesRingBuffer; getCachedTelemetry(): GlobalTelemetrySnapshot | null };
interface Document { version: number; entries: StoredReport[] }

function since(filePath: string): number | null {
  try {
    const start = fs.statSync(path.dirname(filePath)).birthtimeMs;
    return start > 0 ? Math.floor(start) : null;
  } catch { return null; }
}

const full = () => new CpeControlValidationError("The year report archive is full. Delete an old report before saving another.");
const damaged = () => new Error("Cannot read the year report archive. Check the encrypted file or restore a backup.");

function decode(entry: StoredReport, compression: TimeSeriesCompression | null): YearReport {
  try {
    const text = "text" in entry ? entry.text : compression?.decompress(entry.gzip, MAX_REPORT);
    if (!text || Buffer.byteLength(text) > MAX_REPORT) throw damaged();
    const data = JSON.parse(text) as YearReport;
    if (!validReport(data) || data.generatedAtMs !== entry.generatedAtMs || data.year !== entry.year) throw damaged();
    return data;
  } catch { throw damaged(); }
}

/**
 * Check exactly what a future daemon will have to open. Maintenance can validate a
 * backup without loading a live store or quarantining any files.
 */
export function verifyYearArchive(data: unknown, bytes: number, compression: TimeSeriesCompression | null, limit = MAX_ENTRIES): StoredReport[] {
  const document = data as Partial<Document> | null;
  if (bytes > MAX_DOCUMENT || document?.version !== YEAR_ARCHIVE_VERSION ||
    !Array.isArray(document.entries) || document.entries.length > limit) throw damaged();
  const ids = new Set<string>();
  for (const entry of document.entries) {
    if (!entry || typeof entry.id !== "string" || !/^[0-9a-f]{32}$/.test(entry.id) || ids.has(entry.id)) throw damaged();
    ids.add(entry.id);
    decode(entry, compression);
  }
  return document.entries;
}

/** Separate from rolling retention. Only a deliberate save, deletion or rekey writes this file.
 * Keep just the packed representations in memory. A reader always gets its own fresh result. */
export class YearArchive {
  readonly limit: number;
  readonly #file: string;
  readonly #writer: AtomicFileWriter;
  readonly #compression: TimeSeriesCompression | null;
  #cipher: StorageCipher;
  #entries: StoredReport[] = [];
  #saving: Promise<void> = Promise.resolve();
  #ready = false;
  #rotationPending = false;

  constructor(options: { filePath: string; cipher: StorageCipher; demo?: boolean; compression?: TimeSeriesCompression | null }) {
    this.#file = options.filePath;
    this.#cipher = options.cipher;
    this.#writer = new AtomicFileWriter(this.#file);
    this.#compression = options.compression ?? null;
    this.limit = options.demo ? 5 : MAX_ENTRIES;
  }

  load(): void {
    this.#ready = false;
    const bytes = fs.existsSync(this.#file) ? fs.statSync(this.#file).size : 0;
    if (bytes > MAX_DOCUMENT) throw damaged();
    const document = this.#cipher.readJsonFileOrQuarantine<Document>(this.#file);
    assertKnownDataFormat(this.#file, document?.version, YEAR_ARCHIVE_VERSION);
    this.#entries = document === null ? [] : verifyYearArchive(document, bytes, this.#compression, this.limit);
    this.#ready = true;
  }

  list(): ReportRef[] {
    return this.#entries.map(({ id, year, generatedAtMs }) => ({ id, year, generatedAtMs }));
  }

  get(id: string): YearReport | null {
    const entry = this.#entries.find(v => v.id === id);
    return entry ? decode(entry, this.#compression) : null;
  }

  #queue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#saving.then(() => {
      if (!this.#ready) throw damaged();
      return run();
    });
    this.#saving = next.then(() => undefined, () => undefined);
    return next;
  }

  async #publish(entries: StoredReport[]): Promise<void> {
    const body = this.#cipher.serializeJson({ version: YEAR_ARCHIVE_VERSION, entries } satisfies Document);
    if (Buffer.byteLength(body) > MAX_DOCUMENT) throw full();
    await this.#writer.write(() => body);
    this.#entries = entries;
    this.#rotationPending = false;
  }

  /** Read retained history on demand. A saved copy outlives the source rows but
   * never silently fills gaps in this view or re-enables a disabled category. */
  preview(source: ReportSource, year: number | "auto", now = Date.now()): YearView { return finish(this.#view(source, year, now)); }

  /** The same view, letting polls and other requests in while old minutes are read from disk. The daemon uses this one. */
  async read(source: ReportSource, year: number | "auto", now = Date.now()): Promise<YearView> {
    for (;;) {
      const { edits } = source.timeseries;
      const view = await inTurns(this.#view(source, year, now));
      // New history settings or a corrected clock in a pause would show in only part of the report: start again
      if (source.timeseries.edits === edits) return view;
    }
  }

  *#view(source: ReportSource, year: number | "auto", now: number): Steps<YearView> {
    const clock = new Date(now), currentYear = clock.getFullYear();
    const chosen = year === "auto" ? currentYear - Number(clock.getMonth() === 0) : year;
    if (!Number.isInteger(chosen) || chosen < 1970 || chosen > currentYear) {
      throw new CpeControlValidationError("Choose this year or an earlier calendar year.");
    }
    const { journal, policy } = source.timeseries;
    // Retention is evaluated today, even when the report stops on December 31.
    // Polls go on in the pauses below, and the report is of this moment.
    const { usageDay: days, usageHour: hours } = journal.recentCopied(now);
    const years = new Set([currentYear]);
    if (clock.getMonth() === 0) years.add(currentYear - 1);
    for (const { year: saved } of this.#entries) if (saved >= 1970 && saved <= currentYear) years.add(saved);
    for (const rows of [days, hours]) for (const row of rows) {
      const observed = Number(row.date.slice(0, 4));
      if (row.last <= now && observed >= 1970 && observed <= currentYear) years.add(observed);
    }
    for (const observed of source.timeseries.curveYears(now)) if (observed >= 1970 && observed <= currentYear) years.add(observed);
    if (chosen < currentYear - 1 && !years.has(chosen)) throw new CpeControlValidationError("No history for that year.");
    years.add(chosen);
    const through = chosen === currentYear ? now : new Date(chosen + 1, 0, 1).getTime() - 1;
    const report = yield* yearReportSteps({
      days, hours, current: chosen === currentYear ? source.getCachedTelemetry() : null,
      now: through, generatedAtMs: now, policy, since: since(this.#file), curve: source.timeseries,
    });
    if (!validReport(report)) throw damaged();
    return { report, calendar: { currentYear, years: [...years].sort((a, b) => b - a) } };
  }

  capture(source: ReportSource, at?: number, year?: number): Promise<ReportRef> {
    return this.#queue(async () => {
      if (this.#entries.length >= this.limit) throw full();
      const now = at ?? Date.now();
      const { report, calendar } = await this.read(source, year ?? new Date(now).getFullYear(), now);
      if (report.year < calendar.currentYear - 1 && !report.firstDay && !report.trend) {
        throw new CpeControlValidationError("No retained data to save for that year.");
      }
      const ref = { id: crypto.randomBytes(16).toString("hex"), year: report.year, generatedAtMs: now };
      const text = JSON.stringify(report);
      if (Buffer.byteLength(text) > MAX_REPORT) throw new CpeControlValidationError("This year report is too large to save.");
      const content = this.#compression ? { gzip: await this.#compression.compress(text) } : { text };
      await this.#publish([{ ...ref, ...content }, ...this.#entries]);
      return ref;
    });
  }

  delete(id: string): Promise<boolean> {
    return this.#queue(async () => {
      const entries = this.#entries.filter(r => r.id !== id);
      if (entries.length === this.#entries.length) return false;
      await this.#publish(entries);
      return true;
    });
  }

  rotateEncryptionKey(cipher: StorageCipher): Promise<void> {
    return this.#queue(async () => {
      this.#cipher = cipher;
      if (this.#entries.length || fs.existsSync(this.#file)) {
        this.#rotationPending = true;
        await this.#publish(this.#entries);
      }
    });
  }

  drain(): Promise<void> {
    // A failed edit never entered #entries. Retry only an outstanding key change,
    // serialized behind all edits so a newer snapshot cannot be overwritten.
    return this.#queue(async () => {
      if (this.#rotationPending) await this.#publish(this.#entries);
    });
  }
}
