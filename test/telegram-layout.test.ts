import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_TELEGRAM_HTML, escapeTelegramHtml, fitEscaped, smsNotificationHtml, smsSourceLabel, smsTimeLabel } from "../src/notify/telegram-layout.ts";

const NOW = new Date(2026, 9, 30, 10, 0);

describe("Telegram layout of a new SMS", () => {
  it("starts with the code and who sent it when there is one code to copy, else with the text; who and when come last", () => {
    assert.equal(
      smsNotificationHtml({ content: "Your sign-in code is 482716. Do not share it.", code: "482716", source: "Example Service", time: "17:35", locale: "en" }),
      "<code>482716</code> · Example Service\nYour sign-in code is 482716. Do not share it.\n<i>17:35</i>"
    );
    assert.equal(
      smsNotificationHtml({ content: "预约已确认，请于明天 10:30 到达。", code: null, source: "示例服务", time: "17:35", locale: "zh-CN" }),
      "预约已确认，请于明天 10:30 到达。\n<i>示例服务 · 17:35</i>"
    );
    // The text is escaped, never rewritten: its own spacing and lines stay
    assert.equal(
      smsNotificationHtml({ content: "  a <b>&</b>\n\nline  ", code: null, source: "x", time: "t", locale: "en" }),
      "  a &lt;b&gt;&amp;&lt;/b&gt;\n\nline  \n<i>x · t</i>"
    );
    // A code that could break the line is not put in front
    assert.match(smsNotificationHtml({ content: "c", code: "12\n34", source: "s", time: "t", locale: "en" }), /^c\n<i>s · t<\/i>$/);
  });

  it("says when a message has no text, and cuts a long one between characters, saying so, within Telegram's limit", () => {
    assert.equal(smsNotificationHtml({ content: " \n", code: null, source: "s", time: "t", locale: "zh-CN" }), "（空白短信）\n<i>s · t</i>");
    assert.equal(smsNotificationHtml({ content: "", code: null, source: "s", time: "t", locale: "en" }), "[Empty message]\n<i>s · t</i>");
    const family = "👨‍👩‍👧";
    const long = `${"&".repeat(700)}${family.repeat(2000)}`;
    const html = smsNotificationHtml({ content: long, code: "482716", source: "s", time: "t", locale: "en" });
    assert.ok(html.length <= MAX_TELEGRAM_HTML, `${html.length}`);
    assert.match(html, /… \[message cut short\]\n<i>t<\/i>$/);
    const body = html.split("\n")[1] ?? "";
    // Every entity whole, and the emoji family never split
    assert.doesNotMatch(body.replace(/&amp;/g, ""), /&/);
    const kept = body.replace(/^(?:&amp;)+/, "").replace("… [message cut short]", "");
    assert.equal(kept, family.repeat(kept.length / family.length));
    assert.match(smsNotificationHtml({ content: "字".repeat(5000), code: null, source: "s", time: "t", locale: "zh-CN" }), /字…（正文太长，已截断）\n<i>s · t<\/i>$/);
  });

  it("fits escaped text into a size without cutting an entity or a character, and leaves short text whole", () => {
    assert.equal(fitEscaped("a<b", 10), "a&lt;b");
    assert.equal(fitEscaped("<<<<", 9), "&lt;&lt;…");
    assert.equal(fitEscaped("<<<<", 8), "&lt;…");
    assert.equal(fitEscaped("😀😀😀", 5), "😀😀…");
    assert.equal(fitEscaped("😀😀😀", 4), "😀…");
    assert.equal(fitEscaped("abc", 0), "…");
    assert.equal(escapeTelegramHtml(42), "42");
  });

  it("names a contact, else the sender, and keeps a brand the text names as the number's claim", () => {
    const base = { contactName: null, number: "+353830000001", alphanumeric: false, brandClaim: null };
    assert.equal(smsSourceLabel(base, "en"), "+353830000001");
    assert.equal(smsSourceLabel({ ...base, contactName: "Aoife <3" }, "en"), "Aoife &lt;3");
    assert.equal(smsSourceLabel({ ...base, brandClaim: "Bank" }, "en"), "+353830000001 · says “Bank”");
    assert.equal(smsSourceLabel({ ...base, brandClaim: "Bank" }, "zh-CN"), "+353830000001 · 自称「Bank」");
    // A sender that writes its name in place of a number shows that name only
    assert.equal(smsSourceLabel({ ...base, number: "DemoBank", alphanumeric: true, brandClaim: "DemoBank" }, "en"), "DemoBank");
    // A long name is cut so it never pushes the code or the text away
    assert.equal(smsSourceLabel({ ...base, contactName: "N".repeat(80) }, "en"), `${"N".repeat(35)}…`);
  });

  it("gives the time alone for today, the month and day before that, and the router's own text otherwise", () => {
    assert.equal(smsTimeLabel("2026-10-30 09:05:00", NOW), "09:05");
    assert.equal(smsTimeLabel("2026-10-29 18:00:00", NOW), "10-29 18:00");
    assert.equal(smsTimeLabel("2025-10-30T09:05:00", NOW), "10-30 09:05");
    assert.equal(smsTimeLabel("yesterday <b>", NOW), "yesterday &lt;b&gt;");
  });
});
