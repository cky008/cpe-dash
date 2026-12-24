---
title: Guided tour
seoTitle: Tour of device controls, traffic and annual reports
description: Explore access controls, nicknames and reports on a simulated router. Features vary by model.
section: Get started
order: 3.5
---

## Try the controls on a TV

### Turn on the filter in the demo

Open the [HiLink Lab demo](https://cky008.github.io/fengsui-demo/?router=security). On the Connected devices card, select Device access: it opens Router settings → Devices. Under Block internet, select Turn on MAC filtering and confirm. Practice in the demo only. Reload to reset.

![The firewall list and the button to turn on MAC filtering](../../screenshots/tour-en-filter.webp)

### Find the right device

Find living-room-tv under Connected devices. When names match, check the device number and connection type. Numbers can change after a refresh, so check again.

![The living-room TV and its internet control](../../screenshots/tour-en-device.webp)

### Choose which connections to pause

Select the internet block action. By default it changes just the firewall list. To prevent the TV from joining Wi-Fi again, also select the Wi-Fi option. Wired devices have no Wi-Fi option.

![The optional Wi-Fi block selected in the confirmation](../../screenshots/tour-en-both.webp)

### Read both results

After confirming, find the TV again. The firewall and Wi-Fi have separate badges. If only one appears, inspect the other list under Router settings → Devices before trying anything else.

![Two restriction badges below the same TV](../../screenshots/tour-en-badges.webp)

### Restore internet access alone

Select Restore and leave the Wi-Fi box clear. Check which list will change in the confirmation before continuing.

![Restoring internet access while keeping the Wi-Fi restriction](../../screenshots/tour-en-separate.webp)

### Check what is still blocked

Only the Wi-Fi badge remains. To let the TV rejoin, restore Wi-Fi separately under Router settings → Devices. The device then usually reconnects by itself. That can take a few minutes, and it may join a different Mesh node.

![The remaining Wi-Fi badge on the TV](../../screenshots/tour-en-wifi.webp)

## When an allowlist is active

### Prepare an internet allow list in the demo

Reload HiLink Lab. Turn on MAC filtering again as in the first step. Under Block internet, choose Allow list, then Select online devices. Check the list, select Switch to the allow list and confirm. This replaces the previous list. Try it in the demo only.

![All online demo devices selected for the firewall allow list](../../screenshots/tour-en-internet-allow.webp)

### Allow the TV on Wi-Fi too

Scroll down to Wi-Fi access list and select Whitelist. Choose Check every online Wi-Fi device. Make sure the TV is checked, then select Enable whitelist and confirm. Unchecked devices cannot join.

![The TV and other online Wi-Fi devices checked in the whitelist](../../screenshots/tour-en-wifi-allow.webp)

### Check the list mode

Go back to the device list. Select Block internet for the TV and include Wi-Fi. This removes the TV from both allowlists. Check the device and lists before confirming.

![Confirmation to remove the TV from the allowlist](../../screenshots/tour-en-allow.webp)

### Add the TV back

Select Restore. Check which allowlist will get the TV back. If it was removed from both lists, include Wi-Fi to restore both.

![Adding the TV back to both allowlists](../../screenshots/tour-en-rejoin.webp)

### Check the device row again

Both badges have cleared. If the TV still cannot get online, check active schedules and other filtering rules.

![The TV row after both restrictions have cleared](../../screenshots/tour-en-restored.webp)

## Give devices familiar names

### Name a mesh node

Select the pencil next to the mesh node. Enter “Study mesh node”, check the byte count and verify the device before saving.

![Nickname field with a byte counter](../../screenshots/tour-en-nickname.webp)

### Find the renamed node

This demo router supports renaming, so FengSui saves the nickname on it. Otherwise the nickname stays in FengSui. The device may move in the list. The lists under Devices use the new name too.

![The renamed node in Connected devices](../../screenshots/tour-en-renamed.webp)

### Restore the original name

Select the pencil again. When the original name is available and differs from the nickname, choose the restore option and confirm the device.

![The option to restore the device name](../../screenshots/tour-en-original.webp)

### See where the name is saved

The demo’s default router is an H168-383. Renaming is verified on it, and the name goes to the router. The dialog tells you where the name will be saved. A name marked FengSui nickname in the list is kept only in FengSui. That happens when FengSui cannot write names to that router, or did not read enough to do it. The dialog says which. On models where you can turn this write off under FengSui settings → Device, doing so means you cannot rename devices, and FengSui does not save new names either. Nicknames already in FengSui stay. Remove FengSui nickname later deletes just this local name and leaves the router unchanged. After reconnection, compare conflicting names before choosing one. After a timeout, refresh to check what was saved.

![The rename dialog says the name can be written to the router](../../screenshots/tour-en-local.webp)

## Plan access and check the network

### Pause one device for an hour

Return to the [HiLink Lab demo](https://cky008.github.io/fengsui-demo/?router=security). Turn on MAC filtering as in the first step. Under Router settings → Devices, find Access schedules and select New schedule. Pick a device, pause it for 60 minutes and check the end time. Keep FengSui running for schedules it executes.

![A test device and a 60-minute pause](../../screenshots/tour-en-schedule.webp)

### Inspect the local network

From the devices card, open **Router settings → Ports & LAN**. Start with the DHCP pool and reservations; port forwarding, UPnP mappings and SIP ALG are in the same group, and the IP and domain filters are under **Firewall**.

![The DHCP card in Router settings](../../screenshots/tour-en-lan.webp)

### Check an IP reservation

Open the reservation action on the device row. Check existing reservations, the device, its current address and the subnet. Check for conflicts before changing an address. After saving, the address may change only once the device renews its lease or reconnects.

![Device and address fields for a reservation](../../screenshots/tour-en-reservation.webp)

### Check the route to the internet

In General settings, check the connectivity option after locking. During observation, if the router is offline or reports no WAN state, the FengSui host checks external sites over HTTPS. One reachable site defers recovery. Disable this option if the host uses another uplink or VPN.

![Lock recovery and connectivity settings](../../screenshots/tour-en-wan.webp)

## Choose what to record and display

### Choose how much history to keep

Open History in FengSui settings. Compare estimated storage use and choose retention periods and categories. Review what will be removed before shortening a period.

![Retention periods and the estimated storage footprint](../../screenshots/tour-en-history.webp)

### Set your privacy preference

Open the palette in the header. Choose whether to mask details or show everything on opening the console. The eye button changes the current view, including analytics. Names in the device list and in Data analysis are not masked. Check device names and cell details before sharing screenshots.

![Privacy choices in the appearance panel](../../screenshots/tour-en-privacy.webp)

## Read the illustrated report

### Find your annual report

Open Data analysis below carrier aggregation. A shortcut at the top on desktop or on the card on phones opens this year's report in December and last year's in January.

![Annual report link on the analytics card](../../screenshots/tour-en-entry.webp)

### Open a report in any month

In Data analysis, pick a year with records. Select Year in review · 2026 next to the picker. The link shows the year you selected. Opening a report does not save a copy.

![Year picker and Year in review link at the top of Data analysis](../../screenshots/tour-en-year-link.webp)

### Start with the total

The opening card adds downloads and uploads. Check the date range and recorded days underneath. Swipe vertically, use Next or jump to a card from the contents.

![Total traffic and days recorded beside a tower at sunset](../../screenshots/tour-en-usage.webp)

### Revisit the busiest day

Compare this day with the average across recorded days. Follow the day link to inspect its hourly breakdown.

![Peak day and the link to its hourly usage](../../screenshots/tour-en-day.webp)

### Read the skyline

Starting at midnight, each building represents traffic for one hour, summed across recorded days. The brightest building marks the busiest hour. Check how many days contributed.

![A highlighted building marks the busiest hour](../../screenshots/tour-en-night.webp)

### Check the peak speed

The number beside the train is the highest sampled download rate. Compare it with the average and check its timestamp. A measured zero counts toward the average. Missing samples are excluded.

![The train card with peak speed, average and sample time](../../screenshots/tour-en-speed.webp)

### Count visiting devices

The boats card separates distinct devices seen from the most online at once. Check the longest connection time below. Online time alone cannot tell you a device’s data usage.

![Distinct devices and concurrent peak](../../screenshots/tour-en-devices.webp)

### Check time on 5G

The 5G share covers periods with a known network type. WAN uptime uses periods with a known connection state. The two can cover different amounts of time.

![The tower card with 5G share and its coverage](../../screenshots/tour-en-radio.webp)

### Go from the last card to a day

At the lighthouse, choose the detailed analysis button to look up a day. You can also use the button below the card to start again.

![The closing card and its detailed analysis button](../../screenshots/tour-en-end.webp)

### Explore the same records

Detailed analysis keeps the cover landscape and the same records. Choose a tab for charts and details. Return to the annual report to pick up where you left off.

![Usage and four summary metrics in the standalone view](../../screenshots/tour-en-details.webp)

## Choose a year and save a copy

### Open last year in January

These screenshots simulate January 2027, so Data analysis opens on 2026. The live demo uses today’s date. Choose from the available years. You can review last year if you still have its records.

![Analytics opens on the previous year in January](../../screenshots/tour-en-january.webp)

### Switch to this year

Select the current year and check the date range above the charts. This example shows only the first few days of 2027. Refresh for the latest records.

![A short date range at the start of the new year](../../screenshots/tour-en-new-year.webp)

### Review before saving

Choose the year you want to keep and select Save a copy. Check the year and what will be saved before confirming. Simply opening the report or analytics creates no copy.

![The confirmation before saving a copy](../../screenshots/tour-en-save.webp)

### Find a copy by date

You can keep several copies for one year. Choose the year, then open the saved list and check the timestamps. Reloading the demo page clears its temporary copies.

![The saved copies selector for a year](../../screenshots/tour-en-archive.webp)

### Return to the latest data

Check the timestamp while viewing a copy. Choose the latest data action to return to the retained history for that year. Deleting a copy requires confirmation and leaves other copies and the underlying history intact.

![Timestamp and actions on a saved copy](../../screenshots/tour-en-copy.webp)

## Explore the charts

### Check the date range first

Select Data analysis in the console. Check the year and dates before comparing usage, device count and WAN uptime. Gaps indicate periods without observations. They are not zeros.

![The analytics overview in the dark console](../../screenshots/tour-en-overview.webp)

### Choose a month

Select a bar to see that month’s total, downloads and uploads. In the annual highlights below, select a record to open its details.

![Downloads and uploads for the selected month of May](../../screenshots/tour-en-months.webp)

### Compare peak and average rates

Switch to Usage. Download and upload rates are measured separately. Find the sample time beside each peak and check how many samples contributed to the average.

![Peak rates, averages and sample counts under Usage](../../screenshots/tour-en-rates.webp)

### Pick a date on the calendar

Select a recorded day to open its hourly chart below. You can also choose a month to start with its busiest day. Outlined dates have a curve but no usage.

![A date selected in the usage calendar](../../screenshots/tour-en-days.webp)

### Find the busiest hour that day

Choose a bar for the hour’s total, downloads and uploads. Use the date arrows to change days. Hourly history may cover fewer days than daily totals.

![Hourly chart with the 21:00 bar selected](../../screenshots/tour-en-hours.webp)

### Compare times across the week

Each row is a weekday and each column is an hour. Select a square to see the total for that weekday and hour across recorded days.

![A usage heatmap by weekday and hour](../../screenshots/tour-en-week.webp)

### Compare network types and signal

Under Signal & WAN, the ring shows time by network type. Dots below mark average signal levels. Scroll for the lowest and highest samples and their times.

![Time by network type with signal ranges below](../../screenshots/tour-en-modes.webp)

### Read the device and cell rankings

Compare device time online with time spent on each cell combination. Data analysis always shows device names. Here the privacy mask replaces only the cell combinations with numbers. When the header eye shows details, the rankings open with them visible. In the annual report, device names are masked along with them.

![Device rankings by name, with the cell combinations masked](../../screenshots/tour-en-ranking.webp)

### Review service activity

Open Activity to review successful reads, alerts and other events. Analytics counts text messages without showing their contents.

![Read success and event counts under activity](../../screenshots/tour-en-activity.webp)
