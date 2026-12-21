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
