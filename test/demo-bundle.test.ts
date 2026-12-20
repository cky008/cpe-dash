import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { build } from "esbuild";
import { LanHttp } from "../src/protocols/transport.ts";
import { DEMO_PROTOCOLS_PLUGIN } from "../scripts/demo-protocols.ts";

describe("the static demo build", () => {
  it("uses the daemon's two non-HiLink protocols represented by simulated routers, leaving the full driver registry to the daemon", async () => {
    const bundle = async (demo: boolean) => build({
      entryPoints: ["src/drivers/brands.ts"], write: false, metafile: true, bundle: true, platform: "node", format: "esm",
      plugins: demo ? [DEMO_PROTOCOLS_PLUGIN] : [],
    });
    const full = await bundle(false);
    const demo = await bundle(true);
    for (const file of ["src/drivers/zte/goform.ts", "src/drivers/dlink/driver.ts"]) {
      assert.ok(demo.metafile.inputs[file], file);
      assert.ok(full.metafile.inputs[file], file);
    }
    for (const file of ["src/drivers/zte/zwrt.ts", "src/drivers/tplink/driver.ts", "src/drivers/openwrt.ts", "src/drivers/fiberhome.ts"]) {
      assert.ok(full.metafile.inputs[file], file);
      assert.equal(demo.metafile.inputs[file], undefined, file);
    }
    const source = demo.outputFiles[0]?.text ?? "";
    const built = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64")) as typeof import("../src/drivers/brands.ts");
    const client = built.driverProtocolOf("openwrt");
    const http = new LanHttp({
      baseUrl: "http://192.0.2.1", signal: new AbortController().signal, timeoutMs: 2000, fetchImpl: async () => assert.fail("no request"),
    });
    await assert.rejects(client.detect(http), { name: "LoginMethodError" });
    await assert.rejects(client.login(http, { username: "", password: "", knownScheme: null, allowPlainLogin: false }), { name: "LoginMethodError" });
  });
});
