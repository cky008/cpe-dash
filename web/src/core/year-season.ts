/** December and the following January belong to the same edition. */
export function reportSeason(now: number): number | null {
  const date = new Date(now);
  const month = date.getMonth();
  return month === 11 ? date.getFullYear() : month === 0 ? date.getFullYear() - 1 : null;
}
