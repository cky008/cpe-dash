import fs from "node:fs";
import path from "node:path";
import { isHistoryPart } from "../src/timeseries-store.ts";
import { startDemoDaemon } from "./demo-router.ts";

/**
 * Writes the data directory a release leaves behind, for test/data-upgrade.test.ts: every later version must open it
 * as it is. Run it from the release commit itself (its own daemon writes the files), once per release:
 *
 *   node --experimental-strip-types scripts/data-fixture.ts test/fixtures/data/1.9.7
 *
 * The real daemon runs against the in-process demo router (nothing leaves the process), with the public test key
 * below, and makes the writes that fill every store: a band lock, an SMS sync and a sent SMS, a contact, a Telegram
 * bot that sees a chat and a saved year report. Only the encrypted stores are kept; their content is the demo's placeholder data.
 */

/** Opens the fixtures only: they hold placeholder data, and the key is published here on purpose. */
export const FIXTURE_DATA_KEY = "fengsui-test-fixture-key-not-a-secret";

const STORES = ["state.json", "sms.json", "contacts.json", "telegram.json", "settings.json", "audit.json", "year-reports.json"] as const;

async function main(outDir: string): Promise<void> {
  if (!outDir) throw new Error("Give the folder to write, such as test/fixtures/data/1.9.7");
  const token = "fixture-token-0123456789abcdef0123";
  const daemon = await startDemoDaemon({
    port: 0,
    token,
    telegram: true,
    // A token may text only numbers it knows by default; the fixture texts a made-up one
    env: { DATA_ENCRYPTION_KEY: FIXTURE_DATA_KEY, MCP_SMS_SEND_POLICY: "any" },
  });
  const call = async (method: "GET" | "POST", route: string, body?: unknown): Promise<void> => {
    const res = await fetch(`${daemon.baseUrl}${route}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new Error(`${method} ${route}: HTTP ${res.status} ${await res.text()}`);
  };
  try {
    await new Promise((resolve) => setTimeout(resolve, 8000));
    await call("POST", "/api/sms/sync", { mode: "full", confirm: true });
    await call("POST", "/api/sms/contacts/upsert", { phone: "+353830000001", name: "Fixture contact", confirm: true });
    await call("POST", "/api/sms/send", { phone: "+353830000002", content: "Fixture message", confirm: true });
    await call("POST", "/api/control/band-lock", { lteBands: [3], confirm: true });
    await new Promise((resolve) => setTimeout(resolve, 8000));
    await daemon.stack.core.reports!.capture(daemon.stack.monitor);
    await daemon.stack.close();
    fs.mkdirSync(outDir, { recursive: true });
    const parts = fs.readdirSync(daemon.dataDir).filter(name => isHistoryPart("timeseries.json", name));
    if (!parts.length) throw new Error("The demo daemon wrote no history parts");
    const names = [...STORES, "timeseries.json", ...parts];
    for (const name of names) {
      const from = path.join(daemon.dataDir, name);
      if (!fs.existsSync(from)) throw new Error(`The daemon wrote no ${name}`);
      fs.copyFileSync(from, path.join(outDir, name));
    }
    console.log(`Wrote ${names.join(", ")} to ${outDir}`);
  } finally {
    await daemon.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main(process.argv[2] ?? "").then(
    () => process.exit(0),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }
  );
}
