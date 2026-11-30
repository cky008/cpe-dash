import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), "utf8");

describe("Contributor licence agreement", () => {
  it("lets the author sublicense contributions, commercially too, while contributors keep their copyright", () => {
    const cla = read("CLA.md");
    assert.match(cla, /^Version \d+\.\d+$/m);
    assert.match(cla, /\bsublicense\b/);
    assert.match(cla, /under any terms the Maintainer chooses/);
    assert.match(cla, /separate commercial licences/);
    assert.match(cla, /You keep your copyright/);
    assert.match(cla, /## 中文说明[\s\S]*以英文为准/);
  });

  it("is what CONTRIBUTING asks for, in both languages, instead of contributions under the noncommercial licence only", () => {
    const contributing = read("CONTRIBUTING.md");
    assert.match(contributing, /\[Contributor Licence Agreement\]\(CLA\.md\)/);
    assert.match(contributing, /\[贡献者许可协议\]\(CLA\.md\)/);
    // The old line licensed contributions under PolyForm Noncommercial only, which left the author no right to license
    // them commercially, though the README offers commercial licences
    assert.doesNotMatch(contributing, /your contribution is licensed under the project's license/);
    assert.doesNotMatch(contributing, /以本项目的许可证（\[PolyForm Noncommercial 1\.0\.0\]\(LICENSE\)）授权你的贡献/);
  });

  it("is named beside the offer of commercial licences in both READMEs", () => {
    for (const readme of ["README.md", "README.zh-CN.md"]) {
      const licence = read(readme).split("\n").find((line) => /PolyForm Noncommercial License 1\.0\.0\]\(LICENSE\)|^- \*\*许可\*\*/.test(line)) ?? "";
      assert.match(licence, /\]\(CLA\.md\)/, readme);
    }
  });

  it("says in the developer notes how the agreement is signed on pull requests and kept the same as the copy signed", () => {
    const setup = read("docs/dev/cla.md");
    assert.match(setup, /\]\(\.\.\/\.\.\/CLA\.md\)/);
    // CLA Assistant reads the agreement from a Gist, so the copy in the repository and the one signed must not drift
    assert.match(setup, /Gist/);
    assert.match(setup, /仓库里的 `CLA\.md` 和 Gist 必须一致/);
    // Neither the author nor a bot can sign
    assert.match(setup, /`cky008` 和 `\*\[bot\]`/);
    assert.match(read("docs/dev/README.md"), /\| \[cla\.md\]\(cla\.md\) \|/);
  });

  it("is on the pull request checklist, in both languages", () => {
    const template = read(".github/pull_request_template.md");
    const line = template.split("\n").find((l) => l.startsWith("- [ ] ") && l.includes("CLA.md")) ?? "";
    assert.match(line, /\[Contributor Licence Agreement\]\(https:\/\/github\.com\/cky008\/cpe-dash\/blob\/main\/CLA\.md\)/);
    assert.match(line, /\[贡献者许可协议\]\(https:\/\/github\.com\/cky008\/cpe-dash\/blob\/main\/CLA\.md\)/);
  });
});

