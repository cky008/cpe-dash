---
title: Alerts and notifications
seoTitle: Router alerts by Telegram and webhook
description: Get notified when the internet drops, signal degrades, or a new message arrives: Telegram bots, webhooks, and alert rules.
section: Use FengSui
order: 10
---

FengSui alerts you when problems happen and pushes new SMS messages. You can send notifications to a Telegram bot or to your own webhook URL.

## Alerts

Alerts appear under the bell icon in the console and can also be pushed to you. By default, FengSui only pushes `warning` and higher severity levels; change it under FengSui settings → General → Alerts (`ALERT_NOTIFY_MIN_SEVERITY` in `.env`), where the signal alert thresholds are too.

| Alert | When it appears |
| :--- | :--- |
| `CPE_UNREACHABLE` | Cannot connect to the router |
| `WAN_DOWN` | The router's cellular network disconnects |
| `SIGNAL_DEGRADED` | RSRP stays below `ALERT_RSRP_THRESHOLD_DBM` or SINR stays below `ALERT_SINR_THRESHOLD_DB` for 5 minutes |
| `CA_DROPPED` | Carrier aggregation lost one or more component carriers |
| `REBOOT_DETECTED` | The router restarted |
| `SMS_STORAGE_HIGH` / `SMS_STORAGE_FULL` | The router's SMS storage is nearly full or full |
| `DATA_THRESHOLD` | Monthly data usage exceeds your configured cap |
| `LOCK_ROLLED_BACK` and others | Self-healing released a lock or reconnected (see [Band and cell locking](locking.md)) |
| `SETTING_ROLLED_BACK` | The internet stayed down for 3 minutes after a change of the network mode, the operator, the SIM slot or the access point, and FengSui put that setting back to what it was. It may also have only sent the earlier value back without confirming it yet; the alert says so (see [Cellular settings](router-switches.md#cellular-settings)) |
| `SETTING_ROLLBACK_FAILED` | Putting that setting back did not work: change it back yourself in Router settings or on the router's own page |
| `SETTING_NOT_ROLLED_BACK` | The internet stayed down for 3 minutes after the change, but the earlier value was not read at the time, so FengSui changed nothing |
| `ROLLBACK_WATCH_ENDED` | FengSui was connected to another router while it was still watching a lock or a setting it had changed on the earlier one. It no longer puts that change back: undo it on the earlier router if it cut that router's internet |
| `FIRMWARE_UNVERIFIED` / `MODEL_UNVERIFIED` | Router firmware was updated, or the model is unverified |
| `AGENT_TEST_STILL_ON` | What the AI agent test turned on is still on: 3 hours after the test, then once a day, until its writes all pass, you have read a reminder or you end the test; also a system notification while the console is in a background tab, once Browser notifications is turned on in the alerts panel (see [Test with an AI agent](other-routers.md#ai)) |
| `TOKEN_MCP_WIDENED` | After an upgrade from 1.12.0 or earlier, some tokens can do more through MCP: the alert names them and what is new (see [Token permissions](agents.md#permissions)) |
| `TOKEN_EXPIRY` | The token a new install imported from `.env`: when it expires (on the first start), then once a day before and once after it has expired (see [When a token expires](security.md#token-expiry)) |
| `ACCESS_SCHEDULE_PAUSED` | An access schedule needs attention. Check the current list and the schedule under [Access control](devices.md). |
| `HISTORY_CLEANUP_PENDING` | Some unused history files could not be removed. FengSui retries at the next save. See [Backup and restore](backup.md). |
| `STORAGE_WRITE_FAILED` | Saving data failed (disk full, read-only, or incorrect permissions) |

When an issue resolves, FengSui sends a recovery message (such as `WAN_UP`). Brief fluctuations do not trigger alerts immediately: every alert type has a minimum duration requirement and a recovery buffer.

## Set up a Telegram bot

1. Find `@BotFather` on Telegram, create a bot, and copy the token it gives you.
2. Add the token to `TELEGRAM_BOT_TOKEN` in `.env`, then restart the container. When `telegram=on` appears in the logs, setup succeeded.
3. In the console, go to "FengSui settings → Telegram" and click "Create pairing code" (valid for 10 minutes). Then send `/auth <pairing code>` in a direct message to your bot.

After pairing, FengSui pushes new messages and alerts to you.

> [!NOTE]
> Pushed content travels through Telegram servers. If you do not want SMS content to leave your home network, do not configure Telegram.

### Receive messages in a group

If you want to receive notifications in a group (for example, a group with only you and your bot), generate a **group pairing code** under "FengSui settings → Telegram". Send the command shown in the console to the group under your own account (do not send anonymously). All group members can view notifications, but only the person who sent the pairing command can run actions in the group. (A group listed in `TELEGRAM_CHAT_IDS` lets only the users listed with it as `chatId:userId` run them, and only receives notifications when none are listed.) If you send the command inside a topic, notifications go to that topic; if the topic is deleted, notifications fall back to the general topic automatically.

### What a new SMS looks like

Each new SMS gets a notification of its own; an older notification is never changed.

- When the message has one code FengSui is sure of, the first line is the code and who sent it, such as `482913 · DemoBank`, and you can long-press the code to copy it. The message follows.
- Any other message starts with its text.
- Who sent it and when come last. A brand the text names (such as "[Some Bank]") counts only as the number's claim: it shows as "+353… · says “Some Bank”", never as the sender.
- Two buttons sit under it: Conversation opens that number's conversation, and More shows Mark as read and Delete. Delete asks once more, and the message goes to the console's [Recently deleted](sms.md#trash).

### Write an SMS in Telegram

You write an SMS on one card: the number, then the text, then a confirmation that shows the number and the whole text. It goes out only when you tap Send.

| How to start | Where it starts |
| :--- | :--- |
| `/new` | Back to the draft you had, or a new one at the number |
| `/new <number>` | At the text |
| `/new <number> <text>` | At the confirmation; the text may have several lines |
| `/send` | The same as `/new` |
| Reply to an SMS notification | Your reply goes to that number, also through the confirmation |

- In the shortcut, write the number without spaces. For a number with spaces (such as `083 000 0001`) or a contact's name, send `/new` and fill it in on the card.
- An international number with `+` goes out as written, and a short code of 3 to 6 digits (an operator's or a bank's) gets no country code. A local number gets the country code the card shows; tap Change country code to pick another.
- The confirmation has Send, Edit text, Change number, Details (encoding and segments) and Cancel. Send works for two minutes; after that the card gets a new Send button. Each button works only on the card as it is now.
- Once you tap Send it cannot be taken back, and tapping again sends nothing more. When the router gives no result, the card says "Submitted; result unconfirmed": the message may have gone out, FengSui never sends it again by itself, and Conversation lets you check. When the router says for sure the send failed, the card goes back to the confirmation with the reason, and you can tap Send again.
- A draft left alone for 15 minutes expires; `/cancel` cancels it. Another command (such as `/status`) halfway through keeps the draft, and `/new` takes you back to it.
- In a group, each person has their own draft per topic, and nobody else can tap your card. The bot answers you with a prompt: **reply to that prompt** (or to the card) with the number and the text. The bot's privacy mode can stay on.

### Other commands

| Command | Description |
| :--- | :--- |
| `/inbox`, `/unread`, `/chat <number>` | Thread list, unread messages, and a specific thread |
| `/contacts`, `/contact <number> <name>` | Search and add contacts; send a `.vcf` file to batch import |
| `/status`, `/alerts`, `/sync` | Router status, recent alerts, and sync SMS immediately |
| `/mute 30m`, `/mute off` | Pause or resume alert notifications |
| `/netmode` | Show the network mode in use and pick another one this router offers |
| `/airplane` | Show whether airplane mode is on, and turn it on or off |
| `/ussd *100#` | Send a USSD code to the operator (a balance check, say) and show its answer; when the operator awaits a reply, reply to that message |

`/netmode`, `/airplane` and `/ussd` change the router, so each is sent only after you tap Confirm (or Send) on its card, and once. A card expires after two minutes, and its button works once. When this router cannot do it, or you turned it off under "FengSui settings → Device", the bot says so instead of offering a card.

- Switching the network mode makes the router search for the network again, so the internet may drop for a moment; if it is still down 3 minutes later, FengSui switches back to the mode it had.
- FengSui never turns airplane mode off by itself. If the machine FengSui runs on reaches the internet through this router, Telegram goes too, and only the console, opened on your local network, can turn it off then.
- USSD codes and the operator's answers appear only in your chat with the bot: FengSui writes them to no log, audit record or device report. Some codes cost money or change your plan, so check before sending.

### Manage paired chats

"FengSui settings → Telegram" lists every chat that can receive notifications: direct message or group, how it was paired, and when. You can unpair unfamiliar chats individually. When you revoke a token, chats paired with that token are also unpaired.

Telegram notifications that cannot be sent during an outage are stored temporarily (up to 50 messages, 24 hours) and delivered in order after recovery. Chats unpaired during the outage will not receive them.

## Webhook

When you set `WEBHOOK_URL`, FengSui sends new messages (`sms.received`) and alerts (`alert`) as JSON `POST` requests to this URL. You can connect it to tools like Home Assistant and n8n. URLs outside your local network must use `https`.

When you set `WEBHOOK_SECRET`, each request includes a signature. Verify it on the receiving end like this:

```ts
import crypto from "node:crypto";
const expected = "sha256=" + crypto.createHmac("sha256", secret).update(`${req.headers["x-fengsui-timestamp"]}.${rawBody}`).digest("hex");
// Compare expected and req.headers["x-fengsui-signature"] in constant time, and reject requests with a large timestamp drift
```

Use a random secret of 32 bytes or more (`openssl rand -hex 32`). Requests carry SMS bodies and one-time codes, so FengSui logs a warning at start when `WEBHOOK_URL` leaves your local network without a secret, or when the secret is shorter. Each event also has an id, `deliveryId` in the body and `X-FengSui-Delivery` in the headers, the same on the one retry: a receiver that keeps the ids it has seen drops a repeated delivery.
