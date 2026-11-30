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
});
