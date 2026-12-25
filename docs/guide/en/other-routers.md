---
title: Other models and brands
description: How FengSui works on routers other than the H168-383: telling the brand, which writes are available by default, turning one off, and reporting compatibility.
section: Manage
order: 19
---

**FengSui’s protocol is verified on the Huawei H168-383 (firmware 4.4.0.1).** Device reports confirm 26 features on the Huawei H165-383 (SP1) and 4 on the ZTE MC8512 (B04). [Supported devices](supported-devices.md) lists the results and any limits for each model.

FengSui also works with other Huawei HiLink routers, ZTE, Pinsu, Tozed (ZLT), FiberHome, NRadio, D-Link, TP-Link and OpenWrt with Quectel or Fibocom modules. For writes that FengSui implements on a router, they are on by default, and you can turn each one off under FengSui settings → Device.

<a id="brand"></a>

## How FengSui detects your router

**The brand first.** Under "FengSui settings → Router", the router brand starts on "Detect automatically". When you test or save a connection, FengSui first sends the router a few requests that need no login (the kind each brand's own login page sends), sees which brand answers, and only then sends the password. This step carries no password, takes no login and uses up no attempt. If FengSui cannot tell, it asks you to choose the brand; you can also choose it yourself from the start. The brand it found is what gets saved, and FengSui does not detect again on its own.

**Then the model.** After startup, and whenever you test or save a connection, FengSui reads the model and supported features once (read-only, without altering settings). The results appear in "FengSui settings → Device".

FengSui settles the login method before sending the password (on Huawei, SCRAM for newer models, SHA-256 or Base64 for older ones). It never retries the same password another way, so it cannot use up the router's login attempts. It remembers the strongest way each router has logged in and sends no password when the router later asks for a weaker one, and it sends a Base64 password (the password itself) only when `CPE_ALLOW_PLAINTEXT_LOGIN=true` is set ([configuration](configuration.md)).

<a id="https"></a>

### Routers whose page opens over HTTPS only

Some routers serve their page over `https://` only, with a certificate they signed themselves. No authority vouches for such a certificate, so a browser warns that the page is "not secure", and FengSui does not connect by default. You can have FengSui trust that one certificate:

1. Under FengSui settings → Router, write the address with `https://` and choose "Test connection". FengSui only completes the handshake and reads the certificate the router presents; it sends no password and no request.
2. The console shows the certificate's SHA-256 fingerprint. Open the router's page in your browser, find the same value in the address bar's certificate details, and compare the two digit by digit.
3. If they match, choose "Trust this certificate", then save.

From then on FengSui checks the certificate on every connection and sends anything only when it is the same one. A factory reset or a firmware update may give the router a new certificate; FengSui then stops connecting and says the router presents another certificate than the one you trusted. Compare the new fingerprint and trust it once more. If you see this message without having touched the router, do not trust it yet: another device may be posing as the router.

A router whose certificate was issued by a trusted authority needs none of this.

## What you can see

Signal, data usage, connected devices, SMS and whatever else the router provides show as usual. An item the router does not provide, or that FengSui cannot read, is labeled "Not on this model" and leaves the others unaffected; a model without 5G shows no 5G values.

What the router reports about itself shows on the matching card too: a mobile router's battery, the SIM card's state, slot and PIN tries left, airplane mode, roaming, and the router's own load and temperatures (which brands report which: the Battery, SIM card and Airplane mode columns of [Supported devices](supported-devices.md), and [the dashboard](dashboard.md#sim)). What the router does not report is not shown; on a router that reports no uptime of its own, Uptime shows "—".

On the H165-383 and MC8512, the header shows “Partly verified”. It adds “read-only” when no writes are available. Models without any confirmed features show “Unverified model”. Select the badge to open FengSui settings → Device and see the tested firmware and the results for each feature.

![The dashboard of a ZTE mobile router: the SIM card's slot, PIN tries left and roaming, and "Unverified model" in the header](../../screenshots/dashboard-zte.webp)

<a id="writes"></a>

## Writes: what FengSui implements is available by default

FengSui implements some writes from each brand's interface notes. Where it implements a write for your router, that write is available by default, with no switch to turn on first. A write is marked experimental until a device report verifies it on that model. No model is an exception.

**Other Huawei HiLink models:**

- Band lock (4G among the bands the router reports; 5G too where the router lets its 5G lock settings be read)
- Cell lock, security switches, Wi-Fi 7, antenna selection and access control, where the router has the interface
- Reboot
- Redial
- Mobile data switch
- SMS (send, mark as read, delete)
- Five of the cellular settings: network mode, operator selection, data roaming, clearing the traffic counters, USSD (see [Cellular settings](router-switches.md#cellular-settings))

USSD is available only when the router reports its USSD module enabled. For generic writes without a confirming device report, FengSui checks for the required interfaces first. If a check fails, the write is marked “not on this router” and is never sent. When too little was read to tell, it says "not enough was read to tell whether it can be written". That does not mean the router lacks it. While identification is still under way, it says "not identified yet; it updates once identification finishes". There is no switch then, and the write answers `409 DEVICE_NOT_IDENTIFIED`.

**Other brands:**

- Band lock (4G and 5G bands, typed as band numbers under Router settings → Mobile) and cell lock (channel + PCI, from Nearby cells): every brand but D-Link. TP-Link's MR series selects 4G bands only; the NX series takes bands from the ones the router lists, and locks a 5G cell in standalone mode only; both lock a cell only where the firmware's page has that form
- Having the router itself scan for nearby cells: ZTE zWRT and NRadio on NROS 2. The usual list is one the router already has, and reading it does not interrupt anything; this makes the router really scan, which takes it offline for up to about a minute. So it goes out only when you confirm it, and FengSui never starts one on its own. It is sent once. The cells found replace the nearby-cell list; if there are none you are told so and the earlier list stays. ZTE's scan switches mobile data off, and FengSui switches it back on if it does not come back by itself. An NRadio may take up to two minutes to answer. It is not sent to a G5TS (MC8520), where it finds nothing and leaves the operator search stuck until a restart. Click "Router scan (goes offline)" under "Nearby cells" on the Dashboard, or use the [API](api.md) (`POST /api/neighbors/router-scan`) or an [agent](agents.md) (`scan_nearby_cells`). From public records; not yet verified on a real router
- Reboot
- Redial and the mobile data switch: ZTE (goform and zWRT), Pinsu, NRadio, D-Link, TP-Link (except the Deco), and OpenWrt routers with QModem; Tozed and FiberHome's Pro series (such as the LG6851F) have the mobile data switch only, no redial; on the Pro series airplane mode has to be off before the switch can be changed, and the switch follows public records and has not been verified on a real router. On Pinsu both come from public records, are not yet verified on a real router, and work only where the firmware shows the mobile data switch. On a router without a redial command of its own, a redial is a disconnect followed by a connect, and FengSui always sends the connect at the end
- Antenna (automatic, internal, external, both at once): NRadio; TP-Link has internal and external only, and only where the firmware has the antenna switch
- Cellular settings: the network mode (ZTE, Pinsu, Tozed, FiberHome, NRadio, D-Link, TP-Link, OpenWrt), operator selection (ZTE, TP-Link, OpenWrt), the access point (ZTE, NRadio on NROS 2, D-Link, TP-Link, OpenWrt), the SIM slot (ZTE, Pinsu, NRadio on NROS 2), data roaming (ZTE, Pinsu, TP-Link, and FiberHome's Pro series: from public records, not verified on a real router), the data limit and clearing the traffic counters (ZTE, TP-Link), the SIM PIN (ZTE, TP-Link, and Quectel modules on OpenWrt), airplane mode (FiberHome, OpenWrt), USSD (ZTE goform, Tozed, D-Link, TP-Link). The Deco has none of TP-Link's. What each one does and what to watch for is under [Cellular settings](router-switches.md#cellular-settings)
- SMS: ZTE, OpenWrt, Tozed, FiberHome, NRadio (NROS 2), D-Link and TP-Link. What each brand can do differs (some cannot delete, some send with a condition); see [SMS](sms.md#other-brands)

Connected devices show on ZTE (goform and zWRT), Pinsu (depending on the firmware), NRadio, D-Link, TP-Link and OpenWrt routers. OpenWrt lists DHCP leases. A lease can outlast the connection and gives no wired or Wi-Fi status. FengSui shows the leases and leaves online counts and time online blank.

Router switches (UPnP, DMZ, firewall) and access control are not in the other brands' interface notes, so FengSui does not do them there; Pinsu and NRadio's NROS 1 have no SMS, and the notes on D-Link and TP-Link have no nearby cells, band lock or cell lock, so those parts of the console stay empty. What is particular to each brand is under [Supported devices](supported-devices.md#brands).

A write FengSui does not implement is never sent to the router: the web console, the API, MCP, Telegram and self-healing all go through the same gate on the server, and the endpoint answers `409 DEVICE_UNVERIFIED_READ_ONLY`.

<a id="safeguards"></a>

### How FengSui lowers the risk

> **Warning**: a write nobody verified may write a wrong setting or take the router offline, and an unexpected answer may trigger the router's login lockout.

- **Each request is sent once, then read back.** A write is never retried. It is read back right away, with the result shown as "read back: matches" or "differs"; a mismatch raises a `WRITE_READBACK_MISMATCH` alert. The results are listed under Recent write results in FengSui settings → Device.
- **Where a setting has more than one written form, FengSui tries the next one itself.** Routers of different models can expect the same setting written differently. Today this applies to settings such as band locks, cell locks and the network mode, across brands. For example, band and cell locks on other Huawei models: some write the list of bands as a hexadecimal mask, others as a list such as `1,3`. The network mode on Pinsu routers: some models send a band field with it, others do not. ZTE, FiberHome, NRadio, Tozed and the modules on OpenWrt have settings like these too. FengSui sends one form and reads the setting back. If it took effect, it stops; if not, it sends the next, without asking you. If none took effect, it writes the previous setting back and tells you which forms it tried. It remembers the form that worked on your router and uses it first next time. Recent write results and the device report list each form with its result and the router's error code; include them in a report and it shows what to change. The H168-383 is sent only the one form verified on it. The same goes for 5G band locks and cell locks on the H165-383: a report confirmed that it takes the decimal list, so FengSui sends that form alone. Signing in, SIM PINs, sending SMS, USSD and restarts never change form.
- **Experimental locks have a watch of at least 3 minutes.** This applies to locks from the console, API, agents and Telegram. A longer rollback window takes precedence. If still offline at the deadline, FengSui tries to restore the previous bands and any network mode changed by a band lock. With no saved setting, or for a cell lock, it tries to unlock. Two minutes online keeps the lock. A restart resumes the watch.
- **A change of the network mode, the operator, the SIM slot or the access point is put back the same way.** FengSui reads the earlier value in the same connection that writes the new one, and puts the setting back if the internet stays down for 3 minutes. Where the earlier value could not be read, it changes nothing and says so in the alert. The alert also says when the change back was not confirmed. Turning mobile data off or airplane mode on is a disconnect you asked for, so FengSui does not undo it.
- **If WAN status is missing**, as on some Pinsu firmware, [host checks](locking.md#lock-check) help decide whether to undo a lock by default. Be ready to unlock by hand if checks are off. Other cellular changes and automatic redial still need a WAN reading from the router.
- On the Huawei H165-383, firmware `4.4.0.1(H1600SP1C983)` can report that nobody is signed in while you are using the router’s own page. In FengSui, select **FengSui settings → Router → Pause connection** before signing in to the router. Resume the connection after signing out. [Device report #71](https://github.com/cky008/cpe-dash/issues/71).
- **ZTE zWRT routers (the G5, U60 and U50 series) keep one admin session.** A new login signs out whoever is on the web page, and FengSui signs in to read every 5 seconds, so while FengSui runs you keep being signed out of the router's own page. Before you use that page, pause the connection under FengSui settings → Router ([how](troubleshooting.md#pause)): FengSui then stays off the router for the time you choose. ZTE goform routers refuse a new login while someone is signed in, and FengSui steps aside.
- **A SIM PIN is sent only when it is safe to.** Only while the router reports more than one attempt left, and once per request. FengSui does not enter a PUK or change the PIN.
- **You confirm every write.** The console asks before every write and flags writes that still need a device check. An AI agent's write tools need `confirm: true` and a token with the permission; see [AI agents](agents.md).
- **FengSui writes nothing on its own.** Apart from the fallback above, FengSui writes only when you (or an agent you allowed) ask for it; self-healing is off by default.

**If something goes wrong**: set it back or restart the router on its own web page, and use the reset button to restore factory settings if necessary.

<a id="turn-off"></a>

### Turn a write off

To stop using one of the writes:

1. Open FengSui settings → Device.
2. Under Experimental writes, turn that write's switch off.

It takes effect at once, and nobody can make that write afterwards, AI agents and FengSui itself (self-healing's redial, for one) included; the endpoint answers `409 DEVICE_WRITE_DISABLED`. FengSui asks once before turning the write back on. These switches also apply to verified writes, but the verified features of the H168-383 have no switch. Each change is recorded in the audit log.

- One switch covers everything filed under the feature: "Send and manage SMS" covers sending, marking read and deleting; "Band lock" covers unlocking too.
- Taking locks off has no switch of its own: with either the band lock or the cell lock on, you can unlock.
- A switch-off is kept per model. On a router of another model, the writes FengSui implements for it are on again; back on the first router, the ones you turned off are still off. Upgrades and restarts keep them off too.

<a id="report"></a>

## Report compatibility

Your feedback helps verify more router models:

1. Use the features you want confirmed in the console first: open a read's page and see whether it has data; make a write once and wait for its read-back.
2. Under "FengSui settings → Device", click "Create device report", review the contents, and copy or download the JSON. Above the report, the features are listed by what works, what does not, and what you have not tried yet: the issue form can take these over. It also says when the report was created, when the router was identified, when each part was last read, and which FengSui build made it (the first 9 digits of the commit, or "unknown").
3. Click "Report on GitHub", open a new issue, paste the report, and note which features work and which do not.

The report contains only the structure of the router's API and answers, and safe metadata (model, firmware, web interface version, feature toggles, and band numbers). It excludes IMEI, IMSI, MAC addresses, IP addresses, phone numbers, cell identifiers, and Wi-Fi network names. FengSui never uploads anything automatically.

The report ends with `checks`, one line per feature with its result on your router: `works`, `failed`, or `untested`. A read that had data, or a write that read back as written in the write record, is `works`. Maintainers record that line in `VERIFIED_FEATURES` in the codebase, and its mark under [Supported devices](supported-devices.md) turns into ✓: the table on the documentation site follows once the record is pushed, and the console shows it as verified from the next release. Once every feature FengSui implements on your model is confirmed, the model counts as verified.

The `answers` part shows what the router's answers look like: which fields they have, and how many digits or characters each value has, with its minus sign and decimal point, but not the value itself. FengSui asks the router nothing extra for it. Firmwares can write the same reading differently, and this part tells the developers which way yours does. To include how a band or cell lock is written, set the lock and create the report before you release it.

Only the latest write for each feature on the reported model counts. It may be from an earlier version. When retesting a change, save reports before and after the test on the same firmware. A result for one feature is useful on its own.

<a id="har"></a>

### Send a HAR file (optional)

Sometimes a device report is not enough: something shows on the router's own page, but FengSui cannot read it. If you are willing, you can then save a HAR file and send it to us. It records every request between your browser and the router, so it shows which field to read. If that is a hassle, leave it: the device report already helps a lot.

A HAR file carries things like your IMEI, your IMSI and your login session, so please **email it to fengsui@iocky.com and do not post it in an issue**. It is used only to support your model, is never published or added to the repository, and is deleted afterwards.

1. Pause the connection for 15 minutes under "FengSui settings → Router" first ([how to pause](troubleshooting.md#pause)), so FengSui does not sign you out of the router's page. If it cannot be paused, stopping FengSui works too.
2. Open the router's page in Chrome or Edge and sign in. Then press F12 (⌥⌘I on a Mac) to open the developer tools, switch to Network and tick "Preserve log". **Start recording only after you have signed in**, so your password is not recorded.
3. Open the pages that have to do with the problem one by one and let each load: the band lock page for a band lock problem, the APN page for an APN one. **Leave out the SMS, Wi-Fi, connected devices and password pages.** If it only shows after locking a band or searching for networks, do that once; the connection drops for a moment, and put it back afterwards.
4. Export the HAR with the download icon in the developer tools. If there is a "sanitized" option, choose it.
5. Sign out on the router's page, which ends the recorded session. Then choose "Resume now" in FengSui.
6. Compress the file with a password and send it to fengsui@iocky.com, with the password in a separate email. Say the router's model and the issue's number.

<a id="ai"></a>

## Test with an AI agent

An AI agent connected to FengSui (Claude Code, Codex and the like) can run the tests for you:

1. Under FengSui settings → Device, choose "Copy prompt and start test". The writes are on already; what the agent lacks is your leave. FengSui first lists the settings the test turns on; confirm once, and it turns them all on and copies the prompt:
   - "Let AI agents test this router";
   - the "Change the router" permission for the agent's token: FengSui picks the token that last connected to it, and you can pick another one or none;
   - when the test covers device names, DHCP reservations, IP or domain filters or the firewall list: the "Manage devices' internet access" permission for the token too;
   - SMS (ticked in the confirmation; you can untick it): the SMS permissions for the token, and "Tokens may send SMS to" set to any number (the hourly limit still applies). The agent sends one test SMS to a number you give it (your plan charges for it); once you reply from your phone, it marks the reply read and deletes both. How far it goes depends on the router's SMS interface, and the confirmation says so: a router that cannot send gets no SMS test; on one that cannot delete, the two test messages stay on the router; on one that deletes whole conversations only, give a number this router has no other messages with.
2. Give the prompt to the agent. If the agent is already running, have it reconnect to FengSui first (in Claude Code: `/mcp`), so it sees the new tools.
3. The prompt is made for this router: it names its brand, model and firmware, and only the reads it has and the writes open on it. The writes on the H168-383 are all verified and need no test. The agent tests every read first, then the writes one at a time, each put back right after; the band and cell locks touch only the band and cell in use. It waits for your yes before a write that takes the internet down (a redial, a reboot, mobile data, airplane mode, the SIM slot, the network mode, the operator, the access point, the antenna), one that cannot be undone (clearing the traffic counters) and one that goes out to the network (USSD, the test SMS). It never tries the SIM PIN, the Wi-Fi lists or internet time rules. It does not test a write you turned off, and the test does not turn it back on for you.
   Once the writes are done, it asks you to sign in to the router's own web page and check which network modes it offers and whether it locks 4G and 5G cells and bands, for the report: what the page has and FengSui cannot do tells the developers what to add. Pause the connection under FengSui settings → Router before signing in. Sign out of the router’s page before resuming the connection.
4. On a Huawei router it also uses `probe_router_endpoints` to find the endpoints FengSui does not use yet: only `GET`s, inside FengSui's own session, with results that hold structure and never a value. That tool reads Huawei HiLink endpoints only, so on another brand the agent goes through the device report instead: what failed or was not tested, the read sections the router did not answer, and the router's error codes.
5. Finally it gives you a desensitized report and the issue link, for you to check and post yourself. The report has a table of results, one row per feature under the names FengSui records verified features by, so that a feature that works can be registered as it is, and a write-up of each one that failed that a developer can fix the driver from.
6. When the test is done, choose "End test" under FengSui settings → Device: FengSui puts back only what the test turned on and you have not changed since (the test switch, whom tokens may text and the token's permissions). The writes stay as they are; if one of them failed, you can turn it off.

While something the test turned on is still on, FengSui reminds you 3 hours after the agent's last test step (`AGENT_TEST_STILL_ON`: in the console's alerts, on Telegram if it is set up, and as a system notification when the console is open in a background browser tab and Browser notifications is turned on in the alerts panel), then once a day. The reminders stop as soon as one of these happens: the test's writes all read back as a match (a write with nothing to read back, such as a USSD code, counts once the router took it); you have seen the reminder in the console's alerts or chosen "Got it" in Telegram; you end the test.

The agent never logs in to the router itself: every request goes through FengSui. It steps aside when the router reports an active admin session. Some firmware cannot reliably detect other sessions. A band or cell lock it makes is covered by the same [outage protection](#safeguards).

<a id="h165-retest"></a>

## H165-383 retest for issue #71

Reports on firmware 4.4.0.1(H1600SP1C983) confirm 26 features; [Supported devices](supported-devices.md) lists them. With FengSui 1.13.0, a 5G band lock, a 5G cell lock and a 4G cell lock each took effect, read back as asked and came off again. For these locks the router takes the bands as a decimal list and refuses the hexadecimal form with error `-1`, so FengSui now sends it the decimal form only. On the 4G cell lock it answered `-1` and applied the lock all the same, which is why FengSui goes by what it reads back and not by the error code alone. Both Wi-Fi 7 switches, an IP reservation, a domain filter and the DMZ were also changed and put back. The firewall’s WAN ping could be switched, but the router refused to turn the firewall itself off (error `100002`), so the firewall is still an experimental write. SIP ALG was not tested because the tester’s connection is IPv6 only, and no external antenna was connected. If SMS fails on the router’s own page as well, check the router’s 5G mode: on the tester’s network, SMS worked only with it set to SA, though Huawei says some of its older 5G CPEs cannot do SMS on SA at all. FengSui can switch the 5G mode beside the network mode, with the automatic mode only (NSA only to SA + NSA and back was checked on a real router). FengSui can also read a monthly allowance if the router supplies one. Changing that allowance remains unavailable.

If a message is still pending when the check ends, or the router lists a recipient under both success and failure, the result stays unconfirmed. Check the router’s sent folder before trying again.

Choose the [Python 3.8+ script](https://github.com/cky008/cpe-dash/blob/main/issue-tests/71/retest-h165.py) or [Node.js 22.12+ script](https://github.com/cky008/cpe-dash/blob/main/issue-tests/71/retest-h165.ts). Both run live read checks through FengSui, compare every feature in two device reports, list the written forms each lock tried and anything FengSui changed back after an outage, check that the answer structure holds no actual value, and summarize a sanitized HAR offline. Choose English with `--lang en` or Chinese with `--lang zh`. The [test kit](https://github.com/cky008/cpe-dash/blob/main/issue-tests/71/README.md) lists the commands.

Give the [guided retest prompt](https://github.com/cky008/cpe-dash/blob/main/issue-tests/71/prompt.en.md) to an agent connected to FengSui. Nothing in it is required. What is left is optional: SIP ALG if your connection has IPv4, the external antenna if you have one connected, and a look at the port list when a device has asked for a port through UPnP. The prompt walks you through the token’s permissions, the baseline, each test you approve, restoring the original setting, an optional comparison on the router's own page, running the script, and preparing a report for your review.

## MC8512 retest for issue #45

For a read-only check, refresh nearby cells or connected devices once. Include the firmware version and whether the list showed entries, was empty or was unavailable. The live checks for both models use cached cellular settings. If the cache is empty or over five minutes old, refresh cellular settings in the console before running the check again.

On the ZTE G5 Pro MC8512, an NR-only request preserves the LTE selection. Unlock results use the router’s default band lists, including separate NSA bands where reported. Use the [MC8512 retest kit](https://github.com/cky008/cpe-dash/tree/main/issue-tests/45) to check these changes on your firmware, compare native readings, and export a result for each feature.

For a 5G cell lock, the band, channel and PCI must all match. If a cell lock field becomes unreadable or disappears after an unlock, FengSui cannot confirm that the lock cleared.

## Try it first

No install needed: the [live demo's other-model mode](https://cky008.github.io/fengsui-demo/?router=other) simulates a Huawei router FengSui was not verified on (4G only). You can try the writes that are on by default, turn one off, see the read-back results, the device report and the one-click AI agent test there; every value is fictional, and a reload resets it.

On your own computer, `DEMO_SCENARIO=unverified npm run demo` runs the real daemon against the same simulated router (4G only, legacy login), so you can go through the writes, the switches, the read-backs and the report in full.

## Acknowledgments

The projects FengSui consulted when adding support for other models and brands are listed under [Acknowledgments](acknowledgments.md).

