import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "./types.ts";

type StorePaths = Pick<AppConfig, "stateFile" | "smsFile" | "contactsFile" | "telegramStateFile" | "settingsFile" | "auditFile" | "yearReportsFile" | "timeseriesFile">;

const ADDED_BY_SYSTEMS = new Set(["lost+found", "#recycle", "Thumbs.db", "desktop.ini"]);
/** `<store>[.part-<id>].<pid>.<8 hex digits>.tmp`, after the store's own name. */
const UNFINISHED = /^(?:\.part-[\w-]+)?\.\d+\.[0-9a-f]{8}\.tmp$/;

/**
 * Whether nothing was ever kept where this install keeps its data: every folder that holds a store is
 * missing or empty. Any file counts, one moved aside as unreadable or a backup too, so an install from
 * before `settings.json` existed is never taken for a new one; nor is a folder that cannot be read.
 * Left out: the daemon's own lock (taken before this is asked), what systems add by themselves
 * (`.DS_Store`, `@eaDir`, `lost+found`, `.env`), and the temporary files of a first start killed while
 * it wrote its stores (src/encrypted-file.ts): whatever they were to become was never there.
 */
export function isFreshInstall(config: StorePaths): boolean {
  const stores = [config.stateFile, config.smsFile, config.contactsFile, config.telegramStateFile, config.settingsFile, config.auditFile, config.yearReportsFile, config.timeseriesFile];
  const names = stores.map((file) => path.basename(file));
  const lock = path.basename(`${config.stateFile}.lock`);
  const ignored = (entry: string): boolean =>
    /^[.@]/.test(entry) || entry === lock || ADDED_BY_SYSTEMS.has(entry) || names.some((name) => entry.startsWith(name) && UNFINISHED.test(entry.slice(name.length)));
  return [...new Set(stores.map((file) => path.dirname(file)))].every((dir) => {
    try {
      return fs.readdirSync(dir).every(ignored);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT";
    }
  });
}
