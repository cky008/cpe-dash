import type { YearReportResponse } from "./api-contract.ts";
import { CpeControlValidationError } from "./control-error.ts";
import type { readYearQuery } from "./control-input.ts";
import { yearForOutput } from "./redact.ts";
import type { YearArchive } from "./year-archive.ts";

/** The same saved records back REST and MCP. Agents can ask for one day's detail at a time
 * so a summary doesn't fill the conversation with thousands of hourly data points. */
export function readYearReports(
  archive: YearArchive | undefined, { id, date }: ReturnType<typeof readYearQuery>, redact: boolean, summary = false,
): YearReportResponse {
  const list = { ok: true, reports: archive?.list() ?? [], limit: archive?.limit ?? 0 } as const;
  if (!id) return { ...list, detail: "list", report: null };
  const saved = archive?.get(id);
  if (!saved) throw new CpeControlValidationError("This year report is no longer available.");
  if (date && (!date.startsWith(`${saved.year}-`) || date > saved.through)) {
    throw new CpeControlValidationError("Choose a date in the saved report.");
  }
  const report = yearForOutput(saved, redact);
  if (report.traffic && (date || summary)) {
    report.traffic = { ...report.traffic, days: date ? report.traffic.days.filter(d => d.date === date) : [] };
  }
  return { ...list, detail: date ? "day" : summary ? "summary" : "full", report };
}
