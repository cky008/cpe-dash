import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, it } from "node:test";
import { SSE_RETRY_MIN_MS, SSE_RETRY_SPREAD_MS, SseEventBus } from "../src/sse-bus.ts";

class Stream extends EventEmitter {
  writableEnded = false;
  destroyed = false;
  chunks: string[] = [];
  writeHead(): this {
    return this;
  }
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }
  end(): void {
    this.writableEnded = true;
  }
  flushHeaders(): void {}
}

const subscribe = (bus: SseEventBus, ip: string): Stream => {
  const res = new Stream();
  const accepted = bus.subscribe({ req: new EventEmitter() as unknown as IncomingMessage, res: res as unknown as ServerResponse, clientIp: ip });
  assert.equal(accepted.accepted, true);
  return res;
};

describe("the event stream's cost and its clients' reconnects", () => {
  it("builds nothing for an event nobody is listening to", () => {
    const bus = new SseEventBus();
    let redacted = 0;
    let serialized = 0;
    const payload = {
      toJSON: () => {
        serialized++;
        return {};
      },
    };
    assert.equal(
      bus.broadcast("telemetry", payload, () => {
        redacted++;
        return {};
      }),
      0
    );
    assert.deepEqual([serialized, redacted], [0, 0]);
    const res = subscribe(bus, "192.0.2.10");
    assert.equal(bus.broadcast("telemetry", payload), 1);
    assert.equal(serialized, 1);
    assert.match(res.chunks.at(-1) ?? "", /^id: \d+\nevent: telemetry\n/);
  });

  it("asks each client to wait 5 to 10 s before it reconnects, spread so a restart does not bring them back at once", () => {
    const picks = [0, 0.5, 0.999];
    const bus = new SseEventBus({ random: () => picks.shift() ?? 0 });
    const delays = ["192.0.2.11", "192.0.2.12", "192.0.2.13"].map((ip) => {
      const first = subscribe(bus, ip).chunks[0] ?? "";
      const match = /^retry: (\d+)\n\n$/.exec(first);
      assert.ok(match, `the stream opens with its reconnect delay: ${JSON.stringify(first)}`);
      return Number(match[1]);
    });
    assert.deepEqual(delays, [SSE_RETRY_MIN_MS, SSE_RETRY_MIN_MS + SSE_RETRY_SPREAD_MS / 2, SSE_RETRY_MIN_MS + Math.floor(0.999 * SSE_RETRY_SPREAD_MS)]);
    assert.deepEqual([SSE_RETRY_MIN_MS, SSE_RETRY_SPREAD_MS], [5000, 5000]);
  });
});
