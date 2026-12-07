---
title: Other models and brands
description: How FengSui works on routers other than the H168-383: telling the brand, which writes are available by default, turning one off, and reporting compatibility.
section: Manage
order: 19
---

**So far FengSui is verified on the H168-383 (firmware 4.4.0.1) only.** Other Huawei HiLink routers connect as well, and so do routers from ZTE, Pinsu, Tozed (ZLT), FiberHome, NRadio, D-Link and TP-Link, and OpenWrt routers with a Quectel or Fibocom module, but no one has verified any of them with FengSui on a real device. On those routers, what FengSui implements works straight away, writes included: they are on by default, and you can turn each one off. This page covers how FengSui works on those routers; which brands and models may work, and where each feature stands, is under [Supported devices](supported-devices.md).

<a id="brand"></a>

## How FengSui detects your router

**The brand first.** Under "Settings → Router", the router brand starts on "Detect automatically". When you test or save a connection, FengSui first sends the router a few requests that need no login (the kind each brand's own login page sends), sees which brand answers, and only then sends the password. This step carries no password, takes no login and uses up no attempt. If FengSui cannot tell, it asks you to choose the brand; you can also choose it yourself from the start. The brand it found is what gets saved, and FengSui does not detect again on its own.

**Then the model.** After startup, and whenever you test or save a connection, FengSui reads the model and supported features once (read-only, without altering settings). The results appear in "Settings → Device".

FengSui settles the login method before sending the password (on Huawei, SCRAM for newer models, SHA-256 or Base64 for older ones). It never retries the same password another way, so it cannot use up the router's login attempts. It remembers the strongest way each router has logged in and sends no password when the router later asks for a weaker one, and it sends a Base64 password (the password itself) only when `CPE_ALLOW_PLAINTEXT_LOGIN=true` is set ([configuration](configuration.md)).

<a id="https"></a>

### Routers whose page opens over HTTPS only

Some routers serve their page over `https://` only, with a certificate they signed themselves. No authority vouches for such a certificate, so a browser warns that the page is "not secure", and FengSui does not connect by default. You can have FengSui trust that one certificate:

1. Under Settings → Router, write the address with `https://` and choose "Test connection". FengSui only completes the handshake and reads the certificate the router presents; it sends no password and no request.
2. The console shows the certificate's SHA-256 fingerprint. Open the router's page in your browser, find the same value in the address bar's certificate details, and compare the two digit by digit.
3. If they match, choose "Trust this certificate", then save.

From then on FengSui checks the certificate on every connection and sends anything only when it is the same one. A factory reset or a firmware update may give the router a new certificate; FengSui then stops connecting and says the router presents another certificate than the one you trusted. Compare the new fingerprint and trust it once more. If you see this message without having touched the router, do not trust it yet: another device may be posing as the router.

A router whose certificate was issued by a trusted authority needs none of this.

## What you can see

Signal, data usage, connected devices, SMS and whatever else the router provides show as usual. An item the router does not provide, or that FengSui cannot read, is labeled "Not on this model" and leaves the others unaffected; a model without 5G shows no 5G values.

What the router reports about itself shows on the matching card too: a mobile router's battery, the SIM card's state, slot and PIN tries left, airplane mode, roaming, and the router's own load and temperatures (which brands report which: the Battery, SIM card and Airplane mode columns of [Supported devices](supported-devices.md), and [the dashboard](dashboard.md#sim)). What the router does not report is not shown; on a router that reports no uptime of its own, Uptime shows "—".

The header shows "Unverified model"; choose it to open Settings → Device.

![The dashboard of a ZTE mobile router: the SIM card's slot, PIN tries left and roaming, and "Unverified model" in the header](../../screenshots/dashboard-zte.webp)

<a id="writes"></a>

## Writes: what FengSui implements is available by default

FengSui implements some writes from each brand's interface notes. Where it implements a write for your router, that write is available by default, with no switch to turn on first. A write is marked experimental until a device report verifies it on that model.

**Other Huawei HiLink models:**

- Band lock (4G only, among the bands the router reports)
- Reboot
- Redial
- Mobile data switch
- SMS (send, mark as read, delete)
- Five of the cellular settings: network mode, operator selection, data roaming, clearing the traffic counters, USSD (see [Cellular settings](router-switches.md#cellular-settings))

USSD is available only when the router reports its USSD module enabled. Each write also needs the router to have what it takes: when FengSui identifies the router, it reads the endpoint that the write is read back from, and a write whose endpoint does not answer is marked "not on this router" and is never sent. Cell lock, security switches, Wi-Fi 7, antenna selection and access control are not implemented on these models yet.

**Other brands:**

- Band lock (4G and 5G bands, typed as band numbers in the controls drawer) and cell lock (channel + PCI, from Nearby cells): every brand but D-Link. TP-Link's MR series selects 4G bands only; the NX series takes bands from the ones the router lists, and locks a 5G cell in standalone mode only; both lock a cell only where the firmware's page has that form
- Reboot
- Redial and the mobile data switch: ZTE (goform and zWRT), NRadio, D-Link, TP-Link (except the Deco), and OpenWrt routers with QModem. On a router without a redial command of its own, a redial is a disconnect followed by a connect, and FengSui always sends the connect at the end
- Antenna (automatic, internal, external, both at once): NRadio; TP-Link has internal and external only, and only where the firmware has the antenna switch
- Cellular settings: the network mode (ZTE, Pinsu, Tozed, FiberHome, NRadio, D-Link, TP-Link, OpenWrt), operator selection (ZTE, TP-Link, OpenWrt), the access point (ZTE, D-Link, TP-Link, OpenWrt), the SIM slot (ZTE), data roaming, the data limit and clearing the traffic counters (ZTE, TP-Link), the SIM PIN (ZTE, TP-Link, and Quectel modules on OpenWrt), airplane mode (FiberHome, OpenWrt), USSD (ZTE goform, Tozed, D-Link, TP-Link). The Deco has none of TP-Link's. What each one does and what to watch for is under [Cellular settings](router-switches.md#cellular-settings)
- SMS: ZTE, OpenWrt, Tozed, FiberHome, D-Link and TP-Link. What each brand can do differs (some cannot delete, some send with a condition); see [SMS](sms.md#other-brands)

Connected devices show on ZTE (goform and zWRT), NRadio, D-Link, TP-Link and OpenWrt routers. OpenWrt lists its DHCP leases, which do not say whether a device is wired or on Wi-Fi, so the console shows "Link not reported".

Router switches (UPnP, DMZ, firewall) and access control are not in the other brands' interface notes, so FengSui does not do them there; Pinsu and NRadio have no SMS, and the notes on D-Link and TP-Link have no nearby cells, band lock or cell lock, so those parts of the console stay empty. What is particular to each brand is under [Supported devices](supported-devices.md#brands).

A write FengSui does not implement is never sent to the router: the web console, the API, MCP, Telegram and self-healing all go through the same gate on the server, and the endpoint answers `409 DEVICE_UNVERIFIED_READ_ONLY`.

<a id="safeguards"></a>

### How FengSui lowers the risk

> **Warning**: a write nobody verified may write a wrong setting or take the router offline, and an unexpected answer may trigger the router's login lockout.

- **Sent once, then read back.** Each write is sent once, never retried, and read back right away, with the result shown as "read back: matches" or "differs"; a mismatch raises a `WRITE_READBACK_MISMATCH` alert. The results are listed under Recent write results in Settings → Device.
- **A lock that cuts the internet is undone after 3 minutes.** Whether the lock came from the console, the API, an AI agent or Telegram: if the WAN stays down 3 minutes after a band lock, FengSui writes back the bands from before it (and the network mode, if the lock changed it; when the setting from before could not be read, it takes every lock off); after a cell lock, it takes the lock off. A lock is kept once the WAN is back and stays up 2 minutes. This protection does not need the lock rollback under [self-healing](locking.md#self-heal), and it carries on after the daemon restarts.
- **A change of the network mode, the operator, the SIM slot or the access point is put back the same way.** FengSui reads the earlier value in the same connection that writes the new one, and puts the setting back if the internet stays down for 3 minutes. Where the earlier value could not be read, it changes nothing and says so in the alert. Turning mobile data off or airplane mode on is a disconnect you asked for, so FengSui does not undo it.
- **Both protections need the router to report whether it is connected.** Pinsu's interface does not, so FengSui cannot see an outage there: neither protection works on it (the watch ends after 3 minutes and the change stays), and self-healing cannot redial; the confirmations in the controls drawer say so. The same goes for the odd firmware of another brand that does not report it.
- On the Huawei H165-383, firmware `4.4.0.1(H1600SP1C983)` can report that nobody is signed in while you are using the router’s own page. In FengSui, select **Settings → Router → Pause connection** before signing in to the router. Resume the connection after signing out. [Device report #71](https://github.com/cky008/cpe-dash/issues/71).
- **ZTE zWRT routers (the G5, U60 and U50 series) keep one admin session.** A new login signs out whoever is on the web page, and FengSui signs in to read every 5 seconds, so while FengSui runs you keep being signed out of the router's own page. Before you use that page, pause the connection under Settings → Router ([how](troubleshooting.md#pause)): FengSui then stays off the router for the time you choose. ZTE goform routers refuse a new login while someone is signed in, and FengSui steps aside.
- **A SIM PIN is sent only when it is safe to.** Only while the router reports more than one attempt left, and once per request. FengSui does not enter a PUK or change the PIN.
- **You confirm every write.** Each write in the console has a confirmation of its own, which says the write was not verified on a real device. An AI agent's write tools need `confirm: true`, "Let agents change the router" and a token with the permission; see [AI agents](agents.md).
- **FengSui writes nothing on its own.** Apart from the fallback above, FengSui writes only when you (or an agent you allowed) ask for it; self-healing is off by default.

**If something goes wrong**: set it back or restart the router on its own web page, and use the reset button to restore factory settings if necessary.

<a id="turn-off"></a>

### Turn a write off

To stop using one of the writes:

1. Open Settings → Device.
2. Under Experimental writes, turn that write's switch off.

It takes effect at once, and nobody can make that write afterwards, AI agents and FengSui itself (self-healing's redial, for one) included; the endpoint answers `409 DEVICE_WRITE_DISABLED`. Turn the switch back on to restore it: FengSui asks once first, since that opens the write again on a model nobody verified. Each change is recorded in the audit log.

- One switch covers everything filed under the feature: "Send and manage SMS" covers sending, marking read and deleting; "Band lock" covers unlocking too.
- Taking locks off has no switch of its own: with either the band lock or the cell lock on, you can unlock.
- A switch-off is kept per model. On a router of another model, the writes FengSui implements for it are on again; back on the first router, the ones you turned off are still off.

<a id="report"></a>

## Report compatibility

Your feedback helps verify more router models:

1. Use the features you want confirmed in the console first: open a read's page and see whether it has data; make a write once and wait for its read-back.
2. Under "Settings → Device", click "Create device report", review the contents, and copy or download the JSON. Above the report, the features are listed by what works, what does not, and what you have not tried yet: the issue form can take these over.
3. Click "Report on GitHub", open a new issue, paste the report, and note which features work and which do not.

The report contains only API structures and safe metadata (model, firmware, web interface version, feature toggles, and band numbers). It excludes IMEI, IMSI, MAC addresses, IP addresses, phone numbers, cell identifiers, and Wi-Fi network names. FengSui never uploads anything automatically.

The report ends with `checks`, one line per feature with its result on your router: `works`, `failed`, or `untested`. A read that had data, or a write that read back as written in the write record, is `works`. Maintainers record that line in `VERIFIED_FEATURES` in the codebase, and its mark under [Supported devices](supported-devices.md) turns into ✓: the table on the documentation site follows once the record is pushed, and the console shows it as verified from the next release. Once every feature FengSui implements on your model is confirmed, the model counts as verified.

<a id="har"></a>

### Send a HAR file (optional)

Sometimes a device report is not enough: something shows on the router's own page, but FengSui cannot read it. If you are willing, you can then save a HAR file and send it to us. It records every request between your browser and the router, so it shows which field to read. If that is a hassle, leave it: the device report already helps a lot.

A HAR file carries things like your IMEI, your IMSI and your login session, so please **email it to fengsui@iocky.com and do not post it in an issue**. It is used only to support your model, is never published or added to the repository, and is deleted afterwards.

1. Pause the connection for 15 minutes under "Settings → Router" first ([how to pause](troubleshooting.md#pause)), so FengSui does not sign you out of the router's page. If it cannot be paused, stopping FengSui works too.
2. Open the router's page in Chrome or Edge and sign in. Then press F12 (⌥⌘I on a Mac) to open the developer tools, switch to Network and tick "Preserve log". **Start recording only after you have signed in**, so your password is not recorded.
3. Open the pages that have to do with the problem one by one and let each load: the band lock page for a band lock problem, the APN page for an APN one. **Leave out the SMS, Wi-Fi, connected devices and password pages.** If it only shows after locking a band or searching for networks, do that once; the connection drops for a moment, and put it back afterwards.
4. Export the HAR with the download icon in the developer tools. If there is a "sanitized" option, choose it.
5. Sign out on the router's page, which ends the recorded session. Then choose "Resume now" in FengSui.
6. Compress the file with a password and send it to fengsui@iocky.com, with the password in a separate email. Say the router's model and the issue's number.

<a id="ai"></a>

## Test with an AI agent

An AI agent connected to FengSui (Claude Code, Codex and the like) can run the tests for you:

1. Under Settings → Device, choose "Copy prompt and start test". The writes are on already; what the agent lacks is your leave. FengSui first lists the settings the test turns on; confirm once, and it turns them all on and copies the prompt:
   - "Let AI agents test this router" and "Let agents change the router";
   - the "Change the router" permission for the agent's token: FengSui picks the token that last connected to it, and you can pick another one or none;
   - SMS (ticked in the confirmation; you can untick it): the agents' SMS access set to read and write and their sending to any number (the hourly limit still applies), and the SMS permissions for the token. The agent sends one test SMS to a number you give it (your plan charges for it); once you reply from your phone, it marks the reply read and deletes both. How far it goes depends on the router's SMS interface, and the confirmation says so: a router that cannot send gets no SMS test; on one that cannot delete, the two test messages stay on the router; on one that deletes whole conversations only, give a number this router has no other messages with.
2. Give the prompt to the agent. If the agent is already running, have it reconnect to FengSui first (in Claude Code: `/mcp`), so it sees the new tools.
3. The prompt is made for this router: it names its brand, model and firmware, and only the reads it has and the writes open on it. The agent tests every read first, then the writes one at a time, each put back right after; the band and cell locks touch only the band and cell in use. It waits for your yes before a write that takes the internet down (a redial, a reboot, mobile data, airplane mode, the SIM slot, the network mode, the operator, the access point, the antenna), one that cannot be undone (clearing the traffic counters) and one that goes out to the network (USSD, the test SMS). It never tries the SIM PIN or access control. It does not test a write you turned off, and the test does not turn it back on for you.
   Once the writes are done, it asks you to sign in to the router's own web page and check which network modes it offers and whether it locks 4G and 5G cells and bands, for the report: what the page has and FengSui cannot do tells the developers what to add. FengSui steps aside while you are signed in there; sign out when you are done.
4. On a Huawei router it also uses `probe_router_endpoints` to find the endpoints FengSui does not use yet: only `GET`s, inside FengSui's own session, with results that hold structure and never a value. That tool reads Huawei HiLink endpoints only, so on another brand the agent goes through the device report instead: what failed or was not tested, the read sections the router did not answer, and the router's error codes.
5. Finally it gives you a desensitized report and the issue link, for you to check and post yourself. The report has a table of results, one row per feature under the names FengSui records verified features by, so that a feature that works can be registered as it is, and a write-up of each one that failed that a developer can fix the driver from.
6. When the test is done, choose "End test" under Settings → Device: FengSui puts back only what the test turned on and you have not changed since (the agent switches and the token's permissions). The writes stay as they are; if one of them failed, you can turn it off.

While something the test turned on is still on, FengSui reminds you 3 hours after the agent's last test step (`AGENT_TEST_STILL_ON`: in the console's alerts, on Telegram if it is set up, and as a system notification when the console is open in a background browser tab and Browser notifications is turned on in the alerts panel), then once a day. The reminders stop as soon as one of these happens: the test's writes all read back as a match (a write with nothing to read back, such as a USSD code, counts once the router took it); you have seen the reminder in the console's alerts or chosen "Got it" in Telegram; you end the test.

The agent never logs in to the router itself: every request goes through FengSui, which still steps aside when someone logs in to the router's web page. A band or cell lock it makes is covered by the same [3-minute fallback](#safeguards).

<a id="h165-retest"></a>

## H165-383 retest for issue #71

Choose English with `--lang en` or Chinese with `--lang zh`. Use Node 22.12 or later and download [retest-h165.ts](https://github.com/cky008/cpe-dash/blob/v1.11.1/scripts/retest-h165.ts) using **Download raw file**. Save a report from **Settings → Device → Create device report** before testing as `before.json` and another afterwards as `after.json`. Compare the two with this command. It lists all 27 features and separates SMS sending, marking read and deletion. The read rows describe the latest report. Write results come from records dated after the baseline. The write sequence keeps each readback in order, including a failed change followed by a successful restore.

```sh
node --experimental-strip-types retest-h165.ts --lang en after.json before.json
```

For a live check, set `FENGSUI_TEST_TOKEN` privately in your terminal to a FengSui token with read permission. Include SMS read permission if you want to check message counters and sync status. Use your FengSui address in the command. The script reads four API endpoints and prints whether readings are present and whether the two NR channels agree. It keeps their values private.

```sh
node --experimental-strip-types retest-h165.ts --lang en --live http://localhost:18384
```

To use an agent, open **Settings → Device → Copy prompt and start test**. Clear the SMS testing checkbox. Give your agent the device-specific prompt together with these instructions for this retest. These instructions take precedence for the whole session.

> Help me retest issue #71 on my H165-383 using FengSui v1.11.1. Use only my existing FengSui connection. Ask before the first read, save a baseline device report locally, and list every feature in its checks. For each item, tell me what it checks, what I might lose, and how you would restore it. Ask "Run this item?" and wait. If I say no, mark it skipped and continue. If I say stop, stop and help me restore anything still changed.

> Start with available reads. Compare SIM state, PIN/PUK counter availability, roaming and the NR channel against the 5G carrier. Keep identifiers, radio channels, credentials and message data private. For each enabled, reversible write I accept, record its original setting locally and include restoration in the same request for permission. Change it once, read it back, restore it, then check the original setting and connectivity. If the result is unclear or recovery fails, stop and tell me what to check locally. Never retry a write automatically. Prioritize redial and Auto/4G preferred mode. Leave the separate SA/NSA preference alone. Continue with the remaining available features, one at a time.

> Leave disabled or unavailable items alone. Use existing evidence for irreversible actions such as resetting counters. Only observe PIN/PUK counters and the USSD switch. For SMS, check counters and sync status. Record any send, receive, mark-read or delete result I already observed during normal use. Leave messages intact. If an action cannot be tested safely, record why.

> For each feature, distinguish previous evidence, passed, failed, inconclusive, unavailable and skipped. Show write readback and restoration separately. Save the final device report locally. Remind me to choose End test and review the summary before sharing it.

## Try it first

No install needed: the [live demo's other-model mode](https://cky008.github.io/fengsui-demo/?router=other) simulates a Huawei router FengSui was not verified on (4G only). You can try the writes that are on by default, turn one off, see the read-back results, the device report and the one-click AI agent test there; every value is fictional, and a reload resets it.

On your own computer, `DEMO_SCENARIO=unverified npm run demo` runs the real daemon against the same simulated router (4G only, legacy login), so you can go through the writes, the switches, the read-backs and the report in full.

## Acknowledgments

The projects FengSui consulted when adding support for other models and brands are listed under [Acknowledgments](acknowledgments.md).

