import type { KeyValueStorage } from "./prefs.ts";

/** December and the following January belong to the same edition. */
export function reportSeason(now: number): number | null {
  const date = new Date(now);
  const month = date.getMonth();
  return month === 11 ? date.getFullYear() : month === 0 ? date.getFullYear() - 1 : null;
}

/** A new release may add an exact edition. Otherwise one drawing serves the cover,
 * every chapter and the detail pages across both months. Store only a year number. */
export function yearTemplatePicker<T extends { year: number }>(
  templates: readonly T[], storage: Pick<KeyValueStorage, "getItem" | "setItem">, draw = Math.random, prefix = "fengsui.yearTemplate.",
): (year: number) => T | undefined {
  const picked = new Map<number, T>();
  return year => {
    const exact = templates.find(template => template.year === year);
    if (exact) return exact;
    const previous = picked.get(year);
    if (previous) return previous;
    const eligible = templates.filter(template => template.year < year);
    if (!eligible.length) return undefined;
    const key = prefix + year;
    let saved: string | null = null;
    try { saved = storage.getItem(key); } catch { /* Per-tab choice only. */ }
    const known = eligible.find(template => String(template.year) === saved);
    const chosen = known ?? eligible[Math.floor(draw() * eligible.length)]!;
    picked.set(year, chosen);
    if (!known) {
      try { storage.setItem(key, String(chosen.year)); } catch { /* Storage may be disabled or full. */ }
    }
    return chosen;
  };
}
