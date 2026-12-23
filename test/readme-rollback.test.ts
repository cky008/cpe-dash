import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";

describe("README: lock rollback", () => {
  it("says the rollback must be turned on, as .env.example ships it off", () => {
    assert.match(fs.readFileSync(".env.example", "utf8"), /^LOCK_ROLLBACK_AFTER_MIN=0$/m);
    // 3 is the shortest rollback config.ts accepts, not a default
    assert.match(fs.readFileSync("src/config.ts", "utf8"), /parseMinutesOrOff\(get\("LOCK_ROLLBACK_AFTER_MIN"\), 3,/);
    const en = fs.readFileSync("README.md", "utf8");
    const zh = fs.readFileSync("README.zh-CN.md", "utf8");
    assert.match(en, /once lock rollback is on \(FengSui settings → General → Self-healing, at least 3 minutes, off by default\)/);
    assert.match(zh, /开启锁频回滚后（烽燧设置 → 常规 → 自愈，最少 3 分钟，默认关闭）/);
    assert.match(fs.readFileSync(".env.example", "utf8"), /^LOCK_WAN_CHECK=true$/m);
    assert.match(en, /WAN status is missing or down[^\n]*HTTPS[^\n]*on by default/);
    assert.match(zh, /未报告联网状态或报告断网[^\n]*HTTPS[^\n]*默认开启/);
    assert.doesNotMatch(en, /[Rr]ollback needs the router to report (?:its )?WAN status/);
    assert.doesNotMatch(zh, /回退需要路由器报告联网状态/);
    assert.doesNotMatch(en, /down for 3 minutes is undone automatically/);
    assert.doesNotMatch(zh, /断网 3 分钟，烽燧会自动回退/);
  });
});
