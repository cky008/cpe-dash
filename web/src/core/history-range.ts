/** Asks the dashboard's history chart to show a range, e.g. from a report date that has only a curve. */
export const HISTORY_EVENT = "fengsui:history";

export interface HistoryRange {
  fromMs: number;
  toMs: number;
  metric: "throughput" | "signal" | "temperature";
}
