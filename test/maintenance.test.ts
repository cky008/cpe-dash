import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { parseCliCommand, runCli, runMaintenance } from "../src/cli.ts";
import { driverTopologySnapshot } from "../src/drivers/hosts.ts";
import { loadConfig } from "../src/config.ts";
import { ConsoleSettings } from "../src/console-settings.ts";
import { PlaintextStoreError, StorageCipher, quarantinedSince } from "../src/encrypted-file.ts";
import { DataDirectoryBusyError, MANY_BACKUPS, OLD_COPY_MS, backupDataDir, formatDoctorReport, inspectDataFiles, listBackups, pruneBackups, rekeyDataDir, replaceFile, restoreDataDir, runDoctor } from "../src/maintenance.ts";
import { YearArchive } from "../src/year-archive.ts";
import { gzipTimeSeries } from "../src/timeseries-gzip.ts";
import { EncryptedTimeSeriesStore, type HistoryPart, historyParts, partPath } from "../src/timeseries-store.ts";
import { TimeSeriesRingBuffer } from "../src/timeseries.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

function setup(extraEnv = "") {
  const dir = tempDir("fengsui-maint-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { mode: 0o700 });
  const envPath = path.join(dir, ".env");
  fs.writeFileSync(
    envPath,
    `CPE_URL=http://192.168.8.1\nCPE_PASSWORD=maint_pw\nAPI_TOKEN=maint_token\nDATA_ENCRYPTION_KEY=new_key\nWEB_PORT=0\nWEB_HOST=127.0.0.1\nSTATE_FILE=${path.join(dataDir, "state.json")}\n${extraEnv}`
  );
  const config = loadConfig({ envPath, ignoreProcessEnv: true });
  const files = {
    state: config.stateFile,
    sms: config.smsFile,
    contacts: config.contactsFile,
    telegram: config.telegramStateFile,
  };
  return { dir, dataDir, envPath, config, files, cleanup: () => removeTempDir(dir) };
}

describe("cpe-dash doctor", () => {
  it("reports a healthy directory, a stopped daemon and the exposure settings without errors", async () => {
    const fx = setup("LOCK_ROLLBACK_AFTER_MIN=10\n");
    try {
      new StorageCipher("new_key").writeJsonFile(fx.files.contacts, { version: 1, contacts: [] });
      const checks = await runDoctor(fx.config, { notices: [] });
      const report = formatDoctorReport(checks);
      assert.equal(checks.some((c) => c.level === "error"), false, report);
      assert.match(report, /✓ configuration loaded \(FengSui \d+\.\d+\.\d+, router 192\.168\.8\.1\)/);
      assert.match(report, /✓ data directory .* is private and writable/);
      assert.match(report, /· daemon not running/);
      assert.match(report, /✓ contacts\.json: decrypts with the current key \(format 1\)/);
      assert.match(report, /· state\.json: not created yet/);
      assert.match(report, /self-healing: lock rollback 10 min, WAN redial off/);
    } finally {
      fx.cleanup();
    }
  });

  it("flags undecryptable, newer and quarantined stores, open permissions, broad proxies and notices", async () => {
    const fx = setup("TRUSTED_PROXIES=0.0.0.0/0\n");
    try {
      new StorageCipher("old_key").writeJsonFile(fx.files.sms, { version: 1, messages: [] });
      new StorageCipher("new_key").writeJsonFile(fx.files.state, { schemaVersion: 2 });
      fs.writeFileSync(`${fx.files.contacts}.unreadable-1700000000000`, new StorageCipher("old_key").serializeJson({ version: 1, contacts: [] }));
      fs.chmodSync(fx.dataDir, 0o755);
      const checks = await runDoctor(fx.config, { notices: ["API_TOKEN falls back to CPE_PASSWORD"] });
      const report = formatDoctorReport(checks);
      assert.match(report, /✗ sms\.json: cannot be decrypted with the current DATA_ENCRYPTION_KEY\n {4}→ put the old key in FENGSUI_OLD_DATA_KEY and run: cpe-dash rekey/);
      assert.match(report, /✗ state\.json: written by a newer FengSui \(format 2\)/);
      assert.match(report, /! contacts\.json: 1 copy\(ies\) moved aside after a key mismatch \(contacts\.json\.unreadable-1700000000000\)/);
      assert.match(report, /! data directory .* is readable by others \(mode 755\)/);
      assert.match(report, /! TRUSTED_PROXIES trusts every address/);
      assert.match(report, /! API_TOKEN falls back to CPE_PASSWORD/);
    } finally {
      fx.cleanup();
    }
  });

  it("asks a running daemon for its health instead of probing the port", async () => {
    const fx = setup("WEB_PORT=18384\n");
    try {
      // pid 1 always exists (and belongs to root, so kill(1, 0) is EPERM: still a live holder)
      fs.writeFileSync(`${fx.files.state}.lock`, "1\n");
      const seen: string[] = [];
      const fetchImpl: typeof fetch = async (input) => {
        seen.push(String(input));
        return new Response(JSON.stringify({ ok: true, version: "9.9.9", uptimeSec: 42 }), { status: 200 });
      };
      const report = formatDoctorReport(await runDoctor(loadConfig({ envPath: fx.envPath, ignoreProcessEnv: true }), { notices: [], fetchImpl }));
      assert.match(report, /· daemon running \(pid 1\)/);
      assert.match(report, /✓ daemon answers on port 18384 \(version 9\.9\.9, up 42 s\)/);
      assert.deepEqual(seen, ["http://127.0.0.1:18384/api/health"]);
      const silent = formatDoctorReport(
        await runDoctor(loadConfig({ envPath: fx.envPath, ignoreProcessEnv: true }), {
          notices: [],
          fetchImpl: async () => {
            throw new TypeError("fetch failed");
          },
        })
      );
      assert.match(silent, /! daemon holds the data directory but does not answer on 127\.0\.0\.1:18384/);
      const stuck = formatDoctorReport(
        await runDoctor(loadConfig({ envPath: fx.envPath, ignoreProcessEnv: true }), {
          notices: [],
          fetchImpl: async () => new Response(JSON.stringify({ ok: false, version: "9.9.9", uptimeSec: 900, busySec: 700 }), { status: 503 }),
        })
      );
      assert.match(stuck, /! daemon answers on port 18384, but one task has held its router queue for 700 s\n {4}→ restart the daemon and send its logs with an issue/);
    } finally {
      fx.cleanup();
    }
  });
});

describe("cpe-dash backup / restore", () => {
  it("copies the encrypted stores with checksums and puts them back, keeping what it replaces", () => {
    const fx = setup();
    try {
      const cipher = new StorageCipher("new_key");
      cipher.writeJsonFile(fx.files.contacts, { version: 1, contacts: [{ phone: "+353830000001", name: "Aoife" }] });
      cipher.writeJsonFile(fx.files.telegram, { version: 1, authorizedChatIds: ["1001"] });
      const { dir, manifest } = backupDataDir(fx.config, { now: () => Date.parse("2026-11-02T09:00:00.000Z") });
      assert.equal(path.basename(dir), "fengsui-backup-20261102T090000Z");
      assert.deepEqual(manifest.files.map((f) => f.name).sort(), ["contacts.json", "telegram.json"]);
      assert.match(fs.readFileSync(path.join(dir, "contacts.json"), "utf8"), /"__encrypted"/, "still encrypted");
      assert.doesNotMatch(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"), /Aoife|353830000001/);

      cipher.writeJsonFile(fx.files.contacts, { version: 1, contacts: [] });
      const result = restoreDataDir(fx.config, dir, { now: () => 1234 });
      assert.deepEqual(result.restored.sort(), ["contacts.json", "telegram.json"]);
      assert.deepEqual(result.movedAside.sort(), ["contacts.json.before-restore-1234", "telegram.json.before-restore-1234"]);
      assert.equal((cipher.readJsonFile<{ contacts: unknown[] }>(fx.files.contacts)?.contacts ?? []).length, 1);

      // Refused: a running daemon, a tampered file, a backup under another key
      fs.writeFileSync(`${fx.files.state}.lock`, "1\n");
      assert.throws(() => restoreDataDir(fx.config, dir), DataDirectoryBusyError);
      fs.rmSync(`${fx.files.state}.lock`);
      fs.appendFileSync(path.join(dir, "telegram.json"), " ");
      assert.throws(() => restoreDataDir(fx.config, dir), /does not match its checksum/);
      const other = backupDataDir({ ...fx.config, dataEncryptionKey: "new_key" }, { outDir: path.join(fx.dir, "b2") });
      assert.throws(() => restoreDataDir({ ...fx.config, dataEncryptionKey: "another_key" }, other.dir), /does not decrypt with the current DATA_ENCRYPTION_KEY/);
      fs.writeFileSync(path.join(fx.dir, "b2", "manifest.json"), "{}");
      assert.throws(() => restoreDataDir(fx.config, path.join(fx.dir, "b2")), /no FengSui backup manifest|ENOENT/);
    } finally {
      fx.cleanup();
    }
  });

  it("refuses a backup that a newer FengSui wrote, before touching anything", () => {
    const fx = setup();
    try {
      const cipher = new StorageCipher("new_key");
      cipher.writeJsonFile(fx.files.contacts, { version: 1, contacts: [] });
      cipher.writeJsonFile(fx.files.state, { schemaVersion: 2 });
      const { dir } = backupDataDir(fx.config);
      cipher.writeJsonFile(fx.files.state, { schemaVersion: 1 });
      assert.throws(() => restoreDataDir(fx.config, dir), /state\.json was written by a newer FengSui \(format 2\)/);
      assert.equal(cipher.readJsonFile<{ schemaVersion: number }>(fx.files.state)?.schemaVersion, 1, "nothing was replaced");
      assert.deepEqual(fs.readdirSync(fx.dataDir).filter((name) => name.includes("before-restore")), []);
    } finally {
      fx.cleanup();
    }
  });

  // Kept last in this group: on Node 26 a synchronous test that follows this one (it awaits a store's
  // own save) in the same group runs but is left out of the report
  it("checks, backs up and restores settings.json as an earlier version wrote it and as this one does: the writes turned off survive, old consents turn nothing off", async () => {
    const fx = setup();
    try {
      const cipher = new StorageCipher("new_key");
      const at = "2026-11-10T08:00:00.000Z";
      // 1.8.3: the experimental writes its owner had consented to (they are on by default now)
      const old = { format: 1, cpe: { url: "http://192.168.8.1", username: "admin", password: "maint_pw" }, experimental: [{ model: "B535-232", feature: "bandLock", grantedAtIso: at }] };
      cipher.writeJsonFile(fx.config.settingsFile, old);
      const report = formatDoctorReport(await runDoctor(fx.config, { notices: [] }));
      assert.match(report, /✓ settings\.json: decrypts with the current key \(format 1\)/);
      const before = backupDataDir(fx.config, { outDir: path.join(fx.dir, "old-backup") });
      assert.deepEqual(before.manifest.files.map((f) => f.name), ["settings.json"]);

      // This version reads it, and its owner turns one write off
      const settings = new ConsoleSettings({ filePath: fx.config.settingsFile, cipher });
      assert.equal(settings.load(), true);
      assert.deepEqual(settings.disabledWrites, [], "a consent of an earlier version turns nothing off");
      settings.disableWrite("B535-232", "reboot");
      await settings.flush();
      assert.match(formatDoctorReport(await runDoctor(fx.config, { notices: [] })), /✓ settings\.json: decrypts with the current key \(format 1\)/);
      const after = backupDataDir(fx.config, { outDir: path.join(fx.dir, "new-backup") });

      // Either backup restores, and the daemon reads what comes back
      const reload = (): ConsoleSettings => {
        const store = new ConsoleSettings({ filePath: fx.config.settingsFile, cipher });
        assert.equal(store.load(), true);
        return store;
      };
      assert.deepEqual(restoreDataDir(fx.config, before.dir, { now: () => 1 }).restored, ["settings.json"]);
      assert.deepEqual([reload().disabledWrites.length, reload().cpe?.username], [0, "admin"], "the old file: every implemented write on");
      assert.deepEqual(restoreDataDir(fx.config, after.dir, { now: () => 2 }).restored, ["settings.json"]);
      assert.deepEqual(reload().disabledWrites.map((d) => [d.model, d.feature]), [["B535-232", "reboot"]], "the new file: what was off stays off");
    } finally {
      fx.cleanup();
    }
  });
});

describe("keeping backups in check", () => {
  it("reserves each backup basename before copying, restoring or pruning, including the manifest and part namespace", () => {
    const fx = setup();
    try {
      const cipher = new StorageCipher(fx.config.dataEncryptionKey);
      cipher.writeJsonFile(fx.config.yearReportsFile, { version: 1, entries: [] });
      const outDir = path.join(fx.dir, "retained");
      const good = backupDataDir(fx.config, { outDir, now: () => 10_000 });
      const other = path.join(fx.dir, "other");
      fs.mkdirSync(other);
      for (const name of ["year-reports.json", "YEAR-REPORTS.json", "manifest.json", `timeseries.json.part-${"a".repeat(32)}`]) {
        const config = { ...fx.config, smsFile: path.join(other, name) };
        cipher.writeJsonFile(config.smsFile, { version: 1, messages: [] });
        const bytes = fs.readFileSync(config.smsFile);
        assert.throws(() => backupDataDir(config, { outDir, now: () => 20_000, keep: 1 }), /name|reserved/i);
        assert.deepEqual(fs.readdirSync(outDir), [path.basename(good.dir)]);
        assert.throws(() => restoreDataDir(config, good.dir), /name|reserved/i);
        assert.deepEqual(fs.readFileSync(config.smsFile), bytes);
      }
    } finally { fx.cleanup(); }
  });

  it("does not prune the only good backup when the source has no stores", () => {
    const fx = setup();
    try {
      const cipher = new StorageCipher(fx.config.dataEncryptionKey);
      cipher.writeJsonFile(fx.files.contacts, { version: 1, contacts: [] });
      const outDir = path.join(fx.dir, "retained");
      const good = backupDataDir(fx.config, { outDir, now: () => 10_000 });
      fs.rmSync(fx.files.contacts);
      assert.throws(() => backupDataDir(fx.config, { outDir, now: () => 20_000, keep: 1 }), /empty|no stores/i);
      assert.deepEqual(fs.readdirSync(outDir), [path.basename(good.dir)]);
    } finally { fx.cleanup(); }
  });

  it("keeps the newest n backups with --keep, after the new one is complete, and leaves anything else in the folder alone", () => {
    const fx = setup();
    try {
      new StorageCipher("new_key").writeJsonFile(fx.files.contacts, { version: 1, contacts: [] });
      const out = path.join(fx.dir, "out");
      const at = (iso: string) => () => Date.parse(iso);
      backupDataDir(fx.config, { outDir: out, now: at("2026-11-01T03:30:00.000Z") });
      backupDataDir(fx.config, { outDir: out, now: at("2026-11-02T03:30:00.000Z") });
      // Not backup's own: a folder of the owner's, one without a manifest, a file
      fs.mkdirSync(path.join(out, "mine"));
      fs.mkdirSync(path.join(out, "fengsui-backup-20261031T033000Z"));
      fs.writeFileSync(path.join(out, "notes.txt"), "x");
      const third = backupDataDir(fx.config, { outDir: out, now: at("2026-11-03T03:30:00.000Z"), keep: 2 });
      assert.deepEqual(third.pruned, ["fengsui-backup-20261101T033000Z"]);
      assert.deepEqual(listBackups(out), ["fengsui-backup-20261103T033000Z", "fengsui-backup-20261102T033000Z"]);
      assert.deepEqual(fs.readdirSync(out).sort(), ["fengsui-backup-20261031T033000Z", "fengsui-backup-20261102T033000Z", "fengsui-backup-20261103T033000Z", "mine", "notes.txt"]);
      assert.deepEqual(pruneBackups(out, 5), []);
      assert.throws(() => pruneBackups(out, 0), /Keep at least one backup/);
      assert.deepEqual(listBackups(path.join(fx.dir, "none")), []);
      // Without keep, nothing is deleted
      assert.deepEqual(backupDataDir(fx.config, { outDir: out, now: at("2026-11-04T03:30:00.000Z") }).pruned, []);
      assert.equal(listBackups(out).length, 3);
    } finally {
      fx.cleanup();
    }
  });

  it("says in doctor how many backups share the data's disk, warns when they pile up, and lists old copies kept aside", async () => {
    const fx = setup();
    try {
      new StorageCipher("new_key").writeJsonFile(fx.files.contacts, { version: 1, contacts: [] });
      const now = Date.parse("2026-12-15T00:00:00.000Z");
      let report = formatDoctorReport(await runDoctor(fx.config, { notices: [], now: () => now }));
      assert.doesNotMatch(report, /backup\(s\)|kept aside/, "nothing to say yet");

      const backups = path.join(fx.dataDir, "backups");
      backupDataDir(fx.config, { now: () => Date.parse("2026-12-14T03:30:00.000Z") });
      backupDataDir(fx.config, { now: () => Date.parse("2026-12-15T03:30:00.000Z") });
      const old = now - OLD_COPY_MS - 1000;
      fs.writeFileSync(`${fx.files.state}.before-restore-${old}`, "{}");
      fs.writeFileSync(`${fx.files.contacts}.replaced-${now - 1000}`, "{}");
      fs.writeFileSync(path.join(fx.dataDir, `other.json.replaced-${old}`), "{}");
      report = formatDoctorReport(await runDoctor(fx.config, { notices: [], now: () => now }));
      assert.match(report, new RegExp(`· 2 backup\\(s\\) in ${backups.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\([\\d.]+ MiB, newest fengsui-backup-20261215T033000Z\\)\\n    → they are on the same disk as the data: copy them to another one`));
      assert.match(report, new RegExp(`· 1 copy\\(ies\\) of the stores kept aside for more than 30 days \\(oldest state\\.json\\.before-restore-${old}\\)\\n    → delete them once nothing needs them`));

      for (let day = 0; day < MANY_BACKUPS; day++) {
        backupDataDir(fx.config, { now: () => Date.parse("2026-10-01T03:30:00.000Z") + day * 86_400_000 });
      }
      const checks = await runDoctor(fx.config, { notices: [], now: () => now });
      const pile = checks.find((c) => c.label.startsWith(`${MANY_BACKUPS + 2} backup(s)`));
      assert.equal(pile?.level, "warn");
      assert.equal(pile?.hint, "keep the newest few: cpe-dash backup --keep 7");
      assert.ok(!checks.some((c) => c.level === "error"), "a warning, not an error");
    } finally {
      fx.cleanup();
    }
  });

  it("parses --keep and runs it", async () => {
    assert.deepEqual(parseCliCommand(["node", "cli", "backup", "--keep", "7"]), { mode: "backup", envPath: undefined, warnings: [], keep: 7 });
    for (const bad of [["--keep"], ["--keep", "0"], ["--keep", "x"], ["--keep", "-1"], ["--keep", "10000"]]) {
      assert.throws(() => parseCliCommand(["node", "cli", "backup", ...bad]), /"--keep" takes how many backups to keep/, bad.join(" "));
    }
    assert.throws(() => parseCliCommand(["node", "cli", "doctor", "--keep", "7"]), /Unknown CLI argument "--keep"/);
    const fx = setup();
    const lines: string[] = [];
    try {
      new StorageCipher("new_key").writeJsonFile(fx.files.contacts, { version: 1, contacts: [] });
      const out = path.join(fx.dir, "out");
      backupDataDir(fx.config, { outDir: out, now: () => Date.parse("2026-01-01T00:00:00.000Z") });
      const code = await runMaintenance({ mode: "backup", envPath: fx.envPath, warnings: [], outDir: out, keep: 1 }, (line) => {
        lines.push(line);
      });
      assert.equal(code, 0);
      assert.equal(lines.at(-1), "Deleted 1 older backup(s): fengsui-backup-20260101T000000Z");
      assert.equal(listBackups(out).length, 1);
    } finally {
      fx.cleanup();
    }
  });
});

describe("cpe-dash rekey", () => {
  it("re-encrypts stores under the new key and brings back copies moved aside after a key change", () => {
    const fx = setup();
    try {
      const oldCipher = new StorageCipher("old_key");
      const newCipher = new StorageCipher("new_key");
      oldCipher.writeJsonFile(fx.files.sms, { version: 1, messages: [{ uid: "u1" }] });
      newCipher.writeJsonFile(fx.files.telegram, { version: 1, authorizedChatIds: ["1001"] });
      // contacts.json: quarantined at startup under the old key, then started empty under the new one
      oldCipher.writeJsonFile(`${fx.files.contacts}.unreadable-1700000000000`, { version: 1, contacts: [{ phone: "+353830000001" }] });
      newCipher.writeJsonFile(fx.files.contacts, { version: 1, contacts: [] });
      new StorageCipher("unrelated").writeJsonFile(fx.files.state, { schemaVersion: 1 });

      const results = rekeyDataDir(fx.config, "old_key", { now: () => 77 });
      assert.deepEqual(results, [
        { name: "state.json", action: "not-decryptable" },
        { name: "sms.json", action: "rekeyed" },
        { name: "contacts.json", action: "recovered", source: "contacts.json.unreadable-1700000000000" },
        { name: "telegram.json", action: "already-current" },
        { name: "settings.json", action: "missing" },
        { name: "audit.json", action: "missing" },
        { name: "year-reports.json", action: "missing" },
        { name: "timeseries.json", action: "missing" },
      ]);
      assert.deepEqual(newCipher.readJsonFile<{ messages: unknown[] }>(fx.files.sms)?.messages, [{ uid: "u1" }]);
      assert.equal((newCipher.readJsonFile<{ contacts: unknown[] }>(fx.files.contacts)?.contacts ?? []).length, 1);
      assert.ok(fs.existsSync(`${fx.files.contacts}.replaced-77`), "the store that started afresh is kept");
      assert.ok(fs.existsSync(`${fx.files.contacts}.recovered-77`));
      assert.deepEqual(inspectDataFiles(fx.config).map((f) => f.status), ["undecryptable", "ok", "ok", "ok", "missing", "missing", "missing", "missing"]);
    } finally {
      fx.cleanup();
    }
  });
});

describe("stores written without encryption", () => {
  it("moves a store written without encryption aside once a key is set; without a key it still reads it", () => {
    const dir = tempDir("fengsui-plain-");
    try {
      const file = path.join(dir, "settings.json");
      // Anyone who can write the data directory could plant one, with a console password of their own
      fs.writeFileSync(file, JSON.stringify({ format: 1, login: "planted" }), { mode: 0o600 });
      const keyed = new StorageCipher("new_key");
      assert.throws(() => keyed.readJsonFile(file), PlaintextStoreError);
      assert.equal(keyed.readJsonFileOrQuarantine(file), null);
      assert.equal(fs.existsSync(file), false);
      assert.equal(quarantinedSince(file, 0).length, 1, "moved aside, not deleted");
      const other = path.join(dir, "sms.json");
      fs.writeFileSync(other, JSON.stringify({ version: 1, messages: [] }), { mode: 0o600 });
      assert.deepEqual(StorageCipher.fromSecret("").readJsonFile(other), { version: 1, messages: [] });
    } finally {
      removeTempDir(dir);
    }
  });

  it("reports a plain store, leaves it alone on a key change and encrypts it in place with rekey --plaintext", async () => {
    const fx = setup();
    try {
      const key = new StorageCipher("new_key");
      key.writeJsonFile(fx.files.telegram, { version: 1, authorizedChatIds: [] });
      fs.writeFileSync(fx.files.sms, JSON.stringify({ version: 1, messages: [] }), { mode: 0o600 });
      const statuses = (): string[] => inspectDataFiles(fx.config).map((f) => `${f.name}:${f.status}`);
      assert.ok(statuses().includes("sms.json:plaintext"));
      assert.ok(statuses().includes("telegram.json:ok"));
      const report = formatDoctorReport(await runDoctor(fx.config, { notices: [] }));
      assert.match(report, /✗ sms\.json: stored without encryption: FengSui moves it aside at its next start\n {4}→ if it is yours, stop FengSui and run: cpe-dash rekey --plaintext/);
      // A key change never vouches for a plain store
      const rotated = rekeyDataDir(fx.config, "old_key");
      assert.ok(rotated.some((r) => r.name === "sms.json" && r.action === "plaintext"), JSON.stringify(rotated));
      assert.doesNotMatch(fs.readFileSync(fx.files.sms, "utf8"), /"__encrypted"/);
      const results = rekeyDataDir(fx.config, null, { plaintext: true });
      assert.ok(results.some((r) => r.name === "sms.json" && r.action === "encrypted"), JSON.stringify(results));
      assert.ok(statuses().includes("sms.json:ok"));
      assert.deepEqual(key.readJsonFile(fx.files.sms), { version: 1, messages: [] });
      assert.deepEqual(fs.readdirSync(fx.dataDir).filter((f) => f.startsWith("sms.json.")), [], "no unencrypted copy is left beside it");
    } finally {
      fx.cleanup();
    }
  });

  it("brings back a store moved aside for being unencrypted only with rekey --plaintext, keeping no plain copy", async () => {
    const fx = setup();
    try {
      const key = new StorageCipher("new_key");
      // What the daemon left: the plain contacts moved aside at startup, and the empty store it started instead
      const copy = `${fx.files.contacts}.unreadable-1700000000000`;
      fs.writeFileSync(copy, JSON.stringify({ version: 1, contacts: [{ name: "Kept" }] }), { mode: 0o600 });
      key.writeJsonFile(fx.files.contacts, { version: 1, contacts: [] });
      const report = formatDoctorReport(await runDoctor(fx.config, { notices: [] }));
      assert.match(report, /! contacts\.json: 1 copy\(ies\) moved aside for being stored without encryption \(contacts\.json\.unreadable-1700000000000\)\n {4}→ if it is yours, stop FengSui and run: cpe-dash rekey --plaintext/);
      assert.ok(rekeyDataDir(fx.config, "old_key").some((r) => r.name === "contacts.json" && r.action === "already-current"));
      assert.ok(fs.existsSync(copy), "a key change leaves it where it is");
      const results = rekeyDataDir(fx.config, null, { plaintext: true, now: () => 1800000000000 });
      assert.ok(results.some((r) => r.name === "contacts.json" && r.action === "recovered" && r.source === "contacts.json.unreadable-1700000000000"), JSON.stringify(results));
      assert.deepEqual(key.readJsonFile(fx.files.contacts), { version: 1, contacts: [{ name: "Kept" }] });
      assert.equal(fs.existsSync(copy), false);
      assert.deepEqual(fs.readdirSync(fx.dataDir).filter((f) => f.startsWith("contacts.json.")), ["contacts.json.replaced-1800000000000"]);
      assert.match(fs.readFileSync(`${fx.files.contacts}.replaced-1800000000000`, "utf8"), /"__encrypted"/);
    } finally {
      fx.cleanup();
    }
  });

  it("refuses to restore a backup file stored without encryption, saying so", () => {
    const fx = setup();
    try {
      fs.writeFileSync(fx.files.sms, JSON.stringify({ version: 1, messages: [] }), { mode: 0o600 });
      const { dir } = backupDataDir(fx.config, { outDir: path.join(fx.dir, "out") });
      assert.throws(() => restoreDataDir(fx.config, dir), /sms\.json is stored without encryption/);
    } finally {
      fx.cleanup();
    }
  });
});

describe("maintenance commands on the CLI", () => {
  it("parses rekey --plaintext and runs it without an old key", async () => {
    assert.deepEqual(parseCliCommand(["node", "cli", "rekey", "--plaintext"]), { mode: "rekey", envPath: undefined, warnings: [], plaintext: true });
    const fx = setup();
    const lines: string[] = [];
    const saved = process.env["FENGSUI_OLD_DATA_KEY"];
    try {
      fs.writeFileSync(fx.files.sms, JSON.stringify({ version: 1, messages: [] }), { mode: 0o600 });
      // A key change leaves it and says so, with a non-zero exit for scripts
      process.env["FENGSUI_OLD_DATA_KEY"] = "old_key";
      assert.equal(await runMaintenance({ mode: "rekey", envPath: fx.envPath, warnings: [] }, (line) => lines.push(line)), 1);
      assert.ok(lines.some((line) => line.startsWith("! sms.json: plaintext (stored without encryption, left as it is")), lines.join("\n"));
      delete process.env["FENGSUI_OLD_DATA_KEY"];
      assert.equal(await runMaintenance({ mode: "rekey", envPath: fx.envPath, warnings: [], plaintext: true }, (line) => lines.push(line)), 0);
      assert.ok(lines.includes("✓ sms.json: encrypted"), lines.join("\n"));
    } finally {
      if (saved === undefined) delete process.env["FENGSUI_OLD_DATA_KEY"];
      else process.env["FENGSUI_OLD_DATA_KEY"] = saved;
      fx.cleanup();
    }
  });

  it("puts a replacement store on disk (fsync) before it takes the old one's place (restore, rekey)", (t) => {
    const dir = tempDir("fengsui-fsync-");
    try {
      const order: string[] = [];
      const fsync = fs.fsyncSync.bind(fs);
      const rename = fs.renameSync.bind(fs);
      t.mock.method(fs, "fsyncSync", (fd: number) => {
        order.push("fsync");
        fsync(fd);
      });
      t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        order.push("rename");
        rename(from, to);
      });
      new StorageCipher("new_key").writeJsonFile(path.join(dir, "settings.json"), { format: 1 });
      assert.deepEqual(order, ["fsync", "rename"]);
    } finally {
      removeTempDir(dir);
    }
  });

  it("keeps a store where the daemon looks for it when writing its replacement fails (restore, rekey)", () => {
    const dir = tempDir("fengsui-replace-");
    try {
      const file = path.join(dir, "settings.json");
      StorageCipher.fromSecret("replace_key").writeJsonFile(file, { version: 1, kept: true });
      const before = fs.readFileSync(file, "utf8");
      const failing = StorageCipher.fromSecret("replace_key");
      failing.writeJsonFile = () => {
        throw new Error("disk full");
      };
      assert.throws(() => replaceFile(file, failing, { version: 1, kept: false }, "replaced", 1), /disk full/);
      assert.equal(fs.readFileSync(file, "utf8"), before, "the old store is still in place");
      assert.deepEqual(fs.readdirSync(dir), ["settings.json"], "no copy left behind");
      // And when it works: the new store in place, the old one kept beside it, both 0600
      const aside = replaceFile(file, StorageCipher.fromSecret("replace_key"), { version: 1, kept: false }, "replaced", 2);
      assert.equal(aside, `${file}.replaced-2`);
      assert.equal(fs.readFileSync(aside ?? "", "utf8"), before);
      assert.equal(fs.statSync(aside ?? "").mode & 0o777, 0o600);
      assert.deepEqual(StorageCipher.fromSecret("replace_key").readJsonFile(file), { version: 1, kept: false });
    } finally {
      removeTempDir(dir);
    }
  });

  it("parses the commands and runs them with exit codes", async () => {
    assert.deepEqual(parseCliCommand(["node", "cli", "doctor", "--env", "/x/.env"]), { mode: "doctor", envPath: "/x/.env", warnings: [] });
    assert.deepEqual(parseCliCommand(["node", "cli", "backup", "--out", "/b"]), { mode: "backup", envPath: undefined, warnings: [], outDir: "/b" });
    assert.deepEqual(parseCliCommand(["node", "cli", "restore", "/b/x"]), { mode: "restore", envPath: undefined, warnings: [], target: "/b/x" });
    assert.deepEqual(parseCliCommand(["node", "cli", "rekey", "--old-key-stdin"]), { mode: "rekey", envPath: undefined, warnings: [], oldKeyStdin: true });
    assert.throws(() => parseCliCommand(["node", "cli", "restore"]), /needs the backup directory/);
    assert.throws(() => parseCliCommand(["node", "cli", "serve", "--out", "/b"]), /Unknown CLI argument "--out"/);

    const fx = setup();
    const lines: string[] = [];
    const write = (line: string): void => {
      lines.push(line);
    };
    const saved = process.env["FENGSUI_OLD_DATA_KEY"];
    try {
      new StorageCipher("new_key").writeJsonFile(fx.files.contacts, { version: 1, contacts: [] });
      assert.equal(await runMaintenance({ mode: "doctor", envPath: fx.envPath, warnings: [] }, write), 0);
      assert.equal(await runMaintenance({ mode: "backup", envPath: fx.envPath, warnings: [], outDir: path.join(fx.dir, "out") }, write), 0);
      assert.match(lines.at(-1) ?? "", /^Backed up contacts\.json to .*fengsui-backup-/);
      const backup = path.join(fx.dir, "out", fs.readdirSync(path.join(fx.dir, "out"))[0] ?? "");
      assert.equal(await runMaintenance({ mode: "restore", envPath: fx.envPath, warnings: [], target: backup }, write), 0);
      assert.match(lines.at(-1) ?? "", /^Restored contacts\.json; previous files kept as contacts\.json\.before-restore-/);
      delete process.env["FENGSUI_OLD_DATA_KEY"];
      assert.equal(await runMaintenance({ mode: "rekey", envPath: fx.envPath, warnings: [] }, write), 1);
      assert.match(lines.at(-1) ?? "", /rekey needs the previous DATA_ENCRYPTION_KEY/);
      process.env["FENGSUI_OLD_DATA_KEY"] = "old_key";
      assert.equal(await runMaintenance({ mode: "rekey", envPath: fx.envPath, warnings: [] }, write), 0);
      assert.ok(lines.includes("✓ contacts.json: already-current"));
      // The old key piped in (first line only), not taken from the environment
      new StorageCipher("piped_key").writeJsonFile(fx.files.sms, { version: 1, messages: [] });
      assert.equal(await runMaintenance({ mode: "rekey", envPath: fx.envPath, warnings: [], oldKeyStdin: true }, write, Readable.from(["piped_k", Buffer.from("ey\nignored\n")])), 0);
      assert.ok(lines.includes("✓ sms.json: rekeyed"));
      // A config the loader rejects, a store that cannot be found, a daemon still holding the directory
      const bad = path.join(fx.dir, "bad.env");
      fs.writeFileSync(bad, "CPE_PASSWORD=maint_pw\nAPI_TOKEN=same\nAPI_TOKEN_READONLY=same\n");
      assert.equal(await runMaintenance({ mode: "doctor", envPath: bad, warnings: [] }, write), 1);
      assert.match(lines.at(-1) ?? "", /^✗ configuration: API_TOKEN_READONLY must differ/);
      assert.equal(await runMaintenance({ mode: "restore", envPath: fx.envPath, warnings: [], target: path.join(fx.dir, "nowhere") }, write), 1);
      assert.match(lines.at(-1) ?? "", /^✗ ENOENT/);
      // Through the real entry point: the report goes to stdout and the exit code to process.exitCode
      const printed: string[] = [];
      const realWrite = process.stdout.write.bind(process.stdout);
      const savedExit = process.exitCode;
      process.stdout.write = ((chunk: string | Uint8Array) => {
        printed.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
      try {
        await runCli(["node", "cli", "doctor", "--env", fx.envPath]);
      } finally {
        process.stdout.write = realWrite;
      }
      assert.equal(process.exitCode, 0);
      process.exitCode = savedExit;
      assert.match(printed.join(""), /✓ configuration loaded/);
      const empty = await runDoctor({ ...fx.config, dataEncryptionKey: "" }, { notices: [] });
      assert.match(formatDoctorReport(empty), /✗ CPE_PASSWORD \/ DATA_ENCRYPTION_KEY is empty: no store can be decrypted/);
    } finally {
      if (saved === undefined) delete process.env["FENGSUI_OLD_DATA_KEY"];
      else process.env["FENGSUI_OLD_DATA_KEY"] = saved;
      fx.cleanup();
    }
  });
});

describe("maintenance of an encrypted history index", () => {
  function history() {
    const fx = setup();
    const filePath = fx.config.timeseriesFile;
    const ring = new TimeSeriesRingBuffer();
    const cipher = new StorageCipher(fx.config.dataEncryptionKey);
    const open = (key = cipher) => new EncryptedTimeSeriesStore({ filePath, cipher: key, compression: gzipTimeSeries });
    const files = () => historyParts(cipher.readJsonFile(filePath)).map(p => partPath(filePath, p.id));
    const store = open();
    const now = Date.now();
    const add = async (rate: number) => {
      ring.push({ tsMs: now, downloadBps: rate, uploadBps: null, lteRsrpDbm: null, lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: 30 }, now);
      await store.saveSeries(ring, now);
    };
    return { ...fx, add, open, files, cipher, filePath, ring };
  }

  it("backs up the year archive separately and checks its version before restoring or rekeying", async () => {
    const f = history();
    const target = history();
    try {
      const archive = new YearArchive({ filePath: f.config.yearReportsFile, cipher: f.cipher, compression: gzipTimeSeries });
      archive.load();
      const timeseries = new TimeSeriesRingBuffer();
      timeseries.journal.event("reads", Date.now());
      const ref = await archive.capture({ timeseries, getCachedTelemetry: () => null });
      const { dir, manifest } = backupDataDir(f.config);
      assert.deepEqual(manifest.files.map(e => e.name), ["year-reports.json"]);
      assert.deepEqual(restoreDataDir(target.config, dir).restored, ["year-reports.json"]);
      const next = { ...target.config, dataEncryptionKey: "next_key" };
      assert.equal(rekeyDataDir(next, f.config.dataEncryptionKey).find(r => r.name === "year-reports.json")?.action, "rekeyed");
      const restored = new YearArchive({ filePath: target.config.yearReportsFile, cipher: new StorageCipher(next.dataEncryptionKey), compression: gzipTimeSeries });
      restored.load();
      assert.equal(restored.get(ref.id)?.service?.reads, 1);
      f.cipher.writeJsonFile(f.config.yearReportsFile, { version: 2, entries: [] });
      const future = backupDataDir(f.config, { now: () => Date.now() + 2000 });
      assert.throws(() => restoreDataDir(target.config, future.dir), /newer|format/i);
    } finally { f.cleanup(); target.cleanup(); }
  });

  it("does not prune or restore from an unreadable single-file history", async () => {
    const source = history(), dest = history();
    try {
      await source.add(42);
      await dest.add(96);
      const outDir = path.join(source.dir, "kept");
      const good = backupDataDir(source.config, { outDir, now: () => 10_000 });
      source.cipher.writeJsonFile(source.filePath, { format: 1, gzip: "broken" });
      assert.throws(() => backupDataDir(source.config, { outDir, now: () => 20_000, keep: 1 }), /history/i);
      assert.deepEqual(fs.readdirSync(outDir), [path.basename(good.dir)]);
      const raw = backupDataDir(source.config);
      assert.throws(() => restoreDataDir(dest.config, raw.dir), /history/i);
      assert.equal(dest.open().load()?.fineSlots[0]?.dl.max, 96);
      assert.ok((await runDoctor(source.config, { notices: [] })).some(c => c.level === "error" && /history/i.test(c.label)));
    } finally { source.cleanup(); dest.cleanup(); }
  });

  it("blocks partial channels and malformed journal members in embedded or standalone legacy snapshots", async () => {
    const source = history();
    try {
      await source.add(42);
      source.ring.journal.event("received", Date.now());
      const snapshot = source.ring.toSnapshot();
      const incomplete = { ...snapshot.fineSlots[0], dl: { count: 1, sum: 42 } };
      for (const damaged of [{ ...snapshot, fineSlots: [incomplete] }, { ...snapshot, journal: { usageDay: [null], usageHour: [] } }]) {
        source.cipher.writeJsonFile(source.filePath, { format: 1, snapshot: damaged });
        assert.throws(() => source.open().load(), /history/i);
        source.cipher.writeJsonFile(source.filePath, { format: 1, snapshot });
        assert.equal(source.open().load()?.fineSlots[0]?.dl.max, 42);
        source.cipher.writeJsonFile(source.config.stateFile, { schemaVersion: 1, timeseries: damaged });
        assert.throws(() => backupDataDir(source.config, { keep: 1 }), /history/i);
      }
    } finally { source.cleanup(); }
  });

  it("reports broken embedded history when it is the only copy", async () => {
    const f = history();
    try {
      f.cipher.writeJsonFile(f.config.stateFile, { schemaVersion: 1, timeseries: { schemaVersion: 1, fineSlots: "bad", coarseSlots: [] } });
      const statuses = inspectDataFiles(f.config);
      assert.equal(statuses.find(s => s.path === f.config.stateFile)?.status, "damaged");
      const checks = await runDoctor(f.config, { notices: [] });
      assert.ok(checks.some(c => c.level === "error" && /state.json.*damaged/i.test(c.label) && /backup/.test(c.hint ?? "")));
    } finally { f.cleanup(); }
  });

  it("can start after restoring embedded curves beside unindexed parts or a missing index", async () => {
    const source = history();
    try {
      const now = Date.now();
      source.ring.push({ tsMs: now, downloadBps: 23, uploadBps: null, lteRsrpDbm: null, lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: 21 }, now);
      const snapshot = source.ring.toSnapshot(now);
      source.cipher.writeJsonFile(source.config.stateFile, { schemaVersion: 1, timeseries: snapshot });
      const { dir } = backupDataDir(source.config);
      for (const missing of [true, false]) {
        const dest = history();
        try {
          await dest.add(90);
          const orphan = partPath(dest.filePath, "b".repeat(32));
          fs.copyFileSync(dest.files()[0]!, orphan);
          const retained = fs.readFileSync(orphan);
          if (missing) fs.unlinkSync(dest.filePath);
          restoreDataDir(dest.config, dir);
          const next = new TimeSeriesRingBuffer();
          const store = dest.open();
          store.restoreSeries(next, snapshot);
          assert.equal(next.toSnapshot(now).fineSlots[0]?.dl.max, 23);
          await store.saveSeries(next, now);
          assert.equal(dest.open().load()?.fineSlots[0]?.dl.max, 23);
          assert.deepEqual(fs.readFileSync(orphan), retained);
        } finally { dest.cleanup(); }
      }
    } finally { source.cleanup(); }
  });

  it("stops a retention run that would discard its own new backup after a clock change", () => {
    const f = history();
    try {
      f.cipher.writeJsonFile(f.config.stateFile, { schemaVersion: 1 });
      const later = backupDataDir(f.config, { now: () => 20_000 });
      assert.throws(() => backupDataDir(f.config, { now: () => 10_000, keep: 1 }), /clock/i);
      assert.deepEqual(listBackups(path.dirname(later.dir)), [path.basename(later.dir)]);
    } finally { f.cleanup(); }
  });

  it("does not prune the only backed-up reports when the archive disappears but state still exists", () => {
    const f = history();
    try {
      const file = f.config.yearReportsFile;
      const empty = { version: 1, entries: [] };
      f.cipher.writeJsonFile(f.config.stateFile, { schemaVersion: 1 });
      f.cipher.writeJsonFile(file, empty);
      const good = backupDataDir(f.config, { now: () => 10_000 });
      fs.unlinkSync(file);
      const partial = backupDataDir(f.config, { now: () => 20_000 });
      assert.throws(() => backupDataDir(f.config, { keep: 1, now: () => 30_000 }), /missing/i);
      assert.deepEqual(listBackups(path.dirname(good.dir)), [path.basename(partial.dir), path.basename(good.dir)]);
      f.cipher.writeJsonFile(file, empty);
      assert.equal(backupDataDir(f.config, { keep: 1, now: () => 40_000 }).pruned.length, 2);
    } finally { f.cleanup(); }
  });

  it("restores embedded legacy curves over a newer index and keeps the replaced generation aside", async () => {
    const source = history(), dest = history();
    try {
      const ring = new TimeSeriesRingBuffer();
      const now = Date.now();
      ring.push({ tsMs: now, downloadBps: 23, uploadBps: null, lteRsrpDbm: null, lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: 30 }, now);
      const old = ring.toSnapshot(now);
      delete old.hourSlots;
      delete old.daySlots;
      source.cipher.writeJsonFile(source.config.stateFile, { schemaVersion: 1, timeseries: old });
      const { dir } = backupDataDir(source.config);
      await dest.add(90);
      const current = [dest.filePath, ...dest.files()];
      const result = restoreDataDir(dest.config, dir, { now: () => 199 });
      assert.deepEqual(result.restored, ["state.json", "timeseries.json"]);
      assert.equal(dest.open().load()?.fineSlots[0]?.dl.max, 23);
      for (const name of current) {
        if (name !== dest.filePath) assert.ok(!fs.existsSync(name));
        assert.ok(fs.existsSync(`${name}.before-restore-199`));
        assert.ok(result.movedAside.includes(`${path.basename(name)}.before-restore-199`));
      }
      const next = new TimeSeriesRingBuffer();
      const restored = dest.cipher.readJsonFile<{ timeseries: typeof old }>(dest.config.stateFile);
      const store = dest.open();
      store.restoreSeries(next, restored!.timeseries);
      assert.equal(next.toSnapshot(now).fineSlots[0]?.dl.max, 23);
      await store.saveSeries(next, now);
      assert.equal(dest.open().load()?.fineSlots[0]?.dl.max, 23);
    } finally { source.cleanup(); dest.cleanup(); }
  });

  it("keeps the target's embedded history when a partial state backup has no curves", async () => {
    const source = history(), dest = history();
    try {
      source.cipher.writeJsonFile(source.config.stateFile, { schemaVersion: 1, timeseries: null, marker: "incoming" });
      const { dir } = backupDataDir(source.config);
      const old = new TimeSeriesRingBuffer();
      const now = Date.now();
      old.push({ tsMs: now, downloadBps: 71, uploadBps: null, lteRsrpDbm: null, lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: 30 }, now);
      const timeseries = old.toSnapshot(now);
      dest.cipher.writeJsonFile(dest.config.stateFile, { schemaVersion: 1, timeseries, marker: "old" });
      const saved = dest.cipher.readJsonFile<{timeseries: unknown}>(dest.config.stateFile);
      restoreDataDir(dest.config, dir);
      assert.deepEqual(dest.cipher.readJsonFile(dest.config.stateFile), { schemaVersion: 1, timeseries: saved!.timeseries, marker: "incoming" });
      assert.equal(fs.existsSync(dest.filePath), false);
    } finally { source.cleanup(); dest.cleanup(); }
  });

  it("leaves current curves in place for a partial state backup and rejects broken embedded history before restore", async () => {
    const source = history(), dest = history();
    try {
      await dest.add(81);
      source.cipher.writeJsonFile(source.config.stateFile, { schemaVersion: 1, timeseries: null });
      const partial = backupDataDir(source.config, { now: () => 5000 });
      restoreDataDir(dest.config, partial.dir);
      assert.equal(dest.open().load()?.fineSlots[0]?.dl.max, 81);
      const state = fs.readFileSync(dest.config.stateFile);
      source.cipher.writeJsonFile(source.config.stateFile, { schemaVersion: 1, timeseries: { schemaVersion: 1, fineSlots: "broken" } });
      const bad = backupDataDir(source.config, { now: () => 10000 });
      assert.throws(() => restoreDataDir(dest.config, bad.dir), /embedded history/i);
      assert.deepEqual(fs.readFileSync(dest.config.stateFile), state);
      assert.equal(dest.open().load()?.fineSlots[0]?.dl.max, 81);
    } finally { source.cleanup(); dest.cleanup(); }
  });

  it("does not import the source's pending deletions when restoring an encrypted index", async () => {
    const source = history(), dest = history();
    try {
      await source.add(51);
      const id = "a".repeat(32);
      const doc = source.cipher.readJsonFile<Record<string, unknown>>(source.filePath);
      source.cipher.writeJsonFile(source.filePath, { ...doc, retired: [id] });
      const { dir } = backupDataDir(source.config);
      const unrelated = partPath(dest.filePath, id);
      fs.mkdirSync(path.dirname(unrelated), { recursive: true });
      fs.writeFileSync(unrelated, "unrelated");
      restoreDataDir(dest.config, dir);
      const live = dest.open();
      const ring = new TimeSeriesRingBuffer();
      live.restoreSeries(ring, null);
      await live.saveSeries(ring);
      assert.equal(fs.readFileSync(unrelated, "utf8"), "unrelated");
      assert.equal(dest.open().load()?.fineSlots[0]?.dl.max, 51);
    } finally { source.cleanup(); dest.cleanup(); }
  });

  it("backs up just the indexed parts and restores them in a clean directory, with the index last", async () => {
    const f = history();
    const target = history();
    try {
      await f.add(32);
      fs.writeFileSync(`${f.filePath}.part-${"0".repeat(32)}`, "unrelated");
      const { dir, manifest } = backupDataDir(f.config);
      assert.deepEqual(manifest.files.map(e => e.name).sort(), ["timeseries.json", ...f.files().map(p => path.basename(p))].sort());
      assert.equal(inspectDataFiles(f.config).filter(d => d.status === "ok").length, 5);
      const restored = restoreDataDir(target.config, dir);
      assert.equal(restored.restored.at(-1), "timeseries.json");
      assert.equal(target.open().load()?.daySlots?.[0]?.dl.max, 32);
      await f.add(90);
      const previous = f.files();
      const replaced = restoreDataDir(f.config, dir, { now: () => 177 });
      assert.equal(replaced.movedAside.length, 5);
      assert.ok(previous.every(file => !fs.existsSync(file) && fs.existsSync(`${file}.before-restore-177`)));
      assert.equal(f.open().load()?.daySlots?.[0]?.dl.max, 32);
    } finally { f.cleanup(); target.cleanup(); }
  });

  for (const tier of ["fine", "usageDay"] as const) it(`checks the actual ${tier} rows even with matching lengths and checksums`, async () => {
    const f = history(), dest = history();
    try {
      f.ring.journal.event("reads", Date.now());
      await f.add(32);
      await dest.add(49);
      const old = backupDataDir(f.config, { now: () => 10_000 });
      const { dir, manifest } = backupDataDir(f.config, { now: () => 20_000 });
      const index = f.cipher.readJsonFile<{ parts: HistoryPart[] }>(f.filePath)!;
      const p = index.parts.find(part => part.tier === tier)!;
      const file = partPath(f.filePath, p.id);
      const doc = f.cipher.readJsonFile<{ gzip: string }>(file)!;
      const [row] = JSON.parse(gzipTimeSeries.decompress(doc.gzip)) as { epochMs: number }[];
      const broken = tier === "fine" ? [
        { epochMs: row!.epochMs }, { ...row, dl: { count: 1, sum: 5000 } }, { ...row, dl: null }, { ...row, sampleCount: 0 },
      ] : [
        { ...row, clients: [null] }, { ...row, sensors: [{}] }, { ...row, carriers: [null] }, { ...row, outages: [null] },
        { ...row, traffic: {} }, { ...row, cells: { neighbors: [], combinations: [null], switches: 1 } },
        { ...row, cycles: [{ bytes: "0" }] }, { ...row, cycles: [{ at: 1, start: null, bytes: "2", limit: null, over: null, firstBytes: "1", firstAt: 2 }] }, { ...row, cycles: [{ at: 1, start: null, bytes: "2", limit: null, over: null, cleared: "2026-02-31" }] }, { ...row, cycles: [{ at: 1, start: null, bytes: "2", limit: null, over: null, cleared: 1 }] }, { ...row, cycles: [{ at: 1, start: null, bytes: "2", limit: null, over: null, source: "c8935301000000000000" }] }, { ...row, cycles: [{ at: 1, start: null, bytes: "2", limit: null, over: null, source: 5 }] }, ...["connectedSec", "totalConnectedSec"].map(key => ({ ...row, cycles: [{ at: 1, start: null, bytes: "2", limit: null, over: null, [key]: -1 }] })), { ...row, date: "2026-02-31" }, { ...row, messages: { sent: "bad" } }, null,
      ];
      for (const invalid of broken) {
        const text = JSON.stringify([invalid]);
        f.cipher.writeJsonFile(file, { ...doc, gzip: await gzipTimeSeries.compress(text) });
        p.plainBytes = Buffer.byteLength(text);
        p.bytes = fs.statSync(file).size;
        f.cipher.writeJsonFile(f.filePath, index);
        for (const edited of [f.filePath, file]) {
          const meta = manifest.files.find(m => m.name === path.basename(edited))!;
          const bytes = fs.readFileSync(edited);
          fs.writeFileSync(path.join(dir, meta.name), bytes);
          meta.bytes = bytes.length;
          meta.sha256 = createHash("sha256").update(bytes).digest("hex");
        }
        fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
        assert.throws(() => f.open().load(), /history/i);
        assert.ok(inspectDataFiles(f.config).some(d => d.path === file && d.status !== "ok"));
        assert.throws(() => backupDataDir(f.config, { keep: 1, now: () => 30_000 }), /history/i);
        assert.ok(fs.existsSync(old.dir));
        assert.throws(() => restoreDataDir(dest.config, dir), /history/i);
        assert.equal(dest.open().load()?.fineSlots[0]?.dl.max, 49);
      }
    } finally { f.cleanup(); dest.cleanup(); }
  });

  it("checks a same-size but mismatched history part before publishing or pruning a backup", async () => {
    const f = history();
    const target = history();
    try {
      await f.add(32);
      const old = backupDataDir(f.config, { now: () => 10_000 });
      const file = f.files()[0]!;
      const size = fs.statSync(file).size;
      const doc = f.cipher.readJsonFile<{ id: string }>(file)!;
      f.cipher.writeJsonFile(file, { ...doc, id: "1".repeat(32) });
      assert.equal(fs.statSync(file).size, size);
      assert.throws(() => backupDataDir(f.config, { keep: 1, now: () => 20_000 }), /history/i);
      assert.deepEqual(fs.readdirSync(path.dirname(old.dir)), [path.basename(old.dir)]);
      assert.ok((await runDoctor(f.config, { notices: [] })).some(c => c.level === "error" && c.label.includes(path.basename(file))));
      restoreDataDir(target.config, old.dir);
      assert.equal(target.open().load()?.daySlots?.[0]?.dl.max, 32);
    } finally { f.cleanup(); target.cleanup(); }
  });

  it("refuses readable archives with damaged sections before retention, restore and rekey", async () => {
    const source = history(), dest = history();
    try {
      const file = source.config.yearReportsFile;
      const archive = new YearArchive({ filePath: file, cipher: source.cipher, compression: gzipTimeSeries });
      archive.load();
      const timeseries = new TimeSeriesRingBuffer();
      const at = Date.now();
      timeseries.journal.topology({ ...driverTopologySnapshot([]), capturedAtMs: at });
      const ref = await archive.capture({ timeseries, getCachedTelemetry: () => null }, at);
      const old = backupDataDir(source.config, { now: () => 10_000 });
      restoreDataDir(dest.config, old.dir);
      const good = fs.readFileSync(dest.config.yearReportsFile);
      const report = archive.get(ref.id)!;
      const next = { ...source.config, dataEncryptionKey: "after_rotation" };
      let now = 20_000;
      for (const invalid of [{ devices: {} }, { traffic: {} }, { devices: { ...report.devices, top: [null] } },
        { coverage: null }, { coverage: { devices: {} } }, { cells: {} }, { router: { sensors: [null] } }]) {
        const gzip = await gzipTimeSeries.compress(JSON.stringify({ ...report, ...invalid }));
        source.cipher.writeJsonFile(file, { version: 1, entries: [{ ...ref, gzip }] });
        const before = fs.readFileSync(file);
        assert.throws(() => backupDataDir(source.config, { keep: 1, now: () => now }), /report/i);
        assert.ok(fs.existsSync(old.dir));
        const raw = backupDataDir(source.config, { now: () => now });
        now += 10_000;
        assert.throws(() => restoreDataDir(dest.config, raw.dir), /report/i);
        assert.deepEqual(fs.readFileSync(dest.config.yearReportsFile), good);
        assert.throws(() => rekeyDataDir(next, source.config.dataEncryptionKey), /report/i);
        assert.deepEqual(fs.readFileSync(file), before);
      }
    } finally { source.cleanup(); dest.cleanup(); }
  });

  it("validates the reports inside an encrypted archive before pruning or replacing anything", async () => {
    const source = history(), dest = history();
    try {
      const file = source.config.yearReportsFile;
      const empty = { version: 1, entries: [] };
      source.cipher.writeJsonFile(file, empty);
      dest.cipher.writeJsonFile(dest.config.yearReportsFile, empty);
      const old = backupDataDir(source.config, { now: () => 10_000 });
      const broken = { id: "a".repeat(32), year: 2026, generatedAtMs: 1, gzip: "bad" };
      source.cipher.writeJsonFile(file, { version: 1, entries: [broken] });
      assert.throws(() => backupDataDir(source.config, { keep: 1, now: () => 20_000 }), /report/i);
      assert.deepEqual(fs.readdirSync(path.dirname(old.dir)), [path.basename(old.dir)]);
      const raw = backupDataDir(source.config);
      assert.throws(() => restoreDataDir(dest.config, raw.dir), /report/i);
      assert.deepEqual(dest.cipher.readJsonFile(dest.config.yearReportsFile), empty);
      const checks = await runDoctor(source.config, { notices: [] });
      assert.ok(checks.some(c => c.level === "error" && /year-reports.*damaged/i.test(c.label)));
    } finally { source.cleanup(); dest.cleanup(); }
  });

  for (const kind of ["stateFile", "smsFile", "timeseriesFile"] as const) {
    it(`does not prune a previously named ${kind} after changing the configured filename`, async () => {
      const f = history();
      try {
        await f.add(23);
        const parts = f.files();
        if (kind !== "timeseriesFile") {
          fs.rmSync(f.filePath);
          for (const file of parts) fs.rmSync(file);
        }
        f.cipher.writeJsonFile(f.config.stateFile, { schemaVersion: 1, timeseries: kind === "stateFile" ? f.ring.toSnapshot() : null });
        if (kind === "smsFile") f.cipher.writeJsonFile(f.config.smsFile, { version: 1, messages: [] });
        const old = backupDataDir(f.config, { now: () => 10_000 });
        const pathBefore = f.config[kind];
        const renamed = { ...f.config, [kind]: path.join(path.dirname(pathBefore), "renamed.json") };
        fs.rmSync(pathBefore);
        if (kind === "timeseriesFile") {
          await new EncryptedTimeSeriesStore({ filePath: renamed.timeseriesFile, cipher: f.cipher, compression: gzipTimeSeries })
            .saveSeries(new TimeSeriesRingBuffer(), Date.now());
        } else {
          f.cipher.writeJsonFile(renamed[kind], kind === "smsFile" ? { version: 1, messages: [] } : { schemaVersion: 1, timeseries: null });
        }
        const partial = backupDataDir(renamed, { now: () => 20_000 });
        assert.throws(() => backupDataDir(renamed, { keep: 1, now: () => 30_000 }), /missing/i);
        assert.ok(fs.existsSync(path.join(old.dir, path.basename(pathBefore))));
        assert.ok(fs.existsSync(partial.dir));
        assert.equal(listBackups(path.dirname(old.dir)).length, 2);
      } finally { f.cleanup(); }
    });
  }

  it("stops retention when a prior manifest cannot identify its stores", async () => {
    const f = history();
    try {
      await f.add(1);
      const old = backupDataDir(f.config, { now: () => 10_000 });
      const file = path.join(old.dir, "manifest.json");
      await f.add(2);
      for (const bad of ["{", "{}", '{"format":1,"files":[null]}', '{"format":1,"files":[]}']) {
        fs.writeFileSync(file, bad);
        assert.throws(() => backupDataDir(f.config, { keep: 1, now: () => 20_000 }), /manifest/i);
        assert.ok(fs.existsSync(old.dir));
      }
      fs.writeFileSync(file, JSON.stringify(old.manifest));
      const replacement = backupDataDir(f.config, { keep: 1, now: () => 20_000 });
      assert.deepEqual(replacement.pruned, [path.basename(old.dir)]);
    } finally { f.cleanup(); }
  });

  it("retains a legacy backup if a new state lost its embedded history without an index", async () => {
    const f = history();
    try {
      await f.add(23);
      const samples = f.ring.toSnapshot();
      const parts = f.files();
      fs.rmSync(f.filePath);
      for (const part of parts) fs.rmSync(part);
      f.cipher.writeJsonFile(f.config.stateFile, { schemaVersion: 1, timeseries: samples });
      const first = backupDataDir(f.config, { now: () => 10_000 });
      f.cipher.writeJsonFile(f.config.stateFile, { schemaVersion: 1, timeseries: null });
      const partial = backupDataDir(f.config, { now: () => 20_000 });
      assert.throws(() => backupDataDir(f.config, { keep: 1, now: () => 30_000 }), /embedded history/i);
      assert.ok(fs.existsSync(first.dir) && fs.existsSync(partial.dir));
      const replacement = { ...f.config, dataEncryptionKey: "after_rotation" };
      const target = new StorageCipher(replacement.dataEncryptionKey);
      target.writeJsonFile(f.config.stateFile, { schemaVersion: 1, timeseries: null });
      assert.throws(() => backupDataDir(replacement, { keep: 1, now: () => 40_000 }), /embedded history/i);
      assert.ok(fs.existsSync(first.dir));
      await f.open(target).saveSeries(new TimeSeriesRingBuffer(), Date.now());
      const complete = backupDataDir(replacement, { keep: 1, now: () => 50_000 });
      assert.equal(complete.pruned.length, 2);
      assert.ok(!fs.existsSync(first.dir));
    } finally { f.cleanup(); }
  });

  it("can reload recovered embedded history beside unindexed parts after rekey", async () => {
    const f = history();
    try {
      await f.add(23);
      const parts = f.files().map(p => [p, fs.readFileSync(p)] as const);
      assert.ok(parts.length > 0);
      fs.rmSync(f.filePath);
      const config = { ...f.config, dataEncryptionKey: "after_rotation" };
      const next = new StorageCipher(config.dataEncryptionKey);
      next.writeJsonFile(config.stateFile, { schemaVersion: 1, timeseries: null });
      const source = config.stateFile + ".unreadable-3000";
      f.cipher.writeJsonFile(source, { schemaVersion: 1, timeseries: f.ring.toSnapshot() });
      const actions = rekeyDataDir(config, f.config.dataEncryptionKey, { now: () => 4000 });
      assert.equal(actions.find(a => a.name === "timeseries.json")?.action, "recovered");
      const store = f.open(next);
      const restored = new TimeSeriesRingBuffer();
      store.restoreSeries(restored, null);
      assert.equal(restored.toSnapshot().fineSlots[0]?.dl.max, 23);
      await store.saveSeries(restored);
      assert.equal(f.open(next).load()?.fineSlots[0]?.dl.max, 23);
      for (const [file, bytes] of parts) assert.deepEqual(fs.readFileSync(file), bytes);
    } finally { f.cleanup(); }
  });

  it("does not consume a quarantined state during rekey if orphan parts have no replacement history", async () => {
    const f = history();
    try {
      await f.add(23);
      fs.rmSync(f.filePath);
      const config = { ...f.config, dataEncryptionKey: "after_rotation" };
      const target = new StorageCipher(config.dataEncryptionKey);
      target.writeJsonFile(config.stateFile, { schemaVersion: 1, timeseries: null });
      const source = config.stateFile + ".unreadable-3000";
      f.cipher.writeJsonFile(source, { schemaVersion: 1, timeseries: null });
      const before = [source, config.stateFile].map(p => fs.readFileSync(p));
      assert.throws(() => rekeyDataDir(config, f.config.dataEncryptionKey), /missing history index/i);
      assert.deepEqual([source, config.stateFile].map(p => fs.readFileSync(p)), before);
    } finally { f.cleanup(); }
  });

  it("recovers embedded samples despite an empty replacement index and retains them through save and restart", async () => {
    const f = history();
    try {
      const file = f.config.stateFile;
      const next = { ...f.config, dataEncryptionKey: "after_rotation" };
      const target = new StorageCipher(next.dataEncryptionKey);
      const old = file + ".unreadable-3000";
      const ring = new TimeSeriesRingBuffer();
      const now = Date.now();
      ring.push({ tsMs: now, downloadBps: 23, uploadBps: null, lteRsrpDbm: null, lteSinrDb: null, nrRsrpDbm: null, nrSinrDb: null, temperatureCelsius: 30 }, now);
      const timeseries = ring.toSnapshot(now);
      f.cipher.writeJsonFile(old, { schemaVersion: 1, timeseries });
      target.writeJsonFile(file, { schemaVersion: 1 });
      await f.open(target).saveSeries(new TimeSeriesRingBuffer(), now);
      const empty = fs.readFileSync(f.filePath);
      const actions = rekeyDataDir(next, f.config.dataEncryptionKey, { now: () => 4000 });
      assert.equal(actions.find(a => a.name === "state.json")?.action, "recovered");
      const store = f.open(target);
      const restored = new TimeSeriesRingBuffer();
      store.restoreSeries(restored, target.readJsonFile<{ timeseries: typeof timeseries }>(file)!.timeseries);
      assert.equal(restored.toSnapshot(now).fineSlots[0]?.dl.max, 23);
      assert.deepEqual(fs.readFileSync(f.filePath + ".replaced-4000"), empty);
      await store.saveSeries(restored, now);
      target.writeJsonFile(file, { schemaVersion: 1 });
      assert.equal(f.open(target).load()?.fineSlots[0]?.dl.max, 23);
      assert.ok(rekeyDataDir(next, f.config.dataEncryptionKey).every(a => a.action !== "recovered"));
    } finally { f.cleanup(); }
  });

  it("resumes recovery after publishing the same embedded samples before the state write", async () => {
    const f = history();
    try {
      const file = f.config.stateFile;
      const next = { ...f.config, dataEncryptionKey: "after_rotation" };
      const target = new StorageCipher(next.dataEncryptionKey);
      await f.add(23);
      const timeseries = f.open().load();
      f.cipher.writeJsonFile(file + ".unreadable-3000", { schemaVersion: 1, timeseries });
      target.writeJsonFile(file, { schemaVersion: 1 });
      target.writeJsonFile(f.filePath, { format: 1, snapshot: timeseries });
      assert.equal(rekeyDataDir(next, f.config.dataEncryptionKey).find(a => a.name === "state.json")?.action, "recovered");
      assert.equal(f.open(target).load()?.fineSlots[0]?.dl.max, 23);
    } finally { f.cleanup(); }
  });

  it("stops before replacing a state with embedded history when a separate generation also has samples", async () => {
    const f = history();
    try {
      const file = f.config.stateFile;
      const next = { ...f.config, dataEncryptionKey: "after_rotation" };
      const target = new StorageCipher(next.dataEncryptionKey);
      const old = file + ".unreadable-3000";
      await f.add(23);
      const timeseries = f.open().load();
      f.cipher.writeJsonFile(old, { schemaVersion: 1, timeseries });
      target.writeJsonFile(file, { schemaVersion: 1 });
      await f.open(target).save(() => timeseries!);
      const files = [old, file, f.filePath];
      const bytes = files.map(name => fs.readFileSync(name));
      assert.throws(() => rekeyDataDir(next, f.config.dataEncryptionKey), /embedded history.*backup/i);
      assert.deepEqual(files.map(name => fs.readFileSync(name)), bytes);
      assert.equal(f.open(target).load()?.fineSlots[0]?.dl.max, 23);
    } finally { f.cleanup(); }
  });

  it("refuses to recover an embedded history that the daemon cannot migrate", () => {
    const f = history();
    try {
      const file = f.config.stateFile;
      const next = { ...f.config, dataEncryptionKey: "after_rotation" };
      new StorageCipher(next.dataEncryptionKey).writeJsonFile(file, { schemaVersion: 1 });
      const old = file + ".unreadable-1700000000000";
      f.cipher.writeJsonFile(old, { schemaVersion: 1, timeseries: { schemaVersion: 2, fineSlots: [], coarseSlots: [] } });
      const original = fs.readFileSync(file);
      assert.throws(() => rekeyDataDir(next, f.config.dataEncryptionKey), /history/i);
      assert.deepEqual(fs.readFileSync(file), original);
      assert.ok(fs.existsSync(old));
    } finally { f.cleanup(); }
  });

  it("checks the exact old, quarantined or plain year archive before rekey changes any store", () => {
    for (const source of ["quarantined", "old", "plaintext", "quarantined-plain"] as const) {
      const f = history();
      try {
        const file = f.config.yearReportsFile;
        const next = { ...f.config, dataEncryptionKey: "after_rotation" };
        const key = new StorageCipher(next.dataEncryptionKey);
        const pending = source.startsWith("quarantined") ? file + ".unreadable-1700000000000" : file;
        key.writeJsonFile(file, { version: 1, entries: [] });
        f.cipher.writeJsonFile(f.config.stateFile, { schemaVersion: 1 });
        const state = fs.readFileSync(f.config.stateFile);
        const broken = { id: "a".repeat(32), year: 2026, generatedAtMs: 1, gzip: "bad" };
        for (const doc of [{ version: 1, entries: [broken] }, { version: 2, entries: [] }]) {
          const plaintext = source.includes("plain");
          if (plaintext) fs.writeFileSync(pending, JSON.stringify(doc), { mode: 0o600 });
          else f.cipher.writeJsonFile(pending, doc);
          const intact = fs.readFileSync(file);
          const candidate = fs.readFileSync(pending);
          assert.throws(() => rekeyDataDir(next, f.config.dataEncryptionKey, { plaintext }), /newer|report/i, source);
          assert.deepEqual(fs.readFileSync(file), intact);
          assert.deepEqual(fs.readFileSync(pending), candidate);
          assert.deepEqual(fs.readFileSync(f.config.stateFile), state);
        }
      } finally { f.cleanup(); }
    }
  });

  it("does not publish an empty index after reboot when prior parts lost their index", async () => {
    const f = history();
    try {
      await f.add(23);
      f.cipher.writeJsonFile(f.config.stateFile, { schemaVersion: 1 });
      const good = backupDataDir(f.config, { keep: 1, now: () => 10_000 });
      const parts = f.files().map(file => [file, fs.readFileSync(file)] as const);
      fs.rmSync(f.filePath);
      const store = f.open();
      const ring = new TimeSeriesRingBuffer();
      assert.throws(() => store.restoreSeries(ring, null), /missing history index/i);
      await assert.rejects(store.saveSeries(ring), /history/i);
      assert.equal(fs.existsSync(f.filePath), false);
      assert.throws(() => backupDataDir(f.config, { keep: 1, now: () => 20_000 }), /missing history index/i);
      assert.equal(fs.existsSync(good.dir), true);
      for (const [file, bytes] of parts) assert.deepEqual(fs.readFileSync(file), bytes);
      assert.ok((await runDoctor(f.config, { notices: [] })).some(c => c.level === "error" && /missing history index/i.test(c.label)));
      restoreDataDir(f.config, good.dir);
      store.restoreSeries(ring, null);
      await store.saveSeries(ring);
      assert.equal(f.open().load()?.fineSlots[0]?.dl.max, 23);
    } finally { f.cleanup(); }
  });

  it("warns about orphaned parts and preserves the last index without touching them", async () => {
    const f = history();
    try {
      f.cipher.writeJsonFile(f.config.stateFile, { schemaVersion: 1 });
      const first = backupDataDir(f.config, { keep: 1, now: () => 10_000 });
      assert.deepEqual(first.manifest.files.map(e => e.name), ["state.json"]);
      await f.add(23);
      const good = backupDataDir(f.config, { keep: 1, now: () => 20_000 });
      const parts = f.files().map(p => [p, fs.readFileSync(p)] as const);
      assert.ok(parts.length > 0);
      fs.rmSync(f.filePath);
      const checks = await runDoctor(f.config, { notices: [] });
      assert.ok(checks.some(c => c.level === "error" && /missing history index/i.test(c.label)));
      const prune = () => backupDataDir(f.config, { keep: 1, now: () => 30_000 });
      assert.throws(prune, /missing history index/i);
      assert.equal(fs.existsSync(good.dir), true);
      assert.deepEqual(backupDataDir(f.config, { now: () => 25_000 }).manifest.files.map(e => e.name), ["state.json"]);
      for (const [file, bytes] of parts) assert.deepEqual(fs.readFileSync(file), bytes);
      assert.equal(fs.existsSync(f.filePath), false);
      restoreDataDir(f.config, good.dir);
      assert.equal(f.open().load()?.fineSlots[0]?.dl.max, 23);
      assert.equal(prune().pruned.length, 2);
    } finally { f.cleanup(); }
  });

  it("keeps the last complete backup across quarantine and the first flush of a replacement", async () => {
    for (const reports of [true, false]) {
      const f = history();
      try {
        const file = reports ? f.config.yearReportsFile : f.filePath;
        const archive = () => new YearArchive({ filePath: file, cipher: f.cipher, compression: gzipTimeSeries });
        f.cipher.writeJsonFile(f.config.stateFile, { schemaVersion: 1 });
        if (reports) {
          const a = archive();
          a.load();
          await a.capture({ timeseries: new TimeSeriesRingBuffer(), getCachedTelemetry: () => null });
        } else await f.add(23);
        const good = backupDataDir(f.config, { now: () => 10_000 });
        fs.writeFileSync(file, "broken");
        if (reports) archive().load();
        else f.open().load();
        assert.equal(fs.existsSync(file), false);
        assert.equal(quarantinedSince(file, 0).length, 1);
        const prune = () => backupDataDir(f.config, { keep: 1, now: () => 30_000 });
        assert.throws(prune, /quarantin|unreadable/i);
        const partial = backupDataDir(f.config, { now: () => 20_000 });
        assert.deepEqual(partial.manifest.files.map(f => f.name), ["state.json"]);
        if (reports) f.cipher.writeJsonFile(file, { version: 1, entries: [] });
        else await f.open().saveSeries(new TimeSeriesRingBuffer());
        assert.throws(prune, /quarantin|unreadable/i);
        assert.equal(fs.existsSync(good.dir), true);
        restoreDataDir(f.config, good.dir);
        if (reports) {
          const a = archive();
          a.load();
          assert.equal(a.list().length, 1);
        } else assert.equal(f.open().load()?.fineSlots[0]?.dl.max, 23);
        fs.renameSync(path.join(f.dataDir, quarantinedSince(file, 0)[0]!), path.join(f.dir, "isolated"));
        assert.equal(prune().pruned.length, 2);
      } finally { f.cleanup(); }
    }
  });

  it("does not prune the only good year archive when its new copy fails to decrypt", () => {
    const f = history();
    try {
      const file = f.config.yearReportsFile;
      f.cipher.writeJsonFile(file, { version: 1, entries: [] });
      const old = backupDataDir(f.config, { now: () => 10_000 });
      fs.writeFileSync(file, "broken");
      assert.throws(() => backupDataDir(f.config, { keep: 1, now: () => 20_000 }));
      assert.deepEqual(fs.readdirSync(path.dirname(old.dir)), [path.basename(old.dir)]);
      assert.equal(restoreDataDir(f.config, old.dir).restored.length, 1);
    } finally { f.cleanup(); }
  });

  it("reports a malformed history index as damaged in doctor without throwing or changing it", async () => {
    const f = history();
    try {
      await f.add(45);
      const good = backupDataDir(f.config);
      const index = f.cipher.readJsonFile<{parts: unknown[]}>(f.filePath)!;
      f.cipher.writeJsonFile(f.filePath, { ...index, parts: [index.parts[0], index.parts[0]] });
      const original = fs.readFileSync(f.filePath);
      assert.ok((await runDoctor(f.config, { notices: [] })).some(c => c.level === "error" && /timeseries.json.*damaged/i.test(c.label)));
      assert.deepEqual(fs.readFileSync(f.filePath), original);
      restoreDataDir(f.config, good.dir);
      assert.equal(f.open().load()?.daySlots?.[0]?.dl.max, 45);
    } finally { f.cleanup(); }
  });

  it("refuses a partial, duplicate or unreferenced set of parts before making any change", async () => {
    const f = history();
    try {
      await f.add(40);
      const { dir, manifest } = backupDataDir(f.config);
      const part = manifest.files.find(e => e.name.includes(".part-"))!;
      const unreferenced = { ...part, name: `timeseries.json.part-${"e".repeat(32)}` };
      fs.copyFileSync(path.join(dir, part.name), path.join(dir, unreferenced.name));
      await f.add(61);
      for (const files of [manifest.files.filter(e => e !== part), [...manifest.files, part], [...manifest.files, unreferenced]]) {
        fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ ...manifest, files }));
        assert.throws(() => restoreDataDir(f.config, dir), /history|duplicate/i);
        assert.equal(f.open().load()?.hourSlots?.[0]?.dl.max, 61);
        assert.ok(!fs.readdirSync(f.dataDir).some(n => n.includes("before-restore")));
      }
      fs.rmSync(f.files()[0]!);
      assert.ok((await runDoctor(f.config, { notices: [] })).some(c => c.level === "error" && c.label.includes(".part-")));
      assert.throws(() => backupDataDir(f.config, { outDir: path.join(f.dir, "unusable") }), /history|ENOENT/i);
      assert.deepEqual(listBackups(path.join(f.dir, "unusable")), []);
    } finally { f.cleanup(); }
  });

  it("retries a concurrent index swap without publishing a mix of old and new parts", async (t) => {
    const f = history();
    try {
      await f.add(2);
      const first = fs.readFileSync(f.filePath);
      await f.add(56);
      const copy = fs.copyFileSync;
      let firstTime = true;
      t.mock.method(fs, "copyFileSync", (from: string, to: string) => {
        if (from === f.filePath && firstTime) {
          fs.writeFileSync(to, first);
          firstTime = false;
        } else copy(from, to);
      });
      const { dir } = backupDataDir(f.config);
      assert.equal(firstTime, false);
      assert.equal(fs.readdirSync(dir).length, 6);
      restoreDataDir(f.config, dir);
      assert.equal(f.open().load()?.fineSlots?.[0]?.dl.max, 56);
    } finally { f.cleanup(); }
  });

  it("refuses a damaged quarantined index before rekey changes any part or a usable replacement", async () => {
    for (const corrupt of ["missing", "wrong-id"]) {
      const f = history();
      try {
        await f.add(80);
        const files = f.files();
        const newer = { ...f.config, dataEncryptionKey: "after_rotation" };
        const cipher = new StorageCipher(newer.dataEncryptionKey);
        const current = f.open(cipher);
        assert.equal(current.load(), null);
        const ring = new TimeSeriesRingBuffer();
        const now = Date.now();
        ring.journal.event("reads", now);
        await current.saveSeries(ring, now);
        const original = fs.readFileSync(f.filePath);
        const quarantine = fs.readdirSync(f.dataDir).find(s => s.startsWith("timeseries.json.unreadable-"))!;
        const old = fs.readFileSync(path.join(f.dataDir, quarantine));
        const first = fs.readFileSync(files[0]!);
        const broken = files.at(-1)!;
        if (corrupt === "missing") fs.rmSync(broken);
        else f.cipher.writeJsonFile(broken, { ...f.cipher.readJsonFile<object>(broken), id: "2".repeat(32) });
        assert.throws(() => rekeyDataDir(newer, f.config.dataEncryptionKey), /history/i);
        assert.deepEqual(fs.readFileSync(f.filePath), original);
        assert.deepEqual(fs.readFileSync(path.join(f.dataDir, quarantine)), old);
        assert.deepEqual(fs.readFileSync(files[0]!), first);
        assert.equal(f.open(cipher).load()?.journal?.usageDay.length, 1);
      } finally { f.cleanup(); }
    }
  });

  it("completes a rotation that stopped between two valid immutable parts", async () => {
    const f = history();
    try {
      await f.add(35);
      const newer = { ...f.config, dataEncryptionKey: "after_rotation" };
      const cipher = new StorageCipher(newer.dataEncryptionKey);
      const part = f.files()[0]!;
      cipher.writeJsonFile(part, f.cipher.readJsonFile(part));
      assert.ok(rekeyDataDir(newer, f.config.dataEncryptionKey).some(r => r.action === "already-current" && r.name === path.basename(part)));
      assert.equal(f.open(cipher).load()?.daySlots?.[0]?.dl.max, 35);
    } finally { f.cleanup(); }
  });

  it("recovers a quarantined history index under the old key and rekeys the parts it needs", async () => {
    const f = history();
    try {
      await f.add(80);
      const newer = { ...f.config, dataEncryptionKey: "after_rotation" };
      const cipher = new StorageCipher(newer.dataEncryptionKey);
      assert.equal(f.open(cipher).load(), null);
      const recovered = rekeyDataDir(newer, f.config.dataEncryptionKey);
      assert.equal(recovered.filter(r => r.action === "rekeyed").length, 4);
      assert.ok(recovered.some(r => r.name === "timeseries.json" && r.action === "recovered"));
      assert.equal(f.open(cipher).load()?.daySlots?.[0]?.dl.max, 80);
      assert.equal(rekeyDataDir(f.config, newer.dataEncryptionKey).filter(r => r.action === "rekeyed").length, 5);
      assert.equal(f.open().load()?.daySlots?.[0]?.dl.max, 80);
    } finally { f.cleanup(); }
  });
});
