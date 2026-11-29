import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { summaryLines } from "../web/src/core/chart.ts";

type Row = { dl: number | null; ul: number | null; peak: number | null };
const rows: Row[] = [
  { dl: 10, ul: 2, peak: 40 },
  { dl: 80, ul: null, peak: 200 },
  { dl: 25, ul: 3, peak: 30 },
];
const fmt = (v: number): string => `${v} Mbps`;

describe("web core: a chart in words", () => {
  it("gives each line its latest and highest value, formatted as its axis", () => {
    const lines = summaryLines(
      rows,
      [
        { label: "Down", value: (r: Row) => r.dl },
        { label: "Up", value: (r: Row) => r.ul },
      ],
      fmt
    );
    assert.deepEqual(lines, [
      { label: "Down", latest: "25 Mbps", highest: "80 Mbps" },
      { label: "Up", latest: "3 Mbps", highest: "3 Mbps" },
    ]);
  });

  it("leaves out peak lines and lines with no value at all", () => {
    const lines = summaryLines(
      rows,
      [
        { label: "Down peak", peak: true, value: (r: Row) => r.peak },
        { label: "Gone", value: () => null },
        { label: "Not a number", value: () => Number.NaN },
        { label: "Up", value: (r: Row) => r.ul },
      ],
      fmt
    );
    assert.deepEqual(lines, [{ label: "Up", latest: "3 Mbps", highest: "3 Mbps" }]);
  });

  it("says nothing for a chart with no samples", () => {
    assert.deepEqual(summaryLines([], [{ label: "Down", value: (r: Row) => r.dl }], fmt), []);
  });
});
