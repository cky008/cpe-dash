---
title: 告警与通知
seoTitle: 断网与信号告警：Telegram 和 Webhook 通知
description: 断网、信号变差、新短信时通知你：Telegram 机器人、Webhook 和告警规则。
section: 使用烽燧
order: 10
---

烽燧会在出问题时提醒你，并把新短信推送出去。通知可以发往 Telegram 机器人，或你自己的 Webhook 地址。

## 告警

告警出现在控制台的告警铃里，也可以推送。默认只推送 `warning` 及以上级别，可以在「设置 → 常规」的「告警」里改（`.env` 的 `ALERT_NOTIFY_MIN_SEVERITY`），信号告警的阈值也在那里。

| 告警 | 什么时候出现 |
| :--- | :--- |
| `CPE_UNREACHABLE` | 连不上路由器 |
| `WAN_DOWN` | 路由器的移动网络断开 |
| `SIGNAL_DEGRADED` | RSRP 低于 `ALERT_RSRP_THRESHOLD_DBM` 或 SINR 低于 `ALERT_SINR_THRESHOLD_DB`，持续 5 分钟 |
| `CA_DROPPED` | 载波聚合少了载波 |
| `REBOOT_DETECTED` | 路由器重启过 |
| `SMS_STORAGE_HIGH` / `SMS_STORAGE_FULL` | 路由器的短信存储快满或已满 |
| `DATA_THRESHOLD` | 本月流量超过你设的阈值 |
| `LOCK_ROLLED_BACK` 等 | 自愈解锁或重拨了（见[锁频与锁小区](locking.md)） |
| `SETTING_ROLLED_BACK` | 改了网络制式、手动选网、SIM 卡槽或接入点之后断网 3 分钟，烽燧已把这一项改回原来的值（见[蜂窝设置](router-switches.md#蜂窝设置)） |
| `SETTING_ROLLBACK_FAILED` | 上面这次改回没有成功，需要你自己到控制抽屉或路由器的管理页改回去 |
| `SETTING_NOT_ROLLED_BACK` | 改完之后断网 3 分钟，但原来的值当时没读到，烽燧什么都没改 |
| `ROLLBACK_WATCH_ENDED` | 烽燧还在看守之前那台路由器上的一次锁定或设置改动，连接就换成了另一台。这项改动不会再自动改回：它要是让之前那台断了网，请在那台路由器上改回 |
| `FIRMWARE_UNVERIFIED` / `MODEL_UNVERIFIED` | 路由器固件更新了，或者不是已验证的型号 |
| `AGENT_TEST_STILL_ON` | AI 智能体测试打开的设置还开着：测完 3 小时后提醒，之后每天一次，直到写入全部通过、你看过提醒或测试结束；控制台开在后台标签页、并且在告警面板里开启了「浏览器提醒」时也弹系统通知（见[用 AI 智能体测试](other-routers.md#ai)） |
| `STORAGE_WRITE_FAILED` | 数据保存失败（硬盘满、只读或权限不对） |

故障恢复时会再发一条恢复消息（如 `WAN_UP`）。短暂的波动不会立刻告警：每类告警都有持续时间要求和恢复缓冲。

## 设置 Telegram 机器人

1. 在 Telegram 里找 `@BotFather`，创建一个机器人，复制它给的令牌。
2. 把令牌写进 `.env` 的 `TELEGRAM_BOT_TOKEN`，重启容器。日志里出现 `telegram=on` 就成功了。
3. 在控制台「设置 → Telegram」点「生成绑定码」（10 分钟内有效），然后私聊你的机器人，发送 `/auth 绑定码`。

绑定后，新短信和告警会推送给你。

> [!NOTE]
> 推送的内容会经过 Telegram 的服务器。不想让短信内容离开家里，就不要配置 Telegram。

### 在群组里接收

如果你想在一个群里集中接收（比如只有你和机器人的群），在「设置 → Telegram」生成**群组绑定码**，以你本人的身份（不要匿名）在群里发送控制台给出的那条命令。群里所有成员都能看到推送，但只有发送绑定命令的人能在群里操作。（写在 `TELEGRAM_CHAT_IDS` 里的群，只有以 `群ID:用户ID` 列出的人能操作；没列人的群只收推送。）在某个话题里发送，推送就进那个话题；话题被删除后自动改发到通用话题。

### 在 Telegram 里操作

| 命令 / 操作 | 作用 |
| :--- | :--- |
| 回复短信卡片 | 给该号码写回信：回复会先显示在确认卡片上，点「发送」才发出，和 `/send` 一样 |
| 卡片上的按钮 | 标为已读、查看会话、删除（会再确认一次，确认按钮两分钟后失效、只能点一次；删掉的短信进控制台的[「最近删除」](sms.md#trash)） |
| `/new` | 一步步发一条新短信（最后一步给出带「发送」按钮的确认卡片，按钮两分钟后失效、只能点一次） |
| `/send 号码 内容` | 快速发送（同样要点确认，按钮同样两分钟后失效） |
| `/inbox`、`/unread`、`/chat 号码` | 会话列表、未读和某个会话 |
| `/contacts`、`/contact 号码 名字` | 查找和添加联系人；发送 `.vcf` 文件可批量导入 |
| `/status`、`/alerts`、`/sync` | 路由器状态、最近告警、立即同步短信 |
| `/mute 30m`、`/mute off` | 暂停或恢复告警推送 |
| `/netmode` | 显示现在的网络制式，从这台路由器支持的制式里选一个新的 |
| `/airplane` | 显示飞行模式开没开，打开或关闭它 |
| `/ussd *100#` | 向运营商发一个 USSD 代码（比如查余额），显示运营商的回复；运营商在等你回复时，直接回复那条消息 |

`/netmode`、`/airplane`、`/ussd` 都会改动路由器，所以都要先点卡片上的「确认」（或「发送」）才会发出去，每次只发一次。卡片两分钟后失效，按钮也只能点一次。这台路由器做不了的，或者你在「设置 → 设备」里关掉的，机器人会直接告诉你，不会给出确认卡片。

- 改网络制式时路由器会重新搜网，可能断网一小会儿；3 分钟后网络还没恢复，烽燧会改回原来的制式。
- 打开飞行模式后，烽燧不会自动关掉它。如果运行烽燧的机器也经这台路由器上网，Telegram 会跟着断开，那时只能在局域网里打开烽燧控制台关掉。
- USSD 代码和运营商的回复只出现在你和机器人的聊天里，烽燧不把它们写进日志、审计记录或设备报告。有的代码会扣费或改套餐，发之前看清楚。

### 管理绑定的聊天

「设置 → Telegram」列出每个能收到推送的聊天：私聊还是群组、怎么绑定的、何时绑定的。不认识的聊天可以单独解绑。撤销某个令牌时，用它绑定的聊天也会一起解绑。

断网期间发不出去的 Telegram 通知会暂存（最多 50 条、24 小时），恢复后按顺序补发；其间解绑的聊天不会收到。

## Webhook

设置 `WEBHOOK_URL` 后，新短信（`sms.received`）和告警（`alert`）会以 JSON `POST` 到这个地址，可以接到 Home Assistant、n8n 等工具里。局域网以外的地址必须用 `https`。

设置 `WEBHOOK_SECRET` 后，每个请求带签名，接收端这样校验：

```ts
import crypto from "node:crypto";
const expected = "sha256=" + crypto.createHmac("sha256", secret).update(`${req.headers["x-fengsui-timestamp"]}.${rawBody}`).digest("hex");
// 用常量时间比较 expected 和 req.headers["x-fengsui-signature"]，并拒绝时间戳偏差过大的请求
```

密钥请用 32 字节以上的随机值（`openssl rand -hex 32`）。请求里有短信正文和验证码，所以 `WEBHOOK_URL` 指向局域网以外却没有设置密钥，或者密钥太短时，烽燧启动时会在日志里提醒。每个事件还有一个编号：请求体里的 `deliveryId` 和请求头 `X-FengSui-Delivery`，唯一的一次重试也是同一个编号；接收端记下见过的编号，就能丢掉重复的投递。
