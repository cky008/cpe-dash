---
title: Troubleshooting
description: What to do when the console does not open, the router cannot be reached, the router rejects the password, someone is using its admin page, or Telegram notifications do not arrive.
section: Help
order: 21
---

Start by checking two places: the **session state** in the console header, and the container logs via `docker compose logs --tail 100 cpe-dash`. Most issues are explained in these two locations.

## Cannot open the console

- **Is the container running?**: `docker compose ps` should report `healthy`. If it shows `restarting`, inspect the logs; the most frequent cause is a missing `DATA_ENCRYPTION_KEY` in `.env`.
- **Is the port correct?**: The default port is `18384`. Verify `WEB_PORT` in `.env`.
- **Domain returns HTTP 421**: Add your domain name to `ALLOWED_HOSTS`. Local network IP addresses, `*.local`, `*.lan`, and `*.ts.net` do not need to be added.
- **Data directory permissions**: If logs show `EACCES`, ensure `PUID` / `PGID` in `.env` matches the owner of `data/`.

## Cannot find the setup code

```bash
docker compose logs cpe-dash 2>&1 | grep "setup code"
```

Setup codes remain valid for an hour. Restarting the container generates a new code.

## Cannot connect to the router

Under "FengSui settings → Router", click "Test connection" to see the reason. Testing and saving each really log in to the router once with the password given, using up an attempt; when the router reports two or fewer left, the "Test connection" button turns to the warning colour.

| Message | What to do |
| :--- | :--- |
| Cannot tell the router's brand | FengSui got no answer it knows from this address, and sent no password. Check that it is the router's own address (its login page opens in a browser on this machine) and, under Docker, that the container can access the local network; if both hold, choose the brand yourself under "Router brand". FengSui cannot connect to a router whose brand is not in that list yet |
| Address unreachable | Confirm this machine can reach the router's address (usually `http://192.168.8.1` on Huawei); under Docker, check whether the container can access the local network |
| The router uses an HTTPS certificate it signed itself | A router whose page opens over `https://` only does this. The password was not sent. Compare the certificate fingerprint the console shows, then choose "Trust this certificate"; the steps are under [Routers whose page opens over HTTPS only](other-routers.md#https) |
| The router presents another certificate than the one trusted | A factory reset or a firmware update does this: compare the new fingerprint and trust it once more. If you did neither, do not trust it yet; another device may be posing as the router |
| The router's answer does not fit the chosen brand | The brand is wrong, or this model uses another interface. Set "Router brand" back to "Detect automatically" and try again |
| FengSui cannot tell how this router logs in | The password was not sent, so no attempt was used. Some brands log in in more than one way (D-Link's two forms of the password, TP-Link's generations of encryption); FengSui first reads off the router's login page which one it uses, and sends no password where it cannot tell. Check that the brand is right; if it is, FengSui has no record of how this model logs in yet. Under the message FengSui gives its reason (that this router's page signs in without the encryption, say) and a "Report on GitHub" button: paste the reason into a [device report](other-routers.md#report) with the model and firmware version, so that the developers can add that login |
| Incorrect password, N attempts remaining | Verify your password in a browser first, then return and save. When only 1 attempt remains, FengSui asks you to check a confirmation box before trying again |
| Router locked | Too many incorrect password attempts caused the router to lock temporarily. Wait until the lockout expires before saving the correct password |
| Someone is logged in to the router's web page | Log out from the router's own web page, then test again |
| Password must be changed first | The router requires changing the default password on the router's own web page first |

<a id="breaker"></a>

## Header shows "Wrong router password · stopped"

The router rejected the password, and FengSui stopped at once so the router does not lock its admin account (several wrong passwords in a row lock it; three on Huawei). Go to FengSui settings → Router, enter the correct password and save: FengSui tests it first and carries on once the test succeeds.

<a id="yielding"></a>

## Header shows "Admin page in use · paused"

Someone logged in to the router's own web page (this could be you on another device, or a family member). FengSui checks periodically and resumes automatically once they log out. In the meantime, metrics stay at their last polled values, and actions that modify the router return "Someone is using the router".

<a id="pause"></a>

## The router's own page shuts you out, or keeps signing you out

Many of these routers allow one admin session at a time, and FengSui signs in every 5 seconds to read. On most routers FengSui steps aside once you are signed in (see above), but you have to get in between two of its sessions first. ZTE's zWRT routers (the G5, U60 and U50 series) go further: every login of FengSui signs you out.

Pause the connection first: open **FengSui settings → Router**, choose how long under **Pause the connection** (15 minutes to 2 hours) and press **Pause**. Until then FengSui does not sign in to the router or send it anything. The dashboard keeps the readings from before the pause, and anything that would change the router is refused with a message saying so; the switches and buttons in Router settings are turned off. FengSui takes the router up again by itself when the time is up; to end the pause sooner, press **Resume now** in the banner on the dashboard, in Router settings or under FengSui settings → Router.

Right after a lock or a change of the network mode, the operator, the SIM slot or the access point, FengSui watches the connection for a few minutes so that it can put the change back if the internet stays down. The connection cannot be paused during that time; FengSui settings → Router says until about when. It cannot be paused either in the moment FengSui is making a change on the router: try again once the change is done.

## Not receiving Telegram notifications

1. Check whether logs show `telegram=on`. If not, `TELEGRAM_BOT_TOKEN` is incorrect.
2. Is your chat listed under "FengSui settings → Telegram"? If not, generate a new pairing code and message `/auth <pairing code>` to the bot.
3. Is the alert severity high enough? By default, FengSui only pushes `warning` and higher severity levels (`ALERT_NOTIFY_MIN_SEVERITY`).
4. Notifications generated while offline are stored temporarily and sent after connectivity recovers.
5. A single bot token can be used by only one application at a time. If another program uses it, both will encounter errors.

<a id="write-refused"></a>

## A write is refused

On every model, FengSui makes only the writes it implements for that router and you have not turned off. When one is refused, the router received no request:

| Message or error code | Cause and what to do |
| :--- | :--- |
| "This write is turned off for this router", `DEVICE_WRITE_DISABLED` | The write was turned off. Turn it back on under Experimental writes in FengSui settings → Device |
| "FengSui cannot make this change on this router", `DEVICE_UNVERIFIED_READ_ONLY` | FengSui has no implementation of this write for the model yet, or the router lacks what the write needs (FengSui settings → Device shows "not on this router"). Use the router's own web page instead, and consider [posting a device report](other-routers.md#report) |
| "FengSui has not finished identifying this router", `DEVICE_NOT_IDENTIFIED` | FengSui has not read the model yet, or knows it but has not yet seen what this write needs. This is common right after installing, upgrading or changing the router. Nothing was written. FengSui settings → Device says "not identified yet; it updates once identification finishes". Try again in a moment. If it stays that way, restart FengSui or test the connection under FengSui settings → Router. Renaming devices waits until the device list has a device in it |
| The alert `WRITE_READBACK_MISMATCH` | The write was sent, but reading it back shows another value, so the router may not have applied it. Check on the router's own web page; if the write is unreliable, turn it off and post a report |

If the router and FengSui start together after a power cut and something cannot be read for a moment, that does not turn a write off: on the same model and firmware, FengSui keeps what it identified last time.

See [Other models and brands](other-routers.md#writes).

## Sending SMS fails

- **Error "No default country is known"**: FengSui does not know your country yet (the router did not report SIM card information). Enter the full number with `+`, select a country in the compose dialog, or fix the default country under FengSui settings → General → SMS.
- **Shows "Submitted to the router, status unconfirmed"**: The message was likely sent. Do not resend; check the thread shortly.
- **Router rejects sending**: Check your SIM card balance and confirm that SMS service is active.

## Incorrect timestamps

Timestamps for sent SMS messages and historical series follow `TZ` in `.env`. Set it to your local time zone (such as `Asia/Shanghai`) and restart the container.

## Cannot open data (DATA_QUARANTINED alert)

The key does not match the encrypted files. Files have not been deleted; they are renamed to `*.unreadable-<time>`. Locate your original key, then recover your data using `rekey` as explained in [Backup and restore](backup.md#change-the-encryption-key).

If the renamed file is `settings.json`, the tokens are imported from `.env` again, permanent and with all four permissions. Check them under FengSui settings → Tokens & AI; see [when the settings cannot be opened](backup.md#settings-unreadable).

## Still unresolved

- Run diagnostics: `docker exec cpe-dash node dist/cli.js doctor`
- Ask questions on [GitHub Issues](https://github.com/cky008/cpe-dash/issues), including your version number, installation method, and relevant logs. **Remove passwords, tokens, phone numbers, SMS messages, and public IP addresses before sharing logs.**
