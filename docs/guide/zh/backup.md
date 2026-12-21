---
title: 备份与恢复
description: 自检、备份、恢复数据，以及更换加密密钥。这些命令都不会连接路由器。
section: 管理
order: 18
---

烽燧的数据都在 `data/` 里，用 `DATA_ENCRYPTION_KEY` 加密。最重要的两样东西是 **`data/` 目录**和**加密密钥**：有了这两样，就能在另一台机器上原样恢复。

这两样请分开放：同时装着 `.env` 和 `data/` 的备份，谁拿到都能打开你的全部短信。`.env`（或只是那个密钥）请存到 `data/` 备份以外的地方，比如密码管理器。

下面的命令都不会登录路由器。示例以 Docker Compose 为例，容器名是 `cpe-dash`。

## 自检

检查配置、数据目录权限、守护进程是否在运行，以及每个加密文件能否用当前密钥打开。运行中也可以执行：

```bash
docker exec cpe-dash node dist/cli.js doctor
```

烽燧从不读取没有加密的数据文件：否则能写数据目录的人就能放进一个，比如带着他自己密码的控制台设置。启动时遇到这样的文件，它会改名为 `*.unreadable-<时间>` 放在一边，并发出 `DATA_QUARANTINED` 告警。如果 `doctor` 报告某个文件「stored without encryption」，而它确实是你的（早期版本写下的），就先停止守护进程再加密它：

```bash
docker compose stop cpe-dash
docker compose run --rm cpe-dash node dist/cli.js rekey --plaintext
docker compose start cpe-dash
```

因为这个原因被放在一边的文件，也用同一条命令找回。不需要输入密钥：文件用当前的 `DATA_ENCRYPTION_KEY` 加密，也不会留下未加密的副本。

## 备份

把所有加密文件连同一份 SHA-256 校验清单复制到 `data/backups/fengsui-backup-<时间>/`。运行中也可以执行：

```bash
docker exec cpe-dash node dist/cli.js backup
```

`year-reports.json` 单独加密保存已生成的年终总结，备份、恢复和更换密钥会处理它。删除历史、缩短保留时间或停记某类数据后，已有报告仍保留生成时的内容。要清除这些副本，请在「年终总结」里删除相应报告，并检查旧备份和恢复时留下的副本。

历史曲线和保留设置由同一个加密索引 `timeseries.json` 管理，数据在同目录的 `timeseries.json.part-*` 分片里。备份命令用当前密钥读索引，只复制它引用的加密文件。若恰逢落盘，会重新读取索引。备份时逐片解密、解压并核对索引。缺少分片、内容损坏或分片不匹配都会让备份失败，原有备份仍保留。使用 `--keep` 时，烽燧还会先核对其他文件能否用当前密钥解密、格式版本是否支持，再清理旧备份。**手工复制时先停服，复制整个目录。**

如果文件被占用，新设置生效后，旧分片可能仍占用磁盘空间。看到 `HISTORY_CLEANUP_PENDING` 时，烽燧会在下次保存时重试清理，重启后也会继续。如果反复出现，请检查数据卷权限和占用文件的程序。请勿手动删除分片。

`doctor`、带 `--keep` 的备份和恢复都会逐份核对加密归档里的年报。发现损坏的年报时，旧备份和待恢复的目标文件会保留。仍可省略 `--keep` 保存原件。

备份目录按文件名存放各项数据。即使配置的是不同目录，各文件名也要不同，不能占用 `manifest.json` 或历史分片名。名称冲突时，备份和恢复都会在替换任何文件前停止。数据目录为空，或待清理的备份里有本次缺失的数据文件时，`--keep` 会保留旧备份。比如年报文件整个消失时，先检查数据目录。主动删空年报后，烽燧仍保留一个有效的空文件，可以继续轮换备份。

历史索引丢失、同目录还留有分片时，烽燧会在启动时停止，避免覆盖原有索引和保留设置。`doctor` 会提示索引缺失，`backup --keep` 会保留旧备份。请保留这些分片，使用完整备份恢复。如果是第一次保存时意外中断、还没有备份，请先把所有分片一起移到另一个受保护的目录，再重新启动。省略 `--keep` 仍可备份其他文件。

解密失败后，烽燧会把文件隔离为 `*.unreadable-<时间>`。只要原目录还留有这些副本，`backup --keep` 就会在清理旧备份前停止，即使守护进程已经创建新文件。请先运行 `doctor`，用原密钥核实能否恢复。尚未恢复的副本和相关历史分片请一起另存到受保护的目录。不加 `--keep` 的备份只复制当前文件和它们引用的分片。

升级前先备份一次。新版首次成功保存时会把旧版单文件或 `state.json` 中的曲线迁移为分片，老版本无法读取新版索引。要降级，请恢复升级前的备份。恢复时会先检查每个分片，确认全部齐备且属于同一份索引，再替换本机文件。旧备份只在 `state.json` 中包含曲线时，恢复会把现有索引和分片保存在一旁，并将旧曲线写成加密单文件。即使本机还有来历不明的分片，启动时也能读出旧曲线。不含曲线的部分备份保留本机历史。缩短保留时间或清除一类记录不会改动以前的备份和恢复时留下的副本。

备份文件仍然是加密的。把它复制到另一块硬盘或另一台机器上，**密钥另外单独保存**。

每运行一次多一个文件夹。加上 `--keep <n>`，新备份写完之后只留这个文件夹里最新的 `n` 份，更早的删掉（文件夹里别的文件和文件夹不动）：

```bash
docker exec cpe-dash node dist/cli.js backup --keep 14
```

`doctor` 会说 `data/backups/` 里有几份备份、占多少空间，超过 30 份或 200 MiB 时给出警告；还会列出放在一边超过 30 天的数据文件副本（`*.before-restore-*`、`*.replaced-*`、`*.recovered-*`、`*.unreadable-*`）：确认用不着了再删，`*.unreadable-*` 要先用旧密钥试过 `rekey`。

### 每晚自动备份

`data/backups/` 里的备份和数据在同一块硬盘上，硬盘坏了或者文件夹被删，两样一起没了。用宿主机的定时任务来跑，再把备份文件夹复制到另一块硬盘。把两个路径换成你自己的：

```bash
# /etc/cron.d/fengsui-backup：每晚 03:30 备份，保留 14 份，复制到另一块硬盘
30 3 * * * root docker exec cpe-dash node dist/cli.js backup --keep 14 >/dev/null && rsync -a --delete /path/to/cpe-dash/data/backups/ /mnt/other-disk/fengsui-backups/
```

群晖上用 **控制面板 → 任务计划 → 新增 → 计划的任务 → 用户定义的脚本**，用户选 `root`，命令同上（去掉开头的 `30 3 * * * root`），目标可以是 USB 硬盘（`/volumeUSB1/usbshare/fengsui-backups/`）。`rsync --delete` 会让目标文件夹和 `data/backups/` 保持一致，所以给它一个专用的文件夹。

## 恢复

恢复要先停止守护进程：

```bash
docker compose stop cpe-dash
docker compose run --rm cpe-dash node dist/cli.js restore /app/data/backups/fengsui-backup-<时间>
docker compose start cpe-dash
```

恢复前会核对校验清单、当前密钥和数据格式；被替换的文件保留为 `*.before-restore-<时间>`。新版本写出的备份要用那个版本来恢复。

## 更换加密密钥

1. 停止守护进程：`docker compose stop cpe-dash`
2. 把 `.env` 里的 `DATA_ENCRYPTION_KEY` 改成新值。
3. 输入旧密钥（不会留在命令历史里），把所有文件改用新密钥加密：

   ```bash
   read -rs OLD && printf '%s' "$OLD" | docker compose run --rm -T cpe-dash node dist/cli.js rekey --old-key-stdin
   ```

4. 启动：`docker compose start cpe-dash`

这一步还能用旧密钥恢复因密钥不符而在启动时移到一边的 `*.unreadable-*` 文件。替换历史索引前，烽燧先用新旧密钥核对待恢复索引引用的全部分片。缺片、损坏或不匹配都会在改动文件前停止。保留两把密钥，必要时从完整备份恢复。

如果要找回的旧版 `state.json` 里还存着历史，新建的空索引会另存为 `timeseries.json.replaced-<时间>`，旧记录可以重新读取。新索引里也有记录时，恢复会在改动文件前停止。先停掉烽燧，复制整个数据目录，包含之前移到一边的文件。选一份你想保留的完整备份恢复。只想找回旧版时，可以在单独的副本里放入旧版文件和被移到一边的旧文件，去掉新索引和对应的分片，再在副本里执行 `rekey`。

如果运行期间通过 `/api/session/reset-breaker` 重载了含新密钥的配置，任一数据文件保存失败都会返回 500，熔断不会解除。此时不同文件可能仍使用不同密钥。请保留新旧密钥，检查磁盘空间和写入权限，在重启前重试重载。正常关停时，烽燧还会尝试补存未完成换密钥的年报。

## 数据打不开了

烽燧启动时如果某个文件解不开（密钥改错了、文件损坏，或者文件没有加密，见上文），会把它改名为 `*.unreadable-<时间>` 放在原处，然后发出 `DATA_QUARANTINED` 告警，**不会删除**。找回旧密钥后用上面的 `rekey` 恢复即可。
