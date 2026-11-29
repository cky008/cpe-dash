/**
 * The console's dialogs are lazy chunks: settings alone is about 50 KiB gzip, and on a phone its first press
 * showed nothing until the chunk had arrived. Their download now starts when a press looks likely (the pointer
 * over the button, keyboard focus on it, the start of a touch), so the chunk is usually there by the click.
 * Nothing is fetched for a button nobody comes near, so the first paint's budget stays as it is.
 */

export const INTENT_EVENTS = ["pointerover", "focusin", "touchstart"] as const;

export function prefetchOnIntent(
  on: (type: (typeof INTENT_EVENTS)[number], listener: (event: { target: unknown }) => void) => void,
  actionOf: (target: unknown) => string | undefined,
  loaders: Readonly<Record<string, () => Promise<unknown>>>
): void {
  const started = new Set<string>();
  const warm = (event: { target: unknown }): void => {
    const action = actionOf(event.target);
    const load = action === undefined ? undefined : loaders[action];
    if (action === undefined || !load || started.has(action)) return;
    started.add(action);
    // A failed download is tried again on the next hint, or by the press itself
    load().catch(() => started.delete(action));
  };
  for (const type of INTENT_EVENTS) on(type, warm);
}
