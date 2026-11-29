import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Prepares a release commit and its signed tag, in the order docs/dev/releasing.md gives, and stops before the push:
 * releasing is a decision of its own (AGENTS.md), so the last step is printed, not run.
 *
 *   node --experimental-strip-types scripts/release.ts 1.9.7
 *
 * It writes the version into the four files that name it (package.json, package-lock.json, src/version.ts and the
 * `/api/health` line of docs/dev/api.md), turns CHANGELOG.md's `[Unreleased]` into the version's section with
 * today's date and its link definition, retakes the screenshots, runs the gate, commits `release: vX.Y.Z` and
 * makes the signed tag.
 */

export interface ReleaseFiles {
  packageJson: string;
  packageLock: string;
  versionTs: string;
  apiMd: string;
  changelog: string;
}

const REPOSITORY = "https://github.com/cky008/cpe-dash";

function parts(version: string): [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`Not a release version (X.Y.Z): ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Whether `next` comes after `current` (X.Y.Z, compared part by part). */
export function isNewer(next: string, current: string): boolean {
  const a = parts(next);
  const b = parts(current);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

function replaceOnce(text: string, pattern: RegExp, replacement: string, what: string): string {
  if (!pattern.test(text)) throw new Error(`${what}: not found`);
  return text.replace(pattern, replacement);
}

/** The files of a release commit for `version`, dated `date` (YYYY-MM-DD); throws when one of them is not ready. */
export function prepareRelease(files: ReleaseFiles, version: string, date: string): ReleaseFiles {
  parts(version);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Not a date (YYYY-MM-DD): ${date}`);
  const pkg = JSON.parse(files.packageJson) as { version: string };
  const current = pkg.version;
  if (!isNewer(version, current)) throw new Error(`${version} is not newer than the current ${current}`);

  const lock = JSON.parse(files.packageLock) as { version: string; packages?: Record<string, { version?: string }> };
  if (lock.version !== current) throw new Error(`package-lock.json says ${lock.version}, package.json ${current}`);
  pkg.version = version;
  lock.version = version;
  const root = lock.packages?.[""];
  if (root) root.version = version;

  const versionTs = replaceOnce(files.versionTs, /^export const FENGSUI_VERSION = "[^"]+";$/m, `export const FENGSUI_VERSION = "${version}";`, "src/version.ts FENGSUI_VERSION");
  const apiMd = replaceOnce(files.apiMd, /^( {2}- `version`：当前为 )"[^"]+"$/m, `$1"${version}"`, "docs/dev/api.md /api/health version");

  const lines = files.changelog.split("\n");
  const start = lines.findIndex((line) => line === "## [Unreleased]");
  if (start < 0) throw new Error("CHANGELOG.md has no ## [Unreleased] heading");
  const next = lines.findIndex((line, i) => i > start && line.startsWith("## ["));
  const unreleased = lines.slice(start + 1, next < 0 ? lines.length : next);
  if (!unreleased.some((line) => line.startsWith("- "))) throw new Error("CHANGELOG.md's [Unreleased] section lists no change");
  if (lines.some((line) => line.startsWith(`## [${version}]`))) throw new Error(`CHANGELOG.md already has a section for ${version}`);
  lines.splice(start + 1, 0, "", `## [${version}] — ${date}`);
  let changelog = lines.join("\n");
  changelog = replaceOnce(
    changelog,
    /^\[Unreleased\]: \S+\/compare\/v\d+\.\d+\.\d+\.\.\.HEAD$/m,
    `[Unreleased]: ${REPOSITORY}/compare/v${version}...HEAD\n[${version}]: ${REPOSITORY}/compare/v${current}...v${version}`,
    "CHANGELOG.md [Unreleased] link definition",
  );

  return {
    packageJson: `${JSON.stringify(pkg, null, 2)}\n`,
    packageLock: `${JSON.stringify(lock, null, 2)}\n`,
    versionTs,
    apiMd,
    changelog,
  };
}

const FILES: Readonly<Record<keyof ReleaseFiles, string>> = {
  packageJson: "package.json",
  packageLock: "package-lock.json",
  versionTs: path.join("src", "version.ts"),
  apiMd: path.join("docs", "dev", "api.md"),
  changelog: "CHANGELOG.md",
};

function main(version: string): void {
  const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8" }).trim();
  const run = (command: string, ...args: string[]): void => {
    execFileSync(command, args, { stdio: "inherit" });
  };
  if (git("status", "--porcelain")) throw new Error("The working tree is not clean");
  if (git("rev-parse", "--abbrev-ref", "HEAD") !== "main") throw new Error("Release from main");
  const read = (key: keyof ReleaseFiles): string => fs.readFileSync(FILES[key], "utf8");
  const before: ReleaseFiles = { packageJson: read("packageJson"), packageLock: read("packageLock"), versionTs: read("versionTs"), apiMd: read("apiMd"), changelog: read("changelog") };
  const after = prepareRelease(before, version, new Date().toISOString().slice(0, 10));
  for (const key of Object.keys(FILES) as Array<keyof ReleaseFiles>) fs.writeFileSync(FILES[key], after[key]);
  // The screenshots are retaken from the build of this version, as every release commit has done
  run("npm", "run", "build:web");
  run("npm", "run", "screenshots");
  run("npm", "run", "check");
  run("git", "add", "-A");
  run("git", "commit", "-m", `release: v${version}`);
  run("git", "tag", "-s", `v${version}`, "-m", `v${version}`);
  console.log(`\nv${version} is committed and tagged locally. Check the commit, then publish it with:\n\n  git push origin main v${version}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try {
    main(process.argv[2] ?? "");
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
