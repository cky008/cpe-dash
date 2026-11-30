import { formatClock } from "../core/format.ts";
import { reconnectView } from "../core/freshness.ts";
import { pauseView } from "../core/pause-view.ts";
import type { AppContext } from "./context.ts";
import { byId, h, holdBusy, icon, markBusy, mount, setText } from "./dom.ts";

type BannerTone = "warn" | "danger" | "info";

const WRONG_PASSWORD_CODES = new Set(["108006", "108002", "108001"]);

/** A line of a banner: fixed text, or text that changes every second (a countdown), redrawn in place. */
type Line = string | (() => string);

interface BannerSpec {
  kind: string;
  tone: BannerTone;
  iconName: string;
  title: string;
  lines: ReadonlyArray<Line>;
  action?: { node: HTMLElement; signature: string };
  breathe?: boolean;
}

/** What a banner shows apart from its live lines: while it stays the same, the banner's DOM is kept. */
function signature(spec: BannerSpec): string {
  return [spec.kind, spec.tone, spec.iconName, spec.title, spec.breathe ? "b" : "", spec.action?.signature ?? "", ...spec.lines.map((line) => (typeof line === "string" ? line : "~"))].join("\u0000");
}

const liveLines = new WeakMap<HTMLElement, Array<[HTMLElement, () => string]>>();

function banner(spec: BannerSpec): HTMLElement {
  const live: Array<[HTMLElement, () => string]> = [];
  const lines = spec.lines.map((line) => {
    if (typeof line === "string") return h("div", { class: "muted" }, line);
    const el = h("div", { class: "muted num" }, line());
    live.push([el, line]);
    return el;
  });
  const node = h(
    "div",
    { class: `fs-banner ${spec.breathe ? "fs-breathe" : ""}`, data: { tone: spec.tone, kind: spec.kind, signature: signature(spec) } },
    icon(spec.iconName, `text-lg mt-0.5 ${spec.tone === "danger" ? "text-error" : spec.tone === "warn" ? "text-warning" : "text-info"}`),
    h("div", { class: "flex-1 min-w-0 space-y-0.5" }, h("div", { class: "font-semibold" }, spec.title), ...lines),
    spec.action?.node ?? null
  );
  liveLines.set(node, live);
  return node;
}

/**
 * Put the banners in `area`, keeping the DOM of each banner whose content is unchanged: a redraw
 * then neither restarts its breathing nor takes the focus off its button. Live lines are updated in
 * place. Returns the kinds now shown, most severe first.
 */
export function reconcileBanners(area: HTMLElement, specs: ReadonlyArray<BannerSpec>): string[] {
  const existing = new Map<string, HTMLElement>();
  for (const child of area.children) if (child instanceof HTMLElement && child.dataset["kind"]) existing.set(child.dataset["kind"], child);
  const nodes = specs.map((spec) => {
    const old = existing.get(spec.kind);
    return old && old.dataset["signature"] === signature(spec) ? old : banner(spec);
  });
  const same = nodes.length === area.children.length && nodes.every((node, i) => area.children[i] === node);
  if (!same) mount(area, ...nodes);
  for (const node of nodes) for (const [el, text] of liveLines.get(node) ?? []) setText(el, text());
  return specs.map((spec) => spec.kind);
}

/**
 * Global state banners under the header, most severe first: breaker (423), lost SSE stream (503 /
 * restart), peer standby, paused connection, human admin online (breathing amber), CPE unreachable, lock drift.
 */
export function mountBanners(ctx: AppContext, opts: { reconnectNow(): void; refreshStatus(): Promise<void> }): void {
  const area = byId("bannerArea");
  const politeLive = byId("bannerLive");
  const alertLive = byId("bannerAlert");
  let resetting = false;
  let resuming = false;
  // The attempt a "Reconnect now" press was for: its button says it is connecting until the next status
  let reconnectPressedAt: number | null = null;
  let shown: string[] = [];

  const invokeAction = (
    button: HTMLButtonElement,
    request: () => Promise<{ status: NonNullable<typeof ctx.store.state.scheduler> }>,
    onSuccess: (() => void) | null,
    onFinally: () => void
  ): void => {
    // Busy, not disabled: a disabled button would drop the keyboard focus to the page
    const done = holdBusy(button);
    request()
      .then((res) => {
        ctx.store.update({ scheduler: res.status, avoidance: res.status.avoidance }, ["scheduler"]);
        onSuccess?.();
      })
      .catch((err: unknown) => ctx.toast(ctx.describeError(err), "error"))
      .finally(() => {
        done();
        onFinally();
      });
  };

  const resetBreaker = (button: HTMLButtonElement): void => {
    if (resetting) return;
    resetting = true;
    invokeAction(
      button,
      () => ctx.api.resetBreaker(),
      () => ctx.toast(ctx.t("banner.breaker_reset_ok"), "success"),
      () => {
        resetting = false;
        void opts.refreshStatus();
      }
    );
  };

  const resumeConnection = (button: HTMLButtonElement): void => {
    if (resuming) return;
    resuming = true;
    invokeAction(button, () => ctx.api.resumeConnection(), null, () => {
      resuming = false;
    });
  };

  const actionButton = (tone: "error" | "ghost", iconName: string, label: string, data: Record<string, string>, onClick: ((button: HTMLButtonElement) => void) | null): HTMLButtonElement => {
    const button = h("button", { class: `btn btn-${tone} btn-sm rounded-lg shrink-0 self-center`, attrs: { type: "button" }, data }, icon(iconName), label);
    if (onClick) button.addEventListener("click", () => onClick(button));
    return button;
  };

  const specs = (): BannerSpec[] => {
    const { scheduler, avoidance, sse, lockVerification } = ctx.store.state;
    const list: BannerSpec[] = [];
    const breaker = scheduler?.circuitBreaker;

    if (breaker?.tripped) {
      const code = breaker.code ?? "?";
      const lines: string[] = [];
      if (code === "108007") {
        lines.push(ctx.t("banner.breaker_locked", { wait: breaker.waitTime ?? "?" }), ctx.t("banner.breaker_fix_lock"));
      } else if (WRONG_PASSWORD_CODES.has(code)) {
        lines.push(typeof breaker.remainCount === "number" ? ctx.t("banner.breaker_wrong_password", { remain: breaker.remainCount }) : ctx.t("banner.breaker_wrong_password_unknown"), ctx.t("banner.breaker_fix_password"));
      } else if (code === "115002") {
        lines.push(ctx.t("banner.breaker_password_change"), ctx.t("banner.breaker_fix_password_change"));
      } else {
        if (breaker.reason) lines.push(breaker.reason);
        lines.push(ctx.t("banner.breaker_fix_password"));
      }
      if (breaker.trippedAtIso) lines.push(ctx.t("banner.since", { time: formatClock(Date.parse(breaker.trippedAtIso), true) }));
      // Only a lockout can be reset as it is; any other latch is cleared by a tested save in the settings
      const action =
        code !== "108007"
          ? { node: actionButton("error", "settings", ctx.t("banner.breaker_open_settings"), { action: "open-settings" }, null), signature: "settings" }
          : { node: actionButton("error", "refresh", ctx.t("banner.breaker_reset"), {}, resetBreaker), signature: "reset" };
      list.push({ kind: "breaker", tone: "danger", iconName: "shield", title: ctx.t("banner.breaker_title", { code }), lines, action });
    }

    if (sse.state === "reconnecting") {
      const view = reconnectView(sse, ctx.now());
      const pressed = reconnectPressedAt !== null;
      const button = actionButton("ghost", "refresh", ctx.t(pressed ? "banner.reconnecting_now" : "banner.reconnect_now"), {}, () => {
        if (reconnectPressedAt !== null) return;
        reconnectPressedAt = sse.attempt;
        render();
        opts.reconnectNow();
      });
      if (pressed) markBusy(button);
      const title = view.offline && sse.downSinceMs !== null ? ctx.t("banner.offline_title", { time: formatClock(sse.downSinceMs, false) }) : ctx.t("banner.reconnect_title");
      list.push({
        // Its own kind once offline, so the escalation is announced
        kind: view.offline ? "offline" : "reconnect",
        tone: view.tone,
        iconName: "activity",
        title,
        lines: [
          ctx.t("banner.reconnect_body", { attempt: Math.max(1, sse.attempt) }),
          () => {
            const seconds = reconnectView(ctx.store.state.sse, ctx.now()).seconds;
            return seconds === null ? ctx.t("banner.reconnect_checking") : ctx.t("banner.reconnect_retry_in", { seconds });
          },
        ],
        action: { node: button, signature: pressed ? "pressed" : "idle" },
      });
    }

    if (scheduler?.peerStandby.active) {
      list.push({ kind: "standby", tone: "warn", iconName: "network", title: ctx.t("banner.standby_title"), lines: [ctx.t("banner.standby_body", { address: scheduler.peerStandby.peerAddress ?? "?" })] });
    }

    const paused = scheduler?.pause.active ? pauseView(scheduler.pause, ctx.now()) : null;
    if (paused?.state === "paused") {
      const button = actionButton("ghost", "refresh", ctx.t("banner.paused_resume"), { action: "resume-connection" }, resumeConnection);
      if (resuming) markBusy(button);
      list.push({
        kind: "paused",
        tone: "info",
        iconName: "history",
        title: ctx.t("banner.paused_title"),
        lines: [ctx.t("banner.paused_body", { time: formatClock(paused.untilMs, false), minutes: paused.minutesLeft })],
        action: { node: button, signature: resuming ? "busy" : "idle" },
      });
    }

    if (avoidance?.active) {
      const lines: Line[] = [];
      if (avoidance.layer === 2) {
        lines.push(() => {
          const until = ctx.store.state.avoidance?.cooldownUntilMs;
          return ctx.t("banner.yield_l2", { code: avoidance.stateCode ?? "108003", seconds: until ? Math.max(0, Math.ceil((until - ctx.now()) / 1000)) : 0 });
        });
      } else {
        lines.push(ctx.t("banner.yield_l1", { code: avoidance.stateCode ?? "0" }));
      }
      if (avoidance.sinceIso) lines.push(ctx.t("banner.since", { time: formatClock(Date.parse(avoidance.sinceIso), false) }));
      list.push({ kind: "yield", tone: "warn", iconName: "user", title: ctx.t("banner.yield_title"), lines, breathe: true });
    }

    if (scheduler?.mode === "cpe_unreachable" && !scheduler.pause.active) {
      list.push({ kind: "unreachable", tone: "warn", iconName: "alert", title: ctx.t("banner.unreachable_title"), lines: [ctx.t("banner.unreachable_body", { error: scheduler.lastError ?? "?" })] });
    }

    if (lockVerification?.status === "drift") {
      list.push({ kind: "drift", tone: "warn", iconName: "lock", title: ctx.t("banner.drift_title"), lines: lockVerification.issues.slice(0, 3) });
    }
    return list;
  };

  const render = (): void => {
    const list = specs();
    const kinds = reconcileBanners(area, list);
    // Announce a banner once, when it appears; the countdown and other changes are not read out
    const fresh = list.find((spec) => !shown.includes(spec.kind));
    shown = kinds;
    // What was announced is over: nothing for a reader to find in its hidden text later
    if (kinds.length === 0) politeLive.textContent = alertLive.textContent = "";
    if (fresh) {
      const target = fresh.tone === "danger" ? alertLive : politeLive;
      target.textContent = "";
      target.textContent = fresh.title;
    }
  };

  ctx.store.subscribe(["scheduler", "sse", "locks"], () => {
    const sse = ctx.store.state.sse;
    // A new status after the press (the next attempt, or connected): the button is free again
    if (reconnectPressedAt !== null && (sse.state !== "reconnecting" || sse.attempt !== reconnectPressedAt)) reconnectPressedAt = null;
    render();
  });
  ctx.tr.onChange(() => {
    // New words for the same banners: draw them anew (not said again)
    mount(area);
    render();
  });
  ctx.onTick(() => {
    const { sse, avoidance } = ctx.store.state;
    if (sse.state === "reconnecting" || (avoidance?.active && avoidance.layer === 2)) render();
  });
  render();
}
