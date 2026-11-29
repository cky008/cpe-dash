import type { AvoidanceBroadcastPayload, SchedulerStatusSnapshot } from "../../../src/api-contract.ts";

/**
 * Why the controls drawer cannot change the router right now, if it cannot: the daemon would refuse
 * every write (or could not send it), so the drawer says so above its controls and turns them off
 * instead of letting a confirmation be gone through for nothing. The first reason that holds wins,
 * in the order the daemon checks them.
 */
export type ControlsBlock = "breaker" | "peer_standby" | "paused" | "yielded" | "unreachable";

export function controlsBlock(scheduler: SchedulerStatusSnapshot | null, avoidance: AvoidanceBroadcastPayload | null): ControlsBlock | null {
  if (scheduler?.circuitBreaker.tripped) return "breaker";
  if (scheduler?.peerStandby.active) return "peer_standby";
  if (scheduler?.pause.active) return "paused";
  if (avoidance?.active) return "yielded";
  if (scheduler?.mode === "cpe_unreachable") return "unreachable";
  return null;
}
