import { CpeControlService } from "./cpe-controls.ts";
import { type DeviceReport, buildDeviceReport, statusReadsOf } from "./device-profile.ts";
import { sanitizeDeviceReport } from "./sanitize.ts";
import { BUILD_INFO, FENGSUI_VERSION } from "./version.ts";
import type { GlobalTelemetrySnapshot } from "./cpe-domain.ts";
import { AnswerShapes } from "./answer-shapes.ts";
import { CpeMonitor, type CpeMonitorOptions } from "./cpe-monitor.ts";
import { MutexSessionScheduler, type MutexSessionSchedulerOptions } from "./scheduler.ts";
import type { EncryptedStateStore } from "./state-store.ts";
import type { TimeSeriesRingBuffer } from "./timeseries.ts";
import type { YearArchive } from "./year-archive.ts";

/**
 * The CPE-facing core shared by every adapter (REST, SSE, MCP, Telegram, SMS, alerts):
 * one scheduler (the only path to an admin session), the read side and the write side.
 *
 * Dependency direction: adapters → `monitor` / `controls` → `scheduler` → the connection it builds
 * for the router's brand from `connection` and `family` (`src/drivers/connection.ts`).
 */
export interface FengSuiCore {
  readonly stateStore: EncryptedStateStore;
  readonly scheduler: MutexSessionScheduler;
  readonly monitor: CpeMonitor;
  readonly controls: CpeControlService;
  readonly reports?: YearArchive;
  /** The structure of the router's latest answers, for the device report. */
  readonly answers: AnswerShapes;
}

export interface FengSuiCoreOptions
  extends Omit<MutexSessionSchedulerOptions, "stateStore">,
    Omit<CpeMonitorOptions, "scheduler" | "stateStore" | "timeseries"> {
  stateStore: EncryptedStateStore;
  timeseries: TimeSeriesRingBuffer;
  reports?: YearArchive;
}

export function createFengSuiCore(options: FengSuiCoreOptions): FengSuiCore {
  const { stateStore, timeseries } = options;
  const answers = new AnswerShapes();
  const scheduler = new MutexSessionScheduler({
    connection: { ...options.connection, answers },
    stateStore,
    family: options.family,
    maxQueueDepth: options.maxQueueDepth,
    layer2InitialBackoffMs: options.layer2InitialBackoffMs,
    layer2MaxBackoffMs: options.layer2MaxBackoffMs,
    stopGraceMs: options.stopGraceMs,
    allowLegacyLoginAfterScram: options.allowLegacyLoginAfterScram,
    now: options.now,
    log: options.log,
  });
  const monitor = new CpeMonitor({
    scheduler,
    stateStore,
    timeseries,
    pollIntervalMs: options.pollIntervalMs,
    neighborScanIntervalMs: options.neighborScanIntervalMs,
    stateFlushIntervalMs: options.stateFlushIntervalMs,
    smsCountersEnabled: options.smsCountersEnabled,
    log: options.log,
    timeseriesStore: options.timeseriesStore,
    monotonicNow: options.monotonicNow,
  });
  const controls = new CpeControlService({ scheduler, monitor, stateStore });
  // A generic redial or reboot on a model nobody verified is checked by the polls that follow it
  monitor.on("telemetry", (snapshot: GlobalTelemetrySnapshot) => scheduler.notePollForWrites(snapshot));
  // Another router (its address, its brand, or its model at the same address): a report never mixes two
  for (const event of ["connection:changed", "device:changed"]) scheduler.on(event, () => answers.clear());
  return { stateStore, scheduler, monitor, controls, reports: options.reports, answers };
}

/** Stop polling, save the time series, drain the in-flight session (`finally` logout) and flush encrypted state. */
export async function stopFengSuiCore(core: FengSuiCore): Promise<void> {
  core.monitor.stop();
  // Its own file, if it has one (a failure is reported by the write-failure listeners): before the
  // state's last save, so that save no longer carries an earlier version's copy of it
  await core.monitor.flushTimeseries().catch(() => undefined);
  await core.scheduler.stop();
}

/**
 * The desensitized device report (structure only: endpoints, codes, read-backs, never a value from the
 * router), as FengSui settings → Device and the agents' `get_device_report` hand it out to be shared.
 */
export function deviceReportOf(core: FengSuiCore): DeviceReport {
  return sanitizeDeviceReport(
    buildDeviceReport({
      probe: core.monitor.getDeviceProbe(),
      apiErrors: core.scheduler.apiErrorSnapshot(),
      fengsuiVersion: FENGSUI_VERSION,
      build: BUILD_INFO,
      generatedAtIso: new Date().toISOString(),
      access: core.scheduler.device.snapshot(),
      writes: core.scheduler.genericWrites,
      statusReads: statusReadsOf(core.monitor.getCachedTelemetry()?.status),
      listData: {
        neighbors: (core.monitor.getCachedNeighbors()?.totalCount ?? 0) > 0,
        topology: (core.monitor.getCachedTopology()?.hosts.length ?? 0) > 0,
      },
      answers: core.answers.snapshot(),
    })
  );
}
