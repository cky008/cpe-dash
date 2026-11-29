import { formatClock } from "../core/format.ts";
import { DEFAULT_FRAME_MS, type Freshness, REFRESH_AFTER_HIDDEN_MS, frameInterval, freshness, readingRouter } from "../core/freshness.ts";
import type { AppContext } from "./context.ts";
import { byId, setText, show } from "./dom.ts";

/**
 * Marks the dashboard with how current its readings are (`data-freshness` on #dashboardView, which
 * the stylesheet greys out when stale) and says so in a line at its top, which a phone shows too.
 * A tab that comes back after a while loads fresh snapshots instead of waiting for the next events.
 */
export function mountFreshness(ctx: AppContext, opts: { reload(): Promise<void> }): () => Freshness {
  const view = byId("dashboardView");
  const note = byId("staleNote");
  let previousFrame: number | null = null;
  let latestFrame: number | null = null;
  let frameMs = DEFAULT_FRAME_MS;
  let current: Freshness = "stale";

  const apply = (): void => {
    const { telemetry, sse, scheduler, avoidance } = ctx.store.state;
    const captured = telemetry?.capturedAtMs ?? null;
    if (captured !== latestFrame) {
      previousFrame = latestFrame;
      latestFrame = captured;
      if (previousFrame !== null) frameMs = frameInterval(previousFrame, latestFrame);
    }
    current = freshness({ capturedAtMs: captured, sseLive: sse.state === "live", reading: readingRouter(scheduler, avoidance), frameMs, now: ctx.now() });
    if (view.dataset["freshness"] !== current) view.dataset["freshness"] = current;
    // Nothing read yet is the cards' own "waiting" state, not an old reading
    const stale = current === "stale" && captured !== null;
    show(note, stale);
    if (stale) setText(note, ctx.t("fresh.stale_hint", { time: formatClock(captured, false) }));
  };

  ctx.store.subscribe(["telemetry", "sse", "scheduler"], apply);
  ctx.tr.onChange(apply);
  ctx.onTick(apply);

  let hiddenAt: number | null = null;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      hiddenAt = ctx.now();
      return;
    }
    const away = hiddenAt === null ? 0 : ctx.now() - hiddenAt;
    hiddenAt = null;
    if (away >= REFRESH_AFTER_HIDDEN_MS) void opts.reload().catch(() => undefined);
    apply();
  });
  apply();
  return () => current;
}
