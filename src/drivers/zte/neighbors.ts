import { neighbourOf } from "../cells.ts";
import type { DriverNeighbour, DriverRat } from "../../protocols/readings.ts";
import { isPlainObject } from "../../protocols/values.ts";

/** The last neighbor readings held by zWRT: structured cells or semicolon-separated radio rows. */
export function zwrtNeighbors(rat: DriverRat, value: unknown): DriverNeighbour[] | null {
  const rows = typeof value === "string" ? value.slice(0, 16384).split(";").map((row) => row.trim()).filter(Boolean) : value;
  if (!Array.isArray(rows)) return null;
  const result: DriverNeighbour[] = [];
  for (const row of rows.slice(0, 128)) {
    let cell: DriverNeighbour | null = null;
    if (typeof row === "string") {
      const fields = row.slice(0, 512).split(",").map((field) => field.trim());
      const bandAt = fields.findIndex((field) => /^[bn]\d{1,3}$/i.test(field));
      const start = bandAt >= 2 ? bandAt - 2 : 0;
      const signalAt = bandAt >= 2 ? bandAt + 1 : 2;
      cell = neighbourOf(rat, { pci: fields[start], arfcn: fields[start + 1], band: bandAt >= 2 ? fields[bandAt] : null, rsrp: fields[signalAt], rsrq: fields[signalAt + 1], sinr: fields[signalAt + 2] }, 10);
    } else if (isPlainObject(row)) {
      cell = neighbourOf(rat, { pci: row["pci"], arfcn: row["earfcn"] ?? row["arfcn"] ?? row["channel"], band: row["band"], rsrp: row["rsrp"], rsrq: row["rsrq"], sinr: row["sinr"] ?? row["snr"] }, 10);
    }
    if (cell?.pci != null && cell.arfcn !== null) result.push(cell);
  }
  return rows.length === 0 || result.length > 0 ? result : null;
}
