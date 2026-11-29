import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { isNewer, prepareRelease, type ReleaseFiles } from "../scripts/release.ts";
import { pinCompose, pinEnv } from "../scripts/release-assets.ts";
import { releaseNotes } from "../scripts/release-notes.ts";

const REPO = "https://github.com/cky008/cpe-dash";

const FILES: ReleaseFiles = {
  packageJson: `${JSON.stringify({ name: "cpe-dash", version: "1.2.3", private: true }, null, 2)}\n`,
  packageLock: `${JSON.stringify({ name: "cpe-dash", version: "1.2.3", lockfileVersion: 3, packages: { "": { name: "cpe-dash", version: "1.2.3" } } }, null, 2)}\n`,
  versionTs: '/** Release version. */\nexport const FENGSUI_VERSION = "1.2.3";\n',
  apiMd: '# API\n\n  - `version`：当前为 "1.2.3"\n  - `other`：当前为 [1]\n',
  changelog: [
    "# Changelog",
    "",
    "## [Unreleased]",
    "",
    "### Fixed",
    "- **A fix.** It works now.",
    "",
    "## [1.2.3] — 2026-01-01",
    "",
    "### Fixed",
    "- **An older fix.** Shipped.",
    "",
    `[Unreleased]: ${REPO}/compare/v1.2.3...HEAD`,
    `[1.2.3]: ${REPO}/releases/tag/v1.2.3`,
    "",
  ].join("\n"),
};

describe("release preparation (scripts/release.ts)", () => {
  it("writes the version into every file that names it and turns [Unreleased] into the version's section", () => {
    const out = prepareRelease(FILES, "1.3.0", "2026-02-03");
    assert.equal((JSON.parse(out.packageJson) as { version: string }).version, "1.3.0");
    const lock = JSON.parse(out.packageLock) as { version: string; packages: Record<string, { version: string }> };
    assert.equal(lock.version, "1.3.0");
    assert.equal(lock.packages[""]?.version, "1.3.0");
    assert.ok(out.packageJson.endsWith("}\n") && out.packageLock.endsWith("}\n"));
    assert.match(out.versionTs, /^export const FENGSUI_VERSION = "1\.3\.0";$/m);
    assert.match(out.apiMd, /`version`：当前为 "1\.3\.0"\n {2}- `other`：当前为 \[1\]/);
    assert.match(out.changelog, /## \[Unreleased\]\n\n## \[1\.3\.0\] — 2026-02-03\n\n### Fixed\n- \*\*A fix\.\*\*/);
    assert.ok(out.changelog.includes(`[Unreleased]: ${REPO}/compare/v1.3.0...HEAD\n[1.3.0]: ${REPO}/compare/v1.2.3...v1.3.0\n[1.2.3]:`));
    // The release workflow can write the notes of what it made
    assert.match(releaseNotes(out.changelog, "v1.3.0"), /A fix/);
  });

  it("refuses a version that is not newer, a malformed one, an empty [Unreleased] and files out of step", () => {
    assert.throws(() => prepareRelease(FILES, "1.2.3", "2026-02-03"), /not newer/);
    assert.throws(() => prepareRelease(FILES, "1.2.2", "2026-02-03"), /not newer/);
    assert.throws(() => prepareRelease(FILES, "v1.3.0", "2026-02-03"), /Not a release version/);
    assert.throws(() => prepareRelease(FILES, "1.3.0-rc.1", "2026-02-03"), /Not a release version/);
    assert.throws(() => prepareRelease(FILES, "1.3.0", "Feb 3"), /Not a date/);
    assert.throws(() => prepareRelease({ ...FILES, changelog: FILES.changelog.replace("### Fixed\n- **A fix.** It works now.\n\n", "") }, "1.3.0", "2026-02-03"), /lists no change/);
    assert.throws(() => prepareRelease({ ...FILES, packageLock: FILES.packageLock.replace('"version": "1.2.3",\n  "lockfileVersion"', '"version": "1.2.2",\n  "lockfileVersion"') }, "1.3.0", "2026-02-03"), /package-lock\.json says 1\.2\.2/);
    assert.throws(() => prepareRelease({ ...FILES, versionTs: "export const OTHER = 1;\n" }, "1.3.0", "2026-02-03"), /src\/version\.ts/);
    assert.throws(() => prepareRelease({ ...FILES, apiMd: "# API\n" }, "1.3.0", "2026-02-03"), /docs\/dev\/api\.md/);
  });

  it("compares versions part by part", () => {
    assert.ok(isNewer("1.10.0", "1.9.9"));
    assert.ok(isNewer("2.0.0", "1.99.99"));
    assert.ok(!isNewer("1.9.9", "1.10.0"));
    assert.ok(!isNewer("1.2.3", "1.2.3"));
  });

  it("finds every version line in this repository, so the next release can be prepared", () => {
    const read = (file: string): string => fs.readFileSync(file, "utf8");
    const { version } = JSON.parse(read("package.json")) as { version: string };
    const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
    const files: ReleaseFiles = { packageJson: read("package.json"), packageLock: read("package-lock.json"), versionTs: read("src/version.ts"), apiMd: read("docs/dev/api.md"), changelog: read("CHANGELOG.md") };
    const hasUnreleased = /^## \[Unreleased\]\n\n###/m.test(files.changelog);
    // With nothing unreleased the script stops there, after the version files were found
    if (hasUnreleased) assert.doesNotThrow(() => prepareRelease(files, `${major}.${minor}.${patch + 1}`, "2026-12-31"));
    else assert.throws(() => prepareRelease(files, `${major}.${minor}.${patch + 1}`, "2026-12-31"), /lists no change/);
  });
});

describe("release assets (scripts/release-assets.ts)", () => {
  it("attaches docker-compose.yml and env.example naming the release's own image", () => {
    const compose = fs.readFileSync("docker-compose.yml", "utf8");
    const env = fs.readFileSync(".env.example", "utf8");
    const pinnedCompose = pinCompose(compose, "v1.9.7");
    assert.match(pinnedCompose, /^ {4}image: ghcr\.io\/cky008\/cpe-dash:\$\{FENGSUI_IMAGE_TAG:-1\.9\.7\}$/m);
    // Only that line changes
    assert.equal(pinnedCompose.split("\n").filter((line, i) => line !== compose.split("\n")[i]).length, 1);
    const pinnedEnv = pinEnv(env, "v1.9.7");
    assert.match(pinnedEnv, /^FENGSUI_IMAGE_TAG=1\.9\.7$/m);
    assert.equal(pinnedEnv.split("\n").filter((line, i) => line !== env.split("\n")[i]).length, 1);
    assert.throws(() => pinCompose(compose, "1.9.7"), /Not a release tag/);
    assert.throws(() => pinEnv(env, "v2.0.0-rc.1"), /Not a release tag/);
    assert.throws(() => pinCompose(compose.replace("FENGSUI_IMAGE_TAG:-1}", "FENGSUI_IMAGE_TAG:-2}"), "v1.9.7"), /no image line/);
    assert.throws(() => pinEnv("TZ=UTC\n", "v1.9.7"), /no FENGSUI_IMAGE_TAG=1 line/);

    const release = fs.readFileSync(".github/workflows/release.yml", "utf8");
    const notes = release.slice(release.indexOf("\n  notes:\n"), release.indexOf("\n  registry:\n"));
    assert.match(notes, /scripts\/release-assets\.ts "\$TAG" "\$RUNNER_TEMP\/assets"\n/);
    assert.match(notes, /gh release upload "\$TAG" "\$RUNNER_TEMP\/assets\/docker-compose\.yml" "\$RUNNER_TEMP\/assets\/env\.example" --clobber\n/);
  });

  it("has the quick start download those files, keep .env private and wait for the setup code", () => {
    for (const file of ["README.md", "README.zh-CN.md", "docs/guide/en/quick-start.md", "docs/guide/zh/quick-start.md", "docs/guide/en/install.md", "docs/guide/zh/install.md"]) {
      const text = fs.readFileSync(file, "utf8");
      assert.ok(text.includes("curl -fsSLO https://github.com/cky008/cpe-dash/releases/latest/download/docker-compose.yml\n"), file);
      assert.ok(text.includes("curl -fsSL -o .env https://github.com/cky008/cpe-dash/releases/latest/download/env.example\n"), file);
      assert.ok(!text.includes("raw.githubusercontent.com/cky008/cpe-dash/main/"), file);
      assert.ok(text.includes("chmod 600 .env && chmod 700 data"), file);
    }
    for (const file of ["README.md", "README.zh-CN.md", "docs/guide/en/quick-start.md", "docs/guide/zh/quick-start.md"]) {
      const text = fs.readFileSync(file, "utf8");
      assert.ok(text.includes('until docker compose logs cpe-dash | grep "setup code"; do sleep 2; done\n'), file);
    }
    for (const file of ["README.md", "README.zh-CN.md"]) assert.match(fs.readFileSync(file, "utf8"), /s\/\^PUID=\.\*\/PUID=\$\(id -u\)\//, file);
  });
});
