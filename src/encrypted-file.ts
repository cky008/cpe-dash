import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const ENVELOPE_MAGIC = "cpe-dash-aes-256-gcm-v1";
const AAD_BYTES = Buffer.from(ENVELOPE_MAGIC, "utf8");
const MASTER_KDF_SALT = Buffer.from("cpe-dash-kdf-master-v1", "utf8");
const HKDF_INFO = Buffer.from("cpe-dash-at-rest-subkey-v1", "utf8");

export interface EncryptedFileEnvelope {
  __encrypted: typeof ENVELOPE_MAGIC;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

const masterKeyCache = new Map<string, Buffer>();

function deriveMasterKey(secret: string): Buffer {
  const cached = masterKeyCache.get(secret);
  if (cached) return cached;
  const derived = crypto.scryptSync(Buffer.from(secret, "utf8"), MASTER_KDF_SALT, 32, {
    N: 16384,
    r: 8,
    p: 1,
  });
  masterKeyCache.set(secret, derived);
  return derived;
}

/**
 * A store that parses as JSON but is not an encrypted envelope (written before encryption was required): its content,
 * or `null` for an envelope or a missing or unparsable file. A keyed cipher refuses such a store, so `cpe-dash doctor`
 * reports it and `cpe-dash rekey --plaintext` encrypts it when the owner says it is theirs.
 */
export function readPlaintextStore(filePath: string): { data: unknown } | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return isEncryptedEnvelope(parsed) ? null : { data: parsed };
  } catch {
    return null;
  }
}

/**
 * A store read with a key that turned out not to be encrypted. Plain JSON was the way in from before encryption was
 * required; trusted now, anyone able to write the data directory could plant a store (a console password of their own).
 */
export class PlaintextStoreError extends Error {
  constructor() {
    super("stored without encryption, which FengSui does not read while DATA_ENCRYPTION_KEY is set (cpe-dash doctor reports it, cpe-dash rekey --plaintext encrypts it)");
    this.name = "PlaintextStoreError";
  }
}

function isEncryptedEnvelope(val: unknown): val is EncryptedFileEnvelope {
  if (!val || typeof val !== "object") return false;
  const obj = val as Record<string, unknown>;
  return (
    obj.__encrypted === ENVELOPE_MAGIC &&
    typeof obj.salt === "string" &&
    typeof obj.iv === "string" &&
    typeof obj.tag === "string" &&
    typeof obj.ciphertext === "string"
  );
}

/**
 * Authenticated AES-256-GCM at-rest JSON storage cipher for `cpe-dash`.
 *
 * - Stretches the master secret via `scrypt` (`N=16384, r=8, p=1`).
 * - Derives a unique per-write 256-bit subkey via `HKDF-SHA256` with a fresh 16-byte salt.
 * - Encrypts with `aes-256-gcm` using a fresh 12-byte random IV and envelope magic AAD.
 * - Atomically writes `0o600` files via temp-file rename.
 */
/**
 * A data file written by a newer FengSui. Loading it would keep only what this version knows and the
 * next save would overwrite the rest, so the daemon refuses to start instead (e.g. after a downgrade).
 */
export class DataFormatTooNewError extends Error {
  readonly filePath: string;
  readonly found: number;
  readonly supported: number;

  constructor(filePath: string, found: number, supported: number) {
    super(
      `${path.basename(filePath)} was written by a newer FengSui (data format ${found}; this version reads up to ${supported}). ` +
        "Refusing to start rather than overwrite it: run the newer version again, or restore a backup made with this one."
    );
    this.name = "DataFormatTooNewError";
    this.filePath = filePath;
    this.found = found;
    this.supported = supported;
  }
}

/** Throw `DataFormatTooNewError` when a stored format number is above the one this version reads. */
export function assertKnownDataFormat(filePath: string, found: unknown, supported: number): void {
  if (typeof found === "number" && Number.isInteger(found) && found > supported) {
    throw new DataFormatTooNewError(filePath, found, supported);
  }
}

export class StorageCipher {
  readonly enabled: boolean;
  readonly #masterKey: Buffer | null;

  constructor(secret: string, allowDisabled = false) {
    if (!secret || !secret.trim()) {
      if (allowDisabled) {
        this.enabled = false;
        this.#masterKey = null;
        return;
      }
      throw new Error("StorageCipher requires a non-empty secret key");
    }
    this.enabled = true;
    this.#masterKey = deriveMasterKey(secret);
  }

  static fromSecret(secret?: string): StorageCipher {
    return new StorageCipher(secret ?? "", true);
  }

  encryptObject(data: unknown): EncryptedFileEnvelope {
    if (!this.enabled || !this.#masterKey) {
      throw new Error("StorageCipher is not enabled");
    }
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const subKey = Buffer.from(crypto.hkdfSync("sha256", this.#masterKey, salt, HKDF_INFO, 32));

    const plainBytes = Buffer.from(JSON.stringify(data), "utf8");
    const cipher = crypto.createCipheriv("aes-256-gcm", subKey, iv);
    cipher.setAAD(AAD_BYTES);
    const ciphertext = Buffer.concat([cipher.update(plainBytes), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      __encrypted: ENVELOPE_MAGIC,
      salt: salt.toString("hex"),
      iv: iv.toString("hex"),
      tag: tag.toString("hex"),
      ciphertext: ciphertext.toString("base64"),
    };
  }

  decryptEnvelope<T = unknown>(envelope: EncryptedFileEnvelope): T {
    if (!this.enabled || !this.#masterKey) {
      throw new Error(
        "Cannot decrypt encrypted storage file without DATA_ENCRYPTION_KEY / CPE_PASSWORD"
      );
    }
    const salt = Buffer.from(envelope.salt, "hex");
    const iv = Buffer.from(envelope.iv, "hex");
    const tag = Buffer.from(envelope.tag, "hex");
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");
    // What `encryptObject` writes, exactly: GCM would check a shortened tag only as far as it goes (Node 22 accepts one)
    if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) {
      throw new Error("Encrypted storage envelope is malformed: its salt, IV or tag does not have the length FengSui writes");
    }

    const subKey = Buffer.from(crypto.hkdfSync("sha256", this.#masterKey, salt, HKDF_INFO, 32));
    const decipher = crypto.createDecipheriv("aes-256-gcm", subKey, iv);
    decipher.setAAD(AAD_BYTES);
    decipher.setAuthTag(tag);
    const plainBytes = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plainBytes.toString("utf8")) as T;
  }

  readJsonFile<T = unknown>(filePath: string): T | null {
    if (!fs.existsSync(filePath)) return null;
    return this.#parseDocument<T>(fs.readFileSync(filePath, "utf8"));
  }

  #parseDocument<T>(rawText: string): T {
    const parsed: unknown = JSON.parse(rawText);
    if (isEncryptedEnvelope(parsed)) {
      return this.decryptEnvelope<T>(parsed);
    }
    // Only a cipher without a key (tests, tools) takes plain JSON; with one it is refused and moved aside like a
    // store under another key
    if (this.enabled) throw new PlaintextStoreError();
    return parsed as T;
  }

  /**
   * Read a JSON document; if its content cannot be decrypted or parsed (e.g. `DATA_ENCRYPTION_KEY`
   * rotated, or plain JSON while a key is set), rename it to `<file>.unreadable-<ts>` instead of
   * crash-looping and return `null`.
   * A failure to read the file at all (`EACCES` after a container UID change, `EISDIR`, `EIO`) says
   * nothing about its content and is thrown: moving it aside would silently start the store empty.
   */
  readJsonFileOrQuarantine<T = unknown>(filePath: string): T | null {
    if (!fs.existsSync(filePath)) return null;
    const rawText = fs.readFileSync(filePath, "utf8");
    try {
      return this.#parseDocument<T>(rawText);
    } catch {
      try {
        fs.renameSync(filePath, `${filePath}.unreadable-${Date.now()}`);
      } catch {
        // Ignore rename failure on read-only/missing file
      }
      return null;
    }
  }

  /** Serialize `data` as the on-disk document (encrypted envelope when the cipher is enabled). */
  serializeJson(data: unknown): string {
    return this.enabled ? JSON.stringify(this.encryptObject(data), null, 2) : JSON.stringify(data, null, 2);
  }

  writeJsonFile(filePath: string, data: unknown): void {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const suffix = crypto.randomBytes(4).toString("hex");
    const tmpFile = `${filePath}.${process.pid}.${suffix}.tmp`;
    // On disk before it takes the old file's place, as AtomicFileWriter does (restore and rekey write through here)
    const fd = fs.openSync(tmpFile, "w", 0o600);
    try {
      fs.writeFileSync(fd, this.serializeJson(data), "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpFile, filePath);
  }
}

/**
 * Files `readJsonFileOrQuarantine` moved aside (`<file>.unreadable-<ms>`) at or after `sinceMs`, as
 * file names. Lets the daemon report a quarantine instead of silently starting a store empty.
 */
export function quarantinedSince(filePath: string, sinceMs: number): string[] {
  const prefix = `${path.basename(filePath)}.unreadable-`;
  let names: string[];
  try {
    names = fs.readdirSync(path.dirname(filePath));
  } catch {
    return [];
  }
  return names.filter((name) => name.startsWith(prefix) && Number(name.slice(prefix.length)) >= sinceMs).sort();
}

const writeFailureListeners = new Set<(filePath: string, err: unknown) => void>();

/**
 * Hear about saves that failed (a full or read-only data volume, a UID change). The stores keep the
 * change in memory and most callers save in the background and ignore the rejection, so this is
 * where a failure gets said. Returns the function that stops listening.
 */
export function onStorageWriteFailure(listener: (filePath: string, err: unknown) => void): () => void {
  writeFailureListeners.add(listener);
  return () => {
    writeFailureListeners.delete(listener);
  };
}

/** A composite store can also fail before any file is handed to its writer. */
export function reportStorageWriteFailure(filePath: string, err: unknown): void {
  for (const listener of writeFailureListeners) {
    try {
      listener(filePath, err);
    } catch {
      // A listener never changes the outcome of the save
    }
  }
}

/**
 * Crash-safe async writer for one file (`0600` temp file + `fsync` + atomic `rename`).
 * One write runs at a time, and the calls made while it runs are coalesced into one write after it,
 * with the newest call's `serialize` (each serializes the whole store as it is then, so it holds
 * everything the earlier ones did): five saves in a row cost two writes, not five. Each call settles
 * once a write that started after it ends. `serialize` runs when the write actually starts, so it
 * uses the store and the cipher as they are at that moment.
 */
export class AtomicFileWriter {
  readonly filePath: string;
  #inflight = false;
  #pending: { serialize: () => string; waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }> } | null = null;

  readonly #ownerReportsFailures: boolean;

  constructor(filePath: string, options?: { ownerReportsFailures: true }) {
    this.filePath = filePath;
    this.#ownerReportsFailures = options?.ownerReportsFailures === true;
  }

  write(serialize: () => string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.#pending) {
        this.#pending.serialize = serialize;
        this.#pending.waiters.push({ resolve, reject });
      } else {
        this.#pending = { serialize, waiters: [{ resolve, reject }] };
      }
      // On a later tick, as before: the calls of this one coalesce, and the caller's next statements run first
      queueMicrotask(() => void this.#pump());
    });
  }

  async #pump(): Promise<void> {
    if (this.#inflight || !this.#pending) return;
    const job = this.#pending;
    this.#pending = null;
    this.#inflight = true;
    try {
      await this.#writeOnce(job.serialize);
      for (const waiter of job.waiters) waiter.resolve();
    } catch (err) {
      if (!this.#ownerReportsFailures) reportStorageWriteFailure(this.filePath, err);
      for (const waiter of job.waiters) waiter.reject(err);
    } finally {
      this.#inflight = false;
      void this.#pump();
    }
  }

  async #writeOnce(serialize: () => string): Promise<void> {
    const serialized = serialize();
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmpFile = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      const handle = await fsp.open(tmpFile, "w", 0o600);
      try {
        await handle.writeFile(serialized, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fsp.rename(tmpFile, this.filePath);
    } catch (err) {
      await fsp.rm(tmpFile, { force: true }).catch(() => undefined);
      throw err;
    }
  }
}

export interface FileLockHandle {
  readonly path: string;
  release(): void;
}

export type FileLockResult = { ok: true; lock: FileLockHandle } | { ok: false; heldByPid: number | null };

function errnoCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : undefined;
}

/** A lock's content: the owner's PID on the first line, then (on Linux) what started it. */
function readLock(lockPath: string): { pid: number | null; identity: string | null } {
  let text: string;
  try {
    text = fs.readFileSync(lockPath, "utf8");
  } catch {
    return { pid: null, identity: null };
  }
  const [first = "", second = ""] = text.split("\n");
  const pid = Number(first.trim());
  return { pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null, identity: second.trim() || null };
}

function readLockPid(lockPath: string): number | null {
  return readLock(lockPath).pid;
}

/**
 * What tells one run of a process from a later process that got the same PID: this boot's id and the
 * process's start time in clock ticks (`/proc`, Linux only; `null` elsewhere or when it cannot be read).
 */
export function processStartIdentity(pid: number, readFile: (file: string) => string = (file) => fs.readFileSync(file, "utf8")): string | null {
  try {
    const bootId = readFile("/proc/sys/kernel/random/boot_id").trim();
    const stat = readFile(`/proc/${pid}/stat`);
    // After the command name in parentheses (which may hold spaces): field 3 onwards; the start time is field 22
    const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
    return /^[0-9a-f-]{8,64}$/i.test(bootId) && /^\d+$/.test(startTicks) ? `${bootId}/${startTicks}` : null;
  } catch {
    return null;
  }
}

/** How long an empty lock counts as one another process is still writing its PID into. */
const LOCK_WRITE_GRACE_MS = 2000;

/** An empty lock created moments ago: another process opened it and has not written its PID yet. */
function isLockBeingWritten(lockPath: string): boolean {
  try {
    const stat = fs.statSync(lockPath);
    return stat.size === 0 && Date.now() - stat.mtimeMs < LOCK_WRITE_GRACE_MS;
  } catch {
    return false;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errnoCode(err) === "EPERM";
  }
}

/**
 * The other live process that holds a lock, or `null` (no lock, a dead or unreadable PID, our own PID, or a
 * PID that now belongs to a process started after the lock was written: after a power cut or `kill -9`
 * outside Docker, the PID can be reused by an unrelated process, which must not keep the daemon from starting).
 */
export function liveLockHolder(lockPath: string): number | null {
  const { pid, identity } = readLock(lockPath);
  if (pid === null || pid === process.pid || !isProcessAlive(pid)) return null;
  if (identity !== null) {
    const now = processStartIdentity(pid);
    if (now !== null && now !== identity) return null;
  }
  return pid;
}

/**
 * Advisory single-owner lock (`<file>.lock` holding the owner PID and, on Linux, its start identity, mode
 * 0600) so two FengSui processes never write the same encrypted store. A lock whose PID is dead, unreadable,
 * equal to our own (a restarted container reusing its PID) or now another process's is stale and taken over; an empty one created
 * moments ago is not (another process is still writing its PID into it).
 */
export function tryAcquireFileLock(lockPath: string): FileLockResult {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        const identity = processStartIdentity(process.pid);
        fs.writeSync(fd, identity ? `${process.pid}\n${identity}\n` : `${process.pid}\n`);
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        ok: true,
        lock: {
          path: lockPath,
          release: () => {
            if (released) return;
            released = true;
            if (readLockPid(lockPath) === process.pid) fs.rmSync(lockPath, { force: true });
          },
        },
      };
    } catch (err) {
      if (errnoCode(err) !== "EEXIST") throw err;
      const holder = liveLockHolder(lockPath);
      if (holder !== null) return { ok: false, heldByPid: holder };
      const pid = readLockPid(lockPath);
      // Two processes starting together: the other one's lock is not stale just because its PID is not in yet
      if (pid === null && isLockBeingWritten(lockPath)) return { ok: false, heldByPid: null };
      fs.rmSync(lockPath, { force: true });
    }
  }
  return { ok: false, heldByPid: readLockPid(lockPath) };
}
