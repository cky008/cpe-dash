import { AtomicFileWriter, type StorageCipher, assertKnownDataFormat } from "./encrypted-file.ts";
import type { SerializedTimeSeriesSnapshot } from "./timeseries.ts";

/** The format `timeseries.json` is written in. */
export const TIMESERIES_FORMAT = 1;

/**
 * How the time series is compressed before it is encrypted: the daemon gzips it off the main thread
 * (`src/timeseries-gzip.ts`); the live demo, which has no zlib, stores it as it is.
 */
export interface TimeSeriesCompression {
  /** The text, compressed and base64-encoded. */
  compress(text: string): Promise<string>;
  decompress(base64: string): string;
}

interface TimeSeriesFile {
  format: number;
  /** The snapshot's JSON, gzipped and base64-encoded. */
  gzip?: string;
  /** The snapshot as it is (no compression available). */
  snapshot?: SerializedTimeSeriesSnapshot;
}

/** What the monitor needs of the time series' own store. */
export interface TimeSeriesStore {
  load(): SerializedTimeSeriesSnapshot | null;
  save(snapshot: () => SerializedTimeSeriesSnapshot): Promise<void>;
}

/**
 * The time series' own encrypted file (`timeseries.json` beside `state.json`), written only by the
 * monitor's periodic flush and at shutdown. Kept in `state.json`, its several megabytes were
 * serialized and encrypted on the main thread, and written, at every save of the state (an alert,
 * the breaker, self-healing); compressed, the file is about a tenth of that.
 */
export class EncryptedTimeSeriesStore implements TimeSeriesStore {
  readonly filePath: string;
  #cipher: StorageCipher;
  readonly #compression: TimeSeriesCompression | null;
  readonly #writer: AtomicFileWriter;
  /** Saves run one after another, so an older snapshot compressed late never lands after a newer one. */
  #saving: Promise<void> = Promise.resolve();

  constructor(opts: { filePath: string; cipher: StorageCipher; compression?: TimeSeriesCompression | null }) {
    this.filePath = opts.filePath;
    this.#cipher = opts.cipher;
    this.#compression = opts.compression ?? null;
    this.#writer = new AtomicFileWriter(opts.filePath);
  }

  rotateEncryptionKey(cipher: StorageCipher): void {
    this.#cipher = cipher;
  }

  /** The saved snapshot (`null`: none, or none this process can read; an undecryptable file is moved aside). */
  load(): SerializedTimeSeriesSnapshot | null {
    const doc = this.#cipher.readJsonFileOrQuarantine<Partial<TimeSeriesFile>>(this.filePath);
    assertKnownDataFormat(this.filePath, doc?.format, TIMESERIES_FORMAT);
    if (!doc) return null;
    if (typeof doc.gzip === "string") {
      if (!this.#compression) return null;
      try {
        return JSON.parse(this.#compression.decompress(doc.gzip)) as SerializedTimeSeriesSnapshot;
      } catch {
        return null;
      }
    }
    return doc.snapshot ?? null;
  }

  /** Save the snapshot `snapshot` gives when this save's turn comes. */
  save(snapshot: () => SerializedTimeSeriesSnapshot): Promise<void> {
    const run = async (): Promise<void> => {
      const taken = snapshot();
      const compression = this.#compression;
      const doc: TimeSeriesFile = compression
        ? { format: TIMESERIES_FORMAT, gzip: await compression.compress(JSON.stringify(taken)) }
        : { format: TIMESERIES_FORMAT, snapshot: taken };
      await this.#writer.write(() => this.#cipher.serializeJson(doc));
    };
    const next = this.#saving.then(run, run);
    this.#saving = next.catch(() => undefined);
    return next;
  }
}
