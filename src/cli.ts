#!/usr/bin/env node
import { createRouterFetch, peekCertificate } from "./pinned-fetch.ts";
import { CertificateTrust, type RouterCertificate } from "./router-trust.ts";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { AgentTestService } from "./agent-test-service.ts";
import type { AlertEngine } from "./alert-engine.ts";
import { switchExperimentalWrite } from "./experimental-switch.ts";
import type { AuditLog } from "./audit-log.ts";
import { type ConsoleSettings, type CpeConnection, type RouterPasswordReuse, resetLoginProof } from "./console-settings.ts";
import { loadConfig } from "./config.ts";
import type { FengSuiCore } from "./core.ts";
import type { CpeControlService } from "./cpe-controls.ts";
import type { CpeMonitor } from "./cpe-monitor.ts";
import { type FileLockHandle, tryAcquireFileLock } from "./encrypted-file.ts";
import { FengSuiHttpServer } from "./http-server.ts";
import { CpeControlValidationError } from "./control-error.ts";
import { backupDataDir, formatDoctorReport, rekeyDataDir, restoreDataDir, runDoctor } from "./maintenance.ts";
import { AccessControlMcpTools } from "./mcp-access-tools.ts";
import { CellularMcpTools } from "./mcp-cellular-tools.ts";
import { FengSuiMcpServer } from "./mcp-server.ts";
import { RuntimeSampler } from "./metrics.ts";
import { McpStdioBridge, runStdioProcess } from "./mcp-stdio-bridge.ts";
import { type BeaconKeyMaterial, PeerDaemonGuard, type PeerTransport, createUdpPeerTransport } from "./peer-guard.ts";
import { t } from "./i18n.ts";
import type { NotificationHub } from "./notify/hub.ts";
import type { TelegramBot } from "./notify/telegram-bot.ts";
import type { WebhookNotifier } from "./notify/webhook.ts";
import type { MutexSessionScheduler } from "./scheduler.ts";
import type { WanSelfHeal } from "./self-heal.ts";
import { assembleServices } from "./services.ts";
import { SmsMcpTools } from "./sms/mcp-tools.ts";
import type { SmsService } from "./sms/service.ts";
import type { SseEventBus } from "./sse-bus.ts";
import type { EncryptedStateStore } from "./state-store.ts";
import type { TimeSeriesRingBuffer } from "./timeseries.ts";
import type { AppConfig } from "./types.ts";
import { timestampStream } from "./log-stamp.ts";
import { gzipTimeSeries } from "./timeseries-gzip.ts";

export type CliMode = "serve" | "mcp" | "doctor" | "backup" | "restore" | "rekey" | "reset-login" | "help";

export interface ParsedCliCommand {
  mode: CliMode;
  envPath?: string;
  /** `backup --out <dir>` */
  outDir?: string;
  /** `backup --keep <n>`: afterwards, only the newest n backups stay in the folder. */
  keep?: number;
  /** `restore <backup dir>` */
  target?: string;
  /** `rekey --old-key-stdin`: read the previous DATA_ENCRYPTION_KEY from stdin instead of FENGSUI_OLD_DATA_KEY. */
  oldKeyStdin?: boolean;
  /** `rekey --plaintext`: encrypt stores written without encryption (and copies moved aside for that). */
  plaintext?: boolean;
  /** Notices for the user (e.g. deprecated flags), printed to stderr. */
  warnings: string[];
}

export function parseCliCommand(argv: ReadonlyArray<string>): ParsedCliCommand {
  const args = argv.slice(2);
  let mode: CliMode = "serve";
  let envPath: string | undefined;
  let outDir: string | undefined;
  let keep: number | undefined;
  let target: string | undefined;
  let oldKeyStdin = false;
  let plaintext = false;
  const warnings: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h" || arg === "help") {
      return { mode: "help", envPath, warnings };
    }
    if (arg === "serve") {
      mode = "serve";
      continue;
    }
    if (arg === "mcp" || arg === "doctor" || arg === "backup" || arg === "restore" || arg === "rekey" || arg === "reset-login") {
      mode = arg;
      continue;
    }
    if (arg === "--out" && mode === "backup" && typeof args[i + 1] === "string") {
      outDir = args[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--keep" && mode === "backup") {
      const value = args[i + 1] ?? "";
      if (!/^[1-9]\d{0,3}$/.test(value)) throw new Error('"--keep" takes how many backups to keep, 1 to 9999: cpe-dash backup --keep 7');
      keep = Number(value);
      i += 1;
      continue;
    }
    if (arg === "--old-key-stdin" && mode === "rekey") {
      oldKeyStdin = true;
      continue;
    }
    if (arg === "--plaintext" && mode === "rekey") {
      plaintext = true;
      continue;
    }
    if (mode === "restore" && target === undefined && !arg.startsWith("-")) {
      target = arg;
      continue;
    }
    if (arg === "--poll") {
      warnings.push(
        '"--poll" is ignored: "cpe-dash mcp" is a stateless bridge to the serve daemon, which does the polling'
      );
      continue;
    }
    if (arg === "--env" && typeof args[i + 1] === "string") {
      envPath = args[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith("--env=")) {
      envPath = arg.slice("--env=".length);
      continue;
    }
    throw new Error(`Unknown CLI argument "${arg}". Run with --help for usage.`);
  }
  if (mode === "restore" && target === undefined) throw new Error('"restore" needs the backup directory: cpe-dash restore <dir>');

  return { mode, envPath, warnings, ...(outDir ? { outDir } : {}), ...(keep ? { keep } : {}), ...(target ? { target } : {}), ...(oldKeyStdin ? { oldKeyStdin } : {}), ...(plaintext ? { plaintext } : {}) };
}

/** A second daemon on the same data directory would run its own CPE scheduler next to ours. */
export class DaemonAlreadyRunningError extends Error {
  readonly heldByPid: number | null;

  constructor(lockPath: string, heldByPid: number | null) {
    super(
      `Another FengSui daemon (pid ${heldByPid ?? "unknown"}) already owns ${lockPath}: only one daemon may talk to the CPE. Point MCP agents at it with "cpe-dash mcp" (stdio bridge) or its /mcp endpoint.`
    );
    this.name = "DaemonAlreadyRunningError";
    this.heldByPid = heldByPid;
  }
}

export interface FengSuiRuntimeStack {
  config: AppConfig;
  stateStore: EncryptedStateStore;
  timeseries: TimeSeriesRingBuffer;
  core: FengSuiCore;
  scheduler: MutexSessionScheduler;
  monitor: CpeMonitor;
  controls: CpeControlService;
  sseBus: SseEventBus;
  mcpServer: FengSuiMcpServer;
  httpServer: FengSuiHttpServer;
  /** `null` when SMS_ENABLED=false. */
  sms: SmsService | null;
  /** `null` without a `peerTransport` (tests) or with PEER_DISCOVERY_ENABLED=false. */
  peerGuard: PeerDaemonGuard | null;
  alertEngine: AlertEngine | null;
  /** The daemon also guards experimental locks and cellular changes with ordinary rollback off. */
  selfHeal: WanSelfHeal | null;
  /** The AI agent test at one click and its reminders. */
  agentTest: AgentTestService;
  /** Router connection, console login and tokens (encrypted `settings.json`). */
  settings: ConsoleSettings;
  audit: AuditLog;
  /** No router connection yet: the background work waits for the console's setup. */
  awaitingSetup(): boolean;
  notificationHub: NotificationHub | null;
  telegramBot: TelegramBot | null;
  webhook: WebhookNotifier | null;
  /** Initialize the scheduler and start background work (polling, SMS sync, alerts, notifications). */
  start(): Promise<void>;
  /** Stop every subsystem in dependency order, flush encrypted stores and release the daemon lock. */
  close(): Promise<void>;
  /** `true` once `close()` began (a stop can arrive while `start()` is still running). */
  isClosed(): boolean;
  /** Synchronously release the daemon lock (for `process.on("exit")`). */
  releaseLocks(): void;
}

export interface FengSuiRuntimeOptions {
  config: AppConfig;
  envPath?: string;
  /** CPE transport (tests inject the mock router here). */
  fetchImpl?: typeof fetch;
  /** With `fetchImpl`: a test's stand-ins for trusting a router's own certificate (left out: the mock router needs none). */
  certificateTrust?: CertificateTrust;
  peekCertificate?: (url: string, signal: AbortSignal | null) => Promise<RouterCertificate | null>;
  /** Transport for notifications and external WAN checks. Never the router transport. */
  notifyFetchImpl?: typeof fetch;
  /** Re-apply `TZ` to `process.env` when `/api/session/reset-breaker` reloads `.env` (CLI only). */
  applyTimeZone?: boolean;
  /** LAN beacon transport for the cross-host duplicate-daemon guard (the CLI passes UDP; omit to disable). */
  peerTransport?: PeerTransport;
  log?: (line: string) => void;
}

/**
 * Assemble the serve daemon: the only FengSui process that talks to the CPE. It takes an exclusive
 * lock on the data directory (`<STATE_FILE>.lock`) first, so a second daemon fails fast instead of
 * running a second scheduler, breaker and state writer, and refuses to store anything unencrypted.
 */
export function createFengSuiRuntime(options: FengSuiRuntimeOptions): FengSuiRuntimeStack {
  const { config } = options;
  if (!config.dataEncryptionKey.trim()) {
    throw new Error(
      "DATA_ENCRYPTION_KEY must be set in .env (a long random string; setups from before v1.5.0 may key on CPE_PASSWORD instead): FengSui never stores its data unencrypted"
    );
  }
  const lockPath = `${config.stateFile}.lock`;
  const acquired = tryAcquireFileLock(lockPath);
  if (!acquired.ok) {
    throw new DaemonAlreadyRunningError(lockPath, acquired.heldByPid);
  }
  try {
    return assembleRuntime(options, acquired.lock);
  } catch (err) {
    acquired.lock.release();
    throw err;
  }
}

function assembleRuntime(options: FengSuiRuntimeOptions, daemonLock: FileLockHandle): FengSuiRuntimeStack {
  const { config, envPath } = options;
  const log = options.log ?? ((line: string) => console.warn(line));
  // The daemon reaches its router through a request function that trusts a certificate by its fingerprint where its
  // owner said so (an HTTPS page with a certificate of its own); a test's mock router needs none of it
  const trust = new CertificateTrust();
  // An injected router is a simulation. Only use an explicitly injected internet there.
  const notifyFetchImpl = options.notifyFetchImpl ?? (options.fetchImpl ? undefined : fetch);
  const services = assembleServices({
    config,
    log,
    ...(options.fetchImpl !== undefined
      ? { fetchImpl: options.fetchImpl, ...(options.certificateTrust ? { certificateTrust: options.certificateTrust } : {}), ...(options.peekCertificate ? { peekCertificate: options.peekCertificate } : {}) }
      : { fetchImpl: createRouterFetch(trust), certificateTrust: trust, peekCertificate }),
    ...(notifyFetchImpl ? { notifyFetchImpl } : {}),
    reloadConfig: () => reloadConfig(),
    timeseriesCompression: gzipTimeSeries,
  });
  const { core, scheduler, sseBus, sms, settings, audit, agentTest, telegramBot } = services;

  // REST and SSE ask the HTTP server (the console's setting, else its config, which reset-breaker reloads); MCP follows here
  const accessTools = new AccessControlMcpTools({
    core,
    allowWrites: () => services.behaviour().agentAccessControl,
    redactSensitive: () => services.behaviour().redactApi,
  });
  const cellularTools = new CellularMcpTools({ core });
  const mcpServer = new FengSuiMcpServer({
    core,
    allowMutations: () => services.behaviour().agentWrites,
    redactSensitive: () => services.behaviour().redactApi,
    selfHealStatus: () => services.selfHealStatus(),
    // Agents testing this router: the owner's switch, then the console's own switch per write; every probe is audited
    experimental: {
      allowed: () => services.behaviour().agentExperimental,
      change: (request) => {
        const result = switchExperimentalWrite(settings, scheduler.device, request, "agent");
        if (result.detail !== null) audit.record({ action: "settings.experimental", outcome: result.ok ? "applied" : "refused", detail: result.detail });
        return result;
      },
      probed: (outcome, detail) => audit.record({ action: "router.probe", outcome, detail }),
    },
    onToolCall: (toolName) => agentTest.noteToolCall(toolName),
    toolProviders: sms
      ? [
          accessTools,
          cellularTools,
          new SmsMcpTools({
            sms,
            access: () => services.behaviour().agentSms,
            // One recipient policy and hourly budget for MCP and token REST sends alike
            guard: sms.agentGuard,
          }),
        ]
      : [accessTools, cellularTools],
  });

  // The process's own memory, CPU and event-loop delay, for /metrics (watching it over weeks on a NAS)
  const runtime = new RuntimeSampler();
  const httpServer = new FengSuiHttpServer({
    log,
    config,
    api: services.api,
    sseBus,
    mcpServer,
    settings,
    audit,
    runtimeSample: () => runtime.sample({ sseClients: sseBus.getClientCount(), telegramPending: telegramBot?.pendingNotifications ?? null }),
    agentTest,
  });
  /** `/api/session/reset-breaker`: `.env` again, and every store re-encrypted under the key it names now. */
  const applyReload = async (): Promise<void> => {
    const reloaded = loadConfig({ envPath });
    if (!reloaded.dataEncryptionKey.trim()) {
      throw new CpeControlValidationError("CPE_PASSWORD / DATA_ENCRYPTION_KEY is empty in .env; refusing to re-encrypt stored data under an empty key");
    }
    await services.applyConfig(reloaded);
    httpServer.setConfig(reloaded);
    if (options.applyTimeZone) applyProcessTimeZone(reloaded);
  };
  // Each reload reads the current configuration after the previous rotation
  // has finished. Concurrent resets must not interleave store generations.
  let previousReload = Promise.resolve();
  const reloadConfig = (): Promise<void> => {
    previousReload = previousReload.then(applyReload, applyReload);
    return previousReload;
  };

  // Keyed on the router connection saved in the console, as the client is (.env only seeds it on the first start)
  const peerGuard = options.peerTransport
    ? new PeerDaemonGuard({ keySource: () => beaconKeyMaterial(settings.cpe), transport: options.peerTransport })
    : null;
  if (peerGuard) {
    const raiseDuplicate = (key: "alerts.duplicate_daemon_standby" | "alerts.duplicate_daemon_leader", address: string): void => {
      scheduler.raiseAlert({
        severity: "critical",
        code: "DUPLICATE_DAEMON",
        messageZh: t("zh-CN", key, { address }),
        messageEn: t("en", key, { address }),
      });
    };
    peerGuard.on("standby", (leader: { address: string }) => {
      scheduler.setPeerStandby(leader.address);
      telegramBot?.setStandby(true);
      raiseDuplicate("alerts.duplicate_daemon_standby", leader.address);
    });
    peerGuard.on("peer", (event: { peer?: { address: string }; standby: boolean }) => {
      if (!event.standby && event.peer) raiseDuplicate("alerts.duplicate_daemon_leader", event.peer.address);
    });
    peerGuard.on("resume", () => {
      scheduler.setPeerStandby(null);
      telegramBot?.setStandby(false);
      scheduler.raiseAlert({
        severity: "info",
        code: "DUPLICATE_DAEMON_CLEARED",
        messageZh: t("zh-CN", "alerts.duplicate_daemon_cleared"),
        messageEn: t("en", "alerts.duplicate_daemon_cleared"),
      });
    });
  }

  let started = false;
  let closed = false;
  return {
    config,
    stateStore: services.stateStore,
    timeseries: services.timeseries,
    core,
    scheduler,
    monitor: services.monitor,
    controls: services.controls,
    sseBus,
    mcpServer,
    httpServer,
    sms,
    peerGuard,
    alertEngine: services.alertEngine,
    selfHeal: services.selfHeal,
    agentTest,
    settings,
    audit,
    awaitingSetup: () => services.awaitingSetup(),
    notificationHub: services.notificationHub,
    telegramBot,
    webhook: services.webhook,
    async start(): Promise<void> {
      if (started) return;
      started = true;
      services.start();
      runtime.start();
      if (peerGuard) {
        // Hear a running daemon's reply before the first CPE session, so a newcomer starts on standby
        peerGuard.start();
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      // A stop that arrived meanwhile wins: nothing may start polling or open a CPE session after it
      if (closed) return;
      if (!settings.loginConfigured) {
        log(`[fengsui] First start: open the web console and enter the setup code ${settings.issueCode("setup")} to choose the console password (valid for an hour; a restart gives a new one)`);
      }
      if (services.awaitingSetup()) {
        log("[fengsui] No router connection yet: the web console's setup asks for it (nothing logs in to the router until then)");
        return;
      }
      await services.startBackground(true);
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      peerGuard?.stop();
      runtime.stop();
      await services.close(() => httpServer.close());
      daemonLock.release();
    },
    releaseLocks(): void {
      daemonLock.release();
    },
    isClosed(): boolean {
      return closed;
    },
  };
}

/**
 * Start the background work, then bind the HTTP port. Any failure (e.g. `EADDRINUSE`) closes the
 * stack in order before it propagates, so the process never exits with a CPE session open or the
 * Telegram poller running. Resolves the bound address, or `null` with `WEB_ENABLED=false`.
 */
export async function startServeDaemon(stack: FengSuiRuntimeStack): Promise<{ host: string; port: number } | null> {
  try {
    await stack.start();
    if (stack.isClosed() || !stack.config.webEnabled) return null;
    const bound = await stack.httpServer.listen();
    if (!stack.isClosed()) return bound;
    // Stopped while the port was being bound: close() found no server yet, so release it here
    await stack.httpServer.close(0);
    return null;
  } catch (err) {
    await stack.close().catch(() => undefined);
    throw err;
  }
}

/** The LAN beacon's key material: the saved router connection's password and host (`null` before one is saved). */
export function beaconKeyMaterial(connection: CpeConnection | null): BeaconKeyMaterial | null {
  if (!connection?.password) return null;
  try {
    return { secret: connection.password, cpeHost: new URL(connection.url).hostname };
  } catch {
    return null;
  }
}

/** A data key shorter than this draws a startup notice (`openssl rand -hex 32` gives 64). */
export const MIN_DATA_KEY_LENGTH = 32;

/**
 * Notices for configuration that works but leaks or risks something, printed to stderr at startup:
 * a data key that falls back to CPE_PASSWORD or is short, the saved router password still opening
 * the console (`reuse`, from the console store), and a switch meant to be on only for a while.
 */
export function startupNotices(
  config: Pick<AppConfig, "cpePassword" | "dataEncryptionKey"> & Partial<Pick<AppConfig, "cpeAllowLegacyLoginAfterScram" | "cpeAllowPlaintextLogin">>,
  reuse: RouterPasswordReuse = { tokenName: null, login: false }
): string[] {
  const notices: string[] = [];
  if (config.cpePassword !== "" && config.dataEncryptionKey === config.cpePassword) {
    notices.push(
      "DATA_ENCRYPTION_KEY is not set, so the encrypted data is keyed to CPE_PASSWORD in .env: keep that value even though the router password is now managed in the console. Move to a dedicated key with `cpe-dash rekey`; restarting with a different key instead leaves the files unreadable (quarantined as *.unreadable-<timestamp>)."
    );
  } else if (config.dataEncryptionKey !== "" && config.dataEncryptionKey.length < MIN_DATA_KEY_LENGTH) {
    notices.push(
      `DATA_ENCRYPTION_KEY is shorter than ${MIN_DATA_KEY_LENGTH} characters: a copy of data/ (a backup, an old disk) could be opened by guessing it. Make a long random one with \`openssl rand -hex 32\` and move to it with \`cpe-dash rekey\`; restarting with a different key instead leaves the files unreadable.`
    );
  }
  if (reuse.tokenName !== null) {
    notices.push(
      `The router's admin password is also the token "${reuse.tokenName}" (imported from .env), so it sits in the config of every REST and MCP client that uses it and links Telegram chats with /auth. Create a token for those clients in FengSui settings → Tokens, then revoke "${reuse.tokenName}" there.`
    );
  }
  if (reuse.login) {
    notices.push("The console password is the router's admin password: whoever knows one knows the other. Choose another one in FengSui settings → Password.");
  }
  if (config.cpeAllowLegacyLoginAfterScram === true) {
    notices.push(
      "CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM=true: a connection test in the console may send the password the legacy way to a router that has logged in with SCRAM, which costs one of its login attempts if it is still that router. Use it only to set up a router that replaced it at the same address, and set it back to false once the new one is saved."
    );
  }
  if (config.cpeAllowPlaintextLogin === true) {
    notices.push(
      "CPE_ALLOW_PLAINTEXT_LOGIN=true: a router whose login page asks for its password Base64-encoded gets it that way, which anyone on the network between FengSui and the router can read. Keep it on only for such a router, on a network you trust."
    );
  }
  return notices;
}

/**
 * Apply `TZ` from `.env` to this process (Node re-reads `process.env.TZ` on assignment), so local
 * timestamps such as the `<Date>` of sent SMS match the router's clock. Returns `true` on change.
 */
export function applyProcessTimeZone(
  config: Pick<AppConfig, "timeZone">,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!config.timeZone || env["TZ"] === config.timeZone) return false;
  env["TZ"] = config.timeZone;
  return true;
}

export function formatCliHelp(): string {
  return [
    "FengSui (烽燧 / cpe-dash) — Huawei 5G CPE Ultra 6 (H168-383) Telemetry, Control & MCP Platform",
    "",
    "Usage:",
    "  cpe-dash [serve] [--env <path>]   Start the daemon: Web dashboard, REST API, SSE and HTTP MCP (/mcp)",
    "  cpe-dash mcp [--env <path>]       Stdio MCP bridge for local agents, forwarding to the daemon's /mcp",
    "  cpe-dash doctor [--env <path>]    Offline self-check: config, data directory, stores, running daemon",
    "  cpe-dash backup [--out <dir>] [--keep <n>]",
    "                                    Copy the encrypted stores with a checksum manifest (daemon may run);",
    "                                    --keep: then delete all but the newest n backups in that folder",
    "  cpe-dash restore <dir>            Put a backup back (daemon stopped; replaced files are kept)",
    "  cpe-dash rekey [--old-key-stdin]  Re-encrypt under the current DATA_ENCRYPTION_KEY and recover copies",
    "                                    moved aside after a key change (old key: FENGSUI_OLD_DATA_KEY or stdin)",
    "  cpe-dash rekey --plaintext        Encrypt stores written without encryption (yours), and copies moved aside for that",
    "  cpe-dash reset-login              Forgot the console password: get a one-time reset code from the",
    "                                    daemon running on this host (proves access to its .env)",
    "  cpe-dash --help                   Show this help message",
    "",
    "Only the serve daemon talks to the CPE (one admin session, one breaker). The stdio bridge keeps no",
    "state: it reads MCP_DAEMON_URL (default http://127.0.0.1:<WEB_PORT>/mcp) and API_TOKEN from .env.",
  ].join("\n");
}

function redirectConsoleToStderrForStdioMcp(): void {
  const writeStderr = (...items: unknown[]): void => {
    const line = items
      .map((item) => (typeof item === "string" ? item : JSON.stringify(item)))
      .join(" ");
    process.stderr.write(`${line}\n`);
  };
  console.log = writeStderr;
  console.info = writeStderr;
  console.warn = writeStderr;
}

/**
 * `cpe-dash reset-login`: ask the daemon on this host for a one-time console reset code. The request
 * goes to loopback and carries an HMAC of the data key, so only someone who can read this `.env`
 * (a shell on the NAS or in the container) gets a code.
 */
export async function runResetLogin(
  config: AppConfig,
  opts: { fetchImpl?: typeof fetch; write?: (line: string) => void; now?: () => number } = {}
): Promise<number> {
  const write = opts.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  if (!config.dataEncryptionKey) {
    write("✗ DATA_ENCRYPTION_KEY (or CPE_PASSWORD) is empty in .env: there is nothing to prove access with");
    return 1;
  }
  try {
    const res = await (opts.fetchImpl ?? fetch)(`http://127.0.0.1:${config.webPort}/api/setup/reset-code`, {
      method: "POST",
      headers: { "X-FengSui-Proof": resetLoginProof(config.dataEncryptionKey, (opts.now ?? Date.now)()) },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    const body = (await res.json()) as { code?: unknown };
    if (!res.ok || typeof body.code !== "string") {
      write(`✗ the daemon refused (HTTP ${res.status}); run this on the daemon's host with its .env`);
      return 1;
    }
    write(`Reset code: ${body.code} (valid 15 minutes, once). On the console's sign-in page choose "Forgot password" ("Can't sign in?" when password sign-in is off), enter it and set a new password; where password sign-in is off, the code alone signs you in.`);
    return 0;
  } catch (err) {
    write(`✗ no daemon answered on 127.0.0.1:${config.webPort}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

/** First line of a stream (the old key piped into `rekey --old-key-stdin`). */
async function readFirstLine(input: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8").split(/\r?\n/)[0]?.trim() ?? "";
}

/** `doctor` / `backup` / `restore` / `rekey`; resolves the exit code. None of them talks to the CPE. */
export async function runMaintenance(
  cmd: ParsedCliCommand,
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  stdin: AsyncIterable<Buffer | string> = process.stdin
): Promise<number> {
  let config: AppConfig;
  try {
    config = loadConfig({ envPath: cmd.envPath });
  } catch (err) {
    write(`✗ configuration: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  try {
    if (cmd.mode === "doctor") {
      const checks = await runDoctor(config, { notices: startupNotices(config) });
      write(formatDoctorReport(checks));
      return checks.some((c) => c.level === "error") ? 1 : 0;
    }
    if (cmd.mode === "backup") {
      const { dir, manifest, pruned } = backupDataDir(config, { outDir: cmd.outDir, ...(cmd.keep ? { keep: cmd.keep } : {}) });
      write(`Backed up ${manifest.files.map((f) => f.name).join(", ") || "nothing (no data yet)"} to ${dir}`);
      if (pruned.length > 0) write(`Deleted ${pruned.length} older backup(s): ${pruned.join(", ")}`);
      return 0;
    }
    if (cmd.mode === "restore") {
      const { restored, movedAside } = restoreDataDir(config, cmd.target ?? "");
      write(`Restored ${restored.join(", ")}${movedAside.length > 0 ? `; previous files kept as ${movedAside.join(", ")}` : ""}`);
      return 0;
    }
    const oldKey = cmd.oldKeyStdin ? await readFirstLine(stdin) : (process.env["FENGSUI_OLD_DATA_KEY"] ?? "");
    if (!oldKey && !cmd.plaintext) {
      write("✗ rekey needs the previous DATA_ENCRYPTION_KEY (or the old CPE_PASSWORD if it was unset): set FENGSUI_OLD_DATA_KEY or pipe it with --old-key-stdin; --plaintext alone encrypts stores written without encryption");
      return 1;
    }
    const results = rekeyDataDir(config, oldKey || null, { plaintext: cmd.plaintext === true });
    for (const r of results) {
      const mark = r.action === "not-decryptable" ? "✗" : r.action === "plaintext" ? "!" : "✓";
      const note = r.action === "plaintext" ? " (stored without encryption, left as it is: if it is yours, run cpe-dash rekey --plaintext)" : "";
      write(`${mark} ${r.name}: ${r.action}${r.source ? ` (from ${r.source})` : ""}${note}`);
    }
    return results.some((r) => r.action === "not-decryptable" || r.action === "plaintext") ? 1 : 0;
  } catch (err) {
    write(`✗ ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

export async function runCli(argv: ReadonlyArray<string> = process.argv): Promise<void> {
  const cmd = parseCliCommand(argv);

  if (cmd.mode === "help") {
    process.stdout.write(`${formatCliHelp()}\n`);
    return;
  }

  for (const warning of cmd.warnings) process.stderr.write(`[fengsui] Warning: ${warning}\n`);

  if (cmd.mode === "mcp") {
    redirectConsoleToStderrForStdioMcp();
    await runStdioBridge(loadConfig({ envPath: cmd.envPath }));
    return;
  }

  if (cmd.mode === "reset-login") {
    process.exitCode = await runResetLogin(loadConfig({ envPath: cmd.envPath }));
    return;
  }

  if (cmd.mode === "doctor" || cmd.mode === "backup" || cmd.mode === "restore" || cmd.mode === "rekey") {
    process.exitCode = await runMaintenance(cmd);
    return;
  }

  // The daemon's log lines say when they were written (docker logs without -t, Synology's log view)
  timestampStream(process.stdout);
  timestampStream(process.stderr);
  const config = loadConfig({ envPath: cmd.envPath });
  applyProcessTimeZone(config);
  const stack = createFengSuiRuntime({
    config,
    envPath: cmd.envPath,
    applyTimeZone: true,
    peerTransport: config.peerDiscoveryEnabled ? createUdpPeerTransport({ port: config.peerDiscoveryPort }) : undefined,
  });
  // `exit` listeners run synchronously (also after uncaught errors); graceful paths use close()
  process.once("exit", () => stack.releaseLocks());

  const shutdown = serveShutdown(() => stack.close(), {
    exit: (code) => process.exit(code),
    log: (line) => process.stdout.write(`${line}\n`),
  });
  // Registered before startup: a docker stop during startup must still log out of the CPE and flush
  process.once("SIGINT", () => void shutdown.run("Received SIGINT"));
  process.once("SIGTERM", () => void shutdown.run("Received SIGTERM"));
  installCrashHandlers(process, shutdown, (line) => process.stderr.write(`${line}\n`));

  const boundAddress = await startServeDaemon(stack);
  if (shutdown.started) return;
  // Without the web server nothing else holds the process open: every timer of the daemon is unref'd, so Node would
  // exit (code 0) right after the start. This one keeps it serving until a signal's shutdown exits.
  if (!boundAddress) holdProcessOpen();
  for (const notice of startupNotices(config, await stack.settings.routerPasswordReuse())) process.stderr.write(`[fengsui] Notice: ${notice}\n`);
  const smsSummary = stack.sms ? `sms=on (mirror ${stack.sms.mirror.size} messages)` : "sms=off (SMS_ENABLED=false)";

  // `serve` daemon mode
  if (boundAddress) {
    process.stdout.write(
      `[fengsui] HTTP + SSE + MCP server listening on http://${boundAddress.host}:${boundAddress.port} (cpe=${config.cpeUrl}, poll=${config.pollIntervalMs}ms, mcpHttp=${config.mcpHttpEnabled})\n`
    );
  } else {
    process.stdout.write(
      `[fengsui] Background telemetry daemon started with WEB_ENABLED=false (cpe=${config.cpeUrl}, poll=${config.pollIntervalMs}ms)\n`
    );
  }
  const rollbackMs = stack.selfHeal?.lockRollbackAfterMs ?? 0;
  const redialMs = stack.selfHeal?.reconnectAfterMs ?? 0;
  process.stdout.write(
    `[fengsui] ${smsSummary}, alerts=${stack.alertEngine?.enabled ? "on" : "off"}, telegram=${stack.telegramBot ? "on" : "off"}, webhook=${stack.webhook ? "on" : "off"}, lockRollback=${rollbackMs > 0 ? `${rollbackMs / 60_000}min` : "off"}, wanReconnect=${redialMs > 0 ? `${redialMs / 60_000}min` : "off"}\n`
  );
}

/**
 * How long `serve`'s shutdown may take before the process exits anyway: inside Docker Compose's
 * `stop_grace_period: 15s` (and `docker run --stop-timeout 15`), so the exit is the daemon's own and
 * never a SIGKILL halfway through writing a file.
 */
export const SHUTDOWN_DEADLINE_MS = 12_000;

export interface ServeShutdown {
  /** Close everything once (later calls do nothing), then exit with `code`, or 1 if closing failed. */
  run(reason: string, code?: number): Promise<void>;
  /** Whether a shutdown has begun. */
  readonly started: boolean;
}

/**
 * `serve`'s shutdown: close the services, then exit. A step that throws (a disk that is full or
 * read-only, say) is logged and the exit still comes, with code 1; a close that takes longer than
 * `deadlineMs` exits anyway, also with code 1, rather than wait for the container's SIGKILL.
 */
export function serveShutdown(
  close: () => Promise<void>,
  opts: { exit: (code: number) => void; log: (line: string) => void; deadlineMs?: number }
): ServeShutdown {
  const deadlineMs = opts.deadlineMs ?? SHUTDOWN_DEADLINE_MS;
  let started = false;
  return {
    get started() {
      return started;
    },
    async run(reason: string, code = 0): Promise<void> {
      if (started) return;
      started = true;
      opts.log(`[fengsui] ${reason}, flushing encrypted state and closing server...`);
      // Not unref'd: it must still fire when the close waits on something that does not hold the process open
      const deadline = setTimeout(() => {
        opts.log(`[fengsui] Shutdown still not done after ${Math.round(deadlineMs / 1000)}s, exiting without waiting for the rest`);
        opts.exit(code === 0 ? 1 : code);
      }, deadlineMs);
      let exitCode = code;
      try {
        await close();
      } catch (err) {
        opts.log(`[fengsui] Shutdown error: ${err instanceof Error ? err.message : String(err)}`);
        if (exitCode === 0) exitCode = 1;
      } finally {
        clearTimeout(deadline);
      }
      opts.exit(exitCode);
    },
  };
}

/**
 * The last line of defence for `serve`. A promise rejection nobody handled (a background task's
 * edge case, say) is logged and the daemon keeps running: Node's default would end the process on
 * the spot, without writing its state or logging out of the router. An exception nobody caught leaves
 * the process in a state nothing vouches for, so it is logged and the daemon shuts down as on a
 * signal (logout, every store written), exiting with code 1 for its supervisor to restart it.
 */
export function installCrashHandlers(proc: Pick<NodeJS.EventEmitter, "on">, shutdown: Pick<ServeShutdown, "run">, log: (line: string) => void): void {
  const describe = (err: unknown): string => (err instanceof Error ? (err.stack ?? err.message) : String(err));
  proc.on("unhandledRejection", (reason: unknown) => {
    log(`[fengsui] Unhandled promise rejection (the daemon keeps running): ${describe(reason)}`);
  });
  proc.on("uncaughtException", (err: unknown) => {
    log(`[fengsui] Uncaught exception, shutting down: ${describe(err)}`);
    void shutdown.run("Uncaught exception", 1);
  });
}

/**
 * Keep the process alive with a timer that is not unref'd (the daemon's own timers all are, so that
 * they never hold up an exit). `serve` needs it when no HTTP server is listening (`WEB_ENABLED=false`);
 * the shutdown ends the process with `process.exit`. Returns the function that lets it go.
 */
export function holdProcessOpen(): () => void {
  const timer = setInterval(() => undefined, 2 ** 31 - 1);
  return () => clearInterval(timer);
}

/**
 * `cpe-dash mcp`: forward stdio NDJSON to the daemon until stdin ends, then exit once every
 * forwarded request has been answered. Never opens a CPE session itself.
 */
async function runStdioBridge(config: AppConfig): Promise<void> {
  const log = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };
  // The agent may close every pipe at once: a log line after that is lost, never a crash
  process.stderr.on("error", () => undefined);
  const bridge = new McpStdioBridge({ daemonUrl: config.mcpDaemonUrl, apiToken: config.apiToken, log });
  runStdioProcess(bridge, process, log);
  process.stderr.write(`[fengsui-mcp] stdio bridge ready -> ${bridge.daemonUrl} (no CPE session in this process)\n`);
}

/**
 * Detect whether `moduleUrl` is the process entry script. Both sides are resolved with `realpath`
 * because npm links the `cpe-dash` bin as a symlink, so `process.argv[1]` is the link path while
 * `import.meta.url` is the real module path.
 */
export function isCliEntryPoint(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isCliEntryPoint(process.argv[1], import.meta.url)) {
  runCli(process.argv).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[fengsui] Fatal startup error: ${msg}\n`);
    process.exit(1);
  });
}
