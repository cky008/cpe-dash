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
  return view;
}

export function measuredTraffic(view: TrafficTelemetryDto): TrafficMeasurement | null {
  return measurements.get(view) ?? null;
}
