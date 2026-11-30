import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { localIsoStamp, stampLines, timestampStream } from "../src/log-stamp.ts";

describe("log timestamps", () => {
  it("stamps each line where it starts, also across writes that split a line", () => {
    assert.deepEqual(stampLines("a\nb\n", true, "T"), { text: "T a\nT b\n", atLineStart: true });
    assert.deepEqual(stampLines("half", true, "T"), { text: "T half", atLineStart: false });
    assert.deepEqual(stampLines(" rest\nnext", false, "T"), { text: " rest\nT next", atLineStart: false });
    assert.deepEqual(stampLines("", false, "T"), { text: "", atLineStart: false });
  });

  it("writes the local time with its offset from UTC", () => {
    const stamp = localIsoStamp(new Date(Date.UTC(2026, 10, 30, 3, 4, 5, 6)));
    assert.match(stamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
    // The stamp names the same instant
    assert.equal(new Date(stamp).getTime(), Date.UTC(2026, 10, 30, 3, 4, 5, 6));
  });

  it("stamps text written to a stream, passes bytes through and can be undone", () => {
    const written: unknown[] = [];
    const stream = {
      write(chunk: unknown, ..._rest: unknown[]): boolean {
        written.push(chunk);
        return true;
      },
    };
    const original = stream.write;
    const at = new Date(Date.UTC(2026, 10, 30, 3, 4, 5, 6));
    const stop = timestampStream(stream as never, { env: {}, now: () => at });
    const stamp = localIsoStamp(at);
    stream.write("[fengsui] one\n");
    stream.write("[fengsui] two, ");
    stream.write("same line\n");
    const bytes = Buffer.from("raw\n");
    stream.write(bytes);
    assert.deepEqual(written, [`${stamp} [fengsui] one\n`, `${stamp} [fengsui] two, `, "same line\n", bytes]);
    stop();
    assert.equal(stream.write, original);
  });

  it("leaves the stream alone under systemd, whose journal stamps each line", () => {
    const stream = { write: (_chunk: unknown): boolean => true };
    const original = stream.write;
    timestampStream(stream as never, { env: { JOURNAL_STREAM: "8:12345" } })();
    assert.equal(stream.write, original);
  });
});
