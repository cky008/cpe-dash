import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AtomicFileWriter, type StorageCipher, assertKnownDataFormat, quarantinedSince, reportStorageWriteFailure } from "./encrypted-file.ts";
import { validPeriod } from "./history-validation.ts";
import { JOURNAL_SHARD, JOURNAL_LIMIT, periodKey, type JournalBlock, type JournalTier, type HistoryDay } from "./history-period.ts";
import { HISTORY_SHARD, HISTORY_STEP, HISTORY_TIERS, historyLimits, historyStart, readHistoryPolicy, type HistoryPolicy, type HistoryCategory, type HistoryTier } from "./history-retention.ts";
import { TimeSeriesRingBuffer, validLegacySeries, validStoredSlot, type HistoryBlock, type SerializedTimeSeriesSnapshot, type TimeSeriesSlotRecord } from "./timeseries.ts";

export const TIMESERIES_FORMAT = 2;
export const HISTORY_PART_VERSION = 1;
// A history kept as long as the settings allow has about 840 parts (two days of hourly five-second parts,
// sixty days of six-hour minute parts, three years of weekly and ten years of monthly parts with their journals)
const MAX_PARTS = 1000;
const sizes = { ...HISTORY_SHARD, ...JOURNAL_SHARD };
type StoredBlock = HistoryBlock | JournalBlock;
type StoredTier = HistoryTier | JournalTier;
type StoredRow = TimeSeriesSlotRecord | HistoryDay;
const isJournal = (tier: StoredTier): tier is JournalTier => tier === "usageHour" || tier === "usageDay";
const blocksOf = (ring: TimeSeriesRingBuffer, now: number): StoredBlock[] => [...ring.blocks(now), ...ring.journal.blocks(now)];
const MAX_PART_BYTES = 8 * 1024 * 1024;
const invalid = () => new Error("Missing, damaged or oversized history data. Check the encrypted files with cpe-dash doctor.");

/** Optional in the live demo, where the file system exists in memory only. */
export interface TimeSeriesCompression {
  compress(text: string): Promise<string>;
  decompress(base64: string, limit?: number): string;
}

interface LegacyFile {
  format: number;
  gzip?: string;
  snapshot?: SerializedTimeSeriesSnapshot;
}

export interface HistoryPart {
  id: string;
  tier: StoredTier;
  start: number;
  bytes: number;
  plainBytes: number;
}

interface HistoryIndex {
  format: number;
  savedAtMs: number;
  policy: HistoryPolicy;
  parts: HistoryPart[];
  /** Local deletion work, published atomically with the replacement parts. */
  retired?: string[];
}

interface PartFile {
  version: number;
  id: string;
  tier: StoredTier;
  start: number;
  gzip?: string;
  rows?: StoredRow[];
}

interface SavedBlock {
  part: HistoryPart;
  revision: number;
}

const validId = (id: string) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
const slotKey = { fine: "fineSlots", minute: "coarseSlots", hour: "hourSlots", day: "daySlots" } as const;

export function partPath(index: string, id: string): string {
  if (!validId(id)) throw invalid();
  return `${index}.part-${id}`;
}

export function isHistoryPart(index: string, file: string): boolean {
  const prefix = `${index}.part-`;
  return file.startsWith(prefix) && validId(file.slice(prefix.length));
}

/** These names are evidence of an earlier history, never a substitute for its
 * encrypted index. Do not copy, decrypt or remove an unreferenced part. */
export function hasHistoryParts(index: string): boolean {
  const name = path.basename(index);
  try {
    return fs.readdirSync(path.dirname(index)).some(f => isHistoryPart(name, f));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The encrypted index, never a path from the backup, decides which immutable parts it owns. */
export function historyParts(data: unknown, demo = false): HistoryPart[] {
  const index = data as Partial<HistoryIndex> | null;
  if (index?.format !== TIMESERIES_FORMAT) return [];
  const parts = index.parts;
  if (!Array.isArray(parts) || parts.length > MAX_PARTS || !Number.isSafeInteger(index.savedAtMs) || index.savedAtMs! <= 0) throw invalid();
  readHistoryPolicy(index.policy, demo);
  const keys = new Set<string>();
  const ids = new Set<string>();
  const limits = historyLimits(demo);
  let bytes = 0, plain = 0;
  for (const p of parts) {
    if (!p || !validId(p.id) || !Object.hasOwn(sizes, p.tier) || !Number.isSafeInteger(p.start) || p.start % sizes[p.tier] ||
        !Number.isSafeInteger(p.bytes) || p.bytes <= 0 || p.bytes > MAX_PART_BYTES ||
        !Number.isSafeInteger(p.plainBytes) || p.plainBytes <= 0 || p.plainBytes > MAX_PART_BYTES) throw invalid();
    const key = `${p.tier}/${p.start}`;
    if (keys.has(key) || ids.has(p.id)) throw invalid();
    keys.add(key);
    ids.add(p.id);
    bytes += p.bytes;
    plain += p.plainBytes;
  }
  if (index.retired !== undefined) {
    if (!Array.isArray(index.retired) || index.retired.length > MAX_PARTS * 4) throw invalid();
    for (const id of index.retired) {
      if (!validId(id) || ids.has(id)) throw invalid();
      ids.add(id);
    }
  }
  if (bytes > limits.maxBytes || plain > limits.maxPlainBytes) throw invalid();
  return parts;
}

export function readHistoryPart(file: string, p: HistoryPart, cipher: StorageCipher, compression?: TimeSeriesCompression | null): StoredRow[] {
  if (!fs.existsSync(file) || fs.statSync(file).size !== p.bytes) throw invalid();
  let doc: PartFile | null;
  try {
    doc = cipher.readJsonFile<PartFile>(file);
  } catch {
    throw invalid();
  }
  assertKnownDataFormat(file, doc?.version, HISTORY_PART_VERSION);
  if (!doc || doc.version !== HISTORY_PART_VERSION || doc.id !== p.id || doc.start !== p.start || doc.tier !== p.tier) throw invalid();
  let rows: StoredRow[];
  try {
    const text = typeof doc.gzip === "string" ? compression?.decompress(doc.gzip, p.plainBytes) : JSON.stringify(doc.rows);
    if (!text || Buffer.byteLength(text) !== p.plainBytes) throw invalid();
    rows = JSON.parse(text) as StoredRow[];
  } catch {
    throw invalid();
  }
  return checkedRows(p, rows);
}

/** Check the same on-disk representation before publishing a new generation
 * and on restore. Invalid dirty rows must not replace the last usable index. */
function checkedRows(p: HistoryPart, rows: StoredRow[]): StoredRow[] {
  const size = sizes[p.tier];
  const step = isJournal(p.tier) ? 60_000 : HISTORY_STEP[p.tier];
  const count = isJournal(p.tier) ? JOURNAL_LIMIT[p.tier] : size / step;
  if (!Array.isArray(rows) || !rows.length || rows.length > count) throw invalid();
  let previous = -1;
  const labels = new Set<string>();
  for (const r of rows) {
    if (isJournal(p.tier)) {
      if (!r || typeof r !== "object" || !("date" in r) || !validPeriod(r, p.tier)) throw invalid();
      const key = periodKey(r.epochMs, r.date, r.hour, r.dayEpochMs);
      if (labels.has(key)) throw invalid();
      labels.add(key);
    } else if (!r || typeof r !== "object" || !("sampleCount" in r) || !validStoredSlot(r) || r.epochMs === previous) throw invalid();
    if (!Number.isSafeInteger(r?.epochMs) || r.epochMs % step || r.epochMs < previous || r.epochMs < p.start || r.epochMs >= p.start + size) throw invalid();
    previous = r.epochMs;
  }
  return rows;
}

export interface TimeSeriesStore {
  load(): SerializedTimeSeriesSnapshot | null;
  save(snapshot: () => SerializedTimeSeriesSnapshot): Promise<void>;
  restoreSeries?(ring: TimeSeriesRingBuffer, legacy: SerializedTimeSeriesSnapshot | null): void;
  changePolicy?(ring: TimeSeriesRingBuffer, policy: HistoryPolicy, forget: readonly HistoryCategory[], now?: number): Promise<void>;
  saveSeries?(ring: TimeSeriesRingBuffer, now?: number): Promise<void>;
}

/**
 * Each flush publishes a new encrypted index last. Parts are immutable: a failed flush cannot
 * leave the old index pointing to part of a newer generation. Revisions are process-local. Only
 * the store which restored a block can reuse its reference, and only while its key is unchanged.
 */
export class EncryptedTimeSeriesStore implements TimeSeriesStore {
  readonly filePath: string;
  #cipher: StorageCipher;
  readonly #compression: TimeSeriesCompression | null;
  readonly #writer: AtomicFileWriter;
  readonly #demo: boolean;
  #saving: Promise<void> = Promise.resolve();
  #parts: HistoryPart[] = [];
  #retired = new Set<string>();
  #cache = new WeakMap<StoredBlock, SavedBlock>();
  #blocked = false;

  constructor(opts: { filePath: string; cipher: StorageCipher; compression?: TimeSeriesCompression | null; demo?: boolean }) {
    this.filePath = opts.filePath;
    this.#cipher = opts.cipher;
    this.#compression = opts.compression ?? null;
    this.#demo = opts.demo ?? false;
    this.#writer = new AtomicFileWriter(opts.filePath, { ownerReportsFailures: true });
  }

  rotateEncryptionKey(cipher: StorageCipher): void {
    this.#cipher = cipher;
    this.#cache = new WeakMap();
  }

  /** Format 1 and the original embedded snapshot have the same slots. The ring derives missing
   * parents on restore. No migration replaces an older file before a successful first flush. */
  load(): SerializedTimeSeriesSnapshot | null {
    return this.#load();
  }

  #load(originals?: Map<HistoryPart, StoredRow[]>): SerializedTimeSeriesSnapshot | null {
    this.#blocked = true;
    const doc = this.#cipher.readJsonFileOrQuarantine<LegacyFile & Partial<HistoryIndex>>(this.filePath);
    // A restart must not hide a lost index (or its retention settings) by
    // publishing an empty replacement. A quarantined index already has its
    // own recovery path and keeps backup pruning blocked until resolved.
    if (doc === null && hasHistoryParts(this.filePath) && !quarantinedSince(this.filePath, 0).length) {
      throw new Error("Missing history index with parts still on disk. Keep the parts and restore a complete backup with cpe-dash restore.");
    }
    assertKnownDataFormat(this.filePath, doc?.format, TIMESERIES_FORMAT);
    let series: SerializedTimeSeriesSnapshot | null = null;
    this.#parts = [];
    this.#retired.clear();
    this.#cache = new WeakMap();
    if (doc?.format === TIMESERIES_FORMAT) {
      this.#parts = historyParts(doc, this.#demo);
      this.#retired = new Set(doc.retired);
      const now = doc.savedAtMs!;
      const policy = readHistoryPolicy(doc.policy, this.#demo);
      series = { schemaVersion: 1, savedAtMs: now, lastClosedMinuteMs: 0, policy, fineSlots: [], coarseSlots: [], hourSlots: [], daySlots: [], journal: { usageDay: [], usageHour: [] } };
      for (const p of this.#parts) {
        const rows = readHistoryPart(partPath(this.filePath, p.id), p, this.#cipher, this.#compression);
        if (isJournal(p.tier)) {
          originals?.set(p, rows);
          for (const row of rows) if ("date" in row) series.journal![p.tier].push(row);
          continue;
        }
        const step = HISTORY_STEP[p.tier];
        const from = Math.floor(historyStart(p.tier, policy, now) / step) * step;
        for (const row of rows) if ("sampleCount" in row && row.epochMs >= from) series[slotKey[p.tier]]!.push(row);
      }
      for (const tier of HISTORY_TIERS) series[slotKey[tier]]!.sort((a, b) => a.epochMs - b.epochMs);
      series.lastClosedMinuteMs = series.coarseSlots.at(-1)?.epochMs ?? 0;
    } else if (typeof doc?.gzip === "string") {
      if (!this.#compression) return null;
      try {
        series = JSON.parse(this.#compression.decompress(doc.gzip, historyLimits(this.#demo).maxPlainBytes)) as SerializedTimeSeriesSnapshot;
      } catch {
        throw invalid();
      }
    } else series = doc?.snapshot ?? null;
    if (doc !== null && doc.format !== TIMESERIES_FORMAT && (doc.format !== 1 || !validLegacySeries(series))) throw invalid();
    this.#blocked = false;
    return series;
  }

  restoreSeries(ring: TimeSeriesRingBuffer, legacy: SerializedTimeSeriesSnapshot | null): void {
    const originals = new Map<HistoryPart, StoredRow[]>();
    const saved = this.#load(originals);
    if (!saved && legacy != null) {
      const blocked = this.#blocked;
      this.#blocked = true;
      if (!validLegacySeries(legacy)) throw invalid();
      this.#blocked = blocked;
    }
    const snapshot = saved ?? legacy;
    // What this store parsed is nobody else's: it is given up row by row. The legacy series belongs to the state file
    const corrected = ring.restoreSnapshot(snapshot, saved !== null);
    if (corrected || !snapshot || !this.#parts.length) return;
    const blocks = new Map(blocksOf(ring, snapshot.savedAtMs).map(b => [`${b.tier}/${b.start}`, b]));
    for (const part of this.#parts) {
      const block = blocks.get(`${part.tier}/${part.start}`);
      if (!block) continue;
      // The numeric series always filters the edges when loading. Journal
      // rows can lose just the expired clients or cells on a time zone
      // change. Never mark the original file as the pruned revision.
      const rows = originals.get(part);
      if (rows && (block.rows.size !== rows.length || JSON.stringify([...block.rows.values()]) !== JSON.stringify(rows))) continue;
      this.#cache.set(block, { part, revision: block.revision });
    }
  }

  #queue(run: () => Promise<void>): Promise<void> {
    const next = this.#saving.then(run, run);
    // One notification per generation, including serialization, compression and limits.
    this.#saving = next.catch((err: unknown) => reportStorageWriteFailure(this.filePath, err));
    return next;
  }

  save(snapshot: () => SerializedTimeSeriesSnapshot): Promise<void> {
    return this.#queue(() => {
      const taken = snapshot();
      const ring = new TimeSeriesRingBuffer({ demo: this.#demo });
      ring.restoreSnapshot(taken);
      return this.#flush(ring, taken.savedAtMs);
    });
  }

  saveSeries(ring: TimeSeriesRingBuffer, now?: number): Promise<void> {
    return this.#queue(() => this.#flush(ring, now ?? Date.now()));
  }

  changePolicy(ring: TimeSeriesRingBuffer, policy: HistoryPolicy, forget: readonly HistoryCategory[], now?: number): Promise<void> {
    return this.#queue(async () => {
      const at = now ?? Date.now();
      const view = ring.project(policy, at, forget);
      await this.#flush(view, at, () => ring.configure(policy, at, forget));
    });
  }

  /** Only the ids owned by our local index or this process are eligible. No directory sweep. */
  #removeParts(ids: readonly string[]): void {
    let pending = false;
    for (const id of ids) {
      try {
        fs.rmSync(partPath(this.filePath, id), { force: true });
        this.#retired.delete(id);
      } catch {
        this.#retired.add(id);
        pending = true;
      }
    }
    if (pending) reportStorageWriteFailure(this.filePath, { code: "HISTORY_CLEANUP_PENDING" });
  }

  async #flush(ring: TimeSeriesRingBuffer, now: number, published?: () => void): Promise<void> {
    if (this.#blocked) throw invalid();
    this.#removeParts([...this.#retired]);
    const cipher = this.#cipher;
    const cache = new WeakMap<StoredBlock, SavedBlock>();
    const index: HistoryIndex = { format: TIMESERIES_FORMAT, savedAtMs: now, policy: ring.policy, parts: [] };
    const limits = historyLimits(this.#demo);
    let bytes = 0, plain = 0;
    // Freeze all dirty rows before any asynchronous work. A sample during gzip belongs to the next flush.
    const writes = [];
    for (const block of blocksOf(ring, now)) {
      const saved = this.#cache.get(block);
      const { revision, tier, start } = block;
      if (saved?.revision === revision) {
        cache.set(block, saved);
        index.parts.push(saved.part);
        plain += saved.part.plainBytes;
        bytes += saved.part.bytes;
      } else {
        const text = JSON.stringify([...block.rows.values()].sort((a, b) => a.epochMs - b.epochMs));
        const plainBytes = Buffer.byteLength(text);
        if (plainBytes > MAX_PART_BYTES) throw invalid();
        plain += plainBytes;
        const id = crypto.randomBytes(16).toString("hex");
        writes.push({ block, revision, text, part: { id, tier, start, plainBytes, bytes: 0 } });
      }
      if (plain > limits.maxPlainBytes) throw invalid();
    }
    const retained = new Set(index.parts.map(p => p.id));
    const replaced = this.#parts.filter(p => !retained.has(p.id)).map(p => p.id);
    // Keep an interrupted cleanup recoverable without trusting arbitrary filenames.
    if (replaced.length || this.#retired.size) index.retired = [...this.#retired, ...replaced];
    const created: string[] = [];
    try {
      for (const { part, text } of writes) {
        const rows = checkedRows(part, JSON.parse(text) as StoredRow[]);
        const content = this.#compression ? { gzip: await this.#compression.compress(text) } : { rows };
        const data = cipher.serializeJson({ version: HISTORY_PART_VERSION, id: part.id, start: part.start, tier: part.tier, ...content });
        part.bytes = Buffer.byteLength(data);
        bytes += part.bytes;
        if (bytes > limits.maxBytes || part.bytes > MAX_PART_BYTES) throw invalid();
        const file = partPath(this.filePath, part.id);
        await new AtomicFileWriter(file, { ownerReportsFailures: true }).write(() => data);
        created.push(part.id);
        index.parts.push(part);
      }
      historyParts(index, this.#demo);
      const document = cipher.serializeJson(index);
      if (bytes + Buffer.byteLength(document) > limits.maxBytes) throw invalid();
      await this.#writer.write(() => document);
    } catch (error) {
      this.#removeParts(created);
      throw error;
    }
    this.#parts = index.parts;
    for (const { block, revision, part } of writes) cache.set(block, { part, revision });
    if (this.#cipher === cipher) this.#cache = cache;
    published?.();
    // The policy has committed. A busy retired file must not reverse the result or skip the audit.
    this.#removeParts(replaced);
  }
}
