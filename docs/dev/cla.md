# 贡献者许可协议的签署设置

[`CLA.md`](../../CLA.md) 是贡献者许可协议：贡献者保留版权，同时授予作者可再许可的权利，商业授权才能涵盖他们的代码。贡献者在 PR 上用 [CLA Assistant](https://cla-assistant.io)（SAP 免费托管的服务）签署，用 GitHub 账号点一次同意即可。下面是仓库主人要做的一次性设置，以及之后改协议时要做的事。

截至 2026-11-30，仓库里只有 cky008 和 dependabot 的提交，所以没有需要补签的旧贡献。

## 一次性设置

1. **把协议放进 Gist。**CLA Assistant 只从 GitHub Gist 读协议文本。在 https://gist.github.com 新建一个 Gist，文件名 `CLA.md`，内容整份复制仓库里的 [`CLA.md`](../../CLA.md)。公开或私密都可以。
2. **装 GitHub App，再登录面板。**先在 https://github.com/apps/cla-assistant 安装它的 GitHub App，只选 `cky008/cpe-dash` 一个仓库：以后在 PR 上留言、打状态的是它（README 推荐装，API 限额更宽裕）。登录 https://cla-assistant.io 不会提示安装 App，而是旧的 OAuth 授权：读写 Gist、读写 webhook 和提交状态、读组织和邮箱，**范围是整个账号**，进面板必须给；组织旁边的 Grant 不用点。第 4 步做完、App 能打状态（第 6 步）之后就撤销它。
3. **关联仓库和协议。**点 Configure CLA，仓库选 `cky008/cpe-dash`，协议选第 1 步的 Gist，然后 Link。
4. **免签名单。**编辑这个关联，在免签的用户名里填 `cky008` 和 `*[bot]`：作者不需要给自己签，Dependabot 这类机器人也签不了。
5. **（可选）设为必需检查。**CLA Assistant 会在每个 PR 上报一个状态 `license/cla`。想让没签的 PR 合并不了，就在仓库的规则集里把它加进必需的状态检查；没有经过 PR、没有这个状态的提交也会被挡，直接推 `main` 前先想好。
6. **撤销 OAuth 授权。**打开 `https://cla-assistant.io/check/cky008/cpe-dash?pullRequest=<PR 号>` 让它重查一个开着的 PR（浏览器会跳回 GitHub 首页），确认 `license/cla` 的创建者是 `cla-assistant[bot]`，再到 GitHub 的 Settings → Applications → Authorized OAuth Apps 撤销 CLA assistant（Installed GitHub Apps 里的那个留着），然后再重查一次。以后要进面板改设置，重新登录授权，改完再撤。

设置好后，外部贡献者第一次提 PR，机器人会在 PR 下留言请他签；签过之后的 PR 不再问。在 CLA Assistant 的面板里能看到每个版本有谁签过。

## 改协议时

1. 改仓库里的 `CLA.md`，把 `Version` 加一，中文说明同步改，`CHANGELOG.md` 记一笔。
2. 合并后，把同样的内容更新到 Gist。CLA Assistant 看到 Gist 变了，会请之前签过的人在下一个 PR 上签新版本。

仓库里的 `CLA.md` 和 Gist 必须一致：贡献者在 PR 上签的是 Gist 里的版本。

这些是常见做法，不是法律意见；要和公司谈大额商业授权时，可以请律师看一下协议文本。
