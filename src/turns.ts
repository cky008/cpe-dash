/** Long work over stored history is written as a generator that pauses after each step.
 * The same code then runs in one go, or lets the daemon answer everything else in between. */
export type Steps<T> = Generator<void, T, void>;

/** Everything waiting on the event loop goes first: polls, requests, timers. */
export const turn = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 0); });

export function finish<T>(steps: Steps<T>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

export async function inTurns<T>(steps: Steps<T>): Promise<T> {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    await turn();
  }
}
