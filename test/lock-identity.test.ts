import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { liveLockHolder, processStartIdentity, tryAcquireFileLock } from "../src/encrypted-file.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

const BOOT_ID = "0b5e2a1c-3d4f-4a6b-9c8d-7e6f5a4b3c2d";
const onLinux = fs.existsSync("/proc/sys/kernel/random/boot_id");

async function startSleeper(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(child, "spawn");
  return child;
}

describe("the daemon lock and a reused PID", () => {
  it("reads the boot and a process's start time from /proc, and nothing it cannot read", () => {
    const proc = (stat: string) => (file: string) => {
      if (file === "/proc/sys/kernel/random/boot_id") return `${BOOT_ID}\n`;
      if (file === "/proc/42/stat") return stat;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };
    // A command name with spaces and a parenthesis in it: fields are counted after the last ")"
    const stat = `42 (node (x) y) S 1 42 42 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 11 0 987654 1000000 500\n`;
    assert.equal(processStartIdentity(42, proc(stat)), `${BOOT_ID}/987654`);
    assert.equal(processStartIdentity(7, proc(stat)), null, "no such process");
    assert.equal(processStartIdentity(42, proc("42 (short) S 1")), null, "a stat line cut short");
    assert.equal(
      processStartIdentity(42, () => {
        throw new Error("no /proc here");
      }),
      null
    );
  });

  it("writes the owner's start identity, and takes over a lock whose PID now belongs to a process started later", { skip: !onLinux && "needs /proc" }, async () => {
    const dir = tempDir("fengsui-lock-identity-");
    const lockPath = path.join(dir, "state.json.lock");
    const sleeper = await startSleeper();
    try {
      const own = tryAcquireFileLock(lockPath);
      assert.equal(own.ok, true);
      assert.equal(fs.readFileSync(lockPath, "utf8"), `${process.pid}\n${processStartIdentity(process.pid)}\n`);
      if (own.ok) own.lock.release();

      const pid = sleeper.pid ?? 0;
      // The sleeper wrote this lock itself: it holds it
      fs.writeFileSync(lockPath, `${pid}\n${processStartIdentity(pid)}\n`);
      assert.equal(liveLockHolder(lockPath), pid);
      assert.deepEqual(tryAcquireFileLock(lockPath), { ok: false, heldByPid: pid });
      // A lock an earlier version wrote (the PID alone) still counts while that PID lives
      fs.writeFileSync(lockPath, `${pid}\n`);
      assert.deepEqual(tryAcquireFileLock(lockPath), { ok: false, heldByPid: pid });

      // A daemon killed by a power cut left its lock; after the reboot its PID went to the sleeper
      fs.writeFileSync(lockPath, `${pid}\n${BOOT_ID}/1\n`);
      assert.equal(liveLockHolder(lockPath), null);
      const taken = tryAcquireFileLock(lockPath);
      assert.equal(taken.ok, true, "the daemon starts instead of failing on every restart");
      assert.equal(fs.readFileSync(lockPath, "utf8").split("\n")[0], `${process.pid}`);
      if (taken.ok) taken.lock.release();
    } finally {
      sleeper.kill();
      removeTempDir(dir);
    }
  });
});
