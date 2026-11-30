import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), "utf8");

describe("files around the code", () => {
  it("ignores only what this project makes, so a new src/lib/ or logs/ folder is never left out of a commit", () => {
    const patterns = read(".gitignore")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    // Names a source folder may take one day, which a broad template would hide
    const folders = ["lib", "out", "logs", "log", "build", "parts", "var", "env", "target", "downloads", "site", "public", "test", "scripts", "web", "src"];
    for (const pattern of patterns) {
      assert.ok(!folders.includes(pattern.replace(/^\//, "").replace(/\/$/, "")), `.gitignore: ${pattern}`);
    }
    for (const needed of ["node_modules/", "dist/", ".env", ".env.*", "!.env.example", "data/*", "!data/.gitkeep", "*.har", "*.pcap", "*.vcf", ".probe-cache/", "*.pem", "*.key"]) {
      assert.ok(patterns.includes(needed), `.gitignore keeps ${needed}`);
    }
  });

  it("asks for the version in the bug report without a version of its own, which would go stale", () => {
    const template = read(".github/ISSUE_TEMPLATE/bug-report.yml");
    const field = /\n {4}id: version\n[\s\S]*?\n {6}placeholder: ([^\n]+)\n/.exec(template)?.[1];
    assert.equal(field, "x.y.z");
  });

  it("says the console is not built, in both languages, when the daemon runs from a tree without it", () => {
    const page = read("public/index.html");
    assert.match(page, /<h1>The web console is not built yet<\/h1>/);
    assert.match(page, /<h1 lang="zh-CN">网页控制台还没有构建<\/h1>/);
    assert.equal(page.match(/<code>npm run build<\/code>/g)?.length, 2);
    // No model name and no "ready": the page is shown when something is missing
    assert.doesNotMatch(page, /H168|Backend Ready/);
  });
});

