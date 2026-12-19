<div align="center">

<img src="./public/icon/128.png" alt="Cebian" width="96" height="96" />

# Cebian

**AI 驱动的浏览器侧边栏助手**

简体中文 | [English](./README.en.md)

[![GitHub Release](https://img.shields.io/github/v/release/obolicaca/Cebian?style=for-the-badge&logo=github&logoColor=white&label=Release&labelColor=2B2B2B&color=2EA043)](https://github.com/obolicaca/Cebian/releases/latest)

**上游官方商店版 / Upstream official store builds**（由上游作者发布，与本 fork 的 Release 版本不同）

[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/dnfmklmdbipiahdjiogaoemjaiodomdf?style=for-the-badge&logo=googlechrome&logoColor=white&label=Chrome&labelColor=2B2B2B&color=4285F4)](https://chromewebstore.google.com/detail/dnfmklmdbipiahdjiogaoemjaiodomdf)
[![Edge Add-on](https://img.shields.io/badge/dynamic/json?style=for-the-badge&logo=microsoftedge&logoColor=white&label=Edge&labelColor=2B2B2B&color=0078D7&query=%24.version&url=https%3A%2F%2Fmicrosoftedge.microsoft.com%2Faddons%2Fgetproductdetailsbycrxid%2Fkakfgcmbiacmclkjboijakkhlhioopcd)](https://microsoftedge.microsoft.com/addons/detail/kakfgcmbiacmclkjboijakkhlhioopcd)
[![Firefox Add-on](https://img.shields.io/amo/v/cebian-ai-side-panel-agent?style=for-the-badge&logo=firefoxbrowser&logoColor=white&label=Firefox&labelColor=2B2B2B&color=FF7139)](https://addons.mozilla.org/zh-CN/firefox/addon/cebian-ai-side-panel-agent/)

</div>

---

## 📌 关于本仓库

> [!NOTE]
> 本仓库是 [maotoumao/Cebian](https://github.com/maotoumao/Cebian) 的个人维护 fork，由 [obolicaca](https://github.com/obolicaca) 独立修改与发版，与上游作者无从属关系。
> 感谢原作者创作并开源了 Cebian，原项目出处：<https://github.com/maotoumao/Cebian>。

---

## 🚀 本分支最新更新

**v1.12.2**（2026-12-19）· [Release 下载页](https://github.com/obolicaca/Cebian/releases/latest)

- **虚拟 Shell 沙箱**：AI 可在浏览器内的虚拟文件系统运行 `grep`、`jq`、`awk`、`sed` 等 Unix 管道命令，支持 `curl`/`wget` 联网与全 VFS 读写（系统目录受保护），不访问电脑文件、不新增权限；配套终端工具卡片与文件管理器「终端抽屉」，设置中可一键开关或切换「严格只读模式」。
- **1–3 栏多模型侧边栏**：并排独立对话、拖拽换位与调宽、`Alt+1/2/3` 等快捷键，新增「关闭侧边栏时后台继续」策略。
- **6 套新主题**：经典默认、苹果黑白灰、护眼羊皮纸、磨砂玻璃、雾感石板蓝、鼠尾草灰绿，均支持浅色 / 深色 / 跟随系统，全部 12 组主题文字对比度提升至 WCAG AAA 级。
- **审批规则统一**：按操作类别而非工具类型审批，「帮我批准」只在删除、覆盖或无法预先看懂的命令时询问；「总是允许」对同类操作生效，运行中切换「完全访问」立即生效。
- **上下文压缩升级**：80% 主动提醒卡片、可保留重点、压缩结果展示 Token 节省与归档索引；输入框 `/` 菜单分「指令 / 技能」两栏。
- **翻译与悬浮球增强**：划词翻译可选 AI 模型或翻译服务，10 家免配置服务、双语预览与单词学习；悬浮球支持总结入对话、双语阅读、标签页分类与运行状态点提示。
- **备份恢复优化**：防止旧备份降级新版内置技能，纳入悬浮球与浏览器 MCP 配置，可选是否包含 OAuth Token，备份体积精简并清理跨环境脏数据。
- **问题修复**：表格划词「引用 / 复制 Markdown」不再输出原始 HTML；修复 Firefox 后台启动报错、单色网站图标在明暗主题下不可见、划词工具条拖拽卡死等问题。

完整双语更新日志见 [CHANGELOG.md](./CHANGELOG.md)。

---

## 📥 下载与安装

最新版本：**v1.12.2** · [全部 Release](https://github.com/obolicaca/Cebian/releases)

| 浏览器 | 安装包 |
| :-- | :-- |
| Chrome / Edge | [cebian-1.12.2-chrome.zip](https://github.com/obolicaca/Cebian/releases/download/v1.12.2/cebian-1.12.2-chrome.zip) |
| Firefox | [cebian-1.12.2-firefox.zip](https://github.com/obolicaca/Cebian/releases/download/v1.12.2/cebian-1.12.2-firefox.zip) |

安装步骤（加载已解压的扩展）：

1. 下载对应浏览器的 zip 并解压到一个固定文件夹。
2. 打开扩展管理页：Chrome 输入 `chrome://extensions`，Edge 输入 `edge://extensions`。
3. 打开右上角「开发者模式」，点击「加载已解压的扩展程序」，选择解压出来的文件夹。
4. Firefox：打开 `about:debugging#/runtime/this-firefox`，点击「临时载入附加组件」，选择解压目录中的 `manifest.json`（临时加载在浏览器重启后失效；需要持久安装请使用上游商店版）。

> 商店版本由上游作者发布（见顶部「上游官方商店版」徽章），更新节奏与本 fork 的 Release 不同。

---

## 🗓️ 历史更新

| 版本 | 日期 | 摘要 | 链接 |
| :-- | :-- | :-- | :-- |
| v1.12.2 | 2026-12-19 | 虚拟 Shell 沙箱、1–3 栏侧边栏、6 套新主题与审批规则统一 | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.12.2) |
| v1.12.1 | 2026-12-12 | MCP 配置导入与片段收藏（上游发布） | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.12.1) |
| v1.12.0 | 2026-12-11 | MCP 连接管理、追问建议与会话网页（上游发布） | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.12.0) |
| v1.11.0 | 2026-12-06 | 自动任务、办公文档读写与压缩包导入（上游发布） | [Release](https://github.com/obolicaca/Cebian/releases/tag/v1.11.0) |

更早的版本见 [CHANGELOG.md](./CHANGELOG.md)。

---

## 🛠️ 开发

### 环境要求

| 依赖 | 版本 |
| :--: | :--: |
| Node.js | >= 22.19.0 |
| pnpm | 10.22.0（以 `package.json` 的 `packageManager` 为准） |

### 快速开始

```bash
# 克隆本仓库
git clone https://github.com/obolicaca/Cebian.git
cd Cebian

# 安装依赖
pnpm install

# Chrome 开发模式
pnpm run dev

# Firefox 开发模式
pnpm run dev:firefox
```

开发模式启动后，浏览器会自动加载 `.output/chrome-mv3/`（或 Firefox 对应目录）下的未打包扩展，也可以在浏览器扩展管理页手动加载。

### 常用命令

| 命令 | 说明 |
| :-- | :-- |
| `pnpm run dev` | Chrome 开发模式 |
| `pnpm run dev:firefox` | Firefox 开发模式 |
| `pnpm run check` | 类型检查 + i18n lint + 单元测试（pre-commit 也会跑） |
| `pnpm run build` | 生产构建 |
| `pnpm run zip` | 打包扩展 zip |

---

## 💖 原作者与致谢

> 以下内容属于原作者 [maotoumao](https://github.com/maotoumao)（一只猫头猫），支持渠道与收款方式均归原作者所有，与本 fork 无关。原项目：<https://github.com/maotoumao/Cebian>

> [!IMPORTANT]
> **项目使用约定**
>
> 本项目基于 [AGPL-3.0](./LICENSE) 协议开源，使用时请遵守开源协议。另外希望你在使用代码时已经了解以下说明：
>
> 1. 二次分发、打包请**保留代码出处**：<https://github.com/maotoumao/Cebian>
> 2. 如果希望闭源 / 商用，请通过 GitHub 联系作者获取商业授权
> 3. 如果开源协议变更，将在此仓库更新，不另行通知

### 💖 支持这个项目

如果你喜欢 Cebian，欢迎：

1. ⭐ Star 本仓库，让更多人看到
2. 提 Issue 或 PR 反馈问题、贡献代码
3. 关注我的其他频道：

|  微信公众号   |  博客  | B站 | 小红书 |
|  ----  | ---- | ---- | ---- |
| [一只猫头猫](./public/sponsor/wechat_channel.jpg) | [catcat.work](https://blog.catcat.work) | [不想睡觉猫头猫](https://space.bilibili.com/12866223) | [一只猫头猫](https://www.xiaohongshu.com/user/profile/5ce6085200000000050213a6?xhsshare=CopyLink&appuid=5ce6085200000000050213a6&apptime=1714394544) |

### 🎁 赞助

如果这个项目对你有帮助的话，欢迎请我喝杯蜜雪冰城~

[![微信赞赏](./public/sponsor/wechat-button.png)](./public/sponsor/wechat-qr.jpeg)

[![Ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/maotoumao)

### 🌟 Ultimate Sponsor

> **My girlfriend** —— for the late nights, the cold dinners, and
> every "just five more minutes." Thank you, always. ❤️

### 💝 Sponsors

<!-- 赞助者手动维护：加一位就复制一个 <td>（头像放 public/sponsor/avatars/<login>.png） -->
<table>
  <tr>
    <td align="center"><a href="https://github.com/nameless-name" title="名もなき何もかも"><img src="./public/sponsor/avatars/nameless-name.png" width="72" height="72" alt="" /><br /><sub><b>名もなき何もかも</b></sub></a></td>
  </tr>
</table>

---

## 📄 开源协议

本项目基于 **GNU Affero General Public License v3.0 only**（AGPL-3.0-only）开源，完整文本见 [LICENSE](./LICENSE)。

简单说：

- 你可以自由使用本软件
- 如果你**修改并分发** Cebian —— 包括**以网络服务形式对外提供** —— 你必须以同样的 AGPL-3.0 协议开源你修改的全部代码
- 如果你的使用场景无法满足 AGPL-3.0，可以通过 GitHub 联系作者
