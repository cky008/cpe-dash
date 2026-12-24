import type { TrafficTelemetryDto } from "./cpe-domain.ts";
import type { DriverTraffic } from "./protocols/readings.ts";
import { reportedIccid, reportedImsi, reportedSlot, type SimCardStatus } from "./router-status.ts";

/** Compare only reported values in memory. A missing field is not a SIM change.
 * A known switch invalidates all three old fields, even if the new SIM reports just one. */
export class TrafficSim {
  #slot: string | null = null;
  #iccid: string | null = null;
  #imsi: string | null = null;

  changed(sim: SimCardStatus | null | undefined, ids?: { iccid?: string | null; imsi?: string | null }): boolean {
    const slot = reportedSlot(sim);
    const iccid = reportedIccid(ids?.iccid);
    const imsi = reportedImsi(ids?.imsi);
    const changed = (slot !== null && this.#slot !== null && slot !== this.#slot)
      || (iccid !== null && this.#iccid !== null && iccid !== this.#iccid)
      || (imsi !== null && this.#imsi !== null && imsi !== this.#imsi);
    if (changed) this.reset();
    this.#slot = slot ?? this.#slot;
    this.#iccid = iccid ?? this.#iccid;
    this.#imsi = imsi ?? this.#imsi;
    return changed;
  }

  reset(): void {
    this.#slot = this.#iccid = this.#imsi = null;
  }
}

/**
 * Public telemetry has numeric placeholders on old clients. Keep the actual nullable counters
 * only for the lifetime of the poll, without putting another copy in state, SSE, the API or logs.
 */
export type TrafficMeasurement = Omit<DriverTraffic, "dataLimitBytes" | "dataAlertPercent"> & {
  /** How long the router was connected since its running totals were last cleared. HiLink alone reports it. */
  totalSeconds: number | null;
};

const measurements = new WeakMap<TrafficTelemetryDto, TrafficMeasurement>();

export function rememberTraffic(view: TrafficTelemetryDto, values: TrafficMeasurement | null): TrafficTelemetryDto {
  if (values) measurements.set(view, values);
  if (values?.downloadBytesPerSec == null) {
    (view.unreportedRates ??= []).push("download");
    view.downloadRateFormatted = "--";
  }
  if (values?.uploadBytesPerSec == null) {
    (view.unreportedRates ??= []).push("upload");
    view.uploadRateFormatted = "--";
  }
  if (values?.todayBytes == null) {
    (view.unreportedUsage ??= []).push("today");
    view.todayUsedFormatted = "--";
  }
  if (values?.monthDownloadBytes == null) (view.unreportedUsage ??= []).push("monthDownload");
  if (values?.monthUploadBytes == null) (view.unreportedUsage ??= []).push("monthUpload");
  if (values?.monthTotalBytes == null && (values?.monthDownloadBytes == null || values.monthUploadBytes == null)) {
    (view.unreportedUsage ??= []).push("month");
    view.monthTotalFormatted = "--";
  }
  return view;
}

export function measuredTraffic(view: TrafficTelemetryDto): TrafficMeasurement | null {
  return measurements.get(view) ?? null;
}

/** A slow poll needs room for normal scheduling and session delays. Never
 * assign several hours of unobserved activity to a single hourly reading. */
export function measurementGap(intervalMs: number): number {
  const minute = 60_000;
  const ceiling = Math.max(10 * minute, Math.min(intervalMs, 60 * minute) + minute);
  return Math.max(15_000, Math.min(ceiling, intervalMs * 3));
}
export const measuredUptime = (n: number | null | undefined): number | null =>
  n != null && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? n : null;
export const uptimeRestarted = (before: number | null | undefined, now: number | null) =>
  before != null && now !== null && before > now + 30;
