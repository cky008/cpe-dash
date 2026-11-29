import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ApiClient, ApiError } from "../web/src/core/api.ts";

describe("API errors keep what caused them", () => {
  it("carries the fetch failure as the cause of a network error", async () => {
    const failure = new TypeError("Failed to fetch");
    const api = new ApiClient({ fetchImpl: async () => Promise.reject(failure) });
    await assert.rejects(api.get("/api/x"), (err: unknown) => err instanceof ApiError && err.kind === "network" && err.cause === failure);
  });

  it("carries the abort as the cause of a timeout, and the cut-off body's parse error for an incomplete response", async () => {
    const stalled = new ApiClient({
      defaultTimeoutMs: 10,
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")))),
    });
    await assert.rejects(stalled.get("/api/x"), (err: unknown) => err instanceof ApiError && err.kind === "timeout" && err.cause instanceof DOMException);

    const truncated = new ApiClient({ fetchImpl: async () => new Response('{"ok": tr', { status: 200 }) });
    await assert.rejects(truncated.get("/api/x"), (err: unknown) => err instanceof ApiError && err.kind === "network" && err.cause instanceof SyntaxError);
  });

  it("has no cause for an error the daemon answered", async () => {
    const api = new ApiClient({ fetchImpl: async () => new Response(JSON.stringify({ ok: false, errorCode: "QUEUE_FULL", message: "busy" }), { status: 503 }) });
    await assert.rejects(api.get("/api/x"), (err: unknown) => err instanceof ApiError && err.kind === "unavailable" && err.cause === undefined);
  });
});
