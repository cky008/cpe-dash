import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { STATIC_CSP, SVG_CSP } from "../src/http-static.ts";

/** The static demo's policy, as scripts/build-web.ts writes it into the page (importing the script would run the build). */
const DEMO_CSP = /const DEMO_CSP =\s*"([^"]+)"/.exec(fs.readFileSync("scripts/build-web.ts", "utf8"))?.[1] ?? "";

function directives(policy: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of policy.split(";")) {
    const [name = "", ...values] = part.trim().split(/\s+/);
    if (name) map.set(name, values.join(" "));
  }
  return map;
}

const POLICIES = [
  ["the daemon", STATIC_CSP],
  ["the demo", DEMO_CSP],
] as const;

describe("the console's Content-Security-Policy", () => {
  it("enforces Trusted Types and allows no <base>, in the daemon and in the demo", () => {
    for (const [where, policy] of POLICIES) {
      const d = directives(policy);
      assert.equal(d.get("require-trusted-types-for"), "'script'", where);
      assert.equal(d.get("trusted-types"), "'none'", where);
      assert.equal(d.get("base-uri"), "'none'", where);
    }
  });

  it("allows no inline style: the console sets styles through the CSSOM, which the policy does not govern", () => {
    for (const [where, policy] of POLICIES) assert.equal(directives(policy).get("style-src"), "'self'", where);
    for (const file of ["web/src/ui/dom.ts", "scripts/brand.ts"]) {
      assert.doesNotMatch(fs.readFileSync(file, "utf8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, ""), /setAttribute\("style"|\sstyle="/, file);
    }
    assert.match(fs.readFileSync("web/src/ui/dom.ts", "utf8"), /el\.style\.cssText = props\.style/);
  });

  it("lets an SVG image keep its own <style> (the favicon follows the system's light / dark) and run nothing", () => {
    const d = directives(SVG_CSP);
    assert.equal(d.get("default-src"), "'none'");
    assert.equal(d.get("style-src"), "'unsafe-inline'");
    assert.equal(d.get("frame-ancestors"), "'none'");
    assert.equal(d.has("script-src"), false);
  });

  it("fails a browser test on any policy violation", () => {
    const cdp = fs.readFileSync("scripts/cdp.ts", "utf8");
    assert.match(cdp, /Page\.addScriptToEvaluateOnNewDocument/);
    assert.match(cdp, /securitypolicyviolation/);
  });
});
