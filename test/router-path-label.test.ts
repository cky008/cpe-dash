import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LanHttp } from "../src/protocols/transport.ts";
import { CpeTransportError, routerPathLabel } from "../src/session-errors.ts";

/** A Deco session token rides in the path itself; errors, logs and alerts must not carry it (audit 2.6). */
describe("router paths in errors keep no session token", () => {
  const token = "0123456789abcdef0123456789abcdef";

  it("drops the query and redacts a token in the path", () => {
    assert.equal(routerPathLabel(`/cgi-bin/luci/;stok=${token}/admin/device?form=device_list`), "/cgi-bin/luci/;stok=<redacted>/admin/device");
    assert.equal(routerPathLabel(`/cgi-bin/luci/;STOK=${token}`), "/cgi-bin/luci/;stok=<redacted>");
    assert.equal(routerPathLabel("/cgi-bin/luci/;stok=/login"), "/cgi-bin/luci/;stok=<redacted>/login");
    assert.equal(routerPathLabel("/api/device/signal?x=1"), "/api/device/signal", "other paths only lose their query");
  });

  it("names the path without the token when a request fails or its answer is not JSON", async () => {
    const lost = new CpeTransportError("POST", `/cgi-bin/luci/;stok=${token}/admin/system?form=logout`, new Error("fetch failed"));
    assert.ok(!lost.message.includes(token) && !lost.apiPath.includes(token));
    assert.equal(lost.apiPath, "/cgi-bin/luci/;stok=<redacted>/admin/system");

    const failing = new LanHttp({ baseUrl: "http://192.168.0.1/", fetchImpl: () => Promise.reject(new TypeError("fetch failed")), timeoutMs: 1000, signal: new AbortController().signal });
    await assert.rejects(failing.request({ method: "POST", path: `/cgi-bin/luci/;stok=${token}/admin/device` }), (err: unknown) => err instanceof CpeTransportError && !err.message.includes(token));
    const html = new LanHttp({ baseUrl: "http://192.168.0.1/", fetchImpl: () => Promise.resolve(new Response("<html>", { status: 200 })), timeoutMs: 1000, signal: new AbortController().signal });
    await assert.rejects(html.getJson(`/cgi-bin/luci/;stok=${token}/admin/device?form=x`), (err: unknown) => err instanceof Error && !err.message.includes(token) && err.message.includes(";stok=<redacted>"));
  });
});
