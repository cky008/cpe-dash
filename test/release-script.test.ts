import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { isNewer, prepareRelease, type ReleaseFiles } from "../scripts/release.ts";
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
