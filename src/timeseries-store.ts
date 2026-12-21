import crypto from "node:crypto";
import fs from "node:fs";
import { AtomicFileWriter, type StorageCipher, assertKnownDataFormat } from "./encrypted-file.ts";
import { HISTORY_SHARD, HISTORY_STEP, HISTORY_TIERS, historyLimits, historyStart, readHistoryPolicy, type HistoryPolicy, type HistoryTier } from "./history-retention.ts";
import { TimeSeriesRingBuffer, type HistoryBlock, type SerializedTimeSeriesSnapshot, type TimeSeriesSlotRecord } from "./timeseries.ts";

export const TIMESERIES_FORMAT = 2;
export const HISTORY_PART_VERSION = 1;
const MAX_PARTS = 640;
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
  tier: HistoryTier;
  start: number;
  bytes: number;
  plainBytes: number;
}

interface HistoryIndex {
  format: number;
  savedAtMs: number;
  policy: HistoryPolicy;
  parts: HistoryPart[];
}

interface PartFile {
  version: number;
  id: string;
  tier: HistoryTier;
  start: number;
  gzip?: string;
  rows?: TimeSeriesSlotRecord[];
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
    if (!p || !validId(p.id) || !HISTORY_TIERS.includes(p.tier) || !Number.isSafeInteger(p.start) || p.start % HISTORY_SHARD[p.tier] ||
        !Number.isSafeInteger(p.bytes) || p.bytes <= 0 || p.bytes > MAX_PART_BYTES ||
        !Number.isSafeInteger(p.plainBytes) || p.plainBytes <= 0 || p.plainBytes > MAX_PART_BYTES) throw invalid();
    const key = `${p.tier}/${p.start}`;
    if (keys.has(key) || ids.has(p.id)) throw invalid();
    keys.add(key);
    ids.add(p.id);
    bytes += p.bytes;
    plain += p.plainBytes;
  }
  if (bytes > limits.maxBytes || plain > limits.maxPlainBytes) throw invalid();
  return parts;
}

export function readHistoryPart(file: string, p: HistoryPart, cipher: StorageCipher, compression?: TimeSeriesCompression | null): TimeSeriesSlotRecord[] {
  if (!fs.existsSync(file) || fs.statSync(file).size !== p.bytes) throw invalid();
  let doc: PartFile | null;
  try {
    doc = cipher.readJsonFile<PartFile>(file);
  } catch {
    throw invalid();
  }
  assertKnownDataFormat(file, doc?.version, HISTORY_PART_VERSION);
  if (!doc || doc.version !== HISTORY_PART_VERSION || doc.id !== p.id || doc.start !== p.start || doc.tier !== p.tier) throw invalid();
  let rows: TimeSeriesSlotRecord[];
  try {
    const text = typeof doc.gzip === "string" ? compression?.decompress(doc.gzip, p.plainBytes) : JSON.stringify(doc.rows);
    if (!text || Buffer.byteLength(text) !== p.plainBytes) throw invalid();
    rows = JSON.parse(text) as TimeSeriesSlotRecord[];
  } catch {
    throw invalid();
  }
  const size = HISTORY_SHARD[p.tier];
  const step = HISTORY_STEP[p.tier];
  if (!Array.isArray(rows) || !rows.length || rows.length > size / step) throw invalid();
  let previous = -1;
  for (const r of rows) {
    if (!Number.isSafeInteger(r?.epochMs) || r.epochMs % step || r.epochMs <= previous || r.epochMs < p.start || r.epochMs >= p.start + size) throw invalid();
    previous = r.epochMs;
  }
  return rows;
}

export interface TimeSeriesStore {
  load(): SerializedTimeSeriesSnapshot | null;
  save(snapshot: () => SerializedTimeSeriesSnapshot): Promise<void>;
  restoreSeries?(ring: TimeSeriesRingBuffer, legacy: SerializedTimeSeriesSnapshot | null): void;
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
  #cache = new WeakMap<HistoryBlock, SavedBlock>();
  #blocked = false;

  constructor(opts: { filePath: string; cipher: StorageCipher; compression?: TimeSeriesCompression | null; demo?: boolean }) {
    this.filePath = opts.filePath;
    this.#cipher = opts.cipher;
    this.#compression = opts.compression ?? null;
    this.#demo = opts.demo ?? false;
    this.#writer = new AtomicFileWriter(opts.filePath);
  }

  rotateEncryptionKey(cipher: StorageCipher): void {
    this.#cipher = cipher;
    this.#cache = new WeakMap();
  }

  /** Format 1 and the original embedded snapshot have the same slots. The ring derives missing
   * parents on restore. No migration replaces an older file before a successful first flush. */
  load(): SerializedTimeSeriesSnapshot | null {
    this.#blocked = true;
    const doc = this.#cipher.readJsonFileOrQuarantine<LegacyFile & Partial<HistoryIndex>>(this.filePath);
    assertKnownDataFormat(this.filePath, doc?.format, TIMESERIES_FORMAT);
    let series: SerializedTimeSeriesSnapshot | null = null;
    this.#parts = [];
    this.#cache = new WeakMap();
    if (doc?.format === TIMESERIES_FORMAT) {
      this.#parts = historyParts(doc, this.#demo);
      const now = doc.savedAtMs!;
      const policy = readHistoryPolicy(doc.policy, this.#demo);
      series = { schemaVersion: 1, savedAtMs: now, lastClosedMinuteMs: 0, policy, fineSlots: [], coarseSlots: [], hourSlots: [], daySlots: [] };
      for (const p of this.#parts) {
        const rows = readHistoryPart(partPath(this.filePath, p.id), p, this.#cipher, this.#compression);
        const step = HISTORY_STEP[p.tier];
        const from = Math.floor(historyStart(p.tier, policy, now) / step) * step;
        for (const row of rows) if (row.epochMs >= from) series[slotKey[p.tier]]!.push(row);
      }
      for (const tier of HISTORY_TIERS) series[slotKey[tier]]!.sort((a, b) => a.epochMs - b.epochMs);
      series.lastClosedMinuteMs = series.coarseSlots.at(-1)?.epochMs ?? 0;
    } else if (typeof doc?.gzip === "string") {
      if (!this.#compression) return null;
      try {
        series = JSON.parse(this.#compression.decompress(doc.gzip, historyLimits(this.#demo).maxPlainBytes)) as SerializedTimeSeriesSnapshot;
      } catch {
        return null;
      }
    } else series = doc?.snapshot ?? null;
    this.#blocked = false;
    return series;
  }

  restoreSeries(ring: TimeSeriesRingBuffer, legacy: SerializedTimeSeriesSnapshot | null): void {
    const snapshot = this.load() ?? legacy;
    ring.restoreSnapshot(snapshot);
    if (!snapshot || !this.#parts.length) return;
    const blocks = new Map(ring.blocks(snapshot.savedAtMs).map(b => [`${b.tier}/${b.start}`, b]));
    for (const part of this.#parts) {
      const block = blocks.get(`${part.tier}/${part.start}`);
      if (block) this.#cache.set(block, { part, revision: block.revision });
    }
  }

  #queue(run: () => Promise<void>): Promise<void> {
    const next = this.#saving.then(run, run);
    this.#saving = next.catch(() => undefined);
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

  async #flush(ring: TimeSeriesRingBuffer, now: number): Promise<void> {
    if (this.#blocked) throw invalid();
    const cipher = this.#cipher;
    const cache = new WeakMap<HistoryBlock, SavedBlock>();
    const index: HistoryIndex = { format: TIMESERIES_FORMAT, savedAtMs: now, policy: ring.policy, parts: [] };
    const limits = historyLimits(this.#demo);
    let bytes = 0, plain = 0;
    // Freeze all dirty rows before any asynchronous work. A sample during gzip belongs to the next flush.
    const writes = [];
    for (const block of ring.blocks(now)) {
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
    const created: string[] = [];
    try {
      for (const { part, text } of writes) {
        const content = this.#compression ? { gzip: await this.#compression.compress(text) } : { rows: JSON.parse(text) as TimeSeriesSlotRecord[] };
        const data = cipher.serializeJson({ version: HISTORY_PART_VERSION, id: part.id, start: part.start, tier: part.tier, ...content });
        part.bytes = Buffer.byteLength(data);
        bytes += part.bytes;
        if (bytes > limits.maxBytes || part.bytes > MAX_PART_BYTES) throw invalid();
        const file = partPath(this.filePath, part.id);
        await new AtomicFileWriter(file).write(() => data);
        created.push(file);
        index.parts.push(part);
      }
      historyParts(index, this.#demo);
      const document = cipher.serializeJson(index);
      if (bytes + Buffer.byteLength(document) > limits.maxBytes) throw invalid();
      await this.#writer.write(() => document);
    } catch (error) {
      for (const file of created) fs.rmSync(file, { force: true });
      throw error;
    }
    const old = this.#parts;
    this.#parts = index.parts;
    for (const { block, revision, part } of writes) cache.set(block, { part, revision });
    if (this.#cipher === cipher) this.#cache = cache;
    const retained = new Set(index.parts.map(p => p.id));
    for (const p of old) if (!retained.has(p.id)) fs.rmSync(partPath(this.filePath, p.id), { force: true });
  }
}
