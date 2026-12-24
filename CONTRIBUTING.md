# Contributing / 参与贡献

Thanks for helping. FengSui runs next to a router a household depends on, so changes are held to a high bar:
every change comes with tests, and nothing real (passwords, phone numbers, captures) ever enters the repository.

感谢参与。烽燧管理的路由器往往是一家人的上网出口，所以改动的门槛比较高：每个改动都要有测试，任何真实信息（密码、手机号、抓包）都不能进入仓库。

## Before you start / 开始之前

- **Bug or idea:** open an issue first for anything bigger than a small fix, so we can agree on the approach.
- **Another router model or brand:** file a device report (Issues → New issue → Device compatibility report). It helps more than a pull request at first; how a report is registered is under [Registering a device report](#registering-a-device-report--登记设备报告).
- **Security problem:** do not open an issue. Follow [SECURITY.md](SECURITY.md).
- **Conduct:** everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

- **缺陷或想法**：比小修复大的改动，请先开 Issue 商量做法。
- **其他型号与品牌**：先提交设备兼容性报告（Issues → New issue → 设备兼容性报告），这比直接提 PR 更有帮助。
- **安全问题**：不要开 Issue，请按 [SECURITY.md](SECURITY.md) 私下报告。
- **行为准则**：所有参与者都遵守[行为准则](CODE_OF_CONDUCT.md)。

## Set up / 开发环境

You need Node.js 22.12 or later (the daemon and the dev tools alike; CI runs the gate on exactly 22.12.0). You do not need a router: the demo runs the real daemon against a mock router in the same process.

需要 Node.js 22.12 或更高版本（守护进程和开发工具都是；CI 正好在 22.12.0 上跑门禁）。不需要路由器：演示环境在同一个进程里用 Mock 路由器运行真实的守护进程。

The gate also needs Python 3.8+ (`python3`) for the standalone issue-reporting tools. Their tests run against local fixtures and a loopback server.

完整门禁还需 Python 3.8 或更高版本（`python3`），用于测试给报告人的独立脚本；这些测试使用本机夹具与回环服务。

```bash
npm ci
npm run demo        # console at http://127.0.0.1:18484, no .env, no network
                    # DEMO_MCP_WRITES=true gives its token every permission: the AI agent tools that change the router too (mock router only)
npm run check       # the gate, below (needs Chrome or Chromium for the browser tests; set CHROME_PATH if it is elsewhere)
npm run test:ui     # the browser tests on their own (builds the console first)
npm run build:docs  # the documentation site, into dist/site
npm run build:mcpb  # the Claude Desktop extension, into dist/fengsui-<version>.mcpb, and its MCP Registry entry, dist/server.json
npm run brand:icon  # redraw the extension's icons (mcpb/) after changing web/brand/logo.svg
```

`npm run check` runs, and stops at the first failure:

1. `npm run typecheck` → strict TypeScript for the daemon, scripts, tests and the console
2. `npm run lint` → oxlint with type information over the whole repository, no warnings and no errors: a promise
   neither awaited nor marked `void`, an await of something that is not a promise, a `switch` that misses a case of
   its union, a value import used only as a type and an import cycle all fail it (the rules, and why each one that is
   off is off, are in `.oxlintrc.json`)
3. `npm run build:web` → builds the console; more than 340 KiB gzip fails, as in CI, releases and the Docker build
4. `npm run test:coverage` → every test offline, with statements, lines, functions and branches at 90 % or more; a failure the
   test runner leaves out of its report still fails the gate, and the count must stay at or above the floor in
   `scripts/test-count-reporter.ts` (raise it when you add tests)
5. `npm run test:browser` → the browser tests in `test/ui/`: headless Chrome against the console just built, the real
   daemon and mock routers (count checked against the same floor)
6. `npm run audit:secrets` → scans the working tree and the whole git history for secrets, device identifiers, phone numbers and `.js` files

## Rules / 规则

1. **Tests first.** Write a test that fails, then the change that makes it pass. Tests use `node:test` and the mock
   routers in `test/helpers/`; they never talk to a real router. Coverage stays at 90 % or more.
2. **Strict TypeScript only.** No `.js` files, no `any`, no `@ts-ignore`.
3. **No runtime dependencies.** The daemon uses Node.js built-ins only. Build and test tools go in `devDependencies`.
4. **One router session at a time.** Everything that talks to the router goes through `MutexSessionScheduler`; never
   create a session client of your own or log in on your own.
5. **Placeholders only.** Use the RFC documentation addresses, the placeholder IMEI / IMSI / phone numbers and the
   synthetic cell listed in [`AGENTS.md`](AGENTS.md). Never commit `.env`, `data/`, HAR or pcap files, or values copied
   from your own router (that includes PCI and frequency numbers: they can locate a cell site).
6. **`npm run check` must pass** before you open a pull request; it also runs the browser tests and the secret scan over the full history.
7. **A new feature is registered once.** Add its record to the capability registry, [`src/features.ts`](src/features.ts) (read or write, its column in Supported devices and its name there, where it is read or which writes are filed under it); then name it in the facts of the brand that implements it (`src/router-family.ts`) and give it its two console labels (`feature_<name>` in `web/src/i18n/settings.ts`, Chinese and English; a missing one fails the typecheck). The write gate, the table, the device report, FengSui settings → Device and the agent test take it from there.
8. **A data file's format number changes with its meaning.** Each encrypted file in `data/` carries a format number (`schemaVersion`, `format` or `version`). Adding a field that an older version reads harmlessly keeps it; changing what a field means, removing one or restructuring the file raises it by one, with a migration in the store's `load()` and the new number in `dataFiles()` of `src/maintenance.ts`, so an older version refuses the file instead of misreading and overwriting it. `test/data-upgrade.test.ts` opens the data every release wrote (`test/fixtures/data/`, made by `scripts/data-fixture.ts` at each release).

1. **先写测试**：先写一个失败的测试，再写让它通过的改动。测试使用 `node:test` 和 `test/helpers/` 里的 Mock 路由器，绝不连接真实路由器。覆盖率保持 90% 以上。
2. **只用严格 TypeScript**：不要 `.js` 文件，不要 `any`，不要 `@ts-ignore`。
3. **零运行时依赖**：守护进程只用 Node.js 内置模块，构建和测试工具放进 `devDependencies`。
4. **同一时刻只有一个路由器会话**：所有访问路由器的代码都经过 `MutexSessionScheduler`，不要另建会话客户端，也不要自行登录。
5. **只用占位值**：使用 [`AGENTS.md`](AGENTS.md) 列出的 RFC 文档地址、占位 IMEI / IMSI / 手机号和合成小区。绝不提交 `.env`、`data/`、HAR 或 pcap 文件，也不要提交从自己路由器复制的数值（包括 PCI 和频点：它们能定位到具体基站）。
6. **提 PR 之前 `npm run check` 必须通过**，它也会跑浏览器测试、扫描完整的 Git 历史。
7. **新功能只登记一次**：在能力登记表 [`src/features.ts`](src/features.ts) 里加它的一条记录（读或写、在「支持的设备」表的哪一列和列里的叫法、在哪里读或哪些写操作归到它名下），再在实现它的品牌的事实里（`src/router-family.ts`）列上它的名字，给控制台加它的中英文名字。写闸门、表、设备报告、「烽燧设置 → 设备」和智能体测试都从登记表取。
8. **数据文件的含义变了，格式号就跟着变**：`data/` 里每个加密文件带一个格式号（`schemaVersion`、`format` 或 `version`）。只加旧版本读到也无害的字段，格式号不变；改了字段的含义、删了字段或换了结构，就把它加 1，在 store 的 `load()` 里写迁移，并改 `src/maintenance.ts` 的 `dataFiles()` 里的当前值，这样旧版本会拒绝读取，而不是读错再覆盖。`test/data-upgrade.test.ts` 打开每个已发布版本写出的数据（`test/fixtures/data/`，每次发版由 `scripts/data-fixture.ts` 生成）。

## Registering a device report / 登记设备报告

When an issue's device report shows a feature working on a real router, record it so that its cell under
[Supported devices](docs/guide/en/supported-devices.md) turns into ✓.

1. **What counts.** Use the report's `checks`. A read counts when its `result` is `works` (the router answered its
   section with data). A write counts when its `result` is `works`: the latest write of that feature in the report's
   write record (`writes`) read back as written (`readback: "match"`), or, for a write with nothing to read back (a search for networks, a USSD code the operator answered), the router took it (`readback: "accepted"`). `failed` and `untested` do not count, and
   neither does a sentence in the issue without a report behind it. The per-item summary that one of our
   retest kits (`issue-tests/`) prints from the reports counts too, where we asked the reporter to keep the full
   reports on their machine: say in `docs/dev/sources.md` that this is what the entry rests on.
2. **What to change.**
   - Add one entry per feature to `VERIFIED_FEATURES` in [`src/firmware.ts`](src/firmware.ts): `family` from the
     report's `access.family`, `model` and `softwareVersion` from `identity`, `feature` and `access` from the line in
     `checks`, and the issue number. The feature is named as the capability registry
     ([`src/features.ts`](src/features.ts)) names it, and a write must be one FengSui implements for that brand
     (`ROUTER_FAMILY_FACTS[family].writes`); `test/features.test.ts` and `test/verified-features.test.ts` check it.
     A Pinsu router names no model: its report's `identity.model` is `Pinsu`, the name of the Pinsu table's row for
     every such router, so the entry's `model` is `Pinsu` as well.
   - `securitySwitches` is UPnP, the DMZ and the firewall in one feature, and its `checks` line does not say which was
     switched. Look at the `endpoints` of its rows in `writes` (`/api/security/upnp`, `/api/security/dmz`,
     `/api/security/firewall-switch`). Unless all three read back as written, name the ones that did, for example
     `switches: ["upnp"]`. The cell is then △, and a change with any other switch in it stays experimental.
   - Add a test that names the entry: the model's cell in `supportedDevicesSection` is ✓, and
     `DeviceAccess.writeState` answers `verified` for a write.
   - Add a line to `CHANGELOG.md` under `[Unreleased]` with the issue number (`#41`), and no name.
   - Run `npm run docs:sync` to regenerate the tables between `<!-- devices:begin -->` and `<!-- devices:end -->` in
     `docs/guide/{zh,en}/supported-devices.md` from `supportedDevicesSection` (`test/device-catalog.test.ts` fails until
     they match). A model the catalog does not have gets its row from the entry; add it to `DEVICE_CATALOG` in
     [`src/device-catalog.ts`](src/device-catalog.ts) with its form and section if you know them.
   - A report that shows a feature not working on a model goes into `UNSUPPORTED_FEATURES` in the same file, the same
     way, and its cell turns into —.
   - In Verified devices, name the model, tested firmware and the features that worked. Update the counts in both languages.
     The console and `verifiedFeatureReports` use the entries directly. A partial report does not belong in `VERIFIED_FIRMWARE`.
   - **When every feature FengSui implements on the model is registered** (each verified, or reported missing on the
     router), the model counts as verified (`isReportVerifiedModel`): the console and the table call it verified, with
     no further check. In the same commit, name it wherever the docs say which routers FengSui is verified on;
     `test/verified-features.test.ts` lists those files and fails until each names it.
3. **When it shows.** The table on the documentation site follows the push to `main`. The console shows the feature as
   verified (and drops "never checked on a real router" from its confirmation) from the next release.
4. **The issue.** Once the release that carries the entries is out, comment on the issue with the commit and the
   release, and close it as completed. The `device-report` label keeps closed reports findable as examples; a report
   that registered nothing (every feature `untested`, say) gets a comment saying what was missing, and stays open.

当 issue 里的设备报告显示某项功能在真机上可用时，把它登记进代码，[支持的设备](docs/guide/zh/supported-devices.md)里那一格就会变成 ✓。

1. **什么样的报告算数**：看报告里的 `checks`。读取项的 `result` 是 `works`（路由器回答了这个读取项，并且有数据）才算；写入项的 `result` 是 `works` 才算，也就是写入记录（`writes`）里这个功能最近一次写入回读一致（`readback: "match"`），没有可回读内容的写入（搜网、运营商有应答的 USSD）是路由器收下了（`readback: "accepted"`）。`failed`、`untested` 不算；issue 里只有文字、没有报告支撑的也不算。我们的复测工具（`issue-tests/`）从报告整理出的逐项摘要也算，前提是我们请报告人把完整报告留在本机；登记时在 `docs/dev/sources.md` 里写明依据是摘要。
2. **登记要改哪里**：
   - 在 [`src/firmware.ts`](src/firmware.ts) 的 `VERIFIED_FEATURES` 里每个功能加一条：`family` 取报告的 `access.family`，`model` 和 `softwareVersion` 取 `identity`，`feature` 和 `access` 取 `checks` 里那一行，再写上 issue 编号。功能名就是能力登记表（[`src/features.ts`](src/features.ts)）里的名字；写入项必须是烽燧在这个品牌上实现了的（`ROUTER_FAMILY_FACTS[family].writes`），`test/features.test.ts` 和 `test/verified-features.test.ts` 会检查。品速路由器不报告型号：报告里 `identity.model` 是 `Pinsu`，也就是品速表里代表这类路由器的那一行，所以 `model` 照写 `Pinsu`。
   - `securitySwitches` 一项管着 UPnP、DMZ 和防火墙，`checks` 那一行看不出改的是哪个。要看 `writes` 里这几条的 `endpoints`（`/api/security/upnp`、`/api/security/dmz`、`/api/security/firewall-switch`）。三个没有都回读一致时，写明一致的是哪几个，比如 `switches: ["upnp"]`。那一格是 △，带上其他开关的改动仍是实验性写入。
   - 补一个测试点名这一条：这个型号在 `supportedDevicesSection` 里那一格是 ✓；写入项的 `DeviceAccess.writeState` 返回 `verified`。
   - 在 `CHANGELOG.md` 的 `[Unreleased]` 下加一行，写上 issue 编号（如 `#41`），不写人名。
   - 运行 `npm run docs:sync`，用 `supportedDevicesSection` 重新生成 `docs/guide/{zh,en}/supported-devices.md` 里 `<!-- devices:begin -->` 与 `<!-- devices:end -->` 之间的表（不一致时 `test/device-catalog.test.ts` 会失败）。清单里没有的型号会按这条登记自动多出一行；知道它的形态和品牌的话，也把它加进 [`src/device-catalog.ts`](src/device-catalog.ts) 的 `DEVICE_CATALOG`。
   - 报告显示某项功能在某个型号上不能用的，照同样的方式登记进同一个文件里的 `UNSUPPORTED_FEATURES`，那一格变成 —。
   - 在「已验证设备」中写明型号、实测固件和确认过的功能，两种语言的数量一起更新。控制台与 `verifiedFeatureReports` 直接使用登记结果。只确认部分功能的报告不加入 `VERIFIED_FIRMWARE`。
   - **一个型号上烽燧实现的每项功能都登记过**（都验证过，或报告为路由器没有这项功能）时，它就算验证过的型号（`isReportVerifiedModel`）：控制台和表里都称它为验证过的型号，不需要另外核对。同一个提交里，把它写进所有说明「烽燧在哪些路由器上验证过」的地方；`test/verified-features.test.ts` 列出了这些文件，没写全会失败。
3. **什么时候生效**：文档站上的表在推到 `main` 后随文档站更新；控制台里显示「已验证」（确认框也不再提示「没有在真机上验证过」）要等下一个版本。
4. **issue 怎么处理**：带着这些登记的版本发布后，在 issue 里留言写明提交和版本，再以「已完成」关闭。`device-report` 标签让关闭的报告仍能当作样例找到；什么都没能登记的报告（比如每项都是 `untested`），留言说明缺了什么，保持打开。

## Commits and pull requests / 提交与 PR

- Commit messages follow Conventional Commits: `fix(sms): keep the draft when sending fails`.
  Types: `feat`, `fix`, `refactor`, `security`, `test`, `docs`, `chore`, `ci`.
- Keep a pull request to one change. Update `CHANGELOG.md` under `[Unreleased]`, and the user guide in both languages
  (`docs/guide/en`, `docs/guide/zh`) when behaviour changes.
- Some parts of the guide are generated from the code: the tables of Supported devices and the routes, live events
  and error codes of the API reference. A new REST route, MCP tool or Telegram command is one record in the operation
  registry ([`src/operations/`](src/operations/registry.ts)), with its one-line description in each language and its
  example body; a new SSE event or error code needs its line in [`scripts/api-reference.ts`](scripts/api-reference.ts).
  Then run `npm run docs:sync` (`test/api-reference.test.ts` fails until the pages match the code). Everything around those blocks is written by
  hand. The developer notes are in [`docs/dev/`](docs/dev/README.md).
- Signed commits are welcome
  ([how to sign commits](https://docs.github.com/en/authentication/managing-commit-signature-verification/signing-commits))
  but not required: pull requests are squash-merged on GitHub.
- **Contributor Licence Agreement.** Before your first pull request is merged, you sign the short
  [Contributor Licence Agreement](CLA.md): a bot comments on the pull request with a link, and you sign once with your
  GitHub account. You keep the copyright in your contribution; the agreement lets the author license it together with
  the rest of FengSui, under the project's licence ([PolyForm Noncommercial 1.0.0](LICENSE)) and under separate
  commercial licences.

- 提交信息遵循 Conventional Commits，例如 `fix(sms): keep the draft when sending fails`。类型：`feat`、`fix`、`refactor`、`security`、`test`、`docs`、`chore`、`ci`。
- 一个 PR 只做一件事。在 `CHANGELOG.md` 的 `[Unreleased]` 下记录改动；行为有变化时同步更新中英文用户指南（`docs/guide/zh`、`docs/guide/en`）。
- 指南里有几部分由代码生成：「支持的设备」的表，以及「API 参考」的接口、实时事件和错误码三张表。新的 REST 路由、MCP 工具或 Telegram 指令是操作登记（[`src/operations/`](src/operations/registry.ts)）里的一条记录，中英说明和示例请求体都写在记录里；新的 SSE 事件或错误码在 [`scripts/api-reference.ts`](scripts/api-reference.ts) 里写一句中英说明。然后运行 `npm run docs:sync`（页面和代码不一致时 `test/api-reference.test.ts` 会失败）。这些块以外的内容都是手写的。开发者文档在 [`docs/dev/`](docs/dev/README.md)。
- 欢迎签名提交（[如何签名提交](https://docs.github.com/zh/authentication/managing-commit-signature-verification/signing-commits)），但不强制：PR 在 GitHub 上压缩合并。
- **贡献者许可协议**：第一个 PR 合并之前，需要签一份简短的[贡献者许可协议](CLA.md)：机器人会在 PR 下留言给出链接，用 GitHub 账号签一次即可。贡献的版权仍然归你；协议让作者可以把它和烽燧其余部分一起授权，既按本项目的许可证（[PolyForm Noncommercial 1.0.0](LICENSE)），也可以单独做商业授权。
