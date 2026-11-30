import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { SHUTDOWN_DEADLINE_MS, holdProcessOpen, installCrashHandlers, serveShutdown } from "../src/cli.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

const cliPath = path.resolve(process.cwd(), "src", "cli.ts");

/** A `serve` daemon in a child process, on a data directory of its own and a router address nothing listens on. */
function spawnServe(dir: string, env: Readonly<Record<string, string>>): { child: ChildProcessWithoutNullStreams; output: () => string } {
  const envPath = path.join(dir, ".env");
  const lines = {
    CPE_URL: "http://127.0.0.1:65534",
    DATA_ENCRYPTION_KEY: "serve_process_test_key",
    STATE_FILE: path.join(dir, "state.json"),
    WEB_PORT: "0",
    SMS_ENABLED: "false",
    ...env,
  };
  fs.writeFileSync(envPath, Object.entries(lines).map(([k, v]) => `${k}=${v}`).join("\n"), "utf8");
  const child = spawn(process.execPath, ["--experimental-strip-types", cliPath, "serve", `--env=${envPath}`], { stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  return { child, output: () => output };
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

describe("serve process", () => {
  it("keeps running with WEB_ENABLED=false until a signal stops it", { timeout: 60_000 }, async () => {
    const dir = tempDir("fengsui-serve-headless-");
    const { child, output } = spawnServe(dir, { WEB_ENABLED: "false" });
    try {
      assert.ok(await waitFor(() => output().includes("WEB_ENABLED=false"), 30_000), output());
      // Still there once the start is long over (it used to exit with code 0 right away)
      await new Promise((resolve) => setTimeout(resolve, 2000));
      assert.equal(child.exitCode, null, output());
      child.kill("SIGTERM");
      const [code] = (await once(child, "exit")) as [number | null];
      assert.equal(code, 0, output());
      assert.match(output(), /Received SIGTERM/);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      removeTempDir(dir);
    }
  });

  it("holds the event loop open until let go", async () => {
    const release = holdProcessOpen();
    const before = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    release();
    const after = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    assert.equal(after, before - 1);
  });
});

describe("serve shutdown", () => {
  function recorder() {
    const exits: number[] = [];
    const lines: string[] = [];
    return { exits, lines, opts: { exit: (code: number) => exits.push(code), log: (line: string) => lines.push(line) } };
  }

  it("closes once and exits with code 0", async () => {
    const r = recorder();
    let closes = 0;
    const shutdown = serveShutdown(async () => {
      closes += 1;
    }, r.opts);
    assert.equal(shutdown.started, false);
    await Promise.all([shutdown.run("Received SIGTERM"), shutdown.run("Received SIGINT")]);
    assert.equal(shutdown.started, true);
    assert.equal(closes, 1);
    assert.deepEqual(r.exits, [0]);
    assert.match(r.lines[0] ?? "", /Received SIGTERM, flushing encrypted state/);
  });

  it("still exits when a close step throws, with code 1", async () => {
    const r = recorder();
    await serveShutdown(() => Promise.reject(new Error("ENOSPC: no space left on device")), r.opts).run("Received SIGTERM");
    assert.deepEqual(r.exits, [1]);
    assert.match(r.lines.join("\n"), /Shutdown error: ENOSPC/);
  });

  it("exits at the deadline when closing hangs, inside the compose grace", async () => {
    assert.ok(SHUTDOWN_DEADLINE_MS < 15_000, "before stop_grace_period sends SIGKILL");
    const r = recorder();
    let finish: () => void = () => undefined;
    const run = serveShutdown(() => new Promise<void>((resolve) => (finish = resolve)), { ...r.opts, deadlineMs: 20 }).run("Received SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(r.exits, [1]);
    assert.match(r.lines.join("\n"), /not done after 0s/);
    finish();
    await run;
  });

  it("keeps a non-zero code it was asked for", async () => {
    const r = recorder();
    await serveShutdown(() => Promise.resolve(), r.opts).run("Uncaught exception", 1);
    assert.deepEqual(r.exits, [1]);
  });
});

describe("serve crash handlers", () => {
  it("logs a rejection nobody handled and keeps running, and shuts down with code 1 on an uncaught exception", () => {
    const proc = new EventEmitter();
    const lines: string[] = [];
    const runs: Array<[string, number | undefined]> = [];
    installCrashHandlers(proc, { run: async (reason, code) => void runs.push([reason, code]) }, (line) => lines.push(line));
    proc.emit("unhandledRejection", new Error("a background task's edge case"));
    proc.emit("unhandledRejection", "not an error");
    assert.deepEqual(runs, [], "a stray rejection does not stop the daemon");
    assert.match(lines[0] ?? "", /Unhandled promise rejection \(the daemon keeps running\): Error: a background task's edge case/);
    assert.match(lines[1] ?? "", /: not an error$/);
    proc.emit("uncaughtException", new TypeError("boom"));
    assert.deepEqual(runs, [["Uncaught exception", 1]]);
    assert.match(lines[2] ?? "", /Uncaught exception, shutting down: TypeError: boom/);
  });
});
