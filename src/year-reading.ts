import type { YearReportResponse } from "./api-contract.ts";
import { CpeControlValidationError } from "./control-error.ts";
import type { readYearQuery } from "./control-input.ts";
import { yearForOutput } from "./redact.ts";
import type { ReportSource, YearArchive } from "./year-archive.ts";
import { coversDate } from "./year-trend.ts";

/** The same calendar views and saved records back REST and MCP. Agents can ask for one day's detail at a time
 * so a summary doesn't fill the conversation with thousands of hourly data points. */
export async function readYearReports(
  archive: YearArchive | undefined, source: ReportSource, { id, date, year }: ReturnType<typeof readYearQuery>, redact: boolean, summary = false,
): Promise<YearReportResponse> {
  const list = { ok: true, reports: archive?.list() ?? [], limit: archive?.limit ?? 0 } as const;
  if (!id && year === undefined) return { ...list, detail: "list", report: null };
  const live = year === undefined ? undefined : await archive?.read(source, year);
  const selected = id ? archive?.get(id) : live?.report;
  if (!selected) throw new CpeControlValidationError("This year report is no longer available.");
  if (date && (!date.startsWith(`${selected.year}-`) || date > selected.through)) {
    throw new CpeControlValidationError("Choose a date in the report.");
  }
  const report = { ...yearForOutput(selected, redact) };
  if (report.traffic && (date || summary)) {
    report.traffic = { ...report.traffic, days: date ? report.traffic.days.filter(d => d.date === date) : [] };
  }
  if (date || summary) {
    // The same rule for the dates only the curve covers. The yearly figures stay.
    // Without a date there is no list at all: an empty one would say that no day had records.
    if (date && report.dates) report.dates = report.dates.filter(d => d.date === date);
    else delete report.dates;
    if (report.trend) report.trend = { ...report.trend, days: date ? report.trend.days.filter(d => coversDate(d, date)) : [] };
  }
  return { ...list, ...(live && { calendar: live.calendar }), detail: date ? "day" : summary ? "summary" : "full", report };
}
