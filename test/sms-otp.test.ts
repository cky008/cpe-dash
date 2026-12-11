import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  HIDDEN_CODE,
  analyzeVerificationCodes,
  containsVerificationCode,
  extractVerificationCode,
  hideVerificationCode,
  replaceVerificationCodes,
  type VerificationCodeStatus,
} from "../src/sms/otp.ts";

/** The text with what the analysis hides put in brackets, so a test can count what was hidden and what was kept. */
function marked(content: string): string {
  return replaceVerificationCodes(content, null, (written) => `[${written}]`);
}

interface Case {
  readonly content: string;
  readonly code: string | null;
  readonly status: VerificationCodeStatus;
  /** Each written form that must be hidden, and how often. */
  readonly hidden?: Readonly<Record<string, number>>;
  /** Numbers that are something else and must stay readable. */
  readonly kept?: ReadonlyArray<string>;
}

// Synthetic texts only: example.test is a test domain, the numbers are made up.
const CASES: ReadonlyArray<Case> = [
  { content: "【示例服务】验证码 483716，5 分钟内有效。", code: "483716", status: "selected", hidden: { "483716": 1 } },
  { content: "Your verification code is 049261.", code: "049261", status: "selected", hidden: { "049261": 1 } },
  { content: "792436 is your sign-in verification code.", code: "792436", status: "selected", hidden: { "792436": 1 } },
  { content: "验证码【618307】，请勿转发。", code: "618307", status: "selected", hidden: { "618307": 1 } },
  { content: "Your security code is: 6931.", code: "6931", status: "selected", hidden: { "6931": 1 } },
  { content: "Your one-time code is 4837-1602.", code: "48371602", status: "selected", hidden: { "4837-1602": 1 } },
  { content: "Your verification code is 483 716.", code: "483716", status: "selected", hidden: { "483 716": 1 } },
  { content: "验证码为 ４８３７１６，请勿泄露。", code: "483716", status: "selected", hidden: { "４８３７１６": 1 } },
  { content: "登录验证码：４８３ ７１６。", code: "483716", status: "selected", hidden: { "４８３ ７１６": 1 } },
  { content: "Verification code: 483‑716.", code: "483716", status: "selected", hidden: { "483‑716": 1 } },
  { content: "G-483716 is your verification code.", code: "483716", status: "selected", hidden: { "483716": 1 } },
  { content: "Your authentication code is AB12-CD34.", code: "AB12-CD34", status: "selected", hidden: { "AB12-CD34": 1 } },
  { content: "Your one-time login code is a7BxQ2.", code: "a7BxQ2", status: "selected", hidden: { a7BxQ2: 1 } },
  { content: "Your verification code is BCDFG.", code: "BCDFG", status: "selected", hidden: { BCDFG: 1 } },
  { content: "Continue signing in.\n@example.test #a7BxQ2", code: "a7BxQ2", status: "selected", hidden: { a7BxQ2: 1 } },
  { content: "订单号 839172，登录验证码【483716】。", code: "483716", status: "selected", hidden: { "483716": 1 }, kept: ["839172"] },
  { content: "验证码 483716 有效期 1800 秒。", code: "483716", status: "selected", hidden: { "483716": 1 }, kept: ["1800"] },
  { content: "验证码有效期为 1800 秒，当前验证码是 483716。", code: "483716", status: "selected", hidden: { "483716": 1 }, kept: ["1800"] },
  { content: "Verification at 2027-01-03 18:30. Your security code is 483716.", code: "483716", status: "selected", hidden: { "483716": 1 }, kept: ["2027", "18:30"] },
  { content: "Login verification code: 483716. Your postal code remains 67219.", code: "483716", status: "selected", hidden: { "483716": 1 }, kept: ["67219"] },
  { content: "Discount code 672194. Login verification code 483716.", code: "483716", status: "selected", hidden: { "483716": 1 }, kept: ["672194"] },
  { content: "请使用验证码 483716 登录。\n帮助页 https://example.test/help/code849203", code: "483716", status: "selected", hidden: { "483716": 1 }, kept: ["849203"] },
  { content: "Your promo code is 672194.", code: null, status: "none", kept: ["672194"] },
  { content: "Your postal code is 67219.", code: null, status: "none", kept: ["67219"] },
  { content: "The error code is 672194.", code: null, status: "none", kept: ["672194"] },
  { content: "Verification completed on 2031-02-14 at 18:30.", code: null, status: "none" },
  { content: "Verification is available at https://example.test/code483716.", code: null, status: "none", kept: ["483716"] },
  { content: "For verification, contact code483716@example.test.", code: null, status: "none", kept: ["483716"] },
  { content: "Please verify your bill: 1234.56 EUR.", code: null, status: "none", kept: ["1234.56"] },
  { content: "Please verify your plan: 5000 MB remaining.", code: null, status: "none", kept: ["5000"] },
  { content: "For verification call +353 83 000 0001.", code: null, status: "none" },
  { content: "登录有问题请拨打 13000000000。", code: null, status: "none" },
  { content: "Your code is INVALID. Try again.", code: null, status: "none" },
  { content: "YOUR CODE IS READY", code: null, status: "none" },
  { content: "Use discount code SAVE20 for 20% off.", code: null, status: "none" },
  { content: "房间 483716，今天 18:00 见。", code: null, status: "none" },
  { content: "Your verification code is 483716829.", code: null, status: "none", hidden: { "483716829": 1 } },
  { content: "登录验证码 483716；安全验证码 692834。", code: null, status: "ambiguous", hidden: { "483716": 1, "692834": 1 } },
  { content: "验证码 483716\n@example.test #692834", code: null, status: "ambiguous", hidden: { "483716": 1, "692834": 1 } },
  { content: "登录验证码 483716，请输入 483716。", code: "483716", status: "selected", hidden: { "483716": 2 } },
  { content: "登录验证码 483-716，重复为 ４８３７１６。", code: "483716", status: "selected", hidden: { "483-716": 1, "４８３７１６": 1 } },
  { content: "旧验证码 483716 已失效；新验证码为 692834。", code: "692834", status: "selected", hidden: { "483716": 1, "692834": 1 } },
  { content: "旧验证码 483716 已失效，请重新申请。", code: null, status: "none", hidden: { "483716": 1 } },
  { content: "@example.test #483716\n普通说明，没有认证请求。", code: null, status: "none" },
  { content: "Continue.\n@example.test#483716", code: null, status: "none" },
  { content: "Continue.\n@example.test #483716 #692834", code: null, status: "none" },
  { content: "🔐 登录验证码 ４８３７１６，请勿转发。", code: "483716", status: "selected", hidden: { "４８３７１６": 1 } },
  { content: "登录验证码 483716。\r\n保留这段说明和 2 个空格：  完成。", code: "483716", status: "selected", hidden: { "483716": 1 } },
  { content: "登录验证码：483-716-829。", code: null, status: "none", hidden: { "483-716-829": 1 } },
  { content: "", code: null, status: "none" },
];

describe("SMS one-time codes: the analysis", () => {
  it("copies one code only when the wording next to it says it signs someone in, and hides what it ties to that wording", () => {
    for (const c of CASES) {
      const analysis = analyzeVerificationCodes(c.content);
      assert.equal(analysis.code, c.code, c.content);
      assert.equal(extractVerificationCode(c.content), c.code, c.content);
      assert.equal(analysis.status, c.status, c.content);
      const text = marked(c.content);
      const hidden = Object.entries(c.hidden ?? {});
      for (const [written, count] of hidden) assert.equal(text.split(`[${written}]`).length - 1, count, `${c.content}: ${written}`);
      assert.equal(analysis.spans.length, hidden.reduce((sum, [, count]) => sum + count, 0), `${c.content}: ${text}`);
      for (const kept of c.kept ?? []) assert.ok(text.includes(kept) && !text.includes(`[${kept}`), `${c.content}: ${kept} stays readable`);
      assert.equal(containsVerificationCode(c.content), hidden.length > 0, c.content);
    }
  });

  it("gives ranges in UTF-16 units of the text as stored, and never changes the text it reads", () => {
    const content = "🔐 登录验证码 ４８３７１６，请勿转发。\r\n  完成。";
    const [span] = analyzeVerificationCodes(content).spans;
    assert.deepEqual(span, [content.indexOf("４"), content.indexOf("４") + 6]);
    assert.equal(marked(content), "🔐 登录验证码 [４８３７１６]，请勿转发。\r\n  完成。", "line breaks, spaces and the emoji stay as they are");
    assert.deepEqual(analyzeVerificationCodes(content), analyzeVerificationCodes(`${content}`), "the same text gives the same result");
  });

  it("takes the bound line only as the text's real last line, in its exact form", () => {
    assert.equal(extractVerificationCode("Sign in.\n@example.test #483716\n\n"), "483716", "blank lines after it do not count");
    assert.equal(extractVerificationCode("Sign in.\n@example.test #483716 %example.test"), "483716", "with the page that asks");
    assert.equal(extractVerificationCode("Sign in.\n@example.test #4837-16"), "483716");
    assert.equal(extractVerificationCode("Sign in.\n@example.test  #483716"), null, "two spaces");
    assert.equal(extractVerificationCode("Sign in.\nVisit @example.test #483716"), null, "not at the start of the line");
    assert.equal(extractVerificationCode("@example.test #483716 %"), null);
  });

  it("lets nearby wording decide, not which number comes first, last or has six digits", () => {
    assert.equal(extractVerificationCode("【示例银行】您尾号1234的卡正在付款，验证码 567890。"), "567890");
    assert.equal(extractVerificationCode("您尾号1234的卡验证码为567890"), "567890", "the card's last digits are not a code");
    assert.equal(extractVerificationCode("Your card ending in 1234: verification code 5678"), "5678");
    assert.equal(extractVerificationCode("Verification code: 4821, order 556677"), "4821");
    assert.equal(extractVerificationCode("483716 是您的验证码，订单 839172"), "483716");
    assert.equal(extractVerificationCode("Use 482913 as your code to log in"), "482913", "a code the clause names, though not right next to it");
    assert.equal(extractVerificationCode("Security code for terminal 5521 at desk 7710"), null, "two numbers in one clause, with nothing to tell them apart");
    assert.equal(marked("Security code for terminal 5521 at desk 7710"), "Security code for terminal [5521] at desk [7710]");
    assert.equal(extractVerificationCode("Your new code is 692834. Your old code 483716 has expired."), "692834");
    assert.equal(extractVerificationCode("验证码 483716，5分钟后失效"), "483716", "'will expire' is not 'expired'");
  });

  it("hides a long token tied to sign-in wording whole, and never copies part of one", () => {
    for (const content of ["Your verification code is 4837168290.", "验证码 483 716 829", "Your security code: 1234 5678"]) {
      assert.equal(extractVerificationCode(content), null, content);
      const hidden = hideVerificationCode({ content, verificationCode: null });
      assert.ok(hidden.codeHidden && !/[0-9]{3}/.test(hidden.content), content);
    }
    assert.equal(extractVerificationCode("Your verification code is ab12cd34ef56gh."), null);
    assert.equal(marked("Your verification code is ab12cd34ef56gh."), "Your verification code is [ab12cd34ef56gh].");
    assert.equal(marked("Your code is ab12cd"), "Your code is [ab12cd]", "lower case after a bare 'code' is hidden but not copied");
    assert.equal(extractVerificationCode("Your code is ab12cd"), null);
  });

  it("reads only the first 2048 UTF-16 units: a longer text is incomplete, with nothing to copy and all of it to hide", () => {
    const generated: Array<[string, string]> = [
      ["code beyond the window", `${"x".repeat(2050)} verification code 483716`],
      ["token across the window's edge", `Your verification code is ${" ".repeat(2018)}483716829`],
      ["hostile white space", `verification code ${" ".repeat(200_000)}x`],
    ];
    for (const [name, content] of generated) {
      const started = performance.now();
      const analysis = analyzeVerificationCodes(content);
      assert.ok(performance.now() - started < 500, name);
      assert.deepEqual(analysis, { status: "incomplete", code: null, spans: [[0, content.length]] }, name);
      assert.equal(hideVerificationCode({ content, verificationCode: null }).content, HIDDEN_CODE, name);
    }
    const edge = `${" ".repeat(2048 - 25)}verification code 483716`;
    assert.equal(edge.length, 2047);
    assert.equal(extractVerificationCode(edge), "483716", "inside the window");
    assert.equal(extractVerificationCode(`${edge} `), "483716", "2048 units: still inside");
    assert.equal(analyzeVerificationCodes(`${edge}  `).status, "incomplete");
  });

  it("stops at 64 tokens tied to sign-in wording rather than drop the rest and pick one", () => {
    const lines = (count: number): string => Array.from({ length: count }, (_, n) => `登录验证码 ${410_000 + n}。\n`).join("");
    assert.equal(analyzeVerificationCodes(lines(64)).status, "ambiguous");
    assert.equal(analyzeVerificationCodes(lines(64)).spans.length, 64);
    const over = lines(65);
    assert.deepEqual(analyzeVerificationCodes(over), { status: "incomplete", code: null, spans: [[0, over.length]] });
  });

  it("keeps hostile text cheap inside the window", () => {
    for (const content of [`code ${"1-".repeat(1_000)}`, `验证码 ${"4 ".repeat(1_000)}`, `code ${"A1".repeat(1_000)}`, `${"verification code ".repeat(110)}`, `${"@a.".repeat(680)}`, `${"20 nov ".repeat(290)}code`, `code is ${"１２３ ".repeat(500)}`]) {
      const started = performance.now();
      analyzeVerificationCodes(content);
      assert.ok(performance.now() - started < 500, content.slice(0, 16));
    }
  });
});

describe("SMS one-time codes: hiding", () => {
  it("hides every code the analysis finds, the old one and both of two included, and the code it was given", () => {
    const hide = (content: string, verificationCode: string | null = extractVerificationCode(content)) => hideVerificationCode({ content, verificationCode });
    assert.equal(hide("旧验证码 483716 已失效；新验证码为 692834。").content, `旧验证码 ${HIDDEN_CODE} 已失效；新验证码为 ${HIDDEN_CODE}。`);
    assert.equal(hide("登录验证码 483716；安全验证码 692834。").content, `登录验证码 ${HIDDEN_CODE}；安全验证码 ${HIDDEN_CODE}。`);
    assert.equal(hide("登录验证码 483-716，重复为 ４８３７１６。").content, `登录验证码 ${HIDDEN_CODE}，重复为 ${HIDDEN_CODE}。`);
    assert.equal(hide("Your WhatsApp code: 123-456. Or tap example.test/v/123456").content, `Your WhatsApp code: ${HIDDEN_CODE}. Or tap example.test/v/${HIDDEN_CODE}`, "the code in a link too");
    const plain = { content: "Meet at 18:30, room 4521", verificationCode: null };
    assert.equal(hideVerificationCode(plain), plain, "nothing to hide: the same object back");
    assert.deepEqual(hide("Ping 4821", "4821"), { content: `Ping ${HIDDEN_CODE}`, verificationCode: null, codeHidden: true }, "a code read before is hidden wherever it is written");
  });

  it("replaces a text it cannot finish in one call", () => {
    const content = `${"x".repeat(3_000)} code 4821`;
    const calls: string[] = [];
    assert.equal(replaceVerificationCodes(content, null, (written) => (calls.push(written), "•")), "•");
    assert.deepEqual(calls, [content]);
  });
});
