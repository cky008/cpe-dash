import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { releaseNotes } from "../scripts/release-notes.ts";

const WORKFLOWS = path.resolve(import.meta.dirname, "..", ".github", "workflows");

function workflowFiles(): string[] {
  return fs
    .readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .map((name) => path.join(WORKFLOWS, name));
}

describe("GitHub Actions supply chain", () => {
  it("pins every action to a full commit SHA with its version in a comment", () => {
    const refs: string[] = [];
    for (const file of workflowFiles()) {
      for (const line of fs.readFileSync(file, "utf8").split("\n")) {
        const ref = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/.exec(line);
        if (!ref) continue;
        refs.push(ref[1] ?? "");
        // A workflow of this repository runs from the same commit as its caller, so it has nothing to pin
        if (/^\.\/\.github\/workflows\/[\w.-]+\.yml$/.test(ref[1] ?? "")) {
          assert.ok(fs.existsSync(path.join(WORKFLOWS, path.basename(ref[1] ?? ""))), `${path.basename(file)}: ${line.trim()}`);
          continue;
        }
        // A tag such as @v7 can be moved by whoever controls the action's repository; a SHA cannot
        assert.match(ref[1] ?? "", /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${path.basename(file)}: ${line.trim()}`);
        assert.match(ref[2] ?? "", /^\s+# v\d+\.\d+\.\d+$/, `${path.basename(file)}: version comment for Dependabot`);
      }
    }
    assert.ok(refs.length > 0, "found the workflows' actions");
  });

  it("has Dependabot wait a week before proposing a new npm or action release, and group them", () => {
    const config = fs.readFileSync(path.resolve(WORKFLOWS, "..", "dependabot.yml"), "utf8");
    const entries = config.split(/\n(?= {2}- package-ecosystem: )/).slice(1);
    const ecosystems = entries.map((entry) => /package-ecosystem: "([a-z-]+)"/.exec(entry)?.[1]);
    assert.deepEqual(ecosystems, ["npm", "github-actions", "docker"]);
    for (const entry of entries.slice(0, 2)) {
      assert.match(entry, /\n {4}cooldown:\n {6}default-days: [7-9]\n/, entry.split("\n")[0]);
      assert.match(entry, /\n {4}groups:\n/, entry.split("\n")[0]);
    }
  });

  it("publishes releases one at a time with write access only where images are pushed", () => {
    const release = fs.readFileSync(path.join(WORKFLOWS, "release.yml"), "utf8");
    assert.match(release, /^concurrency:\n {2}group: release\n {2}cancel-in-progress: false$/m);
    assert.match(release, /^permissions:\n {2}contents: read$/m);
    assert.equal(release.match(/packages: write/g)?.length, 1);
    // Only the notes job may write repository contents (its own release entry)
    assert.equal(release.match(/contents: write/g)?.length, 1);
    assert.match(release, /\n  notes:\n[\s\S]*?permissions:\n {6}contents: write\n/);
    assert.match(release, /scripts\/release-notes\.ts "\$TAG"/);
  });

  it("attaches the Claude Desktop extension to the release, built and attested in a job that cannot write the repository", () => {
    const release = fs.readFileSync(path.join(WORKFLOWS, "release.yml"), "utf8");
    const job = (name: string): string => {
      const start = release.indexOf(`\n  ${name}:\n`);
      assert.ok(start > 0, `release.yml has a ${name} job`);
      const next = release.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
      return next < 0 ? release.slice(start) : release.slice(start, start + 1 + next);
    };
    const extension = job("extension");
    assert.match(extension, /\n {4}needs: check\n/);
    assert.match(extension, /\n {4}permissions:\n {6}contents: read\n {6}id-token: write\n {6}attestations: write\n/);
    assert.match(extension, /\n\s+npm run build:mcpb\n/);
    // The check job made sure a tag names package.json's version, so v1.2.3 ships fengsui-1.2.3.mcpb
    assert.match(extension, /echo "file=dist\/fengsui-\$version\.mcpb" >> "\$GITHUB_OUTPUT"/);
    assert.match(extension, /uses: actions\/attest-build-provenance@[0-9a-f]{40} # v\d+\.\d+\.\d+\n\s+with:\n\s+subject-path: \$\{\{ steps\.mcpb\.outputs\.file \}\}/);
    assert.match(extension, /if: \$\{\{ !github\.event\.repository\.private && github\.ref_type == 'tag' \}\}/);
    assert.match(extension, /uses: actions\/upload-artifact@[0-9a-f]{40} # v\d+\.\d+\.\d+\n\s+with:\n\s+name: mcpb\n/);
    const notes = job("notes");
    assert.match(notes, /\n {4}needs: \[publish, extension\]\n/);
    assert.match(notes, /uses: actions\/download-artifact@[0-9a-f]{40} # v\d+\.\d+\.\d+\n\s+with:\n\s+name: mcpb\n/);
    assert.match(notes, /gh release upload "\$TAG" "\$RUNNER_TEMP"\/mcpb\/fengsui-\*\.mcpb --clobber/);
  });

  it("checks a tag against every file that names the version, and its notes, before anything is built or pushed", () => {
    const release = fs.readFileSync(path.join(WORKFLOWS, "release.yml"), "utf8");
    const check = release.slice(release.indexOf("\n  check:\n"), release.indexOf("\n  publish:\n"));
    const preflight = check.slice(check.indexOf("- name: The tag, package.json"));
    // First, before npm ci and the gate
    assert.ok(preflight.indexOf("if: github.ref_type == 'tag'") > 0);
    assert.ok(check.indexOf("- name: The tag, package.json") < check.indexOf("npm ci"));
    assert.match(preflight, /test "\$REF_NAME" = "v\$version"/);
    assert.match(preflight, /require\("\.\/package-lock\.json"\)\.version/);
    assert.match(preflight, /export const FENGSUI_VERSION = \\"\$version\\";" src\/version\.ts/);
    assert.match(preflight, /scripts\/release-notes\.ts "\$REF_NAME" > \/dev\/null/);
    // The image waits for it: publish needs check
    assert.match(release, /\n  publish:\n[\s\S]*?\n {4}needs: check\n/);
    // src/version.ts is written exactly as the check greps for it
    const pkg = JSON.parse(fs.readFileSync(path.join(WORKFLOWS, "..", "..", "package.json"), "utf8")) as { version: string };
    assert.ok(fs.readFileSync(path.join(WORKFLOWS, "..", "..", "src", "version.ts"), "utf8").split("\n").includes(`export const FENGSUI_VERSION = "${pkg.version}";`));
  });

  it("releases final X.Y.Z tags only, and pushes no image when run by hand", () => {
    const release = fs.readFileSync(path.join(WORKFLOWS, "release.yml"), "utf8");
    assert.match(release, /\non:\n {2}push:\n {4}tags: \["v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+"\]\n {2}workflow_dispatch:\n/);
    const publish = release.slice(release.indexOf("\n  publish:\n"), release.indexOf("\n  extension:\n"));
    assert.match(publish, /\n {4}if: github\.ref_type == 'tag'\n/);
    // The notes take the same tags only
    assert.throws(() => releaseNotes("## [2.0.0-rc.1]\n\n### Fixed\n\n- x\n", "v2.0.0-rc.1"), /Not a release tag/);
  });

  it("publishes the demo only after a release has passed its gate, from the commit it built", () => {
    const demo = fs.readFileSync(path.join(WORKFLOWS, "demo-pages.yml"), "utf8");
    const release = fs.readFileSync(path.join(WORKFLOWS, "release.yml"), "utf8");
    assert.match(demo, /\non:\n {2}workflow_call:\n {4}secrets:\n {6}DEMO_DEPLOY_KEY:\n {8}required: true\n {2}workflow_dispatch:\n/);
    // Neither a push of its own nor a workflow_run, which runs with the secrets on the commit another run names
    assert.doesNotMatch(demo, /\n {2}(?:push|workflow_run):\n/);
    assert.doesNotMatch(demo, /github\.event\.workflow_run/);
    // The release calls it once the image is out, which comes after the gate
    const job = /\n {2}demo:\n([\s\S]*?)\n {2}[a-z]+:\n/.exec(release)?.[1] ?? "";
    assert.match(job, /\n {4}needs: publish\n/);
    assert.match(job, /\n {4}uses: \.\/\.github\/workflows\/demo-pages\.yml\n/);
    assert.match(job, /DEMO_DEPLOY_KEY: \$\{\{ secrets\.DEMO_DEPLOY_KEY \}\}/);
    assert.doesNotMatch(job, /secrets: inherit/);
    assert.match(release, /\n {2}publish:\n[\s\S]*?\n {4}needs: check\n/);
    assert.doesNotMatch(demo, /\$\{GITHUB_REF_NAME\}/);
  });

  it("lists the extension in the official MCP Registry once the release has the file, with GitHub's OIDC and no stored secret", () => {
    const release = fs.readFileSync(path.join(WORKFLOWS, "release.yml"), "utf8");
    const job = (name: string): string => {
      const start = release.indexOf(`\n  ${name}:\n`);
      assert.ok(start > 0, `release.yml has a ${name} job`);
      const next = release.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
      return next < 0 ? release.slice(start) : release.slice(start, start + 1 + next);
    };
    // The bundle and its server.json travel together, so the SHA-256 listed is the file attached
    assert.match(job("extension"), /\n\s+name: mcpb\n\s+path: \|\n\s+\$\{\{ steps\.mcpb\.outputs\.file \}\}\n\s+dist\/server\.json\n/);
    const registry = job("registry");
    // The Registry checks the release file exists, so this waits for the notes job that attaches it
    assert.match(registry, /\n {4}needs: notes\n/);
    assert.match(registry, /\n {4}if: \$\{\{ startsWith\(github\.ref, 'refs\/tags\/v'\) && !github\.event\.repository\.private \}\}\n/);
    assert.match(registry, /\n {4}permissions:\n {6}contents: read\n {6}id-token: write\n {4}env:\n/);
    assert.doesNotMatch(registry, /secrets\./, "no secret: the OIDC token proves the run is this repository's");
    // mcp-publisher is a pinned release, checked against its SHA-256 before it runs
    assert.match(registry, /\n {6}MCP_PUBLISHER_VERSION: v\d+\.\d+\.\d+\n {6}MCP_PUBLISHER_SHA256: [0-9a-f]{64}\n/);
    assert.match(registry, /releases\/download\/\$MCP_PUBLISHER_VERSION\/mcp-publisher_linux_amd64\.tar\.gz/);
    assert.match(registry, /echo "\$MCP_PUBLISHER_SHA256  mcp-publisher\.tar\.gz" \| sha256sum --check --strict\n/);
    assert.match(registry, /uses: actions\/download-artifact@[0-9a-f]{40} # v\d+\.\d+\.\d+\n\s+with:\n\s+name: mcpb\n/);
    // A version is listed once: a release made again leaves the entry alone
    assert.match(registry, /registry\.modelcontextprotocol\.io\/v0\.1\/servers\/.+\/versions\/\$version/);
    const login = registry.indexOf("./mcp-publisher login github-oidc");
    const validate = registry.indexOf("./mcp-publisher validate mcpb/server.json");
    const publish = registry.indexOf("./mcp-publisher publish mcpb/server.json");
    assert.ok(login > 0 && validate > login && publish > validate, "logs in, validates, then publishes");
  });

  it("pins the base image by digest, attests releases and bounds the container", () => {
    const dockerfile = fs.readFileSync(path.resolve(WORKFLOWS, "..", "..", "Dockerfile"), "utf8");
    const froms = dockerfile.split("\n").filter((line) => line.startsWith("FROM "));
    assert.equal(froms.length, 2);
    for (const line of froms) assert.match(line, /node:\d+-alpine@sha256:[0-9a-f]{64}\s/, line);
    // A syntax directive pulls its frontend image on every build: pinned by digest, or none (BuildKit's own then)
    for (const line of dockerfile.split("\n").filter((entry) => /^#\s*syntax\s*=/i.test(entry))) assert.match(line, /@sha256:[0-9a-f]{64}$/, line);
    const digests = froms.map((line) => /sha256:[0-9a-f]{64}/.exec(line)?.[0]);
    assert.equal(digests.length, 2);
    assert.ok(digests[0], "first FROM line has a digest");
    assert.equal(digests[0], digests[1], "both Dockerfile FROM lines pin the same digest");
    const release = fs.readFileSync(path.join(WORKFLOWS, "release.yml"), "utf8");
    assert.match(release, /^\s+provenance: mode=max$/m);
    assert.match(release, /^\s+sbom: true$/m);
    // metadata-action derives the licence label from GitHub's licence field ("Other", so NOASSERTION) and that label
    // overrides the Dockerfile's: the release states the SPDX ID of package.json itself
    const license = (JSON.parse(fs.readFileSync(path.resolve(WORKFLOWS, "..", "..", "package.json"), "utf8")) as { license: string }).license;
    assert.ok(release.split("\n").some((line) => line.trim() === `org.opencontainers.image.licenses=${license}`), "release.yml labels the licence");
    assert.ok(dockerfile.includes(`org.opencontainers.image.licenses="${license}"`), "the Dockerfile labels the licence");
    for (const file of fs.readdirSync(WORKFLOWS)) {
      assert.doesNotMatch(fs.readFileSync(path.join(WORKFLOWS, file), "utf8"), /this private repository/, `${file} still calls the repository private`);
    }
    const compose = fs.readFileSync(path.resolve(WORKFLOWS, "..", "..", "docker-compose.yml"), "utf8");
    assert.match(compose, /^\s+read_only:\s*true$/m);
    assert.match(compose, /^\s+cap_drop:\r?\n\s+-\s+ALL$/m);
    assert.match(compose, /^\s+security_opt:\r?\n\s+-\s+no-new-privileges:true$/m);
    assert.match(compose, /^\s+tmpfs:\r?\n\s+-\s+\/tmp$/m);
    assert.match(compose, /^\s+mem_limit: \d+[mg]$/m);
    // Synology's kernel has no pids cgroup: Docker drops pids_limit with a warning, so it stays a comment
    assert.doesNotMatch(compose, /^\s+pids_limit:/m);
    assert.match(compose, /^\s+# pids_limit: \d+$/m);
  });

  it("runs the newest release unless .env names another, so an upgrade is a pull and a rollback one line", () => {
    const root = path.resolve(WORKFLOWS, "..", "..");
    const compose = fs.readFileSync(path.join(root, "docker-compose.yml"), "utf8");
    assert.match(compose, /^ {4}image: ghcr\.io\/cky008\/cpe-dash:\$\{FENGSUI_IMAGE_TAG:-latest\}$/m);
    // Users have the compose file and .env only: nothing to build, and a local build never wears the release's name
    assert.doesNotMatch(compose, /^\s+build:/m);
    const build = fs.readFileSync(path.join(root, "docker-compose.build.yml"), "utf8");
    assert.match(build, /\n {4}build: \.\n {4}image: cpe-dash:local\n/);
    assert.match(fs.readFileSync(path.join(root, ".env.example"), "utf8"), /^FENGSUI_IMAGE_TAG=latest$/m);
    for (const lang of ["zh", "en"]) {
      const guide = (page: string): string => fs.readFileSync(path.join(root, "docs", "guide", lang, `${page}.md`), "utf8");
      assert.ok(guide("configuration").includes("| `FENGSUI_IMAGE_TAG` | `latest` |"), lang);
      assert.ok(guide("docker-compose").includes("docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build"), lang);
      // The upgrade backs up first and checks after; the rollback names the restore of that backup
      assert.match(guide("install"), /node dist\/cli\.js backup && \\\ndocker compose pull && docker compose up -d/);
      assert.match(guide("install"), /docker compose run --rm cpe-dash node dist\/cli\.js restore /);
    }
  });

  it("gives the same hardened systemd unit for a bare-metal install in both languages", () => {
    const root = path.resolve(WORKFLOWS, "..", "..");
    const unit = (lang: string): string => {
      const page = fs.readFileSync(path.join(root, "docs", "guide", lang, "install.md"), "utf8");
      const start = page.indexOf("```ini\n");
      assert.ok(start > 0, lang);
      return page.slice(start, page.indexOf("\n```\n", start));
    };
    assert.equal(unit("zh"), unit("en"));
    const zh = unit("zh");
    // node itself, not npm in between, so SIGTERM reaches the daemon; restarted after a crash; read-only but data/
    assert.match(zh, /\nExecStart=\/usr\/bin\/node --enable-source-maps dist\/cli\.js serve\n/);
    for (const line of ["Restart=on-failure", "KillSignal=SIGTERM", "UMask=0077", "NoNewPrivileges=yes", "CapabilityBoundingSet=", "ProtectSystem=strict", "ReadWritePaths=/opt/cpe-dash/data"]) {
      assert.ok(zh.split("\n").includes(line), line);
    }
    assert.doesNotMatch(zh, /MemoryDenyWriteExecute/);
  });
});


describe("The local gate (npm run check)", () => {
  const ROOT = path.resolve(import.meta.dirname, "..");

  it("builds the web console too, so its size limit fails the gate as it fails CI, a release and the Docker build (R1-03)", () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    // The build takes well under a second and fails fast, before the tests
    assert.deepEqual(scripts["check"]?.split("&&").map((step) => step.trim()), ["npm run typecheck", "npm run lint", "npm run build:web", "npm run test:coverage", "npm run test:browser", "npm run audit:secrets"]);
    for (const doc of ["AGENTS.md", "CONTRIBUTING.md"]) {
      assert.ok(/`?npm run build:web`?\s*(?:→|：)/.test(fs.readFileSync(path.join(ROOT, doc), "utf8")), `${doc} lists the build among the gate's steps`);
    }
  });

  it("holds branches to the same 90 % floor as statements, lines and functions", () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    const coverage = scripts["test:coverage"] ?? "";
    for (const metric of ["lines", "functions", "statements", "branches"]) assert.match(coverage, new RegExp(`--${metric} 90 `), metric);
    assert.match(coverage, /--check-coverage /);
  });

  it("lints with type information inside the gate, each folder against the types its typecheck uses", () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    // Without --type-aware the promise rules do not run at all; a warning fails the gate as an error does
    assert.equal(scripts["lint"], "oxlint --type-aware --deny-warnings");
    const config = fs.readFileSync(path.join(ROOT, ".oxlintrc.json"), "utf8");
    for (const rule of ["no-floating-promises", "no-misused-promises", "await-thenable", "switch-exhaustiveness-check", "consistent-type-imports", "no-cycle"]) {
      assert.match(config, new RegExp(`"(?:typescript|import)/${rule}": \\[?\\s*"error"`), rule);
    }
    // The linter takes each file's nearest tsconfig.json: the tests and scripts need Node's types, the console the DOM's
    for (const [folder, base] of [["test", "../tsconfig.test.json"], ["scripts", "../tsconfig.test.json"], ["web", "../tsconfig.web.json"]] as const) {
      const own = JSON.parse(fs.readFileSync(path.join(ROOT, folder, "tsconfig.json"), "utf8")) as { extends?: string };
      assert.equal(own.extends, base, folder);
    }
    for (const doc of ["AGENTS.md", "CONTRIBUTING.md"]) {
      assert.ok(/`npm run lint`\s*(?:→|：)/.test(fs.readFileSync(path.join(ROOT, doc), "utf8")), `${doc} lists the lint among the gate's steps`);
    }
  });

  it("runs the browser tests inside the gate, against the build the gate just made, once per CI job", () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    // test/*.test.ts does not reach test/ui/: coverage never needs a browser, and the browser tests are their own step
    for (const name of ["test", "test:coverage"]) assert.match(scripts[name] ?? "", /--test(?: --test-reporter(?:-destination)?=\S+)* test\/\*\.test\.ts$/, name);
    // One file at a time (each runs its own headless Chrome, and the demo's file builds the demo first), and no test
    // may hang the job: a stuck page fails after the timeout and the failures get printed
    assert.match(scripts["test:browser"] ?? "", /^node --experimental-strip-types --test --test-concurrency=1 --test-timeout=\d+(?: --test-reporter(?:-destination)?=\S+)* test\/ui\/\*\.test\.ts$/);
    // On its own, test:ui builds the console first; inside the gate, build:web already ran
    assert.equal(scripts["test:ui"], "npm run build:web && npm run test:browser");
    const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci-docker.yml"), "utf8");
    assert.match(ci, /\n\s+run: npm run check\n/);
    // The web console is built once, by the gate itself (npm run build would build it a second time)
    assert.match(ci, /\n\s+run: npm run build:server\n/);
    assert.doesNotMatch(ci, /run: npm run build(?:\s|$)/);
    assert.doesNotMatch(ci, /run: npm run build:web\b/);
    // No second browser run beside the gate (it was skipped once before a push, and CI went red)
    assert.doesNotMatch(ci, /npm run test:(?:ui|browser)/);
  });

  it("runs on a fixed runner image and logs the Chrome the browser tests use", () => {
    const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci-docker.yml"), "utf8");
    // ubuntu-latest moves to a new release (and a new Chrome) without a commit here
    assert.doesNotMatch(ci, /runs-on: ubuntu-latest/);
    const runners = [...ci.matchAll(/^\s+runs-on: (.+)$/gm)].map((m) => m[1]);
    assert.ok(runners.length >= 2, "both jobs");
    for (const runner of runners) assert.match(runner ?? "", /^(?:ubuntu-\d\d\.\d\d(?:-arm)?|\$\{\{ matrix\.runner \}\})$/);
    const chrome = ci.indexOf("run: google-chrome --version");
    assert.ok(chrome > 0 && chrome < ci.indexOf("run: npm run check"), "the Chrome version is logged before the gate");
  });

  it("upgrades from the last release on the same data directory before the smoke test", () => {
    const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci-docker.yml"), "utf8");
    const docker = ci.slice(ci.indexOf("\n  docker:\n"));
    const prev = docker.slice(docker.indexOf("- name: Start the last release on the same data directory first"));
    assert.ok(prev.length > 0);
    assert.match(prev, /gh api "repos\/\$REPO\/releases\/latest" --jq \.tag_name/);
    assert.match(prev, /prev_image="ghcr\.io\/\$REPO:\$\{prev#v\}"/);
    assert.match(prev, /export FENGSUI_CI_IMAGE="\$prev_image"/);
    // The last release runs first, then the image built here on what it wrote
    assert.ok(docker.indexOf("Start the last release") < docker.indexOf("- name: Start the container with docker-compose.yml"));
    const after = docker.slice(docker.indexOf("- name: Upgraded in place"));
    assert.match(after, /find data -name '\*\.unreadable-\*'/);
    assert.match(after, /docker exec cpe-dash node dist\/cli\.js doctor\n/);
    // The override takes its image from FENGSUI_CI_IMAGE, the image built here by default
    const override = fs.readFileSync(path.join(ROOT, ".github", "ci", "compose.ci.yml"), "utf8");
    assert.match(override, /image: \$\{FENGSUI_CI_IMAGE:-cpe-dash:ci\}\n/);
  });

  it("scans the image it builds and fails on a fixable HIGH or CRITICAL CVE", () => {
    const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci-docker.yml"), "utf8");
    const docker = ci.slice(ci.indexOf("\n  docker:\n"));
    const scan = docker.slice(docker.indexOf("uses: anchore/scan-action@"));
    assert.match(scan, /^uses: anchore\/scan-action@[0-9a-f]{40} # v\d+\.\d+\.\d+\n/);
    const inputs = scan.slice(0, scan.indexOf("\n\n"));
    assert.match(inputs, /\n {10}image: cpe-dash:ci\n/);
    assert.match(inputs, /\n {10}fail-build: true\n/);
    assert.match(inputs, /\n {10}severity-cutoff: high\n/);
    assert.match(inputs, /\n {10}only-fixed: true\n/);
    // After the build, before the container is started
    assert.ok(docker.indexOf("tags: cpe-dash:ci") < docker.indexOf("anchore/scan-action@"));
    assert.ok(docker.indexOf("anchore/scan-action@") < docker.indexOf("up -d"));
  });

  it("starts the image on both architectures a release ships, from the compose file users run", () => {
    const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci-docker.yml"), "utf8");
    const docker = ci.slice(ci.indexOf("\n  docker:\n"));
    assert.match(docker, /- \{ arch: amd64, runner: ubuntu-\d\d\.\d\d \}\n\s+- \{ arch: arm64, runner: ubuntu-\d\d\.\d\d-arm \}\n/);
    assert.match(docker, /\n {4}runs-on: \$\{\{ matrix\.runner \}\}\n/);
    assert.match(docker, /platforms: linux\/\$\{\{ matrix\.arch \}\}\n/);
    assert.match(docker, /test "\$\(docker image inspect cpe-dash:ci --format '\{\{\.Architecture\}\}'\)" = "\$ARCH"/);
    // The release builds the same two
    assert.match(fs.readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8"), /platforms: linux\/amd64,linux\/arm64\n/);
    // The container runs from docker-compose.yml itself, not from docker run flags that copy it
    assert.doesNotMatch(docker, /docker run -d/);
    assert.match(docker, /docker compose -f docker-compose\.yml -f \.github\/ci\/compose\.ci\.yml up -d\n/);
    assert.match(docker, /docker compose -f docker-compose\.yml config -q\n/);
    // The override swaps the image and the health check's pace, and weakens nothing the compose file sets
    const override = fs.readFileSync(path.join(ROOT, ".github", "ci", "compose.ci.yml"), "utf8");
    const keys = [...override.matchAll(/^ {4}([a-z_]+):/gm)].map((m) => m[1]);
    assert.deepEqual(keys, ["image", "build", "pull_policy", "healthcheck"]);
  });

  it("runs the gate as a user other than root, where the refused-writes test is not skipped", () => {
    const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci-docker.yml"), "utf8");
    const notRoot = ci.indexOf('run: test "$(id -u)" != 0');
    assert.ok(notRoot > 0 && notRoot < ci.indexOf("run: npm run check"), "checked before the gate");
    // The test it protects still names root as its only reason to skip
    assert.match(fs.readFileSync(path.join(ROOT, "test", "storage-failures.test.ts"), "utf8"), /skip: process\.getuid\?\.\(\) === 0 \?/);
  });

  it("runs once a week on main as well, so drift in the runner, Chrome or Node shows up without a push", () => {
    const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci-docker.yml"), "utf8");
    assert.match(ci, /^ {2}schedule:\n {4}- cron: "\d+ \d+ \* \* [0-6]"$/m);
  });

  it("cancels an older run only on a pull request, so every commit on main gets a result", () => {
    const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci-docker.yml"), "utf8");
    assert.match(ci, /^concurrency:\n(?: {2}#.*\n)* {2}group: ci-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m);
  });

  it("runs the gate on the engines floor, on the Node that Claude Desktop runs the extension with, and on the image's", () => {
    const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci-docker.yml"), "utf8");
    const matrix = /^\s+node: \[([^\]]*)\]$/m.exec(ci)?.[1]?.split(",").map((entry) => entry.trim().replace(/^"|"$/g, ""));
    // 22.12.0: package.json's engines floor itself, not the newest 22 (setup-node's 22.x would be), so the floor is the
    // version tested; 24: the Node built into Claude Desktop (6.6395.0 ships 24.22.3); 26: the LTS the image runs
    assert.deepEqual(matrix, ["22.12.0", "24.x", "26.x"]);
    const { engines } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { engines: { node: string } };
    assert.equal(engines.node, `>=${matrix?.[0] ?? ""}`, "the first entry is the engines floor, exactly");
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8")) as { packages: Record<string, { engines?: { node?: string } }> };
    assert.equal(lock.packages[""]?.engines?.node, engines.node, "package-lock.json names the same floor");
    // The dev toolchain runs on the floor too: c8 and yargs ask for ^22.12.0 on Node 22
    for (const doc of ["CONTRIBUTING.md", "docs/guide/en/install.md", "docs/guide/zh/install.md", "docs/guide/en/faq.md", "docs/guide/zh/faq.md"]) {
      const text = fs.readFileSync(path.join(ROOT, doc), "utf8");
      assert.ok(text.includes("22.12"), `${doc} names the floor`);
      assert.doesNotMatch(text, /Node\.js 22\.6\b/, `${doc} still names the old floor`);
    }
    const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
    assert.match(dockerfile, /^FROM node:26-alpine@/m, "the image's Node is the last entry");
    // Every entry packs the Claude Desktop extension the way a release does
    const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    assert.equal(scripts["build:mcpb"], "node --experimental-strip-types scripts/build-mcpb.ts");
    assert.match(ci, /\n\s+run: npm run build:mcpb\n/);
  });

  it("gives every hook of the browser tests a timeout, so a stuck Chrome fails the gate instead of hanging it", () => {
    const uiDir = path.join(ROOT, "test", "ui");
    const uiTests = fs.readdirSync(uiDir).filter((name) => name.endsWith(".test.ts"));
    assert.ok(uiTests.length >= 2, `expected at least two browser test files, found ${uiTests.length}`);
    for (const file of uiTests) {
      const source = fs.readFileSync(path.join(uiDir, file), "utf8");
      const nodeTestImports = [...source.matchAll(/^import\s*\{([^}]*)\}\s*from\s*["']node:test["'];?/gm)];
      assert.ok(nodeTestImports.length > 0, `${file} imports from "node:test"`);
      assert.doesNotMatch(source, /^import\s+(?!\{)[^;\n]*from\s*["']node:test["']/m, `${file} uses named imports from "node:test"`);
      for (const match of nodeTestImports) {
        const names = (match[1] ?? "")
          .split(",")
          .map((part) => part.trim())
          .filter((part) => part !== "");
        assert.ok(names.length > 0, `${file} has a non-empty import from "node:test"`);
        for (const name of names) {
          assert.ok(name === "describe" || name === "it", `${file} imports ${name} from "node:test" instead of ./hooks.ts`);
        }
      }
      assert.match(source, /from\s+["']\.\/hooks\.ts["']/, `${file} imports from "./hooks.ts"`);
    }
    const hooks = fs.readFileSync(path.join(uiDir, "hooks.ts"), "utf8");
    assert.ok(hooks.includes("before(fn, { timeout: HOOK_TIMEOUT_MS })"), "hooks.ts gives before() HOOK_TIMEOUT_MS");
    assert.ok(hooks.includes("after(fn, { timeout: HOOK_TIMEOUT_MS })"), "hooks.ts gives after() HOOK_TIMEOUT_MS");
    const timeoutMatch = /export const HOOK_TIMEOUT_MS = (\d[\d_]*)/.exec(hooks);
    assert.ok(timeoutMatch, "hooks.ts exports HOOK_TIMEOUT_MS");
    const hookTimeoutMs = Number((timeoutMatch[1] ?? "").replaceAll("_", ""));
    assert.ok(hookTimeoutMs >= 60_000 && hookTimeoutMs <= 600_000, `HOOK_TIMEOUT_MS (${hookTimeoutMs}) must be between 60 000 and 600 000`);
  });
});

describe("Third-party notices and container contents", () => {
  const ROOT = path.resolve(import.meta.dirname, "..");
  const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), "utf8");

  it("names every project whose code the console's build contains, with its full license text", () => {
    const notices = read("THIRD_PARTY_NOTICES.md");
    for (const [name, license] of [
      ["Tailwind CSS", "Copyright (c) Tailwind Labs, Inc."],
      ["daisyUI", "Copyright (c) 2020 Pouya Saadeghi"],
      ["Lucide", "Copyright (c) 2026 Lucide Icons and Contributors"],
      ["Lucide", "Copyright (c) 2013-present Cole Bemis"],
    ] as const) {
      assert.match(notices, new RegExp(`^## ${name}$`, "m"), name);
      assert.ok(notices.includes(license), `${name}: ${license}`);
    }
    // The stylesheet's own sources: daisyUI and Tailwind are the only packages it compiles in
    assert.match(read("web/styles.css"), /@plugin "daisyui"/);
  });

  it("copies into the image's build stage every script the web build imports, directly or through another script", () => {
    const copied = /^COPY ((?:scripts\/[a-z-]+\.ts )+)\.\/scripts\/$/m.exec(read("Dockerfile"))?.[1]?.trim().split(" ") ?? [];
    const imported: string[] = [];
    const walk = (file: string): void => {
      for (const m of read(file).matchAll(/from "\.\/([a-z-]+\.ts)"/g)) {
        const dep = `scripts/${m[1] ?? ""}`;
        if (imported.includes(dep)) continue;
        imported.push(dep);
        walk(dep);
      }
    };
    walk("scripts/build-web.ts");
    assert.ok(imported.length >= 2, `found ${imported.length}`);
    assert.deepEqual(imported.filter((file) => !copied.includes(file)), [], "COPY these into the build stage");
  });

  it("runs node alone in the image, with source maps, and no package manager beside it", () => {
    const dockerfile = read("Dockerfile");
    const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    assert.match(runtime, /\nRUN apk upgrade --no-cache && rm -rf [^\n]*\/usr\/local\/lib\/node_modules\/npm[\s\S]*?\/usr\/local\/bin\/npm \/usr\/local\/bin\/npx /);
    assert.match(runtime, /^CMD \["node", "--enable-source-maps", "dist\/cli\.js", "serve"\]$/m);
    assert.match(read(".github/workflows/ci-docker.yml"), /! command -v npm && ! command -v npx/);
    // The build stage drops the type declarations before the runtime copies dist/
    assert.match(dockerfile, /^RUN npm run build && find dist -name '\*\.d\.ts' -delete$/m);
    // The maps point at the TypeScript sources, which the compiler writes beside the JavaScript
    assert.match(read("tsconfig.json"), /"sourceMap": true/);
  });

  it("takes the Alpine security fixes when the image is built, since the base is pinned by digest", () => {
    const dockerfile = read("Dockerfile");
    const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    assert.match(runtime, /^RUN apk upgrade --no-cache && /m);
    for (const name of ["ci-docker.yml", "release.yml"]) {
      const build = read(`.github/workflows/${name}`).split("uses: docker/build-push-action@")[1]?.split(/\n {6}- /)[0] ?? "";
      assert.match(build, /^ {10}no-cache-filters: runtime$/m, `${name} must run apk upgrade even when the base digest is unchanged`);
    }
    // Before the scan: a fixable HIGH or CRITICAL CVE in a base package fails the job, and the upgrade is what fixes it
    assert.match(read(".github/workflows/ci-docker.yml"), /severity-cutoff: high/);
  });

  it("keeps local upgrade backups of the SMS mirror and settings out of the Docker build and Git", () => {
    for (const file of [".dockerignore", ".gitignore"]) {
      assert.match(read(file), /^data\.bak-\*$/m);
      assert.match(read(file), /^\.env\.\*$/m);
    }
  });

  it("ships the notices with the console, the demo and the container image", () => {
    assert.match(read("scripts/build-web.ts"), /THIRD_PARTY_NOTICES\.md[\s\S]{0,200}THIRD_PARTY_NOTICES\.txt/);
    assert.match(read(".dockerignore"), /^!THIRD_PARTY_NOTICES\.md$/m);
    const dockerfile = read("Dockerfile");
    assert.equal(dockerfile.match(/^COPY LICENSE THIRD_PARTY_NOTICES\.md \.\/$/gm)?.length, 2, "the build stage (for the console) and the runtime image");
  });
});
