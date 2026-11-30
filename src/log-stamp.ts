/**
 * The daemon's log lines carry the time they were written (ISO 8601 in the process's time zone, with
 * its offset: `TIME_ZONE` when set), so `docker logs` without `-t` and the Synology log view show when
 * the router went offline. Under systemd the journal stamps each line itself (it sets
 * `JOURNAL_STREAM`), so nothing is added there.
 */

/** `2026-11-30T11:10:00.000+08:00`: the local time and its offset from UTC. */
export function localIsoStamp(date: Date): string {
  const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return (
    `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** Put `stamp` in front of every line that starts in `text`; `atLineStart`: the stream's last write ended a line. */
export function stampLines(text: string, atLineStart: boolean, stamp: string): { text: string; atLineStart: boolean } {
  if (text === "") return { text, atLineStart };
  let out = "";
  let start = atLineStart;
  for (const part of text.split(/(?<=\n)/)) {
    out += start ? `${stamp} ${part}` : part;
    start = part.endsWith("\n");
  }
  return { text: out, atLineStart: start };
}

interface WritableLike {
  write: (...args: never[]) => boolean;
}

/**
 * Stamp what is written to `stream` from now on (text only; bytes pass as they are). Returns how to
 * stop. Does nothing when the journal stamps the lines (`env.JOURNAL_STREAM`).
 */
export function timestampStream(
  stream: WritableLike,
  opts: { env?: NodeJS.ProcessEnv; now?: () => Date } = {}
): () => void {
  if ((opts.env ?? process.env).JOURNAL_STREAM) return () => undefined;
  const now = opts.now ?? (() => new Date());
  const original = stream.write;
  let atLineStart = true;
  const write = function (this: unknown, chunk: unknown, ...rest: unknown[]): boolean {
    if (typeof chunk === "string") {
      const stamped = stampLines(chunk, atLineStart, localIsoStamp(now()));
      atLineStart = stamped.atLineStart;
      chunk = stamped.text;
    }
    return Reflect.apply(original, stream, [chunk, ...rest]) as boolean;
  };
  stream.write = write as WritableLike["write"];
  return () => {
    if (stream.write === write) stream.write = original;
  };
}
