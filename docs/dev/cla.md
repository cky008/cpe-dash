# 贡献者许可协议的签署设置

[`CLA.md`](../../CLA.md) 是贡献者许可协议：贡献者保留版权，同时授予作者可再许可的权利，商业授权才能涵盖他们的代码。贡献者在 PR 上用 [CLA Assistant](https://cla-assistant.io)（SAP 免费托管的服务）签署，用 GitHub 账号点一次同意即可。下面是仓库主人要做的一次性设置，以及之后改协议时要做的事。

截至 2026-11-30，仓库里只有 cky008 和 dependabot 的提交，所以没有需要补签的旧贡献。

## 一次性设置

1. **把协议放进 Gist。**CLA Assistant 只从 GitHub Gist 读协议文本。在 https://gist.github.com 新建一个 Gist，文件名 `CLA.md`，内容整份复制仓库里的 [`CLA.md`](../../CLA.md)。公开或私密都可以。
2. **登录 CLA Assistant。**在 https://cla-assistant.io 用 GitHub 账号登录，按提示安装它的 GitHub App（README 推荐用 App，而不是旧的 OAuth 授权，API 限额更宽裕），只授权 `cky008/cpe-dash` 一个仓库就够了。
3. **关联仓库和协议。**点 Configure CLA，仓库选 `cky008/cpe-dash`，协议选第 1 步的 Gist，然后 Link。
4. **免签名单。**编辑这个关联，在免签的用户名里填 `cky008` 和 `*[bot]`：作者不需要给自己签，Dependabot 这类机器人也签不了。
5. **（可选）设为必需检查。**CLA Assistant 会在每个 PR 上报一个状态（名字一般是 `license/cla`，以第一个 PR 的检查列表为准）。想让没签的 PR 合并不了，就在仓库的规则集里把它加进必需的状态检查。

设置好后，外部贡献者第一次提 PR，机器人会在 PR 下留言请他签；签过之后的 PR 不再问。在 CLA Assistant 的面板里能看到每个版本有谁签过。

## 改协议时

1. 改仓库里的 `CLA.md`，把 `Version` 加一，中文说明同步改，`CHANGELOG.md` 记一笔。
2. 合并后，把同样的内容更新到 Gist。CLA Assistant 看到 Gist 变了，会请之前签过的人在下一个 PR 上签新版本。

仓库里的 `CLA.md` 和 Gist 必须一致：贡献者在 PR 上签的是 Gist 里的版本。

这些是常见做法，不是法律意见；要和公司谈大额商业授权时，可以请律师看一下协议文本。
