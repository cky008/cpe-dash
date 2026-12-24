---
title: Backup and restore
description: Run diagnostics, back up, restore data, and change encryption keys. None of these commands connect to the router.
section: Manage
order: 18
---

FengSui stores all its data in `data/`, encrypted with `DATA_ENCRYPTION_KEY`. The two most critical items are the **`data/` directory** and your **encryption key**: with both, you can restore everything on another machine exactly as it was.

Keep them apart: a backup that holds both `.env` and `data/` opens all your messages to whoever gets it. Back up `.env` (or just the key) somewhere other than the backup of `data/`, such as a password manager.

None of the commands below log in to the router. The examples assume Docker Compose and a container named `cpe-dash`.

## Run diagnostics

Check your configuration, data directory permissions, daemon process status, and whether each encrypted file can be opened with the current key. You can run this command while the service is running:

```bash
docker exec cpe-dash node dist/cli.js doctor
```

FengSui never reads a data file stored without encryption: anyone able to write the data directory could otherwise plant one, such as console settings with a password of their own. At startup it moves such a file aside as `*.unreadable-<time>` and raises the `DATA_QUARANTINED` alert. If `doctor` reports a file "stored without encryption" and it is yours (written by an early version), encrypt it with the daemon stopped:

```bash
docker compose stop cpe-dash
docker compose run --rm cpe-dash node dist/cli.js rekey --plaintext
docker compose start cpe-dash
```

The same command brings back a file moved aside for that reason. You do not type a key: the file is encrypted under the current `DATA_ENCRYPTION_KEY`, and no unencrypted copy is kept.

## Back up data

Copy all encrypted files along with a SHA-256 verification manifest to `data/backups/fengsui-backup-<time>/`. You can run this command while the service is running:

```bash
docker exec cpe-dash node dist/cli.js backup
```

`year-reports.json` stores saved year-in-review reports in a separate encrypted file. Backup, restore and rekey include it. Clearing history, shortening retention or disabling a category leaves existing reports intact. To remove those copies, delete the reports under **Data analysis** and check earlier backups and copies kept during restoration.

FengSui stores the history policy and an encrypted index in `timeseries.json`. Its encrypted parts sit beside it as `timeseries.json.part-*`. The backup command uses the current key to read the index and copies the files it names. It retries if the daemon replaces the index during the copy. Each copied part must decrypt, decompress and match the index. If a part is missing or damaged, the backup stops and earlier copies stay in place. With `--keep`, FengSui also checks the other stores against the current key and supported formats before pruning. **For a manual copy, stop the daemon first and copy the entire directory.**

If a file is busy, the new policy can take effect while old encrypted files still occupy space. `HISTORY_CLEANUP_PENDING` means FengSui will retry at the next save, even after a restart. Check the data volume’s permissions and any process holding the files open. Do not remove individual parts by hand.

`doctor`, `backup --keep` and `restore` check each year report inside its encrypted archive. A damaged report stops pruning or replacement. You can still copy the original archive by omitting `--keep`.

A backup stores all files in one directory. Choose distinct file names even for stores configured in different directories. The names `manifest.json` and the history part names are reserved. Backup and restore stop before replacing files when names clash. If there are no stores or a store in a backup due for deletion is missing from this run, `--keep` leaves earlier backups intact. If the year report archive disappears, check the data directory. Deleting all reports through the console leaves a valid empty archive, so backups can still rotate.

After a file rename, `--keep` checks each earlier manifest against the new backup. A missing store name or an unreadable manifest stops pruning. Rotating history parts can change names. Make a new backup without `--keep`, verify the migration and move the complete older backups to a separate protected directory before resuming automatic pruning.

Earlier versions stored curves inside `state.json`. When the current data directory has neither that embedded history nor an index, `backup --keep` preserves earlier copies that contain or may contain the only curves, including copies it cannot open with the current key. An explicitly saved empty index counts as a valid replacement.

When only unindexed parts remain, `rekey` first publishes a readable index from recoverable embedded curves. If it cannot do so, it stops before replacing the state or consuming a recovery copy. Keep the unindexed parts for separate recovery.

If the history index is missing while its directory still contains history parts, FengSui stops at startup to avoid replacing the missing index and retention settings. `doctor` reports the problem and `backup --keep` preserves older backups. Keep the parts and restore a complete backup. If the very first save was interrupted and there is no backup, move the parts together to a separate protected directory before starting fresh. A backup without `--keep` can still save the other stores.

After a failed decryption, FengSui sets the affected file aside as `*.unreadable-<time>`. While such copies remain beside the stores, `backup --keep` stops before pruning, even if the daemon has created fresh files. Run `doctor` and check recovery with the original key. Keep any unresolved copies and history parts together in a separate, protected directory. A backup without `--keep` copies only the active files and their referenced parts.

Back up before upgrading. The first successful save migrates a single history file or the samples in `state.json`. To downgrade, restore the pre-upgrade backup. Earlier releases cannot read the new index. The same goes for a history kept longer than an earlier release allows (1.12.0 allows 24 hours of five-second and 720 hours of minute readings): that release stops at start with an error, leaves the files as they are, and does not restore a backup made that way. A long history has many files, so restoring it or changing its key can take a few minutes: let it finish. Restore checks that every part belongs to the index and is present before replacing anything. When an older backup has its curves only in `state.json`, restore sets the current index and parts aside and publishes the embedded curves in the encrypted single-file format. Startup can read them even if unrelated parts remain on disk. A partial backup without any curves leaves the current history in place. Shorter retention and erasure leave old backups and files set aside by restore intact.

Backup files remain encrypted. Copy the backup directory to another drive or machine, and **store the key separately**.

Each run adds a folder. Add `--keep <n>` to delete all but the newest `n` backups in that folder once the new one is complete (other files and folders there are left alone):

```bash
docker exec cpe-dash node dist/cli.js backup --keep 14
```

`doctor` says how many backups are in `data/backups/` and how much space they take, and warns once there are more than 30 or more than 200 MiB. It also lists copies of the data files kept aside for more than 30 days (`*.before-restore-*`, `*.replaced-*`, `*.recovered-*`, `*.unreadable-*`): delete them once nothing needs them, but keep an `*.unreadable-*` copy until you have tried `rekey` with the old key.

### Back up every night

A backup in `data/backups/` is on the same disk as the data, so a failed disk or a deleted folder takes both. Run it from the host's scheduler and copy the folder to another disk. Replace both paths with your own:

```bash
# /etc/cron.d/fengsui-backup: every night at 03:30, keep 14 backups, copy them to another disk
30 3 * * * root docker exec cpe-dash node dist/cli.js backup --keep 14 >/dev/null && rsync -a --delete /path/to/cpe-dash/data/backups/ /mnt/other-disk/fengsui-backups/
```

On a Synology NAS, use **Control Panel → Task Scheduler → Create → Scheduled Task → User-defined script**, run as `root`, with the same command (without the `30 3 * * * root` part), and a destination such as a USB disk (`/volumeUSB1/usbshare/fengsui-backups/`). `rsync --delete` makes the destination folder match `data/backups/`, so give it a folder of its own.

## Restore data

Stop the daemon before restoring data:

```bash
docker compose stop cpe-dash
docker compose run --rm cpe-dash node dist/cli.js restore /app/data/backups/fengsui-backup-<time>
docker compose start cpe-dash
```

Before restoring, FengSui verifies the manifest, current key, and data format. Replaced files are preserved as `*.before-restore-<time>`. Backups written by newer versions must be restored using that version.

## Change the encryption key

1. Stop the daemon: `docker compose stop cpe-dash`
2. Update `DATA_ENCRYPTION_KEY` in `.env` with the new value.
3. Provide the old key (it will not remain in your command history) to re-encrypt all files with the new key:

   ```bash
   read -rs OLD && printf '%s' "$OLD" | docker compose run --rm -T cpe-dash node dist/cli.js rekey --old-key-stdin
   ```

4. Start the daemon: `docker compose start cpe-dash`

FengSui can also recover `*.unreadable-*` files moved aside at startup because of a key mismatch. Before replacing a history index, it verifies every part referenced by the replacement with the current or previous key. A missing, damaged or mismatched part stops the rotation before any store changes. Keep both keys and restore a complete backup if needed.

If a recovered `state.json` still contains history, an empty new index is saved as `timeseries.json.replaced-<time>` so those samples can be read again. If the new index has its own data, recovery stops before changing files. With the daemon stopped, keep a separate copy of the entire data directory, including the files set aside. Restore a complete backup of the generation you want. To recover only the old installation, run `rekey` in a separate copy containing the old stores and their set-aside files, without the new history index or its parts.

If you reload a changed key through `/api/session/reset-breaker` while FengSui is running, a failed save returns 500 and leaves the breaker in place. Some files may still use the old key. Keep both keys, check free space and write permissions, then retry the reload before restarting. A graceful shutdown also retries any pending key change for year reports.

## If data cannot be opened

If FengSui cannot decrypt a file at startup (due to a typo in the key, file corruption, or a file stored without encryption, see above), it renames the file to `*.unreadable-<time>` in place and triggers a `DATA_QUARANTINED` alert. It **never deletes** your files. Once you locate the original key, restore your data using the `rekey` procedure above.

<a id="settings-unreadable"></a>

**If the file is `settings.json`**, FengSui imports the router connection, the console password and the tokens from `.env` again, as on a first start. Check the permissions and the expiry under FengSui settings → Tokens & AI:

- The imported `API_TOKEN` has all four permissions and never expires, even if it had an expiry, had expired or had been revoked before. Without an `API_TOKEN`, FengSui uses `CPE_PASSWORD`.
- The token's row may say that it can do more through MCP now. Its "Before" goes by the old switches in `.env`, which may differ from what you had set in the console.
- Tokens you made in the console are in the file that cannot be opened, and do not work until it is recovered.
