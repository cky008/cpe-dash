import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";

describe("SMS search fields", () => {
  it("sit in a search landmark, with the role too for browsers that don't know <search> yet", () => {
    for (const file of ["web/src/ui/sms/index.ts", "web/src/ui/sms/contacts.ts"]) {
      const source = fs.readFileSync(file, "utf8");
      // Unknown to Safari 16, <search> would be inline: it is made a block
      assert.match(source, /h\(\s*"search",\s*\{ class: "block[^"]*", attrs: \{ role: "search" \} \}/, file);
    }
  });
});
