import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { StorageCipher, assertKnownDataFormat, liveLockHolder, readPlaintextStore, tryAcquireFileLock } from "./encrypted-file.ts";
import { gzipTimeSeries } from "./timeseries-gzip.ts";
import { type SerializedTimeSeriesSnapshot, validLegacySeries } from "./timeseries.ts";
import { historyLimits } from "./history-retention.ts";
import { YEAR_ARCHIVE_VERSION, verifyYearArchive } from "./year-archive.ts";
import { type HistoryPart, HISTORY_PART_VERSION, TIMESERIES_FORMAT, hasHistoryParts, historyParts, isHistoryPart, partPath, readHistoryPart } from "./timeseries-store.ts";
import type { AppConfig } from "./types.ts";
import { FENGSUI_VERSION } from "./version.ts";

/**
 * Offline maintenance for the data directory: `cpe-dash doctor`, `backup`, `restore` and `rekey`.
 * None of them talks to the CPE. `restore` and `rekey` take the daemon's data-directory lock, so
 * they refuse to run next to a live daemon; `doctor` and `backup` only read.
 */

type DataConfig = Pick<AppConfig, "stateFile" | "smsFile" | "contactsFile" | "telegramStateFile" | "settingsFile" | "auditFile" | "yearReportsFile" | "timeseriesFile" | "dataEncryptionKey">;

export interface DataFileReport {
  name: string;
  path: string;
  status: "missing" | "ok" | "plaintext" | "undecryptable" | "too-new" | "damaged";
  /** The stored format number (`schemaVersion` of state.json, `format` of settings / audit, `version` elsewhere). */
  format: number | null;
  /** Copies moved aside after a failed decryption (`<name>.unreadable-<ms>`), newest first. */
  quarantined: string[];
  /** Those of them stored without encryption (moved aside for that, not for a key mismatch). */
  quarantinedPlaintext: string[];
}

export interface DoctorCheck {
  level: "ok" | "info" | "warn" | "error";
  label: string;
  hint?: string;
}

export class DataDirectoryBusyError extends Error {
  constructor(lockPath: string, pid: number | null) {
    super(`The FengSui daemon (pid ${pid ?? "unknown"}) holds ${lockPath}: stop it first (docker compose stop), then run this command`);
    this.name = "DataDirectoryBusyError";
  }
}

/** The encrypted stores of a data directory and the format each currently writes. */
function dataFiles(config: DataConfig, parts: readonly string[] = []): Array<{ path: string; formatKey: "schemaVersion" | "version" | "format"; supported: number }> {
  return [
    { path: config.stateFile, formatKey: "schemaVersion", supported: 1 },
    { path: config.smsFile, formatKey: "version", supported: 1 },
    { path: config.contactsFile, formatKey: "version", supported: 1 },
    { path: config.telegramStateFile, formatKey: "version", supported: 1 },
    { path: config.settingsFile, formatKey: "format", supported: 1 },
    { path: config.auditFile, formatKey: "format", supported: 1 },
    { path: config.yearReportsFile, formatKey: "version", supported: YEAR_ARCHIVE_VERSION },
    ...parts.map(file => ({ path: file, formatKey: "version" as const, supported: HISTORY_PART_VERSION })),
    { path: config.timeseriesFile, formatKey: "format", supported: TIMESERIES_FORMAT },
  ];
}

/** Backups are flat and portable to case-insensitive filesystems. Reserve even
 * currently missing stores so restoring a subset cannot select a different target. */
function checkBackupNames(config: DataConfig): void {
  const base = (file: string) => path.basename(file).normalize("NFC").toLowerCase();
  const names = new Set(["manifest.json"]);
  const index = base(config.timeseriesFile);
  for (const file of dataFiles(config)) {
    const name = base(file.path);
    if (!name || names.has(name) || isHistoryPart(index, name)) {
      throw new Error("Duplicate or reserved data file name. Choose distinct basenames for all configured stores.");
    }
    names.add(name);
  }
}

function embeddedHistory(state: unknown): state is { timeseries: SerializedTimeSeriesSnapshot } {
  const record = state as { schemaVersion?: number; timeseries?: unknown } | null;
  if (record?.timeseries == null) return false;
  if (record.schemaVersion !== 1 || !validLegacySeries(record.timeseries)) throw new Error("Invalid embedded history in state backup");
  return true;
}

/** Older releases saved the whole ring in one file. Check its contents before
 * allowing a restore, key change or deletion of earlier backups. */
function checkSingleHistory(data: unknown): void {
  if (data == null) return;
  const legacy = data as { format?: number; gzip?: string; snapshot?: unknown };
  if (legacy.format === TIMESERIES_FORMAT) return;
  try {
    const snapshot: unknown = typeof legacy.gzip === "string"
      ? JSON.parse(gzipTimeSeries.decompress(legacy.gzip, historyLimits().maxPlainBytes)) : legacy.snapshot;
    if (legacy.format === 1 && validLegacySeries(snapshot)) return;
  } catch { /* Report only the kind of store. */ }
  throw new Error("Invalid single-file history in backup or data directory");
}

function quarantinedCopies(filePath: string, strict = false): string[] {
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.unreadable-`;
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
      .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

function tryRead(cipher: StorageCipher, filePath: string): { ok: true; data: unknown } | { ok: false } {
  try {
    return { ok: true, data: cipher.readJsonFile<unknown>(filePath) };
  } catch {
    return { ok: false };
  }
}

/** Restore can replace a damaged index. Only retire parts that a readable index identifies. */
function previousHistoryFiles(index: string, cipher: StorageCipher): string[] {
  try {
    return historyParts(cipher.readJsonFile(index)).map(p => partPath(index, p.id));
  } catch { return []; }
}

function formatOf(data: unknown, key: string): number | null {
  if (!data || typeof data !== "object") return null;
  const value = (data as Record<string, unknown>)[key];
  return typeof value === "number" ? value : null;
}

export function inspectDataFiles(config: DataConfig): DataFileReport[] {
  const cipher = new StorageCipher(config.dataEncryptionKey);
  const index = tryRead(cipher, config.timeseriesFile);
  const parts = new Map<string, HistoryPart>();
  let indexDamaged = false;
  if (index.ok) {
    try {
      checkSingleHistory(index.data);
      for (const p of historyParts(index.data)) parts.set(partPath(config.timeseriesFile, p.id), p);
    } catch { indexDamaged = true; }
  }
  return dataFiles(config, [...parts.keys()]).map((file) => {
    const quarantined = quarantinedCopies(file.path);
    const dir = path.dirname(file.path);
    const quarantinedPlaintext = quarantined.filter((copy) => readPlaintextStore(path.join(dir, copy)) !== null);
    const base = { name: path.basename(file.path), path: file.path, quarantined, quarantinedPlaintext };
    if (!fs.existsSync(file.path)) return { ...base, status: "missing", format: null };
    const plain = readPlaintextStore(file.path);
    if (plain) return { ...base, status: "plaintext", format: formatOf(plain.data, file.formatKey) };
    const read = file.path === config.timeseriesFile ? index : tryRead(cipher, file.path);
    if (!read.ok) return { ...base, status: "undecryptable", format: null };
    const format = formatOf(read.data, file.formatKey);
    if (format !== null && format > file.supported) return { ...base, status: "too-new", format };
    if (file.path === config.timeseriesFile && indexDamaged) return { ...base, status: "damaged", format };
    const part = parts.get(file.path);
    try {
      if (file.path === config.stateFile) embeddedHistory(read.data);
      if (part) readHistoryPart(file.path, part, cipher, gzipTimeSeries);
      if (file.path === config.yearReportsFile) verifyYearArchive(read.data, fs.statSync(file.path).size, gzipTimeSeries);
    } catch { return { ...base, status: "damaged", format }; }
    return { ...base, status: "ok", format };
  });
}

async function portFree(host: string, port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
}

export interface DoctorOptions {
  /** Startup notices (secrets that fall back to CPE_PASSWORD), reported as warnings. */
  notices: ReadonlyArray<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** More backups than this in `data/backups/`, or more bytes, draw a warning to prune them (`backup --keep`). */
export const MANY_BACKUPS = 30;
export const MANY_BACKUP_BYTES = 200 * 1024 * 1024;
/** Copies of the stores kept aside (moved aside, replaced by a restore or a rekey) older than this are listed. */
export const OLD_COPY_MS = 30 * 24 * 60 * 60 * 1000;

const BACKUP_FOLDER = /^fengsui-backup-\d{8}T\d{6}Z$/;
const KEPT_ASIDE = /\.(?:unreadable|before-restore|replaced|recovered)-(\d+)$/;

/** The backups `backup` made in `outDir` (folders it named, holding a manifest), newest first. */
export function listBackups(outDir: string): string[] {
  try {
    return fs
      .readdirSync(outDir)
      .filter((name) => BACKUP_FOLDER.test(name) && fs.existsSync(path.join(outDir, name, "manifest.json")))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

/** Delete all but the newest `keep` backups in `outDir`; anything else in the folder is left alone. */
export function pruneBackups(outDir: string, keep: number, checked?: ReadonlySet<string>): string[] {
  if (!Number.isSafeInteger(keep) || keep < 1) throw new Error(`Keep at least one backup (got ${keep})`);
  const removed = listBackups(outDir).slice(keep).filter(name => !checked || checked.has(name));
  for (const name of removed) fs.rmSync(path.join(outDir, name), { recursive: true, force: true });
  return removed;
}

function folderBytes(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile()) total += fs.statSync(path.join(dir, entry.name)).size;
  }
  return total;
}

function mib(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** Copies of the stores kept beside them (`<store>.<label>-<ms>`) for longer than OLD_COPY_MS, oldest first. */
function oldCopies(config: DataConfig, now: number): string[] {
  const names = new Set(dataFiles(config).map((file) => path.basename(file.path)));
  const dir = path.dirname(config.stateFile);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .map((name) => ({ name, match: KEPT_ASIDE.exec(name) }))
    .filter(({ name, match }) => match !== null && (names.has(name.slice(0, match.index)) || isHistoryPart(path.basename(config.timeseriesFile), name.slice(0, match.index))) && now - Number(match[1]) > OLD_COPY_MS)
    .sort((a, b) => Number(a.match?.[1]) - Number(b.match?.[1]))
    .map(({ name }) => name);
}

/** Offline health report: configuration, data directory, stores and the running daemon. Never logs in. */
export async function runDoctor(config: AppConfig, opts: DoctorOptions): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [{ level: "ok", label: `configuration loaded (FengSui ${FENGSUI_VERSION}, router ${new URL(config.cpeUrl).host})` }];
  for (const notice of opts.notices) checks.push({ level: "warn", label: notice });

  const dataDir = path.dirname(config.stateFile);
  if (!fs.existsSync(dataDir)) {
    checks.push({ level: "info", label: `data directory ${dataDir} does not exist yet (created on first start)` });
  } else {
    try {
      fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
      const mode = fs.statSync(dataDir).mode & 0o777;
      checks.push(
        mode & 0o077
          ? { level: "warn", label: `data directory ${dataDir} is readable by others (mode ${mode.toString(8)})`, hint: `chmod 700 ${dataDir}` }
          : { level: "ok", label: `data directory ${dataDir} is private and writable` }
      );
    } catch {
      checks.push({ level: "error", label: `data directory ${dataDir} is not readable and writable by uid ${process.getuid?.() ?? "?"}`, hint: "set PUID / PGID to the owner of ./data" });
    }
  }

  const pid = liveLockHolder(`${config.stateFile}.lock`);
  if (pid !== null) {
    checks.push({ level: "info", label: `daemon running (pid ${pid})` });
    if (config.webEnabled) {
      try {
        const res = await (opts.fetchImpl ?? fetch)(`http://127.0.0.1:${config.webPort}/api/health`, { redirect: "error", signal: AbortSignal.timeout(3000) });
        const body = (await res.json()) as { version?: unknown; uptimeSec?: unknown; busySec?: unknown };
        if (res.status === 503) {
          checks.push({ level: "warn", label: `daemon answers on port ${config.webPort}, but one task has held its router queue for ${String(body.busySec)} s`, hint: "restart the daemon and send its logs with an issue" });
        } else {
          checks.push({ level: "ok", label: `daemon answers on port ${config.webPort} (version ${String(body.version)}, up ${String(body.uptimeSec)} s)` });
        }
      } catch {
        checks.push({ level: "warn", label: `daemon holds the data directory but does not answer on 127.0.0.1:${config.webPort}`, hint: "check its logs" });
      }
    }
  } else {
    checks.push({ level: "info", label: "daemon not running" });
    if (config.webEnabled && !(await portFree(config.webHost, config.webPort))) {
      checks.push({ level: "error", label: `port ${config.webPort} is taken by another program`, hint: "set WEB_PORT or stop that program" });
    }
  }

  const files = config.dataEncryptionKey.trim() ? inspectDataFiles(config) : [];
  if (files.length === 0) {
    checks.push({ level: "error", label: "CPE_PASSWORD / DATA_ENCRYPTION_KEY is empty: no store can be decrypted", hint: "set DATA_ENCRYPTION_KEY in .env" });
  }
  for (const file of files) {
    if (file.status === "missing" && file.path === config.timeseriesFile && hasHistoryParts(file.path)) {
      checks.push({ level: "error", label: `${file.name}: missing history index with parts still on disk`, hint: "retain the parts and restore a complete backup" });
    } else if (file.status === "missing" && isHistoryPart(config.timeseriesFile, file.path)) {
      checks.push({ level: "error", label: `${file.name}: missing history part`, hint: "restore a complete backup" });
    } else if (file.status === "missing") checks.push({ level: "info", label: `${file.name}: not created yet` });
    else if (file.status === "ok") checks.push({ level: "ok", label: `${file.name}: decrypts with the current key (format ${file.format ?? "?"})` });
    else if (file.status === "plaintext") checks.push({ level: "error", label: `${file.name}: stored without encryption: FengSui moves it aside at its next start`, hint: PLAINTEXT_HINT });
    else if (file.status === "damaged") checks.push({ level: "error", label: `${file.name}: damaged or mismatched ${file.path === config.yearReportsFile ? "year reports" : "history data"}`, hint: "restore a complete backup" });
    else if (file.status === "too-new") checks.push({ level: "error", label: `${file.name}: written by a newer FengSui (format ${file.format})`, hint: "run the newer version, or restore a backup" });
    else checks.push({ level: "error", label: `${file.name}: cannot be decrypted with the current DATA_ENCRYPTION_KEY`, hint: "put the old key in FENGSUI_OLD_DATA_KEY and run: cpe-dash rekey" });
    const keyMismatch = file.quarantined.filter((copy) => !file.quarantinedPlaintext.includes(copy));
    if (keyMismatch.length > 0) {
      checks.push({ level: "warn", label: `${file.name}: ${keyMismatch.length} copy(ies) moved aside after a key mismatch (${keyMismatch[0]})`, hint: "recover with the old key: cpe-dash rekey" });
    }
    if (file.quarantinedPlaintext.length > 0) {
      checks.push({ level: "warn", label: `${file.name}: ${file.quarantinedPlaintext.length} copy(ies) moved aside for being stored without encryption (${file.quarantinedPlaintext[0]})`, hint: PLAINTEXT_HINT });
    }
  }

  // A backup next to the data it copies goes with it when the disk does: say how many there are and where
  const backupsDir = path.join(dataDir, "backups");
  const backups = listBackups(backupsDir);
  if (backups.length > 0) {
    const bytes = backups.reduce((sum, name) => sum + folderBytes(path.join(backupsDir, name)), 0);
    const label = `${backups.length} backup(s) in ${backupsDir} (${mib(bytes)} MiB, newest ${backups[0]})`;
    checks.push(
      backups.length > MANY_BACKUPS || bytes > MANY_BACKUP_BYTES
        ? { level: "warn", label, hint: "keep the newest few: cpe-dash backup --keep 7" }
        : { level: "info", label, hint: "they are on the same disk as the data: copy them to another one" }
    );
  }
  const old = oldCopies(config, (opts.now ?? Date.now)());
  if (old.length > 0) {
    checks.push({
      level: "info",
      label: `${old.length} copy(ies) of the stores kept aside for more than ${OLD_COPY_MS / 86_400_000} days (oldest ${old[0]})`,
      hint: "delete them once nothing needs them (cpe-dash rekey still recovers a copy moved aside after a key change)",
    });
  }

  if (config.trustedProxies.some((p) => p === "0.0.0.0/0" || p === "::/0")) {
    checks.push({ level: "warn", label: "TRUSTED_PROXIES trusts every address: anyone can forge X-Forwarded-For and dodge the login rate limit" });
  }
  checks.push({
    level: "info",
    label: `MCP: ${config.mcpHttpEnabled ? "on" : "off"}, writes ${config.mcpAllowMutations ? "allowed" : "off"}, access control ${config.mcpAllowAccessControl ? "allowed" : "off"}, SMS ${config.mcpSmsAccess}`,
  });
  checks.push({
    level: "info",
    label: `self-healing: lock rollback ${config.lockRollbackAfterMs > 0 ? `${config.lockRollbackAfterMs / 60_000} min` : "off"}, WAN redial ${config.wanReconnectAfterMs > 0 ? `${config.wanReconnectAfterMs / 60_000} min` : "off"}`,
  });
  return checks;
}

/** A store written without encryption is the owner's own only if they say so: nothing adopts one on its own. */
const PLAINTEXT_HINT = "if it is yours, stop FengSui and run: cpe-dash rekey --plaintext";

export function formatDoctorReport(checks: ReadonlyArray<DoctorCheck>): string {
  const mark = { ok: "✓", info: "·", warn: "!", error: "✗" } as const;
  return checks.map((c) => `${mark[c.level]} ${c.label}${c.hint ? `\n    → ${c.hint}` : ""}`).join("\n");
}

function sha256(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

export interface BackupManifest {
  format: 1;
  createdAtIso: string;
  fengsuiVersion: string;
  files: Array<{ name: string; bytes: number; sha256: string }>;
}

/** Compare old store names with the new backup, including files no longer
 * named by the current configuration. Only parts of the same index rotate. */
function checkEarlierStores(dir: string, names: ReadonlySet<string>, index: string): void {
  let previous: Set<string>;
  try {
    const file = path.join(dir, "manifest.json");
    if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(file).isFile()) throw new Error();
    const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<BackupManifest>;
    if (manifest.format !== 1 || !Array.isArray(manifest.files)) throw new Error();
    previous = new Set(manifest.files.map(entry => {
      if (!entry || typeof entry.name !== "string" || !entry.name || path.basename(entry.name) !== entry.name) throw new Error();
      return entry.name;
    }));
    if (previous.size !== manifest.files.length || fs.readdirSync(dir).some(name => name !== "manifest.json" && !previous.has(name))) throw new Error();
  } catch {
    throw new Error("Cannot verify an earlier backup manifest. Check that backup or omit --keep.");
  }
  for (const name of previous) {
    if (names.has(name) || (names.has(index) && previous.has(index) && isHistoryPart(index, name))) continue;
    throw new Error("A data file in an earlier backup is missing. Check the data directory, or omit --keep.");
  }
}

/**
 * Copy the encrypted stores (still encrypted) into `<outDir>/fengsui-backup-<time>/` with a manifest
 * of sizes and SHA-256 sums. Safe next to a running daemon: every store is replaced atomically. With
 * `keep`, only the newest `keep` backups in `outDir` stay afterwards.
 */
export function backupDataDir(
  config: DataConfig,
  opts: { outDir?: string; now?: () => number; keep?: number } = {}
): { dir: string; manifest: BackupManifest; pruned: string[] } {
  checkBackupNames(config);
  const now = (opts.now ?? Date.now)();
  const outDir = opts.outDir ?? path.join(path.dirname(config.stateFile), "backups");
  const dir = path.join(outDir, `fengsui-backup-${stamp(now)}`);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  const files: BackupManifest["files"] = [];
  const checked = new Set<string>();
  let embedded = false;
  const manifest: BackupManifest = { format: 1, createdAtIso: new Date(now).toISOString(), fengsuiVersion: FENGSUI_VERSION, files };
  const cipher = new StorageCipher(config.dataEncryptionKey);
  const copy = (from: string): string => {
    const name = path.basename(from);
    const target = path.join(dir, name);
    fs.copyFileSync(from, target, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(target, 0o600);
    files.push({ name, bytes: fs.statSync(target).size, sha256: sha256(target) });
    return target;
  };
  try {
    for (const file of dataFiles(config)) {
      if (!fs.existsSync(file.path)) continue;
      if (file.path !== config.timeseriesFile) {
        const target = copy(file.path);
        // A raw copy can help recover a store with another key. It must never
        // displace a usable backup during a retention run.
        if (opts.keep !== undefined) {
          const data = cipher.readJsonFile(target);
          if (!data) throw new Error("Cannot verify a store for backup retention");
          assertKnownDataFormat(target, formatOf(data, file.formatKey), file.supported);
          if (file.path === config.stateFile) embedded = embeddedHistory(data);
          if (file.path === config.yearReportsFile) verifyYearArchive(data, fs.statSync(target).size, gzipTimeSeries);
        }
        continue;
      }
      // The daemon may publish a new index and retire old parts while this command copies them.
      // Retry from a fresh index. Never list or prune based on an incomplete backup.
      for (let attempt = 0; ; attempt++) {
        const first = files.length;
        try {
          const index = copy(file.path);
          const data = cipher.readJsonFile<{format?: number}>(index);
          assertKnownDataFormat(index, data?.format, TIMESERIES_FORMAT);
          if (opts.keep !== undefined) checkSingleHistory(data);
          for (const p of historyParts(data)) {
            const target = copy(partPath(file.path, p.id));
            readHistoryPart(target, p, cipher, gzipTimeSeries);
          }
          break;
        } catch (error) {
          if (attempt >= 2 || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          for (const f of files.splice(first)) fs.rmSync(path.join(dir, f.name), { force: true });
        }
      }
    }
    if (opts.keep !== undefined) {
      // A restart may already have published a fresh, empty store. A valid
      // replacement alone cannot prove the previous generation was recovered.
      if (dataFiles(config).some(file => quarantinedCopies(file.path, true).length)) {
        throw new Error("Cannot prune backups with unreadable stores set aside. Run doctor and check recovery, or omit --keep.");
      }
      if (!files.some(f => f.name === path.basename(config.timeseriesFile)) && hasHistoryParts(config.timeseriesFile)) {
        throw new Error("Missing history index with parts still on disk. Keep earlier backups and run doctor, or omit --keep.");
      }
      if (!files.length) throw new Error("An empty backup cannot replace earlier backups");
      const previous = listBackups(outDir);
      if (previous.length >= opts.keep) {
        if (previous[opts.keep - 1]! > path.basename(dir)) throw new Error("Check the clock before pruning newer backups.");
        // A missing archive is not the same as an explicitly emptied one.
        // Look past intervening partial backups. Compare store names, never
        // individual parts (whose names change with each save). Older backups
        // may carry their only history inside the state file.
        const names = new Set(files.map(f => f.name));
        const indexName = path.basename(config.timeseriesFile);
        const noHistory = !embedded && !names.has(indexName);
        for (const backup of previous.slice(opts.keep - 1)) {
          checkEarlierStores(path.join(outDir, backup), names, indexName);
          checked.add(backup);
          if (noHistory) {
            const file = path.join(outDir, backup, path.basename(config.stateFile));
            if (!fs.existsSync(file)) continue;
            const old = tryRead(cipher, file);
            if (!old.ok || !old.data || embeddedHistory(old.data)) {
              throw new Error("Cannot rule out lost embedded history in an earlier backup. Check the data directory, or omit --keep.");
            }
          }
        }
      }
    }
    fs.writeFileSync(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  // Pruned only once the new backup is complete, so a failed one never costs an old one
  // A concurrent backup may have completed since the earlier directory listing.
  const pruned = opts.keep === undefined ? [] : pruneBackups(outDir, opts.keep, checked);
  return { dir, manifest, pruned };
}

function withDataDirectoryLock<T>(config: DataConfig, work: () => T): T {
  const lockPath = `${config.stateFile}.lock`;
  const acquired = tryAcquireFileLock(lockPath);
  if (!acquired.ok) throw new DataDirectoryBusyError(lockPath, acquired.heldByPid);
  try {
    return work();
  } finally {
    acquired.lock.release();
  }
}

/**
 * Write `data` encrypted under `cipher` to `filePath`, keeping what was there as `<file>.<label>-<time>`. The old
 * store is copied aside and the new one written over it atomically, so a crash or a failed write never leaves
 * `filePath` missing (a missing store would make the daemon start as a fresh install).
 */
export function replaceFile(filePath: string, cipher: StorageCipher, data: unknown, label: string, now: number): string | null {
  let keptAside: string | null = null;
  if (fs.existsSync(filePath)) {
    keptAside = `${filePath}.${label}-${now}`;
    fs.copyFileSync(filePath, keptAside, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(keptAside, 0o600);
  }
  try {
    cipher.writeJsonFile(filePath, data);
  } catch (err) {
    // Nothing was replaced: the copy would only be a duplicate
    if (keptAside) fs.rmSync(keptAside, { force: true });
    throw err;
  }
  return keptAside;
}

/**
 * Put a backup back. The daemon must be stopped. Every file must match its manifest checksum,
 * decrypt with the current key and be in a format this version reads before anything is touched;
 * the files it replaces are kept as `<name>.before-restore-<time>`.
 */
export function restoreDataDir(config: DataConfig, backupDir: string, opts: { now?: () => number } = {}): { restored: string[]; movedAside: string[] } {
  checkBackupNames(config);
  const now = (opts.now ?? Date.now)();
  const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, "manifest.json"), "utf8")) as Partial<BackupManifest>;
  if (manifest.format !== 1 || !Array.isArray(manifest.files)) throw new Error(`${backupDir} has no FengSui backup manifest`);
  const cipher = new StorageCipher(config.dataEncryptionKey);
  const indexName = path.basename(config.timeseriesFile);
  const parts = manifest.files.filter(entry => typeof entry?.name === "string" && isHistoryPart(indexName, entry.name));
  if (new Set(manifest.files.map(e => e.name)).size !== manifest.files.length) throw new Error("Duplicate file in backup manifest");
  const targets = new Map(dataFiles(config, parts.map(p => path.join(path.dirname(config.timeseriesFile), p.name))).map((file) => [path.basename(file.path), file]));
  const plan = manifest.files.map((entry) => {
    const file = targets.get(entry.name);
    if (!file) throw new Error(`${entry.name} is not a FengSui data file`);
    const source = path.join(backupDir, entry.name);
    if (!fs.lstatSync(source).isFile() || fs.statSync(source).size !== entry.bytes || sha256(source) !== entry.sha256) throw new Error(`${entry.name} does not match its checksum in the manifest`);
    if (readPlaintextStore(source)) {
      throw new Error(`${entry.name} is stored without encryption, which FengSui does not read; if it is yours, copy it into the data directory and run cpe-dash rekey --plaintext`);
    }
    const read = tryRead(cipher, source);
    if (!read.ok) throw new Error(`${entry.name} does not decrypt with the current DATA_ENCRYPTION_KEY; set the key the backup was made with`);
    // This version would refuse to start on it: restore it with the version that wrote it
    const format = formatOf(read.data, file.formatKey);
    if (format !== null && format > file.supported) throw new Error(`${entry.name} was written by a newer FengSui (format ${format}); restore this backup with that version`);
    if (file.path === config.yearReportsFile) verifyYearArchive(read.data, entry.bytes, gzipTimeSeries);
    return { target: file.path, data: read.data };
  });
  const index = plan.find(step => step.target === config.timeseriesFile);
  const state = plan.find(step => step.target === config.stateFile);
  const embedded = state && embeddedHistory(state.data) && !index ? state.data.timeseries : null;
  checkSingleHistory(index?.data);
  const expected = historyParts(index?.data);
  // A backup transfers live parts only. It must never authorize removal of
  // some unrelated generation that happens to exist on the destination.
  if (index?.data && typeof index.data === "object") delete (index.data as { retired?: unknown }).retired;
  const included = new Set(parts.map(p => p.name));
  if (included.size !== expected.length) throw new Error("Incomplete or unexpected history parts");
  for (const p of expected) {
    const name = partPath(indexName, p.id);
    if (!included.has(name)) throw new Error("Missing history part");
    readHistoryPart(path.join(backupDir, name), p, cipher, gzipTimeSeries);
  }
  // The index goes into place only after all of the files it names.
  plan.sort((a, b) => Number(a === index) - Number(b === index));
  return withDataDirectoryLock(config, () => {
    const restored: string[] = [];
    const movedAside: string[] = [];
    if (state && !index && !embedded && !fs.existsSync(config.timeseriesFile)) {
      // A partial backup may carry state but no history. Preserve the only
      // current copy even on installations that have not split it out yet.
      const current = tryRead(cipher, config.stateFile);
      if (current.ok && embeddedHistory(current.data)) {
        if (!state.data || typeof state.data !== "object" || Array.isArray(state.data)) throw new Error("Invalid state backup");
        state.data = { ...state.data, timeseries: (current.data as { timeseries: unknown }).timeseries };
      }
    }
    // A standalone index takes precedence over state.json. Publish an embedded
    // backup in the readable single-file format as well. Leftover parts cannot
    // then look like a lost index, even after an interrupted cleanup.
    if (embedded || (state && !index && !fs.existsSync(config.timeseriesFile) && hasHistoryParts(config.timeseriesFile))) {
      if (!state || !embeddedHistory(state.data)) throw new Error("Missing history index. Restore a complete backup with history.");
      plan.push({ target: config.timeseriesFile, data: { format: 1, snapshot: state.data.timeseries } });
    }
    const old = index || embedded ? previousHistoryFiles(config.timeseriesFile, cipher) : [];
    const retire = old
      .filter(file => !included.has(path.basename(file)) && fs.existsSync(file));
    for (const file of retire) {
      const aside = `${file}.before-restore-${now}`;
      fs.copyFileSync(file, aside, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(aside, 0o600);
      movedAside.push(path.basename(aside));
    }
    for (const step of plan) {
      const aside = replaceFile(step.target, cipher, step.data, "before-restore", now);
      if (aside) movedAside.push(path.basename(aside));
      restored.push(path.basename(step.target));
    }
    for (const file of retire) fs.rmSync(file);
    return { restored, movedAside };
  });
}

export interface RekeyResult {
  name: string;
  /** `plaintext`: stored without encryption and left as it is (only `--plaintext` encrypts it). */
  action: "missing" | "already-current" | "encrypted" | "rekeyed" | "recovered" | "plaintext" | "not-decryptable";
  /** For `recovered`: the moved-aside copy that was brought back. */
  source?: string;
}

function recoverySource(file: string, old: StorageCipher | null, plaintext: boolean) {
  for (const copy of quarantinedCopies(file)) {
    const source = path.join(path.dirname(file), copy);
    const plain = readPlaintextStore(source);
    if (plain) {
      if (plaintext) return { copy, source, data: plain.data, plaintext: true };
    } else if (old) {
      const read = tryRead(old, source);
      if (read.ok && read.data !== null) return { copy, source, data: read.data, plaintext: false };
    }
  }
  return null;
}

type RekeyPlan =
  | { action: "missing" | "plaintext" | "not-decryptable" }
  | { action: "already-current" | "encrypted" | "rekeyed"; data: unknown }
  | { action: "recovered"; data: unknown; recovery: NonNullable<ReturnType<typeof recoverySource>> };

/** Choose a source once, so preflight and installation use the same document. */
function planRekey(file: string, current: StorageCipher, old: StorageCipher | null, plaintext: boolean, part = false): RekeyPlan {
  const recovery = part ? null : recoverySource(file, old, plaintext);
  if (recovery) return { action: "recovered", data: recovery.data, recovery };
  if (!fs.existsSync(file)) return { action: "missing" };
  const plain = readPlaintextStore(file);
  if (plain) return plaintext ? { action: "encrypted", data: plain.data } : { action: "plaintext" };
  const read = tryRead(current, file);
  if (read.ok) return { action: "already-current", data: read.data };
  const previous = old ? tryRead(old, file) : null;
  return previous?.ok ? { action: "rekeyed", data: previous.data } : { action: "not-decryptable" };
}

/** A previous interrupted rotation can leave immutable parts readable with different keys. */
function historyForRekey(index: string, current: StorageCipher, old: StorageCipher | null, plaintext: boolean) {
  const plan = planRekey(index, current, old, plaintext);
  const data = "data" in plan ? plan.data : undefined;
  assertKnownDataFormat(index, formatOf(data, "format"), TIMESERIES_FORMAT);
  checkSingleHistory(data);
  const files = historyParts(data).map(p => {
    const file = partPath(index, p.id);
    try { readHistoryPart(file, p, current, gzipTimeSeries); }
    catch (error) {
      if (!old) throw error;
      readHistoryPart(file, p, old, gzipTimeSeries);
    }
    return file;
  });
  return { files, plan };
}

/**
 * Re-encrypt the stores under the current `DATA_ENCRYPTION_KEY`. The daemon must be stopped. For
 * each store, a copy moved aside after a key mismatch that opens with the old key is brought back
 * (the file the daemon started afresh is kept as `<name>.replaced-<time>`); otherwise a store still
 * under the old key is re-encrypted in place. A store written without encryption, or a copy moved
 * aside for that, is encrypted under the current key only with `plaintext` (the owner says it is
 * theirs: a key change never vouches for one), and no unencrypted copy is kept.
 */
export function rekeyDataDir(config: DataConfig, oldKey: string | null, opts: { plaintext?: boolean; now?: () => number } = {}): RekeyResult[] {
  const now = (opts.now ?? Date.now)();
  const current = new StorageCipher(config.dataEncryptionKey);
  const old = oldKey ? new StorageCipher(oldKey) : null;
  return withDataDirectoryLock(config, () => {
    const plaintext = opts.plaintext === true;
    const history = historyForRekey(config.timeseriesFile, current, old, plaintext);
    const state = planRekey(config.stateFile, current, old, plaintext);
    // A daemon started with a new key can create its own empty index. That
    // index takes precedence over samples in an older, recovered state file.
    // Never choose between two independent histories on the owner's behalf.
    let embedded: SerializedTimeSeriesSnapshot | undefined;
    if (history.plan.action === "missing" && hasHistoryParts(config.timeseriesFile)) {
      if (!("data" in state) || !embeddedHistory(state.data)) {
        throw new Error("Missing history index with parts still on disk. Keep the files together and check recovery before rekeying.");
      }
      embedded = state.data.timeseries;
    } else if ("data" in state && state.action !== "already-current" && embeddedHistory(state.data)) {
      if (history.plan.action === "already-current") {
        const index = history.plan.data as { format?: number; retired?: unknown[]; snapshot?: unknown } | null;
        if (index?.format === TIMESERIES_FORMAT && !history.files.length && !index.retired?.length) embedded = state.data.timeseries;
        else if (index?.format !== 1 || !isDeepStrictEqual(index.snapshot, state.data.timeseries)) {
          throw new Error("Cannot recover embedded history over a separate history. Keep a backup of both generations and restore the one you want.");
        }
      } else if (history.plan.action === "plaintext" || history.plan.action === "not-decryptable") {
        throw new Error("Cannot recover embedded history beside an unreadable history. Keep a backup and check both keys.");
      }
    }
    const reports = planRekey(config.yearReportsFile, current, old, plaintext);
    if ("data" in reports) {
      assertKnownDataFormat(config.yearReportsFile, formatOf(reports.data, "version"), YEAR_ARCHIVE_VERSION);
      const bytes = reports.action === "already-current" ? fs.statSync(config.yearReportsFile).size
        : Buffer.byteLength(current.serializeJson(reports.data));
      verifyYearArchive(reports.data, bytes, gzipTimeSeries);
    }
    // Publish the readable single-file format before consuming any recovery
    // source. Normal startup will migrate it to parts on the first flush.
    if (embedded) replaceFile(config.timeseriesFile, current, { format: 1, snapshot: embedded }, "replaced", now);
    return dataFiles(config, history.files).map((file): RekeyResult => {
      const name = path.basename(file.path);
      if (file.path === config.timeseriesFile && embedded) return { name, action: "recovered", source: path.basename(config.stateFile) };
      const plan = file.path === config.timeseriesFile ? history.plan : file.path === config.yearReportsFile ? reports
        : file.path === config.stateFile ? state : planRekey(file.path, current, old, plaintext, isHistoryPart(config.timeseriesFile, file.path));
      if (plan.action === "recovered") {
        const { recovery } = plan;
        replaceFile(file.path, current, plan.data, "replaced", now);
        if (recovery.plaintext) fs.rmSync(recovery.source);
        else fs.renameSync(recovery.source, `${file.path}.recovered-${now}`);
        return { name, action: "recovered", source: recovery.copy };
      }
      if (plan.action === "encrypted" || plan.action === "rekeyed") current.writeJsonFile(file.path, plan.data);
      return { name, action: plan.action };
    });
  });
}
