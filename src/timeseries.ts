import type { GlobalTelemetrySnapshot } from "./cpe-domain.ts";
import { validPeriod } from "./history-validation.ts";
import { HistoryJournal } from "./history-journal.ts";
import type { JournalSnapshot } from "./history-period.ts";
import { measuredTraffic } from "./traffic-measurements.ts";
import { type Steps, finish, inTurns, turn } from "./turns.ts";
import {
  HISTORY_SHARD, HISTORY_STEP, HISTORY_TIERS, DAY, HOUR, type HISTORY_WINDOWS,
  type HistoryCategory, type HistoryCounts, type HistoryRemoval, type HistoryPolicy, type HistoryTier,
  initialHistory, historyStart, readHistoryPolicy, staysInMemory,
} from "./history-retention.ts";

export type TimeSeriesPreset = typeof HISTORY_WINDOWS[number];

export interface TimeSeriesSampleInput {
  tsMs: number;
  downloadBps: number | null;
  uploadBps: number | null;
  lteRsrpDbm: number | null;
  lteSinrDb: number | null;
  nrRsrpDbm: number | null;
  nrSinrDb: number | null;
  temperatureCelsius: number | null;
}

export interface ChannelAccumulator {
  sum: number;
  count: number;
  min: number;
  max: number;
}

export interface TimeSeriesSlotRecord {
  epochMs: number;
  sampleCount: number;
  dl: ChannelAccumulator;
  ul: ChannelAccumulator;
  lteRsrp: ChannelAccumulator;
  lteSinr: ChannelAccumulator;
  nrRsrp: ChannelAccumulator;
  nrSinr: ChannelAccumulator;
  temp: ChannelAccumulator;
}

export interface TimeSeriesBucketPoint {
  tsMs: number;
  tsIso: string;
  sampleCount: number;
  dlAvgBps: number | null;
  dlPeakBps: number | null;
  ulAvgBps: number | null;
  ulPeakBps: number | null;
  lteRsrpAvgDbm: number | null;
  lteRsrpMinDbm: number | null;
  lteSinrAvgDb: number | null;
  nrRsrpAvgDbm: number | null;
  nrRsrpMinDbm: number | null;
  nrSinrAvgDb: number | null;
  temperatureAvgCelsius: number | null;
  temperatureMaxCelsius: number | null;
}

export interface TimeSeriesQueryParams {
  preset?: TimeSeriesPreset;
  fromMs?: number;
  toMs?: number;
  bucketMs?: number;
  maxPoints?: number;
  nowMs?: number;
}

export interface TimeSeriesQueryResult {
  preset: TimeSeriesPreset;
  fromMs: number;
  toMs: number;
  bucketMs: number;
  points: TimeSeriesBucketPoint[];
  retainedFromMs: number;
}

export interface SerializedTimeSeriesSnapshot {
  schemaVersion: 1;
  savedAtMs: number;
  lastClosedMinuteMs: number;
  fineSlots: TimeSeriesSlotRecord[];
  coarseSlots: TimeSeriesSlotRecord[];
  /** Absent in older snapshots kept in state.json or the original timeseries.json. */
  policy?: HistoryPolicy;
  journal?: JournalSnapshot;
  hourSlots?: TimeSeriesSlotRecord[];
  daySlots?: TimeSeriesSlotRecord[];
}

export const FINE_STEP_MS = HISTORY_STEP.fine;
export const FINE_CAPACITY = 2_161; // 3 hours + 1 guard slot
export const COARSE_STEP_MS = HISTORY_STEP.minute;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const CLOCK_STEP_CONFIRM_SAMPLES = 3;

const PRESET_CONFIG: Readonly<
  Record<Exclude<TimeSeriesPreset, "custom">, { spanMs: number; defaultBucketMs: number }>
> = {
  "1h": { spanMs: 60 * 60_000, defaultBucketMs: 10_000 },
  "6h": { spanMs: 6 * 60 * 60_000, defaultBucketMs: 60_000 },
  "12h": { spanMs: 12 * 60 * 60_000, defaultBucketMs: 120_000 },
  "24h": { spanMs: 24 * 60 * 60_000, defaultBucketMs: 300_000 },
  "7d": { spanMs: 7 * DAY, defaultBucketMs: 30 * 60_000 },
  "30d": { spanMs: 30 * DAY, defaultBucketMs: 2 * HOUR },
  "1y": { spanMs: 365 * DAY, defaultBucketMs: DAY },
};

function emptyAccumulator(): ChannelAccumulator {
  return {
    sum: 0,
    count: 0,
    min: Number.POSITIVE_INFINITY,
    max: Number.NEGATIVE_INFINITY,
  };
}

function cloneAccumulator(acc: ChannelAccumulator): ChannelAccumulator {
  if (acc.count === 0) return emptyAccumulator();
  return {
    sum: acc.sum,
    count: acc.count,
    min: acc.min,
    max: acc.max,
  };
}

function addScalar(acc: ChannelAccumulator, val: number | null): void {
  if (val === null || !Number.isFinite(val)) return;
  acc.sum += val;
  acc.count += 1;
  if (val < acc.min) acc.min = val;
  if (val > acc.max) acc.max = val;
}

function mergeAccumulator(target: ChannelAccumulator, src: ChannelAccumulator): void {
  if (src.count <= 0) return;
  target.sum += src.sum;
  target.count += src.count;
  if (src.min < target.min) target.min = src.min;
  if (src.max > target.max) target.max = src.max;
}

function createEmptySlot(epochMs: number): TimeSeriesSlotRecord {
  return {
    epochMs,
    sampleCount: 0,
    dl: emptyAccumulator(),
    ul: emptyAccumulator(),
    lteRsrp: emptyAccumulator(),
    lteSinr: emptyAccumulator(),
    nrRsrp: emptyAccumulator(),
    nrSinr: emptyAccumulator(),
    temp: emptyAccumulator(),
  };
}

/** The rows in their order, each taken out of the list as it is handed over. */
export function* drain<T>(rows: T[]): Generator<T> {
  rows.reverse();
  while (rows.length > 0) yield rows.pop() as T;
}

function cloneSlot(slot: TimeSeriesSlotRecord): TimeSeriesSlotRecord {
  return {
    epochMs: slot.epochMs,
    sampleCount: slot.sampleCount,
    dl: cloneAccumulator(slot.dl),
    ul: cloneAccumulator(slot.ul),
    lteRsrp: cloneAccumulator(slot.lteRsrp),
    lteSinr: cloneAccumulator(slot.lteSinr),
    nrRsrp: cloneAccumulator(slot.nrRsrp),
    nrSinr: cloneAccumulator(slot.nrSinr),
    temp: cloneAccumulator(slot.temp),
  };
}

function mergeSlotInto(target: TimeSeriesSlotRecord, src: TimeSeriesSlotRecord): void {
  if (src.sampleCount <= 0) return;
  target.sampleCount += src.sampleCount;
  mergeAccumulator(target.dl, src.dl);
  mergeAccumulator(target.ul, src.ul);
  mergeAccumulator(target.lteRsrp, src.lteRsrp);
  mergeAccumulator(target.lteSinr, src.lteSinr);
  mergeAccumulator(target.nrRsrp, src.nrRsrp);
  mergeAccumulator(target.nrSinr, src.nrSinr);
  mergeAccumulator(target.temp, src.temp);
}

function roundMetric(val: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function slotToBucketPoint(slot: TimeSeriesSlotRecord): TimeSeriesBucketPoint {
  return {
    tsMs: slot.epochMs,
    tsIso: new Date(slot.epochMs).toISOString(),
    sampleCount: slot.sampleCount,
    dlAvgBps: slot.dl.count > 0 ? Math.round(slot.dl.sum / slot.dl.count) : null,
    dlPeakBps: slot.dl.count > 0 ? Math.round(slot.dl.max) : null,
    ulAvgBps: slot.ul.count > 0 ? Math.round(slot.ul.sum / slot.ul.count) : null,
    ulPeakBps: slot.ul.count > 0 ? Math.round(slot.ul.max) : null,
    lteRsrpAvgDbm:
      slot.lteRsrp.count > 0 ? roundMetric(slot.lteRsrp.sum / slot.lteRsrp.count) : null,
    lteRsrpMinDbm: slot.lteRsrp.count > 0 ? roundMetric(slot.lteRsrp.min) : null,
    lteSinrAvgDb:
      slot.lteSinr.count > 0 ? roundMetric(slot.lteSinr.sum / slot.lteSinr.count) : null,
    nrRsrpAvgDbm:
      slot.nrRsrp.count > 0 ? roundMetric(slot.nrRsrp.sum / slot.nrRsrp.count) : null,
    nrRsrpMinDbm: slot.nrRsrp.count > 0 ? roundMetric(slot.nrRsrp.min) : null,
    nrSinrAvgDb: slot.nrSinr.count > 0 ? roundMetric(slot.nrSinr.sum / slot.nrSinr.count) : null,
    temperatureAvgCelsius:
      slot.temp.count > 0 ? roundMetric(slot.temp.sum / slot.temp.count) : null,
    temperatureMaxCelsius: slot.temp.count > 0 ? roundMetric(slot.temp.max) : null,
  };
}

export class TimeSeriesValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeSeriesValidationError";
  }
}

/** A part of the history exists but cannot be read now (missing, damaged, or an I/O error). An answer
 * without it would look as if nothing had been recorded, so whoever asked hears about it instead. */
export class HistoryReadError extends Error {
  readonly messageZh: string;
  constructor(tier: HistoryTier, start: number, cause: unknown) {
    const at = `${new Date(start).toISOString().slice(0, 16)}Z`;
    super(`Some stored history (${tier} readings from ${at}) could not be read. Nothing was deleted. Check the files with cpe-dash doctor.`, { cause });
    this.name = "HistoryReadError";
    this.messageZh = `有一段历史读不出来（${at} 起的${tier === "fine" ? "五秒" : "分钟"}记录）。没有删除任何数据。请用 cpe-dash doctor 检查文件。`;
  }
}

type HistoryRows = Map<number, TimeSeriesSlotRecord>;
/** The retained records are grouped in the same fixed windows as the encrypted files. */
export interface HistoryBlock {
  tier: HistoryTier;
  start: number;
  revision: number;
  /** Null while the rows are only on disk. `read` then parses them, in time order, for the caller alone. */
  rows: HistoryRows | null;
  read?: () => TimeSeriesSlotRecord[];
  /** The number of rows on disk, once known. */
  size?: number;
}
/** Parts parsed for reading and not let go yet. Queries walk the time in order, so a few are enough. */
const MAX_LOADED = 8;
const align = (time: number, step: number) => Math.floor(time / step) * step;
const emptyCounts = (): HistoryCounts => ({ fine: 0, minute: 0, hour: 0, day: 0 });
const hasReadings = (row: TimeSeriesSlotRecord) =>
  row.dl.count || row.ul.count || row.lteRsrp.count || row.lteSinr.count || row.nrRsrp.count || row.nrSinr.count || row.temp.count;
// Parent and child rows cover the same intervals when all retained measurements
// are accounted for. A sample may have carried only a channel since removed.
const readingCount = (row: TimeSeriesSlotRecord) => row.dl.count + row.ul.count + row.lteRsrp.count +
  row.lteSinr.count + row.nrRsrp.count + row.nrSinr.count + row.temp.count;
const channels = {
  traffic: ["dl", "ul"], signal: ["lteRsrp", "lteSinr", "nrRsrp", "nrSinr"], router: ["temp"],
} as const;

function erase(row: TimeSeriesSlotRecord, categories: readonly HistoryCategory[]): void {
  for (const key of categories) {
    if (key === "traffic" || key === "signal" || key === "router") {
      for (const channel of channels[key]) row[channel] = emptyAccumulator();
    }
  }
}

/** A stored row is complete. Empty accumulators use JSON null for the
 * non-finite sentinels. An incomplete nonempty channel would be lost by cleanSlot. */
export function validStoredSlot(row: TimeSeriesSlotRecord): boolean {
  if (!row || !Number.isSafeInteger(row.epochMs) || row.epochMs <= 0 ||
    !Number.isSafeInteger(row.sampleCount) || row.sampleCount <= 0) return false;
  for (const group of Object.values(channels)) {
    for (const key of group) {
      const a = row[key];
      if (!a || !Number.isSafeInteger(a.count) || a.count < 0 || a.count > row.sampleCount || !Number.isFinite(a.sum)) return false;
      if (a.count === 0) {
        if (a.sum !== 0 || !((a.min === null && a.max === null) || (a.min === Infinity && a.max === -Infinity))) return false;
      } else if (!Number.isFinite(a.min) || !Number.isFinite(a.max) || a.min > a.max) return false;
    }
  }
  return !!hasReadings(row);
}

function cleanSlot(raw: TimeSeriesSlotRecord, step: number, latest: number): TimeSeriesSlotRecord | null {
  if (!raw || !Number.isSafeInteger(raw.epochMs) || raw.epochMs <= 0 || raw.epochMs > latest ||
    !Number.isSafeInteger(raw.sampleCount) || raw.sampleCount <= 0) return null;
  const row = createEmptySlot(align(raw.epochMs, step));
  row.sampleCount = raw.sampleCount;
  for (const group of Object.values(channels)) {
    for (const key of group) {
      const acc = raw[key];
      if (acc && Number.isSafeInteger(acc.count) && acc.count > 0 && acc.count <= row.sampleCount &&
        Number.isFinite(acc.sum) && Number.isFinite(acc.min) && Number.isFinite(acc.max) && acc.min <= acc.max) {
        row[key] = cloneAccumulator(acc);
      }
    }
  }
  return hasReadings(row) ? row : null;
}

/** An offline restore must not replace a usable newer index with a legacy snapshot
 * the ring would silently ignore. A partial backup may omit the series entirely. */
export function validLegacySeries(raw: unknown): boolean {
  const snapshot = raw as Partial<SerializedTimeSeriesSnapshot> | null;
  if (snapshot?.schemaVersion !== 1 || !Array.isArray(snapshot.fineSlots) || !Array.isArray(snapshot.coarseSlots)) return false;
  if (snapshot.policy) readHistoryPolicy(snapshot.policy);
  if (snapshot.journal !== undefined) for (const tier of ["usageHour", "usageDay"] as const) {
    const rows = snapshot.journal?.[tier];
    if (!Array.isArray(rows) || !rows.every(row => validPeriod(row, tier))) return false;
  }
  return [snapshot.fineSlots, snapshot.coarseSlots, snapshot.hourSlots, snapshot.daySlots].every(slots =>
    slots === undefined || (Array.isArray(slots) && slots.every(validStoredSlot)));
}

/**
 * Each finer tier passes just its incoming delta to the next tier. A late sample, a partial hour
 * at shutdown and a full hour therefore use the same sum/count/min/max reduction, exactly once.
 * An expired block is dropped as a unit. Boundary rows are excluded even before their file expires.
 */
export class TimeSeriesRingBuffer {
  readonly demo: boolean;
  readonly journal: HistoryJournal;
  readonly #levels: Record<HistoryTier, Map<number, HistoryBlock>> = {
    fine: new Map(), minute: new Map(), hour: new Map(), day: new Map(),
  };
  #policy: HistoryPolicy;
  #revision = 0;
  #lastAcceptedTsMs = 0;
  #backwardRejects = 0;
  #edits = 0;
  /** On a projection, the edits of the ring it was made from. */
  #origin = 0;
  #lastPruned = 0;
  readonly #loaded = new Map<HistoryBlock, HistoryRows>();
  #recent: { block: HistoryBlock; rows: HistoryRows } | null = null;
  #reads = 0;
  /** Blocks of the ring this one was projected from. Copy them before an edit. */
  readonly #borrowed = new Set<HistoryBlock>();
  /** The copy made of each such block, and the revision it was made from. */
  readonly #copies = new Map<HistoryBlock, { copy: HistoryBlock; revision: number }>();
  /** What blocks on disk contribute to their parents, worked out ahead of a policy change. */
  #rollups = new Map<HistoryBlock, { revision: number; rows: TimeSeriesSlotRecord[] }>();

  constructor(opts: { retentionHours?: number; demo?: boolean } = {}) {
    this.demo = opts.demo ?? false;
    this.#policy = initialHistory(opts.retentionHours, this.demo);
    this.journal = new HistoryJournal(this.#policy);
  }

  /** How often retained rows were changed as a whole, by new settings or a corrected clock. */
  get edits(): number { return this.#edits; }
  get policy(): HistoryPolicy { return { ...this.#policy, categories: { ...this.#policy.categories } }; }
  get fineCapacity(): number { return this.#policy.fineHours * 720 + 1; }
  get coarseCapacity(): number { return this.#policy.minuteHours * 60 + 1; }

  #add(tier: HistoryTier, delta: TimeSeriesSlotRecord, replace = false): void {
    const epoch = align(delta.epochMs, HISTORY_STEP[tier]);
    const start = align(epoch, HISTORY_SHARD[tier]);
    let block = this.#levels[tier].get(start);
    if (!block) {
      block = { tier, start, revision: 0, rows: new Map() };
      this.#levels[tier].set(start, block);
    }
    const { block: target, rows } = this.#writable(block);
    const current = rows.get(epoch);
    if (!replace && current) mergeSlotInto(current, delta);
    else rows.set(epoch, { ...cloneSlot(delta), epochMs: epoch });
    target.revision = ++this.#revision;
  }

  #get(tier: HistoryTier, epoch: number): TimeSeriesSlotRecord | undefined {
    const block = this.#levels[tier].get(align(epoch, HISTORY_SHARD[tier]));
    return block && this.#rows(block).get(epoch);
  }

  #parse(block: HistoryBlock): TimeSeriesSlotRecord[] {
    this.#reads++;
    try {
      const rows = block.read!();
      block.size = rows.length;
      return rows;
    } catch (error) {
      throw error instanceof HistoryReadError ? error : new HistoryReadError(block.tier, block.start, error);
    }
  }

  /** The rows of a block, for reading only. Those on disk are parsed and soon let go again. */
  #rows(block: HistoryBlock): HistoryRows {
    if (block.rows) return block.rows;
    if (this.#recent?.block === block) return this.#recent.rows;
    let rows = this.#loaded.get(block);
    if (rows) this.#loaded.delete(block);
    else {
      rows = new Map(this.#parse(block).map(row => [row.epochMs, row]));
      if (this.#loaded.size >= MAX_LOADED) this.#loaded.delete(this.#loaded.keys().next().value!);
    }
    this.#loaded.set(block, rows);
    this.#recent = { block, rows };
    return rows;
  }

  #forgetLoaded(block: HistoryBlock): void {
    this.#loaded.delete(block);
    if (this.#recent?.block === block) this.#recent = null;
  }

  /** The block itself, or this ring's own copy of a borrowed one. */
  #own(block: HistoryBlock): HistoryBlock {
    if (!this.#borrowed.delete(block)) return block;
    const copy = { ...block, rows: block.rows && new Map([...block.rows].map(([at, row]) => [at, cloneSlot(row)])) };
    this.#copies.set(block, { copy, revision: block.revision });
    this.#levels[block.tier].set(block.start, copy);
    return copy;
  }

  /** Bring a block into memory to change it. It is saved whole and let go again with the next flush. */
  #writable(source: HistoryBlock): { block: HistoryBlock; rows: HistoryRows } {
    const block = this.#own(source);
    if (!block.rows) {
      // Stored empty channels carry null for their extremes, which must not take part in a comparison
      block.rows = new Map(this.#parse(block).map(row => [row.epochMs, cloneSlot(row)]));
      delete block.read;
      this.#forgetLoaded(block);
    }
    return { block, rows: block.rows };
  }

  #horizon(tier: HistoryTier, now: number, policy = this.#policy): number {
    return align(historyStart(tier, policy, now), HISTORY_STEP[tier]);
  }

  /** The store snapshots only changed blocks. The writer owns the copy before it yields. */
  blocks(now: number): HistoryBlock[] {
    this.#expire(now);
    return HISTORY_TIERS.flatMap(tier => [...this.#levels[tier].values()]);
  }

  #expire(now: number): void {
    for (const tier of HISTORY_TIERS) {
      const start = this.#horizon(tier, now);
      for (const block of this.#levels[tier].values()) {
        if (block.start + HISTORY_SHARD[tier] <= start) this.#levels[tier].delete(block.start);
      }
    }
    this.#lastPruned = now;
  }

  /** Exact, from the row counts the index keeps. Only a part at the edge of a period is opened.
   * With `lenient`, one that cannot be read counts as full, so that an overview still opens. */
  counts(now = Date.now(), policy = this.#policy, lenient = false): HistoryCounts {
    const counts = emptyCounts();
    for (const tier of HISTORY_TIERS) {
      const cutoff = this.#horizon(tier, now, policy);
      for (const block of this.#levels[tier].values()) {
        if (block.start + HISTORY_SHARD[tier] <= cutoff) continue;
        try {
          if (block.start >= cutoff) counts[tier] += block.rows?.size ?? block.size ?? this.#rows(block).size;
          else for (const t of this.#rows(block).keys()) if (t >= cutoff) counts[tier]++;
        } catch (error) {
          if (!lenient) throw error;
          counts[tier] += block.size ?? HISTORY_SHARD[tier] / HISTORY_STEP[tier];
        }
      }
    }
    return counts;
  }

  preview(policy: HistoryPolicy, now = Date.now()): HistoryCounts {
    const current = this.counts(now);
    const next = this.counts(now, readHistoryPolicy(policy, this.demo));
    for (const tier of HISTORY_TIERS) current[tier] = Math.max(0, current[tier] - next[tier]);
    return current;
  }

  async review(policy: HistoryPolicy, forget: readonly HistoryCategory[], now = Date.now()): Promise<HistoryRemoval> {
    const out: HistoryRemoval = { curves: this.preview(policy, now), hours: 0, days: 0, devicePeriods: 0, cellPeriods: 0, devices: 0, cells: 0, categories: {} };
    this.journal.preview(policy, now, forget, out);
    if (forget.length) for (const { tier, start: at } of this.blocks(now)) {
      // Another change, or a save, can replace or remove a block between two turns, and its part with it
      const block = this.#levels[tier].get(at);
      if (!block) continue;
      const start = this.#horizon(block.tier, now);
      const stored = !block.rows;
      for (const [at, row] of this.#rows(block)) {
        if (at < start) continue;
        for (const key of forget) {
          if ((key === "signal" || key === "traffic" || key === "router") && channels[key].some(k => row[k].count)) {
            out.categories[key] = (out.categories[key] ?? 0) + 1;
          }
        }
      }
      if (stored) await turn();
    }
    return out;
  }

  /** An earlier release did not store the row counts. Open those parts once, one per turn, so that an
   * overview does not have to. The next save adds the counts to the index. */
  async countStored(stopped: () => boolean = () => false): Promise<void> {
    for (const tier of HISTORY_TIERS) for (const block of [...this.#levels[tier].values()]) {
      if (block.rows || block.size !== undefined || this.#levels[tier].get(block.start) !== block) continue;
      if (stopped()) return;
      this.#unlessUnreadable(() => this.#parse(block));
      await turn();
    }
  }

  /** The start of each period that gets longer. Rows before it may lack a parent. */
  #growth(next: HistoryPolicy, now: number): Partial<HistoryCounts> {
    const from: Partial<HistoryCounts> = {};
    for (const tier of HISTORY_TIERS) {
      const start = this.#horizon(tier, now);
      if (this.#horizon(tier, now, next) < start) from[tier] = start;
    }
    return from;
  }

  /** Read the parts a policy change needs, one per turn of the event loop, and keep only their sums. The
   * change itself is then captured at one moment without parsing a year of minutes in it. */
  async prepare(policy: HistoryPolicy, now: number, forget: readonly HistoryCategory[]): Promise<void> {
    const next = readHistoryPolicy(policy, this.demo);
    const growth = this.#growth(next, now);
    this.#rollups = new Map();
    for (const [child, parent] of [["fine", "minute"], ["minute", "hour"]] as const) {
      const edge = Math.max(this.#horizon(child, now), this.#horizon(child, now, next));
      const oldest = Math.max(edge, this.#horizon(parent, now, next));
      for (const block of [...this.#levels[child].values()]) {
        if (block.rows || block.start + HISTORY_SHARD[child] <= oldest) continue;
        if (!forget.length && block.start >= (growth[parent] ?? 0)) continue;
        const { revision } = block;
        const sums = new Map<number, TimeSeriesSlotRecord>();
        for (const row of this.#parse(block)) {
          erase(row, forget);
          if (row.epochMs < oldest || !hasReadings(row)) continue;
          const epoch = align(row.epochMs, HISTORY_STEP[parent]);
          const sum = sums.get(epoch);
          if (sum) mergeSlotInto(sum, row);
          else sums.set(epoch, { ...cloneSlot(row), epochMs: epoch });
        }
        this.#rollups.set(block, { revision, rows: [...sums.values()] });
        await turn();
      }
    }
  }

  /** For the store's synchronous capture only. Unaffected blocks are shared, the others copied before
   * the edit. Polls continue on the live objects during IO. */
  project(policy: HistoryPolicy, now: number, forget: readonly HistoryCategory[]): TimeSeriesRingBuffer {
    const next = readHistoryPolicy(policy, this.demo);
    const copy = new TimeSeriesRingBuffer({ demo: this.demo });
    copy.#policy = this.#policy;
    copy.#revision = this.#revision;
    copy.#origin = this.#edits;
    for (const [block, sums] of this.#rollups) if (!block.rows && block.revision === sums.revision) copy.#rollups.set(block, sums);
    this.#rollups = new Map();
    for (const tier of HISTORY_TIERS) {
      const cutoff = Math.max(this.#horizon(tier, now), this.#horizon(tier, now, next));
      for (const [start, block] of this.#levels[tier]) {
        if (start + HISTORY_SHARD[tier] <= cutoff) continue;
        copy.#levels[tier].set(start, block);
        copy.#borrowed.add(block);
      }
    }
    this.journal.projectInto(copy.journal, next, now, forget);
    copy.configure(next, now, forget);
    return copy;
  }

  /** The projection has been saved. Take over its blocks wherever nothing changed meanwhile, and make the
   * same edit to the few that did. Afterwards no block refers to a part about to be removed. */
  adopt(view: TimeSeriesRingBuffer, policy: HistoryPolicy, now: number, forget: readonly HistoryCategory[]): void {
    const settled = new Set<HistoryBlock>();
    for (const tier of HISTORY_TIERS) {
      const mine = this.#levels[tier], saved = view.#levels[tier];
      for (const [start, block] of [...mine]) {
        const edited = view.#copies.get(block);
        const result = saved.get(start);
        if (edited ? edited.revision !== block.revision : result !== block) continue;
        if (result && result === (edited?.copy ?? block)) {
          mine.set(start, result);
          settled.add(result);
        } else mine.delete(start);
        this.#forgetLoaded(block);
      }
      // Parents the change derived. After a corrected clock, what is missing here was removed on purpose
      if (view.#origin === this.#edits) for (const [start, block] of saved) {
        if (mine.has(start) || view.#borrowed.has(block)) continue;
        mine.set(start, block);
        settled.add(block);
      }
    }
    this.#revision = Math.max(this.#revision, view.#revision);
    this.configure(policy, now, forget, settled);
  }

  /** Let go of saved rows which are no longer recent. `saved` gives back the reader of a block whose
   * rows are on disk exactly as they are here. The newest block of each tier always stays. */
  release(now: number, saved: (block: HistoryBlock) => Pick<HistoryBlock, "read" | "size"> | null): void {
    for (const tier of HISTORY_TIERS) {
      const newest = Math.max(...this.#levels[tier].keys());
      for (const block of this.#levels[tier].values()) {
        if (!block.rows || block.start === newest || staysInMemory(tier, block.start, now)) continue;
        const stored = saved(block);
        if (stored) Object.assign(block, stored, { rows: null });
      }
    }
  }

  /** An edit left nothing of this block. */
  drop(block: HistoryBlock): void {
    if (this.#levels[block.tier].get(block.start) === block) this.#levels[block.tier].delete(block.start);
    this.#forgetLoaded(block);
  }

  configure(policy: HistoryPolicy, now = Date.now(), forget: readonly HistoryCategory[] = [], settled?: ReadonlySet<HistoryBlock>): void {
    const next = readHistoryPolicy(policy, this.demo);
    this.#edits++;
    for (const tier of HISTORY_TIERS) {
      // Extending the window must not expose stale rows from the oldest, partly expired file.
      const oldest = Math.max(this.#horizon(tier, now), this.#horizon(tier, now, next));
      for (const source of [...this.#levels[tier].values()]) {
        if (settled?.has(source) || (source.start >= oldest && !forget.length)) continue;
        if (source.start + HISTORY_SHARD[tier] <= oldest) { this.#levels[tier].delete(source.start); continue; }
        const block = this.#own(source);
        block.revision = ++this.#revision;
        if (!block.rows) {
          // Edited as it is read: for the save that follows, and for any query before it
          const read = block.read!;
          block.read = () => read().filter(row => {
            erase(row, forget);
            return row.epochMs >= oldest && hasReadings(row);
          });
          delete block.size;
          this.#forgetLoaded(block);
          continue;
        }
        for (const [t, row] of block.rows) {
          if (forget.length) erase(row, forget);
          if (t < oldest || !hasReadings(row)) block.rows.delete(t);
        }
        if (!block.rows.size) this.#levels[tier].delete(block.start);
      }
    }
    const growth = this.#growth(next, now);
    this.journal.configure(next, now, forget);
    this.#policy = next;
    this.#expire(now);
    this.#fillMissingParents({ now, growth, recount: forget.length > 0, settled });
  }

  /** Derive only missing parents, never add a legacy fine tail to its already stored minutes. A parent
   * can only be missing where its own period got longer, or everywhere without `growth`. */
  #fillMissingParents({ now, growth, recount = false, settled, from = 0, lenient = false }: {
    now?: number; growth?: Partial<HistoryCounts>; recount?: boolean; settled?: ReadonlySet<HistoryBlock> | undefined; from?: number; lenient?: boolean;
  } = {}): void {
    const origins = new Map([...this.#copies].map(([source, { copy }]) => [copy, source]));
    for (let i = 1; i < HISTORY_TIERS.length; i++) {
      const parent = HISTORY_TIERS[i]!;
      const child = HISTORY_TIERS[i - 1]!;
      const step = HISTORY_STEP[parent], size = HISTORY_SHARD[child];
      const until = recount || !growth ? Infinity : growth[parent] ?? 0;
      const oldest = Math.max(align(from, step), now === undefined ? 0 : Math.max(this.#horizon(parent, now), this.#horizon(child, now)));
      const parents = [...this.#levels[parent].values()];
      const skip = (start: number) => {
        const over = parents.filter(p => p.start < start + size && p.start + HISTORY_SHARD[parent] > start);
        return over.length > 0 && over.every(p => settled!.has(p));
      };
      const missing = new Set<number>();
      const counts = new Map<number, { readings: number; samples: number }>();
      const gather = (block: HistoryBlock) => {
        const sums = this.#rollups.get(origins.get(block) ?? block);
        const known = !block.rows && sums;
        for (const row of known ? known.rows : this.#rows(block).values()) {
          if (!known && row.epochMs < oldest) continue;
          const epoch = align(row.epochMs, step);
          if (!missing.has(epoch) && this.#get(parent, epoch)) {
            if (!recount) continue;
            const c = counts.get(epoch) ?? { readings: 0, samples: 0 };
            c.readings += readingCount(row);
            c.samples += row.sampleCount;
            counts.set(epoch, c);
            continue;
          }
          missing.add(epoch);
          this.#add(parent, row);
        }
      };
      for (const block of [...this.#levels[child].values()]) {
        if (block.start >= until || block.start + size <= oldest || (settled && skip(block.start))) continue;
        if (lenient) this.#unlessUnreadable(() => gather(block));
        else gather(block);
      }
      for (const [epoch, c] of counts) {
        const row = this.#get(parent, epoch)!;
        if (c.readings !== readingCount(row) || row.sampleCount === c.samples) continue;
        const { block, rows } = this.#writable(this.#levels[parent].get(align(epoch, HISTORY_SHARD[parent]))!);
        rows.get(epoch)!.sampleCount = c.samples;
        block.revision = ++this.#revision;
      }
    }
  }

  #rewind(now: number): void {
    this.#edits++;
    let unreadable = false;
    for (const tier of HISTORY_TIERS) {
      const start = align(now, HISTORY_STEP[tier]);
      // The period containing this moment is derived again from its finer rows. If those cannot be read it
      // stays as it is, the readings after this moment included: that is better than losing the earlier ones.
      const cutoff = unreadable && start < now ? start + HISTORY_STEP[tier] : start;
      unreadable = false;
      for (const source of [...this.#levels[tier].values()]) {
        if (source.start >= cutoff) { this.#levels[tier].delete(source.start); continue; }
        if (source.start + HISTORY_SHARD[tier] <= cutoff) continue;
        const open = this.#unlessUnreadable(() => this.#writable(source));
        if (!open) { unreadable = true; continue; }
        for (const t of open.rows.keys()) if (t >= cutoff) open.rows.delete(t);
        open.block.revision = ++this.#revision;
        if (!open.rows.size) this.#levels[tier].delete(source.start);
      }
    }
    // Only the day, hour and minute which contain this moment lost readings from before it
    this.#fillMissingParents({ from: align(now, DAY), lenient: true });
    this.#lastAcceptedTsMs = now;
    this.journal.rewind(now);
  }

  /** Recording must go on without a part that cannot be read. That part stays as it is, named by
   * the index. The other tiers still take the sample. */
  #unlessUnreadable<T>(work: () => T): T | null {
    try {
      return work();
    } catch (error) {
      if (error instanceof HistoryReadError) return null;
      throw error;
    }
  }

  recordTelemetry(snap: GlobalTelemetrySnapshot, intervalMs = 5000): void {
    const m = measuredTraffic(snap.traffic);
    const accepted = this.push({
      tsMs: snap.capturedAtMs,
      downloadBps: m?.downloadBytesPerSec == null ? null : m.downloadBytesPerSec * 8,
      uploadBps: m?.uploadBytesPerSec == null ? null : m.uploadBytesPerSec * 8,
      lteRsrpDbm: snap.rf.lteRsrpDbm,
      lteSinrDb: snap.rf.lteSinrDb,
      nrRsrpDbm: snap.rf.nrRsrpDbm,
      nrSinrDb: snap.rf.nrSinrDb,
      temperatureCelsius: snap.thermal.temperatureCelsius,
    });
    if (accepted) this.journal.telemetry(snap, intervalMs);
  }

  push(sample: TimeSeriesSampleInput, wallNowMs = Date.now()): boolean {
    const ts = sample.tsMs;
    if (!Number.isSafeInteger(ts) || ts <= 0 || ts > wallNowMs + MAX_FUTURE_SKEW_MS) return false;
    if (this.#lastAcceptedTsMs > 0 && ts < this.#lastAcceptedTsMs - COARSE_STEP_MS) {
      if (++this.#backwardRejects < CLOCK_STEP_CONFIRM_SAMPLES) return false;
      this.#rewind(ts);
    }
    this.#backwardRejects = 0;
    this.#lastAcceptedTsMs = Math.max(ts, this.#lastAcceptedTsMs);
    if (ts - this.#lastPruned >= HOUR || ts < this.#lastPruned - COARSE_STEP_MS) this.#expire(ts);
    const enabled = this.#policy.categories;
    const delta = createEmptySlot(ts);
    delta.sampleCount = 1;
    if (enabled.traffic) {
      if (sample.downloadBps !== null) addScalar(delta.dl, Math.max(0, sample.downloadBps));
      if (sample.uploadBps !== null) addScalar(delta.ul, Math.max(0, sample.uploadBps));
    }
    if (enabled.signal) {
      addScalar(delta.lteRsrp, sample.lteRsrpDbm);
      addScalar(delta.lteSinr, sample.lteSinrDb);
      addScalar(delta.nrRsrp, sample.nrRsrpDbm);
      addScalar(delta.nrSinr, sample.nrSinrDb);
    }
    if (enabled.router) addScalar(delta.temp, sample.temperatureCelsius);
    if (hasReadings(delta)) for (const tier of HISTORY_TIERS) this.#unlessUnreadable(() => this.#add(tier, delta));
    return true;
  }

  /** Use a parent directly if the whole interval goes in one bucket. When a query needs finer
   * detail, descend only while its children still cover it. Never add both a parent and its tail. */
  query(params: TimeSeriesQueryParams = {}): TimeSeriesQueryResult { return finish(this.#query(params)); }

  /** The same answer, letting polls and other requests in after each day that had to be read from disk. */
  queryInTurns(params: TimeSeriesQueryParams = {}): Promise<TimeSeriesQueryResult> { return inTurns(this.#query(params)); }

  *#query(params: TimeSeriesQueryParams): Steps<TimeSeriesQueryResult> {
    const preset = params.preset ?? "1h";
    if (preset !== "custom" && !Object.hasOwn(PRESET_CONFIG, preset)) {
      throw new TimeSeriesValidationError(`Unsupported time-series preset "${String(preset)}"`);
    }
    const now = params.nowMs ?? Math.max(this.#lastAcceptedTsMs, Date.now());
    if (!Number.isSafeInteger(now) || now <= 0 || now > 8.64e15 - DAY) throw new TimeSeriesValidationError("Invalid reference timestamp nowMs");
    const cutoff = HISTORY_TIERS.map(tier => this.#horizon(tier, now));
    const cfg = preset === "custom" ? undefined : PRESET_CONFIG[preset];
    const start = cfg ? now - cfg.spanMs : params.fromMs;
    const end = cfg ? now : params.toMs;
    if (start === undefined || end === undefined || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      throw new TimeSeriesValidationError("Custom time-series query requires finite integer fromMs and toMs");
    }
    const fromMs = Math.max(start, Math.min(...cutoff));
    const toMs = Math.min(end, now + FINE_STEP_MS);
    if (fromMs >= toMs) throw new TimeSeriesValidationError("fromMs must be strictly less than toMs");
    const maxPoints = Number.isFinite(params.maxPoints) ? Math.min(1440, Math.max(1, Math.trunc(params.maxPoints!))) : 360;
    const request = params.bucketMs && Number.isSafeInteger(params.bucketMs) && params.bucketMs > 0
      ? params.bucketMs : cfg?.defaultBucketMs ?? FINE_STEP_MS;
    const span = toMs - fromMs;
    const step = HISTORY_STEP[HISTORY_TIERS.find((_, i) => cutoff[i]! <= fromMs) ?? "day"];
    const bucketMs = Math.ceil(Math.max(request, span / maxPoints) / step) * step;
    const target = new Map<number, TimeSeriesSlotRecord>();
    // Include a sample exactly at the right edge in the last bucket even at the point limit.
    const origin = Math.max(align(fromMs, bucketMs), toMs - maxPoints * bucketMs);
    const bucketOf = (t: number) => origin + Math.min(maxPoints - 1, Math.floor((t - origin) / bucketMs)) * bucketMs;
    const add = (row: TimeSeriesSlotRecord) => {
      if (row.epochMs < fromMs || row.epochMs > toMs) return;
      const key = bucketOf(row.epochMs);
      let value = target.get(key);
      if (!value) {
        value = createEmptySlot(key);
        target.set(key, value);
      }
      mergeSlotInto(value, row);
    };

    const visit = (level: number, row: TimeSeriesSlotRecord): void => {
      if (level === 0) { add(row); return; }
      const left = row.epochMs;
      const right = left + HISTORY_STEP[HISTORY_TIERS[level]!] - 1;
      let next = level - 1;
      for (let i = next - 1; i >= 0 && cutoff[next]! > left; i--) {
        if (cutoff[i]! < cutoff[next]!) next = i;
      }
      const child = HISTORY_TIERS[next]!;
      const size = HISTORY_STEP[child];
      const first = Math.max(left, cutoff[next]!);
      const complete = right <= toMs || toMs >= now;
      if (first > right || (left >= fromMs && complete && bucketOf(left) === bucketOf(Math.min(right, toMs)))) {
        if (complete) add(row);
        return;
      }
      const children: TimeSeriesSlotRecord[] = [];
      let seen = 0;
      for (let t = first; t <= right; t += size) {
        const part = this.#get(child, t);
        if (!part) continue;
        seen += readingCount(part);
        if (t <= toMs && t + size > fromMs) children.push(part);
      }
      // A partly expired hour may have a few minutes left. Use it whole when the request includes
      // its start. For a zoom inside that hour, return only the actual finer observations available.
      if (seen < readingCount(row) && left >= fromMs && complete) add(row);
      else for (const part of children) visit(next, part);
    };

    // Windows can be configured independently, including a fine tier longer than the minute tier.
    // Scan the coarsest available roots, and earlier rows of any longer-lived child.
    let stop = toMs + 1;
    for (let i = HISTORY_TIERS.length - 1; i >= 0 && stop > fromMs; i--) {
      const tier = HISTORY_TIERS[i]!;
      const lo = Math.max(align(fromMs, HISTORY_STEP[tier]), cutoff[i]!);
      for (const block of this.#levels[tier].values()) {
        if (block.start >= stop || block.start + HISTORY_SHARD[tier] <= lo) continue;
        for (const row of this.#rows(block).values()) if (row.epochMs >= lo && row.epochMs < stop) {
          const before = this.#reads;
          visit(i, row);
          if (this.#reads !== before) yield;
        }
      }
      stop = Math.min(stop, cutoff[i]!);
    }
    const points = [...target.values()].sort((a, b) => a.epochMs - b.epochMs).map(slotToBucketPoint);
    return { preset, fromMs, toMs, bucketMs, retainedFromMs: Math.min(...cutoff), points };
  }

  /** Walk the retained curve between two times, every observation once. A bucket is read as its
   * minutes for as long as these still hold all of it (a shorter bucket is a tighter bound on a peak), and as
   * its 5 s rows only where the caller asks for a split. A bucket no finer tier covers is handed over
   * whole: the caller decides what may be said about it. The rows are live. Never edit them.
   * It pauses after each day that had to be read from disk. */
  *curve(now: number, from: number, to: number, decide: (row: Readonly<TimeSeriesSlotRecord>, start: number, end: number) => "skip" | "split" | "keep",
    take: (row: Readonly<TimeSeriesSlotRecord>, start: number, end: number) => void): Steps<void> {
    const cutoff = HISTORY_TIERS.map(tier => this.#horizon(tier, now));
    const visit = (level: number, row: TimeSeriesSlotRecord): void => {
      const start = row.epochMs, end = start + HISTORY_STEP[HISTORY_TIERS[level]!];
      const choice = decide(row, start, end);
      if (choice === "skip") return;
      const finest = choice === "split" ? 0 : 1;
      for (let next = level - 1; next >= finest; next--) {
        const tier = HISTORY_TIERS[next]!;
        const parts: TimeSeriesSlotRecord[] = [];
        let seen = 0;
        for (let t = Math.max(start, cutoff[next]!); t < end; t += HISTORY_STEP[tier]) {
          const part = this.#get(tier, t);
          if (part) { parts.push(part); seen += readingCount(part); }
        }
        if (seen >= readingCount(row)) {
          for (const part of parts) visit(next, part);
          return;
        }
      }
      take(row, start, end);
    };
    // As in query(): the coarsest rows first, then what a longer-lived finer tier holds before them.
    let stop = to;
    for (let i = HISTORY_TIERS.length - 1; i >= 0 && stop > from; i--) {
      const tier = HISTORY_TIERS[i]!, step = HISTORY_STEP[tier];
      for (const block of this.#levels[tier].values()) {
        if (block.start >= stop || block.start + HISTORY_SHARD[tier] <= from) continue;
        for (const row of this.#rows(block).values()) {
          if (row.epochMs < cutoff[i]! || row.epochMs >= stop || row.epochMs + step <= from) continue;
          const before = this.#reads;
          visit(i, row);
          if (this.#reads !== before) yield;
        }
      }
      stop = Math.min(stop, cutoff[i]!);
    }
  }

  /** The local calendar years with a retained curve in a category still switched on. A bucket
   * across New Year belongs to neither. */
  curveYears(now: number): Set<number> {
    const years = new Set<number>();
    const { categories } = this.#policy;
    for (const tier of ["hour", "day"] as const) {
      const cutoff = this.#horizon(tier, now);
      for (const block of this.#levels[tier].values()) for (const row of this.#rows(block).values()) {
        if (row.epochMs < cutoff || row.epochMs > now) continue;
        if (!(["traffic", "signal", "router"] as const).some(k => categories[k] && channels[k].some(c => row[c].count))) continue;
        const year = new Date(row.epochMs).getFullYear();
        if (new Date(Math.min(now, row.epochMs + HISTORY_STEP[tier] - 1)).getFullYear() === year) years.add(year);
      }
    }
    return years;
  }

  toSnapshot(nowMs = Date.now()): SerializedTimeSeriesSnapshot {
    const rows = (tier: HistoryTier) => {
      const start = this.#horizon(tier, nowMs);
      const result: TimeSeriesSlotRecord[] = [];
      for (const block of this.#levels[tier].values()) {
        if (block.start + HISTORY_SHARD[tier] <= start) continue;
        for (const row of this.#rows(block).values()) if (row.epochMs >= start) result.push(cloneSlot(row));
      }
      return result.sort((a, b) => a.epochMs - b.epochMs);
    };
    return {
      schemaVersion: 1, savedAtMs: nowMs, lastClosedMinuteMs: align(this.#lastAcceptedTsMs, COARSE_STEP_MS),
      policy: this.policy, journal: this.journal.snapshot(nowMs), fineSlots: rows("fine"), coarseSlots: rows("minute"), hourSlots: rows("hour"), daySlots: rows("day"),
    };
  }

  /**
   * Returns true after a clock correction. The original blocks can no longer be reused.
   * With `consume` the caller gives the snapshot up: each row leaves it as it is restored, so a long
   * history parsed for this call alone is not held twice while it loads. `stored` are older blocks
   * whose rows stay on disk.
   */
  restoreSnapshot(snapshot: SerializedTimeSeriesSnapshot | null | undefined, consume = false, stored: readonly HistoryBlock[] = []): boolean {
    if (!snapshot || snapshot.schemaVersion !== 1) return false;
    if (snapshot.policy) this.#policy = readHistoryPolicy(snapshot.policy, this.demo);
    const wall = Date.now();
    const latest = wall + MAX_FUTURE_SKEW_MS;
    const saved = Number.isSafeInteger(snapshot.savedAtMs) && snapshot.savedAtMs > 0 ? snapshot.savedAtMs : wall;
    // A previous process may have flushed after the clock stepped back but
    // before collecting enough polls to confirm the correction.
    let corrected = saved > latest || snapshot.lastClosedMinuteMs > latest ||
      [snapshot.journal?.usageHour, snapshot.journal?.usageDay].some(rows => Array.isArray(rows) && rows.some(r => r?.last > latest));
    const asOf = corrected ? wall : saved;
    const restore = (tier: HistoryTier, rows: TimeSeriesSlotRecord[] | undefined) => {
      this.#levels[tier].clear();
      for (const block of stored) if (block.tier === tier) this.#levels[tier].set(block.start, block);
      if (!Array.isArray(rows)) return;
      // Hand old minutes to the new hourly and daily reducers before applying a shorter seed.
      const oldest = !snapshot.hourSlots && tier === "minute"
        ? align(asOf - 720 * HOUR, COARSE_STEP_MS) : this.#horizon(tier, asOf);
      for (const row of consume ? drain(rows) : rows) {
        if (row?.epochMs > latest && Number.isSafeInteger(row.epochMs)) corrected = true;
        const clean = cleanSlot(row, HISTORY_STEP[tier], latest);
        if (!clean || clean.epochMs < oldest) continue;
        this.#add(tier, clean, true);
        this.#lastAcceptedTsMs = Math.max(this.#lastAcceptedTsMs, clean.epochMs);
      }
    };
    this.#lastAcceptedTsMs = 0;
    this.#loaded.clear();
    this.#recent = null;
    restore("fine", snapshot.fineSlots);
    restore("minute", snapshot.coarseSlots);
    restore("hour", snapshot.hourSlots);
    restore("day", snapshot.daySlots);
    if (!snapshot.hourSlots || !snapshot.daySlots) this.#fillMissingParents();
    this.journal.restore(snapshot.journal, this.#policy, asOf);
    this.#backwardRejects = 0;
    // An hour or day whose start precedes the correction can still include
    // future samples. Rebuild it from the surviving smaller intervals.
    if (corrected) this.#rewind(wall);
    this.#expire(asOf);
    return corrected;
  }
}
