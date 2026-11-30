# 发版

发版（版本号、标签、镜像）是单独的决定，不随里程碑自动发生（[`AGENTS.md`](../../AGENTS.md) 第 3 节）。这一页写的是决定发版之后的顺序；脚本把能固定的步骤固定下来，最后的推送由人来做。

## 一条命令准备好

在干净的 `main` 上（`git pull` 之后，`CHANGELOG.md` 的 `[Unreleased]` 已写好这一版的改动）：

```bash
node --experimental-strip-types scripts/release.ts 1.9.7
```

[`scripts/release.ts`](../../scripts/release.ts) 依次：

1. 检查工作区干净、当前在 `main`，版本号是 `X.Y.Z` 而且比 `package.json` 里的新，`[Unreleased]` 至少有一条改动。
2. 把版本号写进四处：`package.json`、`package-lock.json`（顶层和 `packages[""]`）、`src/version.ts`、`docs/dev/api.md` 里 `/api/health` 的 `version` 一行。
3. 在 `CHANGELOG.md` 里把 `[Unreleased]` 下的内容变成 `## [1.9.7] — <今天>`，留下一个空的 `[Unreleased]`；文件末尾的链接定义改成 `[Unreleased]: …/compare/v1.9.7...HEAD`，并加上 `[1.9.7]: …/compare/v1.9.6...v1.9.7`。
4. `npm run build:web`，重拍截图（`npm run screenshots`，需要本机的 Chrome）。
5. 跑完整门禁 `npm run check`。
6. 提交 `release: v1.9.7`，打签名标签 `v1.9.7`。
7. 打印推送命令，不推送。

任何一步失败，脚本就停下，已经改过的文件留在工作区，看清楚原因后可以 `git checkout -- .` 重来。

## 推送

检查提交（`git show --stat`）之后：

```bash
git push origin main v1.9.7
```

推送标签之后，[`release.yml`](../../.github/workflows/release.yml) 先在第一个任务里核对：标签与 `package.json`、`package-lock.json`、`src/version.ts` 的版本一致，`CHANGELOG.md` 有这一版的段落；不一致就在推任何镜像之前失败。随后跑门禁，推多架构镜像（`:1.9.7`、`:1.9`、`:1`、`:latest`），打 Claude Desktop 扩展，写 Release 说明并附上扩展和快速开始用的 `docker-compose.yml`、`env.example`（由 [`scripts/release-assets.ts`](../../scripts/release-assets.ts) 核对它们跟的是最新发布版，原样附上），再登记到 MCP Registry。发布成功之后，[`demo-pages.yml`](../../.github/workflows/demo-pages.yml) 用这次发布构建的提交更新在线演示。

只发正式版：触发条件是 `v<数字>.<数字>.<数字>`，`v2.0.0-rc.1` 这样的预发布标签不会启动发布。手动运行发布工作流只跑门禁、打扩展，不推镜像。

## 失败了怎么办

- **第一个任务失败**（版本或 CHANGELOG 不一致）：什么都没发出去。删掉远端和本地的标签（`git push origin :refs/tags/v1.9.7 && git tag -d v1.9.7`），改好后重新跑脚本或补一个提交，再打标签。
- **镜像已经推出、之后的任务失败**：镜像标签不要删（用户可能已经拉了）。修好之后发下一个补丁版本，而不是重打同一个标签。
