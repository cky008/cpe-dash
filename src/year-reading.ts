import type { YearReportResponse } from "./api-contract.ts";
import { CpeControlValidationError } from "./control-error.ts";
import type { readYearQuery } from "./control-input.ts";
import { yearForOutput } from "./redact.ts";
import type { ReportSource, YearArchive } from "./year-archive.ts";

/** The same calendar views and saved records back REST and MCP. Agents can ask for one day's detail at a time
 * so a summary doesn't fill the conversation with thousands of hourly data points. */
export function readYearReports(
  archive: YearArchive | undefined, source: ReportSource, { id, date, year }: ReturnType<typeof readYearQuery>, redact: boolean, summary = false,
): YearReportResponse {
  const list = { ok: true, reports: archive?.list() ?? [], limit: archive?.limit ?? 0 } as const;
  if (!id && year === undefined) return { ...list, detail: "list", report: null };
  const live = year === undefined ? undefined : archive?.preview(source, year);
  const selected = id ? archive?.get(id) : live?.report;
  if (!selected) throw new CpeControlValidationError("This year report is no longer available.");
  if (date && (!date.startsWith(`${selected.year}-`) || date > selected.through)) {
    throw new CpeControlValidationError("Choose a date in the report.");
  }
  const report = yearForOutput(selected, redact);
  if (report.traffic && (date || summary)) {
    report.traffic = { ...report.traffic, days: date ? report.traffic.days.filter(d => d.date === date) : [] };
  }
  return { ...list, ...(live && { calendar: live.calendar }), detail: date ? "day" : summary ? "summary" : "full", report };
}
