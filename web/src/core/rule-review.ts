import { type Forward, type ListMode, sameRules } from "../../../src/network-rules.ts";

/** What saving a rule table changes, row by row. A save always sends every row, edited or not. */
export interface RuleReview<T> {
  removed: T[];
  rows: Array<{ row: T; changed: boolean }>;
  /** A rule this save adds, edits or activates is on, so it applies without another step. */
  startsNow: boolean;
}

/** `switching` activates a stored list, so its unchanged rows start to apply as well. */
export function reviewRules<T extends { enabled: boolean }>(before: readonly T[], after: readonly T[], switching: boolean): RuleReview<T> {
  const within = (list: readonly T[], row: T) => list.some(other => sameRules([other], [row]));
  const rows = after.map(row => ({ row, changed: !within(before, row) }));
  return {
    removed: before.filter(row => !within(after, row)),
    rows,
    startsNow: rows.some(({ row, changed }) => row.enabled && (changed || switching)),
  };
}

/** On the allow list in use, a rule that is removed, disabled or edited stops letting its old traffic through. */
export function narrowsAllowList<T extends { enabled: boolean }>(mode: ListMode, removed: readonly T[], switching: boolean): boolean {
  return mode === "allow" && !switching && removed.some(row => row.enabled);
}

/** A source limit narrows who can connect. Without one, an enabled forward is open to any address. */
export function openToAll(rows: readonly Forward[]): boolean {
  return rows.some(row => row.enabled && !row.remote);
}
