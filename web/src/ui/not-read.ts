import type { SchedulerStatusSnapshot } from "../../../src/api-contract.ts";
import { notReadText } from "../core/controls-block.ts";
import type { AppContext } from "./context.ts";

/**
 * Said when a change stops because the router could not be read first: why the daemon stands back, where
 * it says. `status` is the one that came with the answer, which may be ahead of the event stream.
 */
export function tellNotRead(ctx: AppContext, status?: SchedulerStatusSnapshot): void {
  const { scheduler, avoidance } = ctx.store.state;
  ctx.toast(ctx.t(notReadText(status ?? scheduler, status?.avoidance ?? avoidance)), "warning");
}
