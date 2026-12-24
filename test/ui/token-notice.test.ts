import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { type ChromeHandle, type Page, closeChrome, launchChrome, openPage } from "../../scripts/cdp.ts";
import { type DemoDaemon, startDemoDaemon } from "../../scripts/demo-router.ts";
import { StorageCipher } from "../../src/encrypted-file.ts";
import { removeTempDir, tempDir } from "../helpers/temp-dir.ts";
import { PHONE, TOKEN, isOpen, sidewaysOverflow, signIn, until } from "./console-helpers.ts";
import { setup, step, teardown } from "./hooks.ts";

const KEY = "token-notice-test-key-not-a-secret";
const FILE = "settings.json";

/** What the console tells about a token on the token itself, until its owner has read it or acted on it. */
describe("notices on a token, in a browser", () => {
  let chrome: ChromeHandle | null = null;
  let page: Page;

  setup(async () => {
    const launched = await step("headless Chrome", () => launchChrome());
    chrome = launched;
    page = await step("a browser tab", () => openPage(launched));
  });

  teardown(async () => {
    if (chrome) await closeChrome(chrome);
  });

  const daemonOn = (dir: string): Promise<DemoDaemon> => startDemoDaemon({ port: 0, token: TOKEN, env: { DATA_ENCRYPTION_KEY: KEY, STATE_FILE: path.join(dir, "state.json") } });
  const openTokens = async (): Promise<void> => {
    await page.click('[data-action="open-settings"]');
    await page.waitUntil(`${isOpen("settingsDialog")} && document.querySelector('#settingsDialog nav') !== null`, "the settings dialog");
    await page.click('#settingsDialog nav button[aria-label="Tokens & AI"]');
    await page.waitUntil("document.querySelector('#settingsDialog [data-new-token]') !== null && !document.querySelector('#settingsDialog .loading')", "the tokens");
  };
  const noticeOf = (name: string): string => `[...document.querySelectorAll('#settingsDialog li')].find((li) => li.textContent.includes(${JSON.stringify(name)}))?.querySelector('[data-token-notice=mcp]')`;

  it("says after an upgrade which tokens can do more through MCP, before and now, until each is read or unticked", async () => {
    const dir = tempDir("fengsui-token-notice-");
    try {
      const first = await daemonOn(dir);
      first.stack.settings.createToken({ name: "Dashboard", permissions: ["sms-read"], lifetimeDays: null });
      first.stack.settings.createToken({ name: "Claude", permissions: ["sms-read", "control", "access"], lifetimeDays: null });
      first.stack.settings.createToken({ name: "Codex", permissions: ["control"], lifetimeDays: null });
      await first.close();
      // The file as 1.12.0 left it: nothing compared yet
      const cipher = StorageCipher.fromSecret(KEY);
      const file = path.join(dir, FILE);
      const saved = cipher.readJsonFile<Record<string, unknown> & { tokens: Array<Record<string, unknown>> }>(file);
      assert.ok(saved);
      delete saved["mcpSwitches"];
      for (const token of saved.tokens) delete token["mcpSettled"];
      fs.writeFileSync(file, cipher.serializeJson(saved));

      const d = await daemonOn(dir);
      try {
        // Ticked after the upgrade, before the notice is read: it is in neither half of it
        const claude = d.stack.settings.listTokens().find((token) => token.name === "Claude");
        assert.ok(claude);
        d.stack.settings.setTokenPermissions(claude.id, ["sms-read", "control", "access", "sms-write"]);
        await signIn(page, d, PHONE);
        await openTokens();
        assert.equal(await page.evaluate<boolean>(`${noticeOf("Dashboard")} == null`), true, "it can do what it could");
        assert.equal(
          await page.evaluate<string>(`${noticeOf("Claude")}.firstElementChild.textContent.trim()`),
          "The token “Claude” can do more through MCP now. Before: read the router's data, read SMS and codes. Now: read the router's data, read SMS and codes, change the router, manage devices' internet access. What it may do through REST has not changed. If it should not have something, untick it with this token's “Permissions”."
        );
        assert.equal(await sidewaysOverflow(page), 0, "it fits a phone");
        // Read: gone, and the other token's stays
        await page.evaluate(`${noticeOf("Claude")}.querySelector('button').click(); true`);
        await page.waitUntil(`${noticeOf("Claude")} == null && ${noticeOf("Codex")} != null`, "that notice gone");
        const stored = (name: string) => d.stack.settings.listTokens().find((token) => token.name === name);
        assert.deepEqual([stored("Claude")?.mcpWidened, stored("Claude")?.permissions], [undefined, ["sms-read", "control", "access", "sms-write"]]);
        // Unticking what it gained, with the button right there, says the rest
        const row = "[...document.querySelectorAll('#settingsDialog li')].find((li) => li.textContent.includes('Codex'))";
        await page.evaluate(`[...${row}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Permissions').click(); true`);
        await page.waitUntil(`${row}?.querySelector('[data-editing] input[data-permission="control"]') != null`, "the editor");
        await page.evaluate(`${row}.querySelector('[data-editing] input[data-permission="control"]').click(); [...${row}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save').click(); true`);
        await until(() => stored("Codex")?.permissions.length === 0, "the permissions saved");
        await page.waitUntil(`${noticeOf("Codex")} == null`, "nothing left to say");
        assert.deepEqual(page.exceptions, []);
      } finally {
        await d.close();
      }
    } finally {
      removeTempDir(dir);
    }
  });
});
