import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import type { ApiErrorCode, SseEventPayloads } from "../src/api-contract.ts";
import type { SseEventName } from "../src/sse-bus.ts";
import { FENGSUI_VERSION } from "../src/version.ts";

/** Compile-time equality: `true` only when A and B are the same type. */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

// The SSE payload map must name exactly the events the bus can emit (checked by `npm run typecheck`)
const sseEventsMatch: Equal<keyof SseEventPayloads, SseEventName> = true;

describe("REST / SSE contract module", () => {
  it("names every SSE event the bus emits", () => {
    assert.equal(sseEventsMatch, true);
  });

  it("documents every error code of the contract", () => {
    const doc = fs.readFileSync("docs/dev/api.md", "utf8");
    const documented = new Set([...doc.matchAll(/\| "([A-Z_]+)";?\s+\/\/ \d{3}/g)].map((m) => m[1]));
    const codes: Record<ApiErrorCode, true> = {
      MISDIRECTED_HOST: true,
      BAD_URL: true,
      METHOD_NOT_ALLOWED: true,
      CSRF_REJECTED: true,
      UNAUTHORIZED: true,
      TOKEN_EXPIRED: true,
      RATE_LIMITED: true,
      NOT_FOUND: true,
      SMS_DISABLED: true,
      LOCALE_NOT_FOUND: true,
      INTERNAL_ERROR: true,
      BAD_PAYLOAD: true,
      VALIDATION_ERROR: true,
      BROWSER_SESSION_YIELDED: true,
      PEER_DAEMON_ACTIVE: true,
      QUEUE_FULL: true,
      WRITE_OUTCOME_UNKNOWN: true,
      CIRCUIT_BREAKER_OPEN: true,
      CPE_UPSTREAM_ERROR: true,
      SMS_SEND_FAILED: true,
      RECIPIENT_NOT_ALLOWED: true,
      SMS_RATE_LIMITED: true,
      SSE_LIMIT_REACHED: true,
      READ_ONLY_TOKEN: true,
      TOKEN_NOT_PERMITTED: true,
      CONSOLE_ONLY: true,
      CPE_NOT_CONFIGURED: true,
      DEVICE_UNVERIFIED_READ_ONLY: true,
      DEVICE_WRITE_DISABLED: true,
      DEVICE_NOT_IDENTIFIED: true,
      CONNECTION_CHANGED: true,
      ROUTER_PAUSED: true,
      EXPERIMENTAL_UNAVAILABLE: true,
      AGENT_TEST_PLAN_CHANGED: true,
      AGENT_TEST_UNAVAILABLE: true,
      ALREADY_SET_UP: true,
      WRONG_PASSWORD: true,
      PASSWORD_SIGN_IN_OFF: true,
      SIGN_IN_METHOD_OFF: true,
      IDENTITY_NOT_LINKED: true,
      SIGN_IN_PROVIDER_FAILED: true,
      WOULD_LOCK_OUT: true,
      CPE_TEST_FAILED: true,
      TELEGRAM_DISABLED: true,
      MCP_DISABLED: true,
      FORBIDDEN_ORIGIN: true,
      UNSUPPORTED_MEDIA_TYPE: true,
      STATIC_ROOT_NOT_FOUND: true,
      ASSET_NOT_FOUND: true,
      BAD_PATH: true,
      PATH_TRAVERSAL_BLOCKED: true,
      SYMLINK_ESCAPE_BLOCKED: true,
    };
    assert.deepEqual([...documented].sort(), Object.keys(codes).sort());
  });

  it("reports the package version from /api/health", () => {
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")) as { version: string };
    assert.equal(FENGSUI_VERSION, pkg.version);
  });
});
