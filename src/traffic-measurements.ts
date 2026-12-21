import type { TrafficTelemetryDto } from "./cpe-domain.ts";
import type { DriverTraffic } from "./protocols/readings.ts";

/**
 * Public telemetry has numeric placeholders on old clients. Keep the actual nullable counters
 * only for the lifetime of the poll, without putting another copy in state, SSE, the API or logs.
 */
export type TrafficMeasurement = Omit<DriverTraffic, "monthSeconds" | "dataLimitBytes" | "dataAlertPercent">;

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

/** A counter delta and the usage history that consumes it must span the same
 * continuous observation window. Allow modest jitter in reported uptime. */
export const measurementGap = (intervalMs: number) => Math.max(15_000, Math.min(600_000, intervalMs * 3));
export const measuredUptime = (n: number | null | undefined): number | null =>
  n != null && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? n : null;
export const uptimeRestarted = (before: number | null | undefined, now: number | null) =>
  before != null && now !== null && before > now + 30;
