import fs from "node:fs";

/** Release version reported by `GET /api/health` and the web dashboard; kept equal to package.json. */
export const FENGSUI_VERSION = "1.12.0";

/** Which build of that version is running. `null`: the build did not say (a source checkout, an image built without `BUILD_COMMIT`). */
export interface BuildInfo {
  /** The Git commit the image was built from: its first 9 hex digits, lower-case (fewer when the build gave fewer). */
  commit: string | null;
  /** When the image's build wrote the file, in UTC to the second. */
  builtAtIso: string | null;
}

/** The text of `build.json`, as the Dockerfile writes it, the commit cut to 9 digits: `GET /api/health` needs no sign-in. Anything but a commit or a UTC time is dropped, never passed on. */
export function parseBuildInfo(text: string): BuildInfo {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = null;
  }
  const { commit, builtAtIso } = (typeof raw === "object" && raw !== null ? raw : {}) as Partial<Record<keyof BuildInfo, unknown>>;
  return {
    commit: typeof commit === "string" && /^[0-9a-f]{7,40}$/i.test(commit) ? commit.slice(0, 9).toLowerCase() : null,
    builtAtIso: typeof builtAtIso === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(builtAtIso) && !Number.isNaN(Date.parse(builtAtIso)) ? builtAtIso : null,
  };
}

/** Read `build.json`; a file that is missing or unreadable is a build that did not say. */
export function readBuildInfo(file: URL): BuildInfo {
  try {
    return parseBuildInfo(fs.readFileSync(file, "utf8"));
  } catch {
    return { commit: null, builtAtIso: null };
  }
}

/** This process's build: the image keeps the file beside `dist/`; a source checkout and the live demo have none. */
export const BUILD_INFO: BuildInfo = readBuildInfo(new URL("../build.json", import.meta.url));
