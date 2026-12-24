---
title: SMS
seoTitle: Automatically forward router SMS to phones or Telegram
description: Forward full incoming messages to one or more phone numbers, manage pauses, or send and receive SMS in the console and Telegram.
section: Use FengSui
order: 8
---

With a SIM card inserted, the router can send and receive SMS messages. FengSui organizes them into threads, lets you copy verification codes with one click, and can forward them to phones or Telegram.

![SMS center](../../screenshots/sms-suzhi.webp)

## Receive messages

FengSui reads the router's SMS count every 5 seconds, syncs only when there are new messages, and performs a full reconciliation every 30 minutes. On initial launch, existing messages on the router are treated as history and do not trigger notifications.

- **Threads**: The same number is grouped into one conversation thread however it is written (with a UK SIM, `07700900123` and `+447700900123`), sorted chronologically.
- **Verification codes**: Automatically detected and copied with a single click, also one written in halves (`123-456`) or with letters (`7Q3DH`); `123-456` is copied as `123456`.
- **Multipart messages**: Multi-segment messages received in parts are merged into a single display.
- **Back on a phone**: after you open a conversation on a phone, the system Back gesture or key returns to the list instead of leaving the console.
- **Privacy toggle**: The eye icon in the header can hide both numbers and message bodies, useful for screenshots or screencasting.

## Forward new messages to phones

Open **Messages → SMS forwarding**. On a phone, tap the paper plane at the top of the inbox. You can also go to **FengSui settings → General → SMS forwarding**. Forwarding starts off.

1. Enter a phone number and choose **Add number**. Check the full number including the country code. Add up to five this way. Changing your default country code later leaves these numbers as you saved them.
2. Choose **Turn on forwarding** and confirm. Numbers you add while forwarding is on will also receive new messages. FengSui keeps the list in encrypted local settings. Tap the eye to check it.
3. **Pause** next to one number stops copies to that number until you choose **Resume**. The trash icon removes it from the list. Removing the last number turns forwarding off.
4. Select 1, 8 or 24 hours and choose **Pause all**. Forwarding resumes automatically or you can choose **Resume now**. **Turn off forwarding** keeps your numbers and their individual pauses until you turn it back on.

![SMS forwarding with the second number paused](../../screenshots/sms-forwarding-en.webp)

> [!WARNING]
> The router sends SMS from its own SIM. Each recipient gets the original sender and the full text, **including verification codes**. Long messages that exceed the router's limit go out in numbered parts. Your carrier may charge for each number and segment, with higher rates for international SMS. Only add numbers you trust.

FengSui skips the inbox it finds on its first full sync. After that, each newly synced incoming message counts, even one already read. Messages synced while forwarding is off or paused stay skipped. If the router was offline, the settings when FengSui first sees the message apply. Forwarding leaves its read status alone.

FengSui skips the original sender, the router's own number when known, and messages starting with the forwarding marker `[FengSui] ` to prevent loops. Turn forwarding back on after changing the router's address or brand. Only a signed-in console can manage forwarding.

Open **SMS forwarding** or tap refresh to check the time and result of the last attempt since startup. FengSui never retries a failed or unconfirmed send. Once the router has taken a message, you cannot recall it.

## Send messages

Click "New message", select a country, enter a phone number or contact name, and compose your message. Before sending, the console shows how many SMS your carrier bills it as and how many more characters fit before the next one (one SMS holds 160 GSM-7 characters, or 70 once it has a Chinese character or emoji); each message can have up to 4 segments, and you can send to up to 5 recipients at once. A number outside your SIM's own country is marked as an international SMS, which your carrier may charge extra for. Closing the window with a message typed in it asks first.

**Shortcuts**: In the SMS centre, press <kbd>N</kbd> for a new message and <kbd>/</kbd> to search. If voice input or a screen reader sets them off by accident, turn off one-key shortcuts under FengSui settings → Appearance.

**Country code**: Local numbers without a leading `+` are completed using the default country. The default country is derived from the country of the router's SIM card (for example, an Irish SIM card maps to `+353`), or can be fixed under FengSui settings → General → SMS (`DEFAULT_COUNTRY_CODE` in `.env`). If FengSui does not yet know the country, it requires you to enter a full international number or select a country manually; it never guesses.

**"Submitted to the router, status unconfirmed"**: When the router accepts the message but does not report the delivery status within the expected window, this amber status is displayed. The message was likely sent already; **do not resend**.

> [!NOTE]
> SMS messages are billed by your carrier, and you are responsible for message content. FengSui test suites never send SMS messages to real numbers.

## Mark as read and delete

You can mark messages as read or delete them in a conversation. Turn on "Mark new SMS as read after sync" in FengSui settings → General (`SMS_AUTO_MARK_READ=true` in `.env`) to mark new messages as read on the router. On some routers FengSui keeps the read state itself (see [Routers of other brands](#other-brands)): there it marks them in FengSui only and leaves the router alone. This setting works independently of forwarding and notifications.

<a id="trash"></a>

### Recently deleted

Deleting a message removes it from the router at once (the router's SMS storage is small), but FengSui keeps it encrypted in Recently deleted for a while (30 days by default), in case you deleted it by mistake. Open it from the left of the SMS centre (on a phone, the bin icon at the top of the list):

- **Restore**: the message goes back to its conversation. The router's copy is already gone, so a restored message is kept only in FengSui and is marked "Kept only in FengSui".
- **Delete for good**: one message, or all of them with "Delete all for good". This cannot be undone.
- **Expiry**: what stays longer than the set number of days is deleted for good automatically. Change the days under FengSui settings → General → SMS (`SMS_TRASH_RETENTION_DAYS` in `.env`, `0` to `365`); `0` keeps nothing, so a delete is final at once. A shorter time clears what is already older at once, so the console asks first.

Messages deleted from Telegram, with a token or by an AI agent go to Recently deleted too. Only a signed-in web console can delete for good or empty it, never a token or an agent, so a mistaken delete, or one that a message's text talked an agent into, can always be undone.

## Contacts

Contacts let threads display names instead of phone numbers. You can add them manually or import a `.vcf` file exported from your phone (importing thousands takes only seconds). Before an import, the console says how many contacts the file adds and how many have a number that is already saved, which add to that contact; names you saved by hand stay. Saving a new contact with a number another contact has asks before it renames that contact.

## When someone logs in to the router's own web page

While someone is logged in to the router's own web page, send, mark as read, and delete requests are rejected (with a notification that someone is using the router). Sync pauses and only checks for new messages via an unauthenticated endpoint; full synchronization catches up automatically after they log out.

<a id="other-brands"></a>

## Routers of other brands

SMS was tested on the Huawei H168-383 and on the [Huawei H165-383](https://github.com/cky008/cpe-dash/issues/71) (SP1): reading, sending, receiving, marking read and deleting all worked. On the tester’s network, the H165-383 sent and received SMS only with its 5G mode set to SA; on NSA or 4G only, the router’s own page failed too. It is not a general fix: Huawei says some of its older 5G CPEs cannot send SMS on SA at all and suggests NSA or 4G there, so which setting works depends on the router and the network. FengSui can switch the H165-383's 5G mode beside its network mode (NSA only to SA + NSA and back was checked on a real router). If messages do not go through, check that setting and whether your plan includes SMS. The [ZTE MC8512 report](https://github.com/cky008/cpe-dash/issues/45) did not test SMS. See [Supported devices](supported-devices.md) for each model.

| Brand | What you can do | What to know |
| :--- | :--- | :--- |
| ZTE (both interfaces, goform and zWRT) | Read, send, mark as read, delete | FengSui reads and writes the router's own storage; messages kept on the SIM card are not shown. |
| OpenWrt with a Quectel or Fibocom module | Read and delete; send as well on a router with QModem installed | The cellular module marks a message read as soon as it lists it, so FengSui keeps track of what you have not read. The module keeps no copy of what it sends, so the messages you send are kept by FengSui only. |
| Tozed / ZLT (also China Unicom VN007) | Read, send, and delete received messages | Deleting a sent message and marking one read are not on record for the interface: FengSui keeps track of what you have not read. |
| FiberHome | Read, mark as read, send, delete a whole conversation | Sending takes text in any script, on one line, and never text with `` ` ``, `$`, `"` or `\`: the router hands the text to a command line. To delete, select every message of the conversation. Where the router wants a separate web sign-in before it shows messages, the SMS page stays empty. |
| FiberHome Pro series (such as the LG6851F) | Read, mark as read, send | Sending follows public records and has not been verified on a real router. It takes text in any script, on one line, and never text with `` ` ``, `$`, `"` or `\`. After a send FengSui looks for the message in the router's own list; if it is not there, the send shows as "unconfirmed" and nothing is sent again. The interface notes have no way to delete a message, so the SMS page does not show that button. |
| NRadio on NROS 2 (C2000 Max, C2000 Pro) | Read, send, mark as read, delete | From public records, not verified on a real router. FengSui keeps track of what you have not read: a message you mark as read in FengSui still shows as new on the router's own page, and reading it on that page does not change FengSui. The first time FengSui sees a message, it counts as unread if it is on the router's list of new messages. The router encodes and splits a message itself. While the router's SMS is not ready, FengSui reports a failed read, never an empty inbox, and sends nothing. FengSui does not mark messages as read on the router, because the router's page does that through the same interface as deleting, and another firmware might delete the message. The older NROS 1 has no SMS. |
| D-Link (DWR-960, DWR-961) | Read, send, mark as read, delete | Only the inbox can be read: there is no read for the messages the router keeps of what it sent, so what you send is kept by FengSui only. The router says it took a message, not whether it went out, so a send shows as "unconfirmed". |
| TP-Link MR series (such as the Archer MR600) | Read, send, mark as read, delete | Both the inbox and the sent box are read; after a send FengSui asks the router whether the message went out. |
| TP-Link's newer models (the NX series, and the MX1500, MX700, MR550 and others on the same form) | Read, send, mark as read, delete | Only the inbox can be read, so what you send is kept by FengSui only; the router does not say whether a message went out, so a send shows as "unconfirmed". |

The interface notes of Pinsu and of NRadio's NROS 1 have no SMS interface, so the SMS page stays empty on those routers.

Sending, marking as read and deleting on these routers are [experimental writes](other-routers.md#safeguards): available by default, sent once, and read back afterwards; to stop them, turn off "Send and manage SMS" under FengSui settings → Device. The console and Telegram show only the buttons this router can act on: a router that cannot send has no New message or reply box, one that cannot delete has no delete button, and one that deletes whole conversations has a "Delete conversation" button at the top of each conversation. Conversations, verification codes, Recently deleted, contacts, Telegram, webhooks and the limits on what an AI agent may send are the same on every brand; the storage alerts come only where the router reports its capacity.

## Where SMS messages are stored

SMS messages (those in Recently deleted too) and contacts are encrypted with your `DATA_ENCRYPTION_KEY` and saved in `data/sms.json` and `data/contacts.json`. Each message is identified by a random ID containing no phone numbers. When router SMS storage fills up, FengSui triggers `SMS_STORAGE_HIGH` / `SMS_STORAGE_FULL` alerts to remind you to clean up.

To send and receive SMS messages in Telegram, see [Alerts and notifications](notifications.md); to let AI agents read messages, see [AI agents (MCP)](agents.md).
