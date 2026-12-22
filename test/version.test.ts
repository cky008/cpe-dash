import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import type { FengSuiCore } from "../src/core.ts";
import { FengSuiApi } from "../src/http-api.ts";
import { loadConfig } from "../src/config.ts";
import { CoreMcpTools } from "../src/mcp-core-tools.ts";
import { SseEventBus } from "../src/sse-bus.ts";
import { BUILD_INFO, parseBuildInfo, readBuildInfo } from "../src/version.ts";
import { consoleSettingsFor } from "./helpers/console-settings.ts";
import { removeTempDir, tempDir } from "./helpers/temp-dir.ts";

/** Which build is running: the commit the image was built from, or nothing when the build did not say. */

const ROOT = path.resolve(import.meta.dirname, "..");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const SHORT = "012345678";
const UNKNOWN = { commit: null, builtAtIso: null };

describe("the build a daemon came from", () => {
  it("takes a commit of 7 to 40 hex digits, keeps its first 9, and takes a UTC time", () => {
    assert.deepEqual(parseBuildInfo(JSON.stringify({ commit: COMMIT, builtAtIso: "2026-01-01T08:00:00Z" })), { commit: SHORT, builtAtIso: "2026-01-01T08:00:00Z" });
    assert.equal(parseBuildInfo('{"commit":"ABCDEF0"}').commit, "abcdef0");
  });

  it("drops any other value, each field on its own", () => {
    for (const commit of ["", "abcdef", `${COMMIT}0`, "main", "v1.12.0", `${COMMIT}\n`, "<b>abcdef0</b>", 1234567, null, [COMMIT]]) {
      assert.deepEqual(parseBuildInfo(JSON.stringify({ commit, builtAtIso: "2026-01-01T08:00:00Z" })), { commit: null, builtAtIso: "2026-01-01T08:00:00Z" }, JSON.stringify(commit));
    }
    for (const builtAtIso of ["", "today", "2026-13-40T20:00:00Z", "2026-01-01", 0, null]) {
      assert.deepEqual(parseBuildInfo(JSON.stringify({ commit: COMMIT, builtAtIso })), { commit: SHORT, builtAtIso: null }, JSON.stringify(builtAtIso));
    }
  });

  it("is unknown for a file that is not the build's", () => {
    for (const text of ["", "{", "null", "[]", '"abcdef0"', '{"commit":"a"b"}']) assert.deepEqual(parseBuildInfo(text), UNKNOWN, text);
  });

  it("reads the file, and is unknown without one", () => {
    const dir = tempDir("fengsui-build-");
    try {
      const file = path.join(dir, "build.json");
      assert.deepEqual(readBuildInfo(pathToFileURL(file)), UNKNOWN);
      fs.writeFileSync(file, `{"commit":"${COMMIT}","builtAtIso":""}\n`);
      assert.deepEqual(readBuildInfo(pathToFileURL(file)), { commit: SHORT, builtAtIso: null });
    } finally {
      removeTempDir(dir);
    }
  });

  it("is in GET /api/health and in the agents' session status", async () => {
    const core = { scheduler: { busyForMs: () => null, getStatus: () => ({ mode: "idle" }) } } as unknown as FengSuiCore;
    const dir = tempDir("fengsui-build-");
    try {
      const envPath = path.join(dir, ".env");
      fs.writeFileSync(envPath, ["CPE_URL=http://192.168.8.1", "CPE_PASSWORD=unused", "API_TOKEN=api_test_token", `STATE_FILE=${path.join(dir, "state.json")}`, "DATA_ENCRYPTION_KEY=api-test-key"].join("\n"));
      const api = new FengSuiApi({ core, settings: consoleSettingsFor(loadConfig({ envPath, ignoreProcessEnv: true })), sseBus: new SseEventBus() });
      assert.deepEqual(api.health().build, BUILD_INFO);
      assert.deepEqual((await new CoreMcpTools(core).execute("get_cpe_session_status", {}))["build"], BUILD_INFO);
    } finally {
      removeTempDir(dir);
    }
  });
});

describe("the image's build.json", () => {
  const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), "utf8");

  it("is written in the runtime stage, beside dist/, from an argument that may be left out", () => {
    const dockerfile = read("Dockerfile");
    const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    assert.match(runtime, /^ARG BUILD_COMMIT=""$/m);
    assert.match(runtime, /^RUN printf '\{"commit":"%s","builtAtIso":"%s"\}\\n' "\$BUILD_COMMIT" "\$\(date -u \+%Y-%m-%dT%H:%M:%SZ\)" > build\.json$/m);
    assert.ok(runtime.indexOf("> build.json") < runtime.indexOf("\nUSER node"), "root writes it: the daemon cannot change it");
    assert.ok(runtime.indexOf("\nCOPY --from=build /src/dist ./dist") < runtime.indexOf("ARG BUILD_COMMIT"), "a changed build writes it again");
  });

  it("gets the commit of the run in CI and in a release", () => {
    for (const name of ["ci-docker.yml", "release.yml"]) {
      const build = read(`.github/workflows/${name}`).split("uses: docker/build-push-action@")[1]?.split(/\n {6}- /)[0] ?? "";
      assert.match(build, /^ {10}build-args: BUILD_COMMIT=\$\{\{ github\.sha \}\}$/m, name);
    }
  });
});
