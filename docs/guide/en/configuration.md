---
title: Configuration reference
description: Meanings and defaults for every setting in .env. Most users only need to set the encryption key and time zone.
section: Manage
order: 15
---

FengSui reads `.env` (`/app/.env` inside the container) and environment variables at startup. For a complete template, see [`.env.example`](../../../.env.example) in the repository.

Most users only need to set three items: `DATA_ENCRYPTION_KEY`, `TZ`, and `PUID` / `PGID` when using Docker. Router connections, console passwords, and tokens are managed directly in the web console and stored encrypted in `data/settings.json`.

The AI agent, self-healing, alert and some SMS settings can also be changed in the console under FengSui settings, where they apply at once without recreating the container. A setting you never changed in the console follows `.env`; one you changed there wins, and "Follow .env" hands it back. Each section below says which settings work this way and on which tab.

After editing `.env`, apply it with `docker compose up -d --force-recreate` (why: [Docker Compose file](docker-compose.md#apply)). That page also explains each entry of `docker-compose.yml` itself.

## Basics

| Setting | Default | Description |
| :--- | :--- | :--- |
| `DATA_ENCRYPTION_KEY` | None (required) | Master key that encrypts all files in `data/`. Generate one with `openssl rand -hex 32` and back it up separately; if you lose it, your data cannot be recovered. A key shorter than 32 characters draws a notice at start. To change it, use `rekey` (see [Backup and restore](backup.md)) |
| `TZ` | `UTC` | Time zone, such as `Asia/Shanghai`. Sent SMS messages are timestamped using this time zone, so match the router's physical location |
| `DEFAULT_LOCALE` | `zh-CN` | Default language for the interface and notifications (`zh-CN` or `en`) |
| `PUID` / `PGID` | `1000` / `1000` | For Docker Compose only: user under which the container runs. Set to the owner of `data/` and `.env` |
| `FENGSUI_IMAGE_TAG` | `latest` | For Docker Compose only: the image version to run. `latest` is the newest release; a version such as `1.9.6` stays on that version; `1` stays on 1.x ([upgrade and roll back](install.md#upgrade)) |

## Router

These settings are imported only on the **first startup**. After that, values in the console under "FengSui settings → Router" take precedence, so you can leave them blank here.

| Setting | Default | Description |
| :--- | :--- | :--- |
| `CPE_URL` | `http://192.168.8.1` | Router management URL. Only accepts local network addresses |
| `CPE_USERNAME` | `admin` | Administrator username |
| `CPE_PASSWORD` | Empty | Administrator password. If it begins or ends with a space or contains ` #`, put it in single quotes (`CPE_PASSWORD='…'`): without quotes, spaces at either end are removed and everything after ` #` is read as a comment. A password entered in the console is kept exactly as typed |
| `CPE_REQUIRE_ECC_SIGNATURE` | `true` | Once the router has signed the encryption key it hands over at login, FengSui requires that signature from then on: a login whose key is unsigned (the answer may have been altered on the way) is ended and logged out, and the key is not used. Routers that never signed are not affected. Set to `false` if a firmware update really made the router stop signing |
| `CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM` | `false` | Set to `true` temporarily when switching to a router at the same address that only supports a weaker login: a legacy login after SCRAM on Huawei, or a weaker method than the one remembered on another brand. Switch back to `false` after testing and saving the new router. The recommended approach is to redeploy with a new, empty `data/` directory |
| `CPE_ALLOW_PLAINTEXT_LOGIN` | `false` | Some login pages ask for the password Base64-encoded (older ZTE pages, Huawei routers with `password_type` 0 or 3), which hands over the password itself to anyone on the network in between. FengSui refuses such a login by default and says why; set to `true` only for such a router, on a network you trust. Independently of this, FengSui remembers the strongest way each router has logged in and sends no password when it later asks for a weaker one |
| `RESPECT_BROWSER_SESSION` | `true` | Automatically step aside when someone logs in to the router's own web page. Strongly recommended to keep enabled |
| `REQUEST_TIMEOUT_MS` | `15000` | Timeout for a single request to the router (in milliseconds) |
| `POLL_INTERVAL_MS` | `5000` | Interval for reading signal and data rate metrics. While the router cannot be reached (rebooting, unplugged), the reads back off to one every 30 seconds and return to this interval as soon as it answers |
| `NEIGHBOR_SCAN_INTERVAL_MS` | `60000` | Interval for scanning nearby cells |

## Web, login, and tokens

| Setting | Default | Description |
| :--- | :--- | :--- |
| `WEB_ENABLED` | `true` | Whether to start the web console, API, and MCP. When set to `false`, FengSui only polls metrics, syncs SMS, and sends notifications |
| `WEB_HOST` / `WEB_PORT` | `0.0.0.0` / `18384` | Listen address and port. Under Docker, `WEB_PORT` determines the host port |
| `BIND_ADDR` | Empty | Docker Compose only: the host address the console is opened on, such as the NAS's LAN or Tailscale IP. Empty opens it on every interface of the host (see [Open the console on one address only](docker-compose.md#bind-addr)) |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | Empty | A PEM certificate and its key: the console is served over HTTPS on `WEB_PORT`, and plain HTTP on that port answers only the machine itself. Set both or neither (see [Serve the console over HTTPS](security.md#https)) |
| `ALLOWED_HOSTS` | Empty | Additional permitted hostnames, such as `cpe.example.com`. Local network IPs, `localhost`, `*.local`, `*.lan`, `*.internal`, and `*.ts.net` are always allowed |
| `TRUSTED_PROXIES` | `127.0.0.1,::1` | Reverse proxy IP addresses or subnets. FengSui trusts `X-Forwarded-For` and `X-Forwarded-Proto` only for requests from these addresses (see [Security and privacy](security.md#access-behind-a-reverse-proxy)) |
| `SESSION_TTL_MS` | `86400000` | Console login session duration (24 hours) |
| `SESSION_IDLE_MS` | `7200000` | A console login unused this long signs out (2 hours). An open console in view checks its login every few seconds, so it stays signed in |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX_AUTH_FAILURES` | `60000` / `8` | Login failure rate limiting: maximum of 8 failed attempts per minute |
| `API_TOKEN` | Empty | Imported on the first startup only: becomes the console login password and a token with every permission. On a new install that token expires after 7 days; you can [renew it or make it permanent](security.md#token-expiry) in the console. The password does not expire. Managed in the console afterward, so you can leave it blank |
| `API_TOKEN_READONLY` | Empty | Imported on the first startup only as a token that can read the data and SMS and change nothing. Generate new tokens under "FengSui settings → Tokens & AI" |
| `STATIC_DIR` | Build output | Directory for console static files. Typically left unchanged |
| `SSE_HEARTBEAT_MS` / `SSE_MAX_CLIENTS` | `15000` / `32` | Heartbeat interval and maximum client connections for the real-time event stream |
| `METRICS_ENABLED` | `false` | Enables `GET /metrics` (Prometheus format, requires any token). The toggle under "FengSui settings → Security" in the console takes precedence |

## AI agents (MCP)

What an agent may do is set by its token's [permissions](agents.md#permissions), not here. `MCP_SMS_SEND_POLICY` and `MCP_SMS_SEND_LIMIT_PER_HOUR` can also be changed in the console under FengSui settings → Tokens & AI, and `MCP_ALLOW_EXPERIMENTAL` under FengSui settings → Device.

| Setting | Default | Description |
| :--- | :--- | :--- |
| `MCP_HTTP_ENABLED` | `true` | Whether to expose `POST /mcp` |
| `MCP_ALLOW_EXPERIMENTAL` | `false` | Whether AI agents may test this router. They may look, read-only, for the endpoints FengSui does not use yet; where the router has experimental writes (on by default on every model), they may also turn one off or back on, which also requires a token with the router permission. See [AI agents](agents.md#testing) |
| `MCP_SMS_SEND_POLICY` | `known` | `known`: only allows sending to saved contacts or numbers you have messaged before; `any`: no restrictions. Also applies to `POST /api/sms/send` with an API token |
| `MCP_SMS_SEND_LIMIT_PER_HOUR` | `10` | Maximum messages an agent can send per hour (`0` disables sending); MCP and API tokens share one budget, each recipient counts once |
| `MCP_USSD_CODES` | (empty) | The only USSD codes a token or an agent may start a session with, comma-separated (`*100#,*101#`). Empty: any code but supplementary-service codes, those starting with `**`, `*#`, `##` or `#` (call forwarding and the like). Either way a code or answer with seven digits or more in a row, such as a phone number, is refused. The console and Telegram are not limited |
| `MCP_USSD_LIMIT_PER_HOUR` | `5` | USSD codes and answers a token or an agent may send per hour (`0` stops them) |
| `MCP_ALLOW_MUTATIONS`, `MCP_ALLOW_ACCESS_CONTROL`, `MCP_SMS_ACCESS` | `false`, `false`, `read` | No longer do anything: what a token may do through MCP is now its own [permissions](agents.md#permissions). When you upgrade from 1.12.0 or earlier, FengSui reads their old values once, to tell you which tokens can do more through MCP than before, and never again. An older version still goes by them if you return to it, so you can leave them in `.env`; a new install does not need them |
| `MCP_DAEMON_URL` | Derived automatically | `/mcp` URL forwarded by the stdio bridge. Any address over `https://`; plain `http://` only accepts LAN, private and Tailscale addresses |
| `REDACT_SENSITIVE_IN_API` | `true` | Whether device identifiers (IMEI, IMSI, phone numbers, MAC addresses, WAN addresses, cell identifiers, device names and so on) are masked for the token imported from `.env` and for tokens made before an upgrade. It is used once, at the import or the first start after the upgrade; after that each token has its own switch under FengSui settings → Tokens & AI. Tokens created in the console are masked by default, whatever this says. The web console is unaffected |

## SMS

`SMS_AUTO_MARK_READ`, `SMS_TRASH_RETENTION_DAYS` and `DEFAULT_COUNTRY_CODE` can also be changed in the console under FengSui settings → General. [SMS forwarding](./sms.md) starts off. Only the console lets you choose recipients and turn it on.

| Setting | Default | Description |
| :--- | :--- | :--- |
| `SMS_ENABLED` | `true` | Whether to enable SMS |
| `DEFAULT_COUNTRY_CODE` | Empty (derived from SIM card) | Country calling code to prepend to local numbers without a leading `+`, such as `+86`. When left blank, FengSui infers the country from the router's SIM card. If it cannot infer the country, you must enter the full number or select a country |
| `SMS_AUTO_MARK_READ` | `false` | Mark new messages as read after sync (on the router too, where the router keeps the read state), independently of forwarding and notifications |
| `SMS_TRASH_RETENTION_DAYS` | `30` | How many days a deleted message stays in the SMS centre's Recently deleted (`0` to `365`), where it can be restored, before it is deleted for good. `0` deletes for good at once. See [SMS](sms.md#trash) |
| `SMS_SEED_EXISTING_ON_START` | `true` | On initial sync, treat existing messages on the router as history and do not push them |
| `SMS_FULL_SYNC_INTERVAL_MS` | `1800000` | Interval for full synchronization checks (30 minutes) |
| `SMS_SEND_STATUS_TIMEOUT_MS` | `45000` | Maximum time to wait for the router to report the send result after sending |
| `SMS_FILE` / `CONTACTS_FILE` | Under `data/` | Encrypted SMS mirror and contact list files |

## Notifications and alerts

`ALERTS_ENABLED`, `ALERT_NOTIFY_MIN_SEVERITY` and the two thresholds can also be changed in the console under FengSui settings → General.

| Setting | Default | Description |
| :--- | :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | Empty | Telegram bot token (created with `@BotFather`) |
| `TELEGRAM_CHAT_IDS` | Empty | Pre-authorized chat IDs (comma-separated). You typically pair chats using pairing codes, so you can leave this blank. A group (a negative ID) listed on its own only receives notifications. To let people act in it (read SMS and verification codes, send SMS, run commands), list it once per person as `chatId:userId`, e.g. `-1001234:42,-1001234:43`; nobody else in the group gets an answer. Pairing the group with a group pairing code lets only you act in it |
| `TELEGRAM_API_BASE` | `https://api.telegram.org` | Custom Bot API address if self-hosting |
| `TELEGRAM_STATE_FILE` | `data/telegram.json` | Encrypted Telegram state file |
| `WEBHOOK_URL` / `WEBHOOK_SECRET` | Empty | Endpoint URL for pushing new SMS messages and alerts, and signature secret |
| `ALERTS_ENABLED` | `true` | Whether to enable alerts |
| `ALERT_NOTIFY_MIN_SEVERITY` | `warning` | Minimum severity level to push: `info`, `warning`, or `critical` |
| `ALERT_RSRP_THRESHOLD_DBM` / `ALERT_SINR_THRESHOLD_DB` | `-110` / `0` | Thresholds for degraded signal alerts |
| `ALERT_BATTERY_LOW_PERCENT` | `20` | Alert when a mobile router that is not charging drops to this charge (or below); `0` turns it off. A router without a battery never raises it |

## Self-healing (disabled by default)

Both can also be changed in the console under FengSui settings → General, where they apply at once.

| Setting | Default | Description |
| :--- | :--- | :--- |
| `LOCK_ROLLBACK_AFTER_MIN` | `0` (disabled) | Ordinary rollback window (`3` to `1440` minutes). [Experimental locks](locking.md#lock-check) use the longer of this window and 3 minutes. If an outage is still confirmed, FengSui attempts recovery. For a cell lock alone it tries to release only that cell lock |
| `WAN_AUTO_RECONNECT_AFTER_MIN` | `0` (disabled) | Number of minutes WAN remains disconnected before automatically reconnecting (`1` to `1440`). Maximum of 4 times in 24 hours; never reboots the router |
| `LOCK_WAN_CHECK` | `true` | During a band or cell lock watch, check via HTTPS HEAD from the host if WAN status is missing or down. See [connectivity checks](locking.md#lock-check). Turn off on a host with another route, a VPN or no permission for outbound checks |
| `WAN_PROBE_URL` | Empty (disabled) | An `http(s)` address FengSui sends one `HEAD` request to every minute. When it fails 3 times in a row, ordinary self-healing treats the WAN as down even though the router reports itself connected (a stuck mobile connection, an operator outage). Empty turns off this continuous check. The lock check has its own switch. Only useful when the machine running FengSui reaches the internet through this router; for example `https://connectivitycheck.gstatic.com/generate_204` |

See [Band and cell locking](locking.md#rollback).

## Data and storage

| Setting | Default | Description |
| :--- | :--- | :--- |
| `STATE_FILE` | `./data/state.json` | Encrypted runtime state (cache, alerts); history uses `timeseries.json` and its encrypted parts alongside it. Inside the container, this is `/app/data/state.json` |
| `HISTORY_RETENTION_HOURS` | `168` | Initial retention of minute samples (7 days) on first start or upgrade, counted up to 8760 hours. Once saved, the encrypted history policy takes precedence |
| `STATE_FLUSH_INTERVAL_MS` | `600000` | How often state and the history series are flushed to disk (10 minutes; always flushed on shutdown). If your NAS has disk hibernation enabled and no other writes occur, you can increase this to several hours to avoid waking disks repeatedly |

### History settings

Open **FengSui settings → History** and select a preset or edit each duration. The disk estimate updates as you type. On first start or upgrade, `HISTORY_RETENTION_HOURS` seeds the minute tier. Once FengSui saves history, changing the environment variable no longer overrides that choice.

| Records | Compact | Standard | Detailed | Range |
| :--- | :--- | :--- | :--- | :--- |
| Every 5 seconds | 3 hours | 3 hours | 24 hours | 3–168 hours |
| Every minute | 24 hours | 168 hours | 720 hours | 1–8760 hours |
| Every hour | 1 month | 13 months | 36 months | 1–36 months |
| Daily | 1 year | 5 years | 10 years | 1–10 years |
| Device and cell details, set separately | 1 month | 13 months | 36 months | 1–36 months, limited by daily retention |

All eight categories start on. Device history includes names, MAC addresses and daily time online. Cell combinations can reveal location. SMS history tracks counts only. Turning off a category stops new records. Presets leave those switches alone. To erase existing records, turn off the category and tick its extra box. Shorter windows and erasure both show affected counts and require separate confirmation. Existing backups, messages, current readings and audit entries stay intact. Extending retention cannot bring back deleted data or detail already rolled up.

Keep the standard 13 months to see individual hours through the end of the year. Compact drops earlier hours, device and cell records. Hourly and daily summaries use the daemon’s local time zone and cover observed periods only. Missing readings, paused polling and counter resets may leave gaps.

Slow polls allow for delays. For example, with 15-minute polling, readings up to 16 minutes apart can still contribute to usage, rates and time online. Gaps longer than 61 minutes always stay blank, so several hours of usage cannot appear in one hour.

Each generation is capped at 192 MiB on disk and 448 MiB of decompressed parts. Allow extra space for new parts during a save and for backups. The demo limits are 16 and 12 MiB, with up to 3 hours of five-second readings, 48 hours of minutes, a month of hours and device and cell details, and one year of daily totals.

Only the last day of five-second readings and the last 7 days of minute readings are held in memory. Older ones stay on disk and are read when you look at that period, so keeping these two for longer takes more disk, not more memory. Hourly and daily totals and the device and cell details always stay in memory, and more devices take more. Measured with a full history and 16 devices, **Detailed** takes about 120 MiB of memory and 14 MiB of disk. With the five-second and minute periods at their limits as well (168 and 8760 hours, a week and a year), memory stays at about 120 MiB and disk use is about 55–72 MiB. A whole year of minute readings takes a second or two to show. With a full history, shortening a period or clearing a category rewrites many small files, which can take around a minute on a slow disk.

If an old file is damaged or missing, looking at that period shows an error. It is never shown as "no data", nothing is deleted or overwritten, and other periods still work. If a file is already missing or cut short when FengSui starts, it stops with an error and leaves the files as they are. Check the files with `cpe-dash doctor` and restore a backup.

### Data analysis and year in review

Open **Data analysis** below **Carrier aggregation**. Each year appears once. January starts on the previous year. From February through December the default is the current year. Choose a year to switch. This year covers January 1 through the time you open or refresh the view. Past years cover January 1 through December 31. Gaps show where records are missing or have expired.

The dialog follows your console theme. Select a monthly bar for downloads and uploads. In Usage, choose a date to see its hours or a month to see its busiest day. Signal, connectivity, devices, cells and activity also have detailed views.

Days from before the upgrade that kept only a curve are outlined on the calendar. They show speed, signal and temperature, but no usage, time online or events. FengSui does not work out usage from speeds. **Open the history chart** shows that part of the curve. v1.11.7 kept only 7 days of curves by default, and anything older cannot be recovered. An old record that spans the moment of the upgrade and cannot be split still appears on its day, with a note that it overlaps the statistics. It is left out of the totals, so nothing is counted twice. Copies saved earlier stay exactly as saved.

**Year in review** opens this year in December and last year in January. Find the link in the header on wide screens. On smaller screens, look on the right of the **Data analysis** card. A reminder appears once per edition on the dashboard in this browser. You can dismiss it and still use the link until the end of January.

You can open the annual cards for any listed year from **Data analysis** all year round. For example, in January 2027 the link defaults to **Year in review · 2026 ↗**. Use your browser’s Back button to return to the same selection.

If a design for that year is available, FengSui uses it. Otherwise it picks a previous design at random and remembers that choice for the year in this browser. Dates and statistics always come from the selected report. Scroll vertically through the 2026 landscape cards. The final card opens detailed analysis in the same style.

To keep the details after history expires, select the year, choose **Save a copy** and confirm. Each save creates a separate encrypted copy on this computer. Select a saved copy by its timestamp. Choose **View latest data** to return to the records still available for that year. Opening the analysis or annual cards does not save a copy.

Check the first recorded date and each section’s coverage. Usage comes from changes between comparable counters. Intervals that straddle January 1 are omitted when their bytes cannot be split. Some routers briefly report their monthly count as 0 while they start. When it is back at what it was or a little more within 60 minutes, and every reading in between was close to 0, only the difference is counted. Download and upload figures are shown only when they cover the same intervals as the total. Billing cycles and lifetime readings appear separately. A dash means no reading. A month's usage is what FengSui recorded itself. One case uses the router's own number instead: FengSui's record of the month has gaps of more than 10 minutes in all (it had not begun recording, it was not running, or it had stepped aside for someone signed in to the router), the router's count is more than 1% above what FengSui recorded, and the count can be taken for that month's. That is so when FengSui itself saw the router clear its monthly counter around the start of the month, or the router says that it last cleared on the 1st, or the connection times it reports show that its monthly counter began within 14 hours of the start of the month. The counter must also not have been cleared again on the way, with the same SIM and router. Some routers clear the counter every month but go on naming an older day. The connection times are for those. The month then shows the router's count, marked "The router's count for the month", next to what FengSui recorded itself. Where the router was last read before the month ended, the mark says "The router's count of the month up to" that day. Readings kept by v1.12.0 and earlier have none of this evidence. They are shown all the same, with the day they go up to, unless FengSui can tell that they are not that month's. Otherwise, when nothing shows that the count began on the 1st, the month shows FengSui's own sum.

The router's count is not always right. It can be too low, for example when the router lost a little in a restart or was cleared again on the way. In these cases it is too high and FengSui cannot tell:

- A month recorded by an earlier version, on a router that never clears its counter. If the counter already held 800 GB and grew by 10 GB a day to 900 GB on 24 December, December shows 900 GB. December goes back to FengSui's own sum only when FengSui reads the counter both before and after the start of the next month, and it has still not been cleared by 14:00 on the 1st. If FengSui was not running then, that waits for the start of a later month.
- The router names no clear date, its billing day is the 1st but it does not clear by itself then, someone clears the counter by hand in the last 14 hours of a month, and FengSui's record of the next month has gaps. Everything used between that clear and the end of the month is then counted in the next month. That is not a small fixed amount: if those hours used 260 GB, the month shows 260 GB too much. You will not normally meet this.
- In rare cases the connection times mislead FengSui: a clear by hand cleared the router's monthly count but not its lifetime total, and the time the router was offline afterwards happens to make up for it, with no earlier reading for FengSui to compare. The month then includes usage from the month before.
- The router's time zone is ahead of FengSui's. It clears some hours early every month, and what is used in those hours also counts in the next month.
- The router names a wrong clear date, for example because its clock is days fast. This also goes for months recorded by an earlier version. Once the upgraded FengSui has seen such an early clear, it no longer uses the earlier version's number. It cannot tell if it was not running at that clear.
- The router or SIM card was replaced while FengSui was not running, the new counter holds more, and the router does not report their numbers. An earlier version did not keep those numbers, so a swap during the time it recorded goes unnoticed even if the router reports them, unless this version had recorded before it.
- The router or SIM card was replaced within 14 hours of the start of a month, the new counter holds less than a tenth of the old one, and the router does not report their numbers. That looks like a clear, and what the new counter already held counts in this month.

A month in which the two counts are within 1% of each other, or which FengSui recorded from the 1st to its last reading without a gap, shows FengSui's own sum with no mark. The annual total adds up the months as shown, and says how many of them use the router's count. Days and hours are unchanged: they show only what FengSui recorded. The heatmap adds recorded usage by weekday and hour. Hourly history may cover fewer days than daily totals. Peaks are the highest observed rates. Averages give each valid sample equal weight, including zero, and skip missing readings. Days and hours follow the daemon’s calendar. Individual timestamps use your browser’s time zone.

Device rankings use observed time online. Cells are grouped by combination. The data analysis dialog shows device names as the home page does. Cell details and sensor names follow the privacy setting at the top of the console. In the annual report and its detail page, device names follow it too. The eye button changes visibility temporarily. Reopening the view restores the console setting. Check before sharing a screenshot. Time since setup uses the creation date of the current data directory. Moving the directory can change that date. Recorded uptime counts observed intervals in the selected year.

You can keep up to 48 copies and 32 MiB in total. Copies survive shorter retention, disabled categories and erasure of the underlying history. To remove one, select it, choose **Delete copy** and confirm. Manage copies in backups separately.

## Multi-instance and development

| Setting | Default | Description |
| :--- | :--- | :--- |
| `PEER_DISCOVERY_ENABLED` / `PEER_DISCOVERY_PORT` | `false` / `18385` | Discovers other FengSui instances across multiple machines to prevent two instances from managing the same router at once. Requires host networking. The beacon key is derived from the router password saved in FengSui settings → Router, allowing devices on the local network to guess weak passwords offline, so it is disabled by default |
| `CPE_HAR_PATH` | Empty | Used only by read-only probe scripts for development; do not commit to repository |
