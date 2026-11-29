/**
 * The back/forward cache keeps a page whole when the user navigates away, and gives it back as it was on Back.
 * A page with an open event stream may be left out of it, and a page kept in it would hold one of the daemon's
 * stream slots while nobody looks at it. So the stream closes on the way in and reopens on the way back: the
 * new stream's `hello` brings the snapshots up to date (web/src/ui/app.ts).
 */

/** The one field of a PageTransitionEvent this needs: whether the page goes into (or comes out of) the cache. */
export interface PageTransition {
  persisted: boolean;
}

export interface Streams {
  stop(): void;
  restart(): void;
  /** Whether the console was streaming: signed in, with the dashboard mounted. */
  running(): boolean;
}

export function closeStreamsForBackForwardCache(on: (type: "pagehide" | "pageshow", listener: (event: PageTransition) => void) => void, streams: Streams): void {
  on("pagehide", (event) => {
    if (event.persisted) streams.stop();
  });
  on("pageshow", (event) => {
    if (event.persisted && streams.running()) streams.restart();
  });
}
