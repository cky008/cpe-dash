import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { en } from "../web/src/i18n/en.ts";
import { zhCN } from "../web/src/i18n/zh-CN.ts";

type Key = keyof typeof zhCN;

/** The texts that show when something went wrong, each with what to do next (zh, en). */
const NEXT_STEP: ReadonlyArray<[Key, RegExp, RegExp]> = [
  ["sms.disabled_body", /SMS_ENABLED 设为 true.*重启/, /Set SMS_ENABLED=true.*restart/],
  ["err.sms_disabled", /SMS_ENABLED 设为 true.*重启/, /Set SMS_ENABLED=true.*restart/],
  ["err.network", /确认 cpe-dash 正在运行.*重试/, /Check that cpe-dash is running.*try again/],
  ["err.not_found", /版本不一致.*刷新页面/, /different versions.*reload the page/],
];

describe("web i18n: error texts", () => {
  it("says what to do next when something went wrong", () => {
    for (const [key, zh, english] of NEXT_STEP) {
      assert.match(zhCN[key], zh, key);
      assert.match(en[key as keyof typeof en], english, key);
    }
  });

  it("keeps status codes and the console's internals out of what it shows", () => {
    for (const key of [...NEXT_STEP.map(([key]) => key), "chart.waiting_live", "err.yielded", "toast.agent_test_still_on"] as Key[]) {
      const text = `${zhCN[key]} ${en[key as keyof typeof en]}`;
      assert.doesNotMatch(text, /\(\d{3}\)|（\d{3}）|接口|快照|轮询|会话|帧|Endpoint|snapshot|polling|session|frames|politely/i, key);
    }
    assert.equal(en["toast.agent_test_still_on"], "FengSui · Settings from the AI agent test are still on");
  });
});
